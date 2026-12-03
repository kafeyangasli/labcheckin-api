import { randomUUID } from "node:crypto";
import { FieldValue, Timestamp, type DocumentSnapshot, type Firestore } from "firebase-admin/firestore";
import { ApiError } from "../middleware/errorHandler.ts";
import { isFirestoreDocumentId } from "../utils/documentId.ts";
import {
  CHECKOUT_DURATION_MS, closeSnapCheckout, createSnapCheckout, expireMidtransPayment, isOrderId, readMidtransStatus,
  verifyMidtransNotification, type PaymentStatus,
} from "./midtrans.service.ts";
import { enqueueFineNotification } from "./notificationJobs.ts";

const CHECKOUT_LEASE_MS = 60_000;
const RECONCILIATION_LEASE_MS = 120_000;
const MAX_RECONCILIATION_ATTEMPTS = 8;
const RECONCILIATION_POLL_MS = 15_000;
type ProviderStatus = NonNullable<Awaited<ReturnType<typeof readMidtransStatus>>>;
type PreviousCheckout = {
  orderId: string; amount: number; providerId: string | null; snapToken: string | null; pageExpired: boolean;
};
type CheckoutReservation =
  | { kind: "ready"; checkout: ReturnType<typeof checkoutResult> }
  | { kind: "new"; orderId: string; amount: number; leaseId: string }
  | ({ kind: "retry"; leaseId: string; checkout: ReturnType<typeof checkoutResult> | null; failed: boolean } & PreviousCheckout)
  | ({ kind: "prior" } & PreviousCheckout);

function fineAlreadyPaid() {
  return new ApiError(409, "FINE_ALREADY_PAID", "This fine has already been paid.");
}

function checkoutInProgress() {
  return new ApiError(409, "CHECKOUT_IN_PROGRESS", "A checkout is already being prepared. Retry shortly.");
}

