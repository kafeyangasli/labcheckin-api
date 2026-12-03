import type { Request, Response } from "express";
import { Timestamp, type Firestore } from "firebase-admin/firestore";
import type { AuthLocals } from "../middleware/authenticate.ts";
import { ApiError } from "../middleware/errorHandler.ts";
import {
  checkRoomAvailability, createSession, decideScheduleChange, getScheduleChangeStatus, listPendingScheduleChanges,
  mutateSession, requestScheduleChange,
} from "../services/session.service.ts";
import { isFirestoreDocumentId } from "../utils/documentId.ts";

const scheduleFields = new Set(["labId", "startsAt", "endsAt"]);

function readBody(req: Request) {
  if (req.is("application/json") === false) {
    throw new ApiError(415, "UNSUPPORTED_MEDIA_TYPE", "Use Content-Type application/json.");
  }
  const body: unknown = req.body;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new ApiError(400, "VALIDATION_ERROR", "Send a JSON object.");
  }
  return body as Record<string, unknown>;
}

function readId(value: unknown, field: string) {
  if (!isFirestoreDocumentId(value) || value.trim() !== value) {
    throw new ApiError(400, "VALIDATION_ERROR", `Provide a valid ${field}.`);
  }
  return value;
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

function readInterval(body: Record<string, unknown>) {
  const startsAt = readTimestamp(body, "startsAt");
  const endsAt = readTimestamp(body, "endsAt");
  if (!startsAt || !endsAt || startsAt.valueOf() >= endsAt.valueOf()) {
    throw new ApiError(400, "VALIDATION_ERROR", "Provide a start time and a later end time.");
  }
  return { startsAt, endsAt };
}

export function createRoomAvailabilityController(firestore: Firestore) {
  return async (req: Request, res: Response<unknown, AuthLocals>) => {
    const body = readBody(req);
    const classId = readId(body.classId, "classId");
    const interval = readInterval(body);
    const labId = body.labId === undefined ? undefined : readId(body.labId, "labId");
    const room = readText(body, "room", 200);
    if (Object.keys(body).length !== 4 || (labId === undefined) === (room === undefined)) {
      throw new ApiError(400, "VALIDATION_ERROR", "Send classId, startsAt, endsAt, and either labId or room.");
    }
    const data = await checkRoomAvailability(firestore, res.locals.uid, classId, { ...interval, labId, room });
    res.set("Cache-Control", "no-store").status(200).json({ ok: true, data });
  };
}

export function createSessionController(firestore: Firestore) {
  return async (req: Request, res: Response<unknown, AuthLocals>) => {
    const body = readBody(req);
    const classId = readId(body.classId, "classId");
    const labId = readId(body.labId, "labId");
    const title = readText(body, "title", 200);
    const timeZone = readText(body, "timeZone", 100);
    const interval = readInterval(body);
    if (Object.keys(body).length !== 7 || !title || !timeZone ||
      typeof body.requestId !== "string" || !/^[A-Za-z0-9_-]{16,128}$/.test(body.requestId)) {
      throw new ApiError(400, "VALIDATION_ERROR",
        "Send classId, labId, title, timeZone, startsAt, endsAt, and a 16 to 128 character requestId.");
    }
    const data = await createSession(firestore, res.locals.uid, {
      classId, labId, title, timeZone, ...interval, requestId: body.requestId,
    });
    res.set("Cache-Control", "no-store").status(200).json({ ok: true, data });
  };
}

export function createOpenSessionController(firestore: Firestore) {
  return async (req: Request, res: Response<unknown, AuthLocals>) => {
    const sessionId = readId(req.params.sessionId, "sessionId");
    const body = readBody(req);
    if (Object.keys(body).length) {
      throw new ApiError(400, "VALIDATION_ERROR", "Send an empty JSON object to open a session.");
    }
    const data = await mutateSession(firestore, res.locals.uid, sessionId, { action: "open" });
    res.set("Cache-Control", "no-store").status(200).json({ ok: true, data });
  };
}

export function createUpdateScheduleController(firestore: Firestore) {
  return async (req: Request, res: Response<unknown, AuthLocals>) => {
    const sessionId = readId(req.params.sessionId, "sessionId");
    const body = readBody(req);
    const keys = Object.keys(body);
    if (!keys.length || keys.some((key) => !scheduleFields.has(key))) {
      throw new ApiError(400, "VALIDATION_ERROR", "Send one or more of labId, startsAt, or endsAt.");
    }
    const data = await requestScheduleChange(firestore, res.locals.uid, sessionId, {
        labId: body.labId === undefined ? undefined : readId(body.labId, "labId"),
        startsAt: readTimestamp(body, "startsAt"),
        endsAt: readTimestamp(body, "endsAt"),
    });
    res.set("Cache-Control", "no-store").status(200).json({ ok: true, data });
  };
}

export function createPendingScheduleChangesController(firestore: Firestore) {
  return async (_req: Request, res: Response<unknown, AuthLocals>) => {
    const data = await listPendingScheduleChanges(firestore, res.locals.uid);
    res.set("Cache-Control", "no-store").status(200).json({ ok: true, data });
  };
}

export function createScheduleChangeStatusController(firestore: Firestore) {
  return async (req: Request, res: Response<unknown, AuthLocals>) => {
    const sessionId = readId(req.params.sessionId, "sessionId");
    const data = await getScheduleChangeStatus(firestore, res.locals.uid, sessionId);
    res.set("Cache-Control", "no-store").status(200).json({ ok: true, data });
  };
}

export function createDecideScheduleChangeController(firestore: Firestore) {
  return async (req: Request, res: Response<unknown, AuthLocals>) => {
    const requestId = readId(req.params.requestId, "requestId");
    const body = readBody(req);
    if (Object.keys(body).length !== 1 || (body.decision !== "approved" && body.decision !== "rejected")) {
      throw new ApiError(400, "VALIDATION_ERROR", "Send decision as approved or rejected.");
    }
    const data = await decideScheduleChange(firestore, res.locals.uid, requestId, body.decision);
    res.set("Cache-Control", "no-store").status(200).json({ ok: true, data });
  };
}
