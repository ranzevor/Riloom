import { createHash, randomUUID } from "node:crypto";
import { lstatSync, readFileSync, writeFileSync } from "node:fs";
import {
  RiloomError,
  maxPaintBytes,
  type BlobRef,
  type Draft,
  type PaintSelection,
  type ProjectState,
  type Receipt,
  type CommandRequest,
} from "@riloom/contracts";
import {
  paintPrepareRequest,
  paintReceiveRequest,
  paintRunRequest,
  readArtifact,
  registerPaintReturn,
  type RiloomClient,
} from "@riloom/sdk";

export const paintOptions = {
  drawing: { type: "string" },
  draft: { type: "string" },
  "draft-version": { type: "string" },
  candidate: { type: "string" },
  job: { type: "string" },
  "job-version": { type: "string" },
  part: { type: "string" },
  output: { type: "string" },
  color: { type: "string" },
  "max-pixels": { type: "string" },
  "timeout-ms": { type: "string" },
  "allow-edit-image": { type: "boolean" },
  "request-id": { type: "string" },
  wait: { type: "boolean" },
} as const;
type Values = Record<string, string | boolean | undefined>;
function value(values: Values, key: string) {
  const v = values[key];
  if (typeof v !== "string" || !v)
    throw new RiloomError("INVALID_INPUT", "请指定 --" + key);
  return v;
}
function integer(values: Values, key: string) {
  const raw = value(values, key),
    n = Number(raw);
  if (!/^[1-9][0-9]*$/.test(raw) || !Number.isSafeInteger(n))
    throw new RiloomError("INVALID_INPUT", "--" + key + " 需要正整数");
  return n;
}
function file(path: string, maxBytes: number) {
  let info;
  try {
    info = lstatSync(path);
  } catch {
    throw new RiloomError("INVALID_INPUT", "找不到输入文件");
  }
  if (
    !info.isFile() ||
    info.isSymbolicLink() ||
    !info.size ||
    info.size > maxBytes
  )
    throw new RiloomError(
      "INVALID_INPUT",
      "请选择大小不超过 " + maxBytes + " 字节的常规文件",
    );
  return readFileSync(path);
}
export function exitCode(code?: string) {
  switch (code) {
    case "INVALID_INPUT":
    case "REQUEST_ID_REUSED":
      return 2;
    case "REVISION_CONFLICT":
      return 3;
    case "RESOURCE_BUSY":
    case "PERMISSION_DENIED":
      return 4;
    case "CANCELLED":
      return 130;
    default:
      return 5;
  }
}

