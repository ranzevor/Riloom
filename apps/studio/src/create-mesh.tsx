import { useState } from "react";
import type { Asset, DrawItem, Vec2 } from "@riloom/contracts";
import {
  GridSize,
  Field,
  type Commit,
  type Inform,
} from "./geometry-fields.js";

export type Outline = {
  text: string | null;
  setText: (text: string | null) => void;
};
export function parseOutline(text: string) {
  const points: Vec2[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const fields = line.trim().split(/[,，\s]+/);
    if (
      fields.length !== 2 ||
      fields.some((x) => !x || !Number.isFinite(Number(x)))
    )
      return null;
    points.push([Number(fields[0]), Number(fields[1])]);
  }
  return points;
}
export function CreateMesh({
  drawing,
  asset,
  commit,
  inform,
  outline,
}: {
  drawing: DrawItem;
  asset: Asset;
  commit: Commit;
  inform: Inform;
  outline: Outline;
}) {
  const [columns, setColumns] = useState(3),
    [rows, setRows] = useState(3);
  const [spacing, setSpacing] = useState(
    Math.max(1, Math.ceil(Math.max(asset.width, asset.height) / 5)),
  );
  const [pinBoundary, setPin] = useState(false);
  const { text, setText } = outline;
  const points = parseOutline(text ?? "");
  const box = [
    "0, 0",
    asset.width + ", 0",
    asset.width + ", " + asset.height,
    "0, " + asset.height,
  ].join("\n");
  function create() {
    const refs = { drawItemId: drawing.id, meshId: crypto.randomUUID() };
    if (text === null) {
      commit({ op: "grid", ...refs, columns, rows });
      return;
    }
    if (!points || points.length < 3) {
      inform("请逐行输入至少三个轮廓点，每行一对 X、Y。");
      return;
    }
    if (
      commit({ op: "contour", ...refs, outline: points, spacing, pinBoundary })
    )
      setText(null);
  }
  return (
    <div className="geo-block">
      <h3>为「{drawing.name}」建立网格</h3>
      <div className="geo-row">
        <button aria-pressed={text === null} onClick={() => setText(null)}>
          规则网格
        </button>
        <button
          aria-pressed={text !== null}
          onClick={() => setText(text ?? box)}
        >
          轮廓布网
        </button>
      </div>
      {text === null ? (
        <>
          <p>
            在素材画框内生成等距顶点和
            UV。之后可以逐点调整、独立编辑接缝或重布网。
          </p>
          <GridSize {...{ columns, rows, setColumns, setRows }} />
          <div className="geo-metrics">
            <span>{columns * rows} 个顶点</span>
            <span>{(columns - 1) * (rows - 1) * 2} 个三角形</span>
          </div>
        </>
      ) : (
        <>
          <p>
            在源纹理上沿边界依次点选，末点自动连接起点。也可以逐行输入像素坐标。画框为{" "}
            {asset.width} × {asset.height}。
          </p>
          <div className="geo-row">
            <button onClick={() => setText("")}>重画轮廓</button>
            <button
              disabled={!text}
              onClick={() =>
                setText(text.trimEnd().split("\n").slice(0, -1).join("\n"))
              }
            >
              撤回末点
            </button>
            <button onClick={() => setText(box)}>使用画框</button>
          </div>
          <label>
            轮廓坐标
            <textarea
              aria-label="轮廓坐标"
              value={text}
              rows={6}
              onChange={(e) => setText(e.target.value)}
            />
          </label>
          {!points && <p>每行使用逗号或空格分隔 X 和 Y。</p>}
          <Field
            name="最大边长（像素）"
            min={Number.MIN_VALUE}
            value={spacing}
            onValue={setSpacing}
          />
          <label className="geo-check">
            <input
              type="checkbox"
              checked={pinBoundary}
              onChange={(e) => setPin(e.target.checked)}
            />
            固定轮廓顶点
          </label>
        </>
      )}
      <button className="primary geo-wide" onClick={create}>
        创建网格
      </button>
    </div>
  );
}
