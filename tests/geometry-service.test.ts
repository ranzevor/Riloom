import { afterEach, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import {
  deformation,
  geometryMath,
  type Candidate,
  type Draft,
  type DrawItem,
  type GeometryEdit,
  type Pose,
  type ProjectModel,
  type Rotate,
  type Warp,
} from "../packages/contracts/dist/index.js";
import { identity, applyChanges } from "../packages/core/dist/index.js";
import {
  prepareGeometry,
  paintSourceChanges,
} from "../packages/authoring/dist/index.js";
import {
  evaluatePose,
  controlHandles,
  geometryContext,
} from "../packages/evaluation/dist/index.js";
import {
  artworkImportRequest,
  geometryPrepareRequest,
  poseRequest,
} from "../packages/sdk/dist/index.js";
import { fixture, request, success, parameter } from "./helpers.js";
import { colorPng } from "./color-fixtures.js";

let workspace: ReturnType<typeof fixture> | undefined;
afterEach(() => {
  workspace?.dispose();
  workspace = undefined;
});
const parent: Rotate = {
  id: "parent",
  name: "脊柱",
  algorithm: deformation,
  kernel: geometryMath,
  binding: identity(),
  keyforms: [],
  mode: "rotate",
  pivot: [0, 0],
  translation: [20, -5],
  angle: 90,
};
const warp: Warp = {
  id: "warp",
  name: "翼笼",
  algorithm: deformation,
  kernel: geometryMath,
  binding: identity(),
  keyforms: [],
  mode: "warp",
  origin: [500, 500],
  size: [24, 24],
  columns: 2,
  rows: 2,
  nodes: [
    [0, 0],
    [0, 0],
    [0, 0],
    [0, 0],
  ],
};
function setup() {
  const f = (workspace = fixture()),
    { projectId } = f.create();
  f.apply(projectId, [{ type: "addParameter", after: parameter("bend") }]);
  const scope = {
    projectId,
    expectedStorageGeneration: f.project(projectId).storageGeneration,
  };
  const png = colorPng([255, 0, 0, 1, 0, 0, 255, 255], []);
  const imported = success(
    f.execute(
      artworkImportRequest({
        ...scope,
        format: "png",
        source: png,
        name: "双翼",
        requestId: randomUUID(),
        expectedDraftVersion: 0,
      }),
    ),
  ).result;
  const drawing = imported.drawing as DrawItem;
  success(
    f.execute(
      f.applyRequest(
        projectId,
        imported.draft as Draft,
        imported.candidate as Candidate,
      ),
    ),
  );
  const state = f.project(projectId);
  const grid: GeometryEdit = {
    op: "grid",
    meshId: "mesh",
    drawItemId: drawing.id,
    columns: 2,
    rows: 2,
  };
  const draftId = randomUUID();
  const args = {
    ...scope,
    baseRevision: state.revision,
    baseStateHash: state.stateHash,
    draftId,
    editorId: "artisan",
  };
  function prepare(edits: GeometryEdit[], version = 0) {
    return geometryPrepareRequest({
      ...args,
      edits,
      expectedDraftVersion: version,
      requestId: randomUUID(),
    });
  }
  function inspect(version: number, pose: Pose = {}) {
    return f.execute(
      poseRequest({
        projectId,
        requestId: randomUUID(),
        draftId,
        draftVersion: version,
        pose,
      }),
    ).result.geometry;
  }
  return { f, projectId, prepare, inspect, drawing, state, grid };
}
it("refuses invalid geometry without publishing an incomplete draft, resumes it and detects stale apply", () => {
  const { f, projectId, prepare, inspect, state, grid } = setup();
  const first = success(f.execute(prepare([grid]))).result;
  const draft = first.draft as Draft;
  const mesh = applyChanges(state.model, draft.changes).model.meshes![0]!;
  const invalid: GeometryEdit[] = [
    { op: "replaceMesh", mesh: { ...mesh, uv: mesh.uv.slice(0, 3) } },
    { op: "replaceMesh", mesh: { ...mesh, triangles: [[0, 1, 4]] } },
    { op: "replaceMesh", mesh: { ...mesh, binding: [1, 1, 1, 1, 0, 0] } },
    { op: "reparent", id: mesh.id, parent: "missing" },
    {
      op: "remesh",
      meshId: mesh.id,
      sources: mesh.vertices.map((_, vertex) => ({ vertex })),
      triangles: [[0, 1, 3]],
    },
    {
      op: "setKeyform",
      id: "mesh",
      target: "opacity",
      keyform: {
        id: "fade",
        algorithm: deformation,
        target: "opacity",
        mode: "grid-linear",
        axes: ["bend"],
        coordinates: [[-20, 20]],
        outside: "reject",
        values: [[0]],
      },
    },
  ];
  for (const edit of invalid) {
    const input = prepare([edit], 1);
    const failure = f.execute(input);
    expect(failure).toMatchObject({
      status: "failed",
      error: { code: "INVALID_INPUT", details: { changes: [] } },
      result: { changes: [] },
    });
    expect(f.execute(input)).toEqual(failure);
    expect(inspect(1)).toEqual(first.preview);
  }
  const amended = success(
    f.execute(
      prepare(
        [
          { op: "replaceController", controller: parent },
          { op: "reparent", id: "mesh", parent: parent.id },
        ],
        1,
      ),
    ),
  ).result;
  expect(amended.draft).toMatchObject({ draftVersion: 2 });
  expect(() => inspect(1)).toThrow();
  expect(
    f.execute(f.applyRequest(projectId, draft, first.candidate as Candidate)),
  ).toMatchObject({ status: "failed", error: { code: "REVISION_CONFLICT" } });
  expect(f.project(projectId).model).toEqual(state.model);
  f.apply(projectId, [{ type: "addParameter", after: parameter("foreign") }]);
  const conflict = f.execute(
    f.applyRequest(
      projectId,
      amended.draft as Draft,
      amended.candidate as Candidate,
    ),
  );
  expect(conflict.error?.code).toBe("REVISION_CONFLICT");
  expect(inspect(2)).toEqual(amended.preview);
  expect(f.project(projectId).model.meshes).toBeUndefined();
});
it("revalidates sampled provenance on raw draft writes and after backup restore, retaining texture bytes", () => {
  const { f, projectId, state, grid, drawing, prepare, inspect } = setup();
  const input = prepare([
    grid,
    {
      op: "remesh",
      meshId: "mesh",
      sources: [0, 1, 2, 3].map((vertex) => ({ vertex })),
      triangles: [
        [0, 1, 2],
        [1, 3, 2],
      ],
      preservationMode: "sampled",
      sampling: { poses: [{ bend: -30 }, { bend: 30 }], steps: 3 },
    },
  ]);
  const receipt = success(f.execute(input));
  const draft = receipt.result.draft as Draft,
    candidate = receipt.result.candidate as Candidate;
  const forged = structuredClone(draft.changes);
  const last = forged.at(-1)!;
  if (last.type !== "replaceMesh") throw new Error();
  last.after!.remesh!.errors[0]!.position = 0.001;
  expect(f.save(projectId, forged)).toMatchObject({
    status: "failed",
    error: { code: "INVALID_INPUT" },
  });
  expect(inspect(1)).toEqual(receipt.result.preview);
  success(f.execute(f.applyRequest(projectId, draft, candidate)));
  const committed = f.project(projectId);
  expect(committed.model.assets).toEqual(state.model.assets);
  expect(
    paintSourceChanges(state.model, committed.model, drawing.id),
  ).toContain("网格和控制");
  expect(
    paintSourceChanges(committed.model, state.model, drawing.id),
  ).toContain("网格和控制");
  const backup = success(
    f.execute(
      request(
        "riloom.project.backup",
        {
          projectId,
          expectedRevision: committed.revision,
          expectedStateHash: committed.stateHash,
          expectedStorageGeneration: committed.storageGeneration,
        },
        { workspaceId: f.store.workspaceId },
      ),
    ),
  ).result.backup as { backupId: string };
  f.apply(projectId, [{ type: "addParameter", after: parameter("later") }]);
  const head = f.project(projectId);
  success(
    f.execute(
      request(
        "riloom.project.restore",
        {
          backupId: backup.backupId,
          directory: "restored.riloom",
          expectedProject: {
            storageGeneration: head.storageGeneration,
            revision: head.revision,
            stateHash: head.stateHash,
          },
        },
        { workspaceId: f.store.workspaceId },
      ),
    ),
  );
  f.reopen();
  const restored = f.project(projectId);
  expect(restored.storageGeneration).not.toBe(head.storageGeneration);
  expect(restored.model).toEqual(committed.model);
  expect(evaluatePose(restored.model)).toEqual(receipt.result.preview);
  const asset = restored.model.assets![0]!;
  const data = success(
    f.execute(
      request("riloom.asset.read", { blob: asset.pixels }, { projectId }),
    ),
  ).result.data as string;
  expect([...Buffer.from(data, "base64")]).toEqual([
    255, 0, 0, 1, 0, 0, 255, 255,
  ]);
});
function makeRig() {
  const { state, grid } = setup();
  const model = prepareGeometry(state.model, [
    grid,
    { op: "replaceController", controller: parent },
    { op: "replaceController", controller: warp },
  ]).model;
  return model;
}
function reparent(model: ProjectModel, to: string | null) {
  return prepareGeometry(model, [
    {
      op: "reparent",
      id: "mesh",
      parent: to,
      preserve: { pose: { bend: 13 } },
    },
  ]);
}
it("keeps every world vertex on a pose-preserving rebind, remembers Warp branches and edits a keyed handle locally", () => {
  const model = makeRig();
  const mapped = reparent(model, parent.id);
  const original = evaluatePose(model).meshes[0]!;
  expect(mapped.preview.meshes[0]).toEqual(original);
  expect(mapped.model.meshes![0]!.binding).toEqual([0, -1, 1, 0, 5, 20]);
  const attached = reparent(mapped.model, warp.id);
  expect(attached.preview.meshes[0]).toEqual(original);
  expect(attached.model.meshes![0]!.attachment).toMatchObject({
    pose: { bend: 13 },
    branches: [{ controllerId: "warp" }],
  });
  const result = prepareGeometry(attached.model, [
    {
      op: "setKeyform",
      id: "mesh",
      target: "vertices",
      keyform: {
        id: "flex",
        algorithm: deformation,
        target: "vertices",
        mode: "grid-linear",
        outside: "reject",
        axes: ["bend"],
        coordinates: [[-30, 30]],
        values: [Array(8).fill(0), Array(8).fill(0)],
      },
    },
    {
      op: "moveHandle",
      id: "mesh",
      target: "vertices",
      keyIndex: 1,
      index: 0,
      world: [507, 510],
      pose: { bend: 0 },
    },
    {
      op: "captureKey",
      id: "mesh",
      target: "vertices",
      keyId: "middle",
      pose: { bend: 0 },
    },
  ]);
  expect(
    evaluatePose(result.model, { bend: 42 }).meshes[0]!.vertices[0],
  ).toEqual([507, 510]);
  expect(evaluatePose(result.model, { bend: -30 }).meshes[0]).toEqual(original);
  expect(result.model.meshes![0]!.vertices).toEqual(model.meshes![0]!.vertices);
  expect(result.model.meshes![0]!.attachment).toMatchObject({
    pose: { bend: 30 },
    target: "vertices",
    index: 0,
  });
  const undone = applyChanges(result.model, result.inverse).model;
  expect(undone).toEqual(attached.model);
  expect(reparent(undone, null).preview.meshes[0]).toEqual(original);
});
it("clears descendant attachments in the rebind gesture and restores them on undo", () => {
  const initial = prepareGeometry(makeRig(), [
    { op: "reparent", id: parent.id, parent: warp.id },
    { op: "reparent", id: "mesh", parent: parent.id },
    {
      op: "moveHandle",
      id: "mesh",
      target: "vertices",
      index: 0,
      world: [507, 510],
      pose: { bend: 13 },
    },
  ]).model;
  const mesh = initial.meshes![0]!;
  const attachment = mesh.attachment!;
  expect(attachment.branches[0]?.controllerId).toBe(warp.id);
  const result = prepareGeometry(initial, [
    {
      op: "reparent",
      id: parent.id,
      parent: null,
      preserve: { pose: { bend: 13 } },
    },
    { op: "remove", id: warp.id },
  ]);
  expect(result.model.meshes![0]!.attachment).toBeUndefined();
  expect(result.preview.meshes).toEqual(evaluatePose(initial).meshes);
  expect(applyChanges(result.model, result.inverse).model).toEqual(initial);
  const branch = attachment.branches[0]!;
  for (const invalid of [
    { ...attachment, pose: { missing: 0 } },
    { ...attachment, branches: [{ ...branch, controllerId: parent.id }] },
    { ...attachment, branches: [{ ...branch, column: warp.columns }] },
    { ...attachment, branches: [] },
  ])
    expect(() =>
      prepareGeometry(initial, [
        { op: "replaceMesh", mesh: { ...mesh, attachment: invalid } },
      ]),
    ).toThrow(/附着/);
});
it("rejects a non-affine rebind instead of moving the other vertices and returns a located dependency error", () => {
  const model = makeRig();
  const bent = prepareGeometry(model, [
    {
      op: "replaceController",
      controller: {
        ...warp,
        nodes: [
          [0, 0],
          [0, 0],
          [0, 0],
          [3, 2],
        ],
      },
    },
  ]).model;
  expect(() => reparent(bent, warp.id)).toThrow(/全部顶点/);
  expect(bent.meshes![0]!.parent).toBeUndefined();
  const moved = prepareGeometry(model, [
    { op: "reparent", id: "warp", parent: parent.id },
    {
      op: "moveHandle",
      id: "warp",
      index: 0,
      target: "nodes",
      pose: {},
      world: [-479, 496],
    },
  ]).model;
  const node = controlHandles(geometryContext(moved), "warp")[0]!;
  expect(node).toEqual([-479, 496]);
  expect(() =>
    prepareGeometry(moved, [{ op: "remove", id: parent.id }]),
  ).toThrow(/子对象/);
  expect(() =>
    prepareGeometry(moved, [{ op: "reparent", id: parent.id, parent: "warp" }]),
  ).toThrow(/环/);
});

it("locates the source in the new pose when a shared parameter carries two appendages across the old cage partition", () => {
  const model = makeRig();
  const first = model.meshes![0]!,
    item = model.drawItems![0]!;
  const keys = {
    algorithm: deformation as typeof deformation,
    target: "vertices" as const,
    axes: ["bend"],
    coordinates: [[-30, 30]],
    mode: "grid-linear" as const,
    outside: "reject" as const,
    values: [Array(8).fill(0), [0, 3, 0, 3, 0, 3, 0, 3]],
  };
  const keyed = prepareGeometry(model, [
    {
      op: "setKeyform",
      id: first.id,
      target: "vertices",
      keyform: { ...keys, id: "left" },
    },
  ]).model;
  const attached = prepareGeometry(keyed, [
    {
      op: "reparent",
      id: first.id,
      parent: "warp",
      preserve: { pose: { bend: -30 } },
    },
  ]).model;
  const right = {
    ...first,
    id: "other",
    drawItemId: "other-drawing",
    keyforms: [{ ...keys, id: "right" }],
  };
  const both = applyChanges(attached, [
    {
      type: "addDrawItem",
      after: {
        ...item,
        id: right.drawItemId,
        name: "右翼",
        orderToken: "right",
      },
    },
    { type: "replaceMesh", before: null, after: right },
  ]).model;
  const edited = prepareGeometry(both, [
    {
      op: "reparent",
      id: first.id,
      parent: parent.id,
      preserve: { pose: { bend: 30 } },
    },
  ]);
  for (const bend of [-30, 0, 30]) {
    const expected = evaluatePose(both, { bend });
    const result = evaluatePose(edited.model, { bend });
    expect(result.meshes).toEqual(expected.meshes);
    expect(result.meshes[0]!.vertices).toEqual(result.meshes[1]!.vertices);
  }
});
it("revalidates a remesh after earlier changes that return to the same geometry", () => {
  const { f, projectId, state, grid } = setup();
  const { changes } = prepareGeometry(state.model, [grid]);
  f.apply(projectId, changes);
  const current = f.project(projectId),
    m = current.model.meshes![0]!;
  const next = prepareGeometry(current.model, [
    { op: "pin", meshId: m.id, vertices: [1], fixed: true },
    { op: "pin", meshId: m.id, vertices: [1], fixed: false },
    {
      op: "remesh",
      meshId: m.id,
      sources: [0, 1, 2, 3].map((vertex) => ({ vertex })),
      triangles: [
        [0, 1, 2],
        [1, 3, 2],
      ],
    },
  ]);
  f.apply(projectId, next.changes);
  expect(f.project(projectId).model).toEqual(next.model);
});
