import type {WorkbenchContext} from '@dsh-workbench/runtime/internal';
/** A view lease, not a business read. The host frame owns keepalive and final release. */
export class ComponentPresence {
  private closed=false;
  private active?:Promise<void>;
  private dirty=false;
  private timer:ReturnType<typeof setInterval>;
  constructor(private readonly read:()=>WorkbenchContext,private readonly send:(context:WorkbenchContext)=>Promise<unknown>,interval=30000){
    this.timer=setInterval(()=>{void this.update().catch(()=>{});},interval);
    void this.update().catch(()=>{});
  }
  update():Promise<void>{
    if(this.closed)return Promise.resolve();
    this.dirty=true;
    if(this.active)return this.active;
    this.active=(async()=>{while(this.dirty&&!this.closed){this.dirty=false;await this.send(this.read());}})().finally(()=>{this.active=undefined;});
    return this.active;
  }
  async close(){
    if(this.closed)return;this.closed=true;clearInterval(this.timer);
    await this.active?.catch(()=>{});
    await this.send({...this.read(),visible:false,busy:false});
  }
}
