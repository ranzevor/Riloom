import {
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type {
  Asset,
  PaintJob,
  PaintPoint,
  PaintSelection,
} from "@riloom/contracts";
import {
  paintSource,
  rasterizeSelection,
  selectionPreview,
} from "@riloom/authoring";
import type { Editor, EditorState } from "./editor.js";
import type { PaintSession, PaintView } from "./paint-session.js";
import {
  PaintCanvas,
  rectangle,
  type Region,
  type PaintLook,
  type Shape,
  type Tool,
} from "./paint-canvas.js";
import "./paint.css";

type PanelProps = { session: PaintSession; view: PaintView; locked: boolean };
const looks: Record<PaintLook, string> = {
  source: "工作原图",
  selection: "选区",
  final: "最终画面",
  difference: "差异",
};
const taskLabels: Record<PaintJob["status"], string> = {
  queued: "等待处理",
  running: "正在生成返回图",
  cancelling: "正在停止",
  cancelled: "已取消",
  succeeded: "结果已生成",
  failed: "处理失败",
};

export function PaintButton({
  editor,
  state,
  busy,
}: {
  editor: Editor;
  state: EditorState;
  busy: boolean;
}) {
  const [session, setSession] = useState<PaintSession | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  return (
    <>
      <button
        className="paint-entry"
        ref={trigger}
        disabled={busy}
        onClick={() => setSession(editor.paintSession())}
      >
        <svg
          width="16"
          height="16"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.7"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M2 21c3-1 1-5 5-7a3 3 0 0 1 4 4c-1 3-5 4-9 3ZM9 14 18 3a2.1 2.1 0 0 1 3 3L11 16M15 5l4 4" />
        </svg>
        补画
      </button>
      {session && (
        <PaintDialog
          session={session}
          editor={editor}
          state={state}
          close={() => {
            setSession(null);
            trigger.current?.focus();
          }}
        />
      )}
    </>
  );
}

function PaintDialog({
  session,
  editor,
  state,
  close,
}: {
  session: PaintSession;
  editor: Editor;
  state: EditorState;
  close: () => void;
}) {
  const view = useSyncExternalStore(session.subscribe, session.getSnapshot);
  const dialog = useRef<HTMLDialogElement>(null);
  const { current, detail, drawingId } = view;
  const locked = !!view.busy || view.retry;
  const job = detail?.jobs.at(-1);
  const running =
    job && ["queued", "running", "cancelling"].includes(job.status);
  const end = () => {
    dialog.current?.close();
    close();
  };
  useEffect(() => {
    const node = dialog.current!;
    node.showModal();
    void session.open();
    return () => {
      node.close();
      session.dispose();
    };
  }, [session]);
  useEffect(() => {
    if (view.applied) end();
  }, [view.applied]);
  useEffect(() => {
    if (running && !locked) {
      let stopped = false;
      const poll = async () => {
        await session.poll();
        if (!stopped) timer = setTimeout(poll, 400);
      };
      let timer = setTimeout(poll, 400);
      return () => {
        stopped = true;
        clearTimeout(timer);
      };
    }
  }, [session, running, locked]);
  useEffect(() => {
    if (
      view.ready &&
      !locked &&
      !view.error &&
      detail &&
      state.project &&
      current.revision < state.project.revision
    )
      void session.refresh();
  }, [
    state.project?.revision,
    view.error,
    view.ready,
    locked,
    detail?.draft.draftId,
    current.revision,
  ]);
  useEffect(() => {
    if (!locked) return;
    const leave = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", leave);
    return () => window.removeEventListener("beforeunload", leave);
  }, [locked]);
  const choices = new Map(
    (current.model.drawItems ?? []).map((item) => [item.id, item]),
  );
  for (const d of state.drawItems) if (!choices.has(d.id)) choices.set(d.id, d);
  const model = detail?.base ?? current.model;
  const source = model.drawItems?.some((d) => d.id === drawingId)
    ? paintSource(model, drawingId)
    : undefined;
  const pending = editor.pendingPaintSource(drawingId);
  const stage = !detail ? 0 : detail.draft.paintResult ? 2 : 1;
  const props = { session, view, locked };
  return (
    <dialog
      ref={dialog}
      className="paint-dialog"
      aria-labelledby="paint-title"
      onCancel={(event) => {
        event.preventDefault();
        if (!view.busy) end();
      }}
    >
      <div className="paint-top">
        <div>
          <h2 id="paint-title">全画框补画</h2>
          <span>
            {current.model.name} · 修订 {current.revision}
          </span>
        </div>
        <ol aria-label="补画步骤">
          {["选择范围", "编辑与回导", "检查并应用"].map((label, index) => (
            <li
              key={label}
              className={index < stage ? "done" : ""}
              aria-current={index === stage ? "step" : undefined}
            >
              <b>{index < stage ? "✓" : index + 1}</b>
              {label}
            </li>
          ))}
        </ol>
        <button
          className="paint-close"
          disabled={!!view.busy}
          aria-label="关闭补画"
          onClick={end}
        >
          ×
        </button>
      </div>
      <div className="paint-pickers">
        <label>
          绘画
          <select
            aria-label="补画绘画"
            value={drawingId}
            disabled={locked || !!detail}
            onChange={(e) => void session.choose(null, e.target.value)}
          >
            {source && !choices.has(drawingId) && (
              <option value={drawingId}>{source.drawing.name} · 已移除</option>
            )}
            {[...choices.values()].map((d) => (
              <option key={d.id} value={d.id}>
                {d.name}
              </option>
            ))}
          </select>
        </label>
        <label>
          补画草稿
          <select
            aria-label="补画草稿"
            value={detail?.draft.draftId ?? ""}
            disabled={locked}
            onChange={(e) => void session.choose(e.currentTarget.value || null)}
          >
            <option value="">新建准备</option>
            {view.drafts.map((d) => {
              const name =
                choices.get(d.paintPreparation!.drawItemId)?.name ?? "原绘画";
              return (
                <option key={d.draftId} value={d.draftId}>
                  {name} · 修订 {d.baseRevision} ·{" "}
                  {d.paintResult ? "已回导" : "待回导"} ·{" "}
                  {d.draftId.slice(0, 6)}
                </option>
              );
            })}
          </select>
        </label>
        <button disabled={locked} onClick={() => void session.refresh()}>
          刷新
        </button>
        {detail && (
          <button disabled={locked} onClick={() => void session.choose(null)}>
            新建准备
          </button>
        )}
      </div>
      {(view.error || view.notice || view.busy) && (
        <div
          role={view.error ? "alert" : "status"}
          className={"paint-feedback" + (view.error ? " invalid" : "")}
        >
          {view.error ?? view.busy ?? view.notice}
          {view.retry && (
            <button onClick={() => void session.retry()} disabled={!!view.busy}>
              核对上次操作
            </button>
          )}
        </div>
      )}
      {view.ready && source && (!pending || !!detail) ? (
        <FrameEditor
          key={
            (detail?.draft.draftId ?? "new") +
            ":" +
            drawingId +
            ":" +
            source.asset.id
          }
          {...props}
          asset={source.asset}
          sourceName={source.drawing.name}
          x={source.frame.x}
          y={source.frame.y}
        />
      ) : (
        <div className="paint-empty">
          {pending ? (
            <>
              <h3>先应用绘画修改</h3>
              <p>
                这幅绘画的素材或画框仍在编辑草稿中。应用后即可选择补画范围。
              </p>
              {state.error && <p role="alert">{state.error}</p>}
              <button
                disabled={locked || state.applying}
                className="primary"
                onClick={() => void session.applyDirect()}
              >
                应用草稿
              </button>
            </>
          ) : view.ready ? (
            <>
              <h3>请选择绘画</h3>
              <p>导入并应用 PNG 或 PSD，或打开已保存的补画草稿。</p>
            </>
          ) : (
            !view.busy && (
              <button onClick={() => void session.open()}>重新读取</button>
            )
          )}
        </div>
      )}
    </dialog>
  );
}

function FrameEditor({
  session,
  view,
  locked,
  asset,
  sourceName,
  x,
  y,
}: PanelProps & { asset: Asset; sourceName: string; x: number; y: number }) {
  const { detail, current } = view;
  const prep = detail?.draft.paintPreparation,
    result = detail?.draft.paintResult;
  const [shapes, setShapes] = useState<Shape[]>([]);
  const [region, setRegion] = useState<Region>("editable");
  const [tool, setTool] = useState<Tool>("rectangle");
  const [vertices, setVertices] = useState<PaintPoint[]>([]);
  const [look, setLook] = useState<PaintLook>(result ? "final" : "selection");
  const [rect, setRect] = useState({
    x: "0",
    y: "0",
    width: String(asset.width),
    height: String(asset.height),
  });
  const [validation, setValidation] = useState("");
  const selection = useMemo<PaintSelection>(
    () => ({
      editable: shapes
        .filter((s) => s.region === "editable")
        .map((s) => s.points),
      protected: shapes
        .filter((s) => s.region === "protected")
        .map((s) => s.points),
    }),
    [shapes],
  );
  const preview = useMemo(() => {
    if (prep || !shapes.length) return null;
    try {
      return selectionPreview(rasterizeSelection(asset, selection));
    } catch (e) {
      return e instanceof Error ? e : new Error("请检查选区");
    }
  }, [asset, selection, prep]);
  const counts = prep ?? (preview instanceof Error ? null : preview);
  const problem = preview instanceof Error ? preview.message : validation;
  const add = (points: PaintPoint[]) => {
    setShapes((prev) => [...prev, { region, points }]);
    setVertices([]);
    setValidation("");
    setLook("selection");
  };
  const undo = () => {
    if (vertices.length) setVertices(vertices.slice(0, -1));
    else setShapes(shapes.slice(0, -1));
    setValidation("");
  };
  const finish = () => {
    if (vertices.length < 3) {
      setValidation("至少需要三个顶点");
      return;
    }
    add(vertices);
  };
  const addRect = () => {
    const [left, top, w, h] = [
      Number(rect.x),
      Number(rect.y),
      Number(rect.width),
      Number(rect.height),
    ] as const;
    if (
      Object.values(rect).includes("") ||
      ![left, top, w, h].every(Number.isSafeInteger) ||
      left < 0 ||
      top < 0 ||
      w < 1 ||
      h < 1 ||
      left + w > asset.width ||
      top + h > asset.height
    ) {
      setValidation("矩形需使用画框内的整数坐标和正尺寸");
      return;
    }
    add(rectangle(left, top, w, h));
  };
  const changed = detail?.draft.changes.find(
    (c) => c.type === "addAsset",
  )?.after;
  const overlay =
    look === "difference"
      ? result?.differenceRef
      : look === "selection"
        ? (prep?.selectionPreviewRef ??
          (preview && !(preview instanceof Error)
            ? preview.preview
            : undefined))
        : undefined;
  useEffect(() => {
    if (result) setLook("final");
  }, [result?.candidateId]);
  const final =
    (look === "final" || look === "difference") && changed ? changed : asset;
  const conflict = !!detail && detail.draft.baseRevision !== current.revision;
  const props = { session, view, locked };
  return (
    <div className="paint-content">
      <div className="paint-compare">
        <div className="paint-views" role="group" aria-label="对照画面">
          <strong title={sourceName}>{sourceName}</strong>
          <div className="paint-tabs">
            {(["source", "selection", "final", "difference"] as const).map(
              (mode) => (
                <button
                  key={mode}
                  disabled={
                    !result && (mode === "final" || mode === "difference")
                  }
                  aria-pressed={look === mode}
                  onClick={() => setLook(mode)}
                >
                  {looks[mode]}
                </button>
              ),
            )}
          </div>
        </div>
        <PaintCanvas
          session={session}
          asset={final}
          overlay={overlay}
          look={look}
          enabled={!locked && !prep && look === "selection"}
          onRectangle={add}
          region={region}
          tool={tool}
          addPoint={(p) => {
            setVertices((v) => [...v, p]);
            setValidation("");
          }}
          vertices={look === "selection" ? vertices : []}
          finish={finish}
          undo={undo}
        />
        <div className="paint-legend">
          <span className="editable">
            {look === "difference" ? "实际修改" : "可编辑"}{" "}
            {look === "difference"
              ? result?.changedPixels
              : (counts?.editablePixels ?? 0)}
          </span>
          <span className="protected">
            {look === "difference" ? "保护区变化" : "受保护"}{" "}
            {look === "difference"
              ? result?.protectedChanges
              : (counts?.protectedPixels ?? 0)}
          </span>
          {look === "difference" && (
            <span className="outside">选区外变化 {result?.outsideChanges}</span>
          )}
        </div>
      </div>
      <div className="paint-sidebar">
        <div className="paint-scroll">
          <div className="paint-frame">
            <strong>
              {asset.width} × {asset.height} px
            </strong>
            <span>RGBA{asset.bitDepth} · sRGB</span>
            <span>
              画框原点 ({x}, {y})
            </span>
            <span>1∶1 纹素</span>
          </div>
          {!prep ? (
            <fieldset disabled={locked}>
              <h3>选择补画范围</h3>
              <div className="paint-region">
                <button
                  className="editable"
                  aria-pressed={region === "editable"}
                  onClick={() => {
                    setRegion("editable");
                    setLook("selection");
                    setVertices([]);
                  }}
                >
                  可编辑区
                </button>
                <button
                  className="protected"
                  aria-pressed={region === "protected"}
                  onClick={() => {
                    setRegion("protected");
                    setLook("selection");
                    setVertices([]);
                  }}
                >
                  保护区
                </button>
              </div>
              <div className="paint-tools">
                <div className="paint-tabs">
                  <button
                    aria-pressed={tool === "rectangle"}
                    onClick={() => {
                      setTool("rectangle");
                      setLook("selection");
                      setVertices([]);
                    }}
                  >
                    矩形
                  </button>
                  <button
                    aria-pressed={tool === "polygon"}
                    onClick={() => {
                      setTool("polygon");
                      setLook("selection");
                    }}
                  >
                    多边形
                  </button>
                </div>
                <button
                  onClick={undo}
                  disabled={!shapes.length && !vertices.length}
                >
                  撤回一步
                </button>
              </div>
              <p>
                {look === "source"
                  ? "切回「选区」可继续编辑范围。"
                  : tool === "rectangle"
                    ? "在画布拖框或输入矩形。点按可选单个纹素。"
                    : "逐点标记顶点。按回车闭合轮廓，退格撤回顶点。"}
              </p>
              {tool === "rectangle" ? (
                <>
                  <div className="paint-fields">
                    {(["x", "y", "width", "height"] as const).map((field) => (
                      <label key={field}>
                        {{ x: "X", y: "Y", width: "宽", height: "高" }[field]}
                        <input
                          type="number"
                          aria-label={
                            "矩形" +
                            { x: "X", y: "Y", width: "宽", height: "高" }[field]
                          }
                          min={field === "x" || field === "y" ? 0 : 1}
                          max={
                            field === "x" || field === "width"
                              ? asset.width
                              : asset.height
                          }
                          value={rect[field]}
                          onChange={(e) =>
                            setRect({ ...rect, [field]: e.target.value })
                          }
                        />
                      </label>
                    ))}
                  </div>
                  <button className="paint-wide" onClick={addRect}>
                    添加矩形
                  </button>
                </>
              ) : (
                <button
                  className="paint-wide"
                  onClick={finish}
                  disabled={vertices.length < 3}
                >
                  闭合多边形 · {vertices.length} 个顶点
                </button>
              )}
              <div className="paint-row">
                <button
                  onClick={() => {
                    setShapes([
                      {
                        region: "editable",
                        points: rectangle(0, 0, asset.width, asset.height),
                      },
                      ...shapes.filter((s) => s.region === "protected"),
                    ]);
                    setVertices([]);
                    setLook("selection");
                    setValidation("");
                  }}
                >
                  全画框可编辑
                </button>
                <button
                  disabled={!shapes.length && !vertices.length}
                  onClick={() => {
                    setShapes([]);
                    setVertices([]);
                    setValidation("");
                  }}
                >
                  清空选区
                </button>
              </div>
              <p>
                同类轮廓重叠处按偶奇规则切换。保护区始终优先，范围外保留原像素。
              </p>
              {problem && <p role="alert">{problem}</p>}
            </fieldset>
          ) : (
            <>
              {conflict && <SourceConflict {...props} />}
              <Transfer
                key={result?.candidateId ?? "return"}
                {...props}
                conflict={conflict}
              />
            </>
          )}
        </div>
        <div className="paint-foot">
          {detail ? (
            <PaintActions {...props} conflict={conflict} />
          ) : (
            <button
              className="primary paint-wide"
              disabled={
                locked ||
                !counts?.editablePixels ||
                !!vertices.length ||
                !!problem
              }
              onClick={() => void session.prepare(selection)}
            >
              准备补画
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

function useRegisteredInput({ view, locked }: PanelProps) {
  const { draft, returnAssetRefs: refs } = view.detail!;
  const [choice, setChoice] = useState("");
  const ref = refs.find((item) => item.hash.digest === choice) ?? refs.at(-1);
  const picker =
    refs.length > 1 ? (
      <label className="paint-files">
        已登记的返回图
        <select
          disabled={locked}
          value={ref?.hash.digest}
          onChange={(event) => setChoice(event.target.value)}
        >
          {refs.map((item, i) => (
            <option key={item.hash.digest} value={item.hash.digest}>
              第 {i + 1} 张 · {item.bytes.toLocaleString()} 字节 ·{" "}
              {item.hash.digest.slice(0, 8)}
              {item.hash.digest ===
              draft.paintResult?.returnAssetRef.hash.digest
                ? " · 当前候选"
                : ""}
            </option>
          ))}
        </select>
      </label>
    ) : null;
  return { ref, picker };
}
function SourceConflict({ session, view, locked }: PanelProps) {
  const { draft, sourceChanges } = view.detail!;
  const { ref, picker } = useRegisteredInput({ session, view, locked });
  const missing = sourceChanges.includes("绘画已移除");
  return (
    <div className="paint-conflict" role="alert">
      <strong>
        来源修订 {draft.baseRevision} → {view.current.revision}
      </strong>
      {sourceChanges.length ? (
        <>
          <p>
            {missing ? "绘画已移除" : sourceChanges.join("、") + "已变化"}
            。原草稿和返回文件已保留。
          </p>
          {!missing && (
            <button disabled={locked} onClick={() => void session.choose(null)}>
              按当前绘画重新选区
            </button>
          )}
        </>
      ) : (
        <>
          <p>
            源素材、画框与依赖保持一致。可沿用选区{ref ? "和返回图" : ""}
            ，创建新草稿。
          </p>
          {picker}
          <button disabled={locked} onClick={() => void session.reuse(ref)}>
            {ref ? "复用返回图并重新准备" : "复用选区并重新准备"}
          </button>
        </>
      )}
    </div>
  );
}

function Transfer({
  session,
  view,
  locked,
  conflict,
}: PanelProps & { conflict: boolean }) {
  const { draft, jobs } = view.detail!;
  const prep = draft.paintPreparation!,
    result = draft.paintResult;
  const input = useRef<HTMLInputElement>(null);
  const [provider, setProvider] = useState(false),
    [allowed, setAllowed] = useState(false);
  const [color, setColor] = useState("#ff0000"),
    [seconds, setSeconds] = useState(20);
  const job = jobs.at(-1);
  const active =
    !!job && ["queued", "running", "cancelling"].includes(job.status);
  const name = "riloom-" + draft.draftId.slice(0, 8);
  const { ref: latest, picker } = useRegisteredInput({ session, view, locked });
  const shown =
    !!result && latest?.hash.digest === result.returnAssetRef.hash.digest;
  return (
    <>
      {result && (
        <div className="paint-result">
          <h3>回导差异</h3>
          <dl>
            <div>
              <dt className="editable">实际修改</dt>
              <dd>{result.changedPixels}</dd>
            </div>
            <div>
              <dt className="protected">保护区变化</dt>
              <dd>{result.protectedChanges}</dd>
            </div>
            <div>
              <dt className="outside">选区外变化</dt>
              <dd>{result.outsideChanges}</dd>
            </div>
          </dl>
          <p>最终画面只采用可编辑区的修改。保护区和选区外的变化已忽略。</p>
        </div>
      )}
      <div className="paint-download">
        <h3>全画框 PNG</h3>
        <div className="paint-row">
          <button
            disabled={locked}
            onClick={() =>
              void session.download(prep.editImageRef, name + "-edit")
            }
          >
            下载编辑副本
          </button>
          <button
            disabled={locked}
            onClick={() =>
              void session.download(
                prep.selectionPreviewRef,
                name + "-selection",
              )
            }
          >
            下载选区预览
          </button>
        </div>
      </div>
      {!conflict && (
        <div className="paint-return">
          <h3>补画方式</h3>
          <div className="paint-tabs">
            <button
              disabled={locked || active}
              aria-pressed={!provider}
              onClick={() => setProvider(false)}
            >
              外部编辑
            </button>
            <button
              disabled={locked || active}
              aria-pressed={provider}
              onClick={() => setProvider(true)}
            >
              图像提供方
            </button>
          </div>
          {active ? (
            <div role="status">
              <p>{taskLabels[job.status]}</p>
              <button
                onClick={() => void session.control(job, "cancel")}
                disabled={locked || job.status === "cancelling"}
              >
                取消任务
              </button>
            </div>
          ) : provider ? (
            <fieldset disabled={locked}>
              <div className="paint-provider">
                <label>
                  本地纯色填充
                  <input
                    type="color"
                    value={color}
                    onChange={(e) => setColor(e.target.value)}
                  />
                </label>
                <label>
                  时限（秒）
                  <input
                    type="number"
                    min={1}
                    max={20}
                    step={1}
                    value={seconds || ""}
                    onChange={(e) => setSeconds(Number(e.target.value))}
                  />
                </label>
              </div>
              <p>
                输入为本次编辑副本。像素预算{" "}
                {prep.frame.width * prep.frame.height}，费用 0，全程在本机完成。
              </p>
              <label className="paint-authorize">
                <input
                  type="checkbox"
                  checked={allowed}
                  onChange={(e) => setAllowed(e.target.checked)}
                />
                允许本次使用编辑副本
              </label>
              <button
                className="paint-wide"
                disabled={
                  !allowed ||
                  !Number.isInteger(seconds) ||
                  seconds < 1 ||
                  seconds > 20
                }
                onClick={() => {
                  setAllowed(false);
                  const n = Number.parseInt(color.slice(1), 16);
                  void session.run(
                    { r: n >> 16, g: (n >> 8) & 255, b: n & 255, a: 255 },
                    seconds * 1000,
                  );
                }}
              >
                生成补画结果
              </button>
            </fieldset>
          ) : (
            <>
              <p>
                在绘图软件中编辑副本，保持尺寸、RGBA 位深和 sRGB，另存为 PNG
                后导入。
              </p>
              <input
                type="file"
                ref={input}
                hidden
                accept=".png,image/png"
                aria-label="补画返回文件"
                disabled={locked}
                onChange={(event) => {
                  const file = event.currentTarget.files?.[0];
                  event.currentTarget.value = "";
                  if (file) void session.importFile(file);
                }}
              />
              <button
                className="paint-wide"
                disabled={locked}
                onClick={() => input.current?.click()}
              >
                导入补画结果
              </button>
            </>
          )}
          {job &&
            !active &&
            job.status !== "succeeded" &&
            draft.draftVersion === job.draftVersion && (
              <div role="status">
                <p>
                  本地任务{taskLabels[job.status]} {job.error?.message}
                </p>
                {job.status === "failed" &&
                  Date.now() < job.deadline &&
                  job.attempts < 3 && (
                    <button
                      disabled={locked}
                      onClick={() => void session.control(job, "resume")}
                    >
                      按原预算恢复
                    </button>
                  )}
              </div>
            )}
          {!active && picker}
          {latest && !shown && !active && (
            <button
              disabled={locked}
              className="paint-wide"
              onClick={() => void session.useReturn(latest)}
            >
              使用已登记的返回图
            </button>
          )}
        </div>
      )}
    </>
  );
}

function PaintActions({
  session,
  view,
  locked,
  conflict,
}: PanelProps & { conflict: boolean }) {
  const [confirm, setConfirm] = useState(false);
  const { draft, jobs, returnAssetRefs } = view.detail!;
  const previous =
    !!draft.paintResult &&
    returnAssetRefs.at(-1)?.hash.digest !==
      draft.paintResult.returnAssetRef.hash.digest;
  const job = jobs.at(-1);
  const processing =
    job && ["queued", "running", "cancelling"].includes(job.status);
  return confirm ? (
    <div>
      <p>丢弃这份草稿并停止其在途任务？</p>
      <div className="paint-row">
        <button disabled={locked} onClick={() => setConfirm(false)}>
          保留草稿
        </button>
        <button
          className="discard"
          disabled={locked}
          onClick={() => void session.discard()}
        >
          确认丢弃
        </button>
      </div>
    </div>
  ) : (
    <div className="paint-row">
      <button
        className="discard"
        disabled={locked}
        onClick={() => setConfirm(true)}
      >
        丢弃草稿
      </button>
      <button
        className="primary"
        disabled={locked || !draft.paintResult || conflict || processing}
        onClick={() => void session.apply()}
      >
        {previous ? "应用上次候选" : "应用补画候选"}
      </button>
    </div>
  );
}
