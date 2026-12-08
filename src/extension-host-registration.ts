import { Service, type Context } from '@deepseek-ai/cordis';
import { withExtensionRegistrationOwner } from './extensions';

/** Keep the finite facade intact while Cordis binds registration to the calling plugin. */
export function bindExtensionHostRegistration<T extends {register: (...args: any[]) => any}>(host: T, ctx: Context): T {
  // Accessors preserve enumeration and freezing of the public facade while
  // allowing Cordis to supply the caller context through its service proxy.
  const fields = Object.fromEntries(Object.keys(host).map(key => [key, {
    enumerable: true, configurable: true, get: () => Reflect.get(host, key),
  }]));
  return Object.create(host, {
    ...fields,
    ctx: {get: () => ctx, configurable: true},
    [Service.tracker]: {value: {property: 'ctx'}},
    register: {enumerable: true, configurable: true, get: function(this: {ctx: Context}) {
      const owner = this.ctx.fiber;
      return (...args: Parameters<T['register']>) => {
        owner.assertActive();
        return withExtensionRegistrationOwner(owner, () => host.register(...args));
      };
    }},
  }) as T;
}
