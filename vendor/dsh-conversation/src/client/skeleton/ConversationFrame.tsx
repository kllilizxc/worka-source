import { useLayoutEffect, useRef, useState } from 'react'
import clsx from 'clsx'
import type { ConversationFrameInputProps, ConversationViewportProps } from '../contract/slots.ts'
import css from './ConversationRoot.module.css'

function ConversationViewport({ children, sessionId, active }: ConversationViewportProps) {
  const root = useRef<HTMLDivElement>(null)
  const scroll = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => { root.current!.inert = !active }, [active])
  useLayoutEffect(() => {
    const node = scroll.current!
    const measure = () => {
      node.style.setProperty('--dsh-composer-height', '0px')
      node.style.setProperty('--dsh-conversation-viewport-height', `${node.clientHeight}px`)
    }
    const observer = new ResizeObserver(measure)
    observer.observe(node); measure()
    return () => observer.disconnect()
  }, [])
  return <div ref={root} data-conversation-content="" data-conversation-session={sessionId} data-conversation-viewport=""
    aria-hidden={!active || undefined}
    style={{ position: 'absolute', inset: 0, display: 'flex', flexDirection: 'column', minHeight: 0 }}>
    <div ref={scroll} className={css.scrollBody} data-conversation-scroll="" data-conversation-active-scroll={active || undefined}>
      {children}
    </div>
  </div>
}

/** Only geometry is resident. Session bodies and composer slots retain their declared scope rules. */
export function ConversationFrame({ variant, sessionId, children }: ConversationFrameInputProps) {
  const [container, setContainer] = useState<HTMLDivElement | null>(null)
  return <div ref={setContainer} className={clsx(css.body, variant === 'embedded' && css.embeddedBody, css.fixedComposerBody)}
    data-conversation-content="" data-conversation-session={sessionId} data-conversation-region="chat" data-content-phase="active">
    {children({ container, Viewport: ConversationViewport })}
  </div>
}
