import { TriangleStream } from "./triangles.js";
import type {
  DrawItem,
  LayerGroup,
  ProjectModel,
  EvaluatedMesh,
  Pose,
} from "@riloom/contracts";
import {
  compositionPlan,
  layerTree,
  workingPixels,
  type LayerNode,
  type CompositePlan,
} from "@riloom/core";
import {
  activeMask,
  maskOrigin,
  pixelCenter,
  evaluateScene,
  surfaceSampler,
  type SceneGeometry,
  type ViewTransform,
  type PixelSource,
  type ScenePixels,
  type MaskPixels,
} from "@riloom/evaluation";
import { rasterize } from "./raster.js";
export {
  channelAt,
  hitTest,
  sampleComposite,
  meshTexels,
  type ViewTransform,
  type PixelSource,
  type ScenePixels,
  type MaskPixels,
} from "@riloom/evaluation";
function isolationDepth(nodes: LayerNode[]): number {
  let max = 0;
  for (const node of nodes)
    if ("children" in node && node.visible && node.opacity > 0)
      max = Math.max(
        max,
        (node.opacity < 1 || activeMask(node) ? 1 : 0) +
          isolationDepth(node.children),
      );
  return max;
}
// Track lower bounds for positive alpha and positive (1 - alpha) in
// each live slot. Intersections multiply the first bound, source-over
// and unions multiply the second. Inversion exposes a lost complement.
function needsDoublePrecision(
  plan: CompositePlan,
  scene: SceneGeometry,
  sources: ScenePixels,
) {
  const unit = { alpha: 1, gap: 1, paths: 0 };
  const slots: (typeof unit)[] = [];
  const epsilon = 2 ** -23;
  for (const { op, node, a, b, out, invert, union } of plan.steps) {
    const first = slots[a] ?? unit,
      second = slots[b] ?? unit;
    let { alpha, gap } = first;
    if (invert) {
      if (gap <= first.paths * epsilon) return true;
      [alpha, gap] = [gap, alpha];
    }
    if (op === "atop") {
      alpha = second.alpha;
      gap = second.gap;
    } else if (op === "over" || (union && b >= 0)) {
      alpha = Math.min(alpha, second.alpha);
      gap *= second.gap;
    } else {
      alpha *= second.alpha;
      gap = Math.min(gap, second.gap);
    }
    if (op === "paint" || (op === "gate" && !("assetId" in node))) {
      const { opacity } = node;
      if (opacity < 1 && Math.fround(opacity) === 1) return true;
      alpha *= opacity;
      if (opacity < 1) gap = Math.min(gap, 1 - opacity);
      const mask = activeMask(node);
      if (mask) {
        const d = mask.density;
        if (d < 1 && Math.fround(d) === 1) return true;
        alpha *= d === 1 ? 1 / 255 : 1 - d;
        gap = Math.min(gap, d / 255);
      }
      if ("assetId" in node) {
        const channel =
          sources.get(node.assetId)?.asset.bitDepth === 16
            ? 1 / 65535
            : 1 / 255;
        alpha *= channel;
        // Several faces of a folded mesh can cover one sample.
        gap = scene.meshes.has(node.id) ? 0 : Math.min(gap, channel);
      }
    }
    // Some devices flush subnormal floats to zero. Count repeated paths
    // through shared sources when estimating half an sRGB display code.
    if (alpha < 2 ** -126) return true;
    const paths = 1 + first.paths + second.paths;
    if (op === "mask" && paths * epsilon * 12.92 * 255 > 0.5) return true;
    if (out >= 0) slots[out] = { alpha, gap, paths };
  }
  return false;
}
const vertex = `#version 300 es
in vec2 corner;
uniform vec2 viewport;
uniform vec3 view;
uniform vec2 origin;
uniform vec2 size;
void main() {
  // Cover every candidate pixel. The fragment shader decides edge membership.
  vec2 first = floor(view.xy + origin * view.z);
  vec2 last = ceil(view.xy + (origin + size) * view.z);
  vec2 point = mix(first, last, corner);
  gl_Position = vec4(point / viewport * vec2(2.0, -2.0) + vec2(-1.0, 1.0), 0.0, 1.0);
}`;
const maskShader = `uniform sampler2D coverageImage;
uniform vec4 maskBounds;
uniform float maskDefault;
uniform float maskDensity;
uniform highp sampler2D coordinates;
vec2 sourcePixel(vec2 origin) {
  ivec2 at = ivec2(gl_FragCoord.xy);
  vec2 point = vec2(texelFetch(coordinates, ivec2(at.x, 0), 0).r,
                    texelFetch(coordinates, ivec2(at.y, 0), 0).g);
  return floor(point - origin);
}
bool inside(vec2 point, vec2 extent) {
  return all(greaterThanEqual(point, vec2(0.0))) && all(lessThan(point, extent));
}
float maskAt(vec2 offset) {
  if (maskDensity == 0.0) return 1.0;
  float value = maskDefault;
  if (inside(offset, maskBounds.zw))
    value = texelFetch(coverageImage, ivec2(offset), 0).r;
  return mix(1.0, value, maskDensity);
}
float maskFactor(){ return maskAt(sourcePixel(maskBounds.xy)); }`;
const indexedVertex = `#version 300 es
layout(location=0) in vec4 corner;
out highp vec2 textureUV;
void main() {
  gl_Position = vec4(corner.xy, 0.0, 1.0);
  textureUV = corner.zw;
}`;
const layerShader = `precision highp float;
precision highp int;
uniform highp sampler2D image;
uniform float opacity;
uniform vec3 layerId;
layout(location=0) out vec4 color;
layout(location=1) out vec4 hit;
${maskShader}
void composite(ivec2 pos, float coverage) {
  vec4 pixel = texelFetch(image, pos, 0);
  float alpha = pixel.a * opacity * coverage;
  if (alpha <= 0.0) discard;
  vec3 c=pixel.rgb;
  vec3 linear=mix(pow((c + 0.055) / 1.055, vec3(2.4)), c / 12.92, lessThanEqual(c, vec3(0.04045)));
  color=vec4(linear*alpha,alpha);
  // This attachment has its own opaque blend source. Transparent texels
  // discard both outputs and leave the previously visible layer untouched.
  hit=vec4(layerId,1.0);
}`;
const fragment = `#version 300 es
${layerShader}
uniform vec2 origin;
uniform vec2 size;
void main() {
  vec2 offset = sourcePixel(origin);
  if (!inside(offset, size)) discard;
  composite(ivec2(offset),maskFactor());
}`;
const indexedFragment = `#version 300 es
${layerShader}
uniform bool linked;
in highp vec2 textureUV;
void main() {
  ivec2 extent=textureSize(image,0);
  vec2 coord=textureUV*vec2(extent);
  ivec2 pos=clamp(ivec2(floor(coord)),ivec2(0),extent-1);
  composite(pos,linked?maskAt(vec2(pos)-maskBounds.xy):maskFactor());
}`;
const meshFragment = `#version 300 es
${layerShader}
uniform highp usampler2D addresses;
uniform ivec2 cornerPixel;
uniform bool linked;
void main() {
  ivec2 at = (ivec2(gl_FragCoord.xy)-cornerPixel) * ivec2(1,-1);
  uint address=texelFetch(addresses,at,0).r;
  if(address==0u) discard;
  int width=textureSize(image,0).x;
  int index=int(address-1u);
  ivec2 pos=ivec2(index%width,index/width);
  composite(pos,linked?maskAt(vec2(pos)-maskBounds.xy):maskFactor());
}`;
const outputVertex = `#version 300 es
in vec2 corner;
out vec2 uv;
void main() { gl_Position = vec4(corner * 2.0 - 1.0, 0.0, 1.0); uv = corner; }`;
const groupFragment = `#version 300 es
precision highp float;
uniform sampler2D image;
uniform highp sampler2D groupHits;
uniform float opacity;
in vec2 uv;
layout(location=0) out vec4 color;
layout(location=1) out vec4 hit;
${maskShader}
void main() {
  color = texture(image, uv) * (opacity * maskFactor());
  if(color.a<=0.0) discard;
  hit=texelFetch(groupHits,ivec2(gl_FragCoord.xy),0);
}`;
// Each instruction reads only finished surfaces. Use integer framebuffer
// addresses so alpha, color and the picked object share the exact same sample.
const compositionFragment = `#version 300 es
precision highp float;
precision highp int;
uniform highp sampler2D image;
uniform highp sampler2D second;
uniform highp sampler2D frontHits;
uniform highp sampler2D backHits;
uniform bool hasSecond;
uniform bool inverseInput;
uniform bool useUnion;
uniform bool preview;
uniform int operation;
uniform float opacity;
layout(location=0) out vec4 color;
layout(location=1) out vec4 hit;
${maskShader}
void main() {
  ivec2 p=ivec2(gl_FragCoord.xy);
  vec4 front=texelFetch(image,p,0);
  vec4 back=texelFetch(second,p,0);
  if(operation==0) {
    color=front+back*(1.0-front.a);
    hit=front.a>0.0?texelFetch(frontHits,p,0):texelFetch(backHits,p,0);
  } else if(operation==3) {
    color=vec4(front.rgb*back.a + back.rgb*(1.0-front.a),back.a);
    hit=back.a>0.0 ? (front.a>0.0 ? texelFetch(frontHits,p,0) : texelFetch(backHits,p,0)) : vec4(0.0);
  } else if(operation==1) {
    color=front*(opacity*maskFactor()*(hasSecond?back.a:1.0));
    hit=color.a>0.0?texelFetch(frontHits,p,0):vec4(0.0);
  } else {
    float a=inverseInput?1.0-front.a:front.a;
    if(hasSecond) a=useUnion?a+(1.0-a)*back.a:a*back.a;
    color=preview?vec4(vec3(a),1.0):vec4(0.0,0.0,0.0,a);
    hit=vec4(0.0);
  }
}`;
const outputFragment = `#version 300 es
precision highp float;
uniform highp sampler2D image;
in vec2 uv;
out vec4 color;
void main() {
  vec4 pixel = texture(image, uv);
  vec3 c = pixel.a > 0.0 ? max(pixel.rgb / pixel.a, vec3(0.0)) : vec3(0.0);
  vec3 encoded = mix(1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, c * 12.92, lessThanEqual(c, vec3(0.0031308)));
  color = vec4(encoded * pixel.a, pixel.a);
}`;
export interface ViewFrame {
  left: number;
  top: number;
  width: number;
  height: number;
}
export class SceneRenderer {
  private readonly gl: WebGL2RenderingContext;
  private readonly maxTextureSize: number;
  private readonly layers: WebGLProgram;
  private readonly meshProgram: WebGLProgram;
  private readonly indexed: WebGLProgram;
  private readonly stream = new TriangleStream();
  private readonly vertices: WebGLBuffer;
  private readonly indices: WebGLBuffer;
  private hits: WebGLTexture | null = null;
  private readonly hitIds: string[] = [];
  private readonly addresses: WebGLTexture;
  private readonly output: WebGLProgram;
  private readonly groupProgram: WebGLProgram;
  private readonly compositionProgram: WebGLProgram;
  private readonly groupTargets: {
    texture: WebGLTexture;
    hits: WebGLTexture | null;
    framebuffer: WebGLFramebuffer;
  }[] = [];
  private readonly corners: WebGLBuffer;
  private readonly framebuffer: WebGLFramebuffer;
  private readonly composite: WebGLTexture;
  private readonly coordinates: WebGLTexture;
  private coordinateView: ViewTransform | undefined;
  private readonly textures = new Map<string, WebGLTexture>();
  private readonly floatBlend: boolean;
  private fullPrecision = false;
  private width = 0;
  private height = 0;
  constructor(readonly canvas: HTMLCanvasElement) {
    const gl = canvas.getContext("webgl2", {
      alpha: true,
      premultipliedAlpha: true,
      antialias: false,
    });
    if (!gl || !gl.getExtension("EXT_color_buffer_float"))
      throw new Error("视口需要支持浮点合成的 WebGL2");
    if ("drawingBufferColorSpace" in gl) gl.drawingBufferColorSpace = "srgb";
    this.gl = gl;
    this.floatBlend = !!gl.getExtension("EXT_float_blend");
    this.maxTextureSize = gl.getParameter(gl.MAX_TEXTURE_SIZE) as number;
    this.layers = this.program(vertex, fragment);
    this.meshProgram = this.program(vertex, meshFragment);
    this.indexed = this.program(indexedVertex, indexedFragment);
    this.vertices = gl.createBuffer()!;
    this.indices = gl.createBuffer()!;
    this.addresses = gl.createTexture()!;
    this.output = this.program(outputVertex, outputFragment);
    this.groupProgram = this.program(outputVertex, groupFragment);
    this.compositionProgram = this.program(outputVertex, compositionFragment);
    this.corners = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.corners);
    gl.bufferData(
      gl.ARRAY_BUFFER,
      new Float32Array([0, 0, 1, 0, 0, 1, 0, 1, 1, 0, 1, 1]),
      gl.STATIC_DRAW,
    );
    this.framebuffer = gl.createFramebuffer()!;
    this.composite = gl.createTexture()!;
    this.coordinates = gl.createTexture()!;
  }
  private program(vertexSource: string, fragmentSource: string): WebGLProgram {
    const gl = this.gl,
      program = gl.createProgram()!;
    for (const [type, source] of [
      [gl.VERTEX_SHADER, vertexSource],
      [gl.FRAGMENT_SHADER, fragmentSource],
    ] as const) {
      const shader = gl.createShader(type)!;
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
        gl.deleteShader(shader);
        gl.deleteProgram(program);
        throw new Error("视口图形程序初始化失败");
      }
      gl.attachShader(program, shader);
      gl.deleteShader(shader);
    }
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      gl.deleteProgram(program);
      throw new Error("视口着色器链接失败");
    }
    return program;
  }
  private bind(program: WebGLProgram): void {
    const gl = this.gl;
    gl.useProgram(program);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.corners);
    const corner = gl.getAttribLocation(program, "corner");
    gl.enableVertexAttribArray(corner);
    gl.vertexAttribPointer(corner, 2, gl.FLOAT, false, 0, 0);
    gl.activeTexture(gl.TEXTURE0);
    gl.uniform1i(gl.getUniformLocation(program, "image"), 0);
  }
  private sampling(texture: WebGLTexture): void {
    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  }
  private bindCoordinates(view: ViewTransform) {
    const gl = this.gl,
      previous = this.coordinateView;
    gl.activeTexture(gl.TEXTURE2);
    try {
      this.sampling(this.coordinates);
      const { width, height, x, y, scale } = view;
      if (
        previous &&
        previous.width === width &&
        previous.height === height &&
        previous.x === x &&
        previous.y === y &&
        previous.scale === scale
      )
        return;
      const length = Math.max(width, height);
      const centers = new Float32Array(2 * length);
      for (let i = 0; i < width; i++) centers[2 * i] = pixelCenter(i, x, scale);
      // gl_FragCoord counts rows from the bottom of the framebuffer.
      for (let j = 0; j < height; j++)
        centers[2 * j + 1] = pixelCenter(height - 1 - j, y, scale);
      this.coordinateView = undefined;
      gl.texImage2D(
        gl.TEXTURE_2D,
        0,
        gl.RG32F,
        length,
        1,
        0,
        gl.RG,
        gl.FLOAT,
        centers,
      );
      if (gl.getError() !== gl.NO_ERROR)
        throw new Error("视口采样坐标更新失败，请重试");
      this.coordinateView = { ...view };
    } finally {
      gl.activeTexture(gl.TEXTURE0);
    }
  }
  private allocateTarget(
    texture: WebGLTexture,
    hits: WebGLTexture | null,
    framebuffer: WebGLFramebuffer,
    width: number,
    height: number,
  ) {
    const gl = this.gl;
    this.sampling(texture);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      this.fullPrecision ? gl.RGBA32F : gl.RGBA16F,
      width,
      height,
      0,
      gl.RGBA,
      this.fullPrecision ? gl.FLOAT : gl.HALF_FLOAT,
      null,
    );
    if (gl.getError() !== gl.NO_ERROR)
      throw new Error("视口合成缓冲区分配失败，请缩小视口后重试");
    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
    gl.framebufferTexture2D(
      gl.FRAMEBUFFER,
      gl.COLOR_ATTACHMENT0,
      gl.TEXTURE_2D,
      texture,
      0,
    );
    if (hits) {
      this.sampling(hits);
      gl.texImage2D(
        gl.TEXTURE_2D,
        0,
        gl.RGBA8,
        width,
        height,
        0,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
        null,
      );
    }
    gl.framebufferTexture2D(
      gl.FRAMEBUFFER,
      gl.COLOR_ATTACHMENT1,
      gl.TEXTURE_2D,
      hits,
      0,
    );
    gl.drawBuffers(
      hits
        ? [gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1]
        : [gl.COLOR_ATTACHMENT0],
    );
    if (gl.getError() !== gl.NO_ERROR)
      throw new Error("视口点选缓冲区创建失败，请缩小视口");
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE)
      throw new Error("视口合成缓冲区创建失败");
  }
  private trimGroups(count: number) {
    for (const target of this.groupTargets.splice(count)) {
      this.gl.deleteTexture(target.texture);
      this.gl.deleteTexture(target.hits);
      this.gl.deleteFramebuffer(target.framebuffer);
    }
  }
  private groupTarget(depth: number) {
    const existing = this.groupTargets[depth];
    if (existing) return existing;
    const gl = this.gl,
      texture = gl.createTexture(),
      hits = this.hits ? gl.createTexture() : null,
      framebuffer = gl.createFramebuffer();
    try {
      if (!texture || !framebuffer || (this.hits && !hits))
        throw new Error("分组缓冲区创建失败");
      this.allocateTarget(texture, hits, framebuffer, this.width, this.height);
      const target = { texture, hits, framebuffer };
      this.groupTargets.push(target);
      return target;
    } catch (error) {
      gl.deleteTexture(texture);
      gl.deleteTexture(hits);
      gl.deleteFramebuffer(framebuffer);
      throw error;
    }
  }
  private bindMask(
    node: DrawItem | LayerGroup,
    program: WebGLProgram,
    masks: MaskPixels | undefined,
    used: Set<string>,
  ): boolean {
    const gl = this.gl,
      mask = activeMask(node);
    gl.uniform1f(
      gl.getUniformLocation(program, "maskDensity"),
      mask?.density ?? 0,
    );
    gl.uniform1i(
      gl.getUniformLocation(program, "coverageImage"),
      mask?.coverage ? 1 : 0,
    );
    if (!mask) return true;
    const [left, top] =
      (program === this.meshProgram || program === this.indexed) && mask.linked
        ? [mask.left, mask.top]
        : maskOrigin(node, mask);
    gl.uniform4f(
      gl.getUniformLocation(program, "maskBounds"),
      left,
      top,
      mask.width,
      mask.height,
    );
    gl.uniform1f(
      gl.getUniformLocation(program, "maskDefault"),
      mask.defaultColor / 255,
    );
    if (!mask.coverage) return true;
    const { digest } = mask.coverage.hash,
      data = masks?.get(digest);
    if (!data || data.length !== mask.width * mask.height) return false;
    if (mask.width > this.maxTextureSize || mask.height > this.maxTextureSize)
      throw new Error(
        `图层“${node.name}”的遮罩尺寸超过当前设备的纹理边长上限 ${this.maxTextureSize}`,
      );
    const key = ["mask", digest, mask.width, mask.height].join(":");
    used.add(key);
    gl.activeTexture(gl.TEXTURE1);
    try {
      const cached = this.textures.get(key);
      if (cached) this.sampling(cached);
      else {
        const texture = gl.createTexture();
        if (!texture) throw new Error("遮罩纹理创建失败");
        const alignment = gl.getParameter(gl.UNPACK_ALIGNMENT) as number;
        try {
          this.sampling(texture);
          gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
          gl.texImage2D(
            gl.TEXTURE_2D,
            0,
            gl.R8,
            mask.width,
            mask.height,
            0,
            gl.RED,
            gl.UNSIGNED_BYTE,
            data,
          );
          if (gl.getError() !== gl.NO_ERROR)
            throw new Error(`图层“${node.name}”的遮罩纹理上传失败，请重试。`);
          this.textures.set(key, texture);
        } catch (error) {
          gl.deleteTexture(texture);
          throw error;
        } finally {
          gl.pixelStorei(gl.UNPACK_ALIGNMENT, alignment);
        }
      }
    } finally {
      gl.activeTexture(gl.TEXTURE0);
    }
    return true;
  }
  private drawMesh(
    mesh: EvaluatedMesh,
    source: PixelSource,
    view: ViewTransform,
    item: DrawItem,
  ) {
    const geometry = rasterize(
      mesh,
      source.asset.width,
      source.asset.height,
      view,
    );
    if (!geometry) return;
    const { left, top, width, height, pages } = geometry;
    const gl = this.gl,
      p = this.meshProgram;
    gl.uniform2f(gl.getUniformLocation(p, "origin"), left, top);
    gl.uniform2f(gl.getUniformLocation(p, "size"), width, height);
    gl.uniform2i(
      gl.getUniformLocation(p, "cornerPixel"),
      left,
      view.height - top - 1,
    );
    gl.uniform1f(gl.getUniformLocation(p, "opacity"), item.opacity);
    gl.uniform1i(gl.getUniformLocation(p, "linked"), item.mask?.linked ? 1 : 0);
    gl.activeTexture(gl.TEXTURE3);
    try {
      this.sampling(this.addresses);
      for (const page of pages) {
        gl.texImage2D(
          gl.TEXTURE_2D,
          0,
          gl.R32UI,
          width,
          height,
          0,
          gl.RED_INTEGER,
          gl.UNSIGNED_INT,
          page,
        );
        if (gl.getError() !== gl.NO_ERROR)
          throw new Error("网格采样缓冲区分配失败，请缩小视口");
        gl.drawArrays(gl.TRIANGLES, 0, 6);
      }
    } finally {
      gl.activeTexture(gl.TEXTURE0);
    }
  }
  private drawPrecise(
    plan: CompositePlan,
    scene: SceneGeometry,
    sources: ScenePixels,
    masks: MaskPixels | undefined,
    view: ViewTransform,
  ) {
    const gl = this.gl;
    const { width, height } = view;
    const colors = new Float32Array(width * height * 4);
    const hits = new Uint8Array(width * height * 4);
    const ids = new Map(scene.items.map((n) => [n.id, this.hitIds.push(n.id)]));
    const sample = surfaceSampler(plan, scene, sources, masks, view);
    const gray = plan.steps.at(-1)?.op === "mask";
    for (let y = 0; y < height; y++) {
      let at = (height - 1 - y) * width * 4;
      for (let x = 0; x < width; x++, at += 4) {
        const { color, hit } = sample(x, y);
        if (gray) {
          colors.fill(color[3], at, at + 3);
          colors[at + 3] = 1;
        } else colors.set(color, at);
        if (!hit) continue;
        const id = ids.get(hit)!;
        hits[at] = id;
        hits[at + 1] = id >> 8;
        hits[at + 2] = id >> 16;
        hits[at + 3] = 255;
      }
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.activeTexture(gl.TEXTURE0);
    this.sampling(this.composite);
    gl.texSubImage2D(
      gl.TEXTURE_2D,
      0,
      0,
      0,
      width,
      height,
      gl.RGBA,
      gl.FLOAT,
      colors,
    );
    this.sampling(this.hits!);
    gl.texSubImage2D(
      gl.TEXTURE_2D,
      0,
      0,
      0,
      width,
      height,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      hits,
    );
    if (gl.getError() !== gl.NO_ERROR)
      throw new Error("无法上传高精度合成结果，请降低显示分辨率");
  }
  draw(
    model: ProjectModel,
    sources: ScenePixels,
    zoom = 1,
    masks?: MaskPixels,
    pose?: Pose,
    frame?: ViewFrame,
    previewTarget?: import("@riloom/core").CoverageTarget,
    only?: ReadonlySet<string>,
    resolution = 1,
  ): ViewTransform {
    const gl = this.gl,
      canvas = this.canvas;
    const ratio = Math.min(globalThis.devicePixelRatio || 1, 2) * resolution;
    let width = Math.max(
      1,
      Math.round(canvas.clientWidth * ratio || canvas.width),
    );
    let height = Math.max(
      1,
      Math.round(canvas.clientHeight * ratio || canvas.height),
    );
    const scene = evaluateScene(model, pose);
    const plan = compositionPlan(
      scene.items,
      model.groups,
      false,
      previewTarget,
      only,
    );
    const tree = plan ? [] : layerTree(scene.items, model.groups);
    // Two nonzero 16-bit input alphas can intersect below the smallest
    // representable half float. Never use half-float slots for object masks.
    const fullPrecision = !!plan?.steps.some(
      (s) => s.op === "mask" || s.op === "atop" || s.op === "clip",
    );
    const precise =
      fullPrecision &&
      plan &&
      (needsDoublePrecision(plan, scene, sources) ||
        (!this.floatBlend && scene.meshes.size > 0));
    const depth = precise ? 0 : (plan?.slots ?? isolationDepth(tree));
    this.trimGroups(depth);
    // Bound the live target bytes, or the work per frame for CPU evaluation.
    const cost =
      precise && plan
        ? Math.max(2, plan.steps.length)
        : (depth + 1) * (fullPrecision ? 20 / 12 : 1);
    const reduction = Math.min(
      1,
      Math.min(4096, this.maxTextureSize) / width,
      Math.min(4096, this.maxTextureSize) / height,
      Math.sqrt(8_000_000 / (width * height * cost)),
    );
    width = Math.max(1, Math.round(width * reduction));
    height = Math.max(1, Math.round(height * reduction));
    const needsHits = !!plan || scene.meshes.size > 0;
    if (
      width !== this.width ||
      height !== this.height ||
      needsHits !== !!this.hits ||
      fullPrecision !== this.fullPrecision
    ) {
      this.fullPrecision = fullPrecision;
      canvas.width = width;
      canvas.height = height;
      this.trimGroups(0);
      const hits = needsHits ? (this.hits ?? gl.createTexture()) : null;
      if (needsHits && !hits) throw new Error("视口点选缓冲区创建失败");
      try {
        this.allocateTarget(
          this.composite,
          hits,
          this.framebuffer,
          width,
          height,
        );
      } catch (error) {
        if (hits !== this.hits) gl.deleteTexture(hits);
        this.width = 0;
        this.height = 0;
        throw error;
      }
      if (hits !== this.hits) gl.deleteTexture(this.hits);
      this.hits = hits;
      this.width = width;
      this.height = height;
    }
    const bounds = frame ?? { left: 0, top: 0, ...model.canvas };
    const scale = Math.min(width / bounds.width, height / bounds.height) * zoom;
    const transform = {
      scale,
      x: (width - bounds.width * scale) / 2 - bounds.left * scale,
      y: (height - bounds.height * scale) / 2 - bounds.top * scale,
      width,
      height,
    };
    const used = new Set<string>();
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.framebuffer);
    gl.viewport(0, 0, width, height);
    this.hitIds.length = 0;
    gl.disable(gl.DITHER);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    this.bindCoordinates(transform);
    for (const program of [
      this.groupProgram,
      this.layers,
      this.meshProgram,
      this.indexed,
    ]) {
      this.bind(program);
      gl.uniform1i(gl.getUniformLocation(program, "coordinates"), 2);
    }
    this.bind(this.meshProgram);
    gl.uniform3f(gl.getUniformLocation(this.meshProgram, "view"), 0, 0, 1);
    gl.uniform2f(
      gl.getUniformLocation(this.meshProgram, "viewport"),
      width,
      height,
    );
    gl.uniform1i(gl.getUniformLocation(this.meshProgram, "addresses"), 3);
    this.bind(this.layers);
    gl.uniform3f(
      gl.getUniformLocation(this.layers, "view"),
      transform.x,
      transform.y,
      scale,
    );
    gl.uniform2f(gl.getUniformLocation(this.layers, "viewport"), width, height);
    const drawLayer = (item: DrawItem) => {
      const source = sources.get(item.assetId);
      if (!source) return;
      const mesh = scene.meshes.get(item.id);
      const program = mesh
        ? this.stream.prepare(mesh, transform, source.asset)
          ? this.indexed
          : this.meshProgram
        : this.layers;
      this.bind(program);
      if (!this.bindMask(item, program, masks, used)) return;
      if (
        source.asset.width > this.maxTextureSize ||
        source.asset.height > this.maxTextureSize
      )
        throw new Error(
          `图层“${item.name}”的尺寸为 ${source.asset.width}×${source.asset.height}，超过当前设备的纹理边长上限 ${this.maxTextureSize}。请缩小或拆分图层。`,
        );
      const key = [
        workingPixels(source.asset).hash.digest,
        source.asset.width,
        source.asset.height,
        source.asset.bitDepth,
      ].join(":");
      used.add(key);
      let texture = this.textures.get(key);
      if (!texture) {
        texture = gl.createTexture() ?? undefined;
        if (!texture)
          throw new Error(`图层“${item.name}”的纹理创建失败，请重试。`);
        try {
          this.sampling(texture);
          if (source.asset.bitDepth === 8)
            gl.texImage2D(
              gl.TEXTURE_2D,
              0,
              gl.RGBA8,
              source.asset.width,
              source.asset.height,
              0,
              gl.RGBA,
              gl.UNSIGNED_BYTE,
              source.data,
            );
          else {
            const pixels = new Float32Array(source.data.byteLength / 2);
            const view = new DataView(
              source.data.buffer,
              source.data.byteOffset,
              source.data.byteLength,
            );
            for (let i = 0; i < pixels.length; i++)
              pixels[i] = view.getUint16(i * 2, true) / 65535;
            gl.texImage2D(
              gl.TEXTURE_2D,
              0,
              gl.RGBA32F,
              source.asset.width,
              source.asset.height,
              0,
              gl.RGBA,
              gl.FLOAT,
              pixels,
            );
          }
          if (gl.getError() !== gl.NO_ERROR)
            throw new Error(`图层“${item.name}”的纹理上传失败，请重试。`);
        } catch (error) {
          gl.deleteTexture(texture);
          throw error;
        }
        this.textures.set(key, texture);
      } else this.sampling(texture);
      const id = this.hitIds.push(item.id);
      gl.uniform3f(
        gl.getUniformLocation(program, "layerId"),
        (id & 255) / 255,
        ((id >> 8) & 255) / 255,
        ((id >> 16) & 255) / 255,
      );
      if (mesh) {
        if (program === this.indexed) {
          gl.uniform1f(gl.getUniformLocation(program, "opacity"), item.opacity);
          gl.uniform1i(
            gl.getUniformLocation(program, "linked"),
            item.mask?.linked ? 1 : 0,
          );
          this.stream.draw(
            gl,
            this.vertices,
            this.indices,
            mesh.vertices.length,
          );
          if (gl.getError() !== gl.NO_ERROR)
            throw new Error("视口网格绘制失败，请降低网格密度");
        } else this.drawMesh(mesh, source, transform, item);
        return;
      }
      gl.uniform2f(
        gl.getUniformLocation(this.layers, "origin"),
        item.x,
        item.y,
      );
      gl.uniform2f(
        gl.getUniformLocation(this.layers, "size"),
        source.asset.width,
        source.asset.height,
      );
      gl.uniform1f(gl.getUniformLocation(this.layers, "opacity"), item.opacity);
      gl.drawArrays(gl.TRIANGLES, 0, 6);
    };
    const drawNodes = (
      nodes: LayerNode[],
      parent: WebGLFramebuffer,
      level: number,
    ) => {
      for (const node of nodes) {
        if (!node.visible || !node.opacity) continue;
        if (!("children" in node)) drawLayer(node);
        else if (node.opacity === 1 && !activeMask(node))
          drawNodes(node.children, parent, level);
        else {
          const child = this.groupTarget(level);
          gl.bindFramebuffer(gl.FRAMEBUFFER, child.framebuffer);
          gl.clear(gl.COLOR_BUFFER_BIT);
          drawNodes(node.children, child.framebuffer, level + 1);
          gl.bindFramebuffer(gl.FRAMEBUFFER, parent);
          this.bind(this.groupProgram);
          this.sampling(child.texture);
          if (child.hits) {
            gl.activeTexture(gl.TEXTURE4);
            this.sampling(child.hits);
            gl.activeTexture(gl.TEXTURE0);
          }
          gl.uniform1i(
            gl.getUniformLocation(this.groupProgram, "groupHits"),
            child.hits ? 4 : 0,
          );
          gl.uniform1f(
            gl.getUniformLocation(this.groupProgram, "opacity"),
            node.opacity,
          );
          if (this.bindMask(node, this.groupProgram, masks, used))
            gl.drawArrays(gl.TRIANGLES, 0, 6);
          this.bind(this.layers);
        }
      }
    };
    if (plan && precise) {
      this.drawPrecise(plan, scene, sources, masks, transform);
    } else if (plan) {
      const p = this.compositionProgram;
      this.bind(p);
      for (const [name, unit] of [
        ["coordinates", 2],
        ["second", 3],
        ["frontHits", 4],
        ["backHits", 5],
      ] as const)
        gl.uniform1i(gl.getUniformLocation(p, name), unit);
      // Allocate once per live slot, not once per source. A later smaller
      // graph releases high slots through trimGroups just like legacy groups.
      const slots = Array.from({ length: plan.slots }, (_, i) =>
        this.groupTarget(i),
      );
      const unavailable = new Set<number>();
      for (const step of plan.steps) {
        const { node, out, op, a, b } = step;
        gl.bindFramebuffer(
          gl.FRAMEBUFFER,
          out < 0 ? this.framebuffer : slots[out]!.framebuffer,
        );
        gl.clear(gl.COLOR_BUFFER_BIT);
        unavailable.delete(out);
        if (op === "paint" && "assetId" in node) {
          if (!node.visible || !node.opacity) continue;
          const plane = activeMask(node)?.coverage;
          if (
            !sources.has(node.assetId) ||
            (plane && !masks?.has(plane.hash.digest))
          ) {
            unavailable.add(out);
            continue;
          }
          // A single rectangle has no overlapping faces to blend.
          if (scene.meshes.has(node.id)) gl.enable(gl.BLEND);
          else gl.disable(gl.BLEND);
          drawLayer(node);
          continue;
        }
        if (a < 0) continue;
        // An unloaded source is not transparent: inversion must not reveal
        // a layer while the source pixels are still being transferred.
        if (unavailable.has(a) || unavailable.has(b)) {
          unavailable.add(out);
          if (
            op === "mask" ||
            op === "clip" ||
            ((op === "gate" || op === "atop") && unavailable.has(b))
          )
            continue;
        }
        const first = slots[a]!,
          second = slots[b] ?? first;
        gl.disable(gl.BLEND);
        this.bind(p);
        this.sampling(first.texture);
        gl.activeTexture(gl.TEXTURE3);
        this.sampling(second.texture);
        gl.activeTexture(gl.TEXTURE4);
        this.sampling(first.hits!);
        gl.activeTexture(gl.TEXTURE5);
        this.sampling(second.hits!);
        gl.activeTexture(gl.TEXTURE0);
        const group = op === "gate" && !("assetId" in node);
        if (group) {
          if (!node.visible || node.opacity === 0) continue;
          if (!this.bindMask(node, p, masks, used)) {
            unavailable.add(out);
            continue;
          }
        } else {
          gl.uniform1f(gl.getUniformLocation(p, "maskDensity"), 0);
          gl.uniform1i(gl.getUniformLocation(p, "coverageImage"), 0);
        }
        gl.uniform1f(
          gl.getUniformLocation(p, "opacity"),
          group ? node.opacity : 1,
        );
        gl.uniform1i(gl.getUniformLocation(p, "hasSecond"), b < 0 ? 0 : 1);
        gl.uniform1i(
          gl.getUniformLocation(p, "inverseInput"),
          step.invert ? 1 : 0,
        );
        gl.uniform1i(gl.getUniformLocation(p, "useUnion"), step.union ? 1 : 0);
        gl.uniform1i(
          gl.getUniformLocation(p, "preview"),
          out < 0 && op === "mask" ? 1 : 0,
        );
        gl.uniform1i(
          gl.getUniformLocation(p, "operation"),
          op === "over"
            ? 0
            : op === "gate" || op === "clip"
              ? 1
              : op === "atop"
                ? 3
                : 2,
        );
        gl.drawArrays(gl.TRIANGLES, 0, 6);
        if (gl.getError() !== gl.NO_ERROR)
          throw new Error("对象遮罩合成失败，请缩小视口后重试");
      }
    } else drawNodes(tree, this.framebuffer, 0);
    for (const [key, texture] of this.textures)
      if (!used.has(key)) {
        gl.deleteTexture(texture);
        this.textures.delete(key);
      }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.disable(gl.BLEND);
    this.bind(this.output);
    this.sampling(this.composite);
    gl.drawArrays(gl.TRIANGLES, 0, 6);
    return {
      ...transform,
      scene,
      renderedHits: needsHits,
      maskPreview: plan?.steps.at(-1)?.op === "mask",
    };
  }
  pick(x: number, y: number): string | null {
    const gl = this.gl;
    if (
      !this.hits ||
      gl.isContextLost() ||
      x < 0 ||
      y < 0 ||
      x >= this.width ||
      y >= this.height
    )
      return null;
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, this.framebuffer);
    try {
      gl.readBuffer(gl.COLOR_ATTACHMENT1);
      const data = new Uint8Array(4);
      gl.readPixels(
        Math.floor(x),
        this.height - 1 - Math.floor(y),
        1,
        1,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
        data,
      );
      const id = data[0]! + 256 * data[1]! + 65536 * data[2]!;
      return this.hitIds[id - 1] ?? null;
    } finally {
      gl.readBuffer(gl.COLOR_ATTACHMENT0);
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
    }
  }
  dispose(): void {
    const gl = this.gl;
    for (const texture of this.textures.values()) gl.deleteTexture(texture);
    this.textures.clear();
    this.trimGroups(0);
    gl.deleteProgram(this.groupProgram);
    gl.deleteProgram(this.compositionProgram);
    gl.deleteProgram(this.meshProgram);
    gl.deleteProgram(this.indexed);
    gl.deleteTexture(this.hits);
    gl.deleteBuffer(this.vertices);
    gl.deleteBuffer(this.indices);
    gl.deleteTexture(this.addresses);
    gl.deleteTexture(this.composite);
    gl.deleteTexture(this.coordinates);
    gl.deleteFramebuffer(this.framebuffer);
    gl.deleteBuffer(this.corners);
    gl.deleteProgram(this.layers);
    gl.deleteProgram(this.output);
  }
}
