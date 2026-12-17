import type { Outline } from "./create-mesh.js";
import { useState } from "react";
import type {
  Controller,
  DrawItem,
  GeometryEdit,
  HandleTarget,
  KeyTarget,
  Mesh,
  Pose,
  ProjectModel,
  Triangle,
  Vec2,
} from "@riloom/contracts";
import { planGeometry } from "@riloom/authoring";
import { controlHandles, geometryContext } from "@riloom/evaluation";
import type { ViewTransform } from "@riloom/renderer";
import { controllerChain } from "@riloom/core";
import type { Editor } from "./editor.js";
import { GeometryOverlay, OutlineOverlay } from "./geometry-overlay.js";
import type { Commit, Inform } from "./geometry-fields.js";
import { Viewport } from "./viewport.js";

export type Tab = "mesh" | "uv" | "control" | "key" | "remesh";
function cage(controller: Controller): Triangle[] {
  const triangles: Triangle[] = [];
  if (controller.mode === "warp") {
    const { rows, columns } = controller;
    for (let y = 0; y < rows - 1; y++)
      for (let x = 0; x < columns - 1; x++) {
        const i = y * columns + x;
        triangles.push(
          [i, i + 1, i + columns + 1],
          [i, i + columns + 1, i + columns],
        );
      }
  }
  return triangles;
}
function simulate(model: ProjectModel, action: GeometryEdit): ProjectModel {
  const change = planGeometry(model, action);
  if (change.type === "replaceMesh" && change.after)
    return {
      ...model,
      meshes: model.meshes!.map((m) =>
        m.id === change.after!.id ? change.after! : m,
      ),
    };
  if (change.type === "replaceController" && change.after)
    return {
      ...model,
      controllers: model.controllers!.map((c) =>
        c.id === change.after!.id ? change.after! : c,
      ),
    };
  return model;
}

type Props = {
  editor: Editor;
  model: ProjectModel;
  drawing: DrawItem | undefined;
  mesh: Mesh | undefined;
  control: Controller | undefined;
  pose: Pose;
  tab: Tab;
  target: KeyTarget;
  atKey: boolean;
  keyIndex: number;
  face: number;
  selectFace: (i: number) => void;
  index: number;
  select: (i: number) => void;
  controlsHost: HTMLElement | null;
  outline: Outline;
  wire: boolean;
  locked: boolean;
  commit: Commit;
  inform: Inform;
  pick: (id: string) => void;
};
export function GeometryPreview({
  editor,
  model,
  drawing,
  mesh,
  control,
  pose,
  tab,
  target,
  atKey,
  keyIndex,
  face,
  selectFace,
  index,
  select,
  controlsHost,
  outline,
  wire,
  locked,
  commit,
  inform,
  pick,
}: Props) {
  const [preview, setPreview] = useState<ProjectModel | null>(null);
  const uv = tab === "uv" && !!mesh && !locked;
  const live = preview ?? model;
  const asset = live.assets?.find((a) => a.id === drawing?.assetId);
  const actual = live.meshes?.find((m) => mesh && m.id === mesh.id);
  const object = control ?? mesh;
  const editKey = tab === "key";
  const property = editKey
    ? target
    : control
      ? control.mode === "warp"
        ? "nodes"
        : "translation"
      : "vertices";
  const movable = ["vertices", "nodes", "pivot", "translation"].includes(
    property,
  );
  const editable =
    !locked && tab !== "remesh" && (!editKey || atKey) && movable;

  function move(i: number, world: Vec2, apply: boolean) {
    if (!editable || !object) return;
    try {
      let action: GeometryEdit;
      if (uv && mesh && asset) {
        const points = mesh.uv.slice();
        points[i] = [
          Math.max(0, Math.min(1, world[0] / asset.width)),
          Math.max(0, Math.min(1, world[1] / asset.height)),
        ];
        action = { op: "replaceMesh", mesh: { ...mesh, uv: points } };
      } else {
        action = {
          op: "moveHandle",
          id: object.id,
          target: property as HandleTarget,
          world,
          index: i,
          pose,
          ...(editKey ? { keyIndex } : {}),
        };
      }
      if (apply) {
        setPreview(null);
        commit(action);
      } else {
        setPreview(simulate(model, action));
        inform("");
      }
    } catch (error) {
      setPreview(null);
      inform(
        error instanceof Error ? error.message : "当前姿态无法反求局部位置",
      );
    }
  }
  // UV editing uses a temporary, isolated drawing at the working texture's
  // original size. The layer hierarchy and masks remain in the draft.
  let display = live;
  const outlining = outline.text !== null && !mesh && tab === "mesh" && !locked;
  if ((uv || outlining) && asset && drawing) {
    const item = { ...drawing, x: 0, y: 0, visible: true, opacity: 1 };
    delete item.parentId;
    delete item.mask;
    delete item.objectMask;
    delete item.clipBaseId;
    display = {
      ...live,
      canvas: { width: asset.width, height: asset.height },
      drawItems: [item],
      groups: [],
      meshes: [],
      controllers: [],
    };
  }
  function* focusPoints(view: ViewTransform): Iterable<Vec2> {
    if (!view.scene) return;
    if (control) {
      const ctx = geometryContext(live, pose);
      yield* controlHandles(ctx, control.id);
      for (const m of live.meshes ?? []) {
        if (controllerChain(m, ctx.controls).some((c) => c.id === control.id))
          yield* view.scene.meshes.get(m.drawItemId)?.vertices ?? [];
      }
    } else if (mesh)
      yield* view.scene.meshes.get(mesh.drawItemId)?.vertices ?? [];
  }
  return (
    <Viewport
      controlsHost={controlsHost}
      {...(object && !uv && !locked ? { focusPoints } : {})}
      textureSpace={uv || !!outlining}
      label="几何预览画布"
      editor={editor}
      model={display}
      selected={drawing?.id ?? null}
      pose={pose}
      onPick={pick}
      overlay={(view, pickAt) => {
        if (outlining && asset)
          return <OutlineOverlay {...{ view, asset, outline, inform }} />;
        if (!wire || !object || locked) return null;
        let points: Vec2[] = [],
          faces: Triangle[] = [];
        if (control) {
          try {
            const ctx = geometryContext(live, pose);
            points = controlHandles(ctx, control.id);
            faces = cage(control);
          } catch {
            return null;
          }
        } else if (actual) {
          points =
            uv && asset
              ? actual.uv.map(([u, v]) => [u * asset.width, v * asset.height])
              : (view.scene?.meshes.get(actual.drawItemId)?.vertices ?? []);
          faces = actual.triangles;
        }
        if (!points.length) return null;
        return (
          <GeometryOverlay
            {...{ view, points, faces, index, select, selectFace, editable }}
            face={control ? -1 : face}
            pinned={control ? [] : (actual?.pinned ?? [])}
            rotation={control?.mode === "rotate"}
            pickAt={pickAt}
            step={move}
            cancel={() => setPreview(null)}
            label={
              uv ? "UV 编辑画布" : control ? "控制编辑画布" : "网格编辑画布"
            }
          />
        );
      }}
    />
  );
}
