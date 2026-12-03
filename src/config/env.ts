import { isIP } from "node:net";

export class EnvironmentError extends Error {}

export const defaultCheckInLocationPolicy = {
  requireCapturedAt: true,
  maxAgeMs: 60_000,
  maxFutureSkewMs: 10_000,
  maxAccuracyMeters: 50,
};
export type CheckInLocationPolicy = typeof defaultCheckInLocationPolicy;

function readInteger(name: string, fallback: number, minimum: number) {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < minimum) {
    throw new EnvironmentError(`${name} must be an integer of at least ${minimum}.`);
  }
  return value;
}

function readCorsAllowedOrigins() {
  const raw = process.env.CORS_ALLOWED_ORIGINS?.trim();
  if (!raw) return [];
  const origins = raw.split(",").map((entry) => entry.trim());
  for (const origin of origins) {
    const url = URL.parse(origin);
    if (!url || (url.protocol !== "http:" && url.protocol !== "https:") || url.origin !== origin) {
      throw new EnvironmentError("CORS_ALLOWED_ORIGINS must be a comma-separated list of HTTP or HTTPS origins without paths.");
    }
  }
  return origins;
}

export function loadEnv() {
  const nodeEnv = process.env.NODE_ENV ?? "development";
  if (nodeEnv !== "development" && nodeEnv !== "production" && nodeEnv !== "test") {
    throw new EnvironmentError("NODE_ENV must be development, production, or test.");
  }

  const host = process.env.HOST ?? "127.0.0.1";
  if (!isIP(host)) {
    throw new EnvironmentError("HOST must be an IPv4 or IPv6 address.");
  }
  if (nodeEnv === "production" && host !== "127.0.0.1" && host !== "::1") {
    throw new EnvironmentError("Use a loopback HOST in production.");
  }

  const portValue = process.env.PORT ?? "3000";
  const port = Number(portValue);
  if (!/^\d+$/.test(portValue) || port < 1 || port > 65535) {
    throw new EnvironmentError("PORT must be an integer from 1 to 65535.");
  }

  const projectId = process.env.FIREBASE_PROJECT_ID?.trim();
  if (!projectId || !/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(projectId)) {
    throw new EnvironmentError("Set FIREBASE_PROJECT_ID to a valid Firebase project ID.");
  }

  if (
    nodeEnv === "production" &&
    (process.env.FIREBASE_AUTH_EMULATOR_HOST || process.env.FIRESTORE_EMULATOR_HOST)
  ) {
    throw new EnvironmentError("Clear Firebase emulator settings in production.");
  }

  const expoAccessToken = process.env.EXPO_ACCESS_TOKEN?.trim() || undefined;
  if (expoAccessToken && !/^[!-~]+$/.test(expoAccessToken)) {
    throw new EnvironmentError("EXPO_ACCESS_TOKEN must be a single printable token.");
  }

  const requireCapturedAt = process.env.CHECK_IN_REQUIRE_CAPTURED_AT ?? String(defaultCheckInLocationPolicy.requireCapturedAt);
  if (requireCapturedAt !== "true" && requireCapturedAt !== "false") {
    throw new EnvironmentError("CHECK_IN_REQUIRE_CAPTURED_AT must be true or false.");
  }
  const locationPolicy: CheckInLocationPolicy = {
    requireCapturedAt: requireCapturedAt === "true",
    maxAgeMs: readInteger("CHECK_IN_MAX_LOCATION_AGE_MS", defaultCheckInLocationPolicy.maxAgeMs, 1),
    maxFutureSkewMs: readInteger("CHECK_IN_MAX_LOCATION_FUTURE_SKEW_MS", defaultCheckInLocationPolicy.maxFutureSkewMs, 0),
    maxAccuracyMeters: readInteger("CHECK_IN_MAX_LOCATION_ACCURACY_METERS", defaultCheckInLocationPolicy.maxAccuracyMeters, 1),
  };
  return { host, port, projectId, expoAccessToken, locationPolicy, corsAllowedOrigins: readCorsAllowedOrigins() };
}
