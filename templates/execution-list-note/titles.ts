export interface TaskTitle {
  title: string;
  previousTitles?: string[];
}

/** Existing names belong to the user; background work records progress instead. */
export function updateTitle(task: TaskTitle, title: string, caller: {kind: string}, previousTitles: string[] = []) {
  if ((title !== task.title || previousTitles.length > 0) && !['user', 'iframe'].includes(caller.kind))
    throw new Error('已有任务名称只能由用户修改；阶段性变化请记录进展。');
  const history = [...new Set([...(task.previousTitles ?? []), ...previousTitles, task.title])]
    .filter(name => name !== title);
  if (history.length) task.previousTitles = history;
  task.title = title;
}

export function matchesTask(task: TaskTitle & {progress?: {summary?: string}}, search: string): boolean {
  const needle = search.trim().toLocaleLowerCase();
  return !needle || [task.title, ...(task.previousTitles ?? []), task.progress?.summary ?? '']
    .some(text => text.toLocaleLowerCase().includes(needle));
}
