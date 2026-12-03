import { FieldValue, Timestamp, type DocumentSnapshot, type Firestore, type Transaction } from "firebase-admin/firestore";
import { defaultCheckInLocationPolicy, type CheckInLocationPolicy } from "../config/env.ts";
import { ApiError } from "../middleware/errorHandler.ts";
import { isFirestoreDocumentId } from "../utils/documentId.ts";
import { haversineDistanceMeters, isCoordinates } from "../utils/geo.ts";
import { enqueueFineNotification } from "./notificationJobs.ts";
import { readQrToken, requireOpenSession, verifyActiveQr } from "./qr.service.ts";

function readCheckInRequest(body: unknown) {
  if (
    body === null ||
    typeof body !== "object" ||
    !("sessionId" in body) ||
    !isFirestoreDocumentId(body.sessionId) ||
    !("qrPayload" in body)
  ) {
    throw new ApiError(400, "VALIDATION_ERROR", "Send a valid sessionId, qrPayload, and location.");
  }
  if (!("location" in body) || body.location == null) {
    throw new ApiError(422, "LOCATION_UNAVAILABLE", "A device location is required.");
  }
  if (Object.keys(body).length !== 3) {
    throw new ApiError(400, "VALIDATION_ERROR", "Send only sessionId, qrPayload, and location.");
  }

  const location = body.location;
  if (
    !isCoordinates(location) ||
    !("accuracyMeters" in location) ||
    typeof location.accuracyMeters !== "number" ||
    !Number.isFinite(location.accuracyMeters) ||
    location.accuracyMeters < 0 ||
    Object.keys(location).length !== ("capturedAt" in location ? 4 : 3)
  ) {
    throw new ApiError(400, "VALIDATION_ERROR", "Send valid latitude, longitude, and accuracyMeters.");
  }

  const { latitude, longitude, accuracyMeters } = location;
  let capturedAt: number | undefined;
  if ("capturedAt" in location) {
    if (typeof location.capturedAt !== "number" || !Number.isSafeInteger(location.capturedAt) || location.capturedAt <= 0) {
      throw new ApiError(400, "VALIDATION_ERROR", "capturedAt must be a Unix timestamp in milliseconds.");
    }
    capturedAt = location.capturedAt;
  }
  return { sessionId: body.sessionId, qrPayload: body.qrPayload, location: { latitude, longitude, accuracyMeters, capturedAt } };
}

async function verifyStudentQr(
  firestore: Firestore,
  transaction: Transaction,
  studentUid: string,
  sessionId: string,
  qrPayload: unknown,
) {
  const token = readQrToken(qrPayload, sessionId);

  if (!isFirestoreDocumentId(studentUid)) {
    throw new ApiError(403, "FORBIDDEN", "A student profile is required for QR validation.");
  }
  const profile = await transaction.get(firestore.collection("users").doc(studentUid));
  if (!profile.exists || profile.get("role") !== "student" || profile.get("requestedRole") !== "student") {
    throw new ApiError(403, "FORBIDDEN", "A student profile is required for QR validation.");
  }

  const sessionRef = firestore.collection("sessions").doc(sessionId);
  const session = await transaction.get(sessionRef);
  if (!session.exists) {
    throw new ApiError(404, "NOT_FOUND", "Session not found.");
  }
  const classId: unknown = session.get("classId");
  if (!isFirestoreDocumentId(classId)) {
    throw new Error("Session has an invalid class reference.");
  }

  const membershipId = `${classId}_${studentUid}`;
  if (!isFirestoreDocumentId(membershipId)) {
    throw new ApiError(403, "NOT_ENROLLED", "An active class membership is required.");
  }
  const membership = await transaction.get(firestore.collection("memberships").doc(membershipId));
  if (
    !membership.exists ||
    membership.get("isActive") !== true ||
    membership.get("studentId") !== studentUid ||
    membership.get("classId") !== classId
  ) {
    throw new ApiError(403, "NOT_ENROLLED", "An active class membership is required.");
  }

  const course = await transaction.get(firestore.collection("classes").doc(classId));
  if (!course.exists) {
    throw new ApiError(404, "NOT_FOUND", "Session class not found.");
  }
  requireOpenSession(session, course);
  await verifyActiveQr(transaction, sessionRef, token);

  return { session, membership, course };
}

export async function validateQrForStudent(
  firestore: Firestore,
  studentUid: string,
  sessionId: string,
  qrPayload: string,
) {
  await firestore.runTransaction(
    (transaction) => verifyStudentQr(firestore, transaction, studentUid, sessionId, qrPayload),
    { readOnly: true },
  );
}

