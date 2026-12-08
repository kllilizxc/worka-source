import { useHostLocale } from './locales';
import { ui } from './ui-copy';
import { memo, useEffect, useMemo, useState, type RefObject } from "react";
import type { NoteId, SkillConnectionSummary } from "./api";
import { connectionChainSegments, connectionEdgePath, connectionSegmentsMarker, visibleConnectionRelations, type NoteBox } from "./connection-geometry";
export { connectionChainSegments, connectionEdgePath, connectionPathMidpoint, connectionSegmentsMarker, visibleConnectionRelations } from "./connection-geometry";
import {
  readCanvasGeometry,
  subscribeCanvasGeometry,
  type CanvasRect,
} from "./canvas-geometry";

export type ConnectionRect = CanvasRect;
export type { NoteBox };

type ConnectionOverlayProps = {
  skillConnections: SkillConnectionSummary[];
  focusNoteId: NoteId | null;
  showAll?: boolean;
  selectedConnectionId?: string | null;
  worldRef: RefObject<HTMLDivElement | null>;
  onSelectConnection: (relation: SkillConnectionSummary) => void;
};

function sameBoxes(a: Map<string, NoteBox>, b: Map<string, NoteBox>) {
  if (a.size !== b.size) return false;
  for (const [id, box] of a) {
    const other = b.get(id);
    if (!other || other.x !== box.x || other.y !== box.y || other.width !== box.width || other.height !== box.height) return false;
  }
  return true;
}

/** A relation's label pill: text and estimated width, as every board shows it. */
export function connectionMarkerLabel(relation: SkillConnectionSummary) {
  const attention = relation.status === 'needs-input';
  const label = attention ? ui("注意") : relation.status === 'failed' ? ui("出错") : relation.name.length > 12 ? `${relation.name.slice(0, 12)}…` : relation.name;
  const width = Math.max(28, [...label].reduce((sum, char) => sum + (/^[\x00-\x7f]$/.test(char) ? 7 : 12), 16));
  const actionLabel = ui("打开连线");
  return { attention, label, width, actionLabel };
}

export const ConnectionOverlay = memo(function ConnectionOverlay({ skillConnections, focusNoteId, showAll = false, selectedConnectionId, worldRef, onSelectConnection }: ConnectionOverlayProps) {
  useHostLocale();
  const skillRelations = useMemo(() => visibleConnectionRelations(skillConnections, focusNoteId, showAll), [skillConnections, focusNoteId, showAll]);

  const [geometry, setGeometry] = useState<Map<string, NoteBox>>(() => new Map());
  const [canvasSize, setCanvasSize] = useState({ width: 2400, height: 1600 });

  useEffect(() => {
    const world = worldRef.current;
    if (!world || !skillRelations.length) {
      setGeometry((current) => current.size ? new Map() : current);
      return;
    }
    let previousBoxes: Map<string, NoteBox> | undefined;
    const apply = (snapshot: ReturnType<typeof readCanvasGeometry>) => {
      if (!snapshot || snapshot.boxes === previousBoxes) return;
      previousBoxes = snapshot.boxes;
      const next = snapshot.boxes;
      setGeometry((current) => sameBoxes(current, next) ? current : next);

      let width = Math.max(2400, world.clientWidth || 0);
      let height = Math.max(1600, world.clientHeight || 0);
      for (const box of next.values()) {
        width = Math.max(width, box.x + box.width + 160);
        height = Math.max(height, box.y + box.height + 160);
      }
      setCanvasSize((current) => current.width === width && current.height === height ? current : { width, height });
    };
    const unsubscribe = subscribeCanvasGeometry(world, apply);
    apply(readCanvasGeometry(world));
    return unsubscribe;
  }, [skillRelations, worldRef]);

  if (!skillRelations.length) return null;

  const visibleSkillRelations = skillRelations.filter(relation => relation.nodeIds.filter(id => geometry.has(id)).length >= 2);
  if (!visibleSkillRelations.length) return null;

  return (
    <svg
      className="connection-overlay"
      width={canvasSize.width}
      height={canvasSize.height}
      viewBox={`0 0 ${canvasSize.width} ${canvasSize.height}`}
      preserveAspectRatio="none"
      aria-label={ui("连线")}
      style={{ width: `${canvasSize.width}px`, height: `${canvasSize.height}px` }}
    >
      <defs>
        {(["", "-hover", "-failed"] as const).map(variant => <marker key={variant} id={`connection-arrow${variant}`} className={`connection-arrow${variant ? ` is${variant}` : ""}`}
          viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M 0 1.5 L 9 5 L 0 8.5 L 2.5 5 Z" /></marker>)}
      </defs>
      {visibleSkillRelations.map(relation => {
        const selected = selectedConnectionId === relation.id;
        const segments = connectionChainSegments(relation, geometry, {
          hideIdleSegments: relation.status === 'running' && !showAll && !focusNoteId && !selected,
        });
        if (!segments.length) return null;
        const { attention, label, width, actionLabel } = connectionMarkerLabel(relation);
        const marker = connectionSegmentsMarker(segments, [...geometry.values()], width);
        const hint = `${relation.name}；${attention || relation.status === 'failed' ? label : relation.latestTitle ?? (relation.enabled ? ui("已启用") : ui("未启用"))}`;
        const choose = (event: { preventDefault(): void; stopPropagation(): void }) => { event.preventDefault(); event.stopPropagation(); onSelectConnection(relation); };
        return <g key={`skill:${relation.id}`} className="connection-group">
          {segments.map((segment, index) => {
            const path = connectionEdgePath(segment.from, segment.to);
            const arrow = selected || segment.flowing ? 'url(#connection-arrow-hover)' : relation.status === 'failed' ? 'url(#connection-arrow-failed)' : 'url(#connection-arrow)';
            return <g key={`${segment.fromId}->${segment.toId}:${index}`}>
              {segment.flowing && <path className="connection-running-rail" d={path} aria-hidden="true" />}
              <path className={`connection-line ${relation.enabled ? 'is-enabled' : 'is-disabled'}${segment.flowing ? ' is-running' : ''}${relation.status === 'failed' ? ' is-failed' : ''}${relation.status === 'needs-input' ? ' is-needs-input' : ''}${selected ? ' is-selected' : ''}`} d={path}
                markerStart={segment.arrowStart ? arrow : undefined}
                markerEnd={segment.arrowEnd ? arrow : undefined} aria-hidden="true" />
              <path className="connection-hit-area" d={path} aria-hidden="true" onPointerDown={event => event.stopPropagation()} onClick={choose} />
            </g>;
          })}
          <g className={`connection-marker${relation.status === 'failed' ? ' is-failed' : ''}${attention ? ' is-needs-input' : ''}`} role="button" tabIndex={0} aria-label={`${actionLabel}：${hint}`}
            transform={`translate(${marker.x} ${marker.y})`} onPointerDown={event => event.stopPropagation()} onClick={choose}
            onKeyDown={event => { if (event.key === 'Enter' || event.key === ' ') choose(event); }}>
            <title>{hint}</title><rect className="connection-marker-dot" x={-width / 2} y={-11} width={width} height={22} rx={11} />
            <text className="connection-marker-text" y="0.5">{label}</text>
          </g>
        </g>;
      })}
    </svg>
  );
});
