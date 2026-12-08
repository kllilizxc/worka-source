import type { Readable } from 'node:stream';

interface BuildProcess {
  stdout?: Readable | null;
  stderr?: Readable | null;
  done: Promise<{ exitCode: number | null }>;
}

function drained(stream?: Readable | null): Promise<void> {
  if (!stream || stream.readableEnded || stream.destroyed) return Promise.resolve();
  return new Promise((resolve, reject) => {
    stream.once('end', resolve);
    stream.once('close', resolve);
    stream.once('error', reject);
  });
}

export async function collectNoteBuildOutput(process: BuildProcess, changed: (output: () => string) => void) {
  let stdout = '', stderr = '';
  const appendOut = (chunk: Buffer | string) => { stdout = (stdout + chunk.toString()).slice(-65536); changed(() => [stdout, stderr].filter(Boolean).join('\n')); };
  const appendErr = (chunk: Buffer | string) => { stderr = (stderr + chunk.toString()).slice(-65536); changed(() => [stdout, stderr].filter(Boolean).join('\n')); };
  process.stdout?.setEncoding('utf8');
  process.stderr?.setEncoding('utf8');
  process.stdout?.on('data', appendOut);
  process.stderr?.on('data', appendErr);
  const stdoutDrained = drained(process.stdout), stderrDrained = drained(process.stderr);
  const [result] = await Promise.all([process.done, stdoutDrained, stderrDrained]);
  return { exitCode: result.exitCode ?? 1, stdout, stderr };
}
