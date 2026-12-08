import { Button, ScrollArea } from '@realiz3r/worka-ui';
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { LoaderCircle, Settings2 } from 'lucide-react';
import { useWorkbenchClient } from './connection-context';
import { readModelCatalog } from './model-catalog';
import { PanelHeader } from './PanelChrome';
import { DecisionSettingsPanel } from './DecisionSettingsPanel';
import { ProfileTile } from './ProfileTile';
import { useEscapeBack, escapeLayer } from './use-escape-back';
import { useHostLocale } from './locales';
import { ui } from './ui-copy';
import { preferenceUnavailable, resolveModelPreferenceValue, type ModelPreferences, type PreferenceCatalog } from '../model-preference';
import { globalModelPreference, MODEL_SETTINGS_SCOPES, ModelSettingsForm, type ModelSettingsValues } from './ModelSettingsForm';
import { assignmentPreference, modelAssignmentKey, ModelAssignmentsForm, type ModelAssignmentValues } from './ModelAssignmentsForm';
import type { ModelAssignment } from '../model-assignments';

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const valuesOf = (catalog: PreferenceCatalog, settings: ModelPreferences): ModelSettingsValues => ({
  global: globalModelPreference(catalog), recommendation: settings.recommendation.preference,
  connection: settings.connection.preference, note: settings.note.preference, decisions: settings.decisions.preference,
});

