/** A host handoff may complete only after the incoming chat has been rendered
 * at rest, rather than while it is staged or obscured by an outgoing picture. */
export class ChatCaptureVisibility {
  private acknowledged = 0;
  rendered(capture: number | undefined, obscured: boolean) {
    if (obscured || capture === undefined || capture <= this.acknowledged) return;
    this.acknowledged = capture;
    return capture;
  }
}
