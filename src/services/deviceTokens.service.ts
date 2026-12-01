import { createHash, randomUUID } from "node:crypto";
import { Expo } from "expo-server-sdk";
import { FieldValue, Timestamp, type DocumentSnapshot, type Firestore } from "firebase-admin/firestore";
import { ApiError } from "../middleware/errorHandler.ts";

export const MAX_DEVICES_PER_USER = 10;
const REGISTRATION_LEASE_MS = 7 * 24 * 60 * 60_000;

export function isInstallationId(value: unknown): value is string {
  return typeof value === "string" && value === value.trim() && /^[A-Za-z0-9_-]{16,128}$/.test(value);
}

export function isDetachKey(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value);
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

function expired(snapshot: DocumentSnapshot, now: number) {
  const expiresAt: unknown = snapshot.get("expiresAt");
  return expiresAt instanceof Timestamp && expiresAt.toMillis() <= now;
}

export function readDevice(snapshot: DocumentSnapshot, recipientUid: string) {
  const { userId, installationId, expoPushToken, registrationId } = snapshot.data() ?? {};
  if (
    userId !== recipientUid ||
    !isInstallationId(installationId) ||
    snapshot.id !== installationKey([userId, installationId]) ||
    !isExpoToken(expoPushToken) ||
    typeof registrationId !== "string" ||
    expired(snapshot, snapshot.readTime.toMillis())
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
  detachKey?: string,
) {
  const devices = deviceTokens(firestore);
  const registration = devices.doc(installationKey([uid, installationId]));
  const registrationId = randomUUID();
  const detachKeyHash = detachKey && installationKey([installationId, detachKey]);
  const revocation = detachKeyHash ? firestore.collection("deviceTokenRevocations").doc(detachKeyHash) : undefined;
  const locks = firestore.collection("deviceTokenLocks");
  const lockRefs = [
    locks.doc(installationKey(["user", uid])),
    locks.doc(installationKey(["installation", installationId])),
    locks.doc(installationKey(["token", expoPushToken])),
  ];

  const registered = await firestore.runTransaction(async (transaction) => {
    // Serialize registrations even when the corresponding queries return no documents.
    const [detached] = await transaction.getAll(...(revocation ? [revocation, ...lockRefs] : lockRefs));
    if (revocation && detached.exists) {
      throw new ApiError(409, "ATTACHMENT_DETACHED", "This push attachment was detached. Sign in again to register it.");
    }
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
    const now = current.readTime.toMillis();
    for (const device of otherDevices.docs) {
      if (device.id !== registration.id && expired(device, now)) replaced.set(device.id, device.ref);
    }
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
      ...(detachKeyHash ? {
        detachKeyHash,
        expiresAt: Timestamp.fromMillis(now + REGISTRATION_LEASE_MS),
      } : {}),
    });
    return true;
  });
  if (!registered) {
    throw new ApiError(409, "DEVICE_LIMIT_REACHED", "The account already has the maximum number of devices.");
  }
}

export async function deleteDeviceToken(firestore: Firestore, uid: string, installationId: string) {
  const registration = deviceTokens(firestore).doc(installationKey([uid, installationId]));
  await firestore.runTransaction(async (transaction) => {
    const current = await transaction.get(registration);
    if (current.exists && !current.get("detachKeyHash")) transaction.delete(registration);
  });
}

export async function detachDeviceToken(firestore: Firestore, installationId: string, detachKey: string) {
  const lock = firestore.collection("deviceTokenLocks").doc(installationKey(["installation", installationId]));
  const keyHash = installationKey([installationId, detachKey]);
  const revocation = firestore.collection("deviceTokenRevocations").doc(keyHash);
  await firestore.runTransaction(async (transaction) => {
    const [detached] = await transaction.getAll(revocation, lock);
    const matches = await transaction.get(deviceTokens(firestore).where("installationId", "==", installationId));
    const registrations = matches.docs.filter((candidate) => candidate.get("detachKeyHash") === keyHash);
    if (detached.exists && !registrations.length) return;

    for (const registration of registrations) transaction.delete(registration.ref);
    if (!detached.exists) {
      // Record the detachment even when an in-flight registration has yet to commit.
      transaction.create(revocation, {
        expiresAt: Timestamp.fromMillis(detached.readTime.toMillis() + REGISTRATION_LEASE_MS),
      });
    }
    if (registrations.length) transaction.set(lock, { updatedAt: FieldValue.serverTimestamp() });
  });
}
