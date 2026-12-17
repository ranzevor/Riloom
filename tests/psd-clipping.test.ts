import { afterEach, expect, it } from "vitest";
import { writePsdBuffer, type Layer } from "ag-psd";
import type {
  Asset,
  Candidate,
  Draft,
  BlobRef,
  PsdInspection,
  PsdMode,
  StateHash,
} from "../packages/contracts/dist/index.js";
import { applyChanges } from "../packages/core/dist/index.js";
import { prepareLayers } from "../packages/authoring/dist/index.js";
import { decodePsd } from "../adapters/psd/dist/index.js";
import { clippedPsd } from "./psd-fixtures.js";
import { profile } from "./color-fixtures.js";
import { fixture, request, success } from "./helpers.js";

let test: ReturnType<typeof fixture>;
afterEach(() => test?.dispose());
function setup() {
  test = fixture();
  const { projectId } = test.create();
  const get = () => test.project(projectId);
  const args = (source: Buffer) => ({
    name: "青瓷",
    psdBase64: source.toString("base64"),
  });
  const inspect = (source: Buffer) =>
    success(
      test.execute(
        request("riloom.asset.inspectPsd", args(source), { projectId }),
      ),
    ).result.inspection as PsdInspection;
  const load = (
    bytes: Buffer,
    psdMode?: PsdMode,
    expectedSourceHash?: StateHash,
    clip = false,
  ) =>
    test.execute(
      request(
        "riloom.asset.importPsd",
        {
          ...args(bytes),
          ...(psdMode ? { psdMode } : {}),
          ...(expectedSourceHash ? { expectedSourceHash } : {}),
          ...(clip ? { gamutPolicy: "clip-srgb" } : {}),
        },
        { projectId, expectedDraftVersion: 0, commandVersion: "1.2.0" },
      ),
    );
  const read = (ref: BlobRef) =>
    test.store
      .openProject(projectId)
      .read((tx) => Buffer.from(tx.readBlob(ref)));
  const sample = (targetId: string, x: number) =>
    success(
      test.execute(
        request(
          "riloom.evaluate.layers",
          { targetId, x, y: 10.5 },
          { projectId },
        ),
      ),
    ).result;
  const commit = (r: ReturnType<typeof load>) =>
    success(
      test.execute(
        test.applyRequest(
          projectId,
          success(r).result.draft as Draft,
          r.result.candidate as Candidate,
        ),
      ),
    );
  return { projectId, get, load, read, inspect, sample, commit };
}

it("keeps prior import versions replayable with the requested command version", () => {
  const { projectId } = setup();
  const bytes = writePsdBuffer({
    width: 1,
    height: 1,
    children: [blue("航标")],
  });
  for (const commandVersion of ["1.0.0", "1.1.0"]) {
    const command = request(
      "riloom.asset.importPsd",
      { name: "航标", psdBase64: bytes.toString("base64") },
      { projectId, expectedDraftVersion: 0, commandVersion },
    );
    const receipt = success(test.execute(command));
    expect(receipt.commandVersion).toBe(commandVersion);
    expect(test.execute(command)).toEqual(receipt);
    expect((receipt.result.draft as Draft).changes[0]).toMatchObject({
      type: "setFormat",
      after: "1.2.0",
    });
  }
});

