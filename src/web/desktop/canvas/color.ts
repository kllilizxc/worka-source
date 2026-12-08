import type { Rgba } from './protocol';

type Triple = readonly [number, number, number];
type Matrix = readonly [Triple, Triple, Triple];
const xyzToSrgb: Matrix = [[3.2409699419, -1.5373831776, -.4986107603], [-.9692436363, 1.8759675015, .0415550574], [.0556300797, -.2039769589, 1.0569715142]];
const toXyz: Record<string, Matrix> = {
  'display-p3': [[.4865709486, .2656676932, .1982172852], [.2289745641, .6917385218, .0792869141], [0, .0451133819, 1.0439443689]],
  'a98-rgb': [[.5766690429, .1855582379, .1882286462], [.2973449753, .6273635663, .0752914585], [.0270313614, .0706888525, .9913375368]],
  rec2020: [[.6369580483, .1446169036, .1688809752], [.2627002120, .6779980715, .0593017165], [0, .0280726930, 1.0609850577]],
  'prophoto-rgb': [[.7977666449, .1351812974, .0313477341], [.2880748288, .7118352342, .0000899369], [0, 0, .8251046025]],
};
const d50ToD65: Matrix = [[.9554734215, -.0230984549, .0632592432], [-.0283697093, 1.0099953981, .0210414412], [.0123140149, -.0205076493, 1.3303659262]];
const multiply = (matrix: Matrix, value: Triple): Triple => matrix.map(row => row[0] * value[0] + row[1] * value[1] + row[2] * value[2]) as unknown as Triple;
const signedPower = (value: number, power: number) => Math.sign(value) * Math.abs(value) ** power;
const linearSrgb = (value: number) => Math.abs(value) <= .04045 ? value / 12.92 : Math.sign(value) * ((Math.abs(value) + .055) / 1.055) ** 2.4;
const linearRec2020 = (value: number) => {
  const alpha = 1.09929682680944, beta = .018053968510807;
  return Math.abs(value) < 4.5 * beta ? value / 4.5 : Math.sign(value) * ((Math.abs(value) + alpha - 1) / alpha) ** (1 / .45);
};
const encodeSrgb = (value: number) => Math.abs(value) <= .0031308 ? value * 12.92 : Math.sign(value) * (1.055 * Math.abs(value) ** (1 / 2.4) - .055);
const component = (value: string | undefined, fallback = 0) => !value || value === 'none' ? fallback : Number.parseFloat(value) / (value.endsWith('%') ? 100 : 1);
const scaledComponent = (value: string | undefined, percentRange: number) => component(value) * (value?.endsWith('%') ? percentRange : 1);
const alphaValue = (value: string | undefined) => value === undefined ? 1 : Math.max(0, Math.min(1, component(value.trim())));
const toSrgb = (xyz: Triple): Triple => multiply(xyzToSrgb, xyz).map(channel => Math.max(0, Math.min(1, encodeSrgb(channel)))) as unknown as Triple;

/** CIE Lab uses D50; OKLab uses D65. Matrices follow CSS Color 4. */
function perceptualToXyz(space: string, lightness: number, a: number, b: number): Triple {
  if (space.startsWith('ok')) {
    const l = lightness + .3963377773761749 * a + .2158037573099136 * b;
    const m = lightness - .1055613458156586 * a - .0638541728258133 * b;
    const s = lightness - .0894841775298119 * a - 1.2914855480194092 * b;
    return multiply([[1.2268798758459243, -.5578149944602171, .2813910456659647],
      [-.0405757452148008, 1.112286803280317, -.0717110580655164],
      [-.0763729366746601, -.4214933324022432, 1.5869240198367816]], [l ** 3, m ** 3, s ** 3]);
  }
  const kappa = 24389 / 27, epsilon = 216 / 24389;
  const fy = (lightness + 16) / 116, fx = fy + a / 500, fz = fy - b / 200;
  const inverse = (f: number) => f ** 3 > epsilon ? f ** 3 : (116 * f - 16) / kappa;
  // The CSS D50 white point is specified by its chromaticity coordinates.
  return multiply(d50ToD65, [inverse(fx) * (0.3457 / 0.3585), inverse(fy), inverse(fz) * ((1 - .3457 - .3585) / .3585)]);
}

