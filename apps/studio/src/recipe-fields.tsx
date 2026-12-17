import { useState, useMemo, useEffect } from "react";
import {
  recipeLimits,
  stationVersion,
  type ProjectModel,
  type RecipeBinding,
  type RecipePart,
  type StationRecipe,
  type RecipeStep,
  type StationId,
  type Vec2,
} from "@riloom/contracts";
import { stationLabels, planRecipe } from "@riloom/plugin-api";
import { makePart, newStep, type RecipeSession } from "./recipe-session.js";

type View = ReturnType<RecipeSession["getSnapshot"]>;
type Edit = { view: View; session: RecipeSession };

function NumberField({
  name,
  value,
  change,
  min,
  max,
  integer = false,
}: {
  name: string;
  value: number;
  change: (n: number) => void;
  min?: number;
  max?: number;
  integer?: boolean;
}) {
  return (
    <label>
      {name}
      <input
        type="number"
        step={integer ? 1 : "any"}
        min={min}
        max={max}
        value={Number.isFinite(value) ? value : ""}
        onChange={(e) => change(e.currentTarget.valueAsNumber)}
      />
    </label>
  );
}

export function linkParts(
  session: RecipeSession,
  model: ProjectModel,
  ids: string[],
) {
  const { definition, bindings } = session.getSnapshot();
  const parts = [...definition.parts],
    next = [...bindings];
  let last: string | undefined;
  for (const id of ids) {
    const existing = next.find((b) => b.drawingId === id);
    if (existing) {
      last = existing.partId;
      continue;
    }
    const drawing = model.drawItems?.find((d) => d.id === id);
    if (!drawing || parts.length >= recipeLimits.parts) continue;
    const part = makePart(drawing.name);
    parts.push(part);
    next.push({ partId: part.id, drawingId: id });
    last = part.id;
  }
  if (parts.length !== definition.parts.length)
    session.change({ ...definition, parts }, next);
  return last;
}

export function updatePart(session: RecipeSession, part: RecipePart) {
  const { definition } = session.getSnapshot();
  session.change({
    ...definition,
    parts: definition.parts.map((p) => (p.id === part.id ? part : p)),
  });
}

