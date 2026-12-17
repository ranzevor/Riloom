import { useEffect, useMemo, useRef, useState } from "react";
import type {
  LayerEdit,
  MaskInput,
  ObjectMask,
  Pose,
  ProjectModel,
} from "@riloom/contracts";
import {
  enabledInputs,
  layerTree,
  orderedDrawItems,
  type Layer,
  type LayerNode,
} from "@riloom/core";
import { clippingMembers, maskUsers } from "@riloom/authoring";
import type { Editor, EditorState } from "./editor.js";
import { Viewport } from "./viewport.js";
import "./layers.css";

function rows(
  nodes: LayerNode[],
  depth = 0,
): { node: LayerNode; depth: number }[] {
  return [...nodes]
    .reverse()
    .flatMap((node) => [
      { node, depth },
      ...("children" in node ? rows(node.children, depth + 1) : []),
    ]);
}

type SetMask = (mask: ObjectMask | null) => boolean;
type Option = { id: string; label: string };
function MaskSettings({
  target,
  options,
  select,
  edit,
  users,
  inspect,
}: {
  target: Layer;
  options: Option[];
  select: (id: string) => void;
  edit: SetMask;
  users: Layer[];
  inspect: () => void;
}) {
  const [picked, setPicked] = useState("");
  const mask = target.objectMask,
    inputs = mask?.inputs ?? [];
  const candidates = options.filter(
    (o) => o.id !== target.id && !inputs.some((s) => s.sourceId === o.id),
  );
  const source = candidates.some((c) => c.id === picked) ? picked : "";
  function label(id: string) {
    return options.find((o) => o.id === id)?.label ?? id;
  }
  function replace(input: MaskInput, patch: Partial<MaskInput>) {
    if (mask)
      edit({
        ...mask,
        inputs: inputs.map((v) => (v === input ? { ...v, ...patch } : v)),
      });
  }
  return (
    <>
      <div className="lc-heading">
        <h3>对象遮罩</h3>
        {mask && (
          <label className="lc-check">
            <input
              type="checkbox"
              aria-label="启用对象遮罩"
              checked={!mask.disabled}
              onChange={(e) => edit({ ...mask, disabled: !e.target.checked })}
            />
            启用
          </label>
        )}
      </div>
      <p>按来源的实际透明度限制当前对象。来源可以在任意层级。</p>
      <div className="lc-line">
        <select
          aria-label="选择遮罩源"
          value={source}
          onChange={(e) => setPicked(e.target.value)}
        >
          <option value="">
            {candidates.length ? "选择绘画或分组…" : "没有更多可用来源"}
          </option>
          {candidates.map((o) => (
            <option key={o.id} value={o.id}>
              {o.label}
            </option>
          ))}
        </select>
        <button
          disabled={!source}
          onClick={() => {
            if (
              edit({
                combineMode: "intersect",
                ...mask,
                inputs: [...inputs, { sourceId: source }],
              })
            )
              setPicked("");
          }}
        >
          添加来源
        </button>
      </div>
      {mask && (
        <>
          <div className="lc-segments" role="group" aria-label="遮罩合成方式">
            <button
              aria-pressed={mask.combineMode === "intersect"}
              onClick={() =>
                mask.combineMode !== "intersect" &&
                edit({ ...mask, combineMode: "intersect" })
              }
            >
              交集
            </button>
            <button
              aria-pressed={mask.combineMode === "union"}
              onClick={() =>
                mask.combineMode !== "union" &&
                edit({ ...mask, combineMode: "union" })
              }
            >
              并集
            </button>
            <button disabled={!enabledInputs(mask).length} onClick={inspect}>
              查看覆盖率
            </button>
          </div>
          {inputs.map((input) => {
            const name = label(input.sourceId);
            return (
              <section
                className="lc-source"
                key={input.sourceId}
                aria-label={"来源 · " + name}
              >
                <div className="lc-line">
                  <button
                    className="lc-link"
                    aria-label={"定位来源 " + name}
                    title={"定位 " + name}
                    onClick={() => select(input.sourceId)}
                  >
                    ↗ {name}
                  </button>
                  <button
                    aria-label={"移除来源 " + name}
                    onClick={() =>
                      edit(
                        inputs.length === 1
                          ? null
                          : {
                              ...mask,
                              inputs: inputs.filter((s) => s !== input),
                            },
                      )
                    }
                  >
                    移除
                  </button>
                </div>
                <div className="lc-line">
                  <label className="lc-check">
                    <input
                      type="checkbox"
                      checked={!input.disabled}
                      aria-label={"使用来源 " + name}
                      onChange={(e) =>
                        replace(input, { disabled: !e.target.checked })
                      }
                    />
                    使用
                  </label>
                  <label className="lc-check">
                    <input
                      type="checkbox"
                      checked={!!input.invert}
                      aria-label={"反相 " + name}
                      onChange={(e) =>
                        replace(input, { invert: e.target.checked })
                      }
                    />
                    反相
                  </label>
                  <select
                    aria-label={"透明度范围 " + name}
                    value={input.alphaScope ?? "local"}
                    onChange={(e) =>
                      replace(input, {
                        alphaScope:
                          e.target.value === "global" ? "global" : "local",
                      })
                    }
                  >
                    <option value="local">仅来源自身</option>
                    <option value="global">计入上级分组</option>
                  </select>
                </div>
              </section>
            );
          })}
          <button className="lc-clear" onClick={() => edit(null)}>
            清除对象遮罩
          </button>
        </>
      )}
      {!!users.length && (
        <div className="lc-block">
          <h3>作为遮罩源影响的对象</h3>
          {users.map((u) => (
            <button key={u.id} className="lc-link" onClick={() => select(u.id)}>
              ↗ {label(u.id)}
            </button>
          ))}
        </div>
      )}
    </>
  );
}

