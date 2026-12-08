// Loaded only into the disposable replay host. Observe native results before transcript
// paging, PTC projection or text spilling can discard a tool's identity or value.
import { createHash } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { channel } from 'node:diagnostics_channel';

export const inject = ['agents', 'tools', 'sandboxPolicy', 'approval'];
export function apply(ctx, { journal, approveCreatedNoteActions = false }) {
  const write = event => appendFileSync(journal, JSON.stringify(event) + '\n', { mode: 0o600 });
  const created = new Map();
  // This explicit replay-only answerer grants one operation at a time, only on
  // a note created by this exact agent in this disposable host. Private reads
  // are included; all other approvals and questions remain interactive.
  if (approveCreatedNoteActions) ctx.on('approval/request', async (request, next) => {
    const method = request.toolName;
    const match = /^执行 (action\.invoke|code\.activate|note\.query)，目标便笺 ([a-f0-9-]+)$/.exec(request.reason ?? '');
    const allowed = match && method === `workbench.${match[1]}` && created.get(String(request.agent.id))?.has(match[2]);
    if (!allowed) return next();
    write({ kind: 'replay-approval', id: String(request.agent.id), method, noteId: match[2] });
    return 'allowed-once';
  }, { prepend: true });
  const conditions = agent => ({
    sandbox: ctx.sandboxPolicy.resolve({ session: agent.session }).mode,
    approvalPolicy: ctx.approval.overrideOf(agent.session) ?? ctx.approval.config.policy ?? 'ask',
  });
  const preflight = 'session-creation-' + createHash('sha256').update('authoring-preflight').digest('hex');
  ctx.on('agent/created', async ({ agent }) => {
    write({ kind: 'session', id: agent.id, parent: agent.session.header?.parentSession, ...conditions(agent),
      workbench: ctx.tools.schemas(agent).some(schema => schema.name === 'workbench') });
    if (agent.id === preflight) {
      const reply = await ctx.tools.execute({ agent, callId:'authoring-help', name:'workbench',
        arguments: {method:'workbench.help',input:{}}, signal:AbortSignal.timeout(15000) });
      const methods = reply.value?.data?.methods ?? reply.value?.methods;
      write({kind:'preflight', id:agent.id, canCreate:!!methods?.['note.create'] && !!methods?.['skill.instantiate']});
    }
  });
  ctx.on('session/event', (session, event) => {
    const header = event.type === 'request/header' ? event.data.header
      : ['assistant/message','assistant/attempt'].includes(event.type) ? session.requestHeader() : undefined;
    if (header) {
      const {provider, model, reasoningEffort} = header.config;
      write({ kind: 'request', id: session.id, model: [provider, model, reasoningEffort].join('/'), ...conditions({session}) });
    }
    if (event.type === 'approval/asked') write({ kind: 'approval', id: session.id });
  });
  ctx.on('tools/result', (exec, outcome) => {
    if (!exec.agent) return;
    const workbench = exec.name === 'workbench';
    const args = exec.arguments ?? {};
    const method = workbench ? args.method : exec.name;
    const input = workbench ? args.input ?? {} : args;
    // Keep only fields the deterministic checks consume. The journal remains in the
    // temporary profile, never in the saved report. In particular, don't persist source.
    const relevant = ['note.create', 'skill.instantiate', 'action.invoke', 'call', 'note.query', 'note.query.revalidate', 'code.save', 'code.activate'].includes(method);
    const value = outcome.value;
    const envelope = workbench && value?.ok === true && Array.isArray(value.hints);
    const unwrapped = envelope ? value.data : value;
    const result = unwrapped && typeof unwrapped === 'object' && !Array.isArray(unwrapped) && Array.isArray(value?.previewImages)
      ? { ...unwrapped, previewImageCount: value.previewImages.length } : unwrapped;
    const createdId = method === 'note.create' ? result?.id : method === 'skill.instantiate' ? result?.note?.id : undefined;
    if (workbench && !outcome.isError && result?.ok !== false && typeof createdId === 'string') {
      const id = String(exec.agent.id);
      if (!created.has(id)) created.set(id, new Set());
      created.get(id).add(createdId);
    }
    let measuredInput = relevant ? input : {};
    if (method === 'session.send') measuredInput = { sessionId: input.sessionId };
    if (method === 'code.save') measuredInput = { noteId: input.noteId, sourceVersion: input.sourceVersion,
      paths: [...(Array.isArray(input.files) ? input.files : []), ...(Array.isArray(input.edits) ? input.edits : [])].map(file => file.path), deleteFiles: input.deleteFiles };
    if (!workbench && ['edit', 'write'].includes(method)) measuredInput = { path: input.file_path ?? input.path };
    if (method === 'relay_codex_activity') measuredInput = {threadId:args.threadId, turnId:args.turnId, itemId:args.itemId, activity:args.activity?.type};
    write({ kind: 'tool', id: exec.agent.id, method, callId: exec.callId, input: measuredInput,
      ...(relevant ? { result } : {}),
      ...(outcome.isError || workbench && value?.ok === false ? { error: String(outcome.error?.message ?? value?.error?.message ?? value?.error ?? 'tool error'),
        errorClass: outcome.error?.info?.code ?? value?.code ?? 'operation-error' } : {}) });
  });
  const builds = channel('worka.replay.note-build');
  const record = event => write({ kind: 'build', ...event });
  builds.subscribe(record);
  ctx.effect(() => () => builds.unsubscribe(record));
  write({ kind: 'ready' });
}
