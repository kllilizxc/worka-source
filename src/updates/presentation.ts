import type { NoteIcon } from '@dsh-workbench/runtime/internal';
import type { UpdateItem } from './types';

/** Display each note's own live identity without grouping it with a backend. */
export async function updatePresentation(notes: {id: string; name?: string; icon?: NoteIcon | null}[]) {
  const identities = new Map(notes.map(note => [note.id, note]));
  return function present<T extends UpdateItem>(item: T): T {
    const note = item.kind === 'note' ? identities.get(item.id) : undefined;
    return note ? {...item, name: note.name ?? item.name, icon: note.icon ?? undefined} : item;
  };
}
