/** An intentional HTTP failure. Its message and code may be sent to a client. */
export class HttpError extends Error {
  constructor(readonly status: number, message: string, readonly code?: string) { super(message); }
}
