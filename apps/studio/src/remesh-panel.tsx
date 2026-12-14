import { useState } from "react";
import type {
  Mesh,
  Parameter,
  Pose,
  RemeshInput,
  Triangle,
} from "@riloom/contracts";
import {
  Field,
  IndexField,
  StructuredInput,
  type Commit,
  type Inform,
} from "./geometry-fields.js";
import { flipEdge, simplify, subdivide } from "./retopology.js";

function describe(pose: Pose, parameters: Parameter[]) {
  return (
    parameters
      .filter((p) => Object.hasOwn(pose, p.id))
      .map((p) => p.name + " " + pose[p.id])
      .join(" / ") || "基础姿态"
  );
}
export function RemeshPanel({
  mesh,
  pose,
  parameters,
  face,
  selectFace,
  index,
  select,
  commit,
  inform,
}: {
  mesh: Mesh;
  pose: Pose;
  parameters: Parameter[];
  face: number;
  selectFace: (i: number) => void;
  index: number;
  select: (i: number) => void;
  commit: Commit;
  inform: Inform;
}) {
  const [op, setOp] = useState("insert"),
    [edge, setEdge] = useState(2);
  const [weights, setWeights] = useState<Triangle>([0.5, 0.25, 0.25]);
  const [sampled, setSampled] = useState(false);
  const [poses, setPoses] = useState<Pose[]>([]);
  const [positionTolerance, setPosition] = useState(0.01),
    [uvTolerance, setUV] = useState(0.000001),
    [steps, setSteps] = useState(1);
  const coverage = mesh.remesh,
    tri = mesh.triangles[face]!;
  function config(): Pick<RemeshInput, "preservationMode" | "sampling"> {
    return sampled
      ? {
          preservationMode: "sampled",
          sampling: { poses, positionTolerance, uvTolerance, steps },
        }
      : { preservationMode: "exact" };
  }
  function prepare() {
    try {
      const input =
        op === "insert"
          ? subdivide(mesh, face, weights)
          : op === "flip"
            ? flipEdge(mesh, face, edge)
            : simplify(mesh, index);
      if (commit({ op: "remesh", meshId: mesh.id, ...input, ...config() })) {
        if (op === "insert") select(mesh.vertices.length);
      }
    } catch (error) {
      inform(error instanceof Error ? error.message : "请检查来源面片。");
    }
  }
  return (
    <>
      <div className="geo-block">
        <label>
          调整拓扑
          <select value={op} onChange={(e) => setOp(e.target.value)}>
            <option value="insert">面内加点</option>
            <option value="flip">翻转共边</option>
            <option value="remove">移除内部顶点</option>
          </select>
        </label>
        {op === "remove" ? (
          <IndexField
            name="顶点"
            index={index}
            count={mesh.vertices.length}
            onSelect={select}
          />
        ) : (
          <IndexField
            name="来源面片"
            index={face}
            count={mesh.triangles.length}
            onSelect={selectFace}
          />
        )}
        {op === "insert" && (
          <>
            <p>新顶点按三个来源权重定位，权重之和为 1。</p>
            <div className="geo-triple">
              {tri.map((v, j) => (
                <Field
                  key={face + "-" + j}
                  name={"权重 " + v}
                  min={0}
                  max={1}
                  value={weights[j]!}
                  onValue={(n) => {
                    const next: Triangle = [...weights];
                    next[j] = n;
                    setWeights(next);
                  }}
                />
              ))}
            </div>
          </>
        )}
        {op === "flip" && (
          <label>
            共边
            <select
              value={edge}
              onChange={(e) => setEdge(Number(e.target.value))}
            >
              {tri.map((v, j) => (
                <option value={j} key={j}>
                  {v} — {tri[(j + 1) % 3]}
                </option>
              ))}
            </select>
          </label>
        )}
        <label>
          保留方式
          <select
            value={sampled ? "sampled" : "exact"}
            onChange={(e) => setSampled(e.target.value === "sampled")}
          >
            <option value="exact">精确保留</option>
            <option value="sampled">按指定姿态采样</option>
          </select>
        </label>
        {!sampled ? (
          <p>沿原始边界自动分片。检查所有关键形及祖先控制的完整支持域。</p>
        ) : (
          <>
            <button onClick={() => setPoses([...poses, { ...pose }])}>
              加入当前预览姿态
            </button>
            {!poses.length && (
              <p>请先指定至少一个姿态。可在左侧改变参数后添加下一个姿态。</p>
            )}
            <ol className="geo-poses">
              {poses.map((p, i) => (
                <li key={i}>
                  {describe(p, parameters)}{" "}
                  <button
                    aria-label={"移除姿态 " + i}
                    onClick={() => setPoses(poses.filter((_, j) => i !== j))}
                  >
                    ×
                  </button>
                </li>
              ))}
            </ol>
            {poses.length > 1 && (
              <Field
                name="每段线性轨迹的步数"
                min={1}
                max={4096}
                step={1}
                value={steps}
                onValue={setSteps}
              />
            )}
            <div className="geo-pair">
              <Field
                name="位置容差（像素）"
                min={0}
                value={positionTolerance}
                onValue={setPosition}
              />
              <Field
                name="UV 分量容差"
                min={0}
                value={uvTolerance}
                onValue={setUV}
              />
            </div>
          </>
        )}
        <button
          className="primary geo-wide"
          disabled={sampled && !poses.length}
          onClick={prepare}
        >
          检查并重布网
        </button>
      </div>
      {coverage && (
        <div className="geo-block">
          <h3>
            {coverage.preservationMode === "exact"
              ? "精确覆盖已核对"
              : "采样范围已核对"}
          </h3>
          <p>
            {coverage.sources.length} 个顶点保留来源 · {mesh.triangles.length}{" "}
            个面片
          </p>
          {coverage.sampling && (
            <>
              <p>
                {coverage.errors.length} 个样本 · 最大位置误差{" "}
                {Math.max(...coverage.errors.map((e) => e.position))} 像素 ·
                最大 UV 误差 {Math.max(...coverage.errors.map((e) => e.uv))}
              </p>
              <details>
                <summary>逐个查看误差与位置</summary>
                {coverage.errors.map((e, i) => (
                  <p key={i}>
                    {describe(e.pose, parameters)}
                    <br />
                    位置 {e.position} · ({e.positionAt.join(", ")}) · 面片{" "}
                    {e.positionFaces.join(" → ")}
                    <br />
                    UV {e.uv} · ({e.uvAt.join(", ")}) · 面片{" "}
                    {e.uvFaces.join(" → ")}
                  </p>
                ))}
              </details>
            </>
          )}
        </div>
      )}
      <StructuredInput
        title="自定义来源与连接"
        value={{ ...subdivide(mesh, face, weights), ...config() }}
        inform={inform}
        save={(input) => commit({ ...input, op: "remesh", meshId: mesh.id })}
      />
    </>
  );
}
