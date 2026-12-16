import {
  RiloomError,
  recipeProtocol,
  stationProtocol,
  stationVersion,
  stationInputs,
  recipeLimits,
  stationOutputSchemas,
  validateRecipeShape,
  type RecipeBinding,
  type RecipeSourceBinding,
  type RecipePlan,
  type RecipeStep,
  type StationId,
  type StationRecipe,
  type ProjectModel,
} from "@riloom/contracts";

export const stationLabels: Record<StationId, string> = {
  "mesh.grid": "规则布网",
  "mesh.contour": "轮廓布网",
  "control.rotate": "旋转控制",
  "control.warp": "变形笼",
  "control.attach": "绑定已有控制",
  "key.swing": "旋转关键形",
  "key.bend": "笼节点关键形",
  "key.opacity": "透明度关键形",
  "check.pose": "姿态检查",
};
const requirements: Record<StationId, string[]> = {
  "mesh.grid": ["drawing"],
  "mesh.contour": ["drawing", "outline"],
  "control.rotate": ["mesh"],
  "control.warp": ["mesh"],
  "control.attach": ["mesh", "parent"],
  "key.swing": ["mesh", "rotate"],
  "key.bend": ["mesh", "warp"],
  "key.opacity": ["mesh"],
  "check.pose": ["mesh"],
};

export function stationCatalog(protocol: string = stationProtocol) {
  if (protocol !== stationProtocol)
    throw new RiloomError("UNSUPPORTED_VERSION", "请使用当前工位协议", {
      protocolVersion: stationProtocol,
    });
  return {
    pluginId: "riloom.authoring",
    version: stationVersion,
    protocolVersion: stationProtocol,
    recipeProtocol,
    license: "Apache-2.0",
    resources: recipeLimits,
    capabilities: stationInputs.map(({ station, inputSchema }) => ({
      station,
      name: stationLabels[station],
      version: stationVersion,
      requires: requirements[station],
      capabilityKind: station === "check.pose" ? "checker" : "station",
      resultType: station === "check.pose" ? "CheckResult" : "Candidate",
      inputSchema,
      outputSchema:
        station === "check.pose"
          ? stationOutputSchemas.CheckResult
          : stationOutputSchemas.Candidate,
    })),
  };
}

function invalid(message: string, stepId?: string, partId?: string): never {
  throw new RiloomError("INVALID_INPUT", message, {
    ...(stepId ? { stepId } : {}),
    ...(partId ? { partId } : {}),
  });
}

export function orderSteps(recipe: StationRecipe): RecipeStep[] {
  if (recipe.protocolVersion !== recipeProtocol)
    throw new RiloomError("UNSUPPORTED_VERSION", "配方协议版本不兼容", {
      protocolVersion: recipe.protocolVersion,
    });
  validateRecipeShape(recipe);
  if (recipe.driverName.trim() !== recipe.driverName)
    invalid("共享参数名称首尾不能有空格");
  const parts = new Set(recipe.parts.map((p) => p.id));
  if (parts.size !== recipe.parts.length) invalid("配方中有重复的部件标识");
  const registry = stationCatalog();
  const map = new Map<string, RecipeStep>();
  for (const step of recipe.steps) {
    if (map.has(step.id)) invalid("步骤标识重复", step.id);
    const cap = registry.capabilities.find((c) => c.station === step.station);
    if (!cap || cap.version !== step.version)
      throw new RiloomError(
        "UNSUPPORTED_VERSION",
        "工位版本不兼容，请核对步骤版本",
        { stepId: step.id, station: step.station, version: step.version },
      );
    for (const target of step.parts ?? [])
      if (!parts.has(target))
        invalid("步骤引用了不存在的部件", step.id, target);
    map.set(step.id, step);
  }
  // A stable topological order retains the maker's ordering of independent steps.
  const ordered: RecipeStep[] = [];
  const taken = new Set<string>();
  for (const s of recipe.steps)
    for (const id of s.dependsOn)
      if (!map.has(id)) invalid("找不到前置步骤 " + id, s.id);
  while (ordered.length < map.size) {
    const next = recipe.steps.find(
      (s) => !taken.has(s.id) && s.dependsOn.every((id) => taken.has(id)),
    );
    if (!next)
      invalid(
        "步骤之间形成了循环依赖",
        recipe.steps.find((s) => !taken.has(s.id))?.id,
      );
    ordered.push(next);
    taken.add(next.id);
  }
  if (recipe.source) bindingMap(recipe, recipe.source.bindings, false);
  return ordered;
}

