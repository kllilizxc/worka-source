import {localizeOnboarding} from '@dsh-workbench/runtime/view';
import {useLocale} from './locale';
import {useMessages} from './locale';
import {sdkMessages} from './messages';
import {useContext, type ReactNode} from 'react';
import {useNoteReadiness,useRuntime,NoteViewContext} from './internal';
import {NotePausedContext} from './note-view-context';
import {NoteGuidance} from './note-guidance';
import {WidgetLoading} from './widget-loading';
import {NoteViewModeCommit} from './frontend-lifecycle';

export interface NotePrerequisitesOptions { configurationInView?: boolean | readonly string[] }

/** Blocks children behind host prerequisites: shared access, setup guidance, and readiness errors. */
export function NotePrerequisitesGate({options = {}, children}: {options?: NotePrerequisitesOptions; children?: ReactNode}) {
  const view=useContext(NoteViewContext);
  const locale=useLocale();
  const m=useMessages(sdkMessages);
  const shared=view?.metadata.access?.kind==='shared';
  const readiness=useNoteReadiness({enabled:!shared}), runtime=useRuntime();
  if(shared)return children;
  // Setup guidance is the displayed branch too. Its own commit uses the same
  // busy-state deadline as a business view; a pending prerequisite never skips
  // that wait or causes the unresolved business module to count as committed.
  const displayed = (content: ReactNode, pending = false) => view ? <NoteViewModeCommit mode={view.mode} pending={pending} content={false}>{content}</NoteViewModeCommit> : content;
  const state=readiness.data;
  const compact=view?.mode==='compact';
  // A failed check is not evidence of missing setup. Keep compact waiting for
  // its first facts, or keep its accepted content while the host reconnects.
  // The live subscription remains mounted; expanded exposes diagnosis/retry.
  if(readiness.loading || compact && !!readiness.error && state===undefined)return displayed(<WidgetLoading/>, true);
  const error=compact?undefined:readiness.error;
  const onboarding=localizeOnboarding(state?.onboarding,locale);
  const inViewConfig = options.configurationInView;
  const unhandledMissingConfig = inViewConfig === true
    ? false
    : Array.isArray(inViewConfig)
      ? (state?.missingConfig ?? []).some(field => !inViewConfig.includes(field))
      : !!state?.missingConfig.length;
  const missing=!!state?.missingCapabilities.length || unhandledMissingConfig;
  if(error || missing)return displayed(<section style={{boxSizing:'border-box',padding:16,minHeight:'100dvh',background:'var(--background)',color:'var(--foreground)'}}>
    <strong style={{fontSize:13}}>{view?.metadata.name ?? ''}</strong>
    <NoteGuidance title={error?m.unavailable:onboarding?.title??m.setup}
      description={error?.message??(state?.missingCapabilities.length?`${onboarding?.description ?? m.needsSetup} ${m.needsPlugin}`:onboarding?.description??m.needsConfig)}
      action={{label:m.setupGuide,onPress:()=>runtime.openSetup()}}
      secondary={error?{label:m.retry,onPress:readiness.revalidate}:undefined}/>
  </section>);
  const pausePolling = Boolean(
    state?.paused
    || state?.desktopPaused
    || state?.missingCapabilities.length
    || state?.missingConfig.length
    || state?.prerequisites?.some(item => !item.optional && item.status !== 'verified')
  );
  return <NotePausedContext.Provider value={pausePolling}>{children}</NotePausedContext.Provider>;
}
