import type { ComposerFilter, ElementImage, Rgba, Viewport } from './protocol';
import type { Rect } from './scene';

/** 0 samples a picture, 1 fills a solid colour, 2 draws `clip` blurred as a CSS
 * box-shadow layer, with `softness` its standard deviation (half the CSS blur),
 * 3 draws the dot grid: `clip.xy` is its origin, `clip.z` its spacing,
 * 4 strokes the segment `clip.xy`→`clip.zw` with half-width `radius`,
 * 5 strokes the rounded outline of `clip` with width `softness`,
 * 6 is glass: `texture` is a backdrop sampled at the screen position, shown
 * where the picture `mask` (drawn at `rect`) is more than faintly opaque,
 * 7 is liquid glass over the rounded rect `clip`: `texture` is the sharp
 * backdrop and `mask` the blurred one, both at screen position; `softness` is
 * how far its rim bends what lies beneath, and `color` its shadow;
 * 8 draws a feathered radial wash clipped to a rounded rectangle;
 * 9 fades a picture and its masked backdrop as a single layer;
 * 10 includes a liquid-glass shape in that same faded layer;
 * 12 rebuilds the compact composer's backdrop and radial peek glass;
 * 11 linearly mixes two premultiplied pictures;
 * 13 fills a panel using a single sampled colour texture;
 * 14 chooses the title texture with greater contrast to that colour;
 * 15 renders the restrained frosted desktop-group material over the grid. */
export type DrawKind = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 | 13 | 14 | 15;
/** A dash for kind 4: [on, off, phase, distance along the whole line where this segment starts]. */
export type Pattern = readonly [number, number, number, number];
/** `flip` samples a texture rendered by the compositor itself, which is stored upside down. */
export type Draw = { erase?: boolean; texture?: WebGLTexture; mask?: WebGLTexture; rect: Rect; clip: Rect; opacity: number; radius: number; color?: Rgba; color2?: Rgba; kind: DrawKind; softness?: number; pattern?: Pattern; flip?: boolean; rotation?: number; pivot?: readonly [number, number]; bounds?: Rect; exclude?: Rect;
  liquid?: { rect: Rect; radius: number; softness: number; sharp: WebGLTexture }; colorSource?: WebGLTexture;
  slice?: { width: number; height: number; left: number; right: number; top: number; bottom: number } };
type Target = { framebuffer: WebGLFramebuffer; texture: WebGLTexture; width: number; height: number };
type ElementGl = WebGL2RenderingContext & { texElementImage2D(target: number, internalformat: number, image: ElementImage): void };

const vertex = `#version 300 es
precision highp float;
uniform vec4 rect;
uniform vec2 viewport;
uniform float flip;
uniform float rotation;
uniform vec2 pivot;
out vec2 uv;
out vec2 point;
const vec2 corners[6] = vec2[6](vec2(0, 0), vec2(1, 0), vec2(0, 1), vec2(0, 1), vec2(1, 0), vec2(1, 1));
void main() {
  uv = corners[gl_VertexID];
  point = rect.xy + uv * rect.zw;
  vec2 delta = point - pivot;
  float c = cos(rotation), s = sin(rotation);
  point = pivot + vec2(c * delta.x - s * delta.y, s * delta.x + c * delta.y);
  if (flip > 0.5) uv.y = 1.0 - uv.y;
  gl_Position = vec4(point / viewport * vec2(2, -2) + vec2(-1, 1), 0, 1);
}`;

