import {
  type Change,
  type GeometryChange,
  type ProjectModel,
  type RemeshResult,
  RiloomError,
} from "@riloom/contracts";
import {
  canonicalJson,
  requiredFormat,
  resolvedPose,
  workingPixels,
} from "@riloom/core";
import { samplingPoses } from "./remesh.js";

// Keep the ordered prefix. Moving a parameter or a drawing edit across a
// remesh changes the surface on which its preservation check was performed.
export type GeometryStep = { model: ProjectModel; changes: Change[] };
export function isGeometry(c: Change): c is GeometryChange {
  return c.type === "replaceMesh" || c.type === "replaceController";
}
export function drawingFormat(base: ProjectModel, changes: Change[]) {
  let format = base.formatVersion;
  for (const c of changes) {
    const required = requiredFormat(c);
    if (required > format) format = required;
  }
  return format;
}

// Keep the historical pose of every surviving parameter. Delete only the
// removed coordinates and put these replacements in the same undo group.
export function attachmentChanges(
  model: ProjectModel,
  parameters: ProjectModel["parameters"],
): GeometryChange[] {
  const retained = new Set(parameters.map((p) => p.id));
  if (model.parameters.every((p) => retained.has(p.id))) return [];
  const changes: GeometryChange[] = [];
  for (const before of [
    ...(model.controllers ?? []),
    ...(model.meshes ?? []),
  ]) {
    if (!before.attachment) continue;
    const entries = Object.entries(before.attachment.pose);
    const active = entries.filter(([id]) => retained.has(id));
    if (active.length === entries.length) continue;
    const attachment = {
      ...before.attachment,
      pose: Object.fromEntries(active),
    };
    if ("drawItemId" in before)
      changes.push({
        type: "replaceMesh",
        before,
        after: { ...before, attachment },
      });
    else
      changes.push({
        type: "replaceController",
        before,
        after: { ...before, attachment },
      });
  }
  return changes;
}

// Replay replaces entries and splices arrays. Retain only the lists needed
// to compare each gesture with the inputs it actually used.
export function geometryInputs(model: Readonly<ProjectModel>) {
  return {
    parameters: model.parameters.slice(),
    drawItems: model.drawItems?.slice() ?? [],
    assets: model.assets?.slice() ?? [],
    controllers: model.controllers?.slice() ?? [],
    meshes: model.meshes?.slice() ?? [],
  };
}
export type GeometryInputs = ReturnType<typeof geometryInputs>;

function checkDependencies(
  base: GeometryInputs,
  current: Readonly<ProjectModel>,
  step: GeometryChange,
  projected: Projections,
) {
  const affected = new Set<string>(),
    controls = new Set<string>(),
    axes = new Set<string>(),
    drawings = new Set<string>();
  function include(o: NonNullable<GeometryChange["after"]>) {
    affected.add(o.id);
    if (o.parent) controls.add(o.parent);
    if ("drawItemId" in o) drawings.add(o.drawItemId);
    for (const k of o.keyforms) for (const a of k.axes) axes.add(a);
  }
  const target = (step.before ?? step.after)!.id;
  for (const object of [step.before, step.after]) {
    if (!object) continue;
    include(object);
    if (!("drawItemId" in object)) controls.add(object.id);
  }
  // Walk descendants of edited controls and ancestors of all affected objects.
  for (const model of [base, current]) {
    const map = new Map((model.controllers ?? []).map((c) => [c.id, c]));
    if (step.type === "replaceController") {
      for (const o of [...(model.controllers ?? []), ...(model.meshes ?? [])]) {
        let parent = o.parent;
        const visited = new Set<string>();
        while (parent && !visited.has(parent)) {
          visited.add(parent);
          if (parent === target) {
            include(o);
            break;
          }
          parent = map.get(parent)?.parent;
        }
      }
    }
    for (const id of controls) {
      const c = map.get(id);
      if (c) include(c);
    }
  }
  function compare<T extends { id: string }>(
    a: T[] | undefined,
    b: T[] | undefined,
    ids: Set<string>,
    kind: string,
    select: (v: T) => unknown = (v) => v,
  ) {
    const old = new Map(a?.map((o) => [o.id, o])),
      next = new Map(b?.map((o) => [o.id, o]));
    for (const id of ids) {
      const x = old.get(id),
        y = next.get(id);
      if (
        canonicalJson(x ? select(x) : null) !==
        canonicalJson(y ? select(y) : null)
      )
        throw new RiloomError(
          "REVISION_CONFLICT",
          kind + " " + id + " 已变化。请保留原草稿并在当前工程核对几何关系。",
          { objectId: id },
        );
    }
  }
  // Only this replacement has a new before-value. A later edit to a
  // parent cannot repair a pose that depended on it in this gesture.
  affected.delete(target);
  const parameters = new Set(current.parameters.map((p) => p.id));
  const projectedInput = (item: NonNullable<GeometryChange["after"]>) => {
    if ("drawItemId" in item && item.remesh) {
      const earlier = projected.get(item.id);
      if (
        earlier &&
        canonicalJson(item.remesh) === canonicalJson(earlier.source)
      )
        item = { ...item, remesh: earlier.result };
    }
    if (!item.attachment) return item;
    const pose = Object.fromEntries(
      Object.entries(item.attachment.pose).filter(([id]) => parameters.has(id)),
    );
    return { ...item, attachment: { ...item.attachment, pose } };
  };
  compare(base.meshes, current.meshes, affected, "网格", projectedInput);
  compare(
    base.controllers,
    current.controllers,
    affected,
    "控制",
    projectedInput,
  );
  const assets = new Set(
    base.drawItems
      .filter((item) => drawings.has(item.id))
      .map((item) => item.assetId),
  );
  compare(base.assets, current.assets, assets, "来源素材", (asset) => [
    asset.width,
    asset.height,
    asset.bitDepth,
    workingPixels(asset),
  ]);
  // Only generated swing and bend gestures take the neutral position from
  // the driver default. Check the selected gesture at its original prefix.
  if (step.type === "replaceController" && step.neutralAxis) {
    const id = step.neutralAxis;
    const source = base.parameters.find((p) => p.id === id);
    const driver = current.parameters.find((p) => p.id === id);
    if (source && driver && source.default !== driver.default)
      throw new RiloomError(
        "REVISION_CONFLICT",
        "驱动参数“" +
          driver.name +
          "”的默认值已变化，请核对中性位置后重新运行配方。",
        {
          objectId: id,
          field: "default",
          controllerId: target,
          baseDefault: source.default,
          currentDefault: driver.default,
        },
      );
  }
  compare(
    base.parameters,
    current.parameters,
    axes,
    "关键形参数",
    ({ min, max, value }) => [min, max, value],
  );
  compare(
    base.drawItems,
    current.drawItems,
    drawings,
    "来源绘画",
    ({ assetId, x, y, opacity, drawOrder }) => [
      assetId,
      x,
      y,
      opacity,
      drawOrder,
    ],
  );
}
// Only the sampling labels of an earlier, replayed mesh may differ after
// adding or dropping an unused parameter. Keep the exact original proof as
// the key; all other mesh data is still compared at every subsequent step.
type Projections = Map<string, { source: RemeshResult; result: RemeshResult }>;

