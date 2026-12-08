// Worka evaluates this module; projects only implement their own hooks.
/** @type {import('@realiz3r/worka-runtime/preview').PreviewDefinition} */
export default {
  version: 3,
  name: 'Web preview',
  repos: {app: {required: true}},
  files: [], // Add imported launchers, isolation helpers and build configuration.
  services: ctx => [{name: 'web', preset: 'vite', cwd: ctx.repos.app.dir}],
  surfaces: [{name: 'web', service: 'web'}],
  isolation(ctx) {
    // Audit boot events, import/constructor work, schedulers, workers,
    // refresh loops and shared writes. Return source/config evidence.
    return [{name: 'automatic-tasks-and-shared-resources', ok: false, owner: 'project',
      detail: 'Implement project isolation and its evidence before delivery'}];
  },
  async verify(ctx, surface) {
    const response = await fetch(ctx.urls[surface]);
    return [
      {name: 'page-response', ok: response.ok && (await response.text()).includes('<html')},
      {name: 'project-acceptance', ok: false, owner: 'project',
        detail: 'Implement compiled assets, child application entries and required read-only business checks'},
    ];
    // Also verify runtime isolation and exact revision for backend projects.
  },
};
