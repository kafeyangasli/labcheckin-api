import { createHash } from "node:crypto";
import { FieldValue, type Firestore, type Timestamp, type Transaction } from "firebase-admin/firestore";

export const NOTIFICATION_JOBS = "notificationJobs";
export const SESSION_NOTIFICATION_EVENTS = "sessionNotificationEvents";

export type LeaveNotificationType = "leave_approved" | "leave_rejected";

export type SessionNotificationEvent = {
  classId: string;
  sessionTitle: string;
} & ({ type: "session_opened"; sessionRoom: string } | { type: "schedule_changed" });

export type SessionFanout = {
  event: SessionNotificationEvent & { sessionId: string };
  createdAt: Timestamp;
  cursor: string | null;
  attempts: number;
};

export function enqueueSessionNotification(
  transaction: Transaction, firestore: Firestore, eventId: string, event: SessionFanout["event"],
) {
  const timestamp = FieldValue.serverTimestamp();
  transaction.create(firestore.collection(SESSION_NOTIFICATION_EVENTS).doc(eventId), {
    event, createdAt: timestamp, updatedAt: timestamp, nextAttemptAt: timestamp,
    cursor: null, status: "queued", attempts: 0, lastError: null,
  });
}

type FineNotificationEvent = { fineId: string } & (
  { type: "fine_created" } | { type: "payment_succeeded" | "payment_failed"; orderId: string }
);

export type Delivery = {
  deviceId: string;
  registrationId: string | null;
  status: "pending" | "expo_accepted" | "provider_accepted" | "failed" | "inactive";
  sendAttempts: number;
  receiptAttempts: number;
  receiptIds: string[];
  receiptDeadline: Timestamp | null;
  nextAttemptAt: Timestamp;
  lastError: string | null;
};

export type NotificationJob = (
  { type: LeaveNotificationType; leaveId: string } | SessionNotificationEvent | FineNotificationEvent
) & {
  recipientUid: string;
  sessionId: string;
  status:
    | "queued" | "sending" | "retry_scheduled" | "awaiting_receipts" | "provider_accepted"
    | "partial_failure" | "failed" | "no_devices";
  attempts: number;
  deliveries: Delivery[] | null;
  leaseId: string | null;
  lastError: string | null;
  nextAttemptAt?: Timestamp;
  createdAt: Timestamp;
};

export function enqueueFineNotification(
  transaction: Transaction,
  firestore: Firestore,
  event: FineNotificationEvent & { recipientUid: string; sessionId: string },
) {
  const eventKey = [event.type, event.type === "fine_created" ? event.fineId : event.orderId];
  const jobId = createHash("sha256").update(JSON.stringify(eventKey)).digest("hex");
  const timestamp = FieldValue.serverTimestamp();
  transaction.create(firestore.collection(NOTIFICATION_JOBS).doc(jobId), {
    ...event,
    status: "queued",
    attempts: 0,
    deliveries: null,
    leaseId: null,
    lastError: null,
    nextAttemptAt: timestamp,
    createdAt: timestamp,
    updatedAt: timestamp,
  });
}

export function enqueueSessionDelivery(
  transaction: Transaction, firestore: Firestore, eventId: string, fanout: SessionFanout, recipientUid: string,
) {
  const jobId = createHash("sha256").update(JSON.stringify([eventId, recipientUid])).digest("hex");
  const timestamp = FieldValue.serverTimestamp();
  transaction.create(firestore.collection(NOTIFICATION_JOBS).doc(jobId), {
    ...fanout.event, recipientUid, createdAt: fanout.createdAt, updatedAt: timestamp, nextAttemptAt: timestamp,
    status: "queued", attempts: 0, deliveries: null, leaseId: null, lastError: null,
  });
}
