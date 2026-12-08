/** Share one physical revision's preparation without multiplying index workers. */
interface Build<T> {
  controller: AbortController
  work: Promise<T>
  waiters: number
  running: boolean
  settled: boolean
}

export class SharedHistoryBuildQueue<T> {
  private tail: Promise<unknown> = Promise.resolve()
  private readonly builds = new Map<string, Build<T>>()

  run(key: string, prepare: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted()
    let build = this.builds.get(key)
    if (!build) {
      const controller = new AbortController()
      const entry: Build<T> = { controller, work: undefined!, waiters: 0, running: false, settled: false }
      entry.work = this.tail.catch(() => {}).then(() => {
        controller.signal.throwIfAborted()
        entry.running = true
        return prepare(controller.signal)
      })
      this.tail = entry.work
      this.builds.set(key, entry)
      const settled = () => {
        entry.settled = true
        if (this.builds.get(key) === entry) this.builds.delete(key)
      }
      void entry.work.then(settled, settled)
      build = entry
    }
    const entry = build
    entry.waiters++
    return new Promise<T>((resolve, reject) => {
      let finished = false
      const leave = () => {
        finished = true
        signal?.removeEventListener('abort', abort)
        entry.waiters--
      }
      const abort = () => {
        if (finished) return
        leave()
        const reason = signal!.reason
        if (!entry.settled && entry.waiters === 0) {
          // A new reader may retry this revision while the old worker drains.
          if (this.builds.get(key) === entry) this.builds.delete(key)
          entry.controller.abort(reason)
          if (entry.running) {
            // The final caller owns worker termination and temporary-file cleanup.
            void entry.work.then(() => reject(reason), () => reject(reason))
            return
          }
        }
        reject(reason)
      }
      signal?.addEventListener('abort', abort, { once: true })
      if (signal?.aborted) abort()
      void entry.work.then(value => {
        if (finished) return
        leave()
        resolve(value)
      }, error => {
        if (finished) return
        leave()
        reject(error)
      })
    })
  }
}
