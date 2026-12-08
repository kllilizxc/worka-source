import { Button } from '@realiz3r/worka-ui/components/ui/button';
import { Checkbox } from '@realiz3r/worka-ui/components/ui/checkbox';
import { Label } from '@realiz3r/worka-ui/components/ui/label';
import { useState } from 'react';
import { NoteIcon } from '../../sdk/react/src/note-icon';
import type { DesktopImportSelection as Selection } from '../desktop-template';
import { useHostLocale } from './locales';
import { ui } from './ui-copy';

export function DesktopImportSelection({ selection, busy, onConfirm }: {
  selection: Selection; busy: boolean; onConfirm: (keys: string[]) => void;
}) {
  useHostLocale();
  const [selected, setSelected] = useState(() => new Set(selection.notes.map(note => note.key)));
  const excluded = selection.relations.filter(relation => !relation.nodeKeys.every(key => selected.has(key)));
  const deferred = selection.notes.filter(note => selected.has(note.key) && note.warning);
  return <div className="desktop-import-selection">
    <div className="desktop-import-selection-actions">
      <span className="desktop-import-source">{selection.name} · <small>{ui("已选 {p0}/{p1}", { p0: selected.size, p1: selection.notes.length })}</small></span>
      <Button type="button" size="sm" variant="ghost" disabled={busy || !selection.notes.length} onClick={() => setSelected(selected.size === selection.notes.length ? new Set() : new Set(selection.notes.map((note) => note.key)))}>{selected.size === selection.notes.length ? ui("取消全选") : ui("全选")}</Button>
    </div>
    <div className="desktop-import-selection-list overflow-auto" role="group" aria-label={ui("要导入的便笺")}>
      {selection.notes.map((note) => {
        const checked = selected.has(note.key);
        const detail = [note.warning, note.error].filter(Boolean).join(' · ');
        return <Label key={note.key} className="desktop-import-option" data-selected={checked ? "true" : undefined}>
          <Checkbox checked={checked} disabled={busy}
            onCheckedChange={(nextChecked) => setSelected((previous) => { const next = new Set(previous); if (nextChecked === true) next.add(note.key); else next.delete(note.key); return next; })} />
          <span className="ui-tile desktop-import-option-tile" data-tone="neutral" aria-hidden="true"><NoteIcon size={15} /></span>
          <span className="desktop-import-option-copy">
            <strong>{note.name}{note.version ? <em className="desktop-import-option-version">{` · ${note.version}`}</em> : null}</strong>
            {detail && <small data-tone={note.error ? "danger" : "warning"}><span className="sr-only">{' · '}</span>{detail}</small>}
          </span>
        </Label>;
      })}
      {!selection.notes.length && <p className="desktop-import-empty">{ui("这个桌面没有可导入的便笺")}</p>}
    </div>
    {deferred.length > 0 && <p className="desktop-import-hint">{ui("以下已选便笺缺少当前环境后台或需兼容升级，导入后将保留源码、数据与连线：{p0}", { p0: deferred.map(note => note.name).join('、') })}</p>}
    {excluded.length > 0 && <p className="desktop-import-hint">{ui("以下连线不会导入：{p0}", { p0: excluded.map(relation => relation.name).join('、') })}</p>}
    <Button type="button" variant="default" className="w-full" disabled={busy || !selected.size} onClick={() => onConfirm(selection.notes.filter((note) => selected.has(note.key)).map((note) => note.key))}>{ui("导入 {p0} 个便笺", { p0: selected.size })}</Button>
  </div>;
}
