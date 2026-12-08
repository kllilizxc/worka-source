import { paintConversationFace } from '../../conversation-glyph';
import { bubbleDisplayMode } from '../../bubble-placement';
import type { Draw } from './compositor';
import type { PresenterTheme, Rgba, SceneBubble, SceneGroup, SceneRelation, ShadowLayer, WorldIntent } from './protocol';
import { contains, screenRect, type Camera, type Point, type Rect } from './scene';

type Stamp = { texture: WebGLTexture; width: number; height: number };
type Entry = { signature: string; stamp: Stamp };
const emptyIntent: WorldIntent = { hovered: false, focused: false, lentSignal: false };
const clamp = (v: number) => Math.min(1, Math.max(0, v));
const css = (v: Rgba) => `rgba(${v[0] * 255},${v[1] * 255},${v[2] * 255},${v[3]})`;
const mix = (a: Rgba, b: Rgba, ratio: number): Rgba => [a[0] * ratio + b[0] * (1-ratio), a[1] * ratio + b[1] * (1-ratio), a[2] * ratio + b[2] * (1-ratio), a[3] * ratio + b[3] * (1-ratio)];
const expand = (r: Rect, p: number): Rect => ({ x: r.x-p, y: r.y-p, width: r.width+2*p, height: r.height+2*p });
export function bubbleExpanded(bubble: NonNullable<SceneBubble['chrome']>, scale: number, intent: WorldIntent) {
  return intent.hovered || intent.focused || !bubble.crowded && (bubble.selected || bubble.state === 'needs-input' || bubbleDisplayMode(scale) === 'expanded');
}
/** The visual and native hit surface share this fixed 44px avatar seat. */
export function bubbleSeat(bubble: Point, height: number): Rect {
  return { x: bubble.x - 22, y: bubble.y - height / 2, width: 44, height };
}
/** Same cubic easing as the native reveal hit aperture. */
export function revealEase(t: number) {
  t = clamp(t);
  let lo = 0, hi = 1;
  for (let n = 0; n < 12; n++) {
    const x = (lo + hi) / 2, u = 1 - x;
    if (3*u*u*x*.32 + x*x*x < t) lo = x; else hi = x;
  }
  const x = (lo + hi) / 2, u = 1-x;
  return t === 0 || t === 1 ? t : 3*u*u*x*.72 + 3*u*x*x + x*x*x;
}
type Motion = { from: number; to: number; at: number; pop?: number; dip?: number };
const sample = (m: Motion, time: number) => m.from + (m.to - m.from) * revealEase((time-m.at)/350);
/** CSS ease-in-out (.42, 0, .58, 1) on each half of the shared 1.5s breath. */
function runningBreath(time: number) {
  const phase = time % 1500 / 750, progress = phase <= 1 ? phase : 2-phase;
  let x = progress;
  for (let n = 0; n < 4; n++) {
    x -= ((1.26 + (-.78 + .52*x)*x)*x-progress) / (1.26 + (-1.56 + 1.56*x)*x);
  }
  return 1-x*x*(3-2*x);
}
function visible(rect: Rect, viewport: Rect) {
  return rect.width > 0 && rect.height > 0 && rect.x < viewport.width+24 && rect.y < viewport.height+24 && rect.x+rect.width > -24 && rect.y+rect.height > -24;
}
const inactive = { transition: false, pulse: false };

/** World appearance owns textures. Camera changes and animation progress only
 * change draw geometry; no DOM capture or re-rasterization on a pan. */
