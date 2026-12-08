import { EmptyState, List, ListRow, QueryState, useMutation, useNote, useUi } from '@realiz3r/worka-react';
import { ui } from './messages';
import { memo, useCallback, useLayoutEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { MarkdownPre } from './mermaid';
import type { ReadInput, Resource } from './model';

function reloadKey({ resourcePath, path, from, startLine, maxLines, pages }: ReadInput & { pages?: number }) {
    return JSON.stringify([resourcePath, path, from, startLine, maxLines, pages]);
}

export default function Expanded() {
    const { config, actions, useQuery, metadata } = useNote<typeof import('./actions')>();
    const t = useUi(ui);
    const data = { title: metadata.name, resources: config.resources ?? [] };
    const [adding, setAdding] = useState(false);
    const displayed = useRef(false);
    const navigationRevision = useRef(0);
    useLayoutEffect(() => { displayed.current = true; return () => { displayed.current = false; }; }, []);
    const mutation = useMutation(actions.addResource, {
        draft: { key: 'new-reference', value: { path: '', title: '' } },
        input: value => value, receipt: () => ({ value: { path: '', title: '' } }),
    });
    const draft = mutation.draft;
    const [selection, setSelection] = useState<ReadInput>();
    const [pages, setPages] = useState(1);
    const [history, setHistory] = useState<ReadInput[]>([]);
    const contentPane = useRef<HTMLDivElement>(null);
    const firstPath = data.resources[0]?.path;
    const target = selection ?? (firstPath ? { resourcePath: firstPath } : undefined);
    const input = { resourcePath: target?.resourcePath ?? '', ...target, pages };
    const resource = useQuery('document', input, {
        enabled: !!target,
        prepare: ({ data: existing }) => existing === undefined ? actions.refreshDocument(input) : Promise.resolve(),
    });
    const reader = useMutation(actions.refreshDocument, { query: resource, key: reloadKey });
    const targetKey = reloadKey(input);
    const reloadStatus = reader.statusFor(targetKey);
    const reloadOutcome = reader.outcomes.find(outcome => outcome.key === targetKey);
    const reloadError = reloadStatus === 'error' || reloadStatus === 'unknown'
        ? reloadOutcome?.error ?? reloadOutcome?.readError : undefined;
    const document = resource.data, busy = resource.loading || reloadStatus === 'pending';
    const open = useCallback((input: ReadInput, remember = true, append = false) => {
        navigationRevision.current++;
        if (append) {
            setPages(count => Math.min(100, count + 1));
            return;
        }
        if (remember && document)
            setHistory(items => [...items, { resourcePath: document.resourcePath, path: document.path }]);
        setSelection(input);
        setPages(1);
        contentPane.current?.scrollTo(0, 0);
    }, [document]);
    const openRef = useRef(open);
    openRef.current = open;
    const navigate = useCallback((input: ReadInput) => openRef.current(input), []);
    const showAdded = (expectedRevision = navigationRevision.current) => {
        const item = mutation.getData();
        if (!displayed.current || !item)
            return;
        setAdding(false);
        if (navigationRevision.current === expectedRevision)
            open({ resourcePath: item.path }, false);
    };
    const add = async () => {
        if (draft.saving)
            return;
        const expectedRevision = navigationRevision.current;
        if (await mutation.mutate())
            showAdded(expectedRevision);
    };
    const reload = () => reader.mutate(input);
    return <section className="reference-reader" style={{ height: '100dvh', overflow: 'hidden', background: 'var(--background)', borderRadius: 0, padding: 24, color: 'var(--foreground)', fontFamily: 'var(--font-family)', minWidth: 0, boxSizing: 'border-box' }}>
    <style>{`
      .reference-reader * {box-sizing:border-box; min-width:0}
      .reference-reader .reader-layout {display:grid; grid-template-columns:200px minmax(0,1fr); gap:28px; height:100%; min-height:0; overflow:hidden}
      .reference-reader .reader-nav {display:flex; flex-direction:column; gap:4px; min-height:0;  overscroll-behavior:contain}
      .reference-reader .reader-add {align-self:flex-start; margin-top:6px}
      .reference-reader .reader-nav .ui-row-title {font-weight:500}
      .reference-reader .reader-content {min-height:0;  overscroll-behavior:contain; scrollbar-gutter:stable; padding-right:8px}
      .reference-reader article {font-size:14px; line-height:1.8; overflow-wrap:anywhere}
      .reference-reader article h1 {font-size:23px; line-height:1.4; margin:12px 0 20px}
      .reference-reader article h2 {font-size:18px; margin:28px 0 12px}
      .reference-reader article h3 {font-size:15px; margin:22px 0 10px}
      .reference-reader article p,.reference-reader article ul,.reference-reader article ol {margin:10px 0}
      .reference-reader article ul,.reference-reader article ol {padding-left:22px}
      .reference-reader article ul {list-style:disc}
      .reference-reader article ol {list-style:decimal}
      .reference-reader article a {color:var(--primary); text-decoration:underline; text-underline-offset:3px}
      .reference-reader article pre {white-space:pre-wrap; overflow-wrap:anywhere; border-radius:10px; background:var(--card); padding:14px; margin:16px 0; font-size:12px}
      .reference-reader article :not(pre)>code {font-size:.9em; background:var(--muted); border-radius:4px; padding:2px 4px}
      .reference-reader article table {width:100%; border-collapse:collapse; font-size:12px; table-layout:fixed}
      .reference-reader article table {margin:14px 0}
      .reference-reader article td,.reference-reader article th {border:0; border-bottom:1px solid var(--border); padding:9px 12px 9px 0; text-align:left; vertical-align:top}
      .reference-reader article th {font-weight:600; color:var(--muted-foreground); border-bottom-color:var(--border)}
      .reference-reader article tr:last-child td {border-bottom:0}
      .reference-reader article blockquote {border-left:3px solid var(--border); margin:14px 0; padding-left:14px; color:var(--muted-foreground)}
      @media(max-width:700px) {
        .reference-reader{padding:12px!important}
        .reference-reader .reader-layout{grid-template-columns:minmax(0,1fr);grid-template-rows:auto minmax(0,1fr);gap:12px}
        .reference-reader .reader-nav{flex-direction:row;overflow-y:hidden;align-items:center;max-height:60px}
        .reference-reader .reader-nav>strong{display:none}
        .reference-reader .reader-nav .ui-list{flex-direction:row;flex:none}
        .reference-reader .reader-nav .ui-row{flex:none;max-width:180px;margin:0}
        .reference-reader .reader-add{align-self:center;margin-top:0;flex:none;white-space:nowrap}
        .reference-reader .reader-reload{min-height:40px}
        .reference-reader .reader-content{padding-right:0;scrollbar-gutter:auto}
        .reference-reader article table{display:block;max-width:100%;overflow-x:auto}
        .reference-reader article td,.reference-reader article th{white-space:nowrap;padding-right:16px}
        /* The tab strip scrolls sideways; fade the trailing edge so a cut-off tab reads as more to scroll. */
        .reference-reader .reader-nav{-webkit-mask-image:linear-gradient(90deg,var(--foreground) calc(100% - 28px),transparent);mask-image:linear-gradient(90deg,var(--foreground) calc(100% - 28px),transparent);padding-right:24px}
      }
    `}</style>
    <div className="reader-layout">
      <div className="reader-nav" aria-label={t("资料入口")}><strong style={{ fontSize: 15, padding: '8px 12px 14px' }}>{data.title || t("知识库")}</strong><DocumentList resources={data.resources} selected={document?.resourcePath} open={path => void open({ resourcePath: path })}/>{!!data.resources.length && <Button size="sm" variant="ghost" className="reader-add" disabled={adding} onClick={() => { if (!draft.dirty && mutation.data)
        draft.reset(); setAdding(true); }}>{t.rich("+ 添加资料")}</Button>}</div>
      <div className="reader-content" ref={contentPane}>
        {(adding || draft.dirty || draft.saving || !data.resources.length) && <form onSubmit={event => { event.preventDefault(); add(); }} style={{ display: 'grid', gap: 14, maxWidth: 560, paddingBottom: 24 }}>
          <EmptyState title={t("添加本机资料")} description={t("支持 Markdown、JSON、文本，或包含 index.md / README.md 的资料目录。原文件保持在本机。")}/>
          <label><span>{t.rich("文件或目录路径")}</span><Input aria-label={t("文件或目录路径")} required value={draft.value.path} onChange={event => (path => draft.set(value => ({ ...value, path })))(event.target.value)} placeholder={t("填写绝对路径")}/></label>
          <label><span>{t.rich("显示名称（可选）")}</span><Input aria-label={t("显示名称（可选）")} value={draft.value.title} onChange={event => (title => draft.set(value => ({ ...value, title })))(event.target.value)} placeholder={t("默认使用文件或目录名")}/></label>
          <div style={{ display: 'flex', gap: 8 }}><Button type="submit" disabled={draft.saving || !draft.value.path.trim()}>{draft.saving ? t("正在检查资料…") : t("检查并添加")}</Button>{!!data.resources.length && <Button variant="ghost" disabled={draft.saving} onClick={() => { draft.reset(); setAdding(false); }}>{t.rich("取消")}</Button>}</div>
          {draft.error && <p role="alert">{draft.error.message}</p>}
        </form>}
        {mutation.data && document?.resourcePath !== mutation.data.path && <Button variant="secondary" onClick={() => showAdded()}>{t.rich("查看已添加资料")}</Button>}
        {!!data.resources.length && <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, borderBottom: '1px solid var(--border)', paddingBottom: 10 }}>
          {history.length > 0 && <Button size="sm" variant="ghost" disabled={busy} onClick={() => { const target = history.at(-1)!; setHistory(items => items.slice(0, -1)); void open(target, false); }}>{t.rich("← 返回")}</Button>}
          <span style={{ flex: 1, fontSize: 12, color: 'var(--muted-foreground)', overflowWrap: 'anywhere' }}>{document?.displayPath || t("读取本机资料")}</span>
          <Button className="reader-reload" size="sm" variant="ghost" disabled={!target || busy} onClick={() => void reload()}>{t.rich("重新读取")}</Button>
        </div>}
        {!!data.resources.length && <QueryState query={{ ...resource, loading: busy, error: reloadError ?? resource.error }} empty={t("读取本机资料")}>{document => <>
          <article aria-busy={busy}><DocumentBody content={document.content} format={document.format} resourcePath={document.resourcePath} path={document.path} open={navigate}/></article>
          {document.endLine < document.totalLines && pages < 100 && <Button size="sm" variant="secondary" disabled={busy} onClick={() => void open({ resourcePath: document.resourcePath, path: document.path, startLine: document.endLine + 1 }, false, true)}>{t.rich("继续阅读 · 已读 {p0} / {p1} 行", { p0: document.endLine, p1: document.totalLines })}</Button>}
          <div style={{ fontSize: 12, color: 'var(--muted-foreground)', marginTop: 24, paddingTop: 12, borderTop: '1px solid var(--border)' }}>{t.rich("本机原文 · 自动同步 · 版本 {p0}", { p0: document.revision.slice(0, 10) })}</div>
        </>}</QueryState>}
      </div>
    </div>
  </section>;
}
export function DocumentList({ resources, selected, open }: {
    resources: Pick<Resource, 'path' | 'title'>[];
    selected?: string;
    open: (path: string) => void;
}) {
    const t = useUi(ui);
    return <List aria-label={t("资料入口")}>{resources.map(item =>
        <ListRow key={item.path} title={item.title} selected={selected === item.path} onPress={() => open(item.path)}/>
    )}</List>;
}
// Busy indicators and host layout updates do not parse the same document again.
export const DocumentBody = memo(function DocumentBody({ content, format, resourcePath, path, open }: {
    content: string;
    format: string;
    resourcePath: string;
    path: string;
    open: (input: ReadInput) => void;
}) {
    const t = useUi(ui);
    if (!['.md', '.markdown'].includes(format))
        return <pre>{content}</pre>;
    return <Markdown remarkPlugins={[remarkGfm]} components={{
            pre: MarkdownPre,
            a: ({ href, children }) => href && (/^https?:\/\//i.test(href) || /^mailto:/i.test(href))
                ? <a href={href} target="_blank" rel="noreferrer">{children} ↗</a>
                : <a href={href || '#'} onClick={event => {
                        event.preventDefault();
                        if (href)
                            void open({ resourcePath, from: path, path: href });
                    }}>{children}</a>,
            img: ({ alt }) => <span style={{ color: 'var(--muted-foreground)' }}>〔{alt || t("原文图片")}〕</span>,
        }}>{content.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '')}</Markdown>;
});
