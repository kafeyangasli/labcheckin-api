import { createHash } from "node:crypto";
import type { DocumentReference, DocumentSnapshot, Transaction } from "firebase-admin/firestore";
import { ApiError } from "../middleware/errorHandler.ts";

const identifiers = {
  classes: { field: "code", activeField: "isArchived", activeValue: false, label: "Kode kelas" },
  laboratories: { field: "geotagId", activeField: "isActive", activeValue: true, label: "Kode geotag" },
} as const;

export type CatalogCollection = keyof typeof identifiers;

function normalizedIdentifier(kind: CatalogCollection, value: unknown) {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  return kind === "classes" ? trimmed.toLowerCase() : trimmed.toUpperCase();
}

function reservation(target: DocumentReference, kind: CatalogCollection, key: string) {
  const id = createHash("sha256").update(JSON.stringify([kind, key])).digest("hex");
  return target.firestore.collection("catalogIdentifierReservations").doc(id);
}

export async function reserveCatalogIdentifier(
  transaction: Transaction, kind: CatalogCollection, target: DocumentReference,
  previous: DocumentSnapshot, next: Record<string, unknown> | null,
) {
  const { field, activeField, activeValue, label } = identifiers[kind];
  const previousKey = previous.get(activeField) === activeValue ? normalizedIdentifier(kind, previous.get(field)) : "";
  const nextKey = next && next[activeField] === activeValue ? normalizedIdentifier(kind, next[field]) : "";
  if (previousKey === nextKey) return;

  const oldClaim = previousKey ? await transaction.get(reservation(target, kind, previousKey)) : undefined;
  const newClaim = nextKey ? await transaction.get(reservation(target, kind, nextKey)) : undefined;
  if (newClaim) {
    const conflict = new ApiError(409, "CONFLICT", `${label} sudah dipakai oleh data aktif lain.`);
    if (newClaim.exists && newClaim.get("ownerId") !== target.id) throw conflict;
    if (!newClaim.exists) {
      // Legacy records may not yet have reservations. Check them before claiming a key.
      const active = await transaction.get(target.parent.where(activeField, "==", activeValue).select(field));
      if (active.docs.some((item) => item.id !== target.id && normalizedIdentifier(kind, item.get(field)) === nextKey)) {
        throw conflict;
      }
      transaction.create(newClaim.ref, { ownerId: target.id });
    }
  }
  if (oldClaim && oldClaim.get("ownerId") === target.id) transaction.delete(oldClaim.ref);
}
