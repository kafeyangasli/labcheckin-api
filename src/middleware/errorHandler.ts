import type { ErrorRequestHandler, RequestHandler } from "express";

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export const notFound: RequestHandler = (_req, _res, next) => {
  next(new ApiError(404, "NOT_FOUND", "Route not found."));
};

function mapError(error: unknown): ApiError {
  if (error instanceof ApiError) return error;
  if (error instanceof URIError && "status" in error && error.status === 400) {
    return new ApiError(400, "INVALID_REQUEST", "The request path is malformed.");
  }

  const type = error && typeof error === "object" && "type" in error ? error.type : undefined;
  switch (type) {
    case "entity.parse.failed":
      return new ApiError(400, "INVALID_JSON", "Send a valid JSON object or array.");
    case "entity.too.large":
      return new ApiError(413, "PAYLOAD_TOO_LARGE", "JSON body exceeds 16 KiB.");
    case "charset.unsupported":
    case "encoding.unsupported":
      return new ApiError(415, "UNSUPPORTED_ENCODING", "Send uncompressed JSON in a supported charset.");
    case "request.aborted":
    case "request.size.invalid":
      return new ApiError(400, "INVALID_REQUEST", "The request body was incomplete or invalid.");
    default:
      console.error("Unhandled HTTP request error.");
      return new ApiError(500, "INTERNAL_ERROR", "An unexpected server error occurred.");
  }
}

export const errorHandler: ErrorRequestHandler = (error: unknown, _req, res, next) => {
  if (res.headersSent) {
    next(new Error("Request failed after response headers were sent."));
    return;
  }

  const { status, code, message } = mapError(error);
  if (status === 401) res.set("WWW-Authenticate", "Bearer");

  res.set("Cache-Control", "no-store").status(status).json({
    ok: false,
    error: { code, message },
  });
};
