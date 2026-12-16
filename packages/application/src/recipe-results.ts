import {
  geometryFormat,
  RiloomError,
  validateStationOutput,
  type ProjectModel,
  type RecipeJob,
  type RecipeVisit,
} from "@riloom/contracts";
import type { RecipeOutput } from "@riloom/authoring";
import { sameHash } from "./preconditions.js";

// Check a worker result against the scheduled objects, not only the general
// draft schema. The same checks cover restored prefixes and complete batches.
export function recipeVerifier(job: RecipeJob, base: ProjectModel) {
  const recipe = job.source.saved.recipe;
  const steps = [...new Set(job.plan.operations.map((o) => o.stepId))];
  const meshes = new Map(base.meshes?.map((m) => [m.drawItemId, m]));
  const axes = new Set(base.parameters.map((p) => p.id));
  const controls = new Set(base.controllers?.map((p) => p.id));
  let format = base.formatVersion;
  const driver = "axis." + job.jobId;
  return (index: number, output: RecipeOutput) => {
    const stepId = steps[index];
    const step = recipe.steps.find((s) => s.id === stepId);
    if (!step)
      throw new RiloomError("DATA_CORRUPT", "批次含有计划外的步骤", { index });
    validateStationOutput(step, output);
    const { changes, progress } = output;
    const expected = job.plan.operations.filter((o) => o.stepId === stepId);
    function reject(field: string, visit?: RecipeVisit): never {
      throw new RiloomError(
        "INVALID_INPUT",
        "工位结果与执行计划不一致，请核对 " + field,
        {
          stepId: step!.id,
          station: step!.station,
          field,
          ...(visit
            ? { partId: visit.partId, drawingId: visit.drawingId }
            : {}),
        },
      );
    }
    if (!sameHash(output.inputHash, job.inputHash)) reject("inputHash");
    if (progress.stepId !== stepId) reject("progress.stepId");
    if (progress.changeCount !== changes.length) reject("progress.changeCount");
    if (progress.visits.length !== expected.length) reject("progress.visits");
    let next = 0;
    for (const [i, v] of progress.visits.entries()) {
      const link = job.source.bindings.find(
        (b) => b.partId === expected[i]!.partId,
      );
      if (
        !link ||
        v.stepId !== stepId ||
        v.partId !== link.partId ||
        v.drawingId !== link.drawingId
      )
        reject("drawingId", v);
      const previous = meshes.get(link.drawingId);
      const station = step.station;
      if (
        station.startsWith("key.") &&
        !link.parameterId &&
        !axes.has(driver)
      ) {
        const add = changes[next++];
        if (
          add?.type !== "addParameter" ||
          add.after.id !== driver ||
          add.after.name !== recipe.driverName ||
          add.after.min !== -1 ||
          add.after.max !== 1 ||
          add.after.default !== 0 ||
          add.after.value !== 0
        )
          reject("changes.parameter", v);
        axes.add(driver);
      }
      const axis = link.parameterId ?? (axes.has(driver) ? driver : undefined);
      if (v.parameterId !== axis || (axis && !axes.has(axis)))
        reject("parameterId", v);
      if (format < geometryFormat && station !== "check.pose") {
        const update = changes[next++];
        if (update?.type !== "setFormat" || update.after !== geometryFormat)
          reject("changes.format", v);
        format = geometryFormat;
      }
      if (station === "control.rotate" || station === "control.warp") {
        const control = changes[next++];
        if (
          control?.type !== "replaceController" ||
          control.before !== null ||
          !control.after ||
          control.after.id !== v.controllerId ||
          control.after.mode !==
            (station === "control.rotate" ? "rotate" : "warp") ||
          (control.after.parent && !controls.has(control.after.parent))
        )
          reject("changes.controller", v);
        controls.add(control.after.id);
      }
      if (station === "check.pose") {
        const c = v.check!;
        if (
          !previous ||
          c.samples !== (axis ? step.samples : 1) ||
          c.bounds[0] > c.bounds[2] ||
          c.bounds[1] > c.bounds[3] ||
          !!(c.folded + c.collapsed) !== !!c.firstIssue ||
          (step.rejectFold && c.firstIssue) ||
          (c.firstIssue &&
            (c.firstIssue.sample >= c.samples ||
              c.firstIssue.face >= previous.triangles.length))
        )
          reject("check", v);
      } else if (v.status === "skipped") {
        if (
          station !== "control.attach" ||
          !previous ||
          previous.parent !== link.parentId
        )
          reject("status", v);
      } else if (station.startsWith("key.")) {
        const change = changes[next++];
        const owner =
          station === "key.opacity" ? previous?.id : previous?.parent;
        if (
          !owner ||
          !axis ||
          !change ||
          (change.type !== "replaceMesh" &&
            change.type !== "replaceController") ||
          change.before?.id !== owner ||
          change.after?.id !== owner ||
          change.after.keyforms.length !== change.before.keyforms.length + 1
        )
          reject("changes.keyform", v);
        const key = change.after.keyforms.at(-1)!;
        const target =
          station === "key.opacity"
            ? "opacity"
            : station === "key.bend"
              ? "nodes"
              : "angle";
        if (
          key.target !== target ||
          key.axes.length !== 1 ||
          key.axes[0] !== axis
        )
          reject("changes.keyform.axes", v);
        if (change.type === "replaceMesh" && change.after)
          meshes.set(link.drawingId, change.after);
      } else {
        const change = changes[next++];
        if (
          change?.type !== "replaceMesh" ||
          !change.after ||
          change.after.drawItemId !== link.drawingId ||
          change.before?.id !== previous?.id ||
          (previous && change.after.id !== previous.id)
        )
          reject("changes.mesh", v);
        if (
          station === "control.attach" &&
          change.after.parent !== link.parentId
        )
          reject("changes.parent", v);
        if (
          station === "mesh.grid" &&
          change.after.vertices.length !== step.rows * step.columns
        )
          reject("changes.vertices", v);
        meshes.set(link.drawingId, change.after);
      }
      const mesh = meshes.get(link.drawingId);
      if (!mesh || mesh.id !== v.meshId || v.vertices !== mesh.vertices.length)
        reject("meshId", v);
      if (
        mesh.parent !== v.controllerId ||
        (v.controllerId && !controls.has(v.controllerId))
      )
        reject("controllerId", v);
    }
    if (next !== changes.length) reject("changes");
    const vertices = job.source.bindings.reduce(
      (n, b) => n + (meshes.get(b.drawingId)?.vertices.length ?? 0),
      0,
    );
    if (vertices > recipe.budget.maxVertices)
      throw new RiloomError("RESOURCE_LIMIT", "工位结果超出网格顶点预算", {
        vertices,
        stepId: step.id,
      });
  };
}
