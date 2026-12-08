import { execFile } from 'node:child_process';
import type { ExecFileOptions } from 'node:child_process';
import { promisify } from 'node:util';
import { isAbsolute } from 'node:path';

export type WeChatProcessRecord = {
  pid: number;
  uid: number;
  realUid: number;
  startTime: string;
  executable: string;
};

type ProbeResult = { stdout: string; code: number };
type Probe = (command: string, args: readonly string[], options: ExecFileOptions) => Promise<{ stdout: string; stderr?: string }>;

const execute: Probe = promisify(execFile) as unknown as Probe;
const OPTIONS: ExecFileOptions = {
  encoding: 'utf8',
  timeout: 5_000,
  maxBuffer: 64 * 1024,
  windowsHide: true,
  env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' },
};

/** Fixed, read-only host probe; providers cannot choose a command or process. */
export function createWeChatProcessInspector(probe: Probe = execute) {
  return async (signal: AbortSignal): Promise<WeChatProcessRecord[]> => {
    signal.throwIfAborted();
    const listed = await runProbe(probe, '/usr/bin/pgrep', ['-x', 'WeChat'], signal, true);
    if (listed.code === 1) return [];
    if (listed.code !== 0) throw new Error('无法读取 macOS WeChat 进程列表');

    const pids = listed.stdout.split(/\s+/).filter(Boolean).map(Number);
    if (pids.some(pid => !Number.isSafeInteger(pid) || pid <= 0)) throw new Error('macOS WeChat 进程列表格式无效');
    const processes: WeChatProcessRecord[] = [];
    for (const pid of pids) {
      signal.throwIfAborted();
      const row = await runProbe(probe, '/bin/ps', ['-p', String(pid), '-o', 'uid=', '-o', 'ruid=', '-o', 'lstart=', '-o', 'comm='], signal, false);
      if (row.code !== 0) throw new Error('无法读取 macOS WeChat 进程归属');
      const match = row.stdout.trim().match(/^(\d+)\s+(\d+)\s+(.{24})\s+(.+)$/);
      if (!match || !match[3]!.trim() || !isAbsolute(match[4]!.trim())) throw new Error('macOS WeChat 进程身份信息不完整');
      const uid = Number(match[1]), realUid = Number(match[2]);
      if (!Number.isSafeInteger(uid) || !Number.isSafeInteger(realUid)) throw new Error('macOS WeChat 进程归属无效');
      processes.push({ pid, uid, realUid, startTime: match[3]!.trim(), executable: match[4]!.trim() });
    }
    return processes;
  };
}

async function runProbe(probe: Probe, command: string, args: string[], signal: AbortSignal, allowNoMatch: boolean): Promise<ProbeResult> {
  signal.throwIfAborted();
  try {
    const result = await probe(command, args, { ...OPTIONS, signal });
    return { stdout: result.stdout, code: 0 };
  } catch (error) {
    signal.throwIfAborted();
    const code = (error as { code?: unknown }).code;
    if (allowNoMatch && code === 1) return { stdout: '', code: 1 };
    if (typeof code === 'number') {
      const stdout = typeof (error as { stdout?: unknown }).stdout === 'string' ? (error as { stdout: string }).stdout : '';
      return { stdout, code };
    }
    throw new Error('macOS WeChat 进程检查命令不可用');
  }
}
