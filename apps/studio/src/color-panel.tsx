import { useEffect, useRef, useState, type ReactNode } from "react";
import type { Asset, WorkingImage } from "@riloom/contracts";
import type { Editor, EditorState } from "./editor.js";

function ColorDialog({
  title,
  children,
  close,
}: {
  title: string;
  children: ReactNode;
  close: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);
  return (
    <dialog
      className="color-dialog"
      aria-label={title}
      ref={dialog}
      onCancel={(event) => {
        event.preventDefault();
        close();
      }}
    >
      <h2>{title}</h2>
      {children}
    </dialog>
  );
}

export function GamutDialog({
  editor,
  choice,
}: {
  editor: Editor;
  choice: NonNullable<EditorState["gamutChoice"]>;
}) {
  const cancel = () => void editor.resolveGamut("cancel");
  return (
    <ColorDialog title="颜色超出 sRGB 色域" close={cancel}>
      <p>
        “{choice.name}”有{" "}
        {choice.ranges.reduce((n, r) => n + r.pixels, 0).toLocaleString()}{" "}
        个像素超出工作色域。裁切会将超出范围的线性 RGB 分量限制在 0 到 1
        之间。原文件、原始通道和透明度保持不变。
      </p>
      <ul className="gamut-ranges">
        {choice.ranges.map((r, i) => (
          <li key={i}>
            <strong>
              {r.layer}
              {r.psdLayer !== undefined ? " · 源图层 " + r.psdLayer : ""}
            </strong>
            <span>
              {r.pixels.toLocaleString()} 像素 · 左上角 ({r.x}, {r.y}) ·{" "}
              {r.width} × {r.height}
            </span>
            <span>
              线性 RGB 范围 {r.min.toPrecision(7)} 至 {r.max.toPrecision(7)}
            </span>
          </li>
        ))}
      </ul>
      <div className="color-actions">
        <button onClick={cancel}>取消导入</button>
        <button
          className="primary"
          onClick={() => void editor.resolveGamut("clip-srgb")}
        >
          裁切到 sRGB 并预览
        </button>
      </div>
    </ColorDialog>
  );
}

function PixelView({
  asset,
  bytes,
  title,
  x,
  y,
}: {
  asset: Asset;
  bytes: Uint8Array;
  title: string;
  x: number;
  y: number;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const { width, height, bitDepth } = asset;
  useEffect(() => {
    const element = canvas.current!;
    const scale = Math.min(1, 480 / Math.max(width, height));
    const w = (element.width = Math.max(1, Math.round(width * scale)));
    const h = (element.height = Math.max(1, Math.round(height * scale)));
    const context = element.getContext("2d")!;
    const image = context.createImageData(w, h);
    const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    for (let row = 0; row < h; row++)
      for (let col = 0; col < w; col++) {
        const px = Math.floor(((col + 0.5) * width) / w);
        const py = Math.floor(((row + 0.5) * height) / h);
        for (let channel = 0; channel < 4; channel++) {
          const at = (py * width + px) * 4 + channel;
          image.data[(row * w + col) * 4 + channel] =
            bitDepth === 8
              ? bytes[at]!
              : Math.round(data.getUint16(at * 2, true) / 257);
        }
      }
    context.putImageData(image, 0, 0);
  }, [bytes, width, height, bitDepth]);
  const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const rgba = [0, 1, 2, 3].map((c) => {
    const at = (y * width + x) * 4 + c;
    return bitDepth === 8 ? bytes[at] : data.getUint16(at * 2, true);
  });
  return (
    <figure>
      <figcaption>{title}</figcaption>
      <div>
        <canvas aria-label={title} ref={canvas} />
      </div>
      <output aria-label={title + " RGBA"}>RGBA ({rgba.join(", ")})</output>
    </figure>
  );
}

function ComparePixels({
  asset,
  working,
  editor,
  projectId,
  close,
}: ColorProps & { close: () => void }) {
  const [data, setData] = useState<Uint8Array[]>();
  const [error, setError] = useState<string>();
  const [x, setX] = useState(working.outOfGamut?.x ?? 0);
  const [y, setY] = useState(working.outOfGamut?.y ?? 0);
  useEffect(() => {
    let active = true;
    const original = editor.readPixels(asset.pixels, projectId);
    const converted =
      asset.pixels.hash.digest === working.pixels.hash.digest
        ? original
        : editor.readPixels(working.pixels, projectId);
    void Promise.all([original, converted]).then(
      (pixels) => {
        if (active) setData(pixels);
      },
      (reason) => {
        if (active)
          setError(reason instanceof Error ? reason.message : "像素读取失败");
      },
    );
    return () => {
      active = false;
    };
  }, [asset.pixels, working.pixels, editor, projectId]);
  return (
    <ColorDialog title="比较颜色通道" close={close}>
      <p>
        {asset.name} · {asset.bitDepth} 位直通 RGBA。两侧均按 sRGB
        数值预览，取样值保留素材精度。
      </p>
      {error ? (
        <p role="alert">{error}</p>
      ) : data ? (
        <>
          <div className="pixel-comparison">
            <PixelView
              title="原始通道"
              asset={asset}
              bytes={data[0]!}
              x={x}
              y={y}
            />
            <PixelView
              title="sRGB 工作副本"
              asset={asset}
              bytes={data[1]!}
              x={x}
              y={y}
            />
          </div>
          <div className="sample-coordinates">
            <label>
              像素 X
              <input
                type="number"
                value={x}
                min={0}
                max={asset.width - 1}
                onChange={(e) =>
                  setX(
                    Math.max(
                      0,
                      Math.min(
                        asset.width - 1,
                        Math.floor(Number(e.target.value)),
                      ),
                    ),
                  )
                }
              />
            </label>
            <label>
              像素 Y
              <input
                type="number"
                value={y}
                min={0}
                max={asset.height - 1}
                onChange={(e) =>
                  setY(
                    Math.max(
                      0,
                      Math.min(
                        asset.height - 1,
                        Math.floor(Number(e.target.value)),
                      ),
                    ),
                  )
                }
              />
            </label>
          </div>
        </>
      ) : (
        <p role="status">正在读取像素…</p>
      )}
      <div className="color-actions">
        <button onClick={close}>关闭比较</button>
      </div>
    </ColorDialog>
  );
}

interface ColorProps {
  editor: Editor;
  projectId: string;
  asset: Asset;
  working: WorkingImage;
}
export function ColorProperties(props: ColorProps) {
  const { asset, working } = props;
  const [show, setShow] = useState(false);
  const source =
    asset.colorSource === "icc"
      ? "嵌入 ICC"
      : asset.colorSource === "png-cicp"
        ? "cICP"
        : "cHRM 和 gAMA";
  return (
    <section className="color-properties" aria-label="颜色管理">
      <strong>{source} → sRGB</strong>
      <p className="hint">
        {working.mode === "preserve"
          ? "沿用 sRGB 原通道"
          : "相对色度 · 已更改 " +
            working.changedPixels.toLocaleString() +
            " 个像素"}
        {working.outOfGamut && (
          <> · 已裁切 {working.outOfGamut.pixels.toLocaleString()} 个像素</>
        )}
      </p>
      <button onClick={() => setShow(true)}>比较颜色通道</button>
      {show && <ComparePixels {...props} close={() => setShow(false)} />}
    </section>
  );
}
