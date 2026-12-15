import {
  RiloomError,
  type OpeningCheck,
  type OpeningRecipe,
  type OpeningSample,
  type Pose,
  type ProjectModel,
  type Vec2,
} from "@riloom/contracts";
import {
  canonicalJson,
  GeometryBudget,
  layerTree,
  resolvedPose,
  type LayerNode,
} from "@riloom/core";
import { evaluateScene } from "@riloom/evaluation";
import { openingSources } from "./opening.js";
import { geometryDependencies } from "./geometry.js";
import { sparseEvents, curveEvents } from "./opening-events.js";

type Knot = { at: number; pose: Pose };
function adjacent(at: number, direction: 1 | -1) {
  if (!at) return direction * Number.MIN_VALUE;
  const word = new DataView(new ArrayBuffer(8));
  word.setFloat64(0, at);
  word.setBigUint64(0, word.getBigUint64(0) + BigInt(direction));
  return word.getFloat64(0);
}
function invalid(
  recipe: OpeningRecipe,
  message: string,
  details: Record<string, number | string | number[]> = {},
): never {
  throw new RiloomError("INVALID_INPUT", message, {
    objectId: recipe.fabricId,
    bodyId: recipe.bodyId,
    ...details,
    changes: [],
  });
}
function incomplete(
  recipe: OpeningRecipe,
  uncovered: number[],
  total: number,
): never {
  throw new RiloomError(
    "RESOURCE_LIMIT",
    "衣口轨迹未完整检查，请增加样本预算或调整轨迹",
    {
      objectId: recipe.fabricId,
      bodyId: recipe.bodyId,
      complete: false,
      uncovered,
      required: total,
      changes: [],
    },
  );
}

