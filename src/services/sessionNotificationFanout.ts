import { FieldPath, FieldValue, Timestamp, type Firestore, type QueryDocumentSnapshot } from "firebase-admin/firestore";
import { isFirestoreDocumentId } from "../utils/documentId.ts";
import { enqueueSessionDelivery, SESSION_NOTIFICATION_EVENTS, type SessionFanout } from "./notificationJobs.ts";

const PAGE_SIZE = 50;
const SNAPSHOT_WINDOW_MS = 60 * 60_000;

async function readPage(firestore: Firestore, fanout: SessionFanout) {
  const { classId } = fanout.event;
  const memberships = firestore.collection("memberships")
    .where("classId", "==", classId).where("isActive", "==", true)
    .orderBy(FieldPath.documentId()).limit(PAGE_SIZE + 1).select("studentId");
  const query = fanout.cursor === null ? memberships : memberships.startAfter(fanout.cursor);

  return firestore.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(query);
    const page = snapshot.docs.slice(0, PAGE_SIZE);
    const studentRefs = page.flatMap((membership) => {
      const studentId: unknown = membership.get("studentId");
      return isFirestoreDocumentId(studentId) && membership.id === `${classId}_${studentId}`
        ? [firestore.collection("users").doc(studentId)] : [];
    });
    const profiles = studentRefs.length ? await transaction.getAll(...studentRefs) : [];
    const recipients = profiles.filter((profile) =>
      profile.get("role") === "student" && profile.get("requestedRole") === "student",
    ).map(({ id }) => id);
    const cursor = snapshot.size > PAGE_SIZE ? page[PAGE_SIZE - 1].id : null;
    return { recipients, cursor };
  }, { readOnly: true, readTime: fanout.createdAt });
}

async function expandEvent(firestore: Firestore, snapshot: QueryDocumentSnapshot) {
  const fanout = snapshot.data() as SessionFanout;
  let page: Awaited<ReturnType<typeof readPage>> | undefined;
  const expiresAt = fanout.createdAt.toMillis() + SNAPSHOT_WINDOW_MS;
  if (snapshot.readTime.toMillis() < expiresAt) {
    try {
      page = await readPage(firestore, fanout);
    } catch {
      // Leave the cursor at the last committed page and retry the same snapshot.
    }
  }

  const expired = await firestore.runTransaction(async (transaction) => {
    const current = await transaction.get(snapshot.ref);
    if (!current.updateTime?.isEqual(snapshot.updateTime)) return false;
    const timestamp = FieldValue.serverTimestamp();
    const now = current.readTime.toMillis();
    if (!page) {
      const expired = now >= expiresAt;
      const delay = Math.min(60_000, 5_000 * 2 ** Math.min(fanout.attempts, 4));
      transaction.update(snapshot.ref, {
        attempts: fanout.attempts + 1, updatedAt: timestamp,
        status: expired ? "failed" : "queued",
        lastError: expired ? "ROSTER_SNAPSHOT_EXPIRED" : "ROSTER_READ_FAILED",
        nextAttemptAt: expired ? FieldValue.delete() : Timestamp.fromMillis(Math.min(expiresAt, now + delay)),
      });
      return expired;
    }
    for (const recipientUid of page.recipients) {
      enqueueSessionDelivery(transaction, firestore, snapshot.id, fanout, recipientUid);
    }
    transaction.update(snapshot.ref, {
      cursor: page.cursor, attempts: 0, lastError: null, updatedAt: timestamp,
      status: page.cursor === null ? "expanded" : "queued",
      nextAttemptAt: page.cursor === null ? FieldValue.delete() : timestamp,
    });
    return false;
  });
  if (expired) console.error("Session notification fan-out exceeded the roster snapshot window.");
}

export async function expandDueSessionNotifications(firestore: Firestore) {
  const due = await firestore.collection(SESSION_NOTIFICATION_EVENTS)
    .where("nextAttemptAt", "<=", Timestamp.now()).orderBy("nextAttemptAt").limit(5).get();
  const results = await Promise.allSettled(due.docs.map((snapshot) => expandEvent(firestore, snapshot)));
  if (results.some(({ status }) => status === "rejected")) {
    throw new Error("Session notification worker could not expand one or more events.");
  }
}