const fragment = `#version 300 es
precision highp float;
uniform vec4 clip;
uniform vec4 bounds;
uniform vec4 exclude;
uniform vec4 color;
uniform vec4 color2;
uniform float opacity;
uniform float radius;
uniform float kind;
uniform float softness;
uniform vec2 viewport;
uniform vec4 pattern;
uniform sampler2D image;
uniform sampler2D mask;
uniform sampler2D sharpImage;
uniform vec4 glass;
uniform float glassRadius;
uniform float glassSoftness;
uniform vec4 rect;
uniform vec4 sliceInsets;
uniform vec2 sliceSize;
in vec2 uv;
in vec2 point;
out vec4 fragmentColor;
vec2 screen(vec2 at) { return vec2(at.x / viewport.x, 1.0 - at.y / viewport.y); }
float sliceAxis(float uv, float dst, float src, float a, float b) {
  float p = uv * dst;
  if (p < a) return p / src;
  if (p > dst - b) return (src - (dst - p)) / src;
  return (a + (p - a) * (src - a - b) / max(0.001, dst - a - b)) / src;
}
vec2 pictureUV() {
  if (sliceSize.x <= 0.0 || sliceSize.y <= 0.0) return uv;
  return vec2(sliceAxis(uv.x, rect.z, sliceSize.x, sliceInsets.x, sliceInsets.y),
    sliceAxis(uv.y, rect.w, sliceSize.y, sliceInsets.z, sliceInsets.w));
}
float box(vec2 at, vec4 area, float r) {
  vec2 q = abs(at - area.xy - area.zw * 0.5) - (area.zw * 0.5 - vec2(r));
  return length(max(q, vec2(0))) + min(max(q.x, q.y), 0.0) - r;
}
vec3 liquid(vec2 at, vec4 area, float corner, float bendAmount, sampler2D sharpTexture, sampler2D blurTexture) {
  float r = min(corner, min(area.z, area.w) * 0.5), distance = box(at, area, r);
  // Outward normal of the rounded rect, and how near the rim this point lies (1 at it, 0 at the middle).
  vec2 q = abs(at - area.xy - area.zw * 0.5) - (area.zw * 0.5 - vec2(r)), side = sign(at - area.xy - area.zw * 0.5);
  vec2 normal = q.x > 0.0 && q.y > 0.0 ? normalize(q) * side : (q.x > q.y ? vec2(side.x, 0) : vec2(0, side.y));
  float rim = 1.0 - clamp(-distance / (min(area.z, area.w) * 0.5), 0.0, 1.0);
  // The rim is a lens: it shows what lies just outside, drawn in, each colour a little apart.
  vec2 bend = normal * bendAmount * rim * rim * rim;
  vec3 sharp = vec3(texture(sharpTexture, screen(at + bend * 1.12)).r, texture(sharpTexture, screen(at + bend)).g, texture(sharpTexture, screen(at + bend * 0.88)).b);
  vec3 seen = mix(sharp, texture(blurTexture, screen(at + bend)).rgb, 0.35);
  seen = mix(vec3(dot(seen, vec3(0.2126, 0.7152, 0.0722))), seen, 1.25);
  // Light from the top left catches the rim on both sides; a faint glow rises toward it.
  float edge = 1.0 - smoothstep(0.0, 1.5, -distance), light = abs(dot(normal, vec2(-0.6, -0.8)));
  return seen + vec3(edge * (0.18 + 0.6 * light * light * light) + 0.08 * pow(rim, 4.0));
}
// Desktop groups sample the same coordinate for all channels. Only the narrow
// bevel bends the grid; softening, rather than shine, defines the broad face.
vec3 frostedGroup(vec2 at, vec4 area, float r, float distance) {
  float depth = max(0.0, -distance);
  float bevel = max(0.01, min(16.0, r));
  if (depth >= max(bevel, 8.0)) {
    vec2 coord = screen(at);
    return mix(mix(texture(image, coord).rgb, texture(mask, coord).rgb, 0.62), color2.rgb, color2.a);
  }
  vec2 delta = at - area.xy - area.zw * 0.5;
  vec2 q = abs(delta) - (area.zw * 0.5 - vec2(r));
  vec2 normal = q.x > 0.0 && q.y > 0.0 ? normalize(q) * sign(delta)
    : (q.x > q.y ? vec2(sign(delta.x), 0.0) : vec2(0.0, sign(delta.y)));
  float t = clamp(depth / bevel, 0.0, 1.0);
  float slope = 0.25 * (1.0 - t) / max(sqrt(t * (2.0 - t)), 0.14);
  vec3 ray = refract(vec3(0.0, 0.0, -1.0), normalize(vec3(normal * slope, 1.0)), 1.0 / 1.46);
  vec2 sampleAt = screen(at + ray.xy / max(-ray.z, 0.2) * min(8.4, bevel * 0.525));
  vec3 seen = mix(texture(image, sampleAt).rgb, texture(mask, sampleAt).rgb,
    mix(0.30, 0.62, smoothstep(0.0, bevel, depth)));
  seen = mix(seen, color2.rgb, color2.a);
  vec2 dir = normalize(vec2(-0.48, -0.88)), along = (at - area.xy) / area.zw;
  float facing = pow(max(dot(normal, dir), 0.0), 7.0), reflected = pow(max(dot(normal, -dir), 0.0), 9.0);
  vec2 far = 1.0 - along;
  float highlight = exp(-depth / 0.9) * (0.065 * facing * exp(-dot(along, along) * 3.0) + 0.014 * reflected * exp(-dot(far, far) * 4.0));
  float edge = (depth - 1.8) / 1.2;
  float darkEdge = 0.014 * exp(-edge * edge);
  return clamp(seen + vec3(highlight - darkEdge), 0.0, 1.0);
}
void main() {
  if (point.x < bounds.x || point.y < bounds.y || point.x > bounds.x + bounds.z || point.y > bounds.y + bounds.w) discard;
  if (exclude.z > 0.0 && exclude.w > 0.0 && point.x >= exclude.x && point.y >= exclude.y && point.x <= exclude.x + exclude.z && point.y <= exclude.y + exclude.w) discard;
  int mode = int(kind + 0.5);
  if (mode == 11) {
    fragmentColor = mix(texture(image, uv), texture(mask, uv), clamp(pattern.x, 0.0, 1.0)) * opacity;
    return;
  }
  if (mode == 12) {
    if (point.x < clip.x || point.y < clip.y || point.x > clip.x + clip.z || point.y > clip.y + clip.w) discard;
    float inside = 1.0 - smoothstep(-0.75, 0.75, box(point, clip, min(radius, min(clip.z, clip.w) * 0.5)));
    float peek = 0.0;
    if (pattern.z > 0.0 && pattern.w > 0.0) {
      vec2 p = (point - vec2(pattern.x + pattern.z * 0.5, pattern.y + pattern.w)) / vec2(pattern.z * 0.5, pattern.w);
      float r = length(p);
      float feather = r <= 0.55 ? 1.0 : r <= 0.72 ? mix(1.0, 0.9333333, (r - 0.55) / 0.17) : mix(0.9333333, 0.0, clamp((r - 0.72) / 0.28, 0.0, 1.0));
      peek = feather * color2.a;
    }
    float coverage = peek + inside * (1.0 - peek);
    vec4 blur = texture(image, uv) * coverage;
    vec4 tint = vec4(color.rgb * color.a, color.a) * peek;
    fragmentColor = (tint + blur * (1.0 - tint.a)) * opacity;
    return;
  }
  if (mode == 7 || mode == 15) {
    float r = min(radius, min(clip.z, clip.w) * 0.5);
    float distance = box(point, clip, r);
    float inside = 1.0 - smoothstep(-0.75, 0.75, distance);
    float drop = 0.5 * (1.0 - tanh(box(point - vec2(0, 4), clip, r) / 9.0));
    vec4 shade = vec4(color.rgb * color.a, color.a) * drop * (1.0 - inside);
    fragmentColor = (inside > 0.0 ? vec4(mode == 15 ? frostedGroup(point, clip, r, distance) : liquid(point, clip, radius, softness, image, mask), 1.0) * inside + shade : shade) * opacity;
    return;
  }
  if (mode == 6) {
    vec3 backdrop = texture(image, vec2(point.x / viewport.x, 1.0 - point.y / viewport.y)).rgb;
    // Like backdrop-filter, the blur replaces everything beneath the glass, not a
    // share of it as translucent as the glass's own fill; its faint shadow takes none.
    fragmentColor = vec4(backdrop, 1.0) * smoothstep(0.2, 0.4, texture(mask, pictureUV()).a) * opacity;
    return;
  }
  if (mode == 9 || mode == 10) {
    vec4 picture = texture(image, uv);
    float coverage = smoothstep(0.2, 0.4, picture.a);
    vec3 backdrop = texture(mask, screen(point)).rgb;
    vec4 base = vec4(backdrop * coverage, coverage);
    if (mode == 10 && point.x >= glass.x - 24.0 && point.y >= glass.y - 24.0 && point.x <= glass.x + glass.z + 24.0 && point.y <= glass.y + glass.w + 24.0) {
      float r = min(glassRadius, min(glass.z, glass.w) * 0.5);
      float inside = 1.0 - smoothstep(-0.75, 0.75, box(point, glass, r));
      float drop = 0.5 * (1.0 - tanh(box(point - vec2(0, 4), glass, r) / 9.0));
      vec4 shade = vec4(color.rgb * color.a, color.a) * drop * (1.0 - inside);
      vec4 layer = inside > 0.0 ? vec4(liquid(point, glass, glassRadius, glassSoftness, sharpImage, mask), 1.0) * inside + shade : shade;
      base = layer + base * (1.0 - layer.a);
    }
    fragmentColor = (picture + base * (1.0 - picture.a)) * opacity;
    return;
  }
  if (mode == 4) {
    vec2 a = clip.xy, ab = clip.zw - clip.xy;
    float length2 = max(dot(ab, ab), 0.0001), t = clamp(dot(point - a, ab) / length2, 0.0, 1.0);
    float coverage = 1.0 - smoothstep(-0.6, 0.6, length(point - (a + ab * t)) - radius);
    if (pattern.x > 0.0) {
      float along = mod(pattern.w + t * sqrt(length2) + pattern.z, pattern.x + pattern.y);
      coverage *= 1.0 - smoothstep(pattern.x - 0.6, pattern.x + 0.6, along);
    }
    fragmentColor = vec4(color.rgb * color.a, color.a) * coverage * opacity;
    return;
  }
  if (mode == 3) {
    // Dots sharp at the centre, blurred toward the corners, as the DOM grid's two masked layers.
    vec2 cell = mod(point - clip.xy, clip.z) - clip.z * 0.5;
    vec2 centred = (point / viewport - 0.5) * 2.0;
    float edge = clamp((length(centred) / 1.41421 - 0.5) / 0.5, 0.0, 1.0);
    float blur = 0.75 + 3.0 * softness * edge;
    float ink = 1.0 - smoothstep(radius - blur, radius + blur, length(cell));
    float spread = radius / (radius + 3.0 * softness * edge);
    fragmentColor = vec4(color.rgb * color.a, color.a) * ink * spread * opacity;
    return;
  }
  float r = min(radius, min(clip.z, clip.w) * 0.5);
  vec2 q = abs(point - clip.xy - clip.zw * 0.5) - (clip.zw * 0.5 - vec2(r));
  float distance = length(max(q, vec2(0))) + min(max(q.x, q.y), 0.0) - r;
  float coverage = 1.0 - smoothstep(-0.75, 0.75, distance);
  if (mode == 8) {
    float radial = length(point - pattern.xy);
    float wave = 1.0 - smoothstep(pattern.z - max(pattern.w, 1.0), pattern.z, radial);
    vec4 before = vec4(color.rgb * color.a, color.a), after = vec4(color2.rgb * color2.a, color2.a);
    fragmentColor = mix(before, after, wave) * coverage * opacity;
    return;
  }
  if (mode == 5) coverage = 1.0 - smoothstep(-0.75, 0.75, abs(distance) - softness * 0.5);
  else if (mode == 2) {
    // The shape convolved with a Gaussian, as CSS blurs a shadow: half strength at its edge.
    float x = distance / (max(softness, 0.5) * 1.41421), x2 = x * x;
    float erf = sign(x) * sqrt(1.0 - exp(-x2 * (1.27324 + 0.147 * x2) / (1.0 + 0.147 * x2)));
    coverage = 0.5 * (1.0 - erf);
  }
  vec4 value = mode == 0 ? texture(image, pictureUV()) : vec4(color.rgb * color.a, color.a);
  if (mode == 13) {
    vec4 sampled = texture(image, vec2(0.5));
    value = sampled.a > 0.9 ? vec4(sampled.rgb, 1.0) : vec4(color.rgb * color.a, color.a);
  } else if (mode == 14) {
    vec4 sampled = texture(sharpImage, vec2(0.5));
    float tone = dot(sampled.rgb, vec3(0.2126, 0.7152, 0.0722));
    bool paper = sampled.a > 0.9 && abs(pattern.y - tone) > abs(pattern.x - tone);
    value = paper ? texture(mask, uv) : texture(image, uv);
  }
  fragmentColor = value * (coverage * opacity);
}`;

