import { useState } from "react";
import type { Mesh, Triangle, Vec2 } from "@riloom/contracts";
import { keyValues } from "@riloom/core";
import {
  Field,
  IndexField,
  Pair,
  StructuredInput,
  replace,
  type Commit,
  type Inform,
} from "./geometry-fields.js";

function addSeam(mesh: Mesh, face: number, vertex: number) {
  const next = structuredClone(mesh);
  const tri = next.triangles[face]!;
  const n = next.vertices.length;
  tri[tri.indexOf(vertex)] = n;
  next.vertices.push([...mesh.vertices[vertex]!]);
  next.uv.push([...mesh.uv[vertex]!]);
  if (mesh.pinned?.includes(vertex)) next.pinned!.push(n);
  for (const k of next.keyforms)
    if (k.target === "vertices")
      for (const v of keyValues(k)) v.push(v[2 * vertex]!, v[2 * vertex + 1]!);
  return next;
}
function compact(mesh: Mesh) {
  const next = structuredClone(mesh);
  const ids = [...new Set(mesh.triangles.flat())].sort((a, b) => a - b);
  const index = new Map(ids.map((v, i) => [v, i]));
  next.vertices = ids.map((i) => mesh.vertices[i]!);
  next.uv = ids.map((i) => mesh.uv[i]!);
  next.triangles = mesh.triangles.map(
    (t) => t.map((i) => index.get(i)!) as Triangle,
  );
  for (const k of next.keyforms)
    if (k.target === "vertices")
      for (const v of keyValues(k)) {
        const selected = ids.flatMap((i) => [v[2 * i]!, v[2 * i + 1]!]);
        v.length = selected.length;
        for (let i = 0; i < v.length; i++) v[i] = selected[i]!;
      }
  delete next.attachment;
  return next;
}

export function MeshPanel({
  mesh,
  index,
  select,
  face,
  selectFace,
  uv,
  commit,
  inform,
}: {
  mesh: Mesh;
  index: number;
  select: (v: number) => void;
  face: number;
  selectFace: (v: number) => void;
  uv: boolean;
  commit: Commit;
  inform: Inform;
}) {
  const [proposal, setProposal] = useState<Triangle | null>(null);
  const current = mesh.triangles[face]!;
  const triangle = proposal ?? current;
  const fixed = mesh.pinned?.includes(index) ?? false;
  const all = current.every((i) => mesh.pinned?.includes(i));
  function pin(vertices: number[], fixed: boolean) {
    return commit({ op: "pin", meshId: mesh.id, vertices, fixed });
  }
  function move(key: "vertices" | "uv", p: Vec2) {
    const points = mesh[key].slice();
    points[index] = p;
    return commit(replace({ ...mesh, [key]: points }));
  }
  function submit(add: boolean) {
    const triangles = mesh.triangles.slice();
    if (add) triangles.push(triangle);
    else triangles[face] = triangle;
    if (commit(replace({ ...mesh, triangles }))) {
      if (add) selectFace(triangles.length - 1);
      setProposal(null);
    }
  }
  return (
    <>
      <div className="geo-block">
        <div className="geo-heading">
          <h3>{uv ? "纹理坐标" : "局部顶点"}</h3>
          <small>从 0 编号</small>
        </div>
        <IndexField
          name="顶点"
          index={index}
          count={mesh.vertices.length}
          onSelect={select}
        />
        {uv ? (
          <Pair
            key={index}
            disabled={fixed}
            name="纹理"
            uv
            value={mesh.uv[index]!}
            onValue={(p) => move("uv", p)}
          />
        ) : (
          <Pair
            key={index}
            disabled={fixed}
            name="静止"
            value={mesh.vertices[index]!}
            onValue={(p) => move("vertices", p)}
          />
        )}
        <div className="geo-row">
          <button onClick={() => pin([index], !fixed)}>
            {fixed ? "解除顶点固定" : "固定当前顶点"}
          </button>
          <button onClick={() => pin(current, !all)}>
            {all ? "解除面片固定" : "固定当前面片"}
          </button>
        </div>
        {!!mesh.pinned?.length && (
          <p>
            已固定 {mesh.pinned.length} 个顶点，零局部位移，随父控制运动。
            <button onClick={() => pin(mesh.pinned!, false)}>全部解锁</button>
          </p>
        )}
        <p>
          {uv
            ? "左上角为 (0, 0)，右下角为 (1, 1)。镜像仅改变取样位置。"
            : "直接拖动顶点，或输入相对图层原点的坐标。方向键可微调，Shift 移动十倍。"}
        </p>
        {uv && (
          <div className="geo-row">
            {(["水平", "垂直"] as const).map((dir, i) => (
              <button
                key={dir}
                disabled={!!mesh.pinned?.length}
                onClick={() =>
                  commit(
                    replace({
                      ...mesh,
                      uv: mesh.uv.map(([u, v]) =>
                        i ? [u, 1 - v] : [1 - u, v],
                      ),
                    }),
                  )
                }
              >
                {dir}镜像 UV
              </button>
            ))}
          </div>
        )}
      </div>
      <div className="geo-block">
        <h3>手工编辑面片</h3>
        <IndexField
          name="三角形"
          index={face}
          count={mesh.triangles.length}
          onSelect={(i) => {
            selectFace(i);
            setProposal(null);
          }}
        />
        <div className="geo-triple">
          {([0, 1, 2] as const).map((j) => (
            <Field
              key={face + "-" + j}
              name={["顶点 A", "顶点 B", "顶点 C"][j]!}
              value={triangle[j]}
              min={0}
              max={mesh.vertices.length - 1}
              step={1}
              onValue={(x) => {
                const t: Triangle = [...triangle];
                t[j] = x;
                setProposal(t);
              }}
            />
          ))}
        </div>
        <div className="geo-row">
          <button disabled={!proposal} onClick={() => submit(false)}>
            更新面片
          </button>
          <button disabled={!proposal} onClick={() => submit(true)}>
            新增面片
          </button>
          <button
            disabled={mesh.triangles.length === 1}
            onClick={() => {
              if (
                commit(
                  replace({
                    ...mesh,
                    triangles: mesh.triangles.filter((_, i) => i !== face),
                  }),
                )
              )
                setProposal(null);
            }}
          >
            移除面片
          </button>
        </div>
        <button
          className="geo-wide"
          disabled={
            !current.includes(index) ||
            !mesh.triangles.some((t, i) => i !== face && t.includes(index))
          }
          onClick={() => {
            if (commit(replace(addSeam(mesh, face, index))))
              select(mesh.vertices.length);
          }}
        >
          为当前面片拆分接缝顶点
        </button>
        <button
          className="geo-wide"
          disabled={
            !!mesh.pinned?.length ||
            new Set(mesh.triangles.flat()).size === mesh.vertices.length
          }
          onClick={() => commit(replace(compact(mesh)))}
        >
          移除未使用的顶点
        </button>
        <p>
          拆分接缝同时复制顶点、UV
          和全部局部关键形。需要在改面时保留完整表面，请使用重布网。
        </p>
      </div>
      <StructuredInput
        title="网格数据"
        value={mesh}
        inform={inform}
        save={(m) => {
          if (m.id !== mesh.id || m.drawItemId !== mesh.drawItemId) {
            inform("请保留网格和绘画标识");
            return false;
          }
          return commit(replace(m));
        }}
      />
      <button
        className="geo-danger geo-wide"
        onClick={() => commit({ op: "remove", id: mesh.id })}
      >
        移除网格和局部关键形
      </button>
    </>
  );
}
