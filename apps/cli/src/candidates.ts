import { lstatSync, readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { RiloomError, type CommandRequest } from "@riloom/contracts";
import {
  candidateListRequest,
  candidateCompareRequest,
  candidateReprepareRequest,
  candidateApplyRequest,
} from "@riloom/sdk";

export function readInput(path: string) {
  try {
    if (path !== "-" && !lstatSync(path).isFile()) throw new Error();
    const data: unknown = JSON.parse(
      readFileSync(path === "-" ? 0 : path, "utf8"),
    );
    if (!data || typeof data !== "object" || Array.isArray(data))
      throw new Error();
    return data as Record<string, unknown>;
  } catch {
    throw new RiloomError(
      "INVALID_INPUT",
      "请用 --input 指定 JSON 对象文件，或用 --input - 从标准输入读取",
    );
  }
}

export function candidateCommand(
  positionals: string[],
  values: {
    project?: string;
    input?: string;
    draft?: string;
    candidate?: string;
    "request-id"?: string;
  },
): CommandRequest {
  const action = positionals[1];
  if (
    positionals.length !== 2 ||
    !action ||
    !["list", "compare", "reprepare", "apply"].includes(action) ||
    !values.project
  )
    throw new RiloomError(
      "INVALID_INPUT",
      "请选择 candidate list、compare、reprepare 或 apply，并指定 --project",
    );
  const data = values.input ? readInput(values.input) : {};
  for (const [field, value] of [
    ["draftId", values.draft],
    ["candidateId", values.candidate],
    ["projectId", values.project],
    ["requestId", values["request-id"]],
  ] as const) {
    if (value === undefined) continue;
    if (field in data && data[field] !== value)
      throw new RiloomError(
        "INVALID_INPUT",
        "选项与输入中的 " + field + " 不一致",
      );
    data[field] = value;
  }
  const input = {
    ...data,
    projectId: values.project,
    requestId: (data.requestId === undefined
      ? randomUUID()
      : data.requestId) as string,
  };
  if (action === "list") return candidateListRequest(input);
  if (action === "compare")
    return candidateCompareRequest(
      input as Parameters<typeof candidateCompareRequest>[0],
    );
  if (!values.input)
    throw new RiloomError(
      "INVALID_INPUT",
      "请用 --input 提供已核对的候选与工程版本",
    );
  if (action === "reprepare")
    return candidateReprepareRequest(
      input as Parameters<typeof candidateReprepareRequest>[0],
    );
  return candidateApplyRequest(
    input as Parameters<typeof candidateApplyRequest>[0],
  );
}
