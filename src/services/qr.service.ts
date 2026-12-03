import {
  Timestamp,
  type DocumentReference,
  type DocumentSnapshot,
  type Firestore,
  type Transaction,
} from "firebase-admin/firestore";
import { ApiError } from "../middleware/errorHandler.ts";
import { createQrToken, digestQrToken, isQrToken, matchesQrToken } from "../utils/crypto.ts";
import { isFirestoreDocumentId } from "../utils/documentId.ts";

const QR_PAYLOAD_VERSION = 1;
const QR_TTL_SECONDS = 15 * 60;

function activeQrRef(sessionRef: DocumentReference) {
  return sessionRef.collection("qrTokens").doc("active");
}

function invalidQr() {
  return new ApiError(400, "QR_INVALID", "The QR code is invalid or has been replaced.");
}

export function requireOpenSession(session: DocumentSnapshot, course: DocumentSnapshot) {
  if (session.get("isArchived") !== false) {
    throw new ApiError(409, "SESSION_ARCHIVED", "The session is inactive.");
  }
  if (course.get("isArchived") !== false) {
    throw new ApiError(409, "CLASS_ARCHIVED", "The class is inactive.");
  }

  const status = session.get("status");
  if (status === "closed") {
    throw new ApiError(409, "SESSION_CLOSED", "The session is closed.");
  }
  if (status !== "open") {
    throw new ApiError(409, "SESSION_NOT_OPEN", "The session is not open.");
  }
}

export function readQrToken(qrPayload: unknown, sessionId: string): string {
  if (typeof qrPayload !== "string") throw invalidQr();

  let payload: unknown;
  try {
    payload = JSON.parse(qrPayload);
  } catch {
    throw invalidQr();
  }

  if (
    payload === null ||
    typeof payload !== "object" ||
    Object.keys(payload).length !== 3 ||
    !("v" in payload) || payload.v !== QR_PAYLOAD_VERSION ||
    !("sessionId" in payload) || !isFirestoreDocumentId(payload.sessionId) ||
    !("token" in payload) || !isQrToken(payload.token)
  ) {
    throw invalidQr();
  }
  if (payload.sessionId !== sessionId) {
    throw new ApiError(400, "QR_SESSION_MISMATCH", "The QR code belongs to a different session.");
  }

  return payload.token;
}

export async function verifyActiveQr(
  transaction: Transaction,
  sessionRef: DocumentReference,
  token: string,
) {
  const active = await transaction.get(activeQrRef(sessionRef));
  if (!matchesQrToken(token, active.get("tokenDigest"))) {
    throw invalidQr();
  }

  const expiresAt: unknown = active.get("expiresAt");
  if (!(expiresAt instanceof Timestamp)) {
    throw invalidQr();
  }
  if (expiresAt.valueOf() <= active.readTime.valueOf()) {
    throw new ApiError(410, "QR_EXPIRED", "The QR code has expired.");
  }
}

export async function getOrIssueQr(
  firestore: Firestore,
  assistantUid: string,
  sessionId: string,
  mode: "issue" | "restore",
) {
  if (!isFirestoreDocumentId(assistantUid)) {
    throw new ApiError(403, "FORBIDDEN", "An assistant profile is required to issue a QR code.");
  }

  const profileRef = firestore.collection("users").doc(assistantUid);
  const sessionRef = firestore.collection("sessions").doc(sessionId);
  const activeTokenRef = activeQrRef(sessionRef);

  return firestore.runTransaction(async (transaction) => {
    const profile = await transaction.get(profileRef);
    if (profile.get("role") !== "assistant" || profile.get("requestedRole") !== "assistant") {
      throw new ApiError(403, "FORBIDDEN", "An assistant profile is required to issue a QR code.");
    }

    const session = await transaction.get(sessionRef);
    if (!session.exists) {
      throw new ApiError(404, "NOT_FOUND", "Session not found.");
    }
    const classId: unknown = session.get("classId");
    if (!isFirestoreDocumentId(classId)) {
      throw new Error("Session has an invalid class reference.");
    }
    const course = await transaction.get(firestore.collection("classes").doc(classId));
    if (!course.exists) {
      throw new ApiError(404, "NOT_FOUND", "Session class not found.");
    }
    if (course.get("assistantId") !== assistantUid) {
      throw new ApiError(403, "FORBIDDEN", "Only the assigned assistant can issue a QR code.");
    }
    requireOpenSession(session, course);

    // The transaction coordinates concurrent issuance and supplies Firestore's clock.
    const active = await transaction.get(activeTokenRef);
    const { readTime } = active;
    const activeExpiry: unknown = active.get("expiresAt");
    const activeToken: unknown = active.get("token");
    const canReuse =
      activeExpiry instanceof Timestamp &&
      activeExpiry.valueOf() > readTime.valueOf() &&
      isQrToken(activeToken) &&
      matchesQrToken(activeToken, active.get("tokenDigest"));
    if (!canReuse && mode === "restore") return null;

    const token = canReuse ? activeToken : createQrToken();
    const expiresAt = canReuse
      ? activeExpiry
      : new Timestamp(readTime.seconds + QR_TTL_SECONDS, readTime.nanoseconds);
    if (!canReuse) {
      transaction.set(activeTokenRef, {
        token,
        tokenDigest: digestQrToken(token).toString("hex"),
        expiresAt,
      });
    }

    return {
      sessionId,
      qrPayload: JSON.stringify({ v: QR_PAYLOAD_VERSION, sessionId, token }),
      expiresAt: expiresAt.toDate().toISOString(),
      ...(mode === "restore" && { validForMs: Math.floor(expiresAt.toMillis() - readTime.toMillis()) }),
    };
  });
}
