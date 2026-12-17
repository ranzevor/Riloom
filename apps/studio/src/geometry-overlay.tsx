import { useRef, type PointerEvent } from "react";
import { parseOutline, type Outline } from "./create-mesh.js";
import type { Inform } from "./geometry-fields.js";
import type { Asset, Triangle, Vec2 } from "@riloom/contracts";
import type { ViewTransform } from "@riloom/renderer";
import { orient } from "@riloom/core";

type Drag = { index: number; pointer: number; offset: Vec2; start: Vec2 };
type Props = {
  view: ViewTransform;
  points: Vec2[];
  faces: Triangle[];
  index: number;
  face: number;
  select: (i: number) => void;
  selectFace: (i: number) => void;
  pickAt: (x: number, y: number) => void;
  step: (i: number, world: Vec2, commit: boolean) => void;
  cancel: () => void;
  label: string;
  editable: boolean;
  rotation: boolean;
  pinned: readonly number[];
};
function coordinates(
  view: ViewTransform,
  event: PointerEvent<SVGSVGElement>,
): Vec2 {
  const bounds = event.currentTarget.getBoundingClientRect();
  return [
    (((event.clientX - bounds.left) * view.width) / bounds.width - view.x) /
      view.scale,
    (((event.clientY - bounds.top) * view.height) / bounds.height - view.y) /
      view.scale,
  ];
}

export function GeometryOverlay({
  view,
  points,
  faces,
  index,
  face,
  select,
  selectFace,
  pickAt,
  step,
  cancel,
  label,
  editable,
  rotation,
  pinned,
}: Props) {
  const locked = new Set(pinned);
  const drag = useRef<Drag | null>(null);
  const screen = points.map(
    ([x, y]) => [view.x + x * view.scale, view.y + y * view.scale] as Vec2,
  );
  const selected = screen[index];
  function pick(event: PointerEvent<SVGSVGElement>) {
    if (drag.current || event.button !== 0) return;
    if (event.altKey) {
      pickAt(event.clientX, event.clientY);
      return;
    }
    const p = coordinates(view, event);
    const scale =
      view.width /
      event.currentTarget.getBoundingClientRect().width /
      view.scale;
    let nearest = -1,
      best = 13 * scale;
    for (const [i, v] of points.entries()) {
      const distance = Math.hypot(p[0] - v[0], p[1] - v[1]);
      if (distance < best || (distance === best && index === i)) {
        nearest = i;
        best = distance;
      }
    }
    event.currentTarget.focus();
    if (nearest === -1) {
      for (let i = faces.length - 1; i >= 0; i--) {
        const [a, b, c] = faces[i]!.map((j) => points[j]!);
        if (!a || !b || !c) continue;
        const sign = orient(a, b, c);
        if (
          sign &&
          sign * orient(a, b, p) >= 0 &&
          sign * orient(b, c, p) >= 0 &&
          sign * orient(c, a, p) >= 0
        ) {
          selectFace(i);
          return;
        }
      }
      pickAt(event.clientX, event.clientY);
      return;
    }
    select(nearest);
    if (!editable) return;
    const start = points[nearest]!;
    drag.current = {
      pointer: event.pointerId,
      index: nearest,
      start,
      offset: [start[0] - p[0], start[1] - p[1]],
    };
    event.currentTarget.setPointerCapture(event.pointerId);
  }
  function move(event: PointerEvent<SVGSVGElement>, commit: boolean) {
    const d = drag.current;
    if (!d || d.pointer !== event.pointerId) return;
    const p = coordinates(view, event);
    const target: Vec2 = [p[0] + d.offset[0], p[1] + d.offset[1]];
    if (commit) drag.current = null;
    if (Math.hypot(target[0] - d.start[0], target[1] - d.start[1]) < 1e-10)
      cancel();
    else step(d.index, target, commit);
  }
  function abort() {
    if (!drag.current) return;
    drag.current = null;
    cancel();
  }
  function path(t: Triangle) {
    const [a, b, c] = t.map((i) => screen[i]);
    return a && b && c
      ? "M" + a.join(" ") + "L" + b.join(" ") + "L" + c.join(" ") + "Z"
      : "";
  }
  return (
    <svg
      className={"geo-overlay" + (editable ? " is-editable" : "")}
      tabIndex={0}
      role="application"
      aria-label={label}
      viewBox={"0 0 " + view.width + " " + view.height}
      preserveAspectRatio="none"
      onPointerDown={pick}
      onPointerMove={(e) => move(e, false)}
      onPointerUp={(e) => move(e, true)}
      onPointerCancel={abort}
      onLostPointerCapture={abort}
      onKeyDown={(event) => {
        if (event.key === "Escape" && drag.current) {
          event.preventDefault();
          event.stopPropagation();
          abort();
          return;
        }
        if (!editable || drag.current || !points[index]) return;
        const n = event.shiftKey ? 10 : 1;
        const [x, y] = points[index];
        const arrows: Record<string, Vec2> = {
          ArrowUp: [x, y - n],
          ArrowDown: [x, y + n],
          ArrowLeft: [x - n, y],
          ArrowRight: [x + n, y],
        };
        const p = arrows[event.key];
        if (!p) return;
        event.preventDefault();
        step(index, p, true);
      }}
    >
      {faces[face] && (
        <path className="geo-active-face" d={path(faces[face])} />
      )}
      <path className="geo-wire" d={faces.map(path).join("")} />
      {screen.length <= 1500 ? (
        screen.map(([x, y], i) => (
          <circle
            className={"geo-handle" + (locked.has(i) ? " geo-pin" : "")}
            key={i}
            cx={x}
            cy={y}
            r={4.5}
            data-index={i}
          />
        ))
      ) : (
        <path
          className="geo-points"
          d={screen.map((p) => "M" + p.join(" ") + "h.01").join("")}
        />
      )}
      {selected && (
        <g
          transform={"translate(" + selected.join(" ") + ")"}
          className="geo-active-handle"
        >
          {rotation && (
            <>
              <circle r={24} fill="none" />
              <path d="M-34 0H34M0 -34V34" />
            </>
          )}
          <circle r={7} fill="currentColor" />
          <text x={11} y={-10}>
            {rotation ? "中心" : index + (locked.has(index) ? " · 固定" : "")}
          </text>
        </g>
      )}
    </svg>
  );
}

export function OutlineOverlay({
  view,
  asset,
  outline,
  inform,
}: {
  view: ViewTransform;
  asset: Asset;
  outline: Outline;
  inform: Inform;
}) {
  const points = parseOutline(outline.text ?? "");
  const screen = (points ?? []).map(([x, y]) => [
    view.x + x * view.scale,
    view.y + y * view.scale,
  ]);
  return (
    <svg
      className="geo-overlay"
      viewBox={"0 0 " + view.width + " " + view.height}
      preserveAspectRatio="none"
      aria-label="源轮廓画布"
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        if (!points) {
          inform("请先修正轮廓坐标，再添加顶点。");
          return;
        }
        const [x, y] = coordinates(view, event);
        if (x < 0 || x > asset.width || y < 0 || y > asset.height) return;
        outline.setText(
          [...points, [Math.round(x), Math.round(y)]]
            .map((p) => p.join(", "))
            .join("\n"),
        );
        inform("");
      }}
    >
      <polygon
        className="geo-active-face"
        points={screen.map((p) => p.join(",")).join(" ")}
      />
      {screen.map(([x, y], i) => (
        <circle key={i} className="geo-handle" cx={x} cy={y} r={i ? 4 : 7} />
      ))}
    </svg>
  );
}
