import { afterEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { Editor, type Execute } from "../apps/studio/src/editor.js";
import {
  projectTrial,
  sampleTrial,
} from "../apps/studio/src/preview-session.js";
import { compareChanges } from "../packages/authoring/dist/index.js";
import {
  dispatchPaintJob,
  prepareArtwork,
} from "../packages/application/dist/index.js";
import { localSolid } from "../adapters/image-provider/dist/index.js";
import { decodePsd } from "../adapters/psd/dist/index.js";
import {
  RiloomError,
  type Change,
  type Draft,
  type Parameter,
} from "../packages/contracts/dist/index.js";
import { applyChanges } from "../packages/core/dist/index.js";
import { evaluatePose } from "../packages/evaluation/dist/index.js";
import { fixture, parameter, request, success } from "./helpers.js";
import { colorPng, colorPsd, chunk } from "./color-fixtures.js";

const paperBoat = readFileSync(
  new URL("./fixtures/paper-boat.psd", import.meta.url),
).toString("base64");

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, value);
    },
    removeItem: (key: string) => {
      values.delete(key);
    },
  };
}
let test: ReturnType<typeof fixture> | undefined;
const editors: Editor[] = [];
afterEach(() => {
  for (const editor of editors.splice(0)) editor.dispose();
  test?.dispose();
  test = undefined;
});
function setup(execute?: (base: Execute) => Execute) {
  const f = (test = fixture()),
    storage = memoryStorage();
  const base: Execute = async (input) => f.execute(input);
  const editor = new Editor(
    execute ? execute(base) : base,
    f.store.workspaceId,
    storage,
  );
  editors.push(editor);
  return { f, editor, storage, base };
}
function spine(angle: number, x = 0) {
  return {
    id: "spine",
    name: "躯干",
    algorithm: "riloom.deformation/1",
    kernel: "riloom.binary64/1",
    binding: [1, 0, 0, 1, 0, 0],
    mode: "rotate",
    angle,
    translation: [x, 0],
    pivot: [0, 0],
    keyforms: [],
  } satisfies import("../packages/contracts/dist/index.js").Rotate;
}

async function openPaperBoat() {
  const { f, editor } = setup();
  const { projectId } = f.create();
  await editor.open(projectId);
  await editor.importArtwork("纸舟", paperBoat, "psd");
  await editor.apply();
  return { f, editor, projectId, base: f.project(projectId).model };
}

