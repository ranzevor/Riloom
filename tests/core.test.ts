import { describe, expect, it } from "vitest";
import { applyChanges, canonicalJson } from "../packages/core/dist/index.js";
import {
  validateRequest,
  type Change,
  type ProjectModel,
} from "../packages/contracts/dist/index.js";
import { parameter, request } from "./helpers.js";

it("preserves canonical mesh bytes and rejects non-finite coordinates", () => {
  const points = [
    [0, -0],
    [1 / 127, 0.5],
    [1e-8, 1e21],
  ];
  expect(canonicalJson({ vertices: points, faces: [[0, 1, 2]] })).toBe(
    '{"faces":[[0,1,2]],"vertices":[[0,0],[0.007874015748031496,0.5],[1e-8,1e+21]]}',
  );
  expect(canonicalJson([[1, 2], [{ z: 1, a: 2 }]])).toBe(
    '[[1,2],[{"a":2,"z":1}]]',
  );
  for (const value of [NaN, Infinity, -Infinity])
    expect(() =>
      canonicalJson([
        [0, 1],
        [2, value],
      ]),
    ).toThrow();
});

const model = (): ProjectModel => ({
  projectId: "sample",
  formatVersion: "1.0.0",
  name: "测试",
  canvas: { width: 100, height: 100 },
  parameters: ["a", "b", "c"].map((id) => parameter(id)),
});
it("requires an upgrade before adding or editing a masked drawing or group", () => {
  const source = {
    hash: { algorithm: "sha256", digest: "a".repeat(64) },
    bytes: 4,
  } as const;
  const asset = {
    id: "red",
    name: "底色",
    width: 1,
    height: 1,
    bitDepth: 8,
    pixels: source,
    source,
    colorSpace: "srgb",
    colorSource: "assumed-srgb",
  } as const;
  const drawing = {
    id: "layer",
    assetId: asset.id,
    name: "底色",
    x: 0,
    y: 0,
    visible: true,
    opacity: 1,
    drawOrder: 0,
    orderToken: "a",
  };
  const group = {
    id: "window",
    name: "窗",
    visible: true,
    opacity: 1,
    drawOrder: 1,
    orderToken: "b",
    compositeMode: "isolated",
  } as const;
  const mask = {
    source,
    psdLayer: 0,
    width: 0,
    height: 0,
    left: 0,
    top: 0,
    defaultColor: 0,
    linked: true,
    density: 1,
    disabled: false,
  } as const;
  const plain: ProjectModel = {
    ...model(),
    formatVersion: "1.2.0",
    groups: [],
    assets: [asset],
    drawItems: [],
  };
  const upgrade: Change = {
    type: "setFormat",
    before: "1.2.0",
    after: "1.3.0",
  };
  const writes: Change[] = [
    { type: "addDrawItem", after: { ...drawing, mask } },
    { type: "addGroup", after: { ...group, mask } },
    { type: "updateDrawItem", before: drawing, after: { ...drawing, mask } },
    { type: "updateGroup", before: group, after: { ...group, mask } },
  ];
  for (const write of writes) {
    const before = {
      ...plain,
      drawItems: write.type === "updateDrawItem" ? [drawing] : [],
      groups: write.type === "updateGroup" ? [group] : [],
    };
    expect(() => applyChanges(before, [write, upgrade])).toThrow("遮罩");
    const result = applyChanges(before, [upgrade, write]);
    expect(applyChanges(result.model, result.inverse).model).toEqual(before);
  }
});
describe("parameter operations", () => {
  it("restores values and insertion order through inverse changes", () => {
    const source = model();
    const changed = applyChanges(source, [
      { type: "removeParameter", before: source.parameters[1]! },
      {
        type: "updateParameter",
        before: source.parameters[0]!,
        after: { ...source.parameters[0]!, value: 12 },
      },
      { type: "addParameter", after: parameter("d") },
    ]);
    expect(changed.model.parameters.map((item) => item.id)).toEqual([
      "a",
      "c",
      "d",
    ]);
    expect(applyChanges(changed.model, changed.inverse).model).toEqual(source);
    expect(source.parameters.map((item) => item.id)).toEqual(["a", "b", "c"]);
  });
  it("rejects stale values, invalid ranges, nonfinite values and empty effects", () => {
    const source = model();
    expect(() =>
      applyChanges(source, [
        {
          type: "removeParameter",
          before: { ...source.parameters[0]!, value: 1 },
        },
      ]),
    ).toThrow("参数已被修改");
    for (const invalid of [
      { min: 40 },
      { value: NaN },
      { default: 31 },
      { name: " " },
    ]) {
      expect(() =>
        applyChanges(source, [
          { type: "addParameter", after: { ...parameter("new"), ...invalid } },
        ]),
      ).toThrow();
    }
    expect(() => applyChanges(source, [])).toThrow("没有可应用");
  });
  it("rejects unknown fields and nonfinite command input", () => {
    const input = request(
      "riloom.project.saveDraft",
      {
        draftId: "draft",
        editorId: "editor",
        baseRevision: 0,
        baseStateHash: { algorithm: "sha256", digest: "0".repeat(64) },
        editGeneration: 1,
        changes: [{ type: "addParameter", after: parameter() }],
      },
      { projectId: "sample", expectedDraftVersion: 0 },
    );
    expect(validateRequest(input)).toBe(input);
    expect(() => validateRequest({ ...input, unexpected: true })).toThrow(
      "输入不符合",
    );
    expect(() =>
      validateRequest({
        ...input,
        arguments: {
          ...input.arguments,
          changes: [
            {
              type: "addParameter",
              after: { ...parameter(), value: Infinity },
            },
          ],
        },
      }),
    ).toThrow("输入不符合");
  });
});
