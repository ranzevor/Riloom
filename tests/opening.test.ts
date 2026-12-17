import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterEach, expect, it } from "vitest";
import {
  deformation,
  geometryMath,
  type BackupInfo,
  type BlobRef,
  type Candidate,
  type Draft,
  type DrawItem,
  type Keyform,
  type OpeningRecipe,
} from "../packages/contracts/dist/index.js";
import { identity } from "../packages/core/dist/index.js";
import { evaluateScene } from "../packages/evaluation/dist/index.js";
import { gridMesh, prepareGeometry } from "../packages/authoring/dist/index.js";
import { encodeRgbaPng, decodePaintPng } from "../packages/image/dist/index.js";
import {
  artworkImportRequest,
  geometryPrepareRequest,
  openingPrepareRequest,
  openingApplyRequest,
  openingReviewRequest,
} from "../packages/sdk/dist/index.js";
import { fixture, parameter, request, success } from "./helpers.js";

let workspace: ReturnType<typeof fixture> | undefined;
afterEach(() => {
  workspace?.dispose();
  workspace = undefined;
});

const frame = { width: 4, height: 2 };
const rect = (x: number, y: number) => [
  { x, y },
  { x: x + 1, y },
  { x: x + 1, y: y + 1 },
  { x, y: y + 1 },
];
const cut: OpeningRecipe["cut"] = {
  axis: "y",
  front: "positive",
  points: [
    { x: 2, y: 0 },
    { x: 2, y: 2 },
  ],
};
function setup(psd = false, foldColors: boolean | "detail" = false) {
  const f = (workspace = fixture()),
    { projectId } = f.create();
  const state = () => f.project(projectId);
  const scope = () => ({
    projectId,
    requestId: randomUUID(),
    expectedStorageGeneration: state().storageGeneration,
  });
  const run = (name: string, args: Record<string, unknown>) =>
    success(f.execute(request("riloom." + name, args, scope()))).result;
  const read = (blob: BlobRef) =>
    Buffer.from(run("asset.read", { blob }).data as string, "base64");
  function add(name: string, source: Uint8Array) {
    const imported = success(
      f.execute(
        artworkImportRequest({
          ...scope(),
          format: psd ? "psd" : "png",
          name,
          source,
          expectedDraftVersion: 0,
        }),
      ),
    ).result;
    success(
      f.execute(
        f.applyRequest(
          projectId,
          imported.draft as Draft,
          imported.candidate as Candidate,
        ),
      ),
    );
  }
  const raw = Buffer.from(Array.from({ length: 64 }, (_, i) => i + 1));
  raw.writeUInt16LE(1, 6);
  raw.writeUInt16LE(0, 14);
  if (psd)
    add(
      "双层窗",
      readFileSync(new URL("./fixtures/masked-window.psd", import.meta.url)),
    );
  else {
    add(
      "中间绘画",
      encodeRgbaPng(frame, 8, Buffer.alloc(32, Buffer.from([0, 0, 255, 255]))),
    );
    const stripe = Uint8Array.from([
      255, 0, 0, 255, 255, 0, 0, 255, 0, 0, 255, 255, 0, 0, 255, 255,
    ]);
    const cloth = Uint8Array.from([...stripe, ...stripe]);
    if (foldColors === "detail") {
      cloth.fill(0, 4, 12);
      cloth.fill(0, 16);
    }
    add(
      "完整衣料",
      foldColors
        ? encodeRgbaPng(frame, 8, cloth)
        : encodeRgbaPng(frame, 16, raw),
    );
  }
  const [body, fabric] = state().model.drawItems as [DrawItem, DrawItem];
  const recipe: OpeningRecipe = {
    bodyId: body.id,
    fabricId: fabric.id,
    backOrder: body.drawOrder - 1,
    frontOrder: body.drawOrder + 2,
    cut,
  };
  const source = () => ({
    sourceRevision: state().revision,
    sourceStateHash: state().stateHash,
    editorId: "studio",
  });
  const prepare = (r: OpeningRecipe = recipe) =>
    openingPrepareRequest({ ...scope(), ...source(), recipe: r });
  const target = (d: Draft) => ({
    ...scope(),
    draftId: d.draftId,
    candidateId: d.opening!.candidateId,
    expectedDraftVersion: d.draftVersion,
  });
  const apply = (d: Draft) =>
    f.execute(
      openingApplyRequest({
        ...target(d),
        expectedRevision: d.baseRevision,
        expectedStateHash: d.baseStateHash,
      }),
    );
  const get = (d: Draft) => run("project.getDraft", { draftId: d.draftId });
  const history = (dir: "undo" | "redo") => {
    const s = state();
    success(
      f.execute(
        request(
          "riloom.project." + dir,
          { undoGroupId: dir === "undo" ? s.undoGroupId : s.redoGroupId },
          {
            ...scope(),
            expectedRevision: s.revision,
            expectedStateHash: s.stateHash,
            expectedHistoryVersion: s.historyVersion,
          },
        ),
      ),
    );
  };
  return {
    f,
    projectId,
    state,
    scope,
    source,
    run,
    read,
    raw,
    body,
    fabric,
    recipe,
    prepare,
    target,
    apply,
    get,
    history,
  };
}

