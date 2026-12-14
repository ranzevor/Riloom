import { useState } from "react";
import {
  deformation,
  geometryMath,
  type Affine,
  type BranchAttachment,
  type Controller,
  type Pose,
  type ProjectModel,
  type Vec2,
} from "@riloom/contracts";
import { identity } from "@riloom/core";
import {
  Field,
  GridSize,
  IndexField,
  Pair,
  StructuredInput,
  replace,
  type Commit,
  type GeometryObject,
  type Inform,
} from "./geometry-fields.js";

type Actions = { commit: Commit; inform: Inform };
export function CreateControl({
  model,
  object,
  select,
  commit,
  inform,
}: {
  model: ProjectModel;
  object: GeometryObject | undefined;
  select: (id: string) => void;
} & Actions) {
  const [columns, setColumns] = useState(3),
    [rows, setRows] = useState(3);
  const [mode, setMode] = useState<"rotate" | "warp">("rotate");
  const [bind, setBind] = useState(true);
  function create() {
    if (mode === "warp" && columns * rows > 131072) {
      inform("变形笼节点数超过 131072");
      return;
    }
    const id = crypto.randomUUID();
    const item =
      object && "drawItemId" in object
        ? model.drawItems?.find((d) => d.id === object.drawItemId)
        : undefined;
    const asset = model.assets?.find((a) => a.id === item?.assetId);
    const origin: Vec2 = item ? [item.x, item.y] : [0, 0];
    const size: Vec2 = asset
      ? [asset.width, asset.height]
      : [model.canvas.width, model.canvas.height];
    const name =
      (mode === "rotate" ? "旋转 " : "变形笼 ") +
      ((model.controllers?.length ?? 0) + 1);
    const common = {
      id,
      name,
      binding: identity(),
      keyforms: [],
      algorithm: deformation as typeof deformation,
      kernel: geometryMath as typeof geometryMath,
      ...(bind && object?.parent ? { parent: object.parent } : {}),
    };
    const controller: Controller =
      mode === "rotate"
        ? {
            ...common,
            mode,
            angle: 0,
            pivot: [origin[0] + size[0] / 2, origin[1] + size[1] / 2],
            translation: [0, 0],
          }
        : {
            ...common,
            mode,
            columns,
            rows,
            origin,
            size,
            nodes: Array.from({ length: columns * rows }, () => [0, 0] as Vec2),
          };
    if (
      commit(
        object && bind
          ? [replace(controller), { op: "reparent", id: object.id, parent: id }]
          : replace(controller),
      )
    )
      select(id);
  }
  return (
    <div className="geo-block">
      <h3>新建控制</h3>
      <div className="geo-row">
        <button
          aria-pressed={mode === "rotate"}
          onClick={() => setMode("rotate")}
        >
          旋转
        </button>
        <button aria-pressed={mode === "warp"} onClick={() => setMode("warp")}>
          变形笼
        </button>
      </div>
      {mode === "warp" && (
        <GridSize {...{ columns, rows, setColumns, setRows }} />
      )}
      {object && (
        <label className="geo-check">
          <input
            type="checkbox"
            checked={bind}
            onChange={(e) => setBind(e.target.checked)}
          />
          设为当前对象的父控制
        </label>
      )}
      <button className="geo-wide primary" onClick={create}>
        {mode === "rotate" ? "创建旋转控制" : "创建变形笼"}
      </button>
    </div>
  );
}

