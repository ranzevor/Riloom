import { useMemo, useState, useSyncExternalStore } from "react";
import type { ProjectModel } from "@riloom/contracts";
import type { Editor } from "./editor.js";
import { projectTrial, type Trial } from "./preview-session.js";

type Inputs = {
  editor: Editor;
  model: ProjectModel;
  resetLabel?: string;
  local?: Trial | null;
  onChange?: () => void;
};

export function useTrial(
  editor: Editor,
  model: ProjectModel,
  local?: Trial | null,
) {
  const session = editor.preview;
  const shared = useSyncExternalStore(session.subscribe, session.trial);
  const trial = local ?? shared;
  const parameters = model.parameters;
  const projected = useMemo(
    () => projectTrial(trial, { parameters }),
    [trial, parameters],
  );
  return { ...projected, trial };
}

export function TrialBar({
  editor,
  model,
  resetLabel = "复位试姿",
  local,
  onChange,
}: Inputs) {
  const session = editor.preview;
  const { trial, issues, pose } = useTrial(editor, model, local);
  if (!model.parameters.length && !trial.axes.length) return null;
  return (
    <>
      {!local && (
        <div className="trial-toolbar">
          <strong>{trial.enabled ? "联动试姿" : "本版原值"}</strong>
          {trial.axes.length ? (
            <>
              <button
                type="button"
                onClick={() => {
                  session.toggle();
                  onChange?.();
                }}
              >
                {trial.enabled ? "暂看原值" : "恢复试姿"}
              </button>
              <button
                type="button"
                onClick={() => {
                  session.reset();
                  onChange?.();
                }}
              >
                {resetLabel}
              </button>
            </>
          ) : (
            <button
              type="button"
              title="用当前各轴的值对照其他版本"
              onClick={() => {
                session.adjust(model, {}, { replace: true });
                onChange?.();
              }}
            >
              锁定试姿
            </button>
          )}
        </div>
      )}
      {issues.length > 0 && (
        <div className="trial-warning" role="status">
          <strong>部分参数无法同步</strong>
          <ul>
            {issues.map((text, i) => (
              <li key={i}>{text}</li>
            ))}
          </ul>
          <button
            type="button"
            title="舍弃本版缺失的参数，无法使用的坐标改用本版数值"
            onClick={() => {
              session.adjust(model, pose, { replace: true });
              onChange?.();
            }}
          >
            按本版更新试姿
          </button>
        </div>
      )}
    </>
  );
}

export function TrialPanel({
  editor,
  model,
  resetLabel,
  geometry = false,
  local = null,
  onChange,
}: Inputs & { geometry?: boolean }) {
  const { pose, trial } = useTrial(editor, model, local);
  const [filter, setFilter] = useState("");
  const parameters = model.parameters;
  if (!parameters.length && !trial.axes.length) return null;
  const counts = new Map<string, number>();
  for (const p of parameters) counts.set(p.name, (counts.get(p.name) ?? 0) + 1);
  const find = parameters.length > 6 ? filter.trim().toLowerCase() : "";
  const visible = parameters.filter(
    (p) =>
      !find ||
      [p.name, p.id, p.unit].some((text) => text.toLowerCase().includes(find)),
  );
  return (
    <section className="trial-panel" aria-label="联动试姿">
      <TrialBar
        editor={editor}
        model={model}
        local={local}
        {...(resetLabel ? { resetLabel } : {})}
        {...(onChange ? { onChange } : {})}
      />
      <small>
        {local
          ? "调节参数后，试姿将跨工位保留。"
          : "试调只改变预览，跨工位保留。"}
      </small>
      {parameters.length > 6 && (
        <input
          className="trial-search"
          aria-label="查找试姿参数"
          type="search"
          value={filter}
          placeholder="查找参数或单位"
          onChange={(e) => setFilter(e.target.value)}
        />
      )}
      {find && !visible.length && <p>没有匹配的参数。</p>}
      {visible.map((p) => {
        const value = pose[p.id] ?? p.value;
        const label =
          (counts.get(p.name) ?? 0) > 1 ? p.name + " · " + p.id : p.name;
        const available =
          Number.isFinite(value) &&
          Number.isFinite(p.min) &&
          Number.isFinite(p.max) &&
          p.min < p.max;
        const set = (n: number) => {
          editor.preview.adjust(model, { [p.id]: n }, { from: local });
          onChange?.();
        };
        return (
          <div className="trial-axis" key={p.id}>
            <span title={label + "  ·  " + p.min + " … " + p.max}>
              {label}
              {p.unit && <small> {p.unit}</small>}
            </span>
            <input
              type="range"
              aria-label={geometry ? label + " 预览" : "试调 " + label}
              disabled={!available}
              min={p.min}
              max={p.max}
              step="any"
              value={Number.isFinite(value) ? value : 0}
              onChange={(e) => set(e.currentTarget.valueAsNumber)}
            />
            <input
              type="number"
              aria-label={geometry ? label : "预览值 " + label}
              disabled={!available}
              step="any"
              min={p.min}
              max={p.max}
              key={JSON.stringify([value, p.min, p.max])}
              defaultValue={Number.isFinite(value) ? value : ""}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  e.preventDefault();
                  e.stopPropagation();
                  e.currentTarget.value = String(value);
                }
                if (e.key === "Enter" || e.key === "Escape") {
                  e.preventDefault();
                  e.currentTarget.blur();
                }
              }}
              onBlur={(e) => {
                const node = e.currentTarget;
                if (!node.value || !node.validity.valid)
                  node.value = String(value);
                else if (node.valueAsNumber !== value) set(node.valueAsNumber);
              }}
            />
          </div>
        );
      })}
    </section>
  );
}
