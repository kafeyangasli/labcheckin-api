import { createHash } from "node:crypto";
import { FieldValue, Timestamp, type DocumentSnapshot, type Firestore, type Transaction } from "firebase-admin/firestore";
import { ApiError } from "../middleware/errorHandler.ts";
import { isFirestoreDocumentId } from "../utils/documentId.ts";
import { NOTIFICATION_JOBS, type SessionNotificationEvent } from "./notificationJobs.ts";

type Schedule = { title: string; room: string; timeZone: string; startsAt: Timestamp; endsAt: Timestamp };
type SessionMutation = { action: "open" } | { action: "schedule"; patch: Partial<Schedule> };

function validText(value: string, maxLength: number) {
  return value.trim().length > 0 && value.length <= maxLength;
}

function readSchedule(session: DocumentSnapshot): Schedule {
  const { title, room, timeZone, startsAt, endsAt } = session.data() ?? {};
  if (
    typeof title !== "string" || typeof room !== "string" || typeof timeZone !== "string" ||
    !(startsAt instanceof Timestamp) || !(endsAt instanceof Timestamp)
  ) {
    throw new Error("Session has invalid schedule data.");
  }
  return { title, room, timeZone, startsAt, endsAt };
}

function sessionResult(
  sessionId: string, classId: string, status: "not_open" | "open", schedule: Schedule,
  changed: boolean, queuedJobs: number,
) {
  return {
    sessionId, classId, status, changed,
    ...schedule,
    startsAt: schedule.startsAt.toDate().toISOString(),
    endsAt: schedule.endsAt.toDate().toISOString(),
    notification: { queuedJobs },
  };
}

async function requireAvailableRoom(
  firestore: Firestore, transaction: Transaction, sessionId: string, schedule: Schedule,
) {
  const candidates = await transaction.get(firestore.collection("sessions")
    .where("room", "==", schedule.room).where("isArchived", "==", false).select("startsAt", "endsAt"));

  const overlaps = candidates.docs.some((candidate) => {
    if (candidate.id === sessionId) return false;
    const startsAt: unknown = candidate.get("startsAt");
    const endsAt: unknown = candidate.get("endsAt");
    return startsAt instanceof Timestamp && endsAt instanceof Timestamp &&
      schedule.startsAt.valueOf() < endsAt.valueOf() && startsAt.valueOf() < schedule.endsAt.valueOf();
  });
  if (overlaps) throw new ApiError(409, "CONFLICT", "The room is already scheduled during that time.");
}

async function readRecipients(firestore: Firestore, transaction: Transaction, classId: string, assistantId: string) {
  const memberships = await transaction.get(firestore.collection("memberships")
    .where("classId", "==", classId).where("isActive", "==", true).select("studentId", "assistantId"));
  const studentIds = new Set<string>();
  for (const membership of memberships.docs) {
    const studentId: unknown = membership.get("studentId");
    if (isFirestoreDocumentId(studentId) && membership.id === `${classId}_${studentId}` &&
      membership.get("assistantId") === assistantId) {
      studentIds.add(studentId);
    }
  }
  if (!studentIds.size) return [];

  const users = firestore.collection("users");
  const profiles = await transaction.getAll(...[...studentIds].map((uid) => users.doc(uid)));
  return profiles.filter((profile) =>
    profile.get("role") === "student" && profile.get("requestedRole") === "student",
  ).map(({ id }) => id);
}