it("splits a shared RGBA16 drawing, restores an independently reviewed draft, and sends real derived pixels to the next tool", () => {
  const {
    f,
    projectId,
    recipe,
    fabric,
    body,
    prepare,
    read,
    raw,
    state,
    target,
    get,
    apply,
    history,
    source,
    run,
    scope,
  } = setup();
  const shared = {
    ...fabric,
    id: "shared",
    orderToken: "shared",
    visible: false,
  };
  f.apply(projectId, [{ type: "addDrawItem", after: shared }]);
  const original = state(),
    asset = original.model.assets!.find((a) => a.id === fabric.assetId)!;
  const frontProtection = [rect(0, 0)],
    backProtection = [rect(3, 1)];
  expect(
    f.execute(
      prepare({ ...recipe, frontProtection, backProtection: frontProtection }),
    ),
  ).toMatchObject({
    error: {
      code: "INVALID_INPUT",
      details: { objectId: fabric.id, x: 0, y: 0 },
    },
    result: { changes: [] },
  });
  const input = prepare({ ...recipe, frontProtection, backProtection });
  const ready = success(f.execute(input));
  expect(f.execute(input)).toEqual(ready);
  expect(ready.artifactRefs).toHaveLength(2);
  const draft = ready.result.draft as Draft,
    record = draft.opening!;
  expect(record).toMatchObject({
    visualReview: "unreviewed",
    protectedFront: 1,
    protectedBack: 1,
    backPixels: 3,
    frontPixels: 4,
    bodyId: body.id,
  });
  expect(f.save(projectId, draft.changes).status).toBe("failed");
  const reviewed = success(
    f.execute(
      openingReviewRequest({ ...target(draft), visualReview: "accepted" }),
    ),
  ).result.draft as Draft;
  f.reopen();
  expect(get(reviewed).draft).toEqual(reviewed);
  expect(state().revision).toBe(original.revision);
  expect(apply(draft).status).toBe("failed");
  success(apply(reviewed));
  const { model } = state();
  expect(model.formatVersion).toBe("1.7.0");
  expect(model.drawItems).toContainEqual(shared);
  expect(model.drawItems).toContainEqual(body);
  expect(read(asset.pixels)).toEqual(raw);
  const part = (id: string) =>
    model.assets!.find(
      (a) => a.id === model.drawItems!.find((d) => d.id === id)!.assetId,
    )!;
  const back = part(record.backId),
    front = part(record.frontId);
  for (const [side, a] of [
    ["front", front],
    ["back", back],
  ] as const) {
    expect(a.opening).toMatchObject({
      side,
      sourceFile: asset.source,
      sourcePixels: asset.pixels,
      sourceAssetId: asset.id,
    });
    const bytes = read(a.pixels);
    expect(Buffer.from(decodePaintPng(read(a.source)).pixels)).toEqual(bytes);
    for (let n = 0; n < 8; n++) {
      const isFront = [0, 2, 3, 6].includes(n);
      expect(bytes.subarray(n * 8, n * 8 + 8)).toEqual(
        isFront === (side === "front")
          ? raw.subarray(n * 8, n * 8 + 8)
          : Buffer.alloc(8),
      );
    }
  }
  history("undo");
  expect(state().model).toEqual(original.model);
  const s = state(),
    workspaceId = f.store.workspaceId;
  const backup = success(
    f.execute(
      request(
        "riloom.project.backup",
        {
          projectId,
          expectedRevision: s.revision,
          expectedStateHash: s.stateHash,
          expectedStorageGeneration: s.storageGeneration,
        },
        { workspaceId },
      ),
    ),
  ).result.backup as BackupInfo;
  success(
    f.execute(
      request(
        "riloom.project.restore",
        {
          backupId: backup.backupId,
          directory: "restored.riloom",
          expectedProject: {
            revision: s.revision,
            stateHash: s.stateHash,
            storageGeneration: s.storageGeneration,
          },
        },
        { workspaceId },
      ),
    ),
  );
  f.reopen();
  history("redo");
  expect(state().model).toEqual(model);
  const restored = state();
  const grid = success(
    f.execute(
      geometryPrepareRequest({
        ...scope(),
        editorId: "mesh",
        draftId: randomUUID(),
        baseRevision: restored.revision,
        baseStateHash: restored.stateHash,
        expectedDraftVersion: 0,
        edits: [
          {
            op: "grid",
            meshId: "next",
            drawItemId: record.backId,
            columns: 2,
            rows: 2,
          },
        ],
      }),
    ),
  ).result;
  success(
    f.execute({
      ...f.applyRequest(
        projectId,
        grid.draft as Draft,
        grid.candidate as Candidate,
      ),
      ...scope(),
    }),
  );
  expect(state().model.formatVersion).toBe("1.7.0");
  const paint = run("authoring.paint.prepare", {
    ...source(),
    drawItemId: record.backId,
    selection: { editable: [rect(0, 1)], protected: [] },
  }).draft as Draft;
  expect(paint.paintPreparation).toMatchObject({
    sourceAssetId: back.id,
    sourcePixels: back.pixels,
    output: { format: "rgba16le" },
  });
  expect(
    Buffer.from(
      decodePaintPng(read(paint.paintPreparation!.editImageRef)).pixels,
    ),
  ).toEqual(read(back.pixels));
});

