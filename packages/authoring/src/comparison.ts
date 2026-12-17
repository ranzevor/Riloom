import {
  type CandidateDifference,
  type Change,
  type ComparisonKey,
  type ComparisonPositions,
  type ConflictChoice,
  type ProjectModel,
  type PixelMask,
  type ObjectMask,
  type MaskInput,
  RiloomError,
  maxDraftChanges,
} from "@riloom/contracts";
import {
  applyChanges,
  asJson,
  canonicalJson,
  replayChanges,
} from "@riloom/core";
import { verifyGeometryChanges } from "./geometry.js";
import {
  drawingFormat,
  isGeometry,
  rebaseGeometry,
  geometryInputs,
  type GeometryInputs,
  type GeometryStep,
} from "./geometry-rebase.js";
import {
  fieldChanges,
  geometryOrderChanges,
  type ObjectFields,
} from "./object-changes.js";

export function differenceKey({ kind, objectId, field }: ComparisonKey) {
  return JSON.stringify([kind, objectId, field]);
}
const equal = (a: unknown, b: unknown) =>
  a === b || canonicalJson(a ?? null) === canonicalJson(b ?? null);
type Kind = ComparisonKey["kind"];
type Entry = { id: string; name?: string };
type Select = (
  kind: Kind,
  entry: Entry,
  field: string,
  base: unknown,
  current: unknown,
  candidate: unknown,
  positions?: ComparisonPositions,
) => boolean;

function hasMask(item: object): item is { mask: PixelMask } {
  return "mask" in item && !!item.mask;
}
function hasObjectMask(item: object): item is { objectMask: ObjectMask } {
  return "objectMask" in item && !!item.objectMask;
}

function mergeObjectMask(
  kind: Kind,
  entry: Entry,
  a: ObjectMask,
  b: ObjectMask,
  c: ObjectMask,
  select: Select,
): ObjectMask {
  const { inputs: base, ...old } = a,
    { inputs: current, ...now } = b,
    { inputs: proposed, ...incoming } = c;
  const fields = selectedFields(
    kind,
    entry,
    old,
    now,
    incoming,
    select,
    "objectMask.",
  );
  const index = (list: MaskInput[]) =>
    new Map(list.map((input) => [input.sourceId, input]));
  const previous = index(base),
    live = index(current),
    next = index(proposed);
  // Compare shared IDs in order, including a source added by both sides
  // at different positions. Independent insertions don't move a shared ID.
  const moved = (a: Map<string, MaskInput>, b: Map<string, MaskInput>) =>
    !equal(
      [...a.keys()].filter((id) => b.has(id)),
      [...b.keys()].filter((id) => a.has(id)),
    );
  const distinct = [
    ...new Set([...live.keys(), ...next.keys(), ...previous.keys()]),
  ];
  if (
    moved(previous, live) ||
    moved(previous, next) ||
    moved(live, next) ||
    distinct.every((id) => previous.has(id) && (!live.has(id) || !next.has(id)))
  ) {
    return {
      ...fields,
      inputs: select(kind, entry, "objectMask.inputs", base, current, proposed)
        ? proposed
        : current,
    };
  }
  const inputs = new Map(live);
  for (const id of distinct) {
    const from = previous.get(id),
      left = live.get(id),
      right = next.get(id);
    if (from && left && right) {
      const choose: Select = (k, o, key, ...values) =>
        select(k, o, "objectMask." + key + "." + id, ...values);
      inputs.set(id, selectedFields(kind, entry, from, left, right, choose));
    } else if (
      select(kind, entry, "objectMask.input." + id, from, left, right)
    ) {
      if (right) inputs.set(id, right);
      else inputs.delete(id);
    }
  }
  // Insert new sources next to their proposed neighbours without losing
  // concurrently added sources. Invalid combinations are caught on replay.
  const ordered = current.map((i) => i.sourceId).filter((id) => inputs.has(id));
  for (const [i, input] of proposed.entries()) {
    if (!inputs.has(input.sourceId) || live.has(input.sourceId)) continue;
    const after = proposed
      .slice(i + 1)
      .find((x) => live.has(x.sourceId) && inputs.has(x.sourceId));
    ordered.splice(
      after ? ordered.indexOf(after.sourceId) : ordered.length,
      0,
      input.sourceId,
    );
  }
  return { ...fields, inputs: ordered.map((id) => inputs.get(id)!) };
}