function hueDegrees(value: string | undefined) {
  if (!value || value === 'none') return 0;
  const normalized = value.toLowerCase(), number = Number.parseFloat(normalized);
  if (normalized.endsWith('turn')) return number * 360;
  if (normalized.endsWith('grad')) return number * .9;
  if (normalized.endsWith('rad')) return number * 180 / Math.PI;
  return number;
}

/** Convert computed CSS predefined RGB/XYZ colours to the presenter's sRGB space.
 * Matrices and transfer functions follow CSS Color 4; out-of-gamut results clip to sRGB. */
export function parseColor(value: string): Rgba {
  const perceptual = value.trim().match(/^(lab|lch|oklab|oklch)\(\s*(.+)\)$/i);
  if (perceptual) {
    const space = perceptual[1]!.toLowerCase(), [channels, alpha] = perceptual[2]!.split('/');
    const parts = channels!.trim().split(/\s+/), isOk = space.startsWith('ok'), polar = space.endsWith('lch');
    const lightness = Math.max(0, Math.min(isOk ? 1 : 100, scaledComponent(parts[0], isOk ? 1 : 100)));
    const opacity = alphaValue(alpha);
    if (lightness === 0 || lightness === (isOk ? 1 : 100)) { const white = Number(lightness > 0); return [white, white, white, opacity]; }
    const second = scaledComponent(parts[1], isOk ? .4 : polar ? 150 : 125);
    const chroma = polar ? Math.max(0, second) : second;
    const radians = polar ? hueDegrees(parts[2]) * Math.PI / 180 : 0;
    const a = polar ? chroma * Math.cos(radians) : second;
    const b = polar ? chroma * Math.sin(radians) : scaledComponent(parts[2], isOk ? .4 : 125);
    return [...toSrgb(perceptualToXyz(space, lightness, a, b)), opacity];
  }
  const color = value.trim().match(/^color\(\s*([\w-]+)\s+(.+)\)$/i);
  if (color) {
    const space = color[1]!.toLowerCase(), [channels, alpha] = color[2]!.split('/');
    const parts = channels!.trim().split(/\s+/), rgb: Triple = [component(parts[0]), component(parts[1]), component(parts[2])];
    const a = alphaValue(alpha);
    if (space === 'srgb') return [...rgb, a];
    let xyz: Triple;
    if (space === 'xyz' || space === 'xyz-d65') xyz = rgb;
    else if (space === 'xyz-d50') xyz = multiply(d50ToD65, rgb);
    else if (space === 'srgb-linear') {
      const output = rgb.map(channel => Math.max(0, Math.min(1, encodeSrgb(channel))));
      return [output[0]!, output[1]!, output[2]!, a];
    } else {
      const name = space === 'display-p3-linear' ? 'display-p3' : space;
      const matrix = toXyz[name];
      if (!matrix) return [0, 0, 0, a];
      const convert = space === 'display-p3-linear' ? (x: number) => x : name === 'display-p3' ? linearSrgb
        : name === 'a98-rgb' ? (x: number) => signedPower(x, 563 / 256)
        : name === 'rec2020' ? linearRec2020
        : (x: number) => Math.abs(x) <= 1 / 32 ? x / 16 : signedPower(x, 1.8);
      xyz = multiply(matrix, rgb.map(convert) as unknown as Triple);
      if (name === 'prophoto-rgb') xyz = multiply(d50ToD65, xyz);
    }
    const output = toSrgb(xyz);
    return [output[0]!, output[1]!, output[2]!, a];
  }
  const numbers = value.match(/[-+]?(?:\d*\.)?\d+(?:e[-+]?\d+)?%?/gi) ?? [];
  const channel = (entry: string | undefined) => entry?.endsWith('%') ? component(entry) : component(entry) / 255;
  return [channel(numbers[0]), channel(numbers[1]), channel(numbers[2]), component(numbers[3], 1)];
}
