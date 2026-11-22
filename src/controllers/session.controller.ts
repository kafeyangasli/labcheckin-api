import type { Request, Response } from "express";
import { Timestamp, type Firestore } from "firebase-admin/firestore";
import type { AuthLocals } from "../middleware/authenticate.ts";
import { ApiError } from "../middleware/errorHandler.ts";
import { mutateSession } from "../services/session.service.ts";
import { isFirestoreDocumentId } from "../utils/documentId.ts";

const scheduleFields = new Set(["title", "room", "timeZone", "startsAt", "endsAt"]);

function readRequest(req: Request) {
  const { sessionId } = req.params;
  if (!isFirestoreDocumentId(sessionId) || !sessionId.trim()) {
    throw new ApiError(400, "VALIDATION_ERROR", "Provide a valid session ID.");
  }
  if (req.is("application/json") === false) {
    throw new ApiError(415, "UNSUPPORTED_MEDIA_TYPE", "Use Content-Type application/json.");
  }
  const body: unknown = req.body;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new ApiError(400, "VALIDATION_ERROR", "Send a JSON object.");
  }
  return { sessionId, body: body as Record<string, unknown> };
}

function readText(body: Record<string, unknown>, field: string, maxLength: number) {
  const value = body[field];
  if (value === undefined) return undefined;
  const trimmed = typeof value === "string" ? value.trim() : "";
  if (!trimmed || trimmed.length > maxLength) {
    throw new ApiError(400, "VALIDATION_ERROR", `${field} must contain 1 to ${maxLength} characters after trimming.`);
  }
  return trimmed;
}

function readTimestamp(body: Record<string, unknown>, field: string) {
  const value = body[field];
  if (value === undefined) return undefined;
  const date = typeof value === "string" ? new Date(value) : new Date(NaN);
  if (
    !Number.isFinite(date.getTime()) || date.getUTCFullYear() < 1 || date.getUTCFullYear() > 9999 ||
    date.toISOString() !== value
  ) {
    throw new ApiError(400, "VALIDATION_ERROR", `${field} must be an ISO UTC timestamp with milliseconds.`);
  }
  return Timestamp.fromDate(date);
}

export function createOpenSessionController(firestore: Firestore) {
  return async (req: Request, res: Response<unknown, AuthLocals>) => {
    const { sessionId, body } = readRequest(req);
    if (Object.keys(body).length) {
      throw new ApiError(400, "VALIDATION_ERROR", "Send an empty JSON object to open a session.");
    }
    const data = await mutateSession(firestore, res.locals.uid, sessionId, { action: "open" });
    res.set("Cache-Control", "no-store").status(200).json({ ok: true, data });
  };
}

export function createUpdateScheduleController(firestore: Firestore) {
  return async (req: Request, res: Response<unknown, AuthLocals>) => {
    const { sessionId, body } = readRequest(req);
    const keys = Object.keys(body);
    if (!keys.length || keys.some((key) => !scheduleFields.has(key))) {
      throw new ApiError(400, "VALIDATION_ERROR", "Send one or more of title, room, timeZone, startsAt, or endsAt.");
    }
    const data = await mutateSession(firestore, res.locals.uid, sessionId, {
      action: "schedule",
      patch: {
        title: readText(body, "title", 200),
        room: readText(body, "room", 200),
        timeZone: readText(body, "timeZone", 100),
        startsAt: readTimestamp(body, "startsAt"),
        endsAt: readTimestamp(body, "endsAt"),
      },
    });
    res.set("Cache-Control", "no-store").status(200).json({ ok: true, data });
  };
}