async function savedBoatReorder() {
  const { f, editor, projectId, base } = await openPaperBoat();
  const sail = base.drawItems!.find((item) => item.name === "船帆")!;
  const lamp = base.groups!.find((group) => group.name === "船灯")!;
  editor.moveDrawing(sail.id, 1);
  await editor.save();
  return { f, editor, projectId, sail, lamp };
}
describe("Studio editing", () => {
  it("keeps layer history on failed import and never replays it across a successful import", async () => {
    const { editor, f, projectId, base } = await openPaperBoat();
    const id = base.drawItems![0]!.id;
    expect(editor.editLayers({ op: "setLayer", id, name: "标记" })).toBe(true);
    expect(editor.editLayers({ op: "setLayer", id, opacity: 0.25 })).toBe(true);
    editor.navigateLayers("undo");
    await editor.importPng("无效", "AAAA");
    expect(editor.getSnapshot().error).toBeTruthy();
    expect(editor.canUndoLayers).toBe(true);
    expect(editor.canRedoLayers).toBe(true);
    await editor.importPng(
      "帆影",
      colorPng([2, 2, 3, 1, 0, 7, 6, 0], []).toString("base64"),
    );
    expect(editor.getSnapshot().error).toBeNull();
    expect(editor.canUndoLayers).toBe(false);
    expect(editor.canRedoLayers).toBe(false);
    editor.navigateLayers("undo");
    editor.navigateLayers("redo");
    await editor.apply();
    const saved = f.project(projectId).model;
    expect(saved.drawItems).toHaveLength(base.drawItems!.length + 1);
    expect(saved.drawItems!.find((d) => d.id === id)?.name).toBe("标记");
    expect(saved.drawItems!.some((d) => d.name === "帆影")).toBe(true);
  });

  it.each(["finish", "cancel"])(
    "follows an earlier resumed paint job through %s",
    async (action) => {
      const { f, editor } = setup();
      const { projectId } = f.create();
      await editor.open(projectId);
      await editor.importPng(
        "绣片",
        colorPng([2, 2, 3, 1, 0, 7, 6, 0], []).toString("base64"),
      );
      await editor.apply();
      const paint = editor.paintSession();
      await paint.open();
      await paint.prepare({
        editable: [
          [
            { x: 0, y: 0 },
            { x: 2, y: 0 },
            { x: 2, y: 1 },
            { x: 0, y: 1 },
          ],
        ],
        protected: [],
      });
      const detail = () => paint.getSnapshot().detail!;
      const start = async (r: number) => {
        await paint.run({ r, g: 0, b: 0, a: 255 }, 20000);
        return detail().activeJob!;
      };
      const first = await start(255);
      await dispatchPaintJob(f.store, projectId, first.jobId, async () => {
        throw new RiloomError("RESOURCE_BUSY", "稍后重试");
      });
      await paint.poll();
      const failed = detail().jobs[0]!;
      expect(failed.status).toBe("failed");
      const second = await start(120);
      await paint.control(second, "cancel");
      await dispatchPaintJob(f.store, projectId, second.jobId, async () => {
        throw new Error("cancelled job ran");
      });
      await paint.poll();
      expect(detail().activeJob).toBeUndefined();
      success(
        f.execute(
          request(
            "riloom.job.resume",
            { jobId: first.jobId },
            {
              projectId,
              expectedJobVersion: failed.jobVersion,
              expectedStorageGeneration: f.project(projectId).storageGeneration,
            },
          ),
        ),
      );
      await paint.refresh();
      expect(detail().jobs.map((j) => j.status)).toEqual([
        "queued",
        "cancelled",
      ]);
      expect(detail().activeJob?.jobId).toBe(first.jobId);
      const seen: string[] = [];
      await dispatchPaintJob(f.store, projectId, first.jobId, async (work) => {
        await paint.poll();
        const active = detail().activeJob!;
        seen.push(active.status);
        if (action === "cancel") {
          f.apply(projectId, [{ type: "addParameter", after: parameter() }]);
          await paint.refresh();
          await paint.control(detail().activeJob!, "cancel");
          seen.push(detail().activeJob!.status);
        }
        const output = prepareArtwork(work, decodePsd, localSolid);
        if (!("kind" in output) || output.kind !== "paint-assembly")
          throw new Error("missing result");
        return output;
      });
      await paint.poll();
      expect(seen).toEqual(
        action === "cancel" ? ["running", "cancelling"] : ["running"],
      );
      expect(detail().activeJob).toBeUndefined();
      expect(detail().jobs[0]!.status).toBe(
        action === "cancel" ? "cancelled" : "succeeded",
      );
      expect(detail().draft.draftVersion).toBe(action === "cancel" ? 1 : 2);
      expect(detail().draft.paintResult?.jobId).toBe(
        action === "cancel" ? undefined : first.jobId,
      );
      paint.dispose();
    },
  );
  it("recovers interrupted paint preparation, registration, return and application with the original request identities", async () => {
    const pending = new Map<string, string>();
    const calls = new Map<string, string[]>();
    const { f, editor, storage } = setup((base) => async (input) => {
      const response = await base(input);
      if (!pending.has(input.command)) return response;
      const all = calls.get(input.command) ?? [];
      all.push(input.requestId);
      calls.set(input.command, all);
      if (!pending.get(input.command)) {
        pending.set(input.command, input.requestId);
        throw new RiloomError("EFFECT_UNRESOLVED", "response lost");
      }
      return response;
    });
    const { projectId } = f.create();
    await editor.open(projectId);
    await editor.importPng(
      "绣片",
      colorPng([2, 2, 3, 1, 0, 7, 6, 0], []).toString("base64"),
    );
    await editor.apply();
    const item = f.project(projectId).model.drawItems![0]!;
    editor.selectDrawing(item.id);
    const paint = editor.paintSession();
    await paint.open();
    const direct = storage.getItem("riloom.draft." + projectId);
    for (const name of [
      "authoring.paint.prepare",
      "authoring.paint.register",
      "authoring.paint.receive",
      "project.apply",
    ])
      pending.set("riloom." + name, "");
    await paint.prepare({
      editable: [
        [
          { x: 0, y: 0 },
          { x: 2, y: 0 },
          { x: 2, y: 1 },
          { x: 0, y: 1 },
        ],
      ],
      protected: [],
    });
    expect(paint.getSnapshot().retry).toBe(true);
    await paint.retry();
    const draft = paint.getSnapshot().detail!.draft;
    expect(draft.draftVersion).toBe(1);
    expect(storage.getItem("riloom.draft." + projectId)).toBe(direct);
    const bytes = colorPng([18, 20, 235, 1, 55, 66, 77, 0], []);
    await paint.importFile(
      new File([Uint8Array.from(bytes)], "repaint.png", { type: "image/png" }),
    );
    expect(paint.getSnapshot().retry).toBe(true);
    await paint.retry();
    expect(paint.getSnapshot().retry).toBe(true);
    await paint.retry();
    expect(paint.getSnapshot().detail!.draft.draftVersion).toBe(2);
    await paint.apply();
    expect(paint.getSnapshot().retry).toBe(true);
    await paint.retry();
    expect(paint.getSnapshot().applied).toBe(true);
    expect(f.project(projectId).revision).toBe(2);
    expect(f.project(projectId).model.assets).toHaveLength(2);
    expect(calls.size).toBe(4);
    for (const [name, ids] of calls)
      expect(ids).toEqual([pending.get(name), pending.get(name)]);
    paint.dispose();
  });
  it("keeps ordinary edits independent and requires applied frame changes before paint preparation", async () => {
    const { f, editor, projectId, base } = await openPaperBoat();
    const drawing = base.drawItems![0]!;
    editor.selectDrawing(drawing.id);
    editor.updateDrawing(drawing.id, { x: -2.25, y: 5.5 });
    const session = editor.paintSession();
    await session.open();
    const selection = {
      editable: [
        [
          { x: 0, y: 0 },
          { x: 1, y: 0 },
          { x: 1, y: 1 },
          { x: 0, y: 1 },
        ],
      ],
      protected: [],
    };
    await session.prepare(selection);
    expect(session.getSnapshot().error).toContain("先应用");
    await session.applyDirect();
    editor.addParameter();
    await editor.save();
    const id = editor.getSnapshot().parameters[0]!.id;
    await session.prepare(selection);
    const draft = session.getSnapshot().detail!.draft;
    expect(draft.paintPreparation?.frame).toMatchObject({ x: -2.25, y: 5.5 });
    const data = await session.readBytes(draft.paintPreparation!.editImageRef);
    await session.importFile(
      new File([data], "unchanged.png", { type: "image/png" }),
    );
    await session.apply();
    expect(editor.getSnapshot().parameters[0]!.id).toBe(id);
    expect(f.project(projectId).model.parameters).toEqual([]);
    expect(editor.getSnapshot().error).toContain("已保留");
    await editor.rebase();
    await editor.apply();
    expect(f.project(projectId).model.parameters[0]!.id).toBe(id);
    expect(f.project(projectId).model.drawItems![0]!.assetId).not.toBe(
      drawing.assetId,
    );
    expect(f.project(projectId).model.formatVersion).toBe("1.5.0");
    session.dispose();
  });
  it.each([
    ["1.0.0", "png", "1.1.0"],
    ["1.1.0", "png", "1.1.0"],
    ["1.1.0", "icc", "1.4.0"],
    ["1.2.0", "icc", "1.4.0"],
    ["1.3.0", "icc", "1.4.0"],
    ["1.3.0", "psd", "1.4.0"],
    ["1.4.0", "psd", "1.4.0"],
    ["1.1.0", "plain-psd", "1.2.0"],
    ["1.2.0", "masked-psd", "1.3.0"],
  ] as const)(
    "replays only the required format after undo to %s with %s",
    async (version, kind, target) => {
      const { f, editor } = setup();
      const { projectId } = f.create();
      if (version !== "1.1.0")
        f.apply(projectId, [
          { type: "setFormat", before: "1.1.0", after: version },
        ]);
      const original = f.project(projectId).model;
      const undo = () => {
        const state = f.project(projectId);
        success(
          f.execute(
            request(
              "riloom.project.undo",
              { undoGroupId: state.undoGroupId },
              {
                projectId,
                expectedRevision: state.revision,
                expectedStateHash: state.stateHash,
                expectedHistoryVersion: state.historyVersion,
              },
            ),
          ),
        );
      };
      await editor.open(projectId);
      const pixel = [141, 90, 66, 233];
      await editor.importPng("先前素材", colorPng(pixel).toString("base64"));
      await editor.apply();
      expect(f.project(projectId).model.formatVersion).toBe("1.4.0");
      const bytes =
        kind === "plain-psd"
          ? paperBoat
          : kind === "masked-psd"
            ? readFileSync(
                new URL("./fixtures/masked-window.psd", import.meta.url),
              ).toString("base64")
            : (kind === "psd"
                ? colorPsd()
                : colorPng(pixel, kind === "png" ? [] : undefined)
              ).toString("base64");
      await editor.importArtwork(
        "独立素材",
        bytes,
        kind.endsWith("psd") ? "psd" : "png",
      );
      expect(editor.changes().some((c) => c.type === "setFormat")).toBe(false);
      undo();
      await editor.refreshCurrent();
      await editor.rebase();
      expect(editor.getSnapshot().error).toBeNull();
      const changes = editor.changes();
      const upgrade =
        version === target
          ? []
          : [{ type: "setFormat", before: version, after: target }];
      expect(changes.filter((c) => c.type === "setFormat")).toEqual(upgrade);
      expect(changes.slice(0, upgrade.length)).toEqual(upgrade);
      await editor.apply();
      const actual = f.project(projectId).model;
      expect(actual.formatVersion).toBe(target);
      expect(actual.assets?.length).toBeGreaterThan(0);
      expect(actual.assets?.map((a) => a.name)).not.toContain("先前素材");
      undo();
      expect(f.project(projectId).model).toEqual(original);
    },
  );

  it.each([8, 16] as const)(
    "resumes and rebases a saved %i-bit legacy tRNS draft without replacing its channels",
    async (depth) => {
      const { f, editor, storage, base } = setup();
      const { projectId } = f.create();
      const rgb = depth === 8 ? [60, 80, 120] : [30100, 18200, 15200];
      const key = Buffer.alloc(6);
      rgb.forEach((v, i) => key.writeUInt16BE(v, 2 * i));
      const source = colorPng(
        [...rgb, 141, 90, 66],
        [chunk("tRNS", key)],
        depth,
        2,
      );
      const current = success(
        f.execute(
          request(
            "riloom.asset.import",
            {
              name: "色键",
              pngBase64: source.toString("base64"),
            },
            { projectId, expectedDraftVersion: 0 },
          ),
        ),
      ).result.draft as Draft;
      // Recreate the stored channels of a pre-1.4 decoder, which zeroed the keyed RGB.
      const legacy = structuredClone(current);
      legacy.draftId = "legacy-key";
      const item = legacy.changes.find((c) => c.type === "addAsset")!.after;
      item.id = "legacy-asset";
      legacy.changes.find((c) => c.type === "addDrawItem")!.after.assetId =
        item.id;
      const store = f.store.openProject(projectId);
      const pixels = store.write((tx) => {
        const data = Buffer.from(tx.readBlob(item.pixels));
        data.fill(0, 0, depth / 2);
        item.pixels = tx.putBlob(data);
        legacy.inverseChanges = applyChanges(
          tx.state().model,
          legacy.changes,
        ).inverse;
        tx.saveDraft(legacy);
        return data;
      });
      const modified = structuredClone(legacy.changes);
      modified.find((c) => c.type === "addAsset")!.after.pixels = store.write(
        (tx) => tx.putBlob(Buffer.alloc(pixels.length, 1)),
      );
      expect(f.save(projectId, modified)).toMatchObject({
        status: "failed",
        error: { code: "INVALID_INPUT" },
      });
      const substituted = structuredClone(current.changes);
      substituted.find((c) => c.type === "addAsset")!.after.pixels =
        item.pixels;
      expect(f.save(projectId, substituted)).toMatchObject({
        status: "failed",
        error: {
          code: "INVALID_INPUT",
          message: "旧版 PNG 数据与已保存素材不符",
        },
      });
      f.reopen();
      await editor.open(projectId, legacy.draftId);
      editor.updateDrawing(editor.getSnapshot().drawItems[0]!.id, {
        name: "续画",
      });
      await editor.save();
      expect(editor.getSnapshot().error).toBeNull();
      f.apply(projectId, [{ type: "addParameter", after: parameter() }]);
      await editor.refreshCurrent();
      await editor.rebase();
      expect(editor.getSnapshot().error).toBeNull();
      const saved = storage.getItem("riloom.draft." + projectId)!;
      expect(saved).not.toBe(legacy.draftId);
      expect(
        f.store.openProject(projectId).read((tx) => tx.draft(saved)),
      ).toMatchObject({ draftVersion: 1 });
      f.reopen();
      const resumed = new Editor(base, f.store.workspaceId, storage);
      editors.push(resumed);
      await resumed.open(projectId);
      expect(resumed.getSnapshot().drawItems[0]?.name).toBe("续画");
      await resumed.apply();
      const asset = f.project(projectId).model.assets![0]!;
      expect(asset).toEqual(item);
      f.store.openProject(projectId).read((tx) => {
        expect(Buffer.from(tx.readBlob(asset.source))).toEqual(source);
        expect(Buffer.from(tx.readBlob(asset.pixels))).toEqual(pixels);
      });
    },
  );

  it("changes the recovery pointer only after the rebased save is confirmed", async () => {
    let fail = false;
    const { f, editor, storage } = setup((base) => async (req) => {
      if (fail && req.command === "riloom.project.saveDraft")
        throw new RiloomError("RESOURCE_BUSY", "稍后重试");
      return base(req);
    });
    const { projectId } = f.create();
    await editor.open(projectId);
    await editor.importPng(
      "本地素材",
      colorPng([141, 90, 66, 255]).toString("base64"),
    );
    const key = "riloom.draft." + projectId;
    const previous = storage.getItem(key);
    f.apply(projectId, [{ type: "addParameter", after: parameter() }]);
    await editor.refreshCurrent();
    fail = true;
    await editor.rebase();
    expect(editor.getSnapshot().error).toContain("稍后重试");
    expect(storage.getItem(key)).toBe(previous);
    expect(editor.getSnapshot().assets[0]?.name).toBe("本地素材");
    fail = false;
    await editor.save();
    expect(editor.getSnapshot().error).toBeNull();
    const saved = storage.getItem(key)!;
    expect(saved).not.toBe(previous);
    expect(
      f.store.openProject(projectId).read((tx) => tx.draft(saved)),
    ).toMatchObject({ draftVersion: 1 });
  });

  it("resumes, saves and applies a PSD draft whose drawings are all at the root", async () => {
    const { f, editor } = setup();
    const { projectId } = f.create();
    const imported = success(
      f.execute(
        request(
          "riloom.asset.importPsd",
          { name: "纸舟", psdBase64: paperBoat },
          { projectId, expectedDraftVersion: 0 },
        ),
      ),
    ).result.draft as Draft;
    const changes = imported.changes
      .filter((change) => change.type !== "addGroup")
      .map((change) => {
        if (change.type !== "addDrawItem") return change;
        const after = { ...change.after };
        delete after.parentId;
        return { ...change, after };
      });
    const saved = success(
      f.save(
        projectId,
        changes,
        { expectedDraftVersion: imported.draftVersion },
        {
          draftId: imported.draftId,
          editorId: imported.editorId,
          editGeneration: imported.editGeneration + 1,
        },
      ),
    ).result.draft as Draft;
    await editor.open(projectId, saved.draftId);
    const drawing = editor.getSnapshot().drawItems[0]!;
    editor.updateDrawing(drawing.id, { visible: !drawing.visible });
    await editor.save();
    expect(editor.getSnapshot().error).toBeNull();
    await editor.apply();
    const model = f.project(projectId).model;
    expect(model.formatVersion).toBe("1.2.0");
    expect(model.groups).toEqual([]);
    expect(
      model.assets?.filter((asset) => asset.psdLayer !== undefined),
    ).toHaveLength(5);
    expect(model.drawItems?.every((item) => item.parentId === undefined)).toBe(
      true,
    );
    expect(
      model.drawItems?.find((item) => item.id === drawing.id)?.visible,
    ).toBe(!drawing.visible);
  });

  it("retains a format-only draft when the saved model has no groups or artwork", async () => {
    const { f, editor } = setup();
    const { projectId } = f.create();
    const changedFormat = {
      type: "setFormat",
      before: "1.1.0",
      after: "1.2.0",
    } as const;
    const draft = success(f.save(projectId, [changedFormat])).result
      .draft as Draft;
    await editor.open(projectId, draft.draftId);
    expect(editor.changes()).toEqual([changedFormat]);
    await editor.apply();
    expect(f.project(projectId).model).toMatchObject({
      formatVersion: "1.2.0",
      groups: [],
    });
  });

  it.each([false, true])(
    "preserves a concurrent group visibility change when rebasing a reorder (order already applied: %s)",
    async (alreadyMoved) => {
      const { f, editor, projectId, sail, lamp } = await savedBoatReorder();
      f.apply(projectId, [
        {
          type: "updateGroup",
          before: lamp,
          after: {
            ...lamp,
            visible: false,
            drawOrder: alreadyMoved ? sail.drawOrder : lamp.drawOrder,
          },
        },
      ]);
      await editor.refreshCurrent();
      await editor.rebase();
      expect(editor.getSnapshot().error).toBeNull();
      await editor.apply();
      const model = f.project(projectId).model;
      expect(model.groups!.find((group) => group.id === lamp.id)).toMatchObject(
        {
          drawOrder: sail.drawOrder,
          visible: false,
        },
      );
      expect(
        model.drawItems!.find((item) => item.id === sail.id)?.drawOrder,
      ).toBe(lamp.drawOrder);
    },
  );

  it("keeps the local draft when the same group was moved to a different order", async () => {
    const { f, editor, projectId, lamp } = await savedBoatReorder();
    const local = editor.changes();
    const remote = { ...lamp, drawOrder: lamp.drawOrder + 1 };
    f.apply(projectId, [{ type: "updateGroup", before: lamp, after: remote }]);
    await editor.refreshCurrent();
    await editor.rebase();
    expect(editor.getSnapshot().error).toContain("同一字段");
    expect(editor.changes()).toEqual(local);
    expect(
      f.project(projectId).model.groups!.find((group) => group.id === lamp.id),
    ).toEqual(remote);
  });

  it.each(["removed", "replaced"] as const)(
    "rebases an asset deletion when the other client already %s the asset",
    async (operation) => {
      const { f, editor, projectId, base } = await openPaperBoat();
      const ripple = base.drawItems!.find((item) => item.name === "水纹")!;
      const sail = base.drawItems!.find((item) => item.name === "船帆")!;
      const asset = base.assets!.find((item) => item.id === ripple.assetId)!;
      f.apply(projectId, [{ type: "removeDrawItem", before: ripple }]);
      const deletion = { type: "removeAsset", before: asset } as const;
      const moved = { ...sail, x: sail.x + 10 };
      const draft = success(
        f.save(projectId, [
          deletion,
          { type: "updateDrawItem", before: sail, after: moved },
        ]),
      ).result.draft as Draft;
      const external = parameter("other-editor");
      const replacement = { ...asset, name: "新版水纹" };
      const remote: Change[] = [
        deletion,
        { type: "addParameter", after: external },
      ];
      if (operation === "replaced")
        remote.push({ type: "addAsset", after: replacement });
      f.apply(projectId, remote);
      await editor.open(projectId, draft.draftId);
      const savedChanges = editor.changes();
      await editor.rebase();
      if (operation === "replaced") {
        expect(editor.getSnapshot().error).toContain("对象已被修改");
        expect(editor.changes()).toEqual(savedChanges);
        expect(f.project(projectId).model.assets).toContainEqual(replacement);
        expect(f.project(projectId).model.drawItems).toContainEqual(sail);
      } else {
        expect(editor.getSnapshot().error).toBeNull();
        await editor.apply();
        const model = f.project(projectId).model;
        expect(model.drawItems).toContainEqual(moved);
        expect(model.assets!.some((item) => item.id === asset.id)).toBe(false);
        expect(model.parameters).toContainEqual(external);
      }
    },
  );

  it.each(["valid", "cycle"] as const)(
    "validates a saved reparent and its new parent together (%s final tree)",
    async (tree) => {
      const { f, editor, projectId, base } = await openPaperBoat();
      const lamp = base.groups!.find((item) => item.name === "船灯")!;
      const sea = base.groups!.find((item) => item.name === "海面")!;
      const parent = {
        ...sea,
        id: "new-parent",
        name: "新父组",
        orderToken: "new-parent-order",
        parentId: sea.id,
      };
      const draft = success(
        f.save(projectId, [
          { type: "addGroup", after: parent },
          {
            type: "updateGroup",
            before: lamp,
            after: { ...lamp, parentId: parent.id },
          },
        ]),
      ).result.draft as Draft;
      const hidden = { ...lamp, visible: false };
      const remote: Change[] = [
        { type: "updateGroup", before: lamp, after: hidden },
      ];
      if (tree === "cycle")
        remote.push({
          type: "updateGroup",
          before: sea,
          after: { ...sea, parentId: lamp.id },
        });
      f.apply(projectId, remote);
      await editor.open(projectId, draft.draftId);
      const savedChanges = editor.changes();
      await editor.rebase();
      if (tree === "cycle") {
        expect(editor.getSnapshot().error).toContain("循环");
        expect(editor.changes()).toEqual(savedChanges);
        expect(f.project(projectId).model.groups).toContainEqual(hidden);
        expect(
          f
            .project(projectId)
            .model.groups!.some((item) => item.id === parent.id),
        ).toBe(false);
      } else {
        expect(editor.getSnapshot().error).toBeNull();
        await editor.apply();
        const model = f.project(projectId).model;
        expect(model.groups).toContainEqual(parent);
        expect(model.groups).toContainEqual({ ...hidden, parentId: parent.id });
      }
    },
  );

  it("retains a drawing's replacement asset when the same draft removes its former asset", async () => {
    const { f, editor, projectId, base } = await openPaperBoat();
    const sail = base.drawItems!.find((item) => item.name === "船帆")!;
    const hull = base.drawItems!.find((item) => item.name === "船身")!;
    const former = base.assets!.find((item) => item.id === sail.assetId)!;
    const updated = {
      ...sail,
      assetId: hull.assetId,
      orderToken: "replacement-order",
    };
    const draft = success(
      f.save(projectId, [
        { type: "updateDrawItem", before: sail, after: updated },
        { type: "removeAsset", before: former },
      ]),
    ).result.draft as Draft;
    f.apply(projectId, [
      { type: "addParameter", after: parameter("other-editor") },
    ]);
    await editor.open(projectId, draft.draftId);
    await editor.rebase();
    expect(editor.getSnapshot().error).toBeNull();
    await editor.apply();
    const model = f.project(projectId).model;
    expect(model.drawItems).toContainEqual(updated);
    expect(model.assets!.some((asset) => asset.id === former.id)).toBe(false);
  });

  it("replays artwork removals before a saved format downgrade", async () => {
    const { f, editor } = setup();
    const { projectId } = f.create();
    const base = f.project(projectId).model;
    await editor.open(projectId);
    await editor.importArtwork("纸舟", paperBoat, "psd");
    const { inverse } = applyChanges(base, editor.changes());
    await editor.apply();
    const draft = success(f.save(projectId, inverse)).result.draft as Draft;
    await editor.open(projectId, draft.draftId);
    const external = parameter("other-editor");
    f.apply(projectId, [{ type: "addParameter", after: external }]);
    await editor.refreshCurrent();
    await editor.rebase();
    expect(editor.getSnapshot().error).toBeNull();
    await editor.apply();
    expect(f.project(projectId).model).toEqual({
      ...base,
      parameters: [external],
    });
  });

  it("resolves sparse local samples against their own revision and preserves foreign axes on a visit", async () => {
    const { editor } = setup();
    await editor.create("衣口", "neck.riloom");
    const a = parameter("turn", "转头"),
      b = { ...parameter("tilt", "倾斜"), value: 5 };
    const base = { ...editor.viewModel(), parameters: [a, b] };
    const other = parameter("wind", "风");
    const v = editor.preview;
    v.adjust({ parameters: [other] }, { wind: 7 });
    const local = sampleTrial(base, { turn: 1 });
    const changed = {
      parameters: [{ ...b, value: 0 }, { ...a, unit: "弧度" }, other],
    };
    const projected = projectTrial(local, changed);
    expect(projected.pose).toEqual({ tilt: 5 });
    expect(projected.issues).toEqual([
      "转头 · 单位已变，使用本版数值",
      "风 · 新参数，使用本版数值",
    ]);
    expect(
      projectTrial(local, { parameters: [{ ...a, max: 0 }] }).pose,
    ).toEqual({});
    expect(projectTrial(local, base).pose).toEqual({ turn: 1, tilt: 5 });
    expect(v.trial().axes.map((p) => p.id)).toEqual(["wind"]);
    v.adjust(changed, { tilt: 6 }, { from: local });
    expect(projectTrial(v.trial(), base).pose).toEqual({ turn: 1, tilt: 6 });
    expect(projectTrial(v.trial(), changed).pose).toEqual({ tilt: 6, wind: 0 });
    v.adjust({ parameters: [other] }, { wind: 7 });
    v.visit(base, {});
    expect(projectTrial(v.trial(), { parameters: [a, b, other] }).pose).toEqual(
      { turn: 0, tilt: 5, wind: 7 },
    );
    v.reset();
    expect(v.trial().axes).toEqual([]);
  });

  it("keeps the camera and valid axes across drafts without carrying them into another project", async () => {
    const { editor, f } = setup();
    await editor.create("折纸", "origami.riloom");
    const id = editor.getSnapshot().project!.model.projectId;
    editor.addParameter();
    const first = editor.getSnapshot().selected!;
    editor.addParameter();
    const second = editor.getSnapshot().selected!;
    await editor.apply();
    const v = editor.preview;
    const projected = () => projectTrial(v.trial(), editor.viewModel());
    v.adjust(editor.viewModel(), { [first]: 0.8, [second]: 0.4 });
    v.move({
      zoom: 1.25,
      frame: { left: 18, top: -2, width: 256, height: 256 },
    });
    editor.updateParameter(first, { name: "小翼", max: 0.5 });
    await editor.save();
    expect(projected().issues[0]).toContain("小翼");
    expect(projected().pose).toEqual({ [second]: 0.4 });
    v.adjust(editor.viewModel(), { [second]: 0.6 });
    await editor.create("纸船", "boat.riloom");
    expect(v.camera()).toEqual({ zoom: 1 });
    expect(v.trial().axes).toEqual([]);
    await editor.open(id);
    expect(v.camera().frame?.left).toBe(18);
    expect(projected().pose).toEqual({ [second]: 0.6 });
    editor.updateParameter(first, { max: 1 });
    expect(projected().pose).toEqual({ [first]: 0.8, [second]: 0.6 });
    editor.updateParameter(second, { unit: "度" });
    expect(projected().pose).toEqual({ [first]: 0.8 });
    await editor.apply();
    expect(f.project(id).model.parameters.map((p) => p.value)).toEqual([0, 0]);
    await editor.navigate("undo");
    expect(projected().pose).toEqual({ [first]: 0.8, [second]: 0.6 });
  });

  it("creates, saves a parameter, applies and restores after reopening", async () => {
    const { editor, f, storage, base } = setup();
    await editor.create("工作台工程", "studio.riloom");
    editor.addParameter();
    const id = editor.getSnapshot().selected!;
    editor.updateParameter(id, { name: "呼吸", min: 0, max: 1, value: 0.5 });
    await editor.save();
    const projectId = editor.getSnapshot().project!.model.projectId;
    expect(f.project(projectId).revision).toBe(0);
    const reopened = new Editor(base, f.store.workspaceId, storage);
    editors.push(reopened);
    await reopened.initialize();
    expect(reopened.getSnapshot().parameters[0]).toMatchObject({
      name: "呼吸",
      value: 0.5,
    });
    await reopened.apply();
    expect(f.project(projectId).revision).toBe(1);
    const fresh = new Editor(base, f.store.workspaceId, storage);
    editors.push(fresh);
    await fresh.initialize();
    expect(fresh.getSnapshot().parameters).toEqual(
      f.project(projectId).model.parameters,
    );
    await fresh.navigate("undo");
    expect(fresh.getSnapshot().parameters).toEqual([]);
    await fresh.navigate("redo");
    expect(fresh.getSnapshot().parameters[0]!.name).toBe("呼吸");
  });
  it("offers saved drafts in a fresh browser session and resumes the chosen version", async () => {
    const { editor, f, base } = setup();
    await editor.create("恢复", "draft-recovery.riloom");
    editor.addParameter();
    const id = editor.getSnapshot().selected!;
    editor.updateParameter(id, { name: "尚未应用" });
    await editor.save();
    const projectId = editor.getSnapshot().project!.model.projectId;
    const recovered = new Editor(base, f.store.workspaceId, memoryStorage());
    editors.push(recovered);
    await recovered.open(projectId);
    expect(recovered.getSnapshot().parameters).toHaveLength(0);
    const [choice] = recovered.getSnapshot().recoverableDrafts;
    expect(choice).toMatchObject({ changes: 1, baseRevision: 0 });
    await recovered.open(projectId, choice!.draftId);
    expect(recovered.getSnapshot().parameters[0]?.name).toBe("尚未应用");
    recovered.updateParameter(id, { name: "继续编辑" });
    await recovered.apply();
    expect(f.project(projectId).model.parameters[0]?.name).toBe("继续编辑");
    expect(
      f.store
        .openProject(projectId)
        .read((tx) => tx.draft(choice!.draftId)?.draftStatus),
    ).toBe("applied");
  });

  it("holds the editing context while rebase reads the project and releases it afterward", async () => {
    let release!: () => void,
      reached!: () => void,
      delay = false;
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    const waiting = new Promise<void>((resolve) => {
      reached = resolve;
    });
    const { editor, f } = setup((base) => async (input) => {
      if (delay && input.command === "riloom.project.open") {
        reached();
        await barrier;
      }
      return base(input);
    });
    await editor.create("原工程", "rebase-original.riloom");
    editor.addParameter();
    const id = editor.getSnapshot().selected!;
    editor.updateParameter(id, { name: "已保存" });
    await editor.save();
    const target = editor.getSnapshot().project!.model.projectId;
    const other = f.create("另一个", "rebase-other.riloom").projectId;
    delay = true;
    const pending = editor.rebase();
    await waiting;
    expect(editor.getSnapshot().loading).toBe(true);
    editor.updateParameter(id, { name: "忙碌" });
    await editor.open(other);
    await editor.apply();
    expect(editor.getSnapshot().parameters[0]?.name).toBe("已保存");
    release();
    await pending;
    expect(editor.getSnapshot().project!.model.projectId).toBe(target);
    expect(editor.getSnapshot().loading).toBe(false);
    editor.updateParameter(id, { name: "继续编辑" });
    await editor.apply();
    expect(f.project(target).model.parameters[0]?.name).toBe("继续编辑");
  });
  it("can fork local changes after an independently resumed draft was saved", async () => {
    const { editor, f, base } = setup();
    await editor.create("冲突恢复", "fork.riloom");
    editor.addParameter();
    const id = editor.getSnapshot().selected!;
    await editor.save();
    const projectId = editor.getSnapshot().project!.model.projectId;
    const other = new Editor(base, f.store.workspaceId, memoryStorage());
    editors.push(other);
    await other.open(projectId);
    const choice = other.getSnapshot().recoverableDrafts[0]!.draftId;
    await other.open(projectId, choice);
    other.updateParameter(id, { name: "另一个会话" });
    await other.save();
    editor.updateParameter(id, { name: "本会话" });
    await editor.save();
    expect(editor.getSnapshot().error).not.toBeNull();
    await editor.rebase();
    await editor.apply();
    expect(f.project(projectId).model.parameters[0]?.name).toBe("本会话");
    expect(
      f.store.openProject(projectId).read((tx) => tx.draft(choice)),
    ).toMatchObject({
      draftStatus: "editing",
      changes: [{ after: { name: "另一个会话" } }],
    });
  });
  it("preserves indexed parameter insertions after recovery, editing and rebase", async () => {
    const { editor, f } = setup();
    const projectId = f.create().projectId;
    f.apply(projectId, [
      { type: "addParameter", after: parameter("A") },
      { type: "addParameter", after: parameter("B") },
    ]);
    const saved = f.save(projectId, [
      { type: "addParameter", after: parameter("C"), index: 0 },
    ]);
    const id = (saved.result.draft as { draftId: string }).draftId;
    await editor.open(projectId, id);
    editor.updateParameter("C", { name: "更新" });
    await editor.save();
    await editor.rebase();
    await editor.apply();
    expect(f.project(projectId).model.parameters.map((p) => p.id)).toEqual([
      "C",
      "A",
      "B",
    ]);
  });
  it("holds the editor during the pending save before undo", async () => {
    let hold = false,
      entered!: () => void,
      release!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { editor, f } = setup((base) => async (input) => {
      if (hold && input.command === "riloom.project.saveDraft") {
        hold = false;
        entered();
        await gate;
      }
      return base(input);
    });
    await editor.create("历史", "undo.riloom");
    editor.addParameter();
    const id = editor.getSnapshot().selected!;
    await editor.apply();
    const projectId = editor.getSnapshot().project!.model.projectId;
    const original = editor.getSnapshot().parameters[0]!.name;
    editor.updateParameter(id, { name: "暂存" });
    hold = true;
    const pending = editor.save();
    await started;
    editor.updateParameter(id, { name: original });
    const undo = editor.navigate("undo");
    expect(editor.getSnapshot().applying).toBe(true);
    editor.updateParameter(id, { name: "迟到输入" });
    expect(editor.getSnapshot().parameters[0]!.name).toBe(original);
    release();
    await pending;
    await undo;
    expect(f.project(projectId).model.parameters).toHaveLength(0);
    expect(editor.getSnapshot().applying).toBe(false);
  });
  it("saves subsequent edits after an in-flight save finishes", async () => {
    let release!: () => void, reached!: () => void;
    const waiting = new Promise<void>((resolve) => {
      reached = resolve;
    });
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    let delayed = false;
    const { editor, f } = setup((base) => async (input) => {
      if (input.command === "riloom.project.saveDraft" && !delayed) {
        delayed = true;
        reached();
        await barrier;
      }
      return base(input);
    });
    await editor.create("排队工程", "queue.riloom");
    editor.addParameter();
    const save = editor.save();
    await waiting;
    editor.updateParameter(editor.getSnapshot().selected!, {
      name: "后续修改",
    });
    release();
    await save;
    expect(editor.getSnapshot().savedGeneration).toBe(
      editor.getSnapshot().generation,
    );
    const drafts = f.store
      .openProject(editor.getSnapshot().project!.model.projectId)
      .read((tx) => tx.drafts());
    expect((drafts[0]!.changes[0] as { after: Parameter }).after.name).toBe(
      "后续修改",
    );
    expect(drafts[0]!.draftVersion).toBe(2);
  });
  it("retries an unresolved apply with the same request and keeps editing locked", async () => {
    let interrupted = false;
    const { editor, f } = setup((base) => async (input) => {
      const result = await base(input);
      if (input.command === "riloom.project.apply" && !interrupted) {
        interrupted = true;
        throw new RiloomError("EFFECT_UNRESOLVED", "连接中断");
      }
      return result;
    });
    await editor.create("重试工程", "retry.riloom");
    editor.addParameter();
    await editor.apply();
    expect(editor.getSnapshot().rechecking).toBe(true);
    const parameters = editor.getSnapshot().parameters;
    editor.updateParameter(parameters[0]!.id, { name: "不应写入" });
    expect(editor.getSnapshot().parameters).toEqual(parameters);
    await editor.apply();
    expect(editor.getSnapshot().rechecking).toBe(false);
    expect(
      f.project(editor.getSnapshot().project!.model.projectId).revision,
    ).toBe(1);
  });
  it("keeps an older draft when another entry edits the model and explicitly rebases", async () => {
    const { editor, f } = setup();
    await editor.create("并发工程", "concurrent.riloom");
    editor.addParameter();
    await editor.save();
    const projectId = editor.getSnapshot().project!.model.projectId;
    f.apply(projectId, [
      { type: "addParameter", after: parameter("other", "外部参数") },
    ]);
    await editor.refreshCurrent();
    expect(editor.getSnapshot().parameters).toHaveLength(1);
    expect(editor.getSnapshot().error).toContain("草稿已保留");
    await editor.apply();
    expect(editor.getSnapshot().error).toBeTruthy();
    await editor.rebase();
    await editor.apply();
    expect(editor.getSnapshot().error).toBeNull();
    expect(f.project(projectId).model.parameters).toHaveLength(2);
  });
  it("retains invalid input for correction and applies after it is repaired", async () => {
    const { editor, f } = setup();
    await editor.create("校验工程", "validation.riloom");
    editor.addParameter();
    const id = editor.getSnapshot().selected!;
    editor.updateParameter(id, { value: 3 });
    await editor.save();
    expect(editor.getSnapshot().parameters[0]!.value).toBe(3);
    expect(editor.getSnapshot().error).toContain("取值范围");
    expect(
      f.project(editor.getSnapshot().project!.model.projectId).revision,
    ).toBe(0);
    editor.updateParameter(id, { value: 0.5 });
    await editor.apply();
    expect(editor.getSnapshot().error).toBeNull();
    expect(editor.getSnapshot().project!.revision).toBe(1);
  });

  it("keeps a cleared numeric field editable until corrected", async () => {
    const { editor } = setup();
    await editor.create("数值工程", "numeric.riloom");
    editor.addParameter();
    await editor.apply();
    const id = editor.getSnapshot().selected!;
    editor.updateParameter(id, { value: NaN });
    expect(() => editor.changes()).not.toThrow();
    await editor.save();
    expect(editor.getSnapshot().error).toBeTruthy();
    editor.updateParameter(id, { value: 0.25 });
    await editor.apply();
    expect(editor.getSnapshot().project!.revision).toBe(2);
  });
  it("discards a delayed refresh from a previously opened project", async () => {
    let release!: () => void;
    let delayed = false;
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    let target = "";
    const { editor, f } = setup((base) => async (input) => {
      const result = await base(input);
      if (
        delayed &&
        input.command === "riloom.project.get" &&
        input.projectId === target
      ) {
        delayed = false;
        await barrier;
      }
      return result;
    });
    await editor.create("第一工程", "first.riloom");
    target = editor.getSnapshot().project!.model.projectId;
    const second = f.create("第二工程", "second.riloom");
    delayed = true;
    const refresh = editor.refreshCurrent();
    await editor.open(second.projectId);
    release();
    await refresh;
    expect(editor.getSnapshot().project!.model.projectId).toBe(
      second.projectId,
    );
  });
  it("settles an in-flight save before rebasing onto external changes", async () => {
    let release!: () => void, reached!: () => void;
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    const waiting = new Promise<void>((resolve) => {
      reached = resolve;
    });
    let delayed = false;
    const { editor, f } = setup((base) => async (input) => {
      if (input.command === "riloom.project.saveDraft" && !delayed) {
        delayed = true;
        reached();
        await barrier;
      }
      return base(input);
    });
    await editor.create("重新准备", "rebase.riloom");
    editor.addParameter();
    const saving = editor.save();
    await waiting;
    const projectId = editor.getSnapshot().project!.model.projectId;
    f.apply(projectId, [{ type: "addParameter", after: parameter("other") }]);
    const rebase = editor.rebase();
    release();
    await saving;
    await rebase;
    await editor.apply();
    expect(f.project(projectId).model.parameters).toHaveLength(2);
    expect(editor.getSnapshot().error).toBeNull();
  });

  it("restores a backup and continues editing in its new storage generation", async () => {
    const { editor, f } = setup();
    await editor.create("备份工程", "backup-editor.riloom");
    editor.addParameter();
    await editor.apply();
    await editor.backup();
    const saved = editor.getSnapshot().backups[0]!,
      old = editor.getSnapshot().project!;
    editor.updateParameter(editor.getSnapshot().selected!, { value: 0.5 });
    await editor.apply();
    editor.preview.adjust(editor.viewModel(), {
      [old.model.parameters[0]!.id]: 0.8,
    });
    editor.preview.move({ zoom: 2 });
    await editor.restoreBackup(saved.backupId, "restored-editor.riloom");
    expect(editor.preview.trial().axes).toEqual([]);
    expect(editor.preview.camera()).toEqual({ zoom: 1 });
    expect(editor.getSnapshot().error).toBeNull();
    expect(editor.getSnapshot().parameters[0]!.value).toBe(0);
    expect(editor.getSnapshot().project!.storageGeneration).not.toBe(
      old.storageGeneration,
    );
    editor.updateParameter(editor.getSnapshot().selected!, { value: 0.25 });
    await editor.apply();
    expect(f.project(saved.projectId).model.parameters[0]!.value).toBe(0.25);
  });
  it("reuses the original restore request after its response is lost", async () => {
    let interrupted = false;
    const { editor, f } = setup((base) => async (input) => {
      const result = await base(input);
      if (input.command === "riloom.project.restore" && !interrupted) {
        interrupted = true;
        throw new RiloomError("EFFECT_UNRESOLVED", "连接中断");
      }
      return result;
    });
    await editor.create("恢复重试", "restore-retry.riloom");
    editor.addParameter();
    await editor.apply();
    await editor.backup();
    const backup = editor.getSnapshot().backups[0]!;
    await editor.restoreBackup(backup.backupId, "restored-retry.riloom");
    expect(editor.getSnapshot().recovering).toBe(true);
    await editor.restoreBackup(backup.backupId, "restored-retry.riloom");
    expect(editor.getSnapshot().recovering).toBe(false);
    expect(editor.getSnapshot().error).toBeNull();
    expect(f.store.listProjects().items).toHaveLength(1);
    expect(f.project(backup.projectId).revision).toBe(1);
  });
  it("preserves unsaved local edits when another entry restores the project", async () => {
    const { editor, f } = setup();
    await editor.create("交错恢复", "external-restore.riloom");
    editor.addParameter();
    await editor.apply();
    await editor.backup();
    const backup = editor.getSnapshot().backups[0]!,
      state = editor.getSnapshot().project!;
    editor.updateParameter(editor.getSnapshot().selected!, {
      name: "保留输入",
    });
    const response = f.execute({
      requestId: "external-restore",
      command: "riloom.project.restore",
      commandVersion: "1.0.0",
      workspaceId: f.store.workspaceId,
      arguments: {
        backupId: backup.backupId,
        directory: "external-restored.riloom",
        expectedProject: {
          storageGeneration: state.storageGeneration,
          revision: state.revision,
          stateHash: state.stateHash,
        },
      },
    });
    expect(response.status).toBe("succeeded");
    await editor.refreshCurrent();
    expect(editor.getSnapshot().parameters[0]!.name).toBe("保留输入");
    await editor.rebase();
    await editor.apply();
    expect(editor.getSnapshot().error).toBeNull();
    expect(f.project(backup.projectId).model.parameters[0]!.name).toBe(
      "保留输入",
    );
  });
});

