import {
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  openingMasks,
  openingOrders,
  openingSourceChanges,
} from "@riloom/authoring";
import type {
  Asset,
  OpeningRecipe,
  PaintPoint,
  Pose,
  ProjectModel,
  OpeningRecord,
} from "@riloom/contracts";
import { RiloomError } from "@riloom/contracts";
import type { Editor, EditorState } from "./editor.js";
import { Field } from "./geometry-fields.js";
import { PaintCanvas, type Tool } from "./paint-canvas.js";
import { OpeningPreview, SceneView } from "./opening-preview.js";
import { CutTools, PoseTools, straight, type Mark } from "./opening-tools.js";
import { TrialBar, TrialPanel, useTrial } from "./trial-panel.js";
import "./opening.css";

type Look =
  "cut" | "live" | "base" | "current" | "candidate" | "front" | "back";
function source(model: ProjectModel, id: string) {
  const d = model.drawItems?.find((d) => d.id === id);
  return model.assets?.find((a) => a.id === d?.assetId);
}
function initial(
  model: ProjectModel,
  preferred?: string | null,
  body?: string,
): OpeningRecipe | null {
  const drawings = model.drawItems ?? [];
  const fabric = drawings.find((d) => d.id === preferred) ?? drawings[0];
  const middle =
    drawings.find((d) => d.id === body && d !== fabric) ??
    drawings.find((d) => d !== fabric);
  if (!fabric || !middle) return null;
  const asset = source(model, fabric.id)!;
  return {
    fabricId: fabric.id,
    bodyId: middle.id,
    cut: straight(asset, asset.height > 1 ? "x" : "y"),
    ...openingOrders(model, fabric.id, middle.id),
  };
}
function tint(asset: Asset, recipe: OpeningRecipe) {
  try {
    const { frontMask, keepFront, keepBack } = openingMasks(asset, recipe);
    const overlay = new Uint8Array(frontMask.length * 4);
    const colors = [
      [162, 143, 255, 91],
      [35, 217, 186, 82],
      [213, 137, 255, 184],
      [255, 189, 91, 185],
    ];
    for (let i = 0; i < frontMask.length; i++)
      overlay.set(
        colors[keepFront[i] ? 3 : keepBack[i] ? 2 : frontMask[i] ? 1 : 0]!,
        4 * i,
      );
    return { overlay, error: "" };
  } catch (e) {
    const location =
      e instanceof RiloomError &&
      typeof e.details.x === "number" &&
      typeof e.details.y === "number"
        ? " · X " + e.details.x + " Y " + e.details.y
        : "";
    return {
      overlay: undefined,
      error: e instanceof Error ? e.message + location : "请检查切线和保护区",
    };
  }
}
const reviewNames = {
  unreviewed: "未评审",
  accepted: "视觉通过",
  "needs-revision": "需要调整",
};
const views: Record<Look, string> = {
  cut: "切线与保护",
  live: "分层预演",
  base: "原稿",
  current: "当前修订",
  candidate: "合成候选",
  front: "前沿素材",
  back: "后沿素材",
};
function SampleList({
  record,
  onPick,
  index,
  free,
  paused,
}: {
  record: OpeningRecord;
  index: number;
  free: boolean;
  paused: boolean;
  onPick: (i: number) => void;
}) {
  const { samples, maxStep, maxError } = record.check;
  const selected = samples[index] ?? samples[0]!;
  const [playing, setPlaying] = useState(false);
  function seek(i: number) {
    setPlaying(false);
    onPick(i);
  }
  useEffect(() => {
    if (!playing) return;
    if (free || paused || index + 1 >= samples.length) {
      setPlaying(false);
      return;
    }
    const timer = window.setTimeout(() => onPick(index + 1), 500);
    return () => window.clearTimeout(timer);
  }, [playing, index, free, paused, onPick, samples.length]);
  return (
    <>
      <div className="op-title">
        <h3>遮挡检查</h3>
        <span className="op-good">{samples.length} 个姿态通过</span>
      </div>
      <input
        aria-label="检查位置"
        type="range"
        min={0}
        max={samples.length - 1}
        step={1}
        value={index}
        disabled={samples.length < 2}
        onChange={(e) => seek(e.target.valueAsNumber)}
      />
      <div className="op-row op-transport">
        <button disabled={index === 0} onClick={() => seek(index - 1)}>
          上一处
        </button>
        <button
          disabled={samples.length < 2}
          onClick={() => {
            if (!playing) onPick(index === samples.length - 1 ? 0 : index);
            setPlaying(!playing);
          }}
        >
          {playing ? "暂停" : "连续查看"}
        </button>
        <button
          disabled={index + 1 >= samples.length}
          onClick={() => seek(index + 1)}
        >
          下一处
        </button>
        <span>
          {index + 1} / {samples.length}
        </span>
      </div>
      {free && (
        <div className="op-adjust">
          <p>当前为自由预览，下方层号来自选定的检查样本。</p>
          <button onClick={() => seek(index)}>回到检查姿态</button>
        </div>
      )}
      <ol className="op-stack">
        {["前沿", "中间绘画", "后沿"].map((name, i) => (
          <li key={name} className={i === 0 ? "near" : i === 2 ? "far" : ""}>
            <i />
            {name}
            <small>
              {selected.visible[2 - i]
                ? "图层 " + selected.orders[2 - i]?.toFixed(2)
                : "隐藏"}
            </small>
          </li>
        ))}
      </ol>
      {record.check.replayedPoses !== undefined && (
        <p>已复验原分层的 {record.check.replayedPoses} 个姿态</p>
      )}
      <p>
        {selected.replay ? "原轨迹位置" : "轨迹位置"}{" "}
        {Number(selected.at.toFixed(6))} · 最大步长 {Number(maxStep.toFixed(6))}
        {record.recipe.sampling?.tolerance !== undefined
          ? " · 中点偏差 " + Number(maxError.toFixed(6))
          : ""}
      </p>
    </>
  );
}

