import { useState } from "react";
import type {
  Asset,
  OpeningRecipe,
  PaintPoint,
  Pose,
  ProjectModel,
} from "@riloom/contracts";
import { Field } from "./geometry-fields.js";
import { rectangle, type Tool } from "./paint-canvas.js";

export type Mark = "cut" | "frontProtection" | "backProtection";
export function straight(
  asset: Asset,
  axis: "x" | "y",
  value?: number,
): OpeningRecipe["cut"] {
  const at = value ?? (axis === "x" ? asset.height : asset.width) / 2;
  return {
    axis,
    front: "positive",
    points:
      axis === "x"
        ? [
            { x: 0, y: at },
            { x: asset.width, y: at },
          ]
        : [
            { x: at, y: 0 },
            { x: at, y: asset.height },
          ],
  };
}
export function axisName(recipe: OpeningRecipe) {
  return recipe.cut.axis === "x" ? "横向" : "纵向";
}
export function CutTools({
  asset,
  recipe,
  change,
  mark,
  setMark,
  tool,
  setTool,
  points,
  add,
  finish,
  undo,
  protect,
}: {
  asset: Asset;
  recipe: OpeningRecipe;
  change: (r: OpeningRecipe) => void;
  mark: Mark;
  setMark: (m: Mark) => void;
  tool: Tool;
  setTool: (n: Tool) => void;
  points: PaintPoint[];
  add: (p: PaintPoint) => void;
  finish: () => void;
  undo: () => void;
  protect: (pts: PaintPoint[]) => void;
}) {
  const [coord, setCoord] = useState({ x: 0, y: 0, w: 1, h: 1 });
  const { cut } = recipe;
  const horizontal = cut.axis === "x",
    limit = horizontal ? asset.height : asset.width;
  const offset = horizontal ? cut.points[0]!.y : cut.points[0]!.x;
  const polygon = mark === "cut" || tool === "polygon";
  const setStraight = (n: number) =>
    change({
      ...recipe,
      cut: { ...straight(asset, cut.axis, n), front: cut.front },
    });
  return (
    <>
      <div className="op-row op-modes">
        {(
          [
            ["cut", "切线"],
            ["frontProtection", "保护前沿"],
            ["backProtection", "保护后沿"],
          ] as const
        ).map(([mode, label]) => (
          <button
            key={mode}
            aria-pressed={mode === mark}
            onClick={() => setMark(mode)}
          >
            {label}
          </button>
        ))}
      </div>
      {mark === "cut" ? (
        <>
          <div className="op-duo">
            <label>
              切线方向
              <select
                value={cut.axis}
                onChange={(e) =>
                  change({
                    ...recipe,
                    cut: straight(asset, e.target.value as "x" | "y"),
                  })
                }
              >
                <option value="x">横向</option>
                <option value="y">纵向</option>
              </select>
            </label>
            <label>
              前沿位置
              <select
                value={cut.front}
                onChange={(e) =>
                  change({
                    ...recipe,
                    cut: {
                      ...cut,
                      front: e.target.value as "positive" | "negative",
                    },
                  })
                }
              >
                <option value="positive">{horizontal ? "下侧" : "右侧"}</option>
                <option value="negative">{horizontal ? "上侧" : "左侧"}</option>
              </select>
            </label>
          </div>
          <div className="op-range">
            <Field
              name="直线位置"
              min={0}
              max={limit}
              value={offset}
              onValue={(n) => setStraight(n)}
            />
            <input
              type="range"
              aria-label="移动直线"
              min={0}
              max={limit}
              step={0.5}
              value={offset}
              onChange={(e) => setStraight(e.target.valueAsNumber)}
            />
          </div>
          <p>
            在画布上沿{axisName(recipe)}
            标出两个或更多点，按回车替换切线。两端自动延伸至画框。
          </p>
        </>
      ) : (
        <>
          <div className="op-row">
            <button
              aria-pressed={tool === "rectangle"}
              onClick={() => setTool("rectangle")}
            >
              矩形
            </button>
            <button
              aria-pressed={tool === "polygon"}
              onClick={() => setTool("polygon")}
            >
              多边形
            </button>
          </div>
          <p>
            {polygon
              ? "逐点选择后按回车闭合。"
              : "在画布上拖动，或按空格选中一个纹素。"}
            保护区决定细节归属，优先于切线。
          </p>
        </>
      )}
      {polygon && (
        <div className="op-row">
          <button
            disabled={points.length < (mark === "cut" ? 2 : 3)}
            onClick={finish}
          >
            {mark === "cut" ? "使用折线" : "闭合保护区"} · {points.length}
          </button>
          <button disabled={!points.length} onClick={undo}>
            撤回一点
          </button>
        </div>
      )}
      <details>
        <summary>输入纹素坐标</summary>
        <div className="op-duo">
          <Field
            name="起点 X"
            min={0}
            max={asset.width}
            value={coord.x}
            onValue={(x) => setCoord({ ...coord, x })}
          />
          <Field
            name="起点 Y"
            min={0}
            max={asset.height}
            value={coord.y}
            onValue={(y) => setCoord({ ...coord, y })}
          />
          {!polygon && (
            <>
              <Field
                name="保护宽度"
                min={0.01}
                max={asset.width}
                value={coord.w}
                onValue={(w) => setCoord({ ...coord, w })}
              />
              <Field
                name="保护高度"
                min={0.01}
                max={asset.height}
                value={coord.h}
                onValue={(h) => setCoord({ ...coord, h })}
              />
            </>
          )}
        </div>
        <button
          onClick={() =>
            polygon
              ? add({ x: coord.x, y: coord.y })
              : protect(rectangle(coord.x, coord.y, coord.w, coord.h))
          }
        >
          {polygon ? "添加坐标点" : "添加保护矩形"}
        </button>
      </details>
      {mark !== "cut" && (
        <div className="op-row">
          <span>{recipe[mark]?.length ?? 0} 个保护轮廓</span>
          <button
            disabled={!recipe[mark]?.length}
            onClick={() =>
              change({ ...recipe, [mark]: recipe[mark]!.slice(0, -1) })
            }
          >
            撤回轮廓
          </button>
          <button
            disabled={!recipe[mark]?.length}
            onClick={() => change({ ...recipe, [mark]: [] })}
          >
            清空本侧
          </button>
        </div>
      )}
    </>
  );
}
export function PoseTools({
  model,
  pose,
  onPose,
  recipe,
  change,
}: {
  model: ProjectModel;
  pose: Pose;
  onPose: (p: Pose) => void;
  recipe: OpeningRecipe;
  change?: (r: OpeningRecipe) => void;
}) {
  const parameters = model.parameters;
  const [at, setAt] = useState(0);
  const [kind, setKind] = useState<"defect" | "step" | "extremum">("defect");
  const path = recipe.sampling;
  const marks = path?.landmarks ?? [];
  const patch = (next: NonNullable<OpeningRecipe["sampling"]>) =>
    change?.({ ...recipe, sampling: next });
  function resetPath() {
    const edited = { ...recipe };
    delete edited.sampling;
    change?.(edited);
    onPose({});
  }
  if (!parameters.length)
    return (
      <>
        <p>当前工程没有驱动参数，检查静止姿态。</p>
        {change && path && <button onClick={resetPath}>清除失效轨迹</button>}
      </>
    );
  return (
    <>
      {parameters.map((p) => (
        <div className="op-range" key={p.id}>
          <Field
            name={p.name}
            value={pose[p.id] ?? p.value}
            min={p.min}
            max={p.max}
            onValue={(n) => onPose({ ...pose, [p.id]: n })}
          />
          <input
            aria-label={p.name + " 预览"}
            type="range"
            step="any"
            value={pose[p.id] ?? p.value}
            min={p.min}
            max={p.max}
            onChange={(e) =>
              onPose({ ...pose, [p.id]: e.target.valueAsNumber })
            }
          />
        </div>
      ))}
      <div className="op-row">
        <button onClick={() => onPose({})}>复位姿态</button>
        {change && (
          <button
            onClick={() =>
              patch({ ...path, poses: [...(path?.poses ?? []), { ...pose }] })
            }
          >
            加入当前姿态
          </button>
        )}
      </div>
      {change &&
        (path ? (
          <>
            <p>
              自定义轨迹 · {path.poses.length}{" "}
              个姿态。按顺序连接，自动加入相关键位与中点。
            </p>
            <div className="op-path">
              {path.poses.map((p, i) => (
                <button key={i} onClick={() => onPose(p)}>
                  姿态 {i}
                </button>
              ))}
            </div>
            <div className="op-row">
              <button
                disabled={path.poses.length < 2}
                onClick={() =>
                  patch({
                    ...path,
                    poses: path.poses.slice(0, -1),
                    landmarks: marks.filter(
                      (m) => m.at <= path.poses.length - 2,
                    ),
                  })
                }
              >
                撤回姿态
              </button>
              <button onClick={resetPath}>自动范围</button>
            </div>
            <div className="op-duo">
              <Field
                name="每段步数"
                value={path.steps ?? 1}
                min={1}
                max={4096}
                step={1}
                onValue={(steps) => patch({ ...path, steps })}
              />
              <Field
                name="样本预算"
                value={path.maxSamples ?? 4096}
                min={1}
                max={4096}
                step={1}
                onValue={(maxSamples) => patch({ ...path, maxSamples })}
              />
            </div>
            <label className="op-check">
              <input
                type="checkbox"
                checked={path.tolerance !== undefined}
                onChange={(e) => {
                  const updated = { ...path };
                  if (e.target.checked) updated.tolerance = 0.25;
                  else delete updated.tolerance;
                  patch(updated);
                }}
              />
              自适应细分
            </label>
            {path.tolerance !== undefined && (
              <Field
                name="中点偏差上限"
                min={Number.MIN_VALUE}
                value={path.tolerance}
                onValue={(tolerance) => patch({ ...path, tolerance })}
              />
            )}
            <details>
              <summary>补充检查时刻 · {marks.length}</summary>
              <p>例如 0.5 表示从姿态 0 到姿态 1 的中点。</p>
              <div className="op-duo">
                <label>
                  检查类型
                  <select
                    value={kind}
                    onChange={(e) => setKind(e.target.value as typeof kind)}
                  >
                    <option value="defect">已知缺陷</option>
                    <option value="extremum">曲线极值</option>
                    <option value="step">阶跃两侧</option>
                  </select>
                </label>
                <Field
                  name="轨迹位置"
                  min={0}
                  max={path.poses.length - 1}
                  value={at}
                  onValue={setAt}
                />
              </div>
              <button
                disabled={at > path.poses.length - 1}
                onClick={() =>
                  patch({ ...path, landmarks: [...marks, { at, kind }] })
                }
              >
                添加时刻
              </button>
              {marks.map((m, i) => (
                <div className="op-row" key={i}>
                  {{ step: "阶跃", defect: "缺陷", extremum: "极值" }[m.kind]} ·{" "}
                  {m.at}
                  <button
                    onClick={() =>
                      patch({
                        ...path,
                        landmarks: marks.filter((_, j) => j !== i),
                      })
                    }
                  >
                    移除
                  </button>
                </div>
              ))}
            </details>
          </>
        ) : (
          <p>
            自动检查相关参数的完整单轴范围。需要联合运动时，按顺序加入预览姿态。
          </p>
        ))}
    </>
  );
}
