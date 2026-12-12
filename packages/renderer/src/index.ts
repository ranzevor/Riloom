import type {
  Asset,
  DrawItem,
  LayerGroup,
  ProjectModel,
  PixelMask,
} from "@riloom/contracts";
import { layerTree, workingPixels, type LayerNode } from "@riloom/core";

export interface PixelSource {
  asset: Asset;
  data: Uint8Array;
}
export type ScenePixels = ReadonlyMap<string, PixelSource>;
export type MaskPixels = ReadonlyMap<string, Uint8Array>;

function activeMask(node: DrawItem | LayerGroup): PixelMask | undefined {
  return node.mask && !node.mask.disabled && node.mask.density > 0
    ? node.mask
    : undefined;
}
function maskOrigin(
  node: DrawItem | LayerGroup,
  mask: PixelMask,
): [number, number] {
  if (mask.linked && "assetId" in node)
    return [node.x + mask.left, node.y + mask.top];
  return [mask.left, mask.top];
}
function maskFactor(
  node: DrawItem | LayerGroup,
  masks: MaskPixels | undefined,
  locate: LocatePixel,
): number {
  const mask = activeMask(node);
  if (!mask) return 1;
  let value: number = mask.defaultColor;
  if (mask.coverage) {
    const data = masks?.get(mask.coverage.hash.digest);
    if (!data || data.length !== mask.width * mask.height) return 0;
    const [left, top] = maskOrigin(node, mask);
    const [px, py] = locate(left, top);
    if (px >= 0 && px < mask.width && py >= 0 && py < mask.height)
      value = data[py * mask.width + px]!;
  }
  return 1 - mask.density * (1 - value / 255);
}

