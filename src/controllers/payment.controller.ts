import type { Request, Response } from "express";
import type { Firestore } from "firebase-admin/firestore";
import type { AuthLocals } from "../middleware/authenticate.ts";
import { ApiError } from "../middleware/errorHandler.ts";
import { isOrderId } from "../services/midtrans.service.ts";
import { applyMidtransWebhook, createPaymentCheckout, getPaymentStatus } from "../services/payment.service.ts";
import { isFirestoreDocumentId } from "../utils/documentId.ts";

export function createPaymentCheckoutController(firestore: Firestore) {
  return async (req: Request, res: Response<unknown, AuthLocals>) => {
    if (req.is("application/json") === false) {
      throw new ApiError(415, "UNSUPPORTED_MEDIA_TYPE", "Use Content-Type application/json.");
    }
    const body: unknown = req.body;
    if (!body || typeof body !== "object" || !("fineId" in body) ||
      Object.keys(body).length !== 1 || !isFirestoreDocumentId(body.fineId)) {
      throw new ApiError(400, "VALIDATION_ERROR", "Send only a valid fineId.");
    }

    const data = await createPaymentCheckout(firestore, res.locals.uid, body.fineId);
    res.set("Cache-Control", "no-store").status(200).json({ ok: true, data });
  };
}

export function createMidtransWebhookController(firestore: Firestore) {
  return async (req: Request, res: Response) => {
    if (req.is("application/json") === false) {
      throw new ApiError(415, "UNSUPPORTED_MEDIA_TYPE", "Use Content-Type application/json.");
    }
    await applyMidtransWebhook(firestore, req.body);
    res.set("Cache-Control", "no-store").status(200).json({ ok: true });
  };
}

export function createPaymentStatusController(firestore: Firestore) {
  return async (req: Request, res: Response<unknown, AuthLocals>) => {
    const { orderId } = req.params;
    if (!isOrderId(orderId)) throw new ApiError(400, "VALIDATION_ERROR", "Provide a valid orderId.");

    const data = await getPaymentStatus(firestore, res.locals.uid, orderId);
    res.set("Cache-Control", "no-store").status(200).json({ ok: true, data });
  };
}
