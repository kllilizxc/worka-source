import { existsSync, lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { refreshPersonaCredential } from './persona-credentials';

export function preparePersonaHostEnvironment(instance: string, home: string, bun: string, ambient: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const source = resolve(ambient.CODEX_HOME ?? join(ambient.HOME ?? homedir(), '.codex'));
  const destination = join(instance, 'codex-home');
  if (existsSync(destination) && lstatSync(destination).isSymbolicLink()) throw new Error('Instance Codex home must not be a symlink');
  mkdirSync(destination, { recursive: true, mode: 0o700 });
  if (existsSync(source) && realpathSync(source) === realpathSync(destination)) throw new Error('Instance Codex home must differ from the source home');
  const auth = join(source, 'auth.json');
  if (!existsSync(auth) && ambient.WORKA_DIAGNOSTICS_ONLY !== '1') {
    throw new Error(`Codex model login not found at ${auth}; set CODEX_HOME to a Codex home with file-backed login before starting a persona.`);
  }
  refreshPersonaCredential(auth, join(destination, 'auth.json'));
  return {
    PATH: [dirname(bun), ambient.PATH].filter(Boolean).join(delimiter),
    LANG: ambient.LANG,
    LC_ALL: ambient.LC_ALL,
    TZ: ambient.TZ,
    TMPDIR: ambient.TMPDIR,
    SHELL: '/bin/sh',
    HOME: home,
    CODEX_HOME: destination,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_CACHE_HOME: join(home, '.cache'),
    XDG_DATA_HOME: join(home, '.local', 'share'),
    GH_CONFIG_DIR: join(home, '.config', 'gh'),
    GH_PROMPT_DISABLED: '1',
    GIT_CONFIG_GLOBAL: join(home, '.gitconfig'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_PARAMETERS: "'credential.helper='",
    GIT_ASKPASS: '/usr/bin/false',
    GIT_TERMINAL_PROMPT: '0',
    GIT_SSH_COMMAND: '/usr/bin/false',
    GIT_ALTERNATE_OBJECT_DIRECTORIES: ambient.GIT_ALTERNATE_OBJECT_DIRECTORIES,
  };
}