export default function OpeningPanel({
  draftId,
  editor,
  state,
  close,
}: {
  draftId?: string;
  editor: Editor;
  state: EditorState;
  close: () => void;
}) {
  const [session] = useState(() => editor.openingSession());
  const view = useSyncExternalStore(session.subscribe, session.getSnapshot);
  const dialog = useRef<HTMLDialogElement>(null);
  const { detail, drafts } = view;
  const current = state.project!;
  const base = detail?.base ?? view.source.model;
  const [settings, setSettings] = useState(() =>
    initial(base, state.selectedDrawing),
  );
  const [look, setLook] = useState<Look>("cut");
  const [past, setPast] = useState<string[]>([]);
  const [tool, setTool] = useState<Tool>("rectangle");
  const [mark, setMark] = useState<Mark>("cut");
  const [points, setPoints] = useState<PaintPoint[]>([]);
  const { pose: sharedPose } = useTrial(editor, base);
  const { pose: currentPose } = useTrial(editor, current.model);
  // Loading a result may show a recorded sample; only an explicit jump or
  // gesture takes its coordinates out of this inspector.
  const [sample, setSample] = useState<Pose | null>(null);
  const pose = sample ?? sharedPose;
  const [index, setIndex] = useState(0);
  const [free, setFree] = useState(false);
  const [picked, setPicked] = useState("");
  const [confirmDiscard, setConfirm] = useState(false);
  const record = detail?.draft.opening;
  const recipe = record?.recipe ?? settings;
  const priorAxes = record?.check.replayAxes ?? past;
  const revision = detail?.draft.baseRevision ?? view.source.revision;
  const stale = revision !== current.revision;
  const locked = view.busy || view.retry || state.applying || state.loading;
  const changes = useMemo(
    () =>
      recipe && stale
        ? openingSourceChanges(base, current.model, recipe, priorAxes)
        : [],
    [recipe, stale, base, current.model, priorAxes],
  );
  const selected = recipe ? source(base, recipe.fabricId) : undefined;
  const pair = selected?.opening;
  const asset = recipe?.repair
    ? base.assets?.find((a) => a.id === pair?.sourceAssetId)
    : selected;
  const drawing = base.drawItems?.find((d) => d.id === recipe?.fabricId);
  const art = useMemo(
    () => (asset && recipe ? tint(asset, recipe) : undefined),
    [asset, recipe],
  );
  const pending =
    !!recipe &&
    !!editor.originalModel &&
    editor.changes().length > 0 &&
    (![
      recipe.fabricId,
      recipe.bodyId,
      ...(recipe.repair ? [recipe.repair.backId] : []),
    ].every((id) =>
      editor.originalModel!.drawItems?.some((d) => d.id === id),
    ) ||
      openingSourceChanges(
        editor.originalModel,
        editor.viewModel(),
        recipe,
        priorAxes,
      ).length > 0);
  const selectedView: Look =
    !detail && ["candidate", "back", "front"].includes(look)
      ? "cut"
      : detail && look === "live"
        ? "candidate"
        : look;
  const surface =
    detail && (selectedView === "back" || selectedView === "front")
      ? source(
          detail.result,
          selectedView === "front" ? record!.frontId : record!.backId,
        )
      : asset;
  const enabled = !locked && !detail && selectedView === "cut";
  const finishDialog = () => {
    dialog.current?.close();
    close();
  };
  useEffect(() => {
    const node = dialog.current!;
    node.showModal();
    void session.load(draftId);
    return () => {
      session.dispose();
      node.close();
    };
  }, [session]);
  useEffect(() => {
    if (view.applied) finishDialog();
  }, [view.applied]);
  useEffect(() => {
    if (!detail) return;
    const active = editor.preview.trial().enabled;
    setFree(active);
    setLook("candidate");
    setIndex(0);
    setSample(
      active ? null : (detail.draft.opening.check.samples[0]?.pose ?? null),
    );
    setPicked("");
    setPoints([]);
    setConfirm(false);
  }, [detail?.draft.draftId]);
  useEffect(() => {
    if (!view.diagnostic?.pose) return;
    setSample(view.diagnostic.pose as Pose);
    setLook("live");
  }, [view.diagnostic]);
  useEffect(() => {
    setPicked("");
  }, [selectedView, pose]);
  function reset(saved?: OpeningRecipe, axes?: string[]) {
    const next = initial(
      current.model,
      saved?.fabricId ?? state.selectedDrawing,
      saved?.bodyId,
    );
    const canReuse =
      saved &&
      next &&
      next.fabricId === saved.fabricId &&
      next.bodyId === saved.bodyId;
    setSettings(canReuse ? structuredClone(saved) : next);
    setPast(canReuse && saved.repair ? (axes ?? priorAxes) : []);
    setSample(null);
    setIndex(0);
    setTool("rectangle");
    setMark("cut");
    setLook("cut");
    setPoints([]);
    setConfirm(false);
    session.start();
  }
  function chooseNewPath(saved: OpeningRecipe) {
    const edited = { ...saved };
    delete edited.sampling;
    reset(edited);
  }
  function change(r: OpeningRecipe) {
    session.clearDiagnostic();
    setSettings(r);
    setPoints([]);
    if (selectedView !== "live") setLook("cut");
  }
  function selectFabric(fabricId: string, bodyId?: string) {
    const updated = initial(base, fabricId, bodyId);
    if (updated) change(updated);
    setPast([]);
    setMark("cut");
    setSample(null);
    if (updated) editor.selectDrawing(fabricId);
  }
  function protect(path: PaintPoint[]) {
    if (!settings || mark === "cut") return;
    change({ ...settings, [mark]: [...(settings[mark] ?? []), path] });
  }
  function finish() {
    if (!settings) return;
    if (mark === "cut") {
      if (points.length >= 2)
        change({ ...settings, cut: { ...settings.cut, points } });
    } else if (points.length >= 3) protect(points);
  }
  function undo() {
    if (points.length) setPoints(points.slice(0, -1));
    else if (mark !== "cut" && settings)
      change({ ...settings, [mark]: settings[mark]?.slice(0, -1) ?? [] });
  }
  function pickSample(n: number) {
    if (!record?.check.samples[n]) return;
    setFree(false);
    setIndex(n);
    setSample(null);
    editor.preview.visit(base, record.check.samples[n]!.pose);
    setLook("candidate");
  }
  async function applyEdits() {
    await editor.apply();
    if (!editor.getSnapshot().error) finishDialog();
  }
  const opts: Look[] = detail
    ? ["candidate", "base", "cut", "back", "front"]
    : ["cut", "live", "base"];
  if (stale) opts.push("current");
  const diagnostic = view.diagnostic;
  return (
    <dialog
      ref={dialog}
      className="paint-dialog opening-dialog"
      aria-label="衣口分层"
      onCancel={(e) => {
        e.preventDefault();
        if (!view.busy) finishDialog();
      }}
    >
      <div className="op-head">
        <div className="op-name">
          <svg
            width="24"
            height="24"
            viewBox="0 0 24 24"
            fill="none"
            aria-hidden="true"
          >
            <path
              d="m2 7 10-5 10 5-10 5zM2 12l10 5 10-5M2 17l10 5 10-5"
              stroke="currentColor"
              strokeWidth="1.7"
              strokeLinejoin="round"
            />
          </svg>
          <h2>衣口分层</h2>
          <small>修订 {revision}</small>
        </div>
        <div className="op-row">
          <select
            aria-label="衣口草稿"
            value={detail?.draft.draftId ?? ""}
            disabled={locked}
            onChange={(e) =>
              e.target.value ? void session.load(e.target.value) : reset()
            }
          >
            <option value="">新建分层</option>
            {drafts.map((d) => (
              <option key={d.draftId} value={d.draftId}>
                修订 {d.baseRevision} ·{" "}
                {base.drawItems?.find((o) => o.id === d.opening.frontId)
                  ?.name ?? "衣料"}{" "}
                · {d.draftId.slice(0, 6)}
              </option>
            ))}
          </select>
          <button
            onClick={() => void session.load(detail?.draft.draftId ?? "")}
            disabled={locked}
          >
            刷新草稿
          </button>
          <button
            className="op-close"
            aria-label="关闭衣口分层"
            onClick={finishDialog}
            disabled={view.busy}
          >
            ×
          </button>
        </div>
      </div>
      {view.ready && recipe && asset && surface ? (
        <div className="op-body">
          <div className="op-stage">
            <div className="op-tabs">
              {opts.map((v) => (
                <button
                  key={v}
                  aria-pressed={selectedView === v}
                  onClick={() => setLook(v)}
                >
                  {views[v]}
                </button>
              ))}
            </div>
            {["cut", "front", "back"].includes(selectedView) ? (
              <PaintCanvas
                key={surface.id}
                session={session}
                purpose="衣口"
                asset={surface}
                look={selectedView === "cut" ? "selection" : "source"}
                overlay={selectedView === "cut" ? art?.overlay : undefined}
                region={mark === "backProtection" ? "protected" : "editable"}
                tool={mark === "cut" ? "polygon" : tool}
                vertices={enabled ? points : []}
                cutLine={selectedView === "cut" ? recipe.cut.points : undefined}
                enabled={enabled}
                addPoint={(p) => setPoints([...points, p])}
                finish={finish}
                onRectangle={protect}
                undo={undo}
              />
            ) : (
              <div className="op-view">
                {selectedView === "live" ? (
                  <OpeningPreview
                    editor={editor}
                    session={session}
                    recipe={recipe}
                    pose={pose}
                    model={base}
                    onPick={setPicked}
                    backId={
                      typeof diagnostic?.backId === "string"
                        ? diagnostic.backId
                        : undefined
                    }
                  />
                ) : (
                  <SceneView
                    editor={editor}
                    backId={record?.backId ?? recipe.repair?.backId}
                    recipe={recipe}
                    pose={selectedView === "current" ? currentPose : pose}
                    model={
                      selectedView === "current"
                        ? current.model
                        : selectedView === "candidate"
                          ? detail!.result
                          : base
                    }
                    onPick={setPicked}
                  />
                )}
              </div>
            )}
            {selectedView === "cut" ? (
              <div className="op-caption">
                <span className="far">
                  <i />
                  后沿
                </span>
                <span className="near">
                  <i />
                  前沿
                </span>
                <span className="far-lock">
                  <i />
                  后沿保护
                </span>
                <span className="near-lock">
                  <i />
                  前沿保护
                </span>
              </div>
            ) : (
              <div className="op-caption">
                {picked ? "选中 " + picked : drawing?.name} ·{" "}
                {views[selectedView]} · {asset.width} × {asset.height} · RGBA
                {asset.bitDepth}
              </div>
            )}
          </div>
          <div className="op-side">
            {stale && (
              <div className="op-conflict">
                <strong>当前修订 {current.revision}</strong>
                <p>
                  {changes.length
                    ? "来源有变化 · " + changes.join("、")
                    : "两幅绘画和绑定保持不变，可保留设置重新准备。"}
                </p>
                {changes.includes("原分层轨迹参数") ? (
                  <p>
                    原分层的轨迹必须复验。请核对原参数与取值范围，恢复缺失的参数后再调整这组前后沿。
                  </p>
                ) : changes.length === 1 && changes[0] === "检查轨迹参数" ? (
                  <button
                    disabled={locked}
                    onClick={() => chooseNewPath(recipe)}
                  >
                    保留切线和保护区，重选轨迹
                  </button>
                ) : detail && !changes.length ? (
                  <button
                    disabled={locked}
                    onClick={() => void session.prepare()}
                  >
                    保留设置并重新准备
                  </button>
                ) : (
                  <button
                    disabled={locked}
                    onClick={() => reset(changes.length ? undefined : recipe)}
                  >
                    基于当前修订调整
                  </button>
                )}
                <button onClick={() => setLook("current")}>查看当前修订</button>
              </div>
            )}
            {pending && (
              <div className="op-conflict">
                <p>所选绘画有待应用的修改。请先应用编辑草稿，再核对分层。</p>
                <button disabled={locked} onClick={() => void applyEdits()}>
                  应用编辑草稿
                </button>
              </div>
            )}
            {record && detail ? (
              <>
                <section>
                  <div className="op-title">
                    <h3>分层结果</h3>
                    <small>草稿 v{detail.draft.draftVersion}</small>
                  </div>
                  <strong>{drawing?.name}</strong>
                  <p>
                    中间绘画 ·{" "}
                    {base.drawItems?.find((d) => d.id === recipe.bodyId)?.name}
                  </p>
                  <div className="op-stats">
                    <div className="far">
                      <i />
                      后沿<b>{record.backPixels}</b>
                      <small>保护 {record.protectedBack} 纹素</small>
                    </div>
                    <div className="near">
                      <i />
                      前沿<b>{record.frontPixels}</b>
                      <small>保护 {record.protectedFront} 纹素</small>
                    </div>
                  </div>
                  <button
                    disabled={locked || !!changes.length}
                    onClick={() => reset(recipe)}
                  >
                    调整并另建候选
                  </button>
                </section>
                <section>
                  <SampleList
                    key={record.candidateId}
                    record={record}
                    onPick={pickSample}
                    index={index}
                    free={free}
                    paused={selectedView !== "candidate"}
                  />
                </section>
                <section>
                  <label>
                    视觉评审
                    <select
                      value={record.visualReview}
                      disabled={locked}
                      onChange={(e) =>
                        void session.review(
                          e.target.value as OpeningRecord["visualReview"],
                        )
                      }
                    >
                      {Object.entries(reviewNames).map(([k, label]) => (
                        <option value={k} key={k}>
                          {label}
                        </option>
                      ))}
                    </select>
                  </label>
                  <p>数值检查与画面评审分别保存。</p>
                </section>
              </>
            ) : (
              <fieldset disabled={locked}>
                <section>
                  {recipe.repair ? (
                    <>
                      <h3>调整已有分层</h3>
                      <p>
                        {asset.name} · 沿用前后沿与中间绘画，重新检查原有姿态。
                      </p>
                      <button onClick={() => reset()}>改为新建分层</button>
                    </>
                  ) : (
                    <>
                      <h3>选择对象</h3>
                      <label>
                        完整衣料
                        <select
                          value={recipe.fabricId}
                          onChange={(e) =>
                            selectFabric(e.target.value, recipe.bodyId)
                          }
                        >
                          {base.drawItems?.map((d) => (
                            <option key={d.id} value={d.id}>
                              {d.name}
                            </option>
                          ))}
                        </select>
                      </label>
                      <label>
                        中间绘画
                        <select
                          value={recipe.bodyId}
                          onChange={(e) => {
                            const bodyId = e.target.value;
                            change({
                              ...recipe,
                              bodyId,
                              ...openingOrders(base, recipe.fabricId, bodyId),
                            });
                          }}
                        >
                          {base.drawItems
                            ?.filter((d) => d.id !== recipe.fabricId)
                            .map((d) => (
                              <option key={d.id} value={d.id}>
                                {d.name}
                              </option>
                            ))}
                        </select>
                      </label>
                      {pair &&
                        (pair.fabricId === recipe.fabricId ||
                          pair.backId === recipe.fabricId) && (
                          <div className="op-adjust">
                            <p>
                              所选绘画属于已应用的衣口，可从完整衣料重新切分。
                            </p>
                            <button
                              disabled={stale}
                              onClick={() =>
                                void session.adjust(pair.draftId, reset)
                              }
                            >
                              调整这组前后沿
                            </button>
                          </div>
                        )}
                    </>
                  )}
                  <div className="op-duo">
                    <Field
                      name="后沿层号"
                      value={recipe.backOrder}
                      step={1}
                      min={-2147483648}
                      max={2147483647}
                      onValue={(backOrder) => change({ ...recipe, backOrder })}
                    />
                    <Field
                      name="前沿层号"
                      value={recipe.frontOrder}
                      step={1}
                      min={-2147483648}
                      max={2147483647}
                      onValue={(frontOrder) =>
                        change({ ...recipe, frontOrder })
                      }
                    />
                  </div>
                </section>
                <section>
                  <CutTools
                    {...{
                      asset,
                      recipe,
                      mark,
                      tool,
                      change,
                      points,
                      finish,
                      protect,
                      undo,
                    }}
                    setMark={(m) => {
                      setMark(m);
                      setLook("cut");
                      setPoints([]);
                    }}
                    setTool={(t) => {
                      setTool(t);
                      setPoints([]);
                      setLook("cut");
                    }}
                    add={(p) => setPoints([...points, p])}
                  />
                </section>
              </fieldset>
            )}
            <section>
              <h3>预览姿态</h3>
              {selectedView === "current" ? (
                <TrialPanel
                  editor={editor}
                  model={current.model}
                  onChange={() => {
                    setSample(null);
                    setFree(true);
                  }}
                />
              ) : (
                <>
                  {sample && base.parameters.length ? (
                    <div className="op-row">
                      <small>正在查看检查样本</small>
                      <button
                        onClick={() => {
                          editor.preview.visit(base, sample);
                          setSample(null);
                        }}
                      >
                        沿用检查姿态
                      </button>
                      <button
                        onClick={() => {
                          setSample(null);
                          setFree(true);
                        }}
                      >
                        返回自由试姿
                      </button>
                    </div>
                  ) : (
                    <TrialBar
                      editor={editor}
                      model={base}
                      resetLabel="复位姿态"
                      onChange={() => {
                        setSample(null);
                        setFree(true);
                      }}
                    />
                  )}
                  <PoseTools
                    model={base}
                    pose={pose}
                    recipe={recipe}
                    onPose={(p, changedAxis) => {
                      setFree(true);
                      setSample(null);
                      if (changedAxis && !sample)
                        editor.preview.adjust(base, {
                          [changedAxis]: p[changedAxis]!,
                        });
                      else if (Object.keys(p).length)
                        editor.preview.visit(base, p);
                      else editor.preview.reset();
                      setLook(detail ? "candidate" : "live");
                    }}
                    {...(!detail ? { change } : {})}
                  />
                </>
              )}
            </section>
          </div>
        </div>
      ) : (
        <div className="op-empty">
          {view.ready ? (
            <div>
              <p>请先导入并应用至少两幅绘画，分别作为完整衣料和中间绘画。</p>
              {state.drawItems.length >= 2 && editor.changes().length > 0 && (
                <button disabled={locked} onClick={() => void applyEdits()}>
                  应用编辑草稿
                </button>
              )}
              {(stale || (current.model.drawItems?.length ?? 0) >= 2) && (
                <button disabled={locked} onClick={() => reset()}>
                  基于当前修订调整
                </button>
              )}
            </div>
          ) : (
            "正在读取衣口草稿…"
          )}
        </div>
      )}
      {(view.error || art?.error) && (
        <div className="op-error" role="alert">
          <strong>{art?.error || view.error}</strong>
          {diagnostic?.pose && (
            <span>
              {Object.entries(diagnostic.pose as Pose)
                .map(
                  ([k, v]) =>
                    (base.parameters.find((p) => p.id === k)?.name ?? k) +
                    " " +
                    Number(v.toFixed(5)),
                )
                .join(" · ")}
            </span>
          )}
          {typeof diagnostic?.parameter === "string" &&
            diagnostic.parameter && <span>参数 {diagnostic.parameter}</span>}
          {typeof diagnostic?.requiredAtLeast === "number" && (
            <span>至少需要 {diagnostic.requiredAtLeast} 个样本</span>
          )}
          {typeof diagnostic?.texelX === "number" &&
            typeof diagnostic?.texelY === "number" && (
              <span>
                源纹素 X {diagnostic.texelX} · Y {diagnostic.texelY}
              </span>
            )}
          {Array.isArray(diagnostic?.orders) && (
            <span>后沿 / 中间 / 前沿 {diagnostic.orders.join(" / ")}</span>
          )}
          {typeof diagnostic?.at === "number" && (
            <span>
              {diagnostic.replay ? "原姿态" : "轨迹位置"} {diagnostic.at}
            </span>
          )}
          {Array.isArray(diagnostic?.uncoveredRange) && (
            <span>
              未完成检查的范围 {diagnostic.uncoveredRange.join(" 至 ")}
            </span>
          )}
          {Array.isArray(diagnostic?.uncovered) &&
            diagnostic.uncovered.length > 0 && (
              <details>
                <summary>未检查 {diagnostic.uncovered.length} 处</summary>
                <span>{diagnostic.uncovered.join("、")}</span>
              </details>
            )}
          {view.retry && (
            <button onClick={() => void session.retry()} disabled={view.busy}>
              核对上次操作
            </button>
          )}
        </div>
      )}
      <div className="op-footer">
        <span role="status">
          {view.busy
            ? "处理中…"
            : detail
              ? "候选已保存，应用后可整组撤销"
              : "准备分层会新建独立草稿"}
        </span>
        {detail ? (
          <div className="op-row">
            {confirmDiscard ? (
              <>
                <button
                  disabled={locked}
                  onClick={() => void session.discard()}
                >
                  确认丢弃
                </button>
                <button onClick={() => setConfirm(false)}>取消</button>
              </>
            ) : (
              <button disabled={locked} onClick={() => setConfirm(true)}>
                丢弃候选
              </button>
            )}
            <button disabled={locked} onClick={finishDialog}>
              稍后继续
            </button>
            <button
              className="primary"
              disabled={locked || stale || pending}
              onClick={() => void session.apply()}
            >
              应用分层候选
            </button>
          </div>
        ) : (
          <button
            className="primary"
            disabled={
              !view.ready ||
              !recipe ||
              !asset ||
              locked ||
              pending ||
              stale ||
              !!points.length ||
              !!art?.error
            }
            onClick={() => {
              if (
                !recipe ||
                dialog.current
                  ?.querySelector<HTMLInputElement>("input:invalid")
                  ?.reportValidity() === false
              )
                return;
              void session.prepare(recipe);
            }}
          >
            检查并准备分层
          </button>
        )}
      </div>
    </dialog>
  );
}
