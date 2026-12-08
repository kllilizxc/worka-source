import type { NoteId, SkillConnectionSummary } from "./api";
import type { CanvasNoteBox } from "./canvas-geometry";

/** Connection curves between card boxes. Pure, so the DOM overlay and the
 * canvas presenter draw the same lines. */
export type NoteBox = CanvasNoteBox;

export function connectionEdgePath(from: NoteBox, to: NoteBox, lane = 0) {
  const curve = connectionCurve(from, to, lane);
  return `M ${curve.start.x} ${curve.start.y} C ${curve.control1.x} ${curve.control1.y}, ${curve.control2.x} ${curve.control2.y}, ${curve.end.x} ${curve.end.y}`;
}

type Point = { x: number; y: number };
export type CubicCurve = { start: Point; control1: Point; control2: Point; end: Point };

export function connectionCurve(from: NoteBox, to: NoteBox, lane = 0): CubicCurve {
  const fromCenter = { x: from.x + from.width / 2, y: from.y + from.height / 2 };
  const toCenter = { x: to.x + to.width / 2, y: to.y + to.height / 2 };
  const dx = toCenter.x - fromCenter.x;
  const dy = toCenter.y - fromCenter.y;

  if (Math.abs(dx) < 1 && Math.abs(dy) < 1) {
    const start = { x: from.x + from.width, y: from.y + from.height * 0.34 };
    const end = { x: from.x + from.width, y: from.y + from.height * 0.66 };
    const bend = Math.max(48, from.width * 0.28);
    return {
      start,
      control1: { x: start.x + bend, y: start.y - bend },
      control2: { x: end.x + bend, y: end.y + bend },
      end,
    };
  }

  if (Math.abs(dx) >= Math.abs(dy)) {
    const direction = dx >= 0 ? 1 : -1;
    // Closely placed cards leave no room for a readable label between them.
    // Route opposite directions around opposite outer edges in that case.
    const gap = Math.abs(dx) - (from.width + to.width) / 2;
    if (lane && gap < 100) {
      const side = direction;
      const start = { x: fromCenter.x, y: fromCenter.y + side * from.height / 2 };
      const end = { x: toCenter.x, y: toCenter.y + side * to.height / 2 };
      const outer = side > 0 ? Math.max(start.y,end.y)+80 : Math.min(start.y,end.y)-80;
      return { start, end, control1:{x:start.x,y:outer}, control2:{x:end.x,y:outer} };
    }
    const start = { x: fromCenter.x + direction * from.width / 2, y: fromCenter.y + direction * lane };
    const end = { x: toCenter.x - direction * to.width / 2, y: toCenter.y + direction * lane };
    const bend = Math.max(34, Math.abs(end.x - start.x) * 0.34);
    return {
      start,
      control1: { x: start.x + direction * bend, y: start.y },
      control2: { x: end.x - direction * bend, y: end.y },
      end,
    };
  }

  const direction = dy >= 0 ? 1 : -1;
  const gap = Math.abs(dy) - (from.height + to.height) / 2;
  if (lane && gap < 100) {
    const start = { x: fromCenter.x - direction * from.width / 2, y: fromCenter.y };
    const end = { x: toCenter.x - direction * to.width / 2, y: toCenter.y };
    const outer = direction > 0 ? Math.min(start.x,end.x)-80 : Math.max(start.x,end.x)+80;
    return { start, end, control1:{x:outer,y:start.y}, control2:{x:outer,y:end.y} };
  }
  const start = { x: fromCenter.x - direction * lane, y: fromCenter.y + direction * from.height / 2 };
  const end = { x: toCenter.x - direction * lane, y: toCenter.y - direction * to.height / 2 };
  const bend = Math.max(34, Math.abs(end.y - start.y) * 0.34);
  return {
    start,
    control1: { x: start.x, y: start.y + direction * bend },
    control2: { x: end.x, y: end.y - direction * bend },
    end,
  };
}

function connectionPathPoint(from: NoteBox, to: NoteBox, t: number, lane = 0): Point {
  const curve = connectionCurve(from, to, lane);
  const a = (1 - t) ** 3, b = 3 * (1 - t) ** 2 * t, c = 3 * (1 - t) * t ** 2, d = t ** 3;
  return {
    x: a * curve.start.x + b * curve.control1.x + c * curve.control2.x + d * curve.end.x,
    y: a * curve.start.y + b * curve.control1.y + c * curve.control2.y + d * curve.end.y,
  };
}

