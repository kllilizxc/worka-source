/**
 * Shared lightweight batch-classification types exposed identically to
 * `ConnectionContext.decide` and `NoteActionContext.decide`.
 */
export type DecideChoice<T extends string = string> =
  | T
  | { readonly value: T; readonly description?: string };

export interface DecideItem<T extends string = string> {
  readonly id: string;
  readonly instructions?: string;
  readonly choices: readonly DecideChoice<T>[];
  /** Choice returned with `confidence: 0` when all model backends are unconfigured or unreachable. Defaults to `choices[0]`. */
  readonly fallback?: T;
}

export interface DecideRequest<T extends string = string> {
  /** Stable classification rules; hashed by the host for 30-minute prompt caching. */
  readonly rules: string;
  /** Evidence payload to evaluate (plain text or serialized JSON). */
  readonly input: string;
  /** 1..200 independent items evaluated in a single batch. */
  readonly items: readonly DecideItem<T>[];
}

export interface DecideVerdict<T extends string = string> {
  readonly choice: T;
  /** `0..1`. Degraded fallback always reports `0` so callers never mistake an unconfigured/failed call for a confident skip. */
  readonly confidence: number;
}

export type DecideBackend = 'openai' | 'inference' | 'degraded';

export interface DecideResult<T extends string = string> {
  readonly answers: Readonly<Record<string, DecideVerdict<T>>>;
  readonly backend: DecideBackend;
  /** True when neither Decisions API nor model inference succeeded and deterministic `fallback` (`confidence: 0`) was used. */
  readonly degraded: boolean;
}
