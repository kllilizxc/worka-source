import type { NoteIcon } from '../../../sdk/runtime/src/note-metadata';
export interface PluginManifest { schemaVersion: 1; id: string; title: string; icon: NoteIcon; backend?: { packageName: string; build: boolean }; capabilities?: string[]; files?: string[]; [key: string]: unknown }
export interface InstallationReceipt { schemaVersion: 1; repository: string; ref: string; commit: string; manifest: PluginManifest }
export function pluginManifest(value: unknown): PluginManifest;
export function installationReceipt(value: unknown): InstallationReceipt;
