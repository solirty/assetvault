export type ErrorCode =
  | 'not_configured'
  | 'not_signed_in'
  | 'sign_in_cancelled'
  | 'forbidden'
  | 'not_found'
  | 'cancelled'
  | 'api'
  | 'network'
  | 'io'
  | 'other';

/** Errors shown to the user. Messages are in Polish. */
export class AppError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }

  /** Worth retrying: network failures, rate limits and server-side errors. */
  get isTransient(): boolean {
    if (this.code === 'network') return true;
    return this.code === 'api' && this.status !== undefined && (this.status === 408 || this.status === 429 || this.status >= 500);
  }
}

export const notSignedIn = () => new AppError('not_signed_in', 'Nie jesteś zalogowany albo sesja wygasła. Zaloguj się ponownie.');
export const cancelled = () => new AppError('cancelled', 'Przerwano.');
export const other = (message: string) => new AppError('other', message);

/** Wraps anything thrown into an AppError (fetch failures become network errors). */
export function toAppError(err: unknown): AppError {
  if (err instanceof AppError) return err;
  if (err instanceof Error && err.name === 'AbortError') return cancelled();
  if (err instanceof TypeError) return new AppError('network', `Błąd sieci: ${err.message}`);
  const e = err as NodeJS.ErrnoException;
  if (e && typeof e === 'object' && typeof e.code === 'string' && typeof e.message === 'string') {
    return new AppError('io', `Błąd pliku: ${e.message}`);
  }
  return other(err instanceof Error ? err.message : String(err));
}

export interface SerializedError {
  code: ErrorCode;
  message: string;
}

export function serialize(err: unknown): SerializedError {
  const e = toAppError(err);
  return {code: e.code, message: e.message};
}