function keyed(
  id: string,
  target: Keyform["target"],
  coordinates: number[],
  values: number[][],
): Keyform {
  return {
    id,
    algorithm: deformation,
    mode: "grid-linear",
    axes: ["bend"],
    coordinates: [coordinates],
    values,
    target,
    outside: "clamp-axis",
  };
}

it("finds the isolated crossing at 1, repairs against the original body and keeps both surfaces bound through the full pose", () => {
  const { f, projectId, recipe, prepare, body, fabric, state, apply } =
    setup(true);
  const bodyMesh = gridMesh(state().model, body.id, "body");
  bodyMesh.keyforms = [
    keyed("order", "drawOrder", [0, 1, 2, 18], [[0], [3], [0], [0]]),
  ];
  const cloth = gridMesh(state().model, fabric.id, "cloth");
  cloth.pinned = [0];
  cloth.uv = cloth.uv.map(([u, v]) => [1 - u, v]);
  cloth.keyforms = [
    keyed("cloth-order", "drawOrder", [0, 18], [[1], [1.25]]),
    keyed(
      "seam",
      "vertices",
      [0, 18],
      [Array(8).fill(0), [0, 0, 1, 0, 0, 1, 1, 1]],
    ),
  ];
  cloth.parent = "collar";
  bodyMesh.parent = "root";
  f.apply(projectId, [{ type: "addParameter", after: parameter("bend") }]);
  f.apply(
    projectId,
    prepareGeometry(state().model, [
      {
        op: "replaceController",
        controller: {
          id: "root",
          name: "躯干",
          mode: "rotate",
          algorithm: deformation,
          kernel: geometryMath,
          pivot: [20, 20],
          angle: 0,
          translation: [0, 0],
          binding: identity(),
          keyforms: [keyed("turn", "angle", [0, 18], [[0], [10]])],
        },
      },
      {
        op: "replaceController",
        controller: {
          id: "collar",
          name: "衣口",
          mode: "rotate",
          algorithm: deformation,
          kernel: geometryMath,
          parent: "root",
          pivot: [20, 20],
          angle: 0,
          translation: [0, 0],
          binding: identity(),
          keyforms: [],
        },
      },
      { op: "replaceMesh", mesh: cloth },
      { op: "replaceMesh", mesh: bodyMesh },
    ]).changes,
  );
  const range = { poses: [{ bend: 0 }, { bend: 18 }], steps: 2 };
  const input = {
    ...recipe,
    cut: {
      ...cut,
      points: [
        { x: 20, y: 32 },
        { x: 24, y: 16 },
        { x: 22, y: 0 },
      ],
    },
    sampling: range,
  };
  const initial = state();
  const failed = f.execute(prepare(input));
  expect(failed).toMatchObject({
    status: "failed",
    error: {
      code: "INVALID_INPUT",
      details: {
        complete: false,
        objectId: fabric.id,
        bodyId: body.id,
        pose: { bend: 1 },
        sequence: [0, 2, 1],
        changes: [],
      },
    },
    result: { changes: [] },
  });
  expect(state().model).toEqual(initial.model);
  const fixed = { ...input, frontOrder: 4 };
  expect(
    f.execute(prepare({ ...fixed, sampling: { ...range, maxSamples: 3 } })),
  ).toMatchObject({
    error: {
      code: "RESOURCE_LIMIT",
      details: { complete: false, uncovered: expect.arrayContaining([1]) },
    },
    result: { changes: [] },
  });
  const draft = success(f.execute(prepare(fixed))).result.draft as Draft;
  const { check, backId } = draft.opening!;
  expect(check.samples.map((s) => s.pose.bend)).toEqual([
    0, 0.5, 1, 1.5, 2, 9, 10, 18,
  ]);
  expect(check.samples.at(-1)?.orders).toEqual([-0.75, 0, 4.25]);
  expect(check.samples.every((s) => s.sequence.join() === "0,1,2")).toBe(true);
  success(apply(draft));
  f.reopen();
  const { model } = state();
  expect(model.groups).toEqual(initial.model.groups);
  expect(model.controllers).toEqual(initial.model.controllers);
  expect(model.drawItems).toContainEqual(body);
  expect(model.drawItems!.find((d) => d.id === backId)).toMatchObject({
    mask: fabric.mask,
    parentId: fabric.parentId,
  });
  const rear = model.meshes!.find((m) => m.drawItemId === backId)!;
  expect(rear).toMatchObject({
    parent: cloth.parent,
    uv: cloth.uv,
    binding: cloth.binding,
    pinned: cloth.pinned,
    triangles: cloth.triangles,
  });
  const pose = evaluateScene(model, { bend: 18 });
  expect(pose.meshes.get(backId)?.vertices).toEqual(
    evaluateScene(initial.model, { bend: 18 }).meshes.get(fabric.id)!.vertices,
  );
  const adaptive = success(
    f.execute(
      prepare({
        ...fixed,
        fabricId: backId,
        cut: {
          ...cut,
          points: [
            { x: 10, y: 0 },
            { x: 10, y: 32 },
          ],
        },
        backOrder: -2,
        frontOrder: 5,
        sampling: {
          ...range,
          landmarks: [
            { kind: "defect", at: 0.23 },
            { kind: "extremum", at: 0.41 },
            { kind: "step", at: 0.7 },
          ],
          tolerance: 0.01,
        },
      }),
    ),
  ).result.draft as Draft;
  const checked = adaptive.opening!.check;
  expect(checked.maxError).toBeLessThanOrEqual(0.01);
  expect(checked.samples.map((s) => s.at)).toEqual(
    expect.arrayContaining([
      0.23,
      0.41,
      0.7 - Number.EPSILON / 2,
      0.7,
      0.7 + Number.EPSILON / 2,
    ]),
  );
  const revise = {
    ...input,
    repair: { draftId: draft.draftId, backId },
    cut: {
      ...cut,
      points: [
        { x: 10, y: 0 },
        { x: 10, y: 32 },
      ],
    },
    sampling: { poses: [{ bend: 0 }] },
  };
  expect(f.execute(prepare(revise))).toMatchObject({
    error: { details: { replay: true, pose: { bend: 1 }, bodyId: body.id } },
    result: { changes: [] },
  });
  const adjusted = success(f.execute(prepare({ ...revise, frontOrder: 5 })))
    .result.draft as Draft;
  expect(adjusted.opening).toMatchObject({
    backId,
    frontId: fabric.id,
    visualReview: "unreviewed",
    check: { replayedPoses: 8 },
  });
  expect(adjusted.changes.some((c) => c.type === "addDrawItem")).toBe(false);
  success(apply(adjusted));
  const updated = state().model;
  expect(updated.meshes!.find((m) => m.drawItemId === backId)).toEqual(rear);
  expect(updated.drawItems!.map((d) => d.id)).toEqual(
    model.drawItems!.map((d) => d.id),
  );
  expect(updated.assets!.at(-1)!.opening!.sourceAssetId).toBe(fabric.assetId);
  expect(adjusted.opening!.frontPixels).toBeGreaterThan(
    draft.opening!.frontPixels,
  );
});

