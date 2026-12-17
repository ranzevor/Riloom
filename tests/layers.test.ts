import { expect, it } from "vitest";
import {
  validateRequest,
  type ProjectModel,
  type LayerEdit,
  type ObjectMask,
  type Asset,
} from "../packages/contracts/dist/index.js";
import {
  applyChanges,
  compositionPlan,
  layerTree,
} from "../packages/core/dist/index.js";
import {
  sampleComposite,
  hitTest,
  evaluateScene,
  sampleObjectMask,
} from "../packages/evaluation/dist/index.js";
import {
  prepareLayers,
  compareChanges,
  paintSourceChanges,
  openingSourceChanges,
} from "../packages/authoring/dist/index.js";
import {
  candidateCompareRequest,
  candidateReprepareRequest,
} from "../packages/sdk/dist/index.js";

function fixture() {
  const ref = {
    hash: { algorithm: "sha256" as const, digest: "1".repeat(64) },
    bytes: 8,
  };
  const sources = new Map<string, { asset: Asset; data: Uint8Array }>();
  const model: ProjectModel = {
    formatVersion: "1.1.0",
    projectId: "fish",
    canvas: { width: 2, height: 1 },
    name: "双鳍",
    parameters: [],
    assets: [],
    drawItems: [],
  };
  // T is in front of a neutral backing layer. Both sources come after T
  // and are inside a hidden group. Their local coverage must still be used.
  for (const [i, id] of ["back", "T", "S", "P"].entries()) {
    const asset: Asset = {
      id,
      name: id,
      width: 2,
      height: 1,
      bitDepth: 8,
      source: ref,
      pixels: ref,
      colorSpace: "srgb",
      colorSource: "assumed-srgb",
    };
    model.assets!.push(asset);
    const data = new Uint8Array([
      255,
      0,
      0,
      255,
      255,
      0,
      0,
      id === "P" ? 0 : 255,
    ]);
    if (id === "back") data.set([0, 0, 255, 255, 0, 0, 255, 255]);
    sources.set(id, { asset, data });
    model.drawItems!.push({
      id,
      assetId: id,
      name: id,
      x: 0,
      y: 0,
      opacity: 1,
      visible: true,
      drawOrder: i,
      orderToken: id,
    });
  }
  return { model, sources };
}

const link = (id: string, ...ids: string[]): LayerEdit => ({
  op: "setObjectMask",
  id,
  mask: {
    combineMode: "intersect",
    inputs: ids.map((sourceId) => ({ sourceId })),
  },
});
const group: LayerEdit = {
  op: "createGroup",
  id: "pair",
  name: "参考层",
  members: ["S", "P"],
};
function edit(model: ProjectModel, ...steps: LayerEdit[]) {
  return prepareLayers(model, steps).model;
}
const change = (id: string, mask: ObjectMask): LayerEdit => ({
  op: "setObjectMask",
  id,
  mask,
});

