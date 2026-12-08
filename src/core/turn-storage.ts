import { AsyncLocalStorage } from 'node:async_hooks'
import { LlmError } from '@deepseek-ai/dsh-llm'

export const LOCAL_STORAGE_BUSY = 'LOCAL_STORAGE_BUSY'
const turnStorage = new AsyncLocalStorage<boolean>()
export const isTurnStorageRead = () => turnStorage.getStore() === true

/** Only retry preparation, before a model step or tool has started. */
export async function prepareWithStorageRetry<T>(prepare: () => Promise<T>, wait: (ms: number) => Promise<void> = ms => new Promise(resolve => setTimeout(resolve, ms))): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try { return await turnStorage.run(true, prepare) }
    catch (error) {
      if (!error || typeof error !== 'object' || !('code' in error) || error.code !== LOCAL_STORAGE_BUSY) throw error
      if (attempt >= 2) throw new LlmError('Local storage is busy', LOCAL_STORAGE_BUSY, {cause:error})
      await wait(25 * (attempt + 1))
    }
  }
}
