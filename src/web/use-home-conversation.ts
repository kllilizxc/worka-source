import { useLayoutEffect, useRef } from 'react';
import type { ConversationTarget } from './ui-types';
import { isHomeConversation } from './desktop-conversation-selection';

/** Home presentation follows the selected panel while its model session continues. */
export function useHomeConversation(target: ConversationTarget | null, desktopId: string, homeSessionId: string | undefined, enabled: boolean | undefined) {
  const committed = useRef<{ target: ConversationTarget; desktopId: string } | undefined>(undefined);
  const home = Boolean(enabled && target && (isHomeConversation(target, desktopId, homeSessionId)
    || committed.current?.target === target && committed.current.desktopId === desktopId));
  useLayoutEffect(() => {
    // Only a committed selection may replace the displayed Home's identity.
    committed.current = home && target ? { target, desktopId } : undefined;
  }, [target, desktopId, home]);
  return home;
}
