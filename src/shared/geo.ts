const EARTH_RADIUS_KM = 6371.0088;

function toRadians(deg: number): number {
  return (deg * Math.PI) / 180;
}

export function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const dLat = toRadians(lat2 - lat1);
  const dLng = toRadians(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRadians(lat1)) * Math.cos(toRadians(lat2)) * Math.sin(dLng / 2) ** 2;
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return EARTH_RADIUS_KM * c;
}

export function isValidCoordinate(lat: number, lng: number): boolean {
  return (
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    lat >= -90 &&
    lat <= 90 &&
    lng >= -180 &&
    lng <= 180
  );
}

export function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

export interface EtaEstimate {
  distanceKm: number;
  etaMinutes: number;
  note: string;
}

export interface TwoLegEtaEstimate {
  riderToRestaurantKm: number;
  restaurantToCustomerKm: number;
  totalDistanceKm: number;
  etaMinutes: number;
  note: string;
}

export class EtaCalculator {
  private readonly averageSpeedKmph: number;
  private readonly prepBufferMinutes: number;

  constructor(averageSpeedKmph: number, prepBufferMinutes: number) {
    this.averageSpeedKmph = Math.max(averageSpeedKmph, 5);
    this.prepBufferMinutes = Math.max(prepBufferMinutes, 0);
  }

  estimateMinutes(
    fromLat: number,
    fromLng: number,
    toLat: number,
    toLng: number,
    includePrepBuffer: boolean
  ): EtaEstimate {
    const distanceKm = haversineKm(fromLat, fromLng, toLat, toLng);
    const travelMinutes = (distanceKm / this.averageSpeedKmph) * 60;
    const etaMinutes = Math.max(1, Math.ceil(travelMinutes + (includePrepBuffer ? this.prepBufferMinutes : 0)));
    return {
      distanceKm: round2(distanceKm),
      etaMinutes,
      note: `Haversine estimate at ${this.averageSpeedKmph} km/h (not traffic-aware)`,
    };
  }

  estimateTwoLegMinutes(
    riderLat: number,
    riderLng: number,
    restaurantLat: number,
    restaurantLng: number,
    customerLat: number,
    customerLng: number,
    includePrepBuffer: boolean
  ): TwoLegEtaEstimate {
    const toRestaurantKm = haversineKm(riderLat, riderLng, restaurantLat, restaurantLng);
    const toCustomerKm = haversineKm(restaurantLat, restaurantLng, customerLat, customerLng);
    const totalKm = toRestaurantKm + toCustomerKm;
    const travelMinutes = (totalKm / this.averageSpeedKmph) * 60;
    const etaMinutes = Math.max(1, Math.ceil(travelMinutes + (includePrepBuffer ? this.prepBufferMinutes : 0)));
    return {
      riderToRestaurantKm: round2(toRestaurantKm),
      restaurantToCustomerKm: round2(toCustomerKm),
      totalDistanceKm: round2(totalKm),
      etaMinutes,
      note: `Two-leg Haversine estimate (rider->restaurant->customer) at ${this.averageSpeedKmph} km/h (not traffic-aware)`,
    };
  }
}
