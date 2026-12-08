import { useNote, useUi, QueryState } from '@realiz3r/worka-react';
import type { CandidateSpec } from './model';
import { ui } from './messages';
export function ReportContent({ value }: {
    value: unknown;
}) {
    if (value === undefined || value === null)
        return <p role="status">{ui('详细字段不存在')}</p>;
    return <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', maxHeight: 220, overflow: 'auto', fontSize: 12 }}>{typeof value === 'string' ? value : JSON.stringify(value, null, 2)}</pre>;
}
/** Mounted only when the user opens a report; list queries never transfer logs. */
export function CandidateReport({ candidate, surface }: {
    candidate: CandidateSpec;
    surface?: string;
}) {
    useUi(ui);
    const { useQuery } = useNote<typeof import('./actions')>();
    const result = useQuery('report', { key: candidate.key, ...(surface === undefined ? {} : { surface }) });
    return <section aria-label={ui('查看检查与诊断')}><QueryState query={result}>{value => <ReportContent value={value}/>}</QueryState></section>;
}
