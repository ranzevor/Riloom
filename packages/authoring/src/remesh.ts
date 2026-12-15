import {
  RiloomError,
  type RemeshInput,
  type Mesh,
  type PoseRange,
  type Pose,
  type ProjectModel,
  type Vec2,
  type Triangle,
  type SampleError,
  type VertexSource,
  type Keyform,
} from "@riloom/contracts";
import {
  GeometryBudget,
  controllerChain,
  geometryError,
  geometryLimit,
  validateModel,
  finiteGeometry,
  resolvedPose,
} from "@riloom/core";
import { closePoint, geometryContext, evaluateMesh } from "@riloom/evaluation";
import { proveAffine } from "./intervals.js";
import {
  overlay,
  same,
  coordinates,
  barycentric,
  splitAtSourceEdges,
  transfer,
  transferOffsets,
} from "./overlay.js";

export function samplingPoses(
  model: ProjectModel,
  range: PoseRange,
  id: string,
) {
  const steps = range.steps ?? 1;
  if (!range.poses.length || !Number.isSafeInteger(steps) || steps < 1)
    geometryError(id, "请指定采样姿态或轨迹");
  if ((range.poses.length - 1) * steps + 1 > 4096)
    geometryLimit(id, "采样范围超出 4096 个姿态");
  const anchors = range.poses.map((p) => resolvedPose(model.parameters, p));
  const poses = [anchors[0]!];
  for (let i = 1; i < anchors.length; i++) {
    const a = anchors[i - 1]!,
      b = anchors[i]!;
    for (let j = 1; j < steps; j++) {
      const t = j / steps;
      poses.push(
        Object.fromEntries(
          model.parameters.map(({ id }) => [
            id,
            finiteGeometry((1 - t) * a[id]! + t * b[id]!, id),
          ]),
        ),
      );
    }
    poses.push(b);
  }
  return poses;
}
function interpolatePair(values: Vec2[], indices: Triangle, w: Triangle): Vec2 {
  const a = values[indices[0]]!,
    b = values[indices[1]]!,
    c = values[indices[2]]!;
  return [
    a[0] * w[0] + b[0] * w[1] + c[0] * w[2],
    a[1] * w[0] + b[1] * w[1] + c[1] * w[2],
  ];
}
function errorAt(
  model: ProjectModel,
  m: Mesh,
  next: Mesh,
  layout: ReturnType<typeof overlay>,
  pose: Pose,
  budget: GeometryBudget,
): SampleError {
  const ctx = geometryContext(model, pose, budget);
  const a = evaluateMesh(ctx, m),
    b = evaluateMesh(ctx, next);
  const result: SampleError = {
    pose,
    position: 0,
    uv: 0,
    positionAt: [0, 0],
    uvAt: [0, 0],
    positionFaces: [0, 0],
    uvFaces: [0, 0],
  };
  let first = true;
  for (const patches of layout.bySource)
    for (const { polygon, oldIndex, newIndex } of patches) {
      budget.spend(polygon.length * 4, m.id, "remesh-sample");
      for (const p of polygon) {
        const old = barycentric(layout.old[oldIndex]!, p),
          current = barycentric(layout.next[newIndex]!, p);
        const face = a.triangles[oldIndex]!,
          replacement = b.triangles[newIndex]!;
        const u = interpolatePair(a.vertices, face, old),
          v = interpolatePair(b.vertices, replacement, current);
        const uv = interpolatePair(a.uv, face, old),
          nextUV = interpolatePair(b.uv, replacement, current);
        const pos = finiteGeometry(Math.hypot(u[0] - v[0], u[1] - v[1]), m.id);
        const duv = finiteGeometry(
          Math.max(Math.abs(uv[0] - nextUV[0]), Math.abs(uv[1] - nextUV[1])),
          m.id,
        );
        if (first || pos > result.position) {
          result.position = pos;
          result.positionAt = coordinates(p);
          result.positionFaces = [oldIndex, newIndex];
        }
        if (first || duv > result.uv) {
          result.uv = duv;
          result.uvAt = coordinates(p);
          result.uvFaces = [oldIndex, newIndex];
        }
        first = false;
      }
    }
  if (first) geometryError(m.id, "没有可比较的表面");
  return result;
}
function mapKey(m: Mesh, sources: VertexSource[], k: Keyform): Keyform {
  if (k.target !== "vertices") return structuredClone(k);
  return k.mode === "grid-linear"
    ? { ...k, values: k.values.map((v) => transferOffsets(m, sources, v)) }
    : {
        ...k,
        points: k.points.map((p) => ({
          ...p,
          value: transferOffsets(m, sources, p.value),
        })),
      };
}
function remapProtection(
  mesh: Mesh,
  next: Mesh,
  layout: ReturnType<typeof overlay>,
) {
  if (!mesh.pinned?.length) return;
  const original = new Set(mesh.pinned),
    retained = new Set<number>(),
    origins = new Map<number, number>(),
    pins = new Set<number>();
  for (const [i, s] of next.remesh!.sources.entries()) {
    const support =
      "vertex" in s
        ? [s.vertex]
        : mesh.triangles[s.triangle]!.filter((_, j) => s.weights[j]! > 0);
    if (support.every((v) => original.has(v))) {
      pins.add(i);
      if (support.length === 1) {
        retained.add(support[0]!);
        origins.set(i, support[0]!);
      }
    }
  }
  for (const i of original)
    if (!retained.has(i))
      geometryError(mesh.id, "重布网不能移除固定顶点", { vertex: i });
  // Crossing a fully fixed patch in sampled mode must not create an
  // editable interior, even if every chosen sample happens to be at rest.
  if (next.remesh!.preservationMode === "sampled")
    for (const [i, patches] of layout.bySource.entries()) {
      const face = mesh.triangles[i]!;
      const fixed = face.every((v) => original.has(v));
      for (const { newIndex, polygon } of patches) {
        const proposed = next.triangles[newIndex]!;
        if (fixed && !proposed.every((v) => pins.has(v)))
          geometryError(mesh.id, "采样后的面片跨越固定区域", {
            triangle: i,
            proposed: newIndex,
          });
        // Every sheet meeting a pinned corner must still use that source.
        // A spare entry in the vertex array cannot anchor the new surface.
        for (const [j, v] of face.entries()) {
          if (
            !original.has(v) ||
            proposed.some((index) => origins.get(index) === v)
          )
            continue;
          if (polygon.some((p) => same(p, layout.old[i]![j]!)))
            geometryError(mesh.id, "采样后的面片脱离固定顶点", {
              triangle: i,
              proposed: newIndex,
              vertex: v,
            });
        }
      }
    }
  next.pinned = [...pins];
}
export function remesh(
  model: ProjectModel,
  id: string,
  input: RemeshInput,
  budget = new GeometryBudget(),
): Mesh {
  const mesh = model.meshes?.find((m) => m.id === id);
  if (!mesh) geometryError(id, "重布网来源网格不存在");
  const item = model.drawItems?.find((d) => d.id === mesh.drawItemId);
  if (!item) geometryError(id, "网格未绑定绘画");
  const mode = input.preservationMode ?? "exact";
  if (
    mode === "sampled" ? !input.sampling : !!input.sampling || mode !== "exact"
  )
    geometryError(id, "仅显式采样保留可指定姿态或轨迹，且必须给出检查范围");
  budget.spend(
    mesh.triangles.length + input.sources.length + input.triangles.length,
    id,
    "remesh-input",
  );
  const layout = overlay(mesh, input, budget);
  const { sources, triangles } =
    mode === "exact"
      ? splitAtSourceEdges(mesh, input, layout)
      : structuredClone(input);
  if (mode === "exact")
    proveAffine(
      mesh,
      item,
      controllerChain(mesh, new Map(model.controllers?.map((c) => [c.id, c]))),
      sources,
      budget,
    );
  const key = mesh.keyforms.find((k) => k.target === "vertices");
  if (key)
    budget.spend(
      2 *
        sources.length *
        (key.mode === "grid-linear" ? key.values.length : key.points.length),
      id,
      "remesh-keyforms",
    );
  const next: Mesh = {
    ...mesh,
    vertices: sources.map((s) => transfer(mesh, s, mesh.vertices)),
    uv: sources.map((s) => transfer(mesh, s, mesh.uv)),
    triangles,
    keyforms: mesh.keyforms.map((k) => mapKey(mesh, sources, k)),
    remesh: {
      sourceMeshId: mesh.id,
      sources,
      preservationMode: mode,
      inputVertexCount: input.sources.length,
      inputTriangles: structuredClone(input.triangles),
      errors: [],
    },
  };
  remapProtection(mesh, next, layout);
  delete next.attachment;
  if (mode === "exact") {
    // The whole-domain affine proof above is necessary even when the current
    // pose agrees. Check cancellation in the actual evaluation as well.
    const context = geometryContext(model, {}, budget);
    const original = evaluateMesh(context, mesh).vertices;
    const actual = evaluateMesh(context, next).vertices;
    for (const [i, source] of sources.entries()) {
      if ("vertex" in source) continue;
      const expected = transfer(mesh, source, original);
      if (!closePoint(expected, actual[i]!))
        geometryError(id, "存储精度不足以保持变形后的位置", {
          triangle: source.triangle,
          vertex: i,
          expected,
          actual: actual[i]!,
        });
    }
  }
  if (input.sampling) {
    const range = {
      ...structuredClone(input.sampling),
      positionTolerance: input.sampling.positionTolerance ?? 0.01,
      uvTolerance: input.sampling.uvTolerance ?? 1e-6,
    };
    if (
      !Number.isFinite(range.positionTolerance) ||
      range.positionTolerance < 0 ||
      !Number.isFinite(range.uvTolerance) ||
      range.uvTolerance < 0
    )
      geometryError(id, "采样容差无效");
    const poses = samplingPoses(model, range, id);
    const errors: SampleError[] = [];
    for (const [i, pose] of poses.entries()) {
      try {
        errors.push(errorAt(model, mesh, next, layout, pose, budget));
      } catch (e) {
        if (e instanceof RiloomError)
          throw new RiloomError(e.code, e.message, {
            ...e.details,
            meshId: id,
            complete: false,
            sample: i,
            remaining: poses.length - i,
            changes: [],
          });
        throw e;
      }
    }
    const worstPosition = errors.reduce((a, b) =>
      a.position >= b.position ? a : b,
    );
    const worstUV = errors.reduce((a, b) => (a.uv >= b.uv ? a : b));
    if (
      worstPosition.position > range.positionTolerance ||
      worstUV.uv > range.uvTolerance
    )
      throw new RiloomError(
        "INVALID_INPUT",
        "重布网超过指定姿态范围的采样容差",
        {
          objectId: id,
          complete: true,
          position: worstPosition.position,
          positionAt: worstPosition.positionAt,
          positionPose: worstPosition.pose,
          positionFaces: worstPosition.positionFaces,
          uv: worstUV.uv,
          uvAt: worstUV.uvAt,
          uvPose: worstUV.pose,
          uvFaces: worstUV.uvFaces,
          sampleCount: poses.length,
          changes: [],
        },
      );
    next.remesh!.sampling = {
      ...range,
      poses: range.poses.map((p) => resolvedPose(model.parameters, p)),
      steps: range.steps ?? 1,
    };
    next.remesh!.errors = errors;
  }
  validateModel({
    ...model,
    meshes: model.meshes!.map((m) => (m.id === id ? next : m)),
  });
  return next;
}
