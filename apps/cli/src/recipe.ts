import { randomUUID } from "node:crypto";
import { RiloomError, type CommandRequest } from "@riloom/contracts";
import {
  recipeStationsRequest,
  recipeListRequest,
  recipeGetRequest,
  recipeSaveRequest,
  recipeDeleteRequest,
  recipePlanRequest,
  recipeRunRequest,
  recipeRunsRequest,
  recipePreviewRequest,
} from "@riloom/sdk";
import { readInput } from "./candidates.js";

const actions = {
  stations: recipeStationsRequest,
  list: recipeListRequest,
  get: recipeGetRequest,
  save: recipeSaveRequest,
  delete: recipeDeleteRequest,
  plan: recipePlanRequest,
  run: recipeRunRequest,
  runs: recipeRunsRequest,
  preview: recipePreviewRequest,
};
export function recipeCommand(
  workspaceId: string,
  positionals: string[],
  values: {
    project?: string;
    input?: string;
    recipe?: string;
    job?: string;
    step?: string;
    "request-id"?: string;
  },
): CommandRequest {
  const action = positionals[1];
  if (positionals.length !== 2 || !action || !Object.hasOwn(actions, action))
    throw new RiloomError(
      "INVALID_INPUT",
      "请选择 recipe stations、list、get、save、delete、plan、run、runs 或 preview",
    );
  const data = values.input ? readInput(values.input) : {};
  const bind = (field: string, value: string | undefined) => {
    if (value === undefined) return;
    if (Object.hasOwn(data, field) && data[field] !== value)
      throw new RiloomError(
        "INVALID_INPUT",
        "输入与选项中的 " + field + " 不一致",
      );
    data[field] = value;
  };
  const project = ["plan", "run", "runs", "preview"].includes(action);
  if (project && !values.project)
    throw new RiloomError("INVALID_INPUT", "配方批次需要 --project");
  if (!project && values.project !== undefined)
    throw new RiloomError(
      "INVALID_INPUT",
      "个人配方使用工作区作用域，请移除 --project",
    );
  if (["save", "delete", "plan", "run"].includes(action) && !values.input)
    throw new RiloomError("INVALID_INPUT", "请用 --input 提供配方或版本前提");
  bind(
    project ? "projectId" : "workspaceId",
    project ? values.project : workspaceId,
  );
  if (action === "preview") {
    bind("jobId", values.job);
    bind("stepId", values.step);
  }
  bind("requestId", values["request-id"]);
  bind("recipeId", values.recipe);
  if (data.requestId === undefined) data.requestId = randomUUID();
  // The service checks the concrete command schema for each JSON input.
  const build = actions[action as keyof typeof actions] as (
    input: unknown,
  ) => CommandRequest;
  return build(data);
}
