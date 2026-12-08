/** Error returned by the Mercado Público API or by the HTTP layer. */
export class MercadoPublicoError extends Error {
  /** Internal API code (e.g. 203 invalid ticket, 10500 simultaneous requests) or HTTP status. */
  readonly code: number | undefined;
  readonly status: number | undefined;
  /** Whether retrying the request makes sense. */
  readonly retryable: boolean;

  constructor(
    message: string,
    opts: { code?: number; status?: number; retryable?: boolean; cause?: unknown } = {},
  ) {
    super(message, { cause: opts.cause });
    this.name = 'MercadoPublicoError';
    this.code = opts.code;
    this.status = opts.status;
    this.retryable = opts.retryable ?? false;
  }
}

/** Thrown when the configured daily limit is reached, before calling the API. */
export class QuotaExceededError extends MercadoPublicoError {
  constructor(limit: number) {
    super(`The daily limit of ${limit} requests to the Mercado Público API was reached.`, {
      status: 429,
    });
    this.name = 'QuotaExceededError';
  }
}

/**
 * The client rejected the request WITHOUT calling the API (open circuit or full queue):
 * no quota was spent. Status 503.
 */
export class ServiceUnavailableError extends MercadoPublicoError {
  constructor(message: string, cause?: unknown) {
    super(message, { status: 503, cause });
    this.name = 'ServiceUnavailableError';
  }
}

/**
 * Detects whether an API message indicates a transient problem.
 * The API does not document error codes, so code and text are combined.
 * The API answers in Spanish: the substrings below match its messages.
 */
export function isTransientError(code: number | undefined, message: string): boolean {
  const m = message.toLowerCase();
  return (
    code === 10500 ||
    m.includes('simult') ||
    m.includes('intente nuevamente') ||
    m.includes('timeout') ||
    m.includes('tiempo de espera')
  );
}