describe("geometry drafting in Studio", () => {
  it("keeps PSD layer links, keys and the precise remesh prefix across save, reopen, undo and redo", async () => {
    const { f, editor, projectId, base } = await openPaperBoat();
    const sail = base.drawItems!.find((d) => d.name === "船帆")!;
    editor.addParameter();
    const axis = editor.getSnapshot().parameters[0]!.id;
    expect(
      editor.editGeometry({
        op: "grid",
        meshId: "net",
        drawItemId: sail.id,
        columns: 2,
        rows: 2,
      }),
    ).toBe(true);
    expect(editor.pendingPaintSource(sail.id)).toBe(true);
    const grid = editor.viewModel();
    editor.navigateGeometry("undo");
    expect(editor.viewModel().meshes).toBeUndefined();
    expect(editor.viewModel().formatVersion).toBe(base.formatVersion);
    expect(editor.viewModel().parameters[0]!.id).toBe(axis);
    editor.navigateGeometry("redo");
    expect(editor.viewModel()).toEqual(grid);
    expect(
      editor.editGeometry({
        op: "setKeyform",
        id: "net",
        target: "vertices",
        keyform: {
          id: "tail",
          algorithm: "riloom.deformation/1",
          target: "vertices",
          mode: "grid-linear",
          outside: "reject",
          axes: [axis],
          coordinates: [[-1, 1]],
          values: [Array(8).fill(0), [0, 0, 2, 0, 0, 0, 0, 0]],
        },
      }),
    ).toBe(true);
    const setup = editor.viewModel();
    editor.removeParameter(axis);
    expect(editor.getSnapshot().error).toContain("参数");
    expect(editor.viewModel()).toEqual(setup);
    expect(
      editor.editGeometry({
        op: "remesh",
        meshId: "net",
        sources: [
          { vertex: 0 },
          { vertex: 1 },
          { vertex: 2 },
          { vertex: 3 },
          { triangle: 0, weights: [0.25, 0.5, 0.25] },
        ],
        triangles: [
          [0, 1, 4],
          [1, 3, 4],
          [3, 0, 4],
          [0, 3, 2],
        ],
        preservationMode: "sampled",
        sampling: { poses: [{ [axis]: -1 }, { [axis]: 1 }], steps: 4 },
      }),
    ).toBe(true);
    const verified = editor.viewModel().meshes![0]!;
    expect(verified.remesh?.errors).toHaveLength(5);
    // This later edit must not move ahead of the sampling request.
    editor.updateDrawing(sail.id, { x: sail.x + 31.75 });
    await editor.save();
    expect(editor.getSnapshot().error).toBeNull();
    const edited = editor.viewModel();
    expect(f.project(projectId).model).toEqual(base);
    await editor.open(projectId);
    expect(editor.viewModel()).toEqual(edited);
    editor.navigateGeometry("undo");
    expect(editor.viewModel().meshes![0]).toEqual(setup.meshes![0]);
    expect(editor.viewModel().drawItems).toEqual(edited.drawItems);
    editor.navigateGeometry("undo");
    expect(editor.viewModel().meshes![0]!.keyforms).toEqual([]);
    editor.navigateGeometry("redo");
    editor.navigateGeometry("redo");
    expect(editor.viewModel()).toEqual(edited);
    await editor.apply();
    expect(editor.getSnapshot().error).toBeNull();
    expect(f.project(projectId).model).toEqual(edited);
    await editor.navigate("undo");
    expect(f.project(projectId).model).toEqual(base);
    await editor.navigate("redo");
    expect(f.project(projectId).model).toEqual(edited);
    f.reopen();
    expect(f.project(projectId).model).toEqual(edited);
  });
  it("revalidates sampled gestures across unrelated parameter additions and removals", async () => {
    const { f, editor, projectId, base } = await openPaperBoat();
    const meshId = "sail";
    expect(
      editor.editGeometry({
        op: "grid",
        meshId,
        drawItemId: base.drawItems![0]!.id,
        columns: 2,
        rows: 2,
      }),
    ).toBe(true);
    const mesh = editor.viewModel().meshes![0]!;
    expect(
      editor.editGeometry({
        op: "remesh",
        meshId,
        preservationMode: "sampled",
        sampling: { poses: [{}, {}], steps: 2 },
        sources: mesh.vertices.map((_, vertex) => ({ vertex })),
        triangles: mesh.triangles,
      }),
    ).toBe(true);
    const original = structuredClone(editor.changes());
    expect(
      editor.editGeometry({ op: "pin", meshId, vertices: [0], fixed: true }),
    ).toBe(true);
    await editor.save();
    const unused = { ...parameter("unused"), value: 5 };
    f.apply(projectId, [{ type: "addParameter", after: unused }]);
    const tampered = original.at(-1)!;
    if (tampered.type !== "replaceMesh") throw new Error("missing mesh");
    tampered.after!.remesh!.errors[0]!.position = 0.001;
    expect(() =>
      compareChanges(base, f.project(projectId).model, original).resolve(),
    ).toThrow(/复验/);
    for (const pose of [{ unused: 5 }, {}]) {
      if (!("unused" in pose))
        f.apply(projectId, [{ type: "removeParameter", before: unused }]);
      await editor.refreshCurrent();
      await editor.rebase();
      expect(editor.getSnapshot().error).toBeNull();
      await editor.open(projectId);
      const updated = editor.viewModel().meshes![0]!;
      expect(updated.remesh?.sampling?.poses).toEqual([pose, pose]);
      expect(updated.remesh?.errors.map((e) => e.pose)).toEqual([
        pose,
        pose,
        pose,
      ]);
      expect(updated.pinned).toEqual([0]);
      editor.navigateGeometry("undo");
      expect(editor.viewModel().meshes![0]!.pinned).toBeUndefined();
      editor.navigateGeometry("redo");
      expect(editor.viewModel().meshes![0]).toEqual(updated);
    }
    await editor.apply();
    expect(f.project(projectId).model.meshes![0]!.pinned).toEqual([0]);
    await editor.navigate("undo");
    expect(f.project(projectId).model).toEqual(base);
  });
  it("removes an unused pose coordinate together with its attachment edits and restores both", async () => {
    const { f, editor, projectId, base } = await openPaperBoat();
    editor.addParameter();
    const axis = editor.getSnapshot().parameters[0]!.id;
    const drawing = base.drawItems![0]!;
    expect(
      editor.editGeometry([
        {
          op: "grid",
          meshId: "net",
          drawItemId: drawing.id,
          columns: 3,
          rows: 3,
        },
        {
          op: "replaceController",
          controller: {
            id: "cage",
            name: "笼",
            mode: "warp",
            algorithm: "riloom.deformation/1",
            kernel: "riloom.binary64/1",
            origin: [0, 0],
            size: [100, 100],
            rows: 2,
            columns: 2,
            binding: [1, 0, 0, 1, 0, 0],
            nodes: [
              [0, 0],
              [0, 0],
              [0, 0],
              [0, 0],
            ],
            keyforms: [],
          },
        },
        { op: "reparent", id: "net", parent: "cage" },
        {
          op: "moveHandle",
          id: "net",
          target: "vertices",
          index: 4,
          world: [51, 51],
          pose: {},
        },
      ]),
    ).toBe(true);
    await editor.apply();
    const before = f.project(projectId).model;
    expect(before.meshes![0]!.attachment?.pose).toHaveProperty(axis);
    editor.removeParameter(axis);
    expect(editor.getSnapshot().error).toBeNull();
    await editor.save();
    await editor.open(projectId);
    expect(editor.viewModel().parameters).toEqual([]);
    expect(editor.viewModel().meshes![0]!.attachment?.pose).toEqual({});
    expect(editor.canUndoGeometry).toBe(false);
    const cleaned = editor.viewModel();
    expect(
      editor.editGeometry({
        op: "pin",
        meshId: "net",
        vertices: [0],
        fixed: true,
      }),
    ).toBe(true);
    await editor.save();
    await editor.open(projectId);
    expect(editor.canUndoGeometry).toBe(true);
    editor.navigateGeometry("undo");
    expect(editor.viewModel()).toEqual(cleaned);
    expect(editor.canUndoGeometry).toBe(false);
    await editor.apply();
    expect(f.project(projectId).model.parameters).toEqual([]);
    await editor.navigate("undo");
    expect(f.project(projectId).model).toEqual(before);
  });
  it("replays additions over unrelated revisions, but keeps the previous draft when a control changes", async () => {
    const { f, editor, projectId, base } = await openPaperBoat();
    const drawing = base.drawItems![0]!;
    const parent = spine(10);
    expect(
      editor.editGeometry([
        {
          op: "grid",
          meshId: "net",
          drawItemId: drawing.id,
          columns: 2,
          rows: 2,
        },
        { op: "replaceController", controller: parent },
        { op: "reparent", id: "net", parent: "spine" },
      ]),
    ).toBe(true);
    await editor.save();
    await editor.open(projectId);
    editor.navigateGeometry("undo");
    expect(editor.viewModel().meshes).toBeUndefined();
    expect(editor.viewModel().controllers).toBeUndefined();
    editor.navigateGeometry("redo");
    expect(editor.viewModel().meshes?.[0]?.parent).toBe(parent.id);
    f.apply(projectId, [{ type: "addParameter", after: parameter("wave") }]);
    await editor.refreshCurrent();
    await editor.rebase();
    expect(editor.getSnapshot().error).toBeNull();
    await editor.apply();
    const applied = f.project(projectId);
    expect(applied.model.parameters[0]!.id).toBe("wave");
    const mesh = applied.model.meshes![0]!;
    expect(
      editor.editGeometry({
        op: "replaceMesh",
        mesh: { ...mesh, uv: mesh.uv.map(([u, v]) => [1 - u, v]) },
      }),
    ).toBe(true);
    await editor.save();
    const local = editor.viewModel();
    f.apply(projectId, [
      {
        type: "replaceController",
        before: parent,
        after: { ...parent, angle: 45 },
      },
    ]);
    await editor.refreshCurrent();
    await editor.rebase();
    expect(editor.getSnapshot().error).toContain("spine");
    expect(editor.viewModel()).toEqual(local);
    expect(f.project(projectId).model.meshes![0]).toEqual(mesh);
    await editor.open(projectId);
    expect(editor.viewModel()).toEqual(local);
  });
});

