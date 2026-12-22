const EARTH_RADIUS_KM = 6371;
const ROAD_DETOUR_FACTOR = 1.3;
const AVERAGE_SPEED_KMH = 20;

export interface Coordinates {
  lat: number;
  lng: number;
}

/**
 * Computes straight-line Haversine distance in kilometers between two coordinates.
 */
export function haversineDistanceKm(a: Coordinates, b: Coordinates): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);

  const sinDLat = Math.sin(dLat / 2);
  const sinDLng = Math.sin(dLng / 2);

  const h =
    sinDLat * sinDLat +
    Math.cos(lat1) * Math.cos(lat2) * sinDLng * sinDLng;

  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(h)));
}

/**
 * Estimates road travel time in minutes using straight-line distance * 1.3 at 20 km/h.
 */
export function estimateTravelMinutes(from: Coordinates, to: Coordinates): number {
  const distanceKm = haversineDistanceKm(from, to) * ROAD_DETOUR_FACTOR;
  return (distanceKm / AVERAGE_SPEED_KMH) * 60;
}

export interface EtaInput {
  status: string;
  prepMinutes: number;
  acceptedAt: Date | null;
  restaurant: Coordinates;
  customer: Coordinates;
  rider: Coordinates | null;
  now?: Date;
}

export interface EtaBreakdown {
  etaMinutes: number;
  prepLeftMinutes: number;
  riderToRestaurantMinutes: number | null;
  restaurantToCustomerMinutes: number;
  riderToCustomerMinutes: number | null;
}

/**
 * Calculates delivery ETA:
 * - Before pickup: max(food prep left, rider->restaurant) + restaurant->customer
 * - After pickup: rider->customer
 * - Delivered/Cancelled: 0
 */
export function calculateEta(input: EtaInput): EtaBreakdown {
  const now = input.now ?? new Date();
  const restaurantToCustomerMinutes = Math.round(
    estimateTravelMinutes(input.restaurant, input.customer),
  );

  if (input.status === 'DELIVERED' || input.status === 'CANCELLED') {
    return {
      etaMinutes: 0,
      prepLeftMinutes: 0,
      riderToRestaurantMinutes: 0,
      restaurantToCustomerMinutes,
      riderToCustomerMinutes: 0,
    };
  }

  if (input.status === 'PICKED_UP') {
    const riderToCustomerMinutes = input.rider
      ? Math.round(estimateTravelMinutes(input.rider, input.customer))
      : restaurantToCustomerMinutes;

    return {
      etaMinutes: Math.max(1, riderToCustomerMinutes),
      prepLeftMinutes: 0,
      riderToRestaurantMinutes: 0,
      restaurantToCustomerMinutes,
      riderToCustomerMinutes,
    };
  }

  // Before pickup
  let prepLeftMinutes = input.prepMinutes;
  if (input.status === 'READY') {
    prepLeftMinutes = 0;
  } else if (input.acceptedAt) {
    const elapsedMin = (now.getTime() - input.acceptedAt.getTime()) / 60_000;
    prepLeftMinutes = Math.max(0, Math.ceil(input.prepMinutes - elapsedMin));
  }

  const riderToRestaurantMinutes = input.rider
    ? Math.round(estimateTravelMinutes(input.rider, input.restaurant))
    : null;

  const pickupWaitMinutes = Math.max(
    prepLeftMinutes,
    riderToRestaurantMinutes ?? 3, // default 3 min buffer if rider not yet assigned
  );

  return {
    etaMinutes: Math.max(1, pickupWaitMinutes + restaurantToCustomerMinutes),
    prepLeftMinutes,
    riderToRestaurantMinutes,
    restaurantToCustomerMinutes,
    riderToCustomerMinutes: null,
  };
}
