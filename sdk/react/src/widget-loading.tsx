import {useContext} from 'react';
import {useMessages} from './locale';
import {sdkMessages} from './messages';
import {NoteIcon} from './note-icon';
import {NoteViewContext} from './note-view-context';

import { WIDGET_LOADING_STYLES } from "./widget-loading-styles";

function SyncGlyph() {
  return (
    <svg className="worka-widget-loading-sync" width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <circle cx="12" cy="12" r="8.5" stroke="currentColor" strokeOpacity="0.2" strokeWidth="2.1" />
      <path d="M12 3.5a8.5 8.5 0 0 1 8.21 6.3" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" />
    </svg>
  );
}

export function WidgetLoading({inline = false}: {inline?: boolean} = {}) {
  const m = useMessages(sdkMessages);
  const view = useContext(NoteViewContext);
  const compact = view?.mode === 'compact';
  return <>
    <style>{WIDGET_LOADING_STYLES}</style>
    <div className="worka-widget-loading" data-mode={view?.mode} data-inline={inline || undefined} role="status" aria-busy="true" aria-label={inline ? m.loading : m.loadingNote}>
      {inline ? (
        <span className="worka-widget-loading-badge is-inline" aria-hidden="true"><SyncGlyph /></span>
      ) : (
        <div className="worka-widget-loading-heading" aria-hidden="true">
          {compact
            ? <><div className="worka-widget-loading-title">{view.metadata.icon && <NoteIcon icon={view.metadata.icon} size={18}/>}<strong title={view.metadata.name}>{view.metadata.name}</strong></div><span className="worka-widget-loading-badge"><SyncGlyph /></span></>
            : <span className="worka-widget-loading-badge"><SyncGlyph /></span>}
        </div>
      )}
    </div>
  </>;
}
