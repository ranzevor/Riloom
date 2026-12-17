import {
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type {
  CandidateComparison,
  CandidateDifference,
  CandidateSummary,
  ConflictChoice,
  Json,
  ProjectModel,
} from "@riloom/contracts";
import { differenceKey } from "@riloom/authoring";
import { asJson, controllerChain, replayChanges } from "@riloom/core";
import type { Editor, EditorState } from "./editor.js";
import {
  editable,
  sourceKey,
  type CandidateSession,
} from "./candidate-session.js";
import { Viewport } from "./viewport.js";
import { TrialPanel, useTrial } from "./trial-panel.js";
import "./candidate.css";

const kinds = {
  parameter: "参数",
  drawing: "绘画",
  group: "分组",
  asset: "素材",
  mesh: "网格",
  controller: "控制",
  project: "工程",
};
const fields: Record<string, string> = {
  name: "名称",
  value: "当前值",
  min: "下限",
  max: "上限",
  default: "默认值",
  unit: "单位",
  formatVersion: "工程格式",
  assetId: "素材",
  parentId: "所属分组",
  visible: "可见",
  opacity: "不透明度",
  mask: "PSD 像素遮罩",
  objectMask: "对象遮罩",
  clipBaseId: "剪贴基底",
  "objectMask.disabled": "停用对象遮罩",
  "objectMask.combineMode": "遮罩合成方式",
  "objectMask.inputs": "遮罩来源",
  "mask.left": "遮罩横坐标",
  "mask.top": "遮罩纵坐标",
  "mask.disabled": "停用遮罩",
  "mask.linked": "遮罩联动",
  "mask.density": "遮罩浓度",
  document: "原始文档",
  drawOrder: "绘制层级",
  orderToken: "排序标识",
  compositeMode: "合成方式",
  x: "横坐标",
  y: "纵坐标",
  parameterOrder: "参数顺序",
  groupOrder: "分组顺序",
  drawingOrder: "绘画顺序",
  assetOrder: "素材顺序",
  meshOrder: "网格顺序",
  controllerOrder: "控制顺序",
};
function linkField(field: string, models: CandidateComparison["models"]) {
  const match = /^objectMask\.(input|invert|disabled|alphaScope)\.(.+)$/.exec(
    field,
  );
  if (!match) return field;
  const labels: Record<string, string> = {
    input: "来源",
    invert: "反相",
    disabled: "停用来源",
    alphaScope: "透明度范围",
  };
  const id = match[2];
  const source =
    models &&
    [models.current, models.candidate, models.base]
      .flatMap((m) => [...(m.drawItems ?? []), ...(m.groups ?? [])])
      .find((n) => n.id === id);
  return (
    "对象遮罩 · " +
    labels[match[1]!] +
    " · " +
    (source ? source.name + " (" + id + ")" : id)
  );
}
const fieldLabel = (
  d: CandidateDifference,
  models: CandidateComparison["models"],
) =>
  d.positions
    ? d.base === null
      ? "新增位置"
      : "删除与调序"
    : d.field === "object"
      ? d.base === null
        ? "新增"
        : d.candidate === null
          ? "删除"
          : d.current === null
            ? "恢复"
            : "替换"
      : (fields[d.field] ?? linkField(d.field, models));

function Value({ value, empty }: { value: Json; empty: string }) {
  if (value === null) return <span className="diff-empty">{empty}</span>;
  if (typeof value === "boolean") return <>{value ? "是" : "否"}</>;
  if (typeof value !== "object")
    return <>{value === "" ? "空文本" : String(value)}</>;
  const title = Array.isArray(value)
    ? value.length + " 项"
    : Array.isArray(value.vertices)
      ? value.vertices.length + " 个顶点"
      : typeof value.name === "string"
        ? value.name +
          (typeof value.value === "number" ? " · " + value.value : "")
        : typeof value.width === "number"
          ? value.width + " × " + value.height
          : "查看内容";
  return (
    <details>
      <summary>{title}</summary>
      <pre>{JSON.stringify(value, null, 2)}</pre>
    </details>
  );
}

const versions = {
  base: "基线",
  current: "当前工程",
  candidate: "原候选",
  merged: "合并结果",
};
type Version = keyof typeof versions;
const objectKey = (d: CandidateDifference) => d.kind + "/" + d.objectId;

// Both directions must follow the displayed revision. A group, controller or
// parameter can refer to a different set of drawings in each version.
function sceneLinks(
  detail: CandidateComparison | null,
  model: ProjectModel | null | undefined,
) {
  const drawings = new Map<string, string>();
  const rows = new Map<string, string>();
  if (!detail || !model) return { drawings, rows };
  const changed = new Set(detail.differences.map(objectKey));
  const controls = new Map(model.controllers?.map((c) => [c.id, c]));
  const groups = new Map(model.groups?.map((g) => [g.id, g]));
  const meshes = new Map(model.meshes?.map((m) => [m.drawItemId, m]));
  for (const d of model.drawItems ?? []) {
    const add = (kind: CandidateDifference["kind"], id: string) => {
      const key = kind + "/" + id;
      if (!changed.has(key)) return;
      if (!drawings.has(key)) drawings.set(key, d.id);
      if (!rows.has(d.id)) rows.set(d.id, key);
    };
    add("drawing", d.id);
    const mesh = meshes.get(d.id);
    if (mesh) {
      add("mesh", mesh.id);
      const chain = controllerChain(mesh, controls);
      for (const c of chain) add("controller", c.id);
      for (const o of [mesh, ...chain])
        for (const k of o.keyforms)
          for (const axis of k.axes) add("parameter", axis);
    }
    add("asset", d.assetId);
    let parent = d.parentId;
    while (parent) {
      add("group", parent);
      parent = groups.get(parent)?.parentId;
    }
  }
  return { drawings, rows };
}

function Differences({
  detail,
  merged,
  choices,
  disabled,
  session,
  highlight,
  drawings,
  locate,
}: {
  detail: CandidateComparison;
  merged: ProjectModel | null;
  choices: ConflictChoice[];
  disabled: boolean;
  session: CandidateSession;
  highlight: string;
  drawings: Map<string, string>;
  locate: (key: string) => void;
}) {
  const [only, setOnly] = useState(false);
  const rows = detail.differences;
  const conflicts = rows.filter((row) => row.status === "conflict");
  const decisions = new Map(
    choices.map((choice) => [differenceKey(choice), choice.choice]),
  );
  const first = useRef<HTMLTableRowElement>(null);
  useEffect(() => {
    if (highlight) first.current?.scrollIntoView({ block: "nearest" });
  }, [highlight]);
  // A selected mesh or control can acquire different pose coordinates
  // during replay. Show the same verified objects as the viewport.
  const geometry = useMemo(
    () =>
      merged && {
        mesh: new Map(merged.meshes?.map((item) => [item.id, item])),
        controller: new Map(merged.controllers?.map((item) => [item.id, item])),
      },
    [merged],
  );
  const format = merged?.formatVersion;
  const visible = only && conflicts.length ? conflicts : rows;
  const selectable =
    detail.source.kind === "editing" && editable(detail.source);
  const active = visible.find((d) => objectKey(d) === highlight);
  return (
    <div className="diff-container">
      <div className="diff-toolbar">
        <strong>
          变更明细 <span>{rows.length}</span>
        </strong>
        {conflicts.length > 0 && (
          <label>
            <input
              type="checkbox"
              checked={only}
              onChange={(e) => setOnly(e.currentTarget.checked)}
            />
            仅看冲突 · {conflicts.length}
          </label>
        )}
      </div>
      <div className="diff-scroll">
        <table aria-label="三方差异">
          <thead>
            <tr>
              <th>对象与属性</th>
              <th>基线 · {detail.source.sourceRevision}</th>
              <th>当前 · {detail.revision}</th>
              <th>原候选</th>
              <th>合并结果</th>
            </tr>
          </thead>
          <tbody>
            {visible.map((d) => {
              const key = differenceKey(d),
                choice = decisions.get(key);
              const conflict = d.status === "conflict",
                unresolved = conflict && !choice;
              const take =
                choice === "candidate" || (!choice && d.status === "candidate");
              const value =
                geometry && (d.kind === "mesh" || d.kind === "controller")
                  ? asJson(geometry[d.kind].get(d.objectId) ?? null)
                  : take
                    ? d.candidate
                    : d.current;
              const automatic =
                d.kind === "project" &&
                d.field === "formatVersion" &&
                format !== undefined &&
                format !== value;
              const name = d.name + " · " + fieldLabel(d, detail.models);
              const drawing = drawings.get(objectKey(d));
              const choose = (side: ConflictChoice["choice"]) =>
                void session.choose({
                  kind: d.kind,
                  objectId: d.objectId,
                  field: d.field,
                  choice: side,
                });
              const cell = (side: "current" | "candidate") => (
                <td data-selected={choice === side}>
                  <Value
                    value={d[side]}
                    empty={d.base === null ? "不存在" : "已删除"}
                  />
                  {d.positions && d.positions[side] !== null && (
                    <small>第 {d.positions[side] + 1} 位</small>
                  )}
                  {selectable && conflict && (
                    <button
                      type="button"
                      aria-label={
                        (side === "current" ? "保留当前" : "采用候选") +
                        " · " +
                        name
                      }
                      aria-pressed={choice === side}
                      disabled={disabled}
                      onClick={() => choose(side)}
                    >
                      {side === "current" ? "保留当前" : "采用候选"}
                    </button>
                  )}
                </td>
              );
              return (
                <tr
                  key={key}
                  ref={d === active ? first : undefined}
                  data-highlight={objectKey(d) === highlight}
                  data-unresolved={unresolved}
                >
                  <th scope="row">
                    <small>
                      {kinds[d.kind]} · {fieldLabel(d, detail.models)}
                    </small>
                    {d.name}
                    <code title={d.objectId}>{d.objectId}</code>
                    {drawing && (
                      <button
                        className="diff-locate"
                        aria-label={"定位画面 · " + name}
                        onClick={() => locate(objectKey(d))}
                      >
                        定位画面
                      </button>
                    )}
                  </th>
                  <td>
                    <Value value={d.base} empty="不存在" />
                    {d.positions && d.positions.base !== null && (
                      <small>第 {d.positions.base + 1} 位</small>
                    )}
                  </td>
                  {cell("current")}
                  {cell("candidate")}
                  <td>
                    {!selectable ? (
                      <span className="diff-empty">仅对照</span>
                    ) : unresolved ? (
                      <strong className="diff-warn">待选择</strong>
                    ) : (
                      <>
                        <Value value={automatic ? format : value} empty="无" />
                        <small>
                          {automatic
                            ? "按素材升级"
                            : d.status === "same"
                              ? "双方一致"
                              : take
                                ? "来自候选"
                                : "保留当前"}
                        </small>
                        {d.status === "candidate" && (
                          <button
                            className="diff-skip"
                            disabled={disabled}
                            aria-label={(take ? "跳过" : "恢复") + " · " + name}
                            onClick={() =>
                              choose(take ? "current" : "candidate")
                            }
                          >
                            {take ? "跳过此项" : "恢复此项"}
                          </button>
                        )}
                      </>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        {!rows.length && (
          <p className="comparison-note">三个版本的内容相同。</p>
        )}
      </div>
    </div>
  );
}

function Scene({
  editor,
  model,
  shown,
  canMerge,
  setView,
  selected,
  pick,
}: {
  editor: Editor;
  model: ProjectModel;
  shown: Version;
  canMerge: boolean;
  setView: (version: Version) => void;
  selected: string;
  pick: (id: string) => void;
}) {
  const { pose } = useTrial(editor, model);
  const drawing = model.drawItems?.find((d) => d.id === selected);
  return (
    <section className="comparison-scene" aria-label="画面比较">
      <div className="comparison-tabs">
        {(Object.keys(versions) as Version[]).map((key) => (
          <button
            key={key}
            disabled={key === "merged" && !canMerge}
            aria-pressed={key === shown}
            onClick={() => setView(key)}
          >
            {versions[key]}
          </button>
        ))}
      </div>
      <div className="comparison-stage">
        <Viewport
          editor={editor}
          model={model}
          selected={selected || null}
          pose={pose}
          label={versions[shown] + "画布"}
          onPick={pick}
        />
      </div>
      <span className="comparison-note">
        {versions[shown]} · {model.drawItems?.length ?? 0} 个图层 ·
        {selected
          ? (drawing?.name ?? "本版未包含所选绘画")
          : "点选画面定位变更"}
      </span>
      <TrialPanel editor={editor} model={model} />
    </section>
  );
}

function sourceLabel(s: CandidateSummary, local: string | null) {
  const origin =
    s.kind === "paint"
      ? "补画"
      : s.kind === "opening"
        ? "衣口分层"
        : s.status === "draft"
          ? "草稿"
          : "候选";
  const state = editable(s)
    ? s.draftId === local
      ? "本地 · "
      : ""
    : s.status === "applied"
      ? "已应用 · "
      : s.draftStatus === "discarded"
        ? "已丢弃 · "
        : "旧版本 · ";
  return (
    state +
    (s.recipe
      ? "配方 · " + s.recipe.name + " · v" + s.recipe.recipeVersion
      : origin) +
    " · 修订 " +
    s.sourceRevision +
    " · " +
    s.changeCount +
    " 项 · " +
    s.editorId.slice(0, 16) +
    " · " +
    (s.candidateId ?? s.draftId).slice(0, 8)
  );
}
export default function CandidatePanel({
  editor,
  state,
  session,
  local,
  close,
  special,
}: {
  editor: Editor;
  state: EditorState;
  session: CandidateSession;
  local: boolean;
  close: () => void;
  special: (s: CandidateSummary) => void;
}) {
  const view = useSyncExternalStore(session.subscribe, session.getSnapshot);
  const { sources, detail, choices, prepared, busy, error, retry } = view;
  const [version, setVersion] = useState<Version>("candidate");
  const [anchor, setAnchor] = useState<{
    source: string;
    from: "row" | "drawing";
    key: string;
  } | null>(null);
  const [pictureOnly, showPicture] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const writing = !!busy || retry;
  const s = detail?.source;
  const locked = writing || !!prepared;
  const stale =
    view.stale ||
    !!(detail && state.project && state.project.revision > detail.revision);
  const active = sources.filter(editable),
    past = sources.filter((source) => !editable(source));
  const unresolved =
    detail?.differences.filter(
      (d) =>
        d.status === "conflict" &&
        !choices.some((c) => differenceKey(c) === differenceKey(d)),
    ).length ?? 0;
  const ready = detail?.preview && detail.preview.length > 0 && !stale;
  const direct = !!(
    s?.candidateId &&
    s.sourceRevision === detail?.revision &&
    !choices.length
  );
  const canEdit = s && editable(s) && s.kind === "editing";
  const pictures =
    detail?.models &&
    Object.values(detail.models).some((m) => m.drawItems?.length);
  const current = detail?.models?.current;
  const preview = detail?.preview;
  const merged = useMemo(
    () => (current && preview ? replayChanges(current, preview).model : null),
    [current, preview],
  );
  const shown = version === "merged" && !merged ? "candidate" : version;
  const scene = shown === "merged" ? merged : detail?.models?.[shown];
  const links = useMemo(() => sceneLinks(detail, scene), [detail, scene]);
  const source = s ? sourceKey(s) : "";
  const activeAnchor = anchor?.source === source ? anchor : null;
  const target = editor.preview.target();
  const initial =
    target?.kind === "drawing" ? target.id : state.selectedDrawing;
  const picked =
    activeAnchor?.from === "row"
      ? links.drawings.get(activeAnchor.key)
      : (activeAnchor?.key ?? initial);
  const highlight =
    activeAnchor?.from === "drawing"
      ? links.rows.get(activeAnchor.key)
      : activeAnchor?.key;
  useEffect(() => {
    if (activeAnchor && picked) editor.selectDrawing(picked);
  }, [editor, activeAnchor, picked]);
  const originalLocal = editor.activeDraftId;
  const localPending =
    !!originalLocal &&
    originalLocal !== session.originalDraftId &&
    !!editor.changes().length;
  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    void session.load(local);
    return () => {
      session.dispose();
      element.close();
    };
  }, [session, local]);
  useEffect(() => {
    if (view.finished) close();
  }, [view.finished]);
  useEffect(() => {
    setVersion("candidate");
    setAnchor(null);
    showPicture(false);
  }, [source]);
  useEffect(() => {
    if (merged) setVersion("merged");
  }, [merged, prepared]);
  useEffect(() => {
    if (!writing) return;
    const guard = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", guard);
    return () => window.removeEventListener("beforeunload", guard);
  }, [writing]);
  return (
    <dialog
      ref={dialog}
      className="comparison"
      aria-labelledby="compare-title"
      onCancel={(event) => {
        event.preventDefault();
        if (!writing) close();
      }}
    >
      <div className="comparison-shell">
        <div className="comparison-head">
          <div>
            <h2 id="compare-title">候选对比</h2>
            <span>{state.project?.model.name}</span>
          </div>
          {pictures && (
            <button
              className="comparison-toggle"
              aria-pressed={pictureOnly}
              onClick={() => showPicture(!pictureOnly)}
            >
              {pictureOnly ? "查看明细" : "查看画面"}
            </button>
          )}
          <button disabled={writing} onClick={close} aria-label="关闭候选对比">
            关闭
          </button>
        </div>
        <div className="comparison-picker">
          <select
            aria-label="选择候选或草稿"
            value={s ? sourceKey(s) : ""}
            disabled={writing || !sources.length}
            onChange={(event) => void session.select(event.currentTarget.value)}
          >
            {!s && (
              <option value="" disabled>
                {busy || "没有待处理候选"}
              </option>
            )}
            {(
              [
                ["待处理", active],
                ["历史版本", past],
              ] as const
            ).map(([label, group]) => {
              return (
                group.length > 0 && (
                  <optgroup key={label} label={label + " · " + group.length}>
                    {group.map((item) => (
                      <option key={sourceKey(item)} value={sourceKey(item)}>
                        {sourceLabel(item, originalLocal)}
                      </option>
                    ))}
                  </optgroup>
                )
              );
            })}
          </select>
          <button disabled={writing} onClick={() => void session.load()}>
            重新比较
          </button>
          {s && (
            <details className="comparison-ids">
              <summary>来源详情</summary>
              <div>
                {s.recipe && (
                  <>
                    配方 {s.recipe.name} · 版本 {s.recipe.recipeVersion}
                    <br />
                    批次 <code>{s.recipe.jobId}</code>
                    <br />
                  </>
                )}
                编辑会话 <code>{s.editorId}</code>
                <br />
                草稿 <code>{s.draftId}</code> · 版本 {s.draftVersion} /{" "}
                {s.currentDraftVersion}
                {s.candidateId && (
                  <>
                    <br />
                    候选 <code>{s.candidateId}</code>
                  </>
                )}
                {prepared && (
                  <>
                    <br />
                    新草稿 <code>{prepared.draft.draftId}</code>
                    <br />
                    新候选 <code>{prepared.candidate.candidateId}</code>
                  </>
                )}
              </div>
            </details>
          )}
        </div>
        {(error || stale || localPending) && (
          <div
            className="comparison-alert"
            role={error || stale ? "alert" : "status"}
          >
            {error ||
              (stale
                ? "工程已更新。请重新比较，再选择要保留的内容。"
                : "当前本地草稿独立保留，未计入本次比较。")}
            {editor.canSaveCopy && !retry && (
              <button
                disabled={!!busy}
                onClick={() => void session.load(true, true)}
              >
                另存并比较
              </button>
            )}
            {retry && (
              <button disabled={!!busy} onClick={() => void session.retry()}>
                核对上次操作
              </button>
            )}
          </div>
        )}
        {s && detail ? (
          <div
            className={"comparison-body" + (pictures ? " with-scene" : "")}
            data-picture={pictureOnly}
          >
            <Differences
              key={"fields/" + sourceKey(s)}
              detail={detail}
              merged={merged}
              choices={choices}
              disabled={locked || stale}
              session={session}
              highlight={highlight ?? ""}
              drawings={links.drawings}
              locate={(key) => {
                setAnchor({ source, from: "row", key });
                showPicture(true);
              }}
            />
            {pictures && scene && (
              <Scene
                key={"picture/" + source}
                editor={editor}
                model={scene}
                shown={shown}
                canMerge={!!merged}
                setView={setVersion}
                selected={picked ?? ""}
                pick={(id) => {
                  setAnchor({ source, from: "drawing", key: id });
                  if (links.rows.has(id)) showPicture(false);
                }}
              />
            )}
          </div>
        ) : (
          <div className="comparison-empty">
            <h3>
              {busy ||
                (past.length
                  ? "可以从上方查看历史版本"
                  : "暂时没有可比较的修改")}
            </h3>
            <p>保存编辑草稿或从其他入口准备候选后，点击“重新比较”。</p>
          </div>
        )}
        <div className="comparison-actions">
          <div role="status">
            {busy ||
              (!detail
                ? ""
                : stale
                  ? "需要更新比较"
                  : prepared
                    ? "已另存新候选，原草稿和工程均保留。"
                    : canEdit && unresolved
                      ? "还有 " + unresolved + " 项冲突，请逐项选择。"
                      : (detail.issue?.message ??
                        (detail.preview?.length
                          ? "将应用 " +
                            detail.preview.length +
                            " 项修改，合为一次撤销。"
                          : "已与当前工程一致，无需应用。")))}
          </div>
          {s && editable(s) && s.kind !== "editing" && (
            <button
              className="primary"
              disabled={writing}
              onClick={() => special(s)}
            >
              {s.kind === "paint" ? "在补画中继续" : "在衣口分层中继续"}
            </button>
          )}
          {canEdit &&
            (prepared ? (
              <>
                <button
                  disabled={writing}
                  onClick={() => void session.openPrepared()}
                >
                  打开新草稿
                </button>
                <button
                  className="primary"
                  disabled={writing || !ready}
                  onClick={() => void session.apply()}
                >
                  应用新候选
                </button>
              </>
            ) : detail?.preview?.length === 0 ? (
              <button
                disabled={writing || stale}
                onClick={() => void session.keepCurrent()}
              >
                保留当前工程
              </button>
            ) : (
              <>
                <button
                  className={direct ? "" : "primary"}
                  disabled={writing || !ready}
                  onClick={() => void session.prepare()}
                >
                  重新准备候选
                </button>
                {direct && (
                  <button
                    className="primary"
                    disabled={writing || !ready}
                    onClick={() => void session.apply()}
                  >
                    应用此候选
                  </button>
                )}
              </>
            ))}
        </div>
      </div>
    </dialog>
  );
}
