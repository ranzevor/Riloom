import { useEffect, useRef, useState } from "react";
import type {
  Asset,
  PsdInspection,
  PsdLayerInfo,
  PsdMode,
  PsdThumbnail,
} from "@riloom/contracts";
import type { Editor } from "./editor.js";
import "./psd-import.css";

function Preview({ image, label }: { image: PsdThumbnail; label: string }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const { width, height, rgbaBase64 } = image;
    const context = canvas.current!.getContext("2d")!;
    const pixels = context.createImageData(width, height);
    const bytes = atob(rgbaBase64);
    for (let i = 0; i < bytes.length; i++) pixels.data[i] = bytes.charCodeAt(i);
    context.putImageData(pixels, 0, 0);
  }, [image]);
  return (
    <canvas
      ref={canvas}
      width={image.width}
      height={image.height}
      aria-label={label}
    />
  );
}

const blendNames = new Map([
  ["normal", "正常"],
  ["pass through", "穿透"],
  ["multiply", "正片叠底"],
  ["screen", "滤色"],
  ["overlay", "叠加"],
  ["darken", "变暗"],
  ["lighten", "变亮"],
  ["soft light", "柔光"],
  ["hard light", "强光"],
  ["color burn", "颜色加深"],
  ["color dodge", "颜色减淡"],
  ["linear burn", "线性加深"],
  ["linear dodge", "线性减淡"],
  ["difference", "差值"],
]);
function LayerList({ review }: { review: PsdInspection }) {
  const { layers } = review;
  const [filter, setFilter] = useState<"all" | "clips" | "issues">(
    review.issues ? "issues" : "all",
  );
  const [focus, setFocus] = useState<number | null>(null);
  const rows = useRef<HTMLDivElement>(null);
  function locate(index: number) {
    setFilter("all");
    setFocus(index);
    requestAnimationFrame(() =>
      rows.current
        ?.querySelector<HTMLElement>('[data-index="' + index + '"]')
        ?.focus(),
    );
  }
  function path(layer: PsdLayerInfo) {
    const names: string[] = [];
    let i = layer.parent;
    while (i !== null) {
      const parent = layers[i]!;
      names.unshift(parent.name);
      i = parent.parent;
    }
    return names;
  }
  const clips = layers.filter((n) => n.clipped).length;
  const tree = (parent: number | null): PsdLayerInfo[] =>
    layers
      .filter((n) => n.parent === parent)
      .reverse()
      .flatMap((n) => [n, ...(n.kind === "group" ? tree(n.psdLayer) : [])]);
  const visible = tree(null).filter(
    (n) =>
      filter === "all" || (filter === "clips" ? n.clipped : n.issues.length),
  );
  return (
    <div className="psd-list">
      <div className="psd-options" role="group" aria-label="筛选源图层">
        <button
          aria-pressed={filter === "all"}
          onClick={() => setFilter("all")}
        >
          全部 {layers.length}
        </button>
        <button
          disabled={!clips}
          aria-pressed={filter === "clips"}
          onClick={() => setFilter("clips")}
        >
          剪贴 {clips}
        </button>
        <button
          disabled={!review.issues}
          aria-pressed={filter === "issues"}
          onClick={() => setFilter("issues")}
        >
          问题 {review.issues}
        </button>
      </div>
      <div className="psd-rows" ref={rows} aria-label="PSD 源图层">
        {visible.map((n) => {
          const parents = path(n);
          return (
            <div
              className="psd-node"
              key={n.psdLayer}
              data-index={n.psdLayer}
              tabIndex={-1}
              data-focus={focus === n.psdLayer}
              style={{
                paddingInlineStart:
                  12 +
                  (filter === "all" ? Math.min(6, parents.length) * 14 : 0),
              }}
            >
              {filter !== "all" && parents.length > 0 && (
                <small>{parents.join(" / ")}</small>
              )}
              <strong>
                <span>
                  {n.kind === "group" ? "组" : "图"} {n.psdLayer}
                </span>{" "}
                {n.name}
              </strong>
              <small>
                {!n.visible && "隐藏 · "}
                {n.kind === "raster" && n.width + " × " + n.height + " · "}
                {Math.round(n.opacity * 100)}% ·{" "}
                {blendNames.get(n.blend) ?? n.blend}
                {n.mask && " · 遮罩"}
              </small>
              {n.clipBase !== undefined && (
                <button
                  className="psd-locate"
                  onClick={() => locate(n.clipBase!)}
                >
                  ↳ 剪贴至 {layers[n.clipBase]!.name} · {n.clipBase}
                </button>
              )}
              {n.issues.map((issue) => (
                <span className="psd-alert" key={issue}>
                  {issue}
                </span>
              ))}
            </div>
          );
        })}
      </div>
    </div>
  );
}