function projectPoses(
  prefix: Readonly<ProjectModel>,
  step: GeometryChange,
  projected: Projections,
) {
  const ids = new Set(prefix.parameters.map((p) => p.id));
  for (const object of [step.before, step.after]) {
    if (object?.attachment)
      for (const id of Object.keys(object.attachment.pose))
        if (!ids.has(id)) delete object.attachment.pose[id];
  }
  if (step.type !== "replaceMesh") return;
  const id = (step.before ?? step.after)!.id;
  const before = step.before?.remesh,
    proof = step.after?.remesh;
  const previous = projected.get(id);
  if (step.before && previous)
    step.before = { ...step.before, remesh: previous.result };
  if (!step.after || !proof?.sampling) {
    projected.delete(id);
    return;
  }
  if (before && canonicalJson(before) === canonicalJson(proof)) {
    if (previous) step.after = { ...step.after, remesh: previous.result };
    return;
  }
  // The caller verifies the entire surface and every sampled error on
  // both revisions. Only expand the coordinates for this gesture's axes.
  const sampling = {
    ...proof.sampling,
    poses: proof.sampling.poses.map((p) =>
      resolvedPose(
        prefix.parameters,
        Object.fromEntries(Object.entries(p).filter(([key]) => ids.has(key))),
      ),
    ),
  };
  const poses = samplingPoses(prefix, sampling, id);
  const result = {
    ...proof,
    sampling,
    errors: proof.errors.map((error, j) => ({ ...error, pose: poses[j]! })),
  };
  step.after = { ...step.after, remesh: result };
  projected.set(id, { source: proof, result });
}
export function rebaseGeometry(
  current: ProjectModel,
  input: Change[],
  prefixes: GeometryInputs[],
) {
  const inputs = new Map<GeometryChange, GeometryInputs>();
  let start = false,
    index = 0;
  const seen = new Set<string>();
  const sizes = {
    replaceMesh: current.meshes?.length ?? 0,
    replaceController: current.controllers?.length ?? 0,
  };
  const changes = structuredClone(input).filter((step) => {
    if (!isGeometry(step)) return true;
    const source = prefixes[index++]!;
    if (step.gestureStart) start = true;
    const id = (step.before ?? step.after)!.id;
    if (!seen.has(id)) {
      seen.add(id);
      if (step.type === "replaceMesh")
        step.before = structuredClone(
          current.meshes?.find((item) => item.id === id) ?? null,
        );
      else
        step.before = structuredClone(
          current.controllers?.find((item) => item.id === id) ?? null,
        );
    }
    if (!step.before && !step.after) return false;
    if (start) step.gestureStart = true;
    start = false;
    inputs.set(step, source);
    if (
      step.before ||
      (step.index !== undefined && step.index >= sizes[step.type])
    )
      delete step.index;
    sizes[step.type] += Number(!!step.after) - Number(!!step.before);
    return true;
  });
  const projected: Projections = new Map();
  function check(prefix: Readonly<ProjectModel>, step: Change) {
    if (!isGeometry(step)) return;
    checkDependencies(inputs.get(step)!, prefix, step, projected);
    projectPoses(prefix, step, projected);
  }
  return { changes, check };
}
