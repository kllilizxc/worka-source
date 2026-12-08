type Point = { node: Node; offset: number };

/** Map the input model's detect coordinates (chips count as one and block
 * boundaries as a newline) back to the mounted editor's DOM selection. */
export function selectBufferedRange(root: HTMLElement, start: number, end: number) {
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start) return false;
  const points: Point[] = [{ node: root, offset: 0 }];
  const boundary = (node: Node, offset: number) => { points[points.length - 1] = { node, offset }; };
  const walk = (node: Node) => {
    if (node.nodeType === 3) {
      boundary(node, 0);
      for (let index = 1; index <= (node.textContent?.length ?? 0); index++) points.push({ node, offset: index });
      return;
    }
    if (node.nodeType !== 1) return;
    const element = node as HTMLElement;
    if (element !== root && element.getAttribute('contenteditable') === 'false') {
      const parent = element.parentNode!; const index = Array.prototype.indexOf.call(parent.childNodes, element);
      boundary(parent, index); points.push({ node: parent, offset: index + 1 }); return;
    }
    if (element.tagName === 'BR') {
      // Lexical uses a lone BR for an empty paragraph, not a text character.
      if (element.parentElement?.childNodes.length === 1) return;
      const parent = element.parentNode!; const index = Array.prototype.indexOf.call(parent.childNodes, element);
      boundary(parent, index); points.push({ node: parent, offset: index + 1 }); return;
    }
    const children = [...element.childNodes];
    children.forEach((child, index) => {
      if (element === root && index > 0) points.push({ node: root, offset: index });
      walk(child);
    });
  };
  walk(root);
  const from = points[start], to = points[end], selection = root.ownerDocument.getSelection();
  if (!from || !to || !selection) return false;
  const range = root.ownerDocument.createRange();
  try {
    range.setStart(from.node, from.offset); range.setEnd(to.node, to.offset); selection.removeAllRanges(); selection.addRange(range);
    // Tell the editor model about the programmatic browser selection before a
    // later conversation switch captures its insertion point.
    const EventClass = root.ownerDocument.defaultView?.Event;
    if (EventClass) root.ownerDocument.dispatchEvent(new EventClass('selectionchange'));
    return true;
  }
  catch { return false; }
}