export async function paintCommand(
  client: RiloomClient,
  operation: string,
  values: Values,
): Promise<Receipt> {
  const jobs = ["job get", "job pause", "job cancel", "job resume"];
  if (
    (operation === "job" || operation.startsWith("job ")) &&
    !jobs.includes(operation)
  )
    throw new RiloomError(
      "INVALID_INPUT",
      "请选择 job get、pause、cancel 或 resume",
    );
  const projectId = value(values, "project");
  const requestId =
    typeof values["request-id"] === "string"
      ? values["request-id"]
      : randomUUID();
  const query = async (request: CommandRequest) => {
    const receipt = await client.execute(request);
    if (receipt.error)
      throw new RiloomError(
        receipt.error.code,
        receipt.error.message,
        receipt.error.details,
      );
    return receipt;
  };
  const opened = await query({
    workspaceId: client.workspaceId,
    command: "riloom.project.open",
    commandVersion: "1.0.0",
    requestId: randomUUID(),
    arguments: { projectId },
  });
  const state = opened.result.project as ProjectState;
  const scope = {
    projectId,
    requestId,
    expectedStorageGeneration: state.storageGeneration,
  };
  const cmd = (
    command: string,
    args: Record<string, unknown>,
    fields: Partial<CommandRequest> = {},
  ): CommandRequest => ({
    ...scope,
    command: "riloom." + command,
    commandVersion: "1.0.0",
    arguments: args,
    ...fields,
  });
  if (operation === "paint prepare") {
    let selection: PaintSelection;
    try {
      selection = JSON.parse(
        file(value(values, "input"), 1024 * 1024).toString("utf8"),
      );
    } catch (e) {
      if (e instanceof RiloomError) throw e;
      throw new RiloomError(
        "INVALID_INPUT",
        "请提供包含 editable 与 protected 多边形的选区 JSON",
      );
    }
    let original: Receipt["paintSource"];
    if (values["request-id"] !== undefined) {
      try {
        const lookup = await query(
          cmd(
            "project.getOperation",
            { requestId },
            { requestId: randomUUID() },
          ),
        );
        const prior = lookup.result.operation as Receipt;
        if (prior.command === "riloom.authoring.paint.prepare") {
          // Older successful receipts already have the revision in the preparation.
          original =
            prior.paintSource ??
            (prior.result.paintPreparation as Receipt["paintSource"]);
        }
      } catch (error) {
        if (!(error instanceof RiloomError && error.code === "NOT_FOUND"))
          throw error;
      }
    }
    // Always submit the supplied drawing and selection. The service compares
    // their complete request hash before returning a recorded outcome.
    return client.execute(
      paintPrepareRequest({
        ...scope,
        expectedStorageGeneration:
          original?.expectedStorageGeneration ?? state.storageGeneration,
        editorId: "cli",
        sourceRevision: original?.sourceRevision ?? state.revision,
        sourceStateHash: original?.sourceStateHash ?? state.stateHash,
        drawItemId: value(values, "drawing"),
        selection,
      }),
    );
  }
  if (jobs.includes(operation)) {
    return client.execute(
      cmd(
        operation.replace(" ", "."),
        { jobId: value(values, "job") },
        operation === "job get"
          ? {}
          : { expectedJobVersion: integer(values, "job-version") },
      ),
    );
  }
  const draftId = value(values, "draft");
  const load = async () => {
    const receipt = await query(
      cmd("project.getDraft", { draftId }, { requestId: randomUUID() }),
    );
    const draft = receipt.result.draft as Draft;
    if (draft.kind !== "paint" || !draft.paintPreparation)
      throw new RiloomError("INVALID_INPUT", "请指定补画草稿");
    return { draft, prep: draft.paintPreparation, receipt };
  };
  if (operation === "paint export") {
    const { prep, draft, receipt } = await load();
    const part = values.part ?? "edit";
    const ref =
      part === "edit"
        ? prep.editImageRef
        : part === "selection"
          ? prep.selectionPreviewRef
          : part === "final"
            ? draft.paintResult?.finalImageRef
            : part === "difference"
              ? draft.paintResult?.differenceRef
              : undefined;
    if (!ref)
      throw new RiloomError(
        "INVALID_INPUT",
        "请选择可用的 edit、selection、final 或 difference 图像",
      );
    const output = value(values, "output");
    const data = await readArtifact(client, projectId, ref);
    try {
      writeFileSync(output, data, { flag: "wx" });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST")
        throw new RiloomError(
          "INVALID_INPUT",
          "输出文件已存在，请指定新文件名",
        );
      throw error;
    }
    return { ...receipt, result: { draftId, part, output, blob: ref } };
  }
  const expectedDraftVersion = integer(values, "draft-version");
  const draftScope = { ...scope, draftId, expectedDraftVersion };
  switch (operation) {
    case "paint register":
    case "paint receive": {
      const source = file(value(values, "source"), maxPaintBytes);
      const registered = await registerPaintReturn(client, {
        ...draftScope,
        source,
        requestId:
          operation === "paint register"
            ? requestId
            : createHash("sha256")
                .update("paint-register:" + requestId)
                .digest("hex"),
      });
      if (registered.status !== "succeeded" || operation === "paint register")
        return registered;
      return client.execute(
        paintReceiveRequest({
          ...draftScope,
          returnAssetRef: registered.result.returnAssetRef as BlobRef,
        }),
      );
    }
    case "paint run": {
      if (!values["allow-edit-image"])
        throw new RiloomError(
          "INVALID_INPUT",
          "使用本地纯色填充前，请用 --allow-edit-image 授权本次编辑副本",
        );
      const color = value(values, "color");
      if (!/^[0-9a-fA-F]{8}$/.test(color))
        throw new RiloomError(
          "INVALID_INPUT",
          "--color 使用八位十六进制 RRGGBBAA",
        );
      const rgba = Buffer.from(color, "hex");
      const { prep } = await load();
      return client.execute(
        paintRunRequest({
          ...draftScope,
          provider: {
            id: "local-solid",
            version: "1.0.0",
            color: { r: rgba[0]!, g: rgba[1]!, b: rgba[2]!, a: rgba[3]! },
          },
          authorizedInputs: { editImageRef: prep.editImageRef },
          budget: {
            maxPixels: integer(values, "max-pixels"),
            maxCost: 0,
            timeoutMs: integer(values, "timeout-ms"),
          },
        }),
      );
    }
    case "paint discard":
      await load();
      return client.execute(
        cmd("project.discardDraft", { draftId }, { expectedDraftVersion }),
      );
    case "paint apply": {
      const { draft } = await load();
      return client.execute(
        cmd(
          "project.apply",
          { draftId, candidateId: value(values, "candidate") },
          {
            expectedDraftVersion,
            expectedRevision: draft.baseRevision,
            expectedStateHash: draft.baseStateHash,
          },
        ),
      );
    }
    default:
      throw new RiloomError(
        "INVALID_INPUT",
        "请选择 paint prepare、export、register、receive、run、apply 或 discard",
      );
  }
}
