import {
  RiloomError,
  type DrawItem,
  type LayerGroup,
  type MaskInput,
  type ObjectMask,
} from "@riloom/contracts";

export function orderedDrawItems<
  T extends Pick<DrawItem, "drawOrder" | "orderToken">,
>(items: readonly T[]): T[] {
  return [...items].sort(
    (a, b) =>
      a.drawOrder - b.drawOrder ||
      (a.orderToken < b.orderToken ? -1 : a.orderToken > b.orderToken ? 1 : 0),
  );
}
// A clipping stack occupies its base's position among siblings. Draw order
// on a clipped member only reorders the colors inside that stack.
export function orderedLayers<T extends Layer>(items: readonly T[]): T[] {
  const sorted = orderedDrawItems(items);
  const members = new Map<string, T[]>();
  for (const item of sorted)
    if (item.clipBaseId) {
      const group = members.get(item.clipBaseId) ?? [];
      group.push(item);
      members.set(item.clipBaseId, group);
    }
  return sorted.flatMap((n) =>
    n.clipBaseId ? [] : [n, ...(members.get(n.id) ?? [])],
  );
}

export type CoverageTarget = string | { clipId: string };
export type LayerNode = DrawItem | (LayerGroup & { children: LayerNode[] });
export function layerTree(
  drawings: readonly DrawItem[],
  groups: readonly LayerGroup[] = [],
): LayerNode[] {
  const nodes = new Map(
    groups.map((group) => [
      group.id,
      { ...group, children: [] as LayerNode[] },
    ]),
  );
  const roots: LayerNode[] = [];
  for (const node of orderedLayers<LayerNode>([
    ...nodes.values(),
    ...drawings,
  ])) {
    const siblings = node.parentId ? nodes.get(node.parentId)?.children : roots;
    if (!siblings) throw new RiloomError("INVALID_INPUT", "图层父级不存在");
    siblings.push(node);
  }
  return roots;
}

export type Layer = DrawItem | LayerGroup;

export function enabledInputs(mask?: ObjectMask) {
  return mask && !mask.disabled
    ? mask.inputs.filter((input) => !input.disabled)
    : [];
}

// Each value is already isolated from the background. References to another
// branch read that value, never the accumulated scene or its picking buffer.
interface Operation {
  op: "paint" | "over" | "gate" | "mask" | "empty" | "atop" | "clip";
  node: Layer;
  invert?: boolean;
  union?: boolean;
}
interface Expression extends Operation {
  a?: Expression | undefined;
  b?: Expression | undefined;
}
export interface CompositeStep extends Operation {
  // a is the foreground or source. b is the background, accumulated mask
  // or gate. A negative input is absent. The final destination is -1.
  a: number;
  b: number;
  out: number;
}
export interface CompositePlan {
  steps: CompositeStep[];
  slots: number;
}

function badLink(target: Layer, sourceId: string, message: string): never {
  throw new RiloomError("INVALID_INPUT", "“" + target.name + "”" + message, {
    objectId: target.id,
    sourceId,
    chain: [target.id, sourceId],
    changes: [],
  });
}

// Use an explicit stack: independent of the depth of a valid mask chain.
// Visiting the accumulated background first also keeps the working set of
// unrelated siblings constant. A value lives up to its last consumer.
function schedule(root: Expression): CompositePlan {
  const stack: Expression[] = [],
    active = new Map<Expression, number>();
  const order: Expression[] = [],
    uses = new Map<Expression, number>();
  function push(expr: Expression) {
    const at = active.get(expr);
    if (at !== undefined) {
      const path = stack
        .slice(at)
        .filter((x) => x.op !== "over")
        .map((x) => x.node);
      path.push(expr.node);
      const chain = path.filter((n, i) => !i || n.id !== path[i - 1]!.id);
      if (chain.length === 1) chain.push(expr.node);
      throw new RiloomError(
        "INVALID_INPUT",
        "遮罩与分组形成循环：" + chain.map((n) => n.name).join(" → "),
        { objectId: expr.node.id, chain: chain.map((n) => n.id), changes: [] },
      );
    }
    active.set(expr, stack.length);
    stack.push(expr);
  }
  push(root);
  while (stack.length) {
    const x = stack[stack.length - 1]!;
    if (x.b && !uses.has(x.b)) push(x.b);
    else if (x.a && !uses.has(x.a)) push(x.a);
    else {
      for (const dep of [x.a, x.b]) if (dep) uses.set(dep, uses.get(dep)! + 1);
      active.delete(x);
      stack.pop();
      uses.set(x, 0);
      order.push(x);
    }
  }
  const free: number[] = [],
    live = new Map<Expression, number>();
  let slots = 0;
  function consume(v: Expression | undefined) {
    if (!v) return -1;
    const index = live.get(v)!;
    const count = uses.get(v)! - 1;
    uses.set(v, count);
    if (count === 0) {
      free.push(index);
      live.delete(v);
    }
    return index;
  }
  const steps = order.map((x, i) => {
    const { a, b, ...op } = x;
    // Reserve the destination before releasing either input: WebGL must
    // never sample its active color attachment.
    const out = i === order.length - 1 ? -1 : (free.pop() ?? slots++);
    live.set(x, out);
    return { ...op, out, a: consume(a), b: consume(b) };
  });
  return { steps, slots };
}

