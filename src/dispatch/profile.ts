import { readProfile, updateProfile, userTimeZone } from '../profile';
import type { DispatchHandlers } from './types';

export const profileHandlers = {
  'profile.get': async ({ service }) => ({ ...await readProfile(service.core), timeZone: await userTimeZone(service.core) }),
  'profile.update': async ({ service, input }) => {
    const profile = await updateProfile(service.core, input);
    // The nightly organization follows the owner to a new zone.
    if (input.timeZone !== undefined) await service.daydream?.followTimeZone().catch(() => undefined);
    return profile;
  },
} satisfies DispatchHandlers;
