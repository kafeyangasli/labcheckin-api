import { applicationDefault, initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { getFirestore } from "firebase-admin/firestore";

export function initializeFirebase(projectId: string) {
  const app = initializeApp({ credential: applicationDefault(), projectId });

  return {
    auth: getAuth(app),
    firestore: getFirestore(app),
  };
}