export function boundPart(
  view: View,
  partId: string,
  drawingId: string,
  projectId: string,
): RecipeBinding {
  const active = view.bindings.find((b) => b.partId === partId);
  if (active) return { ...active, drawingId };
  const source = view.definition.source;
  const original = source?.bindings.find((b) => b.partId === partId);
  if (!original) return { partId, drawingId };
  if ((original.projectId ?? source?.projectId) === projectId) {
    const link = { ...original, partId, drawingId };
    delete link.projectId;
    return link;
  }
  // Empty selections are local to the form. Only a deliberate choice can
  // reuse a controller or parameter from another project, even with equal ids.
  return {
    partId,
    drawingId,
    ...(original?.parameterId ? { parameterId: "" } : {}),
    ...(original?.parentId ? { parentId: "" } : {}),
  };
}
export function PartFields({
  session,
  view,
  model,
  active,
  select,
  draw,
}: {
  model: ProjectModel;
  active?: string | undefined;
  select: (id: string) => void;
  draw: () => void;
} & Edit) {
  const { definition: recipe, bindings } = view;
  const item = recipe.parts.find((p) => p.id === active),
    link = bindings.find((b) => b.partId === active);
  const drawings = model.drawItems ?? [];
  const available = drawings.filter(
    (d) => !bindings.some((b) => b.drawingId === d.id),
  );
  const capacity = recipeLimits.parts - recipe.parts.length;
  const unbound = recipe.parts.filter(
    (p) =>
      !bindings.some(
        (b) => b.partId === p.id && drawings.some((d) => d.id === b.drawingId),
      ),
  );
  const matches = unbound.flatMap((p) => {
    const byName = drawings.filter((d) => d.name === p.label);
    const d = byName[0];
    return d &&
      byName.length === 1 &&
      available.includes(d) &&
      recipe.parts.filter((q) => q.label === p.label).length === 1
      ? [boundPart(view, p.id, d.id, model.projectId)]
      : [];
  });
  const match = () => {
    const combined = [
      ...bindings.filter((b) => !matches.some((m) => m.partId === b.partId)),
      ...matches,
    ];
    session.bind(combined);
    select(
      unbound.find((p) => !matches.some((m) => m.partId === p.id))?.id ??
        matches[0]!.partId,
    );
  };
  const add = (ids: string[]) => {
    const id = linkParts(session, model, ids);
    if (id) select(id);
  };
  const configure = (fields: Partial<RecipePart>) => {
    if (item) updatePart(session, { ...item, ...fields });
  };
  function bind(key: "drawingId" | "parentId" | "parameterId", value: string) {
    if (!item) return;
    const next = bindings.filter((b) => b.partId !== item.id);
    const record: RecipeBinding = boundPart(
      view,
      item.id,
      link?.drawingId ?? "",
      model.projectId,
    );
    if (value) record[key] = value;
    else if (key === "drawingId") record.drawingId = "";
    else delete record[key];
    if (record.drawingId) next.push(record);
    session.bind(next);
    if (key === "drawingId") select(item.id);
  }
  function remove() {
    if (!item) return;
    const parts = recipe.parts.filter((p) => p !== item);
    const steps = recipe.steps.map((s) => {
      if (!s.parts?.includes(item.id)) return s;
      const targets = s.parts.filter((id) => id !== item.id);
      if (targets.length) return { ...s, parts: targets };
      return null;
    });
    const kept = steps.filter((s) => s !== null);
    const removed = recipe.steps.filter(
      (s) => !kept.some((k) => s.id === k.id),
    );
    if (
      removed.length &&
      !window.confirm(
        "此部件有 " +
          removed.length +
          " 个专用步骤，移除部件也将移除这些步骤和对它们的依赖。继续吗？",
      )
    )
      return;
    session.change(
      {
        ...recipe,
        parts,
        steps: kept.map((s) => ({
          ...s,
          dependsOn: s.dependsOn.filter(
            (id) => !removed.some((r) => r.id === id),
          ),
        })),
      },
      bindings.filter((b) => b.partId !== item.id),
    );
    select(parts[0]?.id ?? "");
  }
  const title = (d: { name: string; id: string }) =>
    d.name +
    " · " +
    (d.id.length > 15 ? d.id.slice(0, 6) + "…" + d.id.slice(-6) : d.id);
  const outline = item?.outline;
  return (
    <div className="recipe-rail recipe-parts">
      <div className="recipe-row">
        <h3>
          部件绑定{" "}
          <small>
            {recipe.parts.length - unbound.length} / {recipe.parts.length}
          </small>
        </h3>
        <button
          disabled={!capacity || !available.length}
          onClick={() => add(available.slice(0, capacity).map((d) => d.id))}
        >
          {capacity < available.length
            ? "添加前 " + capacity + " 个"
            : "全部添加"}
        </button>
      </div>
      <select
        aria-label="添加绘画"
        value=""
        disabled={!capacity || !available.length}
        onChange={(e) => add([e.target.value])}
      >
        <option value="" disabled>
          {!drawings.length
            ? "请先应用导入的绘画"
            : available.length
              ? "＋ 选择绘画加入批次"
              : "已加入全部绘画"}
        </option>
        {available.map((d) => (
          <option key={d.id} title={d.id} value={d.id}>
            {title(d)}
          </option>
        ))}
      </select>
      {unbound.length > 0 && (
        <div className="recipe-options">
          {!!matches.length && (
            <button onClick={match}>按名称匹配 {matches.length} 个部件</button>
          )}
          <small>为原有部件选择对应绘画。重名部件请按标识手动绑定。</small>
        </div>
      )}
      <div className="recipe-part-list">
        {recipe.parts.map((p, i) => {
          const target = bindings.find((b) => b.partId === p.id);
          const drawing = drawings.find((d) => d.id === target?.drawingId);
          const missing = target?.parameterId === "" || target?.parentId === "";
          return (
            <button
              key={p.id}
              aria-pressed={active === p.id}
              data-invalid={view.badPart === p.id || !drawing || missing}
              onClick={() => select(p.id)}
            >
              <b>{String(i + 1).padStart(2, "0")}</b>
              <span>
                {p.label || "未命名"}
                <small>
                  {drawing
                    ? missing
                      ? "请核对驱动参数或父控制"
                      : title(drawing)
                    : "请选择对应绘画"}
                </small>
              </span>
              <em>×{p.gain}</em>
            </button>
          );
        })}
      </div>
      {!item ? (
        <p>
          从画面点选绘画，或从上方添加部件。每个部件可使用不同的转轴和幅度。
        </p>
      ) : (
        <>
          <div className="recipe-row">
            <h3>当前部件</h3>
            <button onClick={remove}>移除部件</button>
          </div>
          <label>
            部件名称
            <input
              maxLength={120}
              value={item.label}
              onChange={(e) => configure({ label: e.target.value })}
            />
          </label>
          <label>
            对应绘画
            <select
              value={link?.drawingId ?? ""}
              onChange={(e) => bind("drawingId", e.target.value)}
            >
              <option value="">选择当前工程中的绘画</option>
              {link && !drawings.some((d) => d.id === link.drawingId) && (
                <option disabled value={link.drawingId}>
                  原绘画已移除
                </option>
              )}
              {drawings.map((d) => (
                <option
                  key={d.id}
                  title={d.id}
                  value={d.id}
                  disabled={
                    d.id !== link?.drawingId &&
                    bindings.some((b) => b.drawingId === d.id)
                  }
                >
                  {title(d)}
                </option>
              ))}
            </select>
          </label>
          <label>
            驱动参数
            <select
              disabled={!link}
              value={link?.parameterId === "" ? "?" : (link?.parameterId ?? "")}
              onChange={(e) => bind("parameterId", e.target.value)}
            >
              {link?.parameterId === "" && (
                <option value="?" disabled>
                  请重新选择驱动参数
                </option>
              )}
              <option value="">关键形共用新参数 · {recipe.driverName}</option>
              {link?.parameterId &&
                !model.parameters.some((o) => o.id === link.parameterId) && (
                  <option disabled value={link.parameterId}>
                    参数已移除
                  </option>
                )}
              {model.parameters.map((p) => (
                <option key={p.id} value={p.id} title={p.id}>
                  {title(p)}
                </option>
              ))}
            </select>
          </label>
          <label>
            已有父控制
            <select
              disabled={!link}
              value={link?.parentId === "" ? "?" : (link?.parentId ?? "")}
              onChange={(e) => bind("parentId", e.target.value)}
            >
              {link?.parentId === "" && (
                <option value="?" disabled>
                  请重新选择父控制
                </option>
              )}
              <option value="">沿用当前层级</option>
              {link?.parentId &&
                !model.controllers?.some((o) => o.id === link.parentId) && (
                  <option disabled value={link.parentId}>
                    控制已移除
                  </option>
                )}
              {model.controllers?.map((p) => (
                <option key={p.id} value={p.id} title={p.id}>
                  {title(p)}
                </option>
              ))}
            </select>
          </label>
          {link?.parentId && (
            <small>
              插入新控制时接入所选父级。已有网格可用“绑定已有控制”直接改绑。
            </small>
          )}
          <NumberField
            name="摆动与变形幅度倍数"
            min={-100}
            max={100}
            value={item.gain}
            change={(gain) => configure({ gain })}
          />
          <div className="recipe-pair">
            {([0, 1] as const).map((i) => (
              <NumberField
                key={i}
                name={i ? "转轴 Y (%)" : "转轴 X (%)"}
                min={0}
                max={100}
                value={item.pivot[i] * 100}
                change={(n) => {
                  const pivot: Vec2 = [...item.pivot];
                  pivot[i] = n / 100;
                  configure({ pivot });
                }}
              />
            ))}
          </div>
          <div className="recipe-row">
            <small>原图轮廓 · {outline?.length ?? 0} 个点</small>
            <button disabled={!link} onClick={draw}>
              编辑轮廓
            </button>
          </div>
          {!!outline?.length && (
            <details>
              <summary>轮廓坐标 (%)</summary>
              {outline.map(([x, y], index) => (
                <div key={index} className="recipe-pair">
                  {[x, y].map((n, i) => (
                    <NumberField
                      key={i}
                      name={index + 1 + (i ? " Y" : " X")}
                      min={0}
                      max={100}
                      value={n * 100}
                      change={(v) => {
                        const points = structuredClone(outline);
                        points[index]![i] = v / 100;
                        configure({ outline: points });
                      }}
                    />
                  ))}
                </div>
              ))}
            </details>
          )}
        </>
      )}
    </div>
  );
}