export function compositionPlan(
  drawings: readonly DrawItem[],
  groups: readonly LayerGroup[] = [],
  // Disabled edges are validated too. Toggling never revives a broken graph.
  validateAll = false,
  previewTarget?: CoverageTarget,
  only?: ReadonlySet<string>,
): CompositePlan | undefined {
  const nodes: Layer[] = [...groups, ...drawings];
  if (
    !only &&
    !nodes.some(
      (n) =>
        n.clipBaseId ||
        (validateAll ? n.objectMask : enabledInputs(n.objectMask).length),
    )
  )
    return;
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const local = new Map<string, Expression>(),
    gates = new Map<string, Expression>();
  const children = new Map<string | undefined, Layer[]>();
  const clips = new Map<string, Layer[]>();
  for (const node of orderedDrawItems(nodes)) {
    local.set(node.id, { op: "empty", node });
    if (node.clipBaseId) {
      const base = byId.get(node.clipBaseId);
      if (!base)
        badLink(node, node.clipBaseId, "缺少剪贴基底，请解除剪贴或重新选择。");
      if (base.id === node.id || base.clipBaseId)
        badLink(node, base.id, "的剪贴基底不能是自身或其他被剪贴的对象。");
      if (base.parentId !== node.parentId)
        badLink(
          node,
          base.id,
          "与剪贴基底不在同一分组，请一起移动或先解除剪贴。",
        );
      const list = clips.get(base.id) ?? [];
      list.push(node);
      clips.set(base.id, list);
    } else {
      const siblings = children.get(node.parentId) ?? [];
      siblings.push(node);
      children.set(node.parentId, siblings);
    }
    if (
      (validateAll ? node.objectMask?.inputs : enabledInputs(node.objectMask))
        ?.length
    )
      gates.set(node.id, { op: "empty", node });
  }
  function shown(node: Layer, focused: boolean): Expression | undefined {
    if (!validateAll && (!node.visible || !node.opacity)) return;
    if (!focused || !only) return local.get(node.id)!;
    if ("assetId" in node)
      return only.has(node.id) ? local.get(node.id) : undefined;
    const a = stack(node.id, true);
    if (a) return { op: "gate", node, a, b: gates.get(node.id) };
  }
  function stack(parent?: string, focused = false): Expression | undefined {
    let below: Expression | undefined;
    for (const node of children.get(parent) ?? []) {
      if (!validateAll && (!node.visible || !node.opacity)) continue;
      let part = shown(node, focused);
      let colors: Expression | undefined;
      for (const member of clips.get(node.id) ?? []) {
        const top = shown(member, focused);
        if (top)
          colors = colors
            ? { op: "over", node: member, a: top, b: colors }
            : top;
      }
      // Accumulate clipped colors on transparency first. Source-atop keeps
      // the isolated base alpha, including at an antialiased silhouette.
      // A focused view can omit the base color without losing its coverage.
      if (colors)
        part = part
          ? { op: "atop", node, a: colors, b: part }
          : { op: "clip", node, a: colors, b: local.get(node.id) };
      if (!part) continue;
      below = below ? { op: "over", node, a: part, b: below } : part;
    }
    return below;
  }
  function clipped(node: Layer, value: Expression): Expression {
    return node.clipBaseId
      ? { op: "clip", node, a: value, b: local.get(node.clipBaseId) }
      : value;
  }
  const global = new Map<string, Expression>();
  function sample(node: Layer, input: MaskInput) {
    const source = byId.get(input.sourceId);
    if (!source)
      badLink(node, input.sourceId, "缺少遮罩源，请移除此引用或重新选择来源。");
    let value = clipped(source, local.get(source.id)!);
    if (input.alphaScope !== "global") return value;
    const existing = global.get(source.id);
    if (existing) return existing;
    // Inherit just the gates of the ancestors. Their child composite also
    // includes siblings and would create spurious cross-group cycles.
    const seen = new Set<string>();
    let parent = source.parentId;
    while (parent) {
      const group = byId.get(parent);
      if (!group || "assetId" in group || seen.has(parent))
        badLink(node, parent, "的遮罩源分组无效");
      seen.add(parent);
      if (!validateAll && (!group.visible || !group.opacity)) {
        value = { op: "empty", node: source };
        break;
      }
      value = clipped(group, {
        op: "gate",
        node: group,
        a: value,
        b: gates.get(parent),
      });
      parent = group.parentId;
    }
    global.set(source.id, value);
    return value;
  }
  for (const node of nodes) {
    const gate = gates.get(node.id);
    if (gate) {
      const mask = node.objectMask!,
        seen = new Set<string>();
      let value: Expression | undefined;
      for (const input of validateAll ? mask.inputs : enabledInputs(mask)) {
        if (seen.has(input.sourceId))
          badLink(node, input.sourceId, "重复引用了同一个遮罩源");
        seen.add(input.sourceId);
        value = {
          op: "mask",
          node,
          a: sample(node, input),
          b: value,
          union: mask.combineMode === "union",
          invert: input.invert === true,
        };
      }
      Object.assign(gate, value);
    }
    if (!validateAll && (!node.visible || !node.opacity)) continue;
    const content: Expression | undefined =
      "assetId" in node ? { op: "paint", node } : stack(node.id);
    const own = local.get(node.id)!;
    if (gate || !("assetId" in node))
      Object.assign(own, { op: "gate", node, a: content, b: gate });
    else Object.assign(own, content);
  }
  let preview: Expression | undefined;
  if (typeof previewTarget === "object") {
    const node = byId.get(previewTarget.clipId);
    if (node?.clipBaseId)
      preview = { op: "mask", node, a: local.get(node.clipBaseId) };
  } else if (previewTarget) preview = gates.get(previewTarget);
  const root = preview ?? stack(undefined, !!only);
  if (!root && !validateAll) return { steps: [], slots: 0 };
  if (!root) throw new RiloomError("INVALID_INPUT", "请检查遮罩与分组的父级");
  return schedule(root);
}

