import { createHash, randomUUID } from "node:crypto";
import { afterEach, describe, it, expect } from "vitest";
import { startService } from "../apps/service/dist/index.js";
import { RiloomClient, waitForPaintJob } from "../packages/sdk/dist/index.js";
import { PaintQueue } from "../apps/service/dist/paint-queue.js";
import { PNG } from "pngjs";
import {
  Application,
  dispatchPaintJob,
  prepareArtwork,
} from "../packages/application/dist/index.js";
import {
  rasterizeSelection,
  prepareGeometry,
} from "../packages/authoring/dist/index.js";
import { checkStoredJobs } from "../packages/storage/dist/paint.js";
import {
  type Asset,
  type Candidate,
  type BlobRef,
  type Draft,
  type PaintJob,
  type PaintResult,
  type PaintSelection,
  type CommandRequest,
  type BackupInfo,
  paintPartBytes,
} from "../packages/contracts/dist/index.js";
import { decodePng, decodePaintPng } from "../packages/image/dist/index.js";
import { localSolid } from "../adapters/image-provider/dist/index.js";
import { decodePsd } from "../adapters/psd/dist/index.js";
import { fixture, request, success, parameter } from "./helpers.js";
import { colorPsd, colorPng, iccp, profile } from "./color-fixtures.js";

