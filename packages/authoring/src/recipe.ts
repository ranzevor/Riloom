import {
  deformation,
  geometryMath,
  maxDraftChanges,
  RiloomError,
  type Change,
  type Controller,
  type GeometryEdit,
  type Keyform,
  type Mesh,
  type Parameter,
  type ProjectModel,
  type RecipeJob,
  type RecipePart,
  type RecipeStep,
  type RecipeProgress,
  type RecipeVisit,
  type Vec2,
} from "@riloom/contracts";
import { applyChanges, identity, orient } from "@riloom/core";
import { evaluateMesh, geometryContext } from "@riloom/evaluation";
import { planGeometry, prepareGeometry } from "./geometry.js";

export interface RecipeWork {
  model: ProjectModel;
  job: RecipeJob;
  stepId: string;
}
export interface RecipeOutput {
  resultType: "Candidate" | "CheckResult";
  inputHash: RecipeJob["inputHash"];
  progress: RecipeProgress;
  changes: Change[];
}
type KeyStep = Extract<
  RecipeStep,
  { station: "key.swing" | "key.bend" | "key.opacity" }
>;

export function recipeKeyEdit(
  step: KeyStep,
  mesh: Mesh,
  control: Controller | undefined,
  axis: Parameter,
  gain: number,
  id: string,
): Extract<GeometryEdit, { op: "setKeyform" }> {
  const coordinates = [axis.min, axis.max];
  if (axis.default > axis.min && axis.default < axis.max)
    coordinates.splice(1, 0, axis.default);
  const weights = coordinates.map((x) =>
    x === axis.default ? 0 : x === axis.min ? -gain : gain,
  );
  const common = {
    id,
    algorithm: deformation,
    axes: [axis.id],
    mode: "grid-linear",
    outside: "reject",
    coordinates: [coordinates],
  } as const;
  let owner: Mesh | Controller;
  let target: Keyform["target"];
  let values: number[][];
  if (step.station === "key.opacity") {
    owner = mesh;
    target = "opacity";
    values = coordinates.map((x) => [
      step.low +
        (step.high - step.low) * ((x - axis.min) / (axis.max - axis.min)),
    ]);
  } else if (step.station === "key.swing" && control?.mode === "rotate") {
    owner = control;
    target = "angle";
    values = weights.map((w) => [control.angle + step.degrees * w || 0]);
  } else if (step.station === "key.bend" && control?.mode === "warp") {
    owner = control;
    target = "nodes";
    // The bottom row remains fixed. Offsets grow towards the free edge.
    values = weights.map((w) =>
      control.nodes.flatMap((_, index) => {
        const t = 1 - Math.floor(index / control.columns) / (control.rows - 1);
        return [w * t * step.offset[0] || 0, w * t * step.offset[1] || 0];
      }),
    );
  } else throw new RiloomError("INVALID_INPUT", "请先绑定对应类型的控制");
  if (owner.keyforms.some((k) => k.target === target))
    throw new RiloomError("INVALID_INPUT", "目标已有关键形，请先核对共享控制", {
      objectId: owner.id,
      target,
    });
  return {
    op: "setKeyform",
    id: owner.id,
    target,
    keyform: {
      ...common,
      axes: [axis.id],
      coordinates: [coordinates],
      target,
      values,
    },
  };
}

export function recipeSampleValue(
  axis: Parameter | undefined,
  samples: number,
  sample: number,
) {
  if (!axis) return 0;
  const t = samples === 1 ? 0 : sample / (samples - 1);
  return (1 - t) * axis.min + t * axis.max;
}

export function recipeMeshBinding(
  model: ProjectModel,
  mesh: Mesh,
  parent: string,
  preserve: boolean,
) {
  if (parent === mesh.parent) return mesh;
  const change = planGeometry(model, {
    op: "reparent",
    id: mesh.id,
    parent,
    ...(preserve ? { preserve: { pose: {} } } : {}),
  });
  if (change.type !== "replaceMesh" || !change.after)
    throw new RiloomError("INVALID_INPUT", "无法计算网格的父级绑定", {
      objectId: mesh.id,
    });
  return change.after;
}

