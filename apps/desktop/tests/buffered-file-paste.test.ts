import { expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import { BufferedFilePaste } from '../../../src/native-client/buffered-file-paste';

test('late admission is confirmed on retry without dispatching the file twice', async () => {
  const window = new Window();
  try {
    const document = window.document as unknown as Document, editor = document.createElement('div'); document.body.append(editor);
    const file = new window.File(['a'], 'image.png', { type: 'image/png' }) as unknown as File;
    let ids: string[] = [], dispatches = 0;
    const input = { state: { getSnapshot: () => ({ attachmentIds: ids }) } };
    const resolve = (values: readonly string[]) => values.includes('one') ? [{ file }] : [];
    editor.addEventListener('paste', event => { dispatches++; event.preventDefault(); });
    const paste = new BufferedFilePaste();
    expect(await paste.paste('session:request:file', editor, input, resolve, file)).toBe('pending');
    ids = ['one'];
    expect(await paste.paste('session:request:file', editor, input, resolve, file)).toBe('confirmed');
    expect(dispatches).toBe(1);
    paste.release('session:request');
  } finally { window.close(); }
});

test('an unhandled paste is reported rejected without claiming admission', async () => {
  const window = new Window();
  try {
    const document = window.document as unknown as Document, editor = document.createElement('div'); document.body.append(editor);
    const file = new window.File(['a'], 'file.txt') as unknown as File;
    const input = { state: { getSnapshot: () => ({ attachmentIds: [] }) } };
    expect(await new BufferedFilePaste().paste('s:r:f', editor, input, () => [], file)).toBe('rejected');
  } finally { window.close(); }
});

test('a consumed but unadmitted paste stays pending without duplicate intake on retry', async () => {
  const window = new Window();
  try {
    const document = window.document as unknown as Document, editor = document.createElement('div'); document.body.append(editor);
    const file = new window.File(['a'], 'large.png', { type: 'image/png' }) as unknown as File;
    const input = { state: { getSnapshot: () => ({ attachmentIds: [] }) } };
    let dispatches = 0; editor.addEventListener('paste', event => { dispatches++; event.preventDefault(); });
    const paste = new BufferedFilePaste();
    expect(await paste.paste('s:r:f', editor, input, () => [], file)).toBe('pending');
    expect(await paste.paste('s:r:f', editor, input, () => [], file)).toBe('pending');
    expect(dispatches).toBe(1);
  } finally { window.close(); }
});
