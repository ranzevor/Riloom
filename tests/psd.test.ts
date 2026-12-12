import { afterEach, expect, it } from "vitest";
import { writePsdBuffer, type Layer } from "ag-psd";
import { Editor } from "../apps/studio/src/editor.js";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import type {
  Asset,
  Candidate,
  Draft,
  LayerGroup,
  BlobRef,
} from "../packages/contracts/dist/index.js";
import { applyChanges, layerTree } from "../packages/core/dist/index.js";
import { decodePsd } from "../adapters/psd/dist/index.js";
import { hitTest, sampleComposite } from "../packages/renderer/dist/index.js";
import { fixture, request, success } from "./helpers.js";

const boat = readFileSync(
  new URL("./fixtures/paper-boat.psd", import.meta.url),
);
const expected = [
  [
    "水纹",
    38,
    158,
    "2f5f719004f0ea686dfceeb795978a16d7ade1728592b061afb56ff7f7fac83e",
  ],
  [
    "船身",
    48,
    103,
    "d612e765728a77a15070809d5984cb51b43e45b0a402ed3d2c037ba3b0b05252",
  ],
  [
    "船帆",
    91,
    57,
    "6808641d10d7987d199a583627bb71b3c5820c457d91afbe572941f6d1e46168",
  ],
  [
    "金光",
    158,
    68,
    "33a53bea3330712410a90ea2220c2e0ef293c577dc1455e4717aff1a668588f5",
  ],
  [
    "灯芯",
    168,
    78,
    "acbb40a61bd3a883ec0d5408da1f282acfb3f9ea5f395f2cd3d840a58637a19e",
  ],
];
const sha = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");
// Locate layer records in this independently encoded PSD fixture.
function fixtureRecords() {
  let pos = 26;
  for (let i = 0; i < 2; i++) pos += 4 + boat.readUInt32BE(pos);
  pos += 8;
  const count = Math.abs(boat.readInt16BE(pos));
  pos += 2;
  const records: Buffer[] = [];
  for (let i = 0; i < count; i++) {
    const start = pos;
    pos += 16;
    const channels = boat.readUInt16BE(pos);
    pos += 2 + 6 * channels + 12;
    pos += 4 + boat.readUInt32BE(pos);
    records.push(boat.subarray(start, pos));
  }
  return { records, channelStart: pos };
}
function groupOnlyPsd() {
  const section = (bytes: Buffer) => {
    const size = Buffer.alloc(4);
    size.writeUInt32BE(bytes.length);
    return Buffer.concat([size, bytes]);
  };
  const header = Buffer.from(boat.subarray(0, 34));
  header.writeUInt32BE(1, 14);
  header.writeUInt32BE(1, 18);
  const records = fixtureRecords().records.slice(-2),
    count = Buffer.alloc(2);
  count.writeInt16BE(-2);
  const info = section(Buffer.concat([count, ...records]));
  return Buffer.concat([
    header,
    section(Buffer.concat([info, Buffer.alloc(4)])),
    Buffer.alloc(6),
  ]);
}
let test: ReturnType<typeof fixture>;
afterEach(() => test?.dispose());
function setup() {
  test = fixture();
  const projectId = test.create().projectId;
  const input = (bytes: Buffer = boat) =>
    request(
      "riloom.asset.importPsd",
      { name: "航行", psdBase64: bytes.toString("base64") },
      { projectId, expectedDraftVersion: 0 },
    );
  const read = (ref: BlobRef) =>
    test.store.openProject(projectId).read((tx) => tx.readBlob(ref));
  return { projectId, input, read };
}

