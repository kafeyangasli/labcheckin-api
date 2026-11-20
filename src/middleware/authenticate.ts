import type { NextFunction, Request, Response } from "express";
import type { Auth } from "firebase-admin/auth";
import { ApiError } from "./errorHandler.ts";

export type AuthLocals = { uid: string };

const rejectedTokenCodes = new Set([
  "auth/argument-error",
  "auth/invalid-id-token",
  "auth/id-token-expired",
  "auth/id-token-revoked",
  "auth/user-disabled",
  "auth/user-not-found",
]);

export function authenticate(auth: Auth) {
  return async (req: Request, res: Response<unknown, AuthLocals>, next: NextFunction) => {
    const token = req.get("authorization")?.match(/^Bearer +([A-Za-z0-9._~-]+)$/i)?.[1];
    if (!token) {
      throw new ApiError(401, "UNAUTHENTICATED", "Provide a Firebase ID token as a Bearer credential.");
    }

    try {
      const { uid } = await auth.verifyIdToken(token, true);
      res.locals.uid = uid;
    } catch (error) {
      if (
        error && typeof error === "object" && "code" in error &&
        typeof error.code === "string" && rejectedTokenCodes.has(error.code)
      ) {
        throw new ApiError(401, "UNAUTHENTICATED", "The Firebase ID token was rejected.");
      }
      console.error("Firebase ID token verification failed unexpectedly.");
      throw new ApiError(503, "SERVICE_UNAVAILABLE", "Authentication is temporarily unavailable.");
    }

    next();
  };
}
