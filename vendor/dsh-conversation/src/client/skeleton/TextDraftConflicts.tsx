import { NS } from '../locales'
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { IConversation } from '../service'
import { browserTextDrafts } from '../text-drafts'
import { AttachmentDraftConflicts, type AttachmentConflictProps } from './AttachmentDraftConflicts'

export const textConflictEntry = {
  name: 'conversation-text-conflicts', inject: ['slots', 'conversation', 'locale'],
  apply(ctx: Context) {
    const t = ctx.locale.bind(NS)
    ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
      name: 'conversation.input.dock', id: 'text-conflicts', order: 9, locale: NS,
      inject: (sessionId: SessionId): AttachmentConflictProps => {
        const service = ctx.get('conversation') as IConversation
        return { ownerSessionId: sessionId, kind: 'text',
          load: async () => browserTextDrafts().backups(sessionId).map(row => ({ id: row.id, revision: row.revision,
            names: [row.text.length > 500 ? row.text.slice(0, 500) + t('draft.previewTruncated') : row.text] })),
          status: () => { const key = browserTextDrafts().writer(sessionId).error; return key ? t(key) : '' },
          resolve: (id, revision, action) => service.resolveTextDraftConflict(sessionId, id, revision, action),
        }
      },
    }, AttachmentDraftConflicts))
  },
}
