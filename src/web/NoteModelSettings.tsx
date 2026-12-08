import { Button } from "@realiz3r/worka-ui";
import { useHostLocale } from './locales';
import { ui } from './ui-copy';
import { useWorkbenchClient } from './connection-context';
import { useWorkbenchRpc } from './connection-context';
import { readModelCatalog } from './model-catalog';
import { useContext, useEffect, useRef, useState } from 'react';
import { ResourceClientContext } from './runtime-contexts';
import { type RpcOutput } from './api';
import type { ScheduleModel } from '../core/types';
import { ChevronDown, SlidersHorizontal } from 'lucide-react';
import { errorMessage } from './view-model';
import { StatusBadge } from './PanelChrome';

export function NoteModelSettings({ noteId, onDirtyChange }: { noteId: string; onDirtyChange?: (dirty: boolean) => void }) {
  useHostLocale();
  const rpc = useWorkbenchRpc();
  const client = useWorkbenchClient();
  const [catalog, setCatalog] = useState<RpcOutput<'schedule.models'>>();
  const [selection, setSelection] = useState<ScheduleModel | null>(null);
  const [original, setOriginal] = useState<ScheduleModel | null>(null);
  const [revision, setRevision] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);
  const resourceHost=useContext(ResourceClientContext);
  const editing=useRef(false);
  editing.current=JSON.stringify(selection)!==JSON.stringify(original);
  useEffect(() => {
    const controller=new AbortController();
    setRevision(undefined);setError('');setSaved(false);editing.current=false;
    void readModelCatalog(controller.signal, client).then(setCatalog,error=>{if(!controller.signal.aborted)setError(errorMessage(error, ui("模型列表没有加载出来")));});
    const resource=resourceHost?.get<RpcOutput<'note.model.get'>>('note.model',{noteId});
    const stop=resource?.subscribe(()=>{
      const state=resource.get();
      if(state.error)setError(errorMessage(state.error, ui("没能读取模型设置")));
      if(state.value&&!editing.current){const row=state.value;setSelection(row.modelSelection);setOriginal(row.modelSelection);setRevision(row.revision);}
    });
    return()=>{controller.abort();stop?.();};
  }, [noteId,resourceHost]);
  const key = selection ? JSON.stringify([selection.provider, selection.model]) : '';
  const model = catalog?.groups.find(group => group.id === selection?.provider)?.models.find(model => model.id === selection?.model);
  const dirty = JSON.stringify(selection) !== JSON.stringify(original);
  useEffect(() => { onDirtyChange?.(dirty || busy); }, [dirty, busy, onDirtyChange]);
  const save = async () => {
    if (!revision) return;
    setBusy(true); setError(''); setSaved(false);
    try {
      const row = await rpc('note.model.update', { noteId, modelSelection: selection, baseRevision: revision });
      setSelection(row.modelSelection); setOriginal(row.modelSelection); setRevision(row.revision); setSaved(true);
    } catch (error) { setError(errorMessage(error, ui("没能保存模型设置"))); } finally { setBusy(false); }
  };
  return <details className="management-config-block management-model-settings">
    <summary className="management-config-heading"><div className="management-config-icon" aria-hidden="true"><SlidersHorizontal size={16} /></div><div className="management-config-heading-copy"><div className="management-config-heading-row"><h3>{ui.rich("模型")}</h3>{dirty && <StatusBadge dot tone="warning">{ui("未保存")}</StatusBadge>}</div><p>{ui.rich("只用于这张便笺新开的对话；计划里指定的模型优先。")}</p></div><ChevronDown className="management-model-chevron" size={16} aria-hidden="true" /></summary>
    <div className="management-model-fields">
      <label className="native-field"><span>{ui.rich("新对话使用")}</span><select disabled={!revision || busy} value={key} onChange={event => {
        const value = event.target.value;
        setSelection(value ? { provider: JSON.parse(value)[0], model: JSON.parse(value)[1] } : null); setSaved(false);
      }}><option value="">{ui.rich("跟随默认模型")}</option>
        {key && !model && <option value={key}>{ui.rich("当前配置（暂不可用）")}</option>}
        {catalog?.groups.map(group => <optgroup key={group.id} label={group.name}>{group.models.map(model => <option key={model.id} value={JSON.stringify([group.id, model.id])}>{model.name}</option>)}</optgroup>)}
      </select></label>
      {model?.reasoning && <label className="native-field"><span>{ui.rich("推理级别")}</span><select disabled={busy} value={selection?.reasoningEffort ?? ''} onChange={event => {
        if (!selection) return;
        setSelection({ provider: selection.provider, model: selection.model, ...(event.target.value ? { reasoningEffort: event.target.value } : {}) }); setSaved(false);
      }}><option value="">{ui.rich("模型默认")}</option>{model.reasoning.efforts.map(effort => <option key={effort.id} value={effort.id}>{effort.name}</option>)}</select></label>}
    </div>
    {(dirty || busy) && <div className="management-save-bar"><Button size="sm" disabled={!revision || busy || !dirty || Boolean(selection && !model)} onClick={() => void save()}>{busy ? ui("保存中…") : ui("保存模型设置")}</Button></div>}
    {saved && <p role="status">{ui.rich("已保存，下次新建对话时生效。")}</p>}{error && <p role="alert">{error}</p>}
  </details>;
}
