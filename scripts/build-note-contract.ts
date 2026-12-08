import { buildNoteContract } from '../src/note-contract';
const [directory, output, version] = process.argv.slice(2);
if (!directory || !output) throw new Error('Usage: build-note-contract <source> <output> <code-version>');
const result = await buildNoteContract(directory, output, version || null);
console.log(JSON.stringify(result));
