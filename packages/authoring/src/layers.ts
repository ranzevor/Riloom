import {
  maxDraftChanges,
  RiloomError,
  type LayerEdit,
  type LayerGroup,
  type ProjectModel,
} from "@riloom/contracts";
import { geometryDependencies } from "./geometry.js";
import {
  applyChanges,
  orderedDrawItems,
  orderedLayers,
  maskScope,
  workingPixels,
  type Layer,
} from "@riloom/core";
import { drawingFormat } from "./geometry-rebase.js";
import { fieldChanges } from "./object-changes.js";

function invalid(message: string, id: string): never {
  throw new RiloomError("INVALID_INPUT", message, {
    objectId: id,
    changes: [],
  });
}

export function maskUsers(
  model: Pick<ProjectModel, "drawItems" | "groups">,
  id: string,
) {
  return [...(model.drawItems ?? []), ...(model.groups ?? [])].filter((item) =>
    item.objectMask?.inputs.some((input) => input.sourceId === id),
  );
}

export function clippingMembers(
  model: Pick<ProjectModel, "drawItems" | "groups">,
  id: string,
) {
  return [...(model.drawItems ?? []), ...(model.groups ?? [])].filter(
    (n) => n.clipBaseId === id,
  );
}

// A group owns the order of its children, not their coordinates or controls.
// Edit the list on an isolated copy and validate all references after the
// complete batch, so deleting a link and its source can be one gesture.
export function prepareLayers(base: ProjectModel, edits: LayerEdit[]) {
  const groups = structuredClone(base.groups ?? []);
  const drawItems = structuredClone(base.drawItems ?? []);
  const nodes = new Map<string, Layer>(
    [...drawItems, ...groups].map((n) => [n.id, n]),
  );
  const get = (id: string) =>
    nodes.get(id) ?? invalid("绘画或分组已不存在，请重新选择", id);
  const siblings = (parentId?: string) =>
    orderedDrawItems(
      [...nodes.values()].filter((n) => n.parentId === parentId),
    );
  const requireParent = (id: string | undefined) => {
    if (id !== undefined && "assetId" in get(id)) invalid("只能移入分组", id);
  };
  const reparent = (n: Layer, parentId?: string) => {
    if (parentId !== undefined) {
      if ("document" in n && n.document)
        invalid("PSD 文档根组保留在工程顶层，请移动其中的对象", n.id);
      n.parentId = parentId;
    } else delete n.parentId;
  };
  // Prefer a gap so untouched siblings (including those with animated order)
  // keep their values. Without space adjust only the adjacent run.
  function place(
    ids: string[],
    parentId: string | undefined,
    beforeId?: string,
  ) {
    requireParent(parentId);
    const chosen = new Set(ids);
    if (chosen.size !== ids.length || !ids.length)
      invalid("请选择不同的图层", ids[0] ?? "");
    const scope = get(ids[0]!).clipBaseId;
    const sameStack =
      ids.every((id) => get(id).clipBaseId === scope) &&
      (!beforeId || get(beforeId).clipBaseId === scope);
    const rest = siblings(parentId).filter(
      (n) => !chosen.has(n.id) && (!sameStack || n.clipBaseId === scope),
    );
    const i =
      beforeId === undefined
        ? rest.length
        : rest.findIndex((n) => n.id === beforeId);
    if (i < 0) invalid("定位图层必须在目标分组中且不在移动列表中", beforeId!);
    const moved = ids.map(get);
    for (const n of moved) reparent(n, parentId);
    const left = rest[i - 1]?.drawOrder,
      right = rest[i]?.drawOrder;
    const max = 2147483647,
      min = -2147483648;
    const start =
      left === undefined
        ? Math.max(min, (right ?? ids.length) - ids.length)
        : left + 1;
    if (start + ids.length - 1 <= max) {
      let next = start;
      for (const n of moved) n.drawOrder = next++;
      for (let k = i; k < rest.length; k++) {
        const n = rest[k]!;
        if (n.drawOrder >= next) break;
        n.drawOrder = next++;
      }
      if (next <= max + 1) return;
    }
    // The former top may already have the largest representable order.
    const ordered = [...rest.slice(0, i), ...moved, ...rest.slice(i)];
    let limit = max;
    for (let k = ordered.length - 1; k >= 0; k--) {
      const n = ordered[k]!;
      if (k < i && n.drawOrder <= limit) break;
      n.drawOrder = limit--;
    }
  }
  function token(id: string) {
    const used = new Set([...nodes.values()].map((n) => n.orderToken));
    let suffix = 0,
      candidate = id;
    while (used.has(candidate))
      candidate = id.slice(0, 76) + ":group" + ++suffix;
    return candidate;
  }
  for (const edit of edits) {
    if (edit.op === "createGroup") {
      const { id, name, members } = edit;
      const parent = edit.parentId ?? undefined;
      requireParent(parent);
      if (nodes.has(id)) invalid("新分组标识已在使用", id);
      const ordered = orderedLayers(siblings(parent)),
        selected = new Set(members);
      const top = ordered.findLastIndex((n) => selected.has(n.id));
      const group: LayerGroup = {
        id,
        name,
        opacity: 1,
        visible: true,
        drawOrder: 0,
        orderToken: token(id),
        compositeMode: "isolated",
      };
      const children = members?.map(get) ?? [];
      nodes.set(id, group);
      groups.push(group);
      for (const child of children) reparent(child, id);
      place([id], parent, top < 0 ? undefined : ordered[top + 1]?.id);
      continue;
    }
    if (edit.op === "move") {
      place(edit.ids, edit.parentId ?? undefined, edit.beforeId);
      continue;
    }
    const node = get(edit.id);
    switch (edit.op) {
      case "ungroup": {
        if ("assetId" in node) invalid("请选择要解散的分组", node.id);
        if (node.document)
          invalid(
            "文档根组保留原 PSD 来源，不能解散。可移出其中的图层。",
            node.id,
          );
        const list = orderedLayers(siblings(node.parentId));
        const next = list[list.indexOf(node) + 1];
        const children = siblings(node.id);
        nodes.delete(node.id);
        groups.splice(groups.indexOf(node), 1);
        if (children.length)
          place(
            children.map((n) => n.id),
            node.parentId,
            next?.id,
          );
        break;
      }
      case "setClipping":
        if (edit.baseId === null) delete node.clipBaseId;
        else node.clipBaseId = edit.baseId;
        break;
      case "setObjectMask":
        if (edit.mask) node.objectMask = structuredClone(edit.mask);
        else delete node.objectMask;
        break;
      case "setPixelMask":
        if (!node.mask) invalid("此对象没有 PSD 像素遮罩", node.id);
        node.mask.disabled = !edit.enabled;
        break;
      case "setLayer":
        if (edit.x !== undefined || edit.y !== undefined) {
          if (!("assetId" in node)) invalid("只有绘画能设置画框位置", node.id);
          if (edit.x !== undefined) node.x = edit.x;
          if (edit.y !== undefined) node.y = edit.y;
        }
        if (edit.name !== undefined) node.name = edit.name;
        if (edit.visible !== undefined) node.visible = edit.visible;
        if (edit.opacity !== undefined) node.opacity = edit.opacity;
        if (edit.drawOrder !== undefined) node.drawOrder = edit.drawOrder;
        if (edit.compositeMode !== undefined) {
          if ("assetId" in node) invalid("只有分组能设置合成模式", node.id);
          node.compositeMode = edit.compositeMode;
        }
        break;
    }
  }
  const changes = fieldChanges(base, { ...base, groups, drawItems });
  const after = drawingFormat(base, changes);
  if (after > base.formatVersion)
    changes.unshift({ type: "setFormat", before: base.formatVersion, after });
  if (changes.length > maxDraftChanges)
    throw new RiloomError(
      "RESOURCE_LIMIT",
      "分组与遮罩修改超过草稿容量，请减少本次移动的对象",
      { changes: [] },
    );
  const { model } = applyChanges(base, changes);
  return {
    model,
    changes,
    preview: {
      formatVersion: model.formatVersion,
      drawItems: model.drawItems ?? [],
      groups: model.groups ?? [],
    },
  };
}

