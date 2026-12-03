import type { DocumentSnapshot, Transaction } from "firebase-admin/firestore";
import { ApiError } from "../middleware/errorHandler.ts";
import { isFirestoreDocumentId } from "../utils/documentId.ts";
import { isCoordinates } from "../utils/geo.ts";

export function requireActiveSessionClass(session: DocumentSnapshot, course: DocumentSnapshot) {
  if (session.get("isArchived") !== false) {
    throw new ApiError(409, "SESSION_ARCHIVED", "The session is inactive.");
  }
  if (course.get("isArchived") !== false) {
    throw new ApiError(409, "CLASS_ARCHIVED", "The class is inactive.");
  }
}

export async function requireAttendanceLaboratory(
  transaction: Transaction,
  session: DocumentSnapshot,
  unavailable = new ApiError(409, "LAB_UNAVAILABLE", "The session requires an active laboratory with a usable geofence."),
) {
  const labId: unknown = session.get("labId");
  if (!isFirestoreDocumentId(labId) || labId.trim() !== labId) throw unavailable;

  const laboratory = await transaction.get(session.ref.firestore.collection("laboratories").doc(labId));
  const referenceLocation: unknown = laboratory.get("geoPoint");
  const radiusMeters: unknown = laboratory.get("radiusMeters");
  if (laboratory.get("isActive") !== true || !isCoordinates(referenceLocation)
    || typeof radiusMeters !== "number" || !Number.isFinite(radiusMeters) || radiusMeters <= 0) {
    throw unavailable;
  }
  return { laboratory, referenceLocation, radiusMeters };
}
