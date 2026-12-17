import {
  evaluateScene,
  inspectionSampler,
  type ScenePixels,
  type MaskPixels,
} from "@riloom/evaluation";
import type { ProjectModel, Pose } from "@riloom/contracts";

export interface InspectionInput {
  model: ProjectModel;
  images: ScenePixels;
  buffers: MaskPixels;
  pose?: Pose | undefined;
  previewTarget?: import("@riloom/core").CoverageTarget | undefined;
  only?: ReadonlySet<string> | undefined;
}

// The inspection image uses project coordinates and requires no WebGL
// context. Terminating this dedicated worker cancels an obsolete pose.
self.onmessage = ({ data }: MessageEvent<InspectionInput>) => {
  try {
    const { model, images, buffers, pose, previewTarget, only } = data;
    const { width: w, height: h } = model.canvas;
    const scale = Math.min(1, 1024 / Math.max(w, h));
    const width = Math.max(1, Math.round(w * scale)),
      height = Math.max(1, Math.round(h * scale));
    const sample = inspectionSampler(
      evaluateScene(model, pose),
      model.groups ?? [],
      images,
      buffers,
      previewTarget,
      only,
    );
    const pixels = new Uint8ClampedArray(width * height * 4);
    for (let y = 0; y < height; y++)
      for (let x = 0; x < width; x++) {
        const rgba = sample(((x + 0.5) * w) / width, ((y + 0.5) * h) / height);
        const off = 4 * (y * width + x);
        for (let c = 0; c < 4; c++)
          pixels[off + c] = Math.round(255 * rgba[c]!);
      }
    self.postMessage({ width, height, pixels }, { transfer: [pixels.buffer] });
  } catch (error) {
    self.postMessage({
      error: error instanceof Error ? error.message : "当前姿态无法生成检查图",
    });
  }
};