function selectedFields<T extends object>(
  kind: Kind,
  entry: Entry,
  base: T,
  current: T,
  candidate: T,
  select: Select,
  prefix = "",
): T {
  const result = { ...current };
  for (const field of Object.keys({
    ...base,
    ...current,
    ...candidate,
  }) as (keyof T & string)[]) {
    if (field === "id") continue;
    if (
      field === "objectMask" &&
      hasObjectMask(base) &&
      hasObjectMask(current) &&
      hasObjectMask(candidate)
    ) {
      result[field] = mergeObjectMask(
        kind,
        entry,
        base.objectMask,
        current.objectMask,
        candidate.objectMask,
        select,
      ) as T[typeof field];
    } else if (
      field === "mask" &&
      hasMask(base) &&
      hasMask(current) &&
      hasMask(candidate)
    ) {
      result[field] = mergeMask(
        kind,
        entry,
        base.mask,
        current.mask,
        candidate.mask,
        select,
      ) as T[typeof field];
    } else if (
      select(
        kind,
        entry,
        prefix + field,
        base[field],
        current[field],
        candidate[field],
      )
    ) {
      if (candidate[field] === undefined) delete result[field];
      else result[field] = candidate[field];
    }
  }
  return result;
}

// Coverage and its source form one descriptor. Only placement and appearance
// are independently editable when all three sides still use the same pixels.
function mergeMask(
  kind: Kind,
  entry: Entry,
  base: PixelMask,
  current: PixelMask,
  candidate: PixelMask,
  select: Select,
) {
  const pixels = (m: PixelMask) => [
    m.source,
    m.psdLayer,
    m.coverage ?? null,
    m.width,
    m.height,
    m.defaultColor,
  ];
  if (
    !equal(pixels(base), pixels(current)) ||
    !equal(pixels(base), pixels(candidate))
  )
    return select(kind, entry, "mask", base, current, candidate)
      ? candidate
      : current;
  return selectedFields(kind, entry, base, current, candidate, select, "mask.");
}

const byId = <T extends Entry>(items: T[]) =>
  new Map(items.map((o) => [o.id, o]));
// Only changes of relative order count as a move. Inserting a sibling in
// front of an object must not turn an independent deletion into a conflict.
function orderIndex(list: Entry[]) {
  return new Map(list.map(({ id }, i) => [id, i]));
}
function movedIds(from: Map<string, number>, to: Entry[]) {
  const moved = new Set<string>();
  let max = -1,
    min = from.size;
  for (let i = 0; i < to.length; i++) {
    const a = to[i]!.id,
      b = to[to.length - i - 1]!.id;
    const left = from.get(a),
      right = from.get(b);
    if (left !== undefined) {
      if (left < max) moved.add(a);
      else max = left;
    }
    if (right !== undefined) {
      if (right > min) moved.add(b);
      else min = right;
    }
  }
  return moved;
}

function mergeList<T extends Entry>(
  kind: Kind,
  project: Entry,
  before: T[],
  now: T[],
  proposed: T[],
  select: Select,
): T[] {
  const base = byId(before),
    current = byId(now),
    candidate = byId(proposed);
  const merged = new Map(current);
  const common = new Set<string>();
  const baseIndex = orderIndex(before),
    currentIndex = orderIndex(now),
    candidateIndex = orderIndex(proposed);
  const movedCurrent = movedIds(baseIndex, now),
    movedCandidate = movedIds(baseIndex, proposed);
  const differentPlacement = movedIds(currentIndex, proposed);
  const insertFromCandidate = new Set<string>();
  for (const id of new Set([
    ...base.keys(),
    ...current.keys(),
    ...candidate.keys(),
  ])) {
    const a = base.get(id),
      b = current.get(id),
      c = candidate.get(id);
    const entry = b ?? c ?? a!;
    if (a && b && c) common.add(id);
    if (
      !a ||
      !b ||
      !c ||
      kind === "asset" ||
      kind === "mesh" ||
      kind === "controller"
    ) {
      const moved = a
        ? (!b && movedCandidate.has(id)) || (!c && movedCurrent.has(id))
        : differentPlacement.has(id);
      const positions = moved
        ? {
            base: baseIndex.get(id) ?? null,
            current: currentIndex.get(id) ?? null,
            candidate: candidateIndex.get(id) ?? null,
          }
        : undefined;
      if (select(kind, entry, "object", a, b, c, positions)) {
        if (!a && moved) insertFromCandidate.add(id);
        if (c) merged.set(id, c);
        else merged.delete(id);
      }
    } else {
      merged.set(id, selectedFields(kind, entry, a, b, c, select));
    }
  }
  const shared = (list: T[]) =>
    list.filter((o) => common.has(o.id)).map((o) => o.id);
  const proposedOrder = shared(proposed);
  const reorder = select(
    "project",
    project,
    kind + "Order",
    shared(before),
    shared(now),
    proposedOrder,
  );
  let slot = 0;
  const ordered = now
    .filter((o) => merged.has(o.id) && !insertFromCandidate.has(o.id))
    .map((o) => (reorder && common.has(o.id) ? proposedOrder[slot++]! : o.id));
  // Anchor new entries to their next surviving neighbour, so concurrent
  // insertions and deletions don't invalidate stale absolute indices.
  const insertions = new Map<string, string[]>();
  let anchor = "";
  for (let i = proposed.length - 1; i >= 0; i--) {
    const id = proposed[i]!.id;
    if (!merged.has(id)) continue;
    if (current.has(id) && !insertFromCandidate.has(id)) anchor = id;
    else {
      const list = insertions.get(anchor) ?? [];
      list.push(id);
      insertions.set(anchor, list);
    }
  }
  return [...ordered, ""]
    .flatMap((id) => [
      ...(insertions.get(id) ?? []).reverse(),
      ...(id ? [id] : []),
    ])
    .map((id) => merged.get(id)!);
}

