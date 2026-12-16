import {
  geometryFormat,
  RiloomError,
  validateStationOutput,
  type Candidate,
  type Change,
  type ProjectModel,
  type RecipeOrigin,
  type RecipeJob,
  type RecipeVisit,
} from "@riloom/contracts";
import {
  gridMesh,
  planGeometry,
  inspectRecipePose,
  type RecipeWork,
  recipeControlPair,
  recipeKeyEdit,
  recipeMeshBinding,
  recipeSampleValue,
  type RecipeOutput,
} from "@riloom/authoring";
import { canonicalJson, identity } from "@riloom/core";
import { hashValue, sameHash } from "./preconditions.js";

export function recipeOrigin(job: RecipeJob): RecipeOrigin {
  const { recipe, recordVersion } = job.source.saved;
  return {
    jobId: job.jobId,
    recipeId: recipe.id,
    name: recipe.name,
    recipeVersion: recordVersion,
    executorVersion: job.executorVersion,
    inputHash: job.inputHash,
  };
}

export function matchesRecipeCandidate(
  job: RecipeJob,
  candidate: Candidate,
): boolean {
  const { source, result } = job;
  return (
    job.status === "succeeded" &&
    !!result &&
    "candidateId" in result &&
    result.candidateId === candidate.candidateId &&
    result.draftId === candidate.draftId &&
    result.draftVersion === candidate.draftVersion &&
    source.revision === candidate.sourceRevision &&
    sameHash(source.stateHash, candidate.sourceStateHash) &&
    !!candidate.recipe &&
    canonicalJson(candidate.recipe) === canonicalJson(recipeOrigin(job)) &&
    sameHash(result.changesHash, hashValue(candidate.changes))
  );
}

// Older batch/1 records predate neutralAxis. Derive it only for a verified
// recipe's single-axis additions, after checking the stored bytes. Never
// rewrite a checkpoint or use this inference for hand-authored keyforms.
export function missingNeutralAxis(change: Change): string | undefined {
  if (
    change.type !== "replaceController" ||
    change.neutralAxis !== undefined ||
    !change.before ||
    !change.after ||
    change.after.keyforms.length !== change.before.keyforms.length + 1
  )
    return;
  const key = change.after.keyforms.at(-1)!;
  if (
    (key.target === "angle" || key.target === "nodes") &&
    key.axes.length === 1
  )
    return key.axes[0];
}

export function recordedRecipeChanges(changes: Change[]): Change[] {
  return changes.map((change) => {
    const neutralAxis = missingNeutralAxis(change);
    return neutralAxis ? { ...change, neutralAxis } : change;
  });
}