// Record only dependencies capable of changing sampled coverage. Renaming
// a source or changing unrelated ancestors of a local source is harmless.
export function maskDependencies(model: ProjectModel, id: string) {
  const { nodes, local, gates, inherited, inheritedParents } = maskScope(
    model,
    [id],
  );
  if (
    ![...gates].some(
      (key) => nodes.get(key)?.objectMask || nodes.get(key)?.clipBaseId,
    )
  )
    return undefined;
  const assets = new Map(model.assets?.map((a) => [a.id, a]));
  return [...gates].sort().map((key) => {
    const n = nodes.get(key)!;
    const link = {
      id: key,
      objectMask: n.objectMask ?? null,
      ...(n.clipBaseId ? { clipBaseId: n.clipBaseId } : {}),
    };
    if (!local.has(key) && !inherited.has(key)) return link;
    const gate = {
      ...link,
      visible: n.visible,
      opacity: n.opacity,
      mask: n.mask ?? null,
      // Source group membership and global ancestor paths affect coverage.
      parent:
        n.parentId && local.has(n.parentId)
          ? n.parentId
          : (inheritedParents.get(key) ?? null),
    };
    if (!("assetId" in n)) return gate;
    const asset = assets.get(n.assetId)!;
    return {
      ...gate,
      x: n.x,
      y: n.y,
      assetId: n.assetId,
      depth: asset.bitDepth,
      width: asset.width,
      height: asset.height,
      pixels: workingPixels(asset),
      geometry: geometryDependencies(model, n.id) ?? null,
    };
  });
}
