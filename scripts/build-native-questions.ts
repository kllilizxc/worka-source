import { createHash } from 'node:crypto';
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { NATIVE_QUESTION_ANSWER_EVENT } from '../src/native-question-answer-contract';

const upstream = {
  name: '@deepseek-ai/dsh-client-ui-user-questions',
  version: '0.2.1-rc.5',
  files: {
    'lib/client.js': '78e1ae223b1577acf121de4fc336bce664175b63d7ca3820c46a16d0c6b931c6',
    'lib/index.js': 'eba01a822b8d16b7e6d5982602dfbc4897f31660cd0bb8d0594ba56eca1ecfdc',
    'package.json': '589f38dde10a3aeae9fcdf638bb36ad7dad58517714473127ea3fb27e218b1d5',
    LICENSE: 'ebb4f09972aee8608be255debaf78451a68e95c290f55c240dec2ecfa16ea6be',
  },
} as const;
const digest = (source: string | Buffer) => createHash('sha256').update(source).digest('hex');

/** One additive observer at the pinned composer's own success continuation.
 * The original answer, cancellation, retry and Session ownership stay intact.
 * A named waterfall still needs its authoritative Host projection: local
 * resolve can race a timed question's continuation. The UI receipt says which
 * channel completed so the observer can enforce that distinction. */
export function patchNativeQuestionClient(source: string): string {
  if (digest(source) !== upstream.files['lib/client.js']) throw new Error('Pinned native question client changed; review the answer receipt adapter');
  const marker = 'pending.answer(answer).then(() => {';
  if (source.split(marker).length !== 2) throw new Error('Expected exactly one native generic-question answer continuation');
  const receipt = `
          // Presentation feedback must never change native settlement.
          try {
            const view = document.defaultView;
            if (view) document.dispatchEvent(new view.CustomEvent(${JSON.stringify(NATIVE_QUESTION_ANSWER_EVENT)}, { detail: {
              sessionId: pending.sessionId, key: pending.key, callId: pending.callId, channel,
              hasChoice: answer.answers.some(item => pending.questions.some(question => question.id === item.id
                && question.options?.some(option => item.selected.includes(option.label))))
            } }));
          } catch { /* An unavailable presentation does not reject a native answer. */ }
`;
  // The exact pinned source has only this trailing map reference; no map is copied.
  return source.replace(marker, marker + receipt).replace('\n//# sourceMappingURL=client.js.map', '');
}

/** Preserve the upstream canonical identity, Host entry, dependencies and license. */
export async function buildNativeQuestions(source: string, destination: string) {
  const files = new Map<string, Buffer>();
  for (const [name, hash] of Object.entries(upstream.files)) {
    const bytes = await readFile(resolve(source, name));
    if (digest(bytes) !== hash) throw new Error(`Pinned native question package changed: ${name}`);
    files.set(name, bytes);
  }
  const manifest = JSON.parse(files.get('package.json')!.toString());
  if (manifest.name !== upstream.name || manifest.version !== upstream.version) throw new Error('Unsupported native question package');
  const client = patchNativeQuestionClient(files.get('lib/client.js')!.toString());
  await mkdir(resolve(destination, 'lib'), { recursive: true });
  for (const name of ['lib/index.js', 'package.json', 'LICENSE']) await writeFile(resolve(destination, name), files.get(name)!);
  await writeFile(resolve(destination, 'lib/client.js'), client);
  await cp(resolve(source, 'locale'), resolve(destination, 'locale'), { recursive: true });
  await writeFile(resolve(destination, 'upstream-receipt.json'), JSON.stringify({ ...upstream,
    adaptation: 'Add a presentation receipt after the original generic QuestionComposer answer continuation; named waterfall receipts require Host confirmation.',
  }, null, 2) + '\n');
  await writeFile(resolve(destination, 'entries.json'), JSON.stringify([
    { id: 'worka-native-user-questions-module', name: './lib/index.js' },
  ], null, 2) + '\n');
}
