import { expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import { performBufferedEditingKey } from '../../../src/native-client/buffered-editing-key';

test('queued editing keys preserve grapheme and selection boundaries', () => {
  const window = new Window();
  try {
    const document = window.document as unknown as Document, input = document.createElement('textarea'); document.body.append(input);
    input.value = 'a👩‍💻b\nline'; input.setSelectionRange(6, 6);
    const key = (name: string, extra = {}) => ({ kind: 'key' as const, key: name, code: name, ctrl: false, meta: false, alt: false, shift: false, ...extra });
    expect(performBufferedEditingKey(document, input, key('ArrowLeft'))).toBe(true);
    expect(input.selectionStart).toBe(1);
    input.setSelectionRange(1, 6);
    expect(performBufferedEditingKey(document, input, key('ArrowRight'))).toBe(true);
    expect(input.selectionStart).toBe(6);
    expect(performBufferedEditingKey(document, input, key('a', { meta: true }))).toBe(true);
    expect([input.selectionStart, input.selectionEnd]).toEqual([0, input.value.length]);
    input.value = '\nnext'; input.setSelectionRange(0, 0);
    expect(performBufferedEditingKey(document, input, key('Home'))).toBe(true); expect(input.selectionStart).toBe(0);
    expect(performBufferedEditingKey(document, input, key('c', { meta: true }))).toBe(false);
    let deletions = 0; document.execCommand = () => { deletions++; return true; };
    expect(performBufferedEditingKey(document, input, key('Backspace', { alt: true }))).toBe(false);
    expect(performBufferedEditingKey(document, input, key('Delete', { ctrl: true }))).toBe(false);
    expect(performBufferedEditingKey(document, input, key('Backspace', { meta: true }))).toBe(false);
    expect(deletions).toBe(0);
    expect(performBufferedEditingKey(document, input, key('Backspace'))).toBe(true);
    expect(deletions).toBe(1);
  } finally { window.close(); }
});

test('Space and Enter replay as editable text rather than button activation', () => {
  const window = new Window();
  try {
    const document = window.document as unknown as Document, textarea = document.createElement('textarea'); document.body.append(textarea);
    const inserted: string[] = [];
    document.execCommand = (_command, _ui, value) => { inserted.push(value ?? ''); return true; };
    const key = (name: string, extra = {}) => ({ kind: 'key' as const, key: name, code: name, ctrl: false, meta: false, alt: false, shift: false, ...extra });
    expect(performBufferedEditingKey(document, textarea, key(' '))).toBe(true);
    expect(performBufferedEditingKey(document, textarea, key('Enter', { shift: true }))).toBe(true);
    expect(inserted).toEqual([' ', '\n']);
  } finally { window.close(); }
});