describe("S2 Studio collaboration", () => {
  it("keeps an unrelated local draft through a lost external apply response, then compares both edits after reopening", async () => {
    let interrupt = true;
    const { f, editor, storage } = setup((base) => async (request) => {
      const reply = await base(request);
      if (interrupt && request.command === "riloom.project.apply") {
        interrupt = false;
        throw new RiloomError("EFFECT_UNRESOLVED", "响应中断");
      }
      return reply;
    });
    const { projectId } = f.create(),
      p = parameter();
    f.apply(projectId, [{ type: "addParameter", after: p }]);
    await editor.open(projectId);
    editor.updateParameter(p.id, { name: "手调", value: 12 });
    const draft = success(
      f.save(projectId, [
        {
          type: "updateParameter",
          before: p,
          after: { ...p, unit: "deg", value: 5 },
        },
      ]),
    ).result.draft as Draft;
    f.prepare(projectId, draft);
    const review = editor.candidateSession();
    await review.load();
    const local = editor.activeDraftId;
    expect(local).toBeTruthy();
    expect(review.getSnapshot().detail?.source.draftId).toBe(draft.draftId);
    await review.apply();
    expect(review.getSnapshot().retry).toBe(true);
    await review.retry();
    review.dispose();
    expect(storage.getItem("riloom.draft." + projectId)).toBe(local);
    expect(editor.getSnapshot().parameters[0]).toMatchObject({
      name: "手调",
      value: 12,
    });
    const current = f.project(projectId);
    expect(current.model.parameters[0]).toMatchObject({
      value: 5,
      unit: "deg",
    });
    await editor.open(projectId);
    await editor.rebase();
    expect(editor.getSnapshot().error).toContain("同一字段");
    expect(editor.activeDraftId).toBe(local);
    const manual = editor.candidateSession();
    await manual.load(true);
    await manual.choose({
      kind: "parameter",
      objectId: p.id,
      field: "value",
      choice: "candidate",
    });
    await manual.prepare();
    expect(f.project(projectId).revision).toBe(current.revision);
    await manual.apply();
    manual.dispose();
    expect(f.project(projectId).model.parameters[0]).toMatchObject({
      name: "手调",
      unit: "deg",
      value: 12,
    });
    expect(
      editor.getSnapshot().recoverableDrafts.some((d) => d.draftId === local),
    ).toBe(true);
    expect(editor.changes()).toEqual([]);
  });

  it("rebases selected fields at a geometry boundary and keeps concurrent changes to the source drawing", async () => {
    const { f, editor, projectId, base } = await openPaperBoat();
    const drawing = base.drawItems![0]!;
    editor.updateDrawing(drawing.id, { x: Number.NaN });
    expect(editor.changes()).toHaveLength(1);
    editor.updateDrawing(drawing.id, {
      x: drawing.x,
      name: "自动命名",
      opacity: 0.5,
    });
    expect(
      editor.editGeometry({
        op: "grid",
        drawItemId: drawing.id,
        meshId: "sail",
        columns: 2,
        rows: 2,
      }),
    ).toBe(true);
    await editor.save();
    const manual = { ...drawing, name: "保留船帆" };
    f.apply(projectId, [
      { type: "updateDrawItem", before: drawing, after: manual },
    ]);
    await editor.refreshCurrent();
    const review = editor.candidateSession();
    await review.load(true);
    await review.choose({
      kind: "drawing",
      objectId: drawing.id,
      field: "name",
      choice: "current",
    });
    await review.prepare();
    expect(review.getSnapshot().prepared?.candidate.changes).toContainEqual({
      type: "updateDrawItem",
      before: manual,
      after: { ...manual, opacity: 0.5 },
    });
    await review.apply();
    review.dispose();
    expect(editor.viewModel().drawItems![0]).toEqual({
      ...manual,
      opacity: 0.5,
    });
    expect(editor.viewModel().meshes?.[0]?.id).toBe("sail");
  });
});