function combineFields(
  base: ProjectModel,
  current: ProjectModel,
  candidate: ProjectModel,
  select: Select,
): ObjectFields {
  const a = base.formatVersion,
    b = current.formatVersion,
    c = candidate.formatVersion;
  const project = { id: base.projectId, name: base.name };
  const useFormat = select("project", project, "formatVersion", a, b, c);
  return {
    formatVersion: useFormat ? c : b,
    parameters: mergeList(
      "parameter",
      project,
      base.parameters,
      current.parameters,
      candidate.parameters,
      select,
    ),
    assets: mergeList(
      "asset",
      project,
      base.assets ?? [],
      current.assets ?? [],
      candidate.assets ?? [],
      select,
    ),
    groups: mergeList(
      "group",
      project,
      base.groups ?? [],
      current.groups ?? [],
      candidate.groups ?? [],
      select,
    ),
    drawItems: mergeList(
      "drawing",
      project,
      base.drawItems ?? [],
      current.drawItems ?? [],
      candidate.drawItems ?? [],
      select,
    ),
  };
}

// Ordinary edits interleaved with mesh gestures are replayed at their original
// boundaries. Project only their chosen fields onto the latest model, leaving
// proof-bearing geometry operations in the order in which they were authored.
function orderedChanges(
  base: ProjectModel,
  current: ProjectModel,
  input: Change[],
  fields: ObjectFields,
  selected: ReadonlySet<string>,
  choices: ConflictChoice[],
) {
  let previous: ObjectFields = current;
  const result: Change[] = [];
  const prefixes: GeometryInputs[] = [];
  if (selected.size) {
    const skipped = new Set(
      choices.filter((item) => item.choice === "current").map(differenceKey),
    );
    const project: Select = (kind, entry, field, a, _b, c, positions) =>
      (!!positions || !equal(a, c)) &&
      !skipped.has(differenceKey({ kind, objectId: entry.id, field }));
    let dirty = false,
      start = false;
    replayChanges(base, input, (prefix, step) => {
      if (!isGeometry(step)) {
        if (step.type !== "setFormat") dirty = true;
        return;
      }
      if (step.gestureStart) start = true;
      if (!selected.has((step.before ?? step.after)!.id)) return;
      if (dirty) {
        const next = combineFields(base, current, prefix, project);
        result.push(...fieldChanges(previous, next));
        previous = next;
        dirty = false;
      }
      prefixes.push(geometryInputs(prefix));
      result.push(start ? { ...step, gestureStart: true } : step);
      start = false;
    });
  }
  result.push(...fieldChanges(previous, fields));
  const necessary = drawingFormat(current, result);
  const before = current.formatVersion;
  let after = fields.formatVersion;
  if (after < necessary && after >= before) {
    if (
      choices.some(
        (c) =>
          c.kind === "project" &&
          c.field === "formatVersion" &&
          c.choice === "current",
      )
    )
      throw new RiloomError(
        "INVALID_INPUT",
        "所选更改需要更高的工程格式，请保留格式升级。",
      );
    after = necessary;
  }
  if (after > before) result.unshift({ type: "setFormat", before, after });
  if (after < before) result.push({ type: "setFormat", before, after });
  return selected.size
    ? rebaseGeometry(current, result, prefixes)
    : { changes: result, check: undefined };
}