it("preserves all original RGBA channels, layer positions, nested groups and a legal empty group", () => {
  const decoded = decodePsd(boat);
  expect([decoded.width, decoded.height]).toEqual([256, 256]);
  const rasters = decoded.nodes.filter((n) => n.kind === "raster");
  expect(rasters.map((n) => [n.name, n.left, n.top, sha(n.pixels)])).toEqual(
    expected,
  );
  expect(Array.from(rasters[0]!.pixels.subarray(0, 4))).toEqual([
    17, 31, 43, 0,
  ]);
  expect(decoded.nodes.map((n) => [n.name, n.parent, n.order])).toEqual([
    ["海面", null, 0],
    ["水纹", 0, 0],
    ["纸舟", null, 1],
    ["船身", 2, 0],
    ["船帆", 2, 1],
    ["船灯", 2, 2],
    ["金光", 5, 0],
    ["灯芯", 5, 1],
    ["备用", null, 2],
  ]);
});
it("reopens the original file, layer bytes and tree through apply, undo, backup and recovery", () => {
  const { projectId, input, read } = setup(),
    base = test.project(projectId);
  const command = input(),
    receipt = success(test.execute(command));
  expect(test.execute(command)).toEqual(receipt);
  expect(test.project(projectId)).toMatchObject({
    revision: base.revision,
    stateHash: base.stateHash,
  });
  const draft = receipt.result.draft as Draft;
  success(
    test.execute(
      test.applyRequest(
        projectId,
        draft,
        receipt.result.candidate as Candidate,
      ),
    ),
  );
  test.reopen();
  const applied = test.project(projectId);
  expect(applied.model.formatVersion).toBe("1.2.0");
  expect(applied.model.groups!.map((g) => g.name)).toEqual([
    "航行",
    "海面",
    "纸舟",
    "船灯",
    "备用",
  ]);
  expect(
    Buffer.from(read(applied.model.groups![0]!.document!.source)).equals(boat),
  ).toBe(true);
  expect(
    applied.model.drawItems!.map((drawing, i) => {
      const asset = applied.model.assets![i]!;
      expect(asset.id).toBe(drawing.assetId);
      expect(asset.source).toEqual(applied.model.groups![0]!.document!.source);
      return [drawing.name, drawing.x, drawing.y, sha(read(asset.pixels))];
    }),
  ).toEqual(expected);
  const sourceMap = new Map(
    applied.model.assets!.map((asset) => [
      asset.id,
      { asset, data: read(asset.pixels) },
    ]),
  );
  const items = applied.model.drawItems!,
    groups = applied.model.groups!.map((g) =>
      g.name === "纸舟" ? { ...g, opacity: 0.5 } : g,
    );
  const last = items.at(-1)!;
  expect(layerTree(items, groups)).toHaveLength(1);
  expect(sampleComposite(items, sourceMap, 175, 85, groups)[3]).toBeCloseTo(
    (0.5 * 128) / 255,
    6,
  );
  expect(hitTest(items, sourceMap, 175, 85, groups)).toBe(last.id);
  expect(
    hitTest(
      items,
      sourceMap,
      175,
      85,
      groups.map((g) => (g.name === "纸舟" ? { ...g, visible: false } : g)),
    ),
  ).toBeNull();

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
          directory: "boat-restored.riloom",
          expectedProject: plan.expectedProject,
        },
        workspace,
      ),
    ),
  );
  navigate("redo");
  test.reopen();
  expect(test.project(projectId).model).toEqual(applied.model);
  expect(
    Buffer.from(read(applied.model.groups![0]!.document!.source)).equals(boat),
  ).toBe(true);
});
it("checks PSD provenance on edited drafts and rejects invalid group hierarchies", () => {
  const { projectId, input } = setup(),
    result = success(test.execute(input())).result;
  const original = result.draft as Draft,
    asset = (result.assets as Asset[])[0]!,
    group = (result.groups as LayerGroup[])[0]!;
  const save = (draft: Draft) =>
    test.save(
      projectId,
      draft.changes,
      { expectedDraftVersion: original.draftVersion },
      {
        draftId: original.draftId,
        editorId: original.editorId,
        editGeneration: original.editGeneration + 1,
      },
    );
  const bad = structuredClone(original);
  const add = bad.changes.find(
    (c) => c.type === "addAsset" && c.after.id === asset.id,
  );
  if (add?.type !== "addAsset") throw Error("expected imported asset");
  add.after.psdLayer = 0;
  expect(save(bad)).toMatchObject({
    status: "failed",
    error: { code: "INVALID_INPUT" },
  });
  const badCanvas = structuredClone(original),
    root = badCanvas.changes.find((c) => c.type === "addGroup");
  if (root?.type !== "addGroup" || !root.after.document)
    throw Error("expected PSD root");
  root.after.document.width++;
  expect(save(badCanvas)).toMatchObject({
    status: "failed",
    error: { code: "INVALID_INPUT" },
  });
  const model = applyChanges(
    test.project(projectId).model,
    original.changes,
  ).model;
  const child = model.groups!.find((g) => g.parentId === group.id)!;
  expect(() =>
    applyChanges(model, [
      {
        type: "updateGroup",
        before: child,
        after: { ...child, parentId: child.id },
      },
    ]),
  ).toThrow();
  const legacy = {
    ...test.project(projectId).model,
    formatVersion: "1.0.0" as const,
  };
  delete legacy.assets;
  delete legacy.drawItems;
  const changes = original.changes.map((c) =>
    c.type === "setFormat" ? { ...c, before: legacy.formatVersion } : c,
  );
  const upgraded = applyChanges(legacy, changes);
  expect(applyChanges(upgraded.model, upgraded.inverse).model).toEqual(legacy);
});
it("rejects unsupported blending at its layer and incomplete inputs without a partial import", () => {
  const { projectId, input } = setup(),
    base = test.project(projectId);
  const blend = Buffer.from(boat),
    name = blend.indexOf(Buffer.from("水纹", "utf16le").swap16());
  const key = blend.lastIndexOf("8BIMnorm", name);
  expect(key).toBeGreaterThan(0);
  blend.write("mul ", key + 4, "ascii");
  const unsupported = test.execute(input(blend));
  expect(unsupported).toMatchObject({
    status: "failed",
    error: { code: "UNSUPPORTED_FEATURE" },
  });
  expect(unsupported.error!.message).toContain("水纹");
  expect(unsupported.error!.details).toMatchObject({ layer: "水纹" });
  const broken = Buffer.from(boat),
    channel = fixtureRecords().channelStart;
  expect(broken.readUInt16BE(channel)).toBe(1);
  broken.writeUInt16BE(0, channel + 2);
  const badPixels = test.execute(input(broken));
  expect(badPixels).toMatchObject({
    status: "failed",
    error: { code: "INVALID_INPUT" },
  });
  expect(badPixels.error!.message).toContain("水纹");
  const truncated = test.execute(input(boat.subarray(0, boat.length - 1)));
  expect(truncated).toMatchObject({
    status: "failed",
    error: { code: "INVALID_INPUT" },
  });
  expect(test.project(projectId).model).toEqual(base.model);
  test.store.openProject(projectId).read((tx) => {
    expect(tx.drafts()).toHaveLength(0);
    expect(tx.blobs()).toHaveLength(0);
  });
});
it("retains the original document even when it contains only an empty group", () => {
  const { projectId, input, read } = setup(),
    bytes = groupOnlyPsd();
  const result = success(test.execute(input(bytes))).result;
  expect(result.drawing).toBeNull();
  expect(result.assets).toEqual([]);
  success(
    test.execute(
      test.applyRequest(
        projectId,
        result.draft as Draft,
        result.candidate as Candidate,
      ),
    ),
  );
  test.reopen();
  const model = test.project(projectId).model;
  expect(model.groups!.map((g) => g.name)).toEqual(["航行", "备用"]);
  expect(model.drawItems).toEqual([]);
  expect(
    Buffer.from(read(model.groups![0]!.document!.source)).equals(bytes),
  ).toBe(true);
});
it("opens a PSD with no merged preview and preserves odd-width channel padding", () => {
  const previewStart = 38 + boat.readUInt32BE(34);
  const layered = decodePsd(boat.subarray(0, previewStart));
  expect(
    layered.nodes.filter((n) => n.kind === "raster").map((n) => sha(n.pixels)),
  ).toEqual(expected.map((e) => e[3]));
  const record = Buffer.from(
    fixtureRecords().records.find((row) =>
      row.includes(Buffer.from("灯芯", "utf16le").swap16()),
    )!,
  );
  for (const [i, value] of [0, 0, 2, 3].entries())
    record.writeInt32BE(value, i * 4);
  expect(record.readUInt16BE(16)).toBe(4);
  const channels: Buffer[] = [];
  for (let i = 0; i < 4; i++) {
    const data = Buffer.from([
      0,
      0,
      9 + i,
      8 + i,
      7 + i,
      0,
      6 + i,
      5 + i,
      4 + i,
      0,
    ]);
    record.writeUInt32BE(data.length, 20 + i * 6);
    channels.push(data);
  }
  const section = (bytes: Buffer) => {
    const n = Buffer.alloc(4);
    n.writeUInt32BE(bytes.length);
    return Buffer.concat([n, bytes]);
  };
  const header = Buffer.from(boat.subarray(0, 34));
  header.writeUInt32BE(2, 14);
  header.writeUInt32BE(3, 18);
  const info = section(
    Buffer.concat([Buffer.from([0xff, 0xff]), record, ...channels]),
  );
  const file = Buffer.concat([
    header,
    section(Buffer.concat([info, Buffer.alloc(4)])),
  ]);
  const raster = decodePsd(file).nodes[0];
  if (raster?.kind !== "raster") throw Error("expected a raster layer");
  expect(Array.from(raster.pixels)).toEqual([
    9, 10, 11, 12, 8, 9, 10, 11, 7, 8, 9, 10, 6, 7, 8, 9, 5, 6, 7, 8, 4, 5, 6,
    7,
  ]);
  // The preceding row pad is zero. Neither it nor the next pixel can supply a header.
  const offset = file.indexOf(channels[1]!);
  expect(offset).toBeGreaterThan(0);
  file.writeUInt16BE(4, offset);
  expect(() => decodePsd(file)).toThrow("像素通道长度或压缩方式无效");
});
it("preserves an empty-group deletion when Studio resumes a saved PSD draft", async () => {
  const { projectId, input } = setup();
  const imported = success(test.execute(input())).result;
  success(
    test.execute(
      test.applyRequest(
        projectId,
        imported.draft as Draft,
        imported.candidate as Candidate,
      ),
    ),
  );
  const model = test.project(projectId).model;
  const empty = model.groups!.find((g) => g.name === "备用")!;
  const draft = success(
    test.save(projectId, [{ type: "removeGroup", before: empty }]),
  ).result.draft as Draft;
  const values = new Map<string, string>();
  const editor = new Editor(
    async (command) => test.execute(command),
    test.store.workspaceId,
    {
      getItem: (key) => values.get(key) ?? null,
      setItem: (key, value) => {
        values.set(key, value);
      },
      removeItem: (key) => {
        values.delete(key);
      },
    },
  );
  try {
    await editor.open(projectId, draft.draftId);
    const layer = editor.getSnapshot().drawItems[0]!;
    editor.updateDrawing(layer.id, { visible: false });
    await editor.save();
    await editor.apply();
    expect(editor.getSnapshot().error).toBeNull();
    expect(
      test.project(projectId).model.groups!.some((g) => g.id === empty.id),
    ).toBe(false);
    expect(
      test.project(projectId).model.drawItems!.find((d) => d.id === layer.id)!
        .visible,
    ).toBe(false);
  } finally {
    editor.dispose();
  }
});

