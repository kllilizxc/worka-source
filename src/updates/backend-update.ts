import type { UpdateItem } from './types';

/** An unsent draft for the existing native backend-management tools. */
export function backendUpdatePrompt(item: UpdateItem): string {
  const packageName = item.plugin?.packageName ?? item.name;
  const origin = item.source && item.target ? { ...item.source, commit: item.target } : undefined;
  return `请手动更新后台 ${JSON.stringify(packageName)}。\n${item.current ? `当前安装包版本：${JSON.stringify(item.current)}。\n` : ''}${item.source ? `已选仓库：${JSON.stringify(item.source.repository)}。\n跟踪分支：${JSON.stringify(item.source.ref ?? 'main')}。\n` : ''}${item.target ? `固定更新目标：${JSON.stringify(item.target)}。\n` : ''}${item.plugin?.originCommit ? `历史安装来源提交：${JSON.stringify(item.plugin.originCommit)}；它不代表当前工作目录。\n` : ''}先读取 Worka 的 repository-install.md，核对后台身份和当前安装来源；在独立目录准备、构建并验证固定目标，再通过现有 updates.reloadPlugin({packageName, directory${origin ? `, origin: ${JSON.stringify(origin)}` : ''}}) 手动重载。${origin ? 'origin 仅记录本次确认的历史来源，用于后续发现，不宣称运行目录等同此提交。' : ''}保留当前后台和用户数据，不修改运行目录、不重启宿主。缺少可靠来源或固定目标时先确认，不能猜测。`;
}