const summary = (step: RecipeStep) => {
  switch (step.station) {
    case "mesh.grid":
    case "control.warp":
      return step.columns + " × " + step.rows;
    case "mesh.contour":
      return "边长 " + step.spacing + " px";
    case "key.swing":
      return "±" + step.degrees + "°";
    case "key.bend":
      return step.offset.join(", ") + " px";
    case "key.opacity":
      return step.low + " → " + step.high;
    case "control.attach":
      return step.preserve ? "保持姿态" : "直接绑定";
    case "control.rotate":
      return "按部件转轴";
    case "check.pose":
      return step.samples + " 个采样";
  }
};

function Options({
  step,
  recipe,
  change,
}: {
  step: RecipeStep;
  recipe: StationRecipe;
  change: (s: RecipeStep) => void;
}) {
  const patch = (values: Partial<RecipeStep>) =>
    change({ ...step, ...values } as RecipeStep);
  return (
    <div className="recipe-options">
      {(step.station === "mesh.grid" || step.station === "control.warp") && (
        <div className="recipe-pair">
          <NumberField
            name="列数"
            min={2}
            integer
            value={step.columns}
            change={(columns) => patch({ columns })}
          />
          <NumberField
            name="行数"
            min={2}
            integer
            value={step.rows}
            change={(rows) => patch({ rows })}
          />
        </div>
      )}
      {step.station === "mesh.contour" && (
        <>
          <NumberField
            name="最大边长 (px)"
            min={0.25}
            value={step.spacing}
            change={(spacing) => patch({ spacing })}
          />
          <label className="recipe-check">
            <input
              type="checkbox"
              checked={step.pinBoundary}
              onChange={(e) => patch({ pinBoundary: e.target.checked })}
            />
            固定轮廓顶点
          </label>
          <small>在部件绑定中编辑原图轮廓。</small>
        </>
      )}
      {step.station === "control.attach" && (
        <label className="recipe-check">
          <input
            type="checkbox"
            checked={step.preserve}
            onChange={(e) => patch({ preserve: e.target.checked })}
          />
          保持当前姿态
        </label>
      )}
      {step.station === "key.swing" && (
        <NumberField
          name="摆动角度 (°)"
          value={step.degrees}
          change={(degrees) => patch({ degrees })}
        />
      )}
      {step.station === "key.bend" && (
        <div className="recipe-pair">
          <NumberField
            name="顶部 X 位移"
            value={step.offset[0]}
            change={(x) => patch({ offset: [x, step.offset[1]] })}
          />
          <NumberField
            name="顶部 Y 位移"
            value={step.offset[1]}
            change={(y) => patch({ offset: [step.offset[0], y] })}
          />
        </div>
      )}
      {step.station === "key.opacity" && (
        <div className="recipe-pair">
          <NumberField
            name="起始透明度"
            min={0}
            max={1}
            value={step.low}
            change={(low) => patch({ low })}
          />
          <NumberField
            name="结束透明度"
            min={0}
            max={1}
            value={step.high}
            change={(high) => patch({ high })}
          />
        </div>
      )}
      {step.station === "check.pose" && (
        <>
          <NumberField
            name="每部件采样数"
            min={2}
            max={256}
            integer
            value={step.samples}
            change={(samples) => patch({ samples })}
          />
          <label className="recipe-check">
            <input
              type="checkbox"
              checked={step.rejectFold}
              onChange={(e) => patch({ rejectFold: e.target.checked })}
            />
            发现面片翻转或压平时停止
          </label>
        </>
      )}
      <label>
        执行条件
        <select
          value={step.when ?? "always"}
          onChange={(e) =>
            patch({ when: e.target.value as NonNullable<RecipeStep["when"]> })
          }
        >
          <option value="always">始终执行</option>
          <option value="without-mesh">只处理未布网的部件</option>
          <option value="with-mesh">只处理已有网格的部件</option>
        </select>
      </label>
      {!!recipe.parts.length && (
        <details>
          <summary>目标部件 · {step.parts?.length ?? "全部"}</summary>
          <label className="recipe-check">
            <input
              type="checkbox"
              checked={!step.parts}
              onChange={(e) => {
                const next = { ...step };
                if (e.target.checked) delete next.parts;
                else next.parts = [recipe.parts[0]!.id];
                change(next);
              }}
            />
            全部部件
          </label>
          {recipe.parts.map((p, i) => (
            <label key={p.id} className="recipe-check">
              <input
                type="checkbox"
                disabled={
                  (step.parts?.length === 1 && step.parts.includes(p.id)) ||
                  recipe.parts.length === 1
                }
                checked={!step.parts || step.parts.includes(p.id)}
                onChange={(e) => {
                  const ids = step.parts ?? recipe.parts.map((p) => p.id);
                  patch({
                    parts: e.target.checked
                      ? [...ids, p.id]
                      : ids.filter((id) => id !== p.id),
                  });
                }}
              />
              {i + 1} · {p.label}
            </label>
          ))}
        </details>
      )}
      {recipe.steps.length > 1 && (
        <details>
          <summary>前置步骤 · {step.dependsOn.length || "无"}</summary>
          {recipe.steps.map(
            (s, i) =>
              s !== step && (
                <label className="recipe-check" key={s.id}>
                  <input
                    type="checkbox"
                    checked={step.dependsOn.includes(s.id)}
                    onChange={(e) => {
                      patch({
                        dependsOn: e.target.checked
                          ? [...step.dependsOn, s.id]
                          : step.dependsOn.filter((id) => id !== s.id),
                      });
                    }}
                  />
                  {i + 1} · {stationLabels[s.station]}
                </label>
              ),
          )}
        </details>
      )}
    </div>
  );
}

