import type { Timestamp } from "firebase-admin/firestore";

export const NOTIFICATION_JOBS = "notificationJobs";

export type LeaveNotificationType = "leave_approved" | "leave_rejected";

export type SessionNotificationEvent = {
  classId: string;
  sessionTitle: string;
} & ({ type: "session_opened"; sessionRoom: string } | { type: "schedule_changed" });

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

export type NotificationJob = ({ type: LeaveNotificationType; leaveId: string } | SessionNotificationEvent) & {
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