function bindingMap(
  recipe: StationRecipe,
  bindings: RecipeSourceBinding[],
  complete = true,
) {
  const map = new Map<string, RecipeBinding>(),
    drawings = new Set<string>();
  for (const link of bindings) {
    if (!recipe.parts.some((p) => p.id === link.partId) || map.has(link.partId))
      invalid("部件绑定重复或已失效", undefined, link.partId);
    const drawing = complete
      ? link.drawingId
      : JSON.stringify([
          link.projectId ?? recipe.source?.projectId,
          link.drawingId,
        ]);
    if (drawings.has(drawing))
      invalid("请为不同部件选择不同的绘画", undefined, link.partId);
    drawings.add(drawing);
    map.set(link.partId, link);
  }
  if (complete)
    for (const p of recipe.parts)
      if (!map.has(p.id))
        invalid("请选择“" + p.label + "”对应的绘画", undefined, p.id);
  return map;
}

export function selectedParts(recipe: StationRecipe, step: RecipeStep) {
  return recipe.parts.filter((p) => !step.parts || step.parts.includes(p.id));
}

export function shouldVisit(step: RecipeStep, hasMesh: boolean) {
  return (
    step.enabled &&
    (step.when === "with-mesh"
      ? hasMesh
      : step.when === "without-mesh"
        ? !hasMesh
        : true)
  );
}