const rect = (x: number, y: number, w: number, h: number) => [
  { x, y },
  { x: x + w, y },
  { x: x + w, y: y + h },
  { x, y: y + h },
];
const selection: PaintSelection = {
  editable: [rect(1, 1, 2, 1), rect(2, 2, 1, 1)],
  protected: [rect(2, 1, 1, 1)],
};
const frame = { width: 4, height: 3 };
const raw = Buffer.from(Array.from({ length: 48 }, (_, i) => i + 2));
raw.set([200, 30, 90, 1], 24);
raw.set([70, 80, 90, 0], 32);
const filled = Buffer.alloc(48, Buffer.from([255, 0, 0, 255]));
const expected = Buffer.from(raw);
for (const n of [5, 10]) expected.set([255, 0, 0, 255], n * 4);
function image(pixels = raw, width = 4, height = 3, depth: 8 | 16 = 8) {
  return PNG.sync.write(
    Object.assign(new PNG(), {
      width,
      height,
      data: Buffer.from(Uint8Array.from(pixels).buffer),
      gamma: 0,
    }),
    { bitDepth: depth },
  );
}
let f: ReturnType<typeof fixture> | undefined;
afterEach(() => {
  f?.dispose();
  f = undefined;
});
function setup(bytes = image(), psd = false) {
  const test = (f = fixture()),
    { projectId } = test.create();
  const state = () => test.project(projectId);
  const command = (
    name: string,
    args: Record<string, unknown>,
    version?: number,
  ) =>
    request("riloom." + name, args, {
      projectId,
      expectedStorageGeneration: state().storageGeneration,
      ...(version === undefined ? {} : { expectedDraftVersion: version }),
    });
  const run = (name: string, args: Record<string, unknown>, version?: number) =>
    success(test.execute(command(name, args, version))).result;
  const apply = (result: Record<string, unknown>) =>
    success(
      test.execute({
        ...test.applyRequest(
          projectId,
          result.draft as Draft,
          result.candidate as Candidate,
        ),
        expectedStorageGeneration: state().storageGeneration,
      }),
    );
  const imported = run(
    psd ? "asset.importPsd" : "asset.import",
    {
      name: "绘画",
      [psd ? "psdBase64" : "pngBase64"]: bytes.toString("base64"),
    },
    0,
  );
  apply(imported);
  const drawing = state().model.drawItems![0]!;
  const item = { ...drawing, x: -2, y: 5 },
    shared = { ...item, id: "B", orderToken: "other" };
  test.apply(projectId, [
    { type: "updateDrawItem", before: drawing, after: item },
    { type: "addDrawItem", after: shared },
  ]);
  const prepareArgs = (id = item.id) => ({
    sourceRevision: state().revision,
    sourceStateHash: state().stateHash,
    drawItemId: id,
    editorId: "paint-test",
  });
  const prepare = (range = selection, id = item.id) =>
    run("authoring.paint.prepare", { ...prepareArgs(id), selection: range })
      .draft as Draft;
  const get = (draft: Draft) =>
    run("project.getDraft", { draftId: draft.draftId });
  const register = (draft: Draft, png = image(filled)) =>
    run(
      "authoring.paint.register",
      { draftId: draft.draftId, pngBase64: png.toString("base64") },
      draft.draftVersion,
    ).returnAssetRef as BlobRef;
  const receive = (draft: Draft, ref: BlobRef) =>
    command(
      "authoring.paint.receive",
      { draftId: draft.draftId, returnAssetRef: ref },
      draft.draftVersion,
    );
  const discard = (draft: Draft) =>
    command(
      "project.discardDraft",
      { draftId: draft.draftId },
      draft.draftVersion,
    );
  const read = (blob: BlobRef) =>
    Buffer.from(run("asset.read", { blob }).data as string, "base64");
  const history = (direction: "undo" | "redo") => {
    const s = state();
    return success(
      test.execute({
        ...command("project." + direction, {
          undoGroupId: direction === "undo" ? s.undoGroupId : s.redoGroupId,
        }),
        expectedRevision: s.revision,
        expectedStateHash: s.stateHash,
        expectedHistoryVersion: s.historyVersion,
      }),
    );
  };
  const jobRequest = (draft: Draft) =>
    command(
      "authoring.paint.run",
      {
        draftId: draft.draftId,
        provider: {
          id: "local-solid",
          version: "1.0.0",
          color: { r: 255, g: 0, b: 0, a: 255 },
        },
        authorizedInputs: {
          editImageRef: draft.paintPreparation!.editImageRef,
        },
        budget: { maxPixels: 12, maxCost: 0, timeoutMs: 20000 },
      },
      draft.draftVersion,
    );
  const job = (jobId: string) => run("job.get", { jobId }).job as PaintJob;
  const cancel = (j: PaintJob) => ({
    ...command("job.cancel", { jobId: j.jobId }),
    expectedJobVersion: j.jobVersion,
  });
  function backup() {
    const s = state();
    return success(
      test.execute(
        request(
          "riloom.project.backup",
          {
            projectId,
            expectedRevision: s.revision,
            expectedStateHash: s.stateHash,
            expectedStorageGeneration: s.storageGeneration,
          },
          { workspaceId: test.store.workspaceId },
        ),
      ),
    ).result.backup as BackupInfo;
  }
  function restore(info: BackupInfo) {
    const s = state();
    success(
      test.execute(
        request(
          "riloom.project.restore",
          {
            backupId: info.backupId,
            directory: "restored.riloom",
            expectedProject: {
              revision: s.revision,
              stateHash: s.stateHash,
              storageGeneration: s.storageGeneration,
            },
          },
          { workspaceId: test.store.workspaceId },
        ),
      ),
    );
    test.reopen();
  }
  return {
    test,
    projectId,
    state,
    command,
    run,
    item,
    shared,
    prepare,
    prepareArgs,
    get,
    register,
    receive,
    discard,
    read,
    apply,
    history,
    jobRequest,
    job,
    cancel,
    backup,
    restore,
  };
}
describe("T02 full-frame work and protection", () => {
  it("includes centers on either side of a decimal diagonal without widening it", () => {
    const size = { width: 2, height: 1 };
    for (const [a, b] of [
      [0.1, 0.9],
      [0.01, 0.54],
      [1e-7, 0.8],
      [0.125, 0.875],
    ] as const) {
      for (const left of [false, true]) {
        for (const dx of [-Number.EPSILON, 0, Number.EPSILON]) {
          // The diagonal is x = y + dx. Its side at (0.5,0.5) is known
          // without computing a floating-point intersection.
          const triangle = [
            { x: a + dx, y: a },
            { x: b + dx, y: b },
            left ? { x: a + dx, y: b } : { x: b + dx, y: a },
          ];
          const included = left ? dx >= 0 : dx <= 0;
          for (const points of [triangle, triangle.toReversed()]) {
            const masks = rasterizeSelection(size, {
              editable: [points],
              protected: [points],
            });
            expect([...masks.editable]).toEqual([Number(included), 0]);
            expect(masks.protected).toEqual(masks.editable);
          }
        }
      }
    }
    const antiDiagonal = [
      { x: 0.9, y: 0.1 },
      { x: 0.1, y: 0.9 },
      { x: 0.9, y: 0.9 },
    ];
    expect([
      ...rasterizeSelection(size, { editable: [antiDiagonal], protected: [] })
        .editable,
    ]).toEqual([1, 0]);
  });
  it("uses pixel centers, closed boundaries and even-odd holes in source texels", () => {
    const masks = rasterizeSelection(frame, {
      editable: [rect(0.5, 0.5, 3, 2), rect(1, 1, 2, 1)],
      protected: [
        [
          { x: 0, y: 0 },
          { x: 2, y: 0 },
          { x: 0, y: 2 },
        ],
      ],
    });
    expect([...masks.editable]).toEqual([1, 1, 1, 1, 1, 0, 0, 1, 1, 1, 1, 1]);
    expect([...masks.protected]).toEqual([1, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0]);
    const bow = rasterizeSelection(frame, {
      editable: [
        [
          { x: 0, y: 0 },
          { x: 3, y: 3 },
          { x: 0, y: 3 },
          { x: 3, y: 0 },
        ],
      ],
      protected: [],
    });
    expect([...bow.editable]).toEqual([1, 1, 1, 0, 0, 1, 0, 0, 1, 1, 1, 0]);
  });
  it("publishes one immutable preparation, keeps hidden RGB, changes only A, restores all references and undoes the upgrade", () => {
    const t = setup(),
      before = t.state();
    const draft = t.prepare(),
      prep = draft.paintPreparation!;
    expect(draft).toMatchObject({
      kind: "paint",
      draftVersion: 1,
      draftStatus: "editing",
      changes: [],
    });
    expect(prep).toMatchObject({
      frame: { ...frame, x: -2, y: 5 },
      editablePixels: 2,
      protectedPixels: 1,
      output: { format: "rgba8", colorSpace: "srgb" },
    });
    expect([...t.read(prep.editableMaskRef)]).toEqual([
      0, 0, 0, 0, 0, 1, 1, 0, 0, 0, 1, 0,
    ]);
    expect([...t.read(prep.protectedMaskRef)]).toEqual([
      0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0,
    ]);
    const preview = PNG.sync.read(t.read(prep.selectionPreviewRef));
    expect(preview.data[3]).toBe(0);
    expect(preview.data.subarray(20, 24)).not.toEqual(
      preview.data.subarray(24, 28),
    );
    expect(PNG.sync.read(t.read(prep.editImageRef)).data).toEqual(raw);
    const returned = t.register(draft);
    t.test.reopen();
    const input = t.receive(draft, returned);
    const receipt = success(t.test.execute(input)),
      result = receipt.result;
    expect(t.test.execute(input)).toEqual(receipt);
    expect(result.paintResult).toMatchObject({
      changedPixels: 2,
      protectedChanges: 1,
      outsideChanges: 9,
    });
    const candidate = result.candidate as Candidate;
    expect(candidate.changes.map((c) => c.type)).toEqual([
      "setFormat",
      "addAsset",
      "updateDrawItem",
    ]);
    expect(candidate).toMatchObject({
      draftVersion: 2,
      sourceRevision: before.revision,
    });
    expect(t.state().revision).toBe(before.revision);
    expect(t.get(draft).candidate).toEqual(candidate);
    const asset = result.asset as Asset;
    expect(t.read(asset.pixels)).toEqual(expected);
    expect(PNG.sync.read(t.read(asset.source)).data).toEqual(expected);
    const diff = PNG.sync.read(t.read(result.differenceRef as BlobRef)).data;
    expect(diff.subarray(20, 24)).toEqual(preview.data.subarray(20, 24));
    expect(diff.subarray(24, 28)).toEqual(preview.data.subarray(24, 28));
    expect(diff.subarray(32, 36)).not.toEqual(diff.subarray(24, 28));
    expect(t.test.execute(t.discard(draft)).error?.code).toBe(
      "REVISION_CONFLICT",
    );
    t.apply(result);
    const after = t.state();
    expect(after.model.drawItems).toEqual([
      { ...t.item, assetId: asset.id },
      t.shared,
    ]);
    expect(after.model.assets).toEqual([...before.model.assets!, asset]);
    expect(after.model.formatVersion).toBe("1.5.0");
    expect(t.test.execute(input)).toEqual(receipt);
    t.history("undo");
    expect(t.state().model).toEqual(before.model);
    const snapshot = t.backup();
    t.restore(snapshot);
    expect(t.read(returned)).toEqual(image(filled));
    expect(t.read(asset.pixels)).toEqual(expected);
    expect(t.test.execute(input)).toEqual(receipt);
    t.history("redo");
    expect(t.state().model).toEqual(after.model);
    t.history("undo");
    expect(t.state().model).toEqual(before.model);
  });
  it("round trips RGBA16 low bits in native working precision and rejects RGBA8 and wrong color", () => {
    const original = Buffer.from(
      Array.from({ length: 96 }, (_, i) => (i * 37 + 1) % 255),
    );
    original.writeUInt16LE(0, 70);
    original.writeUInt16LE(1, 54);
    const returned = Buffer.alloc(
      96,
      Buffer.from([133, 56, 14, 87, 92, 34, 65, 194]),
    );
    const t = setup(image(original, 4, 3, 16));
    const draft = t.prepare();
    expect(
      decodePng(t.read(draft.paintPreparation!.editImageRef)).pixels,
    ).toEqual(original);
    const invalid = t.receive(draft, t.register(draft));
    expect(t.test.execute(invalid)).toMatchObject({
      status: "failed",
      result: {},
      error: {
        code: "INVALID_INPUT",
        details: { actual: { bitDepth: 8 }, expected: { bitDepth: 16 } },
      },
    });
    const result = success(
      t.test.execute(
        t.receive(draft, t.register(draft, image(returned, 4, 3, 16))),
      ),
    ).result;
    const wanted = Buffer.from(original);
    for (const i of [5, 10]) returned.copy(wanted, i * 8, i * 8, i * 8 + 8);
    expect(t.read((result.asset as Asset).pixels)).toEqual(wanted);
    expect(decodePng(t.read(result.finalImageRef as BlobRef)).pixels).toEqual(
      wanted,
    );
    expect(() =>
      decodePaintPng(colorPng([70, 45, 64, 3], [iccp(profile("p3"))])),
    ).toThrow(/sRGB/);
    expect(() => decodePaintPng(colorPng([1, 2, 3], [], 8, 2))).toThrow(/RGBA/);
  });
  it("exports the ICC working pixels, preserves PSD hierarchy, masks and originals", () => {
    const t = setup(colorPsd(), true);
    const before = t.state().model;
    const asset = before.assets!.find((a) => a.id === t.item.assetId)!;
    const draft = t.prepare({ editable: [rect(0, 0, 1, 1)], protected: [] });
    const working = t.read(asset.working!.pixels);
    expect(t.read(asset.pixels)).not.toEqual(working);
    expect(
      PNG.sync.read(t.read(draft.paintPreparation!.editImageRef)).data,
    ).toEqual(working);
    const returned = t.register(draft, image(filled.subarray(0, 8), 2, 1));
    const result = success(t.test.execute(t.receive(draft, returned))).result;
    const derived = result.asset as Asset;
    expect(t.read(derived.pixels).subarray(4)).toEqual(working.subarray(4));
    t.apply(result);
    const after = t.state().model;
    expect(after.groups).toEqual(before.groups);
    expect(after.drawItems).toEqual(
      before.drawItems!.map((d) =>
        d.id === t.item.id ? { ...d, assetId: derived.id } : d,
      ),
    );
    t.history("undo");
    expect(t.state().model).toEqual(before);
  });
  it("keeps a registered return on dimension failure and refuses stale, forged and mismatched inputs", () => {
    const t = setup(),
      draft = t.prepare(),
      before = t.state();
    const bad = t.register(draft, image(raw.subarray(0, 36), 3, 3));
    const wrong = t.receive(draft, bad);
    const receipt = t.test.execute(wrong);
    expect(receipt).toMatchObject({
      status: "failed",
      result: {},
      artifactRefs: [],
      error: {
        code: "INVALID_INPUT",
        details: { actual: { width: 3 }, expected: { width: 4 } },
      },
    });
    expect(t.test.execute(wrong)).toEqual(receipt);
    expect(t.get(draft)).toMatchObject({ draft, returnAssetRefs: [bad] });
    const other = t.prepare(),
      valid = t.register(other);
    expect(t.test.execute(t.receive(draft, valid)).error?.code).toBe(
      "INVALID_INPUT",
    );
    expect(() =>
      t.test.execute({
        ...wrong,
        arguments: { ...wrong.arguments, returnAssetRef: valid },
      }),
    ).toThrow(expect.objectContaining({ code: "REQUEST_ID_REUSED" }));
    expect(
      t.test.execute(
        t.command("project.prepareDraft", { draftId: draft.draftId }, 1),
      ).error?.code,
    ).toBe("INVALID_INPUT");
    expect(
      t.test.save(
        t.projectId,
        [],
        { expectedDraftVersion: 1 },
        { draftId: draft.draftId, editorId: draft.editorId, editGeneration: 2 },
      ).error?.code,
    ).toBe("INVALID_INPUT");
    expect(
      t.test.execute(
        t.command(
          "asset.import",
          {
            name: "bad",
            draftId: draft.draftId,
            pngBase64: image().toString("base64"),
          },
          1,
        ),
      ).error?.code,
    ).toBe("INVALID_INPUT");
    const result = success(t.test.execute(t.receive(other, valid))).result;
    expect(
      t.test.save(t.projectId, (result.candidate as Candidate).changes).error
        ?.code,
    ).toBe("INVALID_INPUT");
    const replacement = t.register(draft);
    const input = t.receive(draft, replacement);
    const received = success(t.test.execute(input));
    expect(() =>
      t.test.execute({
        ...input,
        arguments: { ...input.arguments, returnAssetRef: bad },
      }),
    ).toThrow(expect.objectContaining({ code: "REQUEST_ID_REUSED" }));
    expect(t.test.execute(t.receive(draft, replacement)).error?.code).toBe(
      "REVISION_CONFLICT",
    );
    expect(t.test.execute(input)).toEqual(received);
    expect(t.state().revision).toBe(before.revision);
  });
  it("tracks geometry dependencies in paint conflicts without changing the mesh, shared drawing or protected texels", () => {
    const t = setup();
    const stale = t.prepare(),
      returnRef = t.register(stale);
    const add = prepareGeometry(t.state().model, [
      {
        op: "grid",
        drawItemId: t.item.id,
        meshId: "wing",
        columns: 2,
        rows: 2,
      },
      {
        op: "replaceController",
        controller: {
          id: "arm",
          name: "翼根",
          algorithm: "riloom.deformation/1",
          kernel: "riloom.binary64/1",
          mode: "rotate",
          binding: [1, 0, 0, 1, 0, 0],
          angle: 45,
          pivot: [0, 0],
          translation: [0, 0],
          keyforms: [],
        },
      },
      { op: "reparent", id: "wing", parent: "arm" },
    ]);
    t.test.apply(t.projectId, add.changes);
    expect(t.test.execute(t.receive(stale, returnRef))).toMatchObject({
      error: {
        code: "REVISION_CONFLICT",
        details: { sourceChanges: ["网格和控制"] },
      },
    });
    const bound = t.prepare(),
      next = t.register(bound);
    const before = t.state().model.controllers![0]!;
    if (before.mode !== "rotate") throw new Error();
    t.test.apply(t.projectId, [
      { type: "replaceController", before, after: { ...before, angle: 135 } },
    ]);
    expect(t.get(bound).sourceChanges).toEqual(["网格和控制"]);
    expect(t.test.execute(t.receive(bound, next)).error?.code).toBe(
      "REVISION_CONFLICT",
    );
    const ready = t.prepare(),
      original = t.state().model;
    const revised = success(
      t.test.execute(t.receive(ready, t.register(ready))),
    ).result;
    t.apply(revised);
    const model = t.state().model;
    expect(model.formatVersion).toBe("1.6.0");
    expect(model.meshes).toEqual(original.meshes);
    expect(model.controllers).toEqual(original.controllers);
    expect(model.drawItems![1]).toEqual(t.shared);
    expect(t.read((revised.asset as Asset).pixels)).toEqual(expected);
    expect(t.read(model.assets![0]!.pixels)).toEqual(raw);
    t.history("undo");
    expect(t.state().model).toEqual(original);
    t.history("redo");
    const backup = t.backup();
    t.restore(backup);
    expect(t.state().model).toEqual(model);
  });
  it("keeps both drafts across a conflict and reuses only an unchanged source", () => {
    const t = setup();
    const first = t.prepare(),
      second = t.prepare(selection, t.shared.id),
      third = t.prepare();
    const a = success(
      t.test.execute(t.receive(first, t.register(first))),
    ).result;
    const b = success(
      t.test.execute(t.receive(second, t.register(second))),
    ).result;
    const currentB = b.draft as Draft;
    const registered = t.register(third);
    t.apply(a);
    const stale = t.test.applyRequest(
      t.projectId,
      currentB,
      b.candidate as Candidate,
    );
    expect(t.test.execute(stale).error?.code).toBe("REVISION_CONFLICT");
    expect(t.get(second)).toMatchObject({
      candidate: b.candidate,
      draft: b.draft,
      sourceChanges: [],
    });
    const ref = b.returnAssetRef as BlobRef;
    const next = t.run("authoring.paint.prepare", {
      ...t.prepareArgs(t.shared.id),
      reuse: { draftId: second.draftId, draftVersion: 2, returnAssetRef: ref },
    }).draft as Draft;
    expect(next.draftId).not.toEqual(second.draftId);
    expect(next.paintPreparation!.editImageRef).toEqual(
      second.paintPreparation!.editImageRef,
    );
    expect(next.baseRevision).toBe(t.state().revision);
    t.apply(success(t.test.execute(t.receive(next, ref))).result);
    expect(t.state().model.drawItems!.map((d) => d.assetId)).toEqual([
      (a.asset as Asset).id,
      expect.not.stringMatching(t.shared.assetId),
    ]);
    expect(t.test.execute(t.receive(third, registered))).toMatchObject({
      error: {
        code: "REVISION_CONFLICT",
        details: { sourceChanges: expect.arrayContaining(["源素材"]) },
      },
    });
    expect(t.get(third)).toMatchObject({
      draft: third,
      returnAssetRefs: [registered],
    });
    expect(
      t.test.execute(
        t.command("authoring.paint.prepare", {
          ...t.prepareArgs(),
          reuse: {
            draftId: third.draftId,
            draftVersion: 1,
            returnAssetRef: registered,
          },
        }),
      ).error?.code,
    ).toBe("REVISION_CONFLICT");
    const fresh = t.prepare({ editable: [rect(0, 0, 1, 1)], protected: [] });
    expect(fresh.paintPreparation!.sourceAssetId).toBe((a.asset as Asset).id);
    expect(t.get(fresh).returnAssetRefs).toEqual([]);
    t.apply(
      success(t.test.execute(t.receive(fresh, t.register(fresh, image(raw)))))
        .result,
    );
    t.backup();
  });
  it("publishes the return, draft version and candidate together on both sides of interruption and discard", () => {
    const t = setup(),
      draft = t.prepare(),
      ref = t.register(draft),
      input = t.receive(draft, ref);
    const interrupt = (command: CommandRequest) => {
      t.test.reopen({
        checkpoint: (stage) => {
          if (stage === "before-project-commit") throw new Error("interrupted");
        },
      });
      expect(() => t.test.execute(command)).toThrow("interrupted");
      t.test.reopen();
      expect(
        t.test.store
          .openProject(t.projectId)
          .read((tx) => tx.receipt(command.requestId)),
      ).toBeNull();
    };
    interrupt(input);
    expect(t.get(draft)).toMatchObject({ draft, returnAssetRefs: [ref] });
    const received = success(t.test.execute(input));
    t.test.reopen();
    expect(t.test.execute(input)).toEqual(received);
    const saved = received.result.draft as Draft,
      candidate = received.result.candidate as Candidate;
    const discard = t.discard(saved);
    interrupt(discard);
    expect(t.get(saved).draft).toEqual(saved);
    const abandoned = success(t.test.execute(discard));
    t.test.reopen();
    expect(t.test.execute(discard)).toEqual(abandoned);
    expect(t.test.execute(input)).toEqual(received);
    expect(t.test.execute(t.receive(saved, ref)).error?.code).toBe(
      "REVISION_CONFLICT",
    );
    expect(
      t.test.execute(t.test.applyRequest(t.projectId, saved, candidate)).error
        ?.code,
    ).toBe("REVISION_CONFLICT");
    expect(t.get(saved).draft).toMatchObject({
      draftVersion: 3,
      draftStatus: "discarded",
    });
    t.backup();
  });
  it("fences late worker results and shares one in-flight computation per fixed request", async () => {
    const t = setup();
    const app = new Application(t.test.store, "test", "key", decodePsd);
    for (const concurrent of ["discard", "edit"]) {
      const draft = t.prepare(),
        input = t.receive(draft, t.register(draft));
      let runs = 0;
      const task = () =>
        app.executeWithWorker(
          input,
          async (work) => {
            runs++;
            if (concurrent === "discard")
              success(t.test.execute(t.discard(draft)));
            else
              t.test.apply(t.projectId, [
                { type: "addParameter", after: parameter() },
              ]);
            return prepareArtwork(work, decodePsd);
          },
          () => {},
        );
      const [a, b] = await Promise.all([task(), task()]);
      expect(runs).toBe(1);
      expect(a).toEqual(b);
      expect(a).toMatchObject({
        status: "failed",
        result: {},
        error: { code: "REVISION_CONFLICT" },
      });
      expect(t.get(draft).candidate).toBeUndefined();
      expect(t.state().model.assets).toHaveLength(1);
    }
  });
  it("validates whole-file digests and restores staged bytes without acknowledging a partial return", () => {
    const t = setup(),
      draft = t.prepare();
    const bytes = Buffer.alloc(paintPartBytes + 7, 19);
    const ref = {
      hash: {
        algorithm: "sha256",
        digest: createHash("sha256").update(bytes).digest("hex"),
      },
      bytes: bytes.length,
    };
    const send = (offset: number, source: Buffer) =>
      t.command(
        "authoring.paint.register",
        {
          draftId: draft.draftId,
          upload: { ref, offset },
          pngBase64: source.toString("base64"),
        },
        1,
      );
    const head = send(0, bytes.subarray(0, paintPartBytes)),
      tail = send(paintPartBytes, bytes.subarray(paintPartBytes));
    expect(t.test.execute(tail).error?.code).toBe("REVISION_CONFLICT");
    const first = success(t.test.execute(head));
    expect(first.result.returnAssetRef).toBeUndefined();
    t.test.reopen();
    expect(t.test.execute(head)).toEqual(first);
    expect(
      t.test.execute(send(paintPartBytes, Buffer.alloc(7))).error?.code,
    ).toBe("INVALID_INPUT");
    expect(t.get(draft).returnAssetRefs).toEqual([]);
    const end = success(t.test.execute({ ...tail, requestId: randomUUID() }));
    expect(end.result.returnAssetRef).toEqual(ref);
    expect(
      t.test.store
        .openProject(t.projectId)
        .read((tx) =>
          Buffer.from(tx.readBlob(end.result.returnAssetRef as BlobRef)).equals(
            bytes,
          ),
        ),
    ).toBe(true);
  });
});

