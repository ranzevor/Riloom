import { useMemo, useState } from "react";
import type {
  Pose,
  ProjectModel,
  RecipeJob,
  RecipePart,
  Vec2,
  RecipePlan,
  StationRecipe,
  RecipeVisit,
} from "@riloom/contracts";
import { stationLabels } from "@riloom/plugin-api";
import type { Editor } from "./editor.js";
import type { RecipeSession } from "./recipe-session.js";
import { linkParts, updatePart, boundPart } from "./recipe-fields.js";
import { Viewport } from "./viewport.js";
type View = ReturnType<RecipeSession["getSnapshot"]>;

function SharedControls({
  plan,
  model,
}: {
  plan: RecipePlan;
  model: ProjectModel | undefined;
}) {
  if (!plan.sharedControls.length && !plan.maskTargets?.length) return null;
  const nodes = [...(model?.groups ?? []), ...(model?.drawItems ?? [])];
  const label = (id: string) => nodes.find((n) => n.id === id)?.name ?? id;
  return (
    <div className="recipe-sharing">
      {plan.maskTargets?.map(({ targetId, sourceIds }) => (
        <div key={"mask/" + targetId}>
          <strong>
            {nodes.find((n) => n.id === targetId)?.clipBaseId
              ? "剪贴与遮罩"
              : "对象遮罩"}{" "}
            · {label(targetId)}
          </strong>
          <span>
            请检查 {sourceIds.map(label).join("、")} 变化后的可见范围。
          </span>
        </div>
      ))}
      {plan.sharedControls.map(({ controllerId, drawingIds }) => (
        <div key={controllerId}>
          <strong>
            共享控制 ·{" "}
            {model?.controllers?.find((c) => c.id === controllerId)?.name ??
              controllerId}
          </strong>
          <span>
            关键形还会带动{" "}
            {drawingIds
              .map(
                (id) => model?.drawItems?.find((d) => d.id === id)?.name ?? id,
              )
              .join("、")}
            。
          </span>
        </div>
      ))}
    </div>
  );
}
function PlanDetails({
  plan,
  recipe,
  model,
}: {
  plan: RecipePlan;
  recipe: StationRecipe;
  model: ProjectModel;
}) {
  const order = [...new Set(plan.operations.map((op) => op.stepId))];
  const label = (partId: string) =>
    recipe.parts.find((p) => p.id === partId)?.label;
  const title = (stepId: string) =>
    stationLabels[recipe.steps.find((s) => s.id === stepId)!.station];
  return (
    <div className="recipe-plan">
      <b>
        {plan.operations.length} 项操作 · {plan.samples} 个计划采样
      </b>
      <small>
        网格至少 {plan.minimumVertices} 个顶点 · 停用 {plan.disabled.length} 步
        · 按条件跳过 {plan.skipped.length} 项
      </small>
      <span>{order.map(title).join(" → ")}</span>
      <SharedControls plan={plan} model={model} />
      <details>
        <summary>查看执行明细</summary>
        {order.map((id, i) => (
          <div key={id}>
            {i + 1} · {title(id)}{" "}
            <span>
              {plan.operations
                .filter((o) => o.stepId === id)
                .map((o) => label(o.partId))
                .join("、")}
            </span>
          </div>
        ))}
        {plan.skipped.map((op, i) => (
          <div key={i}>
            {title(op.stepId)} · 按条件跳过 {label(op.partId)}
          </div>
        ))}
        {plan.disabled.map((id) => (
          <div key={id}>{title(id)} · 已停用</div>
        ))}
      </details>
    </div>
  );
}

