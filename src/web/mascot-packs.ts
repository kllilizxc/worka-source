import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { DEFAULT_MASCOT_APPEARANCE, MASCOT_BODIES, MASCOT_EYES, type MascotAppearance } from '../shared/mascot/appearance';
import type { MascotColorScheme } from '../shared/mascot/contract';
import { mascotPackWorkerUrl, packRef, type MascotPackListing } from '../shared/mascot/pack';
import { PackPainter } from '../shared/mascot/pack-painter';
export { PackPainter } from '../shared/mascot/pack-painter';
import {
  builtinResolver, mascotBubbleChrome, mascotPalette,
  type MascotChrome, type MascotDesignResolver, type ResolvedBody, type ResolvedEyes,
} from '../shared/mascot/renderer';
import { rpc } from './api';

export interface MascotChoice { id: string; label: string; description: string; pack?: string }
export interface MascotCatalog {
  /** The first installed-pack listing has not settled yet. Built-ins remain usable. */
  pending?: boolean;
  resolver: MascotDesignResolver;
  bodies: MascotChoice[];
  eyes: MascotChoice[];
}

const builtinCatalog: MascotCatalog = {
  resolver: builtinResolver,
  bodies: MASCOT_BODIES.map(({ id, label, description }) => ({ id, label, description })),
  eyes: MASCOT_EYES.map(({ id, label, description }) => ({ id, label, description })),
};

type PackRuntime = { listing: MascotPackListing; painter: PackPainter };
let listings: MascotPackListing[] = [];
const failed = new Set<string>();
const painters = new Map<string, PackPainter>();
let catalog: MascotCatalog = { ...builtinCatalog, pending: true };
let loading: Promise<void> | undefined;
const listeners = new Set<() => void>();

const painterKey = (listing: MascotPackListing) => `${listing.manifest.id}/${listing.hash}`;

function rebuild(): void {
  const live: PackRuntime[] = [];
  for (const listing of listings) {
    const key = painterKey(listing);
    if (failed.has(key)) continue;
    let painter = painters.get(key);
    if (!painter) {
      painter = new PackPainter(mascotPackWorkerUrl(listing), () => { failed.add(key); rebuild(); });
      painters.set(key, painter);
    }
    live.push({ listing, painter });
  }
  for (const [key, painter] of painters) if (!live.some(pack => painterKey(pack.listing) === key)) { painter.dispose(); painters.delete(key); }
  catalog = withPacks(builtinCatalog, live);
  for (const listener of listeners) listener();
}

/** `base` plus these packs' designs. Resolved designs are built once per catalog so their paint identity is stable. */
function withPacks(base: MascotCatalog, packs: PackRuntime[]): MascotCatalog {
  const bodies = new Map<string, ResolvedBody>(), eyes = new Map<string, ResolvedEyes>();
  for (const { listing, painter } of packs) {
    const { manifest } = listing;
    for (const body of manifest.bodies) bodies.set(packRef(manifest.id, body.id), {
      id: packRef(manifest.id, body.id), material: body.material, ambient: body.ambient, reactive: body.reactive,
      tone: scheme => body.tone[scheme], ...(body.send ? { send: body.send } : {}), paint: { kind: 'remote', painter, id: body.id },
      ...(body.bubble ? { bubble: { tone: (scheme: MascotColorScheme) => body.bubble!.tone[scheme],
        ...(body.bubble.draw ? { paint: { kind: 'pack' as const, url: mascotPackWorkerUrl(listing), id: body.id } } : {}) } } : {}),
    });
    for (const item of manifest.eyes) eyes.set(packRef(manifest.id, item.id), {
      id: packRef(manifest.id, item.id), ambient: item.ambient, paint: { kind: 'remote', painter, id: item.id },
    });
  }
  const own = (choices: MascotChoice[], ids: Map<string, unknown>) => choices.filter(choice => !ids.has(choice.id));
  return {
    // The packs given here win over installed copies of the same pack.
    resolver: { body: id => bodies.get(id) ?? base.resolver.body(id), eyes: id => eyes.get(id) ?? base.resolver.eyes(id) },
    bodies: [...own(base.bodies, bodies), ...packs.flatMap(({ listing: { manifest } }) => manifest.bodies.map(body =>
      ({ id: packRef(manifest.id, body.id), label: body.label, description: body.description, pack: manifest.name })))],
    eyes: [...own(base.eyes, eyes), ...packs.flatMap(({ listing: { manifest } }) => manifest.eyes.map(item =>
      ({ id: packRef(manifest.id, item.id), label: item.label, description: item.description, pack: manifest.name })))],
  };
}

/**
 * The installed designs plus one pack that is only being looked at (a market detail page).
 * It runs in its own sandboxed worker, which stops when the page closes; `failed` is set if it never draws.
 */
export function usePreviewCatalog(listing: MascotPackListing | undefined): { catalog: MascotCatalog; failed: boolean } {
  const installed = useMascotCatalog();
  const [painter, setPainter] = useState<{ key: string; painter: PackPainter; failed: boolean }>();
  const key = listing ? painterKey(listing) : undefined;
  useEffect(() => {
    if (!listing || !key) return;
    const next: { key: string; painter: PackPainter; failed: boolean } = { key, failed: false, painter: undefined as unknown as PackPainter };
    next.painter = new PackPainter(mascotPackWorkerUrl(listing), () => setPainter(current => current?.key === key ? { ...current, failed: true } : current));
    setPainter(next);
    return () => { next.painter.dispose(); setPainter(current => current === next ? undefined : current); };
  }, [key]);
  const ready = listing && painter && painter.key === key && !painter.failed ? painter : undefined;
  const catalog = useMemo(() => ready && listing ? withPacks(installed, [{ listing, painter: ready.painter }]) : installed, [installed, ready, listing]);
  return { catalog, failed: !!painter && painter.key === key && painter.failed };
}

/** Reads installed packs from the host. Safe to call repeatedly; a failure keeps the built-ins. */
export function refreshMascotPacks(): Promise<void> {
  loading ??= rpc('mascot.packs.list', {}).then(next => {
    if (!next.length && !listings.length) return;
    listings = next;
    rebuild();
  }).catch(() => {}).finally(() => {
    loading = undefined;
    if (catalog.pending) {
      catalog = { ...catalog, pending: false };
      for (const listener of listeners) listener();
    }
  });
  return loading;
}

export const subscribeMascotCatalog = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
/** The current catalog snapshot (what the hook renders). */
export const mascotCatalog = () => catalog;

/** Built-in and installed designs. The first subscriber loads the installed packs. */
export function useMascotCatalog(): MascotCatalog {
  useEffect(() => { if (!listings.length) void refreshMascotPacks(); }, []);
  return useSyncExternalStore(subscribeMascotCatalog, mascotCatalog, () => builtinCatalog);
}

/** The palette the native composer needs for a choice; a missing pack shows the default body. */
export function mascotChrome(appearance: MascotAppearance, colorScheme: MascotColorScheme, resolver: MascotDesignResolver): MascotChrome {
  const body = resolver.body(appearance.bodyId) ?? builtinResolver.body(DEFAULT_MASCOT_APPEARANCE.bodyId)!;
  const bubble = mascotBubbleChrome(body, colorScheme);
  return { colorScheme, palette: mascotPalette(body, colorScheme), ...(bubble ? { bubble } : {}) };
}
