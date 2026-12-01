import { createHash, timingSafeEqual } from "node:crypto";
import { ApiError } from "../middleware/errorHandler.ts";
import { isFirestoreDocumentId } from "../utils/documentId.ts";

const SNAP_ORIGIN = "https://app.sandbox.midtrans.com";
const STATUS_ORIGIN = "https://api.sandbox.midtrans.com";
const CHECKOUT_MINUTES = 30;
export const CHECKOUT_DURATION_MS = CHECKOUT_MINUTES * 60_000;

export type PaymentStatus = "pending" | "success" | "failed";

export function isOrderId(value: unknown): value is string {
  return isFirestoreDocumentId(value) && /^[a-zA-Z0-9_~.-]{1,50}$/.test(value);
}

function isProviderTransactionId(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
}

function readServerKey() {
  const serverKey = process.env.MIDTRANS_SERVER_KEY?.trim();
  if (!serverKey) {
    throw new ApiError(503, "SERVICE_UNAVAILABLE", "Midtrans Sandbox is not configured.");
  }
  return serverKey;
}

function readSignatureSecretKey() {
  const signatureSecretKey = process.env.MIDTRANS_SIGNATURE_SECRET_KEY?.trim();
  if (!signatureSecretKey) {
    throw new ApiError(503, "SERVICE_UNAVAILABLE", "Midtrans Sandbox webhook verification is not configured.");
  }
  return signatureSecretKey;
}

function unavailable() {
  return new ApiError(502, "PAYMENT_PROVIDER_ERROR", "Midtrans Sandbox could not confirm the request.");
}

function amountInIdr(value: unknown) {
  if (typeof value !== "string" || !/^\d+(?:\.0+)?$/.test(value)) return null;
  const amount = Number(value);
  return Number.isSafeInteger(amount) && amount > 0 ? amount : null;
}

export function verifyMidtransNotification(body: unknown) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new ApiError(400, "VALIDATION_ERROR", "Send a Midtrans notification object.");
  }
  const { order_id: orderId, status_code: statusCode, gross_amount: grossAmount,
    signature_key: signature, transaction_id: providerId } = body as Record<string, unknown>;
  const amount = amountInIdr(grossAmount);
  if (!isOrderId(orderId) || typeof statusCode !== "string" || !/^\d{3}$/.test(statusCode) || amount === null) {
    throw new ApiError(400, "VALIDATION_ERROR", "The Midtrans order or amount is invalid.");
  }
  const expected = createHash("sha512")
    .update(`${orderId}${statusCode}${grossAmount}${readSignatureSecretKey()}`)
    .digest();
  if (typeof signature !== "string" || !/^[a-fA-F0-9]{128}$/.test(signature) ||
    !timingSafeEqual(expected, Buffer.from(signature, "hex"))) {
    throw new ApiError(401, "UNAUTHENTICATED", "The Midtrans notification signature is invalid.");
  }
  return { orderId, amount, providerId: isProviderTransactionId(providerId) ? providerId : null };
}

async function requestMidtrans(url: string, body?: object) {
  const authorization = `Basic ${Buffer.from(`${readServerKey()}:`).toString("base64")}`;
  try {
    const response = await fetch(url, {
      method: body ? "POST" : "GET",
      headers: { Authorization: authorization, Accept: "application/json", "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
      redirect: "error",
      signal: AbortSignal.timeout(8_000),
    });
    const data: unknown = await response.json();
    if (!data || typeof data !== "object" || Array.isArray(data)) throw unavailable();
    return { status: response.status, ok: response.ok, data: data as Record<string, unknown> };
  } catch {
    throw unavailable();
  }
}

export async function createSnapCheckout(orderId: string, amount: number) {
  const { ok, data } = await requestMidtrans(`${SNAP_ORIGIN}/snap/v1/transactions`, {
    transaction_details: { order_id: orderId, gross_amount: amount },
    page_expiry: { duration: CHECKOUT_MINUTES, unit: "minute" },
  });
  const { token, redirect_url: redirectUrl } = data;
  if (!ok || typeof token !== "string" || !token || typeof redirectUrl !== "string" ||
    !redirectUrl.startsWith(`${SNAP_ORIGIN}/snap/`)) {
    throw unavailable();
  }
  return { snapToken: token, redirectUrl };
}

export async function closeSnapCheckout(token: string) {
  const { ok, data } = await requestMidtrans(
    `${SNAP_ORIGIN}/snap/v1/transactions/${encodeURIComponent(token)}/cancel`, {},
  );
  return (ok && typeof data.canceled_at === "string") ||
    (Array.isArray(data.error_messages) && data.error_messages.includes("token already canceled"));
}

export async function expireMidtransPayment(orderId: string) {
  await requestMidtrans(`${STATUS_ORIGIN}/v2/${encodeURIComponent(orderId)}/expire`, {});
}

function mapStatus(transactionStatus: string, fraudStatus: unknown): PaymentStatus | null {
  switch (transactionStatus) {
    case "settlement":
    case "capture":
      return fraudStatus == null || fraudStatus === "accept" ? "success" : "pending";
    case "pending":
    case "deny":
      return "pending";
    case "cancel":
    case "expire":
      return "failed";
    default:
      return null;
  }
}

function parsePaymentTime(value: unknown) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value)) return null;
  const millis = Date.parse(`${value.replace(" ", "T")}+07:00`);
  return Number.isFinite(millis) ? millis : null;
}

export async function readMidtransStatus(orderId: string, expectedAmount: number, providerId: string | null = null) {
  let response = await requestMidtrans(`${STATUS_ORIGIN}/v2/${encodeURIComponent(orderId)}/status`);
  const missing = () => (response.ok || response.status === 404) && response.data.status_code === "404";
  if (missing() && isProviderTransactionId(providerId)) {
    response = await requestMidtrans(`${STATUS_ORIGIN}/v2/${encodeURIComponent(providerId)}/status`);
  }
  if (missing()) return null;

  const { data, ok } = response;
  if (!ok || data.order_id !== orderId || amountInIdr(data.gross_amount) !== expectedAmount ||
    (data.currency != null && data.currency !== "IDR") || typeof data.transaction_status !== "string") {
    throw unavailable();
  }
  const status = mapStatus(data.transaction_status, data.fraud_status);
  const paidAt = data.transaction_status === "capture" ? data.transaction_time : data.settlement_time;
  return {
    status,
    transactionStatus: data.transaction_status,
    canRetrySnap: data.transaction_status === "deny" || (
      (data.transaction_status === "pending" || data.transaction_status === "capture") && data.fraud_status === "deny"
    ),
    providerId: isProviderTransactionId(data.transaction_id) ? data.transaction_id : null,
    paidAtMillis: status === "success" ? parsePaymentTime(paidAt) : null,
  };
}
