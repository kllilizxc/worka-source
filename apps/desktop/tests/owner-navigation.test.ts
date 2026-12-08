import { expect, test } from 'bun:test';
import { createOwnerNavigator } from '../src/owner-navigation';
const defer = () => { let resolve!: () => void, reject!: (error: Error) => void; const promise = new Promise<void>((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
test('cancel stops the actual slow document and restores the previously validated document', async () => {
  const load = defer(), seen: string[] = []; let stopped = 0;
  const old = 'https://old.example/workbench/?desktop=original', next = 'https://next.example/workbench/?desktop=target';
  const navigate = createOwnerNavigator({ window: () => ({ isDestroyed: () => false, webContents: { getURL: () => old, stop() { stopped++; load.reject(new Error('ERR_ABORTED')); } }, async loadURL(url) { seen.push(url); if (url === next) await load.promise; } }), isAdmittedDocument: url => url === old, chooserUrl: () => 'http://127.0.0.1:9999/workbench/?choose=1' });
  const controller = new AbortController(); const result = navigate(next, controller.signal).catch(error => error); controller.abort();
  expect((await result).message).toContain('已取消'); expect(stopped).toBe(1); expect(seen).toEqual([next, old]);
});
test('late cancellation of an older load cannot stop or restore over a newer navigation', async () => {
  const first = defer(), second = defer(), seen: string[] = []; let stopped = 0;
  const navigate = createOwnerNavigator({ window: () => ({ isDestroyed: () => false, webContents: { getURL: () => 'https://old.example/workbench/', stop() { stopped++; } }, async loadURL(url) { seen.push(url); await (url === 'https://one.example/workbench/' ? first.promise : second.promise); } }), isAdmittedDocument: () => true, chooserUrl: () => 'http://127.0.0.1:9999/workbench/?choose=1' });
  const controller = new AbortController(); const older = navigate('https://one.example/workbench/', controller.signal).catch(error => error); const newer = navigate('https://two.example/workbench/'); controller.abort(); first.resolve(); second.resolve();
  await older; await newer; expect(stopped).toBe(0); expect(seen).toEqual(['https://one.example/workbench/', 'https://two.example/workbench/']);
});
