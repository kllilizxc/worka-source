import { defineNoteView } from '@realiz3r/worka-react';

export default defineNoteView({
  recordKind: 'weeks',
  compact: () => import('./compact'),
  expanded: () => import('./expanded'),
});
