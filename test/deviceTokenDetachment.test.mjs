import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { deleteApp, initializeApp } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import { detachDeviceToken, deviceTokens, registerDeviceToken } from "../src/services/deviceTokens.service.ts";

const emulator = process.env.FIRESTORE_EMULATOR_HOST;

test("a keyed detach prevents registration from resurrecting the attachment", {
  skip: !emulator && "Start a local Firestore emulator and set FIRESTORE_EMULATOR_HOST.",
}, async (t) => {
  assert.match(emulator, /^(127\.0\.0\.1|localhost):\d+$/);
  const app = initializeApp({ projectId: "demo-labcheckin-audit" }, randomUUID());
  const firestore = getFirestore(app);
  t.after(async () => {
    await firestore.terminate();
    await deleteApp(app);
  });

  const installationId = randomUUID();
  const expoToken = `ExpoPushToken[${randomUUID()}]`;
  const oldKey = randomBytes(32).toString("base64url");
  const newKey = randomBytes(32).toString("base64url");
  const registration = deviceTokens(firestore).where("installationId", "==", installationId);

  await detachDeviceToken(firestore, installationId, oldKey);
  await assert.rejects(registerDeviceToken(firestore, "old-user", installationId, expoToken, oldKey), {
    status: 409, code: "ATTACHMENT_DETACHED",
  });
  assert.equal((await registration.get()).empty, true);

  await registerDeviceToken(firestore, "new-user", installationId, expoToken, newKey);
  await detachDeviceToken(firestore, installationId, oldKey);
  assert.equal((await registration.get()).docs[0]?.get("userId"), "new-user");

  const [refresh, detach] = await Promise.allSettled([
    registerDeviceToken(firestore, "new-user", installationId, expoToken, newKey),
    detachDeviceToken(firestore, installationId, newKey),
  ]);
  assert.equal(detach.status, "fulfilled");
  if (refresh.status === "rejected") {
    assert.equal(refresh.reason.code, "ATTACHMENT_DETACHED");
  }
  assert.equal((await registration.get()).empty, true);
});
