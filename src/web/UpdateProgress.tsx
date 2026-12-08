import { Progress } from '@realiz3r/worka-ui';
import type { HostUpdateView } from '../updates/host-update';
import type { UpdateEntry } from '../updates/types';
import { progressPercent } from '../updates/download-progress';
import { ui } from './ui-copy';

export function hostUpdateDescription(host: HostUpdateView): string {
  if (host.paused) return ui('已暂停');
  if (host.status === 'manual' || host.command) return ui('待手动安装');
  if (host.status === 'ready') return ui('空闲后自动重启');
  if (host.status === 'failed') return ui('更新未完成');
  if (host.status !== 'downloading') return ui('有新版本');
  const progress = host.progress;
  if (progress?.stage === 'checking') return ui('检查中');
  if (progress?.stage === 'verifying') return ui('正在验证');
  if (progress?.stage !== 'downloading') return ui('正在准备更新');
  const percent = progressPercent(progress.percent);
  return `${ui('{p0}下载', { p0: '' })}…${percent === undefined ? '' : ` · ${Math.floor(percent)}%`}`;
}

export function noteUpdateDescription(item: UpdateEntry): string {
  if (item.status === 'queued') return ui('等待更新');
  if (item.stage === '备份') return ui('阶段 1 / 3：正在备份本地内容');
  if (item.stage === '下载与三方比较') return ui('阶段 2 / 3：正在下载并比较版本');
  if (item.stage === '验证') return ui('阶段 3 / 3：正在验证');
  return ui('正在准备更新');
}

/** A single continuous track; labels stay in the row, never inside the bar. */
export function UpdateProgress({ value, active, description }: { value?: number; active: boolean; description: string }) {
  const percent = progressPercent(value);
  return <Progress className="updates-meter" value={percent} data-active={active || undefined}
    data-indeterminate={percent === undefined || undefined} aria-label={ui('更新进度')} aria-valuetext={description} />;
}

/** Count only completed stages; adaptation has no predictable duration. */
export function noteUpdateProgress(item: UpdateEntry): number | undefined {
  if (item.status === 'queued' || item.stage === '备份') return 0;
  if (item.stage === '下载与三方比较') return 100 / 3;
  if (item.stage === '验证') return 200 / 3;
  return undefined;
}
