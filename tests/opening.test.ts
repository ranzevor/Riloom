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
function setup(psd = false) {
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
    add("完整衣料", encodeRgbaPng(frame, 16, raw));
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