it("keeps stale work comparable, reuses only unchanged dependencies and isolates abandoned drafts", () => {
  const { f, projectId, prepare, body, get, source, scope, apply, state } =
    setup();
  const original = success(f.execute(prepare())).result.draft as Draft;
  f.apply(projectId, [{ type: "addParameter", after: parameter("unrelated") }]);
  expect(apply(original).error?.code).toBe("REVISION_CONFLICT");
  const reuse = () =>
    openingPrepareRequest({
      ...scope(),
      ...source(),
      reuse: { draftId: original.draftId, draftVersion: original.draftVersion },
    });
  const fresh = success(f.execute(reuse())).result.draft as Draft;
  expect(fresh.draftId).not.toBe(original.draftId);
  expect(fresh.opening!.recipe).toEqual(original.opening!.recipe);
  expect(fresh.opening!.visualReview).toBe("unreviewed");
  expect(get(original).sourceChanges).toEqual([]);
  f.apply(projectId, [
    { type: "updateDrawItem", before: body, after: { ...body, x: body.x + 1 } },
  ]);
  expect(get(fresh).sourceChanges).toEqual(["中间绘画、位置和遮罩"]);
  expect(f.execute(reuse())).toMatchObject({
    error: { code: "REVISION_CONFLICT" },
    result: { changes: [] },
  });
  success(
    f.execute(
      request(
        "riloom.project.discardDraft",
        { draftId: original.draftId },
        { ...scope(), expectedDraftVersion: 1 },
      ),
    ),
  );
  expect(get(original).draft).toMatchObject({ draftStatus: "discarded" });
  expect(get(fresh).draft).toEqual(fresh);
  const repaired = success(f.execute(prepare())).result.draft as Draft;
  success(apply(repaired));
  expect(state().model.drawItems).toContainEqual({ ...body, x: body.x + 1 });
});

it("checks a joint trajectory where two increasing orders cross between their keys and midpoint", () => {
  const { f, projectId, body, fabric, recipe, state, prepare } = setup();
  for (const id of ["turn", "lift"])
    f.apply(projectId, [
      { type: "addParameter", after: { ...parameter(id), min: 0, max: 1 } },
    ]);
  const neck = gridMesh(state().model, body.id, "neck"),
    collar = gridMesh(state().model, fabric.id, "collar");
  // On the diagonal the body is .9 + 5t - 2t², the front is 1 + 4t.
  // Checking the endpoint orders and their midpoint would miss the peak gap at 1/4.
  neck.keyforms = [
    {
      id: "motion",
      algorithm: deformation,
      target: "drawOrder",
      mode: "grid-linear",
      outside: "reject",
      axes: ["turn", "lift"],
      coordinates: [
        [0, 1],
        [0, 1],
      ],
      values: [[0.9], [3.4], [3.4], [3.9]],
    },
  ];
  collar.keyforms = [
    {
      id: "overlap",
      algorithm: deformation,
      target: "drawOrder",
      mode: "grid-linear",
      outside: "reject",
      axes: ["turn"],
      coordinates: [[0, 1]],
      values: [[1], [5]],
    },
  ];
  f.apply(
    projectId,
    prepareGeometry(state().model, [
      { op: "replaceMesh", mesh: neck },
      { op: "replaceMesh", mesh: collar },
    ]).changes,
  );
  const path = {
    ...recipe,
    frontOrder: 1,
    sampling: {
      poses: [
        { turn: 0, lift: 0 },
        { turn: 1, lift: 1 },
      ],
    },
  };
  const failed = f.execute(prepare(path));
  expect(failed).toMatchObject({
    error: {
      code: "INVALID_INPUT",
      details: { bodyId: body.id, sequence: [0, 2, 1] },
    },
    result: { changes: [] },
  });
  expect(failed.error!.details.at).toBeCloseTo(0.25, 10);
  const fixed = success(f.execute(prepare({ ...path, frontOrder: 2 }))).result
    .draft as Draft;
  expect(
    fixed.opening!.check.samples.some((s) => Math.abs(s.at - 0.25) < 1e-12),
  ).toBe(true);
});