export class WorldChrome {
  private readonly cache = new Map<string, Entry>();
  private readonly intents = new Map<string, WorldIntent>();
  private readonly motions = new Map<string, Motion>();
  private measure?: OffscreenCanvasRenderingContext2D;
  uploads = 0;
  constructor(private readonly upload: (bitmap: ImageBitmap) => WebGLTexture, private readonly release: (texture: WebGLTexture) => void) {}
  clear() { for (const entry of this.cache.values()) this.release(entry.stamp.texture); this.cache.clear(); }
  prune(groups: Iterable<string>, bubbles: Iterable<string>, markers: Iterable<string>) {
    const live = new Set([...groups].map(id => 'group:'+id).concat([...bubbles].map(id => 'bubble:'+id), [...markers].map(id => 'marker:'+id)));
    for (const [slot, entry] of this.cache) if (!live.has(slot.slice(0, slot.lastIndexOf('/')))) { this.release(entry.stamp.texture); this.cache.delete(slot); }
    for (const key of this.intents.keys()) if (!live.has(key)) this.intents.delete(key);
    for (const id of this.motions.keys()) if (!live.has('bubble:'+id)) this.motions.delete(id);
  }
  intent(role: string, id: string, value: WorldIntent, time: number, pop = false, dip = false) {
    this.intents.set(role+':'+id, value);
    if (role === 'bubble' && (pop || dip)) {
      const m = this.motions.get(id) ?? { from: 0, to: 0, at: time };
      if (pop) m.pop = time;
      if (dip) m.dip = time;
      this.motions.set(id, m);
    }
  }
  private stamp(slot: string, signature: string, width: number, height: number, density: number, paint: (ctx: OffscreenCanvasRenderingContext2D) => void): Stamp {
    const old = this.cache.get(slot);
    if (old?.signature === signature) return old.stamp;
    const canvas = new OffscreenCanvas(Math.max(1, Math.ceil(width*density)), Math.max(1, Math.ceil(height*density)));
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('World chrome canvas unavailable');
    ctx.scale(canvas.width/width, canvas.height/height);
    paint(ctx);
    const bitmap = canvas.transferToImageBitmap();
    try {
      const stamp = { texture: this.upload(bitmap), width, height };
      if (old) this.release(old.stamp.texture);
      this.cache.set(slot, { signature, stamp }); this.uploads++;
      return stamp;
    } finally { bitmap.close(); }
  }
  private label(slot: string, text: string, font: string, color: Rgba, max: number, dpr: number, align: CanvasTextAlign = 'left'): Stamp {
    const signature = JSON.stringify([text,font,color,max,dpr,align]);
    const old = this.cache.get(slot);
    if (old?.signature === signature) return old.stamp;
    const measure = this.measure ??= new OffscreenCanvas(1, 1).getContext('2d')!;
    measure.font = font;
    let copy = text;
    if (measure.measureText(copy).width > max) {
      const chars = [...copy];
      let lo = 0, hi = chars.length;
      while (lo < hi) {
        const mid = Math.ceil((lo+hi)/2);
        if (measure.measureText(chars.slice(0,mid).join('')+'…').width <= max) lo = mid; else hi = mid-1;
      }
      copy = chars.slice(0,lo).join('')+'…';
    }
    const width = Math.max(1, Math.min(max, Math.ceil(measure.measureText(copy).width)+1));
    const height = Math.max(1, Math.ceil(parseFloat(font.match(/([\d.]+)px/)?.[1] ?? '14')*1.6));
    return this.stamp(slot,signature,width,height,dpr,ctx => {
      ctx.font=font; ctx.fillStyle=css(color); ctx.textAlign=align; ctx.textBaseline='middle';
      ctx.fillText(copy,align==='center'?width/2:0,height/2);
    });
  }
  private picture(draws: Draw[], stamp: Stamp, rect: Rect, camera: Camera, opacity = 1, clip?: Rect) {
    const shown=screenRect(rect,camera);
    draws.push({ kind: 0, texture: stamp.texture, rect: shown, clip: clip ? screenRect(clip,camera) : shown, radius: 0, opacity });
  }
  private fill(draws: Draw[], rect: Rect, camera: Camera, color: Rgba, radius = 0, opacity = 1) {
    const shown = screenRect(rect,camera);
    draws.push({kind:1,rect:shown,clip:shown,color,radius:radius*camera.scale,opacity});
  }
  private outline(draws: Draw[], rect: Rect, camera: Camera, color: Rgba, radius: number, width: number, opacity = 1) {
    const shown = screenRect(rect,camera);
    draws.push({kind:5,rect:expand(shown,width+1),clip:shown,opacity,radius:radius*camera.scale,color,softness:width});
  }
  private shadow(draws: Draw[], rect: Rect, radius: number, camera: Camera, layers: ShadowLayer[], opacity = 1) {
    const shown = screenRect(rect,camera), scale=camera.scale;
    for (const s of layers) {
      const sigma=s.blur*scale/2, shape=expand(shown,s.spread*scale);
      shape.x+=s.x*scale; shape.y+=s.y*scale;
      draws.push({kind:2,rect:expand(shape,3*sigma+1),clip:shape,radius:Math.max(0,(radius+s.spread)*scale),opacity,color:s.color,softness:sigma});
    }
  }
  groupBorder(draws: Draw[], group: SceneGroup, camera: Camera, theme: PresenterTheme) {
    const color = group.chrome?.color;
    if (!theme.worldChrome?.groupBorder || !color || color.toLowerCase()==='#94a3b8' || !/^#[0-9a-f]{6}$/i.test(color)) return;
    this.outline(draws,group,camera,[parseInt(color.slice(1,3),16)/255,parseInt(color.slice(3,5),16)/255,parseInt(color.slice(5,7),16)/255,.18],24,camera.scale);
  }
  group(draws: Draw[], group: SceneGroup, camera: Camera, theme: PresenterTheme, dpr: number, viewport: Rect) {
    const c=group.chrome, t=theme.worldChrome;
    if (!c || !t || !visible(screenRect(group,camera),viewport)) return;
    const key='group:'+group.id, intent=this.intents.get(key) ?? emptyIntent;
    const h=t.controlHeight, cy=group.y+13+h/2, left=group.x+15, menuX=group.x+group.width-37;
    const count=this.label(key+'/count',c.count,`500 ${t.captionSize}px ${t.font}`,theme.grid,Math.max(1,group.width-75),dpr);
    const countX=menuX-8-count.width;
    const maxTitle=Math.max(1,Math.min(1024,Math.floor(countX-left-14-8-12-8)));
    const icon=this.stamp(key+'/icon',JSON.stringify([c.color,dpr]),14,14,dpr,ctx=>{
      ctx.scale(14/24,14/24); ctx.strokeStyle=c.color; ctx.lineWidth=2; ctx.lineCap='round'; ctx.lineJoin='round';
      ctx.stroke(new Path2D('M12 2 2 7l10 5 10-5-10-5Z M2 12l10 5 10-5 M2 17l10 5 10-5'));
    });
    this.picture(draws,icon,{x:left,y:cy-7,width:14,height:14},camera);
    if (!c.editing && maxTitle>1) {
      const title=this.label(key+'/title',c.title,`600 ${t.bodySize}px ${t.font}`,theme.ink,maxTitle,dpr);
      if(intent.part==='title') this.fill(draws,{x:left+22,y:cy-h/2,width:title.width+12,height:h},camera,t.hover,6);
      this.picture(draws,title,{x:left+28,y:cy-title.height/2,width:title.width,height:title.height},camera);
    }
    this.picture(draws,count,{x:countX,y:cy-count.height/2,width:count.width,height:count.height},camera);
    if (c.menuOpen || intent.part==='menu') this.fill(draws,{x:menuX,y:cy-12,width:24,height:24},camera,t.hover,6);
    for (const dx of [-5,0,5]) this.fill(draws,{x:menuX+12+dx-1.5,y:cy-1.5,width:3,height:3},camera,c.menuOpen?theme.ink:theme.grid,1.5);
    const edge=group.x+group.width-9, bottom=group.y+group.height-9, alpha=intent.part==='resize'?.9:.4;
    this.fill(draws,{x:edge-14,y:bottom-2,width:14,height:2},camera,theme.grid,1,alpha);
    this.fill(draws,{x:edge-2,y:bottom-14,width:2,height:14},camera,theme.grid,1,alpha);
  }
  marker(draws: Draw[], relation: SceneRelation, rect: Rect, camera: Camera, theme: PresenterTheme, dpr: number, viewport: Rect) {
    const t=theme.worldChrome;
    if (!t || relation.label===undefined || !visible(screenRect(rect,camera),viewport)) return;
    const key='marker:'+relation.id, intent=this.intents.get(key)??emptyIntent, active=intent.hovered||intent.focused;
    const alert=relation.tone==='failed'||relation.tone==='needs-input';
    const pill={x:rect.x+4,y:rect.y+4,width:relation.markerWidth,height:22};
    const fill=relation.tone==='failed'?t.danger:relation.tone==='needs-input'?t.warning:active?t.accent:[theme.paper[0],theme.paper[1],theme.paper[2],.96] as Rgba;
    this.shadow(draws,pill,11,camera,[{x:0,y:active?3:2,blur:active?6:4,spread:0,color:[0,0,0,active?.24:.18]}]);
    this.fill(draws,pill,camera,fill,11);
    if(intent.focused)this.outline(draws,expand(pill,2),camera,theme.ring.color,13,theme.ring.width);
    const label=this.label(key+'/text',relation.label,`${alert?650:500} ${t.captionSize}px ${t.font}`,alert?theme.paper:theme.grid,Math.max(1,pill.width-8),dpr,'center');
    this.picture(draws,label,{x:pill.x+(pill.width-label.width)/2,y:pill.y+(pill.height-label.height)/2,width:label.width,height:label.height},camera);
  }
  bubble(draws: Draw[], bubble: SceneBubble, camera: Camera, theme: PresenterTheme, dpr: number, viewport: Rect, time: number, reduced: boolean, moving: boolean) {
    const c=bubble.chrome,t=theme.worldChrome;
    if (!c || !t) return inactive;
    const seat=bubbleSeat(bubble,Math.max(44,t.touchHeight)), key='bubble:'+bubble.id;
    if (!visible(screenRect({...seat,width:240},camera),viewport)) return inactive;
    const intent=this.intents.get(key)??emptyIntent, active=intent.hovered||intent.focused;
    const target=Number(bubbleExpanded(c,camera.scale,intent));
    let motion=this.motions.get(bubble.id);
    if (!motion) { motion={from:target,to:target,at:time}; this.motions.set(bubble.id,motion); }
    if (motion.to!==target) { motion.from=sample(motion,time); motion.to=target; motion.at=time; }
    const amount=reduced?target:sample(motion,time);
    let transition=!reduced && Math.abs(amount-target)>.001;
    const label=this.label(key+'/title',c.title,`${c.selected?650:500} ${t.smallSize}px ${t.font}`,theme.ink,170,dpr);
    const pill={...seat,width:44+(19+label.width)*amount}, radius=seat.height/2, cy=seat.y+seat.height/2;
    const ink=t.palettes[c.palette]??t.primary, fill=mix(ink,theme.paper,.13);
    const running=c.state==='running', pulse=running&&!reduced;
    const breath=pulse?runningBreath(time):0, ringOpacity=reduced?.38:.2+.25*breath;
    this.shadow(draws,pill,radius,camera,active?t.hoverShadow:theme.cardShadow);
    // The paper masks the glow's interior; only the rim breathes, without new textures.
    if (pulse) this.shadow(draws,expand(pill,1),radius+1,camera,[{x:0,y:0,blur:2+2*breath,spread:breath,color:ink}],ringOpacity);
    this.fill(draws,pill,camera,theme.paper,radius);
    // The shader centres its stroke: +.5 with width 1 matches CSS inset:-1px.
    if (running) this.outline(draws,expand(pill,.5),camera,ink,radius+.5,camera.scale,ringOpacity);
    if (intent.focused) this.outline(draws,expand(pill,3),camera,theme.ring.color,radius+3,theme.ring.width);
    const face=this.stamp(key+'/face',JSON.stringify([c.glyph,ink,fill,dpr]),34,34,Math.max(3,dpr),ctx=>paintConversationFace(ctx,c.glyph,css(ink),css(fill),34,20));
    let scale=1, alpha=1;
    if (motion.pop!==undefined && !reduced) {
      const p=clamp((time-motion.pop)/700);
      if(p<1){scale=.3+.7*revealEase(p);alpha=clamp(p*3);transition=true;}else motion.pop=undefined;
    }
    if (motion.dip!==undefined && !reduced) {
      const p=clamp((time-motion.dip)/820);
      if(p<1){const v=p<.25?p/.25:(1-p)/.75;scale*=1-.3*v;alpha*=1-.7*v;transition=true;}else motion.dip=undefined;
    }
    const faceRect={x:seat.x+22-17*scale,y:cy-17*scale,width:34*scale,height:34*scale};
    this.picture(draws,face,faceRect,camera,alpha);
    if (!running && !intent.lentSignal && (c.state==='unread'||c.state==='failed'||c.state==='needs-input'||c.selected)) {
      const signal=c.state==='unread'?t.success:c.state==='failed'?t.danger:c.state==='needs-input'?t.warning:ink;
      const dot={x:faceRect.x+21*scale,y:faceRect.y+scale,width:12*scale,height:12*scale};
      this.fill(draws,dot,camera,theme.paper,dot.width/2,alpha);
      this.fill(draws,{x:dot.x+2*scale,y:dot.y+2*scale,width:8*scale,height:8*scale},camera,signal,4*scale,alpha);
    }
    if (amount>0) {
      const rect={x:seat.x+48,y:cy-label.height/2,width:label.width,height:label.height};
      const width=Math.max(0,Math.min(label.width,pill.x+pill.width-15-rect.x));
      if(width>0)this.picture(draws,label,rect,camera,amount,{...rect,width});
    }
    if(active&&!moving){
      const close={x:pill.x+pill.width-15,y:pill.y-7,width:22,height:22};
      this.shadow(draws,close,11,camera,t.smallShadow); this.fill(draws,close,camera,theme.paper,11);
      const cross=this.stamp(key+'/close',JSON.stringify([theme.grid,dpr]),12,12,dpr,ctx=>{
        ctx.strokeStyle=css(theme.grid);ctx.lineWidth=1.5;ctx.lineCap='round';ctx.stroke(new Path2D('M3 3 9 9 M9 3 3 9'));
      });
      this.picture(draws,cross,{x:close.x+5,y:close.y+5,width:12,height:12},camera);
    }
    return {transition,pulse};
  }
  /** Raised bubbles keep the same precedence for drawing and hit-testing. */
  bubbleOrder<T extends SceneBubble>(bubbles: Iterable<T>): T[] {
    const normal: T[]=[], raised:T[]=[];
    for(const b of bubbles){const i=this.intents.get('bubble:'+b.id);(i?.hovered||i?.focused?raised:normal).push(b);}
    return normal.concat(raised);
  }
  hitBubble(bubble: SceneBubble, camera: Camera, theme: PresenterTheme, point: Point) {
    const t=theme.worldChrome;
    return Boolean(t && contains(screenRect(bubbleSeat(bubble,Math.max(44,t.touchHeight)),camera),point));
  }
}
