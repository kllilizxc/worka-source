import { expect, test } from 'bun:test';
import { SwitchDraftBuffer } from '../../../src/native-client/switch-draft-buffer';

test('replay keeps an existing draft, reconciles edits and refuses unrelated changes', () => {
  let draft = 'existing ';
  let rev = 0;
  const actions = {
    captureInsertion: () => ({ start: draft.length, end: draft.length, draftRev: rev }),
    insertText(text: string, span: { start: number; end: number; draftRev: number }) {
      if (span.draftRev !== rev) return false;
      draft = draft.slice(0, span.start) + text + draft.slice(span.end); rev++; return true;
    },
  };
  const replay = new SwitchDraftBuffer();
  expect(replay.apply('b', 'abc', actions)).toBe(true);
  expect(draft).toBe('existing abc');
  expect(replay.apply('b', 'abX', actions)).toBe(true);
  expect(draft).toBe('existing abX');
  draft += ' other input'; rev++;
  expect(replay.apply('b', 'abX', actions)).toBe(true);
  expect(draft).toBe('existing abX other input');
  expect(replay.apply('b', 'abXY', actions)).toBe(false);
  expect(draft).toBe('existing abX other input');
});
