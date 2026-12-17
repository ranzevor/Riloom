import { Inspection } from "./inspection.js";
import { createPortal } from "react-dom";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  SceneRenderer,
  hitTest,
  type PixelSource,
  type ScenePixels,
  type ViewTransform,
  type ViewFrame,
} from "@riloom/renderer";
import type { ReactNode } from "react";
import type { ProjectModel, Pose } from "@riloom/contracts";
import { workingPixels } from "@riloom/core";
import type { Editor } from "./editor.js";

export function Viewport({
  model,
  selected,
  highlightedFace,
  editor,
  overlay,
  pose,
  focusPoints,
  controlsHost,
  previewBuffers,
  previewTarget,
  only,
  onPick,
  inspection = false,
  label = "模型画布",
}: {
  model: ProjectModel;
  selected: string | null;
  highlightedFace?: number | undefined;
  editor: Editor;
  overlay?: (view: ViewTransform) => ReactNode;
  pose?: Pose;
  controlsHost?: HTMLElement | null;
  previewTarget?: import("@riloom/core").CoverageTarget | undefined;
  only?: ReadonlySet<string> | undefined;
  previewBuffers?: ReadonlyMap<string, Uint8Array> | undefined;
  focusPoints?: (view: ViewTransform) => Iterable<[number, number]>;
  onPick?: (id: string) => void;
  inspection?: boolean;
  label?: string;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const renderer = useRef<SceneRenderer | null>(null);
  const { assets, drawItems, groups, projectId } = model;
  const reads = useMemo(
    () => new Map<string, Promise<Uint8Array>>(),
    [editor, projectId],
  );
  const [buffers, setBuffers] = useState(() => new Map<string, Uint8Array>());
  const images = useMemo<ScenePixels>(() => {
    const sources = new Map<string, PixelSource>();
    for (const asset of assets ?? []) {
      const data = buffers.get(workingPixels(asset).hash.digest);
      if (data) sources.set(asset.id, { asset, data });
    }
    return sources;
  }, [assets, buffers]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [renderError, setRenderError] = useState<string | null>(null);
  const error = loadError ?? renderError;
  const [zoom, setZoom] = useState(1);
  const [resolution, setResolution] = useState(1);
  const [retry, setRetry] = useState(0);
  const [inspect, setInspect] = useState(false);
  const [frame, setFrame] = useState<ViewFrame>();
  const [view, setView] = useState<ViewTransform | null>(null);
  const scene = useRef({
    model,
    images,
    zoom,
    buffers,
    pose,
    frame,
    previewTarget,
    only,
    resolution,
  });
  scene.current = {
    model,
    images,
    zoom,
    buffers,
    pose,
    frame,
    previewTarget,
    only,
    resolution,
  };
  useEffect(() => {
    let active = true;
    const references = new Map(
      (assets ?? [])
        .map(workingPixels)
        .map((pixels) => [pixels.hash.digest, pixels]),
    );
    for (const node of [...(drawItems ?? []), ...(groups ?? [])]) {
      const mask = node.mask;
      if (mask?.coverage && !mask.disabled && mask.density > 0)
        references.set(mask.coverage.hash.digest, mask.coverage);
    }
    for (const digest of reads.keys())
      if (!references.has(digest)) reads.delete(digest);
    setLoadError(null);
    const requests = Array.from(references, async ([digest, reference]) => {
      const local = previewBuffers?.get(digest);
      if (local) return [digest, local] as const;
      const read = reads.get(digest) ?? editor.readPixels(reference, projectId);
      reads.set(digest, read);
      return [digest, await read] as const;
    });
    void Promise.allSettled(requests).then((results) => {
      if (!active) return;
      const loaded = new Map(
        results.flatMap((result) =>
          result.status === "fulfilled" ? [result.value] : [],
        ),
      );
      const failed = results.find((result) => result.status === "rejected");
      if (failed)
        for (const digest of references.keys())
          if (!loaded.has(digest)) reads.delete(digest);
      setBuffers(loaded);
      setLoadError(
        failed
          ? failed.reason instanceof Error
            ? failed.reason.message
            : "素材读取失败"
          : null,
      );
    });
    return () => {
      active = false;
    };
  }, [
    assets,
    drawItems,
    groups,
    editor,
    projectId,
    reads,
    loadAttempt,
    previewBuffers,
  ]);
  useEffect(() => {
    const element = canvas.current!;
    const draw = () => {
      try {
        renderer.current ??= new SceneRenderer(element);
        const current = scene.current;
        setView(
          renderer.current.draw(
            current.model,
            current.images,
            current.zoom,
            current.buffers,
            current.pose,
            current.frame,
            current.previewTarget,
            current.only,
            current.resolution,
          ),
        );
        setRenderError(null);
      } catch (reason) {
        setView(null);
        setRenderError(
          reason instanceof Error ? reason.message : "视口初始化失败",
        );
      }
    };
    const lost = (event: Event) => {
      event.preventDefault();
      renderer.current?.dispose();
      renderer.current = null;
      setView(null);
      setRenderError("图形上下文已丢失，正在等待恢复");
    };
    const restored = () => {
      draw();
    };
    element.addEventListener("webglcontextlost", lost);
    element.addEventListener("webglcontextrestored", restored);
    const observer =
      typeof ResizeObserver !== "undefined" ? new ResizeObserver(draw) : null;
    observer?.observe(element);
    draw();
    return () => {
      observer?.disconnect();
      element.removeEventListener("webglcontextlost", lost);
      element.removeEventListener("webglcontextrestored", restored);
      renderer.current?.dispose();
      renderer.current = null;
    };
  }, [model.projectId, retry]);
  useEffect(() => {
    if (renderer.current) {
      try {
        setView(
          renderer.current.draw(
            model,
            images,
            zoom,
            buffers,
            pose,
            frame,
            previewTarget,
            only,
            resolution,
          ),
        );
        setRenderError(null);
      } catch (reason) {
        setView(null);
        setRenderError(
          reason instanceof Error ? reason.message : "视口绘制失败",
        );
      }
    }
  }, [
    model,
    images,
    zoom,
    buffers,
    pose,
    frame,
    previewTarget,
    only,
    resolution,
  ]);
  const item = model.drawItems?.find((drawing) => drawing.id === selected);
  const asset = model.assets?.find((source) => source.id === item?.assetId);
  function focus() {
    if (!view || !focusPoints) return;
    let left = Infinity,
      right = -Infinity,
      top = Infinity,
      bottom = -Infinity;
    for (const [x, y] of focusPoints(view)) {
      left = Math.min(left, x);
      right = Math.max(right, x);
      top = Math.min(top, y);
      bottom = Math.max(bottom, y);
    }
    if (!Number.isFinite(right - left) || !Number.isFinite(bottom - top))
      return;
    const width = Math.max(1, right - left) * 1.5,
      height = Math.max(1, bottom - top) * 1.5;
    setFrame({
      left: left + (right - left - width) / 2,
      top: top + (bottom - top - height) / 2,
      width,
      height,
    });
    setZoom(1);
  }
  const masksReady = [...(drawItems ?? []), ...(groups ?? [])].every(
    ({ mask }) =>
      !mask?.coverage ||
      mask.disabled ||
      !mask.density ||
      buffers.has(mask.coverage.hash.digest),
  );
  const mesh = item ? view?.scene?.meshes.get(item.id) : undefined;
  const face =
    highlightedFace === undefined
      ? undefined
      : mesh?.triangles[highlightedFace];
  const loaded =
    !loadError && masksReady && images.size === (assets?.length ?? 0);
  const tools = (
    <div className="viewport-controls">
      {(inspection || renderError || resolution !== 1) && (
        <>
          <select
            aria-label="显示分辨率"
            disabled={inspect}
            value={resolution}
            onChange={(e) => setResolution(Number(e.target.value))}
          >
            <option value="1">分辨率 1×</option>
            <option value="0.5">分辨率 ½</option>
            <option value="0.25">分辨率 ¼</option>
          </select>
          <button
            disabled={!loaded || inspect}
            onClick={() => setInspect(true)}
          >
            离线检查
          </button>
        </>
      )}
      {focusPoints && (
        <button
          aria-label="聚焦选中对象"
          aria-pressed={!!frame}
          onClick={focus}
        >
          聚焦
        </button>
      )}
      <button
        onClick={() => setZoom((value) => Math.max(0.25, value / 1.25))}
        aria-label="缩小视口"
      >
        −
      </button>
      <button
        onClick={() => {
          setFrame(undefined);
          setZoom(1);
        }}
        aria-label="适合画布"
        title="适合画布"
      >
        {Math.round(
          (frame && view
            ? view.scale /
              Math.min(
                view.width / model.canvas.width,
                view.height / model.canvas.height,
              )
            : zoom) * 100,
        )}
        %
      </button>
      <button
        onClick={() => setZoom((value) => Math.min(8, value * 1.25))}
        aria-label="放大视口"
      >
        ＋
      </button>
    </div>
  );
  return (
    <div className="viewport-area">
      {controlsHost === undefined
        ? tools
        : controlsHost && createPortal(tools, controlsHost)}
      <canvas
        ref={canvas}
        aria-label={label}
        data-ready={!!view && !error && loaded}
        onPointerDown={(event) => {
          if (!view || view.maskPreview) return;
          const bounds = event.currentTarget.getBoundingClientRect();
          if (!bounds.width || !bounds.height) return;
          const x = ((event.clientX - bounds.left) * view.width) / bounds.width;
          const y =
            ((event.clientY - bounds.top) * view.height) / bounds.height;
          const id = view.renderedHits
            ? renderer.current?.pick(x, y)
            : hitTest(
                model.drawItems ?? [],
                images,
                x,
                y,
                model.groups,
                buffers,
                view,
              );
          if (id) {
            if (onPick) onPick(id);
            else editor.selectDrawing(id);
          }
        }}
      />
      {view && overlay?.(view)}
      {view && !view.maskPreview && item && asset && !overlay && (
        <svg
          className="selection-overlay"
          viewBox={`0 0 ${view.width} ${view.height}`}
          aria-hidden="true"
        >
          {mesh ? (
            <path
              d={mesh.triangles
                .map(
                  (t) =>
                    t
                      .map((i, k) => {
                        const [x, y] = mesh.vertices[i]!;
                        return (
                          (k ? "L" : "M") +
                          (view.x + x * view.scale) +
                          " " +
                          (view.y + y * view.scale)
                        );
                      })
                      .join("") + "Z",
                )
                .join("")}
            />
          ) : (
            <rect
              x={view.x + item.x * view.scale}
              y={view.y + item.y * view.scale}
              width={asset.width * view.scale}
              height={asset.height * view.scale}
            />
          )}
          {face && mesh && (
            <polygon
              points={face
                .map((i) => {
                  const [x, y] = mesh.vertices[i]!;
                  return (
                    view.x + x * view.scale + "," + (view.y + y * view.scale)
                  );
                })
                .join(" ")}
              fill="#fc835983"
              stroke="#ffb36b"
              strokeWidth={3}
              strokeLinejoin="round"
              vectorEffect="non-scaling-stroke"
            />
          )}
        </svg>
      )}
      {inspect && loaded && (
        <Inspection
          {...{ model, images, buffers, pose, previewTarget, only }}
          close={() => setInspect(false)}
        />
      )}
      {error && (
        <p className="viewport-message" role="alert">
          {error}
          {renderError && !loadError && (
            <button onClick={() => setRetry((t) => t + 1)}>重建视口</button>
          )}
          {loadError && (
            <button onClick={() => setLoadAttempt((attempt) => attempt + 1)}>
              重新加载素材
            </button>
          )}
        </p>
      )}
    </div>
  );
}
