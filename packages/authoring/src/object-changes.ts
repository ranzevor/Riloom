import {
  RiloomError,
  type Change,
  type Parameter,
  type ProjectModel,
} from "@riloom/contracts";
import { canonicalJson } from "@riloom/core";
import { attachmentChanges } from "./geometry-rebase.js";

type Entry = { id: string };
const parameterFields = [
  "name",
  "unit",
  "min",
  "max",
  "default",
  "value",
] as const;

// Retain a longest ordered subsequence. A moved entry needs a remove and an
// indexed add, but a single insertion must not rewrite all later entries.
function retainedIds<T extends Entry>(
  before: T[],
  after: T[],
  replace: (a: T, b: T) => boolean,
  pinned?: (item: T) => boolean,
) {
  const positions = new Map(before.map((item, i) => [item.id, i]));
  const tails: number[] = [],
    ends: number[] = [],
    previous: number[] = [];
  let locked = 0;
  for (const [i, item] of after.entries()) {
    const position = positions.get(item.id);
    if (position === undefined || replace(before[position]!, item)) continue;
    // A mesh with remesh provenance must stay in the retained subsequence.
    // Its neighbours can move without turning the mesh into a new surface.
    if (locked && position < tails[locked - 1]!) {
      if (pinned?.(item))
        throw new RiloomError(
          "REVISION_CONFLICT",
          "重布网来源的相对顺序已变化，请核对网格。",
          { objectId: item.id },
        );
      continue;
    }
    let low = locked,
      high = tails.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (tails[mid]! < position) low = mid + 1;
      else high = mid;
    }
    previous[i] = ends[low - 1] ?? -1;
    tails[low] = position;
    ends[low] = i;
    if (pinned?.(item)) {
      locked = low + 1;
      tails.length = locked;
      ends.length = locked;
    }
  }
  const ids = new Set<string>();
  for (let i = ends.at(-1) ?? -1; i >= 0; i = previous[i]!)
    ids.add(after[i]!.id);
  return ids;
}

function diff<T extends Entry>(
  before: T[],
  after: T[],
  remove: (item: T) => Change,
  add: (item: T) => Change,
  update?: (old: T, item: T) => Change,
  equal: (a: T, b: T) => boolean = (a, b) =>
    canonicalJson(a) === canonicalJson(b),
  pinned?: (item: T) => boolean,
) {
  const kept = retainedIds(
    before,
    after,
    (a, b) => !update && !equal(a, b),
    pinned,
  );
  const result: Change[] = [];
  const next = new Map(after.map((item) => [item.id, item]));
  for (const old of before) {
    if (!kept.has(old.id)) result.push(remove(old));
    else if (update && !equal(old, next.get(old.id)!))
      result.push(update(old, next.get(old.id)!));
  }
  let length = kept.size;
  for (const [index, item] of after.entries()) {
    if (kept.has(item.id)) continue;
    const change = add(item);
    if (index < length) Object.assign(change, { index });
    result.push(change);
    length++;
  }
  return result;
}

export type ObjectFields = Pick<
  ProjectModel,
  "parameters" | "assets" | "groups" | "drawItems" | "formatVersion"
>;

export function objectChanges(
  base: ProjectModel,
  target: ObjectFields,
): Change[] {
  const changes: Change[] = [
    ...attachmentChanges(base, target.parameters),
    ...fieldChanges(base, target),
  ];
  const before = base.formatVersion,
    after = target.formatVersion;
  if (before < after) changes.unshift({ type: "setFormat", before, after });
  if (before > after) changes.push({ type: "setFormat", before, after });
  return changes;
}

export function fieldChanges(
  base: ObjectFields,
  target: ObjectFields,
): Change[] {
  return [
    ...diff<Parameter>(
      base.parameters,
      target.parameters,
      (before) => ({ type: "removeParameter", before }),
      (after) => ({ type: "addParameter", after }),
      (before, after) => ({ type: "updateParameter", before, after }),
      (a, b) => parameterFields.every((key) => Object.is(a[key], b[key])),
    ),
    ...diff(
      base.groups ?? [],
      target.groups ?? [],
      (before) => ({ type: "removeGroup", before }),
      (after) => ({ type: "addGroup", after }),
      (before, after) => ({ type: "updateGroup", before, after }),
    ),
    ...diff(
      base.assets ?? [],
      target.assets ?? [],
      (before) => ({ type: "removeAsset", before }),
      (after) => ({ type: "addAsset", after }),
    ),
    ...diff(
      base.drawItems ?? [],
      target.drawItems ?? [],
      (before) => ({ type: "removeDrawItem", before }),
      (after) => ({ type: "addDrawItem", after }),
      (before, after) => ({ type: "updateDrawItem", before, after }),
      // Numeric inputs may be temporarily empty while the maker is typing.
      (a, b) =>
        Number.isFinite(b.x) &&
        Number.isFinite(b.y) &&
        canonicalJson(a) === canonicalJson(b),
    ),
  ];
}

// Use the revalidated objects, including any recomputed remesh samples.
// Only their order comes from the three-way comparison.
export function geometryOrderChanges(
  model: ProjectModel,
  meshes: Entry[],
  controllers: Entry[],
) {
  function reordered<T extends Entry>(items: T[], order: Entry[]) {
    if (items.length !== order.length)
      throw new RiloomError(
        "REVISION_CONFLICT",
        "几何对象集合已变化，请重新比较",
      );
    const byId = new Map(items.map((o) => [o.id, o]));
    return order.map(({ id }) => {
      const item = byId.get(id);
      if (!item)
        throw new RiloomError(
          "REVISION_CONFLICT",
          "几何对象已变化，请重新比较",
          { objectId: id },
        );
      return item;
    });
  }
  const mesh = model.meshes ?? [],
    control = model.controllers ?? [];
  return [
    ...diff(
      mesh,
      reordered(mesh, meshes),
      (before) => ({ type: "replaceMesh", before, after: null }),
      (after) => ({ type: "replaceMesh", before: null, after }),
      undefined,
      Object.is,
      (item) => !!item.remesh,
    ),
    ...diff(
      control,
      reordered(control, controllers),
      (before) => ({ type: "replaceController", before, after: null }),
      (after) => ({ type: "replaceController", before: null, after }),
      undefined,
      Object.is,
    ),
  ];
}
