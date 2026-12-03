import { FieldValue, GeoPoint, type Firestore, type Transaction } from "firebase-admin/firestore";
import { ApiError } from "../middleware/errorHandler.ts";
import { isFirestoreDocumentId } from "../utils/documentId.ts";
import { isCoordinates } from "../utils/geo.ts";
import { reserveCatalogIdentifier } from "./catalogIdentifiers.ts";

const classFields = new Set(["name", "code", "course", "assistantId", "aslabId", "labId", "fineAmount", "gracePeriodMinutes", "isArchived"]);
const labFields = new Set(["name", "geotagId", "latitude", "longitude", "radiusMeters", "isActive", "capacity", "description"]);

function invalid(message: string): never {
  throw new ApiError(400, "VALIDATION_ERROR", message);
}

function readPatch(body: unknown, fields: ReadonlySet<string>) {
  if (!body || typeof body !== "object" || Array.isArray(body)) invalid("Send a JSON object.");
  const keys = Object.keys(body);
  if (!keys.length || keys.some((key) => !fields.has(key))) invalid("Send only supported catalog fields.");
  return body as Record<string, unknown>;
}

function validText(value: unknown, max: number): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= max;
}

function validId(value: unknown): value is string {
  return isFirestoreDocumentId(value) && value.length <= 128;
}

function validInteger(value: unknown, min: number) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min;
}

async function requireCoordinator(firestore: Firestore, transaction: Transaction, uid: string) {
  if (!isFirestoreDocumentId(uid)) throw new ApiError(403, "FORBIDDEN", "Profil Aslab tidak valid.");
  const profile = await transaction.get(firestore.collection("users").doc(uid));
  if (profile.get("role") !== "coordinator") throw new ApiError(403, "FORBIDDEN", "Hanya Aslab yang dapat mengelola data ini.");
}

export async function saveCatalogClass(firestore: Firestore, uid: string, body: unknown, classId?: string) {
  const patch = { ...readPatch(body, classFields) };
  if (typeof patch.code === "string") patch.code = patch.code.trim();
  const classes = firestore.collection("classes");
  const target = classId === undefined ? classes.doc() : classes.doc(classId);

  return firestore.runTransaction(async (transaction) => {
    await requireCoordinator(firestore, transaction, uid);
    const current = await transaction.get(target);
    if (classId !== undefined && !current.exists) throw new ApiError(404, "NOT_FOUND", "Kelas tidak ditemukan.");
    if (current.exists && current.get("isArchived") !== false) {
      throw new ApiError(409, "CLASS_ARCHIVED", "Kelas sudah diarsipkan.");
    }
    const next: Record<string, unknown> = { ...(current.data() ?? { timeZone: "Asia/Jakarta", isArchived: false }), ...patch };
    if (typeof next.isArchived !== "boolean" || (!current.exists && next.isArchived)) invalid("Status arsip kelas tidak valid.");

    const archiveOnly = current.exists && patch.isArchived === true && Object.keys(patch).length === 1;
    if (!archiveOnly) {
      if (!validText(next.name, 200) || !validText(next.code, 64) || !validText(next.course, 200) || !validText(next.timeZone, 100)) {
        invalid("Nama, kode, mata kuliah, atau zona waktu kelas tidak valid.");
      }
      if ((!current.exists || "gracePeriodMinutes" in patch || "fineAmount" in patch) &&
        (!validInteger(next.gracePeriodMinutes, 0) || !validInteger(next.fineAmount, 1))) {
        invalid("Kebijakan keterlambatan dan denda tidak valid.");
      }
      if (!current.exists || current.get("assistantId") !== next.assistantId) {
        if (!validId(next.assistantId)) invalid("Pilih Asprak pengampu.");
        const assistant = await transaction.get(firestore.collection("users").doc(next.assistantId));
        if (assistant.get("role") !== "assistant" || assistant.get("requestedRole") !== "assistant") invalid("Pilih Asprak aktif.");
      }
      if (next.labId != null && current.get("labId") !== next.labId) {
        if (!validId(next.labId)) invalid("ID laboratorium tidak valid.");
        const lab = await transaction.get(firestore.collection("laboratories").doc(next.labId));
        if (lab.get("isActive") !== true) throw new ApiError(409, "LAB_UNAVAILABLE", "Pilih laboratorium yang aktif.");
      }
      if (next.aslabId != null && current.get("aslabId") !== next.aslabId) {
        if (!validId(next.aslabId)) invalid("ID Aslab tidak valid.");
        const aslab = await transaction.get(firestore.collection("users").doc(next.aslabId));
        if (aslab.get("role") !== "coordinator") invalid("Pilih akun Aslab yang aktif.");
      }
    }

    await reserveCatalogIdentifier(transaction, "classes", target, current, next);
    const timestamp = FieldValue.serverTimestamp();
    if (current.exists) transaction.update(target, { ...patch, updatedAt: timestamp });
    else transaction.create(target, { ...next, createdAt: timestamp, updatedAt: timestamp });
    return { classId: target.id };
  });
}

export async function saveCatalogLaboratory(firestore: Firestore, uid: string, body: unknown, labId?: string) {
  const { latitude, longitude, ...patch } = readPatch(body, labFields);
  if (typeof patch.geotagId === "string") patch.geotagId = patch.geotagId.trim().toUpperCase();
  if (latitude !== undefined || longitude !== undefined) {
    const point = { latitude, longitude };
    if (!isCoordinates(point)) invalid("Koordinat laboratorium tidak valid.");
    patch.geoPoint = new GeoPoint(point.latitude, point.longitude);
  }
  const labs = firestore.collection("laboratories");
  const target = labId === undefined ? labs.doc() : labs.doc(labId);

  return firestore.runTransaction(async (transaction) => {
    await requireCoordinator(firestore, transaction, uid);
    const current = await transaction.get(target);
    if (labId !== undefined && !current.exists) throw new ApiError(404, "NOT_FOUND", "Laboratorium tidak ditemukan.");
    const next: Record<string, unknown> = { ...(current.data() ?? { isActive: true }), ...patch };
    if (!validText(next.name, 200) || !validText(next.geotagId, 10) || !(next.geoPoint instanceof GeoPoint)
      || typeof next.radiusMeters !== "number" || !Number.isFinite(next.radiusMeters) || next.radiusMeters <= 0
      || typeof next.isActive !== "boolean" || (next.capacity !== undefined && next.capacity !== null && !validInteger(next.capacity, 1))
      || (next.description !== undefined && next.description !== null && typeof next.description !== "string")) {
      invalid("Data laboratorium tidak valid.");
    }

    await reserveCatalogIdentifier(transaction, "laboratories", target, current, next);
    const timestamp = FieldValue.serverTimestamp();
    if (current.exists) {
      transaction.update(target, {
        ...patch,
        ...(patch.capacity === null ? { capacity: FieldValue.delete() } : {}),
        ...(patch.description === null ? { description: FieldValue.delete() } : {}),
        updatedAt: timestamp,
      });
    } else {
      if (next.capacity === null) delete next.capacity;
      if (next.description === null) delete next.description;
      transaction.create(target, { ...next, createdAt: timestamp, updatedAt: timestamp });
    }
    return { labId: target.id };
  });
}