// Use the same write transaction for these reads and any subsequent participation creation.
// The caller must supply a Firebase-verified UID and still enforce the approved location policy.
export async function validateQrAndStudentEligibility(
  firestore: Firestore,
  transaction: Transaction,
  studentUid: string,
  body: unknown,
) {
  const { sessionId, qrPayload, location } = readCheckInRequest(body);
  const { session, membership, course } = await verifyStudentQr(firestore, transaction, studentUid, sessionId, qrPayload);
  return { session, membership, course, location };
}

// Use the verified UID and snapshots from the same write transaction after all check-in reads.
async function writeAttendanceParticipation(
  transaction: Transaction,
  studentUid: string,
  session: DocumentSnapshot,
  membership: DocumentSnapshot,
  course: DocumentSnapshot,
  labId: string,
) {
  const participationRef = session.ref.collection("participations").doc(studentUid);
  const participation = await transaction.get(participationRef);

  if (participation.exists) {
    if (participation.get("studentId") !== studentUid || participation.get("sessionId") !== session.id
      || participation.get("classId") !== session.get("classId")) {
      throw new ApiError(409, "PARTICIPATION_CONFLICT", "The participation does not match this session and student.");
    }
    const kind: unknown = participation.get("kind");
    const rejectedLeave = kind === "leave" && participation.get("status") === "rejected";
    if (kind === "attendance" || (rejectedLeave && participation.get("attendanceCheckedInAt") != null)) {
      throw new ApiError(409, "ALREADY_CHECKED_IN", "Attendance has already been recorded for this session.");
    }
    if (!rejectedLeave || participation.get("absenceType") === "excused_absence" ||
      participation.get("fineExempt") === true) {
      throw new ApiError(409, "PARTICIPATION_CONFLICT", "An existing participation blocks attendance for this session.");
    }
  }

  const startsAt: unknown = session.get("startsAt");
  const sessionGracePeriod: unknown = session.get("gracePeriodMinutes");
  const sessionFineAmount: unknown = session.get("fineAmount");
  const gracePeriodMinutes: unknown = sessionGracePeriod ?? course.get("gracePeriodMinutes");
  if (!(startsAt instanceof Timestamp) || typeof gracePeriodMinutes !== "number" ||
    !Number.isSafeInteger(gracePeriodMinutes) || gracePeriodMinutes < 0) {
    throw new ApiError(503, "SERVICE_UNAVAILABLE", "The session's late attendance policy is not configured.");
  }

  // The Firestore clock supplies both the classification instant and the stored check-in time.
  const checkedInAt = participation.readTime;
  const elapsedSecondsRoundedUp = checkedInAt.seconds - startsAt.seconds +
    Number(checkedInAt.nanoseconds > startsAt.nanoseconds);
  const lateMinutes = Math.max(0, Math.ceil(elapsedSecondsRoundedUp / 60) - gracePeriodMinutes);
  const attendanceStatus = lateMinutes > 0 ? "late" : "on_time";
  const fineId = lateMinutes > 0 ? `${session.id}_${studentUid}` : null;
  const timestamp = FieldValue.serverTimestamp();
  const attendance = { attendanceStatus, lateMinutes, fineId };
  const amount: unknown = sessionFineAmount ?? course.get("fineAmount");
  const fineAmount = typeof amount === "number" && Number.isSafeInteger(amount) && amount > 0 ? amount : undefined;

  if (fineId !== null) {
    if (fineAmount === undefined) {
      throw new ApiError(503, "SERVICE_UNAVAILABLE", "The session's late fine amount is not configured.");
    }
    if (!isFirestoreDocumentId(fineId)) throw new Error("The fine ID is invalid.");
    transaction.create(session.ref.firestore.collection("fines").doc(fineId), {
      studentId: studentUid,
      sessionId: session.id,
      classId: session.get("classId"),
      labId,
      participationId: participationRef.id,
      sessionTitle: session.get("title") ?? null,
      lateMinutes,
      amount: fineAmount,
      currency: "IDR",
      status: "unpaid",
      orderId: null,
      paidAt: null,
      createdAt: timestamp,
      updatedAt: timestamp,
    });
    enqueueFineNotification(transaction, session.ref.firestore, {
      type: "fine_created", fineId, recipientUid: studentUid, sessionId: session.id,
    });
  }

  // Copy missing policy fields on legacy sessions in the same transaction as attendance.
  const missingPolicy: { gracePeriodMinutes?: number; fineAmount?: number } = {};
  if (sessionGracePeriod == null) missingPolicy.gracePeriodMinutes = gracePeriodMinutes;
  if (sessionFineAmount == null && fineAmount !== undefined) missingPolicy.fineAmount = fineAmount;
  if (Object.keys(missingPolicy).length > 0) {
    transaction.update(session.ref, { ...missingPolicy, updatedAt: timestamp });
  }

  if (participation.exists) {
    transaction.update(participationRef, {
      ...attendance,
      attendanceCreatedAt: timestamp,
      attendanceUpdatedAt: timestamp,
      attendanceCheckedInAt: checkedInAt,
    });
    return { ...attendance, checkedInAt };
  }

  const studentName: unknown = membership.get("studentName");
  const studentNumber: unknown = membership.get("studentNumber");
  if (typeof studentName !== "string" || (typeof studentNumber !== "string" && studentNumber !== null)) {
    throw new Error("Membership has invalid student details.");
  }

  transaction.create(participationRef, {
    ...attendance,
    sessionId: session.id,
    classId: session.get("classId"),
    assistantId: session.get("assistantId"),
    studentId: studentUid,
    studentName,
    studentNumber,
    kind: "attendance",
    createdAt: timestamp,
    updatedAt: timestamp,
    checkedInAt,
  });
  return { ...attendance, checkedInAt };
}