const cardColorVertex = `#version 300 es
void main() {
  vec2 points[3] = vec2[3](vec2(-1,-1), vec2(3,-1), vec2(-1,3));
  gl_Position = vec4(points[gl_VertexID], 0, 1);
}`;
const cardColorFragment = `#version 300 es
precision highp float;
uniform sampler2D source;
uniform vec4 points[4];
out vec4 fragmentColor;
void main() {
  vec4 sum = vec4(0);
  for (int i = 0; i < 4; i++) {
    vec4 p = texture(source, points[i].xy);
    sum += vec4(p.a > 0.0 ? p.rgb / p.a : vec3(0.0), p.a);
  }
  vec4 result = sum / 4.0;
  fragmentColor = vec4(result.rgb, result.a > 0.9 ? 1.0 : 0.0);
}`;

const blurVertex = `#version 300 es
out vec2 uv;
const vec2 corners[6] = vec2[6](vec2(0, 0), vec2(1, 0), vec2(0, 1), vec2(0, 1), vec2(1, 0), vec2(1, 1));
void main() { uv = corners[gl_VertexID]; gl_Position = vec4(uv * 2.0 - 1.0, 0, 1); }`;

/** A 9-tap Gaussian along `step`, using linear filtering for the odd taps; a zero step copies. */
const blurFragment = `#version 300 es
precision highp float;
uniform sampler2D source;
uniform vec2 step;
uniform float saturation;
in vec2 uv;
out vec4 fragmentColor;
void main() {
  vec4 sum = texture(source, uv) * 0.2270270270;
  sum += (texture(source, uv + step * 1.3846153846) + texture(source, uv - step * 1.3846153846)) * 0.3162162162;
  sum += (texture(source, uv + step * 3.2307692308) + texture(source, uv - step * 3.2307692308)) * 0.0702702703;
  float luma = dot(sum.rgb, vec3(0.213, 0.715, 0.072));
  fragmentColor = vec4(mix(vec3(luma), sum.rgb, saturation), sum.a);
}`;

