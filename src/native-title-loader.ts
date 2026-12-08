import type { Context } from '@deepseek-ai/cordis';
import Include from '@deepseek-ai/cordis-plugin-include';

/** Extend the stock first-prompt provider while retaining the user's routing policy. */
export default class NativeTitleLoader extends Include {
  constructor(ctx:Context) {
    const originals=[...ctx.loader.entries()].filter(entry=>entry.options.name==='@deepseek-ai/dsh-session-title-first-prompt-llm');
    if(originals.some(entry=>!entry.options.disabled))throw new Error('Worka title adapter requires the stock title provider to be disabled');
    const original=originals.find(entry=>entry.options.id==='session-title-llm');
    super(ctx,{path:new URL('./native-title/entries.json',import.meta.url).href,
      ...(original?.options.config ? {patches:[{id:'worka-native-title-provider',config:structuredClone(original.options.config)}]} : {})});
  }
}
