import { afterEach, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { psdInspectRequest } from "../packages/sdk/dist/index.js";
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

function manyLayers(
  count: number,
  {
    group = false,
    iccProfile,
    composite = false,
  }: { group?: boolean; iccProfile?: Uint8Array; composite?: boolean } = {},
) {
  const layers = Array.from({ length: count }, (_, i) => blue("颜色" + i));
  const file = writePsdBuffer({
    width: 1,
    height: 1,
    children: group ? [{ name: "瓷器", children: layers }] : layers,
    imageData: pixel([0, 0, 255, 255]),
    imageResources: {
      ...(iccProfile ? { iccProfile } : {}),
      versionInfo: {
        hasRealMergedData: composite,
        writerName: "Riloom",
        readerName: "Riloom",
        fileVersion: 1,
      },
    },
  });
  if (composite) return file;
  let end = 26;
  for (let i = 0; i < 3; i++) end += 4 + file.readUInt32BE(end);
  return file.subarray(0, end);
}

it("rejects damaged ICC before special blending, missing previews or capacity can hide it", () => {
  const { inspect, load, projectId } = setup();
  const iccProfile = profile("srgb");
  iccProfile.write("bad!", 36, "ascii");
  for (const file of [
    clippedPsd({ multiply: true, merged: false, iccProfile }),
    clippedPsd({ multiply: true, merged: true, iccProfile }),
    manyLayers(128, { iccProfile }),
  ]) {
    expect(() => inspect(file)).toThrow(
      expect.objectContaining({ code: "INVALID_INPUT" }),
    );
    for (const mode of ["editable", "bake"] as const) {
      const result = load(file, mode);
      expect(result.error?.code).toBe("INVALID_INPUT");
      expect(result.error?.details?.bake).toBeUndefined();
    }
  }
  expect(
    test.store.openProject(projectId).read((tx) => tx.drafts()),
  ).toHaveLength(0);
  const valid = clippedPsd({ multiply: true, iccProfile: profile("srgb") });
  expect(inspect(valid)).toMatchObject({
    editable: false,
    bake: { available: true },
  });
  expect(load(valid, "editable").error?.code).toBe("UNSUPPORTED_FEATURE");
  success(load(valid, "bake"));
});

it("includes a necessary format change exactly once and offers only usable recovery choices", () => {
  const { inspect, load, commit, get } = setup();
  const exact = manyLayers(127);
  const grouped = manyLayers(127, { group: true });
  expect(inspect(exact)).toMatchObject({
    editable: true,
    editableChanges: 256,
  });
  const over = inspect(grouped);
  expect(over).toMatchObject({
    editable: false,
    editableChanges: 257,
    bake: { available: false },
  });
  expect(over.editableReason).toMatch(/257.*格式升级.*256/);
  expect(over.editableReason).not.toContain("烘焙");
  expect(over.editablePreview).toBeUndefined();
  expect(load(grouped).error?.code).toBe("INVALID_INPUT");
  const fallback = inspect(manyLayers(127, { group: true, composite: true }));
  expect(fallback.editableReason).toContain("整图烘焙");
  expect(fallback.mergedPreview).toBeDefined();
  const initial = success(load(exact));
  expect((initial.result.draft as Draft).changes).toHaveLength(256);
  commit(initial);
  expect(get().model.formatVersion).toBe("1.2.0");
  expect(inspect(grouped)).toMatchObject({
    editable: true,
    editableChanges: 256,
  });
  expect((success(load(grouped)).result.draft as Draft).changes).toHaveLength(
    256,
  );
});

it("budgets an append against the saved draft's actual format and remaining slots", () => {
  const { projectId, load, get } = setup();
  const first = success(load(manyLayers(1))).result.draft as Draft;
  expect(first.changes).toHaveLength(4);
  const inspect = (source: Buffer, draft: Draft) =>
    success(
      test.execute(
        psdInspectRequest({
          projectId,
          requestId: randomUUID(),
          name: "追加",
          source,
          draftId: draft.draftId,
          expectedDraftVersion: draft.draftVersion,
        }),
      ),
    ).result.inspection as PsdInspection;
  const fits = manyLayers(125, { group: true });
  expect(inspect(fits, first)).toMatchObject({
    editable: true,
    editableChanges: 252,
  });
  expect(inspect(manyLayers(126), first)).toMatchObject({
    editable: false,
    editableChanges: 253,
  });
  const next = success(
    test.execute(
      request(
        "riloom.asset.importPsd",
        {
          name: "追加",
          psdBase64: fits.toString("base64"),
          draftId: first.draftId,
        },
        {
          projectId,
          expectedDraftVersion: first.draftVersion,
          commandVersion: "1.2.0",
        },
      ),
    ),
  ).result.draft as Draft;
  expect(next.changes).toHaveLength(256);
  expect(() => inspect(fits, first)).toThrow(
    expect.objectContaining({ code: "REVISION_CONFLICT" }),
  );
  const full = inspect(clippedPsd(), next);
  expect(full).toMatchObject({ editable: false, bake: { available: false } });
  expect(full.bake.reason).toContain("草稿");
  expect(full.editableReason).not.toContain("烘焙");
  expect(get().model.assets).toHaveLength(0);
});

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
