import {
  lazy,
  Suspense,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from "react";
import { createRoot } from "react-dom/client";
import {
  RiloomError,
  type CommandRequest,
  type Receipt,
  type ProjectModel,
} from "@riloom/contracts";
import { Editor } from "./editor.js";
import { Viewport } from "./viewport.js";
import { TrialPanel, useTrial } from "./trial-panel.js";
import { LinkedParts, ControlTree } from "./linked-parts.js";
import { DrawingPanel, DrawingProperties } from "./drawing-panel.js";
import { BackupPanel } from "./backup-panel.js";
import { PaintButton, PaintDialog } from "./paint-panel.js";
import type { PaintSession } from "./paint-session.js";
import type { CandidateSession } from "./candidate-session.js";
import type { RecipeSession } from "./recipe-session.js";
import "./style.css";
import "./preview.css";

const LayersPanel = lazy(() => import("./layers-panel.js"));
const RecipePanel = lazy(() => import("./recipe-panel.js"));
const CandidatePanel = lazy(() => import("./candidate-panel.js"));
const OpeningPanel = lazy(() => import("./opening-panel.js"));
const GeometryPanel = lazy(() => import("./geometry-panel.js"));
function ModelScene({
  editor,
  model,
  selected,
}: {
  editor: Editor;
  model: ProjectModel;
  selected: string | null;
}) {
  const { pose, trial, issues } = useTrial(editor, model);
  const [host, setHost] = useState<HTMLDivElement | null>(null);
  const target = editor.preview.target();
  const group =
    target?.kind === "group"
      ? model.groups?.find((g) => g.id === target.id)
      : null;
  const control =
    target?.kind === "control"
      ? model.controllers?.find((c) => c.id === target.id)
      : undefined;
  const drawing = model.drawItems?.find((d) => d.id === selected);
  return (
    <>
      <div className="scene-dock">
        <div className="scene-location">
          <span>
            {group?.name ?? control?.name ?? drawing?.name ?? "全画布"}
          </span>
          {trial.enabled && (
            <strong>
              {issues.length ? "试姿 · 部分参数未同步" : "联动试姿"}
            </strong>
          )}
        </div>
        <div ref={setHost} />
      </div>
      <div className="model-stage">
        <Viewport
          editor={editor}
          model={model}
          selected={group?.id ?? selected}
          controlId={control?.id}
          pose={pose}
          controlsHost={host}
          inspection
        />
      </div>
    </>
  );
}
function Workbench({ editor }: { editor: Editor }) {
  const state = useSyncExternalStore(editor.subscribe, editor.getSnapshot);
  const [layers, setLayers] = useState(false);
  const [narrow, setNarrow] = useState(() => window.innerWidth <= 780);
  useEffect(() => {
    const change = () => setNarrow(window.innerWidth <= 780);
    window.addEventListener("resize", change);
    return () => window.removeEventListener("resize", change);
  }, []);
  const [geometry, setGeometry] = useState(false);
  const [recipe, setRecipe] = useState<RecipeSession | null>(null);
  const [opening, setOpening] = useState<boolean | string>(false);
  const [paintReview, setPaintReview] = useState<{
    session: PaintSession;
    draftId: string;
  } | null>(null);
  const [comparison, setComparison] = useState<{
    session: CandidateSession;
    local: boolean;
  } | null>(null);
  const [count, setCount] = useState(0);
  const compare = (local = false) =>
    setComparison({ session: editor.candidateSession(), local });
  const inStudio = !layers && !geometry && !opening && !comparison && !recipe;
  const canPreview =
    inStudio &&
    !!(
      state.drawItems.length ||
      state.controllers.length ||
      editor.preview.trial().axes.length
    );
  const [showBackups, setShowBackups] = useState(false);
  const [creating, setCreating] = useState(false),
    [name, setName] = useState("新工程"),
    [directory, setDirectory] = useState("新工程.riloom");
  // Candidate notifications and save indicators must not trigger another
  // texture upload or clear a viewport error for an unchanged drawing.
  const model = useMemo(
    () => editor.originalModel && editor.viewModel(),
    [
      editor,
      editor.originalModel,
      state.formatVersion,
      state.parameters,
      state.assets,
      state.drawItems,
      state.groups,
      state.meshes,
      state.controllers,
    ],
  );
  const parameter = state.parameters.find((item) => item.id === state.selected);
  const changes = editor.changes(),
    busy =
      state.loading ||
      state.applying ||
      state.rechecking ||
      state.recovering ||
      editor.importPending;
  useEffect(() => {
    void editor.initialize().catch((error) => editor.showError(error));
    const focus = () => {
      void editor.refreshCurrent();
    };
    const unload = (event: BeforeUnloadEvent) => {
      const current = editor.getSnapshot();
      if (
        current.generation > current.savedGeneration ||
        editor.canSaveCopy ||
        editor.importPending ||
        current.applying ||
        current.recovering
      ) {
        event.preventDefault();
        event.returnValue = "";
      }
    };
    const keys = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") {
        event.preventDefault();
        void editor.save();
      }
    };
    window.addEventListener("focus", focus);
    window.addEventListener("beforeunload", unload);
    window.addEventListener("keydown", keys);
    return () => {
      window.removeEventListener("focus", focus);
      window.removeEventListener("beforeunload", unload);
      window.removeEventListener("keydown", keys);
      editor.dispose();
    };
  }, [editor]);
  useEffect(() => {
    if (!state.project) return;
    const projectId = state.project.model.projectId;
    let closed = false,
      sequence = 0;
    const refreshCount = () => {
      const current = ++sequence;
      void editor
        .candidateCount(projectId)
        .then((n) => {
          if (!closed && current === sequence) setCount(n);
        })
        .catch(() => {
          if (!closed && current === sequence) setCount(0);
        });
    };
    setCount(0);
    refreshCount();
    const source = new EventSource(
      "/api/v1/events?projectId=" +
        encodeURIComponent(state.project.model.projectId) +
        "&after=" +
        state.project.eventCursor,
    );
    let update: ReturnType<typeof setTimeout> | undefined;
    source.onmessage = () => {
      if (update !== undefined) return;
      update = setTimeout(() => {
        update = undefined;
        void editor.refreshCurrent();
        refreshCount();
      }, 40);
    };
    return () => {
      clearTimeout(update);
      closed = true;
      source.close();
    };
  }, [
    editor,
    state.project?.model.projectId,
    state.project?.storageGeneration,
  ]);
  const status = state.applying
    ? "正在应用"
    : state.saving
      ? "正在保存草稿"
      : state.generation > state.savedGeneration
        ? "有未保存的修改"
        : changes.length
          ? "草稿已保存，待应用"
          : "工程已保存";
  return (
    <div className="studio">
      <header>
        <div className="brand">
          R
          <span>
            Riloom <small>Studio</small>
          </span>
        </div>
        <span className="project-name">
          {state.project?.model.name ?? "选择工作区工程"}
        </span>
        <span className="save-state" role="status">
          {state.project ? status : "开始新的制作"}
        </span>
        <div className="header-actions">
          {state.project && state.recoverableDrafts.length > 0 && (
            <select
              aria-label="恢复已保存的草稿"
              value=""
              disabled={busy || state.saving}
              onChange={(event) => {
                const id = event.currentTarget.value;
                if (id) void editor.open(state.project!.model.projectId, id);
              }}
            >
              <option value="">恢复已保存的草稿</option>
              {state.recoverableDrafts.map((draft) => (
                <option key={draft.draftId} value={draft.draftId}>
                  修订 {draft.baseRevision} · {draft.changes} 项修改 ·{" "}
                  {draft.draftId}
                </option>
              ))}
            </select>
          )}
          {state.project && (
            <button
              className="comparison-trigger"
              aria-label="候选对比"
              disabled={busy}
              onClick={() => compare()}
            >
              候选对比{count > 0 && <span>{count}</span>}
            </button>
          )}
          <button
            onClick={() => {
              setShowBackups(true);
              void editor
                .refreshBackups()
                .catch((error) => editor.showError(error));
            }}
            disabled={busy}
          >
            备份与恢复
          </button>
          <button
            onClick={() => void editor.navigate("undo")}
            disabled={busy || !!changes.length || !state.project?.undoGroupId}
          >
            撤销
          </button>
          <button
            onClick={() => void editor.navigate("redo")}
            disabled={busy || !!changes.length || !state.project?.redoGroupId}
          >
            重做
          </button>
          <button
            onClick={() => void editor.save()}
            disabled={
              busy || state.saving || state.generation === state.savedGeneration
            }
          >
            保存草稿
          </button>
          <button
            className="primary"
            onClick={() => void editor.apply()}
            disabled={
              state.loading ||
              editor.importPending ||
              state.applying ||
              (!changes.length && !state.rechecking)
            }
          >
            {state.rechecking ? "核对应用结果" : "应用草稿"}
          </button>
        </div>
      </header>
      {recipe && state.project && (
        <Suspense
          fallback={
            <span className="panel-loading" role="status">
              加载工位配方…
            </span>
          }
        >
          <RecipePanel
            session={recipe}
            editor={editor}
            project={state.project}
            close={() => setRecipe(null)}
            compare={(id) => {
              setRecipe(null);
              setComparison({
                session: editor.candidateSession(id),
                local: false,
              });
            }}
            edit={() => {
              setRecipe(null);
              setGeometry(true);
            }}
          />
        </Suspense>
      )}
      {comparison && state.project && (
        <Suspense
          fallback={
            <span className="panel-loading" role="status">
              加载候选对比…
            </span>
          }
        >
          <CandidatePanel
            editor={editor}
            state={state}
            session={comparison.session}
            local={comparison.local}
            close={() => setComparison(null)}
            special={(source) => {
              setComparison(null);
              if (source.kind === "opening") setOpening(source.draftId);
              if (source.kind === "paint")
                setPaintReview({
                  session: editor.paintSession(),
                  draftId: source.draftId,
                });
            }}
          />
        </Suspense>
      )}
      {paintReview && state.project && (
        <PaintDialog
          editor={editor}
          state={state}
          session={paintReview.session}
          draftId={paintReview.draftId}
          close={() => setPaintReview(null)}
        />
      )}
      {opening && state.project && (
        <Suspense
          fallback={
            <span className="panel-loading" role="status">
              加载衣口分层…
            </span>
          }
        >
          <OpeningPanel
            key={
              state.project.model.projectId +
              ":" +
              state.project.storageGeneration
            }
            editor={editor}
            state={state}
            {...(typeof opening === "string" ? { draftId: opening } : {})}
            close={() => setOpening(false)}
          />
        </Suspense>
      )}
      {layers && model && state.project && (
        <Suspense
          fallback={
            <span className="panel-loading" role="status">
              加载分组与遮罩…
            </span>
          }
        >
          <LayersPanel
            key={model.projectId + ":" + state.project.storageGeneration}
            {...{ editor, state, model, status, busy }}
            close={() => setLayers(false)}
            compare={() => {
              setLayers(false);
              compare(true);
            }}
          />
        </Suspense>
      )}
      {geometry && state.project && (
        <Suspense
          fallback={
            <span className="panel-loading" role="status">
              加载几何编辑器…
            </span>
          }
        >
          <GeometryPanel
            key={state.project.model.projectId}
            {...{ editor, state, busy, status }}
            close={() => setGeometry(false)}
          />
        </Suspense>
      )}
      {showBackups && (
        <BackupPanel editor={editor} onClose={() => setShowBackups(false)} />
      )}
      <aside className="projects">
        <div className="panel-heading">
          <h2>工程</h2>
          <button
            aria-label="新建工程"
            onClick={() => setCreating(true)}
            disabled={busy}
          >
            ＋
          </button>
        </div>
        {creating && (
          <form
            className="create-form"
            onSubmit={(event) => {
              event.preventDefault();
              void editor.create(name, directory).then(() => {
                if (!editor.getSnapshot().error) setCreating(false);
              });
            }}
          >
            <label>
              工程名称
              <input
                value={name}
                onChange={(event) => setName(event.target.value)}
                required
                maxLength={120}
                disabled={busy}
              />
            </label>
            <label>
              工程目录
              <input
                value={directory}
                onChange={(event) => setDirectory(event.target.value)}
                required
                disabled={busy}
              />
            </label>
            <div>
              <button className="primary" type="submit" disabled={busy}>
                创建工程
              </button>
              <button type="button" onClick={() => setCreating(false)}>
                取消
              </button>
            </div>
          </form>
        )}
        <nav aria-label="工程列表">
          {state.projects.map((project) => (
            <button
              key={project.projectId}
              className={
                project.projectId === state.project?.model.projectId
                  ? "selected"
                  : ""
              }
              onClick={() => void editor.open(project.projectId)}
              disabled={busy}
            >
              {project.name}
              <span>工程</span>
            </button>
          ))}
        </nav>
        <DrawingPanel editor={editor} state={state} busy={busy} />
        {model && <ControlTree editor={editor} model={model} />}
        <div className="panel-heading parameter-heading">
          <h2>参数</h2>
          <button
            aria-label="添加参数"
            disabled={!state.project || busy}
            onClick={() => editor.addParameter()}
          >
            ＋
          </button>
        </div>
        <nav aria-label="参数列表">
          {state.parameters.map((item) => (
            <button
              key={item.id}
              className={item.id === state.selected ? "selected" : ""}
              onClick={() => editor.select(item.id)}
            >
              {item.name}
              <span>{item.value}</span>
            </button>
          ))}
        </nav>
      </aside>
      <main
        onFocusCapture={(event) => {
          const field = event.target;
          if (
            !narrow ||
            !(field instanceof HTMLInputElement) ||
            !field.closest(".trial-panel") ||
            field.matches(":active")
          )
            return;
          // A browser may centre a newly focused slider by scrolling the
          // artwork off screen. Reveal as much of both as the window allows.
          const canvas = event.currentTarget.querySelector(".canvas");
          if (!canvas) return;
          const { top } = canvas.getBoundingClientRect();
          const room =
            window.innerHeight - field.getBoundingClientRect().bottom - 12;
          if (top < 0 && room > 0)
            window.scrollBy({
              top: -Math.min(-top, room),
              behavior: "instant",
            });
        }}
      >
        {(state.error || (editor.hasNewRevision && !!changes.length)) &&
          !showBackups && (
            <div className="error" role="alert">
              <span>
                {state.error ?? "草稿基于旧修订，应用前请与当前工程比较。"}
              </span>
              {editor.canSaveCopy && (
                <button
                  onClick={() => void editor.saveCopy()}
                  disabled={busy || state.saving}
                >
                  另存本地编辑
                </button>
              )}
              {state.project && !!changes.length && !editor.canSaveCopy && (
                <button onClick={() => compare(true)} disabled={busy}>
                  比较当前草稿
                </button>
              )}
              {state.project && (
                <button onClick={() => void editor.rebase()} disabled={busy}>
                  保留编辑并重新准备
                </button>
              )}
            </div>
          )}
        <div className="canvas-toolbar">
          <span>{state.project ? "模型制作" : "工作区"}</span>
          {state.project && (
            <button
              className="geometry-trigger"
              disabled={busy}
              onClick={() => setLayers(true)}
            >
              分组与遮罩
            </button>
          )}
          {state.project && (
            <button
              className="recipe-trigger"
              disabled={busy}
              onClick={() => setRecipe(editor.recipeSession())}
            >
              工位配方
            </button>
          )}
          {state.project && (
            <button
              className="geometry-trigger"
              disabled={busy}
              onClick={() => setGeometry(true)}
            >
              网格与控制
            </button>
          )}
          {state.project && (
            <button
              className="geometry-trigger"
              disabled={busy}
              onClick={() => setOpening(true)}
            >
              衣口分层
            </button>
          )}
          {state.project && (
            <PaintButton
              key={
                state.project.model.projectId +
                ":" +
                state.project.storageGeneration
              }
              editor={editor}
              state={state}
              busy={busy}
            />
          )}
          <span>
            {state.project
              ? state.project.model.canvas.width +
                " × " +
                state.project.model.canvas.height
              : "Riloom"}
          </span>
        </div>
        <section className="canvas" aria-label="工程工作区">
          {state.project &&
          model &&
          (state.assets.length || state.groups.length) ? (
            inStudio && (
              <ModelScene
                key={model.projectId + ":" + state.project.storageGeneration}
                model={model}
                selected={state.selectedDrawing}
                editor={editor}
              />
            )
          ) : state.project ? (
            <div className="parameter-card">
              <span className="eyebrow">PARAMETER</span>
              <h1>{parameter?.name ?? state.project.model.name}</h1>
              <p>
                {parameter
                  ? "调整此处的参数值会写入草稿。"
                  : "添加参数，开始编辑工程。"}
              </p>
              {parameter && (
                <>
                  <output>
                    {Number.isFinite(parameter.value) ? parameter.value : "—"}
                  </output>
                  <input
                    aria-label="参数值"
                    type="range"
                    min={parameter.min}
                    max={parameter.max}
                    step="any"
                    value={
                      Number.isFinite(parameter.value) ? parameter.value : 0
                    }
                    disabled={busy}
                    onChange={(event) =>
                      editor.updateParameter(parameter.id, {
                        value: Number(event.target.value),
                      })
                    }
                  />
                  <div className="range-labels">
                    <span>{parameter.min}</span>
                    <span>{parameter.max}</span>
                  </div>
                </>
              )}
            </div>
          ) : (
            <div className="welcome">
              <span className="eyebrow">YOUR NEXT CHARACTER</span>
              <h1>从一个工程开始</h1>
              <p>创建工程，组织参数，让每一次修改都可保存、可撤销。</p>
              <button className="primary" onClick={() => setCreating(true)}>
                新建工程
              </button>
            </div>
          )}
        </section>
        {model && canPreview && narrow && (
          <TrialPanel key={model.projectId} editor={editor} model={model} />
        )}
        <footer>
          <span>
            {state.drawItems.length} 个图层 · {state.parameters.length} 个参数
          </span>
          <details>
            <summary>
              查看更改{changes.length ? " · " + changes.length : ""}
            </summary>
            {state.project && (
              <button disabled={busy} onClick={() => compare(true)}>
                查看三方差异
              </button>
            )}
            <ul>
              {changes.map((change, index) => (
                <li key={index}>
                  {change.type === "addParameter"
                    ? "新增 " + change.after.name
                    : change.type === "removeParameter"
                      ? "删除 " + change.before.name
                      : change.type === "setFormat"
                        ? "更新工程格式"
                        : change.type === "replaceMesh"
                          ? (change.after
                              ? change.before
                                ? "修改"
                                : "新增"
                              : "移除") +
                            "网格 · " +
                            (change.after?.vertices.length ??
                              change.before?.vertices.length) +
                            " 个顶点"
                          : change.type === "replaceController"
                            ? (change.after
                                ? change.before
                                  ? "修改"
                                  : "新增"
                                : "移除") +
                              "控制 · " +
                              (change.after ?? change.before)?.name
                            : "修改 " +
                              ("after" in change
                                ? change.after.name
                                : change.before.name)}
                </li>
              ))}
            </ul>
          </details>
        </footer>
      </main>
      <aside className="properties">
        {model && canPreview && !narrow && (
          <TrialPanel key={model.projectId} editor={editor} model={model} />
        )}
        {model && inStudio && (
          <LinkedParts
            editor={editor}
            state={state}
            model={model}
            geometry={() => setGeometry(true)}
            layers={() => setLayers(true)}
          />
        )}
        {state.selectedDrawing ? (
          <DrawingProperties editor={editor} state={state} busy={busy} />
        ) : (
          <>
            <div className="panel-heading">
              <h2>参数属性</h2>
            </div>
            {parameter ? (
              <fieldset disabled={busy}>
                <label>
                  名称
                  <input
                    value={parameter.name}
                    maxLength={120}
                    onChange={(event) =>
                      editor.updateParameter(parameter.id, {
                        name: event.target.value,
                      })
                    }
                  />
                </label>
                <label>
                  单位
                  <input
                    value={parameter.unit}
                    maxLength={32}
                    onChange={(event) =>
                      editor.updateParameter(parameter.id, {
                        unit: event.target.value,
                      })
                    }
                  />
                </label>
                {(
                  [
                    ["min", "最小值"],
                    ["default", "默认值"],
                    ["max", "最大值"],
                    ["value", "当前值"],
                  ] as const
                ).map(([key, label]) => (
                  <label key={key}>
                    {label}
                    {key === "value" && (
                      <small className="value-hint"> · 写入草稿</small>
                    )}
                    <input
                      type="number"
                      aria-label={label}
                      step="any"
                      value={
                        Number.isFinite(parameter[key]) ? parameter[key] : ""
                      }
                      onChange={(event) =>
                        editor.updateParameter(parameter.id, {
                          [key]:
                            event.target.value === ""
                              ? NaN
                              : Number(event.target.value),
                        })
                      }
                    />
                  </label>
                ))}
                <button
                  className="danger"
                  onClick={() => editor.removeParameter(parameter.id)}
                >
                  删除参数
                </button>
              </fieldset>
            ) : (
              <p className="hint">选择图层或参数以编辑属性。</p>
            )}
          </>
        )}
      </aside>
    </div>
  );
}
async function start() {
  const token = window.location.hash.slice(1);
  history.replaceState(null, "", location.pathname + location.search);
  const sessionResponse = token
    ? await fetch("/api/v1/session", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token }),
      })
    : await fetch("/api/v1/session");
  if (!sessionResponse.ok) throw new Error("请重新打开工作区的启动链接。");
  const session = (await sessionResponse.json()) as {
    workspaceId: string;
    csrf: string;
  };
  const execute = async (request: CommandRequest): Promise<Receipt> => {
    let response: Response;
    try {
      response = await fetch("/api/v1/commands", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Riloom-CSRF": session.csrf,
        },
        body: JSON.stringify(request),
      });
    } catch {
      throw new RiloomError(
        "EFFECT_UNRESOLVED",
        "连接中断，请重试保存以核对原请求。",
      );
    }
    const result = await response.json();
    if (!response.ok)
      throw new RiloomError(
        result.error.code,
        result.error.message,
        result.error.details,
      );
    return result as Receipt;
  };
  createRoot(document.getElementById("root")!).render(
    <Workbench
      editor={new Editor(execute, session.workspaceId, sessionStorage)}
    />,
  );
}
void start().catch((error) => {
  createRoot(document.getElementById("root")!).render(
    <div className="startup-error">
      <h1>Riloom Studio</h1>
      <p>{error instanceof Error ? error.message : "工作区连接失败"}</p>
    </div>,
  );
});
