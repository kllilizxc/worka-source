import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { optionalText, text, isObject } from "../service-helpers";
import type { DispatchHandlers } from "./types";
import type { NoteRecord } from "../core/types";
import { DESKTOP_HANDOFF_FILE, runDesktopImportHandoff } from "../desktop-handoff";
import { initializeNote } from "./notes";
export const desktopHandlers = {
  "desktop.import": async ({ service, input, signal, caller }) => {
    const installed = await service.desktopTemplates.install(
      optionalText(input.url) ?? "",
      text(input.requestId, "requestId"),
      input.official === true,
      signal,
      input.interactive === true,
      input.chooseNotes === true,
      service.replay ? {...caller, replay: true} : caller, input.review, input.path,
    );
    // Concurrent import callers can share the installation result.
    const desktop = { ...installed };
    // Enable all imported notes. When the archive carries HANDOFF.md, consolidate
    // environment adaptation into one desktop coordinator session instead of N note sessions.
    if (caller.kind === 'user' && !service.replay && !caller.replay && !caller.dryRun) {
      const sourceProject = await service.desktopTemplates.sources.get(desktop.id);
      const handoffPath = sourceProject ? resolve(sourceProject.directory, DESKTOP_HANDOFF_FILE) : undefined;
      const handoffMarkdown = handoffPath
        ? await readFile(handoffPath, 'utf8').catch(err => (err as NodeJS.ErrnoException).code === 'ENOENT' ? undefined : Promise.reject(err))
        : undefined;
      if (handoffPath && handoffMarkdown !== undefined) {
        const coordinated = await runDesktopImportHandoff(
          service,
          desktop.id,
          text(input.requestId, 'requestId'),
          handoffPath,
          handoffMarkdown,
          caller,
        );
        if (coordinated.setupSessionIds.length) desktop.setupSessionIds = coordinated.setupSessionIds;
        if (coordinated.warnings.length) desktop.warnings = [...desktop.warnings ?? [], ...coordinated.warnings];
      } else {
        const notes = (await service.core.listNotes({ desktopId: desktop.id })).filter(row => !row.value.archived);
        const started = await Promise.allSettled(notes.map(row => initializeNote({
          service, caller, signal, input: { noteId: row.key, requestId: `${input.requestId}:${row.key}` },
        }, 'import')));
        const failed = started.flatMap((outcome, index) => outcome.status === 'rejected'
          ? [{ noteId: notes[index]!.key, name: notes[index]!.value.name, message: `没能开始初始化：${outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason)}` }] : []);
        const setupSessionIds = [...new Set(started.flatMap(outcome =>
          outcome.status === 'fulfilled' && outcome.value.sessionId ? [outcome.value.sessionId] : []))];
        if (setupSessionIds.length) desktop.setupSessionIds = setupSessionIds;
        if (failed.length) desktop.warnings = [...desktop.warnings ?? [], ...failed];
      }
    }
    return desktop;
  },
  "desktop.importProgress": ({ service, input }) => service.desktopTemplates.progress(text(input.requestId, "requestId")),
  "desktop.cancelImport": ({ service, input }) => service.desktopTemplates.cancel(text(input.requestId, "requestId")),
  "desktop.resolveImport": ({service,input}) => service.desktopTemplates.resolveImport(input.requestId,input.failureId,input.decision),
  "desktop.selectImport": ({service,input}) => service.desktopTemplates.selectImport(input.requestId,input.selectionId,input.noteKeys),
  "note.linkPublication": ({ service, input, signal, caller }) => {
    if (caller.dryRun || caller.replay || service.replay) throw Error('演练模式不能绑定便笺发布来源');
    return service.desktopTemplates.memberReleases.link(input.noteId,input.repository,input.path,signal,input.ref);
  },
  "desktop.source": ({ service, input }) => service.desktopTemplates.sources.get(text(input.desktopId, 'desktopId')),
  "desktop.bindSources": ({ service, input, caller }) => {
    if (!['user', 'agent'].includes(caller.kind) || caller.dryRun || caller.replay) throw Error('源码绑定需要用户或当前对话');
    return service.desktopTemplates.sources.bind(input);
  },
  "desktop.export": ({ service, input, caller }) =>
    service.desktopTemplates.export(text(input.desktopId, "desktopId"), input.draft,
      ['user', 'agent'].includes(caller.kind) && !caller.dryRun && !caller.replay,
      { includeCanvasLayout: input.draft === undefined, includeData: input.includeData === true, includeHandoff: input.includeHandoff !== false, omitBase64: input.omitBase64 === true }),
  "desktop.list": ({ service }) => service.desktops.list(),
  "desktop.create": ({ service, input, signal }) => {
    signal?.throwIfAborted();
    return service.desktops.create(text(input.name, "name"));
  },
  "desktop.update": ({ service, input }) =>
    service.desktops.update(text(input.desktopId, "desktopId"), {
      ...(optionalText(input.name) ? { name: optionalText(input.name) } : {}),
      ...(input.appearance ? { appearance: input.appearance, appearanceSeed: input.appearanceSeed } : {}),
      ...(input.mascotAppearance ? { mascotAppearance: input.mascotAppearance } : {}),
      ...(isObject(input.camera)
        ? { camera: input.camera as { x: number; y: number; scale: number } }
        : {}),
    }),
  "desktop.reorderNote": ({ service, input }) =>
    service.desktops.reorderNote(input.desktopId, input.noteId, input.beforeId),
  "desktop.archive": ({ service, input }) =>
    service.desktops.archive(text(input.desktopId, "desktopId")),
  "desktop.restore": ({ service, input }) =>
    service.desktops.restore(text(input.desktopId, "desktopId")),
  "desktop.background": async ({ service }) => ({
    notes: (await service.core.listProjected<NoteRecord, { name: string; desktopId?: string }>('notes',
      note => ({ name: note.name, ...(note.desktopId ? { desktopId: note.desktopId } : {}) }),
    )).map(row => ({ id: row.key, ...row.value })),
    runs: (
      await service.core.queryExecutionMeta({ activeOnly: true, limit: 100 })
    ).rows.map((r) => r.value),
  }),
} satisfies DispatchHandlers;
