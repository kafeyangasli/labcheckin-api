import { Buffer } from "node:buffer";
import { Timestamp, type Firestore, type QueryDocumentSnapshot } from "firebase-admin/firestore";
import { ApiError } from "../middleware/errorHandler.ts";
import { isFirestoreDocumentId } from "../utils/documentId.ts";
import { isOrderId } from "./midtrans.service.ts";

const reportFields = ["fineId", "sessionId", "sessionTitle", "labId", "amount", "status", "createdAt", "paidAt"];
const reconciliationFields = ["duplicateSettlementOf", "reconciliationStatus"];

function reportDate(value: unknown) {
  if (value instanceof Timestamp) return value.toDate().toISOString();
  return typeof value === "string" || (typeof value === "number" && Number.isFinite(value)) ? value : null;
}

function paymentReport(document: QueryDocumentSnapshot) {
  const { fineId, sessionId, sessionTitle, labId, amount, status, createdAt, paidAt } = document.data();
  return {
    id: document.id,
    orderId: document.id,
    fineId: typeof fineId === "string" ? fineId : null,
    sessionId: typeof sessionId === "string" ? sessionId : null,
    sessionTitle: typeof sessionTitle === "string" ? sessionTitle : null,
    labId: typeof labId === "string" ? labId : null,
    amount: typeof amount === "number" && Number.isSafeInteger(amount) && amount > 0 ? amount : null,
    status: status === "pending" || status === "success" || status === "failed" ? status : null,
    createdAt: reportDate(createdAt),
    paidAt: reportDate(paidAt),
  };
}

export async function getStudentPaymentHistory(firestore: Firestore, uid: string, count: number, after?: string) {
  if (!isFirestoreDocumentId(uid)) throw new ApiError(403, "FORBIDDEN", "Profil Praktikan tidak valid.");
  return firestore.runTransaction(async (transaction) => {
    const profile = await transaction.get(firestore.collection("users").doc(uid));
    if (profile.get("role") !== "student" || profile.get("requestedRole") !== "student") {
      throw new ApiError(403, "FORBIDDEN", "Akses riwayat pembayaran belum diizinkan.");
    }

    const attempts = firestore.collection("paymentTransactions");
    let query = attempts.where("studentId", "==", uid).orderBy("createdAt", "desc")
      .select(...reportFields, "currency").limit(count);
    if (after !== undefined) {
      const cursor = await transaction.get(attempts.doc(after));
      if (!cursor.exists || cursor.get("studentId") !== uid || cursor.get("createdAt") == null) {
        throw new ApiError(400, "VALIDATION_ERROR", "Halaman riwayat tidak valid.");
      }
      query = query.startAfter(cursor);
    }

    const result = await transaction.get(query);
    return result.docs.map((document) => {
      const report = paymentReport(document);
      if (!isFirestoreDocumentId(report.sessionId) || report.fineId !== `${report.sessionId}_${uid}`
        || document.get("currency") !== "IDR" || report.amount === null || report.status === null) {
        throw new ApiError(503, "SERVICE_UNAVAILABLE", "Data riwayat pembayaran tidak valid.");
      }
      return report;
    });
  }, { readOnly: true });
}

export async function getCoordinatorPaymentReport(firestore: Firestore, uid: string, start: Date, end: Date) {
  if (!isFirestoreDocumentId(uid)) throw new ApiError(403, "FORBIDDEN", "Profil Aslab tidak valid.");
  return firestore.runTransaction(async (transaction) => {
    const profile = await transaction.get(firestore.collection("users").doc(uid));
    if (profile.get("role") !== "coordinator") {
      throw new ApiError(403, "FORBIDDEN", "Akses rekap pembayaran belum diizinkan.");
    }

    const attempts = firestore.collection("paymentTransactions").select(...reportFields, ...reconciliationFields);
    const dateRanges = [
      attempts.where("createdAt", ">=", Timestamp.fromDate(start)).where("createdAt", "<", Timestamp.fromDate(end)),
      attempts.where("createdAt", ">=", start.getTime()).where("createdAt", "<", end.getTime()),
      attempts.orderBy("createdAt").startAt("").endBefore(Buffer.alloc(0)),
    ];
    const snapshots = await Promise.all(dateRanges.map((query) => transaction.get(query)));
    const reports = new Map<string, ReturnType<typeof coordinatorPaymentReport>>();
    for (const snapshot of snapshots) {
      for (const document of snapshot.docs) {
        const report = coordinatorPaymentReport(document);
        const date = report.createdAt === null ? NaN : new Date(report.createdAt).getTime();
        if (date >= start.getTime() && date < end.getTime()) reports.set(report.id, report);
      }
    }
    return [...reports.values()];
  }, { readOnly: true });
}

function coordinatorPaymentReport(document: QueryDocumentSnapshot) {
  const duplicateSettlementOf: unknown = document.get("duplicateSettlementOf");
  const reconciliationStatus: unknown = document.get("reconciliationStatus");
  return {
    ...paymentReport(document),
    duplicateSettlementOf: isOrderId(duplicateSettlementOf) ? duplicateSettlementOf : null,
    reconciliationStatus: reconciliationStatus === "manual_review" || reconciliationStatus === "retry_scheduled" || reconciliationStatus === "verified"
      ? reconciliationStatus : null,
  };
}