function whiteImage(alpha: number[]) {
  return {
    width: 2,
    height: 2,
    data: Uint8ClampedArray.from(alpha.flatMap((a) => [255, 255, 255, a])),
  };
}

it("rejects a fourth spot-ink channel and preserves ordinary merged transparency", () => {
  const { projectId, input, read } = setup();
  const paper = whiteImage([255, 255, 255, 255]);
  const spot = writePsdBuffer({
    width: 2,
    height: 2,
    imageData: paper,
    children: [{ name: "纸", imageData: paper }],
    imageResources: {
      alphaChannelNames: ["Spot ink"],
      alphaChannelDisplayInfo: [
        { kind: "spot", color: { r: 255, g: 0, b: 0 }, opacity: 1 },
      ],
    },
  });
  // The writer emits an RGB preview. Add the fourth plane described by DisplayInfo.
  let preview = 26;
  for (let i = 0; i < 3; i++) preview += 4 + spot.readUInt32BE(preview);
  const layers = Buffer.from(spot.subarray(0, preview));
  layers.writeUInt16BE(4, 12);
  const withSpot = Buffer.concat([
    layers,
    Buffer.alloc(2),
    Buffer.alloc(12, 255),
    Buffer.from([0, 255, 0, 255]),
  ]);
  for (const file of [withSpot, layers])
    expect(test.execute(input(file))).toMatchObject({
      status: "failed",
      error: {
        code: "UNSUPPORTED_FEATURE",
        message: expect.stringContaining("专色"),
      },
    });
  test.store.openProject(projectId).read((tx) => {
    expect(tx.drafts()).toHaveLength(0);
    expect(tx.blobs()).toHaveLength(0);
  });

  const image = whiteImage([0, 128, 255, 255]);
  const transparent = writePsdBuffer(
    {
      width: 2,
      height: 2,
      imageData: image,
      children: [{ name: "透明度", imageData: image }],
    },
    { noBackground: true },
  );
  expect(transparent.readUInt16BE(12)).toBe(4);
  const { assets } = success(test.execute(input(transparent))).result;
  const pixels = read((assets as Asset[])[0]!.pixels);
  expect([...pixels.filter((_, index) => index % 4 === 3)]).toEqual([
    0, 128, 255, 255,
  ]);
});