export function channelAt(source: PixelSource, index: number): number {
  if (source.asset.bitDepth === 8) return source.data[index]! / 255;
  return (
    new DataView(
      source.data.buffer,
      source.data.byteOffset,
      source.data.byteLength,
    ).getUint16(index * 2, true) / 65535
  );
}
function linear(value: number): number {
  return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
}
function srgb(value: number): number {
  return value <= 0.0031308
    ? value * 12.92
    : 1.055 * value ** (1 / 2.4) - 0.055;
}
function pixelIndex(item: DrawItem, source: PixelSource, locate: LocatePixel) {
  const [px, py] = locate(item.x, item.y);
  return px < 0 ||
    py < 0 ||
    px >= source.asset.width ||
    py >= source.asset.height
    ? -1
    : (py * source.asset.width + px) * 4;
}
// Without a view, inputs are project coordinates. With a view, they are framebuffer coordinates.
export function hitTest(
  items: readonly DrawItem[],
  sources: ScenePixels,
  x: number,
  y: number,
  groups: readonly LayerGroup[] = [],
  masks?: MaskPixels,
  view?: ViewTransform,
): string | null {
  const locate = locatePixel(x, y, view);
  function visit(nodes: LayerNode[]): string | null {
    for (let i = nodes.length - 1; i >= 0; i--) {
      const node = nodes[i]!;
      if (!node.visible || !node.opacity || !maskFactor(node, masks, locate))
        continue;
      if ("children" in node) {
        const hit = visit(node.children);
        if (hit) return hit;
      } else {
        const source = sources.get(node.assetId);
        if (!source) continue;
        const at = pixelIndex(node, source, locate);
        if (at >= 0 && channelAt(source, at + 3) > 0) return node.id;
      }
    }
    return null;
  }
  return visit(layerTree(items, groups));
}
type Rgba = [number, number, number, number];
export function sampleComposite(
  items: readonly DrawItem[],
  sources: ScenePixels,
  x: number,
  y: number,
  groups: readonly LayerGroup[] = [],
  masks?: MaskPixels,
  view?: ViewTransform,
): Rgba {
  const locate = locatePixel(x, y, view);
  function sample(nodes: LayerNode[]): Rgba {
    const result: Rgba = [0, 0, 0, 0];
    for (const node of nodes) {
      if (!node.visible || !node.opacity) continue;
      const opacity = node.opacity * maskFactor(node, masks, locate);
      if (!opacity) continue;
      let pixel: Rgba;
      if ("children" in node) pixel = sample(node.children);
      else {
        const source = sources.get(node.assetId);
        if (!source) continue;
        const at = pixelIndex(node, source, locate);
        if (at < 0) continue;
        const a = channelAt(source, at + 3);
        pixel = [
          linear(channelAt(source, at)) * a,
          linear(channelAt(source, at + 1)) * a,
          linear(channelAt(source, at + 2)) * a,
          a,
        ];
      }
      const uncovered = 1 - pixel[3] * opacity;
      for (const i of [0, 1, 2, 3] as const)
        result[i] = pixel[i] * opacity + result[i] * uncovered;
    }
    return result;
  }
  const [r, g, b, a] = sample(layerTree(items, groups));
  return a ? [srgb(r / a), srgb(g / a), srgb(b / a), a] : [0, 0, 0, 0];
}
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
float maskFactor() {
  if (maskDensity == 0.0) return 1.0;
  vec2 offset = sourcePixel(maskBounds.xy);
  float value = maskDefault;
  if (inside(offset, maskBounds.zw))
    value = texelFetch(coverageImage, ivec2(offset), 0).r;
  return mix(1.0, value, maskDensity);
}`;
const fragment = `#version 300 es
precision highp float;
uniform sampler2D image;
uniform float opacity;
uniform vec2 origin;
uniform vec2 size;
out vec4 color;
${maskShader}
vec3 linearColor(vec3 c) {
  return mix(pow((c + 0.055) / 1.055, vec3(2.4)), c / 12.92, lessThanEqual(c, vec3(0.04045)));
}
void main() {
  vec2 offset = sourcePixel(origin);
  if (!inside(offset, size)) discard;
  vec4 pixel = texelFetch(image, ivec2(offset), 0);
  float alpha = pixel.a * opacity * maskFactor();
  color = vec4(linearColor(pixel.rgb) * alpha, alpha);
}`;
const outputVertex = `#version 300 es
in vec2 corner;
out vec2 uv;
void main() { gl_Position = vec4(corner * 2.0 - 1.0, 0.0, 1.0); uv = corner; }`;
const groupFragment = `#version 300 es
precision highp float;
uniform sampler2D image;
uniform float opacity;
in vec2 uv;
out vec4 color;
${maskShader}
void main() { color = texture(image, uv) * (opacity * maskFactor()); }`;
const outputFragment = `#version 300 es
precision highp float;
uniform sampler2D image;
in vec2 uv;
out vec4 color;
void main() {
  vec4 pixel = texture(image, uv);
  vec3 c = pixel.a > 0.0 ? max(pixel.rgb / pixel.a, vec3(0.0)) : vec3(0.0);
  vec3 encoded = mix(1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, c * 12.92, lessThanEqual(c, vec3(0.0031308)));
  color = vec4(encoded * pixel.a, pixel.a);
}`;
export interface ViewTransform {
  scale: number;
  x: number;
  y: number;
  width: number;
  height: number;
}
// Round the inverse transform once per column and row. WebGL and hit testing
// consume the same float values even at a texel boundary.
function pixelCenter(index: number, offset: number, scale: number) {
  return Math.fround((index + 0.5 - offset) / scale);
}

type LocatePixel = (left: number, top: number) => [number, number];

function locatePixel(x: number, y: number, view?: ViewTransform): LocatePixel {
  if (!view) return (left, top) => [Math.floor(x - left), Math.floor(y - top)];
  const px = pixelCenter(Math.floor(x), view.x, view.scale);
  const py = pixelCenter(Math.floor(y), view.y, view.scale);
  return (left, top) => [
    Math.floor(Math.fround(px - Math.fround(left))),
    Math.floor(Math.fround(py - Math.fround(top))),
  ];
}

export class SceneRenderer {
  private readonly gl: WebGL2RenderingContext;
  private readonly maxTextureSize: number;
  private readonly layers: WebGLProgram;
  private readonly output: WebGLProgram;
  private readonly groupProgram: WebGLProgram;
  private readonly groupTargets: {
    texture: WebGLTexture;
    framebuffer: WebGLFramebuffer;
  }[] = [];
  private readonly corners: WebGLBuffer;
  private readonly framebuffer: WebGLFramebuffer;
  private readonly composite: WebGLTexture;
  private readonly coordinates: WebGLTexture;
  private coordinateView: ViewTransform | undefined;
  private readonly textures = new Map<string, WebGLTexture>();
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
    this.maxTextureSize = gl.getParameter(gl.MAX_TEXTURE_SIZE) as number;
    this.layers = this.program(vertex, fragment);
    this.output = this.program(outputVertex, outputFragment);
    this.groupProgram = this.program(outputVertex, groupFragment);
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
    framebuffer: WebGLFramebuffer,
    width: number,
    height: number,
  ) {
    const gl = this.gl;
    this.sampling(texture);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.RGBA16F,
      width,
      height,
      0,
      gl.RGBA,
      gl.HALF_FLOAT,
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
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE)
      throw new Error("视口合成缓冲区创建失败");
  }
  private trimGroups(count: number) {
    for (const target of this.groupTargets.splice(count)) {
      this.gl.deleteTexture(target.texture);
      this.gl.deleteFramebuffer(target.framebuffer);
    }
  }
  private groupTarget(depth: number) {
    const existing = this.groupTargets[depth];
    if (existing) return existing;
    const gl = this.gl,
      texture = gl.createTexture(),
      framebuffer = gl.createFramebuffer();
    try {
      if (!texture || !framebuffer) throw new Error("分组缓冲区创建失败");
      this.allocateTarget(texture, framebuffer, this.width, this.height);
      const target = { texture, framebuffer };
      this.groupTargets.push(target);
      return target;
    } catch (error) {
      gl.deleteTexture(texture);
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
    const [left, top] = maskOrigin(node, mask);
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
  draw(
    model: ProjectModel,
    sources: ScenePixels,
    zoom = 1,
    masks?: MaskPixels,
  ): ViewTransform {
    const gl = this.gl,
      canvas = this.canvas;
    const ratio = Math.min(globalThis.devicePixelRatio || 1, 2);
    let width = Math.max(
      1,
      Math.round(canvas.clientWidth * ratio || canvas.width),
    );
    let height = Math.max(
      1,
      Math.round(canvas.clientHeight * ratio || canvas.height),
    );
    const tree = layerTree(model.drawItems ?? [], model.groups);
    const depth = isolationDepth(tree);
    this.trimGroups(depth);
    const reduction = Math.min(
      1,
      Math.min(4096, this.maxTextureSize) / width,
      Math.min(4096, this.maxTextureSize) / height,
      Math.sqrt(8_000_000 / (width * height * (depth + 1))),
    );
    width = Math.max(1, Math.round(width * reduction));
    height = Math.max(1, Math.round(height * reduction));
    if (width !== this.width || height !== this.height) {
      canvas.width = width;
      canvas.height = height;
      this.trimGroups(0);
      this.allocateTarget(this.composite, this.framebuffer, width, height);
      this.width = width;
      this.height = height;
    }
    const scale =
      Math.min(width / model.canvas.width, height / model.canvas.height) * zoom;
    const transform = {
      scale,
      x: (width - model.canvas.width * scale) / 2,
      y: (height - model.canvas.height * scale) / 2,
      width,
      height,
    };
    const used = new Set<string>();
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.framebuffer);
    gl.viewport(0, 0, width, height);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    this.bindCoordinates(transform);
    for (const program of [this.groupProgram, this.layers]) {
      this.bind(program);
      gl.uniform1i(gl.getUniformLocation(program, "coordinates"), 2);
    }
    gl.uniform3f(
      gl.getUniformLocation(this.layers, "view"),
      transform.x,
      transform.y,
      scale,
    );
    gl.uniform2f(gl.getUniformLocation(this.layers, "viewport"), width, height);
    const drawLayer = (item: DrawItem) => {
      const source = sources.get(item.assetId);
      if (!source || !this.bindMask(item, this.layers, masks, used)) return;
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
    drawNodes(tree, this.framebuffer, 0);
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
    return transform;
  }
  dispose(): void {
    const gl = this.gl;
    for (const texture of this.textures.values()) gl.deleteTexture(texture);
    this.textures.clear();
    this.trimGroups(0);
    gl.deleteProgram(this.groupProgram);
    gl.deleteTexture(this.composite);
    gl.deleteTexture(this.coordinates);
    gl.deleteFramebuffer(this.framebuffer);
    gl.deleteBuffer(this.corners);
    gl.deleteProgram(this.layers);
    gl.deleteProgram(this.output);
  }
}