export async function mutateSession(
  firestore: Firestore, assistantUid: string, sessionId: string, mutation: SessionMutation,
) {
  const forbidden = new ApiError(403, "FORBIDDEN", "Only the assistant who owns the session and class can manage it.");
  if (!isFirestoreDocumentId(assistantUid)) throw forbidden;

  const profileRef = firestore.collection("users").doc(assistantUid);
  const sessionRef = firestore.collection("sessions").doc(sessionId);
  const jobs = firestore.collection(NOTIFICATION_JOBS);

  return firestore.runTransaction(async (transaction) => {
    const [profile, session] = await transaction.getAll(profileRef, sessionRef);
    if (profile.get("role") !== "assistant") throw forbidden;
    const { updateTime, readTime } = session;
    if (!updateTime) throw new ApiError(404, "NOT_FOUND", "Session not found.");
    if (session.get("assistantId") !== assistantUid) throw forbidden;

    const classId: unknown = session.get("classId");
    if (!isFirestoreDocumentId(classId)) throw new Error("Session has an invalid class reference.");
    const course = await transaction.get(firestore.collection("classes").doc(classId));
    if (!course.exists) throw new ApiError(404, "NOT_FOUND", "Session class not found.");
    if (course.get("assistantId") !== assistantUid) throw forbidden;
    if (session.get("isArchived") !== false) throw new ApiError(409, "SESSION_ARCHIVED", "The session is inactive.");
    if (course.get("isArchived") !== false) throw new ApiError(409, "CLASS_ARCHIVED", "The class is inactive.");
    if (session.get("status") !== "not_open") {
      throw new ApiError(409, "CONFLICT", "Only a session that has never opened can be opened or rescheduled.");
    }

    const current = readSchedule(session);
    let schedule = current;
    if (mutation.action === "open") {
      if (readTime.valueOf() < current.startsAt.valueOf()) {
        throw new ApiError(409, "NOT_STARTED", "The session cannot be opened before its scheduled start.");
      }
    } else {
      const { patch } = mutation;
      schedule = {
        title: patch.title ?? current.title,
        room: patch.room ?? current.room,
        timeZone: patch.timeZone ?? current.timeZone,
        startsAt: patch.startsAt ?? current.startsAt,
        endsAt: patch.endsAt ?? current.endsAt,
      };
      if (!validText(schedule.title, 200) || !validText(schedule.room, 200) || !validText(schedule.timeZone, 100)) {
        throw new ApiError(400, "VALIDATION_ERROR", "The session must have a valid title, room, and time zone.");
      }
      if (schedule.startsAt.valueOf() >= schedule.endsAt.valueOf()) {
        throw new ApiError(400, "VALIDATION_ERROR", "The end time must be after the start time.");
      }
      if (
        schedule.title === current.title && schedule.room === current.room && schedule.timeZone === current.timeZone &&
        schedule.startsAt.isEqual(current.startsAt) && schedule.endsAt.isEqual(current.endsAt)
      ) {
        return sessionResult(sessionId, classId, "not_open", current, false, 0);
      }
      if (patch.startsAt && patch.startsAt.valueOf() < readTime.valueOf()) {
        throw new ApiError(400, "VALIDATION_ERROR", "The start time cannot be in the past.");
      }
      await requireAvailableRoom(firestore, transaction, sessionId, schedule);
    }

    const recipients = await readRecipients(firestore, transaction, classId, assistantUid);
    const timestamp = FieldValue.serverTimestamp();
    const status = mutation.action === "open" ? "open" : "not_open";
    const details = { classId, sessionTitle: schedule.title };
    const event: SessionNotificationEvent = mutation.action === "open"
      ? { ...details, type: "session_opened", sessionRoom: schedule.room }
      : { ...details, type: "schedule_changed" };

    transaction.update(sessionRef, mutation.action === "open"
      ? { status, openedAt: timestamp, updatedAt: timestamp }
      : { ...schedule, updatedAt: timestamp });
    for (const recipientUid of recipients) {
      // A different committed schedule edit has a different source document version.
      const eventKey = [event.type, sessionRef.path, updateTime.seconds, updateTime.nanoseconds, recipientUid];
      const jobId = createHash("sha256").update(JSON.stringify(eventKey)).digest("hex");
      transaction.create(jobs.doc(jobId), {
        ...event,
        recipientUid,
        sessionId,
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

    return sessionResult(sessionId, classId, status, schedule, true, recipients.length);
  });
}
