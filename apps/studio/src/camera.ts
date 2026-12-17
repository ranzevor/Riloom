import {
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
  type PointerEvent,
} from "react";
import type { ProjectModel } from "@riloom/contracts";
import type { ViewTransform, ViewFrame } from "@riloom/renderer";
import { fit, type Camera, type PreviewSession } from "./preview-session.js";

interface Drag {
  pointer: number;
  x: number;
  y: number;
  dx: number;
  dy: number;
  bounds: ViewFrame;
  start: Camera;
}

export function useCamera(
  session: PreviewSession,
  canvas: ProjectModel["canvas"],
  local: boolean,
) {
  const shared = useSyncExternalStore(session.subscribe, session.camera);
  const [texture, setTexture] = useState<Camera>(fit);
  const [pan, setPan] = useState(false);
  const drag = useRef<Drag | null>(null);
  const camera = local ? texture : shared;
  const bounds = camera.frame ?? { left: 0, top: 0, ...canvas };
  function move(next: Camera) {
    if (local) setTexture(next);
    else session.move(next);
  }
  function scale(factor: number) {
    move({
      ...camera,
      zoom: Math.min(8, Math.max(0.25, camera.zoom * factor)),
    });
  }
  function focus(points: Iterable<[number, number]>) {
    let l = Infinity,
      r = -Infinity,
      t = Infinity,
      b = -Infinity;
    for (const [x, y] of points) {
      l = Math.min(l, x);
      r = Math.max(r, x);
      t = Math.min(t, y);
      b = Math.max(b, y);
    }
    if (!Number.isFinite(r - l) || !Number.isFinite(b - t)) return;
    // Match the project aspect ratio. The centre and effective zoom stay
    // identical even when two workstations give the canvas different shapes.
    const ratio =
      Math.max(
        Math.max(1, r - l) / canvas.width,
        Math.max(1, b - t) / canvas.height,
      ) * 1.5;
    const width = canvas.width * ratio,
      height = canvas.height * ratio;
    move({
      zoom: 1,
      frame: {
        left: l + (r - l - width) / 2,
        top: t + (b - t - height) / 2,
        width,
        height,
      },
    });
  }
  function shift(frame: ViewFrame, zoom: number, dx: number, dy: number) {
    move({
      zoom,
      frame: { ...frame, left: frame.left - dx, top: frame.top - dy },
    });
  }
  function start(e: PointerEvent<HTMLDivElement>, view: ViewTransform | null) {
    if (!view || drag.current || (e.button !== 1 && !(pan && e.button === 0)))
      return;
    // The toolbar may be portalled. Only the scene (including mesh handles)
    // is a drag surface. Capture before an edit gesture can start.
    if (
      !(e.target instanceof Element) ||
      !e.currentTarget.contains(e.target) ||
      e.target.closest(
        "button, input, select, .viewport-controls, .cpu-inspection, .viewport-message",
      )
    )
      return;
    const rect = e.currentTarget
      .querySelector("canvas")
      ?.getBoundingClientRect();
    if (!rect?.width || !rect.height) return;
    e.preventDefault();
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    e.currentTarget.querySelector("canvas")?.focus({ preventScroll: true });
    drag.current = {
      pointer: e.pointerId,
      x: e.clientX,
      y: e.clientY,
      dx: view.width / rect.width / view.scale,
      dy: view.height / rect.height / view.scale,
      bounds,
      start: camera,
    };
  }
  function tick(e: PointerEvent<HTMLDivElement>) {
    const d = drag.current;
    if (!d || d.pointer !== e.pointerId) return;
    e.stopPropagation();
    const dx = (e.clientX - d.x) * d.dx,
      dy = (e.clientY - d.y) * d.dy;
    shift(d.bounds, d.start.zoom, dx, dy);
    if (e.type === "pointerup") drag.current = null;
  }
  function cancel() {
    if (drag.current) move(drag.current.start);
    drag.current = null;
  }
  function keys(e: KeyboardEvent) {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const step = e.shiftKey ? 10 : 1;
    switch (e.key) {
      case "ArrowLeft":
        shift(bounds, camera.zoom, -step, 0);
        break;
      case "ArrowRight":
        shift(bounds, camera.zoom, step, 0);
        break;
      case "ArrowUp":
        shift(bounds, camera.zoom, 0, -step);
        break;
      case "ArrowDown":
        shift(bounds, camera.zoom, 0, step);
        break;
      case "+":
      case "=":
        scale(1.25);
        break;
      case "-":
        scale(0.8);
        break;
      case "0":
        move(fit);
        break;
      case "Escape":
        if (!pan && !drag.current) return;
        cancel();
        setPan(false);
        break;
      default:
        return;
    }
    e.stopPropagation();
    e.preventDefault();
  }
  return {
    camera,
    scale,
    focus,
    fit: () => move(fit),
    keys,
    pan,
    toggle: () => setPan((v) => !v),
    events: (view: ViewTransform | null) => ({
      onPointerDownCapture: (e: PointerEvent<HTMLDivElement>) => start(e, view),
      onPointerMoveCapture: tick,
      onPointerUpCapture: tick,
      onPointerCancelCapture: cancel,
      onLostPointerCapture: cancel,
    }),
  };
}