/** Composites the three progressive Home sheet blurs (100% soft, bottom 70% medium, bottom 38% strong) into one texture. */
const sheetFragment = `#version 300 es
precision highp float;
uniform sampler2D softImage;
uniform sampler2D mediumImage;
uniform sampler2D strongImage;
in vec2 uv;
out vec4 fragmentColor;
void main() {
  float fromTop = 1.0 - uv.y;
  vec3 c = texture(softImage, uv).rgb;
  c = mix(c, texture(mediumImage, uv).rgb, clamp((fromTop - 0.30) / (0.70 * 0.35), 0.0, 1.0));
  c = mix(c, texture(strongImage, uv).rgb, clamp((fromTop - 0.62) / (0.38 * 0.60), 0.0, 1.0));
  fragmentColor = vec4(c, 1.0);
}`;

/** The worker's only GPU code: a handful of quads per frame, no scene graph. */
export class Compositor {
  private readonly gl: ElementGl;
  private readonly maxTextureSize: number;
  private readonly program: WebGLProgram;
  private readonly uniforms: Record<'rect' | 'viewport' | 'clip' | 'color' | 'color2' | 'opacity' | 'radius' | 'kind' | 'softness' | 'pattern' | 'flip' | 'rotation' | 'pivot' | 'bounds' | 'exclude' | 'glass' | 'glassRadius' | 'glassSoftness' | 'sliceInsets' | 'sliceSize', WebGLUniformLocation | null>;
  private readonly blur: { program: WebGLProgram; step: WebGLUniformLocation | null; saturation: WebGLUniformLocation | null };
  private readonly sheetProgram: WebGLProgram;
  private readonly cardColorProgram: WebGLProgram;
  private readonly cardColorPoints: WebGLUniformLocation | null;
  /** Offscreen targets for the backdrop, by role: the scene at half size, then smaller for blurring. */
  private targets = new Map<string, Target>();
  private readonly blank: WebGLTexture;
  private viewport: Viewport = { width: 1, height: 1, dpr: 1 };