it("T01/T08 samples a later source after its own mask, and keeps local and inherited coverage separate", () => {
  const { model, sources } = fixture();
  const before = structuredClone(model);
  const setup = prepareLayers(model, [
    group,
    { op: "setLayer", id: "pair", visible: false },
    link("T", "S"),
    link("S", "P"),
  ]);
  const { model: chain, inverse } = applyChanges(model, setup.changes);
  expect(model).toEqual(before);
  expect(chain.formatVersion).toBe("1.8.0");
  const sample = (x: number) =>
    sampleComposite(chain.drawItems!, sources, x, 0.5, chain.groups);
  expect(sample(0.5)[0]).toBeCloseTo(1);
  expect(sample(1.5)[2]).toBeCloseTo(1);
  expect(hitTest(chain.drawItems!, sources, 0.5, 0.5, chain.groups)).toBe("T");
  expect(hitTest(chain.drawItems!, sources, 1.5, 0.5, chain.groups)).toBe(
    "back",
  );
  const inverted = edit(
    chain,
    change("T", {
      combineMode: "union",
      inputs: [{ sourceId: "S", invert: true }],
    }),
  );
  const waiting = new Map(sources);
  waiting.delete("P");
  expect(hitTest(inverted.drawItems!, waiting, 1.5, 0.5, inverted.groups)).toBe(
    "back",
  );
  expect(hitTest(inverted.drawItems!, sources, 1.5, 0.5, inverted.groups)).toBe(
    "T",
  );
  const needed = compositionPlan(chain.drawItems!, chain.groups)!;
  expect(
    needed.steps.filter((s) => s.op === "paint").map((s) => s.node.id),
  ).toContain("P");
  const globalOnly = edit(
    chain,
    change("T", {
      combineMode: "union",
      inputs: [{ sourceId: "S", alphaScope: "global" }],
    }),
  );
  expect(
    compositionPlan(globalOnly.drawItems!, globalOnly.groups)!.steps.some(
      (s) => s.op === "paint" && s.node.id === "P",
    ),
  ).toBe(false);
  const coverage = (m: ProjectModel) =>
    sampleObjectMask(
      evaluateScene(m),
      m.groups!,
      sources,
      new Map(),
      0.5,
      0.5,
      "T",
    );
  const global = change("T", {
    combineMode: "union",
    inputs: [{ sourceId: "S", alphaScope: "global" }],
  });
  expect(coverage(edit(chain, global))).toBe(0);
  const dim = edit(chain, {
    op: "setLayer",
    id: "pair",
    visible: true,
    opacity: 0.5,
  });
  expect(coverage(dim)).toBe(1);
  expect(coverage(edit(dim, global))).toBe(0.5);
  expect(coverage(edit(dim, { op: "setLayer", id: "S", visible: false }))).toBe(
    0,
  );
  const both = edit(
    dim,
    { op: "setLayer", id: "S", opacity: 0.5 },
    { op: "setLayer", id: "P", opacity: 0.5 },
    { op: "setObjectMask", id: "S", mask: null },
  );
  expect(coverage(edit(both, link("T", "P", "S")))).toBe(0.25);
  expect(
    coverage(
      edit(
        both,
        change("T", {
          combineMode: "union",
          inputs: [{ sourceId: "S" }, { sourceId: "P" }],
        }),
      ),
    ),
  ).toBe(0.75);
  // Isolate first, then apply group opacity once.
  expect(coverage(edit(both, link("T", "pair")))).toBe(0.375);
  expect(
    coverage(
      edit(
        both,
        change("T", {
          combineMode: "intersect",
          inputs: [{ sourceId: "pair", invert: true }],
        }),
      ),
    ),
  ).toBe(0.625);
  expect(applyChanges(chain, inverse).model).toEqual(before);
});

it("organizes mixed siblings, keeps valid child-to-group links and diagnoses global cycles before publication", () => {
  const { model } = fixture();
  const nested = edit(
    model,
    group,
    { op: "createGroup", id: "outer", name: "翼", members: ["pair", "T"] },
    { op: "createGroup", id: "empty", name: "空组", parentId: "outer" },
    link("pair", "P"),
  );
  expect(nested.groups).toHaveLength(3);
  expect(() =>
    edit(
      nested,
      change("pair", {
        combineMode: "union",
        inputs: [{ sourceId: "P", alphaScope: "global" }],
      }),
    ),
  ).toThrow(/循环/);
  expect(() => edit(nested, link("P", "outer"))).toThrow(/循环/);
  expect(() => edit(nested, link("T", "T"))).toThrow(/循环/);
  expect(() => edit(nested, link("T", "gone"))).toThrow(/缺少遮罩源/);
  for (const [id, parentId, chain] of [
    ["outer", "pair", ["pair", "outer", "pair"]],
    ["pair", "pair", ["pair", "pair"]],
  ] as const) {
    expect(() => edit(nested, { op: "move", ids: [id], parentId })).toThrow(
      expect.objectContaining({
        message: expect.stringMatching(/循环/),
        details: expect.objectContaining({ chain, changes: [] }),
      }),
    );
  }
  const moved = edit(
    nested,
    { op: "move", ids: ["S", "P"], parentId: "empty" },
    { op: "ungroup", id: "pair" },
  );
  expect(
    moved.drawItems!.filter((n) => n.parentId === "empty").map((n) => n.id),
  ).toEqual(["S", "P"]);
  const flat = edit(
    moved,
    { op: "ungroup", id: "empty" },
    { op: "ungroup", id: "outer" },
  );
  expect(layerTree(flat.drawItems!, flat.groups).map((n) => n.id)).toEqual([
    "back",
    "T",
    "S",
    "P",
  ]);
  expect(flat.groups).toHaveLength(0);
});

