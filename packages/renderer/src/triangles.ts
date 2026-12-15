import type { EvaluatedMesh } from "@riloom/contracts";
import { orient } from "@riloom/core";
import type { ViewTransform } from "./index.js";

// One stream per renderer. Geometry remains binary64 in the model. Test the
// actual clip-space conversion in framebuffer pixels, including when zoomed.
export class TriangleStream {
  private vertices = new Float32Array();
  private indices = new Uint32Array();
  private count = 0;

  prepare(
    mesh: EvaluatedMesh,
    view: ViewTransform,
    texture: { width: number; height: number },
  ) {
    const n = mesh.vertices.length;
    if (this.vertices.length < 4 * n) this.vertices = new Float32Array(4 * n);
    if (this.indices.length < mesh.triangles.length * 3)
      this.indices = new Uint32Array(mesh.triangles.length * 3);
    const buffer = this.vertices;
    this.count = 0;
    for (let i = 0; i < n; i++) {
      const p = mesh.vertices[i]!,
        uv = mesh.uv[i]!;
      const x = (2 * (view.x + p[0] * view.scale)) / view.width - 1;
      const y = 1 - (2 * (view.y + p[1] * view.scale)) / view.height;
      const offset = 4 * i;
      buffer[offset] = x;
      buffer[offset + 1] = y;
      buffer[offset + 2] = uv[0];
      buffer[offset + 3] = uv[1];
      if (!(
        Math.abs(buffer[offset]! - x) * view.width <= 2 ** -11 &&
        Math.abs(buffer[offset + 1]! - y) * view.height <= 2 ** -11 &&
        // Even if all vertex addresses agree, rounding a UV can move
        // an interior fragment across a transparent texel boundary.
        buffer[offset + 2] === uv[0] &&
        buffer[offset + 3] === uv[1] &&
        Math.floor(Math.fround(buffer[offset + 2]! * texture.width)) ===
          Math.floor(uv[0] * texture.width) &&
        Math.floor(Math.fround(buffer[offset + 3]! * texture.height)) ===
          Math.floor(uv[1] * texture.height)
      ))
        return false;
    }
    for (let i = 0; i < mesh.triangles.length; i++) {
      const t = mesh.triangles[i]!;
      const a = t[0],
        b = t[1],
        c = t[2];
      const winding = orient(
        mesh.vertices[a]!,
        mesh.vertices[b]!,
        mesh.vertices[c]!,
      );
      if (!winding) continue;
      const projected =
        (buffer[4 * b]! - buffer[4 * a]!) *
          (buffer[4 * c + 1]! - buffer[4 * a + 1]!) -
        (buffer[4 * b + 1]! - buffer[4 * a + 1]!) *
          (buffer[4 * c]! - buffer[4 * a]!);
      // Clip space reverses the project's downward Y axis.
      if (projected * winding >= 0) return false;
      this.indices[this.count++] = a;
      this.indices[this.count++] = b;
      this.indices[this.count++] = c;
    }
    return true;
  }
  draw(
    gl: WebGL2RenderingContext,
    vertices: WebGLBuffer,
    indices: WebGLBuffer,
    vertexCount: number,
  ) {
    if (!this.count) return;
    gl.bindBuffer(gl.ARRAY_BUFFER, vertices);
    gl.bufferData(
      gl.ARRAY_BUFFER,
      this.vertices,
      gl.STREAM_DRAW,
      0,
      4 * vertexCount,
    );
    gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 0, 0);
    gl.enableVertexAttribArray(0);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, indices);
    gl.bufferData(
      gl.ELEMENT_ARRAY_BUFFER,
      this.indices,
      gl.STREAM_DRAW,
      0,
      this.count,
    );
    gl.drawElements(gl.TRIANGLES, this.count, gl.UNSIGNED_INT, 0);
  }
}
