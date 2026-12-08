import { TaskPort } from './domain-ports/tasks';
import { SessionLifecyclePort } from './domain-ports/session-lifecycle';
import { ProposalPort } from './domain-ports/proposals';
import { PreviewWorkflowPort } from './domain-ports/preview-workflow';
import { MemoryReaderPort } from './domain-ports/memory-reader';
import { InitialStatePort } from './domain-ports/initial-state';
import { DiscoveryPort } from './domain-ports/discovery';

/** Composition only: consumers receive the particular domain port they need. */
export class NotePorts {
  readonly tasks = new TaskPort();
  readonly discovery = new DiscoveryPort();
  readonly sessionLifecycle = new SessionLifecyclePort();
  readonly proposals = new ProposalPort();
  readonly preview = new PreviewWorkflowPort();
  readonly memoryReader = new MemoryReaderPort();
  readonly initialState = new InitialStatePort();
}

/** Public extension ingress has registration only, never host calls or lifecycle controls. */
export interface NotePortRegistrations {
  readonly tasks: Pick<TaskPort, 'register'>;
  readonly discovery: Pick<DiscoveryPort, 'register'>;
  readonly sessionLifecycle: Pick<SessionLifecyclePort, 'subscribe'>;
  readonly proposals: Pick<ProposalPort, 'registerReader' | 'subscribeProjection'>;
  readonly preview: Pick<PreviewWorkflowPort, 'register'>;
  readonly memoryReader: Pick<MemoryReaderPort, 'register'>;
  readonly initialState: Pick<InitialStatePort, 'register'>;
}
