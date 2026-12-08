import { lstatSync } from 'node:fs';
import { join } from 'node:path';

/** Keep both Desktop-bundled Relay binding stores inside the instance. */
export function personaRelayEnvironment(instance: string, ambient: NodeJS.ProcessEnv = {}) {
  const codex = join(instance, 'relay', 'codex-dsh-links.json');
  const claude = join(instance, 'relay', 'claude-dsh-links.json');
  for (const path of [codex, claude]) {
    try {
      if (lstatSync(path).isSymbolicLink()) throw Error(`Persona Relay link path must not be a symlink: ${path}`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return { ...ambient, RELAY_CODEX_LINK_PATH: codex, RELAY_CLAUDE_LINK_PATH: claude };
}
