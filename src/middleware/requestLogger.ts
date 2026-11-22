import { performance } from "node:perf_hooks";
import type { RequestHandler } from "express";

export const requestLogger: RequestHandler = (req, res, next) => {
  const startedAt = performance.now();

  function log(outcome: "completed" | "aborted") {
    const route: unknown = req.route?.path;
    console.log(JSON.stringify({
      event: "http_request",
      timestamp: new Date().toISOString(),
      method: req.method,
      route: typeof route === "string" ? route : null,
      statusCode: res.headersSent ? res.statusCode : null,
      durationMs: Math.round(performance.now() - startedAt),
      outcome,
    }));
  }

  function onFinish() {
    res.off("close", onClose);
    log("completed");
  }

  function onClose() {
    res.off("finish", onFinish);
    log("aborted");
  }

  res.once("finish", onFinish);
  res.once("close", onClose);
  next();
};