export function EditStage({
  editor,
  model,
  session,
  view,
  part,
  select,
  tool,
  chooseTool,
}: {
  editor: Editor;
  model: ProjectModel;
  view: View;
  session: RecipeSession;
  part: RecipePart | undefined;
  select: (id: string) => void;
  tool: "pick" | "pivot" | "outline";
  chooseTool: (value: "pick" | "pivot" | "outline") => void;
}) {
  const selected = view.bindings.find((b) => b.partId === part?.id)?.drawingId;
  const drawing = model.drawItems?.find((d) => d.id === selected);
  const asset = model.assets?.find((a) => a.id === drawing?.assetId);
  const isolated = useMemo(() => {
    if (!drawing || !asset) return null;
    const item = { ...drawing, x: 0, y: 0, visible: true, opacity: 1 };
    delete item.mask;
    delete item.objectMask;
    delete item.clipBaseId;
    delete item.parentId;
    return {
      ...model,
      canvas: { width: asset.width, height: asset.height },
      assets: [asset],
      groups: [],
      drawItems: [item],
      meshes: [],
      controllers: [],
    };
  }, [asset, drawing, model]);
  const local = tool !== "pick" && part && isolated && asset;
  function outline(points: Vec2[]) {
    if (!part) return;
    const next = { ...part };
    if (points.length) next.outline = points;
    else delete next.outline;
    updatePart(session, next);
  }
  return (
    <div className="recipe-stage">
      <div className="recipe-stage-tabs" role="group" aria-label="画面工具">
        <button aria-pressed={!local} onClick={() => chooseTool("pick")}>
          点选部件
        </button>
        <button
          aria-pressed={!!local && tool === "pivot"}
          disabled={!drawing}
          onClick={() => chooseTool("pivot")}
        >
          设转轴
        </button>
        <button
          aria-pressed={!!local && tool === "outline"}
          disabled={!drawing}
          onClick={() => chooseTool("outline")}
        >
          画轮廓
        </button>
      </div>
      <div className="recipe-stage-window">
        {!model.drawItems?.length ? (
          <p>请先导入并应用绘画，再绑定配方。</p>
        ) : local && isolated && part && asset ? (
          <Viewport
            key={asset.id}
            model={isolated}
            editor={editor}
            selected={selected ?? null}
            label="配方部件原图"
            overlay={(v) => {
              const w = asset.width * v.scale,
                h = asset.height * v.scale;
              const screen = ([x, y]: Vec2) =>
                [v.x + x * w, v.y + y * h] as const;
              const [x, y] = screen(part.pivot),
                points = part.outline ?? [];
              return (
                <svg
                  className="recipe-overlay"
                  viewBox={"0 0 " + v.width + " " + v.height}
                  aria-label="原图归一化坐标"
                  onPointerDown={(e) => {
                    if (e.button !== 0 || view.busy || view.retry) return;
                    const box = e.currentTarget.getBoundingClientRect();
                    const px =
                        (((e.clientX - box.left) * v.width) / box.width - v.x) /
                        w,
                      py =
                        (((e.clientY - box.top) * v.height) / box.height -
                          v.y) /
                        h;
                    if (px < 0 || py < 0 || px > 1 || py > 1) return;
                    const point: Vec2 = [px, py];
                    if (tool === "pivot")
                      updatePart(session, { ...part, pivot: point });
                    else if (points.length < 1024) outline([...points, point]);
                  }}
                >
                  <rect
                    x={v.x}
                    y={v.y}
                    width={w}
                    height={h}
                    fill="none"
                    stroke="#b5a8ff"
                    strokeDasharray="6 4"
                  />
                  {points.length > 0 && (
                    <polygon
                      points={points.map((p) => screen(p).join(",")).join(" ")}
                      fill="#82e2cd33"
                      stroke="#82e2cd"
                      strokeWidth="2"
                    />
                  )}
                  {points.map((p, i) => (
                    <circle
                      key={i}
                      cx={screen(p)[0]}
                      cy={screen(p)[1]}
                      r={4}
                      stroke="#192232"
                      fill="#82e2cd"
                    />
                  ))}
                  {Number.isFinite(x) && Number.isFinite(y) && (
                    <g
                      transform={"translate(" + x + " " + y + ")"}
                      stroke="#ffcd78"
                      strokeWidth="2"
                    >
                      <circle r={7} fill="#382519" />
                      <path d="M-13 0 H13 M0 -13 V13" />
                    </g>
                  )}
                </svg>
              );
            }}
          />
        ) : (
          <Viewport
            editor={editor}
            model={model}
            selected={selected ?? null}
            label="配方绑定画布"
            onPick={(id) => {
              if (view.busy || view.retry) return;
              if (
                part &&
                !drawing &&
                !view.bindings.some((b) => b.drawingId === id)
              ) {
                session.bind([
                  ...view.bindings.filter((b) => b.partId !== part.id),
                  boundPart(view, part.id, id, model.projectId),
                ]);
                const other = view.definition.parts.find(
                  (p) =>
                    p !== part && !view.bindings.some((b) => b.partId === p.id),
                );
                select(other?.id ?? part.id);
              } else {
                const partId = linkParts(session, model, [id]);
                if (partId) select(partId);
              }
            }}
            {...(drawing && asset
              ? {
                  focusPoints: (v) =>
                    v.scene?.meshes.get(drawing.id)?.vertices ??
                    ([
                      [drawing.x, drawing.y],
                      [drawing.x + asset.width, drawing.y + asset.height],
                    ] as Vec2[]),
                }
              : {})}
          />
        )}
      </div>
      {local && tool === "outline" && (
        <div className="recipe-stage-tabs">
          <button
            onClick={() =>
              outline([
                [0, 0],
                [1, 0],
                [1, 1],
                [0, 1],
              ])
            }
          >
            按画框
          </button>
          <button
            disabled={!part?.outline}
            onClick={() => outline(part?.outline?.slice(0, -1) ?? [])}
          >
            撤回一点
          </button>
          <button onClick={() => outline([])}>重画</button>
        </div>
      )}
      <small>
        {!local
          ? part && !drawing
            ? "在画面上点选“" + part.label + "”对应的绘画。"
            : "点击画面选择或添加部件。批次以已应用的工程为准。"
          : tool === "pivot"
            ? "点击原图设置转轴，也可按百分比输入坐标。"
            : "沿部件边界逐点绘制，至少三个点，末端自动闭合。"}
      </small>
      {view.plan && (
        <PlanDetails plan={view.plan} recipe={view.definition} model={model} />
      )}
    </div>
  );
}

