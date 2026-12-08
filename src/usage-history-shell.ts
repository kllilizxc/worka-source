import type { ContentBlock } from '@deepseek-ai/dsh-llm';

/** Exact DSH Shell result trailer only; never export process output or paths. */
const signals = new Set(['SIGHUP','SIGINT','SIGQUIT','SIGILL','SIGTRAP','SIGABRT','SIGBUS',
  'SIGFPE','SIGKILL','SIGUSR1','SIGSEGV','SIGUSR2','SIGPIPE','SIGALRM','SIGTERM',
  'SIGCHLD','SIGCONT','SIGSTOP','SIGTSTP','SIGTTIN','SIGTTOU','SIGURG','SIGXCPU',
  'SIGXFSZ','SIGVTALRM','SIGPROF','SIGWINCH','SIGIO','SIGPWR','SIGSYS']);

export interface ShellStatus { exitCode?: number; signal?: string }

/** Relay v1 commandExecution completion carries structured status in its activity. */
export function relayShellStatus(payload: unknown): ShellStatus {
  try {
    const envelope = typeof payload === 'string' ? JSON.parse(payload) : payload as any;
    const activity = envelope?.activity;
    if (envelope?.version !== 1 || envelope.phase !== 'completed' || activity?.type !== 'commandExecution') return {};
    const status: ShellStatus = {};
    // Relay's bounded activity serializer renders numeric fields as strings.
    const exit = typeof activity.exitCode === 'string' && /^(?:0|[1-9][0-9]{0,2})$/.test(activity.exitCode)
      ? Number(activity.exitCode) : activity.exitCode;
    if (Number.isSafeInteger(exit) && exit >= 0 && exit <= 255) status.exitCode = exit;
    if (typeof activity.signal === 'string' && signals.has(activity.signal)) status.signal = activity.signal;
    return status;
  } catch { return {}; }
}

/** Extract real command output/error from a Relay commandExecution envelope, omitting the generic activity title. */
export function relayShellErrorText(payload: unknown): { output?: string; title?: string } {
  try {
    const envelope = typeof payload === 'string' ? JSON.parse(payload) : payload as Record<string, unknown> | undefined;
    const activity = envelope && typeof envelope === 'object' ? (envelope as { activity?: Record<string, unknown> }).activity : undefined;
    if (envelope?.version !== 1 || activity?.type !== 'commandExecution') return {};
    const title = typeof activity.title === 'string' && activity.title.trim() ? activity.title.trim() : undefined;
    const raw = typeof activity.error === 'string' && activity.error.trim() ? activity.error
      : typeof activity.output === 'string' && activity.output.trim() ? activity.output
      : typeof activity.aggregatedOutput === 'string' && activity.aggregatedOutput.trim() ? activity.aggregatedOutput
      : undefined;
    return { ...(raw && raw.trim() !== title && raw.trim() !== 'Ran commands' ? { output: raw } : {}), ...(title ? { title } : {}) };
  } catch { return {}; }
}

/** Use only after matching a result to the fixed built-in bash/pwsh tool name. */
export function shellStatus(content: readonly ContentBlock[]): ShellStatus {
  if (!Array.isArray(content) || !content.length) return {};
  const last = content.at(-1);
  if (!last || last.type !== 'text' || typeof last.text !== 'string') return {};
  // Bound parsing to the trailer: stdout can be huge, arbitrary or private.
  const tail = last.text.slice(-160).trimEnd();
  const exit = /(?:^|\n)\[exit code: ([0-9]{1,10})\]$/.exec(tail);
  if (exit) {
    const code = Number(exit[1]);
    return Number.isSafeInteger(code) && code <= 2_147_483_647 ? {exitCode:code} : {};
  }
  const signaled = /(?:^|\n)\[killed by signal: ([A-Z0-9]+)\]$/.exec(tail);
  return signaled && signals.has(signaled[1]!) ? {signal:signaled[1]} : {};
}
