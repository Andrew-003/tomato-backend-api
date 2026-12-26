#!/usr/bin/env python3
"""
Standalone post-deploy & pre-deploy contract verifier for Tomato Live.

Uses Python 3 standard library only (zero extra pip packages).
Works against both local (http://127.0.0.1:3000) and deployed Render URLs
(https://<service>.onrender.com).

Usage:
  python3 verify_deployed.py --url https://<your-app>.onrender.com --webhook-secret whsec_aiopen_r2_test
  python3 verify_deployed.py --url http://127.0.0.1:3000 --webhook-secret verify-webhook-secret --run-simulator
"""

from __future__ import annotations

import argparse
import concurrent.futures
import hashlib
import hmac
import json
import os
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid


def sign_webhook(secret: str, raw_body: bytes, timestamp: int | None = None) -> str:
    ts = int(time.time()) if timestamp is None else timestamp
    signed_payload = f"{ts}.".encode("utf-8") + raw_body
    digest = hmac.new(secret.encode("utf-8"), signed_payload, hashlib.sha256).hexdigest()
    return f"t={ts},v1={digest}"


class Client:
    def __init__(self, base_url: str, timeout: float = 30.0) -> None:
        self.base_url = base_url.rstrip("/")
        self.timeout = timeout

    def request(
        self,
        method: str,
        path: str,
        body: object | None = None,
        raw_body: bytes | None = None,
        headers: dict[str, str] | None = None,
    ) -> tuple[int, dict[str, str], bytes]:
        url = f"{self.base_url}{path}"
        hdrs = dict(headers or {})
        data: bytes | None = raw_body
        if data is None and body is not None:
            data = json.dumps(body).encode("utf-8")
            hdrs.setdefault("Content-Type", "application/json")
        req = urllib.request.Request(url, data=data, method=method, headers=hdrs)
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as resp:
                resp_headers = {k.lower(): v for k, v in resp.headers.items()}
                return resp.status, resp_headers, resp.read()
        except urllib.error.HTTPError as err:
            resp_headers = {k.lower(): v for k, v in err.headers.items()}
            return err.code, resp_headers, err.read()

    def json_req(
        self,
        method: str,
        path: str,
        body: object | None = None,
        raw_body: bytes | None = None,
        headers: dict[str, str] | None = None,
    ) -> tuple[int, dict[str, str], dict]:
        status, resp_headers, raw = self.request(method, path, body=body, raw_body=raw_body, headers=headers)
        try:
            parsed = json.loads(raw.decode("utf-8")) if raw else {}
        except Exception:
            parsed = {"_raw": raw.decode("utf-8", errors="replace")}
        return status, resp_headers, parsed


def assert_true(cond: bool, msg: str) -> None:
    if not cond:
        raise AssertionError(msg)


def wait_for_sse_event(url: str, headers: dict[str, str], target: str, timeout: float = 8.0) -> str:
    req = urllib.request.Request(url, headers=headers, method="GET")
    chunks: list[str] = []
    deadline = time.time() + timeout
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        assert_true(resp.status == 200, f"SSE status expected 200, got {resp.status}")
        ctype = resp.headers.get("Content-Type", "")
        assert_true("text/event-stream" in ctype, f"SSE Content-Type expected text/event-stream, got {ctype}")
        while time.time() < deadline:
            line = resp.readline()
            if not line:
                break
            chunks.append(line.decode("utf-8", errors="replace"))
            joined = "".join(chunks)
            if target in joined:
                return joined
    return "".join(chunks)


