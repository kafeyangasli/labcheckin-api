import { Router, type Response } from "express";
import type { Auth } from "firebase-admin/auth";
import type { Firestore } from "firebase-admin/firestore";
import type { CheckInLocationPolicy } from "../config/env.ts";
import {
  createCheckInController,
  createIssueQrController,
  createValidateQrController,
} from "../controllers/attendance.controller.ts";
import {
  createMidtransWebhookController,
  createPaymentCheckoutController,
  createPaymentStatusController,
} from "../controllers/payment.controller.ts";
import {
  createOpenSessionController, createRoomAvailabilityController, createSessionController, createUpdateScheduleController,
} from "../controllers/session.controller.ts";
import { authenticate, type AuthLocals } from "../middleware/authenticate.ts";

export function createApiRouter(auth: Auth, firestore: Firestore, locationPolicy?: CheckInLocationPolicy) {
  const router = Router();
  const requireAuth = authenticate(auth);

  router.get("/auth/me", requireAuth, (_req, res: Response<unknown, AuthLocals>) => {
    res.set("Cache-Control", "no-store").json({ ok: true, data: { uid: res.locals.uid } });
  });
  router.post("/attendance/qr/issue", requireAuth, createIssueQrController(firestore));
  router.post("/attendance/qr/validate", requireAuth, createValidateQrController(firestore));
  router.post("/attendance/check-in", requireAuth, createCheckInController(firestore, locationPolicy));
  router.post("/sessions/availability", requireAuth, createRoomAvailabilityController(firestore));
  router.post("/sessions", requireAuth, createSessionController(firestore));
  router.post("/sessions/:sessionId/open", requireAuth, createOpenSessionController(firestore));
  router.patch("/sessions/:sessionId/schedule", requireAuth, createUpdateScheduleController(firestore));
  router.post("/payments/create-transaction", requireAuth, createPaymentCheckoutController(firestore));
  router.post("/payments/midtrans-webhook", createMidtransWebhookController(firestore));
  router.get("/payments/:orderId/status", requireAuth, createPaymentStatusController(firestore));

  return router;
}
