import { defineMessages } from '@realiz3r/worka-runtime';

export const zh = {
  name: 'Worka 迭代周报', issues: '周报期数', timeline: '本周改动时间线',
  previous: '上一期', next: '下一期', source: '查看公开改动记录',
  empty: '还没有已发布的周报', load: '载入公开周报',
  missing: '这一期尚未发布', latest: '查看最新一期',
};
export const messages = defineMessages('zh-CN', zh, { en: {
  name: 'Worka Weekly', issues: 'Weekly issues', timeline: 'Changes this week',
  previous: 'Previous issue', next: 'Next issue', source: 'View the public commit',
  empty: 'No published issues yet', load: 'Load published issues',
  missing: 'This issue has not been published', latest: 'Read the latest issue',
} });
