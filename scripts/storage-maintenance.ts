import { maintainStorage } from '../src/core/storage-maintenance';
const args=process.argv.slice(2),at=args.indexOf('--database'),path=at>=0?args[at+1]:undefined;
if(!path) throw Error('Usage: storage-maintenance --database /absolute/state.sqlite [--apply] [--compact]');
console.log(JSON.stringify(await maintainStorage({path,apply:args.includes('--apply'),compact:args.includes('--compact')}),null,2));
