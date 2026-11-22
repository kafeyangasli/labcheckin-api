import { isIP } from "node:net";

export class EnvironmentError extends Error {}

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

  return { host, port, projectId, expoAccessToken };
}