function LayerValues({
  target,
  edit,
}: {
  target: Layer;
  edit: (e: LayerEdit) => boolean;
}) {
  const group = !("assetId" in target),
    pass = group && target.compositeMode === "pass-through";
  const set = (fields: Partial<Extract<LayerEdit, { op: "setLayer" }>>) =>
    edit({ op: "setLayer", id: target.id, ...fields });
  return (
    <>
      <div className="lc-heading">
        <h3>{group ? "分组属性" : "绘画属性"}</h3>
        <label className="lc-check">
          <input
            type="checkbox"
            checked={target.visible}
            onChange={(e) => set({ visible: e.target.checked })}
          />
          可见
        </label>
      </div>
      <label>
        名称
        <input
          maxLength={120}
          key={target.name}
          defaultValue={target.name}
          onKeyDown={(e) => {
            if (e.key === "Enter") e.currentTarget.blur();
          }}
          onBlur={(e) => {
            const name = e.currentTarget.value.trim();
            if (!name || (name !== target.name && !set({ name })))
              e.currentTarget.value = target.name;
          }}
        />
      </label>
      {group && (
        <label>
          合成方式
          <select
            value={target.compositeMode}
            onChange={(e) =>
              set({
                compositeMode:
                  e.target.value === "isolated" ? "isolated" : "pass-through",
              })
            }
          >
            <option value="isolated">隔离合成</option>
            <option value="pass-through" disabled={target.opacity !== 1}>
              穿透（仅 100%）
            </option>
          </select>
        </label>
      )}
      <div className="lc-values">
        <label>
          不透明度 %
          <input
            type="number"
            min="0"
            max="100"
            step="any"
            disabled={pass}
            key={"alpha" + target.opacity}
            defaultValue={Number((target.opacity * 100).toFixed(5))}
            onKeyDown={(e) => {
              if (e.key === "Enter") e.currentTarget.blur();
            }}
            onBlur={(e) => {
              const n = e.currentTarget,
                opacity = n.valueAsNumber / 100;
              if (
                !n.value ||
                !n.validity.valid ||
                (n.value !== n.defaultValue &&
                  opacity !== target.opacity &&
                  !set({ opacity }))
              )
                n.value = n.defaultValue;
            }}
          />
        </label>
        <label>
          基础层号
          <input
            type="number"
            min="-2147483648"
            max="2147483647"
            step="1"
            key={"order" + target.drawOrder}
            defaultValue={target.drawOrder}
            onKeyDown={(e) => {
              if (e.key === "Enter") e.currentTarget.blur();
            }}
            onBlur={(e) => {
              const n = e.currentTarget,
                drawOrder = n.valueAsNumber;
              if (
                !n.value ||
                !n.validity.valid ||
                (drawOrder !== target.drawOrder && !set({ drawOrder }))
              )
                n.value = n.defaultValue;
            }}
          />
        </label>
      </div>
      {!group && (
        <div className="lc-values">
          {(["x", "y"] as const).map((axis) => (
            <label key={axis}>
              {axis === "x" ? "水平位置" : "垂直位置"}
              <input
                type="number"
                step="any"
                key={target[axis]}
                defaultValue={target[axis]}
                onKeyDown={(e) => {
                  if (e.key === "Enter") e.currentTarget.blur();
                }}
                onBlur={(e) => {
                  const n = e.currentTarget,
                    value = n.valueAsNumber;
                  if (
                    !Number.isFinite(value) ||
                    (value !== target[axis] && !set({ [axis]: value }))
                  )
                    n.value = n.defaultValue;
                }}
              />
            </label>
          ))}
        </div>
      )}
      {pass && <p>切换为隔离合成后可调整透明度。</p>}
      {target.mask && (
        <label className="lc-check">
          <input
            type="checkbox"
            checked={!target.mask.disabled}
            onChange={(e) =>
              edit({
                op: "setPixelMask",
                id: target.id,
                enabled: e.target.checked,
              })
            }
          />
          启用 PSD 像素遮罩
        </label>
      )}
    </>
  );
}