function paymentPending() {
  return new ApiError(409, "PAYMENT_PENDING", "Midtrans has not confirmed that the previous order can be replaced.");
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

function previousCheckout(attempt: DocumentSnapshot, amount: number, now: number): PreviousCheckout {
  const { snapToken, checkoutExpiresAt } = attempt.data() ?? {};
  return {
    orderId: attempt.id, amount, providerId: storedProviderId(attempt),
    snapToken: typeof snapToken === "string" ? snapToken : null,
    // Old builds started the local timer before the provider request.
    pageExpired: checkoutExpiresAt instanceof Timestamp && checkoutExpiresAt.toMillis() + 60_000 <= now,
  };
}

function canReplaceOrder(provider: ProviderStatus, snapClosed: boolean) {
  return provider.transactionStatus === "expire" ||
    (snapClosed && (provider.transactionStatus === "cancel" || provider.canRetrySnap));
}

async function releaseCheckoutLease(firestore: Firestore, orderId: string, leaseId: string) {
  const attempt = firestore.collection("paymentTransactions").doc(orderId);
  await firestore.runTransaction(async (transaction) => {
    const current = await transaction.get(attempt);
    if (current.get("checkoutLeaseId") === leaseId) {
      transaction.update(attempt, {
        checkoutLeaseId: null, checkoutLeaseExpiresAt: null, updatedAt: FieldValue.serverTimestamp(),
      });
    }
  });
}

async function verifyPreviousCheckout(checkout: PreviousCheckout) {
  const { orderId, amount, providerId, snapToken, pageExpired } = checkout;
  let provider = await readMidtransStatus(orderId, amount, providerId);
  let snapClosed = false;
  if (provider && pageExpired && snapToken && (provider.canRetrySnap || provider.transactionStatus === "cancel")) {
    snapClosed = await closeSnapCheckout(snapToken);
    if (snapClosed) provider = await readMidtransStatus(orderId, amount, provider.providerId ?? providerId);
  }
  return { provider, snapClosed };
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
    if (status !== "unpaid" && status !== "failed" && status !== "pending") {
      throw new Error("The fine has an invalid status.");
    }
    const amount = readAmount(fine);
    const now = fine.readTime.toMillis();
    const timestamp = FieldValue.serverTimestamp();
    const lease = { checkoutLeaseId: leaseId, checkoutLeaseExpiresAt: Timestamp.fromMillis(now + CHECKOUT_LEASE_MS) };

    const orderId: unknown = fine.get("orderId");
    const previous = await transaction.get(payments.where("fineId", "==", fineId));
    const prior = previous.docs.find((attempt) =>
      attempt.id !== orderId && attempt.get("replacementCleared") !== true,
    );
    if (prior) {
      if (!isOrderId(prior.id) || prior.get("studentId") !== studentId || readAmount(prior) !== amount) {
        throw new Error("A prior checkout does not match its fine.");
      }
      return { kind: "prior", ...previousCheckout(prior, amount, now) };
    }

    if (status === "pending" || status === "failed") {
      if (!isOrderId(orderId)) throw new Error("The fine has no order reference.");
      const attempt = await transaction.get(payments.doc(orderId));
      if (!attempt.exists || attempt.get("studentId") !== studentId || attempt.get("fineId") !== fineId ||
        readAmount(attempt) !== amount || readAttemptStatus(attempt) !== status) {
        throw new Error("The fine and active checkout do not match.");
      }

      const { snapToken, redirectUrl, checkoutExpiresAt, checkoutLeaseExpiresAt } = attempt.data() ?? {};
      const checkout = typeof snapToken === "string" && typeof redirectUrl === "string" &&
        checkoutExpiresAt instanceof Timestamp && checkoutExpiresAt.toMillis() > now
        ? checkoutResult(orderId, fineId, amount, snapToken, redirectUrl) : null;
      if (status === "pending" && checkout) return { kind: "ready", checkout };

      if (attempt.get("replacementCleared") !== true) {
        if (checkoutLeaseExpiresAt instanceof Timestamp && checkoutLeaseExpiresAt.toMillis() > now) {
          throw checkoutInProgress();
        }
        transaction.update(attempt.ref, { ...lease, updatedAt: timestamp });
        return {
          kind: "retry", ...previousCheckout(attempt, amount, now), leaseId, checkout, failed: status === "failed",
        };
      }
    }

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
  snapClosed = false,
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
    const replacementCleared = canReplaceOrder(provider, snapClosed);
    const next = replacementCleared ? "failed" : provider.status === "failed" ? "pending" : provider.status;
    if (!next || current === "success") {
      return attemptResult(orderId, fineId, current, attempt.get("paidAt"));
    }

    const timestamp = FieldValue.serverTimestamp();
    const providerTransactionId = provider.providerId ?? storedProviderId(attempt);
    if (current === "failed" && next === "pending") {
      // Older versions marked a single declined Snap attempt as a failed order.
      if (fine.get("status") !== "failed" || fine.get("orderId") !== orderId ||
        attempt.get("replacementCleared") === true || (!provider.canRetrySnap && provider.transactionStatus !== "pending")) {
        return attemptResult(orderId, fineId, current, attempt.get("paidAt"));
      }
      transaction.update(attemptRef, {
        status: "pending", providerTransactionId, failurePreviouslyNotified: true, updatedAt: timestamp,
      });
      transaction.update(fineRef, { status: "pending", updatedAt: timestamp });
      return attemptResult(orderId, fineId, "pending", null);
    }
    if (next === current) {
      if (replacementCleared || providerTransactionId !== storedProviderId(attempt)) {
        transaction.update(attemptRef, {
          providerTransactionId, updatedAt: timestamp,
          ...(replacementCleared ? { replacementCleared, checkoutLeaseId: null, checkoutLeaseExpiresAt: null } : {}),
        });
      }
      return attemptResult(orderId, fineId, current, attempt.get("paidAt"));
    }

    const paidAt = next === "success"
      ? (provider.paidAtMillis === null ? attempt.readTime : Timestamp.fromMillis(provider.paidAtMillis)) : null;
    const alreadyPaid = fine.get("status") === "paid";
    const otherOrderId: unknown = fine.get("orderId");
    const duplicateSettlement = alreadyPaid && next === "success" && isOrderId(otherOrderId) && otherOrderId !== orderId;
    const superseded = !alreadyPaid && next === "success" && isOrderId(otherOrderId) && otherOrderId !== orderId
      ? await transaction.get(attemptRef.parent.doc(otherOrderId)) : null;
    transaction.update(attemptRef, {
      status: next, providerTransactionId, paidAt, updatedAt: timestamp,
      replacementCleared,
      checkoutLeaseId: null, checkoutLeaseExpiresAt: null,
      ...(duplicateSettlement ? { duplicateSettlementOf: otherOrderId } : {}),
    });

    if (duplicateSettlement && fine.get("paymentReconciliationRequired") !== true) {
      transaction.update(fineRef, { paymentReconciliationRequired: true, updatedAt: timestamp });
    }
    if (!alreadyPaid) {
      if (next === "success") {
        // A verified older settlement can pay the fine. Preserve the first successful order thereafter.
        const needsReconciliation = superseded?.exists && superseded.get("replacementCleared") !== true;
        transaction.update(fine.ref, {
          status: "paid", orderId, paidAt, updatedAt: timestamp,
          ...(needsReconciliation ? { paymentReconciliationRequired: true } : {}),
        });
        if (needsReconciliation && superseded.get("fineId") === fineId && superseded.get("studentId") === studentId) {
          transaction.update(superseded.ref, {
            supersededBySettlement: orderId, reconcileAfter: timestamp, reconcileAttempts: 0,
          });
        }
      } else if (fine.get("orderId") === orderId) {
        transaction.update(fine.ref, { status: "failed", updatedAt: timestamp });
      }
      if (next === "success" || (otherOrderId === orderId && attempt.get("failurePreviouslyNotified") !== true)) {
        enqueueFineNotification(transaction, firestore, {
          type: next === "success" ? "payment_succeeded" : "payment_failed",
          fineId, orderId, recipientUid: studentId, sessionId,
        });
      }
    }
    return attemptResult(orderId, fineId, next, paidAt);
  });
}