it("S2 continues from the reviewed candidate when the project advances again before apply", async () => {
  const { editor, f } = setup();
  const { projectId } = f.create(),
    p = parameter("pose");
  f.apply(projectId, [{ type: "addParameter", after: p }]);
  await editor.open(projectId);
  editor.updateParameter(p.id, { value: 10, name: "姿态" });
  await editor.save();
  const old = editor.activeDraftId!;
  f.apply(projectId, [
    { type: "updateParameter", before: p, after: { ...p, value: 20 } },
  ]);
  const session = editor.candidateSession();
  await session.load(true);
  await session.choose({
    kind: "parameter",
    objectId: p.id,
    field: "value",
    choice: "current",
  });
  await session.prepare();
  const prepared = session.getSnapshot().prepared!;
  const unrelated = parameter("independent");
  f.apply(projectId, [{ type: "addParameter", after: unrelated }]);
  await session.apply();
  expect(session.getSnapshot().stale).toBe(true);
  await session.load();
  expect(session.getSnapshot().detail?.source.candidateId).toBe(
    prepared.candidate.candidateId,
  );
  expect(session.getSnapshot().detail?.issue).toBeUndefined();
  await session.prepare();
  await session.apply();
  expect(session.getSnapshot().finished).toBe(true);
  expect(editor.changes()).toEqual([]);
  expect(f.project(projectId).model.parameters).toEqual([
    { ...p, name: "姿态", value: 20 },
    unrelated,
  ]);
  expect(editor.getSnapshot().recoverableDrafts.map((d) => d.draftId)).toEqual(
    expect.arrayContaining([old, prepared.draft.draftId]),
  );
  session.dispose();
});

