import { randomUUID } from "node:crypto";
import {
  FieldValue, Timestamp, type DocumentReference, type DocumentSnapshot, type Firestore, type Transaction,
} from "firebase-admin/firestore";
import { deviceTokens, readDevice, recipientDevices } from "./deviceTokens.service.ts";
import { createExpoPushService, type PushTarget } from "./expoPush.service.ts";
import { NOTIFICATION_JOBS, type Delivery, type NotificationJob } from "./notificationJobs.ts";
import { expandDueSessionNotifications } from "./sessionNotificationFanout.ts";

const POLL_MS = 5_000;
const LEASE_MS = 120_000;
const MIN_LEASE_BEFORE_EXPO_MS = 35_000;
const MAX_SEND_ATTEMPTS = 5;
const MAX_RECEIPT_ATTEMPTS = 16;
const MAX_JOB_CLAIMS = 40;
const FIRST_RECEIPT_DELAY_MS = 15 * 60_000;
const RECEIPT_WINDOW_MS = 23 * 60 * 60_000;

type Claim = { ref: DocumentReference; leaseId: string; job: NotificationJob };
type ExpoService = ReturnType<typeof createExpoPushService>;

function isDue(timestamp: Timestamp, now: number) {
  return timestamp.toMillis() <= now;
}

function backoff(attempt: number, initialMs: number, maxMs: number, jitter: number) {
  return Math.min(maxMs, initialMs * (2 ** Math.max(0, attempt - 1) + jitter));
}

function progress(transaction: Transaction, ref: DocumentReference, deliveries: Delivery[]) {
  const waiting = deliveries.filter(({ status }) => status === "expo_accepted" || status === "pending");
  const accepted = deliveries.some(({ status }) => status === "provider_accepted");
  const failed = deliveries.some(({ status }) => status === "failed");
  let status: NotificationJob["status"];
  if (waiting.some((delivery) => delivery.status === "expo_accepted")) status = "awaiting_receipts";
  else if (waiting.length) status = "retry_scheduled";
  else if (accepted) status = failed ? "partial_failure" : "provider_accepted";
  else status = failed ? "failed" : "no_devices";

  const dueTimes = waiting.map(({ nextAttemptAt }) => nextAttemptAt.toMillis());
  transaction.update(ref, {
    status,
    deliveries,
    leaseId: null,
    lastError: deliveries.find(({ lastError }) => lastError !== null)?.lastError ?? null,
    nextAttemptAt: dueTimes.length ? Timestamp.fromMillis(Math.min(...dueTimes)) : FieldValue.delete(),
    updatedAt: FieldValue.serverTimestamp(),
  });
}

async function claimJob(firestore: Firestore, ref: DocumentReference): Promise<Claim | null> {
  const leaseId = randomUUID();
  return firestore.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(ref);
    const job = snapshot.data() as NotificationJob | undefined;
    const now = snapshot.readTime.toMillis();
    if (!job?.nextAttemptAt || !isDue(job.nextAttemptAt, now)) return null;

    if (job.attempts >= MAX_JOB_CLAIMS) {
      const deliveries = job.deliveries?.map((delivery): Delivery =>
        delivery.status === "pending" || delivery.status === "expo_accepted"
          ? { ...delivery, status: "failed", lastError: "JOB_CLAIM_LIMIT" }
          : delivery,
      );
      if (deliveries?.length) {
        progress(transaction, ref, deliveries);
      } else {
        transaction.update(ref, {
          status: "failed", lastError: "JOB_CLAIM_LIMIT", leaseId: null,
          nextAttemptAt: FieldValue.delete(), updatedAt: FieldValue.serverTimestamp(),
        });
      }
      return null;
    }

    transaction.update(ref, {
      leaseId,
      attempts: job.attempts + 1,
      nextAttemptAt: Timestamp.fromMillis(now + LEASE_MS),
      updatedAt: FieldValue.serverTimestamp(),
    });
    return { ref, leaseId, job };
  });
}

function withLease<T>(
  firestore: Firestore,
  claim: Claim,
  apply: (transaction: Transaction, job: NotificationJob, now: number) => T | Promise<T>,
): Promise<T | null> {
  return firestore.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(claim.ref);
    const job = snapshot.data() as NotificationJob | undefined;
    const now = snapshot.readTime.toMillis();
    if (!job?.nextAttemptAt || job.leaseId !== claim.leaseId || isDue(job.nextAttemptAt, now)) return null;
    return apply(transaction, job, now);
  });
}

function saveBeforeRequest(
  transaction: Transaction,
  ref: DocumentReference,
  status: "sending" | "awaiting_receipts",
  deliveries: Delivery[],
  now: number,
) {
  transaction.update(ref, {
    status,
    deliveries,
    nextAttemptAt: Timestamp.fromMillis(now + LEASE_MS),
    updatedAt: FieldValue.serverTimestamp(),
  });
}

