/** Renderer-owned decoration: never copy a registration or mutate another plugin's component. */
import { Component, createElement, useMemo, useSyncExternalStore, type ComponentType, type ReactNode } from 'react';
import type { SlotMap } from '@deepseek-ai/dsh-client-ui-slots';
import { SlotRegistry as BaseSlotRegistry } from './registry.ts';
import { DisplayAdapters, type DisplayAdapter, type DisplayAdapterSource, type DisplayAdapterHost } from './display-adapters.ts';

type Props = Record<string, unknown>;
type View = ComponentType<Props>;

class AdapterBoundary extends Component<{
  adapter: DisplayAdapter<View>; native: View; input: Props; children: ReactNode;
}, { failed: boolean }> {
  override state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  override componentDidCatch(error: unknown): void { this.props.adapter.retire(error); }
  override render(): ReactNode {
    return this.state.failed ? createElement(this.props.native, this.props.input) : this.props.children;
  }
}
function AdapterBody({ adapter, native, input }: { adapter: DisplayAdapter<View>; native: View; input: Props }) {
  const Wrapped = useMemo(() => adapter.wrap(native), [adapter, native]);
  return createElement(Wrapped, input);
}
function DecoratedSlot({ source, native, input }: { source: DisplayAdapterSource<View>; native: View; input: Props }) {
  const adapters = useSyncExternalStore(source.subscribe, source.getSnapshot, source.getSnapshot);
  const Wrapped = useMemo(() => adapters.reduce((inner, adapter) => {
    const Layer = (props: Props) => <AdapterBoundary adapter={adapter} native={inner} input={props}>
      <AdapterBody adapter={adapter} native={inner} input={props} />
    </AdapterBoundary>;
    return Layer;
  }, native), [adapters, native]);
  return createElement(Wrapped, input);
}

/** The same Cordis service with one optional, lifecycle-owned display extension point. */
export class SlotRegistry extends BaseSlotRegistry implements DisplayAdapterHost {
  private readonly displays = new DisplayAdapters<View>((slot, error) => {
    console.error(`Display adapter disabled for '${slot}'`, error);
  });

  /** Decorate a declared owner view. Slot declarations, stores and render bindings are never transferred. */
  decorate<P extends object>(name: string, wrap: (original: ComponentType<P>) => ComponentType<P>): () => void {
    if (!this.entries(name as keyof SlotMap & string).some(entry => entry.children !== undefined)) {
      throw new Error(`Display decoration requires a declared owner view: ${name}`);
    }
    const dispose = this.ctx.effect(() => this.displays.add(name, wrap as unknown as (original: View) => View), `slots.decorate(${JSON.stringify(name)})`);
    return () => { void dispose(); };
  }

  private registerDisplay(options: { name: string; children?: object }, component: unknown): () => void {
    let view = component;
    // Only owner views have a decoration seam; leaf message rows pay no subscription cost.
    if (options.children !== undefined) {
      const source = this.displays.source(options.name);
      const native = component as View;
      view = (props: Props) => <DecoratedSlot source={source} native={native} input={props} />;
    }
    return Reflect.apply(BaseSlotRegistry.prototype.register, this, [options, view]) as () => void;
  }

  static {
    // Keep a prototype method: Cordis binds this.ctx to the registering caller.
    // An instance arrow would accidentally give the renderer ownership of every plugin's effects.
    Object.defineProperty(this.prototype, 'register', { value: this.prototype.registerDisplay, configurable: true, writable: true });
  }
}
