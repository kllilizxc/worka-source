import { expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import { selectBufferedRange } from '../../../src/native-client/composer-buffer-selection';

test('maps a buffered selection across paragraphs and an atomic reference chip', () => {
  const window = new Window();
  try {
    const document = window.document as unknown as Document;
    const editor = document.createElement('div'); editor.contentEditable = 'true';
    editor.innerHTML = '<p><span>ab</span><span contenteditable="false">reference</span><span>cd</span></p><p><span>ef</span></p>';
    document.body.append(editor);
    expect(selectBufferedRange(editor, 3, 7)).toBe(true);
    const selection = document.getSelection()!;
    expect(selection.anchorNode?.textContent).toBe('cd'); expect(selection.anchorOffset).toBe(0);
    expect(selection.focusNode?.textContent).toBe('ef'); expect(selection.focusOffset).toBe(1);
    expect(selectBufferedRange(editor, 0, 99)).toBe(false);
  } finally { window.close(); }
});