export const jobStatus = {
  queued: "排队中",
  running: "制作中",
  pausing: "正在暂停",
  paused: "已暂停",
  cancelling: "正在停止",
  cancelled: "已取消",
  failed: "需要处理",
  succeeded: "已完成",
};

export function BatchStage({
  editor,
  view,
  session,
}: {
  editor: Editor;
  view: View;
  session: RecipeSession;
}) {
  const inspection = view.inspection,
    visit = inspection?.visit;
  const [before, setBefore] = useState(false);
  const [pose, setPose] = useState<Pose>(() =>
    visit?.check?.firstIssue && visit.parameterId
      ? { [visit.parameterId]: visit.check.firstIssue.value }
      : {},
  );
  const [selected, select] = useState<string | null>(visit?.drawingId ?? null);
  const models = inspection
    ? { base: inspection.model, candidate: inspection.model }
    : view.comparison?.models;
  const step =
    inspection &&
    view.selected?.source.saved.recipe.steps.find(
      (s) => s.id === inspection.stepId,
    );
  if (!models)
    return (
      <div className="recipe-stage">
        <div className="recipe-stage-window">
          <p>
            {view.selected?.status === "succeeded"
              ? "正在读取批次画面。"
              : view.selected?.status === "paused"
                ? "已暂停。恢复后从上次完成的步骤继续。"
                : view.selected?.status === "failed"
                  ? "请调整出错步骤，再制作新批次。"
                  : view.selected?.status === "cancelled"
                    ? "本批次已取消，工程保持原样。"
                    : "批次完成后可在这里试调姿态。"}
          </p>
        </div>
      </div>
    );
  const model = before ? models.base : models.candidate;
  const issue = visit?.check?.firstIssue;
  const locating =
    issue &&
    visit &&
    selected === visit.drawingId &&
    model.parameters.every(
      (p) =>
        (pose[p.id] ?? p.value) ===
        (visit.parameterId === p.id ? issue.value : p.value),
    );
  return (
    <div className="recipe-stage">
      <div className="recipe-stage-tabs">
        {inspection && step ? (
          <>
            <span>步骤预览 · {stationLabels[step.station]}</span>
            {view.comparison && (
              <button onClick={() => session.showCandidate()}>
                返回完整候选
              </button>
            )}
          </>
        ) : (
          <>
            <button aria-pressed={before} onClick={() => setBefore(true)}>
              批次原稿
            </button>
            <button aria-pressed={!before} onClick={() => setBefore(false)}>
              批次候选
            </button>
          </>
        )}
        {issue && visit && !locating && (
          <button
            onClick={() => {
              select(visit.drawingId);
              setPose(
                visit.parameterId ? { [visit.parameterId]: issue.value } : {},
              );
            }}
          >
            回到异常姿态
          </button>
        )}
        <button onClick={() => setPose({})}>复位姿态</button>
      </div>
      <div className="recipe-stage-window">
        <Viewport
          editor={editor}
          model={model}
          selected={selected}
          highlightedFace={locating ? issue?.face : undefined}
          onPick={select}
          label={
            inspection
              ? "步骤预览画布"
              : before
                ? "批次原稿画布"
                : "批次候选画布"
          }
          {...(selected
            ? {
                focusPoints: (v) =>
                  v.scene?.meshes.get(selected)?.vertices ?? [],
              }
            : {})}
          pose={
            before
              ? Object.fromEntries(
                  models.base.parameters.flatMap((p) =>
                    pose[p.id] !== undefined ? [[p.id, pose[p.id]!]] : [],
                  ),
                )
              : pose
          }
        />
      </div>
      {!!models.candidate.parameters.length && (
        <div className="recipe-axes">
          {models.candidate.parameters.map((p) => {
            const value = pose[p.id] ?? p.value;
            return (
              <label key={p.id} title={p.id}>
                <span>{p.name}</span>
                <input
                  type="range"
                  aria-label={"试调 " + p.name}
                  value={value}
                  min={p.min}
                  max={p.max}
                  step="any"
                  onChange={(e) =>
                    setPose({ ...pose, [p.id]: e.currentTarget.valueAsNumber })
                  }
                />
                <output>{Number(value.toFixed(3))}</output>
              </label>
            );
          })}
        </div>
      )}
      <small>
        {issue && locating
          ? "已定位首次异常 · 面片 " +
            issue.face +
            " · 采样 " +
            (issue.sample + 1) +
            "。"
          : "预览参数只影响这张画布。"}
        {view.comparison
          ? "可在候选对比中检查与当前工程的差异。"
          : "本次没有需要应用的修改。"}
      </small>
    </div>
  );
}