// The incoming mesh coordinates belong to the source drawing. Carry the
// original (or pose-preserving) transform on the controller's output so a
// rotation or cage deforms those coordinates before the parent mapping.
export function recipeControlPair(
  model: ProjectModel,
  mesh: Mesh,
  part: RecipePart,
  step: Extract<RecipeStep, { station: "control.rotate" | "control.warp" }>,
  parent: string | undefined,
  id: string,
) {
  const drawing = model.drawItems!.find((d) => d.id === mesh.drawItemId)!;
  const { width, height } = model.assets!.find(
    (a) => a.id === drawing.assetId,
  )!;
  const placement = parent
    ? recipeMeshBinding(model, mesh, parent, true)
    : mesh;
  const suffix = step.station === "control.rotate" ? " · 旋转" : " · 变形笼";
  const common = {
    id,
    name:
      Array.from(part.label.trim())
        .slice(0, 120 - suffix.length)
        .join("") + suffix,
    ...(parent ? { parent } : {}),
    algorithm: deformation as typeof deformation,
    kernel: geometryMath as typeof geometryMath,
    binding: placement.binding,
    ...(placement.attachment && placement.attachment.target === undefined
      ? { attachment: placement.attachment }
      : {}),
    keyforms: [],
  };
  const controller: Controller =
    step.station === "control.rotate"
      ? {
          ...common,
          mode: "rotate",
          pivot: [
            drawing.x + width * part.pivot[0],
            drawing.y + height * part.pivot[1],
          ],
          angle: 0,
          translation: [0, 0],
        }
      : {
          ...common,
          mode: "warp",
          origin: [drawing.x, drawing.y],
          size: [width, height],
          columns: step.columns,
          rows: step.rows,
          nodes: Array.from({ length: step.columns * step.rows }, (): Vec2 => [
            0, 0,
          ]),
        };
  const child: Mesh = { ...mesh, parent: id, binding: identity() };
  // A former handle attachment described the old chain.
  delete child.attachment;
  return { controller, child };
}

export function inspectRecipePose(
  model: ProjectModel,
  mesh: Mesh,
  axis: Parameter | undefined,
  step: Extract<RecipeStep, { station: "check.pose" }>,
) {
  const samples = axis ? step.samples : 1;
  const check: NonNullable<RecipeVisit["check"]> = {
    samples,
    folded: 0,
    collapsed: 0,
    bounds: [Infinity, Infinity, -Infinity, -Infinity],
  };
  const signs = mesh.triangles.map(([i, j, k]) =>
    orient(mesh.vertices[i]!, mesh.vertices[j]!, mesh.vertices[k]!),
  );
  for (let sample = 0; sample < samples; sample++) {
    const value = recipeSampleValue(axis, samples, sample);
    const pose = axis ? { [axis.id]: value } : {};
    const { vertices } = evaluateMesh(geometryContext(model, pose), mesh);
    for (const [x, y] of vertices) {
      check.bounds[0] = Math.min(check.bounds[0], x);
      check.bounds[1] = Math.min(check.bounds[1], y);
      check.bounds[2] = Math.max(check.bounds[2], x);
      check.bounds[3] = Math.max(check.bounds[3], y);
    }
    for (const [face, [i, j, k]] of mesh.triangles.entries()) {
      const rest = signs[face]!;
      if (!rest) continue;
      const now = orient(vertices[i]!, vertices[j]!, vertices[k]!);
      if (!now) check.collapsed++;
      else if (now !== rest) check.folded++;
      else continue;
      check.firstIssue ??= { sample, face, value };
    }
  }
  if (check.firstIssue && step.rejectFold)
    throw new RiloomError("INVALID_INPUT", "姿态检查发现面片折叠或压平", {
      objectId: mesh.id,
      ...check.firstIssue,
      folded: check.folded,
      collapsed: check.collapsed,
    });
  return check;
}

