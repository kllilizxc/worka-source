import React from 'react';
import { EmptyState } from './kit';

/** Business-specific copy with a consistent, actionable empty/error presentation. Same as `EmptyState` aligned to the content start. */
export function NoteGuidance({title, description, action, secondary, children}: {
  title: string;
  description: string;
  action?: {label:string; onPress:()=>void | Promise<unknown>};
  secondary?: {label:string; onPress:()=>void | Promise<unknown>};
  children?: React.ReactNode;
}) {
  // A centred container sets --note-guidance-justify: center so the actions line up with the centred text.
  return <EmptyState className="worka-note-guidance" title={title} description={description} action={action} secondary={secondary}>{children}</EmptyState>;
}
