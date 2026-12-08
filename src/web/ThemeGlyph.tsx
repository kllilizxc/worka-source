import { Monitor, Moon, Sun } from 'lucide-react';

/** Built-in modes read as line icons; only custom themes need a colour sample. */
export function ThemeGlyph({ id, background }: { id: string; background?: string }) {
  const Icon = id === 'system' ? Monitor : id === 'light' ? Sun : id === 'dark' ? Moon : undefined;
  if (Icon) return <Icon size={16} aria-hidden="true" />;
  return <span aria-hidden="true" className="theme-swatch" style={background ? { background } : undefined} />;
}
