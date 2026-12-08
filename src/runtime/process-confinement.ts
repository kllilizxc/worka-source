/** Narrow the existing host sandbox instead of nesting another sandbox runner. */
export function denyProcessNetwork(confined: readonly string[], command: readonly string[], platform: string = process.platform): string[] {
  // DSH currently exposes only file policies. Compose the pinned Seatbelt
  // invocation conservatively until its provider supports network policy.
  if (platform !== 'darwin' || !['sandbox-exec', '/usr/bin/sandbox-exec'].includes(confined[0] ?? '')
    || confined[1] !== '-p' || !confined[2] || confined[3] !== '--'
    || confined.length !== command.length + 4 || !command.every((arg, index) => confined[index + 4] === arg)) {
    throw new Error('Network denial is unsupported by the active sandbox runner; process was not started.');
  }
  return [confined[0], '-p', `${confined[2]}\n(deny network*)`, '--', ...command];
}
