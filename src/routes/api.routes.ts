import { Router, type Response } from "express";
import type { Auth } from "firebase-admin/auth";
import { authenticate, type AuthLocals } from "../middleware/authenticate.ts";

export function createApiRouter(auth: Auth) {
  const router = Router();

  router.get("/auth/me", authenticate(auth), (_req, res: Response<unknown, AuthLocals>) => {
    res.set("Cache-Control", "no-store").json({ ok: true, data: { uid: res.locals.uid } });
  });

  return router;
}