export function BindingPanel({
  object,
  controllers,
  pose,
  commit,
  inform,
}: {
  object: GeometryObject;
  controllers: Controller[];
  pose: Pose;
} & Actions) {
  const [next, setNext] = useState<string | null>(null);
  const [preserve, setPreserve] = useState(false);
  const [branches, setBranches] = useState("");
  const [matrix, setMatrix] = useState<Affine | null>(null);
  const selected = next ?? object.parent ?? "";
  function bind() {
    let attachments: BranchAttachment[] = [];
    if (preserve && branches.trim())
      try {
        const data: unknown = JSON.parse(branches);
        if (!Array.isArray(data)) throw new Error();
        attachments = data as BranchAttachment[];
      } catch {
        inform("附着分片需要 JSON 数组。");
        return;
      }
    if (
      commit({
        op: "reparent",
        id: object.id,
        parent: selected || null,
        ...(preserve ? { preserve: { pose, attachments } } : {}),
      })
    ) {
      setNext(null);
      setBranches("");
      setMatrix(null);
    }
  }
  return (
    <div className="geo-block">
      <h3>绑定关系</h3>
      <label>
        父控制
        <select value={selected} onChange={(e) => setNext(e.target.value)}>
          <option value="">画布</option>
          {controllers
            .filter((c) => c.id !== object.id)
            .map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
        </select>
      </label>
      <label className="geo-check">
        <input
          type="checkbox"
          checked={preserve}
          onChange={(e) => setPreserve(e.target.checked)}
        />
        保持预览姿态
      </label>
      {preserve && (
        <details>
          <summary>指定 Warp 附着分片</summary>
          <textarea
            aria-label="附着分片"
            rows={4}
            placeholder='[{"controllerId":"…","row":0,"column":0,"lower":false}]'
            value={branches}
            onChange={(e) => setBranches(e.target.value)}
          />
          <p>通常可自动定位。折叠造成多解时，指定控制标识、行列和三角分片。</p>
        </details>
      )}
      <button disabled={selected === (object.parent ?? "")} onClick={bind}>
        更新绑定
      </button>
      <details>
        <summary>局部绑定矩阵</summary>
        <div className="geo-triple">
          {([0, 2, 4, 1, 3, 5] as const).map((i) => (
            <Field
              key={i}
              name={["a", "b", "c", "d", "tx", "ty"][i]!}
              value={(matrix ?? object.binding)[i]}
              onValue={(value) => {
                const binding: Affine = [...(matrix ?? object.binding)];
                binding[i] = value;
                setMatrix(binding);
              }}
            />
          ))}
        </div>
        <div className="geo-row">
          <button
            disabled={!matrix}
            onClick={() => {
              const after = { ...object, binding: matrix! };
              delete after.attachment;
              if (commit(replace(after))) setMatrix(null);
            }}
          >
            写入矩阵
          </button>
          <button onClick={() => setMatrix(identity())}>单位矩阵</button>
        </div>
      </details>
      {object.attachment && (
        <small>已记录 {object.attachment.branches.length} 个附着分片</small>
      )}
    </div>
  );
}

export function ControlPanel({
  controller: c,
  index,
  select,
  commit,
  inform,
}: {
  controller: Controller;
  index: number;
  select: (n: number) => void;
} & Actions) {
  const [name, setName] = useState<string | null>(null);
  return (
    <>
      <div className="geo-block">
        <h3>{c.mode === "rotate" ? "旋转控制" : "变形笼"}</h3>
        <label>
          控制名称
          <input
            required
            maxLength={120}
            value={name ?? c.name}
            onChange={(e) => setName(e.target.value)}
            onBlur={() => {
              if (
                name === null ||
                name === c.name ||
                commit(replace({ ...c, name }))
              )
                setName(null);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") e.currentTarget.blur();
            }}
          />
        </label>
        {c.mode === "rotate" ? (
          <>
            <Field
              name="展开角（度）"
              value={c.angle}
              onValue={(angle) => commit(replace({ ...c, angle }))}
            />
            <Pair
              name="旋转中心"
              value={c.pivot}
              onValue={(pivot) => commit(replace({ ...c, pivot }))}
            />
            <Pair
              name="平移"
              value={c.translation}
              onValue={(translation) => commit(replace({ ...c, translation }))}
            />
            <p>正角度顺时针旋转。拖动中心手柄平移，关键形按完整展开角插值。</p>
          </>
        ) : (
          <>
            <Pair
              name="原点"
              value={c.origin}
              onValue={(origin) => commit(replace({ ...c, origin }))}
            />
            <Pair
              name="尺寸"
              value={c.size}
              positive
              onValue={(size) => commit(replace({ ...c, size }))}
            />
            <IndexField
              name="节点"
              index={index}
              count={c.nodes.length}
              onSelect={select}
            />
            <Pair
              key={index}
              name="节点位移"
              value={c.nodes[index]!}
              onValue={(p) => {
                const nodes = c.nodes.slice();
                nodes[index] = p;
                return commit(replace({ ...c, nodes }));
              }}
            />
            <p>
              {c.columns} 列 × {c.rows}{" "}
              行。拖动节点改变笼内形状，笼外沿用边界位移。
            </p>
          </>
        )}
        {c.keyforms.length > 0 && <p>已建关键形的属性由关键形面板控制。</p>}
      </div>
      <StructuredInput
        title="控制数据"
        value={c}
        inform={inform}
        save={(next) => {
          if (next.id !== c.id || next.mode !== c.mode) {
            inform("请保留控制标识与类型");
            return false;
          }
          return commit({ op: "replaceController", controller: next });
        }}
      />
      <button
        className="geo-wide geo-danger"
        onClick={() => commit({ op: "remove", id: c.id })}
      >
        移除控制
      </button>
    </>
  );
}