async function saveResults(firestore: Firestore, claim: Claim, deliveries: Delivery[]) {
  await withLease(firestore, claim, async (transaction, job) => {
    const invalid = deliveries.filter(({ lastError }) => lastError === "DeviceNotRegistered");
    if (invalid.length) {
      const devices = deviceTokens(firestore);
      const current = await transaction.getAll(...invalid.map(({ deviceId }) => devices.doc(deviceId)));
      for (const [index, snapshot] of current.entries()) {
        if (
          snapshot.get("userId") === job.recipientUid &&
          snapshot.get("registrationId") === invalid[index].registrationId
        ) {
          transaction.delete(snapshot.ref);
        }
      }
    }
    progress(transaction, claim.ref, deliveries);
  });
}

function newDelivery(deviceId: string, now: number): Delivery {
  return {
    deviceId,
    registrationId: null,
    status: "pending",
    sendAttempts: 0,
    receiptAttempts: 0,
    receiptIds: [],
    receiptDeadline: null,
    nextAttemptAt: Timestamp.fromMillis(now),
    lastError: null,
  };
}

async function sendDue(firestore: Firestore, claim: Claim, expo: ExpoService) {
  const prepared = await withLease(firestore, claim, async (transaction, job, now) => {
    let deliveries = job.deliveries;
    let snapshots: DocumentSnapshot[];
    if (deliveries === null) {
      snapshots = (await transaction.get(recipientDevices(firestore, job.recipientUid))).docs;
      deliveries = snapshots.map(({ id }) => newDelivery(id, now));
    } else {
      const due = deliveries.filter((delivery) =>
        delivery.status === "pending" && isDue(delivery.nextAttemptAt, now)
        && delivery.sendAttempts < MAX_SEND_ATTEMPTS,
      );
      const devices = deviceTokens(firestore);
      snapshots = due.length
        ? await transaction.getAll(...due.map(({ deviceId }) => devices.doc(deviceId)))
        : [];
    }
    const current = new Map(snapshots.map((snapshot) => [snapshot.id, readDevice(snapshot, job.recipientUid)]));
    const tokens = new Set<string>();
    const targets: PushTarget[] = [];
    const updated = deliveries.map((delivery): Delivery => {
      if (delivery.status !== "pending" || !isDue(delivery.nextAttemptAt, now)) return delivery;
      if (delivery.sendAttempts >= MAX_SEND_ATTEMPTS) {
        return { ...delivery, status: "failed", lastError: "SEND_ATTEMPTS_EXHAUSTED" };
      }
      const device = current.get(delivery.deviceId);
      if (!device || tokens.has(device.expoPushToken)) {
        return { ...delivery, status: "inactive", lastError: null };
      }
      tokens.add(device.expoPushToken);
      targets.push(device);
      return {
        ...delivery,
        registrationId: device.registrationId,
        sendAttempts: delivery.sendAttempts + 1,
        lastError: null,
      };
    });
    if (!targets.length) {
      progress(transaction, claim.ref, updated);
      return null;
    }
    saveBeforeRequest(transaction, claim.ref, "sending", updated, now);
    return { job, deliveries: updated, targets, leaseExpiresAt: now + LEASE_MS };
  });
  if (!prepared || prepared.leaseExpiresAt - Date.now() < MIN_LEASE_BEFORE_EXPO_MS) return;

  const results = await expo.send(prepared.job, prepared.targets);
  const now = Date.now();
  const jitter = Math.random();
  const deliveries = prepared.deliveries.map((delivery): Delivery => {
    const result = results.get(delivery.deviceId);
    if (!result) return delivery;
    if (result.status === "accepted") {
      return {
        ...delivery,
        status: "expo_accepted",
        receiptIds: [...delivery.receiptIds, result.receiptId],
        receiptAttempts: 0,
        receiptDeadline: Timestamp.fromMillis(now + RECEIPT_WINDOW_MS),
        nextAttemptAt: Timestamp.fromMillis(now + FIRST_RECEIPT_DELAY_MS),
        lastError: null,
      };
    }
    const retry = result.retryable && delivery.sendAttempts < MAX_SEND_ATTEMPTS;
    return {
      ...delivery,
      status: retry ? "pending" : "failed",
      nextAttemptAt: Timestamp.fromMillis(now + backoff(delivery.sendAttempts, 5_000, 5 * 60_000, jitter)),
      lastError: result.code,
    };
  });
  await saveResults(firestore, claim, deliveries);
}

