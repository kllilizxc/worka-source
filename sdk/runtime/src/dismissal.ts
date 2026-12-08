export type BackdropPointer = { pointerId: number; clientX: number; clientY: number; button: number; isPrimary: boolean };

/** Dismiss only a press and release on the scrim, never a drag out of content. */
export class BackdropGesture {
  private pressed?: { id: number; x: number; y: number; moved: boolean };
  start(event: BackdropPointer, outside: boolean, blocked = false) {
    this.pressed = outside && !blocked && event.button === 0 && event.isPrimary
      ? { id: event.pointerId, x: event.clientX, y: event.clientY, moved: false } : undefined;
  }
  move(event: Pick<BackdropPointer, 'pointerId' | 'clientX' | 'clientY'>) {
    if (this.pressed?.id === event.pointerId && Math.hypot(event.clientX - this.pressed.x, event.clientY - this.pressed.y) > 6) this.pressed.moved = true;
  }
  finish(event: BackdropPointer, outside: boolean, blocked = false) {
    this.move(event);
    const pressed = this.pressed;
    this.cancel();
    return Boolean(pressed && pressed.id === event.pointerId && !pressed.moved && outside && !blocked && event.button === 0 && event.isPrimary);
  }
  cancel() { this.pressed = undefined; }
}

/** Native dialog backdrop events target the dialog, including its padding. */
export function outsideDialog(point: { clientX: number; clientY: number }, rect: { left: number; right: number; top: number; bottom: number }) {
  return point.clientX < rect.left || point.clientX > rect.right || point.clientY < rect.top || point.clientY > rect.bottom;
}
