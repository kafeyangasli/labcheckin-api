import { randomUUID } from "node:crypto";
import { FieldValue, Timestamp, type DocumentSnapshot, type Firestore } from "firebase-admin/firestore";
import { ApiError } from "../middleware/errorHandler.ts";
import { isFirestoreDocumentId } from "../utils/documentId.ts";
import {
  CHECKOUT_DURATION_MS, createSnapCheckout, isOrderId, readMidtransStatus,
  verifyMidtransNotification, type PaymentStatus,
} from "./midtrans.service.ts";
import { enqueueFineNotification } from "./notificationJobs.ts";

const CHECKOUT_LEASE_MS = 60_000;
type ProviderStatus = NonNullable<Awaited<ReturnType<typeof readMidtransStatus>>>;
type CheckoutReservation =
  | { kind: "ready"; checkout: ReturnType<typeof checkoutResult> }
  | { kind: "new"; orderId: string; amount: number; leaseId: string }
  | { kind: "retry"; orderId: string; amount: number; leaseId: string; providerId: string | null };

function fineAlreadyPaid() {
  return new ApiError(409, "FINE_ALREADY_PAID", "This fine has already been paid.");
}

function checkoutInProgress() {
  return new ApiError(409, "CHECKOUT_IN_PROGRESS", "A checkout is already being prepared. Retry shortly.");
}

function requireStudent(profile: DocumentSnapshot) {
  if (profile.get("role") !== "student" || profile.get("requestedRole") !== "student") {
    throw new ApiError(403, "FORBIDDEN", "A student profile is required to access a payment order.");
  }
}

function readAmount(document: DocumentSnapshot): number {
  const amount: unknown = document.get("amount");
  if (typeof amount !== "number" || !Number.isSafeInteger(amount) || amount <= 0 || document.get("currency") !== "IDR") {
    throw new Error("The payment amount or currency is invalid.");
  }
  return amount;
}

function readAttemptStatus(attempt: DocumentSnapshot): PaymentStatus {
  const status: unknown = attempt.get("status");
  if (status !== "pending" && status !== "success" && status !== "failed") {
    throw new Error("The payment attempt has an invalid status.");
  }
  return status;
}

function storedProviderId(attempt: DocumentSnapshot) {
  const providerId: unknown = attempt.get("providerTransactionId");
  return typeof providerId === "string" ? providerId : null;
}

function attemptResult(orderId: string, fineId: string, status: PaymentStatus, paidAt: unknown) {
  return { orderId, fineId, status, paidAt: paidAt instanceof Timestamp ? paidAt.toDate().toISOString() : null };
}

function checkoutResult(orderId: string, fineId: string, amount: number, snapToken: string, redirectUrl: string) {
  return { orderId, fineId, amount, snapToken, redirectUrl, status: "pending" as const };
}

