import { ui } from './ui-copy';
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CodeFile, CodeState, JsonValue, NoteDetail, NoteSummary } from './api';
import type { ManagementTab } from './note-detail-navigation';
import type { NoteDetailModalProps } from './use-note-detail-controller';
import { ResourceClientContext } from './runtime-contexts';
import { errorMessage } from './view-model';
import { useWorkbenchOnline } from './use-workbench-availability';
import { useWorkbenchClient } from './connection-context';
import { defaultWorkbenchClient } from './api';
import { persistentFrontendDrafts, type FrontendDraftScope } from './persistent-frontend-drafts';
import type { DraftCheckpoint } from './frontend-draft-recovery';
import { sameContentIdentity } from './startup-context';
import { getStartupState } from './startup-state';

const MANAGEMENT_DRAFT_VERSION = 'management-editors-v1';
class ManagementRecoveryError extends Error {}
const recoveryMessage = (cause: unknown) => cause instanceof ManagementRecoveryError ? cause.message : ui('本机编辑恢复暂不可用，请先保留当前内容。');

/** Owns edit buffers, baselines and async save/load fencing, independently of navigation. */
export function useNoteDetailEditing({ noteId, open, managing, tab, noteFromSnapshot, onMutation, onToast }: Pick<NoteDetailModalProps, 'noteId' | 'open' | 'onMutation' | 'onToast'> & { managing: boolean; tab: ManagementTab; noteFromSnapshot?: NoteSummary }) {
  const online = useWorkbenchOnline();
  const client = useWorkbenchClient();
  const draftScope = useMemo<FrontendDraftScope | undefined>(() => {
    const identity = client.getContentIdentity(), desktopId = noteFromSnapshot?.desktopId ?? client.getDesktopId();
    return identity && desktopId ? { identity: { ...identity }, desktopId, noteId, area: 'management' } : undefined;
  }, [client, noteId]);
  const [draftRecoveryError, setDraftRecoveryError] = useState<string | null>(null);
  const reportedGuard = useRef({ configDirty: false, contentDirty: false, contentSaving: false });
  const [configDirty, renderConfigDirty] = useState(false);
  const [contentDirty, renderContentDirty] = useState(false);
  const [contentSaving, renderContentSaving] = useState(false);
  // Message ordering must update admission before React chooses when to render.
  const setConfigDirty = useCallback((value: boolean) => { reportedGuard.current.configDirty = value; renderConfigDirty(value); }, []);
  const setContentDirty = useCallback((value: boolean) => { reportedGuard.current.contentDirty = value; renderContentDirty(value); }, []);
  const setContentSaving = useCallback((value: boolean) => { reportedGuard.current.contentSaving = value; renderContentSaving(value); }, []);
  const [savingState, setSavingState] = useState(false);
  const [savingCode, setSavingCode] = useState(false);
  const [detail, setDetail] = useState<NoteDetail | null>(null);
  const detailValue = useRef(detail); detailValue.current = detail;
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [stateDraft, setStateDraft] = useState("");
  const [stateError, setStateError] = useState<string | null>(null);
  const [codeFiles, setCodeFiles] = useState<CodeFile[]>([]);
  const [selectedFile, setSelectedFile] = useState(0);
  const [codeDirty, setCodeDirty] = useState(false);
  const resourceHost = useContext(ResourceClientContext);
  const generation = useRef(0);
  const loadSerial = useRef(0);
  const stateEdit = useRef<{ dirty: boolean; edits: number; saving: boolean; revision?: string; baseline?: string; storeRef?: string; superseded?: Set<string> }>({ dirty: false, edits: 0, saving: false });
  const codeEdit = useRef<{ dirty: boolean; edits: number; saving: boolean; version?: string; baseline?: CodeFile[]; superseded?: Set<string> }>({ dirty: false, edits: 0, saving: false });
  const stateValue = useRef(stateDraft); stateValue.current = stateDraft;
  const codeValue = useRef(codeFiles); codeValue.current = codeFiles;
  type RecoveryOwner = { ready: Promise<void>; failed: boolean; sequence: number; generation: string; scope: FrontendDraftScope; active(): boolean };
  const recoveryOwner = useRef<RecoveryOwner | undefined>(undefined);
  const recoveryMessages = useRef(new Map<string, string>());
  const reportRecovery = (key: string, message?: string) => {
    if (message) recoveryMessages.current.set(key, message); else recoveryMessages.current.delete(key);
    setDraftRecoveryError([...recoveryMessages.current.values()][0] ?? null);
  };
  const prepareDraftRecovery = (): RecoveryOwner | undefined => {
    if (!draftScope) return;
    if (recoveryOwner.current) return recoveryOwner.current;
    const currentGeneration = generation.current, stateOwner = stateEdit.current, codeOwner = codeEdit.current;
    const current = () => currentGeneration === generation.current;
    const active = () => sameContentIdentity(client.getContentIdentity(), draftScope.identity)
      && (client !== defaultWorkbenchClient || getStartupState().phase !== 'blocked');
    const owner: RecoveryOwner = { ready: Promise.resolve(), failed: false, sequence: 0, generation: crypto.randomUUID(), scope: draftScope, active };
    recoveryOwner.current = owner;
    owner.ready = Promise.resolve().then(async () => {
      const recovery = persistentFrontendDrafts();
      const [state, code] = await Promise.all(['state', 'code'].map(key => recovery.recover(draftScope, MANAGEMENT_DRAFT_VERSION, key, active)));
      if (state && ('foreign' in state || typeof state.value !== 'object' || !state.value || Array.isArray(state.value)
        || typeof state.value.text !== 'string' || typeof state.value.storeRef !== 'string' || typeof state.baseline !== 'object' || !state.baseline || Array.isArray(state.baseline)
        || typeof state.baseline.text !== 'string' || typeof state.revision !== 'string')) throw new ManagementRecoveryError(ui('已保存的状态编辑无法恢复，请保留当前页面并重试。'));
      if (code && ('foreign' in code || !Array.isArray(code.value) || !Array.isArray(code.baseline)
        || ![...code.value, ...code.baseline].every(file => file && typeof file === 'object' && !Array.isArray(file) && typeof file.path === 'string' && typeof file.content === 'string')
        || (code.revision !== undefined && typeof code.revision !== 'string'))) throw new ManagementRecoveryError(ui('已保存的代码编辑无法恢复，请保留当前页面并重试。'));
      if (state && stateOwner.edits || code && codeOwner.edits) throw new ManagementRecoveryError(ui('已有保存的编辑，但你已开始输入；当前输入未被覆盖，请先复制后重新打开恢复。'));
      if (!current()) return;
      if (state && !('foreign' in state)) {
        const value = state.value as { text: string; storeRef: string }, baseline = state.baseline as { text: string };
        stateOwner.revision = state.revision as string; stateOwner.baseline = baseline.text; stateOwner.storeRef = value.storeRef; stateOwner.dirty = true;
        stateValue.current = value.text; setStateDraft(value.text);
      }
      if (code && !('foreign' in code)) {
        codeOwner.version = code.revision as string | undefined; codeOwner.baseline = code.baseline as unknown as CodeFile[]; codeOwner.dirty = true;
        codeValue.current = code.value as unknown as CodeFile[]; setCodeFiles(codeValue.current); setCodeDirty(true);
      }
      reportRecovery('read');
    }).catch(cause => { owner.failed = true; if (current()) reportRecovery('read', recoveryMessage(cause)); });
    return owner;
  };
  const persistDraft = async (key: 'state' | 'code', checkpoint: DraftCheckpoint | null): Promise<boolean> => {
    const owner = prepareDraftRecovery();
    if (!owner) return true;
    const sequence = ++owner.sequence, currentGeneration = generation.current;
    try {
      await owner.ready;
      if (owner.failed) return false;
      const recovery = persistentFrontendDrafts();
      const reply = checkpoint
        ? await recovery.save(owner.scope, MANAGEMENT_DRAFT_VERSION, owner.generation, key, sequence, checkpoint, owner.active)
        : await recovery.clear(owner.scope, MANAGEMENT_DRAFT_VERSION, owner.generation, key, sequence, owner.active);
      if (!reply.accepted) throw new ManagementRecoveryError(ui('本机草稿保存未确认，请重试。'));
      if (currentGeneration === generation.current) reportRecovery(key);
      return true;
    } catch (cause) {
      if (currentGeneration === generation.current) reportRecovery(key, recoveryMessage(cause));
      return false;
    }
  };
  const persistState = (text = stateValue.current) => {
    const edit = stateEdit.current;
    return persistDraft('state', !edit.dirty ? null : { version: 1, key: 'state', value: { text, storeRef: edit.storeRef ?? detail?.storeRef ?? '' },
      baseline: { text: edit.baseline ?? '' }, ...(edit.revision ? { revision: edit.revision } : {}), uncertain: false });
  };
  const persistCode = (files = codeValue.current) => {
    const edit = codeEdit.current;
    return persistDraft('code', !edit.dirty ? null : { version: 1, key: 'code', value: files as unknown as DraftCheckpoint['value'],
      baseline: (edit.baseline ?? []) as unknown as DraftCheckpoint['baseline'], ...(edit.version ? { revision: edit.version } : {}), uncertain: false });
  };
  const retryDraftRecovery = async () => {
    if (recoveryOwner.current?.failed) recoveryOwner.current = undefined;
    const owner = prepareDraftRecovery(); if (owner) await owner.ready;
    if (owner?.failed) return;
    await Promise.all([persistState(), persistCode()]);
  };
  const acceptDetail = useCallback((next: NoteDetail) => {
    if (next.stateRevision && stateEdit.current.superseded?.has(next.stateRevision)) return;
    setDetail(current => ({...next, code:resourceHost?.get<CodeState>('code.get',{noteId}).get().value??current?.code}));
    if (!stateEdit.current.dirty && !stateEdit.current.saving) {
      stateEdit.current.revision = next.stateRevision;
      stateEdit.current.baseline = JSON.stringify(next.state ?? next.content ?? {}, null, 2);
      stateEdit.current.storeRef = next.storeRef;
      setStateDraft(JSON.stringify(next.state ?? next.content ?? {}, null, 2));
    }
  }, [resourceHost,noteId]);
  const acceptCode = useCallback((code: CodeState) => {
    if (code.sourceVersion && codeEdit.current.superseded?.has(code.sourceVersion)) return;
    setDetail(current => current ? {...current,code} : current);
    if (!codeEdit.current.dirty && !codeEdit.current.saving) {
      codeEdit.current.version = code.sourceVersion;
      codeEdit.current.baseline = code.files ?? [];
      const files=code.files??[];
      setCodeFiles(files);
      setSelectedFile(index=>Math.min(index,Math.max(0,files.length-1)));
      setCodeDirty(false);
    }
  }, []);
  // The controller may be reused without a React key. Invalidate the previous
  // note before passive subscriptions or pending operations can update it.
  useLayoutEffect(() => {
    generation.current++;
    recoveryOwner.current = undefined; recoveryMessages.current.clear(); setDraftRecoveryError(null);
    stateEdit.current = { dirty: false, edits: 0, saving: false };
    codeEdit.current = { dirty: false, edits: 0, saving: false };
    setDetail(null);
    setLoading(true);
    setError(null);
    setStateDraft('');
    setStateError(null);
    setCodeFiles([]);
    setSelectedFile(0);
    setCodeDirty(false);
    setConfigDirty(false);
    setContentDirty(false);
    setContentSaving(false);
    setSavingState(false);
    setSavingCode(false);
    return () => { generation.current++; };
  }, [noteId, client]);
  useEffect(() => { if (open && managing && online) prepareDraftRecovery(); }, [noteId, client, open, managing, online]);
  useEffect(() => {
    if (!online || !resourceHost || !open || (!managing && noteFromSnapshot?.viewUrl)) return;
    const resource = resourceHost.get<NoteDetail>('note.detail', { noteId });
    const scope = generation.current;
    let active = true;
    const stop = resource.subscribe(() => {
      if (!active || scope !== generation.current) return;
      const state = resource.get();
      setLoading(state.loading);
      setError(state.error ? errorMessage(state.error) : null);
      if (state.value) acceptDetail(state.value);
    });
    return () => { active = false; stop(); };
  }, [online,noteId,open,managing,noteFromSnapshot?.viewUrl,resourceHost,acceptDetail]);
  useEffect(() => {
    if (!online || !open || !managing || tab !== 'code' || !resourceHost) return;
    const resource = resourceHost.get<CodeState>('code.get', { noteId });
    const scope = generation.current;
    let active = true;
    const stop = resource.subscribe(() => {
      if (!active || scope !== generation.current) return;
      const state = resource.get();
      if (state.value) acceptCode(state.value);
      if (state.error) setError(errorMessage(state.error));
    });
    return () => { active = false; stop(); };
  }, [online,noteId,open,managing,tab,resourceHost,acceptCode]);
  const load = async () => {
    const scope = generation.current;
    const serial = ++loadSerial.current;
    const current = () => scope === generation.current && serial === loadSerial.current;
    try {
      if (!resourceHost) return;
      const next = await resourceHost.get<NoteDetail>('note.detail', { noteId }).read(true);
      if (!current()) return;
      acceptDetail(next);
      if (tab === 'code') {
        const code = await resourceHost.get<CodeState>('code.get', { noteId }).read(true);
        if (current()) acceptCode(code);
      }
    } catch (cause) { if (current()) setError(errorMessage(cause)); }
  };
  const acceptCommittedState = (submittedEdit: number) => {
    // A response acknowledges only the draft submitted with that request.
    // Later edits keep their contents, but use the newly committed base.
    stateEdit.current.dirty = stateEdit.current.edits !== submittedEdit;
    const current = resourceHost?.get<NoteDetail>('note.detail', { noteId }).get().value;
    if (current) {
      stateEdit.current.revision = current.stateRevision;
      stateEdit.current.baseline = JSON.stringify(current.state ?? current.content ?? {}, null, 2);
      acceptDetail(current);
    }
  };

  const saveState = async () => {
    const scope = generation.current, recovery = prepareDraftRecovery();
    if (recovery) await recovery.ready;
    if (scope !== generation.current || recovery?.failed) return;
    const edit = stateEdit.current;
    if (edit.saving) return;
    const submittedText = stateValue.current, currentDetail = detailValue.current;
    setStateError(null);
    let value: JsonValue;
    try { value = JSON.parse(submittedText) as JsonValue; }
    catch { setStateError(ui("状态必须是有效的 JSON")); return; }
    if (!currentDetail?.storeRef) { setStateError(ui("这张便笺没有可写的状态引用")); return; }
    if (!edit.revision) { setStateError(ui("状态版本尚未就绪，请刷新后再保存。")); return; }
    if (edit.storeRef && edit.storeRef !== currentDetail.storeRef) { setStateError(ui('状态引用已改变，请保留当前编辑并重新核对。')); return; }
    const revision = edit.revision;
    const submittedEdit = edit.edits;
    edit.saving = true;
    setSavingState(true);
    try {
      if (!await persistState(submittedText) || scope !== generation.current) return;
      const result = await onMutation("note.update", { noteId, stateRef: currentDetail.storeRef, value, baseRevision: revision }, `save-state:${noteId}`);
      if (scope !== generation.current) return;
      // Committed writes supersede any reload that started before this fence.
      loadSerial.current++;
      edit.saving = false;
      if (result && typeof result === 'object' && 'revision' in result && typeof result.revision === 'string') {
        (edit.superseded ??= new Set()).add(revision);
        edit.revision = result.revision;
        edit.baseline = JSON.stringify(value, null, 2);
        edit.dirty = edit.edits !== submittedEdit;
        setDetail(current => current ? { ...current, state: value, stateRevision: result.revision as string } : current);
        if (!edit.dirty) setStateDraft(JSON.stringify(value, null, 2));
      } else acceptCommittedState(submittedEdit);
      await persistState();
      if (scope !== generation.current) return;
      onToast(ui("已保存"));
    } catch (cause) {
      if (scope === generation.current && edit.edits === submittedEdit) setStateError(errorMessage(cause));
    } finally { edit.saving = false; if (scope === generation.current) setSavingState(false); }
  };

  const saveCode = async () => {
    const scope = generation.current, recovery = prepareDraftRecovery();
    if (recovery) await recovery.ready;
    if (scope !== generation.current || recovery?.failed) return;
    const edit = codeEdit.current;
    if (edit.saving) return;
    const submittedFiles = codeValue.current;
    const submittedEdit = edit.edits;
    edit.saving = true;
    setSavingCode(true);
    try {
      if (!await persistCode(submittedFiles) || scope !== generation.current) return;
      const result = await onMutation("code.save", { noteId, files: submittedFiles, sourceVersion: edit.version }, `save-code:${noteId}`);
      if (scope !== generation.current) return;
      // Committed writes supersede any reload that started before this fence.
      loadSerial.current++;
      edit.saving = false;
      edit.dirty = edit.edits !== submittedEdit;
      setCodeDirty(edit.dirty);
      const current = resourceHost?.get<CodeState>('code.get', { noteId }).get().value;
      if (result && typeof result === 'object' && 'sourceVersion' in result && typeof result.sourceVersion === 'string') {
        if (edit.version) (edit.superseded ??= new Set()).add(edit.version);
        edit.version = result.sourceVersion;
        edit.baseline = submittedFiles;
        setDetail(current => current ? { ...current, code: { ...current.code, sourceVersion: result.sourceVersion as string, candidateVersion: 'candidateVersion' in result ? result.candidateVersion as string : undefined, files: submittedFiles } } : current);
      } else if (current) {
        edit.version = current.sourceVersion;
        edit.baseline = current.files ?? [];
        acceptCode(current);
      }
      await persistCode();
      if (scope !== generation.current) return;
      onToast(ui("候选已保存并预览"));
    } catch { /* parent has surfaced the concrete error */ }
    finally { edit.saving = false; if (scope === generation.current) setSavingCode(false); }
  };

  const activateCode = async () => {
    const scope = generation.current, recovery = prepareDraftRecovery();
    if (recovery) await recovery.ready;
    if (scope !== generation.current || recovery?.failed || codeEdit.current.dirty || codeEdit.current.saving) return;
    try {
      await onMutation("code.activate", { noteId, version: detailValue.current?.code?.candidateVersion }, `activate-code:${noteId}`);
      onToast(ui("候选已启用"));
    } catch { /* parent has surfaced the concrete error */ }
  };

  const originalState = useMemo(() => JSON.stringify(detail?.state ?? detail?.content ?? {}, null, 2), [detail?.state, detail?.content]);
  const hasUnsavedChanges = contentDirty || contentSaving || codeDirty || stateEdit.current.dirty || configDirty || savingState || savingCode || Boolean(detail && stateDraft !== originalState);
  const changeState = (value: string) => {
    stateEdit.current.edits++;
    stateEdit.current.dirty = stateEdit.current.saving || value !== JSON.stringify(detail?.state ?? detail?.content ?? {}, null, 2);
    if (!stateEdit.current.dirty) stateEdit.current.revision = detail?.stateRevision;
    stateValue.current = value;
    setStateDraft(value);
    setStateError(null);
    void persistState(value);
  };
  const changeCode = (content: string) => {
    codeEdit.current.edits++;
    codeEdit.current.dirty = true;
    const files = codeValue.current.map((file, index) => index === selectedFile ? { ...file, content } : file);
    codeValue.current = files; setCodeFiles(files);
    setCodeDirty(true);
    void persistCode(files);
  };
  const cancelLoad = useCallback(() => {
    generation.current++;
    loadSerial.current++;
    setLoading(false);
  }, []);
  const readGuards = useCallback(() => ({
    dirty: reportedGuard.current.configDirty || reportedGuard.current.contentDirty || stateEdit.current.dirty || codeEdit.current.dirty,
    saving: reportedGuard.current.contentSaving || stateEdit.current.saving || codeEdit.current.saving,
  }), []);
  return { detail, loading, error, draftRecoveryError, retryDraftRecovery, readGuards, configDirty, setConfigDirty, contentDirty, setContentDirty, contentSaving, setContentSaving, saving: contentSaving || savingState || savingCode, hasUnsavedChanges, stateDraft, stateError, stateRevision: stateEdit.current.revision, changeState, codeFiles, selectedFile, setSelectedFile, codeDirty, changeCode, load, cancelLoad, saveState, saveCode, activateCode };
}
