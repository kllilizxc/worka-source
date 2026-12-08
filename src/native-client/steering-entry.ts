/** Optional transcript presentation; never a dependency of the base bridge. */
import type { Context } from '@deepseek-ai/cordis';
import { registerSteeringFlow } from './steering-flow';
export const inject = ['sessions', 'slots'];
export function apply(ctx: Context): void { registerSteeringFlow(ctx); }