export function BatchReport({
  job,
  model,
  locked,
  preview,
}: {
  job: RecipeJob;
  model: ProjectModel | undefined;
  locked: boolean;
  preview: (stepId: string, visit?: RecipeVisit) => void;
}) {
  const recipe = job.source.saved.recipe;
  const failedStep = recipe.steps.find(
    (s) => s.id === job.error?.details.stepId,
  );
  const total = new Set(job.plan.operations.map((op) => op.stepId)).size;
  return (
    <div className="recipe-rail recipe-report">
      <h3>
        {recipe.name} <small>版本 {job.source.saved.recordVersion}</small>
      </h3>
      <div className="recipe-row">
        <strong>{jobStatus[job.status]}</strong>
        <small>
          步骤 {job.steps.length} / {total}
        </small>
      </div>
      <progress max={total} value={job.steps.length} />
      <p>
        来源修订 {job.source.revision} · {recipe.parts.length} 个部件
      </p>
      {["queued", "running", "paused", "pausing", "failed"].includes(
        job.status,
      ) && (
        <p>
          已尝试 {job.attempts} / 3 次 · 截止{" "}
          {new Date(job.deadline).toLocaleTimeString()}
        </p>
      )}
      <SharedControls plan={job.plan} model={model} />
      {job.error && (
        <div className="recipe-problem" role="alert">
          <strong>
            {failedStep ? stationLabels[failedStep.station] : "批次未完成"}
          </strong>
          <p>{job.error.message}</p>
          {typeof job.error.details.sample === "number" && (
            <span>
              采样 {job.error.details.sample + 1} · 面片{" "}
              {String(job.error.details.face)}
            </span>
          )}
        </div>
      )}
      {job.steps.map((stage, index) => (
        <div className="recipe-step" key={stage.stepId}>
          <div className="recipe-row">
            <strong>
              ✓{" "}
              {
                stationLabels[
                  recipe.steps.find((s) => s.id === stage.stepId)!.station
                ]
              }
            </strong>
            {job.status === "succeeded" && (
              <button
                disabled={locked}
                aria-label={"查看第 " + (index + 1) + " 步"}
                onClick={() => preview(stage.stepId)}
              >
                查看此步
              </button>
            )}
          </div>
          <small>{stage.changeCount} 项修改</small>
          {stage.visits.map((v) => (
            <div key={v.partId} className="recipe-result">
              <span>{recipe.parts.find((p) => p.id === v.partId)?.label}</span>
              <small>
                {v.status === "skipped"
                  ? "绑定未变"
                  : v.check
                    ? v.check.samples + " 个姿态"
                    : v.vertices + " 个顶点"}
              </small>
              {v.check && (
                <details>
                  <summary>
                    翻转 {v.check.folded} · 压平 {v.check.collapsed}
                  </summary>
                  <p>
                    画布范围{" "}
                    {v.check.bounds
                      .map((n) => Number(n.toFixed(2)))
                      .join(" / ")}
                  </p>
                  {v.check.firstIssue && job.status === "succeeded" && (
                    <button
                      disabled={locked}
                      onClick={() => preview(stage.stepId, v)}
                    >
                      定位首次异常
                    </button>
                  )}
                  {v.check.firstIssue && (
                    <p>
                      首次异常在采样 {v.check.firstIssue.sample + 1}，面片{" "}
                      {v.check.firstIssue.face}，参数值{" "}
                      {v.check.firstIssue.value}。
                    </p>
                  )}
                </details>
              )}
            </div>
          ))}
        </div>
      ))}
      {(job.plan.skipped.length > 0 || job.plan.disabled.length > 0) && (
        <details>
          <summary>已跳过的步骤和部件</summary>
          {recipe.steps.map((s) =>
            job.plan.disabled.includes(s.id) ? (
              <p key={s.id}>{stationLabels[s.station]} · 已停用</p>
            ) : null,
          )}
          {job.plan.skipped.map((op, i) => (
            <p key={i}>
              {
                stationLabels[
                  recipe.steps.find((s) => s.id === op.stepId)!.station
                ]
              }{" "}
              · {recipe.parts.find((p) => p.id === op.partId)?.label} · 条件不符
            </p>
          ))}
        </details>
      )}
      <details>
        <summary>批次来源</summary>
        <p>{job.jobId}</p>
        <p>
          {job.executorVersion} · 执行 {job.attempts} 次
        </p>
        {job.source.bindings.map((b) => (
          <p key={b.partId}>
            {recipe.parts.find((p) => p.id === b.partId)?.label} · {b.drawingId}
          </p>
        ))}
      </details>
    </div>
  );
}