def run_checks(base_url: str, webhook_secret: str, run_simulator: bool, sim_riders: int, sim_orders: int) -> None:
    c = Client(base_url)
    run_tag = uuid.uuid4().hex[:8]
    passed = 0

    def step(name: str, fn) -> None:
        nonlocal passed
        start = time.time()
        fn()
        elapsed = (time.time() - start) * 1000
        passed += 1
        print(f"  [PASS] {name} ({elapsed:.0f} ms)")

    print(f"Verifying Tomato Live at {base_url} (run={run_tag})...")

    # 1. Health + Swagger UI + OpenAPI
    def check_health_and_docs():
        st, _, data = c.json_req("GET", "/actuator/health")
        assert_true(st == 200, f"/actuator/health returned {st}: {data}")
        assert_true(data.get("status") in ("UP", "DEGRADED"), f"Unexpected health status: {data}")
        db_status = data.get("components", {}).get("db", {}).get("status")
        redis_status = data.get("components", {}).get("redis", {}).get("status")
        print(f"         health={data.get('status')} db={db_status} redis={redis_status}")

        st_docs, _, raw_docs = c.request("GET", "/docs/")
        assert_true(st_docs == 200 and b"swagger-ui" in raw_docs.lower(), f"/docs/ check failed: {st_docs}")

        st_spec, _, spec = c.json_req("GET", "/v3/api-docs")
        assert_true(st_spec == 200 and "paths" in spec, f"/v3/api-docs check failed: {st_spec}")
        for required_path in [
            "/api/orders",
            "/api/orders/{id}/status",
            "/api/riders/{id}/location",
            "/api/riders/{id}/offers/{offerId}/accept",
            "/api/orders/{id}",
            "/api/orders/{id}/track",
            "/api/eval/actors",
            "/api/riders/{id}/offers",
            "/api/payments/webhook",
            "/api/support/ask",
        ]:
            assert_true(required_path in spec["paths"], f"Missing OpenAPI path: {required_path}")

    step("Health endpoint, Swagger UI (/docs/) & OpenAPI spec (/v3/api-docs)", check_health_and_docs)

    # 2. Eval actors hook exact shape
    actors: dict = {}

    def check_eval_actors():
        nonlocal actors
        st, _, data = c.json_req(
            "POST",
            "/api/eval/actors",
            body={
                "riders": 2,
                "restaurants": 1,
                "customers": 2,
                "near": {"lat": 12.9716, "lng": 77.5946},
                "rider_capacity": 2,
            },
        )
        assert_true(st == 200, f"POST /api/eval/actors returned {st}: {data}")
        assert_true(len(data.get("riders", [])) == 2, f"Expected 2 riders: {data}")
        assert_true(len(data.get("restaurants", [])) == 1, f"Expected 1 restaurant: {data}")
        assert_true(len(data.get("customers", [])) == 2, f"Expected 2 customers: {data}")
        for r in data["riders"]:
            assert_true("id" in r and "token" in r and r.get("capacity") == 2, f"Invalid rider shape: {r}")
        for rest in data["restaurants"]:
            assert_true("id" in rest and "token" in rest, f"Invalid restaurant shape: {rest}")
        for cust in data["customers"]:
            assert_true("id" in cust and "token" in cust, f"Invalid customer shape: {cust}")
        actors = data

    step("POST /api/eval/actors exact contract", check_eval_actors)

    rider1, rider2 = actors["riders"][0], actors["riders"][1]
    restaurant = actors["restaurants"][0]
    cust1, cust2 = actors["customers"][0], actors["customers"][1]

    # 3. Idempotent order creation + mismatch rejection + required fields
    order1_id = ""
    order1_total = 0.0

    def check_idempotent_order():
        nonlocal order1_id, order1_total
        idem_key = f"verify-idem-{run_tag}"
        payload = {
            "restaurant_id": restaurant["id"],
            "items": [{"item_name": "Margherita Pizza", "quantity": 2, "unit_price": 250}],
            "delivery_lat": 12.985,
            "delivery_lng": 77.605,
        }
        hdrs = {"Authorization": f"Bearer {cust1['token']}", "Idempotency-Key": idem_key}
        st1, _, d1 = c.json_req("POST", "/api/orders", body=payload, headers=hdrs)
        assert_true(st1 == 201, f"First order POST expected 201, got {st1}: {d1}")
        assert_true("id" in d1 and "status" in d1 and "total" in d1, f"Order JSON missing id/status/total: {d1}")
        assert_true(d1["status"] == "PLACED", f"Expected PLACED, got {d1['status']}")
        order1_id = d1["id"]
        order1_total = float(d1["total"])

        st2, h2, d2 = c.json_req("POST", "/api/orders", body=payload, headers=hdrs)
        assert_true(st2 == 200 and d2["id"] == order1_id, f"Replay expected 200 same id, got {st2}: {d2}")
        assert_true(h2.get("x-idempotency-replayed") == "true", f"Missing replay header: {h2}")

        bad_payload = dict(payload)
        bad_payload["items"] = [{"item_name": "Different Item", "quantity": 1, "unit_price": 99}]
        st3, _, _ = c.json_req("POST", "/api/orders", body=bad_payload, headers=hdrs)
        assert_true(st3 == 409, f"Idempotency payload mismatch expected 409, got {st3}")

    step("Idempotent POST /api/orders + replay header + mismatch 409", check_idempotent_order)

    # 4. Unpaid order cannot be ACCEPTED
    def check_unpaid_accept_blocked():
        st, _, d = c.json_req(
            "POST",
            f"/api/orders/{order1_id}/status",
            body={"status": "ACCEPTED"},
            headers={"Authorization": f"Bearer {restaurant['token']}"},
        )
        assert_true(st == 409, f"Unpaid ACCEPTED expected 409, got {st}: {d}")

    step("Payment gate blocks ACCEPTED before webhook", check_unpaid_accept_blocked)

    # 5. Webhook HMAC security + decimal-string amount + replay protection
    def check_webhook_security_and_string_amount():
        raw_ok = json.dumps(
            {
                "id": f"evt_verify_{run_tag}",
                "type": "payment.succeeded",
                "data": {"order_id": order1_id, "amount": f"{order1_total:.2f}"},
            }
        ).encode("utf-8")

        # Forged signature -> 401
        st_bad, _, _ = c.json_req("POST", "/api/payments/webhook", raw_body=raw_ok, headers={"Content-Type": "application/json", "X-Signature": "t=1,v1=deadbeef"})
        assert_true(st_bad == 401, f"Bad webhook sig expected 401, got {st_bad}")

        # Expired timestamp -> 401
        old_sig = sign_webhook(webhook_secret, raw_ok, timestamp=int(time.time()) - 600)
        st_exp, _, _ = c.json_req("POST", "/api/payments/webhook", raw_body=raw_ok, headers={"Content-Type": "application/json", "X-Signature": old_sig})
        assert_true(st_exp == 401, f"Expired webhook sig expected 401, got {st_exp}")

        # Tampered raw byte -> 401
        good_sig = sign_webhook(webhook_secret, raw_ok)
        st_tamp, _, _ = c.json_req("POST", "/api/payments/webhook", raw_body=raw_ok + b" ", headers={"Content-Type": "application/json", "X-Signature": good_sig})
        assert_true(st_tamp == 401, f"Tampered webhook body expected 401, got {st_tamp}")

        # Wrong amount -> 400
        raw_amt = json.dumps(
            {"id": f"evt_amt_{run_tag}", "type": "payment.succeeded", "data": {"order_id": order1_id, "amount": 1}}
        ).encode("utf-8")
        st_amt, _, _ = c.json_req(
            "POST",
            "/api/payments/webhook",
            raw_body=raw_amt,
            headers={"Content-Type": "application/json", "X-Signature": sign_webhook(webhook_secret, raw_amt)},
        )
        assert_true(st_amt == 400, f"Amount mismatch expected 400, got {st_amt}")

        # Valid decimal-string amount -> 200
        st_ok, _, d_ok = c.json_req(
            "POST",
            "/api/payments/webhook",
            raw_body=raw_ok,
            headers={"Content-Type": "application/json", "X-Signature": good_sig},
        )
        assert_true(st_ok == 200 and d_ok.get("outcome") == "SUCCEEDED", f"Valid webhook failed: {st_ok} {d_ok}")

        # Replay -> 200 IGNORED_DUPLICATE
        st_dup, _, d_dup = c.json_req(
            "POST",
            "/api/payments/webhook",
            raw_body=raw_ok,
            headers={"Content-Type": "application/json", "X-Signature": good_sig},
        )
        assert_true(st_dup == 200 and d_dup.get("outcome") == "IGNORED_DUPLICATE", f"Replay webhook failed: {st_dup} {d_dup}")

    step("Webhook HMAC matrix + decimal-string amount + replay protection", check_webhook_security_and_string_amount)

    # 6. RBAC & illegal state transition checks
    def check_rbac():
        assert_true(c.request("GET", f"/api/orders/{order1_id}")[0] == 401, "Missing JWT should be 401")
        assert_true(
            c.request("GET", f"/api/orders/{order1_id}", headers={"Authorization": f"Bearer {cust2['token']}"})[0] == 403,
            "Cross-customer order GET should be 403",
        )
        assert_true(
            c.request("GET", f"/api/riders/{rider2['id']}/offers", headers={"Authorization": f"Bearer {rider1['token']}"})[0] == 403,
            "Cross-rider offers GET should be 403",
        )
        assert_true(
            c.request(
                "POST",
                f"/api/orders/{order1_id}/status",
                body={"status": "DELIVERED"},
                headers={"Authorization": f"Bearer {restaurant['token']}"},
            )[0] == 409,
            "PLACED -> DELIVERED should be 409",
        )

    step("RBAC ownership & illegal state transition guards", check_rbac)

    # 7. Async dispatch + exact offers response + parallel accept race
    assigned_rider = None
    assigned_offer_id = ""

    def check_dispatch_and_parallel_accept():
        nonlocal assigned_rider, assigned_offer_id
        # Restaurant marks ACCEPTED -> READY
        st_a, _, _ = c.json_req(
            "POST",
            f"/api/orders/{order1_id}/status",
            body={"status": "ACCEPTED"},
            headers={"Authorization": f"Bearer {restaurant['token']}"},
        )
        assert_true(st_a == 200, f"ACCEPTED failed: {st_a}")
        st_r, _, _ = c.json_req(
            "POST",
            f"/api/orders/{order1_id}/status",
            body={"status": "READY"},
            headers={"Authorization": f"Bearer {restaurant['token']}"},
        )
        assert_true(st_r == 200, f"READY failed: {st_r}")

        # Poll offers on both riders until async worker dispatches the order
        deadline = time.time() + 10.0
        while time.time() < deadline and not assigned_offer_id:
            for r in (rider1, rider2):
                st_o, _, d_o = c.json_req(
                    "GET",
                    f"/api/riders/{r['id']}/offers",
                    headers={"Authorization": f"Bearer {r['token']}"},
                )
                assert_true(st_o == 200 and isinstance(d_o.get("offers"), list), f"Bad offers shape: {st_o} {d_o}")
                for offer in d_o["offers"]:
                    if offer.get("order_id") == order1_id:
                        assert_true("offer_id" in offer and "order_id" in offer, f"Bad offer keys: {offer}")
                        assigned_rider = r
                        assigned_offer_id = offer["offer_id"]
                        break
                if assigned_offer_id:
                    break
            if not assigned_offer_id:
                time.sleep(0.2)

        assert_true(bool(assigned_offer_id) and assigned_rider is not None, "Async dispatch did not issue an offer within 10s")

        # Fire 2 concurrent accept calls for the same offer -> strictly one 200, one 409
        def do_accept():
            return c.request(
                "POST",
                f"/api/riders/{assigned_rider['id']}/offers/{assigned_offer_id}/accept",
                headers={"Authorization": f"Bearer {assigned_rider['token']}"},
            )[0]

        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
            statuses = sorted(list(pool.map(lambda _: do_accept(), range(2))))
        assert_true(statuses == [200, 409], f"Parallel accept race expected [200, 409], got {statuses}")

    step("Async dispatch -> GET /offers -> parallel accept [200, 409]", check_dispatch_and_parallel_accept)

    # 8. Live SSE tracking via both Authorization header and ?token= query param + ETA updates
    def check_sse_and_delivery():
        assert assigned_rider is not None
        # Header auth SNAPSHOT
        snap = wait_for_sse_event(
            f"{base_url}/api/orders/{order1_id}/track",
            {"Authorization": f"Bearer {cust1['token']}"},
            "event: SNAPSHOT",
        )
        assert_true("event: SNAPSHOT" in snap, f"Header SSE missing SNAPSHOT: {snap[:300]}")

        # Query-param token auth SNAPSHOT (for browser EventSource)
        q_token = urllib.parse.quote(cust1["token"], safe="")
        snap_q = wait_for_sse_event(
            f"{base_url}/api/orders/{order1_id}/track?token={q_token}",
            {},
            "event: SNAPSHOT",
        )
        assert_true("event: SNAPSHOT" in snap_q, f"Query-token SSE missing SNAPSHOT: {snap_q[:300]}")

        # Pickup + location ping + delivery
        st_p, _, _ = c.json_req(
            "POST",
            f"/api/orders/{order1_id}/status",
            body={"status": "PICKED_UP"},
            headers={"Authorization": f"Bearer {assigned_rider['token']}"},
        )
        assert_true(st_p == 200, f"PICKED_UP failed: {st_p}")

        st_loc, _, _ = c.json_req(
            "POST",
            f"/api/riders/{assigned_rider['id']}/location",
            body={"lat": 12.981, "lng": 77.601},
            headers={"Authorization": f"Bearer {assigned_rider['token']}"},
        )
        assert_true(st_loc == 200, f"Location ping failed: {st_loc}")

        st_d, _, _ = c.json_req(
            "POST",
            f"/api/orders/{order1_id}/status",
            body={"status": "DELIVERED"},
            headers={"Authorization": f"Bearer {assigned_rider['token']}"},
        )
        assert_true(st_d == 200, f"DELIVERED failed: {st_d}")

    step("SSE tracking (header + ?token=) & full PICKED_UP -> DELIVERED lifecycle", check_sse_and_delivery)

    # 9. Grounded support Q&A
    def check_support_ask():
        st, _, data = c.json_req(
            "POST",
            "/api/support/ask",
            body={"order_id": order1_id, "question": "Where is my order?"},
            headers={"Authorization": f"Bearer {cust1['token']}"},
        )
        assert_true(st == 200, f"POST /api/support/ask failed: {st} {data}")
        assert_true(data.get("order_id") == order1_id, f"Support wrong order_id: {data}")
        assert_true(bool(data.get("answer")) and len(data.get("tools_used", [])) >= 1, f"Support missing answer/tools: {data}")
        assert_true("DELIVERED" in str(data.get("answer")).upper(), f"Support answer not grounded in DELIVERED status: {data}")

    step("Grounded POST /api/support/ask", check_support_ask)

    # 10. Optional full load simulator
    if run_simulator:
        sim_path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "simulator.py")
        cmd = [
            sys.executable,
            sim_path,
            "--url",
            base_url,
            "--riders",
            str(sim_riders),
            "--orders",
            str(sim_orders),
            "--webhook-secret",
            webhook_secret,
        ]
        print(f"  [RUN ] {' '.join(cmd)}")
        proc = subprocess.run(cmd, check=False)
        assert_true(proc.returncode == 0, f"simulator.py failed with exit code {proc.returncode}")
        passed += 1

    print(f"\nALL CHECKS PASSED ({passed}/{passed}).")


def main() -> int:
    parser = argparse.ArgumentParser(description="Verify local or deployed Tomato Live backend")
    parser.add_argument("--url", default="http://127.0.0.1:3000", help="Base URL of Tomato Live API")
    parser.add_argument(
        "--webhook-secret",
        default=os.environ.get("PAYMENT_WEBHOOK_SECRET", "whsec_aiopen_r2_test"),
        help="Webhook HMAC signing secret",
    )
    parser.add_argument("--run-simulator", action="store_true", help="Also execute simulator.py load test")
    parser.add_argument("--riders", type=int, default=100, help="Simulator rider count")
    parser.add_argument("--orders", type=int, default=300, help="Simulator order count")
    args = parser.parse_args()

    try:
        run_checks(args.url, args.webhook_secret, args.run_simulator, args.riders, args.orders)
        return 0
    except Exception as exc:
        print(f"\n[FAIL] {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
