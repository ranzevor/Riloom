import {
  useEffect,
  useRef,
  useState,
  type PointerEvent,
  type KeyboardEvent,
} from "react";
import type { Asset, BlobRef, PaintPoint } from "@riloom/contracts";
import { workingPixels } from "@riloom/core";
import type { PaintSession } from "./paint-session.js";

export type PaintLook = "source" | "selection" | "final" | "difference";
export type Region = "editable" | "protected";
export type Shape = { region: Region; points: PaintPoint[] };
export type Tool = "rectangle" | "polygon";
export function rectangle(x: number, y: number, width: number, height: number) {
  return [
    { x, y },
    { x: x + width, y },
    { x: x + width, y: y + height },
    { x, y: y + height },
  ];
}
function bounds(a: PaintPoint, b: PaintPoint) {
  return {
    x: Math.min(a.x, b.x),
    y: Math.min(a.y, b.y),
    width: Math.abs(b.x - a.x) + 1,
    height: Math.abs(b.y - a.y) + 1,
  };
}
const clamp = (n: number, max: number) => Math.min(Math.max(0, n), max - 1);
function sample(bytes: ArrayBuffer, at: number, depth: 8 | 16) {
  if (depth === 8) return [...new Uint8Array(bytes, 4 * at, 4)];
  const data = new DataView(bytes, 8 * at, 8);
  return [0, 2, 4, 6].map((n) => data.getUint16(n, true));
}