export async function reconcileSupersededCheckouts(firestore: Firestore) {
  const due = await firestore.collection("paymentTransactions")
    .where("reconcileAfter", "<=", Timestamp.now()).orderBy("reconcileAfter").limit(3).get();
  const results = await Promise.allSettled(due.docs.map(async ({ ref }) => {
    const lease = await firestore.runTransaction(async (transaction) => {
      const attempt = await transaction.get(ref);
      const { fineId, studentId, supersededBySettlement, reconcileAfter, reconcileAttempts } = attempt.data() ?? {};
      const now = attempt.readTime.toMillis();
      if (!(reconcileAfter instanceof Timestamp) || reconcileAfter.toMillis() > now) return null;
      if (!isFirestoreDocumentId(fineId) || !isOrderId(supersededBySettlement) ||
        typeof reconcileAttempts !== "number") throw new Error("Invalid payment reconciliation record.");
      if (reconcileAttempts >= MAX_RECONCILIATION_ATTEMPTS) {
        transaction.update(ref, { reconcileAfter: FieldValue.delete(), reconciliationStatus: "manual_review" });
        return null;
      }
      const fine = await transaction.get(firestore.collection("fines").doc(fineId));
      if (fine.get("status") !== "paid" || fine.get("orderId") !== supersededBySettlement ||
        fine.get("studentId") !== studentId || readAmount(fine) !== readAmount(attempt)) {
        throw new Error("A superseded checkout could not be matched to its paid fine.");
      }
      const leaseUntil = Timestamp.fromMillis(now + RECONCILIATION_LEASE_MS);
      const attempts = reconcileAttempts + 1;
      transaction.update(ref, { reconcileAfter: leaseUntil, reconcileAttempts: attempts });
      return { fineId, attempt, leaseUntil, attempts };
    });
    if (!lease) return;

    const { fineId, attempt, leaseUntil, attempts } = lease;
    let closed = readAttemptStatus(attempt) === "success" || attempt.get("replacementCleared") === true;
    try {
      if (!closed) {
        const { orderId, amount, providerId, snapToken } = previousCheckout(attempt, readAmount(attempt), 0);
        let provider = await readMidtransStatus(orderId, amount, providerId);
        let snapClosed = false;
        if (provider?.status !== "success" && provider?.transactionStatus !== "expire") {
          if (snapToken) snapClosed = await closeSnapCheckout(snapToken);
          if (provider?.transactionStatus === "pending") await expireMidtransPayment(orderId);
          provider = await readMidtransStatus(orderId, amount, provider?.providerId ?? providerId);
          // A confirmed Snap cancellation and no Core transaction also closes the checkout.
          if (snapClosed && !provider) {
            provider = { status: "failed", transactionStatus: "cancel", canRetrySnap: false, providerId, paidAtMillis: null };
          }
        }
        if (provider) {
          const result = await applyProviderStatus(firestore, orderId, fineId, amount, provider, snapClosed);
          closed = result.status === "success" || canReplaceOrder(provider, snapClosed);
        }
      }
    } finally {
      await firestore.runTransaction(async (transaction) => {
        const current = await transaction.get(ref);
        const dueAt: unknown = current.get("reconcileAfter");
        if (!(dueAt instanceof Timestamp) || !dueAt.isEqual(leaseUntil)) return;
        const needsReview = !closed && attempts >= MAX_RECONCILIATION_ATTEMPTS;
        transaction.update(ref, {
          reconcileAfter: closed || needsReview ? FieldValue.delete()
            : Timestamp.fromMillis(current.readTime.toMillis() + Math.min(15, 2 ** attempts) * 60_000),
          reconciliationStatus: needsReview ? "manual_review" : closed ? "verified" : "retry_scheduled",
        });
      });
    }
  }));
  if (results.some(({ status }) => status === "rejected")) {
    throw new Error("One or more superseded checkouts could not be reconciled.");
  }
}

