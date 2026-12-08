/** Keep withdrawn immutable resources until this registry's host lifetime ends. */
import { createHash } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync, gunzipSync } from 'node:zlib'

/** A resource whose body may not yet have been requested. */
export interface ArchivedResource {
  readonly contentType: string
  readonly body: () => Promise<Buffer>
}

/** Compressed disk storage releases historical bodies from the live graph. */
export class ClientResourceArchive {
  private readonly directory = mkdtempSync(join(tmpdir(), 'dsh-client-resources-'))
  private readonly pending = new Map<string, Promise<void>>()
  private closed = false

  /** Archive one advertised URL before the live graph drops it. */
  save(url: string, resource: ArchivedResource, onError: (error: unknown) => void): void {
    if (this.closed || this.pending.has(url)) return
    const task = resource.body().then(async body => {
      const encoded = gzipSync(Buffer.concat([Buffer.from(`${resource.contentType}\n`), body]))
      await writeFile(join(this.directory, this.key(url)), encoded)
    })
    this.pending.set(url, task)
    void task.then(() => { this.pending.delete(url) }, onError)
  }

  /** Resolve exactly an advertised old URL; an unknown URL remains absent. */
  async read(url: string): Promise<ArchivedResource | undefined> {
    await this.pending.get(url)
    let encoded: Buffer
    try {
      encoded = await readFile(join(this.directory, this.key(url)))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    }
    const decoded = gunzipSync(encoded)
    const separator = decoded.indexOf(10)
    return { contentType: decoded.subarray(0, separator).toString(), body: async () => decoded.subarray(separator + 1) }
  }

  /** Wait for writes before removing the directory owned by this registry. */
  async dispose(): Promise<void> {
    this.closed = true
    await Promise.allSettled(this.pending.values())
    await rm(this.directory, { recursive: true, force: true })
    this.pending.clear()
  }

  private key(url: string): string {
    return createHash('sha256').update(url).digest('hex') + '.gz'
  }
}
