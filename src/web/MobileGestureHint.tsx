import { useContext, useEffect, useRef, useState } from 'react';
import { defaultWorkbenchClient, type WorkbenchClient } from './api';
import { useWorkbenchClient } from './connection-context';
import { FeedbackNotice } from './FeedbackNotice';
import { useHostLocale } from './locales';
import { ResourceClientContext } from './runtime-contexts';
import { ui } from './ui-copy';
import './mobile-gesture-hint.css';

const STORAGE_KEY = 'worka:mobile-gestures-seen';
const ACKNOWLEDGED = 'worka-mobile-gesture-acknowledged';
const EXPOSURE_MS = 300;
const AUTO_DISMISS_MS = 5000;

function readLocalSeen(): boolean {
  try { return window.localStorage.getItem(STORAGE_KEY) === '1'; } catch { return false; }
}

function writeLocalSeen(): void {
  try { window.localStorage.setItem(STORAGE_KEY, '1'); } catch { /* Private storage must not interrupt a gesture. */ }
}

const persistedClients = new WeakSet<object>();
function persistHostSeen(client: WorkbenchClient, enabled: boolean): void {
  if (!enabled || persistedClients.has(client)) return;
  persistedClients.add(client);
  void client.rpc('mobileGestureHint.acknowledge', {}).catch(() => {
    persistedClients.delete(client);
  });
}

/** One successful gesture or explicit dismissal teaches both mobile surfaces. */
export function acknowledgeMobileGesture() {
  writeLocalSeen();
  window.dispatchEvent(new Event(ACKNOWLEDGED));
}

export function MobileGestureHint({ visible }: { visible: boolean }) {
  useHostLocale();
  const client = useWorkbenchClient();
  const resources = useContext(ResourceClientContext);
  const hostPersistEnabled = Boolean(resources || client !== defaultWorkbenchClient);
  const [dismissed, setDismissed] = useState(() =>
    readLocalSeen() || (visible && resources?.get<{ mobileGestureHintSeen?: boolean }>('workspace.info', {}).get().value?.mobileGestureHintSeen === true));
  const hostWorkspace = visible && !dismissed ? resources?.get<{ mobileGestureHintSeen?: boolean }>('workspace.info', {}) : undefined;
  const exposedRef = useRef(false);

  useEffect(() => {
    if (dismissed || !hostWorkspace) return;
    if (hostWorkspace.get().value?.mobileGestureHintSeen === true) {
      writeLocalSeen();
      setDismissed(true);
      return;
    }
    return hostWorkspace.subscribe(() => {
      if (hostWorkspace.get().value?.mobileGestureHintSeen === true) {
        writeLocalSeen();
        setDismissed(true);
      }
    });
  }, [dismissed, hostWorkspace]);

  useEffect(() => {
    const acknowledge = () => {
      persistHostSeen(client, hostPersistEnabled);
      setDismissed(true);
    };
    window.addEventListener(ACKNOWLEDGED, acknowledge);
    return () => window.removeEventListener(ACKNOWLEDGED, acknowledge);
  }, [client, hostPersistEnabled]);

  useEffect(() => {
    if (dismissed) return;
    if (!visible) {
      if (exposedRef.current) setDismissed(true);
      return;
    }
    // Ignore sub-300ms transient states; once genuinely shown, persist immediately
    // so this single appearance is never repeated even if closed before auto-dismiss.
    const exposeTimer = window.setTimeout(() => {
      exposedRef.current = true;
      writeLocalSeen();
      persistHostSeen(client, hostPersistEnabled);
    }, EXPOSURE_MS);
    const dismissTimer = window.setTimeout(acknowledgeMobileGesture, AUTO_DISMISS_MS);
    return () => {
      window.clearTimeout(exposeTimer);
      window.clearTimeout(dismissTimer);
    };
  }, [visible, dismissed, client, hostPersistEnabled]);

  if (!visible || dismissed) return null;
  return <div className="mobile-gesture-hint">
    <FeedbackNotice tone="info" message={ui('输入区上滑看消息，两侧下滑收起')} onClose={acknowledgeMobileGesture} />
  </div>;
}
