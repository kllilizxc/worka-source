import type { WorkaExtensionHost } from '../../src/host';
import { ExecutionDesk } from './service';
import { registerDomainProvider } from '../adapter-registration';
import { TodoUnblocks } from '../todo-session-start/src/unblocks';

export async function registerExecutionNote(host: WorkaExtensionHost) {
  const desk = new ExecutionDesk(host.app.core, host.runtime);
  const todo = new TodoUnblocks(host.app);
  return registerDomainProvider(host, 'execution-list-note', scope => {
    scope.add(() => todo.close());
    scope.add(host.notePorts.tasks.register({progress: desk.progress.bind(desk), unblocks: todo.unblocks.bind(todo)}));
  });
}
