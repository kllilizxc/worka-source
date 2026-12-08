import { LoaderCircle } from "lucide-react";
import { Button } from '@realiz3r/worka-ui/components/ui/button';
import { createContext, memo, useContext, type ReactNode } from 'react';
import { AlertCircle } from 'lucide-react';
import type { ResourceState } from './resource-client';
import type { WorkspaceSection } from './use-workbench-resources';
import { FeedbackNotice } from './FeedbackNotice';
import { useHostLocale } from './locales';
import { ui } from './ui-copy';
import { errorMessage } from './view-model';

export const WorkspaceSectionsContext = createContext<{
  sections: Readonly<Partial<Record<WorkspaceSection, ResourceState<unknown>>>>;
  retrySection: (section: WorkspaceSection) => Promise<void>;
} | null>(null);
const pending: ResourceState<unknown> = { loading: true, stale: true };

/** Outside a desktop provider, standalone panels retain their existing contract. */
export function useWorkspaceSection(section: WorkspaceSection) {
  const context = useContext(WorkspaceSectionsContext);
  return context ? context.sections[section] ?? pending : undefined;
}
function sectionLabel(section: WorkspaceSection) {
  if (section === 'schedules') return ui('计划');
  if (section === 'triggers') return ui('自动运行');
  if (section === 'runs') return ui('运行');
  if (section === 'notifications') return ui('通知');
  if (section === 'skillConnections') return ui('连线');
  return ui('桌面');
}

export const WorkspaceSectionNotice = memo(function WorkspaceSectionNotice({ section, floating = false }: { section: WorkspaceSection; floating?: boolean }) {
  useHostLocale();
  const context = useContext(WorkspaceSectionsContext);
  const state = useWorkspaceSection(section);
  if (!state || (state.value !== undefined && !state.error) || (floating && !state.error)) return null;
  const label = sectionLabel(section);
  const message = state.error ? ui('{p0}读取失败：{p1}', { p0: label, p1: errorMessage(state.error) })
    : ui('正在读取{p0}…', { p0: label });
  const retry = () => { void context?.retrySection(section); };
  if (floating) return <FeedbackNotice tone={state.error ? 'warning' : 'info'} message={message}
    action={state.error && !state.loading ? { label: ui('重试'), onPress: retry } : undefined} />;
  return <div className={`panel-status workspace-section-status${state.error ? ' is-error' : ''}`} role={state.error ? 'alert' : 'status'}>
    {state.error ? <AlertCircle size={13} /> : <LoaderCircle size={16} className="animate-spin" />}
    <span>{message}{Boolean(state.error) && state.value !== undefined && <> {ui('显示上次读取的内容')}</>}</span>
    {Boolean(state.error) && <Button size="sm" variant="ghost" disabled={state.loading} aria-label={ui('重试{p0}', { p0: label })} onClick={retry}>{ui('重试')}</Button>}
  </div>;
});

/** Never render a successful-empty state until this section has a real value. */
export function WorkspaceSectionBoundary({ section, children }: { section: WorkspaceSection; children: ReactNode }) {
  const state = useWorkspaceSection(section);
  return <><WorkspaceSectionNotice section={section} />{(!state || state.value !== undefined) && children}</>;
}
