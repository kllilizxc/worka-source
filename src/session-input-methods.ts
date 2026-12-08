import * as s from './rpc/schema';
import type {SessionInputView} from './session-inputs';
function method<O>() { return <I extends object>(input: s.Schema<I>, callers: readonly ('user' | 'agent')[], options: {hidden?: boolean; repeatableRead?: true} = {}) => ({input, callers, hidden: options.hidden ?? false, repeatableRead: (_value: unknown) => options.repeatableRead === true, output: (value: O): O => value}); }
export const sessionInputMethods = {
  'session.input.request': method<SessionInputView>()(s.object({sessionId:s.text,requestId:s.text,kind:s.literal('secret'),title:s.text,description:s.optional(s.string),credentialRef:s.text}),['agent']),
  'session.input.submit': method<{accepted:true;continuationErrors?:string[]}>()(s.object({id:s.text,generation:s.positiveInteger,value:s.string}),['user'],{hidden:true}),
  'session.input.cancel': method<{accepted:true;continuationErrors?:string[]}>()(s.object({id:s.text,generation:s.positiveInteger}),['user'],{hidden:true}),
};
