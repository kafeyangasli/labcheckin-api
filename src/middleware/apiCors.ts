import type { RequestHandler } from "express";

export function createApiCors(allowedOrigins: readonly string[]): RequestHandler {
  const origins = new Set(allowedOrigins);
  return (req, res, next) => {
    if (origins.size === 0) return next();

    res.vary("Origin");
    const origin = req.get("Origin");
    if (!origin || !origins.has(origin)) return next();

    res.set("Access-Control-Allow-Origin", origin);
    if (req.method === "OPTIONS" && req.get("Access-Control-Request-Method")) {
      res.set({
        "Access-Control-Allow-Methods": "GET, HEAD, POST, PATCH, DELETE",
        "Access-Control-Allow-Headers": "Authorization, Content-Type",
      }).status(204).end();
      return;
    }

    res.set("Access-Control-Expose-Headers", "Date");
    next();
  };
}
