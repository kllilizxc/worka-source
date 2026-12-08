/** Synthetic CoreStore/ResourceRegistry workload; no personal data, model or host connection.
 * From the repository root, build for Node and run in a separate process:
 *   bun build scripts/measure-query-dependency-retention.ts --target=node --format=esm --outfile=.tmp/query-dependency-retention.mjs
 *   node --expose-gc .tmp/query-dependency-retention.mjs resource 60000 300 forced
 * Use ordinary/resource and natural/forced to separate temporary allocation from retention.
 * The counts are generated queries, not a count of actual user notes or queries.
 * For before/after comparisons, build the same driver against each source revision.
 */
import { CoreStore } from '../src/core/store';
import { ResourceRegistry } from '../src/resources/registry';
import { MemoryRecordStorage } from './lib/memory-record-storage';

const [mode = 'resource', countText = '60000', writesText = '300', gcMode = 'forced'] = process.argv.slice(2);
if (!['ordinary', 'resource'].includes(mode) || !['natural', 'forced'].includes(gcMode)) throw new Error('Invalid workload mode');
const count = Number(countText), writes = Number(writesText);
if (![count, writes].every(value => Number.isSafeInteger(value) && value > 0)) throw new Error('Counts must be positive integers');
const collect = (globalThis as { gc?: () => void }).gc;
if (gcMode === 'forced' && !collect) throw new Error('Run Node with --expose-gc');
const tick = () => new Promise<void>(resolve => setImmediate(resolve));
const core = await CoreStore.open(new MemoryRecordStorage());
const registry = new ResourceRegistry(core.dependencies, { entries: 16, bytes: 1024 * 1024 });
const scope = { workspace: 'synthetic-retention', access: 'user' };
const query = (owner: string) => core.queryRecords('note_db', {
  prefix: `${owner}/events/`, filters: [{ field: 'owner', value: owner }], limit: 1,
});
registry.register('database-page', { version: '1', load: async owner => (await query(String(owner))).rows.length });
const read = (owner: string) => mode === 'resource'
  ? registry.read({ name: 'database-page', input: owner }, scope) : query(owner);
const roots = core.dependencies as unknown as { prefixes: Map<string, Set<string>>; indexes: Map<string, { size: number }> };
const counts = () => ({ ...core.dependencies.inspect(), resourceEntries: registry.inspect().entries,
  prefixes: [...roots.prefixes.values()].reduce((sum, values) => sum + values.size, 0),
  indexFields: [...roots.indexes.values()].reduce((sum, values) => sum + values.size, 0) });
const memory = async () => {
  await tick();
  if (gcMode === 'forced') { collect!(); await tick(); collect!(); }
  const { heapUsed, heapTotal, rss, external, arrayBuffers } = process.memoryUsage();
  return { heapUsed, heapTotal, rss, external, arrayBuffers };
};
let written = 0;
const write = () => core.writeRecord('note_db', 'unrelated/item', { owner: 'unrelated', value: ++written });
const writeTime = async () => {
  const start = performance.now();
  for (let i = 0; i < writes; i++) await write();
  return performance.now() - start;
};
// Warm existing paths without creating a history-sized fixture or retaining outputs.
for (let i = 0; i < 200; i++) await read('warmup');
await writeTime();
const baselineMemory = await memory();
const baseline = { memory: baselineMemory, counts: counts(), writeMs: await writeTime() };
const points = [];
const start = performance.now();
for (let i = 0; i < count; i++) {
  // Distinct, ordinary-sized database prefixes. No repeated large payloads.
  await read(`note-${i.toString(36).padStart(8, '0')}-01234567-89ab-cdef-0123-456789abcdef`);
  if ((i + 1) % 1000 === 0) await tick();
  if ((i + 1) % Math.ceil(count / 3) === 0 || i === count - 1) {
    const usage = await memory();
    points.push({ reads: i + 1, counts: counts(), memory: usage,
      heapDelta: usage.heapUsed - baselineMemory.heapUsed, rssDelta: usage.rss - baselineMemory.rss,
      writeMs: await writeTime() });
  }
}
// Count the actual selector visits for one real CoreStore commit, separately
// from uninstrumented timings. Restore Set iteration immediately afterwards.
let prefixVisits = 0;
const sets = [...roots.prefixes.values()];
for (const prefixes of sets) prefixes[Symbol.iterator] = function* () {
  for (const prefix of this.values()) { prefixVisits++; yield prefix; }
  return undefined;
};
try { await write(); }
finally { for (const prefixes of sets) delete (prefixes as unknown as Record<symbol, unknown>)[Symbol.iterator]; }
sets.length = 0;
await registry.close();
const closedMemory = await memory();
console.log(JSON.stringify({ mode, count, writes, gcMode, node: process.version, baseline, points,
  prefixVisitsPerWrite: prefixVisits, closed: { counts: counts(), memory: closedMemory },
  durationMs: performance.now() - start }));
await core.close();