  constructor(private readonly canvas: OffscreenCanvas, bitmapMode = false) {
    const gl = canvas.getContext('webgl2', { alpha: bitmapMode, premultipliedAlpha: true, antialias: false, depth: false, stencil: false,
      preserveDrawingBuffer: false, powerPreference: 'high-performance' }) as ElementGl | null;
    if (!gl) throw new Error('WebGL2 is unavailable');
    if (!bitmapMode && typeof gl.texElementImage2D !== 'function') throw new Error('This browser cannot upload HTML pictures to WebGL');
    this.gl = gl;
    this.maxTextureSize = gl.getParameter(gl.MAX_TEXTURE_SIZE);
    const shader = (type: number, source: string) => {
      const value = gl.createShader(type)!;
      gl.shaderSource(value, source); gl.compileShader(value);
      if (!gl.getShaderParameter(value, gl.COMPILE_STATUS)) throw new Error(`Shader compilation failed: ${gl.getShaderInfoLog(value)}`);
      return value;
    };
    const link = (vertexSource: string, fragmentSource: string) => {
      const program = gl.createProgram()!;
      gl.attachShader(program, shader(gl.VERTEX_SHADER, vertexSource));
      gl.attachShader(program, shader(gl.FRAGMENT_SHADER, fragmentSource));
      gl.linkProgram(program);
      if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(`Shader link failed: ${gl.getProgramInfoLog(program)}`);
      return program;
    };
    this.cardColorProgram = link(cardColorVertex, cardColorFragment);
    this.cardColorPoints = gl.getUniformLocation(this.cardColorProgram, 'points[0]');
    gl.useProgram(this.cardColorProgram); gl.uniform1i(gl.getUniformLocation(this.cardColorProgram, 'source'), 0);
    const blur = link(blurVertex, blurFragment);
    this.blur = { program: blur, step: gl.getUniformLocation(blur, 'step'), saturation: gl.getUniformLocation(blur, 'saturation') };
    gl.useProgram(blur); gl.uniform1i(gl.getUniformLocation(blur, 'source'), 0);
    const sheet = link(blurVertex, sheetFragment);
    this.sheetProgram = sheet;
    gl.useProgram(sheet);
    gl.uniform1i(gl.getUniformLocation(sheet, 'softImage'), 0);
    gl.uniform1i(gl.getUniformLocation(sheet, 'mediumImage'), 1);
    gl.uniform1i(gl.getUniformLocation(sheet, 'strongImage'), 2);
    const program = link(vertex, fragment);
    this.program = program;
    gl.useProgram(program);
    this.uniforms = Object.fromEntries((['rect', 'viewport', 'clip', 'color', 'color2', 'opacity', 'radius', 'kind', 'softness', 'pattern', 'flip', 'rotation', 'pivot', 'bounds', 'exclude', 'glass', 'glassRadius', 'glassSoftness', 'sliceInsets', 'sliceSize'] as const)
      .map(name => [name, gl.getUniformLocation(program, name)])) as Compositor['uniforms'];
    gl.uniform1i(gl.getUniformLocation(program, 'image'), 0);
    gl.uniform1i(gl.getUniformLocation(program, 'mask'), 1);
    gl.uniform1i(gl.getUniformLocation(program, 'sharpImage'), 2);
    gl.bindVertexArray(gl.createVertexArray());
    gl.disable(gl.DEPTH_TEST); gl.disable(gl.CULL_FACE);
    gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    // Blending expects premultiplied colour; uploads are straight alpha unless asked.
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    this.blank = this.texture();
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([255, 255, 255, 255]));
  }

  private texture() {
    const gl = this.gl, texture = gl.createTexture();
    if (!texture) throw new Error('WebGL texture unavailable');
    try {
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      return texture;
    } catch (error) { gl.deleteTexture(texture); throw error; }
  }

  get lost() { return this.gl.isContextLost(); }

  resize(viewport: Viewport) {
    this.viewport = viewport;
    // Backdrop targets follow the canvas size.
    for (const target of this.targets.values()) { this.gl.deleteFramebuffer(target.framebuffer); this.gl.deleteTexture(target.texture); }
    this.targets.clear();
    const width = Math.max(1, Math.round(viewport.width * viewport.dpr)), height = Math.max(1, Math.round(viewport.height * viewport.dpr));
    if (this.canvas.width !== width) this.canvas.width = width;
    if (this.canvas.height !== height) this.canvas.height = height;
  }

  /** Keep the last picture if the upload cannot be made. The maximum texture
   * size is cached at context creation, avoiding a synchronous GPU error read. */
  upload(image: ElementImage, previous?: WebGLTexture) {
    const gl = this.gl;
    if (gl.isContextLost()) throw new Error('Picture upload failed: WebGL context lost');
    if ((image.width !== undefined && image.width > this.maxTextureSize) ||
        (image.height !== undefined && image.height > this.maxTextureSize)) {
      throw new Error(`Picture upload failed: image exceeds maximum texture size ${this.maxTextureSize}`);
    }
    const texture = previous ?? this.texture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    try {
      if (typeof ImageBitmap !== 'undefined' && image instanceof ImageBitmap) {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, image);
      } else gl.texElementImage2D(gl.TEXTURE_2D, gl.RGBA8, image);
    }
    catch (error) { if (!previous) gl.deleteTexture(texture); throw error; }
    if (gl.isContextLost()) {
      if (!previous) gl.deleteTexture(texture);
      throw new Error('Picture upload failed: WebGL context lost');
    }
    return texture;
  }

  /** Verify the actual transfer/upload/shader/drawing-buffer path, once at startup. */
  verifyBitmapFrame() {
    const tile = new OffscreenCanvas(1, 1);
    const context = tile.getContext('2d');
    if (!context) throw new Error('Bitmap probe could not acquire a 2D context');
    context.fillStyle = '#00ff00';
    context.fillRect(0, 0, 1, 1);
    const bitmap = tile.transferToImageBitmap();
    let texture: WebGLTexture | undefined;
    try {
      texture = this.upload(bitmap);
      const rect = { x: 0, y: 0, width: this.viewport.width, height: this.viewport.height };
      // Clip outside the viewport so even a 1px drawing buffer has a fully opaque sample.
      const clip = { x: -2, y: -2, width: rect.width + 4, height: rect.height + 4 };
      this.render([0, 0, 0, 1], [{ kind: 0, texture, rect, clip, opacity: 1, radius: 0 }]);
      const gl = this.gl, pixel = new Uint8Array(4);
      gl.readPixels(this.canvas.width >> 1, this.canvas.height >> 1, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
      if (pixel[0] > 2 || pixel[1] < 253 || pixel[2] > 2 || pixel[3] < 253) throw new Error('Bitmap probe failed first-frame pixel verification');
    } finally {
      bitmap.close();
      if (texture) this.release(texture);
    }
  }

  /** Render the same four card pixels into a 1px GPU texture. The panel can
   * sample it immediately without waiting for a synchronous pixel readback. */
  cardColor(source: WebGLTexture, width: number, height: number, points: readonly { x: number; y: number }[]) {
    const gl = this.gl, color = this.texture();
    let framebuffer: WebGLFramebuffer | null = null;
    try {
      framebuffer = gl.createFramebuffer();
      if (!framebuffer) throw new Error('Card colour framebuffer unavailable');
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, color, 0);
      gl.viewport(0, 0, 1, 1);
      gl.disable(gl.BLEND);
      gl.useProgram(this.cardColorProgram);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, source);
      gl.uniform4fv(this.cardColorPoints, new Float32Array(points.flatMap(p => [(p.x + .5) / width, (p.y + .5) / height, 0, 0])));
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      return color;
    } catch (error) { gl.deleteTexture(color); throw error; }
    finally { gl.enable(gl.BLEND); if (framebuffer) gl.deleteFramebuffer(framebuffer); gl.bindFramebuffer(gl.FRAMEBUFFER, null); }
  }

  release(texture: WebGLTexture) { this.gl.deleteTexture(texture); }

  private reader?: WebGLFramebuffer;
  /** The pixels of `texture` within `region` (texture pixels), top row first and
   * unpremultiplied, as an ImageData holds them. Waits for the GPU. */
  read(texture: WebGLTexture, region: Rect) {
    const gl = this.gl, framebuffer = this.reader ??= gl.createFramebuffer()!;
    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
    const pixels = new Uint8ClampedArray(region.width * region.height * 4);
    gl.readPixels(region.x, region.y, region.width, region.height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, null, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    for (let index = 0; index < pixels.length; index += 4) {
      const alpha = pixels[index + 3]!;
      if (alpha === 0 || alpha === 255) continue;
      for (let channel = 0; channel < 3; channel++) pixels[index + channel] = pixels[index + channel]! * 255 / alpha;
    }
    return pixels;
  }

  render(clear: Rgba, draws: readonly Draw[]) {
    this.paint(null, this.canvas.width, this.canvas.height, clear, draws);
    this.gl.flush();
  }

  /** Compose a full-resolution transparent layer for a single linear blend. */
  group(name: string, draws: readonly Draw[]) {
    const target = this.target(name, 1);
    this.paint(target.framebuffer, target.width, target.height, [0, 0, 0, 0], draws, true);
    return target.texture;
  }

  /** Own a copy of an interrupted blend independently of reusable targets. */
  snapshot(draws: readonly Draw[]) {
    const gl = this.gl, texture = this.texture();
    let framebuffer: WebGLFramebuffer | null = null;
    try {
      framebuffer = gl.createFramebuffer();
      if (!framebuffer) throw new Error('Snapshot framebuffer unavailable');
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, this.canvas.width, this.canvas.height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
      this.paint(framebuffer, this.canvas.width, this.canvas.height, [0, 0, 0, 0], draws, true);
      return texture;
    } catch (error) { gl.deleteTexture(texture); throw error; }
    finally { if (framebuffer) gl.deleteFramebuffer(framebuffer); gl.bindFramebuffer(gl.FRAMEBUFFER, null); }
  }

  private target(role: string, divisor: number) {
    const width = Math.max(1, Math.round(this.canvas.width / divisor)), height = Math.max(1, Math.round(this.canvas.height / divisor));
    const existing = this.targets.get(role);
    if (existing?.width === width && existing.height === height) return existing;
    if (existing) { this.gl.deleteTexture(existing.texture); this.gl.deleteFramebuffer(existing.framebuffer); }
    const gl = this.gl, texture = this.texture(), framebuffer = gl.createFramebuffer()!;
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
    const target = { framebuffer, texture, width, height };
    this.targets.set(role, target);
    return target;
  }

  private pass(source: Target, destination: Target, step: [number, number], saturation = 1) {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, destination.framebuffer);
    gl.viewport(0, 0, destination.width, destination.height);
    gl.uniform1f(this.blur.saturation, saturation);
    gl.uniform2f(this.blur.step, step[0] / source.width, step[1] / source.height);
    gl.bindTexture(gl.TEXTURE_2D, source.texture);
    gl.drawArrays(gl.TRIANGLES, 0, 6);
  }

  private blurFromSource(initial: Target, name: string, filter?: ComposerFilter) {
    const gl = this.gl;
    // Keep each Gaussian sample roughly one texel apart. Jumping over several
    // texels preserves stripes from the card instead of filtering them out.
    const sigma = 1.69 * Math.SQRT2;
    const divisor = filter ? 2 ** Math.max(1, Math.min(8, Math.round(Math.log2(filter.blur * this.viewport.dpr / sigma)))) : 8;
    const target = this.target(name, divisor), spare = this.target(`spare:${divisor}`, divisor);
    let source = initial;
    gl.disable(gl.BLEND);
    gl.useProgram(this.blur.program);
    gl.activeTexture(gl.TEXTURE0);
    // Repeated 2x reductions average the intervening pixels before the blur.
    for (let level = 4; level < divisor; level *= 2) {
      const next = this.target(`downsample:${level}`, level);
      this.pass(source, next, [0, 0]); source = next;
    }
    this.pass(source, target, [0, 0]);
    const dx = filter ? filter.blur * target.width / (this.viewport.width * sigma) : 1;
    const dy = filter ? filter.blur * target.height / (this.viewport.height * sigma) : 1;
    for (let round = 0; round < 2; round++) {
      this.pass(target, spare, [dx, 0]);
      this.pass(spare, target, [0, dy], round === 1 ? filter?.saturation : 1);
    }
    gl.enable(gl.BLEND);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return target;
  }

  /** The scene `draws` describe, blurred like a CSS backdrop filter. Drawn at
   * half size, reduced to the blur kernel's resolution and blurred twice each way; the result is
   * a texture to draw with `flip`, kept under `name` until the next call, as
   * is the scene before blurring, `sharp(name)`. */
  backdrop(name: string, clear: Rgba, draws: readonly Draw[], filter?: ComposerFilter) {
    const source = this.target(`${name}:sharp`, 2);
    this.paint(source.framebuffer, source.width, source.height, clear, draws);
    return this.blurFromSource(source, name, filter).texture;
  }

  /** Pre-renders the three-stage progressive Home reading sheet into one target. */
  sheetBackdrop(name: string, clear: Rgba, draws: readonly Draw[], filters: readonly [ComposerFilter, ComposerFilter, ComposerFilter], sharpSource?: string) {
    let source = sharpSource ? this.targets.get(`${sharpSource}:sharp`) : undefined;
    if (!source) {
      source = this.target(`${name}:sharp`, 2);
      this.paint(source.framebuffer, source.width, source.height, clear, draws);
    }
    const soft = this.blurFromSource(source, `${name}:soft`, filters[0]);
    const medium = this.blurFromSource(source, `${name}:medium`, filters[1]);
    const strong = this.blurFromSource(source, `${name}:strong`, filters[2]);
    const gl = this.gl, target = this.target(name, 2);
    gl.disable(gl.BLEND);
    gl.useProgram(this.sheetProgram);
    gl.bindFramebuffer(gl.FRAMEBUFFER, target.framebuffer);
    gl.viewport(0, 0, target.width, target.height);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, soft.texture);
    gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, medium.texture);
    gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, strong.texture);
    gl.drawArrays(gl.TRIANGLES, 0, 6);
    gl.activeTexture(gl.TEXTURE0);
    gl.enable(gl.BLEND);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return target.texture;
  }

  /** Copy just the reduced image. The visible board is drawn into the default
   * framebuffer immediately afterwards, in the same worker frame. */
  paintBackdrop(name: string, output: OffscreenCanvasRenderingContext2D, extra?: OffscreenCanvasRenderingContext2D) {
    const { framebuffer, width, height } = this.targets.get(name)!;
    const gl = this.gl;
    if (output.canvas.width !== width) output.canvas.width = width;
    if (output.canvas.height !== height) output.canvas.height = height;
    if (extra) {
      if (extra.canvas.width !== width) extra.canvas.width = width;
      if (extra.canvas.height !== height) extra.canvas.height = height;
    }
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, framebuffer);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);
    gl.blitFramebuffer(0, 0, width, height, 0, this.canvas.height - height, width, this.canvas.height, gl.COLOR_BUFFER_BIT, gl.NEAREST);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    output.drawImage(this.canvas, 0, 0, width, height, 0, 0, width, height);
    extra?.drawImage(this.canvas, 0, 0, width, height, 0, 0, width, height);
  }

  /** The scene the last `backdrop(name)` blurred, at half size. */
  sharp(name: string) { return this.targets.get(`${name}:sharp`)?.texture; }

  private paint(framebuffer: WebGLFramebuffer | null, pixelWidth: number, pixelHeight: number, clear: Rgba, draws: readonly Draw[], transparent = false) {
    const gl = this.gl, u = this.uniforms, { width, height } = this.viewport;
    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
    gl.viewport(0, 0, pixelWidth, pixelHeight);
    gl.clearColor(clear[0], clear[1], clear[2], transparent ? 0 : 1); gl.clear(gl.COLOR_BUFFER_BIT);
    gl.useProgram(this.program);
    gl.uniform2f(u.viewport, width, height);
    // The prior screen pass may have sampled this framebuffer's sharp
    // backdrop on unit 2. Unbind it before drawing any offscreen target.
    for (const unit of [gl.TEXTURE0, gl.TEXTURE1, gl.TEXTURE2]) { gl.activeTexture(unit); gl.bindTexture(gl.TEXTURE_2D, null); }
    gl.activeTexture(gl.TEXTURE0);
    for (const draw of draws) {
      const { rect, clip, color = [1, 1, 1, 1] } = draw;
      if (draw.opacity <= 0 || rect.width <= 0 || rect.height <= 0 || (!draw.rotation && (rect.x > width || rect.y > height
        || rect.x + rect.width < 0 || rect.y + rect.height < 0))) continue;
      gl.uniform4f(u.rect, rect.x, rect.y, rect.width, rect.height);
      gl.uniform4f(u.clip, clip.x, clip.y, clip.width, clip.height);
      const bounds = draw.bounds ?? { x: 0, y: 0, width, height };
      gl.uniform4f(u.bounds, bounds.x, bounds.y, bounds.width, bounds.height);
      const exclude = draw.exclude ?? { x: 0, y: 0, width: 0, height: 0 };
      gl.uniform4f(u.exclude, exclude.x, exclude.y, exclude.width, exclude.height);
      gl.uniform4f(u.color, color[0], color[1], color[2], color[3]);
      if (draw.colorSource) { gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, draw.colorSource); gl.activeTexture(gl.TEXTURE0); }
      if (draw.liquid) {
        const { rect: glass, radius, softness, sharp } = draw.liquid;
        gl.uniform4f(u.glass, glass.x, glass.y, glass.width, glass.height);
        gl.uniform1f(u.glassRadius, radius); gl.uniform1f(u.glassSoftness, softness);
        gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, sharp); gl.activeTexture(gl.TEXTURE0);
      }
      const color2 = draw.color2 ?? color;
      gl.uniform4f(u.color2, color2[0], color2[1], color2[2], color2[3]);
      gl.uniform1f(u.opacity, draw.opacity);
      gl.uniform1f(u.radius, draw.radius);
      gl.uniform1f(u.kind, draw.kind);
      gl.uniform1f(u.softness, draw.softness ?? 8);
      const pattern = draw.pattern ?? [0, 0, 0, 0];
      gl.uniform4f(u.pattern, pattern[0], pattern[1], pattern[2], pattern[3]);
      const slice = draw.slice;
      gl.uniform2f(u.sliceSize, slice?.width ?? 0, slice?.height ?? 0);
      gl.uniform4f(u.sliceInsets, slice?.left ?? 0, slice?.right ?? 0, slice?.top ?? 0, slice?.bottom ?? 0);
      gl.uniform1f(u.flip, draw.flip ? 1 : 0);
      gl.uniform1f(u.rotation, draw.rotation ?? 0);
      gl.uniform2f(u.pivot, draw.pivot?.[0] ?? 0, draw.pivot?.[1] ?? 0);
      if (draw.mask) { gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, draw.mask); gl.activeTexture(gl.TEXTURE0); }
      gl.bindTexture(gl.TEXTURE_2D, draw.texture ?? this.blank);
      if (draw.erase) gl.blendFunc(gl.ZERO, gl.ONE_MINUS_SRC_ALPHA);
      gl.drawArrays(gl.TRIANGLES, 0, 6);
      if (draw.erase) gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    }
  }
}
