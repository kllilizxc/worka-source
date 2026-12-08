export type NotificationStackPose = { x: number; y: number; scale: number; rotation: number; opacity: number };

export const NOTIFICATION_STACK_GAP = 12;

/** Newest-first geometry, anchored at each card's bottom centre. */
export function notificationStackCompact(index: number): NotificationStackPose {
  const depth = Math.min(index, 3);
  return {
    x: -[0, 5, 13, 18][depth]!, y: -[0, 28, 57, 80][depth]!,
    scale: [1, .94, .87, .82][depth]!, rotation: -[0, 1.2, 2.8, 3.6][depth]!,
    opacity: index < 3 ? 1 : 0,
  };
}

/** Offset is the accumulated height and gap of cards newer than this one. */
export function notificationStackSpread(offset: number): NotificationStackPose {
  return { x: 0, y: -offset, scale: 1, rotation: 0, opacity: 1 };
}