export function compareChanges(
  base: ProjectModel,
  current: ProjectModel,
  changes: Change[],
  choices: ConflictChoice[] = [],
) {
  const candidate = replayChanges(base, changes).model;
  const differences: CandidateDifference[] = [];
  const decisions = new Map(choices.map((c) => [differenceKey(c), c.choice]));
  if (decisions.size !== choices.length)
    throw new RiloomError("INVALID_INPUT", "同一项更改只能选择一次");
  const unresolved: CandidateDifference[] = [];
  const selected = new Set<string>();
  const geometry = new Set<string>();
  const select: Select = (kind, entry, field, a, b, c, positions) => {
    const local = !equal(a, b),
      incoming = !equal(a, c);
    if (!local && !incoming) return false;
    const bothUpgrade =
      kind === "project" &&
      field === "formatVersion" &&
      current.formatVersion > base.formatVersion &&
      candidate.formatVersion > base.formatVersion;
    const status = positions
      ? "conflict"
      : equal(b, c)
        ? "same"
        : !incoming
          ? "current"
          : !local
            ? "candidate"
            : bothUpgrade
              ? candidate.formatVersion > current.formatVersion
                ? "candidate"
                : "current"
              : "conflict";
    const diff: CandidateDifference = {
      kind,
      objectId: entry.id,
      field,
      name: entry.name ?? entry.id,
      status,
      ...(positions ? { positions } : {}),
      base: asJson(a ?? null),
      current: asJson(b ?? null),
      candidate: asJson(c ?? null),
    };
    differences.push(diff);
    const key = differenceKey(diff);
    const choice = decisions.get(key);
    if (status === "conflict" || status === "candidate") decisions.delete(key);
    if (status === "conflict" && !choice) unresolved.push(diff);
    const take = choice === "candidate" || (!choice && status === "candidate");
    if (take) {
      selected.add(key);
      if (kind === "mesh" || kind === "controller") geometry.add(entry.id);
    }
    return take;
  };
  const project = { id: base.projectId, name: base.name };
  const fields = combineFields(base, current, candidate, select);
  const meshes = mergeList(
    "mesh",
    project,
    base.meshes ?? [],
    current.meshes ?? [],
    candidate.meshes ?? [],
    select,
  );
  const controllers = mergeList(
    "controller",
    project,
    base.controllers ?? [],
    current.controllers ?? [],
    candidate.controllers ?? [],
    select,
  );
  if (decisions.size)
    throw new RiloomError("INVALID_INPUT", "选择与当前差异不符，请重新比较");
  function resolve(): GeometryStep {
    if (unresolved.length) {
      const first = unresolved[0]!;
      throw new RiloomError(
        "REVISION_CONFLICT",
        first.name +
          "（" +
          first.objectId +
          "）" +
          (first.field === "object"
            ? "对象已被修改、调序或删除"
            : "的同一字段已被修改") +
          "，请比较后选择要保留的内容。",
        {
          conflicts: asJson(
            unresolved.map(({ kind, objectId, field }) => ({
              kind,
              objectId,
              field,
            })),
          ),
        },
      );
    }
    if (!selected.size) return { model: current, changes: [] };
    if (!choices.length && equal(current, base)) {
      verifyGeometryChanges(base, changes, candidate);
      return { model: candidate, changes };
    }
    if (geometry.size) verifyGeometryChanges(base, changes, candidate);
    const { changes: result, check } = orderedChanges(
      base,
      current,
      changes,
      fields,
      geometry,
      choices,
    );
    const replayed = result.length
      ? replayChanges(current, result, check).model
      : current;
    const reorder = geometryOrderChanges(replayed, meshes, controllers);
    result.push(...reorder);
    if (result.length > maxDraftChanges)
      throw new RiloomError(
        "RESOURCE_LIMIT",
        "合并后的更改超过草稿上限，请分开准备",
      );
    if (!result.length) return { model: current, changes: [] };
    const model = reorder.length
      ? applyChanges(replayed, reorder).model
      : replayed;
    if (equal(model, current)) return { model: current, changes: [] };
    verifyGeometryChanges(current, result, model);
    return { model, changes: result };
  }
  return { candidate, differences, resolve };
}