it("visits both sides of a nearest-key step after mapping the time onto the actual pose", () => {
  const { f, projectId, state, body, fabric, recipe, prepare } = setup();
  f.apply(projectId, [
    {
      type: "addParameter",
      after: { ...parameter("bend"), min: 10, max: 14, default: 10, value: 10 },
    },
  ]);
  const neck = gridMesh(state().model, body.id, "neck");
  neck.keyforms = [
    {
      id: "jump",
      algorithm: deformation,
      mode: "simplex-linear",
      target: "drawOrder",
      outside: "nearest-key",
      axes: ["bend"],
      points: [10, 11, 13, 14].map((x, i) => ({
        id: "k" + i,
        at: [x],
        value: [i < 2 ? 0 : 3.1],
      })),
      simplices: [
        { id: "left", keys: ["k0", "k1"] },
        { id: "right", keys: ["k2", "k3"] },
      ],
    },
  ];
  const collar = gridMesh(state().model, fabric.id, "collar");
  collar.keyforms = [keyed("slope", "drawOrder", [10, 14], [[1], [5]])];
  f.apply(
    projectId,
    prepareGeometry(state().model, [
      { op: "replaceMesh", mesh: neck },
      { op: "replaceMesh", mesh: collar },
    ]).changes,
  );
  const path = {
    ...recipe,
    backOrder: -10,
    frontOrder: 1,
    sampling: { poses: [{ bend: 10 }, { bend: 14 }] },
  };
  const failure = f.execute(prepare(path));
  expect(failure).toMatchObject({
    error: { code: "INVALID_INPUT", details: { sequence: [0, 2, 1] } },
    result: { changes: [] },
  });
  const x = (failure.error!.details.pose as { bend: number }).bend;
  expect(x).toBeGreaterThan(12);
  expect(x).toBeLessThan(12.1);
  const fixed = success(f.execute(prepare({ ...path, frontOrder: 2 }))).result
    .draft as Draft;
  const samples = fixed.opening!.check.samples;
  expect(samples.some((s) => s.pose.bend! < 12 && s.pose.bend! > 11.9)).toBe(
    true,
  );
  expect(samples.some((s) => s.pose.bend! > 12 && s.pose.bend! < 12.1)).toBe(
    true,
  );
});

it("does not erase a key with a coincident binary64 timestamp, and accepts simultaneous axes", () => {
  const { f, projectId, state, body, recipe, prepare } = setup();
  f.apply(
    projectId,
    ["bend", "turn"].map((id) => ({
      type: "addParameter" as const,
      after: parameter(id),
    })),
  );
  const mesh = gridMesh(state().model, body.id, "body");
  mesh.keyforms = [
    keyed("order", "drawOrder", [-1, 0, 1e-17, 1], [[0], [5], [0], [0]]),
  ];
  f.apply(
    projectId,
    prepareGeometry(state().model, [{ op: "replaceMesh", mesh }]).changes,
  );
  const path = {
    ...recipe,
    frontOrder: 4,
    sampling: {
      poses: [
        { bend: -1, turn: 0 },
        { bend: 1, turn: 2 },
      ],
      landmarks: [{ at: 0.5, kind: "defect" as const }],
    },
  };
  expect(f.execute(prepare(path))).toMatchObject({
    error: {
      code: "RESOURCE_LIMIT",
      details: {
        complete: false,
        parameter: "bend",
        at: 0.5,
        uncovered: [0.5],
      },
    },
    result: { changes: [] },
  });
  const changed = {
    ...mesh,
    keyforms: [
      keyed("order", "drawOrder", [-1, 0, 0.1, 1], [[0], [5], [0], [0]]),
      {
        ...keyed("fade", "opacity", [0, 1, 2], [[1], [0.7], [1]]),
        axes: ["turn"],
      },
    ],
  };
  f.apply(
    projectId,
    prepareGeometry(state().model, [{ op: "replaceMesh", mesh: changed }])
      .changes,
  );
  expect(f.execute(prepare(path))).toMatchObject({
    error: { code: "INVALID_INPUT", details: { pose: { bend: 0, turn: 1 } } },
  });
  const fixed = success(f.execute(prepare({ ...path, frontOrder: 6 }))).result
    .draft as Draft;
  expect(fixed.opening!.check.samples.find((s) => s.at === 0.5)?.pose).toEqual({
    bend: 0,
    turn: 1,
  });
});