async function checkDueReceipts(firestore: Firestore, claim: Claim, expo: ExpoService) {
  const prepared = await withLease(firestore, claim, (transaction, job, now) => {
    const pending = new Map<string, string>();
    const deliveries = (job.deliveries ?? []).map((delivery): Delivery => {
      if (delivery.status !== "expo_accepted" || !isDue(delivery.nextAttemptAt, now)) return delivery;
      const id = delivery.receiptIds.at(-1);
      if (!id || !delivery.receiptDeadline || isDue(delivery.receiptDeadline, now)
        || delivery.receiptAttempts >= MAX_RECEIPT_ATTEMPTS) {
        return { ...delivery, status: "failed", lastError: "EXPO_RECEIPT_UNAVAILABLE" };
      }
      pending.set(delivery.deviceId, id);
      return { ...delivery, receiptAttempts: delivery.receiptAttempts + 1 };
    });
    if (!pending.size) {
      progress(transaction, claim.ref, deliveries);
      return null;
    }
    saveBeforeRequest(transaction, claim.ref, "awaiting_receipts", deliveries, now);
    return { deliveries, pending, leaseExpiresAt: now + LEASE_MS };
  });
  if (!prepared || prepared.leaseExpiresAt - Date.now() < MIN_LEASE_BEFORE_EXPO_MS) return;

  const results = await expo.checkReceipts([...new Set(prepared.pending.values())]);
  const now = Date.now();
  const jitter = Math.random();
  const deliveries = prepared.deliveries.map((delivery): Delivery => {
    const id = prepared.pending.get(delivery.deviceId);
    if (!id) return delivery;
    const result = results.get(id);
    if (result?.status === "provider_accepted") {
      return { ...delivery, status: "provider_accepted", lastError: null };
    }
    if (result?.status === "error" && result.scope === "item") {
      const retry = result.retryable && delivery.sendAttempts < MAX_SEND_ATTEMPTS;
      return {
        ...delivery,
        status: retry ? "pending" : "failed",
        nextAttemptAt: Timestamp.fromMillis(now + backoff(delivery.sendAttempts, 5_000, 5 * 60_000, jitter)),
        lastError: result.code,
      };
    }

    const receiptDeadline = delivery.receiptDeadline?.toMillis() ?? now;
    const retry = receiptDeadline > now && delivery.receiptAttempts < MAX_RECEIPT_ATTEMPTS
      && (result?.status !== "error" || result.retryable);
    return {
      ...delivery,
      status: retry ? "expo_accepted" : "failed",
      nextAttemptAt: Timestamp.fromMillis(Math.min(
        receiptDeadline, now + backoff(delivery.receiptAttempts, 5 * 60_000, 2 * 60 * 60_000, jitter),
      )),
      lastError: result?.status === "error" ? result.code : "EXPO_RECEIPT_UNAVAILABLE",
    };
  });
  await saveResults(firestore, claim, deliveries);
}

async function processJob(firestore: Firestore, ref: DocumentReference, expo: ExpoService) {
  const claim = await claimJob(firestore, ref);
  if (!claim) return;

  try {
    const now = Date.now();
    if (claim.job.deliveries?.some((delivery) =>
      delivery.status === "expo_accepted" && isDue(delivery.nextAttemptAt, now),
    )) {
      await checkDueReceipts(firestore, claim, expo);
    } else {
      await sendDue(firestore, claim, expo);
    }
  } catch {
    // Leave the job scheduled at its lease expiry when the result of a push may be unknown.
    await withLease(firestore, claim, (transaction) => {
      transaction.update(ref, { lastError: "WORKER_ERROR", updatedAt: FieldValue.serverTimestamp() });
    });
    throw new Error("Notification job processing failed.");
  }
}

export function startNotificationWorker(firestore: Firestore, accessToken?: string) {
  const expo = createExpoPushService(accessToken);
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  async function poll() {
    try {
      const results = await Promise.allSettled([
        expandDueSessionNotifications(firestore),
        (async () => {
          const due = await firestore.collection(NOTIFICATION_JOBS)
            .where("nextAttemptAt", "<=", Timestamp.now()).orderBy("nextAttemptAt").limit(5).get();
          if (stopped) return;
          const jobs = await Promise.allSettled(due.docs.map(({ ref }) => processJob(firestore, ref, expo)));
          if (jobs.some(({ status }) => status === "rejected")) {
            throw new Error("Notification worker could not process one or more jobs.");
          }
        })(),
      ]);
      if (results.some(({ status }) => status === "rejected")) {
        console.error("Notification worker could not process one or more jobs.");
      }
    } catch {
      console.error("Notification worker could not read the job queue.");
    } finally {
      if (!stopped) timer = setTimeout(() => void poll(), POLL_MS).unref();
    }
  }

  void poll();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}
