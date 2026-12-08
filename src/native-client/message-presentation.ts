const record = (value:unknown): value is Record<string,unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
import { attentionMessageText } from '../home-attention-message';

/** Only native source identity permits a display projection; model content and ordinary user messages stay intact. */
export function nativeMessagePresentation(source:unknown, content:unknown): string | undefined {
  const attention=attentionMessageText(source,content);
  if(attention!==undefined)return attention;
  if (!record(source)) return;
  if (source.kind !== 'user-question-reply') return;
  if (!Array.isArray(content)) return '…';
  const block=content.find(item=>record(item) && item.type==='text' && typeof item.text==='string');
  if (!record(block) || typeof block.text !== 'string') return '…';
  try {
    const value:unknown=JSON.parse(block.text);
    if (!record(value) || value.kind !== 'answer_to_pending_question' || value.callId !== source.callId || !Array.isArray(value.answers)) return '…';
    const answers=value.answers.flatMap(answer=>{
      if (!record(answer) || !Array.isArray(answer.selected) || !answer.selected.every(value=>typeof value==='string')) return [];
      return [...answer.selected, ...(typeof answer.custom==='string' && answer.custom ? [answer.custom] : [])];
    }).filter((value):value is string=>typeof value==='string' && !!value);
    return answers.join('、') || '…';
  } catch { return '…'; }
}
