import { Button } from '@realiz3r/worka-ui/components/ui/button';
import type { NoteSummary } from './api';
import { CandidatePreviewImage } from './CandidatePreviewImage';
import { useHostLocale } from './locales';
import { ui } from './ui-copy';

/** An unfinished note has only inert candidate pixels; conversation activity is separate. */
export function NoteAuthoringPreview({ note, mode, onViewConversation }: {
  note: NoteSummary;
  mode: 'compact' | 'expanded';
  onViewConversation: (source: HTMLElement) => void;
}) {
  useHostLocale();
  return <div className={'note-authoring-stage is-' + mode}>
    {note.candidatePreview && <div className="note-authoring-image" aria-hidden="true">
      <CandidatePreviewImage source={note.candidatePreview} alt="" />
    </div>}
    <div className="note-authoring-status">
      <span>{ui('尚未完成')}</span>
      <Button size="sm" variant="secondary" onClick={event => { event.stopPropagation(); onViewConversation(event.currentTarget); }}>{ui('打开对话')}</Button>
    </div>
  </div>;
}
