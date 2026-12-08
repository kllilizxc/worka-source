import { Button, Input } from '@realiz3r/worka-ui';
import { CalendarClock, ChevronDown, GitBranch, Search, SlidersHorizontal } from 'lucide-react';
import { useState } from 'react';
import { NoteIcon } from '../../sdk/react/src/note-icon';
import type { ModelAssignment } from '../model-assignments';
import type { ScheduleModel } from '../core/types';
import { resolveModelPreferenceValue, type ModelPreference, type PreferenceCatalog } from '../model-preference';
import { isRelayProvider } from '../relay-providers';
import { ModelPreferenceControls, type ModelSettingsValues } from './ModelSettingsForm';
import { noteTileStyle } from './note-palette';
import { StatusBadge } from './PanelChrome';
import { ui } from './ui-copy';

export type ModelAssignmentValues = Record<string, ScheduleModel | null>;
export const modelAssignmentKey = (item: Pick<ModelAssignment, 'kind' | 'id'>) => JSON.stringify([item.kind, item.id]);
export function assignmentPreference(selection: ScheduleModel | null): ModelPreference {
  return { model: selection && { provider: selection.provider, model: selection.model },
    effort: selection?.reasoningEffort === undefined ? 'inherit' : { id: selection.reasoningEffort } };
}

/** Preview unsaved category and parent choices using the same inheritance order as execution. */
function inheritedModel(item: ModelAssignment, items: ModelAssignment[], values: ModelAssignmentValues,
  defaults: ModelSettingsValues, catalog: PreferenceCatalog, seen = new Set<string>()): ScheduleModel {
  const key = modelAssignmentKey(item);
  if (seen.has(key)) return item.inheritedModel;
  seen.add(key);
  if (item.parent) {
    const parent = items.find(row => row.kind === item.parent!.kind && row.id === item.parent!.id);
    if (parent) {
      const selection = values[modelAssignmentKey(parent)];
      return selection ?? inheritedModel(parent, items, values, defaults, catalog, seen);
    }
  }
  if (!item.inheritedRole) return item.inheritedModel;
  const global = resolveModelPreferenceValue(defaults.global, catalog);
  return item.inheritedRole === 'global' ? global
    : resolveModelPreferenceValue(defaults[item.inheritedRole], { ...catalog, default: global });
}

function modelName(selection: ScheduleModel, catalog: PreferenceCatalog) {
  return catalog.groups.find(group => group.id === selection.provider)?.models.find(model => model.id === selection.model)?.name ?? selection.model;
}

