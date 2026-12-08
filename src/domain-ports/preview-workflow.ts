import type { ActionContext } from '@dsh-workbench/runtime/internal';
import { SingleProvider } from '../lifecycle/registrations';

export type PreviewWorkflowContext = Omit<ActionContext, 'db'> & {documents: import('../preview/documents').PreviewDocumentHost; observePreview?: (key: string, listener: (record: unknown) => void) => () => void};
export type PreviewWorkflow = (name: string, input: unknown, context: PreviewWorkflowContext) => Promise<unknown>;
/** Commands have one owner; dispatching them to every observer would duplicate effects. */
export class PreviewWorkflowPort {
  private readonly provider = new SingleProvider<PreviewWorkflow>('preview.command');
  get available() { return this.provider.available; }
  register(provider: PreviewWorkflow) { return this.provider.register(provider); }
  command(name: string, input: unknown, context: PreviewWorkflowContext) { return this.provider.call(command => command(name, input, context)); }
}
