import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import { en, NS, type ConversationKey } from '../locales'
import { useEffect, useRef, useState } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { IConversation } from '../service'
import type {} from '../contract/slots'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import css from './AttachmentDraftConflicts.module.css'

type Row = { id: string; revision: string; names: string[] }
export type AttachmentConflictProps = {
  kind?: 'text' | 'attachments'
  status?: () => string
  ownerSessionId: string
  load: () => Promise<readonly Row[]>
  resolve: (id: string, revision: string, action: 'restore' | 'discard') => Promise<void>
}

export function AttachmentDraftConflicts(props: AttachmentConflictProps & PropsLocale<'conversation'>) {
  return <ConflictList key={props.ownerSessionId} {...props} />
}
function ConflictList({ load, resolve, kind = 'attachments', status, t }: AttachmentConflictProps & PropsLocale<'conversation'>) {
  const label = t(kind === 'text' ? 'draft.textLabel' : 'draft.attachmentsLabel')
  const [rows, setRows] = useState<readonly Row[]>([])
  const [error, setError] = useState('')
  const [loadError, setLoadError] = useState('')
  const [notice, setNotice] = useState('')
  const [storageNotice, setStorageNotice] = useState('')
  const [busy, setBusy] = useState(false)
  const acting = useRef(false)
  const [refresh, setRefresh] = useState(0)
  useEffect(() => {
    let active = true, loading = false
    const read = async () => {
      if (loading) return
      loading = true
      try { const next = await load(); if (active) { setRows(next); setLoadError(''); setStorageNotice(status?.() ?? '') } }
      catch { if (active) setLoadError(t('draft.loadFailed', { kind: label })) }
      finally { loading = false }
    }
    void read()
    const timer = setInterval(() => { void read() }, 5000)
    const focus = () => { void read() }
    window.addEventListener('focus', focus)
    return () => { active = false; clearInterval(timer); window.removeEventListener('focus', focus) }
  }, [load, refresh, status, label, t])
  const act = async (row: Row, action: 'restore' | 'discard') => {
    if (acting.current) return
    acting.current = true
    setBusy(true); setError(''); setNotice('')
    try {
      await resolve(row.id, row.revision, action)
      setNotice(t(action === 'restore' ? 'draft.restored' : 'draft.discarded', { kind: label }))
      setRefresh(value => value + 1)
    } catch (error) {
      const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined
      setError(typeof code === 'string' && Object.hasOwn(en, code) ? t(code as ConversationKey)
        : error instanceof Error ? error.message : t('draft.actionFailed', { kind: label }))
    }
    finally { acting.current = false; setBusy(false) }
  }
  if (!rows.length && !error && !loadError && !notice && !storageNotice) return null
  return <section className={css.conflicts} aria-label={t('draft.conflicts', { kind: label })}>
    {rows.length > 0 && <details>
      <summary>{t('draft.conflicts', { kind: label })} · {t('draft.backupCount', { count: rows.length })}</summary>
      <p>{t('draft.explanation', { kind: label })}</p>
      {rows.map(row => <div className={css.row} key={row.id}>
        <span>{row.names.length ? row.names.join(', ') : t('draft.empty', { kind: label })}</span>
        <button type="button" disabled={busy || !row.names.length} onClick={() => { void act(row, 'restore') }}>{t('draft.restore', { kind: label })}</button>
        <button type="button" disabled={busy} onClick={() => { void act(row, 'discard') }}>{t('draft.removeBackup')}</button>
      </div>)}
    </details>}
    {error && <p role="alert">{error}</p>}
    {loadError && <p role="alert">{loadError}</p>}
    {notice && <p role="status">{notice}</p>}
    {storageNotice && <p role="status">{storageNotice}</p>}
  </section>
}

export const attachmentConflictEntry = {
  name: 'conversation-attachment-conflicts', inject: ['slots', 'conversation'],
  apply(ctx: Context) {
    ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
      name: 'conversation.input.dock', id: 'attachment-conflicts', order: 10, locale: NS,
      inject: (sessionId: SessionId): AttachmentConflictProps => {
        const service = ctx.get('conversation') as IConversation
        return { ownerSessionId: sessionId,
          load: () => service.attachmentDraftConflicts(sessionId),
          resolve: (id, revision, action) => service.resolveAttachmentDraftConflict(sessionId, id, revision, action),
        }
      },
    }, AttachmentDraftConflicts))
  },
}
