import type { Firestore } from "firebase-admin/firestore";
import { ApiError } from "../middleware/errorHandler.ts";
import { isFirestoreDocumentId } from "../utils/documentId.ts";
import { reserveCatalogIdentifier } from "./catalogIdentifiers.ts";

export async function deleteUnreferencedLaboratory(firestore: Firestore, uid: string, labId: string) {
  if (!isFirestoreDocumentId(uid)) throw new ApiError(403, "FORBIDDEN", "Profil Aslab tidak valid.");
  await firestore.runTransaction(async (transaction) => {
    const profile = await transaction.get(firestore.collection("users").doc(uid));
    if (profile.get("role") !== "coordinator") {
      throw new ApiError(403, "FORBIDDEN", "Hanya Aslab yang dapat menghapus laboratorium.");
    }
    const labRef = firestore.collection("laboratories").doc(labId);
    const lab = await transaction.get(labRef);
    if (!lab.exists) return;

    const collections = ["classes", "sessions", "fines", "paymentTransactions"];
    const references = await Promise.all(collections.map((name) =>
      transaction.get(firestore.collection(name).where("labId", "==", labId).limit(1))
    ));
    if (references.some((snapshot) => !snapshot.empty)) {
      throw new ApiError(409, "CONFLICT", "Laboratorium masih digunakan oleh kelas, sesi, atau riwayat pembayaran.");
    }

    const pendingRequests = await transaction.get(firestore.collection("sessionScheduleRequests")
      .where("proposedSchedule.labId", "==", labId)
      .where("status", "==", "pending"));
    await reserveCatalogIdentifier(transaction, "laboratories", labRef, lab, null);
    for (const request of pendingRequests.docs) {
      transaction.delete(request.ref);
    }
    transaction.delete(labRef);
  });
}

export async function getHistoricalClassLabel(firestore: Firestore, uid: string, sessionId: string) {
  if (!isFirestoreDocumentId(uid)) throw new ApiError(403, "FORBIDDEN", "Profil Praktikan tidak valid.");
  return firestore.runTransaction(async (transaction) => {
    const sessionRef = firestore.collection("sessions").doc(sessionId);
    const [profile, session, participation] = await transaction.getAll(
      firestore.collection("users").doc(uid), sessionRef, sessionRef.collection("participations").doc(uid),
    );
    const classId: unknown = session.get("classId");
    if (
      profile.get("role") !== "student" || profile.get("requestedRole") !== "student"
      || !isFirestoreDocumentId(classId)
      || participation.get("studentId") !== uid
      || participation.get("sessionId") !== sessionId || participation.get("classId") !== classId
      || !["attendance", "leave"].includes(participation.get("kind"))
    ) {
      throw new ApiError(403, "FORBIDDEN", "Informasi riwayat kelas tidak dapat diakses.");
    }

    const course = await transaction.get(firestore.collection("classes").doc(classId));
    const name: unknown = course.get("name");
    const subject: unknown = course.get("course");
    const code: unknown = course.get("code");
    return {
      name: typeof name === "string" ? name : null,
      course: typeof subject === "string" ? subject : null,
      code: typeof code === "string" ? code : null,
    };
  }, { readOnly: true });
}
