/** Deployment cache policy for on-demand model catalog reads. */
import z from '@deepseek-ai/schemastery'

/** Configuration projected from the Host to model selectors. */
export interface Config {
  /** Maximum age of a successful catalog read in milliseconds; zero refreshes on every read. */
  catalogCacheMs: number
}

/** Validated on-demand refresh policy. */
export const Config: z<Partial<Config>, Config> = z.object({
  catalogCacheMs: z.natural().max(Number.MAX_SAFE_INTEGER).default(30_000),
})
