/**
 * Preview project contract (version 3).
 *
 * A project describes WHAT to run; Worka owns workspaces, acceptance and status.
 * Native plans use Worka's ports/processes; opt-in Compose plans delegate
 * ports, processes and networks to Docker Compose. The module (`preview.config.mjs`)
 * default-exports a {@link PreviewProject}. Worka evaluates it in a child
 * process, so project code never runs inside the host.
 *
 * Strings in native `plan()` output may reference framework-assigned ports with
 * `{{port:NAME}}` and service URLs with `{{url:SERVICE}}`
 * (`http://127.0.0.1:<port>`). Every referenced port name is allocated.
 */

export interface PreviewRepoRole {
  /** Required roles must be supplied by the candidate (`repos.<role>`). */
  readonly required?: boolean
  readonly description?: string
}

export interface PreviewProjectContext {
  readonly key: string
  readonly title?: string
  /** Materialized, Worka-owned worktrees at the candidate's exact commits. */
  readonly repos: Readonly<Record<string, { readonly dir: string; readonly commit: string; readonly repo: string }>>
  /** Candidate-specific options delivered with the candidate (e.g. surfaces subset). */
  readonly options: Readonly<Record<string, unknown>>
  /** Machine-local configuration from `local.json` next to the project module (never committed). */
  readonly local: Readonly<Record<string, unknown>>
  /** Per-candidate directory for logs, caches and build output. */
  readonly runtimeDir: string
  /** Hash of the adapter, declared helper/configuration files and framework compiler. */
  readonly projectFingerprint?: string
  /** Resolved configuration captured for this pass; available in check/verify.
   * Inspect this file instead of re-reading the author's mutable Compose file. */
  readonly compose?: {readonly file: string; readonly context: string}
  /** Assigned ports; available in check() and verify(), not in plan(). */
  readonly ports?: Readonly<Record<string, number>>
  /** Resolved surface URLs; available in check() and verify(). */
  readonly urls?: Readonly<Record<string, string>>
}

export interface PreviewService {
  /** command is foreground; vite supplies loopback binding, an assigned port and strictPort. */
  readonly preset?: 'command' | 'vite'
  readonly executable?: readonly string[]
  readonly args?: readonly string[]
  readonly name: string
  readonly cwd: string
  readonly command: readonly string[]
  readonly env?: Readonly<Record<string, string>>
  /** Port name this service listens on; defaults to the service name. */
  readonly port?: string
  /** `http` probes the path for 2xx; `tcp` waits for the port to accept connections. */
  readonly ready?: { readonly http?: string; readonly tcp?: true; readonly timeoutMs?: number }
  /** Services that must be ready first. Shared services are started once per candidate. */
  readonly needs?: readonly string[]
}

export interface PreviewSurface {
  readonly name: string
  readonly title?: string
  /** The service whose port serves this page. */
  readonly service: string
  /** Page path on that service, default `/`. */
  readonly path?: string
  /** Compose only: published container TCP port (host port is assigned by Docker). */
  readonly port?: number
}

export interface PreviewPrepareStep {
  readonly name: string
  readonly cwd: string
  readonly command: readonly string[]
  readonly env?: Readonly<Record<string, string>>
  /** Run only when this path (relative to cwd) is missing; always runs when omitted. */
  readonly unless?: string
  readonly timeoutMs?: number
}

export interface PreviewProcessPlan {
  readonly surfaces: readonly PreviewSurface[]
  readonly services: readonly PreviewService[]
  readonly prepare?: readonly PreviewPrepareStep[]
}

/** Opt-in container lifecycle. The project owns the Compose file and build rules. */
export interface PreviewComposePlan {
  readonly compose: {
    /** Always explicit; Worka never changes or starts the global Docker context. */
    readonly context: string
    readonly file: string
    readonly projectDirectory?: string
    readonly timeoutMs?: number
    /** Resolve a dependency's dynamic loopback URL before starting its consumers.
     * Keys are Compose interpolation variables, never credentials. Each consumer
     * must declare a transitive depends_on relationship to the entry service
     * and retain the variable in its environment for version-safe reuse. */
    readonly browserUrls?: Readonly<Record<string, {
      readonly service: string
      readonly port: number
      readonly path?: string
      readonly consumers: readonly string[]
    }>>
  }
  readonly surfaces: readonly PreviewSurface[]
  readonly prepare?: readonly PreviewPrepareStep[]
}

export type PreviewPlan = PreviewProcessPlan | PreviewComposePlan

export interface PreviewCheck {
  readonly name: string
  readonly ok: boolean
  readonly detail?: string
  readonly fix?: string
  /** Concrete source/configuration/runtime evidence; required for successful isolation checks. */
  readonly evidence?: string
  /** Likely failure source: `user` (environment/access) or `project` (code/config). Not a repair authorization boundary. */
  readonly owner?: 'user' | 'project'
}

export interface PreviewProject {
  readonly version: 3
  /** Helper/configuration files whose changes invalidate running-version reuse. */
  readonly files?: readonly string[]
  readonly name: string
  /** Repository roles; the candidate supplies `{repo, commit}` for each. */
  readonly repos: Readonly<Record<string, PreviewRepoRole>>
  readonly portRange?: { readonly base: number; readonly size: number }
  /** Offline and deterministic: no network, no side effects. */
  plan(context: PreviewProjectContext): PreviewPlan | Promise<PreviewPlan>
  /** Preflight before starting; may reach networks and credentials. */
  check?(context: PreviewProjectContext): readonly PreviewCheck[] | Promise<readonly PreviewCheck[]>
  /** Project acceptance for one running surface. */
  verify?(context: PreviewProjectContext, surface: string): readonly PreviewCheck[] | Promise<readonly PreviewCheck[]>
}

type PreviewHook<T> = T | ((context: PreviewProjectContext) => T | Promise<T>);
export interface PreviewDefinition extends Omit<PreviewProject, 'plan' | 'version'> {
  readonly version: 3
  readonly services?: PreviewHook<readonly (Omit<PreviewService, 'command'> & {readonly command?: readonly string[]})[]>
  readonly compose?: PreviewHook<PreviewComposePlan['compose']>
  readonly surfaces?: PreviewHook<readonly PreviewSurface[]>
  readonly prepare?: PreviewHook<readonly PreviewPrepareStep[]>
  /** Advanced/custom plans share the same enforced isolation/acceptance pipeline. */
  plan?(context: PreviewProjectContext): PreviewPlan | Promise<PreviewPlan>
  isolation(context: PreviewProjectContext): readonly PreviewCheck[] | Promise<readonly PreviewCheck[]>
  verify(context: PreviewProjectContext, surface: string): readonly PreviewCheck[] | Promise<readonly PreviewCheck[]>
}

/** Compile declarative configuration and compose mandatory checks with project hooks. */
export {definePreview} from './preview-project.mjs';
