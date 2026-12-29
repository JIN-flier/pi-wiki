/**
 * One business error vocabulary for every adapter.
 *
 * The codes separate the cases a client has to act on differently: a broken
 * configuration, an unknown label, an ambiguous selection, a missing run, and
 * a busy target. The original diagnostic stays in the message, so an operator
 * can still see why a configuration or request was refused.
 */
export type WikiErrorCode =
  | "INVALID_CONFIG"
  | "UNKNOWN_LIBRARY"
  | "AMBIGUOUS_SELECTION"
  | "RUN_NOT_FOUND"
  | "BUSY"
  | "CONFLICT"
  | "INVALID_INPUT"
  | "NOT_FOUND"
  | "UNAVAILABLE"
  | "UNSUPPORTED";

export class WikiError extends Error {
  readonly code: WikiErrorCode;
  readonly details?: string;

  constructor(code: WikiErrorCode, message: string, options: { details?: string; cause?: unknown } = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "WikiError";
    this.code = code;
    if (options.details !== undefined) this.details = options.details;
  }
}

export function isWikiError(error: unknown): error is WikiError {
  return error instanceof WikiError;
}

/** Message with the stable code first, for text tool answers. */
export function describeWikiError(error: unknown): string {
  if (error instanceof WikiError) {
    const details = error.details ? `\n${error.details}` : "";
    return `${error.code}: ${error.message}${details}`;
  }
  return messageOf(error);
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
