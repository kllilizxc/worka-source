import {validateCandidate} from '../src/updates/validation';
import {publicationValidationHost} from './validate-note-publication';
import {readNotePublication} from '../src/note-publication';
import {lstat,readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
const chunks: Buffer[] = [];
for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
const input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
// Only an explicitly published, synthetic author fixture can seed the disposable build database.
// Never accept fixture rows from stdin or from any installed note's live database.
const definition = await readNotePublication(input.candidate.directory);
let publicationFixture;
if (definition.files.includes('publication-validation.json')) {
  const path = resolve(input.candidate.directory, 'publication-validation.json');
  const stat = await lstat(path);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 64 * 1024) throw new Error('发布样例必须是 64 KiB 以内的普通文件');
  const fixture = JSON.parse(await readFile(path,'utf8'));
  if (!fixture || typeof fixture !== 'object' || Array.isArray(fixture) || Object.keys(fixture).join(',') !== 'documents' || !Array.isArray(fixture.documents)) throw new Error('无效发布样例');
  publicationFixture = fixture.documents;
}
const proof = await validateCandidate({ ...input, host: publicationValidationHost(input.noteId), initializeDefaults: true,
  publicationFixture,
  state: {value:{},revision:'publication-state',updatedAt:new Date(0).toISOString()},
  config: {value:{},revision:'publication-config',updatedAt:new Date(0).toISOString()},
  requiredActions: [], requiredQueries: [],
});
try { process.stdout.write(JSON.stringify({contract:proof.contract})); }
finally { await proof.dispose(); }
