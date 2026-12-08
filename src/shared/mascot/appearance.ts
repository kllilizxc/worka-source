/** Shared preference data. UI consumers localize the labels with ui.known. */
export const MASCOT_BODIES = Object.freeze([
  { id: 'ink', label: '墨', description: '和默认输入框一样的磨砂玻璃，随深浅色变化', material: 'glass' },
  { id: 'cream', label: '米白', description: '温和的米白色圆头' },
  { id: 'cat', label: '夜猫', description: '带两只尖耳的黑色剪影' },
  { id: 'olive', label: '橄榄', description: '沉稳的橄榄绿' },
  { id: 'navy', label: '深蓝', description: '深蓝色面板' },
  { id: 'tomato', label: '番茄', description: '亮红的身子和一枚绿萼' },
  { id: 'white', label: '白', description: '干净的白色头盔' },
  { id: 'gunmetal', label: '枪灰', description: '冷静的枪灰色' },
  { id: 'violet', label: '深紫', description: '深沉的紫色' },
  { id: 'paper', label: '手绘', description: '一直微微抖动的墨线' },
  { id: 'cloud', label: '云朵', description: '天蓝色的云' },
  { id: 'yarn', label: '毛线球', description: '绕着三道线的毛线球' },
  { id: 'fluff', label: '毛团', description: '一团黑色软毛和一小撮呆毛' },
] as const satisfies readonly { id: string; label: string; description: string; material?: 'glass' }[]);

export const MASCOT_EYES = Object.freeze([
  { id: 'pills', label: '竖条', description: '两根圆头竖条' },
  { id: 'iris', label: '独眼', description: '一只大眼睛，靠近时放大' },
  { id: 'almond', label: '猫眼', description: '金色杏仁眼与会张开的竖瞳' },
  { id: 'owl', label: '圆盘', description: '两枚圆盘眼和一颗小喙' },
  { id: 'led', label: '点阵', description: '一格一格移动的点阵' },
  { id: 'bean', label: '豆眼', description: '白眼珠与黑瞳孔' },
  { id: 'screen', label: '屏幕', description: '深色视窗里的两块小屏' },
  { id: 'slot', label: '单眼', description: '沿弧形导轨滑动的单眼' },
  { id: 'cross', label: '十字', description: '在十字槽里移动的单眼' },
  { id: 'sketch', label: '手画', description: '手画的圆眼' },
  { id: 'sleepy', label: '眯眼', description: '闭着的笑眼，靠近时睁开' },
  { id: 'dots', label: '小点', description: '两颗小圆点' },
  { id: 'ovals', label: '白眼', description: '两只没有瞳孔的椭圆眼' },
] as const);

export type BodyId = (typeof MASCOT_BODIES)[number]['id'];
export type EyesId = (typeof MASCOT_EYES)[number]['id'];
export type MascotMaterial = 'solid' | 'glass';

/** Built-in ids, or `pack:entry` for a design from an installed pack. */
export interface MascotAppearance {
  bodyId: string;
  eyesId: string;
  composerBlur?: boolean;
  hoverBlur?: boolean;
  expandedBlur?: boolean;
}

/** The body and eyes may be changed independently of conversation backgrounds. */
export type MascotShape = Pick<MascotAppearance, 'bodyId' | 'eyesId'>;

export function normalizeMascotShape(value: unknown): MascotShape {
  const { bodyId, eyesId } = normalizeMascotAppearance(value);
  return { bodyId, eyesId };
}

export const DEFAULT_MASCOT_APPEARANCE: Readonly<{ bodyId: BodyId; eyesId: EyesId }> = Object.freeze({
  bodyId: 'ink',
  eyesId: 'pills',
});

/** Glass bodies keep the host's own composer material; the canvas draws only their eyes. */
export function mascotMaterial(bodyId: BodyId): MascotMaterial {
  const body = MASCOT_BODIES.find(item => item.id === bodyId);
  return body && 'material' in body ? body.material : 'solid';
}

const bodyIds: ReadonlySet<unknown> = new Set(MASCOT_BODIES.map(item => item.id));
const eyesIds: ReadonlySet<unknown> = new Set(MASCOT_EYES.map(item => item.id));

const PACK_REF = /^[a-z0-9][a-z0-9-]{1,39}:[a-z0-9][a-z0-9-]{0,31}$/;

/** Invalid fields fall back independently so a valid companion choice is kept. A pack
 * reference is kept as written; a pack that is missing at draw time shows the default. */
export function normalizeMascotAppearance(value: unknown): MascotAppearance {
  const input = value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
  const pick = (id: unknown, builtin: ReadonlySet<unknown>, fallback: string) =>
    builtin.has(id) || typeof id === 'string' && PACK_REF.test(id) ? id as string : fallback;
  return {
    bodyId: pick(input.bodyId, bodyIds, DEFAULT_MASCOT_APPEARANCE.bodyId),
    eyesId: pick(input.eyesId, eyesIds, DEFAULT_MASCOT_APPEARANCE.eyesId),
    ...(input.composerBlur === false ? { composerBlur: false } : {}),
    ...(input.hoverBlur === true ? { hoverBlur: true } : {}),
    ...(input.expandedBlur === false ? { expandedBlur: false } : {}),
  };
}
