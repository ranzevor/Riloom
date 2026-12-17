import {
  RiloomError,
  type OpeningCheck,
  type OpeningRecipe,
  type OpeningRange,
  type Keyform,
  type OpeningSample,
  type Pose,
  type ProjectModel,
  type Vec2,
} from "@riloom/contracts";
import {
  canonicalJson,
  GeometryBudget,
  layerTree,
  maskScope,
  resolvedPose,
  type LayerNode,
} from "@riloom/core";
import { evaluateScene } from "@riloom/evaluation";
import { openingSources, replayAxes } from "./opening.js";
import { geometryDependencies } from "./geometry.js";
import { sparseEvents, curveEvents } from "./opening-events.js";

type Knot = { at: number; pose: Pose };
import { axisEvents, checkSides } from "./opening-time.js";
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
      uncovered: [...new Set(uncovered)].sort((a, b) => a - b),
      requiredAtLeast: total,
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
  const related = maskScope(model, [
    recipe.fabricId,
    recipe.bodyId,
    ...(backId ? [backId] : []),
  ]);
  const objects = [
    ...new Set(
      [
        fabric.geometry,
        body.geometry,
        rear,
        ...[...related.local].map((id) => geometryDependencies(model, id)),
      ].flatMap((g) => (g ? [g.mesh, ...g.chain] : [])),
    ),
  ];
  const keys = objects.flatMap((o) => o.keyforms);
  const params = new Map(model.parameters.map((p) => [p.id, p]));
  const jumps = new Map<
    number,
    Set<Extract<Keyform, { mode: "simplex-linear" }>>
  >();
  function jump(
    at: number,
    key?: Extract<Keyform, { mode: "simplex-linear" }>,
  ) {
    let list = jumps.get(at);
    if (!list) jumps.set(at, (list = new Set()));
    if (key) list.add(key);
  }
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
  if (input.length > 4096 || ids.size * Math.max(1, input.length) > 1000000)
    throw new RiloomError(
      "RESOURCE_LIMIT",
      "衣口轨迹超出采样容量，请缩小范围或减少参数",
      {
        objectId: recipe.fabricId,
        bodyId: recipe.bodyId,
        complete: false,
        uncovered: [],
        uncoveredRange: [0, input.length - 1],
        requiredAtLeast: input.length,
        changes: [],
      },
    );
  const anchors = input.map((p, at) => {
    for (const [id, value] of Object.entries(p)) {
      const param = params.get(id);
      if (
        !param ||
        !Number.isFinite(value) ||
        value < param.min ||
        value > param.max
      )
        throw new RiloomError(
          "INVALID_INPUT",
          "检查轨迹参数已失效或超出范围，请调整轨迹",
          {
            objectId: recipe.fabricId,
            bodyId: recipe.bodyId,
            parameter: id,
            value,
            at,
            complete: false,
            uncovered: [at],
            changes: [],
          },
        );
    }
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
  const { pin, register } = axisEvents(recipe, anchors, add);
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
            ({ n, d }, isJump) => {
              const at = register(i, n, d, k.id, i);
              add(at);
              if (isJump) jump(at, k);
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
        pin(i, id, value);
      }
    }
  }
  const sorted = () => [...critical.keys()].sort((a, b) => a - b);
  const knots = sorted();
  const landmarks = sampling?.landmarks ?? [];
  for (const mark of landmarks) {
    add(mark.at);
    if (mark.kind === "step") jump(mark.at);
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
  const events = sorted();
  for (const stops of [knots, events])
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
        pin(i, id, left, right);
      }
    }
    for (let j = 1; j < steps; j++) add(i + j / steps);
  }
  interval(0, last, () =>
    checkSides(recipe, jumps, events, params, add, poseAt, budget),
  );
  const times = sorted();
  const mandatory = [...times];
  if (sampling?.tolerance !== undefined) {
    for (let j = 1; j < times.length; j++) {
      const l = times[j - 1]!,
        r = times[j]!,
        mid = (l + r) / 2;
      if (mid > l && mid < r) mandatory.push(mid);
    }
    mandatory.sort((a, b) => a - b);
  }
  if (mandatory.length > limit)
    incomplete(recipe, mandatory.slice(limit), mandatory.length);
  const range: OpeningRange = {
    poses: anchors,
    steps,
    landmarks,
    ...(sampling?.tolerance === undefined
      ? {}
      : { tolerance: sampling.tolerance }),
  };
  return {
    range,
    samples: times.map((at) => ({ at, pose: critical.get(at)! })),
    poseAt,
    limit,
  };
}

