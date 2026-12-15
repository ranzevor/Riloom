import { useEffect, useRef, useState } from "react";
import type { KeyTarget, Pose, ProjectModel } from "@riloom/contracts";
import { keyPose } from "@riloom/authoring";
import { keyValues, resolvedPose } from "@riloom/core";
import type { Editor, EditorState } from "./editor.js";
import { BindingPanel, ControlPanel, CreateControl } from "./control-panel.js";
import { CreateMesh } from "./create-mesh.js";
import { MeshPanel } from "./mesh-panel.js";
import { RemeshPanel } from "./remesh-panel.js";
import { Field, type Commit } from "./geometry-fields.js";
import { GeometryPreview, type Tab } from "./geometry-preview.js";
import { targets } from "./key-layout.js";
import { KeyPanel } from "./key-panel.js";
import "./geometry.css";

const tabs: [Tab, string][] = [
  ["mesh", "网格"],
  ["uv", "UV"],
  ["control", "控制"],
  ["key", "关键形"],
  ["remesh", "重布网"],
];
type Compare = "draft" | "base" | "current";
function poseOf(model: ProjectModel, values: Pose) {
  return resolvedPose(
    model.parameters,
    Object.fromEntries(
      model.parameters
        .filter((p) => Object.hasOwn(values, p.id))
        .map((p) => [p.id, values[p.id]!]),
    ),
  );
}
type Props = {
  editor: Editor;
  state: EditorState;
  busy: boolean;
  status: string;
  close: () => void;
};
export default function GeometryPanel({
  editor,
  state,
  busy,
  status,
  close,
}: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [controlsHost, setControlsHost] = useState<HTMLDivElement | null>(null);
  const [drawingId, setDrawingId] = useState(state.selectedDrawing);
  const [controlId, setControlId] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>(
    state.drawItems.length ? "mesh" : "control",
  );
  const [text, setText] = useState<string | null>(null);
  const outline = { text, setText };
  const [vertex, setVertex] = useState(0),
    [triangle, setFace] = useState(0);
  const [targetId, setTarget] = useState<KeyTarget>("vertices"),
    [key, setKey] = useState(0);
  const [preview, setPreview] = useState<Pose>({});
  const [compare, setCompare] = useState<Compare>("draft");
  const [wire, setWire] = useState(true),
    [message, inform] = useState("");
  const [diagnostic, setDiagnostic] = useState("");
  const model = editor.viewModel();
  const drawing =
    state.drawItems.find((d) => d.id === drawingId) ?? state.drawItems[0];
  const asset = state.assets.find((a) => a.id === drawing?.assetId);
  const mesh = state.meshes.find((m) => m.drawItemId === drawing?.id);
  const control =
    tab === "control" || tab === "key"
      ? state.controllers.find((c) => c.id === controlId)
      : undefined;
  const object = control ?? mesh;
  const available = object ? targets(object) : [];
  const target = available.includes(targetId)
    ? targetId
    : (available[0] ?? "vertices");
  const block = object?.keyforms.find((k) => k.target === target);
  const keyIndex = block ? Math.min(key, keyValues(block).length - 1) : 0;
  const pose = poseOf(model, preview);
  const atKey =
    !!block &&
    Object.entries(keyPose(block, keyIndex)).every(
      ([id, value]) => value === pose[id],
    );
  const face = mesh ? Math.min(triangle, mesh.triangles.length - 1) : 0;
  const count = control
    ? control.mode === "warp"
      ? control.nodes.length
      : 1
    : (mesh?.vertices.length ?? 1);
  const index = Math.min(count - 1, vertex);
  const original = editor.originalModel!;
  const current = state.project!;
  const display =
    compare === "base"
      ? original
      : compare === "current"
        ? current.model
        : model;
  const changes = editor.changes();
  const locked = busy || compare !== "draft";
  const error = message || state.error;
  useEffect(() => {
    const node = dialog.current!;
    node.showModal();
    return () => node.close();
  }, []);
  function reset() {
    setText(null);
    setVertex(0);
    setFace(0);
    setKey(0);
    setTarget("vertices");
    setCompare("draft");
    inform("");
    setDiagnostic("");
  }
  function pick(id: string) {
    reset();
    setDrawingId(id);
    setControlId(null);
    setTab("mesh");
    editor.selectDrawing(id);
  }
  function selectControl(id: string) {
    reset();
    setTab("control");
    setControlId(id);
  }
  function changeTab(next: Tab) {
    setTab(next);
    setCompare("draft");
    inform("");
    setDiagnostic("");
    if (next !== "control" && next !== "key") setControlId(null);
  }
  function chooseKey(i: number, q: Pose) {
    setKey(i);
    setPreview({ ...preview, ...q });
  }
  const commit: Commit = (edits) => {
    inform("");
    setDiagnostic("");
    const ok = editor.editGeometry(edits);
    if (!ok) {
      const issue = editor.getSnapshot().error;
      if (issue) inform(issue);
      if (editor.geometryDetails)
        setDiagnostic(JSON.stringify(editor.geometryDetails, null, 2));
    }
    return ok;
  };
  function navigate(back: boolean) {
    setCompare("draft");
    inform("");
    setDiagnostic("");
    const direction = back ? "undo" : "redo";
    if (back ? editor.canUndoGeometry : editor.canRedoGeometry)
      editor.navigateGeometry(direction);
    else void editor.navigate(direction);
  }
  function canNavigate(back: boolean) {
    return (
      !busy &&
      ((back ? editor.canUndoGeometry : editor.canRedoGeometry) ||
        (!changes.length &&
          !!(back ? current.undoGroupId : current.redoGroupId)))
    );
  }
  function apply() {
    const invalid = dialog.current?.querySelector<HTMLInputElement>(
      "input:invalid,textarea:invalid",
    );
    if (invalid) {
      invalid.reportValidity();
      return;
    }
    setCompare("draft");
    inform("");
    setDiagnostic("");
    void editor.apply();
  }
  return (
    <dialog
      ref={dialog}
      className="geo-workbench"
      aria-label="网格与控制"
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
      onKeyDown={(e) => {
        if (
          (e.ctrlKey || e.metaKey) &&
          e.key.toLowerCase() === "z" &&
          !(
            e.target instanceof HTMLInputElement ||
            e.target instanceof HTMLTextAreaElement
          )
        ) {
          e.preventDefault();
          if (canNavigate(!e.shiftKey)) navigate(!e.shiftKey);
        }
      }}
    >
      <div className="geo-header">
        <div className="geo-heading">
          <span className="geo-brand" aria-hidden="true">
            ◇
          </span>
          <h2>网格与控制</h2>
        </div>
        <span className="geo-breadcrumb">
          {model.name} / {control?.name ?? drawing?.name ?? "控制层级"}
        </span>
        <span role="status">{status}</span>
        <div className="geo-row">
          <button disabled={!canNavigate(true)} onClick={() => navigate(true)}>
            撤销
          </button>
          <button
            disabled={!canNavigate(false)}
            onClick={() => navigate(false)}
          >
            重做
          </button>
          <button
            disabled={
              busy || state.saving || state.savedGeneration === state.generation
            }
            onClick={() => void editor.save()}
          >
            保存草稿
          </button>
          <button
            className="primary"
            disabled={
              state.loading ||
              state.applying ||
              (!state.rechecking && (!changes.length || !!message))
            }
            onClick={apply}
          >
            {state.rechecking ? "核对应用结果" : "应用草稿"}
          </button>
          <button title="关闭几何制作" onClick={close}>
            完成
          </button>
        </div>
      </div>
      <div className="geo-layout-grid">
        <div className="geo-sidebar">
          <div className="geo-group">
            <div className="geo-heading">
              <h3>绘画</h3>
              <small>{state.meshes.length} 个网格</small>
            </div>
            {state.drawItems.map((d) => (
              <button
                className="geo-item"
                key={d.id}
                disabled={busy}
                aria-pressed={drawing?.id === d.id && !control}
                onClick={() => pick(d.id)}
              >
                <span aria-hidden="true">
                  {state.meshes.some((m) => m.drawItemId === d.id) ? "◈" : "▧"}
                </span>
                {d.name}
              </button>
            ))}
            {!drawing && (
              <p>可先创建控制。导入 PNG 或 PSD 后即可为绘画建网格。</p>
            )}
          </div>
          <div className="geo-group">
            <div className="geo-heading">
              <h3>父控制</h3>
              <small>{state.controllers.length}</small>
            </div>
            {state.controllers.map((c) => (
              <button
                className="geo-item"
                key={c.id}
                disabled={busy}
                aria-pressed={control?.id === c.id}
                onClick={() => selectControl(c.id)}
              >
                <span aria-hidden="true">
                  {c.mode === "rotate" ? "↻" : "▦"}
                </span>
                <span>
                  {c.name}
                  <small>
                    {state.controllers.find((p) => p.id === c.parent)?.name ??
                      "画布"}
                  </small>
                </span>
              </button>
            ))}
            {!state.controllers.length && <p>在控制面板中添加旋转或变形笼。</p>}
          </div>
          <div className="geo-group">
            <div className="geo-heading">
              <h3>预览姿态</h3>
              <button onClick={() => setPreview({})}>复位</button>
            </div>
            <p>滑动查看插值。预览值只用于查看和定位键位。</p>
            {state.parameters.map((p) => (
              <div className="geo-axis" key={p.id}>
                <Field
                  name={p.name}
                  value={pose[p.id]!}
                  min={p.min}
                  max={p.max}
                  onValue={(x) => setPreview({ ...preview, [p.id]: x })}
                />
                <input
                  aria-label={p.name + " 预览"}
                  type="range"
                  step="any"
                  min={p.min}
                  max={p.max}
                  value={pose[p.id]!}
                  onChange={(e) =>
                    setPreview({ ...preview, [p.id]: e.target.valueAsNumber })
                  }
                />
              </div>
            ))}
            <button
              className="geo-wide"
              disabled={locked}
              onClick={() => editor.addParameter()}
            >
              ＋ 添加参数
            </button>
          </div>
        </div>
        <div className="geo-center">
          <div className="geo-toolbar">
            <div className="geo-row">
              <button
                aria-pressed={compare === "draft"}
                onClick={() => setCompare("draft")}
              >
                预览草稿
              </button>
              <button
                aria-pressed={compare === "base"}
                onClick={() => setCompare("base")}
              >
                查看原稿
              </button>
              {editor.hasNewRevision && (
                <button
                  aria-pressed={compare === "current"}
                  onClick={() => setCompare("current")}
                >
                  当前修订
                </button>
              )}
            </div>
            <div ref={setControlsHost} />
            <button
              aria-pressed={wire}
              disabled={compare !== "draft"}
              onClick={() => setWire(!wire)}
            >
              线框
            </button>
          </div>
          <div className="geo-stage">
            <GeometryPreview
              key={
                tab + "-" + (object?.id ?? drawing?.id ?? "") + "-" + compare
              }
              {...{
                editor,
                tab,
                mesh,
                drawing,
                control,
                index,
                face,
                wire,
                locked,
                target,
                atKey,
                keyIndex,
                commit,
                inform,
                pick,
                outline,
                controlsHost,
              }}
              pose={compare === "draft" ? pose : poseOf(display, preview)}
              model={display}
              select={setVertex}
              selectFace={setFace}
            />
          </div>
          <div className="geo-caption">
            <span>
              {compare === "draft"
                ? tab === "uv"
                  ? "工作纹理"
                  : control
                    ? "控制空间"
                    : "画布空间"
                : compare === "base"
                  ? "草稿基线"
                  : "工程修订 " + current.revision}
            </span>
            <span>
              {control
                ? control.name
                : mesh
                  ? mesh.vertices.length +
                    " 个顶点 · " +
                    mesh.triangles.length +
                    " 个面片"
                  : "未建网格"}
            </span>
            <span>{changes.length} 项更改</span>
          </div>
          {error && (
            <div className="geo-alert" role="alert">
              <span>{error}</span>
              {diagnostic && (
                <details>
                  <summary>定位与误差</summary>
                  <pre>{diagnostic}</pre>
                </details>
              )}
              {state.error && changes.length > 0 && (
                <button
                  disabled={busy}
                  onClick={() => {
                    inform("");
                    setDiagnostic("");
                    void editor.rebase();
                  }}
                >
                  保留草稿并重新准备
                </button>
              )}
              {message && (
                <button
                  onClick={() => {
                    inform("");
                    setDiagnostic("");
                  }}
                >
                  返回编辑
                </button>
              )}
            </div>
          )}
        </div>
        <div className="geo-properties">
          <div className="geo-tabs">
            {tabs.map(([id, text]) => (
              <button
                key={id}
                disabled={
                  busy ||
                  (!mesh &&
                    id !== "mesh" &&
                    id !== "control" &&
                    !(id === "key" && control))
                }
                aria-pressed={tab === id}
                onClick={() => changeTab(id)}
              >
                {text}
              </button>
            ))}
          </div>
          <fieldset disabled={locked}>
            {compare !== "draft" && <p>返回预览草稿后可继续编辑。</p>}
            {!mesh && drawing && asset && tab !== "control" && !control && (
              <CreateMesh
                key={drawing.id}
                {...{ drawing, asset, commit, inform, outline }}
              />
            )}
            {mesh && (tab === "mesh" || tab === "uv") && (
              <MeshPanel
                key={mesh.id}
                {...{ mesh, index, face, commit, inform }}
                uv={tab === "uv"}
                select={setVertex}
                selectFace={setFace}
              />
            )}
            {tab === "control" && (
              <>
                {control && (
                  <ControlPanel
                    key={control.id}
                    controller={control}
                    {...{ index, commit, inform }}
                    select={setVertex}
                  />
                )}
                {object && (
                  <BindingPanel
                    key={object.id}
                    {...{ object, pose, commit, inform }}
                    controllers={state.controllers}
                  />
                )}
                <CreateControl
                  {...{ model, object, commit, inform }}
                  select={selectControl}
                />
              </>
            )}
            {object && tab === "key" && (
              <KeyPanel
                key={object.id + "-" + target + "-" + (block?.id ?? "new")}
                {...{
                  object,
                  drawing,
                  index,
                  commit,
                  inform,
                  target,
                  pose,
                  keyIndex,
                  chooseKey,
                }}
                parameters={state.parameters}
                chooseTarget={(t) => {
                  setTarget(t);
                  setKey(0);
                }}
                select={setVertex}
              />
            )}
            {mesh && tab === "remesh" && (
              <RemeshPanel
                key={mesh.id}
                {...{ mesh, pose, index, face, commit, inform }}
                parameters={state.parameters}
                select={setVertex}
                selectFace={setFace}
              />
            )}
          </fieldset>
        </div>
      </div>
    </dialog>
  );
}
