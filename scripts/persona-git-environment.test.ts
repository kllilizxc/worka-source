import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { preparePersonaHostEnvironment } from './persona-git-environment';

test('persona host copies model auth while Git omits inherited credentials, resets helpers, and can push locally', () => {
  const root = mkdtempSync(join(tmpdir(), 'persona-git-'));
  try {
    const loginConfig = join(root, 'login.gitconfig');
    const source = join(root, 'operator-codex');
    const modelAuth = JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: 'fixture' } });
    mkdirSync(source);
    writeFileSync(join(source, 'auth.json'), modelAuth);
    writeFileSync(join(source, 'config.toml'), 'untrusted_config = true');
    const localHelper = '!printf "username=unexpected\\npassword=unexpected\\n"';
    writeFileSync(loginConfig, `[credential]\n\thelper = store\n`);
    const ambient = {
      PATH: process.env.PATH, HOME: '/login', CODEX_HOME: source, GH_CONFIG_DIR: '/login/gh', GH_TOKEN: 'token',
      GH_ENTERPRISE_TOKEN: 'token', GITHUB_TOKEN: 'token', GITHUB_ENTERPRISE_TOKEN: 'token',
      SSH_AUTH_SOCK: '/login/socket', GIT_SSH_COMMAND: 'ssh', GIT_CONFIG_GLOBAL: loginConfig,
      GIT_CONFIG_SYSTEM: loginConfig, GIT_CONFIG_PARAMETERS: "'credential.helper=store'",
    };
    const env = preparePersonaHostEnvironment(root, join(root, 'home'), process.execPath, ambient);
    const git = (args: string[], input?: string) => spawnSync('git', args, { cwd: root, env, input, encoding: 'utf8' });
    expect(env.CODEX_HOME).toBe(join(root, 'codex-home'));
    const copiedAuth = join(env.CODEX_HOME!, 'auth.json');
    expect(readFileSync(copiedAuth, 'utf8')).toBe(modelAuth);
    expect(statSync(copiedAuth).mode & 0o777).toBe(0o600);
    expect(existsSync(join(env.CODEX_HOME!, 'config.toml'))).toBeFalse();
    writeFileSync(copiedAuth, 'refreshed');
    expect(readFileSync(join(source, 'auth.json'), 'utf8')).toBe(modelAuth);
    for (const key of ['GH_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_TOKEN', 'GITHUB_ENTERPRISE_TOKEN', 'SSH_AUTH_SOCK', 'GIT_CONFIG_SYSTEM']) {
      expect(env[key]).toBeUndefined();
    }
    expect(env.GIT_CONFIG_PARAMETERS).not.toBe(ambient.GIT_CONFIG_PARAMETERS);
    expect(env.HOME).toBe(join(root, 'home'));
    expect(env.GH_CONFIG_DIR).toBe(join(root, 'home', '.config', 'gh'));
    expect(env.GIT_CONFIG_NOSYSTEM).toBe('1');
    expect(git(['init', '-q']).status).toBe(0);
    expect(git(['config', '--local', 'credential.helper', localHelper]).status).toBe(0);
    const result = git(['credential', 'fill'], 'protocol=https\nhost=github.com\n\n');
    expect(result.status).toBe(128);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('terminal prompts disabled');
    const ssh = git(['ls-remote', 'ssh://git@github.com/example/example.git']);
    expect(ssh.status).not.toBe(0);
    expect(ssh.stderr).toContain('Could not read from remote repository');
    mkdirSync(env.HOME!);
    expect(git(['config', '--global', 'user.name', 'Persona test']).status).toBe(0);
    expect(git(['config', '--global', 'user.email', 'persona@example.invalid']).status).toBe(0);
    expect(git(['commit', '--allow-empty', '-qm', 'Fixture']).status).toBe(0);
    const target = join(root, 'target.git');
    expect(git(['init', '--bare', '-q', target]).status).toBe(0);
    expect(git(['push', target, 'HEAD:refs/heads/main']).status).toBe(0);
    expect(git(['--git-dir', target, 'rev-parse', 'refs/heads/main']).stdout).toBe(git(['rev-parse', 'HEAD']).stdout);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('persona host rejects missing model auth before a live run but permits diagnostics', () => {
  const root = mkdtempSync(join(tmpdir(), 'persona-model-'));
  try {
    const home = join(root, 'home');
    const ambient = { HOME: join(root, 'operator') };
    expect(() => preparePersonaHostEnvironment(root, home, process.execPath, ambient)).toThrow('Codex model login not found');
    const env = preparePersonaHostEnvironment(root, home, process.execPath, { ...ambient, WORKA_DIAGNOSTICS_ONLY: '1' });
    expect(existsSync(join(env.CODEX_HOME!, 'auth.json'))).toBeFalse();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