// A worker handles one topologically ordered step for its selected parts.
// Derived IDs are stable for retries of this job, independent of layer names.
export function executeRecipeStep({
  model,
  job,
  stepId,
}: RecipeWork): RecipeOutput {
  const { bindings, saved } = job.source;
  const recipe = saved.recipe,
    stepIndex = recipe.steps.findIndex((s) => s.id === stepId),
    step = recipe.steps[stepIndex];
  if (!step?.enabled)
    throw new RiloomError("INVALID_INPUT", "步骤未启用", { stepId });
  const changes: Change[] = [],
    visits: RecipeVisit[] = [];
  const targets = new Set(bindings.map((b) => b.drawingId));
  const driver = "axis." + job.jobId;
  const sourceCount = () =>
    model.meshes?.reduce(
      (n, m) => n + (targets.has(m.drawItemId) ? m.vertices.length : 0),
      0,
    ) ?? 0;
  const vertexBudget = (n: number) => {
    if (n > recipe.budget.maxVertices)
      throw new RiloomError("RESOURCE_LIMIT", "批量网格顶点超出配方预算", {
        vertices: n,
        maxVertices: recipe.budget.maxVertices,
      });
  };
  const startCount = job.steps.reduce((n, p) => n + p.changeCount, 0);
  for (const op of job.plan.operations) {
    if (op.stepId !== stepId) continue;
    const { partId } = op;
    const partIndex = recipe.parts.findIndex((p) => p.id === partId);
    const part = recipe.parts[partIndex]!,
      binding = bindings.find((b) => b.partId === partId)!;
    const { drawingId } = binding;
    const unique = job.jobId + "." + stepIndex + "." + partIndex;
    try {
      const drawing = model.drawItems?.find((d) => d.id === drawingId);
      const asset = model.assets?.find((a) => a.id === drawing?.assetId);
      if (!drawing || !asset)
        throw new RiloomError("REVISION_CONFLICT", "来源绘画已变化");
      const { width, height } = asset;
      const existing = model.meshes?.find((m) => m.drawItemId === drawingId);
      const meshId = existing?.id ?? "mesh." + unique;
      const controller = model.controllers?.find(
        (c) => c.id === existing?.parent,
      );
      let parameter = model.parameters.find(
        (p) => p.id === (binding.parameterId ?? driver),
      );
      if (step.station.startsWith("key.") && !parameter) {
        if (binding.parameterId)
          throw new RiloomError("REVISION_CONFLICT", "来源参数已变化");
        parameter = {
          id: driver,
          name: recipe.driverName,
          unit: "",
          min: -1,
          default: 0,
          max: 1,
          value: 0,
        };
        const add: Change = { type: "addParameter", after: parameter };
        model = applyChanges(model, [add]).model;
        changes.push(add);
      }
      const visit: RecipeVisit = {
        ...op,
        drawingId,
        status: "prepared",
        meshId,
        vertices: 0,
        ...(parameter ? { parameterId: parameter.id } : {}),
      };
      const edits: GeometryEdit[] = [];
      if (step.station === "mesh.grid") {
        vertexBudget(sourceCount() + step.columns * step.rows);
        edits.push({
          op: "grid",
          meshId,
          drawItemId: drawingId,
          columns: step.columns,
          rows: step.rows,
        });
      } else if (step.station === "mesh.contour") {
        if (!part.outline)
          throw new RiloomError("INVALID_INPUT", "请为部件绘制轮廓");
        edits.push({
          op: "contour",
          meshId,
          drawItemId: drawingId,
          outline: part.outline.map(([x, y]) => [x * width, y * height]),
          spacing: step.spacing,
          pinBoundary: step.pinBoundary,
        });
      } else if (!existing) {
        throw new RiloomError("INVALID_INPUT", "部件尚未布网");
      } else if (
        step.station === "control.rotate" ||
        step.station === "control.warp"
      ) {
        const inserted = job.steps.some(
          (s) =>
            s.visits.some((v) => v.partId === partId) &&
            recipe.steps.some(
              (r) =>
                r.id === s.stepId &&
                (r.station === "control.rotate" ||
                  r.station === "control.warp"),
            ),
        );
        const parent = inserted
          ? existing.parent
          : (binding.parentId ?? existing.parent);
        const pair = recipeControlPair(
          model,
          existing,
          part,
          step,
          parent,
          "control." + unique,
        );
        edits.push(
          { op: "replaceController", controller: pair.controller },
          { op: "replaceMesh", mesh: pair.child },
        );
      } else if (step.station === "control.attach") {
        if (!binding.parentId)
          throw new RiloomError("INVALID_INPUT", "请绑定已有父控制");
        if (existing.parent !== binding.parentId)
          edits.push({
            op: "reparent",
            id: meshId,
            parent: binding.parentId,
            ...(step.preserve ? { preserve: { pose: {} } } : {}),
          });
        else visit.status = "skipped";
      } else if (step.station === "check.pose") {
        visit.status = "checked";
        visit.check = inspectRecipePose(model, existing, parameter, step);
      } else {
        edits.push(
          recipeKeyEdit(
            step,
            existing,
            controller,
            parameter!,
            part.gain,
            "key." + unique,
          ),
        );
      }
      if (edits.length) {
        const prepared = prepareGeometry(model, edits);
        if (step.station === "key.swing" || step.station === "key.bend") {
          for (const change of prepared.changes)
            if (change.type === "replaceController")
              change.neutralAxis = parameter!.id;
        }
        changes.push(...prepared.changes);
        model = prepared.model;
      }
      if (changes.length + startCount > maxDraftChanges)
        throw new RiloomError(
          "RESOURCE_LIMIT",
          "批次超过工程草稿容量，请减少部件或步骤",
        );
      vertexBudget(sourceCount());
      const mesh = model.meshes!.find((m) => m.id === meshId)!;
      visit.vertices = mesh.vertices.length;
      if (mesh.parent) visit.controllerId = mesh.parent;
      visits.push(visit);
    } catch (e) {
      if (!(e instanceof RiloomError)) throw e;
      throw new RiloomError(e.code, part.label + " · " + e.message, {
        ...e.details,
        partId,
        drawingId,
        stepId,
        station: step.station,
        changes: [],
      });
    }
  }
  return {
    resultType: step.station === "check.pose" ? "CheckResult" : "Candidate",
    inputHash: job.inputHash,
    progress: { stepId, visits, changeCount: changes.length },
    changes,
  };
}
