import { optionalText, requireNoteId } from '../service-helpers';
import { extractTemplate, instantiateSkill, listSkills } from '../skills-library';
import type { DispatchHandlers } from './types';

export const skillHandlers = {
  'skills.list': async ({ service, input, caller }) => {
    const skills = await listSkills(service, await service.desktops.resolve(optionalText(input.desktopId), caller), optionalText(input.query));
    if (input.offset === undefined && input.limit === undefined) return skills;
    const offset = typeof input.offset === 'number' ? Math.max(0, Math.trunc(input.offset)) : 0;
    return skills.slice(offset, typeof input.limit === 'number' ? offset + input.limit : undefined);
  },
  'skill.instantiate': async ({ service, input, caller }) => {
    const created = await instantiateSkill(service, input, caller);
    return created;
  },
  'note.extractTemplate': ({ service, input }) => extractTemplate(service, requireNoteId(input)),
} satisfies DispatchHandlers;
