import { useEffect, useMemo, useRef } from "react";
import { controllerChain } from "@riloom/core";
import type { ProjectModel } from "@riloom/contracts";
import type { Editor, EditorState } from "./editor.js";

export function ControlTree({
  editor,
  model,
}: {
  editor: Editor;
  model: ProjectModel;
}) {
  const tree = useRef<HTMLDetailsElement>(null);
  const target = editor.preview.target();
  const selected = target?.kind === "control" ? target.id : null;
  const drawing = editor.getSnapshot().selectedDrawing;
  const path = useMemo(() => {
    const controlMap = new Map(model.controllers?.map((c) => [c.id, c]));
    const mesh = model.meshes?.find((m) => m.drawItemId === drawing);
    return new Set(
      mesh ? controllerChain(mesh, controlMap).map((c) => c.id) : [],
    );
  }, [drawing, model.controllers, model.meshes]);
  const items = useMemo(() => {
    const children = new Map<
      string | undefined,
      NonNullable<ProjectModel["controllers"]>
    >();
    for (const c of model.controllers ?? []) {
      const list = children.get(c.parent) ?? [];
      list.push(c);
      children.set(c.parent, list);
    }
    const out: { id: string; label: string; depth: number; mode: string }[] =
      [];
    function append(parent: string | undefined, depth: number) {
      for (const child of children.get(parent) ?? []) {
        out.push({
          id: child.id,
          label: child.name,
          depth,
          mode: child.mode === "warp" ? "变形笼" : "旋转",
        });
        append(child.id, depth + 1);
      }
    }
    append(undefined, 0);
    return out;
  }, [model.controllers]);
  useEffect(() => {
    const el = tree.current;
    if (!selected || !el) return;
    el.open = true;
    el.querySelector("[aria-current=true]")?.scrollIntoView({
      block: "nearest",
    });
  }, [selected]);
  if (!items.length) return null;
  return (
    <details
      ref={tree}
      className="control-tree"
      open={items.length <= 5 || !!selected}
    >
      <summary>控制层级 · {items.length}</summary>
      <nav aria-label="控制层级">
        {items.map((c) => (
          <button
            key={c.id}
            style={{ paddingLeft: 8 + Math.min(6, c.depth) * 12 }}
            title={c.label + " · " + c.id}
            aria-label={"选择控制 " + c.label}
            data-driven={path.has(c.id)}
            aria-current={c.id === selected}
            onClick={() => editor.selectControl(c.id)}
          >
            <span>
              {c.depth ? "↳ " : ""}
              {c.label}
            </span>
            <small>{path.has(c.id) ? "已关联" : c.mode}</small>
          </button>
        ))}
      </nav>
    </details>
  );
}

export function LinkedParts({
  editor,
  state,
  model,
  geometry,
  layers,
}: {
  editor: Editor;
  state: EditorState;
  model: ProjectModel;
  geometry: () => void;
  layers: () => void;
}) {
  const target = editor.preview.target();
  const group =
    target?.kind === "group" && state.groups.find((g) => g.id === target.id);
  const rows = useMemo(() => {
    const controls = new Map(model.controllers?.map((c) => [c.id, c]));
    const drawings = new Map(model.drawItems?.map((d) => [d.id, d]));
    return (model.meshes ?? []).map((mesh) => {
      const chain = controllerChain(mesh, controls);
      const axes = new Set(
        [mesh, ...chain].flatMap((o) => o.keyforms.flatMap((k) => k.axes)),
      );
      return { drawing: drawings.get(mesh.drawItemId)!, chain, axes };
    });
  }, [model.meshes, model.controllers, model.drawItems]);
  const current = rows.find((r) => r.drawing.id === state.selectedDrawing);
  const control =
    target?.kind === "control"
      ? state.controllers.find((c) => c.id === target.id)
      : undefined;
  const shared = new Set(current?.chain);
  const axes = Array.from(current?.axes ?? []);
  const linked = rows.filter((row) =>
    control
      ? row.chain.includes(control)
      : state.selected
        ? row.axes.has(state.selected)
        : current &&
          row !== current &&
          (row.chain.some((c) => shared.has(c)) ||
            axes.some((a) => row.axes.has(a))),
  );
  const drivers = state.parameters.filter((p) => current?.axes.has(p.id));
  if (
    !linked.length &&
    !current?.chain.length &&
    !drivers.length &&
    !group &&
    !control
  )
    return null;
  return (
    <section className="linked-parts" aria-label="联动对象">
      {group && (
        <>
          <h3>已选分组 · {group.name}</h3>
          <button type="button" onClick={layers}>
            编辑分组与遮罩
          </button>
        </>
      )}
      {control && (
        <>
          <h3>已选控制</h3>
          <button onClick={geometry}>{control.name}</button>
        </>
      )}
      {!!current?.chain.length && (
        <>
          <h3>父控制 · 从近到远</h3>
          <div>
            {current.chain.map((c) => (
              <button
                key={c.id}
                title={c.id}
                aria-label={"定位控制 " + c.name}
                onClick={() => {
                  editor.selectControl(c.id);
                  geometry();
                }}
              >
                {c.name}
              </button>
            ))}
          </div>
        </>
      )}
      {!!drivers.length && (
        <>
          <h3>驱动参数</h3>
          <div>
            {drivers.map((p) => (
              <button
                key={p.id}
                title={p.id}
                aria-label={"定位参数 " + p.name}
                onClick={() => editor.select(p.id)}
              >
                {p.name}
              </button>
            ))}
          </div>
        </>
      )}
      {!!linked.length && (
        <>
          <h3>
            {control || state.selected ? "受控绘画" : "关联绘画"} ·{" "}
            {linked.length}
          </h3>
          <div>
            {linked.map(({ drawing: d }) => (
              <button
                key={d.id}
                title={d.id}
                aria-label={"定位绘画 " + d.name}
                onClick={() => editor.selectDrawing(d.id)}
              >
                {d.name}
              </button>
            ))}
          </div>
        </>
      )}
    </section>
  );
}
