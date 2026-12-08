import { expect, test } from 'bun:test';
import type { SessionFormatRestore } from '@deepseek-ai/dsh-session-format';
import { withV3RelayClaudeActivity } from '../src/v3-relay-claude';

function fakeRestore() {
  const seen: unknown[] = [];
  const restore = {
    header: { version: 4, id: 'synthetic' },
    decodeRow(row: unknown) { seen.push(row); },
    finish() { return { header: this.header, events: [], inheritedEventCount: 0 }; },
  } as unknown as SessionFormatRestore;
  return { restore, seen };
}
function activity(extra: Record<string, unknown> = {}) {
  return {
    type: 'relay-claude/activity', seq: 3, time: 100,
    data: {
      version: 1, claudeSessionId: 'claude-id', turnId: 'turn-id',
      itemId: 'item-id', phase: 'completed',
      activity: { type: 'toolUse', status: 'completed', title: 'Read', output: 'private tool output' },
    },
    ...extra,
  };
}

test('only an audited v3 Relay Claude activity is copied as ignorable without losing the payload', () => {
  const { restore, seen } = fakeRestore();
  const original = activity();
  withV3RelayClaudeActivity({ version: 3 }, restore).decodeRow(original);
  expect(seen).toHaveLength(1);
  expect(seen[0]).toEqual({ ...original, ignorable: true });
  expect((seen[0] as any).data).toBe(original.data);
  expect(original).not.toHaveProperty('ignorable');
  expect((seen[0] as any).type).toBe('relay-claude/activity'); // official v3→v4 stage owns namespacing
});

test('unrelated events, current formats and already-ignorable v3 events retain their original admission', () => {
  const { restore, seen } = fakeRestore();
  const required = { type: 'unknown/required', seq: 1, time: 2, data: {} };
  const existing = activity({ ignorable: true, data: { unsupported: 'already explicitly ignorable' } });
  const otherVersion = activity();
  withV3RelayClaudeActivity({ version: 3 }, restore).decodeRow(required);
  withV3RelayClaudeActivity({ version: 3 }, restore).decodeRow(existing);
  withV3RelayClaudeActivity({ version: 4 }, restore).decodeRow(otherVersion);
  expect(seen).toEqual([required, existing, otherVersion]);
  expect(seen[0]).toBe(required);
  expect(seen[1]).toBe(existing);
  expect(seen[2]).toBe(otherVersion);
});

test('unsupported versions, unexpected reference metadata and malformed activity records refuse', () => {
  for (const malformed of [
    activity({ sourceEventSeqs: [1] }),
    activity({ surfaceOp: 'append' }),
    activity({ data: { ...activity().data, version: 2 } }),
    activity({ data: { ...activity().data, turnId: '' } }),
    activity({ data: { ...activity().data, activity: { type: 'toolUse', status: 'completed', title: 'Read', sourceEventSeq: 1 } } }),
    activity({ data: { ...activity().data, activity: { type: 'toolUse', status: 'running', title: 'Read' } } }),
  ]) {
    const { restore, seen } = fakeRestore();
    expect(() => withV3RelayClaudeActivity({ version: 3 }, restore).decodeRow(malformed))
      .toThrow('unsupported format v3 relay-claude/activity');
    expect(seen).toEqual([]);
  }
});