export function PsdImportDialog({
  editor,
  review,
}: {
  editor: Editor;
  review: PsdInspection;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [mode, setMode] = useState<PsdMode>(
    review.editable || !review.bake.available ? "editable" : "bake",
  );
  const [accepted, setAccepted] = useState(false);
  const cancel = () => void editor.resolvePsd("cancel");
  const baking = mode === "bake";
  const possible = review.editable || review.bake.available;
  const image = baking ? review.mergedPreview : review.editablePreview;
  const overflow = review.gamut
    .filter((item) => item.mode === mode)
    .reduce((sum, item) => sum + item.pixels, 0);
  const drawings = review.layers.filter((n) => n.kind === "raster").length;
  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);
  return (
    <dialog
      ref={dialog}
      className="psd-import"
      aria-label="PSD 导入预检"
      onCancel={(e) => {
        e.preventDefault();
        cancel();
      }}
    >
      <div className="psd-heading">
        <div>
          <small>PSD 导入预检</small>
          <h2 title={review.name}>{review.name}</h2>
        </div>
        <div>
          {review.width} × {review.height} px ·{" "}
          {review.profile === "icc" ? "嵌入 ICC" : "按 sRGB 解释"}
          <br />
          {drawings} 幅绘画 · {review.layers.length - drawings} 个分组
        </div>
      </div>
      <div className="psd-body">
        <div className="psd-inspect-view">
          <div className="psd-options" role="group" aria-label="导入方式">
            <button
              aria-pressed={!baking && review.editable}
              disabled={!review.editable}
              onClick={() => {
                setMode("editable");
                setAccepted(false);
              }}
            >
              可编辑分层
            </button>
            <button
              aria-pressed={baking}
              disabled={!review.bake.available}
              onClick={() => setMode("bake")}
            >
              整图烘焙
            </button>
          </div>
          <div className="psd-art">
            {image ? (
              <Preview
                image={image}
                label={baking ? "PSD 文件合成图" : "分层合成预览"}
              />
            ) : (
              <p>没有可用的导入预览</p>
            )}
          </div>
          <div className="psd-notes">
            {!review.editable && (
              <p className="psd-alert">
                {review.editableReason ??
                  "部分图层无法等价分层，请查看问题列表。"}
              </p>
            )}
            {possible && (
              <p>
                {baking
                  ? "使用 PSD 内保存的合成图。原文件、原图层像素和遮罩通道仍可读回。"
                  : "按工作空间的线性颜色合成。绘画、分组、剪贴与像素遮罩可继续编辑。"}
              </p>
            )}
            {baking && (
              <details>
                <summary>查看编辑性损失</summary>
                <ul>
                  {review.bake.losses.map((loss) => (
                    <li key={loss}>{loss}</li>
                  ))}
                </ul>
              </details>
            )}
            {!review.bake.available && (
              <small>无法烘焙 · {review.bake.reason}</small>
            )}
            {!possible && !review.editableReason && (
              <p>
                可在源软件处理标出的问题，或开启最大兼容性后另存
                PSD，再重新选择文件。
              </p>
            )}
            {overflow > 0 && (
              <p className="psd-alert">
                {overflow.toLocaleString()} 个像素超出
                sRGB，预览模拟了裁切。导入时需单独确认颜色处理。
              </p>
            )}
          </div>
        </div>
        <LayerList review={review} />
      </div>
      <div className="psd-foot">
        {baking ? (
          <label className="checkbox-label">
            <input
              type="checkbox"
              checked={accepted}
              onChange={(e) => setAccepted(e.target.checked)}
            />
            我接受合并为一幅绘画，无法单独编辑原图层、剪贴、遮罩和效果。
          </label>
        ) : (
          <small>
            {possible
              ? "仅在导入后写入草稿，应用前可以继续调整。"
              : "当前文件无法导入，已有草稿保持不变。"}
          </small>
        )}
        <div>
          <button onClick={cancel}>取消导入</button>
          {possible && (
            <button
              className="primary"
              disabled={baking && !accepted}
              onClick={() => void editor.resolvePsd(mode)}
            >
              {baking ? "烘焙到草稿" : "分层导入"}
            </button>
          )}
        </div>
      </div>
    </dialog>
  );
}

export function PsdSource({
  editor,
  source,
  projectId,
}: {
  editor: Editor;
  source: Asset;
  projectId: string;
}) {
  const parts = source.psdComposite!.originals;
  function inspect() {
    void editor.importArtwork(
      source.name,
      async () => {
        const bytes = await editor.readPixels(source.source, projectId);
        let binary = "";
        for (let i = 0; i < bytes.length; i += 16384)
          binary += String.fromCharCode(...bytes.subarray(i, i + 16384));
        return btoa(binary);
      },
      "psd",
      true,
    );
  }
  return (
    <div className="psd-origin">
      <strong>PSD 整图烘焙</strong>
      <span>已保留 {parts.length} 个原始图层与分组。重新导入会新增素材。</span>
      <button onClick={inspect}>重新预检原 PSD</button>
    </div>
  );
}
