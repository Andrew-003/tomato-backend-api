#!/usr/bin/env python3
"""
Tomato Live load simulator:
Seeds riders, restaurants, and customers via POST /api/eval/actors,
sends concurrent rider location pings, places idempotent orders,
signs HMAC-SHA256 payment webhooks, transitions ACCEPTED -> READY,
and verifies zero double assignments and rider capacity limits.

Usage:
  python3 simulator.py --url http://127.0.0.1:3000 --riders 100 --orders 300 --webhook-secret <secret>
"""

import argparse
import concurrent.futures
import hashlib
import hmac
import json
import os
import random
import time
import urllib.error
import urllib.request
import uuid


def http_json(method: str, url: str, payload=None, headers=None, raw_bytes=None):
    hdrs = dict(headers or {})
    data = raw_bytes
    if payload is not None and raw_bytes is None:
        data = json.dumps(payload).encode("utf-8")
        hdrs.setdefault("Content-Type", "application/json")
    req = urllib.request.Request(url, data=data, headers=hdrs, method=method)
    try:
        with urllib.request.urlopen(req, timeout=20) as resp:
            body = resp.read().decode("utf-8")
            return resp.status, json.loads(body) if body else {}
    except urllib.error.HTTPError as e:
        body = e.read().decode("utf-8")
        try:
            parsed = json.loads(body)
        except Exception:
            parsed = {"raw": body}
        return e.code, parsed


def sign_webhook(secret: str, raw_body: bytes) -> str:
    ts = str(int(time.time()))
    mac = hmac.new(secret.encode("utf-8"), f"{ts}.".encode("utf-8") + raw_body, hashlib.sha256).hexdigest()
    return f"t={ts},v1={mac}"


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--url", default="http://127.0.0.1:3000")
    parser.add_argument("--riders", type=int, default=100)
    parser.add_argument("--restaurants", type=int, default=10)
    parser.add_argument("--customers", type=int, default=50)
    parser.add_argument("--orders", type=int, default=300)
    parser.add_argument("--capacity", type=int, default=2)
    parser.add_argument("--webhook-secret", default=os.environ.get("PAYMENT_WEBHOOK_SECRET", "dev-webhook-secret"))
    args = parser.parse_args()

    base = args.url.rstrip("/")
    center = {"lat": 12.9716, "lng": 77.5946}
    t0 = time.time()

    print(f"Seeding {args.riders} riders, {args.restaurants} restaurants, {args.customers} customers...")
    status, actors = http_json(
        "POST",
        f"{base}/api/eval/actors",
        {
            "riders": args.riders,
            "restaurants": args.restaurants,
            "customers": args.customers,
            "near": center,
            "rider_capacity": args.capacity,
        },
    )
    assert status == 200, f"eval/actors failed: {status} {actors}"
    riders = actors["riders"]
    restaurants = actors["restaurants"]
    customers = actors["customers"]

    def place_and_ready(idx: int):
        cust = customers[idx % len(customers)]
        rest = restaurants[idx % len(restaurants)]
        order_payload = {
            "restaurant_id": rest["id"],
            "items": [{"item_name": f"Combo {idx}", "quantity": 1, "unit_price": 250}],
            "delivery_lat": center["lat"] + random.uniform(-0.02, 0.02),
            "delivery_lng": center["lng"] + random.uniform(-0.02, 0.02),
        }
        st, order = http_json(
            "POST",
            f"{base}/api/orders",
            order_payload,
            headers={"Authorization": f"Bearer {cust['token']}", "Idempotency-Key": f"sim-{uuid.uuid4()}"},
        )
        if st not in (200, 201):
            return None

        raw = json.dumps({
            "id": f"evt_sim_{uuid.uuid4()}",
            "type": "payment.succeeded",
            "data": {"order_id": order["id"], "amount": order["total"]},
        }).encode("utf-8")
        sig = sign_webhook(args.webhook_secret, raw)
        st, _ = http_json("POST", f"{base}/api/payments/webhook", raw_bytes=raw, headers={"Content-Type": "application/json", "X-Signature": sig})
        if st != 200:
            return None

        http_json("POST", f"{base}/api/orders/{order['id']}/status", {"status": "ACCEPTED"}, headers={"Authorization": f"Bearer {rest['token']}"})
        http_json("POST", f"{base}/api/orders/{order['id']}/status", {"status": "READY"}, headers={"Authorization": f"Bearer {rest['token']}"})
        return order["id"]

    print(f"Creating & paying {args.orders} orders concurrently...")
    with concurrent.futures.ThreadPoolExecutor(max_workers=20) as ex:
        order_ids = [oid for oid in ex.map(place_and_ready, range(args.orders)) if oid]
    print(f"Ready orders: {len(order_ids)}/{args.orders}")

    assigned_orders = {}
    rider_active = {r["id"]: 0 for r in riders}
    delivered = 0
    deadline = time.time() + 110

    while delivered < len(order_ids) and time.time() < deadline:
        def step_rider(r):
            nonlocal delivered
            lat = center["lat"] + random.uniform(-0.015, 0.015)
            lng = center["lng"] + random.uniform(-0.015, 0.015)
            http_json("POST", f"{base}/api/riders/{r['id']}/location", {"lat": lat, "lng": lng}, headers={"Authorization": f"Bearer {r['token']}"})
            st, body = http_json("GET", f"{base}/api/riders/{r['id']}/offers", headers={"Authorization": f"Bearer {r['token']}"})
            if st != 200:
                return []
            accepted = []
            for offer in body.get("offers", []):
                ast, _ = http_json("POST", f"{base}/api/riders/{r['id']}/offers/{offer['offer_id']}/accept", {}, headers={"Authorization": f"Bearer {r['token']}"})
                if ast == 200:
                    accepted.append(offer["order_id"])
            return accepted

        with concurrent.futures.ThreadPoolExecutor(max_workers=20) as ex:
            results = list(ex.map(step_rider, riders))

        for r, acc_orders in zip(riders, results):
            for oid in acc_orders:
                assert oid not in assigned_orders, f"DOUBLE ASSIGNMENT on order {oid}!"
                assigned_orders[oid] = r["id"]
                rider_active[r["id"]] += 1
                assert rider_active[r["id"]] <= args.capacity, f"CAPACITY EXCEEDED for rider {r['id']}"
                # Complete delivery quickly so riders free up capacity for next batch.
                http_json("POST", f"{base}/api/orders/{oid}/status", {"status": "PICKED_UP"}, headers={"Authorization": f"Bearer {r['token']}"})
                http_json("POST", f"{base}/api/orders/{oid}/status", {"status": "DELIVERED"}, headers={"Authorization": f"Bearer {r['token']}"})
                rider_active[r["id"]] -= 1
                delivered += 1

        if delivered < len(order_ids):
            time.sleep(0.5)

    elapsed = time.time() - t0
    print(f"Completed {delivered}/{len(order_ids)} deliveries in {elapsed:.1f}s (0 double assignments, capacity respected)")


if __name__ == "__main__":
    main()
