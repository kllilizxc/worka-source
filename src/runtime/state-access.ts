import type { StoreRef } from '@dsh-workbench/runtime/internal';

/** The ref as stored: strings as given, object refs by id. */
export function stateKey(ref: StoreRef): string {
  const key = typeof ref === 'string' ? ref : ref?.id;
  if (typeof key !== 'string' || !key) throw new Error('状态引用无效');
  return key;
}

/**
 * A note writes only what it owns: its own state (shared notes point at the
 * same one) and refs under its id, such as its config. Everyone may read other
 * notes; changing them goes through their actions, which decide for themselves.
 */
export function canWriteState(note: { id: string; stateRef?: StoreRef }, ref: StoreRef): boolean {
  const key = stateKey(ref);
  return (note.stateRef !== undefined && key === stateKey(note.stateRef)) || key.startsWith(`${note.id}:`);
}

export function assertWritableState(note: { id: string; stateRef?: StoreRef }, ref: StoreRef): void {
  if (!canWriteState(note, ref)) throw new Error(`便笺只能写自己的状态；要改变「${stateKey(ref)}」，请调用拥有它的便笺的公开动作（跨便笺时使用 call），由它自己写入`);
}