const guidance: Record<StationId, string> = {
  "mesh.grid": "按行列为绘画建立网格，已有网格会跳过。",
  "mesh.contour": "沿原图轮廓布网，可固定边界。",
  "control.rotate": "在网格上插入控制，绕部件转轴旋转。",
  "control.warp": "为网格建立覆盖原图的变形笼。",
  "control.attach": "把网格绑定到所选父控制，可保持当前姿态。",
  "key.swing": "控制旋转角。由驱动参数、角度和幅度倍数决定。",
  "key.bend": "驱动变形笼顶部，底部保持原位。",
  "key.opacity": "用参数控制网格透明度。",
  "check.pose": "检查网格的范围、面片翻转与压平。",
};
function Available({
  view,
  model,
  part,
  add,
}: {
  view: View;
  model: ProjectModel;
  part?: RecipePart | undefined;
  add: (s: RecipeStep) => void;
}) {
  const [open, setOpen] = useState(false);
  const [showAll, show] = useState(false);
  const { definition: recipe, bindings, stations } = view;
  const link = bindings.find((b) => b.partId === part?.id);
  const entries = useMemo(() => {
    if (!open || !part || !link) return [];
    // Once bindings are complete, include effects of other parts on shared
    // controls and the common budget when proposing a single-part step.
    const complete = recipe.parts.every((p) =>
      bindings.some(
        (b) => b.partId === p.id && b.parameterId !== "" && b.parentId !== "",
      ),
    );
    const copy: StationRecipe = complete
      ? { ...recipe }
      : {
          ...recipe,
          parts: [part],
          steps: recipe.steps.map((s) => {
            const one = {
              ...s,
              enabled: s.enabled && (!s.parts || s.parts.includes(part.id)),
            };
            delete one.parts;
            return one;
          }),
        };
    delete copy.source;
    let id = "preview";
    while (copy.steps.some((s) => s.id === id)) id += ".";
    return stations.map((station) => {
      const step = { ...newStep(station, id), parts: [part.id] };
      try {
        const plan = planRecipe(
          { ...copy, steps: [...copy.steps, step] },
          complete ? bindings : [link],
          model,
        );
        if (plan.operations.some((op) => op.stepId === id)) return { station };
        return { station, reason: "部件已布网，加入后会跳过。" };
      } catch (e) {
        const message = e instanceof Error ? e.message : "请先核对已有步骤";
        return {
          station,
          reason: message.replace(
            part.label + " · " + stationLabels[station] + " · ",
            "",
          ),
        };
      }
    });
  }, [open, part, link, bindings, recipe, stations, model]);
  const available = entries.filter((item) => !item.reason);
  const chosen = showAll ? entries : available;
  return (
    <details
      className="recipe-catalog"
      onToggle={(e) => setOpen(e.currentTarget.open)}
    >
      <summary>工位目录{part ? " · " + part.label : ""}</summary>
      {!link || !part ? (
        <p>请绑定绘画以查看适用工位。</p>
      ) : recipe.steps.length >= recipeLimits.steps ? (
        <p>配方已达 {recipeLimits.steps} 步。</p>
      ) : (
        <div className="recipe-options">
          <small>
            按此部件完成已有步骤后的状态筛选。点选工位只加入当前部件。
          </small>
          <label className="recipe-check">
            <input
              type="checkbox"
              checked={showAll}
              onChange={(e) => show(e.target.checked)}
            />
            列出全部工位及条件 · {available.length} / {entries.length} 可用
          </label>
          {!chosen.length && (
            <small>当前没有可追加的工位，请展开全部条件核对。</small>
          )}
          {chosen.map(({ station, reason }) => (
            <button
              key={station}
              type="button"
              disabled={!!reason}
              aria-label={"为当前部件添加" + stationLabels[station]}
              onClick={() => add({ ...newStep(station), parts: [part.id] })}
            >
              <span>
                {stationLabels[station]}{" "}
                <small>
                  v{stationVersion} ·{" "}
                  {station === "check.pose" ? "检查" : "制作"}
                </small>
              </span>
              <small>{reason ?? guidance[station]}</small>
            </button>
          ))}
        </div>
      )}
    </details>
  );
}