/** The point at t=.5 on the rendered cubic curve, used for the relation marker. */
export function connectionPathMidpoint(from: NoteBox, to: NoteBox, lane = 0): Point {
  return connectionPathPoint(from, to, 0.5, lane);
}

export type ConnectionFlowInput = {
  nodeIds: readonly string[];
  status?: SkillConnectionSummary['status'];
  subscribedNodeIds?: readonly string[];
  activeSourceNodeIds?: readonly string[];
  activeTargetNodeIds?: readonly string[];
  activeFlow?: boolean;
};

export interface ConnectionSegment {
  fromId: string;
  toId: string;
  from: NoteBox;
  to: NoteBox;
  flowing: boolean;
  arrowStart: boolean;
  arrowEnd: boolean;
}

/** Resolve per-segment direction, arrowheads and active flow from subscriptions and live event provenance. */
export function connectionChainSegments(
  relation: ConnectionFlowInput,
  geometry: ReadonlyMap<string, NoteBox>,
  options?: { hideIdleSegments?: boolean },
): ConnectionSegment[] {
  const presentIds = relation.nodeIds.filter(id => geometry.has(id));
  if (presentIds.length < 2) return [];
  const k = presentIds.length;
  const presentSet = new Set(presentIds);
  const subscribed = relation.subscribedNodeIds !== undefined
    ? new Set(relation.subscribedNodeIds.filter(id => presentSet.has(id)))
    : undefined;
  const subscribedIndices = subscribed ? presentIds.flatMap((id, idx) => subscribed.has(id) ? [idx] : []) : [];
  const distToSubscribed = (idx: number) => subscribedIndices.reduce((best, s) => Math.min(best, Math.abs(idx - s)), Infinity);

  const restingSegment = (i: number): { reversed: boolean; arrowStart: boolean; arrowEnd: boolean } => {
    if (subscribed === undefined) return { reversed: false, arrowStart: false, arrowEnd: i === k - 2 };
    if (subscribedIndices.length === 0) return { reversed: false, arrowStart: false, arrowEnd: false };
    const dA = distToSubscribed(i);
    const dB = distToSubscribed(i + 1);
    if (dA < dB) {
      return { reversed: false, arrowStart: false, arrowEnd: i + 1 === k - 1 || distToSubscribed(i + 1) >= distToSubscribed(i + 2) };
    }
    if (dB < dA) {
      return { reversed: true, arrowStart: false, arrowEnd: i === 0 || distToSubscribed(i) >= distToSubscribed(i - 1) };
    }
    return { reversed: false, arrowStart: i === 0, arrowEnd: i + 1 === k - 1 };
  };

  const makeSegment = (i: number, reversed: boolean, flowing: boolean, arrowStart: boolean, arrowEnd: boolean): ConnectionSegment => {
    const fromId = presentIds[reversed ? i + 1 : i]!;
    const toId = presentIds[reversed ? i : i + 1]!;
    return { fromId, toId, from: geometry.get(fromId)!, to: geometry.get(toId)!, flowing, arrowStart, arrowEnd };
  };

  const isFlowingRun = relation.status === 'running' && relation.activeFlow !== false;
  const activeSources = new Set((relation.activeSourceNodeIds ?? []).filter(id => presentSet.has(id)));
  const activeTargets = new Set((relation.activeTargetNodeIds ?? []).filter(id => presentSet.has(id)));

  let segments: ConnectionSegment[];
  if (isFlowingRun && (activeSources.size > 0 || activeTargets.size > 0)) {
    const forward = Array.from({ length: k - 1 }, () => false);
    const reverse = Array.from({ length: k - 1 }, () => false);
    let paired = false;
    if (activeSources.size > 0 && activeTargets.size > 0) {
      for (let s = 0; s < k; s++) {
        if (!activeSources.has(presentIds[s]!)) continue;
        for (let t = 0; t < k; t++) {
          if (s === t || !activeTargets.has(presentIds[t]!)) continue;
          paired = true;
          if (s < t) { for (let j = s; j < t; j++) forward[j] = true; }
          else { for (let j = t; j < s; j++) reverse[j] = true; }
        }
      }
    }
    if (!paired && activeSources.size > 0) {
      for (let s = 0; s < k; s++) {
        if (!activeSources.has(presentIds[s]!)) continue;
        for (let cur = s; cur + 1 < k; cur++) {
          const nextId = presentIds[cur + 1]!;
          if (activeSources.has(nextId)) { if (cur === s) forward[cur] = true; break; }
          forward[cur] = true;
          if (subscribed?.has(nextId)) break;
        }
        for (let cur = s; cur - 1 >= 0; cur--) {
          const nextId = presentIds[cur - 1]!;
          if (activeSources.has(nextId)) { if (cur === s) reverse[cur - 1] = true; break; }
          reverse[cur - 1] = true;
          if (subscribed?.has(nextId)) break;
        }
      }
    } else if (!paired && activeTargets.size > 0) {
      for (let t = 0; t < k; t++) {
        if (!activeTargets.has(presentIds[t]!)) continue;
        if (t - 1 >= 0 && !activeTargets.has(presentIds[t - 1]!)) forward[t - 1] = true;
        if (t + 1 < k && !activeTargets.has(presentIds[t + 1]!)) reverse[t] = true;
      }
    }
    segments = Array.from({ length: k - 1 }, (_, i) => {
      if (forward[i] && reverse[i]) return makeSegment(i, false, true, true, true);
      if (forward[i]) {
        const continues = i + 1 < k - 1 && forward[i + 1] && !reverse[i + 1];
        return makeSegment(i, false, true, false, !continues);
      }
      if (reverse[i]) {
        const continues = i - 1 >= 0 && reverse[i - 1] && !forward[i - 1];
        return makeSegment(i, true, true, false, !continues);
      }
      const rest = restingSegment(i);
      return makeSegment(i, rest.reversed, false, rest.arrowStart, rest.arrowEnd);
    });
  } else {
    segments = Array.from({ length: k - 1 }, (_, i) => {
      const rest = restingSegment(i);
      return makeSegment(i, rest.reversed, isFlowingRun, rest.arrowStart, rest.arrowEnd);
    });
  }

  if (options?.hideIdleSegments && segments.some(segment => segment.flowing)) {
    return segments.filter(segment => segment.flowing);
  }
  return segments;
}

