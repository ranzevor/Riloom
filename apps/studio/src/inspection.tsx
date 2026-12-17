import { useEffect, useRef, useState } from "react";
import type { InspectionInput } from "./inspection-worker.js";

export function Inspection({
  model,
  images,
  buffers,
  pose,
  previewTarget,
  only,
  close,
}: InspectionInput & { close: () => void }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const [message, setMessage] = useState("");
  const [ready, setReady] = useState(false);
  useEffect(() => {
    setReady(false);
    setMessage("正在本机计算当前姿态…");
    const canvas = ref.current!;
    let active = true;
    let worker: Worker | undefined;
    function stop() {
      active = false;
      worker?.terminate();
    }
    try {
      worker = new Worker(new URL("./inspection-worker.ts", import.meta.url), {
        type: "module",
      });
      worker.onerror = () => {
        if (active) setMessage("无法启动本机检查，请重新载入工作台。");
        stop();
      };
      worker.onmessage = ({
        data,
      }: MessageEvent<{
        width: number;
        height: number;
        pixels: Uint8ClampedArray<ArrayBuffer>;
        error?: string;
      }>) => {
        if (!active) return;
        stop();
        if (data.error) {
          setMessage(data.error);
          return;
        }
        canvas.width = data.width;
        canvas.height = data.height;
        const context = canvas.getContext("2d");
        if (!context) {
          setMessage("没有可用的二维画布");
          return;
        }
        context.putImageData(
          new ImageData(data.pixels, data.width, data.height),
          0,
          0,
        );
        setMessage(
          (previewTarget ? "遮罩覆盖" : "合成画面") +
            " · " +
            data.width +
            " × " +
            data.height,
        );
        setReady(true);
      };
      worker.postMessage({ model, images, buffers, pose, previewTarget, only });
    } catch (error) {
      stop();
      setMessage(error instanceof Error ? error.message : "无法启动本机检查");
    }
    return stop;
  }, [model, images, buffers, pose, previewTarget, only]);
  function download() {
    const canvas = ref.current!;
    canvas.toBlob((blob) => {
      if (!blob) {
        setMessage("生成 PNG 失败，请重试");
        return;
      }
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = previewTarget ? "mask.png" : "composite.png";
      try {
        a.click();
      } finally {
        setTimeout(() => URL.revokeObjectURL(url), 0);
      }
    }, "image/png");
  }
  return (
    <div className="cpu-inspection">
      <div>
        <span role="status">{message}</span>
        <button onClick={download} disabled={!ready}>
          导出检查图
        </button>
        <button onClick={close}>返回画布</button>
      </div>
      <canvas
        ref={ref}
        aria-label="离线检查图"
        data-ready={ready}
        hidden={!ready}
      />
    </div>
  );
}
