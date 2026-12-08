/** The default composer body: the 'conversation.composer.bar' slot entry.
 * Machine state arrives through the standard provide channel
 * (useInput + inputActions); the keyboard/DOM command face and stop arrive
 * through this entry's own inject, whose hooks compartment binds
 * useNotices/useLexicon; layout-phase inputs (variant and placeholder) ride
 * the owner props. Session facts
 * (running/removed/promptError) are self-selected via useSession.
 *
 * The text surface is the shell-owned Lexical editor bound here through
 * ComposerContentEditable; chips render as decorator portals, and the
 * keymap registers submit/menu/paste gestures on the editor command layer.
 * The no-session state renders the SAME div inert as the Workspace-picker
 * trigger instead of a parallel tree.
 */

import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { ChangeEvent, KeyboardEvent, MouseEvent } from 'react'
import clsx from 'clsx'
import {
  IconEllipsisOutlineRegular, IconPlusOutlineMedium, IconWarningOutlineRegular, Toast, Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives'
// Type-only: the `plan` projection key merge (the TodoDock posture — the
// composer reads a host-computed value; the domain owns the key).
import type {} from '@deepseek-ai/dsh-plan-mode/client'
// Type-only: the `goal` projection key merge (hint disambiguation).
import type {} from '@deepseek-ai/dsh-goal/client'
// The `imageLimits` projection key merge (intake pre-check) arrives with the
// wire types: apiproxy's sessions contract declares it, and client-runtime's
// api-remotes import already places it in every client program.
import type { Translate } from '@deepseek-ai/dsh-client-ui-slots'
import type { ComposerBarProps } from '../contract/slots.ts'
import { EmptyCandidateController } from '../input/empty-candidate.ts'
import { DraftEditor } from '../input/editor/DraftEditor.tsx'
import {
  focusDraftEditor, installDraftFilePicker, installDraftKeymap, installDraftWheel,
  keepDraftFocus, revealDraftSelection,
} from '../input/editor/view-binding.ts'
import { resolveSubmitMode } from '../input/submission-policy.ts'
import { attachmentErrorText, imageSizeText } from '../image-labels.ts'
import { ContextMeter } from './ContextMeter.tsx'
import { observeControlRow } from './control-row-layout.ts'
import { useComposerProgress } from './composer-progress.ts'
import css from './InputBar.module.css'

export type InputBarProps = ComposerBarProps

export const InputBar = memo(function InputBar({
  useSession, useInput, inputActions, keyboard, addFiles, removeAttachment, resolveDraftAttachments,
  retryFileUpload,
  toggleCommandMenu, stop, t,
  renderSlot, useBusyEnter, useFileUploads, useNotices, useLexicon, useMenuLauncher, useStopShortcut,
  useProjection, useConversation, sessionId, variant, disabled: inert = false, blocked,
  workspacePickerOpen = false, onRequestWorkspace,
  placeholder, accessory, embeddedChrome,
}: InputBarProps) {
  const input = useInput(s => s)
  const notice = useNotices(s => s)
  const busyEnter = useBusyEnter(s => s)
  const nativeStopKeys = useStopShortcut(keys => keys)
  const stopKeys = embeddedChrome ? undefined : nativeStopKeys
  void useLexicon // hook seat stays bound by the inject compartment; text-ref decoration rides the shell's editor transforms
  const commandMenuOpen = useMenuLauncher(source => source === 'command')
  const [activity, setActivity] = useState(false)
  const [optionsOpen, setOptionsOpen] = useState(false)
  const optionsPanelId = useId()
  const optionsVisible = optionsOpen && !activity
  useEffect(() => { setActivity(false); setOptionsOpen(false) }, [sessionId])
  const promptError = useSession(s => s.promptError) ?? null
  const running = useSession(s => s.running) ?? false
  const subagent = useSession(s => s.subagent) ?? null
  const removed = useSession(s => s.removed) ?? false
  // Plan mode swaps the composer placeholder (the projection is the folded
  // host value; owner-prop placeholders — hero, session-unavailable — win).
  const planActive = useProjection('plan', plan => plan !== undefined && (plan.pending ? !plan.active : plan.active))
  // Absent (undefined: no frame yet) and cleared (null) both mean no goal.
  const hasGoal = useProjection('goal', goal => goal != null)
  // Session-maybe: the machine faces are absent together while no session is
  // current; the bar renders the same DOM inert instead of a parallel tree.
  const live = input !== undefined && keyboard !== undefined && inputActions !== undefined
  const draft = input?.draft ?? ''
  const editor = keyboard?.editor ?? null
  const attachments = useMemo(
    () => input === undefined || resolveDraftAttachments === undefined ? [] : resolveDraftAttachments(input.attachmentIds),
    [resolveDraftAttachments, input?.attachmentIds],
  )
  const empty = draft.trim() === '' && attachments.length === 0 && input?.hasExternalContent !== true
  const uploads = useFileUploads(snapshot => snapshot)
  // Send waits for every picked file: uploading and failed drafts both hold
  // the gate (a failed upload is retried or removed, never silently dropped).
  const uploadsPending = attachments.some(
    attachment => attachment.kind === 'file' && uploads[attachment.id]?.status !== 'ready',
  )
  // Transient feedback (opted-in information, errors, image-intake rejections, and
  // prompt failures): the seq keys the Toast so an identical repeated message
  // restarts the hold-then-fade cycle instead of reusing the faded one.
  const [toast, setToast] = useState<{ seq: number; text: string; level: 'info' | 'error' } | null>(null)
  const toastSeq = useRef(0)
  const showToast = useCallback((text: string, level: 'info' | 'error' = 'error') => {
    toastSeq.current += 1
    setToast({ seq: toastSeq.current, text, level })
  }, [])
  const dismissToast = useCallback(() => { setToast(null) }, [])
  // The deployment's image-intake limits (absent while no attachment service
  // is composed — the pre-check below then defers entirely to the host).
  const imageLimits = useProjection('imageLimits')
  // Prompt failures are ordinary failures (no create/attach transaction exists
  // anymore): the toast announces promptError, the draft stays in the machine,
  // and the user resubmits. A remount over a session whose machine still holds
  // an unresolved promptError deliberately re-announces it once — the failure
  // is still pending, and a transient banner is its only surface. Attachment
  // rejections show product copy keyed by the wire reason — whichever domain
  // refused them. Writer contention has localized recovery guidance; other
  // failures retain the diagnostic message and code.
  useEffect(() => {
    if (promptError === null) return
    const { error } = promptError
    if (error.code === 'session/writer-held') {
      showToast(t('error.sessionInUse'))
      return
    }
    showToast(error.code === 'session/attachment-invalid' || error.code === 'subagent/attachment-invalid'
      ? attachmentErrorText(t, error.details.reason, imageLimits)
      : `${error.message} (${error.code})`)
  }, [promptError, showToast, t, imageLimits])
  useEffect(() => {
    if (notice && (notice.level === 'error' || notice.presentation === 'toast')) showToast(notice.text, notice.level)
  }, [notice, showToast])
  const rowRef = useRef<HTMLDivElement | null>(null)
  const optionsButton = useRef<HTMLButtonElement | null>(null)
  useLayoutEffect(() => {
    const row = rowRef.current
    if (row === null) return
    return observeControlRow(row.querySelector<HTMLElement>('[data-composer-toolbar]') ?? row)
  }, [Boolean(embeddedChrome)])
  const cardRef = useRef<HTMLDivElement | null>(null)
  const scrollRef = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    if (!embeddedChrome) return
    const doc = cardRef.current?.ownerDocument
    const collapse = (event: Event): void => {
      if ((event as CustomEvent<{ sessionId: string }>).detail?.sessionId !== sessionId) return
      setOptionsOpen(false)
      keyboard?.dismissPopup()
    }
    doc?.addEventListener('worka:composer-collapse', collapse)
    return () => { doc?.removeEventListener('worka:composer-collapse', collapse) }
  }, [Boolean(embeddedChrome), sessionId, keyboard])
  useLayoutEffect(() => {
    const toolbar = rowRef.current?.querySelector<HTMLElement>('[data-composer-toolbar]')
    if (toolbar) toolbar.inert = !optionsVisible
  }, [optionsVisible, Boolean(embeddedChrome)])

  useEffect(() => {
    if (!optionsVisible) return
    const button = optionsButton.current, row = rowRef.current
    if (!button || !row) return
    const doc = button.ownerDocument
    const frame = doc.defaultView?.frameElement
    const host = frame?.ownerDocument
    const nested = (target: EventTarget | null) => {
      if (!(target instanceof Element)) return false
      // A model search field belongs to the picker's portaled group, outside its list of results.
      for (const trigger of row.querySelectorAll('[aria-haspopup][aria-expanded="true"]')) {
        if (trigger.contains(target)) return true
        const id = trigger.getAttribute('aria-controls')
        if (id && doc.getElementById(id)?.contains(target)) return true
      }
      const popup = target.closest('[role="menu"], [role="listbox"], [role="dialog"]')
      return Boolean(popup && !popup.contains(row))
    }
    const outside = (event: Event) => {
      const target = event.target
      if (target instanceof Node && (row.contains(target) || button.contains(target) || nested(target))) return
      if (event.type === 'focusin' && (target === frame || (target instanceof Node && cardRef.current?.contains(target)))) return
      setOptionsOpen(false)
    }
    const escape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || event.keyCode === 229 || editor?.isComposing() || nested(event.target)) return
      event.preventDefault()
      setOptionsOpen(false)
      button.focus({ preventScroll: true })
    }
    doc.addEventListener('pointerdown', outside, true)
    doc.addEventListener('focusin', outside)
    doc.addEventListener('keydown', escape)
    host?.addEventListener('pointerdown', outside, true)
    host?.addEventListener('focusin', outside)
    return () => {
      doc.removeEventListener('pointerdown', outside, true)
      doc.removeEventListener('focusin', outside)
      doc.removeEventListener('keydown', escape)
      host?.removeEventListener('pointerdown', outside, true)
      host?.removeEventListener('focusin', outside)
    }
  }, [optionsVisible, editor])

  // A continuable child without its live parent cannot accept human input,
  // but its independent Stop below stays available while it runs.
  const continuable = subagent?.address.mode === 'continuable'
  const parentOffline = continuable && subagent.parentAvailable !== true
  // Running input stays free; locked = session removed, the
  // inert no-workspace state, the machine faces absent (no session), or a
  // parent-offline continuable child. An owner block also disables input;
  // adjudicating and submitting render read-only so the draft stays visible.
  const disabled = removed || inert || !live || blocked !== undefined || parentOffline
  const locked = disabled
  // The model seat is the ONE control a block leaves live: every block this
  // contract has is cleared by choosing a model, so locking it too would leave
  // the composer asking for the only thing it prevents. The other reasons to
  // be disabled do lock it — there is no session to choose a model for.
  const modelSeatLocked = removed || inert || !live
  const machineBusy = input?.phase === 'adjudicating' || input?.phase === 'submitting'
  // The no-workspace surface remains the resident DOM node but acts as the
  // existing picker trigger. Message controls stay locked until a Session
  // exists; the trigger itself is read-only rather than disabled so pointer
  // and keyboard users can reach the recovery action.
  const workspaceTrigger = inert && !removed && onRequestWorkspace !== undefined
  const editorDisabled = removed || (locked && !workspaceTrigger)
  const editable = live && !locked && !machineBusy
  const steeringAvailable = subagent === null || subagent.address.mode === 'continuable'
  const canSteerQueue = !locked && !machineBusy && !commandMenuOpen && empty && running && steeringAvailable
    && input.queue.length > 0

  const [composerFocused, setComposerFocused] = useState(false)
  const [composing, setComposing] = useState(false)
  useEffect(() => { setComposing(false) }, [sessionId])
  const [, refreshCandidate] = useState(0)
  const candidateController = useRef(new EmptyCandidateController())
  const candidateDescriptionId = useId()
  const candidate = candidateController.current.update(embeddedChrome?.candidate, {
    scope: sessionId ?? '',
    empty: draft === '' && (input?.attachmentIds.length ?? 0) === 0 && (input?.occurrences?.length ?? 0) === 0 && !input?.hasExternalContent,
    available: live && !locked && !machineBusy && !running && !embeddedChrome?.candidateBlocked && (input?.queue.length ?? 0) === 0
      && (embeddedChrome?.candidate?.validUntil === undefined || embeddedChrome.candidate.validUntil > Date.now()),
    paused: commandMenuOpen || optionsOpen || composing,
    focused: composerFocused,
  })
  useEffect(() => { candidateController.current.reportSuppression() })
  useLayoutEffect(() => {
    if (!candidate) return
    // The first frame renders the command; only the following frame may arm
    // Enter. A key already held down retains its original capture below.
    let nextFrame = 0
    const frame = requestAnimationFrame(() => {
      nextFrame = requestAnimationFrame(() => {
        if (candidateController.current.didPaint(candidate)) candidate.shown?.()
      })
    })
    return () => { cancelAnimationFrame(frame); cancelAnimationFrame(nextFrame) }
  }, [candidate])
  useEffect(() => {
    const deadline = embeddedChrome?.candidate?.validUntil
    if (deadline === undefined) return
    let timer: ReturnType<typeof setTimeout>
    const expire = () => {
      const delay = deadline - Date.now()
      if (delay <= 0) refreshCandidate(value => value + 1)
      else timer = setTimeout(expire, Math.min(delay, 2_147_483_647))
    }
    expire()
    return () => clearTimeout(timer)
  }, [embeddedChrome?.candidate?.validUntil])
  const suppressCandidate = () => { candidateController.current.suppress(); refreshCandidate(value => value + 1) }
  const dismissCandidate = () => { candidateController.current.dismiss(); refreshCandidate(value => value + 1) }
  const deferCandidate = () => { candidateController.current.defer(); refreshCandidate(value => value + 1) }
  useLayoutEffect(() => {
    const card = cardRef.current
    if (!card) return
    // Read the native inputType: React's before-input fallback is derived
    // from text/composition events and does not retain every deletion type.
    const beforeInput = (event: InputEvent) => {
      if (draft === '' && event.inputType.startsWith('delete')) return
      candidateController.current.defer()
      refreshCandidate(value => value + 1)
    }
    card.addEventListener('beforeinput', beforeInput, true)
    return () => { card.removeEventListener('beforeinput', beforeInput, true) }
  }, [draft])
  const submitCandidate = (source: 'click' | 'enter'): boolean => {
    if (!candidate) return false
    if ((source === 'enter' || candidateController.current.enterInProgress) && !candidateController.current.canEnter(candidate)) return true
    // Once the gesture addresses a visible proposal, a stale view must never
    // fall through and send newly arrived attachments/references instead.
    if (!keyboard || running || locked || machineBusy || commandMenuOpen || optionsOpen || composing || editor?.isComposing()
      || candidate.validUntil !== undefined && candidate.validUntil <= Date.now()) return true
    const started = keyboard.submitCandidate(candidate.text, 'queue', source, () => {
      const current = candidateController.current.take(candidate)
      refreshCandidate(value => value + 1)
      return Boolean(current?.consume())
    })
    if (!started) { suppressCandidate(); showToast(t('input.changed')) }
    return true
  }
  const completeCandidate = (): boolean => {
    // Filling the suggestion is ordinary editing, not a send or a staged
    // admission. Do not consume its send receipt or change the session.
    if (!candidate || !candidateController.current.isPainted(candidate) || !keyboard
      || draft !== '' || !editable || running || commandMenuOpen || optionsOpen || composing
      || editor?.isComposing() || candidate.validUntil !== undefined && candidate.validUntil <= Date.now()) return false
    keyboard.paste(candidate.text)
    deferCandidate()
    return true
  }

  useEffect(() => {
    if (input === undefined || inputActions === undefined) return
    if (attachments.length !== input.attachmentIds.length) {
      inputActions.pruneAttachments(attachments.map(attachment => attachment.id))
    }
  }, [attachments, input?.attachmentIds, inputActions])

  // Scroll the draft scrollport the minimum that brings the selection focus
  // into view — the browser's own behavior for typing, performed for the
  // paths where it does not act (programmatic focus with preventScroll, and
  // session switches that land the caret off screen). The live DOM selection
  // is the ruler; no mirror layer exists to consult.
  const revealSelection = (): void => {
    revealDraftSelection(scrollRef)
  }

  // Standalone unlock (mount / session switch) returns focus to the box, and owns the
  // reveal that comes with it. Lexical's focus() suppresses the browser's
  // scroll walk (preventScroll inside), so the reveal in our own scrollport
  // is ours to perform — switching to a longer draft otherwise leaves the
  // caret (restored at the draft's end) off screen.
  const consumedFocusRequest = useRef<string | undefined>(undefined)
  const focusRequest = embeddedChrome?.focusRequest
  useEffect(() => {
    if (locked || editor === null) return
    // Passive embedded binding stays a preview. An accepted New action can
    // focus once, after its own session's resident editor has become available.
    if (embeddedChrome) {
      if (!focusRequest || focusRequest.sessionId !== sessionId || consumedFocusRequest.current === focusRequest.requestId) return
      consumedFocusRequest.current = focusRequest.requestId
    }
    focusDraftEditor(editor, revealSelection)
  }, [locked, sessionId, editor, Boolean(embeddedChrome), focusRequest?.sessionId, focusRequest?.requestId])

  // A persisted draft arrives AFTER the unlock effect: DefaultConversationViews
  // adopts it in its own mount effect, and a parent's mount effect runs after
  // its children's. Reveal when the draft becomes non-empty so a restored long
  // draft does not stay at its head with the caret at its end. This effect does
  // not focus: send-clear, failed-send restore, and first-character transitions
  // must not steal focus from another control the user moved to.
  useEffect(() => {
    if (locked || draft === '') return
    revealSelection()
  }, [draft !== ''])

  // Wheel chaining on the draft scrollport, one lifetime (it is never
  // unmounted — the inert state renders the same element disabled). While the
  // capped box can still move in this direction, keep the native scroll; only
  // at its own edge forward the delta to the active conversation scrollport, so
  // a short draft never traps the gesture and a long draft stays scrollable.
  // Hero mounts have no host and keep native wheel scrolling.
  useEffect(() => {
    return installDraftWheel(scrollRef)
  }, [])

  // Intake pre-check: an addition that would break a projected image limit is
  // refused as a whole batch, announced immediately, and never enters the
  // rail. Only the image subset is limit-checked: generic files carry no
  // client-side size or count limit and upload as soon as they are picked.
  // The host enforces the same image limits at submit for callers that bypass
  // this composer.
  const intakeFiles = useCallback((files: readonly File[], directories?: ReadonlySet<File>): void => {
    if (subagent !== null || addFiles === undefined || files.length === 0) return
    const rejected = ((): string | null => {
      if (imageLimits !== undefined) {
        const mediaTypes = imageLimits.mediaTypes as readonly string[]
        const images = files.filter(file => mediaTypes.includes(file.type))
        const imageAttachments = attachments.filter(attachment => attachment.kind === 'image')
        if (imageAttachments.length + images.length > imageLimits.maxImagesPerMessage) {
          return t('image.tooMany', { count: imageLimits.maxImagesPerMessage })
        }
        if (images.some(file => file.size > imageLimits.maxImageBytes)) {
          return t('image.fileTooLarge', { size: imageSizeText(imageLimits.maxImageBytes) })
        }
        const total = imageAttachments.reduce((sum, attachment) => sum + attachment.file.size, 0)
          + images.reduce((sum, file) => sum + file.size, 0)
        if (total > imageLimits.maxMessageImageBytes) {
          return t('image.totalTooLarge', { size: imageSizeText(imageLimits.maxMessageImageBytes) })
        }
      }
      return addFiles(files, directories)
    })()
    if (rejected !== null) showToast(rejected)
  }, [subagent, addFiles, attachments, imageLimits, showToast, t])

  const canAcceptDrop = subagent === null && !locked && !machineBusy && addFiles !== undefined

  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const onPickFiles = (e: ChangeEvent<HTMLInputElement>): void => {
    const picked = e.target.files === null ? [] : [...e.target.files]
    // Reset so picking the same file again re-fires the change event.
    e.target.value = ''
    if (picked.length > 0) intakeFiles(picked)
  }

  const personMode = embeddedChrome?.personMode === true
  const effectiveBusyEnter = personMode ? 'steer' : busyEnter

  // The keymap handlers read live bar state through this ref so the editor
  // registration survives re-renders without re-arming per keystroke.
  const gate = useRef({
    locked, machineBusy, canSteerQueue, running, steeringAvailable, busyEnter: effectiveBusyEnter,
    intakeFiles, uploadsPending, showToast, t, canAcceptDrop, submitCandidate, completeCandidate, suppressCandidate, deferCandidate,
  })
  gate.current = {
    locked, machineBusy, canSteerQueue, running, steeringAvailable, busyEnter: effectiveBusyEnter,
    intakeFiles, uploadsPending, showToast, t, canAcceptDrop, submitCandidate, completeCandidate, suppressCandidate, deferCandidate,
  }

  useEffect(() => {
    if (keyboard === undefined) return
    return installDraftFilePicker(keyboard, gate, fileInputRef)
  }, [keyboard])

  useEffect(() => {
    if (editor === null || keyboard === undefined) return
    return installDraftKeymap(editor, keyboard, gate)
  }, [editor, keyboard])

  // Button presses steal focus from the editor; suppress at mousedown so
  // typing continues seamlessly. Lexical's focus() carries preventScroll and
  // restores the previous selection, so no reveal is needed: the caret has
  // not moved, and the next keystroke gets the browser's native one.
  const keepFocus = (e: MouseEvent<HTMLButtonElement>): void => {
    keepDraftFocus(e, editor)
  }

  const onToggleCommandMenu = (): void => {
    if (keyboard === undefined) return
    // The menu is a combobox over the editor, so the keyboard has to be there
    // before the launcher opens it: activating the button from the keyboard
    // leaves focus on the button, and restoring it afterwards would re-track an
    // empty draft and close the menu again.
    if (editor !== null) focusDraftEditor(editor, revealSelection)
    toggleCommandMenu?.(keyboard.caretSpan())
  }

  // The no-session Workspace trigger: the resident editable div acts as the
  // picker trigger for keyboard users (no editor is bound in this state).
  const onWorkspaceKeyDown = (e: KeyboardEvent<HTMLDivElement>): void => {
    if (!workspaceTrigger) return
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault()
      onRequestWorkspace()
    }
  }

  // An ordinary running session keeps Stop while the composer is empty or
  // owner-blocked; an actionable draft gets the busy Send action, delivered
  // through the same mode plain Enter resolves to. The label names that mode
  // only when the click would deliver a plain message right now — an enabled
  // button (no pending upload) over a non-empty draft that is neither a
  // claimed command nor a `/` line headed for adjudication — so it never
  // describes a delivery the click cannot or does not perform; every other
  // state keeps plain Send. A continuable child keeps Send primary and
  // exposes Stop independently.
  const primaryStops = !personMode && running && subagent === null && (empty || blocked !== undefined)
  // Disabled native buttons may omit mouseleave; their tooltip must close from state.
  const primaryDisabled = primaryStops ? stop === undefined : (empty && !candidate) || disabled || machineBusy || uploadsPending
  const interruptible = !personMode && running && continuable
  const primarySubmitMode = resolveSubmitMode(effectiveBusyEnter, running, 'enter', steeringAvailable)
  const plainMessageDraft = !empty && input?.phase === 'plain' && !draft.trimStart().startsWith('/')
  const primaryLabel = primaryStops
    ? t('input.stop')
    : running && steeringAvailable && !disabled && !uploadsPending && plainMessageDraft
      ? t(primarySubmitMode === 'steer' ? 'input.send.steer' : 'input.send.queue')
      : t('input.send')
  const onPrimary = (): void => {
    if (primaryStops) {
      stop?.()
      return
    }
    if (submitCandidate('click')) return
    if (keyboard === undefined) return // absent machine: the button is disabled
    /* v8 ignore next -- defensive: the primary button is disabled for empty, disabled, and pending-upload states. */
    if (!empty && !disabled && !machineBusy && !uploadsPending) keyboard.submit(primarySubmitMode, 'click')
  }

  // Claim ghost hint: rendered by CSS as generated content after the last
  // paragraph while the claim's args are blank (a hint implies a single-line
  // token draft). The translated per-command hint wins over the claim's own.
  const claimActive = (input?.phase === 'claimed' || input?.phase === 'submitting')
    && input.claim !== undefined && draft.startsWith(input.claim.token)
  const rawHint = claimActive && input.claim.hint !== undefined
    && draft.slice(input.claim.token.length).trim() === ''
    ? input.claim.hint
    : null
  const hint = ((): string | null => {
    if (rawHint === null) return null
    const commandName = input?.claim?.name ?? ''
    const hintKey = `hint.${commandName === 'goal' && hasGoal ? 'goal.active' : commandName}`
    // Dynamic lookup by claimed command name: unknown commands miss the
    // dictionary and keep the machine's own hint, so the call is wide.
    const translated = (t as Translate)(hintKey)
    return translated !== hintKey ? translated : rawHint
  })()

  // The embedded bar remains visible when messages are folded away. Read the
  // same live session fact as Stop, so a previous turn cannot leave a stale hint.
  const runningPlaceholder = useComposerProgress(useConversation, Boolean(embeddedChrome && !personMode && running && !disabled), t)
  const placeholderText = runningPlaceholder ?? candidate?.text ?? placeholder ?? (parentOffline
    ? t('placeholder.parentOffline')
    : disabled
      ? t('placeholder.unavailable')
      // The steer hint deliberately outranks the plan placeholder:
      // while it shows, the whole-queue gesture is genuinely available
      // (the gate never consults plan mode), so the actionable hint wins.
      : canSteerQueue
        ? t('placeholder.steerQueue')
        : planActive ? t('placeholder.plan') : t('placeholder.default'))

  const tools = (
    <div className={css.tools} data-composer-tools={embeddedChrome ? '' : undefined} hidden={activity && !embeddedChrome}>
      {/* A chosen host destination dismisses its options. */}
      {embeddedChrome?.options !== undefined && <div style={{ display: 'contents' }} onClick={event => {
        if ((event.target as Element).closest('button')) setOptionsOpen(false)
      }}>{embeddedChrome.options}</div>}
      <Tooltip label={t('input.commands')} side="top" delayMs={500}>
        <button
          type="button"
          className={css.add}
          aria-label={t('input.commands')}
          aria-haspopup="listbox"
          aria-expanded={commandMenuOpen}
          disabled={locked || toggleCommandMenu === undefined}
          onMouseDown={keepFocus}
          onClick={onToggleCommandMenu}
        >
          <IconPlusOutlineMedium size={14} />
        </button>
      </Tooltip>
      {embeddedChrome?.tools}
      <input
        ref={fileInputRef}
        type="file"
        multiple
        disabled={subagent !== null}
        hidden
        onChange={onPickFiles}
      />
      <div className={css.modes}>
        {sessionId === undefined ? null : renderSlot('conversation.input.permission', { locked })}
        {sessionId === undefined ? null : renderSlot('conversation.input.plan', { locked })}
      </div>
      {input === undefined || sessionId === undefined
        ? null
        : renderSlot('conversation.input.left', {})}
    </div>
  )
  const standardControls = (
    <div className={css.standardControls} data-composer-standard={embeddedChrome ? '' : undefined} hidden={activity && !embeddedChrome}>
      {input === undefined || sessionId === undefined
        ? null
        : renderSlot('conversation.input.right', {})}
      {sessionId === undefined ? null : renderSlot('conversation.input.model', { locked: modelSeatLocked })}
    </div>
  )

  return (
    <div className={clsx(css.root, embeddedChrome && css.embedded, variant === 'hero' && css.hero)}>
      {toast !== null && (
        <Toast
          key={toast.seq}
          text={toast.text}
          icon={toast.level === 'error' ? <IconWarningOutlineRegular /> : undefined}
          anchor={cardRef.current}
          onDone={dismissToast}
        />
      )}
      {notice?.level === 'info' && notice.presentation !== 'toast' && (
        <div className={css.notice} role="status">
          {notice.text}
        </div>
      )}
      {/* Trigger clicks land on the card, not the editor: the toolbar row's
          disabled controls swallow clicks otherwise (the CSS state disarms
          their pointer events), so the WHOLE capsule is the pick target.
          pointerdown stops here so the Menu's outside-close cannot race the
          click's reopen (close-then-open flickers the chip's open echo). */}
      <div
        ref={cardRef}
        className={clsx(css.card, workspaceTrigger && css.cardWorkspaceTrigger)}
        data-composer-card
        data-has-candidate={Boolean(candidate) || undefined}
        data-has-draft={Boolean(embeddedChrome && draft) || undefined}
        onFocusCapture={() => setComposerFocused(true)}
        onKeyDownCapture={event => {
          if (event.key === 'Enter' && !event.repeat) candidateController.current.beginEnter()
          if (event.key === 'Escape' && candidate) dismissCandidate()
        }}
        onKeyUpCapture={event => { if (event.key === 'Enter') candidateController.current.endEnter() }}
        onCompositionStartCapture={() => { setComposing(true); deferCandidate() }}
        onCompositionEndCapture={() => setComposing(false)}
        onBlurCapture={event => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
            setComposerFocused(false); candidateController.current.endEnter()
          }
        }}
        data-has-attachments={attachments.length > 0 || undefined}
        data-options-open={optionsVisible || undefined}
        onClick={workspaceTrigger ? onRequestWorkspace : undefined}
        onPointerDown={workspaceTrigger ? (e) => { e.stopPropagation() } : undefined}
      >
        <div className={css.body} data-composer-body>
          {embeddedChrome && <div className={css.identity}>{embeddedChrome.leading}</div>}
          {sessionId !== undefined && (
            <div className={css.overlayAnchor}>{renderSlot('conversation.input.overlay', {})}</div>
          )}
          {accessory !== undefined && <div className={css.accessory}>{accessory}</div>}
          <div className={css.attachments} data-composer-attachments>{renderSlot('conversation.input.attachments', {
            attachments,
            canAcceptDrop,
            onAddFiles: intakeFiles,
            onRemoveAttachment: (id) => { removeAttachment?.(id) },
            uploads,
            onRetryFile: (id) => { retryFileUpload?.(id) },
            dropLimits: imageLimits === undefined ? undefined : {
              count: imageLimits.maxImagesPerMessage,
              size: imageSizeText(imageLimits.maxImageBytes),
            },
          })}</div>
          {/* One scrollport, one text surface: the contenteditable grows with
              its content and .scroll — capped at 14 lines in CSS — is the only
              thing that scrolls. Chips are decorator portals inside the same
              surface, so wrapping, caret geometry, and scrolling are the
              browser's own. */}
          <DraftEditor
            classNames={css}
            editor={editor}
            scrollRef={scrollRef}
            editable={editable}
            editorDisabled={editorDisabled}
            phase={input?.phase ?? 'inert'}
            placeholderText={placeholderText}
            running={runningPlaceholder !== undefined}
            ariaLabel={workspaceTrigger ? t('hero.chooseWorkspace') : embeddedChrome?.ariaLabel ?? placeholder ?? t('placeholder.default')}
            candidateDescriptionId={candidate ? candidateDescriptionId : undefined}
            workspaceTrigger={workspaceTrigger}
            workspacePickerOpen={workspacePickerOpen}
            onWorkspaceKeyDown={onWorkspaceKeyDown}
            hint={hint}
            showPlaceholder={draft === '' && (attachments.length === 0 || Boolean(embeddedChrome)) && !input?.hasExternalContent && !claimActive}
          />
          {candidate && embeddedChrome?.candidateHint && <span className={css.candidateHint} role="note">{embeddedChrome.candidateHint}</span>}
          {embeddedChrome && <span className={css.lineHint} aria-hidden="true">{t('input.newlineHint')}</span>}
          <div ref={embeddedChrome ? undefined : rowRef} className={css.row}>
            {!embeddedChrome && tools}
            <div className={clsx(css.trailing, activity && css.trailingActive)} data-composer-actions={embeddedChrome ? '' : undefined}>
              {embeddedChrome && <div className={css.hostActions}>{embeddedChrome.actions}<button ref={optionsButton} type="button" className={css.options} aria-label={t('input.options')} title={t('input.options')} aria-controls={optionsPanelId} aria-expanded={optionsVisible} onClick={() => setOptionsOpen(value => !value)}><IconEllipsisOutlineRegular size={16} /></button></div>}
              {!embeddedChrome && standardControls}
              {input === undefined || sessionId === undefined ? null : <div className={activity ? css.activityExpanded : css.activity}>
                {renderSlot('conversation.input.activity', { locked, onActiveChange: setActivity })}
              </div>}
              {interruptible && (
                <Tooltip label={t('input.stop')} shortcutKeys={stopKeys} side="top" delayMs={500} disabled={stop === undefined}>
                  <button
                    type="button"
                    className={css.primary}
                    data-composer-primary=""
                    aria-label={t('input.stop')}
                    disabled={stop === undefined}
                    onMouseDown={keepFocus}
                    onClick={stop}
                  >
                    <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden>
                      <rect x="3" y="3" width="10" height="10" rx="3" fill="currentColor" />
                    </svg>
                  </button>
                </Tooltip>
              )}
              {embeddedChrome?.primary !== undefined && empty && !interruptible ? embeddedChrome.primary : <Tooltip label={primaryStops ? t('input.stop') : primaryLabel} shortcutKeys={primaryStops ? stopKeys : undefined} side="top" delayMs={500} disabled={primaryDisabled}>
                <button
                  type="button"
                  className={css.primary}
                  data-composer-primary=""
                  aria-label={primaryLabel}
                  disabled={primaryDisabled}
                  onMouseDown={keepFocus}
                  onClick={onPrimary}
                >
                  {primaryStops ? (
                    <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden>
                      <rect x="3" y="3" width="10" height="10" rx="3" fill="currentColor" />
                    </svg>
                  ) : embeddedChrome ? (
                    <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" strokeWidth="2.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M12 19V5m-6.5 6.5L12 5l6.5 6.5" /></svg>
                  ) : (
                    <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden>
                      <path d="M8.3125 0.980183C8.66767 1.0531 8.97902 1.20418 9.2627 1.43233C9.48724 1.61297 9.73029 1.85793 9.97949 2.10714L14.707 6.83468L13.293 8.24874L9 3.95577V15.0417H7V3.95577L2.70703 8.24874L1.29297 6.83468L6.02051 2.10714C6.26971 1.85793 6.51277 1.61297 6.7373 1.43233C6.97662 1.23986 7.28445 1.04402 7.6875 0.980183C7.8973 0.947006 8.1031 0.95516 8.3125 0.980183Z" fill="currentColor" />
                    </svg>
                  )}
                </button>
              </Tooltip>}
            </div>
          </div>
        </div>
        {embeddedChrome && <div ref={rowRef} id={optionsPanelId} data-composer-options-panel="" role="group" aria-label={t('input.options')} className={css.optionsPanel} data-open={optionsVisible || undefined} aria-hidden={!optionsVisible}>
          <div className={css.toolbar} data-composer-toolbar>{tools}{standardControls}</div>
        </div>}
      </div>
      <div className={css.dock}>
        {!embeddedChrome && variant === 'composer' && input !== undefined && sessionId !== undefined
          ? renderSlot('conversation.composer.dock', {})
          : null}
        {/* Worka's embedded chat has no room for the usage line; it stays in the standalone composer. */}
        {activity || embeddedChrome ? null : <ContextMeter useProjection={useProjection} t={t} />}
      </div>
    </div>
  )
})
