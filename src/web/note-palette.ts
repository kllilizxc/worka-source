import type { CSSProperties } from 'react';
import { defaultNotePalette, isNotePalette, type NotePaletteSource } from '@dsh-workbench/runtime/internal';

/** Shared identity style; CSS resolves against the current host theme. */
export function noteIdentityStyle(note: NotePaletteSource): CSSProperties {
  const id = isNotePalette(note.paletteId) ? note.paletteId : defaultNotePalette(note.id);
  return { '--note-accent': note.color || `var(--palette-${id}-primary, var(--primary))`,
    '--note-accent-pale': `var(--palette-${id}-accent, var(--accent))`,
  } as CSSProperties;
}

/** A note's icon tile in any list: its palette on the icon and the pale tint behind it. */
export function noteTileStyle(note: NotePaletteSource): CSSProperties {
  return { ...noteIdentityStyle(note), color: 'var(--note-accent)', background: 'var(--note-accent-pale)' } as CSSProperties;
}