it("re-expands old ranges with new keys on every recut, even when the new path is static", () => {
  const { f, projectId, state, body, recipe, prepare, apply } = setup();
  f.apply(projectId, [{ type: "addParameter", after: parameter("bend") }]);
  const mesh = gridMesh(state().model, body.id, "body");
  mesh.keyforms = [keyed("move", "drawOrder", [0, 18], [[0], [0]])];
  f.apply(
    projectId,
    prepareGeometry(state().model, [{ op: "replaceMesh", mesh }]).changes,
  );
  const first = success(
    f.execute(
      prepare({
        ...recipe,
        frontOrder: 4,
        sampling: { poses: [{ bend: 0 }, { bend: 18 }] },
      }),
    ),
  ).result.draft as Draft;
  success(apply(first));
  const adjust = (draft: Draft, frontOrder: number) =>
    prepare({
      ...recipe,
      frontOrder,
      repair: { draftId: draft.draftId, backId: draft.opening!.backId },
      sampling: { poses: [{ bend: 0 }] },
    });
  const addCrossing = (n: number) =>
    f.apply(
      projectId,
      prepareGeometry(state().model, [
        {
          op: "setKeyform",
          id: "body",
          target: "drawOrder",
          keyform: keyed(
            "move",
            "drawOrder",
            [0, n, n + 1, 18],
            [[0], [5], [0], [0]],
          ),
        },
      ]).changes,
    );
  addCrossing(1);
  expect(f.execute(adjust(first, 4))).toMatchObject({
    error: { details: { replay: true, pose: { bend: 1 } } },
    result: { changes: [] },
  });
  const second = success(f.execute(adjust(first, 6))).result.draft as Draft;
  expect(second.opening!.check.samples.map((s) => s.pose.bend)).toEqual(
    expect.arrayContaining([0, 0.5, 1, 1.5, 2, 9, 10, 18]),
  );
  success(apply(second));
  f.reopen();
  addCrossing(5);
  expect(f.execute(adjust(second, 4))).toMatchObject({
    error: { details: { replay: true, pose: { bend: 5 } } },
    result: { changes: [] },
  });
  const third = success(f.execute(adjust(second, 6))).result.draft as Draft;
  expect(third.opening!.check.ranges).toHaveLength(2);
  success(apply(third));
  const {
    revision: expectedRevision,
    stateHash: expectedStateHash,
    storageGeneration: expectedStorageGeneration,
  } = state();
  success(
    f.execute(
      request(
        "riloom.project.backup",
        {
          projectId,
          expectedRevision,
          expectedStateHash,
          expectedStorageGeneration,
        },
        { workspaceId: f.store.workspaceId },
      ),
    ),
  );
});

it.each([1, 0.5, 0.125])(
  "preserves the visible color of a protected fold at scale %s",
  (scale) => {
    const { f, projectId, state, fabric, recipe, prepare, apply } = setup(
      false,
      scale === 1 ? true : "detail",
    );
    f.apply(projectId, [{ type: "addParameter", after: parameter("bend") }]);
    const mesh = gridMesh(state().model, fabric.id, "cloth", 3, 2);
    mesh.binding = [scale, 0, 0, scale, 0, 0];
    mesh.keyforms = [
      keyed(
        "fold",
        "vertices",
        [0, 1],
        [Array(12).fill(0), [0, 0, 0, 0, -4, 0, 0, 0, 0, 0, -4, 0]],
      ),
    ];
    f.apply(
      projectId,
      prepareGeometry(state().model, [{ op: "replaceMesh", mesh }]).changes,
    );
    const original = state();
    const path = {
      ...recipe,
      cut: { ...cut, front: "negative" as const },
      backProtection: [rect(3, 0)],
      sampling: { poses: [{ bend: 0 }, { bend: 1 }] },
    };
    const failure = f.execute(prepare(path));
    expect(failure).toMatchObject({
      error: {
        code: "INVALID_INPUT",
        details: { objectId: fabric.id, pose: { bend: 1 }, complete: false },
      },
      result: { changes: [] },
    });
    expect(failure.error!.details.before).toEqual([0, 0, expect.closeTo(1), 1]);
    expect(failure.error!.details.after).toEqual([expect.closeTo(1), 0, 0, 1]);
    expect(state().model).toEqual(original.model);
    success(
      f.execute(prepare({ ...path, sampling: { poses: [{ bend: 0 }] } })),
    );
    const safe = success(
      f.execute(
        prepare({
          ...path,
          cut,
          backProtection: [],
          frontProtection: [rect(3, 0)],
        }),
      ),
    ).result.draft as Draft;
    success(apply(safe));
  },
);

