import { defineMessages } from '@dsh-workbench/runtime/internal';

export const hostMessages = defineMessages('zh-CN', {
  light: '浅色', dark: '深色', language: '语言', system: '跟随系统', appearance: '外观', workspace: '工作台视图',
  recent: '最近', library: '市场', schedules: '触发器', activity: '活动', search: '搜索',
  cancel: '取消', reconnect: '重新连接', loading: '正在初始化工作台…', brand: '品牌标识',
  stowTitle: '确认收起归档？', stow: '确认收起',
  stowDescription: (title: string) => `将收起卡片“${title}”并移入市场「已获取」的“已收起”，同时暂停该便笺关联的后台持续跟进。`,
  waiting: (count: number) => `${count} 件事等你处理`,
  searchWorkspace: '搜索工作台', searchNotes: '搜索便笺或资料', searchPlaceholder: '搜索并定位便笺…',
  clearSearch: '清空搜索', locate: (title: string) => `定位 ${title}`, noSummary: '暂无摘要',
  noResults: '未找到匹配的便笺或资料', searchHint: '可尝试更简短的关键词，或按 ESC 返回画布',
  pageTitle: 'Worka · 工作台',
}, { en: {
  light: 'Light', dark: 'Dark', language: 'Language', system: 'System', appearance: 'Appearance', workspace: 'Workspace views',
  recent: 'Recent', library: 'Library', schedules: 'Triggers', activity: 'Activity', search: 'Search',
  cancel: 'Cancel', reconnect: 'Reconnect', loading: 'Preparing your workspace…', brand: 'Brand',
  stowTitle: 'Stow and archive?', stow: 'Stow note',
  stowDescription: (title: string) => `Move “${title}” to Stowed in the library and pause its ongoing background follow-up.`,
  waiting: (count: number) => `${count} ${count === 1 ? 'item needs' : 'items need'} your attention`,
  searchWorkspace: 'Search workspace', searchNotes: 'Search notes or materials', searchPlaceholder: 'Find a note…',
  clearSearch: 'Clear search', locate: (title: string) => `Locate ${title}`, noSummary: 'No summary',
  noResults: 'No matching notes or materials', searchHint: 'Try a shorter keyword, or press ESC to return to the canvas',
  pageTitle: 'Worka · Workspace',
} });
