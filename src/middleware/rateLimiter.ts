import { rateLimit } from "express-rate-limit";
import { ApiError } from "./errorHandler.ts";

export function createRateLimiter() {
  return rateLimit({
    windowMs: 60_000,
    limit: 120,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    handler: (_req, _res, next) => {
      next(new ApiError(429, "RATE_LIMITED", "Too many requests. Try again shortly."));
    },
  });
}
