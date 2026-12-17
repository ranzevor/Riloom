import { useEffect, useMemo, useState } from "react";
import { openingScene } from "@riloom/authoring";
import type {
  Asset,
  OpeningRecipe,
  Pose,
  ProjectModel,
  BlobRef,
} from "@riloom/contracts";
import { applyChanges, workingPixels } from "@riloom/core";
import {
  openingChanges,
  openingSources,
  splitOpening,
} from "@riloom/authoring";
import type { Editor } from "./editor.js";
import type { OpeningSession } from "./opening-session.js";
import { Viewport } from "./viewport.js";

async function identify(bytes: Uint8Array): Promise<BlobRef> {
  const hash = await crypto.subtle.digest(
    "SHA-256",
    bytes as Uint8Array<ArrayBuffer>,
  );
  const digest = Array.from(new Uint8Array(hash), (n) =>
    n.toString(16).padStart(2, "0"),
  ).join("");
  return { hash: { algorithm: "sha256", digest }, bytes: bytes.byteLength };
}

interface Props {
  editor: Editor;
  model: ProjectModel;
  recipe: OpeningRecipe;
  pose: Pose;
  session: OpeningSession;
  onPick: (name: string) => void;
  backId?: string | undefined;
}

// Preview buffers belong only to this view. Use their own pixel hashes so
// two sides sharing the original PNG never alias a WebGL texture.
export function OpeningPreview({
  editor,
  session,
  model,
  recipe,
  pose,
  onPick,
  backId,
}: Props) {
  const [preview, setPreview] = useState<{
    recipe: OpeningRecipe;
    model: ProjectModel;
    buffers: Map<string, Uint8Array>;
  }>();
  const [message, setMessage] = useState("");
  const [attempt, refresh] = useState(0);
  const key = useMemo(() => crypto.randomUUID(), []);
  useEffect(() => {
    let active = true;
    setMessage("");
    const run = async () => {
      const { material: asset } = openingSources(model, recipe);
      const data = new Uint8Array(
        await session.readBytes(workingPixels(asset)),
      );
      if (!active) return;
      const split = splitOpening(data, asset, asset.bitDepth, recipe);
      const buffers = new Map<string, Uint8Array>();
      async function side(bytes: Uint8Array, suffix: string): Promise<Asset> {
        const pixels = await identify(bytes);
        buffers.set(pixels.hash.digest, bytes);
        return {
          id: key + suffix,
          name: asset.name,
          source: asset.source,
          pixels,
          width: asset.width,
          height: asset.height,
          bitDepth: asset.bitDepth,
          colorSpace: "srgb",
          colorSource: "srgb-chunk",
        };
      }
      const back = await side(split.back, "-back"),
        front = await side(split.front, "-front");
      if (!active) return;
      const changes = openingChanges(
        model,
        recipe,
        recipe.repair?.backId ?? backId ?? key,
        back,
        front,
      );
      setPreview({
        recipe,
        model: applyChanges(model, changes).model,
        buffers,
      });
    };
    void run().catch((error) => {
      if (active)
        setMessage(error instanceof Error ? error.message : "预演失败");
    });
    return () => {
      active = false;
    };
  }, [model, recipe, backId, session, attempt, key]);
  if (message)
    return (
      <div className="paint-load" role="alert">
        {message} <button onClick={() => refresh(attempt + 1)}>重试</button>
      </div>
    );
  if (!preview || preview.recipe !== recipe)
    return (
      <span className="paint-load" role="status">
        正在预演分层…
      </span>
    );
  return (
    <SceneView
      {...{ editor, pose, recipe, onPick }}
      model={preview.model}
      backId={recipe.repair?.backId ?? backId ?? key}
      buffers={preview.buffers}
    />
  );
}

export function SceneView({
  editor,
  model,
  pose,
  recipe,
  onPick,
  buffers,
  backId,
}: Omit<Props, "session"> & { buffers?: Map<string, Uint8Array> }) {
  const [isolated, setIsolated] = useState(false);
  const [hideBody, setHideBody] = useState(false);
  const scene = useMemo(
    () => (isolated ? openingScene(model, recipe, backId) : model),
    [model, recipe, backId, isolated],
  );
  const only = useMemo(() => {
    if (!isolated && !hideBody) return;
    // Hiding the middle drawing for inspection removes its contribution
    // to the background, not the coverage sampled by the cloth.
    const displayed = (scene.drawItems ?? []).filter(
      (d) =>
        (d.id !== recipe.bodyId || !hideBody) &&
        (!isolated ||
          d.id === recipe.fabricId ||
          d.id === backId ||
          d.id === recipe.bodyId),
    );
    return displayed.length === (scene.drawItems?.length ?? 0)
      ? undefined
      : new Set(displayed.map((d) => d.id));
  }, [isolated, hideBody, scene, recipe, backId]);
  const sanitized = useMemo(
    () =>
      Object.fromEntries(
        model.parameters
          .filter((p) => Object.hasOwn(pose, p.id))
          .map((p) => [p.id, pose[p.id]!]),
      ),
    [model, pose],
  );
  return (
    <>
      <Viewport
        editor={editor}
        model={scene}
        only={only}
        pose={sanitized}
        selected={null}
        label="衣口合成画布"
        previewBuffers={buffers}
        onPick={(id) => {
          editor.selectDrawing(
            buffers && id === backId && !recipe.repair ? recipe.fabricId : id,
          );
          onPick(model.drawItems?.find((d) => d.id === id)?.name ?? id);
        }}
        focusPoints={(view) => {
          const mesh = view.scene?.meshes.get(recipe.fabricId);
          if (mesh) return mesh.vertices;
          const d = model.drawItems?.find((d) => d.id === recipe.fabricId);
          const a = model.assets?.find((a) => a.id === d?.assetId);
          if (!a || !d) return [];
          return [
            [d.x, d.y],
            [d.x + a.width, d.y + a.height],
          ];
        }}
      />
      <div className="op-inspect" role="group" aria-label="预览显隐">
        <button
          aria-pressed={isolated}
          onClick={() => {
            setIsolated(!isolated);
            onPick("");
          }}
        >
          只看衣口
        </button>
        <button
          aria-pressed={hideBody}
          onClick={() => {
            setHideBody(!hideBody);
            onPick("");
          }}
        >
          暂隐中间绘画
        </button>
      </div>
    </>
  );
}
