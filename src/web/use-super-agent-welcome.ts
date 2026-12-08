import { useCallback, useEffect, useRef, useState } from 'react';
import type { HomeWelcomeResult } from '../home-welcome-contract';
import { useWorkbenchClient } from './connection-context';
import { requestDesktopModel, selectedDesktopModelReady, type ModelSetupStatus } from './desktop-api';

type Phase = 'idle' | 'checking' | 'waiting-model' | 'model' | 'welcome' | 'dismissed' | 'complete' | 'failed';
type WelcomeState = { phase: Phase; error?: unknown };

/** The server owns first-use completion; this hook only owns this visit's presentation. */
export function useSuperAgentWelcome(options: {
  enabled: boolean;
  ready: boolean;
  desktopId?: string;
  locale: string;
  modelStatus?: ModelSetupStatus;
  onModelsChanged(): void;
}) {
  const client = useWorkbenchClient();
  const { enabled, ready, desktopId, locale, modelStatus } = options;
  const active = enabled && ready && Boolean(desktopId);
  const [state, setState] = useState<WelcomeState>({ phase: 'idle' });
  const [retryRevision, setRetryRevision] = useState(0);
  const generation = useRef(0);
  const current = useRef({ active, client, desktopId, locale, modelStatus });
  current.current = { active, client, desktopId, locale, modelStatus };
  const modelsChanged = useRef(options.onModelsChanged);
  modelsChanged.current = options.onModelsChanged;
  const visitClient = useRef(client);
  const dismissed = useRef(false);
  const modelRequested = useRef(false);
  const modelWasReadyOnCancel = useRef(false);
  const completion = useRef<Promise<HomeWelcomeResult> | undefined>(undefined);
  const result = useRef<HomeWelcomeResult | undefined>(undefined);

  useEffect(() => {
    const owner = ++generation.current;
    if (visitClient.current !== client) {
      visitClient.current = client;
      modelRequested.current = false;
      modelWasReadyOnCancel.current = false;
      dismissed.current = false;
    }
    completion.current = undefined;
    result.current = undefined;
    if (!active) { setState({ phase: 'idle' }); return; }
    const controller = new AbortController();
    setState({ phase: 'checking' });
    void client.rpc('home.welcome.get', {}, { signal: controller.signal }).then(status => {
      if (generation.current !== owner) return;
      if (typeof status?.completed !== 'boolean') throw new Error('Invalid welcome status');
      setState({ phase: status.completed ? 'complete' : dismissed.current ? 'dismissed' : 'waiting-model' });
    }).catch(error => {
      if (generation.current === owner) setState({ phase: 'failed', error });
    });
    return () => { generation.current++; controller.abort(); };
  }, [active, client, desktopId, retryRevision]);

  const chooseModel = useCallback((returnToWelcome: boolean) => {
    if (!current.current.active) return;
    const owner = generation.current;
    const source = current.current.client;
    dismissed.current = false;
    modelRequested.current = true;
    setState({ phase: 'model' });
    void requestDesktopModel().then(connected => {
      if (current.current.client !== source) return;
      if (!connected && !returnToWelcome) {
        dismissed.current = true;
        modelWasReadyOnCancel.current = Boolean(current.current.modelStatus && selectedDesktopModelReady(current.current.modelStatus));
      }
      if (generation.current !== owner || !current.current.active) return;
      modelsChanged.current();
      setState({ phase: connected || returnToWelcome ? 'welcome' : 'dismissed' });
    });
  }, []);

  useEffect(() => {
    if (!active || !modelStatus) return;
    const selected = selectedDesktopModelReady(modelStatus);
    if (state.phase === 'waiting-model') {
      if (selected && !modelStatus.firstLocalModelSetupPending) setState({ phase: 'welcome' });
      else chooseModel(false);
    } else if (state.phase === 'dismissed' && !modelWasReadyOnCancel.current && selected) {
      // A later manual model connection resumes the unfinished first visit.
      dismissed.current = false;
      setState({ phase: 'welcome' });
    }
  }, [active, modelStatus, state.phase, chooseModel]);

  const complete = useCallback((): Promise<HomeWelcomeResult> => {
    if (completion.current) return completion.current;
    const snapshot = current.current;
    if (!snapshot.active || !snapshot.desktopId) return Promise.reject(new Error('Welcome is no longer active'));
    const owner = generation.current;
    const pending = snapshot.client.rpc('home.welcome.complete', { desktopId: snapshot.desktopId, locale: snapshot.locale }).then(value => {
      if (generation.current !== owner || current.current.client !== snapshot.client || !current.current.active)
        throw new Error('Welcome is no longer active');
      result.current = value;
      return value;
    });
    completion.current = pending;
    void pending.catch(() => { if (completion.current === pending) completion.current = undefined; });
    return pending;
  }, []);
  const enter = useCallback(() => {
    if (!result.current || !current.current.active) return undefined;
    setState({ phase: 'complete' });
    return result.current;
  }, []);
  const backToModels = useCallback(() => chooseModel(true), [chooseModel]);
  const retry = useCallback(() => setRetryRevision(value => value + 1), []);

  return {
    visible: active && state.phase === 'welcome',
    // Keep the ordinary first-model prompt from competing with this flow.
    ownsModelSetup: active && !['complete', 'dismissed', 'failed'].includes(state.phase),
    handledModelInvitation: active && modelRequested.current,
    error: active ? state.error : undefined,
    complete, enter, backToModels, retry,
  };
}
