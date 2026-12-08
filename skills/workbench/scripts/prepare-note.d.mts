export function prepareNote(directory: string, stateFile?: string, trackingRef?: string): Promise<{
 name: string;
 initialState: any;
 files: { path: string; content: string }[];
 source: { schemaVersion: 2; kind: 'git-note'; repository: string; commit: string; ref: string; template: string; pinned: false; capabilities: string[] };
 requirements: string[];
 verification: string[];
}>;
