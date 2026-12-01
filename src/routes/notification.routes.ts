import { Router, json, type Request, type Response } from "express";
import type { Auth } from "firebase-admin/auth";
import type { Firestore } from "firebase-admin/firestore";
import { authenticate, type AuthLocals } from "../middleware/authenticate.ts";
import { ApiError } from "../middleware/errorHandler.ts";
import { createRateLimiter } from "../middleware/rateLimiter.ts";
import {
  deleteDeviceToken,
  detachDeviceToken,
  isDetachKey,
  isExpoToken,
  isInstallationId,
  registerDeviceToken,
} from "../services/deviceTokens.service.ts";
import { decideLeave, parseLeaveId } from "../services/leaveDecision.service.ts";

function getJsonBody(req: Request, optional = false): Record<string, unknown> {
  const mediaType = req.is("application/json");
  if (
    optional && (mediaType === null ||
      (req.get("Content-Length") === "0" && !req.get("Transfer-Encoding")))
  ) {
    return {};
  }
  if (!mediaType) {
    throw new ApiError(415, "UNSUPPORTED_MEDIA_TYPE", "Use Content-Type application/json.");
  }
  const body: unknown = req.body;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new ApiError(400, "VALIDATION_ERROR", "Send a JSON object.");
  }
  return body as Record<string, unknown>;
}

export function createNotificationRouter(auth: Auth, firestore: Firestore) {
  const router = Router();
  const ipLimit = createRateLimiter();
  const requireAuth = authenticate(auth);
  const parseJson = json({ limit: "16kb", inflate: false });
  const deviceLimit = createRateLimiter({
    limit: 20,
    keyGenerator: (_req, res) => res.locals.uid as string,
  });

  router.post("/device-tokens", ipLimit, requireAuth, deviceLimit, parseJson,
    async (req, res: Response<unknown, AuthLocals>) => {
      const body = getJsonBody(req);
      if (
        Object.keys(body).length !== ("detachKey" in body ? 3 : 2) ||
        !isInstallationId(body.installationId) ||
        !isExpoToken(body.expoPushToken) ||
        (body.detachKey !== undefined && !isDetachKey(body.detachKey))
      ) {
        throw new ApiError(400, "VALIDATION_ERROR", "Send a valid installationId, Expo push token, and optional detachKey.");
      }
      await registerDeviceToken(firestore, res.locals.uid, body.installationId, body.expoPushToken, body.detachKey);
      res.set("Cache-Control", "no-store").status(204).end();
    },
  );

  router.post("/device-tokens/detach", ipLimit, parseJson, async (req, res) => {
    const body = getJsonBody(req);
    if (Object.keys(body).length !== 2 || !isInstallationId(body.installationId) || !isDetachKey(body.detachKey)) {
      throw new ApiError(400, "VALIDATION_ERROR", "Send a valid installationId and detachKey.");
    }
    await detachDeviceToken(firestore, body.installationId, body.detachKey);
    res.set("Cache-Control", "no-store").status(204).end();
  });

  router.delete("/device-tokens", ipLimit, requireAuth, deviceLimit, parseJson,
    async (req, res: Response<unknown, AuthLocals>) => {
      const body = getJsonBody(req);
      if (Object.keys(body).length !== 1 || !isInstallationId(body.installationId)) {
        throw new ApiError(400, "VALIDATION_ERROR", "Send only a valid installationId.");
      }
      await deleteDeviceToken(firestore, res.locals.uid, body.installationId);
      res.set("Cache-Control", "no-store").status(204).end();
    },
  );

  function review(status: "approved" | "rejected") {
    return async (req: Request, res: Response<unknown, AuthLocals>) => {
      const { sessionId, studentId } = parseLeaveId(req.params.leaveId);
      const body = getJsonBody(req, status === "approved");
      const note = "reviewNote" in body ? body.reviewNote : null;
      if (
        Object.keys(body).some((key) => key !== "reviewNote") ||
        (note !== null && typeof note !== "string")
      ) {
        throw new ApiError(400, "VALIDATION_ERROR", "The JSON body may only contain a reviewNote.");
      }
      const reviewNote = note?.trim() ?? null;
      if (
        (reviewNote !== null && reviewNote.length > 500) ||
        (status === "rejected" && (reviewNote === null || reviewNote.length < 5))
      ) {
        throw new ApiError(400, "VALIDATION_ERROR", status === "rejected"
          ? "A rejection requires a reviewNote of 5 to 500 characters."
          : "The reviewNote must be at most 500 characters.");
      }

      const data = await decideLeave(firestore, res.locals.uid, sessionId, studentId, status, reviewNote);
      res.set("Cache-Control", "no-store").status(200).json({ ok: true, data });
    };
  }

  router.post("/leave/:leaveId/approve", ipLimit, requireAuth, parseJson, review("approved"));
  router.post("/leave/:leaveId/reject", ipLimit, requireAuth, parseJson, review("rejected"));

  return router;
}
