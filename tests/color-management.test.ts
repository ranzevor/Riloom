import { afterEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { deflateSync } from "node:zlib";
import { writePsdBuffer } from "ag-psd";
import {
  Application,
  prepareArtwork,
} from "../packages/application/dist/index.js";
import {
  RiloomError,
  validateRequest,
  validateAssetShape,
  type Asset,
  type BlobRef,
  type Candidate,
  type Draft,
  type LayerGroup,
  type Receipt,
} from "../packages/contracts/dist/index.js";
import * as browser from "../packages/contracts/dist/browser.js";
import {
  applyChanges,
  changeBlobs,
  modelBlobs,
  workingPixels,
} from "../packages/core/dist/index.js";
import { decodePng } from "../packages/image/dist/index.js";
import { decodePsd } from "../adapters/psd/dist/index.js";
import { ArtworkWorkers } from "../apps/service/dist/artwork-workers.js";
import { hitTest, sampleComposite } from "../packages/renderer/dist/index.js";
import { artworkImportRequest } from "../packages/sdk/dist/index.js";
import { fixture, request, success, parameter } from "./helpers.js";
import {
  colorPng,
  colorPsd,
  profile,
  chunk,
  iccp,
  iccTags,
  lutProfile,
} from "./color-fixtures.js";

let f: ReturnType<typeof fixture> | undefined;
afterEach(() => {
  f?.dispose();
  f = undefined;
});
function setup() {
  const test = (f = fixture());
  const { projectId } = test.create();
  const state = () => test.project(projectId);
  const command = (
    source: Buffer,
    format: "png" | "psd" = "png",
    clip = false,
  ) =>
    artworkImportRequest({
      projectId,
      expectedStorageGeneration: state().storageGeneration,
      requestId: randomUUID(),
      expectedDraftVersion: 0,
      source,
      format,
      name: "色样",
      ...(clip ? { gamutPolicy: "clip-srgb" } : {}),
    });
  const read = (blob: BlobRef) =>
    Buffer.from(
      success(
        test.execute(request("riloom.asset.read", { blob }, { projectId })),
      ).result.data as string,
      "base64",
    );
  const apply = (receipt: Receipt) =>
    success(
      test.execute(
        test.applyRequest(
          projectId,
          receipt.result.draft as Draft,
          receipt.result.candidate as Candidate,
        ),
      ),
    );
  const history = (direction: "undo" | "redo") => {
    const s = state();
    return success(
      test.execute(
        request(
          "riloom.project." + direction,
          {
            undoGroupId: direction === "undo" ? s.undoGroupId : s.redoGroupId,
          },
          {
            projectId,
            expectedRevision: s.revision,
            expectedStateHash: s.stateHash,
            expectedHistoryVersion: s.historyVersion,
            expectedStorageGeneration: s.storageGeneration,
          },
        ),
      ),
    );
  };
  return { test, projectId, state, command, read, apply, history };
}

const raw8 = [
  141, 90, 66, 1, 60, 80, 120, 0, 105, 173, 83, 128, 39, 72, 143, 255,
];
// Independent float64 matrix reference using quantized ICC tags, inverse D50
// adaptation, IEC sRGB transfer and nearest quantization. No production calls.
const ref8 = [
  150, 87, 61, 1, 54, 81, 123, 0, 79, 175, 69, 128, 26, 73, 148, 255,
];
function le16(samples: number[]) {
  const data = Buffer.alloc(samples.length * 2);
  samples.forEach((value, i) => data.writeUInt16LE(value, i * 2));
  return data;
}
describe("T01 ICC imports", () => {
  it("retains the source, profile, hidden RGB and straight alpha, and reopens the converted draft", () => {
    const { test, projectId, state, command, read, apply } = setup();
    const bytes = colorPng(raw8);
    const input = command(bytes);
    const receipt = success(test.execute(input));
    expect(receipt.commandVersion).toBe("1.1.0");
    expect(state().model.assets).toEqual([]);
    const asset = receipt.result.asset as Asset;
    expect(asset.working).toMatchObject({
      target: "srgb",
      alpha: "straight",
      format: "rgba8",
      intent: "relative-colorimetric",
      blackPointCompensation: false,
      rounding: "nearest",
      mode: "convert",
      gamutPolicy: "reject",
      changedPixels: 4,
    });
    expect(read(asset.source)).toEqual(bytes);
    expect(read(asset.pixels)).toEqual(Buffer.from(raw8));
    expect(read(asset.working!.profile)).toEqual(profile());
    expect(read(workingPixels(asset))).toEqual(Buffer.from(ref8));
    const draft = receipt.result.draft as Draft;
    expect(draft.changes[0]).toEqual({
      type: "setFormat",
      before: "1.1.0",
      after: "1.4.0",
    });
    for (const direction of [draft.changes, draft.inverseChanges]) {
      expect(changeBlobs(direction)).toEqual(
        expect.arrayContaining([
          asset.source,
          asset.pixels,
          asset.working!.profile,
          workingPixels(asset),
        ]),
      );
    }
    test.reopen();
    expect(
      success(
        test.execute(
          request(
            "riloom.project.getDraft",
            { draftId: draft.draftId },
            { projectId },
          ),
        ),
      ).result.draft,
    ).toEqual(draft);
    apply(receipt);
    test.reopen();
    expect(state().model.assets).toEqual([asset]);
    expect(modelBlobs(state().model)).toEqual(
      expect.arrayContaining([asset.working!.profile, workingPixels(asset)]),
    );
    expect(read(workingPixels(state().model.assets![0]!))).toEqual(
      Buffer.from(ref8),
    );
    expect(test.execute(input)).toEqual(receipt);
  });
  it("converts 16-bit P3 with no 8-bit intermediate and preserves 16-bit sRGB exactly", () => {
    const { test, command, read } = setup();
    const original = [
      35999, 23456, 17777, 1, 19999, 25471, 35345, 0, 51111, 45511, 55474,
      12345,
    ];
    const expected = [
      38141, 22735, 16607, 1, 18496, 25671, 36199, 0, 52264, 45256, 56242,
      12345,
    ];
    const tagged = (icc: Buffer) =>
      success(test.execute(command(colorPng(original, [iccp(icc)], 16)))).result
        .asset as Asset;
    const p3 = tagged(profile());
    expect(p3.working!.format).toBe("rgba16le");
    expect(read(p3.pixels)).toEqual(le16(original));
    expect(read(workingPixels(p3))).toEqual(le16(expected));
    const standard = tagged(profile("srgb"));
    expect(standard.working).toMatchObject({
      mode: "preserve",
      changedPixels: 0,
    });
    expect(standard.pixels).toEqual(workingPixels(standard));
    expect(read(workingPixels(standard))).toEqual(le16(original));
  });
  it("rejects before publishing, clips only on a fresh explicit request, and blends blue over the converted red", () => {
    const { test, projectId, state, command, read, apply } = setup();
    const input = command(colorPng([255, 0, 0, 255]));
    const before = state();
    const failed = test.execute(input);
    expect(failed).toMatchObject({
      status: "failed",
      error: {
        code: "UNSUPPORTED_FEATURE",
        details: {
          asset: "色样",
          feature: "out-of-gamut",
          ranges: [
            {
              layer: "色样",
              x: 0,
              y: 0,
              width: 1,
              height: 1,
              pixels: 1,
              min: expect.closeTo(-0.04204726, 6),
              max: expect.closeTo(1.22493947, 6),
            },
          ],
        },
      },
    });
    expect(state()).toEqual(before);
    expect(
      test.store.openProject(projectId).read((tx) => [tx.blobs(), tx.drafts()]),
    ).toEqual([[], []]);
    const changed = {
      ...input,
      arguments: { ...input.arguments, gamutPolicy: "clip-srgb" },
    };
    expect(() => test.execute(changed)).toThrow(
      expect.objectContaining({ code: "REQUEST_ID_REUSED" }),
    );
    const redImport = success(
      test.execute({ ...changed, requestId: randomUUID() }),
    );
    const red = redImport.result.asset as Asset;
    expect(red.working).toMatchObject({
      gamutPolicy: "clip-srgb",
      outOfGamut: { pixels: 1 },
    });
    expect(read(workingPixels(red))).toEqual(Buffer.from([255, 0, 0, 255]));
    apply(redImport);
    apply(success(test.execute(command(colorPng([0, 0, 255, 128], [])))));
    const model = state().model;
    const images = new Map(
      model.assets!.map((asset) => [
        asset.id,
        { asset, data: read(workingPixels(asset)) },
      ]),
    );
    const rgba = sampleComposite(model.drawItems!, images, 512, 512);
    expect(rgba.map((v) => Math.round(v * 255))).toEqual([187, 0, 188, 255]);
    expect(test.execute(input)).toEqual(failed);
  });
  it("collects all out-of-gamut layers including invisible RGB and keeps an existing draft unchanged", () => {
    const { test, command, projectId, state } = setup();
    const draft = success(test.execute(command(colorPng(raw8)))).result
      .draft as Draft;
    const first = state();
    const before = test.store.openProject(projectId).read((tx) => tx.blobs());
    const input = command(colorPsd(profile(), true), "psd");
    input.arguments.draftId = draft.draftId;
    input.expectedDraftVersion = draft.draftVersion;
    const rejected = test.execute(input);
    expect(rejected.error?.details.ranges).toMatchObject([
      { layer: "底色", psdLayer: 3, x: 1, y: 0, pixels: 1 },
      { layer: "上色", psdLayer: 4, x: 0, y: 0, pixels: 1 },
    ]);
    expect(state()).toEqual(first);
    expect(test.store.openProject(projectId).read((tx) => tx.blobs())).toEqual(
      before,
    );
    expect(
      test.store.openProject(projectId).read((tx) => tx.draft(draft.draftId)),
    ).toEqual(draft);
    const clipped = success(
      test.execute({
        ...input,
        requestId: randomUUID(),
        arguments: { ...input.arguments, gamutPolicy: "clip-srgb" },
      }),
    );
    expect(
      (clipped.result.assets as Asset[]).map(
        (a) => a.working?.outOfGamut?.pixels,
      ),
    ).toEqual([1, 1]);
    expect(clipped.result.draft).toMatchObject({
      draftId: draft.draftId,
      draftVersion: 2,
    });
  });
  it("combines ICC, nested masks and an empty group, preserving all references through undo, backup, restoration and redo", () => {
    const { test, command, state, read, apply, history, projectId } = setup();
    const before = state().model,
      source = colorPsd();
    const receipt = success(test.execute(command(source, "psd")));
    apply(receipt);
    const model = state().model;
    expect(model.formatVersion).toBe("1.4.0");
    const root = model.groups!.find((g) => g.document)!.document!;
    expect(read(root.source)).toEqual(source);
    expect(read(root.profile!)).toEqual(profile());
    expect(model.groups!.some((g) => g.name === "空组")).toBe(true);
    const assets = model.assets!;
    expect(assets.map((a) => a.working!.profile)).toEqual([
      root.profile,
      root.profile,
    ]);
    expect(assets.map((a) => [...read(a.pixels)])).toEqual([
      [141, 90, 66, 255, 60, 80, 120, 0],
      [105, 173, 83, 1, 39, 72, 143, 255],
    ]);
    expect(assets.map((a) => [...read(workingPixels(a))])).toEqual([
      [150, 87, 61, 255, 54, 81, 123, 0],
      [79, 175, 69, 1, 26, 73, 148, 255],
    ]);
    const images = new Map(
      assets.map((asset) => [
        asset.id,
        { asset, data: read(workingPixels(asset)) },
      ]),
    );
    const masks = new Map<string, Buffer>();
    for (const node of [...model.groups!, ...model.drawItems!]) {
      const coverage = node.mask?.coverage;
      if (coverage) masks.set(coverage.hash.digest, read(coverage));
    }
    expect([...masks.values()].map((b) => [...b])).toEqual([
      [128, 0],
      [192, 0],
      [240, 0],
    ]);
    const alpha = sampleComposite(
      model.drawItems!,
      images,
      0.5,
      0.5,
      model.groups,
      masks,
    )[3];
    expect(alpha).toBeCloseTo(
      ((((1 / 255 + ((240 / 255) * 254) / 255) * 128) / 255) * 192) / 255,
      10,
    );
    expect(
      hitTest(model.drawItems!, images, 0.5, 0.5, model.groups, masks),
    ).toBe(model.drawItems![1]!.id);
    expect(
      hitTest(model.drawItems!, images, 1.5, 0.5, model.groups, masks),
    ).toBeNull();
    expect(() =>
      applyChanges(model, [
        { type: "setFormat", before: "1.4.0", after: "1.3.0" },
      ]),
    ).toThrow("色彩");
    history("undo");
    expect(state().model).toEqual(before);
    const current = state(),
      scope = { workspaceId: test.store.workspaceId };
    const { backupId } = success(
      test.execute(
        request(
          "riloom.project.backup",
          {
            projectId,
            expectedRevision: current.revision,
            expectedStateHash: current.stateHash,
            expectedStorageGeneration: current.storageGeneration,
          },
          scope,
        ),
      ),
    ).result.backup as { backupId: string };
    const { expectedProject } = success(
      test.execute(
        request("riloom.project.prepareRestore", { backupId }, scope),
      ),
    ).result.plan as { expectedProject: object };
    success(
      test.execute(
        request(
          "riloom.project.restore",
          { backupId, directory: "colors.riloom", expectedProject },
          scope,
        ),
      ),
    );
    test.reopen();
    history("redo");
    expect(state().model).toEqual(model);
    expect(read(root.profile!)).toEqual(profile());
    expect(read(workingPixels(assets[0]!))).toEqual(
      images.get(assets[0]!.id)!.data,
    );
    for (const node of [...model.groups!, ...model.drawItems!]) {
      const coverage = node.mask?.coverage;
      if (coverage)
        expect(read(coverage)).toEqual(masks.get(coverage.hash.digest));
    }
  });
  it("preserves the ICC resource of a document with no pixel layers", () => {
    const { test, command, read, apply, state } = setup();
    const source = writePsdBuffer({
      width: 1,
      height: 1,
      imageResources: { iccProfile: profile() },
      children: [{ name: "空", children: [] }],
    });
    const result = success(test.execute(command(source, "psd")));
    apply(result);
    const groups = result.result.groups as LayerGroup[];
    const doc = groups[0]!.document!;
    expect(read(doc.profile!)).toEqual(profile());
    expect(read(doc.source)).toEqual(source);
    expect(state().model.assets).toHaveLength(0);
  });
});

describe("ICC provenance and transactions", () => {
  it("verifies new draft sources once per document in the worker and reuses the saved descriptors", async () => {
    const { test, command, state, projectId } = setup();
    const app = new Application(test.store, "test", "cursor", () => {
      throw new Error("unexpected synchronous PSD decode");
    });
    const workers = new ArtworkWorkers();
    try {
      const psd = success(test.execute(command(colorPsd(), "psd"))).result
        .draft as Draft;
      const png = command(colorPng(raw8));
      png.expectedDraftVersion = psd.draftVersion;
      Object.assign(png.arguments, {
        draftId: psd.draftId,
        editorId: psd.editorId,
      });
      const draft = success(test.execute(png)).result.draft as Draft;
      const input = request(
        "riloom.project.saveDraft",
        {
          editorId: "edit",
          draftId: "rebase",
          baseRevision: 0,
          baseStateHash: state().stateHash,
          changes: draft.changes,
          editGeneration: 1,
        },
        { projectId, expectedDraftVersion: 0 },
      );
      const formats: string[] = [];
      let authorized = 0;
      const save = (req = input) =>
        app.executeWithWorker(
          req,
          async (job) => {
            formats.push(job.format);
            return workers.run(job);
          },
          () => {
            authorized++;
          },
        );
      const [a, b] = await Promise.all([save(), save()]);
      expect(success(a)).toEqual(b);
      expect(authorized).toBe(2);
      expect(formats).toEqual(["psd", "png"]);
      const next = {
        ...input,
        requestId: randomUUID(),
        expectedDraftVersion: 1,
        arguments: { ...input.arguments, editGeneration: 2 },
      };
      success(await save(next));
      expect(formats).toHaveLength(2);
      const changes = structuredClone(draft.changes);
      changes.find((c) => c.type === "addAsset")!.after.working!
        .changedPixels--;
      const invalid = await save({
        ...next,
        expectedDraftVersion: 2,
        requestId: randomUUID(),
        arguments: { ...next.arguments, editGeneration: 3, changes },
      });
      expect(invalid.error?.code).toBe("INVALID_INPUT");
      expect(formats).toEqual(["psd", "png", "psd"]);
      expect(
        test.store
          .openProject(projectId)
          .read((tx) => tx.draft("rebase")!.draftVersion),
      ).toBe(2);
    } finally {
      await workers.close();
    }
  });

  it("rechecks draft and session after the worker finishes verifying a save", async () => {
    const { test, command, state, projectId } = setup();
    const app = new Application(test.store, "test", "cursor", decodePsd);
    const original = success(test.execute(command(colorPng(raw8)))).result
      .draft as Draft;
    const input = request(
      "riloom.project.saveDraft",
      {
        editorId: "shared",
        draftId: "concurrent",
        baseRevision: 0,
        baseStateHash: state().stateHash,
        changes: original.changes,
        editGeneration: 1,
      },
      { projectId, expectedDraftVersion: 0 },
    );
    const denied = () =>
      app.executeWithWorker(
        input,
        async (work) => prepareArtwork(work, decodePsd),
        () => {
          throw new RiloomError("PERMISSION_DENIED", "已关闭");
        },
      );
    await expect(denied()).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    const store = test.store.openProject(projectId);
    expect(store.read((tx) => tx.receipt(input.requestId))).toBeNull();
    let runs = 0;
    const verify = () =>
      app.executeWithWorker(
        input,
        async (work) => {
          runs++;
          success(
            test.save(
              projectId,
              [{ type: "addParameter", after: parameter() }],
              {},
              { draftId: "concurrent", editorId: "shared" },
            ),
          );
          return prepareArtwork(work, decodePsd);
        },
        () => {},
      );
    const conflict = await verify();
    expect(conflict.error?.code).toBe("REVISION_CONFLICT");
    expect(await verify()).toEqual(conflict);
    expect(runs).toBe(1);
    expect(store.read((tx) => tx.draft("concurrent")!.changes[0]!.type)).toBe(
      "addParameter",
    );
  });

  it("shares the worker limit across imports and draft checks and replays a busy receipt", async () => {
    const { test, command, state, projectId } = setup();
    const app = new Application(test.store, "test", "cursor", decodePsd);
    const workers = new ArtworkWorkers();
    const draft = success(test.execute(command(colorPng(raw8)))).result
      .draft as Draft;
    const input = request(
      "riloom.project.saveDraft",
      {
        editorId: "edit",
        draftId: "retry",
        baseRevision: 0,
        baseStateHash: state().stateHash,
        changes: draft.changes,
        editGeneration: 1,
      },
      { projectId, expectedDraftVersion: 0 },
    );
    const run = (req: typeof input) =>
      app.executeWithWorker(
        req,
        (job) => workers.run(job),
        () => {},
      );
    try {
      const [a, b, busy] = await Promise.all([
        run(command(colorPng(raw8))),
        run(command(colorPsd(), "psd")),
        run(input),
      ]);
      success(a);
      success(b);
      expect(busy.error?.code).toBe("RESOURCE_BUSY");
      expect(await run(input)).toEqual(busy);
      expect(
        test.store.openProject(projectId).read((tx) => tx.draft("retry")),
      ).toBeNull();
      const fresh = { ...input, requestId: randomUUID() };
      expect(success(await run(fresh)).result.draft).toMatchObject({
        draftVersion: 1,
      });
    } finally {
      await workers.close();
    }
  });
  it("accepts the same versioned imports and working fields in the standalone browser and service schemas", () => {
    const { test, command } = setup();
    const input = command(colorPng(raw8));
    const result = success(test.execute(input));
    const asset = result.result.asset as Asset;
    for (const validator of [validateRequest, browser.validateRequest]) {
      expect(validator(input)).toEqual(input);
      expect(() =>
        validator({
          ...input,
          arguments: { ...input.arguments, gamutPolicy: "auto" },
        }),
      ).toThrow("命令契约");
    }
    for (const validate of [validateAssetShape, browser.validateAssetShape]) {
      expect(() => validate(asset)).not.toThrow();
      expect(() =>
        validate({
          ...asset,
          working: { ...asset.working, blackPointCompensation: true },
        }),
      ).toThrow("素材字段");
      expect(() =>
        validate({
          ...asset,
          working: { ...asset.working, engine: "unknown" },
        }),
      ).toThrow("素材字段");
    }
    expect(() =>
      test.execute({
        ...input,
        requestId: randomUUID(),
        commandVersion: "2.0.0",
      }),
    ).toThrow(expect.objectContaining({ code: "UNSUPPORTED_VERSION" }));
  });
  it("recomputes untrusted working descriptors and rejects swapping same-sized data", () => {
    const { test, projectId, command, state } = setup();
    const receipt = success(test.execute(command(colorPng(raw8))));
    const asset = receipt.result.asset as Asset;
    const original = receipt.result.draft as Draft;
    const verify = (mutate: (asset: Asset) => void) => {
      const changes = structuredClone(original.changes);
      const addition = changes.find((c) => c.type === "addAsset")!;
      mutate(addition.after);
      return test.save(
        projectId,
        changes,
        { expectedDraftVersion: 1 },
        {
          draftId: original.draftId,
          editorId: original.editorId,
          editGeneration: 2,
        },
      );
    };
    expect(
      verify((a) => {
        a.working!.pixels = asset.pixels;
      }),
    ).toMatchObject({ status: "failed", error: { code: "INVALID_INPUT" } });
    expect(
      verify((a) => {
        a.working!.profile = asset.source;
      }),
    ).toMatchObject({ status: "failed", error: { code: "INVALID_INPUT" } });
    expect(
      verify((a) => {
        a.working!.changedPixels--;
      }),
    ).toMatchObject({ status: "failed", error: { code: "INVALID_INPUT" } });
    expect(
      verify((a) => {
        delete a.working;
        a.colorSource = "assumed-srgb";
      }),
    ).toMatchObject({ status: "failed", error: { code: "INVALID_INPUT" } });
    const changes = structuredClone(original.changes);
    const upgrade = changes.shift()!;
    expect(() => applyChanges(state().model, [...changes, upgrade])).toThrow(
      "格式",
    );
    const saved = success(
      verify((a) => {
        a.name = "更名";
      }),
    );
    expect(saved.result.draft).toMatchObject({ draftVersion: 2 });
  });
  it("keeps a masked 1.3 project readable on color upgrade and restores it exactly on undo", () => {
    const { test, command, apply, state, history } = setup();
    const png = colorPng(raw8);
    const loaded = colorPsd();
    const pos = loaded.indexOf(Buffer.from("8BIM\x04\x0f", "latin1"));
    expect(pos).toBeGreaterThan(0);
    // Substitute an unknown image resource in the synthetic input.
    loaded.writeUInt16BE(12000, pos + 4);
    apply(success(test.execute(command(loaded, "psd"))));
    const before = state();
    expect(before.model.formatVersion).toBe("1.3.0");
    apply(success(test.execute(command(png))));
    expect(state().model.formatVersion).toBe("1.4.0");
    expect(state().model.groups).toEqual(before.model.groups);
    history("undo");
    expect(state().model).toEqual(before.model);
    expect(state().stateHash).toEqual(before.stateHash);
  });
  it("checks the draft after asynchronous conversion and replays the conflict before redoing work", async () => {
    const { test, command, state, projectId } = setup();
    const app = new Application(test.store, "test", "cursor", decodePsd);
    const old = success(
      test.save(projectId, [{ type: "addParameter", after: parameter() }]),
    ).result.draft as Draft;
    const input = command(colorPng(raw8));
    input.arguments.draftId = old.draftId;
    input.expectedDraftVersion = old.draftVersion;
    let runs = 0;
    const prepare = () =>
      app.executeWithWorker(
        input,
        async (work) => {
          runs++;
          const prepared = prepareArtwork(work, decodePsd);
          success(
            test.save(
              projectId,
              [],
              { expectedDraftVersion: 1 },
              {
                draftId: old.draftId,
                editorId: old.editorId,
                editGeneration: 2,
              },
            ),
          );
          return prepared;
        },
        () => {},
      );
    const failed = await prepare();
    expect(failed.error?.code).toBe("REVISION_CONFLICT");
    expect(await prepare()).toEqual(failed);
    input.requestId = randomUUID();
    expect((await prepare()).error?.code).toBe("REVISION_CONFLICT");
    input.requestId = randomUUID();
    input.expectedStorageGeneration = "stale-generation";
    expect((await prepare()).error?.code).toBe("PERMISSION_DENIED");
    expect(runs).toBe(1);
    expect(test.store.openProject(projectId).read((tx) => tx.blobs())).toEqual(
      [],
    );
    expect(state().revision).toBe(0);
  });
  it("has one in-flight computation for the same import and refuses a different concurrent choice", async () => {
    const { test, command, projectId } = setup();
    const app = new Application(test.store, "test", "cursor", decodePsd);
    const input = command(colorPng(raw8));
    let runs = 0;
    let resolve!: () => void;
    const promise = new Promise<void>((done) => {
      resolve = done;
    });
    const run = (req = input) =>
      app.executeWithWorker(
        req,
        async (work) => {
          runs++;
          await promise;
          return prepareArtwork(work, decodePsd);
        },
        () => {},
      );
    const first = run(),
      second = run();
    const other = run({
      ...input,
      arguments: { ...input.arguments, gamutPolicy: "clip-srgb" },
    }).catch((e) => e);
    resolve();
    expect(await second).toEqual(success(await first));
    expect(await other).toMatchObject({ code: "REQUEST_ID_REUSED" });
    expect(runs).toBe(1);
    expect(
      test.store.openProject(projectId).read((tx) => tx.drafts()),
    ).toHaveLength(1);
  });
  it("drops unauthorized and failed work before registration", async () => {
    const { test, projectId, command } = setup();
    const app = new Application(test.store, "test", "cursor", decodePsd);
    const input = command(colorPng(raw8));
    await expect(
      app.executeWithWorker(
        input,
        async (work) => prepareArtwork(work, decodePsd),
        () => {
          throw new RiloomError("PERMISSION_DENIED", "已关闭");
        },
      ),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    expect(
      test.store
        .openProject(projectId)
        .read((tx) => tx.receipt(input.requestId)),
    ).toBeNull();
    const failed = await app.executeWithWorker(
      input,
      async () => {
        throw new RiloomError("RESOURCE_LIMIT", "超时");
      },
      () => {},
    );
    expect(failed.error?.code).toBe("RESOURCE_LIMIT");
    expect(test.store.openProject(projectId).read((tx) => tx.blobs())).toEqual(
      [],
    );
  });
});

describe("PNG and PSD profile selection", () => {
  it.each(["png", "psd"] as const)(
    "rejects corrupt ICC white points and adaptation matrices before registering %s data",
    (format) => {
      const { test, projectId, command } = setup();
      const display = png(
        colorPng(raw8, [chunk("cICP", Buffer.from([12, 13, 0, 1]))]),
      ).profile!.bytes;
      for (const key of ["wtpt", "chad"]) {
        for (const damage of ["type", "length", "reserved", "zero"]) {
          const bytes = Buffer.from(display);
          const { entry, data } = iccTags(bytes).get(key)!;
          if (damage === "type") data.write("lost");
          if (damage === "length")
            bytes.writeUInt32BE(data.length - 1, entry + 8);
          if (damage === "reserved") data[7] = 1;
          if (damage === "zero") data.fill(0, 8);
          const source =
            format === "png" ? colorPng(raw8, [iccp(bytes)]) : colorPsd(bytes);
          for (const clip of [false, true]) {
            const result = test.execute(command(source, format, clip));
            expect(result.error?.code, key + " " + damage).toBe(
              "INVALID_INPUT",
            );
            expect(result.error?.message).toContain(key);
            expect(result.result).toEqual({});
          }
        }
      }
      expect(
        test.store
          .openProject(projectId)
          .read((tx) => [tx.blobs(), tx.drafts()]),
      ).toEqual([[], []]);
    },
  );
  it("checks media white before selecting a gray curve or a LUT and skips private tags", () => {
    for (const [bytes, gray] of [
      [profile("gray"), true],
      [lutProfile(), false],
    ] as const) {
      iccTags(bytes).get("wtpt")!.data.write("lost");
      expect(() =>
        png(colorPng(gray ? [80, 1] : raw8, [iccp(bytes)], 8, gray ? 4 : 6)),
      ).toThrow(/wtpt/);
    }
    const legacy = profile("srgb-v2");
    legacy.write("priv", iccTags(legacy).get("wtpt")!.entry);
    expect(png(colorPng(raw8, [iccp(legacy)])).colors!.get(0)!.mode).toBe(
      "preserve",
    );
  });
  it.each(["png", "psd"] as const)(
    "rejects degenerate ICC transforms in %s without publishing any artwork",
    (format) => {
      const { test, projectId, command } = setup();
      const matrix = profile("srgb");
      const curve = profile("srgb");
      const sampled = profile("srgb-v2");
      const wrongPcs = profile("srgb");
      wrongPcs.write("Lab ", 20);
      const repeated = profile("srgb");
      const shared = iccTags(repeated);
      shared.get("gXYZ")!.data.copy(shared.get("rXYZ")!.data);
      for (const c of ["r", "g", "b"]) {
        iccTags(matrix)
          .get(c + "XYZ")!
          .data.fill(0, 8);
        iccTags(curve)
          .get(c + "TRC")!
          .data.fill(0, 12);
      }
      iccTags(sampled).get("gTRC")!.data.fill(0, 12);
      // An unrelated perceptual tag cannot exempt the selected matrix.
      const perceptualOnly = Buffer.from(matrix);
      perceptualOnly.write("D2B0", iccTags(matrix).get("wtpt")!.entry);
      for (const bytes of [
        matrix,
        repeated,
        curve,
        sampled,
        wrongPcs,
        perceptualOnly,
      ]) {
        const source =
          format === "png"
            ? colorPng(
                [255, 255, 255, 1, 141, 90, 66, 255],
                [iccp(bytes), chunk("sRGB", Buffer.from([0]))],
              )
            : colorPsd(bytes);
        for (const clip of [false, true]) {
          const result = test.execute(command(source, format, clip));
          expect(result).toMatchObject({
            status: "failed",
            error: { code: "INVALID_INPUT", details: { asset: "色样" } },
          });
          expect(result.result).toEqual({});
        }
      }
      expect(
        test.store
          .openProject(projectId)
          .read((tx) => [tx.blobs(), tx.drafts()]),
      ).toEqual([[], []]);
    },
  );
  it("accepts shared curves, identity curves and a LUT without matrix tags", () => {
    const shared = profile("srgb");
    const tags = iccTags(shared);
    const start = shared.readUInt32BE(tags.get("rTRC")!.entry + 4);
    for (const c of ["g", "b"])
      shared.writeUInt32BE(start, tags.get(c + "TRC")!.entry + 4);
    expect(png(colorPng(raw8, [iccp(shared)])).colors!.get(0)!.mode).toBe(
      "preserve",
    );
    const identity = profile("gray");
    const tag = iccTags(identity).get("kTRC")!;
    tag.data.fill(0);
    tag.data.write("curv");
    identity.writeUInt32BE(12, tag.entry + 8);
    expect([
      ...png(colorPng([128, 1], [iccp(identity)], 8, 4)).colors!.get(0)!.pixels,
    ]).toEqual([188, 188, 188, 1]);
    const pixels = png(
      colorPng([0, 9, 8, 255, 128, 10, 50, 0], [iccp(lutProfile())]),
    ).colors!.get(0)!.pixels;
    expect([...pixels]).toEqual([0, 0, 0, 255, 187, 188, 189, 0]);
  });
  it("rejects an unusable grayscale curve without treating it as untagged", () => {
    const bytes = profile("gray");
    iccTags(bytes).get("kTRC")!.data.fill(0, 12);
    expect(() => png(colorPng([80, 1], [iccp(bytes)], 8, 4))).toThrow(
      expect.objectContaining({ code: "INVALID_INPUT" }),
    );
  });
  it("persists deterministic v4 display profiles with localized tags and a D65 to D50 adaptation", () => {
    const { test, command, read } = setup();
    const xy = Buffer.alloc(32);
    [31270, 32900, 64000, 33000, 30000, 60000, 15000, 6000].forEach((n, i) =>
      xy.writeUInt32BE(n, i * 4),
    );
    for (const chunks of [
      [chunk("cICP", Buffer.from([12, 13, 0, 1]))],
      [chunk("cHRM", xy), chunk("gAMA", Buffer.from([0, 1, 134, 160]))],
    ]) {
      const input = colorPng(raw8, chunks);
      const asset = success(test.execute(command(input))).result.asset as Asset;
      test.reopen();
      const bytes = read(asset.working!.profile);
      expect(bytes).toEqual(png(input).profile!.bytes);
      expect(bytes.readUInt32BE(0)).toBe(bytes.length);
      expect(bytes.readUInt32BE(8)).toBe(0x04300000);
      expect(bytes.toString("latin1", 12, 24)).toBe("mntrRGB XYZ ");
      const tags = iccTags(bytes);
      for (const { entry } of tags.values())
        expect(bytes.readUInt32BE(entry + 4) % 4).toBe(0);
      for (const key of ["desc", "cprt"]) {
        expect(tags.has(key)).toBe(true);
        const text = tags.get(key)!.data;
        expect(text.toString("latin1", 0, 4)).toBe("mluc");
        expect(text.readUInt32BE(8)).toBe(1);
        expect(text.readUInt32BE(12)).toBe(12);
        expect(text.toString("latin1", 16, 20)).toBe("enUS");
        for (let i = 0; i < text.readUInt32BE(8); i++) {
          const size = text.readUInt32BE(20 + i * 12);
          const offset = text.readUInt32BE(24 + i * 12);
          expect(size % 2).toBe(0);
          if (key === "cprt") expect(size).toBe(0);
          expect(offset + size).toBeLessThanOrEqual(text.length);
          if (key === "desc") {
            const name = Buffer.from(text.subarray(offset, offset + size))
              .swap16()
              .toString("utf16le");
            expect(name).toContain(chunks.length === 1 ? "cICP" : "cHRM");
          }
        }
      }
      const matrix = tags.get("chad")!.data;
      expect(matrix.toString("latin1", 0, 4)).toBe("sf32");
      expect(matrix.length).toBe(44);
      const white = [31270 / 32900, 1, 35830 / 32900];
      for (const [row, expected] of [0.9642, 1, 0.8249].entries()) {
        const v = white.reduce(
          (s, x, col) =>
            s + (x * matrix.readInt32BE(8 + 4 * (3 * row + col))) / 65536,
          0,
        );
        expect(v).toBeCloseTo(expected, 4);
      }
    }
  });
  it("recognizes a sampled v2 sRGB curve with the legacy D50 white and does not infer sRGB from a label", () => {
    const samples = [65535, 65535, 65535, 65535, 7777, 22331, 5987, 1];
    const bytes = profile("srgb-v2");
    const data = png(colorPng(samples, [iccp(bytes)], 16)).colors!.get(0)!;
    expect(data.mode).toBe("preserve");
    expect(data.pixels).toEqual(le16(samples));
    const nonstandard = Buffer.from(bytes);
    const trc = nonstandard.indexOf("curv");
    nonstandard.writeUInt16BE(2000, trc + 12 + 2 * 200);
    expect(
      png(colorPng([80, 80, 80, 0], [iccp(nonstandard)])).colors!.get(0)!.mode,
    ).toBe("convert");
  });
  it("keeps earlier generated profiles only for the registered asset and exact working pixels", () => {
    const { test, command, projectId, state } = setup();
    const xy = Buffer.alloc(32);
    [31270, 32900, 64000, 33000, 30000, 60000, 15000, 6000].forEach((n, i) =>
      xy.writeUInt32BE(n, i * 4),
    );
    for (const chunks of [
      [chunk("cICP", Buffer.from([12, 13, 0, 1]))],
      [chunk("cHRM", xy), chunk("gAMA", Buffer.from([0, 1, 134, 160]))],
    ]) {
      const imported = success(test.execute(command(colorPng(raw8, chunks))));
      const draft = structuredClone(imported.result.draft as Draft);
      const asset = draft.changes.find((c) => c.type === "addAsset")!.after;
      const original = test.store.openProject(projectId).write((tx) => {
        const full = Buffer.from(tx.readBlob(asset.working!.profile));
        const tags = iccTags(full);
        const names = ["wtpt", "rXYZ", "gXYZ", "bXYZ", "rTRC", "gTRC", "bTRC"];
        const compact = Buffer.alloc(chunks.length === 1 ? 392 : 344);
        full.copy(compact, 0, 0, 128);
        compact.writeUInt32BE(compact.length);
        compact.writeUInt32BE(names.length, 128);
        let offset = 216;
        for (const [i, name] of names.entries()) {
          const data = tags.get(name)!.data;
          compact.write(name, 132 + 12 * i);
          compact.writeUInt32BE(offset, 136 + 12 * i);
          compact.writeUInt32BE(data.length, 140 + 12 * i);
          offset += data.copy(compact, offset);
        }
        expect(offset).toBe(compact.length);
        return tx.putBlob(compact);
      });
      asset.working!.profile = original;
      expect(test.save(projectId, draft.changes).error?.code).toBe(
        "INVALID_INPUT",
      );
      draft.inverseChanges = applyChanges(state().model, draft.changes).inverse;
      test.store.openProject(projectId).write((tx) => tx.saveDraft(draft));
      test.reopen();
      const copy = success(test.save(projectId, draft.changes)).result
        .draft as Draft;
      expect(copy.changes).toEqual(draft.changes);
      asset.working!.pixels = asset.pixels;
      expect(test.save(projectId, draft.changes).error?.code).toBe(
        "INVALID_INPUT",
      );
    }
  });
  it.each([8, 16] as const)(
    "distinguishes a dark P3 primary from neutral black and white at %i bits",
    (depth) => {
      const maximum = 2 ** depth - 1;
      const primaries = colorPng([1, 0, 0, 0, 0, 1, 0, 1], [iccp()], depth);
      expect(() => png(primaries)).toThrow(
        expect.objectContaining({
          code: "UNSUPPORTED_FEATURE",
          details: expect.objectContaining({
            feature: "out-of-gamut",
            ranges: [expect.objectContaining({ pixels: 2, x: 0, width: 2 })],
          }),
        }),
      );
      expect(() =>
        png(
          colorPng(
            [0, 0, 0, 1, 1, 1, 1, 0, maximum, maximum, maximum, maximum],
            [iccp()],
            depth,
          ),
        ),
      ).not.toThrow();
    },
  );
  function png(source: Buffer) {
    return prepareArtwork(
      { source, name: "原色", format: "png", gamutPolicy: "reject" },
      decodePsd,
    );
  }
  const srgb = chunk("sRGB", Buffer.from([1]));
  const standard = chunk("cICP", Buffer.from([1, 13, 0, 1]));
  const displayP3 = chunk("cICP", Buffer.from([12, 13, 0, 1]));
  const broken = iccp(Buffer.from("not a profile"));
  it("chooses cICP, iCCP, sRGB then cHRM/gAMA independently of chunk order", () => {
    const gama = chunk("gAMA", Buffer.from([0, 1, 134, 160]));
    for (const higher of [
      [broken, srgb, displayP3],
      [displayP3, srgb, broken],
    ]) {
      const prepared = png(colorPng(raw8, higher));
      expect(prepared.image!.colorSource).toBe("png-cicp");
      expect([...prepared.colors!.get(0)!.pixels]).toEqual(ref8);
    }
    expect(png(colorPng(raw8, [standard, iccp()])).colors!.get(0)!.mode).toBe(
      "preserve",
    );
    expect(png(colorPng(raw8, [srgb, iccp(), gama])).image!.colorSource).toBe(
      "icc",
    );
    expect(png(colorPng(raw8, [gama, srgb])).image!.colorSource).toBe(
      "srgb-chunk",
    );
    expect(png(colorPng(raw8, [])).image!.colorSource).toBe("assumed-srgb");
    const chroma = Buffer.alloc(32);
    [31270, 32900, 64000, 33000, 30000, 60000, 15000, 6000].forEach((n, i) =>
      chroma.writeUInt32BE(n, i * 4),
    );
    const linear = png(
      colorPng([128, 128, 128, 1], [gama, chunk("cHRM", chroma)]),
    );
    expect(linear.profile!.kind).toBe("png-chrm-gama");
    expect([...linear.colors!.get(0)!.pixels]).toEqual([188, 188, 188, 1]);
  });
  it("does not silently replace damaged or unsupported high-priority metadata", () => {
    const crc = iccp();
    crc[crc.length - 1] = crc[crc.length - 1]! ^ 1;
    const truncated = profile().subarray(0, 200);
    const badTable = profile();
    badTable.writeUInt32BE(0xffffffff, 136);
    for (const chunks of [
      [broken, srgb],
      [crc],
      [iccp(truncated)],
      [iccp(badTable)],
      [iccp(profile("gray"))],
      [chunk("iCCP", Buffer.from("bad  name\0\0")), srgb],
      [chunk("iCCP", Buffer.from("bad\0\0x")), srgb],
      [chunk("cICP", Buffer.from([1, 13, 1, 1])), iccp()],
      [chunk("sRGB", Buffer.from([4]))],
      [iccp(), iccp()],
    ])
      expect(() => png(colorPng(raw8, chunks))).toThrow(
        expect.objectContaining({ code: "INVALID_INPUT" }),
      );
    expect(() =>
      png(colorPng(raw8, [chunk("cICP", Buffer.from([9, 16, 0, 1])), iccp()])),
    ).toThrow(expect.objectContaining({ code: "UNSUPPORTED_FEATURE" }));
    const huge = chunk(
      "iCCP",
      Buffer.concat([
        Buffer.from("large\0\0"),
        deflateSync(Buffer.alloc(16 * 1024 * 1024 + 1)),
      ]),
    );
    expect(() => decodePng(colorPng(raw8, [huge]))).toThrow(
      expect.objectContaining({ code: "RESOURCE_LIMIT" }),
    );
    expect(() =>
      prepareArtwork(
        {
          name: "配置损坏",
          source: colorPsd(truncated),
          format: "psd",
          gamutPolicy: "reject",
        },
        decodePsd,
      ),
    ).toThrow(
      expect.objectContaining({
        code: "INVALID_INPUT",
        details: { asset: "配置损坏" },
      }),
    );
  });
  it("retains indexed transparency, tRNS colors and gray alpha", () => {
    const indexed = png(
      colorPng(
        [0, 1],
        [
          iccp(),
          chunk("PLTE", Buffer.from([141, 90, 66, 60, 80, 120])),
          chunk("tRNS", Buffer.from([1, 0])),
        ],
        8,
        3,
      ),
    );
    expect([...indexed.image!.pixels]).toEqual(raw8.slice(0, 8));
    expect([...indexed.colors!.get(0)!.pixels]).toEqual(ref8.slice(0, 8));
    const key = chunk("tRNS", Buffer.from([0, 60, 0, 80, 0, 120]));
    const rgb = png(colorPng([60, 80, 120], [iccp(), key], 8, 2));
    expect([...rgb.image!.pixels]).toEqual([60, 80, 120, 0]);
    expect([...rgb.colors!.get(0)!.pixels]).toEqual([54, 81, 123, 0]);
    const gray = png(colorPng([80, 0, 125, 1], [iccp(profile("gray"))], 8, 4));
    expect([...gray.colors!.get(0)!.pixels]).toEqual([
      80, 80, 80, 0, 125, 125, 125, 1,
    ]);
  });
  it("handles the last partial batch and profiles larger than the binding stack", () => {
    const large = Buffer.concat([profile(), Buffer.alloc(1024 * 1024)]);
    large.writeUInt32BE(large.length);
    const samples = Array.from({ length: 16385 }, () =>
      raw8.slice(0, 4),
    ).flat();
    const result = png(colorPng(samples, [iccp(large)]));
    expect(result.colors!.get(0)!.changedPixels).toBe(16385);
    expect([...result.colors!.get(0)!.pixels.slice(-4)]).toEqual(
      ref8.slice(0, 4),
    );
  });
});
