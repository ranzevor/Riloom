import { useState } from "react";
import {
  type DrawItem,
  type Keyform,
  type KeyTarget,
  type Parameter,
  type Pose,
  type Vec2,
} from "@riloom/contracts";
import { captureKey, keyPose } from "@riloom/authoring";
import { keyValues } from "@riloom/core";
import { existingLayout, makeBlock, newLayout, targets } from "./key-layout.js";
import {
  Field,
  IndexField,
  Pair,
  StructuredInput,
  targetNames,
  type Commit,
  type GeometryObject,
  type Inform,
} from "./geometry-fields.js";

type Props = {
  object: GeometryObject;
  drawing: DrawItem | undefined;
  parameters: Parameter[];
  target: KeyTarget;
  commit: Commit;
  inform: Inform;
};
export function AxisSetup({
  object,
  drawing,
  target,
  parameters,
  inform,
  block,
  save,
}: { block: Keyform | undefined; save: (k: Keyform) => boolean } & Props) {
  const [axes, setAxes] = useState(
    () => block?.axes.map((id) => parameters.find((a) => a.id === id)!) ?? [],
  );
  const [mode, setMode] = useState<Keyform["mode"]>(
    block?.mode ?? "grid-linear",
  );
  const [fallback, setFallback] = useState(
    !!block && block.outside !== "reject",
  );
  const [layout, setLayout] = useState(() => existingLayout(block, axes));
  function toggle(p: Parameter) {
    const ids = axes.map((a) => a.id);
    const next = ids.includes(p.id)
      ? axes.filter((a) => a.id !== p.id)
      : [...axes, p];
    if (next.length > 8) {
      inform("单个关键形最多使用 8 个参数轴。");
      return;
    }
    setAxes(next);
    setLayout(newLayout(next));
  }
  return (
    <div className="geo-layout">
      <label>
        插值方式
        <select
          value={mode}
          onChange={(e) => {
            setMode(e.target.value as Keyform["mode"]);
            setFallback(false);
          }}
        >
          <option value="grid-linear">规则多轴</option>
          <option value="simplex-linear">稀疏单纯形</option>
        </select>
      </label>
      <h4>活动轴 · {axes.length}</h4>
      {parameters.map((p) => (
        <label className="geo-check" key={p.id}>
          <input
            type="checkbox"
            checked={axes.some((a) => a.id === p.id)}
            onChange={() => toggle(p)}
          />
          {p.name}{" "}
          <small>
            {p.min} 至 {p.max}
          </small>
        </label>
      ))}
      {!axes.length ? (
        <p>零轴保存为一个固定值。需要插值时，在左侧添加参数并勾选。</p>
      ) : mode === "grid-linear" ? (
        axes.map((a, i) => (
          <label key={a.id}>
            {i + 1} · {a.name} 关键坐标
            <input
              required
              value={layout.grid[i]}
              onChange={(e) =>
                setLayout({
                  ...layout,
                  grid: layout.grid.map((line, j) =>
                    i === j ? e.target.value : line,
                  ),
                })
              }
            />
          </label>
        ))
      ) : (
        <>
          <label>
            关键点 · 每行按 {axes.map((a) => a.name).join("、")} 排列
            <textarea
              aria-label="稀疏关键点"
              required
              rows={4}
              value={layout.points}
              onChange={(e) => setLayout({ ...layout, points: e.target.value })}
            />
          </label>
          <label>
            单纯形连接 · 每行 {axes.length + 1} 个序号，从 0 开始
            <textarea
              aria-label="单纯形连接"
              required
              rows={3}
              value={layout.cells}
              onChange={(e) => setLayout({ ...layout, cells: e.target.value })}
            />
          </label>
        </>
      )}
      {axes.length > 0 && (
        <label>
          域外处理
          <select
            value={fallback ? "fallback" : "reject"}
            onChange={(e) => setFallback(e.target.value === "fallback")}
          >
            <option value="reject">拒绝未定义组合</option>
            <option value="fallback">
              {mode === "grid-linear" ? "夹紧到关键坐标范围" : "选择最近关键点"}
            </option>
          </select>
        </label>
      )}
      {block && <p>只保留同轴序、同坐标的值。其他位置按基础形状初始化。</p>}
      <button
        className="primary geo-wide"
        onClick={() => {
          try {
            save(
              makeBlock(
                object,
                drawing,
                target,
                axes,
                mode,
                layout,
                fallback,
                block,
              ),
            );
          } catch (error) {
            inform(
              error instanceof Error ? error.message : "请检查关键坐标和连接",
            );
          }
        }}
      >
        {block ? "更新键位" : "创建关键形"}
      </button>
    </div>
  );
}