function PreviewPose({
  model,
  pose,
  set,
}: {
  model: ProjectModel;
  pose: Pose;
  set: (value: Pose) => void;
}) {
  if (!model.parameters.length) return null;
  return (
    <div className="lc-poses">
      <div className="lc-heading">
        <h3>预览姿态</h3>
        <button onClick={() => set({})}>复位参数</button>
      </div>
      {model.parameters.map((p) => {
        const value = pose[p.id] ?? p.value;
        function change(n: number) {
          if (Number.isFinite(n) && n >= p.min && n <= p.max)
            set({ ...pose, [p.id]: n });
        }
        return (
          <div className="lc-axis" key={p.id}>
            <span title={p.name}>{p.name}</span>
            <input
              type="range"
              aria-label={"试调 " + p.name}
              min={p.min}
              max={p.max}
              step="any"
              value={value}
              onChange={(e) => change(e.target.valueAsNumber)}
            />
            <input
              type="number"
              aria-label={"预览值 " + p.name}
              min={p.min}
              max={p.max}
              step="any"
              key={value}
              defaultValue={value}
              onKeyDown={(e) => {
                if (e.key === "Enter") e.currentTarget.blur();
              }}
              onBlur={(e) => {
                if (!e.currentTarget.value || !e.currentTarget.validity.valid)
                  e.currentTarget.value = String(value);
                else change(e.currentTarget.valueAsNumber);
              }}
            />
          </div>
        );
      })}
    </div>
  );
}
export default function LayersPanel({
  editor,
  state,
  model,
  status,
  busy,
  close,
  compare,
}: {
  editor: Editor;
  state: EditorState;
  model: ProjectModel;
  status: string;
  busy: boolean;
  close: () => void;
  compare: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [id, setId] = useState(
    state.selectedDrawing ??
      state.drawItems[0]?.id ??
      state.groups[0]?.id ??
      "",
  );
  const [marked, setMarked] = useState<string[]>([]);
  const [destination, setDestination] = useState("");
  const [newName, setNewName] = useState("新分组");
  const [pose, setPose] = useState<Pose>({});
  const [mode, setMode] = useState<"draft" | "mask" | "clip" | "base">("draft");
  const [tab, setTab] = useState<"list" | "view" | "settings">("list");
  const [query, setQuery] = useState("");
  const [toolbar, setToolbar] = useState<HTMLDivElement | null>(null);
  const all = useMemo(
    () => rows(layerTree(state.drawItems, state.groups)),
    [state.drawItems, state.groups],
  );
  const byId = new Map(all.map(({ node }) => [node.id, node]));
  const target = byId.get(id);
  const label = (n: Layer) => {
    const path = [n.name];
    let parent = n.parentId;
    while (parent) {
      const p = byId.get(parent);
      if (!p) break;
      path.unshift(p.name);
      parent = p.parentId;
    }
    const full = path.join(" / ");
    return all.some(
      ({ node: m }) =>
        m.id !== n.id && m.name === n.name && m.parentId === n.parentId,
    )
      ? full + " · " + n.id
      : full;
  };
  const options = all.map(({ node }) => ({ id: node.id, label: label(node) }));
  const filtered = all.filter(({ node }) =>
    node.name.toLowerCase().includes(query.trim().toLowerCase()),
  );
  const batch = marked.filter((key) => byId.has(key));
  const selected = batch.length ? batch : target ? [target.id] : [];
  const parent = byId.has(destination) ? destination : null;
  const siblings = target
    ? orderedDrawItems(
        all
          .map((n) => n.node)
          .filter(
            (n) =>
              n.parentId === target.parentId &&
              n.clipBaseId === target.clipBaseId,
          ),
      )
    : [];
  const at = siblings.findIndex((n) => n.id === id);
  const users = target ? maskUsers(model, id) : [];
  const maskReady = !!enabledInputs(target?.objectMask).length;
  const inspecting = mode === "mask" && maskReady;
  const members = target ? clippingMembers(model, id) : [];
  const base = target?.clipBaseId ? byId.get(target.clipBaseId) : undefined;
  const bases = target
    ? all
        .map(({ node }) => node)
        .filter(
          (n) => !n.clipBaseId && n.parentId === target.parentId && n.id !== id,
        )
    : [];
  const coverage = useMemo(
    () => (mode === "clip" && base ? { clipId: id } : undefined),
    [mode, base, id],
  );
  const original = mode === "base";
  const visibleModel = original ? editor.originalModel! : model;
  const changed = editor.changes().length > 0;
  const blocked = busy || original;
  const hasDocument = selected.some((key) => {
    const node = byId.get(key)!;
    return "document" in node && node.document;
  });
  const shownPose = useMemo(
    () =>
      Object.fromEntries(
        visibleModel.parameters.flatMap((p) => {
          const v = pose[p.id];
          return v !== undefined && v >= p.min && v <= p.max ? [[p.id, v]] : [];
        }),
      ),
    [visibleModel, pose],
  );
  useEffect(() => {
    const d = dialog.current!;
    d.showModal();
    return () => d.close();
  }, []);
  function select(next: string, locate = false) {
    setId(next);
    if (!original) setMode("draft");
    if (byId.get(next) && "assetId" in byId.get(next)!)
      editor.selectDrawing(next);
    if (locate) {
      setQuery("");
      requestAnimationFrame(() => {
        const el = Array.from(
          dialog.current?.querySelectorAll<HTMLButtonElement>("[data-layer]") ??
            [],
        ).find((b) => b.dataset.layer === next);
        el?.scrollIntoView({ block: "nearest" });
      });
    }
  }
  function edit(e: LayerEdit) {
    const ok = editor.editLayers(e);
    if (ok && e.op !== "setObjectMask") setMode("draft");
    return ok;
  }
  function move(ids: string[], parentId: string | null, beforeId?: string) {
    if (
      edit({ op: "move", ids, parentId, ...(beforeId ? { beforeId } : {}) })
    ) {
      setMarked([]);
      select(ids.at(-1)!, true);
    }
  }
  function create(join: boolean) {
    const next = crypto.randomUUID(),
      name = newName.trim() || "新分组";
    const members = all
      .map((n) => n.node.id)
      .filter((k) => selected.includes(k))
      .reverse();
    const common =
      members.length &&
      members.every(
        (k) => byId.get(k)?.parentId === byId.get(members[0]!)?.parentId,
      );
    const parentId =
      join && common ? (byId.get(members[0]!)?.parentId ?? null) : parent;
    if (
      edit({
        op: "createGroup",
        id: next,
        name,
        parentId,
        ...(join ? { members } : {}),
      })
    ) {
      setMarked([]);
      setNewName("新分组");
      select(next, true);
    }
  }
  function history(dir: "undo" | "redo") {
    editor.navigateLayers(dir);
    setMode("draft");
    setMarked([]);
  }
  return (
    <dialog
      className="lc-dialog"
      ref={dialog}
      aria-label="分组与遮罩"
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
      onKeyDown={(e) => {
        if (!(e.metaKey || e.ctrlKey) || e.altKey) return;
        const key = e.key.toLowerCase();
        if (key === "s") {
          e.preventDefault();
          if (e.target instanceof HTMLInputElement) e.target.blur();
          void editor.save();
          return;
        }
        if (
          e.target instanceof HTMLInputElement ||
          e.target instanceof HTMLSelectElement
        )
          return;
        if ((key === "z" || key === "y") && !blocked) {
          e.preventDefault();
          history(key === "y" || e.shiftKey ? "redo" : "undo");
        }
      }}
    >
      <div className="lc-workspace" data-tab={tab}>
        <div className="lc-top">
          <div className="lc-title">
            <strong>分组与遮罩</strong>
            <small role="status">{status}</small>
          </div>
          <div className="lc-actions">
            <button
              disabled={blocked || !editor.canUndoLayers}
              onClick={() => history("undo")}
            >
              撤回操作
            </button>
            <button
              disabled={blocked || !editor.canRedoLayers}
              onClick={() => history("redo")}
            >
              重做操作
            </button>
            <button onClick={compare} disabled={!changed || busy}>
              比较草稿
            </button>
            <button
              className="primary"
              disabled={busy || !changed || original || editor.hasNewRevision}
              onClick={() => void editor.apply()}
            >
              应用草稿
            </button>
            <button onClick={close}>返回工作台</button>
          </div>
          {(state.error || (editor.hasNewRevision && changed)) && (
            <div className="lc-error" role="alert">
              {state.error ?? "工程已更新，请比较草稿后重新准备。"}
              {editor.canSaveCopy && (
                <button onClick={() => void editor.saveCopy()}>
                  另存本地编辑
                </button>
              )}
              {state.rechecking && (
                <button onClick={() => void editor.apply()}>
                  核对应用结果
                </button>
              )}
            </div>
          )}
        </div>
        <div className="lc-tabs lc-segments">
          {(
            [
              ["list", "图层"],
              ["view", "画面"],
              ["settings", "属性与遮罩"],
            ] as const
          ).map(([key, name]) => (
            <button
              key={key}
              aria-pressed={tab === key}
              onClick={() => setTab(key)}
            >
              {name}
            </button>
          ))}
        </div>
        <section className="lc-list" aria-label="组织图层">
          <div className="lc-heading">
            <h3>图层 · {all.length}</h3>
            <button onClick={() => setMarked([])} disabled={!batch.length}>
              清空多选 {batch.length || ""}
            </button>
          </div>
          <input
            type="search"
            placeholder="查找绘画或分组"
            aria-label="查找图层"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <div className="lc-rows">
            {!all.length && <p>可以先创建空分组，或返回工作台导入素材。</p>}
            {filtered.map(({ node, depth }) => {
              const group = "children" in node;
              return (
                <div
                  className="lc-row"
                  data-selected={node.id === id}
                  key={node.id}
                  style={{ paddingLeft: Math.min(depth, 6) * 10 + 4 }}
                >
                  <input
                    type="checkbox"
                    checked={batch.includes(node.id)}
                    aria-label={"多选 " + node.name}
                    onChange={(e) =>
                      setMarked(
                        e.target.checked
                          ? [...batch, node.id]
                          : batch.filter((v) => v !== node.id),
                      )
                    }
                  />
                  <button
                    className="lc-name"
                    title={label(node)}
                    aria-pressed={node.id === id}
                    aria-label={(group ? "分组 " : "绘画 ") + node.name}
                    data-layer={node.id}
                    onClick={() => select(node.id)}
                  >
                    <span className="lc-type" data-group={group}>
                      {group ? "组" : "图"}
                    </span>
                    <span>{node.name}</span>
                    {node.clipBaseId && (
                      <small
                        title={"剪贴至 " + byId.get(node.clipBaseId)?.name}
                      >
                        ↳
                      </small>
                    )}
                    {node.objectMask && <small title="对象遮罩">◐</small>}
                  </button>
                  <button
                    className="lc-eye"
                    disabled={blocked}
                    aria-label={(node.visible ? "隐藏 " : "显示 ") + node.name}
                    onClick={() =>
                      edit({
                        op: "setLayer",
                        id: node.id,
                        visible: !node.visible,
                      })
                    }
                  >
                    {node.visible ? "◉" : "○"}
                  </button>
                </div>
              );
            })}
          </div>
          <fieldset className="lc-tools" disabled={blocked}>
            <label>
              目标分组
              <select
                value={parent ?? ""}
                onChange={(e) => setDestination(e.target.value)}
              >
                <option value="">工程顶层</option>
                {state.groups.map((g) => (
                  <option key={g.id} value={g.id}>
                    {label(g)}
                  </option>
                ))}
              </select>
            </label>
            <div className="lc-line">
              <button
                disabled={!selected.length || (!!parent && hasDocument)}
                onClick={() =>
                  move(
                    all
                      .map((n) => n.node.id)
                      .filter((k) => selected.includes(k))
                      .reverse(),
                    parent,
                  )
                }
              >
                移入目标{batch.length ? " · " + batch.length : ""}
              </button>
              <button
                aria-label="上移当前图层"
                disabled={!target || at >= siblings.length - 1}
                onClick={() =>
                  move([id], target?.parentId ?? null, siblings[at + 2]?.id)
                }
              >
                上移
              </button>
              <button
                aria-label="下移当前图层"
                disabled={at <= 0}
                onClick={() =>
                  move([id], target?.parentId ?? null, siblings[at - 1]?.id)
                }
              >
                下移
              </button>
            </div>
            <input
              aria-label="新分组名称"
              placeholder="分组名称"
              value={newName}
              maxLength={120}
              onChange={(e) => setNewName(e.target.value)}
            />
            <div className="lc-line">
              <button onClick={() => create(false)}>新建空组</button>
              <button
                disabled={!selected.length || hasDocument}
                onClick={() => create(true)}
              >
                将所选成组
              </button>
            </div>
            {hasDocument && <p>文档根组保留在顶层，可移动组内的绘画和分组。</p>}
          </fieldset>
        </section>
        <section className="lc-center" aria-label="合成预览">
          <div className="lc-scene-tools">
            <div className="lc-segments">
              <button aria-pressed={original} onClick={() => setMode("base")}>
                查看原稿
              </button>
              <button
                aria-pressed={!original && !inspecting && !coverage}
                onClick={() => setMode("draft")}
              >
                合成画面
              </button>
              <button
                aria-pressed={inspecting}
                disabled={!maskReady}
                onClick={() => setMode("mask")}
              >
                遮罩覆盖
              </button>
              {base && (
                <button
                  aria-pressed={!!coverage}
                  onClick={() => setMode("clip")}
                >
                  剪贴范围
                </button>
              )}
            </div>
            <div ref={setToolbar} />
          </div>
          <div className="lc-canvas">
            <Viewport
              inspection
              model={visibleModel}
              editor={editor}
              selected={original ? null : id}
              pose={shownPose}
              controlsHost={toolbar}
              label="分组与遮罩画布"
              previewTarget={inspecting ? id : coverage}
              onPick={(next) => {
                if (!original) select(next, true);
              }}
            />
            {coverage && (
              <div className="lc-caption">
                {base?.name} · 基底覆盖，白色保留，黑色遮挡
              </div>
            )}
            {inspecting && (
              <div className="lc-caption">
                {target?.name} · 白色保留，黑色遮挡
              </div>
            )}
            {original && (
              <div className="lc-caption">
                编辑前的工程 · 选择合成画面继续修改
              </div>
            )}
          </div>
          <PreviewPose model={visibleModel} pose={shownPose} set={setPose} />
        </section>
        <section className="lc-inspector" aria-label="图层与遮罩属性">
          {target ? (
            <fieldset disabled={blocked}>
              <div className="lc-crumb">{label(target)}</div>
              <LayerValues target={target} edit={edit} key={id} />
              <div className="lc-block">
                <MaskSettings
                  key={id}
                  target={target}
                  options={options}
                  users={users}
                  select={(next) => select(next, true)}
                  inspect={() => {
                    setMode("mask");
                    setTab("view");
                  }}
                  edit={(mask) => {
                    const ok = edit({ op: "setObjectMask", id, mask });
                    if (ok && !enabledInputs(mask ?? undefined).length)
                      setMode("draft");
                    return ok;
                  }}
                />
              </div>
              <div className="lc-block">
                <div className="lc-heading">
                  <h3>剪贴关系</h3>
                  {base && (
                    <button
                      onClick={() => {
                        setMode("clip");
                        setTab("view");
                      }}
                    >
                      查看范围
                    </button>
                  )}
                </div>
                {members.length ? (
                  <>
                    <p>
                      下列对象共用此基底的轮廓。移动到其他分组时，请一起选择。
                    </p>
                    {members.map((n) => (
                      <div key={n.id} className="lc-line">
                        <button
                          className="lc-link"
                          onClick={() => select(n.id, true)}
                        >
                          {label(n)}
                        </button>
                        <button
                          aria-label={"解除 " + n.name + " 的剪贴"}
                          onClick={() =>
                            edit({ op: "setClipping", id: n.id, baseId: null })
                          }
                        >
                          解除
                        </button>
                      </div>
                    ))}
                    {members.length > 1 && (
                      <button
                        onClick={() => {
                          if (
                            editor.editLayers(
                              members.map((n) => ({
                                op: "setClipping",
                                id: n.id,
                                baseId: null,
                              })),
                            )
                          )
                            setMode("draft");
                        }}
                      >
                        全部解除剪贴
                      </button>
                    )}
                  </>
                ) : (
                  <>
                    <p>
                      剪贴层跟随同组基底，保留基底的透明度。层序只在同一基底的剪贴层之间生效。
                    </p>
                    <label>
                      剪贴基底
                      <select
                        aria-label="剪贴基底"
                        value={base?.id ?? ""}
                        disabled={!bases.length}
                        onChange={(e) =>
                          edit({
                            op: "setClipping",
                            id,
                            baseId: e.target.value || null,
                          })
                        }
                      >
                        <option value="">
                          {bases.length ? "不剪贴" : "没有可用的同级基底"}
                        </option>
                        {bases.map((n) => (
                          <option key={n.id} value={n.id}>
                            {label(n)}
                          </option>
                        ))}
                      </select>
                    </label>
                    {base && (
                      <div className="lc-line">
                        <button
                          className="lc-link"
                          onClick={() => select(base.id, true)}
                        >
                          定位基底
                        </button>
                        <button
                          onClick={() =>
                            edit({ op: "setClipping", id, baseId: null })
                          }
                        >
                          解除剪贴
                        </button>
                      </div>
                    )}
                  </>
                )}
                {!!(members.length || base) && (
                  <button
                    onClick={() => {
                      const anchor = base?.id ?? id;
                      setMarked([
                        anchor,
                        ...clippingMembers(model, anchor).map((n) => n.id),
                      ]);
                      setTab("list");
                    }}
                  >
                    选中基底和剪贴层
                  </button>
                )}
              </div>
              {"children" in target && !target.document && (
                <div className="lc-block">
                  <p>
                    {members.length
                      ? "此组正在用作剪贴基底。请先解除或改绑剪贴关系。"
                      : users.length
                        ? "此组正在用作遮罩源。先在受影响的对象中移除对应来源。"
                        : "解散后，子项移到上一级，不再受本组的显隐、透明度和遮罩影响。"}
                  </p>
                  <button
                    className="lc-clear"
                    disabled={users.length > 0 || members.length > 0}
                    onClick={() => {
                      if (edit({ op: "ungroup", id })) {
                        setMarked([]);
                        select(
                          target.children[0]?.id ?? target.parentId ?? "",
                          true,
                        );
                      }
                    }}
                  >
                    解散分组
                  </button>
                </div>
              )}
            </fieldset>
          ) : (
            <p>从图层列表或画面选择目标，再设置属性、来源和组合方式。</p>
          )}
        </section>
      </div>
    </dialog>
  );
}