// Paths use segment coordinates. Integer i is the i-th anchor. Intersect
// every driving axis of both drawings and their ancestor chains with it.
export function openingTrajectory(
  model: ProjectModel,
  recipe: OpeningRecipe,
  backId?: string,
  budget = new GeometryBudget(),
) {
  const { fabric, body } = openingSources(model, {
    fabricId: recipe.fabricId,
    bodyId: recipe.bodyId,
  });
  const rear = backId ? geometryDependencies(model, backId) : undefined;
  const objects = [
    ...new Set(
      [fabric.geometry, body.geometry, rear].flatMap((g) =>
        g ? [g.mesh, ...g.chain] : [],
      ),
    ),
  ];
  const keys = objects.flatMap((o) => o.keyforms);
  const params = new Map(model.parameters.map((p) => [p.id, p]));
  const jumps = new Set<number>();
  const coords = new Map<string, Set<number>>();
  const tracks: { id: string; values: number[] }[] = [];
  for (const k of keys)
    for (const [j, id] of k.axes.entries()) {
      let set = coords.get(id);
      if (!set) coords.set(id, (set = new Set()));
      const values =
        k.mode === "grid-linear"
          ? k.coordinates[j]!
          : [...new Set(k.points.map((p) => p.at[j]!))].sort((a, b) => a - b);
      tracks.push({ id, values });
      for (const x of values) set.add(x);
    }
  const sampling = recipe.sampling,
    steps = sampling?.steps ?? 1,
    limit = sampling?.maxSamples ?? 4096;
  const input: Pose[] = sampling?.poses.slice() ?? [{}];
  if (!sampling) {
    for (const p of model.parameters)
      if (coords.has(p.id))
        input.push({ [p.id]: p.min }, { [p.id]: p.max }, {});
  }
  if (
    !input.length ||
    !Number.isSafeInteger(steps) ||
    steps < 1 ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > 4096
  )
    invalid(recipe, "请选择有效的采样范围和预算");
  const ids = new Set([
    ...coords.keys(),
    ...input.flatMap((p) => Object.keys(p)),
  ]);
  if (ids.size * Math.max(1, input.length) > 1000000)
    incomplete(recipe, [0, input.length - 1], input.length);
  const anchors = input.map((p) => {
    const pose = resolvedPose(model.parameters, p);
    return Object.fromEntries([...ids].map((id) => [id, pose[id]!]));
  });
  const last = anchors.length - 1;
  const critical = new Map<number, Pose>();
  function poseAt(at: number): Pose {
    const i = Math.floor(at),
      t = at - i;
    if (t === 0) return anchors[i]!;
    const a = anchors[i]!,
      b = anchors[i + 1]!;
    return Object.fromEntries(
      [...ids].map((id) => [id, (1 - t) * a[id]! + t * b[id]!]),
    );
  }
  function add(at: number) {
    if (!Number.isFinite(at) || at < 0 || at > last)
      invalid(recipe, "检查时刻不在所选轨迹内", { at });
    let pose = critical.get(at);
    if (!pose) {
      if (critical.size >= 4096 || ids.size * (critical.size + 1) > 1000000)
        throw new RiloomError(
          "RESOURCE_LIMIT",
          "衣口轨迹超出采样容量，请缩小范围或减少参数",
          {
            objectId: recipe.fabricId,
            bodyId: recipe.bodyId,
            complete: false,
            uncovered: [at],
            uncoveredRange: [0, last],
            requiredAtLeast: critical.size + 1,
            changes: [],
          },
        );
      pose = { ...poseAt(at) };
      critical.set(at, pose);
    }
    return pose;
  }
  function interval(start: number, end: number, work: () => void) {
    try {
      work();
    } catch (e) {
      if (e instanceof RiloomError && !e.details?.uncovered) {
        const at = start + (end - start) / 2;
        throw new RiloomError(e.code, e.message, {
          objectId: recipe.fabricId,
          bodyId: recipe.bodyId,
          ...e.details,
          complete: false,
          at,
          pose: poseAt(at),
          uncovered: [start, end],
          uncoveredRange: [0, last],
          changes: [],
        });
      }
      throw e;
    }
  }
  for (let i = 0; i <= last; i++) add(i);
  for (let i = 0; i < last; i++) {
    const a = anchors[i]!,
      b = anchors[i + 1]!;
    interval(i, i + 1, () => {
      for (const k of keys)
        if (k.mode === "simplex-linear")
          sparseEvents(
            k,
            params,
            a,
            b,
            (t, jump) => {
              add(i + t);
              if (jump) jumps.add(i + t);
            },
            budget,
          );
    });
    for (const [id, values] of coords) {
      const start = a[id]!,
        end = b[id]!;
      if (start === end) continue;
      for (const value of values) {
        if (value <= Math.min(start, end) || value >= Math.max(start, end))
          continue;
        const at = i + (value - start) / (end - start);
        if (at <= i || at >= i + 1)
          invalid(recipe, "当前轨迹精度不足以区分关键坐标", {
            parameter: id,
            value,
          });
        add(at)[id] = value;
      }
    }
  }
  const sorted = () => [...critical.keys()].sort((a, b) => a - b);
  const knots = sorted();
  const landmarks = sampling?.landmarks ?? [];
  for (const mark of landmarks) {
    add(mark.at);
    if (mark.kind === "step") jumps.add(mark.at);
  }
  for (let i = 1; i < knots.length; i++) {
    const lo = knots[i - 1]!,
      hi = knots[i]!;
    interval(lo, hi, () =>
      curveEvents(
        keys,
        params,
        critical.get(lo)!,
        critical.get(hi)!,
        (t) => add(lo + (hi - lo) * t),
        budget,
      ),
    );
  }
  // Keep midpoints between the original keys even when a newly found
  // extremum or a known defect lies in that interval.
  for (const stops of [knots, sorted()])
    for (let i = 1; i < stops.length; i++) add((stops[i - 1]! + stops[i]!) / 2);
  // An unrelated key must not displace a track's own mandatory midpoint.
  for (let i = 0; i < last; i++) {
    for (const { id, values } of tracks) {
      const start = anchors[i]![id]!,
        end = anchors[i + 1]![id]!;
      if (start === end) continue;
      const low = Math.min(start, end),
        high = Math.max(start, end);
      for (let j = 1; j < values.length; j++) {
        const left = Math.max(low, values[j - 1]!),
          right = Math.min(high, values[j]!);
        if (left >= right) continue;
        const middle = left / 2 + right / 2;
        const at = i + (middle - start) / (end - start);
        if (at > i && at < i + 1) add(at)[id] = middle;
      }
    }
    for (let j = 1; j < steps; j++) add(i + j / steps);
  }
  for (const at of jumps) {
    if (at > 0) add(adjacent(at, -1));
    if (at < last) add(adjacent(at, 1));
  }
  const times = sorted();
  if (times.length > limit)
    incomplete(recipe, times.slice(limit), times.length);
  return {
    samples: times.map((at) => ({ at, pose: critical.get(at)! })),
    poseAt,
    limit,
  };
}

