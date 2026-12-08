import {useState} from 'react';
import {z} from '@realiz3r/worka-runtime';
import {QueryState, useMutation, useNote, useUi} from '@realiz3r/worka-react';
import {Button} from '@/components/ui/button';
import {messages} from './messages';

const evidence = z.object({summary:z.string(),ref:z.string().optional()});
const operation = z.object({kind:z.string(),repository:z.string(),targetRef:z.string(),expectedBase:z.string(),head:z.string().optional(),url:z.string().optional()});
const details = z.object({goal:z.string(),scope:z.array(z.string()),result:z.string(),partial:z.boolean(),sourceText:z.string().optional(),sourceUnavailable:z.boolean(),
  evidence:z.array(evidence),proposals:z.array(z.object({id:z.string(),summary:z.string(),evidence:z.array(z.string()),operations:z.array(operation)})),
  requirementHistory:z.array(z.object({version:z.number(),goal:z.string()})),resultReadAt:z.number().optional(),createdAt:z.number(),updatedAt:z.number()});

function ProposalDiff({id,proposalId,index}:{id:string;proposalId:string;index:number}) {
  const {actions} = useNote<typeof import('./actions')>(), text = useUi(messages), request = useMutation();
  const [diff,setDiff] = useState<string>();
  return <div><Button size="sm" variant="ghost" disabled={request.pending} onClick={() => void request.run(async () => {
    const result = await actions.inspectProposal({delegationId:id,proposalId,operationIndex:index}); setDiff(result.diff || text.noDiff);
  })}>{text.viewDiff}</Button>{diff !== undefined && <pre className="task-history-diff">{diff}</pre>}{request.error && <p role="alert">{request.error.message}</p>}</div>;
}

export function TaskHistory({id}:{id:string}) {
  const {useQuery,host} = useNote<typeof import('./actions')>(), text = useUi(messages);
  const [open,setOpen] = useState(false), query = useQuery('taskHistory',{id},{enabled:open});
  return <details open={open} onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>{text.history}</summary>
    {open && <QueryState query={query} empty={text.noHistory}>{value => {
      const parsed = details.safeParse(value);
      if (!parsed.success) return <p role="alert">{text.invalidHistory}</p>;
      const data = parsed.data;
      return <div className="task-history-content">
        <section><h3>{text.requirement}</h3><p>{data.goal}</p>{data.scope.length > 0 && <ul>{data.scope.map((entry,index)=><li key={index}>{entry}</li>)}</ul>}</section>
        {data.sourceText && <section><h3>{text.sourceContent}</h3><p>{data.sourceText}</p></section>}
        {data.sourceUnavailable && <p>{text.sourceUnavailable}</p>}
        {data.result && <section><h3>{data.partial ? text.historicalSummary : text.historicalResult}</h3><p>{data.result}</p></section>}
        {data.evidence.length > 0 && <section><h3>{text.evidence}</h3>{data.evidence.map((entry,index)=><p key={index}>{entry.summary}{entry.ref && <code>{entry.ref}</code>}</p>)}</section>}
        {data.proposals.length > 0 && <section><h3>{text.proposals}</h3>{data.proposals.map(proposal => <section key={proposal.id}><strong>{proposal.summary}</strong>{proposal.operations.map((item,index)=><div key={index}>{item.repository} · {item.targetRef}<br/><code>{item.expectedBase}</code>{item.head && <> → <code>{item.head}</code></>}{item.kind === 'git-merge' ? <ProposalDiff id={id} proposalId={proposal.id} index={index}/> : item.url && <Button size="sm" variant="ghost" onClick={() => void host.openExternal(item.url!)}>{text.viewDiff}</Button>}</div>)}{proposal.evidence.map((item,index)=><p key={index}>{item}</p>)}</section>)}</section>}
        {data.requirementHistory.length > 0 && <section><h3>{text.requirementHistory}</h3>{data.requirementHistory.map((item,index)=><p key={index}>v{item.version} · {item.goal}</p>)}</section>}
      </div>;
    }}</QueryState>}
  </details>;
}