export function KeyPanel(
  props: Props & {
    chooseTarget: (t: KeyTarget) => void;
    index: number;
    select: (v: number) => void;
    keyIndex: number;
    chooseKey: (i: number, pose: Pose) => void;
    pose: Pose;
  },
) {
  const {
    object,
    target,
    parameters,
    commit,
    inform,
    chooseTarget,
    index,
    select,
    keyIndex,
    chooseKey,
    pose,
  } = props;
  const [copied, setCopied] = useState<number[] | null>(null);
  const block = object.keyforms.find((k) => k.target === target);
  const values = block ? keyValues(block) : [];
  const value = values[keyIndex];
  const key = block ? keyPose(block, keyIndex) : {};
  const active = Object.entries(key).every(([axis, x]) => pose[axis] === x);
  function save(k: Keyform | null) {
    const applied = commit({
      op: "setKeyform",
      id: object.id,
      target,
      keyform: k,
    });
    if (applied && k) chooseKey(0, keyPose(k, 0));
    return applied;
  }
  function change(input: number[], offset = 0) {
    if (!block) return false;
    const copy = structuredClone(block);
    keyValues(copy)[keyIndex]!.splice(offset, input.length, ...input);
    return commit({ op: "setKeyform", id: object.id, target, keyform: copy });
  }
  function capture() {
    if (!block) return;
    try {
      const next = captureKey(block, parameters, pose, crypto.randomUUID());
      if (
        next.keyform === block ||
        commit({
          op: "setKeyform",
          id: object.id,
          target,
          keyform: next.keyform,
        })
      ) {
        chooseKey(next.index, keyPose(next.keyform, next.index));
        inform("");
      }
    } catch (error) {
      inform(
        error instanceof Error ? error.message : "请检查姿态是否在支持域内",
      );
    }
  }
  const points = target === "vertices" || target === "nodes";
  const fixed =
    target === "vertices" &&
    "drawItemId" in object &&
    object.pinned?.includes(index);
  const width =
    "drawItemId" in object
      ? object.vertices.length
      : object.mode === "warp"
        ? object.nodes.length
        : 1;
  const offset = points ? 2 * index : 0;
  return (
    <>
      <div className="geo-block">
        <label>
          驱动属性
          <select
            value={target}
            onChange={(e) => chooseTarget(e.target.value as KeyTarget)}
          >
            {targets(object).map((t) => (
              <option key={t} value={t}>
                {targetNames[t]}
                {object.keyforms.some((k) => k.target === t) ? " · 已设置" : ""}
              </option>
            ))}
          </select>
        </label>
        {block && value ? (
          <>
            <div className="geo-heading">
              <h3>
                {block.mode === "grid-linear" ? "规则多轴" : "稀疏单纯形"}
              </h3>
              <small>{block.axes.length} 轴</small>
            </div>
            <IndexField
              name="关键形"
              index={keyIndex}
              count={values.length}
              onSelect={(i) => chooseKey(i, keyPose(block, i))}
            />
            {values.length <= 24 && (
              <div className="geo-chips">
                {values.map((_, i) => (
                  <button
                    key={i}
                    aria-pressed={keyIndex === i && active}
                    aria-label={"关键形 " + i}
                    onClick={() => chooseKey(i, keyPose(block, i))}
                  >
                    {block.axes
                      .map((axis) => keyPose(block, i)[axis])
                      .join(" · ") || "固定值"}
                  </button>
                ))}
              </div>
            )}
            <p>
              {block.axes
                .map(
                  (axis) =>
                    parameters.find((p) => p.id === axis)!.name +
                    " " +
                    key[axis],
                )
                .join(" / ") || "固定值"}
            </p>
            {!active && (
              <button
                className="geo-wide"
                onClick={() => chooseKey(keyIndex, key)}
              >
                定位到选中关键形
              </button>
            )}
            {!active && (
              <button className="primary geo-wide" onClick={capture}>
                记录当前姿态为关键形
              </button>
            )}
            {points && (
              <IndexField
                name={target === "vertices" ? "顶点" : "节点"}
                index={index}
                count={width}
                onSelect={select}
              />
            )}
            {value.length === 1 ? (
              <Field
                key={keyIndex}
                disabled={!active}
                name={targetNames[target] + "键值"}
                value={value[0]!}
                onValue={(x) => change([x])}
                {...(target === "opacity" ? { min: 0, max: 1 } : {})}
              />
            ) : (
              <Pair
                key={index + "-" + keyIndex}
                name={targetNames[target]}
                disabled={!active || !!fixed}
                value={value.slice(offset, offset + 2) as Vec2}
                onValue={(p) => change(p, offset)}
              />
            )}
            {active && (
              <div className="geo-row">
                <button onClick={() => setCopied([...value])}>复制键值</button>
                <button
                  disabled={
                    !copied ||
                    copied.length !== value.length ||
                    copied.every((v, i) => value[i] === v)
                  }
                  onClick={() => copied && change(copied)}
                >
                  粘贴键值
                </button>
                {points && (
                  <button
                    disabled={!!fixed || (!value[offset] && !value[offset + 1])}
                    onClick={() => change([0, 0], offset)}
                  >
                    位移归零
                  </button>
                )}
              </div>
            )}
            <p>
              {fixed
                ? "该顶点已固定，可在网格面板解除固定。"
                : active
                  ? points
                    ? "拖动画布手柄只写入这个键位的局部位移。"
                    : "按当前键位保存完整属性值。"
                  : "正在预览插值。可记录当前形状，或返回已有键位。"}
            </p>
          </>
        ) : (
          <AxisSetup {...props} block={block} save={save} />
        )}
      </div>
      {block && (
        <>
          <details className="geo-block">
            <summary>调整活动轴与键位</summary>
            <AxisSetup
              key={
                block.mode === "grid-linear"
                  ? JSON.stringify(block.coordinates)
                  : String(block.points.length)
              }
              {...props}
              block={block}
              save={save}
            />
          </details>
          <StructuredInput
            title="关键形数据"
            value={block}
            inform={inform}
            save={save}
          />
          <button className="geo-danger geo-wide" onClick={() => save(null)}>
            移除这组关键形
          </button>
        </>
      )}
    </>
  );
}