it.each(["empty", "raster"] as const)(
  "accepts 32 project groups (%s leaf) and rejects a 33rd group",
  (leaf) => {
    const { input } = setup();
    let children: Layer[] =
      leaf === "empty"
        ? []
        : [{ name: "像素", imageData: whiteImage([255, 255, 255, 255]) }];
    for (let i = 0; i < 31; i++) children = [{ name: "组 " + i, children }];
    const makeFile = (layers: Layer[]) =>
      writePsdBuffer({ width: 2, height: 2, children: layers });
    const result = success(test.execute(input(makeFile(children)))).result;
    const groups = result.groups as LayerGroup[];
    expect(groups).toHaveLength(32);
    for (let i = 1; i < groups.length; i++)
      expect(groups[i]!.parentId).toBe(groups[i - 1]!.id);
    if (leaf === "raster")
      expect(result.drawings).toMatchObject([{ parentId: groups.at(-1)!.id }]);
    else expect(result.drawings).toEqual([]);
    expect(
      test.execute(input(makeFile([{ name: "超限", children }]))),
    ).toMatchObject({
      status: "failed",
      error: {
        code: "INVALID_INPUT",
        message: expect.stringContaining("嵌套"),
      },
    });
  },
);

it("counts PSD names in Unicode code points at the project limit", () => {
  const { input } = setup();
  const makeFile = (name: string) =>
    writePsdBuffer({ width: 2, height: 2, children: [{ name, children: [] }] });
  const name = "部".repeat(119) + "🛶";
  const result = success(test.execute(input(makeFile(name)))).result;
  expect((result.groups as LayerGroup[]).at(-1)!.name).toBe(name);
  expect(test.execute(input(makeFile(name + "舟")))).toMatchObject({
    status: "failed",
    error: { code: "INVALID_INPUT", message: expect.stringContaining("120") },
  });
});