export function startSupersededCheckoutWorker(firestore: Firestore) {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  async function poll() {
    try {
      await reconcileSupersededCheckouts(firestore);
    } catch {
      console.error("The payment worker could not reconcile one or more superseded checkouts.");
    } finally {
      if (!stopped) timer = setTimeout(() => void poll(), RECONCILIATION_POLL_MS).unref();
    }
  }
  void poll();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}

export async function createPaymentCheckout(firestore: Firestore, studentId: string, fineId: string) {
  if (!isFirestoreDocumentId(studentId)) throw new ApiError(403, "FORBIDDEN", "A student profile is required.");

  let reservation = await reserveCheckout(firestore, studentId, fineId);
  // Old data can have more than one order. Never expose a new link while a prior order is unverified.
  for (let checked = 0; reservation.kind === "prior" && checked < 3; checked++) {
    const { orderId, amount } = reservation;
    const { provider, snapClosed } = await verifyPreviousCheckout(reservation);
    if (!provider) throw paymentPending();
    const result = await applyProviderStatus(firestore, orderId, fineId, amount, provider, snapClosed);
    if (result.status === "success") throw fineAlreadyPaid();
    if (!canReplaceOrder(provider, snapClosed)) throw paymentPending();
    reservation = await reserveCheckout(firestore, studentId, fineId);
  }
  if (reservation.kind === "prior") throw paymentPending();
  if (reservation.kind === "ready") return reservation.checkout;
  if (reservation.kind === "retry") {
    const { orderId, amount, checkout, failed, leaseId } = reservation;
    const { provider, snapClosed } = await verifyPreviousCheckout(reservation);
    if (provider) {
      const result = await applyProviderStatus(firestore, orderId, fineId, amount, provider, snapClosed);
      if (result.status === "success") throw fineAlreadyPaid();
      if (!canReplaceOrder(provider, snapClosed)) {
        await releaseCheckoutLease(firestore, orderId, leaseId);
        if (checkout && provider.canRetrySnap) return checkout;
        throw paymentPending();
      }
      const replacement = await reserveCheckout(firestore, studentId, fineId);
      if (replacement.kind === "ready") return replacement.checkout;
      if (replacement.kind !== "new") throw checkoutInProgress();
      reservation = replacement;
    } else if (failed || snapClosed) {
      await releaseCheckoutLease(firestore, orderId, leaseId);
      throw paymentPending();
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

export async function getStoredPaymentStatus(firestore: Firestore, studentId: string, orderId: string) {
  if (!isFirestoreDocumentId(studentId)) throw new ApiError(403, "FORBIDDEN", "A student profile is required.");
  return firestore.runTransaction(async (transaction) => {
    const [profile, attempt] = await transaction.getAll(
      firestore.collection("users").doc(studentId),
      firestore.collection("paymentTransactions").doc(orderId),
    );
    requireStudent(profile);
    if (!attempt.exists || attempt.get("studentId") !== studentId) {
      throw new ApiError(404, "NOT_FOUND", "Payment order not found.");
    }
    const fineId: unknown = attempt.get("fineId");
    if (!isFirestoreDocumentId(fineId)) throw new Error("The payment attempt has no fine reference.");
    return attemptResult(orderId, fineId, readAttemptStatus(attempt), attempt.get("paidAt"));
  }, { readOnly: true });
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