// A local group needs all of its children. For global scope only the gates
// on its ancestors matter. Taking their other children would incorrectly
// make unrelated edits invalidate a paint or opening draft.
export function maskScope(
  model: { drawItems?: readonly DrawItem[]; groups?: readonly LayerGroup[] },
  ids: Iterable<string>,
) {
  const nodes = new Map<string, Layer>();
  const children = new Map<string, string[]>();
  for (const n of [...(model.drawItems ?? []), ...(model.groups ?? [])]) {
    nodes.set(n.id, n);
    if (n.parentId) {
      const row = children.get(n.parentId) ?? [];
      row.push(n.id);
      children.set(n.parentId, row);
    }
  }
  const pending: string[] = [],
    gates = new Set<string>(),
    local = new Set<string>(),
    inherited = new Set<string>(),
    inheritedParents = new Map<string, string>();
  function gate(id: string) {
    if (gates.has(id)) return;
    gates.add(id);
    pending.push(id);
  }
  function ancestors(id: string, global: boolean) {
    let parent = nodes.get(id)?.parentId;
    const seen = new Set<string>();
    while (parent && !seen.has(parent)) {
      seen.add(parent);
      gate(parent);
      if (global) {
        inherited.add(parent);
        inheritedParents.set(id, parent);
      }
      id = parent;
      parent = nodes.get(id)?.parentId;
    }
  }
  function include(root: string) {
    const stack = [root];
    while (stack.length) {
      const id = stack.pop()!;
      if (local.has(id)) continue;
      local.add(id);
      gate(id);
      for (const child of children.get(id) ?? []) stack.push(child);
    }
  }
  for (const id of ids) {
    gate(id);
    ancestors(id, false);
  }
  for (let i = 0; i < pending.length; i++) {
    const n = nodes.get(pending[i]!)!;
    if (n?.clipBaseId) include(n.clipBaseId);
    for (const link of enabledInputs(n?.objectMask)) {
      include(link.sourceId);
      if (link.alphaScope === "global") ancestors(link.sourceId, true);
    }
  }
  return { nodes, local, inherited, inheritedParents, gates };
}
