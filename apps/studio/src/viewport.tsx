import { useEffect, useMemo, useRef, useState } from "react";
import {
  SceneRenderer,
  hitTest,
  type PixelSource,
  type ScenePixels,
  type ViewTransform,
} from "@riloom/renderer";
import type { ProjectModel } from "@riloom/contracts";
import { workingPixels } from "@riloom/core";
import type { Editor } from "./editor.js";

export function Viewport({
  model,
  selected,
  editor,
}: {
  model: ProjectModel;
  selected: string | null;
  editor: Editor;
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
  const [view, setView] = useState<ViewTransform | null>(null);
  const scene = useRef({ model, images, zoom, buffers });
  scene.current = { model, images, zoom, buffers };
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
  }, [assets, drawItems, groups, editor, projectId, reads, loadAttempt]);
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
  }, [model.projectId]);
  useEffect(() => {
    if (renderer.current) {
      try {
        setView(renderer.current.draw(model, images, zoom, buffers));
        setRenderError(null);
      } catch (reason) {
        setView(null);
        setRenderError(
          reason instanceof Error ? reason.message : "视口绘制失败",
        );
      }
    }
  }, [model, images, zoom, buffers]);
  const item = model.drawItems?.find((drawing) => drawing.id === selected);
  const asset = model.assets?.find((source) => source.id === item?.assetId);
  return (
    <div className="viewport-area">
      <div className="viewport-controls">
        <button
          onClick={() => setZoom((value) => Math.max(0.25, value / 1.25))}
          aria-label="缩小视口"
        >
          −
        </button>
        <button onClick={() => setZoom(1)} aria-label="适合画布">
          {Math.round(zoom * 100)}%
        </button>
        <button
          onClick={() => setZoom((value) => Math.min(8, value * 1.25))}
          aria-label="放大视口"
        >
          ＋
        </button>
      </div>
      <canvas
        ref={canvas}
        aria-label="模型画布"
        onPointerDown={(event) => {
          if (!view) return;
          const bounds = event.currentTarget.getBoundingClientRect();
          if (!bounds.width || !bounds.height) return;
          const x = ((event.clientX - bounds.left) * view.width) / bounds.width;
          const y =
            ((event.clientY - bounds.top) * view.height) / bounds.height;
          const id = hitTest(
            model.drawItems ?? [],
            images,
            x,
            y,
            model.groups,
            buffers,
            view,
          );
          if (id) editor.selectDrawing(id);
        }}
      />
      {view && item && asset && (
        <svg
          className="selection-overlay"
          viewBox={`0 0 ${view.width} ${view.height}`}
          aria-hidden="true"
        >
          <rect
            x={view.x + item.x * view.scale}
            y={view.y + item.y * view.scale}
            width={asset.width * view.scale}
            height={asset.height * view.scale}
          />
        </svg>
      )}
      {error && (
        <p className="viewport-message" role="alert">
          {error}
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
