import { test, expect } from 'bun:test';
import { mkdtempSync, mkdirSync, existsSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { MessageId } from '@deepseek-ai/dsh-llm';
import { SessionId, SessionLogOffset, SessionSeq, SESSION_FORMAT_VERSION, type SessionEvent, type SessionHeader } from '@deepseek-ai/dsh-session';
import { eventLines, toHeaderLine } from '../vendor/dsh-session-persistence-jsonl/src/format';
import { buildHistoryIndex, readIndexedHistoryRange } from '../vendor/dsh-session-persistence-jsonl/src/history-index';
import { copyTree, projectKey } from './snapshot-lib.mjs';

test('relocated session history rebuilds its index and reads the original events', async () => {
  const base = mkdtempSync(join(tmpdir(), 'worka-snapshot-history-'));
  try {
    const source = join(base, 'source'), snapshot = join(base, 'snapshot-with-longer-name'), restored = join(base, 'restored');
    const id = SessionId('history-fixture');
    mkdirSync(join(source, 'workspace'), { recursive: true });
    const sessionPath = (root: string) => join(root, 'dsh-home', 'sessions', `--${projectKey(join(realpathSync(root), 'workspace'))}--`, id, 'session.v4.jsonl.zstd');
    const path = sessionPath(source);
    mkdirSync(join(path, '..'), { recursive: true });
    const header: SessionHeader = { id, version: SESSION_FORMAT_VERSION, createdAt: 1, cwd: join(realpathSync(source), 'workspace'), isSeeded: false, delegationDepth: 0 };
    const event = { type: 'user/message', seq: SessionSeq(0), time: 2, surfaceOp: 'append', data: { id: MessageId('msg'), role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: `Read ${source}/workspace/item` }] } } satisfies SessionEvent;
    writeFileSync(path, Buffer.concat([zstdCompressSync(JSON.stringify(toHeaderLine(header, SessionLogOffset(0))) + '\n'), zstdCompressSync(eventLines([event]) + '\n')]));
    const original = await buildHistoryIndex(path, 'zstd', id);
    expect(original.eventCount).toBe(1);
    for (const [from, to] of [[source, snapshot], [snapshot, restored]]) {
      mkdirSync(join(to, 'workspace'), { recursive: true });
      await copyTree(join(from, 'dsh-home', 'sessions'), join(to, 'dsh-home', 'sessions'), from, to);
      expect(existsSync(join(sessionPath(to), '..', '.worka-history-v1'))).toBe(false);
    }
    const rebuilt = await buildHistoryIndex(sessionPath(restored), 'zstd', id);
    const { events } = await readIndexedHistoryRange(rebuilt, { offset: 0, length: 1, revision: rebuilt.revision });
    expect(rebuilt.header.cwd).toBe(join(realpathSync(restored), 'workspace'));
    expect(events[0]?.data).toEqual({ ...event.data, content: [{ type: 'text', text: `Read ${restored}/workspace/item` }] });
  } finally { rmSync(base, { recursive: true, force: true }); }
});
