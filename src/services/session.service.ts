import { createHash } from "node:crypto";
import { FieldValue, Timestamp, type DocumentSnapshot, type Firestore, type Transaction } from "firebase-admin/firestore";
import { ApiError } from "../middleware/errorHandler.ts";
import { isFirestoreDocumentId } from "../utils/documentId.ts";
import { enqueueSessionNotification, type SessionNotificationEvent } from "./notificationJobs.ts";
import { requireActiveSessionClass, requireAttendanceLaboratory } from "./attendanceReadiness.ts";
import { decodeSessionInterval, decodeSessionTimestamp } from "../utils/sessionTime.ts";

type Interval = { startsAt: Timestamp; endsAt: Timestamp };
type Booking = Interval & { room: string; labId?: string };
type Schedule = Booking & { title: string; timeZone: string };
type SessionCreation = Interval & { classId: string; labId: string; title: string; timeZone: string; requestId: string };
type SessionMutation = { action: "open" } | { action: "schedule"; patch: Partial<Schedule> };

function hashKey(parts: unknown[]) {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

function validText(value: unknown, maxLength: number): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= maxLength;
}

function readSchedule(session: DocumentSnapshot): Schedule {
  const { title, room, labId, timeZone, startsAt, endsAt } = session.data() ?? {};
  const interval = decodeSessionInterval(startsAt, endsAt);
  if (
    typeof title !== "string" || typeof room !== "string" || typeof timeZone !== "string" ||
    !interval
  ) {
    throw new ApiError(409, "VALIDATION_ERROR", "The session has an invalid or ambiguous schedule.");
  }
  return { title, room, timeZone, ...interval, ...(isFirestoreDocumentId(labId) ? { labId } : {}) };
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

async function readLabName(firestore: Firestore, transaction: Transaction, labId: string) {
  const lab = await transaction.get(firestore.collection("laboratories").doc(labId));
  const room: unknown = lab.get("name");
  if (lab.get("isActive") !== true || typeof room !== "string" || !validText(room, 200)) {
    throw new ApiError(409, "LAB_UNAVAILABLE", "Select an active laboratory.");
  }
  return room;
}

async function hasRoomConflict(
  firestore: Firestore, transaction: Transaction, booking: Booking, excludedSessionId?: string,
) {
  const activeSessions = firestore.collection("sessions")
    .where("isArchived", "==", false).select("classId", "startsAt", "endsAt", "labId");
  const queries = [activeSessions.where("room", "==", booking.room)];
  if (booking.labId) queries.push(activeSessions.where("labId", "==", booking.labId));
  const candidates = await Promise.all(queries.map((query) => transaction.get(query)));

  const relevant = candidates.flatMap(({ docs }, queryIndex) => docs.flatMap((candidate) => {
    if (candidate.id === excludedSessionId) return [];
    const candidateLabId: unknown = candidate.get("labId");
    // A name match bridges legacy bookings. Linked bookings use the stable lab ID.
    if (queryIndex === 0 && booking.labId && isFirestoreDocumentId(candidateLabId)) return [];
    const interval = decodeSessionInterval(candidate.get("startsAt"), candidate.get("endsAt"));
    if (interval && !(booking.startsAt.valueOf() < interval.endsAt.valueOf()
      && interval.startsAt.valueOf() < booking.endsAt.valueOf())) return [];
    return [{ classId: candidate.get("classId") as unknown, invalidInterval: !interval }];
  }));
  if (relevant.length === 0) return false;

  const classIds = new Set<string>();
  for (const { classId } of relevant) {
    if (isFirestoreDocumentId(classId)) classIds.add(classId);
  }
  const courses = classIds.size
    ? await transaction.getAll(...[...classIds].map((id) => firestore.collection("classes").doc(id)))
    : [];
  const archived = new Set(courses.filter((course) => course.get("isArchived") === true).map((course) => course.id));
  const blockers = relevant.filter(({ classId }) => !isFirestoreDocumentId(classId) || !archived.has(classId));
  if (blockers.some(({ invalidInterval }) => invalidInterval)) {
    throw new ApiError(409, "CONFLICT", "The room has a booking with an invalid or ambiguous schedule.");
  }
  return blockers.length > 0;
}

async function requireAvailableRoom(
  firestore: Firestore, transaction: Transaction, booking: Booking, excludedSessionId?: string,
) {
  const locks = firestore.collection("roomBookingLocks");
  const lockRefs = [locks.doc(hashKey(["room", booking.room]))];
  if (booking.labId) lockRefs.push(locks.doc(hashKey(["lab", booking.labId])));
  // Coordinate writers even when there are no matching bookings yet.
  await transaction.getAll(...lockRefs);
  if (await hasRoomConflict(firestore, transaction, booking, excludedSessionId)) {
    throw new ApiError(409, "CONFLICT", "The room is already scheduled during that time.");
  }
  return lockRefs;
}

async function readAssignedClass(
  firestore: Firestore, transaction: Transaction, uid: string, classId: string, coordinatorOnly = false,
) {
  const forbidden = new ApiError(403, "FORBIDDEN", "Only the assigned assistant or a coordinator can schedule sessions for this class.");
  if (!isFirestoreDocumentId(uid)) throw forbidden;
  const [profile, course] = await transaction.getAll(
    firestore.collection("users").doc(uid), firestore.collection("classes").doc(classId),
  );
  const role = profile.get("role");
  const isCoordinator = role === "coordinator";
  const isAssignedAssistant = role === "assistant" && profile.get("requestedRole") === "assistant" && course.get("assistantId") === uid;
  if (coordinatorOnly ? !isCoordinator : !isCoordinator && !isAssignedAssistant) throw forbidden;
  if (course.get("isArchived") !== false) throw new ApiError(409, "CLASS_ARCHIVED", "The class is inactive.");
  return course;
}

export async function checkRoomAvailability(
  firestore: Firestore, assistantUid: string, classId: string, input: Interval & { labId?: string; room?: string },
) {
  return firestore.runTransaction(async (transaction) => {
    await readAssignedClass(firestore, transaction, assistantUid, classId);
    const room = input.labId ? await readLabName(firestore, transaction, input.labId) : input.room;
    if (!room) throw new ApiError(400, "VALIDATION_ERROR", "Provide a laboratory or room.");
    const available = !await hasRoomConflict(firestore, transaction, { ...input, room });
    return { available };
  }, { readOnly: true });
}

export async function createSession(firestore: Firestore, assistantUid: string, input: SessionCreation) {
  const { classId, labId, title, timeZone, startsAt, endsAt, requestId } = input;
  const sessionId = hashKey([assistantUid, requestId]);
  const creationRequestHash = hashKey([classId, labId, title, timeZone, startsAt.toMillis(), endsAt.toMillis()]);
  const sessionRef = firestore.collection("sessions").doc(sessionId);

  return firestore.runTransaction(async (transaction) => {
    const course = await readAssignedClass(firestore, transaction, assistantUid, classId, true);
    const session = await transaction.get(sessionRef);
    if (session.exists) {
      if ((session.get("creationActorId") ?? session.get("assistantId")) !== assistantUid || session.get("creationRequestHash") !== creationRequestHash) {
        throw new ApiError(409, "CONFLICT", "The requestId was already used for another session.");
      }
      return { sessionId };
    }
    if (startsAt.valueOf() < session.readTime.valueOf()) {
      throw new ApiError(400, "VALIDATION_ERROR", "The start time cannot be in the past.");
    }
    const gracePeriodMinutes: unknown = course.get("gracePeriodMinutes");
    const fineAmount: unknown = course.get("fineAmount");
    if (typeof gracePeriodMinutes !== "number" || !Number.isSafeInteger(gracePeriodMinutes) || gracePeriodMinutes < 0 ||
      typeof fineAmount !== "number" || !Number.isSafeInteger(fineAmount) || fineAmount <= 0) {
      throw new ApiError(400, "VALIDATION_ERROR", "The class must have a valid attendance policy.");
    }
    const room = await readLabName(firestore, transaction, labId);
    const lockRefs = await requireAvailableRoom(firestore, transaction, { room, labId, startsAt, endsAt });
    const timestamp = FieldValue.serverTimestamp();
    for (const lock of lockRefs) transaction.set(lock, { updatedAt: timestamp });
    transaction.create(sessionRef, {
      classId, assistantId: course.get("assistantId"), labId, room, title, timeZone, startsAt, endsAt,
      gracePeriodMinutes, fineAmount, creationRequestHash, creationActorId: assistantUid,
      status: "not_open", isArchived: false, openedAt: null, closedAt: null,
      createdAt: timestamp, updatedAt: timestamp,
    });
    return { sessionId };
  });
}

type ScheduleChange = Partial<Schedule>;

function matchesBaseSchedule(session: DocumentSnapshot, base: Partial<Schedule> | undefined) {
  const { title, room, labId, timeZone, startsAt, endsAt } = session.data() ?? {};
  const current = decodeSessionInterval(startsAt, endsAt);
  const previous = decodeSessionInterval(base?.startsAt, base?.endsAt);
  return !!base && typeof title === "string" && title === base.title && typeof room === "string" && room === base.room
    && (isFirestoreDocumentId(labId) ? labId : undefined) === base.labId
    && typeof timeZone === "string" && timeZone === base.timeZone
    && !!current && !!previous && current.startsAt.isEqual(previous.startsAt) && current.endsAt.isEqual(previous.endsAt);
}

export async function requestScheduleChange(
  firestore: Firestore, assistantUid: string, sessionId: string, patch: ScheduleChange,
) {
  if (!isFirestoreDocumentId(assistantUid)) throw new ApiError(403, "FORBIDDEN", "Only the assigned assistant can request a schedule change.");
  const sessionRef = firestore.collection("sessions").doc(sessionId);
  return firestore.runTransaction(async (transaction) => {
    const [profile, session] = await transaction.getAll(
      firestore.collection("users").doc(assistantUid), sessionRef,
    );
    if (profile.get("role") !== "assistant" || profile.get("requestedRole") !== "assistant") {
      throw new ApiError(403, "FORBIDDEN", "Only an active assistant can request schedule changes.");
    }
    if (!session.exists || !session.updateTime) throw new ApiError(404, "NOT_FOUND", "Session not found.");
    const classId = session.get("classId");
    if (!isFirestoreDocumentId(classId)) throw new Error("Session has an invalid class reference.");
    const course = await transaction.get(firestore.collection("classes").doc(classId));
    if (!course.exists || course.get("assistantId") !== assistantUid) {
      throw new ApiError(403, "FORBIDDEN", "Only the assigned assistant can request schedule changes.");
    }
    if (session.get("isArchived") !== false || course.get("isArchived") !== false) {
      throw new ApiError(409, "SESSION_ARCHIVED", "The session or class is inactive.");
    }
    if (session.get("status") !== "not_open") {
      throw new ApiError(409, "CONFLICT", "Only sessions that have not opened can be rescheduled.");
    }
    const current = readSchedule(session);
    const labId = patch.labId ?? current.labId;
    const room = patch.labId ? await readLabName(firestore, transaction, patch.labId) : patch.room ?? current.room;
    if (patch.room && patch.room !== room || current.labId && !patch.labId && room !== current.room) {
      throw new ApiError(400, "VALIDATION_ERROR", "To change a linked room, provide its labId and omit the room label.");
    }
    const proposed: Schedule = {
      title: patch.title ?? current.title, room, ...(labId ? { labId } : {}),
      timeZone: patch.timeZone ?? current.timeZone,
      startsAt: patch.startsAt ?? current.startsAt,
      endsAt: patch.endsAt ?? current.endsAt,
    };
    if (!validText(proposed.title, 200) || !validText(proposed.room, 200) || !validText(proposed.timeZone, 100) ||
      proposed.startsAt.valueOf() >= proposed.endsAt.valueOf() || proposed.startsAt.valueOf() < session.readTime.valueOf()) {
      throw new ApiError(400, "VALIDATION_ERROR", "The proposed schedule is invalid or starts in the past.");
    }
    const pending = await transaction.get(
      firestore.collection("sessionScheduleRequests").where("status", "==", "pending"),
    );
    if (pending.docs.some((item) => item.get("sessionId") === sessionId)) {
      throw new ApiError(409, "CONFLICT", "A schedule change is already waiting for coordinator approval.");
    }
    const requestRef = firestore.collection("sessionScheduleRequests").doc();
    transaction.create(requestRef, {
      sessionId, classId, assistantId: assistantUid,
      baseSchedule: current, proposedSchedule: proposed,
      status: "pending", createdAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp(),
    });
    return { requestId: requestRef.id, sessionId, status: "pending" as const };
  });
}

export async function getScheduleChangeStatus(firestore: Firestore, assistantUid: string, sessionId: string) {
  const forbidden = new ApiError(403, "FORBIDDEN", "Only the assigned assistant can view schedule request status.");
  if (!isFirestoreDocumentId(assistantUid)) throw forbidden;
  return firestore.runTransaction(async (transaction) => {
    const [profile, session] = await transaction.getAll(
      firestore.collection("users").doc(assistantUid), firestore.collection("sessions").doc(sessionId),
    );
    if (profile.get("role") !== "assistant" || profile.get("requestedRole") !== "assistant") throw forbidden;
    if (!session.exists) throw new ApiError(404, "NOT_FOUND", "Session not found.");
    const classId: unknown = session.get("classId");
    if (!isFirestoreDocumentId(classId)) throw forbidden;
    const course = await transaction.get(firestore.collection("classes").doc(classId));
    if (course.get("assistantId") !== assistantUid) throw forbidden;

    const requests = await transaction.get(firestore.collection("sessionScheduleRequests").where("sessionId", "==", sessionId));
    let pending: DocumentSnapshot | undefined;
    let latest: DocumentSnapshot | undefined;
    for (const request of requests.docs) {
      if (request.get("classId") !== classId) continue;
      const status: unknown = request.get("status");
      if (status === "pending") pending = request;
      if (status !== "approved" && status !== "rejected") continue;
      const createdAt: unknown = request.get("createdAt");
      const latestCreatedAt: unknown = latest?.get("createdAt");
      if (!latest || (createdAt instanceof Timestamp &&
        (!(latestCreatedAt instanceof Timestamp) || createdAt.valueOf() > latestCreatedAt.valueOf()))) {
        latest = request;
      }
    }
    const request = pending ?? latest;
    if (!request) return null;
    const status: unknown = request.get("status");
    if (status !== "pending") return { requestId: request.id, status, stale: false };

    const proposed = request.get("proposedSchedule") as Partial<Schedule> | undefined;
    const interval = decodeSessionInterval(proposed?.startsAt, proposed?.endsAt);
    let stale = session.get("status") !== "not_open" || session.get("isArchived") !== false
      || course.get("isArchived") !== false || request.get("assistantId") !== assistantUid
      || !matchesBaseSchedule(session, request.get("baseSchedule"))
      || !interval || interval.startsAt.valueOf() < session.readTime.valueOf();
    if (!stale && proposed?.labId) {
      if (!isFirestoreDocumentId(proposed.labId)) {
        stale = true;
      } else {
        const lab = await transaction.get(firestore.collection("laboratories").doc(proposed.labId));
        stale = lab.get("isActive") !== true || lab.get("name") !== proposed.room;
      }
    }
    return { requestId: request.id, status, stale };
  }, { readOnly: true });
}

export async function listPendingScheduleChanges(firestore: Firestore, coordinatorUid: string) {
  const profile = await firestore.collection("users").doc(coordinatorUid).get();
  if (profile.get("role") !== "coordinator") throw new ApiError(403, "FORBIDDEN", "Only a coordinator can review schedule changes.");
  const snapshot = await firestore.collection("sessionScheduleRequests").where("status", "==", "pending").get();
  return Promise.all(snapshot.docs.map(async (doc) => {
    const data = doc.data();
    const [session, course, assistant] = await Promise.all([
      typeof data.sessionId === "string" ? firestore.collection("sessions").doc(data.sessionId).get() : null,
      typeof data.classId === "string" ? firestore.collection("classes").doc(data.classId).get() : null,
      typeof data.assistantId === "string" ? firestore.collection("users").doc(data.assistantId).get() : null,
    ]);
    const toIso = (value: unknown) => value instanceof Timestamp ? value.toDate().toISOString() : null;
    const asSchedule = (value: unknown) => {
      if (!value || typeof value !== "object") return null;
      const schedule = value as Schedule;
      return {
        title: schedule.title, room: schedule.room, labId: schedule.labId ?? null,
        timeZone: schedule.timeZone,
        startsAt: decodeSessionTimestamp(schedule.startsAt)?.toDate().toISOString() ?? null,
        endsAt: decodeSessionTimestamp(schedule.endsAt)?.toDate().toISOString() ?? null,
      };
    };
    return {
      id: doc.id, sessionId: data.sessionId, classId: data.classId,
      assistantId: data.assistantId, status: data.status,
      sessionTitle: session?.get("title") ?? "Sesi",
      className: course?.get("name") ?? "Kelas",
      classCode: course?.get("code") ?? "",
      assistantName: assistant?.get("name") ?? "Asprak",
      baseSchedule: asSchedule(data.baseSchedule),
      proposedSchedule: asSchedule(data.proposedSchedule),
      createdAt: toIso(data.createdAt),
    };
  }));
}

export async function decideScheduleChange(
  firestore: Firestore, coordinatorUid: string, requestId: string, decision: "approved" | "rejected",
) {
  if (!isFirestoreDocumentId(coordinatorUid)) throw new ApiError(403, "FORBIDDEN", "Only a coordinator can review schedule changes.");
  const requestRef = firestore.collection("sessionScheduleRequests").doc(requestId);
  return firestore.runTransaction(async (transaction) => {
    const [profile, request] = await transaction.getAll(
      firestore.collection("users").doc(coordinatorUid), requestRef,
    );
    if (profile.get("role") !== "coordinator") throw new ApiError(403, "FORBIDDEN", "Only a coordinator can review schedule changes.");
    if (!request.exists || request.get("status") !== "pending") throw new ApiError(409, "CONFLICT", "This schedule request has already been reviewed.");
    if (decision === "rejected") {
      transaction.update(requestRef, { status: "rejected", reviewedBy: coordinatorUid, reviewedAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp() });
      return { requestId, status: "rejected" as const, sessionId: request.get("sessionId") };
    }

    const sessionId = request.get("sessionId");
    const classId = request.get("classId");
    if (!isFirestoreDocumentId(sessionId) || !isFirestoreDocumentId(classId)) throw new Error("Schedule request has invalid references.");
    const sessionRef = firestore.collection("sessions").doc(sessionId);
    const [session, course] = await transaction.getAll(sessionRef, firestore.collection("classes").doc(classId));
    if (!session.exists || !session.updateTime) throw new ApiError(404, "NOT_FOUND", "Session not found.");
    if (!course.exists || session.get("classId") !== classId ||
      request.get("assistantId") !== course.get("assistantId") ||
      session.get("status") !== "not_open" || session.get("isArchived") !== false || course.get("isArchived") !== false) {
      throw new ApiError(409, "CONFLICT", "The session changed or is no longer available for rescheduling.");
    }
    const proposed = request.get("proposedSchedule") as Schedule | undefined;
    const base = request.get("baseSchedule") as Schedule | undefined;
    if (!matchesBaseSchedule(session, base)) {
      throw new ApiError(409, "CONFLICT", "The session changed after this request was submitted. Ask the assistant to submit a new request.");
    }
    const interval = decodeSessionInterval(proposed?.startsAt, proposed?.endsAt);
    if (!proposed || !interval || !validText(proposed.title, 200) || !validText(proposed.timeZone, 100)
      || !validText(proposed.room, 200) || (proposed.labId !== undefined && !isFirestoreDocumentId(proposed.labId))
      || interval.startsAt.valueOf() < session.readTime.valueOf()) {
      throw new ApiError(409, "VALIDATION_ERROR", "The proposed schedule is no longer valid.");
    }
    const room = proposed.labId ? await readLabName(firestore, transaction, proposed.labId) : proposed.room;
    if (room !== proposed.room) throw new ApiError(409, "VALIDATION_ERROR", "The proposed room has changed.");
    const current = readSchedule(session);
    const lockRefs = await requireAvailableRoom(firestore, transaction, { ...proposed, ...interval }, sessionId);
    const timestamp = FieldValue.serverTimestamp();
    for (const lock of lockRefs) transaction.set(lock, { updatedAt: timestamp });
    transaction.update(sessionRef, {
      title: proposed.title, room, timeZone: proposed.timeZone,
      ...(proposed.labId !== undefined && { labId: proposed.labId }),
      ...(!current.startsAt.isEqual(interval.startsAt) && { startsAt: interval.startsAt }),
      ...(!current.endsAt.isEqual(interval.endsAt) && { endsAt: interval.endsAt }),
      updatedAt: timestamp,
    });
    transaction.update(requestRef, { status: "approved", reviewedBy: coordinatorUid, reviewedAt: timestamp, updatedAt: timestamp });
    const eventId = hashKey(["schedule_changed", sessionRef.path, session.updateTime.seconds, session.updateTime.nanoseconds]);
    enqueueSessionNotification(transaction, firestore, eventId, {
      type: "schedule_changed", sessionId, classId, sessionTitle: proposed.title,
    });
    return { requestId, status: "approved" as const, sessionId, notification: { queuedJobs: 1 } };
  });
}

export async function mutateSession(
  firestore: Firestore, assistantUid: string, sessionId: string, mutation: SessionMutation,
) {
  const forbidden = new ApiError(403, "FORBIDDEN", "Only the assistant assigned to the class can manage its sessions.");
  if (!isFirestoreDocumentId(assistantUid)) throw forbidden;

  const profileRef = firestore.collection("users").doc(assistantUid);
  const sessionRef = firestore.collection("sessions").doc(sessionId);

  return firestore.runTransaction(async (transaction) => {
    const [profile, session] = await transaction.getAll(profileRef, sessionRef);
    if (profile.get("role") !== "assistant" || profile.get("requestedRole") !== "assistant") throw forbidden;
    const { updateTime, readTime } = session;
    if (!updateTime) throw new ApiError(404, "NOT_FOUND", "Session not found.");

    const classId: unknown = session.get("classId");
    if (!isFirestoreDocumentId(classId)) throw new Error("Session has an invalid class reference.");
    const course = await transaction.get(firestore.collection("classes").doc(classId));
    if (!course.exists) throw new ApiError(404, "NOT_FOUND", "Session class not found.");
    if (course.get("assistantId") !== assistantUid) throw forbidden;
    requireActiveSessionClass(session, course);
    if (session.get("status") !== "not_open") {
      throw new ApiError(409, "CONFLICT", "Only a session that has never opened can be opened or rescheduled.");
    }

    const current = readSchedule(session);
    let schedule = current;
    let lockRefs: Awaited<ReturnType<typeof requireAvailableRoom>> = [];
    if (mutation.action === "open") {
      if (readTime.valueOf() < current.startsAt.valueOf()) {
        throw new ApiError(409, "NOT_STARTED", "The session cannot be opened before its scheduled start.");
      }
      await requireAttendanceLaboratory(transaction, session);
    } else {
      const { patch } = mutation;
      const labId = patch.labId ?? current.labId;
      const room = patch.labId ? await readLabName(firestore, transaction, patch.labId) : patch.room ?? current.room;
      if (patch.room && patch.room !== room || current.labId && !patch.labId && room !== current.room) {
        throw new ApiError(400, "VALIDATION_ERROR", "To change a linked room, provide its labId and omit the room label.");
      }
      schedule = {
        title: patch.title ?? current.title,
        room,
        ...(labId ? { labId } : {}),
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
        schedule.title === current.title && schedule.room === current.room && schedule.labId === current.labId &&
        schedule.timeZone === current.timeZone &&
        schedule.startsAt.isEqual(current.startsAt) && schedule.endsAt.isEqual(current.endsAt)
      ) {
        return sessionResult(sessionId, classId, "not_open", current, false, 0);
      }
      if (patch.startsAt && patch.startsAt.valueOf() < readTime.valueOf()) {
        throw new ApiError(400, "VALIDATION_ERROR", "The start time cannot be in the past.");
      }
      lockRefs = await requireAvailableRoom(firestore, transaction, schedule, sessionId);
    }

    const timestamp = FieldValue.serverTimestamp();
    for (const lock of lockRefs) transaction.set(lock, { updatedAt: timestamp });
    const status = mutation.action === "open" ? "open" : "not_open";
    const details = { classId, sessionTitle: schedule.title };
    const event: SessionNotificationEvent = mutation.action === "open"
      ? { ...details, type: "session_opened", sessionRoom: schedule.room }
      : { ...details, type: "schedule_changed" };

    transaction.update(sessionRef, mutation.action === "open"
      ? { status, openedAt: timestamp, updatedAt: timestamp }
      : { ...schedule, updatedAt: timestamp });
    // A different committed schedule edit has a different source document version.
    const eventId = hashKey([event.type, sessionRef.path, updateTime.seconds, updateTime.nanoseconds]);
    enqueueSessionNotification(transaction, firestore, eventId, { ...event, sessionId });

    return sessionResult(sessionId, classId, status, schedule, true, 1);
  });
}