// Check a worker result against the scheduled objects, not only the general
// draft schema. The same checks cover restored prefixes and complete batches.
export function recipeVerifier(job: RecipeJob, base: ProjectModel) {
  const recipe = job.source.saved.recipe;
  const steps = [...new Set(job.plan.operations.map((o) => o.stepId))];
  const meshes = new Map(base.meshes?.map((m) => [m.drawItemId, m]));
  const axes = new Map(base.parameters.map((p) => [p.id, p]));
  const controls = new Map(base.controllers?.map((p) => [p.id, p]));
  let format = base.formatVersion;
  const model = (): ProjectModel => ({
    ...base,
    formatVersion: format,
    parameters: [...axes.values()],
    meshes: [...meshes.values()],
    controllers: [...controls.values()],
  });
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
      const part = recipe.parts.find((p) => p.id === link.partId)!;
      const suffix =
        job.jobId +
        "." +
        recipe.steps.indexOf(step) +
        "." +
        recipe.parts.indexOf(part);
      if (
        station.startsWith("key.") &&
        !link.parameterId &&
        !axes.has(driver)
      ) {
        const add = changes[next++];
        if (
          add?.type !== "addParameter" ||
          add.index !== undefined ||
          add.after.id !== driver ||
          add.after.name !== recipe.driverName ||
          add.after.unit !== "" ||
          add.after.min !== -1 ||
          add.after.max !== 1 ||
          add.after.default !== 0 ||
          add.after.value !== 0
        )
          reject("changes.parameter", v);
        axes.set(driver, add.after);
      }
      const axis = axes.get(link.parameterId ?? driver);
      if (v.parameterId !== axis?.id || (link.parameterId && !axis))
        reject("parameterId", v);
      if (format < geometryFormat && station !== "check.pose") {
        const update = changes[next++];
        if (
          update?.type !== "setFormat" ||
          update.before !== format ||
          update.after !== geometryFormat
        )
          reject("changes.format", v);
        format = geometryFormat;
      }
      if (station === "check.pose") {
        const c = v.check!;
        const issue = c.firstIssue;
        if (
          !previous ||
          c.samples !== (axis ? step.samples : 1) ||
          c.bounds[0] > c.bounds[2] ||
          c.bounds[1] > c.bounds[3] ||
          !!(c.folded + c.collapsed) !== !!issue ||
          c.folded + c.collapsed > c.samples * previous.triangles.length ||
          (step.rejectFold && issue)
        )
          reject("check", v);
        if (issue) {
          if (!previous.triangles[issue.face])
            reject("check.firstIssue.face", v);
          if (issue.sample >= c.samples) reject("check.firstIssue.sample", v);
          if (issue.value !== recipeSampleValue(axis, c.samples, issue.sample))
            reject("check.firstIssue.value", v);
        }
      } else if (v.status === "skipped") {
        if (
          station !== "control.attach" ||
          !previous ||
          previous.parent !== link.parentId
        )
          reject("status", v);
      } else if (
        station === "key.opacity" ||
        station === "key.swing" ||
        station === "key.bend"
      ) {
        if (!previous || !axis) reject("changes.keyform", v);
        const control = previous.parent
          ? controls.get(previous.parent)
          : undefined;
        const owner = station === "key.opacity" ? previous : control;
        const change = changes[next++];
        if (
          !owner ||
          !change ||
          (change.type !== "replaceController" &&
            change.type !== "replaceMesh") ||
          (change.type === "replaceMesh") !== (station === "key.opacity") ||
          (change.type === "replaceController" &&
            change.neutralAxis !== axis.id) ||
          change.index !== undefined ||
          change.before?.id !== owner.id ||
          change.after?.id !== owner.id
        )
          reject("changes.keyform", v);
        const { keyform } = recipeKeyEdit(
          step,
          previous,
          control,
          axis,
          part.gain,
          "key." + suffix,
        );
        const changed = { ...owner, keyforms: [...owner.keyforms, keyform] };
        if (canonicalJson(change.after) !== canonicalJson(changed))
          reject("changes.keyform", v);
        if (change.type === "replaceMesh" && change.after)
          meshes.set(v.drawingId, change.after);
        if (change.type === "replaceController" && change.after)
          controls.set(change.after.id, change.after);
      } else {
        let expectedMesh;
        if (station === "control.rotate" || station === "control.warp") {
          if (!previous) reject("changes.mesh", v);
          const inserted = steps.slice(0, index).some((id) => {
            const prior = recipe.steps.find((s) => s.id === id)!;
            return (
              (prior.station === "control.rotate" ||
                prior.station === "control.warp") &&
              job.plan.operations.some(
                (op) => op.stepId === id && op.partId === link.partId,
              )
            );
          });
          const parent = inserted
            ? previous.parent
            : (link.parentId ?? previous.parent);
          const control = changes[next++];
          if (
            control?.type !== "replaceController" ||
            control.neutralAxis !== undefined ||
            control.index !== undefined ||
            control.before !== null ||
            !control.after ||
            control.after.parent !== parent ||
            control.after.id !== v.controllerId
          )
            reject("changes.controller.parent", v);
          const pair = recipeControlPair(
            model(),
            previous,
            part,
            step,
            parent,
            "control." + suffix,
          );
          if (canonicalJson(control.after) !== canonicalJson(pair.controller))
            reject("changes.controller", v);
          controls.set(control.after.id, control.after);
          expectedMesh = pair.child;
        } else if (station === "control.attach") {
          if (!previous || !link.parentId || previous.parent === link.parentId)
            reject("changes.parent", v);
          expectedMesh = recipeMeshBinding(
            model(),
            previous,
            link.parentId,
            step.preserve,
          );
        }
        const change = changes[next++];
        if (
          change?.type !== "replaceMesh" ||
          change.index !== undefined ||
          !change.after ||
          change.after.drawItemId !== link.drawingId ||
          change.before?.id !== previous?.id
        )
          reject("changes.mesh", v);
        const mesh = change.after;
        if (station === "mesh.grid" || station === "mesh.contour") {
          if (
            previous ||
            mesh.id !== "mesh." + suffix ||
            mesh.parent ||
            mesh.attachment ||
            mesh.remesh ||
            mesh.keyforms.length ||
            canonicalJson(mesh.binding) !== canonicalJson(identity())
          )
            reject("changes.mesh.binding", v);
          if (station === "mesh.grid")
            expectedMesh = gridMesh(
              model(),
              v.drawingId,
              mesh.id,
              step.columns,
              step.rows,
            );
        }
        if (expectedMesh && canonicalJson(mesh) !== canonicalJson(expectedMesh))
          reject("changes.mesh", v);
        meshes.set(link.drawingId, mesh);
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

// The service schedules this pure verification on its own built-in worker
// before opening the checkpoint transaction. Only newly produced results are
// measured; resuming a batch reuses its validated, sealed prefix.
export function verifyRecipeMeasurements(
  { model, job, stepId }: RecipeWork,
  output: RecipeOutput,
) {
  const { saved, bindings } = job.source;
  const recipe = saved.recipe;
  const step = recipe.steps.find((s) => s.id === stepId)!;
  for (const visit of output.progress.visits) {
    const { partId, drawingId } = visit;
    const fail = (field: string): never => {
      throw new RiloomError(
        "INVALID_INPUT",
        "工位结果与原始输入的复算结果不一致，请核对 " + field,
        { field, partId, drawingId, stepId, station: step.station },
      );
    };
    const part = recipe.parts.find((p) => p.id === partId)!;
    if (step.station === "mesh.contour") {
      const drawing = model.drawItems!.find((d) => d.id === drawingId)!;
      const asset = model.assets!.find((a) => a.id === drawing.assetId)!;
      const actual = output.changes.find(
        (change) =>
          change.type === "replaceMesh" &&
          change.after?.drawItemId === drawingId,
      );
      if (actual?.type !== "replaceMesh" || !actual.after || !part.outline)
        return fail("changes.mesh");
      const reference = planGeometry(model, {
        op: "contour",
        meshId: visit.meshId,
        drawItemId: drawingId,
        outline: part.outline.map(([x, y]) => [
          x * asset.width,
          y * asset.height,
        ]),
        spacing: step.spacing,
        pinBoundary: step.pinBoundary,
      });
      if (reference.type !== "replaceMesh" || !reference.after)
        return fail("changes.mesh");
      for (const field of ["pinned", "uv", "vertices", "triangles"] as const) {
        if (
          canonicalJson(reference.after[field] ?? null) !==
          canonicalJson(actual.after[field] ?? null)
        )
          fail("changes.mesh." + field);
      }
    } else if (step.station === "check.pose") {
      const mesh = model.meshes!.find((m) => m.drawItemId === drawingId)!;
      const binding = bindings.find((b) => b.partId === partId)!;
      const axis = model.parameters.find(
        (p) => p.id === (binding.parameterId ?? "axis." + job.jobId),
      );
      const actual = visit.check!;
      // A missing or later report cannot select which samples get checked.
      const reference = inspectRecipePose(model, mesh, axis, {
        ...step,
        rejectFold: false,
      });
      if (!!reference.firstIssue !== !!actual.firstIssue)
        fail("check.firstIssue");
      for (const field of ["sample", "face", "value"] as const)
        if (reference.firstIssue?.[field] !== actual.firstIssue?.[field])
          fail("check.firstIssue." + field);
      for (const field of ["samples", "folded", "collapsed"] as const)
        if (reference[field] !== actual[field]) fail("check." + field);
      if (reference.bounds.some((value, i) => value !== actual.bounds[i]))
        fail("check.bounds");
      if (step.rejectFold && reference.firstIssue) fail("check.firstIssue");
    }
  }
}