describe("T02 optional local provider", () => {
  const provider: Parameters<typeof dispatchPaintJob>[3] = async (work) => {
    const computed = prepareArtwork(work, decodePsd, localSolid);
    if (!("kind" in computed) || computed.kind !== "paint-assembly")
      throw new Error("missing assembly");
    return computed;
  };
  it.each([8, 16] as const)(
    "keeps RGBA%i boundary samples in both return paths",
    async (depth) => {
      const original =
        depth === 8
          ? Buffer.from([200, 30, 90, 1, 70, 80, 90, 0])
          : Buffer.from([
              200, 12, 30, 29, 90, 9, 1, 0, 70, 28, 80, 21, 90, 39, 0, 0,
            ]);
      const red = Buffer.from(
        depth === 8 ? [255, 0, 0, 255] : [255, 255, 0, 0, 0, 0, 255, 255],
      );
      const t = setup(image(original, 2, 1, depth));
      const expectedPixels = Buffer.concat([
        original.subarray(0, red.length),
        red,
      ]);
      const range = {
        editable: [rect(0, 0, 2, 1)],
        protected: [
          [
            { x: 0.1, y: 0.1 },
            { x: 0.9, y: 0.9 },
            { x: 0.9, y: 0.1 },
          ],
        ],
      };
      for (const local of [false, true]) {
        const draft = t.prepare(range);
        expect([...t.read(draft.paintPreparation!.protectedMaskRef)]).toEqual([
          1, 0,
        ]);
        if (local) {
          const id = t.test.execute(t.jobRequest(draft)).result.jobId as string;
          await dispatchPaintJob(t.test.store, t.projectId, id, provider);
          expect(t.job(id).status).toBe("succeeded");
        } else {
          const ref = t.register(
            draft,
            image(Buffer.concat([red, red]), 2, 1, depth),
          );
          success(t.test.execute(t.receive(draft, ref)));
        }
        const saved = t.get(draft);
        const result = (saved.draft as Draft).paintResult!;
        expect(result).toMatchObject({
          changedPixels: 1,
          protectedChanges: 1,
          outsideChanges: 0,
        });
        expect([...PNG.sync.read(t.read(result.differenceRef)).data]).toEqual([
          246, 161, 44, 255, 16, 174, 153, 255,
        ]);
        t.apply(saved);
        const model = t.state().model;
        const assetId = model.drawItems!.find(
          (d) => d.id === t.item.id,
        )!.assetId;
        expect(
          t.read(model.assets!.find((a) => a.id === assetId)!.pixels),
        ).toEqual(expectedPixels);
        t.history("undo");
      }
    },
  );
  it("checks each authorized input and budget and reuses an accepted operation across service restart", async () => {
    const t = setup(),
      draft = t.prepare(),
      input = t.jobRequest(draft);
    const attempt = (extra: Record<string, unknown>) => ({
      ...input,
      requestId: randomUUID(),
      arguments: { ...input.arguments, ...extra },
    });
    expect(
      t.test.execute(
        attempt({
          authorizedInputs: {
            editImageRef: draft.paintPreparation!.selectionPreviewRef,
          },
        }),
      ).error?.code,
    ).toBe("PERMISSION_DENIED");
    expect(
      t.test.execute(
        attempt({ budget: { maxPixels: 11, timeoutMs: 10000, maxCost: 0 } }),
      ).error?.code,
    ).toBe("RESOURCE_LIMIT");
    expect(() =>
      t.test.execute(
        attempt({ budget: { maxPixels: 12, timeoutMs: 10000, maxCost: 1 } }),
      ),
    ).toThrow();
    const accepted = t.test.execute(input);
    expect(accepted.status).toBe("accepted");
    const jobId = accepted.result.jobId as string;
    expect(t.test.store.projectsWithPaintJobs()).toContain(t.projectId);
    t.test.reopen();
    expect(t.test.execute(input)).toEqual(accepted);
    await dispatchPaintJob(t.test.store, t.projectId, jobId, provider, true);
    const complete = t.job(jobId);
    expect(complete).toMatchObject({
      status: "succeeded",
      jobVersion: 3,
      attempts: 1,
      result: { changedPixels: 2, protectedChanges: 1, outsideChanges: 9 },
    });
    expect(
      t.test.execute(t.cancel(accepted.result.job as PaintJob)).error?.code,
    ).toBe("REVISION_CONFLICT");
    expect(t.test.execute(t.cancel(complete)).result.job).toEqual(complete);
    expect(t.test.execute(input)).toEqual(accepted);
    const saved = t.get(draft);
    const result = saved.draft as Draft;
    expect(result.paintResult).toEqual(complete.result);
    expect(
      PNG.sync.read(t.read(result.paintResult!.finalImageRef)).data,
    ).toEqual(expected);
    t.apply(saved);
    const backup = t.backup();
    t.restore(backup);
    expect(t.job(jobId)).toEqual(complete);
    expect(t.test.store.projectsWithPaintJobs()).toEqual([]);
  });
  it("checks successful jobs against their own candidate even after later returns", async () => {
    const t = setup(),
      draft = t.prepare();
    const id = t.test.execute(t.jobRequest(draft)).result.jobId as string;
    await dispatchPaintJob(t.test.store, t.projectId, id, provider);
    const job = t.job(id);
    expect(job.status).toBe("succeeded");
    const result = job.result!;
    const v2 = t.get(draft).draft as Draft;
    const blue = image(Buffer.alloc(48, Buffer.from([0, 0, 255, 255])));
    const next = success(
      t.test.execute(t.receive(v2, t.register(v2, blue))),
    ).result;
    const later = next.paintResult as PaintResult;
    expect(later.candidateId).not.toBe(result.candidateId);
    const store = t.test.store.openProject(t.projectId);
    const replace = (value: PaintJob) =>
      store.write((tx) => tx.savePaintJob(value));
    const missing = {
      ...result.finalImageRef,
      hash: { ...result.finalImageRef.hash, digest: "c".repeat(64) },
    };
    replace({ ...job, result: { ...result, finalImageRef: missing } });
    expect(() => t.backup()).toThrow(/DATA_CORRUPT/);
    const verify = () => store.read((tx) => checkStoredJobs(tx, t.projectId));
    for (const patch of [
      { finalImageRef: later.finalImageRef },
      { returnAssetRef: later.returnAssetRef },
      { differenceRef: v2.paintPreparation!.selectionPreviewRef },
      { jobId: randomUUID() },
      { ...later, jobId: id },
    ]) {
      replace({ ...job, result: { ...result, ...patch } });
      expect(verify).toThrow(expect.objectContaining({ code: "DATA_CORRUPT" }));
    }
    replace({ ...job, draftVersion: 2, result: { ...later, jobId: id } });
    expect(verify).toThrow(expect.objectContaining({ code: "DATA_CORRUPT" }));
    replace(job);
    t.apply(next);
    t.restore(t.backup());
    expect(t.job(id)).toEqual(job);
    expect(PNG.sync.read(t.read(result.finalImageRef)).data).toEqual(expected);
    expect((t.get(draft).draft as Draft).paintResult).toEqual(later);
    expect(
      PNG.sync.read(t.read(later.finalImageRef)).data.subarray(20, 24),
    ).toEqual(Buffer.from([0, 0, 255, 255]));
  });
  it.each(["cancel", "discard"])(
    "rejects a late provider response after %s before marking the worker stopped",
    async (action) => {
      const t = setup(),
        draft = t.prepare();
      const receipt = t.test.execute(t.jobRequest(draft));
      const jobId = receipt.result.jobId as string;
      const before = t.test.store
        .openProject(t.projectId)
        .read((tx) => tx.blobs());
      await dispatchPaintJob(
        t.test.store,
        t.projectId,
        jobId,
        async (...args) => {
          const current = t.job(jobId);
          expect(current.status).toBe("running");
          const op = action === "cancel" ? t.cancel(current) : t.discard(draft);
          const result = success(t.test.execute(op));
          expect(t.test.execute(op)).toEqual(result);
          expect(t.job(jobId).status).toBe("cancelling");
          return provider(...args);
        },
      );
      expect(t.job(jobId)).toMatchObject({
        status: "cancelled",
        cancelGeneration: 1,
      });
      expect(
        t.test.store.openProject(t.projectId).read((tx) => tx.blobs()),
      ).toEqual(before);
      expect(t.get(draft).candidate).toBeUndefined();
      expect(t.get(draft).returnAssetRefs).toEqual([]);
    },
  );
  it("retains a completed provider return after a concurrent edit and reuses it on the current revision", async () => {
    const t = setup(),
      draft = t.prepare();
    const jobId = t.test.execute(t.jobRequest(draft)).result.jobId as string;
    await dispatchPaintJob(
      t.test.store,
      t.projectId,
      jobId,
      async (...args) => {
        const output = await provider(...args);
        t.test.apply(t.projectId, [
          { type: "addParameter", after: parameter() },
        ]);
        return output;
      },
    );
    const job = t.job(jobId),
      detail = t.get(draft);
    expect(job).toMatchObject({
      status: "failed",
      error: { code: "REVISION_CONFLICT" },
    });
    const ref = job.error!.details.returnAssetRef as BlobRef;
    expect(detail.returnAssetRefs).toEqual([ref]);
    expect(detail.candidate).toBeUndefined();
    expect(detail.draft).toEqual(draft);
    const next = t.run("authoring.paint.prepare", {
      ...t.prepareArgs(),
      reuse: { draftId: draft.draftId, draftVersion: 1, returnAssetRef: ref },
    }).draft as Draft;
    t.apply(success(t.test.execute(t.receive(next, ref))).result);
    expect(t.state().model.parameters).toEqual([parameter()]);
    t.backup();
  });
  it("preserves deadlines on explicit retries, stops queued work and never accepts an old job version", async () => {
    const t = setup(),
      draft = t.prepare();
    const jobId = t.test.execute(t.jobRequest(draft)).result.jobId as string;
    const queued = t.job(jobId);
    await dispatchPaintJob(t.test.store, t.projectId, jobId, async () => {
      throw new Error("provider stopped");
    });
    const failed = t.job(jobId);
    expect(failed.status).toBe("failed");
    const resume = {
      ...t.command("job.resume", { jobId }),
      expectedJobVersion: failed.jobVersion,
    };
    const result = success(t.test.execute(resume));
    expect(t.test.execute(resume)).toEqual(result);
    expect(
      t.test.execute({ ...resume, requestId: randomUUID() }).error?.code,
    ).toBe("REVISION_CONFLICT");
    expect(t.job(jobId)).toMatchObject({
      deadline: queued.deadline,
      status: "queued",
      attempts: 1,
    });
    success(t.test.execute(t.cancel(t.job(jobId))));
    let calls = 0;
    await dispatchPaintJob(
      t.test.store,
      t.projectId,
      jobId,
      async (...args) => {
        calls++;
        return provider(...args);
      },
    );
    expect(calls).toBe(0);
    expect(t.job(jobId).status).toBe("cancelled");
    const terminal = success(
      t.test.execute({
        ...t.command("job.resume", { jobId }),
        expectedJobVersion: t.job(jobId).jobVersion,
      }),
    );
    expect((terminal.result.job as PaintJob).status).toBe("cancelled");
  });
  it("rejects a job completion from the replaced storage and keeps the backup's original authorization isolated", async () => {
    const t = setup(),
      draft = t.prepare();
    const jobId = t.test.execute(t.jobRequest(draft)).result.jobId as string;
    const saved = t.backup(),
      previous = t.state().storageGeneration;
    const restore = request(
      "riloom.project.restore",
      {
        backupId: saved.backupId,
        directory: "replace.riloom",
        expectedProject: {
          storageGeneration: previous,
          revision: t.state().revision,
          stateHash: t.state().stateHash,
        },
      },
      { workspaceId: t.test.store.workspaceId },
    );
    await dispatchPaintJob(
      t.test.store,
      t.projectId,
      jobId,
      async (...args) => {
        success(t.test.execute(restore));
        return provider(...args);
      },
    );
    expect(t.state().storageGeneration).not.toBe(previous);
    expect(t.get(draft).candidate).toBeUndefined();
    expect(t.job(jobId).status).toBe("queued");
    await dispatchPaintJob(t.test.store, t.projectId, jobId, provider, true);
    expect(t.job(jobId)).toMatchObject({
      status: "failed",
      error: { code: "REVISION_CONFLICT" },
    });
    expect(t.get(draft).returnAssetRefs).toEqual([]);
  });
  it("reconciles a restored queue while a same-ID worker from the old storage is still returning", async () => {
    const t = setup(),
      draft = t.prepare(),
      command = t.jobRequest(draft);
    const accepted = t.test.execute(command),
      jobId = accepted.result.jobId as string;
    const saved = t.backup(),
      state = t.state();
    const restore = request(
      "riloom.project.restore",
      {
        backupId: saved.backupId,
        directory: "overlap.riloom",
        expectedProject: {
          storageGeneration: state.storageGeneration,
          revision: state.revision,
          stateHash: state.stateHash,
        },
      },
      { workspaceId: t.test.store.workspaceId },
    );
    let start!: () => void,
      finish!: () => void,
      aborted = false;
    const running = new Promise<void>((resolve) => (start = resolve)),
      gate = new Promise<void>((resolve) => (finish = resolve));
    const queue = new PaintQueue(t.test.store, {
      run: async (input, signal) => {
        signal?.addEventListener("abort", () => {
          aborted = true;
        });
        start();
        await gate;
        return prepareArtwork(input, decodePsd, localSolid);
      },
    });
    try {
      queue.observe(command, accepted);
      await running;
      queue.observe(restore, success(t.test.execute(restore)));
      await expect
        .poll(() => t.job(jobId).status, { timeout: 3000 })
        .toBe("failed");
      expect(t.job(jobId).error?.code).toBe("REVISION_CONFLICT");
      expect(aborted).toBe(true);
    } finally {
      finish();
      await queue.close();
    }
    expect(t.get(draft).candidate).toBeUndefined();
    expect(t.get(draft).returnAssetRefs).toEqual([]);
  });
  it("resumes a queued local step from SQLite on real service startup without a client resubmission", async () => {
    const t = setup(),
      draft = t.prepare(),
      input = t.jobRequest(draft);
    const receipt = t.test.execute(input),
      jobId = receipt.result.jobId as string;
    t.test.close();
    const service = await startService({
      workspace: t.test.directory,
      storage: { lockDirectory: t.test.lockDirectory },
    });
    try {
      const client = await RiloomClient.connect(t.test.directory);
      try {
        const done = await waitForPaintJob(client, t.projectId, jobId, {
          timeoutMs: 20000,
        });
        expect(done).toMatchObject({
          status: "succeeded",
          jobVersion: 3,
          attempts: 1,
          result: { changedPixels: 2, protectedChanges: 1 },
        });
        expect(await client.execute(input)).toEqual(receipt);
      } finally {
        client.close();
      }
    } finally {
      await service.close();
    }
    t.test.reopen();
    expect((t.get(draft).draft as Draft).draftVersion).toBe(2);
  });
  it("recovers a rolled-back job publication once without duplicating the candidate", async () => {
    const t = setup(),
      draft = t.prepare(),
      command = t.jobRequest(draft);
    const accepted = t.test.execute(command),
      jobId = accepted.result.jobId as string;
    let writes = 0;
    t.test.reopen({
      checkpoint: (stage) => {
        if (stage === "before-project-commit" && ++writes === 2)
          throw new Error("commit interrupted");
      },
    });
    const queue = new PaintQueue(t.test.store, {
      run: async (input) => prepareArtwork(input, decodePsd, localSolid),
    });
    try {
      queue.start();
      await expect
        .poll(() => t.job(jobId).status, { timeout: 6000 })
        .toBe("succeeded");
      const job = t.job(jobId);
      expect(job).toMatchObject({ leaseEpoch: 2, attempts: 2 });
      expect(t.get(draft)).toMatchObject({
        draft: { draftVersion: 2 },
        candidate: { candidateId: job.result!.candidateId },
      });
      expect(t.test.execute(command)).toEqual(accepted);
    } finally {
      await queue.close();
    }
  });
  it("fences an older lease even if its worker responds after a successful recovery", async () => {
    const t = setup(),
      draft = t.prepare();
    const jobId = t.test.execute(t.jobRequest(draft)).result.jobId as string;
    let published: PaintResult | undefined;
    await dispatchPaintJob(
      t.test.store,
      t.projectId,
      jobId,
      async (...args) => {
        await dispatchPaintJob(
          t.test.store,
          t.projectId,
          jobId,
          provider,
          true,
        );
        published = t.job(jobId).result;
        return provider(...args);
      },
    );
    expect(published).toBeDefined();
    expect(t.job(jobId)).toMatchObject({
      status: "succeeded",
      leaseEpoch: 2,
      attempts: 2,
      result: published,
    });
    expect((t.get(draft).draft as Draft).draftVersion).toBe(2);
  });
});
