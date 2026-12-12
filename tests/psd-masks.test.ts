import { afterEach, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { deflateSync } from "node:zlib";
import { writePsdBuffer, type Layer } from "ag-psd";
import { Application } from "../packages/application/dist/index.js";
import { decodePsd } from "../adapters/psd/dist/index.js";
import {
  applyChanges,
  modelBlobs,
  changeBlobs,
} from "../packages/core/dist/index.js";
import { hitTest, sampleComposite } from "../packages/renderer/dist/index.js";
import type {
  BlobRef,
  Candidate,
  Draft,
  DrawItem,
} from "../packages/contracts/dist/index.js";
import { fixture, request, success } from "./helpers.js";

const windowPsd = readFileSync(
  new URL("./fixtures/masked-window.psd", import.meta.url),
);
let f: ReturnType<typeof fixture> | undefined;
afterEach(() => {
  f?.dispose();
  f = undefined;
});
function setup() {
  const project = (f = fixture());
  const { projectId } = project.create();
  const importFile = (bytes: Buffer = windowPsd) =>
    project.execute(
      request(
        "riloom.asset.importPsd",
        { name: "双层窗", psdBase64: bytes.toString("base64") },
        { projectId, expectedDraftVersion: 0 },
      ),
    );
  const read = (ref: BlobRef) =>
    Buffer.from(
      success(
        project.execute(
          request("riloom.asset.read", { blob: ref }, { projectId }),
        ),
      ).result.data as string,
      "base64",
    );
  const applyImport = (result: ReturnType<typeof success>["result"]) =>
    success(
      project.execute(
        project.applyRequest(
          projectId,
          result.draft as Draft,
          result.candidate as Candidate,
        ),
      ),
    );
  return { project, projectId, importFile, applyImport, read };
}
function gray(
  width: number,
  height: number,
  value: (x: number, y: number) => number,
) {
  return Buffer.from(
    Array.from({ length: width * height }, (_, i) =>
      value(i % width, Math.floor(i / width)),
    ),
  );
}
function encoded(value: number) {
  return value <= 0.0031308
    ? 12.92 * value
    : 1.055 * value ** (1 / 2.4) - 0.055;
}
it("reads the PSD, three mask planes and unmodified RGBA separately after applying and reopening", () => {
  const { project, projectId, importFile, applyImport, read } = setup();
  const before = project.project(projectId);
  const result = success(importFile()).result;
  expect(project.project(projectId).stateHash).toEqual(before.stateHash);
  applyImport(result);
  project.reopen();
  const model = project.project(projectId).model;
  expect(model.formatVersion).toBe("1.3.0");
  const [document, outer, inner] = model.groups!;
  const [red, blue] = model.drawItems!;
  expect(read(document!.document!.source)).toEqual(windowPsd);
  expect(inner!.parentId).toBe(outer!.id);
  expect(blue!.parentId).toBe(inner!.id);
  const expected = [
    [outer!, 4, 3, 48, 36, 0, gray(48, 36, (x) => (x < 24 ? 255 : 128))],
    [
      inner!,
      8,
      5,
      36,
      28,
      255,
      gray(36, 28, (_, y) => (y < 14 ? 128 : y < 24 ? 64 : 0)),
    ],
    [
      blue!,
      8,
      4,
      31,
      20,
      0,
      gray(31, 20, (x, y) => (y >= 18 ? 0 : x < 12 ? 128 : 255)),
    ],
  ] as const;
  const masks = new Map<string, Uint8Array>();
  for (const [
    node,
    left,
    top,
    width,
    height,
    defaultColor,
    plane,
  ] of expected) {
    const mask = node.mask!;
    expect(mask).toMatchObject({
      left,
      top,
      width,
      height,
      defaultColor,
      density: 1,
      linked: true,
      disabled: false,
      source: document!.document!.source,
    });
    const bytes = read(mask.coverage!);
    expect(bytes.equals(plane)).toBe(true);
    masks.set(mask.coverage!.hash.digest, bytes);
    expect(modelBlobs(model)).toContainEqual(mask.coverage);
    expect(changeBlobs((result.draft as Draft).changes)).toContainEqual(
      mask.coverage,
    );
  }
  const sources = new Map(
    model.assets!.map((asset) => [
      asset.id,
      { asset, data: read(asset.pixels) },
    ]),
  );
  expect(sources.get(blue!.assetId)!.data.subarray(0, 8)).toEqual(
    Buffer.from([17, 29, 41, 0, 0, 0, 255, 128]),
  );
  const redPlane = Buffer.alloc(48 * 32 * 4),
    bluePlane = Buffer.alloc(redPlane.length);
  for (let i = 0; i < redPlane.length; i += 4) {
    redPlane.set([255, 0, 0, 255], i);
    bluePlane.set(i === 0 ? [17, 29, 41, 0] : [0, 0, 255, 128], i);
  }
  expect(sources.get(red!.assetId)!.data.equals(redPlane)).toBe(true);
  expect(sources.get(blue!.assetId)!.data.equals(bluePlane)).toBe(true);
  let maxError = 0;
  for (let y = 0; y < 48; y++)
    for (let x = 0; x < 64; x++) {
      const inside = x >= 8 && x < 56 && y >= 6 && y < 38;
      const outerValue =
        x >= 4 && x < 52 && y >= 3 && y < 39 ? (x < 28 ? 255 : 128) : 0;
      const innerValue =
        x >= 8 && x < 44 && y >= 5 && y < 33
          ? y < 19
            ? 128
            : y < 29
              ? 64
              : 0
          : 255;
      const upper =
        x >= 16 && x < 47 && y >= 10 && y < 28
          ? ((x < 28 ? 128 : 255) * 128) / (255 * 255)
          : 0;
      const alpha = inside ? (outerValue * innerValue * 192) / 255 ** 3 : 0;
      const expectedPixel = alpha
        ? [encoded(1 - upper), 0, encoded(upper), alpha]
        : [0, 0, 0, 0];
      const actual = sampleComposite(
        model.drawItems!,
        sources,
        x + 0.5,
        y + 0.5,
        model.groups,
        masks,
      );
      maxError = Math.max(
        maxError,
        ...actual.map((v, i) => Math.abs(v - expectedPixel[i]!)),
      );
      const wantedHit = alpha ? (upper ? blue!.id : red!.id) : null;
      if (
        hitTest(
          model.drawItems!,
          sources,
          x + 0.5,
          y + 0.5,
          model.groups,
          masks,
        ) !== wantedHit
      )
        throw new Error(`unexpected hit at ${x},${y}`);
    }
  expect(maxError).toBeLessThan(1e-10);

  const moved = [red!, { ...blue!, x: 8.5000001 }];
  const view = { x: 0, y: 0, scale: 1, width: 256, height: 256 };
  // The model keeps the exact edit. At screen precision the linked mask starts at 16.5.
  expect(hitTest(moved, sources, 16.5, 10.5, model.groups, masks)).toBe(
    red!.id,
  );
  expect(hitTest(moved, sources, 16, 10, model.groups, masks, view)).toBe(
    blue!.id,
  );
  expect(
    sampleComposite(moved, sources, 16, 10, model.groups, masks, view)[2],
  ).toBeGreaterThan(0);
  for (const [size, x, y] of [
    [608, 99, 123],
    [224, 36, 45],
    [432, 54, 94],
    [176, 22, 38],
  ] as const) {
    const scale = (size / 256) * 0.8,
      offset = (size - 256 * scale) / 2;
    const zoomed = { width: size, height: size, x: offset, y: offset, scale };
    const expected = size === 608 || size === 224 ? red!.id : null;
    expect(
      hitTest(model.drawItems!, sources, x, y, model.groups, masks, zoomed),
    ).toBe(expected);
    expect(
      sampleComposite(
        model.drawItems!,
        sources,
        x,
        y,
        model.groups,
        masks,
        zoomed,
      )[3],
    ).toBeCloseTo(expected ? 192 / 255 : 0, 10);
  }
  masks.delete(blue!.mask!.coverage!.hash.digest);
  expect(hitTest(model.drawItems!, sources, 20, 12, model.groups, masks)).toBe(
    red!.id,
  );
  masks.delete(outer!.mask!.coverage!.hash.digest);
  expect(
    sampleComposite(model.drawItems!, sources, 20, 12, model.groups, masks),
  ).toEqual([0, 0, 0, 0]);
});

it("checks mask provenance even on a known PSD document, and refuses a downgrade with active masks", () => {
  const { project, projectId, importFile, applyImport } = setup();
  const result = success(importFile()).result,
    draft = result.draft as Draft;
  const bad = structuredClone(draft.changes);
  const root = bad.find((c) => c.type === "addGroup" && c.after.document);
  if (root?.type !== "addGroup") throw Error("expected document");
  const blue = (result.drawings as DrawItem[]).find((d) => d.mask)!;
  root.after.mask = { ...blue.mask!, psdLayer: 2 };
  expect(
    project.save(
      projectId,
      bad,
      { expectedDraftVersion: draft.draftVersion },
      {
        draftId: draft.draftId,
        editorId: draft.editorId,
        editGeneration: draft.editGeneration + 1,
      },
    ),
  ).toMatchObject({ status: "failed", error: { code: "INVALID_INPUT" } });
  applyImport(result);
  const original = project.project(projectId).model;
  expect(() =>
    applyChanges(original, [
      { type: "setFormat", before: "1.3.0", after: "1.2.0" },
    ]),
  ).toThrow();
  const other = success(
    importFile(
      readFileSync(new URL("./fixtures/paper-boat.psd", import.meta.url)),
    ),
  ).result;
  expect(
    (other.draft as Draft).changes.some((c) => c.type === "setFormat"),
  ).toBe(false);
  applyImport(other);
  expect(project.project(projectId).model.formatVersion).toBe("1.3.0");
});
it("restores the mask planes from a backup and can undo and redo back to an unmasked project", () => {
  const { project, projectId, importFile, applyImport, read } = setup();
  applyImport(
    success(
      importFile(
        readFileSync(new URL("./fixtures/paper-boat.psd", import.meta.url)),
      ),
    ).result,
  );
  const plain = project.project(projectId).model;
  expect(plain.formatVersion).toBe("1.2.0");
  const result = success(importFile()).result;
  const draft = result.draft as Draft;
  const [upgrade, ...writes] = draft.changes;
  expect(upgrade).toEqual({
    type: "setFormat",
    before: "1.2.0",
    after: "1.3.0",
  });
  expect(
    project.save(
      projectId,
      [...writes, upgrade!],
      { expectedDraftVersion: draft.draftVersion },
      {
        draftId: draft.draftId,
        editorId: draft.editorId,
        editGeneration: draft.editGeneration + 1,
      },
    ),
  ).toMatchObject({ status: "failed", error: { code: "INVALID_INPUT" } });
  expect(project.project(projectId).model).toEqual(plain);
  applyImport(result);
  const masked = project.project(projectId);
  const ref = masked.model.drawItems!.find((d) => d.mask)!.mask!.coverage!;
  const original = read(ref);
  const workspace = { workspaceId: project.store.workspaceId };
  const { backupId } = success(
    project.execute(
      request(
        "riloom.project.backup",
        {
          projectId,
          expectedRevision: masked.revision,
          expectedStateHash: masked.stateHash,
          expectedStorageGeneration: masked.storageGeneration,
        },
        workspace,
      ),
    ),
  ).result.backup as { backupId: string };
  const travel = (direction: "undo" | "redo") => {
    const state = project.project(projectId);
    success(
      project.execute(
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
  };
  travel("undo");
  expect(project.project(projectId).model).toEqual(plain);
  const plan = success(
    project.execute(
      request("riloom.project.prepareRestore", { backupId }, workspace),
    ),
  ).result.plan as { expectedProject: object };
  success(
    project.execute(
      request(
        "riloom.project.restore",
        {
          backupId,
          directory: "restored-masks.riloom",
          expectedProject: plan.expectedProject,
        },
        workspace,
      ),
    ),
  );
  project.reopen();
  expect(project.project(projectId).model).toEqual(masked.model);
  expect(read(ref)).toEqual(original);
  travel("undo");
  travel("redo");
  expect(project.project(projectId).model).toEqual(masked.model);
  expect(read(ref)).toEqual(original);
});

it("reuses verified mask planes for edits, but verifies a different blob of the same length", () => {
  const { project, projectId, importFile, applyImport } = setup();
  applyImport(success(importFile()).result);
  const state = project.project(projectId),
    drawing = state.model.drawItems!.find((d) => d.mask)!;
  let decodes = 0;
  const app = new Application(
    project.store,
    "mask-edits",
    "mask-cursor",
    (bytes) => {
      decodes++;
      return decodePsd(bytes);
    },
  );
  const save = (mask: NonNullable<DrawItem["mask"]>, draftId: string) =>
    app.execute(
      request(
        "riloom.project.saveDraft",
        {
          draftId,
          editorId: "mask-editor",
          baseRevision: state.revision,
          baseStateHash: state.stateHash,
          editGeneration: 1,
          changes: [
            {
              type: "updateDrawItem",
              before: drawing,
              after: { ...drawing, mask },
            },
          ],
        },
        { projectId, expectedDraftVersion: 0 },
      ),
    );
  const mask = drawing.mask!;
  expect(
    save({ ...mask, disabled: true, density: 0.5 }, "edit-mask").status,
  ).toBe("succeeded");
  expect(decodes).toBe(0);
  const other = project.store
    .openProject(projectId)
    .write((tx) => tx.putBlob(Buffer.alloc(mask.coverage!.bytes, 31)));
  expect(save({ ...mask, coverage: other }, "different-plane")).toMatchObject({
    status: "failed",
    error: { code: "INVALID_INPUT" },
  });
  expect(decodes).toBe(1);
});

it("applies a pass-through group's bitmap mask once over the backdrop for normal children", () => {
  const { project, projectId, importFile, applyImport, read } = setup();
  const pixel = (r: number, g: number, b: number, a: number) => ({
    width: 1,
    height: 1,
    data: Uint8ClampedArray.of(r, g, b, a),
  });
  const bytes = writePsdBuffer(
    {
      width: 1,
      height: 1,
      children: [
        { name: "绿底", imageData: pixel(0, 255, 0, 255) },
        {
          name: "穿透",
          blendMode: "pass through",
          mask: { imageData: pixel(128, 128, 128, 255) },
          children: [
            { name: "红", imageData: pixel(255, 0, 0, 255) },
            { name: "蓝", imageData: pixel(0, 0, 255, 128) },
          ],
        },
      ],
    },
    { noBackground: true },
  );
  applyImport(success(importFile(bytes)).result);
  const model = project.project(projectId).model,
    group = model.groups!.find((g) => g.name === "穿透")!;
  expect(group.compositeMode).toBe("pass-through");
  const images = new Map(
    model.assets!.map((asset) => [
      asset.id,
      { asset, data: read(asset.pixels) },
    ]),
  );
  const ref = group.mask!.coverage!;
  const result = sampleComposite(
    model.drawItems!,
    images,
    0.5,
    0.5,
    model.groups,
    new Map([[ref.hash.digest, read(ref)]]),
  );
  const a = 128 / 255;
  for (const [i, v] of [
    encoded(a * (1 - a)),
    encoded(1 - a),
    encoded(a * a),
    1,
  ].entries())
    expect(result[i]).toBeCloseTo(v, 10);
});

function rawFile(
  channel: { compression: 0 | 1 | 2 | 3; data: Uint8Array },
  mask: NonNullable<Layer["mask"]> = {},
  duplicate = false,
) {
  const pixels = Uint8Array.of(10, 20, 30, 40, 50, 60);
  const maskChannel = { id: -2, ...channel } as const;
  const layer: Layer = {
    name: "带遮罩的图层",
    left: 3,
    top: 4,
    right: 6,
    bottom: 6,
    mask: { left: 4, top: 4, right: 7, bottom: 6, defaultColor: 0, ...mask },
    rawData: {
      large: false,
      colorMode: 3,
      bitsPerChannel: 8,
      channels: [
        { id: 0, compression: 0, data: pixels },
        { id: 1, compression: 0, data: pixels },
        { id: 2, compression: 0, data: pixels },
        maskChannel,
        ...(duplicate ? [maskChannel] : []),
      ],
    },
  };
  return writePsdBuffer(
    { width: 12, height: 12, children: [layer] },
    { noBackground: true },
  );
}
const samples = Buffer.from([0, 63, 255, 128, 17, 200]);
it.each([0, 1, 2, 3] as const)(
  "decodes mask compression %i without altering its grayscale plane",
  (compression) => {
    const coded = [
      Buffer.from([0, 63, 255, 0, 128, 17, 200, 0]),
      Buffer.from([0, 4, 0, 4, 2, 0, 63, 255, 2, 128, 17, 200]),
      deflateSync(samples),
      deflateSync(Buffer.from([0, 63, 192, 128, 145, 183])),
    ][compression]!;
    const node = decodePsd(rawFile({ compression, data: coded })).nodes[0]!;
    expect(Buffer.from(node.mask!.coverage!)).toEqual(samples);
    expect(node.mask).toMatchObject({
      left: 1,
      top: 0,
      width: 3,
      height: 2,
      linked: true,
    });
  },
);
it.each([true, false])(
  "retains placement when a linked=%s drawing is moved and honors mask density and disable",
  (linked) => {
    const { project, projectId, importFile, applyImport, read } = setup();
    applyImport(
      success(
        importFile(
          rawFile(
            { compression: 0, data: samples },
            { positionRelativeToLayer: !linked, userMaskDensity: 128 / 255 },
          ),
        ),
      ).result,
    );
    const model = project.project(projectId).model,
      original = model.drawItems![0]!,
      asset = model.assets![0]!;
    const moved = { ...original, x: 4 };
    const mask = moved.mask!;
    expect(mask).toMatchObject({
      linked,
      density: 128 / 255,
      left: linked ? 1 : 4,
      top: linked ? 0 : 4,
    });
    const sources = new Map([[asset.id, { asset, data: read(asset.pixels) }]]),
      planes = new Map([[mask.coverage!.hash.digest, read(mask.coverage!)]]);
    const at = (item: DrawItem) =>
      sampleComposite([item], sources, 6.5, 4.5, model.groups, planes)[3];
    expect(at(moved)).toBeCloseTo(
      1 - (128 / 255) * (1 - (linked ? 63 : 255) / 255),
      10,
    );
    expect(at({ ...moved, mask: { ...mask, disabled: true } })).toBe(1);
  },
);
it("handles uniform masks without an empty blob and rejects broken channels without a partial import", () => {
  const { project, projectId, importFile, applyImport, read } = setup();
  const shifted = rawFile({ compression: 0, data: samples });
  const start = shifted.indexOf(samples);
  expect(start).toBeGreaterThan(2);
  // One byte later the header would look like raw data and lose the first sample.
  shifted.writeUInt16BE(0x0100, start - 2);
  for (const bytes of [
    shifted,
    rawFile({ compression: 0, data: samples.subarray(0, 3) }),
    rawFile({ compression: 0, data: samples }, {}, true),
    rawFile({ compression: 0, data: samples }, { right: 30004, bottom: 30004 }),
  ])
    expect(importFile(bytes)).toMatchObject({
      status: "failed",
      error: { code: "INVALID_INPUT" },
    });
  expect(
    importFile(
      rawFile({ compression: 0, data: samples }, { userMaskFeather: 1 }),
    ),
  ).toMatchObject({
    status: "failed",
    error: { code: "UNSUPPORTED_FEATURE", details: { layer: "带遮罩的图层" } },
  });
  project.store.openProject(projectId).read((tx) => {
    expect(tx.drafts()).toHaveLength(0);
    expect(tx.blobs()).toHaveLength(0);
  });
  const constant = rawFile(
    { compression: 0, data: Buffer.alloc(0) },
    { left: 0, top: 0, right: 0, bottom: 0, defaultColor: 0 },
  );
  applyImport(success(importFile(constant)).result);
  const model = project.project(projectId).model,
    item = model.drawItems![0]!,
    asset = model.assets![0]!;
  expect(item.mask?.coverage).toBeUndefined();
  const source = new Map([[asset.id, { asset, data: read(asset.pixels) }]]);
  expect(sampleComposite([item], source, 4, 4, model.groups)[3]).toBe(0);
  expect(
    sampleComposite(
      [{ ...item, mask: { ...item.mask!, disabled: true } }],
      source,
      4,
      4,
      model.groups,
    )[3],
  ).toBe(1);
});