async function reserveCheckout(firestore: Firestore, studentId: string, fineId: string) {
  const fineRef = firestore.collection("fines").doc(fineId);
  const profileRef = firestore.collection("users").doc(studentId);
  const payments = firestore.collection("paymentTransactions");
  const newOrderId = `lc-${randomUUID()}`;
  const leaseId = randomUUID();

  return firestore.runTransaction<CheckoutReservation>(async (transaction) => {
    const [profile, fine] = await transaction.getAll(profileRef, fineRef);
    requireStudent(profile);
    if (!fine.exists || fine.get("studentId") !== studentId) {
      throw new ApiError(404, "NOT_FOUND", "Fine not found.");
    }
    const status: unknown = fine.get("status");
    if (status === "paid") throw fineAlreadyPaid();
    const amount = readAmount(fine);
    const now = fine.readTime.toMillis();
    const timestamp = FieldValue.serverTimestamp();
    const lease = { checkoutLeaseId: leaseId, checkoutLeaseExpiresAt: Timestamp.fromMillis(now + CHECKOUT_LEASE_MS) };

    if (status === "pending") {
      const orderId: unknown = fine.get("orderId");
      if (!isOrderId(orderId)) throw new Error("A pending fine has no order reference.");
      const attempt = await transaction.get(payments.doc(orderId));
      if (!attempt.exists || attempt.get("studentId") !== studentId || attempt.get("fineId") !== fineId ||
        readAmount(attempt) !== amount || readAttemptStatus(attempt) !== "pending") {
        throw new Error("The fine and active checkout do not match.");
      }

      const { snapToken, redirectUrl, checkoutExpiresAt, checkoutLeaseExpiresAt } = attempt.data() ?? {};
      if (typeof snapToken === "string" && typeof redirectUrl === "string" &&
        checkoutExpiresAt instanceof Timestamp && checkoutExpiresAt.toMillis() > now) {
        return { kind: "ready", checkout: checkoutResult(orderId, fineId, amount, snapToken, redirectUrl) };
      }
      if (checkoutLeaseExpiresAt instanceof Timestamp && checkoutLeaseExpiresAt.toMillis() > now) {
        throw checkoutInProgress();
      }

      transaction.update(attempt.ref, { ...lease, updatedAt: timestamp });
      return { kind: "retry", orderId, amount, leaseId, providerId: storedProviderId(attempt) };
    }

    if (status !== "unpaid" && status !== "failed") throw new Error("The fine has an invalid status.");
    const { sessionId, classId, labId, sessionTitle } = fine.data() ?? {};
    if (!isFirestoreDocumentId(sessionId) || !isFirestoreDocumentId(classId) || !isFirestoreDocumentId(labId)) {
      throw new Error("The fine has invalid session, class, or lab references.");
    }
    transaction.create(payments.doc(newOrderId), {
      ...lease,
      orderId: newOrderId,
      fineId,
      studentId,
      sessionId,
      classId,
      labId,
      sessionTitle: typeof sessionTitle === "string" ? sessionTitle : null,
      amount,
      currency: "IDR",
      status: "pending",
      snapToken: null,
      redirectUrl: null,
      checkoutExpiresAt: null,
      providerTransactionId: null,
      paidAt: null,
      createdAt: timestamp,
      updatedAt: timestamp,
    });
    transaction.update(fineRef, { orderId: newOrderId, status: "pending", updatedAt: timestamp });
    return { kind: "new", orderId: newOrderId, amount, leaseId };
  });
}

async function applyProviderStatus(
  firestore: Firestore, orderId: string, fineId: string, amount: number, provider: ProviderStatus,
) {
  const attemptRef = firestore.collection("paymentTransactions").doc(orderId);
  const fineRef = firestore.collection("fines").doc(fineId);
  return firestore.runTransaction(async (transaction) => {
    const [fine, attempt] = await transaction.getAll(fineRef, attemptRef);
    if (attempt.get("fineId") !== fineId || readAmount(attempt) !== amount) {
      throw new Error("The provider order does not match the payment attempt.");
    }
    const studentId: unknown = attempt.get("studentId");
    const sessionId: unknown = attempt.get("sessionId");
    if (!fine.exists || !isFirestoreDocumentId(studentId) || !isFirestoreDocumentId(sessionId) ||
      fine.get("studentId") !== studentId || fine.get("sessionId") !== sessionId || readAmount(fine) !== amount) {
      throw new Error("The payment attempt does not match its fine.");
    }
    const current = readAttemptStatus(attempt);
    const next = provider.status;
    if (!next || current === "success" || (current === "failed" && next !== "success")) {
      return attemptResult(orderId, fineId, current, attempt.get("paidAt"));
    }

    const timestamp = FieldValue.serverTimestamp();
    const providerTransactionId = provider.providerId ?? storedProviderId(attempt);
    if (next === current) {
      if (providerTransactionId !== storedProviderId(attempt)) {
        transaction.update(attemptRef, { providerTransactionId, updatedAt: timestamp });
      }
      return attemptResult(orderId, fineId, current, attempt.get("paidAt"));
    }

    const paidAt = next === "success"
      ? (provider.paidAtMillis === null ? attempt.readTime : Timestamp.fromMillis(provider.paidAtMillis)) : null;
    transaction.update(attemptRef, {
      status: next, providerTransactionId, paidAt, updatedAt: timestamp,
      checkoutLeaseId: null, checkoutLeaseExpiresAt: null,
    });

    if (fine.get("status") !== "paid") {
      if (next === "success") {
        // A verified older settlement can pay the fine. Preserve the first successful order thereafter.
        transaction.update(fine.ref, { status: "paid", orderId, paidAt, updatedAt: timestamp });
      } else if (fine.get("orderId") === orderId) {
        transaction.update(fine.ref, { status: "failed", updatedAt: timestamp });
      }
    }
    enqueueFineNotification(transaction, firestore, {
      type: next === "success" ? "payment_succeeded" : "payment_failed",
      fineId, orderId, recipientUid: studentId, sessionId,
    });
    return attemptResult(orderId, fineId, next, paidAt);
  });
}

