import type { MarketEntry } from './market/catalog';
import { listSkills, type DiscoveredSkill } from './skills-library';

/** Something not yet on the desk that an agent can add, with the exact call that adds it. */
export interface LibraryCandidate {
  kind: 'template' | 'market';
  id: string;
  title: string;
  purpose?: string;
  /** Where it comes from: a template's source, or the market entry's author and kind. */
  origin: string;
  add: { method: 'skill.instantiate' | 'note.importPreview' | 'desktop.import' | 'mascot.packs.installFromMarket'; input: Record<string, string> };
}

const LIMIT = 8;
const short = (value: string | undefined, max: number) => value && value.length > max ? `${value.slice(0, max - 1)}…` : value;

/** Every term must appear somewhere in the entry's text; matching ignores case. */
export function matchesTerms(query: string, ...fields: (string | undefined)[]): boolean {
  const terms = query.toLocaleLowerCase().split(/\s+/).filter(Boolean);
  const haystack = fields.filter(Boolean).join('\n').toLocaleLowerCase();
  return terms.length > 0 && terms.every(term => haystack.includes(term));
}

export function templateCandidates(skills: readonly DiscoveredSkill[], desktopId: string): LibraryCandidate[] {
  // Templates and instantiable plugins become new notes; a note's own skill is already on the desk.
  return skills.filter(skill => skill.instantiable && skill.source !== 'note').slice(0, LIMIT).map(skill => ({
    kind: 'template', id: skill.skillId, title: short(skill.title, 160)!,
    ...(skill.description || skill.scenarios ? { purpose: short(skill.description ?? skill.scenarios, 320) } : {}),
    origin: skill.source,
    add: { method: 'skill.instantiate', input: { skillId: skill.skillId, desktopId } },
  }));
}

export function marketCandidates(entries: readonly MarketEntry[], query: string): LibraryCandidate[] {
  return entries.filter(entry => matchesTerms(query, entry.name, entry.description, entry.author, ...entry.tags,
    ...Object.values(entry.locales ?? {}).flatMap(locale => [locale.name, locale.description])))
    .slice(0, LIMIT).map((entry): LibraryCandidate => ({
      kind: 'market', id: entry.id, title: short(entry.name, 160)!, purpose: short(entry.description, 320),
      origin: `${entry.kind === 'desktop' ? '桌面' : entry.kind === 'mascot' ? '形象' : '便笺'} · ${entry.author}`,
      add: entry.kind === 'desktop' ? { method: 'desktop.import', input: { url: entry.repository, path: entry.path } }
        : entry.kind === 'mascot' ? { method: 'mascot.packs.installFromMarket', input: { source: entry.repository, path: entry.path } }
          : { method: 'note.importPreview', input: { source: entry.repository, path: entry.path } },
    }));
}

/**
 * Templates and market entries matching a query. A market that is not cached yet
 * (or cannot be read) only drops its part; the templates still return.
 */
export async function libraryCandidates(service: Parameters<typeof listSkills>[0] & { market?: { cachedEntries(): Promise<MarketEntry[] | undefined> } },
  desktopId: string, query: string): Promise<{ candidates: LibraryCandidate[]; marketUnavailable: boolean }> {
  const [skills, entries] = await Promise.all([
    listSkills(service, desktopId, query).catch(() => [] as DiscoveredSkill[]),
    // The cached catalog only: an agent's search never waits on the network.
    service.market?.cachedEntries().catch(() => undefined),
  ]);
  return {
    candidates: [...templateCandidates(skills, desktopId), ...(entries ? marketCandidates(entries, query) : [])],
    marketUnavailable: !entries,
  };
}
