import type { AnnotationPin } from '../conversation-reference-contract';
import type { ReferenceDraft } from './reference-drafts';

/** Resolve all marks before freezing any group, so a lookup failure sends nothing. */
export async function groupReviewMarks(marks:ReferenceDraft[], destination:(mark:ReferenceDraft)=>Promise<string>) {
  const targets=await Promise.all(marks.map(destination));
  const groups=new Map<string,ReferenceDraft[]>();
  for(const [index,mark] of marks.entries()){
    const target=targets[index]!;
    const group=groups.get(target)??[];
    group.push(mark);groups.set(target,group);
  }
  return [...groups.values()];
}

/** Fixed pins leave the page while remaining in the record's history and conversation. */
export function visibleAnnotationPins(pins: readonly AnnotationPin[]): AnnotationPin[] {
  return pins.filter(pin => pin.status !== 'fixed');
}

/** Hide existing markers while the user is selecting an area or writing a new note. */
export function shouldShowAnnotationMarkers(state: { selecting: boolean; dragging: boolean; composing: boolean }): boolean {
  return !state.selecting && !state.dragging && !state.composing;
}

export function clusterMarkers<T extends { id: string; x: number; y: number; pending?: boolean; draft?: boolean; status?: AnnotationPin['status'] }>(markers: readonly T[]) {
  const groups: T[][] = [];
  for (const marker of markers) {
    const group = groups.find(items => Math.abs(items[0]!.x - marker.x) < 22 && Math.abs(items[0]!.y - marker.y) < 22);
    if (group) group.push(marker); else groups.push([marker]);
  }
  return groups.map(items => {
    const local = items.some(item => item.pending);
    const draft = !local && items.some(item => item.draft);
    const status = items.some(item => item.status === 'replied') ? 'replied' as const
      : items.some(item => item.status === 'sent') ? 'sent' as const : items[0]?.status;
    return { items, lead: items[0]!, count: items.length, local, draft, status };
  });
}
