/** Distribution entry: concrete providers are composed outside core. */
import { apply as applyCore, type Config, type WorkbenchComposition } from '../src/plugin';
import { registerRelayPresets } from './relay-presets';

export * from '../src/plugin';
// The bundled host extension shares publication identity and validators with this owner.
export * from '../src/runtime/capability-validation';
export * from '../src/note-capabilities';

// Cordis awaits async callbacks; a plain function is treated as a constructor.
export async function apply(ctx: Parameters<typeof applyCore>[0], config: Config, composition: Pick<WorkbenchComposition, 'developmentMarket'> = {}) {
  return applyCore(ctx, config, { registerPresets: registerRelayPresets, developmentMarket: composition.developmentMarket });
}