function selectMarkerPoint(pairs: ReadonlyArray<readonly [NoteBox, NoteBox]>, allBoxes: readonly NoteBox[], width: number): Point {
  const half = width / 2;
  const blocked = (point: Point) => allBoxes.some(box =>
    point.x + half > box.x - 12 && point.x - half < box.x + box.width + 12
    && point.y + 11 > box.y - 12 && point.y - 11 < box.y + box.height + 12);
  for (const [from, to] of pairs) for (const t of [0.5, 0.35, 0.65]) {
    const point = connectionPathPoint(from, to, t);
    if (!blocked(point)) return point;
  }
  return pairs.length ? connectionPathMidpoint(...pairs[0]!) : { x: 0, y: 0 };
}

function sortPairsBySpan(pairs: ReadonlyArray<readonly [NoteBox, NoteBox]>) {
  const center = (box: NoteBox) => ({ x: box.x + box.width / 2, y: box.y + box.height / 2 });
  const distance = ([from, to]: readonly [NoteBox, NoteBox]) => (center(to).x - center(from).x) ** 2 + (center(to).y - center(from).y) ** 2;
  return [...pairs].sort((a, b) => distance(b) - distance(a));
}

/** Place the relation label on an active flowing segment when possible, keeping outside card bounds. */
export function connectionSegmentsMarker(segments: readonly Pick<ConnectionSegment, 'from' | 'to' | 'flowing'>[], allBoxes: readonly NoteBox[], width: number): Point {
  const active = sortPairsBySpan(segments.filter(segment => segment.flowing).map(segment => [segment.from, segment.to] as const));
  const rest = sortPairsBySpan(segments.filter(segment => !segment.flowing).map(segment => [segment.from, segment.to] as const));
  return selectMarkerPoint([...active, ...rest], allBoxes, width);
}

export function visibleConnectionRelations(relations: readonly SkillConnectionSummary[], focusNoteId: NoteId | null, showAll: boolean) {
  return relations.filter(relation => (relation.status === 'running' && relation.activeFlow !== false) || relation.status === 'needs-input' || relation.status === 'failed' || showAll || !!focusNoteId && relation.nodeIds.includes(focusNoteId));
}
