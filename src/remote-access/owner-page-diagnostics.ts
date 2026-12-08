const stages = ['head', 'module', 'mount-requested', 'dom', 'load', 'settled', 'conversation-ready', 'error', 'rejection', 'pagehide', 'pageshow', 'hidden', 'visible', 'offline', 'online', 'freeze', 'resume', 'authorization-lost'];
export type OwnerPageReport = { page: string; stage: string; elapsedMs: number; frames: number; nodes: number; standalone: boolean; visible: boolean; navigation: string; errorName?: string; persisted?: boolean; previousPage?: string; previousStage?: string; discarded?: boolean };

/** Refuse unknown fields as well as out-of-range values: logs never receive raw
 * error messages, resource addresses, conversation data or credentials. */
export function validOwnerPageReport(value: unknown): value is OwnerPageReport {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  if (Object.keys(r).some(key => !['page', 'stage', 'elapsedMs', 'frames', 'nodes', 'standalone', 'visible', 'navigation', 'errorName', 'persisted', 'previousPage', 'previousStage', 'discarded'].includes(key))) return false;
  const integer = (key: string, max: number) => Number.isInteger(r[key]) && (r[key] as number) >= 0 && (r[key] as number) <= max;
  return typeof r.page === 'string' && /^[a-f0-9]{16}$/.test(r.page) && typeof r.stage === 'string' && stages.includes(r.stage)
    && integer('elapsedMs', 300_000) && integer('frames', 256) && integer('nodes', 100_000)
    && typeof r.standalone === 'boolean' && typeof r.visible === 'boolean'
    && typeof r.navigation === 'string' && ['navigate', 'reload', 'back_forward', 'other'].includes(r.navigation)
    && (r.errorName === undefined || typeof r.errorName === 'string' && ['Error', 'TypeError', 'RangeError', 'SyntaxError', 'ReferenceError', 'SecurityError', 'AbortError', 'other'].includes(r.errorName))
    && (r.previousPage === undefined || typeof r.previousPage === 'string' && /^[a-f0-9]{16}$/.test(r.previousPage))
    && (r.previousStage === undefined || typeof r.previousStage === 'string' && stages.includes(r.previousStage))
    && (r.discarded === undefined || typeof r.discarded === 'boolean')
    && (r.persisted === undefined || typeof r.persisted === 'boolean');
}
