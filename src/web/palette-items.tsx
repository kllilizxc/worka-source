import { ui } from './ui-copy';
import { Bell, Archive, FolderArchive, CalendarClock, Keyboard, Maximize, MessageCircle, MessageSquarePlus, PictureInPicture2, SquareDashed, Store, Waypoints, ZoomIn } from 'lucide-react';
import { ThemeGlyph } from './ThemeGlyph';
import type { ReactNode } from 'react';
import { NoteIcon } from '../../sdk/react/src/note-icon';
import type { DesktopRecord } from '../core/types';
import type { NoteSummary, SessionSummary } from './api';
import { ConversationIcon } from './ConversationIcon';
import { DesktopMonogram, displayDesktopName } from './DesktopIdentity';
import type { PaletteItem } from './CommandPalette';
import { orderNotesByRecency } from './navigation-origin';
import { noteTileStyle } from './note-palette';
import { recentSessions } from './recent-session-rows';
import { modKey } from './ShortcutsSheet';
import { relativeTime } from './view-model';

export interface PaletteHandlers {
  openNote: (note: NoteSummary) => void;
  locateNote: (note: NoteSummary) => void;
  openSession: (session: SessionSummary) => void;
  openHome?: () => void;
  switchDesktop: (id: string) => void;
  newConversation: () => void;
  openLibrary: (section?: 'market') => void;
  openPanel: (panel: 'recent' | 'schedules' | 'activity') => void;
  fit: () => void;
  actualSize: () => void;
  toggleConnections: () => void;
  startScope: () => void;
  setTheme: (id: string) => void;
  showShortcuts: () => void;
  toggleMiniWindow?: () => void;
  miniWindowActive?: boolean;
}

