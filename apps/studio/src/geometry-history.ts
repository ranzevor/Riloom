import {
  type Change,
  type GeometryChange,
  type ProjectModel,
  type RemeshResult,
  RiloomError,
} from "@riloom/contracts";
import {
  applyChanges,
  canonicalJson,
  requiredFormat,
  replayChanges,
  resolvedPose,
} from "@riloom/core";
import { samplingPoses, verifyGeometryChanges } from "@riloom/authoring";

// Keep the ordered prefix. Moving a parameter or a drawing edit across a
// remesh changes the surface on which its preservation check was performed.
export type GeometryStep = { model: ProjectModel; changes: Change[] };
export function isGeometry(c: Change): c is GeometryChange {
  return c.type === "replaceMesh" || c.type === "replaceController";
}
export function sameGeometry(a: ProjectModel, b: ProjectModel) {
  return (
    canonicalJson([a.meshes ?? [], a.controllers ?? []]) ===
    canonicalJson([b.meshes ?? [], b.controllers ?? []])
  );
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

// Every affected drawing, control, and axis must still describe the same
// surface. Unrelated edits to another drawing or parameter can coexist.
function checkDependencies(
  base: ProjectModel,
  current: ProjectModel,
  steps: GeometryChange[],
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
  for (const step of steps) {
    for (const object of [step.before, step.after]) {
      if (!object) continue;
      include(object);
      if (!("drawItemId" in object)) controls.add(object.id);
    }
  }
  // Walk descendants of edited controls and ancestors of all affected objects.
  for (const model of [base, current]) {
    const map = new Map((model.controllers ?? []).map((c) => [c.id, c]));
    const changed = new Set(
      steps
        .filter((s) => s.type === "replaceController")
        .map((s) => (s.before ?? s.after)!.id),
    );
    for (const o of [...(model.controllers ?? []), ...(model.meshes ?? [])]) {
      let parent = o.parent;
      while (parent) {
        if (changed.has(parent)) {
          include(o);
          break;
        }
        parent = map.get(parent)?.parent;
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
  compare(base.meshes, current.meshes, affected, "网格");
  compare(base.controllers, current.controllers, affected, "控制");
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
// Sampling expands anchors to complete poses. Refresh those labels at the
// original gesture boundary, before any later edits to the drawing or keys.
// The caller verifies every error and surface on both revisions.
function rebasePoses(
  base: ProjectModel,
  current: ProjectModel,
  changes: Change[],
) {
  const revised = new Map<string, RemeshResult>();
  const ids = new Set(current.parameters.map((p) => p.id));
  const removed = base.parameters
    .filter((p) => !ids.has(p.id))
    .map((p) => p.id);
  for (const [i, step] of changes.entries()) {
    if (!isGeometry(step)) continue;
    for (const obj of [step.before, step.after]) {
      if (obj?.attachment)
        for (const id of removed) delete obj.attachment.pose[id];
    }
    if (step.type !== "replaceMesh") continue;
    const id = (step.before ?? step.after)!.id;
    const before = step.before?.remesh,
      proof = step.after?.remesh;
    const previous = revised.get(id);
    if (step.before && previous)
      step.before = { ...step.before, remesh: previous };
    if (!step.after || !proof?.sampling) {
      revised.delete(id);
      continue;
    }
    if (before && canonicalJson(before) === canonicalJson(proof)) {
      if (previous) step.after = { ...step.after, remesh: previous };
      continue;
    }
    const prefix = replayChanges(current, changes.slice(0, i)).model;
    const parameters = new Set(prefix.parameters.map((p) => p.id));
    const sampling = {
      ...proof.sampling,
      poses: proof.sampling.poses.map((p) =>
        resolvedPose(
          prefix.parameters,
          Object.fromEntries(
            Object.entries(p).filter(([key]) => parameters.has(key)),
          ),
        ),
      ),
    };
    const poses = samplingPoses(prefix, sampling, id);
    const updated = {
      ...proof,
      sampling,
      errors: proof.errors.map((error, j) => ({ ...error, pose: poses[j]! })),
    };
    step.after = { ...step.after, remesh: updated };
    revised.set(id, updated);
  }
}
export function rebaseGeometry(
  base: ProjectModel,
  current: ProjectModel,
  input: Change[],
): GeometryStep {
  const detached = attachmentChanges(base, current.parameters);
  const comparable = detached.length
    ? replayChanges(base, detached).model
    : base;
  checkDependencies(comparable, current, input.filter(isGeometry));
  const changes: Change[] = structuredClone(
    input.filter((c) => c.type !== "setFormat"),
  );
  const after = drawingFormat(current, changes);
  if (after > current.formatVersion)
    changes.unshift({
      type: "setFormat",
      before: current.formatVersion,
      after,
    });
  if (canonicalJson(base.parameters) !== canonicalJson(current.parameters)) {
    verifyGeometryChanges(base, input, applyChanges(base, input).model);
    rebasePoses(base, current, changes);
  }
  const model = applyChanges(current, changes).model;
  verifyGeometryChanges(current, changes, model);
  return { model, changes };
}