it("S2 offers an independent copy when another session replaced the same draft during editing", async () => {
  const { editor, f, base } = setup();
  const { projectId } = f.create();
  await editor.open(projectId);
  editor.addParameter();
  const id = editor.getSnapshot().selected!;
  editor.updateParameter(id, { name: "本地版本" });
  await editor.save();
  const old = editor.activeDraftId!;
  const second = new Editor(base, f.store.workspaceId, memoryStorage());
  editors.push(second);
  await second.open(projectId, old);
  second.updateParameter(id, { name: "其他会话" });
  await second.save();
  const session = editor.candidateSession();
  await session.load(true);
  expect(editor.canSaveCopy).toBe(true);
  await session.load(true, true);
  expect(editor.activeDraftId).not.toBe(old);
  expect(
    session.getSnapshot().detail?.models?.candidate.parameters[0]?.name,
  ).toBe("本地版本");
  await session.select("draft/" + old);
  expect(
    session.getSnapshot().detail?.models?.candidate.parameters[0]?.name,
  ).toBe("其他会话");
  expect(editor.getSnapshot().parameters[0]?.name).toBe("本地版本");
  expect(f.project(projectId).revision).toBe(0);
  session.dispose();
});

it("S2 retains a mesh reorder when another client adds a parameter", async () => {
  const { f, editor, projectId, base } = await openPaperBoat();
  editor.editGeometry(
    base.drawItems!.slice(0, 2).map((d, i) => ({
      op: "grid" as const,
      drawItemId: d.id,
      meshId: "layer" + i,
      columns: 2,
      rows: 2,
    })),
  );
  const protectedMesh = editor.viewModel().meshes![1]!;
  expect(
    editor.editGeometry({
      op: "remesh",
      meshId: protectedMesh.id,
      preservationMode: "exact",
      sources: protectedMesh.vertices.map((_, vertex) => ({ vertex })),
      triangles: protectedMesh.triangles,
    }),
  ).toBe(true);
  await editor.apply();
  const proof = f.project(projectId).model.meshes![1]!.remesh;
  expect(proof).toBeDefined();
  const original = f.project(projectId).model.meshes![0]!;
  const draft = success(
    f.save(projectId, [
      { type: "replaceMesh", before: original, after: null },
      { type: "replaceMesh", before: null, after: original, index: 1 },
    ]),
  ).result.draft as Draft;
  f.apply(projectId, [{ type: "addParameter", after: parameter() }]);
  await editor.open(projectId, draft.draftId);
  await editor.rebase();
  expect(editor.getSnapshot().error).toBeNull();
  await editor.apply();
  expect(f.project(projectId).model.meshes!.map((m) => m.id)).toEqual([
    "layer1",
    "layer0",
  ]);
  expect(f.project(projectId).model.meshes![0]!.remesh).toEqual(proof);
  await editor.navigate("undo");
  expect(f.project(projectId).model.meshes![0]).toEqual(original);
});

