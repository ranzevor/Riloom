import type { Mesh, RemeshInput, Triangle } from "@riloom/contracts";

export function subdivide(
  mesh: Mesh,
  face: number,
  weights: Triangle,
): RemeshInput {
  const n = mesh.vertices.length;
  const [a, b, c] = mesh.triangles[face]!;
  const triangles = mesh.triangles.slice();
  triangles.splice(face, 1, [a, b, n], [b, c, n], [c, a, n]);
  return {
    sources: [
      ...mesh.vertices.map((_, vertex) => ({ vertex })),
      { triangle: face, weights },
    ],
    triangles,
  };
}
export function flipEdge(mesh: Mesh, face: number, edge: number): RemeshInput {
  const triangle = mesh.triangles[face]!;
  const a = triangle[edge]!,
    b = triangle[(edge + 1) % 3]!,
    c = triangle[(edge + 2) % 3]!;
  const neighbors = mesh.triangles.flatMap((t, i) =>
    i !== face && t.includes(a) && t.includes(b) ? [i] : [],
  );
  if (neighbors.length !== 1)
    throw new Error("请选择只由两个面片共享的内部边。");
  const other = neighbors[0]!;
  const d = mesh.triangles[other]!.find((i) => i !== a && i !== b)!;
  const triangles = mesh.triangles.slice();
  triangles[face] = [a, d, c];
  triangles[other] = [c, d, b];
  return { sources: mesh.vertices.map((_, vertex) => ({ vertex })), triangles };
}
export function simplify(mesh: Mesh, vertex: number): RemeshInput {
  const edges = mesh.triangles
    .filter((t) => t.includes(vertex))
    .map((t) => t.filter((i) => i !== vertex));
  const ring: number[] = [];
  if (edges.length >= 3) {
    const first = edges.shift()!;
    ring.push(first[0]!, first[1]!);
    while (edges.length) {
      const tail = ring.at(-1)!;
      const i = edges.findIndex((e) => e.includes(tail));
      if (i === -1) break;
      const next = edges.splice(i, 1)[0]!.find((v) => v !== tail)!;
      ring.push(next);
      if (next === ring[0]) break;
    }
  }
  if (
    edges.length ||
    ring.length < 4 ||
    ring[0] !== ring.pop() ||
    new Set(ring).size !== ring.length
  )
    throw new Error("请选择由完整一圈面片包围的内部顶点。");
  const triangles = mesh.triangles.filter((t) => !t.includes(vertex));
  for (let i = 1; i + 1 < ring.length; i++)
    triangles.push([ring[0]!, ring[i]!, ring[i + 1]!]);
  return {
    sources: mesh.vertices.flatMap((_, i) =>
      i === vertex ? [] : [{ vertex: i }],
    ),
    triangles: triangles.map(
      (t) => t.map((i) => (i > vertex ? i - 1 : i)) as Triangle,
    ),
  };
}