it("checks the second application of an object mask even when a fold preserves face order", () => {
  const { f, projectId, state, fabric, body, recipe, prepare } = setup(
    false,
    true,
  );
  const mask = {
    combineMode: "intersect" as const,
    inputs: [{ sourceId: body.id }],
  };
  f.apply(projectId, [
    { type: "setFormat", before: state().model.formatVersion, after: "1.8.0" },
    { type: "addParameter", after: parameter("bend") },
    {
      type: "updateDrawItem",
      before: fabric,
      after: { ...fabric, objectMask: mask },
    },
  ]);
  const mesh = gridMesh(state().model, fabric.id, "cloth", 3, 2);
  mesh.keyforms = [
    keyed(
      "fold",
      "vertices",
      [0, 1],
      [Array(12).fill(0), [0, 0, 0, 0, -4, 0, 0, 0, 0, 0, -4, 0]],
    ),
  ];
  f.apply(
    projectId,
    prepareGeometry(state().model, [{ op: "replaceMesh", mesh }]).changes,
  );
  const folded = { ...recipe, sampling: { poses: [{ bend: 1 }] } };
  const setOpacity = (opacity: number) =>
    f.apply(projectId, [
      {
        type: "updateDrawItem",
        before: state().model.drawItems!.find((d) => d.id === body.id)!,
        after: { ...body, opacity },
      },
    ]);
  success(f.execute(prepare(folded)));
  setOpacity(0.5);
  const original = state();
  const failure = f.execute(prepare(folded));
  expect(failure).toMatchObject({
    error: {
      code: "INVALID_INPUT",
      details: {
        objectId: fabric.id,
        complete: false,
        pose: { bend: 1 },
        before: [0, 0, expect.closeTo(1), 0.5],
        after: [expect.closeTo(0.6125, 3), 0, expect.closeTo(0.836, 3), 0.75],
      },
    },
    result: { changes: [] },
  });
  expect(state().model).toEqual(original.model);
  setOpacity(0);
  success(f.execute(prepare(folded)));
});

it("reports explicit path dependencies, avoids clamping requested poses and lists missing adaptive probes once", () => {
  const { f, projectId, recipe, prepare, scope, source, get } = setup();
  const p = { ...parameter("extra"), min: 0, max: 1 };
  f.apply(projectId, [{ type: "addParameter", after: p }]);
  const path = {
    ...recipe,
    sampling: { poses: [{ extra: 0 }, { extra: 0.8 }], tolerance: 0.1 },
  };
  expect(
    f.execute(
      prepare({ ...path, sampling: { ...path.sampling, maxSamples: 3 } }),
    ),
  ).toMatchObject({
    error: {
      code: "RESOURCE_LIMIT",
      details: { complete: false, uncovered: [0.75, 1], requiredAtLeast: 5 },
    },
    result: { changes: [] },
  });
  const draft = success(f.execute(prepare(path))).result.draft as Draft;
  const reuse = () =>
    openingPrepareRequest({
      ...scope(),
      ...source(),
      reuse: { draftId: draft.draftId, draftVersion: draft.draftVersion },
    });
  const narrow = { ...p, max: 0.5 };
  f.apply(projectId, [{ type: "updateParameter", before: p, after: narrow }]);
  expect(get(draft).sourceChanges).toEqual(["检查轨迹参数"]);
  expect(f.execute(reuse()).error?.code).toBe("REVISION_CONFLICT");
  expect(f.execute(prepare(path))).toMatchObject({
    error: { details: { parameter: "extra", value: 0.8 } },
    result: { changes: [] },
  });
  f.apply(projectId, [{ type: "removeParameter", before: narrow }]);
  expect(get(draft).sourceChanges).toEqual(["检查轨迹参数"]);
  expect(f.execute(reuse()).error?.code).toBe("REVISION_CONFLICT");
  success(f.execute(prepare(recipe)));
});

it("merges identical sparse intersections on later segments without rejecting the automatic path", () => {
  const { f, state, projectId, body, recipe, prepare } = setup();
  f.apply(projectId, [
    { type: "addParameter", after: { ...parameter("bend"), min: 0, max: 3 } },
  ]);
  const neck = gridMesh(state().model, body.id, "neck");
  neck.keyforms = [
    {
      id: "order",
      algorithm: deformation,
      target: "drawOrder",
      mode: "simplex-linear",
      outside: "nearest-key",
      axes: ["bend"],
      points: [
        { id: "a", at: [0], value: [0] },
        { id: "b", at: [2], value: [0.1] },
      ],
      simplices: [{ id: "segment", keys: ["a", "b"] }],
    },
  ];
  f.apply(
    projectId,
    prepareGeometry(state().model, [{ op: "replaceMesh", mesh: neck }]).changes,
  );
  for (const input of [
    recipe,
    { ...recipe, sampling: { poses: [{ bend: 0 }, { bend: 0 }, { bend: 3 }] } },
  ]) {
    const checked = (success(f.execute(prepare(input))).result.draft as Draft)
      .opening!.check;
    expect(checked.samples.find((s) => s.at === 5 / 3)?.pose.bend).toBe(2);
  }
});
it("keeps an old path parameter in the dependencies of a static repair draft", () => {
  const { f, projectId, recipe, prepare, scope, source, get, apply } = setup();
  const original = { ...parameter("extra"), min: 0, max: 1 };
  f.apply(projectId, [{ type: "addParameter", after: original }]);
  const first = success(
    f.execute(prepare({ ...recipe, sampling: { poses: [{ extra: 0.8 }] } })),
  ).result.draft as Draft;
  success(apply(first));
  const recut = success(
    f.execute(
      prepare({
        ...recipe,
        repair: { draftId: first.draftId, backId: first.opening!.backId },
        sampling: { poses: [{}] },
      }),
    ),
  ).result.draft as Draft;
  const reuse = () =>
    openingPrepareRequest({
      ...scope(),
      ...source(),
      reuse: { draftId: recut.draftId, draftVersion: recut.draftVersion },
    });
  f.apply(projectId, [{ type: "addParameter", after: parameter("other") }]);
  success(f.execute(reuse()));
  const smaller = { ...original, max: 0.5 };
  f.apply(projectId, [
    { type: "updateParameter", before: original, after: smaller },
  ]);
  expect(get(recut).sourceChanges).toEqual(["原分层轨迹参数"]);
  expect(f.execute(reuse()).error?.code).toBe("REVISION_CONFLICT");
  f.apply(projectId, [{ type: "removeParameter", before: smaller }]);
  expect(get(recut).sourceChanges).toEqual(["原分层轨迹参数"]);
  expect(f.execute(reuse())).toMatchObject({
    error: {
      code: "REVISION_CONFLICT",
      details: { sourceChanges: ["原分层轨迹参数"] },
    },
    result: { changes: [] },
  });
});

