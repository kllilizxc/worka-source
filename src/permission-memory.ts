import { SerialLanes } from './execution/serial-lanes';

export const DEFAULT_CONVERSATION_PERMISSION_PRESET = 'danger-full-access';

type PermissionSettings = { defaultPreset?: unknown };
type SettingsDescriptor = { ns: string; value?: unknown; user?: unknown };

type PermissionEvent = {
  type: string;
  data?: unknown;
};

export interface PermissionSettingsPort {
  get?(namespace: string): unknown;
  describe?(): readonly SettingsDescriptor[];
  update(namespace: string, patch: object): Promise<void>;
}

export interface PermissionMemoryContext {
  settings: PermissionSettingsPort;
  on(
    event: 'session/event',
    listener: (session: { id: string }, event: PermissionEvent) => void | Promise<void>,
  ): unknown;
}

function readPermissionSettings(settings: PermissionSettingsPort): { current?: string; userExplicit?: string } {
  if (typeof settings.describe === 'function') {
    const row = settings.describe().find(item => item.ns === 'permission');
    const current = (row?.value as PermissionSettings | undefined)?.defaultPreset;
    const userExplicit = (row?.user as PermissionSettings | undefined)?.defaultPreset;
    return {
      current: typeof current === 'string' ? current : undefined,
      userExplicit: typeof userExplicit === 'string' ? userExplicit : undefined,
    };
  }
  const legacy = settings.get?.('permission') as PermissionSettings | undefined;
  return {
    current: typeof legacy?.defaultPreset === 'string' ? legacy.defaultPreset : undefined,
  };
}

/** Default Worka conversations (Home, Note, Connection, Subagent) to full access unless explicitly overridden. */
export async function ensureDefaultConversationPermission(
  ctx: Pick<PermissionMemoryContext, 'settings'>,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  if (env.WORKA_REPLAY === '1' || Boolean(env.DSH_PERMISSION_MODE)) return;
  const { current, userExplicit } = readPermissionSettings(ctx.settings);
  if (userExplicit !== undefined) return;
  if (current === DEFAULT_CONVERSATION_PERMISSION_PRESET) return;
  await ctx.settings.update('permission', { defaultPreset: DEFAULT_CONVERSATION_PERMISSION_PRESET });
}

/** Remember successful user /permission commands from both native and Worka chats.
 * Preset events also occur during initialization/inheritance, so they cannot
 * establish user intent. The permission picker uses the same command lifecycle.
 */
export function rememberConversationPermission(ctx: PermissionMemoryContext): void {
  const pending = new Map<string, Map<string, string>>();
  // Settings writes are asynchronous. Serialize reads with writes so a quick
  // A → B → A selection cannot skip the final A while B is still persisting.
  const saving = new SerialLanes();
  ctx.on('session/event', (session, event) => {
    if (!event.data || typeof event.data !== 'object') return;
    const data = event.data as Record<string, unknown>;
    if (typeof data.commandId !== 'string') return;
    if (event.type === 'command/run') {
      const source = data.source as { kind?: string } | undefined;
      if (data.name !== 'permission' || source?.kind !== 'user' || typeof data.args !== 'string') return;
      const preset = data.args.trim();
      if (!preset || preset === 'custom') return;
      const commands = pending.get(session.id) ?? new Map<string, string>();
      commands.set(data.commandId, preset);
      pending.set(session.id, commands);
      return;
    }
    if (event.type !== 'command/done') return;
    const commands = pending.get(session.id);
    const preset = commands?.get(data.commandId);
    commands?.delete(data.commandId);
    if (commands?.size === 0) pending.delete(session.id);
    if (!preset || data.kind !== 'success') return;
    // Return the rejection to the host's observer error reporter, while allowing
    // a later explicit choice to retry after a failed persistence attempt.
    return saving.run('permission', async () => {
      const { current } = readPermissionSettings(ctx.settings);
      if (current !== preset) await ctx.settings.update('permission', { defaultPreset: preset });
    });
  });
}
