import { SingleProvider } from '../lifecycle/registrations';
import type { NativeMobileProvider } from './contracts';

/** One plugin authority in one Worka instance. Unload revokes admission before
 * draining calls, so an HTTP request cannot retain a closed SQLite handle. */
export class NativeMobileRegistry {
  private readonly provider = new SingleProvider<NativeMobileProvider>('native mobile');
  private release?: () => Promise<void>;
  private closed = false;
  private closing?: Promise<void>;
  get available() { return this.provider.available; }
  register(provider: NativeMobileProvider) {
    if(this.closed)throw Error('Native mobile registry closed');
    const dispose=this.provider.register(provider);this.release=dispose;
    return ()=>{if(this.release===dispose)this.release=undefined;return dispose()};
  }
  run<T>(operation: (provider: NativeMobileProvider) => T | PromiseLike<T>): Promise<T> { return this.provider.call(operation); }
  pendingBindings() { return this.run(provider => provider.pendingBindings()); }
  bindings() { return this.run(provider => provider.bindings()); }
  approveBinding(bindingId: string, noteId: string, restoreDeviceId?: string) { return this.run(provider => provider.approveBinding(bindingId, noteId, restoreDeviceId)); }
  disableBinding(bindingId: string) { return this.run(provider => provider.disableBinding(bindingId)); }
  revokeCleanup(requestId: string) { return this.run(provider => provider.revokeCleanup(requestId)); }
  close():Promise<void>{
    if(this.closing)return this.closing;
    this.closed=true;const release=this.release;this.release=undefined;
    return this.closing=release?.()??Promise.resolve();
  }
}
