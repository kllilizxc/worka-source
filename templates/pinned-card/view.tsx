import { defineNoteView } from '@realiz3r/worka-react';

export default defineNoteView({
  prerequisites: false,
  compact: () => import('./compact'),
  expanded: () => import('./expanded'),
});
