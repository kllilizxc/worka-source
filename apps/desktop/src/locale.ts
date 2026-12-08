import { readFile, writeFile, rename } from 'node:fs/promises';
import { normalizeLocale } from '@dsh-workbench/runtime/internal';

export function localePreference(value: unknown): string {
  if (value === 'system') return value;
  const locale = typeof value === 'string' ? normalizeLocale(value) : undefined;
  if (!locale) throw new Error('Invalid language preference');
  return locale;
}
export async function readLocalePreference(path: string): Promise<string> {
  try { return localePreference(JSON.parse(await readFile(path, 'utf8')).preference); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT' || error instanceof SyntaxError || (error instanceof Error && error.message === 'Invalid language preference')) return 'system'; throw error; }
}
/** One desktop process owns this file. Serialize writes, then replace atomically. */
export function localeWriter(path: string) {
  let writing = Promise.resolve();
  return (value: string) => {
    const preference = localePreference(value);
    const next = writing.then(async () => { await writeFile(path + '.tmp', JSON.stringify({ preference }) + '\n', { mode: 0o600 }); await rename(path + '.tmp', path); });
    writing = next.catch(() => undefined);
    return next;
  };
}
export {resolveWorkaLocale as resolveLocale} from '../../../src/worka-locale';
const english: Record<string,string> = {
  '本地数据与当前 Worka 版本不兼容。': 'Local data is incompatible with this version of Worka.',
  '请先在模型接入中下载并接入该 Agent 运行时': 'Download and connect this Agent runtime in Model connections first',
  '请先在模型接入中安装此接入插件': 'Install this integration plugin in Model connections first',
  '请先创建接入配置文件，再重新检测': 'Create the integration configuration file, then check again',
  'Worka 正在更新，或其他用户正在使用 Worka。请稍后重新打开。':'Worka is updating or another user is using it. Please reopen Worka later.',
  '还有其他 Worka 实例正在运行，请关闭它们后重试更新。':'Other Worka instances are running. Close them and retry the update.',
  '更新签名或制品校验失败，已停止更新。':'Update signature or artifact verification failed. The update was stopped.',
  '磁盘可用空间不足，请清理后重试。':'Not enough free disk space. Free up space and try again.',
  '更新安装准备失败，请检查安装位置并重试。':'The update could not be prepared. Check the installation location and retry.',
  '安装或启动核验失败，已恢复更新前的版本和数据。':'The update failed during installation or startup verification. The previous version and data were restored.',
  '请先将 Worka 移到可写目录（如“应用程序”）后重试。':'Move Worka to a writable folder, such as Applications, and retry.',
  '工作台启动超时':'Workbench startup timed out', '界面进程已停止':'The interface process stopped', '正在启动工作台…':'Starting the workbench…',
  '可以重启工作台，或打开日志查看原因。':'Restart the workbench or open the logs for details.', '重启工作台':'Restart workbench', '打开日志':'Open logs', '退出':'Quit', '恢复失败':'Recovery failed', '返回':'Back',
  '工作台尚未停止':'The workbench has not stopped', '强制停止可能中断正在写入的任务。':'Force stopping may interrupt tasks that are writing data.', '继续等待':'Keep waiting', '强制停止':'Force stop',
  '还有任务正在执行':'Tasks are still running', '停止后任务不会自动重新执行。':'Stopped tasks will not restart automatically.', '取消':'Cancel', '停止任务并继续':'Stop tasks and continue',
  '正在停止任务并退出 Worka…':'Stopping tasks and quitting Worka…', '正在处理桌面维护，请稍后重试':'Desktop maintenance is in progress. Try again shortly.', '正在安装 Worka 更新…':'Installing the Worka update…',
  '正在停止工作台以安装更新…':'Stopping the workbench for the update…',
  '正在检查更新备份所需空间…':'Checking disk space for the update backup…',
  '正在备份 Worka 数据…':'Backing up Worka data…',
  '新版 Worka 启动核验未通过':'The updated Worka failed startup verification', 'Worka 更新未完成，已恢复原版本':'The Worka update failed. The previous version was restored.',
  'Worka 更新未完成': 'The Worka update did not finish',
  '模型接入…':'Model connections…', '检查 Worka 更新…':'Check for Worka updates…', '打开画布':'Open canvas', '查看日志':'View logs', '退出 Worka':'Quit Worka', '打开 Worka':'Open Worka', '运行状态':'Runtime status',
  '工作台正在运行，关闭窗口后仍会执行任务。':'The workbench is running. Tasks continue when the window is closed.', '工作台尚未就绪。':'The workbench is not ready yet.', '拒绝桌面调用来源':'Desktop call origin rejected',
  '正在安装 Worka 更新':'Installing a Worka update', '工作台窗口不可见，请重新圈选':'The workbench window is hidden. Select the area again.', '请先在官方客户端登录，再重新检测':'Sign in through the official client, then check again.',
  '不支持的桌面操作':'Unsupported desktop operation', '上次更新未完成，已恢复更新前的版本和数据。':'The previous update did not finish. The previous version and data were restored.', 'Worka 启动失败：':'Worka could not start: ', 'Worka 启动失败':'Worka could not start',
  'Worka 更新安装未完成，请重试。':'The Worka update did not finish installing. Try again.',
  '请先设置 GitHub 私有更新源的读取授权。':'Set a GitHub read token for the private update source first.',
  '当前 App 未配置正式更新源，请先手动安装一次带签名更新器的正式版 App。':'This App has no official update source. Install a signed release App once first.',
  '当前 App 未配置正式更新源，请先手动安装一次正式版 App。':'This App has no official update source. Install an official release App once first.',
  '当前 App 尚未配置自动更新，请安装包含更新功能的正式版。':'Automatic updates are not configured in this App. Install an official release App.',
  'App 更新版本类型不匹配':'The App update edition does not match this installation.',
  '授权已更新，请继续更新。':'Authorization updated. Continue the update.',
  '暂时无法读取 GitHub 更新，请检查网络、仓库或读取授权。':'Could not read GitHub updates. Check the network, repository, or token.',
  '暂时无法检查 Worka 更新，请稍后重试。':'Could not check for Worka updates right now. Try again later.',
  '当前 Worka 比 App 更新目标更新，不能降级安装':'Installed Worka is newer than this App update and cannot be downgraded.',
  '更新制品与固定目标版本不一致':'The update artifact does not match the pinned target version.',
  '暂时无法下载 GitHub 更新，请检查网络、仓库或读取授权。':'Could not download the GitHub update. Check the network, repository, or token.',
  '下载更新失败，旧版仍可用。':'Update download failed. The current version remains available.',
  '更新尚未准备好或仍有任务正在执行':'The update is not ready yet or tasks are still running.',
  '更新尚未下载完成':'The update has not finished downloading.',
};
export function desktopCopy(locale: string, key: string) { return locale.startsWith('en') ? english[key] ?? key : key; }
