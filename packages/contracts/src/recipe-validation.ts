import {
  recipeValidator,
  stationCandidateValidator,
  stationCheckValidator,
} from "./compiled.js";
import {
  RiloomError,
  stationInputs,
  type StationRecipe,
  type RecipeStep,
} from "./schema.js";
export function validateRecipeShape(
  value: unknown,
): asserts value is StationRecipe {
  if (recipeValidator(value)) return;
  const recipe = value as Partial<StationRecipe> | null;
  // A step uses oneOf. Keep the diagnostics for its chosen station instead of
  // reporting required fields from each of the other station shapes.
  const issues = (recipeValidator.errors ?? []).filter((e) => {
    const branch = /\/oneOf\/(\d+)\//.exec(e.schemaPath);
    if (!branch) return e.keyword !== "oneOf";
    const i = Number(e.instancePath.split("/")[2]);
    const station = recipe?.steps?.[i]?.station;
    return stationInputs[Number(branch[1])]?.station === station;
  });
  const issue = issues[0] ?? recipeValidator.errors?.[0];
  const path =
    (issue?.instancePath ?? "") +
    (issue?.keyword === "required"
      ? "/" + String(issue.params.missingProperty)
      : issue?.keyword === "additionalProperties"
        ? "/" + String(issue.params.additionalProperty)
        : "");
  const [, collection, index, field] = path.split("/");
  const step =
    collection === "steps" ? recipe?.steps?.[Number(index)] : undefined;
  const part =
    collection === "parts" ? recipe?.parts?.[Number(index)] : undefined;
  const location = step
    ? "第 " + (Number(index) + 1) + " 步"
    : part
      ? "第 " + (Number(index) + 1) + " 个部件"
      : "配方";
  const labels: Record<string, string> = {
    name: "配方名称",
    driverName: "共享参数名称",
    parts: "目标部件",
    steps: "制作步骤",
    columns: "列数",
    rows: "行数",
    gain: "幅度倍数",
    outline: "轮廓点",
    pivot: "转轴",
    label: "部件名称",
    samples: "采样数",
    spacing: "最大边长",
    low: "起始透明度",
    high: "结束透明度",
    degrees: "摆动角度",
    offset: "顶部位移",
    station: "工位标识",
    maxVertices: "网格顶点数",
    maxSamples: "采样预算",
    timeoutMs: "时限",
    maxOperations: "部件操作数",
  };
  const key = field ?? (collection === "budget" ? index : collection);
  const label =
    key && Object.hasOwn(labels, key) ? labels[key] : path || "字段";
  const limit = issue?.params.limit;
  const reason =
    typeof limit === "number"
      ? ["minimum", "minItems", "minLength"].includes(issue!.keyword)
        ? "至少为 " + limit
        : "最多为 " + limit
      : issue?.keyword === "required"
        ? "不能为空"
        : issue?.keyword === "additionalProperties"
          ? "不是可用字段"
          : "格式无效";
  throw new RiloomError("INVALID_INPUT", location + " · " + label + reason, {
    fields: [path],
    ...(typeof step?.id === "string" ? { stepId: step.id } : {}),
    ...(typeof part?.id === "string" ? { partId: part.id } : {}),
  });
}
export function validateStationOutput(step: RecipeStep, value: unknown) {
  const checker = step.station === "check.pose";
  const validator = checker ? stationCheckValidator : stationCandidateValidator;
  if (!validator(value)) {
    const fields = [
      ...new Set(
        (validator.errors ?? []).map(
          (e) =>
            e.instancePath +
            (e.keyword === "required"
              ? "/" + String(e.params.missingProperty)
              : ""),
        ),
      ),
    ].slice(0, 12);
    throw new RiloomError(
      "INVALID_INPUT",
      "工位返回的" +
        (checker ? "检查结果" : "候选") +
        "不符合契约，请核对 " +
        (fields[0] || "结果类型"),
      { fields, stepId: step.id, station: step.station },
    );
  }
}
