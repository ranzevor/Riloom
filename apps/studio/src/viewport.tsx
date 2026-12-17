import { Inspection } from "./inspection.js";
import { useCamera } from "./camera.js";
import { createPortal } from "react-dom";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  SceneRenderer,
  hitTest,
  type PixelSource,
  type ScenePixels,
  type ViewTransform,
} from "@riloom/renderer";
import type { ReactNode } from "react";
import type { ProjectModel, Pose } from "@riloom/contracts";
import { controllerChain, workingPixels } from "@riloom/core";
import { controlHandles, geometryContext } from "@riloom/evaluation";
import type { Editor } from "./editor.js";

export function Viewport({
  model,
  selected,
  controlId,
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
  textureSpace = false,
  label = "模型画布",
}: {
  model: ProjectModel;
  selected: string | null;
  controlId?: string | undefined;
  highlightedFace?: number | undefined;
  editor: Editor;
  overlay?: (
    view: ViewTransform,
    pickAt: (x: number, y: number) => void,
  ) => ReactNode;
  pose?: Pose;
  controlsHost?: HTMLElement | null;
  previewTarget?: import("@riloom/core").CoverageTarget | undefined;
  only?: ReadonlySet<string> | undefined;
  previewBuffers?: ReadonlyMap<string, Uint8Array> | undefined;
  focusPoints?: (view: ViewTransform) => Iterable<[number, number]>;
  onPick?: (id: string) => void;
  inspection?: boolean;
  textureSpace?: boolean;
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
  const camera = useCamera(editor.preview, model.canvas, textureSpace);
  const { zoom, frame } = camera.camera;
  const [resolution, setResolution] = useState(1);
  const [retry, setRetry] = useState(0);
  const [inspect, setInspect] = useState(false);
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
  const selectedGroup = groups?.find((g) => g.id === selected);
  function* points(transform: ViewTransform): Iterable<[number, number]> {
    if (controlId) {
      if (!transform.scene) return;
      const ctx = geometryContext(model, pose);
      yield* controlHandles(ctx, controlId);
      for (const m of model.meshes ?? []) {
        if (controllerChain(m, ctx.controls).some((c) => c.id === controlId))
          yield* transform.scene.meshes.get(m.drawItemId)?.vertices ?? [];
      }
      return;
    }
    const parents = new Map(groups?.map((g) => [g.id, g.parentId]));
    const art = new Map(assets?.map((a) => [a.id, a]));
    for (const drawing of model.drawItems ?? []) {
      if (drawing !== item) {
        if (!selectedGroup) continue;
        let p = drawing.parentId;
        while (p && p !== selectedGroup.id) p = parents.get(p);
        if (!p) continue;
      }
      const mesh = transform.scene?.meshes.get(drawing.id);
      if (mesh) yield* mesh.vertices;
      else {
        const source = art.get(drawing.assetId);
        if (!source) continue;
        yield [drawing.x, drawing.y];
        yield [drawing.x + source.width, drawing.y + source.height];
      }
    }
  }
  function focus() {
    if (view) camera.focus(focusPoints ? focusPoints(view) : points(view));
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
  function pickAt(clientX: number, clientY: number) {
    if (!view || view.maskPreview || textureSpace || !canvas.current) return;
    const bounds = canvas.current.getBoundingClientRect();
    if (!bounds.width || !bounds.height) return;
    const x = ((clientX - bounds.left) * view.width) / bounds.width;
    const y = ((clientY - bounds.top) * view.height) / bounds.height;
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
    if (!id) return;
    if (onPick) onPick(id);
    else editor.selectDrawing(id);
  }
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
      <button
        aria-label="平移视口"
        aria-pressed={camera.pan}
        title="拖动画面或按鼠标中键拖动。画布获焦时可用方向键平移，Shift 加速。"
        onClick={camera.toggle}
        onKeyDown={camera.keys}
      >
        平移
      </button>
      {(focusPoints ||
        ((controlId || selectedGroup || (item && asset)) && !textureSpace)) && (
        <button aria-label="聚焦选中对象" onClick={focus}>
          聚焦
        </button>
      )}
      <button onClick={() => camera.scale(0.8)} aria-label="缩小视口">
        −
      </button>
      <button onClick={camera.fit} aria-label="适合画布" title="适合画布">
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
      <button onClick={() => camera.scale(1.25)} aria-label="放大视口">
        ＋
      </button>
    </div>
  );
  return (
    <div
      className="viewport-area"
      data-pan={camera.pan}
      {...camera.events(view)}
    >
      {controlsHost === undefined
        ? tools
        : controlsHost && createPortal(tools, controlsHost)}
      <canvas
        ref={canvas}
        tabIndex={0}
        onKeyDown={camera.keys}
        title="方向键平移，+ / − 缩放，0 适合画布"
        aria-label={label}
        data-ready={!!view && !error && loaded}
        onPointerDown={(event) => {
          if (event.button === 0) pickAt(event.clientX, event.clientY);
        }}
      />
      {view && overlay?.(view, pickAt)}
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