type CheckInLocationVerifier = (
  transaction: Transaction,
  session: DocumentSnapshot,
  location: ReturnType<typeof readCheckInRequest>["location"],
) => Promise<DocumentSnapshot>;

export async function verifyCheckInLocation(
  transaction: Transaction,
  session: DocumentSnapshot,
  location: ReturnType<typeof readCheckInRequest>["location"],
  policy: CheckInLocationPolicy = defaultCheckInLocationPolicy,
) {
  const labId: unknown = session.get("labId");
  if (!isFirestoreDocumentId(labId) || labId.trim() !== labId) {
    throw new ApiError(503, "SERVICE_UNAVAILABLE", "Session location is not configured.");
  }

  const laboratory = await transaction.get(session.ref.firestore.collection("laboratories").doc(labId));
  const referenceLocation: unknown = laboratory.get("geoPoint");
  const radiusMeters: unknown = laboratory.get("radiusMeters");

  if (
    laboratory.get("isActive") !== true ||
    !isCoordinates(referenceLocation) ||
    typeof radiusMeters !== "number" ||
    !Number.isFinite(radiusMeters) ||
    radiusMeters <= 0
  ) {
    throw new ApiError(
      503,
      "SERVICE_UNAVAILABLE",
      "Session location is not configured."
    );
  }

  const { capturedAt, accuracyMeters } = location;
  if (capturedAt !== undefined) {
    const ageMs = session.readTime.toMillis() - capturedAt;
    if (ageMs > policy.maxAgeMs) {
      throw new ApiError(422, "LOCATION_UNAVAILABLE", "The device location is too old. Get a fresh location and try again.");
    }
    if (ageMs < -policy.maxFutureSkewMs) {
      throw new ApiError(422, "LOCATION_UNAVAILABLE", "The device location timestamp is ahead of server time. Check the device clock and try again.");
    }
    if (accuracyMeters > policy.maxAccuracyMeters) {
      throw new ApiError(422, "LOCATION_UNAVAILABLE", "The device location is not accurate enough. Enable precise location and try again.");
    }
  } else if (policy.requireCapturedAt) {
    throw new ApiError(422, "LOCATION_UNAVAILABLE", "A device location timestamp is required.");
  }

  const distance = haversineDistanceMeters(
    location,
    referenceLocation
  );

  if (distance > radiusMeters) {
    throw new ApiError(
      403,
      "OUTSIDE_GEOFENCE",
      "You are outside the permitted attendance area."
    );
  }
  return laboratory;
}

export async function checkIn(
  firestore: Firestore,
  studentUid: string,
  body: unknown,
  verifyLocation?: CheckInLocationVerifier,
) {
  return firestore.runTransaction(async (transaction) => {
    const { session, membership, course, location } = await validateQrAndStudentEligibility(
      firestore,
      transaction,
      studentUid,
      body,
    );
    if (!verifyLocation) {
      throw new ApiError(503, "SERVICE_UNAVAILABLE", "Check-in location verification is unavailable.");
    }
    const laboratory = await verifyLocation(transaction, session, location);
    const { checkedInAt, ...attendance } = await writeAttendanceParticipation(
      transaction, studentUid, session, membership, course, laboratory.id,
    );
    return { sessionId: session.id, status: "present" as const, ...attendance, checkedInAt: checkedInAt.toDate().toISOString() };
  });
}
