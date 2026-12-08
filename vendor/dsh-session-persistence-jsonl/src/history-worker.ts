/** Isolated one-time history-index construction; no Session or projection restoration. */
import { parentPort, workerData } from 'node:worker_threads'
import { SessionFormatUnsupportedError, SessionPersistenceCorruptionError } from '@deepseek-ai/dsh-session-persistence'
import { buildHistoryIndex } from './history-index.ts'
import { installWorkerEventTypes } from './extension-events.ts'
if (!parentPort) throw new Error('history index worker requires a parent port')
const port = parentPort
const { path, compression, expectedId, knownEventTypes } = workerData as {
  path: string; compression: 'none' | 'zstd'; expectedId: string; knownEventTypes: string[]
}
installWorkerEventTypes(knownEventTypes)
async function main(): Promise<void> {
  try {
    const result = await buildHistoryIndex(path, compression, expectedId, temporaryDirectory => port.postMessage({ temporaryDirectory }))
    port.postMessage({ ok: true, result })
  } catch (error) {
    port.postMessage({ ok: false, message: String(error), unsupported: error instanceof SessionFormatUnsupportedError, corrupt: error instanceof SessionPersistenceCorruptionError })
  } finally { port.close() }
}
void main()