it("S2 combines independent source fields, keeps deletion conflicts explicit and traces only relevant upstream pixels", () => {
  const { model } = fixture();
  const base = edit(model, group, link("S", "P"), link("T", "S"));
  const manual = edit(
    base,
    change("T", {
      combineMode: "intersect",
      inputs: [{ sourceId: "S", invert: true }],
    }),
  );
  const proposed = prepareLayers(base, [
    change("T", {
      combineMode: "union",
      inputs: [{ sourceId: "S", alphaScope: "global" }],
    }),
  ]);
  const merged = compareChanges(base, manual, proposed.changes).resolve().model;
  expect(merged.drawItems!.find((d) => d.id === "T")!.objectMask).toEqual({
    combineMode: "union",
    inputs: [{ sourceId: "S", alphaScope: "global", invert: true }],
  });
  const removed = edit(base, { op: "setObjectMask", id: "T", mask: null });
  const conflict = compareChanges(base, removed, proposed.changes);
  expect(() => conflict.resolve()).toThrow(/选择/);
  expect(
    removed.drawItems!.find((d) => d.id === "T")!.objectMask,
  ).toBeUndefined();
  const dim: LayerEdit = { op: "setLayer", id: "pair", opacity: 0.4 };
  expect(paintSourceChanges(base, edit(base, dim), "T")).toEqual([]);
  expect(paintSourceChanges(merged, edit(merged, dim), "T")).toContain(
    "对象遮罩和来源",
  );
  const changed = edit(base, { op: "setLayer", id: "P", visible: false });
  expect(paintSourceChanges(base, changed, "T")).toContain("对象遮罩和来源");
  expect(
    openingSourceChanges(base, changed, { fabricId: "T", bodyId: "back" }),
  ).toContain("衣料对象遮罩和来源");
});

it("tracks inherited group membership per source when a sibling is local", () => {
  const { model } = fixture();
  const base = edit(
    model,
    group,
    { op: "setLayer", id: "pair", opacity: 0.5 },
    change("T", {
      combineMode: "intersect",
      inputs: [{ sourceId: "S" }, { sourceId: "P", alphaScope: "global" }],
    }),
  );
  const moved = (id: string) =>
    edit(base, { op: "move", ids: [id], parentId: null });
  const recipe = { fabricId: "T", bodyId: "back" };
  expect(paintSourceChanges(base, moved("S"), "T")).toEqual([]);
  expect(openingSourceChanges(base, moved("S"), recipe)).toEqual([]);
  expect(paintSourceChanges(base, moved("P"), "T")).toContain("对象遮罩和来源");
  expect(openingSourceChanges(base, moved("P"), recipe)).toContain(
    "衣料对象遮罩和来源",
  );
  const byGroup = edit(base, link("T", "pair"));
  const removed = edit(byGroup, { op: "move", ids: ["S"], parentId: null });
  expect(paintSourceChanges(byGroup, removed, "T")).toContain("对象遮罩和来源");
});

it("requires a choice when the same new mask source has different neighbours", () => {
  const { model } = fixture();
  const base = edit(model, link("T", "S"));
  const current = edit(base, link("T", "S", "P"));
  const proposal = prepareLayers(base, [link("T", "P", "S")]);
  const review = compareChanges(base, current, proposal.changes);
  expect(() => review.resolve()).toThrow(/选择/);
  const field = review.differences.find((d) => d.status === "conflict")!;
  expect(field.field).toBe("objectMask.inputs");
  for (const choice of ["current", "candidate"] as const) {
    const { kind, objectId } = field;
    const result = compareChanges(base, current, proposal.changes, [
      { kind, objectId, field: field.field, choice },
    ]).resolve();
    expect(result.model).toEqual(
      choice === "current" ? current : proposal.model,
    );
  }
  const independent = prepareLayers(base, [link("T", "back", "S")]);
  const merged = compareChanges(base, current, independent.changes).resolve()
    .model;
  expect(
    merged
      .drawItems!.find((d) => d.id === "T")!
      .objectMask!.inputs.map((v) => v.sourceId),
  ).toEqual(["back", "S", "P"]);
});

