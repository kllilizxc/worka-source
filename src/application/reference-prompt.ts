import type { ConversationReferenceInput } from '../conversation-reference-contract';

/** Model-facing evidence only; the complete capture remains in its original store. */
export function referencePrompt(reference: ConversationReferenceInput): string {
  const targets = reference.context.surfaces.map(surface => {
    const anchor = surface.semantic && Object.fromEntries(Object.entries(surface.semantic).filter(([, value]) => Boolean(value)));
    const text = surface.text?.exact ? { exact: surface.text.exact, prefix: surface.text.prefix, suffix: surface.text.suffix,
      ...(surface.text.truncated ? { truncated: true } : {}) } : undefined;
    const region = !text && !Object.keys(anchor ?? {}).length && surface.normalizedRect
      ? Object.fromEntries(Object.entries(surface.normalizedRect).map(([key, value]) => [key, Math.round(value * 1000) / 10])) : undefined;
    return { ...(surface.noteId ? { noteId: surface.noteId } : { kind: surface.kind, hostSurface: surface.hostSurface }),
      ...(surface.mode ? { mode: surface.mode } : {}), ...(surface.stateRevision ? { stateRevision: surface.stateRevision } : {}), ...(Object.keys(anchor ?? {}).length ? { anchor } : {}),
      ...(text ? { text } : {}), ...(region ? { regionPercent: region } : {}) };
  });
  return [
    '用户附加批注（选区为历史证据，修改前读取对象最新内容）：',
    reference.body,
    ...(reference.source.label ? [`来源：${reference.source.label}`] : []),
    ...(targets.length ? [`引用对象：${JSON.stringify(targets)}`] : []),
    ...(reference.context.record ? [`记录与归属：${JSON.stringify(reference.context.record)}`] : []),
    ...(reference.context.preview ? [`预览：${JSON.stringify(reference.context.preview)}`] : []),
    reference.screenshot ? '选区截图：已随本条批注附上。' : '选区截图：本条批注未附截图，请勿用历史截图代替。',
    ...(!reference.context.surfaces.some(surface => surface.text?.exact) ? ['选区文字：未采集。'] : []),
    ...(reference.context.relatedRunIds.length ? [`相关运行：${JSON.stringify(reference.context.relatedRunIds)}`] : []),
  ].join('\n');
}
