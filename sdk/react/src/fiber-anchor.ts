/**
 * Internal fiber-key harvesting for annotation anchors. Note authors already
 * write `key={item.id}` on list rows; the key lives on the React fiber tree and
 * never reaches the DOM, so the framework reads it back as an anchor identity.
 *
 * This relies on React-internal properties: the `__reactFiber$…` expando on
 * host elements, `fiber.return`/`child`/`sibling` links, `fiber.key` as the
 * string form of the JSX key, and `tag === 5` for host fibers (React 19
 * behavior). When the React baseline is upgraded, this module and the injected
 * annotation helper that consumes it must be regression-tested against a real
 * fiber graph. Every access is guarded so non-React content or a changed
 * internal layout quietly yields `undefined` instead of breaking the note.
 */

type Fiber = {
  key: string | null;
  tag: number;
  stateNode?: unknown;
  return?: Fiber | null;
  child?: Fiber | null;
  sibling?: Fiber | null;
};

export interface WorkaAnchorApi {
  identify(el: Element): { key: string; element: Element } | undefined;
  findByKey(container: Element, key: string): Element | undefined;
}

const HOST_COMPONENT = 5;
const PARENT_CLIMB_LIMIT = 4;
const RETURN_CHAIN_LIMIT = 4;
const FIBER_WALK_LIMIT = 128;
const HOST_SEARCH_LIMIT = 1000;
const SCAN_LIMIT = 2000;

const isElement = (value: unknown): value is Element =>
  !!value && typeof value === "object" && (value as { nodeType?: unknown }).nodeType === 1;

/** Reads the `__reactFiber$…` expando, climbing a few parents as a fallback. */
const fiberOf = (element: Element | null): Fiber | undefined => {
  try {
    let node: (Element & Record<string, unknown>) | null = element as Element & Record<string, unknown>;
    for (let climb = 0; node && climb <= PARENT_CLIMB_LIMIT; climb += 1) {
      for (const name of Object.keys(node)) {
        if (!name.startsWith("__reactFiber$")) continue;
        const fiber = node[name];
        if (fiber && typeof fiber === "object") return fiber as Fiber;
      }
      node = (node.parentElement ?? null) as unknown as typeof node;
    }
  } catch {
    /* React internals unavailable. */
  }
  return undefined;
};

/** Depth-first from the keyed fiber to the first host fiber's DOM element. */
const hostElement = (fiber: Fiber | null | undefined): Element | undefined => {
  try {
    const stack: Fiber[] = fiber ? [fiber] : [];
    const seen = new Set<Fiber>();
    for (let budget = HOST_SEARCH_LIMIT; stack.length && budget > 0; budget -= 1) {
      const node = stack.pop()!;
      if (seen.has(node)) continue;
      seen.add(node);
      if (node.tag === HOST_COMPONENT && isElement(node.stateNode)) return node.stateNode;
      if (node.sibling) stack.push(node.sibling);
      if (node.child) stack.push(node.child);
    }
  } catch {
    /* Malformed fiber graph. */
  }
  return undefined;
};

const identify = (el: Element): { key: string; element: Element } | undefined => {
  try {
    let fiber = fiberOf(el);
    for (let depth = 0; fiber && depth < FIBER_WALK_LIMIT; depth += 1) {
      if (typeof fiber.key === "string" && fiber.key) {
        const element = hostElement(fiber);
        return element ? { key: fiber.key, element } : undefined;
      }
      fiber = fiber.return ?? undefined;
    }
  } catch {
    /* Fall through to undefined. */
  }
  return undefined;
};

const findByKey = (container: Element, key: string): Element | undefined => {
  try {
    const wanted = String(key);
    const items = container.querySelectorAll("*");
    let examined = 0;
    for (const element of Array.from(items)) {
      if (examined >= SCAN_LIMIT) break;
      examined += 1;
      let fiber = fiberOf(element);
      for (let depth = 0; fiber && depth < RETURN_CHAIN_LIMIT; depth += 1) {
        if (fiber.key === wanted) {
          const hit = hostElement(fiber);
          if (hit) return hit;
        }
        fiber = fiber.return ?? undefined;
      }
    }
  } catch {
    /* Fall through to undefined. */
  }
  return undefined;
};

/** Idempotent: repeated `mountWidget` calls share the first registration. */
export function registerWorkaAnchor(): void {
  const scope = globalThis as { __workaAnchor?: WorkaAnchorApi };
  if (scope.__workaAnchor) return;
  scope.__workaAnchor = { identify, findByKey };
}