it("accepts all source decisions when a batch has many conflicts per drawing", () => {
  const { model } = fixture();
  const layer = (id: string) => ({
    ...model.drawItems![0]!,
    id,
    orderToken: id,
  });
  const sources = Array.from({ length: 81 }, (_, i) => layer("s" + i));
  const targets = Array.from({ length: 80 }, (_, i) => layer("t" + i));
  const ids = sources.map((s) => s.id);
  const base = edit(
    { ...model, drawItems: [...sources, ...targets] },
    ...targets.map((t) => link(t.id, ...ids)),
  );
  const current = edit(base, ...targets.map((t) => link(t.id, ids.at(-1)!)));
  const proposed = prepareLayers(
    base,
    targets.map((t) =>
      change(t.id, {
        combineMode: "intersect",
        inputs: ids.map((sourceId, i) =>
          i < 80 ? { sourceId, invert: true } : { sourceId },
        ),
      }),
    ),
  );
  const choices = compareChanges(base, current, proposed.changes)
    .differences.filter((d) => d.status === "conflict")
    .map(({ kind, objectId, field }) => ({
      kind,
      objectId,
      field,
      choice: "candidate" as const,
    }));
  expect(choices).toHaveLength(6400);
  const input = {
    projectId: model.projectId,
    requestId: "decision",
    draftId: "draft",
    expectedRevision: 1,
    expectedDraftVersion: 1,
    expectedStorageGeneration: "gen",
    expectedStateHash: model.assets![0]!.source.hash,
    choices,
  };
  validateRequest(candidateCompareRequest(input));
  validateRequest(candidateReprepareRequest({ ...input, editorId: "maker" }));
  const merged = compareChanges(
    base,
    current,
    proposed.changes,
    choices,
  ).resolve();
  expect(merged.changes).toHaveLength(targets.length);
  expect(merged.model).toEqual(proposed.model);
});

it("moves a drawing above the maximum order without rewriting distant siblings", () => {
  const { model } = fixture();
  const items = Array.from({ length: 300 }, (_, i) => ({
    ...model.drawItems![0]!,
    id: "d" + i,
    orderToken: "d" + i,
    drawOrder: i === 299 ? 2147483647 : i,
  }));
  const base = { ...model, drawItems: items };
  const { changes, model: moved } = prepareLayers(base, [
    { op: "move", ids: ["d0"], parentId: null },
  ]);
  expect(changes).toHaveLength(2);
  expect(
    layerTree(moved.drawItems!)
      .slice(-3)
      .map((n) => n.id),
  ).toEqual(["d298", "d299", "d0"]);
  const { inverse } = applyChanges(base, changes);
  expect(applyChanges(moved, inverse).model).toEqual(base);
});

it("keeps a wide scene bounded and permits complete acyclic source chains", () => {
  const { model, sources } = fixture();
  const first = model.drawItems![0]!;
  const items = Array.from({ length: 500 }, (_, i) => ({
    ...first,
    id: "p" + i,
    orderToken: "p" + i,
    drawOrder: i,
    ...(i
      ? {
          objectMask: {
            combineMode: "union" as const,
            inputs: [{ sourceId: "p" + (i - 1) }],
          },
        }
      : {}),
  }));
  const graph = compositionPlan(items)!;
  expect(graph.slots).toBeLessThan(10);
  expect(hitTest(items, sources, 0.5, 0.5)).toBe("p499");
});

