import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { desktopTarget, type DesktopPlatform } from '../../apps/desktop/scripts/desktop-target.ts';
import type { AppEdition } from './app-edition';

export function options(args: string[]) {
  const command=args.shift();
  if(!['app','worka','notes','all'].includes(command??''))throw new Error('Usage: release.ts app|worka|notes|all [--edition internal|external] [--platform darwin|win32] [--preview] [--dry-run] [--commit] [--resume] [--ci] [--prepare-only] [--desktop ID] [--note ID] [--config FILE] [--message TEXT]');
  const result={platform:undefined as DesktopPlatform|undefined,edition:undefined as AppEdition|undefined,command:command!,dryRun:false,preview:false,commit:false,resume:false,ci:false,prepareOnly:false,testAppRepository:false,testNoteBranch:undefined as string|undefined,desktop:undefined as string|undefined,noteIds:[] as string[],config:process.env.WORKA_RELEASE_CONFIG??resolve(homedir(),'.config/worka/release.json'),message:'Update Worka sources',tag:undefined as string|undefined};
  while(args.length){const flag=args.shift();if(flag==='--ci')result.ci=true;else if(flag==='--prepare-only')result.prepareOnly=true;else if(flag==='--test-app-repository')result.testAppRepository=true;else if(flag==='--resume')result.resume=true;else if(flag==='--dry-run')result.dryRun=true;else if(flag==='--preview')result.preview=true;else if(flag==='--commit')result.commit=true;else if(['--platform','--edition','--desktop','--note','--config','--message','--tag','--test-note-branch'].includes(flag??'')){const value=args.shift();if(!value||value.startsWith('--'))throw new Error(`Missing value for ${flag}`);if(flag==='--platform'){result.platform=desktopTarget(value).platform;}else if(flag==='--edition'){if(value!=='internal'&&value!=='external')throw new Error('--edition 必须为 internal 或 external');result.edition=value;}else if(flag==='--desktop')result.desktop=value;else if(flag==='--note')result.noteIds.push(value);else if(flag==='--config')result.config=resolve(value);else if(flag==='--tag')result.tag=value;else if(flag==='--test-note-branch')result.testNoteBranch=value;else result.message=value;}else throw new Error(`Unknown option: ${flag}`);}
  if (result.testNoteBranch && (command!=='notes' || result.dryRun || result.noteIds.length!==1 || result.tag || !/^e2e-[a-f0-9]{32}$/.test(result.testNoteBranch))) throw new Error('--test-note-branch 仅用于隔离的单便笺测试分支');
  if (result.testAppRepository && (command!=='app' || result.edition!=='external' || result.dryRun)) throw new Error('--test-app-repository 仅用于隔离外版 App 构建');
  if ((result.ci || result.prepareOnly) && command !== 'all') throw new Error('--ci 和 --prepare-only 仅用于 release:all');
  if (result.ci && (result.edition === 'internal' || result.commit)) throw new Error('CI 只发布已提交的外版版本，不接收内版配置或自动提交');
  if (result.preview && (command !== 'app' || result.testAppRepository)) throw new Error('--preview 仅用于不带更新源的本地 App 构建');
  if (result.platform && command !== 'app') throw new Error('--platform 仅用于 app:build；完整发布仍使用 macOS 发行流程');
  if (result.resume && command !== 'all') throw new Error('--resume 仅用于 release:all');
  if (result.noteIds.length && command !== 'notes') throw new Error('--note 仅用于 notes:push');
  if (result.tag && (command !== 'notes' || !/^v\d+\.\d+\.\d+$/.test(result.tag))) throw new Error('--tag 仅用于 notes:push，且需要稳定版本 vX.Y.Z');
  if (result.edition && !['app', 'all'].includes(command!)) throw new Error('--edition 仅用于 app:build 或 release:all');
  return result;
}