type Frame = { sample: OpeningSample; points: Vec2[] };
function atPose(
  model: ProjectModel,
  recipe: OpeningRecipe,
  backId: string,
  knot: Knot,
  budget: GeometryBudget,
): Frame {
  const { at, pose } = knot;
  const scene = evaluateScene(model, pose, budget);
  const ids = [backId, recipe.bodyId, recipe.fabricId] as const;
  const sequence: OpeningSample["sequence"] = [-1, -1, -1];
  const visible: OpeningSample["visible"] = [false, false, false];
  const orders: OpeningSample["orders"] = [0, 0, 0];
  let rank = 0;
  function walk(nodes: LayerNode[], shown: boolean) {
    for (const node of nodes) {
      const active = shown && node.visible && node.opacity > 0;
      if ("children" in node) walk(node.children, active);
      else {
        const i = ids.indexOf(node.id);
        if (i >= 0) {
          sequence[i] = rank;
          visible[i] = active;
          orders[i] = node.drawOrder;
        }
        rank++;
      }
    }
  }
  walk(layerTree(scene.items, model.groups), true);
  if (
    sequence[0] < 0 ||
    sequence[0] >= sequence[1] ||
    sequence[1] >= sequence[2]
  )
    throw new RiloomError(
      "INVALID_INPUT",
      "衣口穿层，请核对中间绘画、隔离组及动态层号",
      {
        objectId: recipe.fabricId,
        bodyId: recipe.bodyId,
        backId,
        at,
        pose,
        orders,
        sequence,
        visible,
        complete: false,
        changes: [],
      },
    );
  const points = ids.flatMap((id) => scene.meshes.get(id)?.vertices ?? []);
  return { sample: { at, pose, orders, sequence, visible }, points };
}

function deviation(a: Frame, b: Frame, mid: Frame) {
  let worst = 0;
  for (const [i, p] of mid.points.entries()) {
    const x = a.points[i]!,
      y = b.points[i]!;
    worst = Math.max(
      worst,
      Math.hypot(p[0] - x[0] / 2 - y[0] / 2, p[1] - x[1] / 2 - y[1] / 2),
    );
  }
  for (const [j, n] of mid.sample.orders.entries())
    worst = Math.max(
      worst,
      Math.abs(n - a.sample.orders[j]! / 2 - b.sample.orders[j]! / 2),
    );
  return worst;
}

// A temporary evaluation view shared by the numerical check and the
// Studio inspection controls. The project and its flags stay untouched.
export function openingScene(
  model: ProjectModel,
  recipe: Pick<OpeningRecipe, "bodyId" | "fabricId">,
  backId?: string,
): ProjectModel {
  // Removing unrelated siblings cannot invert the relative order of the
  // three drawings. Their isolated ancestors still participate in sorting.
  const ids = new Set([recipe.bodyId, recipe.fabricId]);
  if (backId) ids.add(backId);
  const controls = new Set(
    [...ids].flatMap(
      (id) => geometryDependencies(model, id)?.chain.map((c) => c.id) ?? [],
    ),
  );
  const parents = new Map(model.groups?.map((g) => [g.id, g.parentId]));
  const groups = new Set<string>();
  for (const d of model.drawItems ?? [])
    if (ids.has(d.id)) {
      let parent = d.parentId;
      while (parent && !groups.has(parent)) {
        groups.add(parent);
        parent = parents.get(parent);
      }
    }
  const drawItems = (model.drawItems ?? []).filter((d) => ids.has(d.id));
  const materials = new Set(drawItems.map((d) => d.assetId));
  return {
    ...model,
    drawItems,
    assets: (model.assets ?? []).filter((a) => materials.has(a.id)),
    groups: (model.groups ?? []).filter((g) => groups.has(g.id)),
    meshes: (model.meshes ?? []).filter((m) => ids.has(m.drawItemId)),
    controllers: (model.controllers ?? []).filter((c) => controls.has(c.id)),
  };
}