it("preflights all offending layers without publishing and never falls back to a hidden bake", () => {
  const { inspect, get, load, projectId } = setup();
  const bytes = clippedPsd({
    multiply: true,
    extra: [
      { name: "烛火", blendMode: "screen", imageData: pixel([0, 255, 0, 255]) },
    ],
  });
  const before = get();
  const review = inspect(bytes);
  expect(review).toMatchObject({
    editable: false,
    issues: 2,
    bake: { available: true },
  });
  expect(review.layers[2]).toMatchObject({
    psdLayer: 2,
    parent: 0,
    clipped: true,
    clipBase: 1,
  });
  expect(review.layers[3]!.issues[0]).toContain("screen");
  expect(review.editablePreview).toBeUndefined();
  expect(get()).toEqual(before);
  expect(load(bytes)).toMatchObject({
    status: "failed",
    error: {
      code: "UNSUPPORTED_FEATURE",
      details: {
        layer: "蓝釉",
        issues: [{ psdLayer: 2 }, { psdLayer: 3 }],
        changes: [],
      },
    },
  });
  expect(load(clippedPsd(), "bake", review.sourceHash)).toMatchObject({
    status: "failed",
    error: { code: "REVISION_CONFLICT" },
  });
  const ambiguous = clippedPsd();
  const info = ambiguous.indexOf(Buffer.from("3842494d04210000", "hex"));
  expect(info).toBeGreaterThan(0);
  ambiguous[info + 16] = 2;
  expect(inspect(ambiguous)).toMatchObject({
    editable: true,
    bake: { available: false },
  });
  expect(load(ambiguous, "bake").error?.code).toBe("UNSUPPORTED_FEATURE");
  const missing = clippedPsd({ merged: false, multiply: true });
  expect(inspect(missing).bake.available).toBe(false);
  expect(load(missing, "bake")).toMatchObject({
    status: "failed",
    error: { code: "UNSUPPORTED_FEATURE" },
  });
  expect(
    test.store.openProject(projectId).read((tx) => tx.drafts()),
  ).toHaveLength(0);
  expect(get().model).toEqual(before.model);
});

function pixel(rgba: number[]) {
  return { data: new Uint8ClampedArray(rgba), width: 1, height: 1 };
}
function blue(name: string, patch: Partial<Layer> = {}): Layer {
  return { name, imageData: pixel([0, 0, 255, 255]), ...patch };
}

it("scopes consecutive clipping by group, including hidden bases and a missing optional compatibility surface", () => {
  const { inspect, load, commit, get, sample } = setup();
  const source = clippedPsd({
    extra: [blue("高光", { clipping: true, opacity: 0.5 })],
  });
  let end = 26;
  for (let section = 0; section < 3; section++)
    end += 4 + source.readUInt32BE(end);
  const bytes = source.subarray(0, end);
  const review = inspect(bytes);
  expect(review.layers.map((n) => n.clipBase)).toEqual([
    undefined,
    undefined,
    1,
    1,
  ]);
  expect(review.bake.available).toBe(false);
  expect(
    Array.from(
      Buffer.from(review.editablePreview!.rgbaBase64, "base64").subarray(0, 4),
    ),
  ).toEqual([0, 0, 255, 128]);
  commit(load(bytes, "editable", review.sourceHash));
  test.reopen();
  const model = get().model;
  const [base, shade, shine] = model.drawItems!;
  expect(model.formatVersion).toBe("1.9.0");
  expect([shade!.clipBaseId, shine!.clipBaseId]).toEqual([base!.id, base!.id]);
  expect(sample(shine!.id, 10.5)).toMatchObject({
    clipCoverage: 128 / 255,
    drawingId: shade!.id,
    rgba: [0, 0, expect.closeTo(1, 6), 128 / 255],
  });
  expect(sample(shine!.id, 42.5)).toMatchObject({
    clipCoverage: 0,
    drawingId: null,
    rgba: [0, 0, 0, 0],
  });
  const changed = prepareLayers(model, [
    { op: "setLayer", id: base!.id, visible: false },
  ]);
  test.apply(model.projectId, changed.changes);
  expect(sample(shine!.id, 10.5)).toMatchObject({
    clipCoverage: 0,
    drawingId: null,
  });
  const orphan = writePsdBuffer({
    width: 1,
    height: 1,
    children: [
      blue("外层"),
      { name: "分组", children: [blue("无基底", { clipping: true })] },
    ],
  });
  expect(inspect(orphan).layers[2]!.issues.join("")).toMatch(/同组基底/);
  expect(() => decodePsd(orphan)).toThrow(/无基底/);
  const separate = writePsdBuffer({
    width: 1,
    height: 1,
    children: [
      blue("底层", { blendClippendElements: false }),
      blue("叠层", { clipping: true }),
    ],
  });
  expect(inspect(separate).layers[1]!.issues.join("")).toMatch(/成组混合/);
});