it.each(["open", "apply", "keep"] as const)(
  "S2 retains the active local version when a second session saves during review before %s",
  async (action) => {
    const { f, editor, base } = setup();
    const { projectId } = f.create(),
      p = parameter();
    f.apply(projectId, [{ type: "addParameter", after: p }]);
    await editor.open(projectId);
    editor.updateParameter(p.id, { name: "手调", value: 12 });
    await editor.save();
    const original = editor.activeDraftId!;
    const other = new Editor(base, f.store.workspaceId, memoryStorage());
    editors.push(other);
    await other.open(projectId, original);
    if (action === "open") {
      const incoming = success(
        f.save(projectId, [
          { type: "addParameter", after: parameter("external") },
        ]),
      ).result.draft as Draft;
      f.prepare(projectId, incoming);
    }
    const session = editor.candidateSession();
    await session.load(action !== "open");
    const skip = (field: string) =>
      session.choose({
        kind: "parameter",
        objectId: p.id,
        field,
        choice: "current",
      });
    if (action !== "open") await skip("value");
    if (action === "keep") await skip("name");
    else await session.prepare();
    other.updateParameter(p.id, { name: "另一会话", value: 4 });
    await other.save();
    if (action === "open") await session.openPrepared();
    else if (action === "apply") await session.apply();
    else await session.keepCurrent();
    expect(editor.activeDraftId).toBe(original);
    expect(editor.canSaveCopy).toBe(true);
    expect(editor.viewModel().parameters[0]).toMatchObject({
      name: "手调",
      value: 12,
    });
    expect(f.project(projectId).model.parameters[0]).toEqual(
      action === "apply" ? { ...p, name: "手调" } : p,
    );
    if (action === "open") await session.load(true, true);
    else await editor.saveCopy();
    session.dispose();
    const copy = editor.activeDraftId!;
    expect(copy).not.toBe(original);
    await editor.open(projectId, original);
    expect(editor.viewModel().parameters[0]).toMatchObject({
      name: "另一会话",
      value: 4,
    });
    await editor.open(projectId, copy);
    expect(editor.viewModel().parameters[0]).toMatchObject({
      name: "手调",
      value: 12,
    });
  },
);

