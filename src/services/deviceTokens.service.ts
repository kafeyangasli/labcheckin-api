import { createHash, randomUUID } from "node:crypto";
import { Expo } from "expo-server-sdk";
import { FieldValue, type DocumentSnapshot, type Firestore } from "firebase-admin/firestore";
import { ApiError } from "../middleware/errorHandler.ts";

export const MAX_DEVICES_PER_USER = 10;

export function isInstallationId(value: unknown): value is string {
  return typeof value === "string" && value === value.trim() && /^[A-Za-z0-9_-]{16,128}$/.test(value);
}

export function isExpoToken(value: unknown): value is string {
  return (
    Expo.isExpoPushToken(value) &&
    value === value.trim() &&
    value.length <= 256 &&
    /^(?:(?:Exponent|Expo)PushToken\[[A-Za-z0-9_-]+\]|[a-z0-9-]{36})$/i.test(value)
  );
}

function installationKey(parts: string[]) {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

export function deviceTokens(firestore: Firestore) {
  return firestore.collection("deviceTokens");
}

export function recipientDevices(firestore: Firestore, uid: string) {
  return deviceTokens(firestore).where("userId", "==", uid).limit(MAX_DEVICES_PER_USER);
}

export function readDevice(snapshot: DocumentSnapshot, recipientUid: string) {
  const { userId, installationId, expoPushToken, registrationId } = snapshot.data() ?? {};
  if (
    userId !== recipientUid ||
    !isInstallationId(installationId) ||
    snapshot.id !== installationKey([userId, installationId]) ||
    !isExpoToken(expoPushToken) ||
    typeof registrationId !== "string"
  ) {
    return null;
  }
  return { id: snapshot.id, expoPushToken, registrationId };
}

export async function registerDeviceToken(
  firestore: Firestore,
  uid: string,
  installationId: string,
  expoPushToken: string,
) {
  const devices = deviceTokens(firestore);
  const registration = devices.doc(installationKey([uid, installationId]));
  const registrationId = randomUUID();
  const locks = firestore.collection("deviceTokenLocks");
  const lockRefs = [
    locks.doc(installationKey(["user", uid])),
    locks.doc(installationKey(["installation", installationId])),
    locks.doc(installationKey(["token", expoPushToken])),
  ];

  const registered = await firestore.runTransaction(async (transaction) => {
    // Serialize registrations even when the corresponding queries return no documents.
    await transaction.getAll(...lockRefs);
    const current = await transaction.get(registration);
    const byInstallation = await transaction.get(devices.where("installationId", "==", installationId));
    const byToken = await transaction.get(devices.where("expoPushToken", "==", expoPushToken));
    const otherDevices = await transaction.get(
      devices.where("userId", "==", uid).limit(MAX_DEVICES_PER_USER + 1),
    );

    const replaced = new Map(
      [...byInstallation.docs, ...byToken.docs].map((snapshot) => [snapshot.id, snapshot.ref]),
    );
    replaced.delete(registration.id);
    const kept = otherDevices.docs.filter((snapshot) =>
      snapshot.id !== registration.id && !replaced.has(snapshot.id),
    );
    const atLimit = kept.length >= MAX_DEVICES_PER_USER;
    if (atLimit && replaced.size === 0) return false;

    // An account switch must remove stale ownership even when the new account is at capacity.
    for (const ref of replaced.values()) transaction.delete(ref);
    const timestamp = FieldValue.serverTimestamp();
    for (const ref of lockRefs) transaction.set(ref, { updatedAt: timestamp });
    if (atLimit) return false;

    transaction.set(registration, {
      userId: uid,
      installationId,
      expoPushToken,
      registrationId,
      createdAt: current.get("createdAt") ?? timestamp,
      updatedAt: timestamp,
    });
    return true;
  });
  if (!registered) {
    throw new ApiError(409, "DEVICE_LIMIT_REACHED", "The account already has the maximum number of devices.");
  }
}

export async function deleteDeviceToken(firestore: Firestore, uid: string, installationId: string) {
  await deviceTokens(firestore).doc(installationKey([uid, installationId])).delete();
}
