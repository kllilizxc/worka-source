/** Shared project compiler. Kept free of Node imports so typed authoring stays browser safe. */
const evaluate = (value, context) => typeof value === 'function' ? value(context) : value;
const compiled = Symbol.for('worka.preview.project');
const checks = (value, label) => {
  if (!Array.isArray(value) || value.some(c => !c || typeof c.name !== 'string' || typeof c.ok !== 'boolean')) throw Error(`${label} 必须返回检查项数组`);
  return value;
};

export function definePreview(definition) {
  if (definition?.[compiled]) return definition;
  if (definition?.version !== 3) throw Error('预览项目需要 version: 3');
  if (typeof definition.isolation !== 'function') throw Error('预览项目需要 isolation hook：核对自动任务和共享资源的实际隔离');
  if (typeof definition.verify !== 'function') throw Error('预览项目需要 verify hook：声明页面和业务可用的条件');
  if (definition.plan && (definition.services || definition.compose)) throw Error('plan 与 services/compose 只能选择一种');
  if (definition.services && definition.compose) throw Error('services 与 compose 只能选择一种');
  return {
    ...definition,
    [compiled]: true,
    async plan(context) {
      const plan = definition.plan ? await definition.plan(context) : {
        surfaces: await evaluate(definition.surfaces, context),
        ...(definition.compose ? {compose: await evaluate(definition.compose, context)} : {services: await evaluate(definition.services, context)}),
        prepare: await evaluate(definition.prepare, context) ?? [],
      };
      if (!plan || !Array.isArray(plan.surfaces) || !plan.surfaces.length) throw Error('预览项目必须声明页面入口');
      if ('services' in plan) {
        if (!Array.isArray(plan.services) || !plan.services.length) throw Error('预览项目必须声明服务或 Compose');
        plan.services = plan.services.map(service => resolveService(service));
      }
      return plan;
    },
    async check(context) {
      const isolation = checks(await definition.isolation(context), 'isolation');
      if (!isolation.length) throw Error('isolation 必须返回自动任务与共享资源的隔离证据');
      const required = isolation.map(check => check.ok && !check.evidence?.trim()
        ? {...check, ok: false, owner: 'project', detail: '隔离检查缺少实际证据：' + check.name}
        : {...check, owner: check.owner ?? 'project'});
      // Project checks cannot replace or skip required isolation checks.
      if (required.some(c => !c.ok)) return required;
      return [...required, ...checks(definition.check ? await definition.check(context) : [], 'check')];
    },
    async verify(context, surface) {
      const result = checks(await definition.verify(context, surface), 'verify');
      if (!result.length) throw Error('verify 必须返回该入口的验收结果');
      return result;
    },
  };
}

export function resolveService(service) {
  if (!service || !service.name || !service.cwd) throw Error('服务需要 name 和 cwd');
  if (!service.preset || service.preset === 'command') {
    if (!Array.isArray(service.command) || !service.command.length) throw Error(`服务 ${service.name} 需要前台 command`);
    return service;
  }
  if (service.preset === 'vite') {
    if (service.command) throw Error('vite 预设的启动命令由框架生成；特殊包装使用 command 预设');
    const {preset, args = [], executable = ['pnpm', 'exec', 'vite'], ...rest} = service;
    return {...rest, command: [...executable, ...args, '--host', '127.0.0.1', '--port', `{{port:${service.port ?? service.name}}}`, '--strictPort'], ready: service.ready ?? {http: '/', timeoutMs: 120000}};
  }
  throw Error('未知预览服务预设：' + service.preset);
}