/** One entry for defaults; native provider login/onboarding remains mounted by the shell. */
export function ModelSettingsControl({ onManageProviders, onReturnFocus, openRequest }: { onManageProviders(): void; onReturnFocus?(): void; openRequest?: number }) {
  useHostLocale();
  const client = useWorkbenchClient();
  const dialog = useRef<HTMLDialogElement>(null);
  const [open, setOpen] = useState(false);
  useEffect(() => { if (openRequest) setOpen(true); }, [openRequest]);
  const [reload, setReload] = useState(0);
  const [catalog, setCatalog] = useState<PreferenceCatalog>();
  const [settings, setSettings] = useState<ModelPreferences>();
  const [values, setValues] = useState<ModelSettingsValues>();
  const [assignments, setAssignments] = useState<ModelAssignment[]>();
  const [assignmentValues, setAssignmentValues] = useState<ModelAssignmentValues>({});
  const [assignmentsExpanded, setAssignmentsExpanded] = useState(false);
  const [assignmentsLoading, setAssignmentsLoading] = useState(false);
  const [assignmentsError, setAssignmentsError] = useState('');
  const [assignmentsReload, setAssignmentsReload] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const close = () => { if (busy) return false; dialog.current?.close(); setOpen(false); onReturnFocus?.(); };
  useEscapeBack(open, escapeLayer.confirmation, close, dialog);
  useEffect(() => {
    if (!open) { dialog.current?.close(); return; }
    dialog.current?.showModal(); dialog.current?.focus();
    const controller = new AbortController();
    setSettings(undefined); setValues(undefined); setError(''); setNotice('');
    setAssignments(undefined); setAssignmentValues({}); setAssignmentsExpanded(false); setAssignmentsError(''); setAssignmentsLoading(false);
    void Promise.all([readModelCatalog(controller.signal, client), client.rpc('model.preferences.get', {}, { signal: controller.signal })])
      .then(([models, preferences]) => {
        if (controller.signal.aborted || !models?.default || !preferences?.recommendation) return;
        setCatalog(models); setSettings(preferences); setValues(valuesOf(models, preferences));
      }, cause => { if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : ui('没能读取模型设置')); });
    return () => controller.abort();
  }, [open, reload, client]);
  useEffect(() => {
    if (!open || !assignmentsExpanded || assignments) return;
    const controller = new AbortController();
    setAssignmentsLoading(true); setAssignmentsError('');
    void client.rpc('model.assignments.list', {}, { signal: controller.signal }).then(result => {
      if (controller.signal.aborted) return;
      setAssignments(result.items);
      setAssignmentValues(Object.fromEntries(result.items.map(item => [modelAssignmentKey(item), item.modelSelection])));
    }, cause => { if (!controller.signal.aborted) setAssignmentsError(cause instanceof Error ? cause.message : ui('没能读取模型设置')); })
      .finally(() => { if (!controller.signal.aborted) setAssignmentsLoading(false); });
    return () => controller.abort();
  }, [open, assignmentsExpanded, assignments, assignmentsReload, client]);
  const saved = catalog && settings ? valuesOf(catalog, settings) : undefined;
  const dirty = values && saved ? MODEL_SETTINGS_SCOPES.filter(scope => !same(values[scope], saved[scope])) : [];
  const dirtyAssignments = (assignments ?? []).filter(item => !same(assignmentValues[modelAssignmentKey(item)], item.modelSelection));
  const hasChanges = dirty.length > 0 || dirtyAssignments.length > 0;
  const invalid = !!(catalog && values && (dirty.some(scope => {
    const value = values[scope];
    return preferenceUnavailable(value, catalog) && !(scope !== 'global' && value.model === null && typeof value.effort === 'string');
  }) || dirtyAssignments.some(item => {
    const selection = assignmentValues[modelAssignmentKey(item)];
    return selection && preferenceUnavailable(assignmentPreference(selection), catalog);
  })));
  const save = async () => {
    if (!values || !catalog || !settings || busy || invalid || !hasChanges) return;
    setBusy(true); setError(''); setNotice('');
    let completed = 0;
    try {
      // Each successful write advances its baseline immediately. A later failure
      // keeps only unsaved fields dirty, so retry cannot overwrite a saved row.
      for (const scope of dirty) {
        if (scope === 'global') {
          const selection = resolveModelPreferenceValue(values.global, catalog);
          await client.rpc('model.settings.update', selection);
          setCatalog(current => current && { ...current, default: selection });
        } else {
          const next = await client.rpc('model.preferences.update', {
            role: scope, preference: values[scope], baseRevision: settings[scope].revision,
          });
          setSettings(current => current && { ...current, [scope]: next });
        }
        completed++;
      }
      for (const item of dirtyAssignments) {
        const key = modelAssignmentKey(item);
        const next = await client.rpc('model.assignments.update', {
          kind: item.kind, id: item.id, modelSelection: assignmentValues[key]!, baseRevision: item.revision,
        });
        setAssignments(current => current?.map(row => modelAssignmentKey(row) === key
          ? { ...row, ...next, ...(item.kind === 'agent' && next.modelSelection === null ? { fallbackCount: 0 } : {}) } : row));
        setAssignmentValues(current => ({ ...current, [key]: next.modelSelection }));
        completed++;
      }
      setNotice(ui('已保存'));
    } catch (cause) {
      setError(`${completed ? ui('部分设置已保存。') + ' ' : ''}${cause instanceof Error ? cause.message : ui('没能保存模型设置')}`);
    } finally { setBusy(false); }
  };
  return <>
    <ProfileTile icon={<Settings2 size={16} />} title={ui('模型设置')} tone="accent" onClick={() => setOpen(true)} />
    {createPortal(<dialog ref={dialog} className="desktop-settings model-settings" tabIndex={-1} aria-labelledby="model-settings-title"
      onClick={event => { if (event.target === event.currentTarget) close(); }}
      onCancel={event => { event.preventDefault(); close(); }}>
      <PanelHeader icon={<Settings2 size={17} />} title={<span id="model-settings-title">{ui('模型设置')}</span>} onClose={close} closeLabel={ui('关闭模型设置')} />
      <ScrollArea className="model-settings-scroll"><div className="desktop-settings-content model-settings-content">
        {catalog && values ? <><ModelSettingsForm catalog={catalog} values={values} disabled={busy} container={dialog.current ?? undefined}
          onChange={(scope, value) => { setValues(current => current && { ...current, [scope]: value }); setNotice(''); }} />
          <ModelAssignmentsForm items={assignments} values={assignmentValues} defaults={values} catalog={catalog}
            expanded={assignmentsExpanded} loading={assignmentsLoading} error={assignmentsError} disabled={busy} container={dialog.current ?? undefined}
            onExpandedChange={setAssignmentsExpanded} onRetry={() => setAssignmentsReload(value => value + 1)}
            onChange={(item, value) => { setAssignmentValues(current => ({ ...current, [modelAssignmentKey(item)]: value })); setNotice(''); }}
            onOpenSession={() => {
              if (hasChanges) { setError(ui('请先保存修改，再打开对话。')); return false; }
              return close();
            }} />
          {open && <DecisionSettingsPanel />}</>
          : !error && <p className="desktop-login-copy" role="status">{ui('正在读取…')}</p>}
      </div></ScrollArea>
      <div className="model-settings-footer">
        {error && <p className="desktop-feedback is-error" role="alert">{error}</p>}
        <span className="sr-only" role="status">{notice}</span>
        <div className="desktop-actions desktop-model-actions">
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => { close(); onManageProviders(); }}>{ui('模型接入')}</Button>
          <div className="desktop-actions">
            {error && <Button size="sm" variant="secondary" disabled={busy} onClick={() => setReload(value => value + 1)}>{ui('重新读取')}</Button>}
            <Button size="sm" disabled={busy || !hasChanges || invalid} onClick={() => void save()}>
              {busy && <LoaderCircle size={16} className="animate-spin" />}{busy ? ui('保存中…') : notice && !hasChanges ? notice : ui('保存')}
            </Button>
          </div>
        </div>
      </div>
    </dialog>, document.body)}
  </>;
}
