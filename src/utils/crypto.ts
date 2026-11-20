import { Buffer } from "node:buffer";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

const QR_TOKEN_BYTES = 32;
const QR_TOKEN_LENGTH = Math.ceil(QR_TOKEN_BYTES * 8 / 6);

export function createQrToken(): string {
  return randomBytes(QR_TOKEN_BYTES).toString("base64url");
}

export function isQrToken(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length === QR_TOKEN_LENGTH &&
    Buffer.from(value, "base64url").toString("base64url") === value
  );
}

export function digestQrToken(token: string): Buffer {
  return createHash("sha256").update(token, "utf8").digest();
}

export function matchesQrToken(token: string, storedDigest: unknown): boolean {
  if (typeof storedDigest !== "string" || storedDigest.length !== 64 || /[^0-9a-f]/u.test(storedDigest)) {
    return false;
  }

  return timingSafeEqual(digestQrToken(token), Buffer.from(storedDigest, "hex"));
}
