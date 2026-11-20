type Coordinates = { latitude: number; longitude: number };

const EARTH_RADIUS_METERS = 6_371_000;
const RADIANS_PER_DEGREE = Math.PI / 180;

export function isCoordinates(value: unknown): value is Coordinates {
  return (
    value !== null &&
    typeof value === "object" &&
    "latitude" in value &&
    typeof value.latitude === "number" &&
    Number.isFinite(value.latitude) &&
    Math.abs(value.latitude) <= 90 &&
    "longitude" in value &&
    typeof value.longitude === "number" &&
    Number.isFinite(value.longitude) &&
    Math.abs(value.longitude) <= 180
  );
}

export function haversineDistanceMeters(from: Coordinates, to: Coordinates): number {
  if (!isCoordinates(from) || !isCoordinates(to)) {
    throw new RangeError("Latitude and longitude must be finite coordinates in degrees.");
  }

  const fromLatitude = from.latitude * RADIANS_PER_DEGREE;
  const toLatitude = to.latitude * RADIANS_PER_DEGREE;
  const latitudeDifference = toLatitude - fromLatitude;
  const longitudeDifference = (to.longitude - from.longitude) * RADIANS_PER_DEGREE;
  const haversine = Math.sin(latitudeDifference / 2) ** 2 +
    Math.cos(fromLatitude) * Math.cos(toLatitude) * Math.sin(longitudeDifference / 2) ** 2;

  const clamped = Math.min(1, Math.max(0, haversine));
  return 2 * EARTH_RADIUS_METERS * Math.asin(Math.sqrt(clamped));
}