it("S2 preserves the remaining gesture boundary after skipping the first mesh in a batch", async () => {
  const { editor, base, f, projectId } = await openPaperBoat();
  const grid = (i: number) => ({
    op: "grid" as const,
    meshId: "grid" + i,
    drawItemId: base.drawItems![i]!.id,
    columns: 2,
    rows: 2,
  });
  expect(editor.editGeometry(grid(0))).toBe(true);
  expect(editor.editGeometry([grid(1), grid(2)])).toBe(true);
  await editor.save();
  f.apply(projectId, [{ type: "addParameter", after: parameter() }]);
  const session = editor.candidateSession();
  await session.load(true);
  await session.choose({
    kind: "mesh",
    objectId: "grid1",
    field: "object",
    choice: "current",
  });
  await session.prepare();
  await session.openPrepared();
  expect(session.getSnapshot().finished).toBe(true);
  session.dispose();
  const ids = () => editor.viewModel().meshes?.map((m) => m.id) ?? [];
  expect(ids()).toEqual(["grid0", "grid2"]);
  editor.navigateGeometry("undo");
  expect(ids()).toEqual(["grid0"]);
  editor.navigateGeometry("undo");
  expect(ids()).toEqual([]);
  editor.navigateGeometry("redo");
  editor.navigateGeometry("redo");
  expect(ids()).toEqual(["grid0", "grid2"]);
});

it.each(["same", "chosen", "late"] as const)(
  "S2 checks the drawing and driving parameter at the geometry gesture (%s)",
  async (mode) => {
    const { editor, base, f, projectId } = await openPaperBoat();
    const drawing = base.drawItems![0]!,
      axis = parameter("bend");
    f.apply(projectId, [{ type: "addParameter", after: axis }]);
    await editor.open(projectId);
    const x = drawing.x + 10;
    const edit = () => {
      editor.updateParameter(axis.id, { value: 10 });
      editor.updateDrawing(drawing.id, { x });
    };
    if (mode !== "late") edit();
    expect(
      editor.editGeometry({
        op: "grid",
        meshId: "net",
        drawItemId: drawing.id,
        columns: 2,
        rows: 2,
      }),
    ).toBe(true);
    expect(
      editor.editGeometry({
        op: "setKeyform",
        id: "net",
        target: "vertices",
        keyform: {
          id: "tail",
          algorithm: "riloom.deformation/1",
          target: "vertices",
          mode: "grid-linear",
          outside: "reject",
          axes: [axis.id],
          coordinates: [[-30, 30]],
          values: [Array(8).fill(0), [0, 0, 2, 0, 0, 0, 0, 0]],
        },
      }),
    ).toBe(true);
    if (mode === "late") edit();
    await editor.save();
    const manual = {
      ...drawing,
      name: "手动改名",
      x: mode === "chosen" ? x - 3 : x,
    };
    f.apply(projectId, [
      { type: "updateDrawItem", before: drawing, after: manual },
      { type: "updateParameter", before: axis, after: { ...axis, value: 10 } },
    ]);
    const session = editor.candidateSession();
    await session.load(true);
    if (mode === "chosen") {
      await session.choose({
        kind: "drawing",
        objectId: drawing.id,
        field: "x",
        choice: "current",
      });
      expect(session.getSnapshot().detail?.issue?.code).toBe(
        "REVISION_CONFLICT",
      );
      await session.choose({
        kind: "drawing",
        objectId: drawing.id,
        field: "x",
        choice: "candidate",
      });
    }
    if (mode === "late") {
      expect(session.getSnapshot().detail).toMatchObject({
        preview: null,
        issue: { code: "REVISION_CONFLICT" },
      });
    } else {
      expect(session.getSnapshot().detail?.issue).toBeUndefined();
      await session.prepare();
      await session.apply();
      const model = f.project(projectId).model;
      expect(model.meshes?.[0]?.keyforms[0]?.id).toBe("tail");
      expect(model.drawItems![0]).toEqual({ ...manual, x });
    }
    session.dispose();
  },
);

it.each(["before", "after"] as const)(
  "S2 checks the actual parent when a controller changes %s a pose-preserving rebind",
  async (order) => {
    const { editor, base, f, projectId } = await openPaperBoat();
    const controller = spine(0);
    expect(
      editor.editGeometry([
        {
          op: "grid",
          meshId: "net",
          drawItemId: base.drawItems![0]!.id,
          columns: 2,
          rows: 2,
        },
        { op: "replaceController", controller },
      ]),
    ).toBe(true);
    await editor.apply();
    const position = () =>
      evaluatePose(editor.viewModel()).meshes[0]!.vertices[0];
    const initial = position();
    const move = () =>
      editor.editGeometry({ op: "replaceController", controller: spine(0, 2) });
    if (order === "before") expect(move()).toBe(true);
    expect(
      editor.editGeometry({
        op: "reparent",
        id: "net",
        parent: controller.id,
        preserve: { pose: {} },
      }),
    ).toBe(true);
    expect(position()).toEqual(initial);
    if (order === "after") expect(move()).toBe(true);
    await editor.save();
    const original = editor.activeDraftId;
    f.apply(projectId, [
      { type: "replaceController", before: controller, after: spine(0, 10) },
    ]);
    const session = editor.candidateSession();
    await session.load(true);
    await session.choose({
      kind: "controller",
      objectId: controller.id,
      field: "object",
      choice: "candidate",
    });
    await session.prepare();
    if (order === "after") {
      expect(session.getSnapshot().detail).toMatchObject({
        preview: null,
        issue: { code: "REVISION_CONFLICT" },
      });
      expect(session.getSnapshot().prepared).toBeNull();
      expect(editor.activeDraftId).toBe(original);
      expect(f.project(projectId).model.controllers![0]).toEqual(spine(0, 10));
    } else {
      await session.openPrepared();
      expect(session.getSnapshot().finished).toBe(true);
      expect(position()).toEqual(initial);
      editor.navigateGeometry("undo");
      expect(position()).toEqual(initial);
      expect(editor.viewModel().controllers![0]).toEqual(spine(0, 2));
      editor.navigateGeometry("undo");
      expect(position()).toEqual(initial);
      expect(editor.viewModel().controllers![0]).toEqual(spine(0, 10));
    }
    session.dispose();
  },
);

it("S2 projects sampled poses before a later controller edit when an unused new parameter is skipped", async () => {
  const { editor, base } = await openPaperBoat();
  editor.addParameter();
  const axis = editor.getSnapshot().parameters[0]!.id;
  expect(
    editor.editGeometry([
      {
        op: "grid",
        meshId: "net",
        drawItemId: base.drawItems![0]!.id,
        columns: 2,
        rows: 2,
      },
      { op: "replaceController", controller: spine(0) },
      { op: "reparent", id: "net", parent: "spine", preserve: { pose: {} } },
    ]),
  ).toBe(true);
  const mesh = editor.viewModel().meshes![0]!;
  expect(
    editor.editGeometry({
      op: "remesh",
      meshId: mesh.id,
      preservationMode: "sampled",
      sampling: { poses: [{}, {}], steps: 2 },
      sources: mesh.vertices.map((_, vertex) => ({ vertex })),
      triangles: mesh.triangles,
    }),
  ).toBe(true);
  expect(
    editor.editGeometry({ op: "replaceController", controller: spine(0, 2) }),
  ).toBe(true);
  await editor.save();
  const session = editor.candidateSession();
  await session.load(true);
  await session.choose({
    kind: "parameter",
    objectId: axis,
    field: "object",
    choice: "current",
  });
  expect(session.getSnapshot().detail?.issue).toBeUndefined();
  await session.prepare();
  await session.openPrepared();
  expect(session.getSnapshot().finished).toBe(true);
  session.dispose();
  expect(editor.viewModel().parameters).toEqual([]);
  editor.navigateGeometry("undo");
  const result = editor.viewModel().meshes![0]!;
  expect(result.remesh?.sampling?.poses).toEqual([{}, {}]);
  expect(result.remesh?.errors.map((e) => e.pose)).toEqual([{}, {}, {}]);
  expect(editor.viewModel().controllers![0]).toEqual(spine(0));
});
