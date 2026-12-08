/** Host configuration for the browser model catalog's refresh policy. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type { Config } from './config.ts'

export { Config } from './config.ts'

/**
 * Project the validated cache policy to browser model selectors.
 * @param ctx - Host context serving browser pages.
 * @param config - Cache duration adopted when a page loads.
 */
export function apply(ctx: Context, config: Config): void {
  ctx.on('webserver/index-inject', (table) => {
    table.push({ kind: 'global', name: '__DSH_MODEL_CATALOG_CONFIG__', value: config })
  })
}