export type InspectOpening = (scene: ReturnType<typeof evaluateScene>) => void;
type Frame = { sample: OpeningSample; points: Vec2[] };
function atPose(
  model: ProjectModel,
  recipe: OpeningRecipe,
  backId: string,
  knot: Knot,
  budget: GeometryBudget,
  inspect?: InspectOpening,
): Frame {
  const { at, pose } = knot;
  const scene = evaluateScene(model, pose, budget);
  const ids = [backId, recipe.bodyId, recipe.fabricId] as const;
  const sequence: OpeningSample["sequence"] = [-1, -1, -1];
  const visible: OpeningSample["visible"] = [false, false, false];
  const orders: OpeningSample["orders"] = [0, 0, 0];
  const byId = new Map(
    [...scene.items, ...(model.groups ?? [])].map((n) => [n.id, n]),
  );
  let rank = 0;
  function walk(nodes: LayerNode[], shown: boolean) {
    for (const node of nodes) {
      const base = node.clipBaseId ? byId.get(node.clipBaseId) : undefined;
      const active =
        shown &&
        node.visible &&
        node.opacity > 0 &&
        (!base || (base.visible && base.opacity > 0));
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
  inspect?.(scene);
  const points = [...scene.meshes.values()].flatMap((m) => m.vertices);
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
  // A newly split rear only exists on the candidate side. The original
  // and a newer revision can each expose a different set of drawings.
  const requested = new Set([recipe.bodyId, recipe.fabricId, backId]);
  const ids = new Set(
    model.drawItems?.filter((d) => requested.has(d.id)).map((d) => d.id),
  );
  const scope = maskScope(model, ids);
  for (const id of scope.local)
    if ("assetId" in scope.nodes.get(id)!) ids.add(id);
  const controls = new Set(
    [...ids].flatMap(
      (id) => geometryDependencies(model, id)?.chain.map((c) => c.id) ?? [],
    ),
  );
  const parents = new Map(model.groups?.map((g) => [g.id, g.parentId]));
  const groups = new Set(
    [...scope.gates].filter((id) => !("assetId" in scope.nodes.get(id)!)),
  );
  for (const d of scope.nodes.values())
    if (scope.gates.has(d.id)) {
      let parent = d.parentId;
      while (parent) {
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
    groups: (model.groups ?? [])
      .filter((g) => groups.has(g.id))
      .map((g) => {
        if ((!g.objectMask && !g.clipBaseId) || scope.gates.has(g.id)) return g;
        // Structural parents of a local-only source are outside its scope.
        const parent = { ...g };
        delete parent.objectMask;
        delete parent.clipBaseId;
        return parent;
      }),
    meshes: (model.meshes ?? []).filter((m) => ids.has(m.drawItemId)),
    controllers: (model.controllers ?? []).filter((c) => controls.has(c.id)),
  };
}

function checkPath(
  model: ProjectModel,
  recipe: OpeningRecipe,
  backId: string,
  budget: GeometryBudget,
  relevant: ProjectModel,
  inspect?: InspectOpening,
) {
  const checked = new Map<number, OpeningSample>();
  const { samples, limit, poseAt, range } = openingTrajectory(
    model,
    recipe,
    backId,
    budget,
  );
  let maxStep = 0,
    maxError = 0;
  function evaluate(knot: Knot) {
    if (checked.size >= limit) {
      const missed = new Set([
        knot.at,
        ...samples.filter((s) => !checked.has(s.at)).map((s) => s.at),
      ]);
      incomplete(recipe, [...missed], checked.size + missed.size);
    }
    try {
      const frame = atPose(relevant, recipe, backId, knot, budget, inspect);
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
          uncovered: [
            ...new Set([
              ...samples
                .filter((s) => !checked.has(s.at) && s.at !== knot.at)
                .map((s) => s.at),
              ...(e.code === "RESOURCE_LIMIT" ? [knot.at] : []),
            ]),
          ].sort((a, b) => a - b),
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
  return {
    range,
    maxStep,
    maxError,
    samples: [...checked.values()].sort((a, b) => a.at - b.at),
  };
}

export function checkOpening(
  model: ProjectModel,
  recipe: OpeningRecipe,
  backId: string,
  previous: OpeningCheck | null = null,
  inspect?: InspectOpening,
): OpeningCheck {
  const limit = recipe.sampling?.maxSamples ?? 4096;
  const budget = new GeometryBudget();
  const relevant = openingScene(model, recipe, backId);
  const { range, ...current } = checkPath(
    model,
    recipe,
    backId,
    budget,
    relevant,
    inspect,
  );
  const result: OpeningCheck = { ...current, ranges: [range], complete: true };
  if (!previous) return result;
  const paths = new Set([canonicalJson(range)]);
  const seen = new Set(result.samples.map((s) => canonicalJson(s.pose)));
  const extras: OpeningSample[] = [];
  const take = (pose: Pose) => {
    const key = canonicalJson(pose);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  };
  try {
    // Historical knots alone miss keys introduced after the first cut.
    // Expand each distinct resolved path under today's geometry, then
    // keep any earlier check positions that no longer arise on that path.
    for (const old of previous.ranges) {
      const id = canonicalJson(old);
      if (paths.has(id)) continue;
      paths.add(id);
      result.ranges.push(old);
      const path = checkPath(
        model,
        { ...recipe, sampling: { ...old, maxSamples: limit } },
        backId,
        budget,
        relevant,
        inspect,
      );
      result.maxError = Math.max(result.maxError, path.maxError);
      result.maxStep = Math.max(result.maxStep, path.maxStep);
      for (const sample of path.samples)
        if (take(sample.pose)) extras.push({ ...sample, replay: true });
      if (result.samples.length + extras.length > limit)
        incomplete(
          recipe,
          extras.slice(limit - result.samples.length).map((s) => s.at),
          result.samples.length + extras.length,
        );
    }
    const missing = previous.samples.filter((s) => take(s.pose));
    const total = result.samples.length + extras.length + missing.length;
    if (total > limit)
      incomplete(
        recipe,
        missing
          .slice(limit - result.samples.length - extras.length)
          .map((s) => s.at),
        total,
      );
    for (const [index, knot] of missing.entries()) {
      try {
        const actual = resolvedPose(model.parameters, knot.pose);
        if (Object.entries(knot.pose).some(([id, n]) => n !== actual[id]))
          invalid(recipe, "原检查姿态超出当前参数范围", { at: knot.at });
        const frame = atPose(relevant, recipe, backId, knot, budget, inspect);
        extras.push({ ...frame.sample, replay: true });
      } catch (e) {
        if (e instanceof RiloomError)
          throw new RiloomError(e.code, e.message, {
            ...e.details,
            at: knot.at,
            pose: knot.pose,
            uncovered: [
              ...new Set(
                missing
                  .slice(index + Number(e.code !== "RESOURCE_LIMIT"))
                  .map((s) => s.at),
              ),
            ],
          });
        throw e;
      }
    }
  } catch (e) {
    if (e instanceof RiloomError)
      throw new RiloomError(e.code, e.message, {
        objectId: recipe.fabricId,
        bodyId: recipe.bodyId,
        backId,
        ...e.details,
        replay: true,
        complete: false,
        changes: [],
      });
    throw e;
  }
  result.samples.push(...extras);
  result.replayedPoses = previous.samples.length;
  result.replayAxes = replayAxes(previous);
  return result;
}
