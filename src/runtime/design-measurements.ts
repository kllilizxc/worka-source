/** Structured design findings; only the two stylistic rules have a custom-style escape. */
export interface DesignIssue {
  severity: 'blocking' | 'advice';
  code: 'contrast' | 'clipping' | 'literal-color' | 'hand-built-control' | 'text-only-compact' | 'page-error' | 'blank' | 'measurement' | 'unchecked' | 'layout';
  message: string; view: string; selector?: string; text?: string;
}
export interface DesignSummary { view: string; textNodes: number; controls: number; graphics: number; headings: number }
export interface DesignCheck { status: 'blocking' | 'advice' | 'ok'; issues: DesignIssue[]; summaries?: DesignSummary[] }
export function combineDesignChecks(checks: readonly DesignCheck[]): DesignCheck {
  const issues = checks.flatMap(check => check.issues);
  const summaries = checks.flatMap(check => check.summaries ?? []);
  return { status: issues.some(issue => issue.severity === 'blocking') ? 'blocking' : issues.length ? 'advice' : 'ok', issues, ...(summaries.length ? { summaries } : {}) };
}

/** Browser-only, intentionally self-contained: Playwright serializes this function.
 * Call after settleAndMeasure, not before the note/theme/resource bridge has settled. */
export function measureDesign(arg: { view: string; compact: boolean; preview: boolean; custom?: boolean }): DesignCheck {
  const issues: DesignIssue[] = [];
  const seen = new Set<string>();
  const textOf = (el: Element) => (el.getAttribute('aria-label') || el.textContent || el.getAttribute('placeholder') || '').trim().replace(/\s+/g, ' ').slice(0, 100);
  const selectorOf = (el: Element): string => {
    const parts: string[] = [];
    for (let node: Element | null = el; node && parts.length < 6; node = node.parentElement) {
      if (node.id) { parts.unshift(`[id=${JSON.stringify(node.id)}]`); break; }
      const tag = node.tagName.toLowerCase();
      const peers = node.parentElement ? [...node.parentElement.children].filter(child => child.tagName === node!.tagName) : [];
      parts.unshift(tag + (peers.length > 1 ? `:nth-of-type(${peers.indexOf(node) + 1})` : ''));
    }
    return parts.join(' > ');
  };
  const add = (code: DesignIssue['code'], message: string, el: Element, severity: DesignIssue['severity'] = 'blocking') => {
    const selector = selectorOf(el), key = code + ':' + selector;
    if (seen.has(key)) return;
    seen.add(key);
    issues.push({ severity: arg.custom && (code === 'literal-color' || code === 'hand-built-control') ? 'advice' : severity,
      code, message, view: arg.view, selector, ...(textOf(el) ? { text: textOf(el) } : {}) });
  };
  const rendered = (el: Element): boolean => {
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    for (let node: Element | null = el; node; node = node.parentElement) {
      const style = getComputedStyle(node);
      if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse' || Number(style.opacity || 1) === 0) return false;
    }
    return true;
  };
  const shown = (el: Element): boolean => {
    const r = el.getBoundingClientRect();
    return rendered(el) && r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth;
  };
  type RGBA = [number, number, number, number];
  let canvas: CanvasRenderingContext2D | null | undefined;
  const color = (value: string): RGBA | undefined => {
    if (value === 'transparent') return [0,0,0,0];
    const rgb = /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/.exec(value);
    if (rgb) return [Number(rgb[1]), Number(rgb[2]), Number(rgb[3]), rgb[4] ? Number(rgb[4].replace('%','')) / (rgb[4].endsWith('%') ? 100 : 1) : 1];
    const hex = /^#([\da-f]{3,8})$/i.exec(value)?.[1];
    if (hex && [3,4,6,8].includes(hex.length)) {
      const bytes = hex.length < 5 ? [...hex].map(v => v+v).join('') : hex;
      return [parseInt(bytes.slice(0,2),16),parseInt(bytes.slice(2,4),16),parseInt(bytes.slice(4,6),16),bytes.length === 8 ? parseInt(bytes.slice(6,8),16)/255 : 1];
    }
    // Chromium resolves modern color spaces (including oklch and color()) here.
    try {
      canvas ??= document.createElement('canvas').getContext('2d', { willReadFrequently: true });
      if (!canvas) return undefined;
      canvas.clearRect(0,0,1,1); canvas.fillStyle = value; canvas.fillRect(0,0,1,1);
      const p = canvas.getImageData(0,0,1,1).data;
      return [p[0]!,p[1]!,p[2]!,p[3]!/255];
    } catch { return undefined; }
  };
  const over = (front: RGBA, back: RGBA): RGBA => {
    const a = front[3] + back[3]*(1-front[3]);
    return [0,1,2].map(i => a ? (front[i]!*front[3]+back[i]!*back[3]*(1-front[3]))/a : 0).concat(a) as RGBA;
  };
  const luminance = (rgb: RGBA) => rgb.slice(0,3).reduce((sum,c,i) => {
    const v=c/255; return sum + (v<=0.04045 ? v/12.92 : ((v+0.055)/1.055)**2.4)*[0.2126,0.7152,0.0722][i]!;
  },0);
  const contrastColors = (el: Element, text: RGBA): [RGBA, RGBA] | undefined => {
    // CSS opacity applies to the entire painted subtree, including its own
    // background. Carry a text pixel and a background-only pixel bottom-up;
    // attenuating only text against an opaque ancestor produces false results.
    let foreground: RGBA = text, background: RGBA = [0,0,0,0];
    for (let node: Element | null = el; node; node = node.parentElement) {
      const style=getComputedStyle(node);
      if (style.backgroundImage && style.backgroundImage !== 'none') return undefined;
      const layer=color(style.backgroundColor || 'transparent');
      if (!layer) return undefined;
      foreground=over(foreground,layer);
      background=over(background,layer);
      const opacity=Number(style.opacity || 1);
      foreground[3]*=opacity;
      background[3]*=opacity;
    }
    const backdrop: RGBA = getComputedStyle(document.documentElement).colorScheme === 'dark' ? [0,0,0,1] : [255,255,255,1];
    return [over(foreground,backdrop),over(background,backdrop)];
  };
  const inactiveControl = (el: Element): boolean => {
    // WCAG 1.4.3 excludes inactive UI components, not arbitrary dimmed text.
    // https://www.w3.org/WAI/WCAG22/Understanding/contrast-minimum.html
    const control=el.closest('button,input,select,textarea,option,optgroup,[role=button],[role=checkbox],[role=switch],[role=radio],[role=tab],[role=slider],[role=combobox],[role=menuitem],[role=menuitemcheckbox],[role=menuitemradio],[role=option],[role=spinbutton],[role=link]');
    if (!control) return false;
    if (control.matches(':disabled')) return true;
    for (let node: Element | null = control; node; node=node.parentElement) {
      if (node.getAttribute('aria-disabled') === 'true') return true;
      if (node.getAttribute('aria-disabled') === 'false') return false;
    }
    return false;
  };
  const body=document.body;
  if (!body) return {status:'ok',issues};
  let textNodes=0;
  const walker=document.createTreeWalker(body,NodeFilter.SHOW_TEXT);
  for (let node=walker.nextNode();node;node=walker.nextNode()) {
    const el=node.parentElement;
    if (!node.textContent?.trim() || !el || !shown(el) || el.closest('script,style,svg,canvas,[aria-hidden=true]')) continue;
    textNodes++;
    if (inactiveControl(el)) continue;
    const style=getComputedStyle(el), fg=color(style.color);
    const colors=fg && contrastColors(el,fg);
    if (!colors) { add('measurement','文字背景含图片/渐变或不可解析颜色，需人工确认对比度',el,'advice'); continue; }
    const [foreground,bg]=colors, a=luminance(foreground), b=luminance(bg), ratio=(Math.max(a,b)+0.05)/(Math.min(a,b)+0.05);
    const size=parseFloat(style.fontSize), bold=Number(style.fontWeight)>=700 || style.fontWeight==='bold';
    const minimum=size>=24 || size>=18.66 && bold ? 3 : 4.5;
    if(ratio+0.001<minimum) add('contrast',`文字对比度 ${ratio.toFixed(2)}:1，需至少 ${minimum}:1`,el);
  }
  const library = (el:Element) => {
    for(let node:Element|null=el,depth=0;node && depth<4;node=node.parentElement,depth++) {
      if(/^(?:button|input|textarea|select(?:-trigger)?|checkbox|switch|radio-group(?:-item)?|slider(?:-thumb)?|toggle(?:-group-item)?|tabs-trigger|dropdown-menu-(?:trigger|item|checkbox-item|radio-item)|dialog-(?:trigger|close)|accordion-trigger|calendar|command-input|popover-(?:trigger|close)|sheet-(?:trigger|close)|drawer-(?:trigger|close))$/.test(node.getAttribute('data-slot') || '') || node.hasAttribute('data-worka-ui')) return true;
    }
    return false;
  };
  const controls='button,input:not([type=hidden]),textarea,select,[role=button],[role=checkbox],[role=switch],[role=tab],[role=slider],[role=combobox]';
  for(const el of body.querySelectorAll(controls)) if(shown(el) && !el.closest('[aria-hidden=true]') && !library(el))
    add('hand-built-control','交互控件应由共享 UI 组件提供',el);
  const transparentLiteral = (value: string): boolean => {
    if (/^#(?:[\da-f]{3}0|[\da-f]{6}00)$/i.test(value)) return true;
    const match=/^(rgba?|hsla?)\(([^()]*)\)$/i.exec(value);
    if (!match) return false;
    const parts=match[2]!.includes(',') ? match[2]!.split(',').map(part=>part.trim())
      : match[2]!.trim().split(/\s*\/\s*/).flatMap((part,index)=>index ? [part] : part.split(/\s+/));
    if (parts.length!==4 || !/^[+-]?(?:0+(?:\.0*)?|\.0+)%?$/.test(parts[3]!)) return false;
    const number='[+-]?(?:[0-9]+(?:\\.[0-9]*)?|\\.[0-9]+)';
    const rgb=new RegExp(`^${number}%?$`), hue=new RegExp(`^${number}(?:deg|grad|rad|turn)?$`), percent=new RegExp(`^${number}%$`);
    return match[1]!.toLowerCase().startsWith('rgb') ? parts.slice(0,3).every(part=>rgb.test(part))
      : hue.test(parts[0]!) && percent.test(parts[1]!) && percent.test(parts[2]!);
  };
  const literal = (value:string) => {
    // Zero-alpha literals paint no authored color (e.g. shared control resets).
    // Inspect syntax, not canvas bytes: tiny nonzero alpha can round to zero,
    // and invalid canvas colors can silently retain its previous fillStyle.
    const authored=value.replace(/var\([^)]*\)/g,'').replace(/_/g,' ')
      .replace(/#[\da-f]{3,8}\b|\b(?:rgba?|hsla?)\([^()]*\)/gi,token=>transparentLiteral(token)?'':token);
    return /#[\da-f]{3,8}\b|\b(?:rgba?|hsla?|oklch|oklab|lab|lch|color)\(/i.test(authored);
  };
  const colorProperty = /^(?:color|background(?:-color)?|border(?:-(?:top|right|bottom|left))?(?:-color)?|fill|stroke)$/;
  const inspectStyle = (style:CSSStyleDeclaration, els:Element[]) => {
    for(let i=0;i<style.length;i++) {
      const property=style.item(i);
      if(colorProperty.test(property) && literal(style.getPropertyValue(property))) for(const el of els)
        if(shown(el)) add('literal-color',`颜色 ${property}: ${style.getPropertyValue(property)} 应引用语义 token`,el);
    }
  };
  for(const el of body.querySelectorAll<HTMLElement>('[style]')) inspectStyle(el.style,[el]);
  for(const el of body.querySelectorAll('[class]')) for(const token of el.classList)
    if(/(?:^|:)(?:text|bg|border(?:-[trblxy])?)-\[/.test(token) && literal(token)) add('literal-color',`任意颜色类 ${token} 应引用语义 token`,el);
  const rules = (list:CSSRuleList) => {
    for(const rule of list) {
      if('selectorText' in rule && 'style' in rule) {
        const r=rule as CSSStyleRule;
        try { inspectStyle(r.style,[...body.querySelectorAll(r.selectorText)]); } catch { /* unsupported selectors are not matches */ }
      }
      if('cssRules' in rule) rules((rule as CSSGroupingRule).cssRules);
    }
  };
  for(const sheet of document.styleSheets) {
    // Shared runtime styles are not authored by the note. Its bundled view CSS is.
    if(sheet.href && /\/(?:sdk|shared|runtime)\//.test(new URL(sheet.href,document.baseURI).pathname)) continue;
    try { rules(sheet.cssRules); } catch { add('measurement','无法读取样式表，需人工确认作者颜色',body,'advice'); }
  }
  if(arg.compact) for(const el of body.querySelectorAll('*')) {
    // Off-card rows are still rendered content, not absent content. Checking only
    // viewport-visible elements misses rows pushed entirely below compact.
    if(!rendered(el) || el.closest('script,style,[aria-hidden=true]') || !el.textContent?.trim() && !el.matches('img,svg,canvas,input')) continue;
    const bounds=el.getBoundingClientRect();
    let left=bounds.left, right=bounds.right, top=bounds.top, bottom=bounds.bottom;
    let clipped=false, reachableByScrolling=false;
    for(let parent=el.parentElement;parent;parent=parent.parentElement) {
      const style=getComputedStyle(parent), clip=parent.getBoundingClientRect();
      const x=style.overflowX || style.overflow, y=style.overflowY || style.overflow;
      if((['hidden','clip'].includes(x) && (left<clip.left-1 || right>clip.right+1)) ||
        (['hidden','clip'].includes(y) && (top<clip.top-1 || bottom>clip.bottom+1))) {
        add('clipping','内容超出 overflow 隐藏祖先的可见范围',el); clipped=true; break;
      }
      // Content outside a deliberate scroll viewport is reachable. Propagate only
      // its currently visible intersection to outer clips; the scroll container
      // itself is checked separately, so an off-card scroller is not exempt.
      if(['auto','scroll','overlay'].includes(x)) { left=Math.max(left,clip.left); right=Math.min(right,clip.right); }
      if(['auto','scroll','overlay'].includes(y)) { top=Math.max(top,clip.top); bottom=Math.min(bottom,clip.bottom); }
      if(right<=left || bottom<=top) { reachableByScrolling=true; break; }
    }
    if(!clipped && !reachableByScrolling && (left < -1 || top < -1 || right > innerWidth+1 || bottom > innerHeight+1))
      add('clipping','内容超出 compact 卡片可见范围且无法滚动到达',el);
  }
  const count=(selector:string)=>[...body.querySelectorAll(selector)].filter(el=>shown(el) && !el.closest('[aria-hidden=true]')).length;
  return {status:issues.some(issue=>issue.severity==='blocking')?'blocking':issues.length?'advice':'ok',issues, summaries:[{view:arg.view,textNodes,controls:count(controls),graphics:count('[data-worka-visual],svg,canvas,img,[role=progressbar]'),headings:count('h1,h2,h3,h4,h5,h6,[role=heading]')}]};
}
