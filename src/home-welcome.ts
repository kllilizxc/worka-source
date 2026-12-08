import type { CoreStore } from './core/store';
import type { DesktopRecord } from './core/types';
import { dependencyKey } from './core/query-dependencies';
import type { SessionApplication } from './application/sessions';
import type { HarnessAdapter } from './harness';
import { errorCode } from './execution/receipts';
import { SerialLanes } from './execution/serial-lanes';
import { activeHomeDesktop } from './home-settings';
import { HOME_WELCOME_REQUEST_ID, type HomeWelcomeResult, type HomeWelcomeStatus } from './home-welcome-contract';

export const HOME_WELCOME_STATE_KEY = 'home-welcome';
const HAS_HISTORY = 'home-welcome-has-history';
const prompt = `The user has just finished choosing their companion's appearance and is entering Home for the first time. Greet them warmly in one short message and naturally ask what they would like you to call them, in their interface language. Ask through ordinary conversation, without a form or the ask_user_question tool. They can answer however they like, decline, or start another topic; follow their lead and do not insist on a name. In later turns, preserve only a name or preference they explicitly share through memory.write. Do not infer personal details or claim that anything has been remembered before memory.write has succeeded. If a real conversation has already started, continue it naturally instead of restarting an introduction.`;

type Core = Pick<CoreStore, 'readRecord' | 'writeRecord' | 'listRecords' | 'getSession' | 'getExecutionReceipt' | 'getExecutionMeta' | 'dependencies'>;
export interface HomeWelcomeServices {
  core: Core;
  native: Pick<HarnessAdapter, 'metadata' | 'hasQueuedInput' | 'requestResult' | 'flushSessionHistory'>;
  ensureHome: SessionApplication['ensureHome'];
  send: SessionApplication['send'];
}
const lanes = new WeakMap<object, SerialLanes<string>>();
function welcomeLane(core: Core) {
  let lane = lanes.get(core);
  if (!lane) { lane = new SerialLanes(); lanes.set(core, lane); }
  return lane;
}

async function existingHomeHistory({core, native}: Pick<HomeWelcomeServices, 'core' | 'native'>): Promise<boolean> {
  core.dependencies.read(dependencyKey('source', 'native'));
  for (const desktop of await core.listRecords<DesktopRecord>('desktops')) {
    const id = desktop.value.homeSessionId;
    if (!id) continue;
    const session = (await core.getSession(id))?.value;
    if (!session || session.desktopId !== desktop.key || session.scope === 'workspace') continue;
    try {
      // The native metadata counts human/assistant messages, not injected host context.
      if ((await native.metadata(id)).hasMessages) return true;
    } catch (error) {
      if (!(error instanceof Error && error.name === 'NativeSessionNotFoundError')) throw error;
    }
  }
  return false;
}

/** Existing Home users do not need a migration write or a new introduction. */
export async function readHomeWelcome(service: Pick<HomeWelcomeServices, 'core' | 'native'>): Promise<HomeWelcomeStatus> {
  const saved = await service.core.readRecord<HomeWelcomeResult>('states', HOME_WELCOME_STATE_KEY);
  return {completed: saved?.value.completed === true || await existingHomeHistory(service)};
}

async function saveCompletion(core: Core, result: HomeWelcomeResult): Promise<HomeWelcomeResult> {
  try {
    return (await core.writeRecord('states', HOME_WELCOME_STATE_KEY, result, {expectedRevision: null})).value;
  } catch (error) {
    if (errorCode(error) !== 'revision-conflict') throw error;
    const saved = await core.readRecord<HomeWelcomeResult>('states', HOME_WELCOME_STATE_KEY);
    if (!saved?.value.completed) throw error;
    return saved.value;
  }
}

/** A host execution claim alone is not proof that the native inbox was persisted. */
async function acceptedWelcome(service: HomeWelcomeServices): Promise<HomeWelcomeResult | undefined> {
  const receipt = await service.core.getExecutionReceipt(HOME_WELCOME_REQUEST_ID);
  if (!receipt) return;
  if (receipt.executionId !== HOME_WELCOME_REQUEST_ID || !receipt.sessionId || receipt.noteId)
    throw new Error('首次欢迎的原请求身份无法确认');
  const run = (await service.core.getExecutionMeta(HOME_WELCOME_REQUEST_ID))?.value;
  if (run && (run.callerKind !== 'action' || run.replyOrigin !== 'background' || run.humanInput))
    throw new Error('首次欢迎的原请求身份无法确认');
  const sessionId = run?.sessionId ?? receipt.sessionId;
  const desktopId = (await service.core.getSession(sessionId))?.value.desktopId;
  if (!desktopId) throw new Error('首次欢迎的原会话暂不可用');
  if (!run?.messageId) {
    const native = await service.native.requestResult(sessionId, HOME_WELCOME_REQUEST_ID);
    if (!native.delivered && !native.queued) {
      if (await existingHomeHistory(service)) return {completed: true, desktopId, sessionId, greeting: 'existing-history'};
      throw new Error('首次欢迎的发送结果尚未确认，请稍后重试或查看原会话');
    }
    // A lost native acknowledgement can leave the execution without messageId.
    // Confirm its original input, without sending or waiting for model output.
    await service.native.flushSessionHistory(sessionId);
  }
  return {completed: true, desktopId, sessionId, greeting: 'queued'};
}

export function completeHomeWelcome(service: HomeWelcomeServices, input: {desktopId: string; locale?: string}): Promise<HomeWelcomeResult> {
  return welcomeLane(service.core).run(HOME_WELCOME_STATE_KEY, async () => {
    const saved = await service.core.readRecord<HomeWelcomeResult>('states', HOME_WELCOME_STATE_KEY);
    if (saved?.value.completed) return saved.value;
    const accepted = await acceptedWelcome(service);
    if (accepted) return saveCompletion(service.core, accepted);

    const home = await service.ensureHome(input.desktopId);
    const result = {completed: true as const, desktopId: input.desktopId, sessionId: home.sessionId};
    if (await existingHomeHistory(service)) return saveCompletion(service.core, {...result, greeting: 'existing-history'});
    const beforeAdmit = async (sessionId: string) => {
      if (await activeHomeDesktop(service.core, sessionId) !== input.desktopId)
        throw new Error('首页会话已变化，请重试');
      // Runs again inside native admission, shared with ordinary user input.
      if (await existingHomeHistory(service) || service.native.hasQueuedInput(sessionId))
        throw Object.assign(new Error('首页已开始对话'), {code: HAS_HISTORY});
    };
    try {
      await service.send({sessionId: home.sessionId, requestId: HOME_WELCOME_REQUEST_ID, content: prompt,
        ...(input.locale ? {locale: input.locale} : {})}, {kind: 'action', replyOrigin: 'background'}, undefined, beforeAdmit);
    } catch (error) {
      if (errorCode(error) === HAS_HISTORY) return saveCompletion(service.core, {...result, greeting: 'existing-history'});
      throw error;
    }
    const delivered = await acceptedWelcome(service);
    if (!delivered) throw new Error('首次欢迎尚未获得持久发送回执');
    return saveCompletion(service.core, delivered);
  });
}
