import { createHash } from "node:crypto";
import { FieldValue, type Firestore } from "firebase-admin/firestore";
import { ApiError } from "../middleware/errorHandler.ts";
import { isFirestoreDocumentId } from "../utils/documentId.ts";
import { NOTIFICATION_JOBS, type LeaveNotificationType } from "./notificationJobs.ts";

type LeaveStatus = "approved" | "rejected";

function isLeavePathId(value: unknown): value is string {
  return isFirestoreDocumentId(value) && value.length <= 128 && value.trim().length > 0;
}

export function parseLeaveId(value: unknown): { sessionId: string; studentId: string } {
  const invalidId = new ApiError(400, "VALIDATION_ERROR", "Provide a valid leave ID.");
  if (typeof value !== "string" || value.length > 1600) throw invalidId;

  let ids: unknown;
  try {
    ids = JSON.parse(value);
  } catch {
    throw invalidId;
  }
  if (!Array.isArray(ids) || ids.length !== 2) throw invalidId;
  const [sessionId, studentId]: unknown[] = ids;
  if (!isLeavePathId(sessionId) || !isLeavePathId(studentId)) throw invalidId;
  return { sessionId, studentId };
}

export async function decideLeave(
  firestore: Firestore,
  reviewerUid: string,
  sessionId: string,
  studentId: string,
  status: LeaveStatus,
  reviewNote: string | null,
) {
  const forbidden = new ApiError(403, "FORBIDDEN", "You are not authorized to review this leave request.");
  if (!isFirestoreDocumentId(reviewerUid)) throw forbidden;

  const reviewerRef = firestore.collection("users").doc(reviewerUid);
  const sessionRef = firestore.collection("sessions").doc(sessionId);
  const leaveRef = sessionRef.collection("participations").doc(studentId);
  const jobId = createHash("sha256").update(leaveRef.path).digest("hex");
  const jobRef = firestore.collection(NOTIFICATION_JOBS).doc(jobId);
  const type: LeaveNotificationType = status === "approved" ? "leave_approved" : "leave_rejected";

  await firestore.runTransaction(async (transaction) => {
    const [reviewer, session] = await transaction.getAll(reviewerRef, sessionRef);
    if (reviewer.get("role") !== "assistant") throw forbidden;
    if (!session.exists) throw new ApiError(404, "NOT_FOUND", "Leave request not found.");

    const classId: unknown = session.get("classId");
    if (!isLeavePathId(classId)) {
      throw new ApiError(500, "INTERNAL_ERROR", "The session's class could not be resolved.");
    }
    const [course, leave, membership] = await transaction.getAll(
      firestore.collection("classes").doc(classId),
      leaveRef,
      firestore.collection("memberships").doc(`${classId}_${studentId}`),
    );
    if (!course.exists) throw new ApiError(404, "NOT_FOUND", "Class not found.");
    if (course.get("assistantId") !== reviewerUid || session.get("assistantId") !== reviewerUid) {
      throw forbidden;
    }
    if (!leave.exists || leave.get("kind") !== "leave") {
      throw new ApiError(404, "NOT_FOUND", "Leave request not found.");
    }
    if (leave.get("assistantId") !== reviewerUid) throw forbidden;

    const recipientUid: unknown = leave.get("studentId");
    if (
      recipientUid !== studentId ||
      leave.get("sessionId") !== sessionId ||
      leave.get("classId") !== classId
    ) {
      throw new ApiError(500, "INTERNAL_ERROR", "The leave request could not be matched to its session.");
    }
    if (leave.get("status") !== "pending") {
      throw new ApiError(409, "CONFLICT", "The leave request is no longer pending.");
    }
    if (!membership.exists) {
      throw new ApiError(404, "NOT_FOUND", "The leave request's class membership was not found.");
    }
    if (membership.get("classId") !== classId || membership.get("studentId") !== recipientUid) {
      throw new ApiError(500, "INTERNAL_ERROR", "The leave request could not be matched to its class membership.");
    }

    const timestamp = FieldValue.serverTimestamp();
    transaction.update(leaveRef, {
      status, reviewedBy: reviewerUid, reviewedAt: timestamp, updatedAt: timestamp, reviewNote,
      ...(status === "approved" ? { absenceType: "excused_absence", fineExempt: true } : {}),
    });
    transaction.create(jobRef, {
      type,
      recipientUid,
      leaveId: jobId,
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
  });

  return {
    sessionId,
    studentId,
    status,
    reviewedBy: reviewerUid,
    reviewNote,
    notification: { status: "queued", jobId },
  };
}
