import type { Context } from '@deepseek-ai/cordis'
import Include from '@deepseek-ai/cordis-plugin-include'
import { resolve } from 'node:path'
import type { Config } from '../vendor/dsh-session-projection-cache/src/index.ts'

export type NativeSessionProjectionCacheConfig = Partial<Config>

/** Replace one explicitly disabled official cache using its existing JSON root and throttle policy. */
export default class NativeSessionProjectionCacheLoader extends Include {
  static inject = ['loader']

  constructor(ctx: Context, config: NativeSessionProjectionCacheConfig = {}) {
    const entries = [...ctx.loader.entries()]
    const originals = entries.filter(entry => entry.options.name === '@deepseek-ai/dsh-session-projection-cache')
    if (originals.some(entry => !entry.options.disabled)) {
      throw new Error('Worka lazy session checkpoints require the stock session-projection-cache entry to be disabled')
    }
    const original = originals.find(entry => entry.options.id === 'session-projection-cache')
    const storage = entries.find(entry => entry.options.id === 'storage-json' && entry.options.name === '@deepseek-ai/dsh-storage-json')
    const domain = entries.find(entry => entry.options.id === 'storage-domain' && entry.options.name === '@deepseek-ai/dsh-storage-domain')
    const route = domain?.options.config?.routes?.session_projcache ?? domain?.options.config?.backend
    if (route !== undefined && route !== 'json') {
      throw new Error('Worka lazy session checkpoints require the existing session_projcache JSON route')
    }
    const officialRoot = storage?.options.config?.root
    const storageRoot = config.storageRoot ?? officialRoot
    // Loader entry options retain official !!js expressions (for example
    // dshHomePath('storages')). Preserve that value for the Include child's
    // normal config evaluation; its required string schema validates the result.
    if (storageRoot == null || storageRoot === '') {
      throw new Error('Worka lazy session checkpoints require the existing JSON storage root')
    }
    if (typeof officialRoot === 'string' && typeof storageRoot === 'string' && resolve(storageRoot) !== resolve(officialRoot)) {
      throw new Error('Worka lazy session checkpoint root must match the existing JSON storage root')
    }
    super(ctx, {
      path: new URL('./native-session-projection-cache/entries.json', import.meta.url).href,
      patches: [{ id: 'worka-session-projection-cache-module', config: {
        writeEveryEvents: 200,
        writeIntervalMs: 5000,
        ...structuredClone(original?.options.config ?? {}),
        ...config,
        storageRoot,
      } }],
    })
  }
}
