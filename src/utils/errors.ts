/** Base class of every error thrown by this package. `code` identifies the failure. */
export class WhisperNodeError extends Error {
  constructor(message: string, public readonly code?: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "WhisperNodeError";
  }
}

export class ValidationError extends WhisperNodeError {
  constructor(message: string) {
    super(message, "VALIDATION_ERROR");
    this.name = "ValidationError";
  }
}

export class SecurityError extends WhisperNodeError {
  constructor(message: string) {
    super(message, "SECURITY_ERROR");
    this.name = "SecurityError";
  }
}

export class FileNotFoundError extends WhisperNodeError {
  constructor(filePath: string) {
    super(`File not found: ${filePath}`, "FILE_NOT_FOUND");
    this.name = "FileNotFoundError";
  }
}

export class ModelNotFoundError extends WhisperNodeError {
  constructor(modelName: string) {
    super(`Model not found: ${modelName}. Run 'npx whisper-node download' to fetch models.`, "MODEL_NOT_FOUND");
    this.name = "ModelNotFoundError";
  }
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Wrap a failure in WhisperNodeError. The original stays available as `cause`, and its `code`
 * is kept when it names a failure (`ERR_FFMPEG_NOT_FOUND`); numeric process exit codes are not.
 */
export function wrapError(error: unknown, context?: string): WhisperNodeError {
  const message = errorMessage(error);
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return new WhisperNodeError(
    context ? `${context}: ${message}` : message,
    typeof code === "string" ? code : undefined,
    { cause: error },
  );
}

/** Keep errors thrown by this package as they are and wrap anything else. */
export function toWhisperNodeError(error: unknown, context?: string): WhisperNodeError {
  return error instanceof WhisperNodeError ? error : wrapError(error, context);
}

/** Await `operation`, prefixing the message of any failure with `context`. */
export async function withErrorContext<T>(operation: Promise<T>, context: string): Promise<T> {
  try {
    return await operation;
  } catch (error) {
    throw wrapError(error, context);
  }
}
