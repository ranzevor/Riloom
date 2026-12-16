import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { orderSteps } from "@riloom/plugin-api";
import { type ProjectState, type StationRecipe } from "@riloom/contracts";
import type { Editor } from "./editor.js";
import { PartFields, Steps } from "./recipe-fields.js";
import {
  EditStage,
  BatchStage,
  BatchReport,
  jobStatus,
} from "./recipe-stage.js";
import { type RecipeSession, pendingBatch } from "./recipe-session.js";
import "./recipe.css";

type Pane = "parts" | "canvas" | "steps";
export default function RecipePanel({
  editor,
  project,
  session,
  close,
  compare,
  edit,
}: {
  editor: Editor;
  project: ProjectState;
  session: RecipeSession;
  close: () => void;
  compare: (id: string) => void;
  edit: () => void;
}) {
  const view = useSyncExternalStore(session.subscribe, session.getSnapshot);
  const {
    selected: job,
    comparison,
    definition,
    dirty,
    bindings,
    busy,
    retry,
    message,
    error,
    page,
  } = view;
  const dialog = useRef<HTMLDialogElement>(null);
  const [partId, select] = useState("");
  const [tool, chooseTool] = useState<"pick" | "pivot" | "outline">("pick");
  const [pane, setPane] = useState<Pane>("parts");
  const [advanced, setAdvanced] = useState<string | null>(null);
  const [parseError, setParseError] = useState("");
  const editing = page === "edit",
    locked = !!busy || retry;
  const part =
    definition.parts.find((p) => p.id === partId) ?? definition.parts[0];
  const active = !!job && pendingBatch(job);
  const result = job?.result;
  const target = result && "candidateId" in result ? result : undefined;
  const current =
    !!comparison &&
    comparison.source.draftStatus === "editing" &&
    comparison.source.draftVersion === comparison.source.currentDraftVersion;
  const pick = (id: string) => {
    select(id);
    chooseTool("pick");
  };
  const changePane = (next: Pane) => {
    setPane(next);
    if (next !== "canvas") chooseTool("pick");
  };
  const leave = () =>
    !(dirty || advanced !== null) ||
    window.confirm("离开后将放弃尚未保存的配方修改，继续吗？");
  const dismiss = () => {
    if (!busy && !retry && leave()) close();
  };
  useEffect(() => {
    const modal = dialog.current!;
    modal.showModal();
    void session.refresh(true);
    return () => {
      session.dispose();
      modal.close();
    };
  }, [session]);
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => void session.poll(), 450);
    return () => clearInterval(timer);
  }, [active, session]);
  useEffect(() => {
    if (!dirty && !locked && advanced === null) return;
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty, locked, advanced]);
  useEffect(() => {
    if (view.badPart) {
      pick(view.badPart);
      setPane("parts");
    } else if (view.badStep) setPane("steps");
  }, [view.badPart, view.badStep]);
  useEffect(() => {
    if (!editing) setPane("canvas");
  }, [editing]);
  useEffect(() => {
    if (!dirty) {
      pick("");
      setPane("parts");
    }
  }, [definition.id]);
  const canRun = !dirty && view.version > 0;
  function applyJson() {
    try {
      const value: unknown = JSON.parse(advanced!);
      if (!value || typeof value !== "object" || Array.isArray(value))
        throw new Error("请输入配方对象");
      const next = { ...value, id: definition.id } as StationRecipe;
      orderSteps(next);
      const links =
        next.source?.projectId === project.model.projectId
          ? next.source.bindings
          : bindings.filter((b) => next.parts.some((p) => p.id === b.partId));
      session.change(next, links);
      setAdvanced(null);
      setParseError("");
      pick("");
    } catch (e) {
      setParseError(
        e instanceof SyntaxError
          ? "请检查 JSON 语法"
          : e instanceof Error
            ? e.message
            : "配方无法读取",
      );
    }
  }
  const latest = view.library.find((entry) => entry.recipeId === definition.id);
  const saveStatus = view.version
    ? "版本 " + view.version + (dirty ? " · 未保存" : "")
    : "新配方";
  const model = project.model;
  return (
    <dialog
      ref={dialog}
      aria-labelledby="recipe-heading"
      className="recipe-dialog"
      onCancel={(e) => {
        e.preventDefault();
        if (advanced !== null) setAdvanced(null);
        else dismiss();
      }}
      onKeyDown={(e) => {
        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
          e.preventDefault();
          if (editing && !locked && advanced === null) void session.save();
        }
      }}
    >
      <div className="recipe-shell">
        <div className="recipe-head">
          <h2 id="recipe-heading">工位配方</h2>
          <span className="recipe-project">
            {model.name} · 修订 {project.revision}
          </span>
          <div className="recipe-mode">
            <button
              aria-pressed={editing}
              disabled={locked || advanced !== null}
              onClick={() => session.page("edit")}
            >
              编辑配方
            </button>
            <button
              aria-pressed={!editing}
              disabled={locked || advanced !== null}
              onClick={() => {
                session.page("results");
                void session.refresh();
              }}
            >
              制作批次 {view.batches.length || ""}
            </button>
          </div>
          <button disabled={locked} aria-label="关闭工位配方" onClick={dismiss}>
            关闭
          </button>
        </div>
        {editing && advanced === null && (
          <div className="recipe-library">
            <select
              aria-label="个人配方"
              disabled={locked}
              value={view.version ? definition.id : ""}
              onChange={(e) => {
                const id = e.target.value;
                if (!leave()) return;
                if (id) void session.load(id);
                else session.fresh();
              }}
            >
              <option value="">＋ 新配方</option>
              {view.library.map((entry) => (
                <option value={entry.recipeId} key={entry.recipeId}>
                  {entry.name} · v{entry.recordVersion} ·{" "}
                  {entry.recipeId.slice(0, 8)}
                </option>
              ))}
            </select>
            <button
              disabled={locked}
              onClick={() => {
                if (leave()) session.fresh();
              }}
            >
              新建
            </button>
            <input
              value={definition.name}
              aria-label="配方名称"
              maxLength={120}
              disabled={locked}
              onChange={(e) =>
                session.change({ ...definition, name: e.target.value })
              }
            />
            <small>{saveStatus}</small>
            {latest && latest.recordVersion > view.version && (
              <button
                disabled={locked}
                onClick={() => {
                  if (leave()) void session.load(definition.id);
                }}
              >
                载入版本 {latest.recordVersion}
              </button>
            )}
            <button disabled={locked} onClick={() => void session.save()}>
              保存配方
            </button>
            <button disabled={locked} onClick={() => void session.save(true)}>
              另存副本
            </button>
            <details className="recipe-menu">
              <summary>更多</summary>
              <div>
                <button
                  disabled={locked}
                  onClick={(e) => {
                    e.currentTarget.closest("details")!.open = false;
                    const next = { ...definition };
                    delete next.source;
                    if (bindings.length)
                      next.source = { projectId: model.projectId, bindings };
                    setAdvanced(JSON.stringify(next, null, 2));
                    setParseError("");
                  }}
                >
                  结构化编辑
                </button>
                <button
                  disabled={locked}
                  onClick={() => void session.refresh()}
                >
                  刷新列表
                </button>
                <button
                  disabled={locked || !view.version}
                  onClick={() => {
                    if (
                      window.confirm(
                        "从个人配方移除“" +
                          definition.name +
                          "”？已有批次与候选将保留。",
                      )
                    )
                      void session.remove();
                  }}
                >
                  删除配方
                </button>
              </div>
            </details>
          </div>
        )}
        {(error ||
          retry ||
          (view.selected?.error && !editing) ||
          (editor.changes().length > 0 && editing)) && (
          <div className="recipe-alert" role={error ? "alert" : "status"}>
            {error ||
              (editing
                ? "工作区有独立草稿，批次仅读取已应用的工程。"
                : job?.error?.message)}
            {retry && (
              <button disabled={!!busy} onClick={() => void session.retry()}>
                核对上次操作
              </button>
            )}
            {error && !locked && (
              <button onClick={() => void session.refresh()}>重新读取</button>
            )}
            {error && !locked && dirty && view.version > 0 && (
              <button onClick={() => void session.save(true)}>
                保留为副本
              </button>
            )}
          </div>
        )}
        {advanced === null && (
          <div className="recipe-switch">
            {(["parts", "canvas", "steps"] as const).map((value, i) => (
              <button
                key={value}
                aria-pressed={pane === value}
                onClick={() => changePane(value)}
              >
                {
                  (editing
                    ? ["部件", "画面", "步骤"]
                    : ["批次", "画面", "结果"])[i]
                }
              </button>
            ))}
          </div>
        )}
        {advanced !== null ? (
          <div className="recipe-json">
            <p>
              编辑配方内容与步骤依赖。保留当前配方标识，可用“另存副本”建立独立版本。
            </p>
            <textarea
              value={advanced}
              aria-label="配方 JSON"
              spellCheck={false}
              onChange={(e) => setAdvanced(e.target.value)}
            />
            {parseError && <p role="alert">{parseError}</p>}
          </div>
        ) : editing ? (
          <fieldset className="recipe-body" data-pane={pane} disabled={locked}>
            <PartFields
              {...{ view, session, model }}
              active={part?.id}
              select={pick}
              draw={() => {
                setPane("canvas");
                chooseTool("outline");
              }}
            />
            <EditStage
              {...{ editor, model, view, session, part, tool, chooseTool }}
              select={pick}
            />
            <Steps {...{ view, session, part, model }} />
          </fieldset>
        ) : (
          <div className="recipe-body" data-pane={pane}>
            <div className="recipe-rail recipe-parts">
              <div className="recipe-row">
                <h3>工程批次</h3>
                <button
                  disabled={locked}
                  onClick={() => void session.refresh()}
                >
                  刷新
                </button>
              </div>
              {!view.batches.length && (
                <p>还没有制作批次。保存一份配方，绑定绘画后运行。</p>
              )}
              <div className="recipe-part-list">
                {view.batches.map((item) => (
                  <button
                    key={item.jobId}
                    disabled={locked}
                    aria-pressed={item.jobId === job?.jobId}
                    onClick={() => {
                      void session.select(item.jobId);
                      setPane("canvas");
                    }}
                  >
                    <span>
                      {item.name} · v{item.recipeVersion}
                      <small>
                        {new Date(item.createdAt).toLocaleString()} ·{" "}
                        {item.jobId.slice(0, 8)}
                      </small>
                    </span>
                    <em>{jobStatus[item.status]}</em>
                  </button>
                ))}
              </div>
            </div>
            {job ? (
              <>
                <BatchStage
                  key={JSON.stringify([
                    job.jobId,
                    view.inspection?.stepId,
                    view.inspection?.visit?.partId,
                  ])}
                  editor={editor}
                  view={view}
                  session={session}
                />
                <BatchReport
                  job={job}
                  model={
                    comparison?.models?.candidate ?? view.inspection?.model
                  }
                  locked={locked}
                  preview={(id, visit) => {
                    setPane("canvas");
                    void session.preview(id, visit);
                  }}
                />
              </>
            ) : (
              <div className="recipe-stage">
                <div className="recipe-stage-window">
                  <p>选择批次查看结果</p>
                </div>
              </div>
            )}
          </div>
        )}
        <div className="recipe-foot">
          <div role="status">
            {busy ||
              message ||
              (editing
                ? advanced !== null
                  ? "确认后返回表单"
                  : canRun
                    ? "已保存 · 运行后可预览结果"
                    : "保存配方后可检查计划和运行"
                : job
                  ? job.status === "paused"
                    ? "已保留完成步骤。原时限继续计算。"
                    : active
                      ? "可关闭面板，批次状态将保留。"
                      : view.inspection
                        ? target
                          ? "正在查看单步结果。比较与应用使用完整批次。"
                          : "正在查看检查步骤。工程保持原状。"
                        : (comparison?.issue?.message ??
                          (target
                            ? "已生成独立候选，工程未被批次改写。"
                            : jobStatus[job.status]))
                  : "")}
          </div>
          {advanced !== null ? (
            <>
              <button onClick={() => setAdvanced(null)}>取消</button>
              <button className="primary" onClick={applyJson}>
                使用这些设置
              </button>
            </>
          ) : editing ? (
            <>
              <button
                disabled={locked || !canRun}
                onClick={() => {
                  setPane("canvas");
                  void session.prepare(false);
                }}
              >
                检查计划
              </button>
              <button
                className="primary"
                disabled={locked || !canRun}
                onClick={() => void session.prepare(true)}
              >
                运行配方
              </button>
            </>
          ) : (
            job && (
              <>
                {active || job.status === "paused" ? (
                  <>
                    {job.status === "paused" ? (
                      <button
                        className="primary"
                        disabled={locked}
                        onClick={() => void session.control("resume")}
                      >
                        恢复批次
                      </button>
                    ) : (
                      (job.status === "running" || job.status === "queued") &&
                      job.attempts < 3 && (
                        <button
                          disabled={locked}
                          onClick={() => void session.control("pause")}
                        >
                          暂停批次
                        </button>
                      )
                    )}
                    <button
                      disabled={locked || job.status === "cancelling"}
                      onClick={() => void session.control("cancel")}
                    >
                      取消批次
                    </button>
                    {job.status === "paused" && (
                      <button
                        disabled={locked}
                        onClick={() => {
                          if (leave()) session.copyFromBatch();
                        }}
                      >
                        复制批次设置
                      </button>
                    )}
                  </>
                ) : (
                  <>
                    <button
                      disabled={locked}
                      onClick={() => {
                        if (leave()) session.copyFromBatch();
                      }}
                    >
                      复制批次设置
                    </button>
                    {job.status === "failed" && (
                      <button
                        disabled={locked}
                        onClick={() => void session.control("resume")}
                      >
                        恢复批次
                      </button>
                    )}
                    {target && current && (
                      <button
                        disabled={locked}
                        onClick={() => {
                          if (leave())
                            void session.openDraft().then((ok) => {
                              if (ok) edit();
                            });
                        }}
                      >
                        继续调整网格
                      </button>
                    )}
                    {target && (
                      <button
                        className="primary"
                        disabled={locked}
                        onClick={() => {
                          if (leave()) compare(target.candidateId);
                        }}
                      >
                        {current ? "比较与应用" : "查看原候选"}
                      </button>
                    )}
                  </>
                )}
              </>
            )
          )}
        </div>
      </div>
    </dialog>
  );
}
