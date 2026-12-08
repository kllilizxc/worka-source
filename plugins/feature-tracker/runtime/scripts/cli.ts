import { discoverRepo } from './discover';
import { dataHome, initialize, loadConfig, message } from './core';
import { registerPr, createPr, options } from './register';
const home = dataHome(), command = process.argv[2] ?? 'status';
try {
  await initialize(home);
  if (command === 'status') console.log(JSON.stringify({ home, config: await loadConfig(home) }));
  else if (command === 'discover-repo') {
    const p = options(process.argv.slice(3), ['--cwd', '--repo'], ['--cwd', '--repo']);
    console.log(JSON.stringify(await discoverRepo(home, p['--cwd'] ?? process.cwd(), p['--repo'])));
  }
  else if (command === 'register-pr' || command === 'create-pr') {
    const p = options(process.argv.slice(3), command === 'register-pr' ? ['--feature','--url'] : ['--feature','--repo','--base','--head','--title','--body-file','--draft']);
    const result = command === 'register-pr' ? await registerPr(home,p['--feature']!,p['--url']!) : await createPr(home,{feature:p['--feature']!,repo:p['--repo']!,base:p['--base']!,head:p['--head']!,title:p['--title']!,bodyFile:p['--body-file']!,draft:p['--draft']==='true'});
    console.log(JSON.stringify(result));
  } else throw Error('Use status | discover-repo | register-pr | create-pr. DSH owns service startup and shutdown.');
} catch(e) { console.error(message(e)); process.exitCode=1; }