export function planRecipe(
  recipe: StationRecipe,
  bindings: RecipeBinding[],
  model: Readonly<ProjectModel>,
): RecipePlan {
  const steps = orderSteps(recipe);
  const links = bindingMap(recipe, bindings);
  const controls = new Map(model.controllers?.map((c) => [c.id, c]));
  const keyed = new Map<string, { stepId: string; partId: string }>();
  const parents = new Map(model.meshes?.map((m) => [m.drawItemId, m.parent]));
  const plan: RecipePlan = {
    operations: [],
    disabled: [],
    skipped: [],
    sharedControls: [],
    samples: 0,
    minimumVertices: 0,
  };
  let sharedAxis = false;
  const state = new Map<
    string,
    {
      mesh: boolean;
      mode?: "rotate" | "warp" | undefined;
      parent: string | undefined;
      inserted: boolean;
      hasOpacity: boolean;
      keyed: boolean;
    }
  >();
  for (const part of recipe.parts) {
    const link = links.get(part.id)!;
    const drawing = model.drawItems?.find((d) => d.id === link.drawingId);
    if (!drawing)
      invalid(
        "找不到“" + part.label + "”对应的绘画，请重新绑定",
        undefined,
        part.id,
      );
    if (
      link.parameterId &&
      !model.parameters.some((p) => p.id === link.parameterId)
    )
      invalid("驱动参数已移除，请重新绑定", undefined, part.id);
    if (link.parentId && !controls.has(link.parentId))
      invalid("父控制已移除，请重新绑定", undefined, part.id);
    const mesh = model.meshes?.find((m) => m.drawItemId === drawing.id);
    const parent = mesh?.parent ? controls.get(mesh.parent) : undefined;
    plan.minimumVertices += mesh?.vertices.length ?? 0;
    state.set(part.id, {
      mesh: !!mesh,
      mode: parent?.mode,
      parent: parent?.id,
      inserted: false,
      hasOpacity: !!mesh?.keyforms.some((k) => k.target === "opacity"),
      keyed: !!parent?.keyforms.some(
        (k) => k.target === (parent.mode === "rotate" ? "angle" : "nodes"),
      ),
    });
  }
  const checkVertices = (stepId?: string, partId?: string) => {
    if (plan.minimumVertices > recipe.budget.maxVertices)
      throw new RiloomError("RESOURCE_LIMIT", "所选网格顶点数已超出配方预算", {
        vertices: plan.minimumVertices,
        maxVertices: recipe.budget.maxVertices,
        ...(stepId ? { stepId } : {}),
        ...(partId ? { partId } : {}),
      });
  };
  checkVertices();
  for (const step of steps) {
    if (!step.enabled) {
      plan.disabled.push(step.id);
      continue;
    }
    for (const part of selectedParts(recipe, step)) {
      const item = state.get(part.id)!,
        link = links.get(part.id)!;
      if (!shouldVisit(step, item.mesh)) {
        plan.skipped.push({ stepId: step.id, partId: part.id });
        continue;
      }
      const reject = (reason: string) =>
        invalid(
          part.label + " · " + stationLabels[step.station] + " · " + reason,
          step.id,
          part.id,
        );
      if (!item.mesh && !step.station.startsWith("mesh."))
        reject("请先布网或选择已有网格的绘画");
      switch (step.station) {
        case "mesh.grid":
        case "mesh.contour":
          if (item.mesh) reject("已有网格，请跳过布网或仅为未布网部件执行");
          if (step.station === "mesh.contour" && !part.outline)
            reject("请提供归一化轮廓");
          plan.minimumVertices +=
            step.station === "mesh.grid" ? step.columns * step.rows : 3;
          checkVertices(step.id, part.id);
          item.mesh = true;
          break;
        case "control.rotate":
        case "control.warp":
          if (!item.inserted)
            parents.set(link.drawingId, link.parentId ?? item.parent);
          item.mode = step.station === "control.rotate" ? "rotate" : "warp";
          item.keyed = false;
          item.inserted = true;
          item.parent = undefined;
          break;
        case "control.attach": {
          const parent = link.parentId && controls.get(link.parentId);
          if (!parent)
            invalid("请为“" + part.label + "”选择已有父控制", step.id, part.id);
          if (item.inserted)
            reject("请在插入新控制之前绑定已有控制，避免丢失新建的层级");
          item.mode = parent.mode;
          item.parent = parent.id;
          parents.set(link.drawingId, parent.id);
          item.keyed = parent.keyforms.some(
            (k) => k.target === (parent.mode === "rotate" ? "angle" : "nodes"),
          );
          break;
        }
        case "key.swing":
        case "key.bend":
          if (item.mode !== (step.station === "key.swing" ? "rotate" : "warp"))
            reject("请先绑定对应类型的控制");
          if (item.keyed || (item.parent && keyed.has(item.parent)))
            reject("已有同属性关键形，请选择新控制或跳过本步骤");
          if (item.parent)
            keyed.set(item.parent, { stepId: step.id, partId: part.id });
          item.keyed = true;
          break;
        case "key.opacity":
          if (item.hasOpacity) reject("已有透明度关键形，请先核对或跳过本步骤");
          item.hasOpacity = true;
          break;
        case "check.pose":
          plan.samples += link.parameterId || sharedAxis ? step.samples : 1;
          break;
      }
      if (step.station.startsWith("key.") && !link.parameterId)
        sharedAxis = true;
      if (step.station.startsWith("key.") && link.parameterId) {
        const axis = model.parameters.find((p) => p.id === link.parameterId)!;
        if (axis.max <= axis.min) reject("驱动参数需有可用的取值范围");
      }
      plan.operations.push({ stepId: step.id, partId: part.id });
      const cost = plan.operations.length;
      if (
        cost > recipe.budget.maxOperations ||
        plan.samples > recipe.budget.maxSamples
      )
        throw new RiloomError(
          "RESOURCE_LIMIT",
          "执行部件数或姿态采样超出配方预算",
          {
            partId: part.id,
            stepId: step.id,
            operations: cost,
            samples: plan.samples,
          },
        );
    }
  }
  if (!plan.operations.length)
    invalid("当前条件没有可执行步骤，请调整部件或启用工位");
  // Inserting a control keeps its ancestors. Trace the final parent chain
  // to show which other drawings will move when an existing control is keyed.
  for (const [controllerId, owner] of keyed) {
    const drawingIds: string[] = [];
    for (const [drawingId, parent] of parents) {
      if (drawingId === links.get(owner.partId)!.drawingId) continue;
      let current = parent;
      while (current) {
        if (current === controllerId) {
          drawingIds.push(drawingId);
          break;
        }
        current = controls.get(current)?.parent;
      }
    }
    if (drawingIds.length)
      plan.sharedControls.push({ ...owner, controllerId, drawingIds });
  }
  return plan;
}
