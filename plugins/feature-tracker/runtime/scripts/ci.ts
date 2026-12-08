import { type Repo, repoKey } from './core';

export type CiRun = { spec: string; id: string | null; number: number | null; status: string; result: string | null; startedAt: string | null; url: string };
export type CiBuild = { commit: string; branch: string; projectUrl: string; runs: CiRun[] };
export const ciKey = (repo: Repo, commit: string, branch: string) => JSON.stringify([repoKey(repo), repo.ci, branch, commit]);
export const ciWorkflows = (repo: Repo, branch: string) => (repo.ci?.workflows ?? []).filter(path => !repo.ci?.branches?.[path] || repo.ci.branches[path].includes(branch));