export function Steps({
  view,
  session,
  model,
  part,
}: Edit & { model: ProjectModel; part: RecipePart | undefined }) {
  const recipe = view.definition;
  const [active, expand] = useState<string | null>(null);
  useEffect(() => {
    if (view.badStep) expand(view.badStep);
  }, [view.badStep]);
  const write = (steps: RecipeStep[]) => session.change({ ...recipe, steps });
  const add = (next: RecipeStep) => {
    write([...recipe.steps, next]);
    expand(next.id);
  };
  const setBudget = (key: keyof StationRecipe["budget"], value: number) =>
    session.change({ ...recipe, budget: { ...recipe.budget, [key]: value } });
  return (
    <div className="recipe-rail recipe-steps">
      <div className="recipe-row">
        <h3>
          制作步骤{" "}
          <small>
            {recipe.steps.filter((s) => s.enabled).length} /{" "}
            {recipe.steps.length}
          </small>
        </h3>
      </div>
      <label>
        共享参数名称
        <input
          value={recipe.driverName}
          maxLength={120}
          onChange={(e) =>
            session.change({ ...recipe, driverName: e.target.value })
          }
        />
      </label>
      <div className="recipe-step-list">
        {recipe.steps.map((step, i) => {
          const name = stationLabels[step.station],
            open = active === step.id;
          const change = (next: RecipeStep) =>
            write(recipe.steps.map((s) => (s === step ? next : s)));
          const move = (offset: number) => {
            const order = recipe.steps.slice();
            order.splice(i, 1);
            order.splice(i + offset, 0, step);
            write(order);
          };
          return (
            <div
              key={step.id}
              className="recipe-step"
              data-off={!step.enabled}
              data-invalid={view.badStep === step.id}
            >
              <div className="recipe-row">
                <input
                  aria-label={"启用 " + name + " " + (i + 1)}
                  type="checkbox"
                  checked={step.enabled}
                  onChange={(e) =>
                    change({ ...step, enabled: e.target.checked })
                  }
                />
                <button
                  className="recipe-step-title"
                  aria-expanded={open}
                  onClick={() => expand(open ? null : step.id)}
                >
                  <span>
                    {i + 1} · {name}
                  </span>
                  <small>
                    {step.enabled ? summary(step) : "已跳过"}
                    {step.parts ? " · " + step.parts.length + " 个部件" : ""}
                  </small>
                </button>
                <button
                  aria-label={"上移 " + name + " " + (i + 1)}
                  onClick={() => move(-1)}
                  disabled={!i}
                >
                  ↑
                </button>
                <button
                  aria-label={"下移 " + name + " " + (i + 1)}
                  onClick={() => move(1)}
                  disabled={i === recipe.steps.length - 1}
                >
                  ↓
                </button>
              </div>
              {open && (
                <>
                  <Options step={step} recipe={recipe} change={change} />
                  <div className="recipe-row">
                    <small>v{step.version}</small>
                    <button
                      onClick={() => {
                        const copy = { ...step, id: crypto.randomUUID() };
                        const steps = recipe.steps.slice();
                        steps.splice(i + 1, 0, copy);
                        write(steps);
                        expand(copy.id);
                      }}
                      disabled={recipe.steps.length >= recipeLimits.steps}
                    >
                      复制步骤
                    </button>
                    <button
                      onClick={() =>
                        write(
                          recipe.steps
                            .filter((s) => s !== step)
                            .map((s) => ({
                              ...s,
                              dependsOn: s.dependsOn.filter(
                                (id) => id !== step.id,
                              ),
                            })),
                        )
                      }
                    >
                      移除步骤
                    </button>
                  </div>
                </>
              )}
            </div>
          );
        })}
      </div>
      <select
        aria-label="添加工位"
        value=""
        disabled={
          !view.stations.length || recipe.steps.length >= recipeLimits.steps
        }
        onChange={(e) => {
          add(newStep(e.target.value as StationId));
        }}
      >
        <option disabled value="">
          ＋ 为全部部件添加工位
        </option>
        {view.stations.map((id) => (
          <option value={id} key={id}>
            {stationLabels[id]}
          </option>
        ))}
      </select>
      <Available {...{ view, part, model, add }} />
      <details className="recipe-budget">
        <summary>执行预算</summary>
        <div className="recipe-pair">
          {(
            ["maxOperations", "maxVertices", "maxSamples", "timeoutMs"] as const
          ).map((k, i) => (
            <NumberField
              key={k}
              integer
              min={1}
              name={["部件操作数", "网格顶点数", "姿态采样数", "时限 (ms)"][i]!}
              value={recipe.budget[k]}
              change={(n) => setBudget(k, n)}
            />
          ))}
        </div>
      </details>
      <small>先执行前置步骤，其余按列表顺序。跳过的步骤不会创建对象。</small>
    </div>
  );
}