it("shares an exact decimal midpoint with its nearest-key transition on forward and reverse paths", () => {
  const { f, projectId, state, body, recipe, prepare } = setup();
  f.apply(projectId, [
    { type: "addParameter", after: { ...parameter("bend"), min: 0, max: 1 } },
  ]);
  const neck = gridMesh(state().model, body.id, "neck");
  neck.keyforms = [
    {
      id: "order",
      algorithm: deformation,
      target: "drawOrder",
      mode: "simplex-linear",
      outside: "nearest-key",
      axes: ["bend"],
      points: [0, 0.1, 0.2, 1].map((x, i) => ({
        id: "p" + i,
        at: [x],
        value: [i < 2 ? 0 : 0.1],
      })),
      simplices: [
        { id: "first", keys: ["p0", "p1"] },
        { id: "last", keys: ["p2", "p3"] },
      ],
    },
  ];
  f.apply(
    projectId,
    prepareGeometry(state().model, [{ op: "replaceMesh", mesh: neck }]).changes,
  );
  for (const input of [
    recipe,
    { ...recipe, sampling: { poses: [{ bend: 0 }, { bend: 1 }, { bend: 0 }] } },
  ]) {
    const check = (success(f.execute(prepare(input))).result.draft as Draft)
      .opening!.check;
    expect(
      check.samples.some(
        (s) => s.pose.bend! > 0.1 && s.pose.bend! < 0.15 && s.orders[1] === 0,
      ),
    ).toBe(true);
    expect(
      check.samples.some(
        (s) => s.pose.bend! > 0.15 && s.pose.bend! < 0.2 && s.orders[1] === 0.1,
      ),
    ).toBe(true);
  }
});

it("keeps both opening surfaces connected to the same external mask and rechecks that source", () => {
  const {
    f,
    state,
    projectId,
    body,
    fabric,
    prepare,
    apply,
    get,
    history,
    source,
    scope,
  } = setup();
  const stencil = {
    ...body,
    id: "stencil",
    name: "窗格",
    orderToken: "stencil",
    drawOrder: 7,
  };
  const mask = {
    combineMode: "intersect" as const,
    inputs: [{ sourceId: stencil.id }],
  };
  f.apply(projectId, [
    { type: "setFormat", before: state().model.formatVersion, after: "1.8.0" },
    { type: "addDrawItem", after: stencil },
    {
      type: "updateDrawItem",
      before: fabric,
      after: { ...fabric, objectMask: mask },
    },
  ]);
  f.apply(
    projectId,
    prepareGeometry(state().model, [
      {
        op: "grid",
        meshId: "cloth",
        drawItemId: fabric.id,
        columns: 2,
        rows: 2,
      },
    ]).changes,
  );
  const draft = success(f.execute(prepare())).result.draft as Draft;
  f.apply(projectId, [
    {
      type: "updateDrawItem",
      before: stencil,
      after: { ...stencil, opacity: 0.5 },
    },
  ]);
  expect(get(draft).sourceChanges).toContain("衣料对象遮罩和来源");
  expect(
    f.execute(
      openingPrepareRequest({
        ...scope(),
        ...source(),
        reuse: { draftId: draft.draftId, draftVersion: draft.draftVersion },
      }),
    ),
  ).toMatchObject({
    error: { code: "REVISION_CONFLICT" },
    result: { changes: [] },
  });
  const before = state();
  const next = success(f.execute(prepare())).result.draft as Draft;
  success(apply(next));
  f.reopen();
  const after = state();
  expect(after.model.formatVersion).toBe("1.8.0");
  for (const id of [fabric.id, next.opening!.backId]) {
    expect(after.model.drawItems!.find((d) => d.id === id)!.objectMask).toEqual(
      mask,
    );
  }
  history("undo");
  expect(state().model).toEqual(before.model);
});
