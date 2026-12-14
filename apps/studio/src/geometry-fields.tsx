import { useState } from "react";
import type {
  Controller,
  GeometryEdit,
  KeyTarget,
  Mesh,
  Vec2,
} from "@riloom/contracts";

export type GeometryObject = Controller | Mesh;
export type Commit = (edits: GeometryEdit | GeometryEdit[]) => boolean;
export type Inform = (message: string) => void;
export const targetNames: Record<KeyTarget, string> = {
  vertices: "顶点位移",
  nodes: "节点位移",
  pivot: "旋转中心",
  translation: "平移",
  angle: "展开角",
  opacity: "透明度",
  drawOrder: "绘制层号",
};
export function replace(o: GeometryObject): GeometryEdit {
  return "drawItemId" in o
    ? { op: "replaceMesh", mesh: o }
    : { op: "replaceController", controller: o };
}
export function Field({
  name,
  value,
  onValue,
  min,
  max,
  step = "any",
  disabled = false,
}: {
  name: string;
  value: number;
  onValue: (value: number) => boolean | void;
  min?: number;
  max?: number;
  step?: number | "any";
  disabled?: boolean;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  return (
    <label>
      {name}
      <input
        type="number"
        min={min}
        max={max}
        step={step}
        disabled={disabled}
        required
        value={draft ?? String(value)}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={(event) => {
          const node = event.currentTarget;
          if (draft === null) return;
          if (!node.checkValidity()) {
            node.reportValidity();
            return;
          }
          const x = node.valueAsNumber;
          if (x === value || onValue(x) !== false) setDraft(null);
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            event.currentTarget.blur();
          }
          if (event.key === "Escape") {
            event.stopPropagation();
            event.preventDefault();
            setDraft(null);
          }
        }}
      />
    </label>
  );
}
export function Pair({
  name,
  value,
  onValue,
  uv = false,
  positive = false,
  disabled = false,
}: {
  name: string;
  value: Vec2;
  onValue: (v: Vec2) => boolean | void;
  uv?: boolean;
  positive?: boolean;
  disabled?: boolean;
}) {
  return (
    <div className="geo-pair">
      {([0, 1] as const).map((i) => (
        <Field
          key={i}
          name={name + " " + (uv ? ["U", "V"][i] : ["X", "Y"][i])}
          disabled={disabled}
          {...(uv
            ? { min: 0, max: 1 }
            : positive
              ? { min: Number.MIN_VALUE }
              : {})}
          value={value[i]}
          onValue={(v) => {
            const updated: Vec2 = [...value];
            updated[i] = v;
            return onValue(updated);
          }}
        />
      ))}
    </div>
  );
}
export function IndexField({
  name,
  index,
  count,
  onSelect,
}: {
  name: string;
  index: number;
  count: number;
  onSelect: (v: number) => void;
}) {
  return (
    <div className="geo-index">
      <button
        type="button"
        aria-label={"上一个" + name}
        disabled={!index}
        onClick={() => onSelect(index - 1)}
      >
        −
      </button>
      <label>
        {name}
        <input
          type="number"
          aria-label={name + "序号"}
          min={0}
          max={count - 1}
          step={1}
          value={index}
          onChange={(e) => {
            if (e.target.validity.valid && e.target.value)
              onSelect(e.target.valueAsNumber);
          }}
        />
      </label>
      <small>共 {count}</small>
      <button
        type="button"
        aria-label={"下一个" + name}
        disabled={index >= count - 1}
        onClick={() => onSelect(index + 1)}
      >
        ＋
      </button>
    </div>
  );
}
export function GridSize({
  columns,
  rows,
  setColumns,
  setRows,
}: {
  columns: number;
  rows: number;
  setColumns: (n: number) => void;
  setRows: (n: number) => void;
}) {
  return (
    <div className="geo-pair">
      <Field
        name="列数"
        min={2}
        step={1}
        max={131072}
        value={columns}
        onValue={setColumns}
      />
      <Field
        name="行数"
        min={2}
        step={1}
        max={131072}
        value={rows}
        onValue={setRows}
      />
    </div>
  );
}
export function StructuredInput<T>({
  title,
  value,
  save,
  inform,
}: {
  title: string;
  value: T;
  save: (data: T) => boolean;
  inform: Inform;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);
  return (
    <details
      onToggle={(event) => setExpanded(event.currentTarget.open)}
      className="geo-block"
    >
      <summary>{title}</summary>
      {expanded && (
        <>
          <textarea
            rows={10}
            spellCheck={false}
            aria-label={title}
            value={draft ?? JSON.stringify(value, null, 2)}
            onChange={(event) => setDraft(event.target.value)}
          />
          <div className="geo-row">
            <button
              disabled={draft === null}
              onClick={() => {
                try {
                  const data: unknown = JSON.parse(draft!);
                  if (
                    data === null ||
                    typeof data !== "object" ||
                    Array.isArray(data)
                  )
                    throw new Error();
                  if (save(data as T)) setDraft(null);
                } catch {
                  inform("请提供有效的 JSON 对象，修正后重新准备。");
                }
              }}
            >
              校验并写入草稿
            </button>
            <button
              onClick={() => {
                setDraft(null);
                inform("");
              }}
            >
              重置输入
            </button>
          </div>
        </>
      )}
    </details>
  );
}