export function buildPaletteItems({ notes, recentNoteIds, activeNoteId, sessions, homeEnabled, homeSessionId, desktops, currentDesktopId, themes, currentTheme, showAllConnections, activityTodo, handlers }: {
  notes: NoteSummary[];
  recentNoteIds?: readonly string[];
  activeNoteId?: string;
  sessions: SessionSummary[];
  homeEnabled?: boolean;
  homeSessionId?: string;
  desktops: DesktopRecord[];
  currentDesktopId?: string;
  themes: { id: string; name: string; paper?: string }[];
  currentTheme: string;
  showAllConnections: boolean;
  activityTodo: number;
  handlers: PaletteHandlers;
}): PaletteItem[] {
  const orderedNotes = recentNoteIds?.length ? orderNotesByRecency(notes, recentNoteIds, activeNoteId) : notes;
  const notesById = new Map(notes.map(note => [note.id, note]));
  const noteIcon = (note: NoteSummary) => <span className="ui-tile" style={noteTileStyle(note)}><NoteIcon icon={note.icon} size={16} /></span>;
  const mod = modKey();
  const items: PaletteItem[] = [];

  for (const note of orderedNotes) items.push({
    id: note.id, group: 'note', title: note.title, subtitle: note.summary || undefined, icon: noteIcon(note),
    keywords: (note.tags ?? []).join(' '),
    run: () => handlers.openNote(note),
    alternate: { label: ui("在画布上定位"), run: () => handlers.locateNote(note) },
  });

  for (const session of recentSessions(sessions).filter(s => s.id !== homeSessionId).slice(0, 40)) {
    const note = session.noteId ? notesById.get(session.noteId) : undefined;
    const when = relativeTime(session.updatedAt);
    items.push({
      id: session.id, group: 'conversation', title: session.title || ui("新对话"),
      subtitle: [note?.title, session.status === 'needs-input' ? ui("等你回复") : session.status === 'running' ? ui("运行中") : undefined, when].filter(Boolean).join(' · '),
      icon: note ? noteIcon(note) : <span className="ui-tile" data-tone="neutral"><ConversationIcon size={16} /></span>,
      keywords: [...(session.previousTitles ?? []), session.preview ?? ''].join(' '),
      run: () => handlers.openSession(session),
    });
  }

  const action = (id: string, title: string, icon: ReactNode, run: () => void, extra: Partial<PaletteItem> = {}): PaletteItem =>
    ({ id, group: 'action', title, icon: <span className="ui-tile">{icon}</span>, run, ...extra });
  if (homeEnabled && handlers.openHome) {
    items.push(action('open-home', 'Super Agent', <ConversationIcon size={16} />, handlers.openHome, { keywords: "home super agent 首页 主对话 超级智能体" }));
  }
  if (handlers.toggleMiniWindow) {
    items.push(action('mini-window', handlers.miniWindowActive ? ui("关闭小窗") : ui("开启小窗"), <PictureInPicture2 size={16} />, handlers.toggleMiniWindow, {
      keywords: ui("pip picture in picture mini floating window 小窗 画中画 悬浮窗"),
    }));
  }
  items.push(
    action('new-conversation', ui("新建对话"), <MessageSquarePlus size={16} />, handlers.newConversation, { keywords: ui("new chat conversation 聊天 提问 开始") }),
    action('import-desktop-zip', ui('从 ZIP 导入'), <FolderArchive size={16} />, () => window.dispatchEvent(new Event('worka:import-desktop-zip')), { keywords: ui('desktop zip import 桌面 压缩包 导入') }),
    action('library', ui("打开市场"), <Archive size={16} />, () => handlers.openLibrary(), { keywords: ui("library market store skills template plugin 模板 插件 便笺库") }),
    action('market', ui("逛逛市场"), <Store size={16} />, () => handlers.openLibrary('market'), { keywords: ui("market store 市场 下载 安装 社区") }),
    action('activity', ui("通知"), <Bell size={16} />, () => handlers.openPanel('activity'), { ...(activityTodo ? { subtitle: ui("{p0} 件事等你处理", { p0: activityTodo }) } : {}), keywords: ui("inbox notification 通知 待处理 收件箱") }),
    action('schedules', ui("计划"), <CalendarClock size={16} />, () => handlers.openPanel('schedules'), { keywords: ui("schedule cron 定时 自动 周期") }),
    action('model-settings', ui('模型设置'), <Waypoints size={16} />, () => window.dispatchEvent(new Event('worka:open-model-settings')), { keywords: ui('model reasoning 模型 思考 推荐 连线 便笺') }),
    action('fit', ui("适合全部便笺"), <Maximize size={16} />, handlers.fit, { shortcut: '⇧1', keywords: ui("fit zoom view 缩放 视图 全部") }),
    action('shortcuts', ui("键盘快捷键"), <Keyboard size={16} />, handlers.showShortcuts, { shortcut: '?', keywords: ui("keyboard shortcuts hotkeys 快捷键 按键") }),
    action('recent', ui("最近对话"), <MessageCircle size={16} />, () => handlers.openPanel('recent'), { keywords: ui("recent history 历史 会话") }),
    action('actual-size', ui("回到 100%"), <ZoomIn size={16} />, handlers.actualSize, { shortcut: `${mod}0`, keywords: ui("zoom reset 缩放 原始大小") }),
    action('connections', showAllConnections ? ui("隐藏所有连线") : ui("显示所有连线"), <Waypoints size={16} />, handlers.toggleConnections, { keywords: ui("connections links 连线 关联") }),
    action('scope', ui("框选一个范围"), <SquareDashed size={16} />, handlers.startScope, { keywords: ui("group scope frame 范围 分组") }),
  );
  for (const theme of themes) if (theme.id !== currentTheme) items.push(action(`theme:${theme.id}`, ui("外观：{p0}", { p0: theme.name }),
    <ThemeGlyph id={theme.id} background={theme.paper} />,
    () => handlers.setTheme(theme.id), { keywords: ui("theme appearance dark light 主题 外观 深色 浅色 配色") }));

  for (const desktop of desktops) if (!desktop.archived && desktop.id !== currentDesktopId) items.push({
    id: desktop.id, group: 'desktop', title: displayDesktopName(desktop.name), icon: <DesktopMonogram desktop={desktop} />,
    keywords: ui("desktop switch 桌面 切换"), run: () => handlers.switchDesktop(desktop.id),
  });
  return items;
}