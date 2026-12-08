import { ui } from './ui-copy';

/** Clicking a starter puts its editable request in the empty desk's composer. */
export const STARTERS = [
  { id: "split", get label() { return ui("做个旅行分账本"); }, accent: "violet", get text() { return ui("我们三个人一起旅行。做个能在桌面上直接加账的分账本，每加一笔就自动重算谁该转给谁。先记一笔我垫的 60 元车费，三人平摊。"); } },
  { id: "meeting", get label() { return ui("把会议记录变成待办"); }, accent: "amber", get text() { return ui("帮我建立一套会议记录自动转待办的工作流：保存会议记录后，说定要做的事就自动进入待办，并填写截止日期。需要什么便笺或连线就创建。先用这条试运行：客户喜欢浅色版。周四前发报价，周五跟设计确认封面。"); } },
  { id: "report", get label() { return ui("每周五帮我写周报"); }, accent: "green", get text() { return ui("帮我建立每周五下午 4 点自动生成并保存当周周报的工作流，依据我以后在桌面记录的进展，每周独立一份，只有「已完成」「待跟进」两栏，完成时提醒我打开。现在先给可打开的预览；如果这周还没有进展就问我，不要编造。"); } },
] as const;

/**
 * What the box on an empty desk shows while it is empty, one after another: plain, specific things to say. Each fits one
 * line on the narrowest phone (about 13 full-width characters), is another everyday case of the strengths above (so the
 * chips' own requests are never repeated here) and, like the chips, is something Worka can really do.
 */
export const HINTS = [
  "做个番茄钟，25 分钟一轮",
  "每周一早上列出没做完的事",
  "记一下：租约 12 月底到期",
  "做个单词本，每天考我 5 个",
  "每晚 9 点提醒我写三行日记",
  "把出差行程整理成一张便笺",
  "做个装修预算表，超支标红",
] as const;
/** Long enough to read the longest hint twice over, short enough that the box never looks stuck. */
export const HINT_EVERY_MS = 4200;
