import { ui } from './messages';
import { useLayoutEffect, useRef } from 'react';
import { QueryState, useNote, useMutation, useUi } from '@realiz3r/worka-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from "@/components/ui/textarea";
/** New records use the authoritative tracker and its registered project names. */
/** The form only; its trigger lives in the note's toolbar beside search. */
export function CreateFeature({ open, onClose, onCreated }: {
    open: boolean;
    onClose: () => void;
    onCreated: (id: string) => void | Promise<void>;
}) {
    useUi(ui);
    const { actions, useQuery } = useNote<typeof import('./actions')>();
    const projects = useQuery('projectChoices', {});
    const items = projects.data?.items ?? [];
    const displayed = useRef(false);
    useLayoutEffect(() => { displayed.current = open; return () => { displayed.current = false; }; }, [open]);
    const openAction = useMutation();
    const mutation = useMutation(actions.recordFeature, { draft: { key: 'create-feature', value: { title: '', summary: '', projectId: '' } },
        input: (value, context) => ({ id: context.requestId, baseRevision: null, patch: {
                title: value.title.trim(), summary: value.summary.trim(), next: ui("完成规则核对、制作与试玩验收"),
                body: value.summary.trim(), links: [{ repo: value.projectId || (items.length === 1 ? items[0]!.id : ''), branches: [] }],
            } }),
        receipt: result => {
            if (!result.registered || !result.id)
                throw new Error(ui("台账未确认保存，请重试当前需求。"));
            return { value: { title: '', summary: '', projectId: '' } };
        },
    });
    const draft = mutation.draft;
    const created = mutation.data?.registered ? mutation.data.id : undefined;
    const { title, summary } = draft.value;
    const project = draft.value.projectId || (items.length === 1 ? items[0]!.id : '');
    const setSelected = (projectId: string) => draft.set(value => ({ ...value, projectId }));
    const busy = draft.saving;
    const error = draft.error?.message ?? openAction.error?.message;
    const setTitle = (title: string) => draft.set(value => ({ ...value, title }));
    const setSummary = (summary: string) => draft.set(value => ({ ...value, summary }));
    async function openCreated() {
        const result = mutation.getData();
        if (!displayed.current || !result?.registered || !result.id)
            return;
        const id = result.id;
        await openAction.run(async () => {
            try {
                await onCreated(id);
            }
            catch (cause) {
                throw new Error(ui("需求已保存，打开失败：{p0}", { p0: cause instanceof Error ? cause.message : String(cause) }));
            }
        });
    }
    async function save() {
        openAction.clearError();
        if (project && title.trim() && summary.trim() && await mutation.mutate())
            await openCreated();
    }
    if (!open)
        return null;
    return <div className="feature-create">
    <section className="feature-create-form" aria-label={ui("新建功能需求")}>
      <label><span>{ui.rich("需求名称")}</span><Input value={title} onChange={event => (setTitle)(event.target.value)} disabled={busy} placeholder={ui("这次想完成什么？")}/></label>
      <label><span>{ui.rich("目标与验收")}</span><Textarea value={summary} onChange={event => (setSummary)(event.target.value)} disabled={busy} rows={4} placeholder={ui("描述结果、约束和验收方式")}/></label>
      <div><p>{ui.rich("所属项目")}</p><QueryState query={projects} empty={<p role="alert">{ui.rich("尚未关联项目，请先在便笺对话中关联实际项目。")}</p>}>{value => value.items.length
            ? <div className="feature-project-choices">{value.items.map(item => <Button key={item.id} variant={project === item.id ? 'default' : 'secondary'} aria-pressed={project === item.id} onClick={() => setSelected(item.id)} disabled={busy}>{item.name}</Button>)}</div>
            : <p role="alert">{ui.rich("尚未关联项目，请先在便笺对话中关联实际项目。")}</p>}</QueryState></div>
      {error && <p role="alert">{error}</p>}
      {created && <Button variant="secondary" onClick={() => { void openCreated(); }}>{ui.rich("查看已创建需求")}</Button>}
      <div className="feature-create-actions"><Button onClick={() => void save()} disabled={busy || !project || !title.trim() || !summary.trim()}>{busy ? ui("正在保存需求…") : ui("创建需求并查看")}</Button><Button variant="ghost" onClick={onClose} disabled={busy}>{ui.rich("取消")}</Button></div>
    </section>
    <style>{`.feature-create{margin:0 0 18px;padding:20px;border-radius:var(--radius,16px);background:var(--surface,var(--background))}.feature-create-form{display:flex;flex-direction:column;gap:14px;max-width:720px}.feature-create-actions{display:flex;flex-wrap:wrap;gap:8px}.feature-create-form p{margin:0 0 8px;font-size:13px}.feature-create-form [role=alert]{color:var(--destructive)}.feature-project-choices{display:flex;gap:8px;flex-wrap:wrap}.feature-create-actions>.button{min-height:40px}@media(max-width:680px){.feature-create{padding:16px}.feature-create-actions>.button{flex:1}}`}</style>
  </div>;
}