export function ModelAssignmentsForm({ items, values, defaults, catalog, expanded, loading, error, disabled, container,
  onExpandedChange, onChange, onRetry, onOpenSession,
}: {
  items?: ModelAssignment[]; values: ModelAssignmentValues; defaults: ModelSettingsValues; catalog: PreferenceCatalog;
  expanded: boolean; loading: boolean; error: string; disabled?: boolean; container?: HTMLElement;
  onExpandedChange(open: boolean): void; onChange(item: ModelAssignment, value: ScheduleModel | null): void;
  onRetry(): void; onOpenSession(): boolean | void;
}) {
  const [query, setQuery] = useState('');
  const rows = items ?? [];
  const dirty = rows.some(item => JSON.stringify(values[modelAssignmentKey(item)]) !== JSON.stringify(item.modelSelection));
  const term = query.trim().toLocaleLowerCase();
  const filtered = rows.filter(item => !term || `${item.title} ${item.desktopName ?? ''}`.toLocaleLowerCase().includes(term));
  const groups = [
    { kind: 'note', label: ui('便笺') }, { kind: 'connection', label: ui('连线') },
    { kind: 'schedule', label: ui('计划') }, { kind: 'agent', label: ui('持续跟进') },
  ] as const;

  return <details className="model-assignments" open={expanded} onToggle={event => onExpandedChange(event.currentTarget.open)}>
    <summary className="model-assignments-heading">
      <SlidersHorizontal size={16} aria-hidden="true" />
      <span>{ui('各项模型')}{items && <span className="model-assignments-count">{items.length}</span>}</span>
      {dirty && <StatusBadge tone="warning" dot>{ui('未保存')}</StatusBadge>}
      <ChevronDown size={16} className="model-assignments-chevron" aria-hidden="true" />
    </summary>
    <div className="model-assignments-body">
      <p className="model-assignments-hint">{ui('便笺用于新对话；连线和计划在下次运行时生效。')}</p>
      {loading && <p className="model-assignments-hint" role="status">{ui('正在读取…')}</p>}
      {error && <div className="model-assignments-error"><p role="alert">{error}</p><Button size="sm" variant="secondary" onClick={onRetry} disabled={disabled || loading}>{ui('重新读取')}</Button></div>}
      {items && <>
        <div className="model-assignments-search"><Search size={16} aria-hidden="true" />
          <Input aria-label={ui('搜索便笺、连线或计划')} placeholder={ui('搜索名称或桌面')} value={query} onChange={event => setQuery(event.target.value)} />
        </div>
        {groups.map(group => {
          const groupRows = filtered.filter(item => item.kind === group.kind);
          if (!groupRows.length) return null;
          return <section key={group.kind} className="model-assignment-group" aria-label={group.label}>
            <h3>{group.label}<span>{groupRows.length}</span></h3>
            <div className="model-assignment-columns" aria-hidden="true"><span /><span>{ui('模型')}</span><span>{ui('思考强度')}</span></div>
            {groupRows.map(item => {
              const key = modelAssignmentKey(item);
              const selection = values[key] ?? null;
              const preference = assignmentPreference(selection);
              const rowCatalog = { ...catalog, default: inheritedModel(item, rows, values, defaults, catalog) };
              const effective = selection ?? rowCatalog.default;
              const backend = (provider: string) => isRelayProvider(provider) ? provider : 'standard';
              const requiresHandoff = item.kind === 'connection' && item.currentModel
                ? backend(item.currentModel.provider) !== backend(effective.provider) : item.requiresHandoff;
              const id = `assignment-${item.kind}-${item.id}`;
              const clearingFallbacks = item.kind === 'agent' && (item.fallbackCount ?? 0) > 0 && selection === null
                && JSON.stringify(selection) !== JSON.stringify(item.modelSelection);
              return <article className="model-assignment-row" key={key} data-assignment-kind={item.kind} data-assignment-id={item.id}>
                <div className="model-assignment-identity">
                  <span className="model-assignment-icon ui-tile" style={item.kind === 'note' || item.icon
                    ? noteTileStyle(item.parent?.kind === 'note' ? { ...item, id: item.parent.id } : item) : undefined}>
                    {item.icon || item.kind === 'note' ? <NoteIcon icon={item.icon ?? undefined} size={18} />
                      : item.kind === 'connection' ? <GitBranch size={18} aria-hidden="true" /> : <CalendarClock size={18} aria-hidden="true" />}
                  </span>
                  <span className="model-assignment-name"><strong title={item.title}>{item.title}</strong>{item.desktopName && <small title={item.desktopName}>{item.desktopName}</small>}</span>
                </div>
                <ModelPreferenceControls id={id} title={item.title} value={preference} catalog={rowCatalog} disabled={disabled} container={container} lockInheritedEffort
                  onChange={value => onChange(item, value.model ? resolveModelPreferenceValue(value, rowCatalog) : null)} />
                {clearingFallbacks && <p className="model-assignment-note">{ui('保存后也会清除这项跟进的备用模型。')}</p>}
                {requiresHandoff && <p className="model-assignment-note is-warning">
                  {ui('当前对话仍使用 {p0}，请在对话中完成模型切换。', { p0: item.currentModel ? modelName(item.currentModel, catalog) : ui('原模型') })}
                  {item.sessionId && <a href={`#/~/session/${encodeURIComponent(item.sessionId)}`} onClick={event => { if (onOpenSession() === false) event.preventDefault(); }}>{ui('打开对话')}</a>}
                </p>}
              </article>;
            })}
          </section>;
        })}
        {!filtered.length && <p className="model-assignments-hint" role="status">{ui(term ? '没有匹配的项目' : '还没有可设置的项目')}</p>}
      </>}
    </div>
  </details>;
}