export function checkOpening(
  model: ProjectModel,
  recipe: OpeningRecipe,
  backId: string,
  replay: Knot[] = [],
): OpeningCheck {
  const budget = new GeometryBudget(),
    checked = new Map<number, OpeningSample>();
  const { samples, limit, poseAt } = openingTrajectory(
    model,
    recipe,
    backId,
    budget,
  );
  const relevant = openingScene(model, recipe, backId);
  let maxStep = 0,
    maxError = 0;
  function evaluate(knot: Knot) {
    if (checked.size >= limit)
      incomplete(
        recipe,
        [
          knot.at,
          ...samples.filter((s) => !checked.has(s.at)).map((s) => s.at),
        ],
        checked.size + 1,
      );
    try {
      const frame = atPose(relevant, recipe, backId, knot, budget);
      checked.set(knot.at, frame.sample);
      return frame;
    } catch (e) {
      if (e instanceof RiloomError)
        throw new RiloomError(e.code, e.message, {
          objectId: recipe.fabricId,
          bodyId: recipe.bodyId,
          ...e.details,
          at: knot.at,
          pose: knot.pose,
          complete: false,
          uncovered: samples
            .filter(
              (s) =>
                !checked.has(s.at) &&
                (e.code === "RESOURCE_LIMIT" || s.at !== knot.at),
            )
            .map((s) => s.at),
          changes: [],
        });
      throw e;
    }
  }
  const tolerance = recipe.sampling?.tolerance;
  function refine(a: Frame, b: Frame, depth: number) {
    const start = a.sample.at,
      end = b.sample.at;
    const at = (start + end) / 2;
    if (tolerance === undefined || at === start || at === end) {
      maxStep = Math.max(maxStep, end - start);
      return;
    }
    if (depth >= 32) incomplete(recipe, [start, end], checked.size + 1);
    const mid = evaluate({ at, pose: poseAt(at) }),
      error = deviation(a, b, mid);
    if (error > tolerance) {
      refine(a, mid, depth + 1);
      refine(mid, b, depth + 1);
    } else {
      maxError = Math.max(maxError, error);
      maxStep = Math.max(maxStep, (end - start) / 2);
    }
  }
  let prev: Frame | undefined;
  for (const sample of samples) {
    const current = evaluate(sample);
    if (prev) refine(prev, current, 0);
    prev = current;
  }
  const result: OpeningCheck = {
    complete: true,
    maxStep,
    maxError,
    samples: [...checked.values()].sort((a, b) => a.at - b.at),
  };
  if (replay.length) {
    const seen = new Set(result.samples.map((s) => canonicalJson(s.pose)));
    const missing = replay.filter((s) => {
      const key = canonicalJson(s.pose);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    if (missing.length + checked.size > limit)
      incomplete(
        recipe,
        missing.slice(limit - checked.size).map((s) => s.at),
        missing.length + checked.size,
      );
    for (const [index, knot] of missing.entries()) {
      try {
        const actual = resolvedPose(model.parameters, knot.pose);
        if (Object.entries(knot.pose).some(([id, n]) => n !== actual[id]))
          invalid(recipe, "原检查姿态超出当前参数范围", { at: knot.at });
        const frame = atPose(relevant, recipe, backId, knot, budget);
        result.samples.push({ ...frame.sample, replay: true });
      } catch (error) {
        if (error instanceof RiloomError)
          throw new RiloomError(error.code, error.message, {
            ...error.details,
            at: knot.at,
            pose: knot.pose,
            bodyId: recipe.bodyId,
            backId,
            replay: true,
            complete: false,
            uncovered: missing.slice(index + 1).map((s) => s.at),
            changes: [],
          });
        throw error;
      }
    }
    result.replayedPoses = replay.length;
  }
  return result;
}
