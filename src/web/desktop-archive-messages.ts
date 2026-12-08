import { defineMessages } from '@dsh-workbench/runtime/internal';

/** ZIP import copy uses the same locale selection as the host catalog. */
export const desktopArchiveEnglish = {
  "从 ZIP 导入": "Import from ZIP",
  "正在导入桌面 ZIP…": "Importing desktop ZIP…",
  "desktop zip import 桌面 压缩包 导入": "desktop zip import archive",
  "ZIP 上传不完整，请重新选择文件": "The ZIP upload was incomplete. Select the file again.",
  "桌面 ZIP 文件为空或损坏": "The desktop ZIP file is empty or damaged",
  "ZIP 超过 512 MiB": "The ZIP exceeds 512 MiB",
  "请先完成或取消正在进行的 ZIP 导入": "Finish or cancel an active ZIP import first",
  "需要 ZIP 文件": "A ZIP file is required",
  "ZIP 导入": "ZIP import",
  "导入为新桌面。ZIP 可能包含可执行代码，请只选择可信来源。": "Import as a new desktop. ZIP files may contain executable code; choose a trusted source.",
  "请选择 512 MiB 以内的桌面 ZIP 文件": "Choose a desktop ZIP file no larger than 512 MiB",
  "ZIP 导入响应无效，请检查桌面列表后重试": "The ZIP import response was invalid. Check your desktop list before retrying",
  "以下已选便笺缺少当前环境后台或需兼容升级，导入后将保留源码、数据与连线：{p0}": "These selected notes need host plugins or compatibility updates and will be kept with their source, data, and connections: {p0}",
  "附带便笺数据": "Include note data",
  "无效导出下载 ID": "Invalid export download ID",
  "导出预览已过期，请重新打开导出预览后再下载": "The export preview has expired. Reopen export preview before downloading.",
  "ZIP 导出下载不完整，请重试": "The ZIP export download was incomplete. Try again.",
  "桌面导出文件数量超过 50000 上限": "The desktop export exceeds the 50,000-file limit",
  "桌面导出解压内容超过 512 MiB 上限": "The desktop export's uncompressed content exceeds 512 MiB",
  "桌面导出 ZIP 超过 512 MiB 上限": "The desktop export ZIP exceeds 512 MiB",
  "桌面导出 ZIP 体积过大，请使用二进制下载接口导出": "The desktop export ZIP is too large for inline Base64; use the binary download endpoint",
};
const chinese = Object.fromEntries(Object.keys(desktopArchiveEnglish).map(key => [key, key])) as {[K in keyof typeof desktopArchiveEnglish]: string};
export const desktopArchiveMessages = defineMessages('zh-CN', chinese, { en: desktopArchiveEnglish });
