import { readReferenceSubmission } from './application/conversation-references';
import { generationLocale, generationLanguageInstruction } from './generation-locale';
export { generationLanguageInstruction };

/** Resolve the exact human message's admitted language, even before its agent claims it. */
export async function titleGenerationLocale(app: Pick<import('./host').WorkaBackendApp,'core'>,
  session: {id:string;eventAt(seq:never):unknown}, seq:number,
  saved?: {value: {locale?: string; desktopId?: string}}):Promise<string|undefined> {
  const record=saved ?? await app.core.getSession(session.id);
  const event=session.eventAt(seq as never) as {type?:string;data?:{source?:{kind?:string;rpcId?:string}}}|undefined;
  const source=event?.type==='user/message' ? event.data?.source : undefined;
  if(source?.kind==='user' && source.rpcId) {
    const execution=await app.core.getExecution(source.rpcId);
    if(execution?.value.sessionId===session.id && execution.value.locale)return generationLocale(execution.value.locale);
    const input=execution?.value.sessionId===session.id ? execution.value.input : undefined;
    if(input && typeof input==='object' && 'locale' in input && typeof input.locale==='string')return generationLocale(input.locale);
    if(record?.value.desktopId) {
      const submission=await readReferenceSubmission(app.core,{desktopId:record.value.desktopId,sessionId:session.id},source.rpcId);
      if(submission?.locale)return generationLocale(submission.locale);
    }
  }
  return generationLocale(record?.value.locale);
}
