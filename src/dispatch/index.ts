import { homeHandlers } from './home';
import { chatIconHandlers } from './chat-icons';
import { mascotHandlers } from './mascot';
import { objectAgentHandlers } from './object-agents';
import { objectCallHandlers } from './object-call';
import { fileHandlers } from './files';
import { marketHandlers } from './market';
import { updateHandlers } from './updates';
import { remoteAccessHandlers } from './remote-access';
import { componentHandlers } from './components';
import { desktopHandlers } from './desktops';
/**
 * Domain handler tables for `Workbench.dispatch`. Each module owns one method
 * domain; this index merges them into the single route table the service
 * consults after extension routing.
 */
import { validateRpcCall } from '../rpc-methods';
import type { DispatchHandler, DispatchRoute, RoutedMethod } from './types';
import { workspaceHandlers } from './workspace';
import { noteHandlers } from './notes';
import { sessionHandlers } from './sessions';
import { runHandlers } from './runs';
import { scheduleHandlers } from './schedules';
import { notificationHandlers } from './notifications';
import { connectionHandlers } from './connections';
import { previewHandlers } from './preview';
import { codeHandlers } from './code';
import { skillHandlers } from './skills';
import { profileHandlers } from './profile';
import { modelSettingsHandlers } from './model-settings';
import { conversationReferenceHandlers } from './conversation-references';

type RouteTable = { [M in RoutedMethod]: DispatchHandler<M> };

const routes: RouteTable = {
  ...homeHandlers,
  ...chatIconHandlers,
  ...mascotHandlers,
  ...objectAgentHandlers,
  ...objectCallHandlers,
  ...remoteAccessHandlers,
  ...fileHandlers,
  ...marketHandlers,
  ...updateHandlers,
  ...componentHandlers,
  ...workspaceHandlers,
  ...desktopHandlers,
  ...noteHandlers,
  ...sessionHandlers,
  ...runHandlers,
  ...scheduleHandlers,
  ...notificationHandlers,
  ...connectionHandlers,
  ...previewHandlers,
  ...codeHandlers,
  ...skillHandlers,
  ...profileHandlers,
  ...modelSettingsHandlers,
  ...conversationReferenceHandlers,
};

function bind<M extends RoutedMethod>(method: M): DispatchRoute {
  // The mapped route table preserves each method’s input and output contract.
  const handler: DispatchHandler<M> = routes[method];
  return request => handler({ ...request, input: validateRpcCall(method, request.input, request.caller.kind) });
}
export const dispatchRoutes: Readonly<Record<string, DispatchRoute>> = Object.freeze(Object.fromEntries(
  (Object.keys(routes) as RoutedMethod[]).map(method => [method, bind(method)]),
));
export const builtinMethods = Object.keys(routes);

export type { DispatchHandler, DispatchRequest } from './types';