export async function createPaymentCheckout(firestore: Firestore, studentId: string, fineId: string) {
  if (!isFirestoreDocumentId(studentId)) throw new ApiError(403, "FORBIDDEN", "A student profile is required.");

  let reservation = await reserveCheckout(firestore, studentId, fineId);
  if (reservation.kind === "ready") return reservation.checkout;
  if (reservation.kind === "retry") {
    const { orderId, amount, providerId } = reservation;
    const provider = await readMidtransStatus(orderId, amount, providerId);
    if (provider) {
      const result = await applyProviderStatus(firestore, orderId, fineId, amount, provider);
      if (result.status === "success") throw fineAlreadyPaid();
      if (result.status === "pending") {
        throw new ApiError(409, "PAYMENT_PENDING", "Midtrans is processing this order. Check its payment status.");
      }
      reservation = await reserveCheckout(firestore, studentId, fineId);
      if (reservation.kind === "ready") return reservation.checkout;
      if (reservation.kind === "retry") throw checkoutInProgress();
    }
    // Before payment method selection, Midtrans permits reissuing Snap for the same order.
  }

  const { orderId, amount, leaseId } = reservation;
  const checkoutExpiresAt = Timestamp.fromMillis(Date.now() + CHECKOUT_DURATION_MS);
  const { snapToken, redirectUrl } = await createSnapCheckout(orderId, amount);
  const attemptRef = firestore.collection("paymentTransactions").doc(orderId);
  const fineRef = firestore.collection("fines").doc(fineId);
  await firestore.runTransaction(async (transaction) => {
    const [fine, attempt] = await transaction.getAll(fineRef, attemptRef);
    if (fine.get("status") === "paid") throw fineAlreadyPaid();
    if (fine.get("orderId") !== orderId || attempt.get("status") !== "pending" ||
      attempt.get("checkoutLeaseId") !== leaseId) {
      throw checkoutInProgress();
    }
    transaction.update(attemptRef, {
      snapToken, redirectUrl, checkoutExpiresAt,
      checkoutLeaseId: null, checkoutLeaseExpiresAt: null, updatedAt: FieldValue.serverTimestamp(),
    });
  });
  return checkoutResult(orderId, fineId, amount, snapToken, redirectUrl);
}

export async function applyMidtransWebhook(firestore: Firestore, body: unknown) {
  const { orderId, amount, providerId } = verifyMidtransNotification(body);
  const attempt = await firestore.collection("paymentTransactions").doc(orderId).get();
  if (!attempt.exists) return;
  if (readAmount(attempt) !== amount) {
    throw new ApiError(400, "VALIDATION_ERROR", "The Midtrans amount does not match the order.");
  }
  if (readAttemptStatus(attempt) === "success") return;
  const fineId: unknown = attempt.get("fineId");
  if (!isFirestoreDocumentId(fineId)) throw new Error("The payment attempt has no fine reference.");
  // The signature covers the order and amount. Fetch the status itself from Midtrans.
  const provider = await readMidtransStatus(orderId, amount, storedProviderId(attempt) ?? providerId);
  if (!provider) throw new ApiError(503, "SERVICE_UNAVAILABLE", "Midtrans has not confirmed the order yet.");
  await applyProviderStatus(firestore, orderId, fineId, amount, provider);
}

export async function getPaymentStatus(firestore: Firestore, studentId: string, orderId: string) {
  if (!isFirestoreDocumentId(studentId)) throw new ApiError(403, "FORBIDDEN", "A student profile is required.");
  const [profile, attempt] = await firestore.getAll(
    firestore.collection("users").doc(studentId),
    firestore.collection("paymentTransactions").doc(orderId),
  );
  requireStudent(profile);
  if (!attempt.exists || attempt.get("studentId") !== studentId) {
    throw new ApiError(404, "NOT_FOUND", "Payment order not found.");
  }
  const fineId: unknown = attempt.get("fineId");
  if (!isFirestoreDocumentId(fineId)) throw new Error("The payment attempt has no fine reference.");
  const status = readAttemptStatus(attempt);
  if (status !== "success") {
    const amount = readAmount(attempt);
    const provider = await readMidtransStatus(orderId, amount, storedProviderId(attempt));
    if (provider) return applyProviderStatus(firestore, orderId, fineId, amount, provider);
  }
  return attemptResult(orderId, fineId, status, attempt.get("paidAt"));
}
