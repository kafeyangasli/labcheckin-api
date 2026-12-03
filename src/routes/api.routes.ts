import { Router, type Response } from "express";
import type { Auth } from "firebase-admin/auth";
import type { Firestore } from "firebase-admin/firestore";
import type { CheckInLocationPolicy } from "../config/env.ts";
import {
  createCheckInController,
  createAssistantQrController,
  createValidateQrController,
} from "../controllers/attendance.controller.ts";
import {
  createMidtransWebhookController,
  createPaymentCheckoutController,
  createPaymentStatusController,
} from "../controllers/payment.controller.ts";
import {
  createDecideScheduleChangeController, createOpenSessionController, createPendingScheduleChangesController,
  createRoomAvailabilityController, createScheduleChangeStatusController, createSessionController, createUpdateScheduleController,
} from "../controllers/session.controller.ts";
import { authenticate, type AuthLocals } from "../middleware/authenticate.ts";
import { ApiError } from "../middleware/errorHandler.ts";
import { deleteUnreferencedLaboratory, getHistoricalClassLabel } from "../services/firestoreAccess.service.ts";
import { getStoredPaymentStatus } from "../services/payment.service.ts";
import { isOrderId } from "../services/midtrans.service.ts";
import { getCoordinatorPaymentReport, getStudentPaymentHistory } from "../services/paymentHistory.service.ts";
import { isFirestoreDocumentId } from "../utils/documentId.ts";
import { saveCatalogClass, saveCatalogLaboratory } from "../services/catalog.service.ts";

export function createApiRouter(auth: Auth, firestore: Firestore, locationPolicy?: CheckInLocationPolicy) {
  const router = Router();
  const requireAuth = authenticate(auth);

  router.get("/auth/me", requireAuth, (_req, res: Response<unknown, AuthLocals>) => {
    res.set("Cache-Control", "no-store").json({ ok: true, data: { uid: res.locals.uid } });
  });
  router.post("/classes", requireAuth, async (req, res: Response<unknown, AuthLocals>) => {
    const data = await saveCatalogClass(firestore, res.locals.uid, req.body);
    res.set("Cache-Control", "no-store").status(200).json({ ok: true, data });
  });
  router.patch("/classes/:classId", requireAuth, async (req, res: Response<unknown, AuthLocals>) => {
    const classId = req.params.classId;
    if (!isFirestoreDocumentId(classId)) throw new ApiError(400, "VALIDATION_ERROR", "ID kelas tidak valid.");
    await saveCatalogClass(firestore, res.locals.uid, req.body, classId);
    res.set("Cache-Control", "no-store").status(204).end();
  });
  router.post("/laboratories", requireAuth, async (req, res: Response<unknown, AuthLocals>) => {
    const data = await saveCatalogLaboratory(firestore, res.locals.uid, req.body);
    res.set("Cache-Control", "no-store").status(200).json({ ok: true, data });
  });
  router.patch("/laboratories/:labId", requireAuth, async (req, res: Response<unknown, AuthLocals>) => {
    const labId = req.params.labId;
    if (!isFirestoreDocumentId(labId)) throw new ApiError(400, "VALIDATION_ERROR", "ID laboratorium tidak valid.");
    await saveCatalogLaboratory(firestore, res.locals.uid, req.body, labId);
    res.set("Cache-Control", "no-store").status(204).end();
  });
  router.delete("/laboratories/:labId", requireAuth, async (req, res: Response<unknown, AuthLocals>) => {
    const labId = req.params.labId;
    if (!isFirestoreDocumentId(labId)) throw new ApiError(400, "VALIDATION_ERROR", "ID laboratorium tidak valid.");
    await deleteUnreferencedLaboratory(firestore, res.locals.uid, labId);
    res.set("Cache-Control", "no-store").status(204).end();
  });
  router.get("/sessions/:sessionId/historical-class", requireAuth, async (req, res: Response<unknown, AuthLocals>) => {
    const sessionId = req.params.sessionId;
    if (!isFirestoreDocumentId(sessionId)) throw new ApiError(400, "VALIDATION_ERROR", "ID sesi tidak valid.");
    const data = await getHistoricalClassLabel(firestore, res.locals.uid, sessionId);
    res.set("Cache-Control", "no-store").json({ ok: true, data });
  });
  router.post("/attendance/qr/issue", requireAuth, createAssistantQrController(firestore, "issue"));
  router.post("/attendance/qr/active", requireAuth, createAssistantQrController(firestore, "restore"));
  router.post("/attendance/qr/validate", requireAuth, createValidateQrController(firestore));
  router.post("/attendance/check-in", requireAuth, createCheckInController(firestore, locationPolicy));
  router.post("/sessions/availability", requireAuth, createRoomAvailabilityController(firestore));
  router.post("/sessions", requireAuth, createSessionController(firestore));
  router.post("/sessions/:sessionId/open", requireAuth, createOpenSessionController(firestore));
  router.patch("/sessions/:sessionId/schedule", requireAuth, createUpdateScheduleController(firestore));
  router.get("/sessions/:sessionId/schedule", requireAuth, createScheduleChangeStatusController(firestore));
  router.get("/sessions/schedule-requests", requireAuth, createPendingScheduleChangesController(firestore));
  router.post("/sessions/schedule-requests/:requestId/decision", requireAuth, createDecideScheduleChangeController(firestore));
  router.get("/payments/history", requireAuth, async (req, res: Response<unknown, AuthLocals>) => {
    const { count, after } = req.query;
    const pageSize = typeof count === "string" && /^\d{1,3}$/.test(count) ? Number(count) : 0;
    if (pageSize < 1 || pageSize > 100 || (after !== undefined && !isFirestoreDocumentId(after))) {
      throw new ApiError(400, "VALIDATION_ERROR", "Halaman riwayat tidak valid.");
    }
    const data = await getStudentPaymentHistory(firestore, res.locals.uid, pageSize, after);
    res.set("Cache-Control", "no-store").json({ ok: true, data });
  });
  router.get("/payments/coordinator-report", requireAuth, async (req, res: Response<unknown, AuthLocals>) => {
    const { start, end } = req.query;
    const from = new Date(typeof start === "string" ? start : NaN);
    const until = new Date(typeof end === "string" ? end : NaN);
    const interval = until.getTime() - from.getTime();
    if (!(interval > 0 && interval <= 32 * 86_400_000) || from.toISOString() !== start || until.toISOString() !== end) {
      throw new ApiError(400, "VALIDATION_ERROR", "Rentang rekap pembayaran tidak valid.");
    }
    const data = await getCoordinatorPaymentReport(firestore, res.locals.uid, from, until);
    res.set("Cache-Control", "no-store").json({ ok: true, data });
  });
  router.post("/payments/create-transaction", requireAuth, createPaymentCheckoutController(firestore));
  router.post("/payments/midtrans-webhook", createMidtransWebhookController(firestore));
  router.get("/payments/:orderId/status", requireAuth, createPaymentStatusController(firestore));
  router.get("/payments/:orderId/snapshot", requireAuth, async (req, res: Response<unknown, AuthLocals>) => {
    const { orderId } = req.params;
    if (!isOrderId(orderId)) throw new ApiError(400, "VALIDATION_ERROR", "ID pembayaran tidak valid.");
    const data = await getStoredPaymentStatus(firestore, res.locals.uid, orderId);
    res.set("Cache-Control", "no-store").json({ ok: true, data });
  });

  return router;
}
