import express from "express";
import path from "node:path";
import type { Auth } from "firebase-admin/auth";
import type { Firestore } from "firebase-admin/firestore";
import type { CheckInLocationPolicy } from "./config/env.ts";
import { createApiCors } from "./middleware/apiCors.ts";
import { errorHandler, notFound } from "./middleware/errorHandler.ts";
import { createRateLimiter } from "./middleware/rateLimiter.ts";
import { requestLogger } from "./middleware/requestLogger.ts";
import { createApiRouter } from "./routes/api.routes.ts";
import { createNotificationRouter } from "./routes/notification.routes.ts";

export function createApp(
  auth: Auth, firestore: Firestore, locationPolicy?: CheckInLocationPolicy, corsAllowedOrigins: readonly string[] = [],
) {
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", 2);
  app.use(requestLogger);

  app.get("/health", (_req, res) => {
    res.set("Cache-Control", "no-store").json({ status: "ok" });
  });

app.get("/payment-return.html", (_req, res) => {
  res.set("Cache-Control", "no-store");
  res.sendFile(
    path.resolve("public", "payment-return.html")
  );
});

  app.use("/api", createApiCors(corsAllowedOrigins));
  app.get("/api/v1/docs/", (_req, res) => {
    res.set("Content-Language", "id");
    res.sendFile(path.resolve(import.meta.dirname, "../public/api-docs.html"));
  });
  app.get("/api/v1/docs/postman.json", (_req, res) => {
    res.set("Content-Language", "id");
    res.sendFile(path.resolve(import.meta.dirname, "../public/postman.json"));
  });
  app.get("/api/v1/docs/labcheckin-logo.png", (_req, res) => {
    res.sendFile(path.resolve(import.meta.dirname, "../public/labcheckin-logo.png"));
  });
  app.use(
    "/api/v1/",
    createRateLimiter(),
    express.json({ limit: "16kb", inflate: false }),
    createApiRouter(auth, firestore, locationPolicy),
  );
  app.use("/api", createNotificationRouter(auth, firestore));
  app.use(notFound);
  app.use(errorHandler);

  return app;
}