interface Props {
  session: Pick<PaintSession, "readBytes">;
  purpose?: string;
  cutLine?: PaintPoint[] | undefined;
  asset: Asset;
  look: PaintLook;
  overlay: BlobRef | Uint8Array | undefined;
  region: Region;
  tool: Tool;
  vertices: PaintPoint[];
  addPoint: (point: PaintPoint) => void;
  finish: () => void;
  onRectangle: (points: PaintPoint[]) => void;
  undo: () => void;
  enabled: boolean;
}
export function PaintCanvas({
  session,
  purpose = "补画",
  cutLine,
  asset,
  look,
  overlay,
  region,
  tool,
  vertices,
  addPoint,
  finish,
  onRectangle,
  undo,
  enabled,
}: Props) {
  const box = useRef<HTMLDivElement>(null);
  const base = useRef<HTMLCanvasElement>(null),
    highlight = useRef<HTMLCanvasElement>(null);
  const [area, setArea] = useState({ width: 1, height: 1 }),
    [magnify, setMagnify] = useState<number | null>(null);
  const [point, setPoint] = useState<PaintPoint>({ x: 0, y: 0 });
  const [anchor, setAnchor] = useState<PaintPoint | null>(null);
  const [loaded, setLoaded] = useState<{
    key: string;
    data: ArrayBuffer;
  } | null>(null);
  const [error, setError] = useState(""),
    [retry, setRetry] = useState(0);
  const [overlayError, setOverlayError] = useState("");
  const [paintedOverlay, setPaintedOverlay] = useState<string | Uint8Array>();
  const overlayKey =
    overlay instanceof Uint8Array ? overlay : overlay?.hash.digest;
  const { width, height, bitDepth } = asset;
  const ref = workingPixels(asset);
  const fit = Math.max(
    0.0001,
    Math.min((area.width - 40) / width, (area.height - 40) / height),
  );
  const scale = magnify ?? fit;
  const pixels = loaded?.key === ref.hash.digest ? loaded.data : null;
  const loading = !pixels || overlayKey !== paintedOverlay;
  const rgba = pixels
    ? sample(pixels, point.x + point.y * width, bitDepth)
    : null;
  const drag = anchor && bounds(anchor, point);
  useEffect(() => {
    const container = box.current!;
    const observer = new ResizeObserver(([entry]) => {
      if (entry)
        setArea({
          width: entry.contentRect.width,
          height: entry.contentRect.height,
        });
    });
    observer.observe(container);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    let current = true;
    setError("");
    const render = async () => {
      const data = await session.readBytes(ref);
      if (!current) return;
      const context = base.current!.getContext("2d");
      if (!context) throw new Error("画布不可用");
      const image = context.createImageData(width, height);
      if (bitDepth === 8) image.data.set(new Uint8Array(data));
      else {
        const view = new DataView(data);
        for (let i = 0; i < image.data.length; i++)
          image.data[i] = Math.round(view.getUint16(2 * i, true) / 257);
      }
      context.putImageData(image, 0, 0);
      setLoaded({ key: ref.hash.digest, data });
    };
    void render().catch((e) => {
      if (current) setError(e instanceof Error ? e.message : "无法载入画面");
    });
    return () => {
      current = false;
    };
  }, [session, ref.hash.digest, width, height, bitDepth, retry]);
  useEffect(() => {
    let current = true;
    const canvas = highlight.current!;
    setOverlayError("");
    const render = async () => {
      const context = canvas.getContext("2d");
      if (!context) throw new Error("无法显示选区");
      context.clearRect(0, 0, width, height);
      setPaintedOverlay(undefined);
      if (!overlay) return;
      if (overlay instanceof Uint8Array) {
        const image = context.createImageData(width, height);
        image.data.set(overlay);
        context.putImageData(image, 0, 0);
        setPaintedOverlay(overlay);
        return;
      }
      const bytes = await session.readBytes(overlay);
      if (!current) return;
      const image = await createImageBitmap(
        new Blob([bytes], { type: "image/png" }),
      );
      try {
        if (current) {
          context.drawImage(image, 0, 0);
          setPaintedOverlay(overlay.hash.digest);
        }
      } finally {
        image.close();
      }
    };
    void render().catch((e) => {
      if (current)
        setOverlayError(e instanceof Error ? e.message : "无法显示叠加图");
    });
    return () => {
      current = false;
    };
  }, [session, overlay, width, height, retry]);
  function locate(e: PointerEvent<HTMLDivElement>) {
    const r = e.currentTarget.getBoundingClientRect();
    return {
      x: clamp(Math.floor(((e.clientX - r.left) * width) / r.width), width),
      y: clamp(Math.floor(((e.clientY - r.top) * height) / r.height), height),
    };
  }
  function select(pos: PaintPoint) {
    if (tool === "polygon") addPoint({ x: pos.x + 0.5, y: pos.y + 0.5 });
    else onRectangle(rectangle(pos.x, pos.y, 1, 1));
  }
  function key(e: KeyboardEvent<HTMLDivElement>) {
    const step = e.shiftKey ? 10 : 1;
    if (e.key === "ArrowLeft")
      setPoint({ ...point, x: clamp(point.x - step, width) });
    else if (e.key === "ArrowRight")
      setPoint({ ...point, x: clamp(point.x + step, width) });
    else if (e.key === "ArrowUp")
      setPoint({ ...point, y: clamp(point.y - step, height) });
    else if (e.key === "ArrowDown")
      setPoint({ ...point, y: clamp(point.y + step, height) });
    else if (enabled && e.key === " ") select(point);
    else if (enabled && e.key === "Enter" && tool === "polygon") finish();
    else if (enabled && e.key === "Backspace") undo();
    else return;
    e.preventDefault();
  }
  function zoom(n: number) {
    setMagnify(Math.min(Math.max(fit, 128), Math.max(fit / 4, n)));
  }
  const label =
    look === "final"
      ? "最终画面"
      : look === "difference"
        ? "变化分布"
        : look === "source"
          ? "工作原图"
          : "选区画面";
  return (
    <>
      <div className="paint-stage" ref={box}>
        <div className="paint-space">
          <div
            className={"paint-image " + (enabled ? "can-select " : "") + look}
            style={{
              width: Math.max(1, width * scale),
              height: Math.max(1, height * scale),
            }}
            role="group"
            aria-busy={loading && !error && !overlayError}
            tabIndex={0}
            aria-label={purpose + "画布 · " + label}
            aria-describedby="paint-key-hint"
            onKeyDown={key}
            onPointerDown={(event) => {
              if (event.button !== 0 || !event.isPrimary) return;
              const at = locate(event);
              setPoint(at);
              if (!enabled) return;
              event.currentTarget.focus({ preventScroll: true });
              event.currentTarget.setPointerCapture(event.pointerId);
              if (tool === "polygon") select(at);
              else setAnchor(at);
            }}
            onPointerMove={(e) => {
              if (e.isPrimary) setPoint(locate(e));
            }}
            onPointerUp={(event) => {
              if (!enabled || !anchor || !event.isPrimary) return;
              const at = locate(event),
                rect = bounds(anchor, at);
              setPoint(at);
              setAnchor(null);
              onRectangle(rectangle(rect.x, rect.y, rect.width, rect.height));
            }}
            onPointerCancel={() => setAnchor(null)}
            onLostPointerCapture={() => setAnchor(null)}
          >
            <canvas
              ref={base}
              className="paint-original"
              width={width}
              height={height}
              role="img"
              aria-label={label}
            />
            <canvas
              ref={highlight}
              className="paint-overlay"
              width={width}
              height={height}
              aria-hidden="true"
            />
            <svg
              viewBox={"0 0 " + width + " " + height}
              preserveAspectRatio="none"
              className={"paint-marks " + region}
              aria-hidden="true"
            >
              {cutLine && (
                <polyline
                  className="opening-line"
                  points={cutLine.map((p) => p.x + "," + p.y).join(" ")}
                  vectorEffect="non-scaling-stroke"
                />
              )}
              {drag && <rect {...drag} vectorEffect="non-scaling-stroke" />}
              {vertices.length > 0 && (
                <polyline
                  points={[...vertices, { x: point.x + 0.5, y: point.y + 0.5 }]
                    .map((p) => p.x + "," + p.y)
                    .join(" ")}
                  vectorEffect="non-scaling-stroke"
                />
              )}
              {vertices.map((p, i) => (
                <circle
                  key={i}
                  cx={p.x}
                  cy={p.y}
                  r={3.5 / scale}
                  vectorEffect="non-scaling-stroke"
                />
              ))}
              {scale >= 5 && !drag && (
                <rect
                  className="paint-cursor"
                  x={point.x}
                  y={point.y}
                  width="1"
                  height="1"
                  vectorEffect="non-scaling-stroke"
                />
              )}
            </svg>
          </div>
        </div>
        {error || overlayError ? (
          <div className="paint-load" role="alert">
            {error || overlayError}
            <button onClick={() => setRetry(retry + 1)}>重新读取</button>
          </div>
        ) : (
          loading && (
            <span className="paint-load" role="status">
              {!pixels ? "读取工作像素…" : "读取" + label + "…"}
            </span>
          )
        )}
      </div>
      <div className="paint-readout">
        <div className="paint-zoom">
          <button
            aria-label={"缩小" + purpose + "画布"}
            onClick={() => zoom(scale / 1.5)}
          >
            −
          </button>
          <button
            onClick={() => setMagnify(null)}
            title="适应窗口"
            aria-label={"适应" + purpose + "画布"}
          >
            {Math.round(scale * 1000) / 10}%
          </button>
          <button
            aria-label={"放大" + purpose + "画布"}
            onClick={() => zoom(scale * 1.5)}
          >
            ＋
          </button>
          <button aria-label="原始大小" onClick={() => zoom(1)}>
            1∶1
          </button>
        </div>
        <span>
          X {point.x} · Y {point.y}
        </span>
        {drag ? (
          <span>
            {drag.width} × {drag.height} 纹素
          </span>
        ) : (
          <span>RGBA {rgba?.join(" · ") ?? "…"}</span>
        )}
      </div>
      <span id="paint-key-hint" className="paint-sr">
        方向键逐点移动，按住 Shift 移动十个纹素。
        {enabled
          ? "空格选择当前纹素或添加顶点，回车闭合多边形，退格撤回。"
          : ""}
      </span>
    </>
  );
}
