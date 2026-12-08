import { useSyncExternalStore } from 'react'
import type { ProcessGroupData } from '@deepseek-ai/dsh-client-ui-chat/client'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { ComposerBarProps } from '../contract/slots.ts'

const absent: ObservableSnapshot<undefined> = { getSnapshot: () => undefined, subscribe: () => () => {} }

/** Use Chat's live activity category. Tool details belong to the transcript. */
export function useComposerProgress(useConversation: ComposerBarProps['useConversation'], active: boolean, t: ComposerBarProps['t']): string | undefined {
  const source = useConversation(snapshot => {
    if (!active) return absent
    const grouped = snapshot.views.grouped('chat')
    const latest = grouped?.entries.findLast(entry => entry.kind === 'group')
    return latest?.kind === 'group' ? grouped!.groupSource(latest.key) : absent
  }) ?? absent
  const running = useSyncExternalStore(source.subscribe, () => {
    const data: ProcessGroupData | undefined = source.getSnapshot()?.data
    return data?.closed === false ? data.summary.running : undefined
  })
  return active ? t(`progress.${running ?? 'thinking'}`) : undefined
}