it("uses independent ICC choices for previews and persisted layers or baked composites", () => {
  const { inspect, load, read } = setup();
  const icc = profile();
  const bytes = clippedPsd({ iccProfile: icc });
  const report = inspect(bytes);
  expect(new Set(report.gamut.map((g) => g.mode))).toEqual(
    new Set(["editable", "bake"]),
  );
  for (const mode of ["editable", "bake"] as const) {
    expect(load(bytes, mode)).toMatchObject({
      status: "failed",
      error: { details: { feature: "out-of-gamut" } },
    });
    const result = success(load(bytes, mode, report.sourceHash, true));
    const asset = (result.result.assets as Asset[]).at(-1)!;
    expect(read(asset.working!.profile)).toEqual(icc);
    expect(asset.working!.gamutPolicy).toBe("clip-srgb");
    const pixels = read(asset.pixels);
    expect(read(asset.working!.pixels)[3]).toBe(pixels[3]);
    expect(pixels[3]).toBe(mode === "bake" ? 128 : 255);
  }
});

it("retains the actual PSD, source channels and a verified merged surface through undo, restore and redo", () => {
  const { projectId, commit, load, inspect, read, get } = setup();
  const base = get();
  const bytes = clippedPsd({ multiply: true });
  const report = inspect(bytes);
  const receipt = success(load(bytes, "bake", report.sourceHash));
  const draft = receipt.result.draft as Draft;
  const changes = structuredClone(draft.changes);
  const assetChange = changes.find((c) => c.type === "addAsset")!;
  const baked = assetChange.after;
  const origin = baked.psdComposite!.originals[1]!;
  expect(origin.kind).toBe("raster");
  expect(Array.from(read(origin.pixels!.data).subarray(0, 4))).toEqual([
    255, 0, 0, 255,
  ]);
  expect(read(origin.mask!.data)[32]).toBe(0);
  expect(read(origin.mask!.data)[0]).toBe(255);
  expect(Array.from(read(baked.pixels).subarray(0, 4))).toEqual([0, 0, 0, 128]);
  success(test.save(projectId, draft.changes));
  origin.pixels!.data = baked.pixels;
  expect(test.save(projectId, changes)).toMatchObject({
    status: "failed",
    error: { code: "INVALID_INPUT" },
  });
  commit(receipt);
  const applied = get();
  expect(applied.model.drawItems).toHaveLength(1);
  expect(applied.model.assets![0]!.psdLayer).toBeUndefined();
  expect(applied.model.formatVersion).toBe("1.9.0");
  expect(() =>
    applyChanges(applied.model, [
      { type: "setFormat", before: "1.9.0", after: "1.8.0" },
    ]),
  ).toThrow();
  function navigate(direction: "undo" | "redo") {
    const state = test.project(projectId);
    return success(
      test.execute(
        request(
          "riloom.project." + direction,
          {
            undoGroupId:
              direction === "undo" ? state.undoGroupId : state.redoGroupId,
          },
          {
            projectId,
            expectedRevision: state.revision,
            expectedStateHash: state.stateHash,
            expectedHistoryVersion: state.historyVersion,
            expectedStorageGeneration: state.storageGeneration,
          },
        ),
      ),
    );
  }
  navigate("undo");
  const undone = test.project(projectId);
  expect(undone.model).toEqual(base.model);
  const workspace = { workspaceId: test.store.workspaceId };
  const backup = success(
    test.execute(
      request(
        "riloom.project.backup",
        {
          projectId,
          expectedRevision: undone.revision,
          expectedStateHash: undone.stateHash,
          expectedStorageGeneration: undone.storageGeneration,
        },
        workspace,
      ),
    ),
  ).result.backup as { backupId: string };
  const plan = success(
    test.execute(
      request(
        "riloom.project.prepareRestore",
        { backupId: backup.backupId },
        workspace,
      ),
    ),
  ).result.plan as { expectedProject: object };
  success(
    test.execute(
      request(
        "riloom.project.restore",
        {
          backupId: backup.backupId,
          directory: "glaze-restored.riloom",
          expectedProject: plan.expectedProject,
        },
        workspace,
      ),
    ),
  );
  navigate("redo");
  test.reopen();
  expect(test.project(projectId).model).toEqual(applied.model);
  const asset = get().model.assets![0]!;
  expect(read(asset.source)).toEqual(bytes);
  expect(read(asset.psdComposite!.originals[1]!.pixels!.data)[0]).toBe(255);
});
