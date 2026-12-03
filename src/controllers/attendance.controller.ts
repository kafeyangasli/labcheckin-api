import type { Request, Response } from "express";
import type { Firestore } from "firebase-admin/firestore";
import type { CheckInLocationPolicy } from "../config/env.ts";
import type { AuthLocals } from "../middleware/authenticate.ts";
import { ApiError } from "../middleware/errorHandler.ts";
import { checkIn, validateQrForStudent, verifyCheckInLocation } from "../services/attendance.service.ts";
import { getOrIssueQr } from "../services/qr.service.ts";
import { isFirestoreDocumentId } from "../utils/documentId.ts";

export function createAssistantQrController(firestore: Firestore, mode: "issue" | "restore") {
  return async (req: Request, res: Response<unknown, AuthLocals>) => {
    res.set("Cache-Control", "no-store");
    if (req.is("application/json") === false) {
      throw new ApiError(415, "UNSUPPORTED_MEDIA_TYPE", "Use Content-Type application/json.");
    }

    const body: unknown = req.body;
    if (
      body === null ||
      typeof body !== "object" ||
      !("sessionId" in body) ||
      Object.keys(body).length !== 1 ||
      !isFirestoreDocumentId(body.sessionId)
    ) {
      throw new ApiError(400, "VALIDATION_ERROR", "Send only a valid sessionId.");
    }

    const result = await getOrIssueQr(firestore, res.locals.uid, body.sessionId, mode);
    if (result === null) {
      res.status(204).end();
      return;
    }
    res.status(200).json(result);
  };
}

export function createValidateQrController(firestore: Firestore) {
  return async (req: Request, res: Response<unknown, AuthLocals>) => {
    if (req.is("application/json") === false) {
      throw new ApiError(415, "UNSUPPORTED_MEDIA_TYPE", "Use Content-Type application/json.");
    }

    const body: unknown = req.body;
    if (
      body === null ||
      typeof body !== "object" ||
      !("sessionId" in body) ||
      !("qrPayload" in body) ||
      Object.keys(body).length !== 2 ||
      !isFirestoreDocumentId(body.sessionId) ||
      typeof body.qrPayload !== "string"
    ) {
      throw new ApiError(400, "VALIDATION_ERROR", "Send only a valid sessionId and a qrPayload string.");
    }

    const { sessionId, qrPayload } = body;
    await validateQrForStudent(firestore, res.locals.uid, sessionId, qrPayload);
    res.set("Cache-Control", "no-store").status(200).json({
      ok: true,
      data: { sessionId, qrVerified: true },
    });
  };
}

export function createCheckInController(firestore: Firestore, locationPolicy?: CheckInLocationPolicy) {
  return async (req: Request, res: Response<unknown, AuthLocals>) => {
    if (req.is("application/json") === false) {
      throw new ApiError(415, "UNSUPPORTED_MEDIA_TYPE", "Use Content-Type application/json.");
    }

    const data = await checkIn(firestore, res.locals.uid, req.body,
      (transaction, session, location) => verifyCheckInLocation(transaction, session, location, locationPolicy));
    res.set("Cache-Control", "no-store").status(200).json({ ok: true, data });
  };
}