it("keeps clipped groups anchored through animated order, picking, source sampling and hierarchy edits", () => {
  const { model, sources } = fixture();
  const clip = (id: string, baseId: string | null): LayerEdit => ({
    op: "setClipping",
    id,
    baseId,
  });
  const setup = prepareLayers(model, [
    group,
    clip("pair", "T"),
    { op: "setLayer", id: "T", opacity: 0.5 },
    { op: "setLayer", id: "pair", opacity: 0.5 },
    { op: "setLayer", id: "back", visible: false },
  ]);
  const linked = setup.model;
  expect(linked.formatVersion).toBe("1.9.0");
  const scene = evaluateScene(linked);
  const pick = (x: number) =>
    hitTest(scene.items, sources, x, 0.5, linked.groups);
  expect(pick(0.5)).toBe("P");
  expect(pick(1.5)).toBe("S");
  expect(
    sampleComposite(scene.items, sources, 0.5, 0.5, linked.groups)[3],
  ).toBe(0.5);
  const moved = scene.items.map((n) =>
    n.id === "T" ? { ...n, x: 1, drawOrder: 99, opacity: 0.3 } : n,
  );
  expect(hitTest(moved, sources, 0.5, 0.5, linked.groups)).toBeNull();
  expect(hitTest(moved, sources, 1.5, 0.5, linked.groups)).toBe("S");
  expect(
    sampleObjectMask(
      { ...scene, items: moved },
      linked.groups!,
      sources,
      new Map(),
      1.5,
      0.5,
      "pair",
      "clip",
    ),
  ).toBe(0.3);
  const sampled = edit(linked, link("back", "pair"));
  expect(
    sampleObjectMask(
      evaluateScene(sampled),
      sampled.groups!,
      sources,
      new Map(),
      0.5,
      0.5,
      "back",
    ),
  ).toBe(0.25);
  expect(() => edit(linked, link("T", "pair"))).toThrow(/循环/);
  expect(() => edit(linked, clip("back", "pair"))).toThrow(/剪贴基底/);
  expect(() => edit(linked, clip("T", "T"))).toThrow(/自身/);
  expect(() => edit(linked, clip("P", "T"))).toThrow(/同一分组/);
  expect(() => edit(linked, clip("T", "missing"))).toThrow(/缺少剪贴基底/);
  const grouped = edit(linked, {
    op: "createGroup",
    id: "frame",
    name: "画框",
    members: ["T", "pair"],
  });
  expect(grouped.groups!.find((n) => n.id === "pair")).toMatchObject({
    clipBaseId: "T",
    parentId: "frame",
  });
  const detached = edit(grouped, clip("pair", null), {
    op: "move",
    ids: ["pair"],
    parentId: null,
  });
  expect(
    detached.groups!.find((n) => n.id === "pair")!.clipBaseId,
  ).toBeUndefined();
  const inverse = applyChanges(model, setup.changes).inverse;
  expect(applyChanges(linked, inverse).model).toEqual(model);
});

it("S2 keeps manual transforms and requires an explicit choice on competing clipping assignments", () => {
  const { model } = fixture();
  const clip = (baseId: string | null): LayerEdit => ({
    op: "setClipping",
    id: "P",
    baseId,
  });
  const base = edit(model, clip("S"));
  const candidate = prepareLayers(base, [clip("T")]);
  const manual = edit(base, { op: "setLayer", id: "P", x: 1.25 });
  const combined = compareChanges(base, manual, candidate.changes).resolve()
    .model;
  expect(combined.drawItems!.find((d) => d.id === "P")).toMatchObject({
    x: 1.25,
    clipBaseId: "T",
  });
  const conflict = compareChanges(
    base,
    edit(base, clip("back")),
    candidate.changes,
  );
  expect(() => conflict.resolve()).toThrow(/选择/);
  expect(
    paintSourceChanges(
      base,
      edit(base, { op: "setLayer", id: "S", opacity: 0.4 }),
      "P",
    ),
  ).toContain("对象遮罩和来源");
  expect(
    paintSourceChanges(
      base,
      edit(base, { op: "setLayer", id: "back", x: 2 }),
      "P",
    ),
  ).toEqual([]);
});
