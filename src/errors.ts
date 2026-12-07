export type ErrorCode =
  | "VALIDATION"
  | "UNAUTHORIZED"
  | "FORBIDDEN"
  | "NOT_FOUND"
  | "CONFLICT"
  | "RATE_LIMITED"
  | "UNAVAILABLE"
  | "PROTOCOL"
  | "INTERNAL";

export class ApiError extends Error {
  readonly status: number;
  readonly code: ErrorCode;
  readonly details: unknown;

  constructor(
    status: number,
    code: ErrorCode,
    message: string,
    details?: unknown,
  ) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.details = details;
  }

  static validation(message: string, details?: unknown): ApiError {
    return new ApiError(400, "VALIDATION", message, details);
  }

  static unauthorized(message = "A valid bearer token is required."): ApiError {
    return new ApiError(401, "UNAUTHORIZED", message);
  }

  static forbidden(message = "This operation is disabled by server policy."): ApiError {
    return new ApiError(403, "FORBIDDEN", message);
  }

  static notFound(message = "Object not found."): ApiError {
    return new ApiError(404, "NOT_FOUND", message);
  }

  static conflict(message: string, details?: unknown): ApiError {
    return new ApiError(409, "CONFLICT", message, details);
  }

  static rateLimited(retryAfterSeconds: number): ApiError {
    return new ApiError(429, "RATE_LIMITED", "Too many requests.", {
      retryAfterSeconds,
    });
  }

  static unavailable(message = "The storage backend is unavailable."): ApiError {
    return new ApiError(503, "UNAVAILABLE", message);
  }

  static internal(message = "Internal server error."): ApiError {
    return new ApiError(500, "INTERNAL", message);
  }
}
