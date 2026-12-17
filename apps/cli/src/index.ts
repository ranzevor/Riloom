#!/usr/bin/env node
import { parseArgs } from "node:util";
import { spawn } from "node:child_process";
import { readFileSync, mkdirSync, lstatSync } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import {
  artworkImportRequest,
  psdInspectRequest,
  geometryPrepareRequest,
  layersPrepareRequest,
  layersSampleRequest,
  poseRequest,
  RiloomClient,
  waitForJob,
  recipeLimits,
} from "@riloom/sdk";
import { candidateCommand } from "./candidates.js";
import { recipeCommand } from "./recipe.js";
import { openingCommand } from "./opening.js";
import { paintCommand, paintOptions, exitCode } from "./paint.js";
import { serviceEntryPoint } from "@riloom/service";
import { runMcp } from "@riloom/mcp";
import {
  RiloomError,
  type CommandRequest,
  type ProjectState,
  type RestorePlan,
} from "@riloom/contracts";

async function connect(workspace: string): Promise<RiloomClient> {
  mkdirSync(workspace, { recursive: true });
  try {
    return await RiloomClient.connect(workspace);
  } catch (error) {
    if (!(error instanceof RiloomError) || error.code !== "RESOURCE_BUSY")
      throw error;
  }
  const child = spawn(
    process.execPath,
    [serviceEntryPoint, "--workspace", workspace],
    {
      detached: true,
      windowsHide: true,
      stdio: ["ignore", "ignore", "ignore", "ipc"],
    },
  );
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill();
      reject(new RiloomError("RESOURCE_BUSY", "工作区服务启动超时"));
    }, 15000);
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    child.on("message", (message) => {
      if (!message || typeof message !== "object" || !("type" in message))
        return;
      if (message.type === "ready" || message.type === "error") {
        clearTimeout(timer);
        resolve();
      }
    });
  });
  if (child.connected) child.disconnect();
  child.unref();
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    try {
      return await RiloomClient.connect(workspace);
    } catch (error) {
      if (!(error instanceof RiloomError) || error.code !== "RESOURCE_BUSY")
        throw error;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  throw new RiloomError("RESOURCE_BUSY", "无法启动或连接工作区服务");
}
async function main(): Promise<void> {
  const raw = process.argv.slice(2);
  if (raw[0] === "--") raw.shift();
  const { values, positionals } = parseArgs({
    args: raw,
    allowPositionals: true,
    options: {
      ...paintOptions,
      workspace: { type: "string" },
      json: { type: "boolean" },
      input: { type: "string" },
      recipe: { type: "string" },
      step: { type: "string" },
      name: { type: "string" },
      directory: { type: "string" },
      width: { type: "string" },
      height: { type: "string" },
      project: { type: "string" },
      backup: { type: "string" },
      source: { type: "string" },
      "gamut-policy": { type: "string" },
      "psd-mode": { type: "string" },
      "source-hash": { type: "string" },
    },
  });
  if (!values.workspace)
    throw new RiloomError("INVALID_INPUT", "请用 --workspace 指定工作区目录");
  const psdMode = values["psd-mode"];
  const sourceHash = values["source-hash"];
  if (
    (psdMode !== undefined || sourceHash !== undefined) &&
    (positionals[0] !== "asset" || positionals[1] !== "import")
  )
    throw new RiloomError(
      "INVALID_INPUT",
      "--psd-mode 和 --source-hash 仅用于 asset import",
    );
  if (psdMode !== undefined && psdMode !== "editable" && psdMode !== "bake")
    throw new RiloomError("INVALID_INPUT", "--psd-mode 可选 editable 或 bake");
  if (sourceHash !== undefined && !/^[a-f0-9]{64}$/.test(sourceHash))
    throw new RiloomError(
      "INVALID_INPUT",
      "--source-hash 应为预检返回的 SHA-256 小写十六进制摘要",
    );
  const gamutPolicy = values["gamut-policy"];
  if (
    gamutPolicy !== undefined &&
    (positionals[0] !== "asset" ||
      positionals[1] !== "import" ||
      (gamutPolicy !== "reject" && gamutPolicy !== "clip-srgb"))
  )
    throw new RiloomError(
      "INVALID_INPUT",
      "asset import 的 --gamut-policy 可选 reject 或 clip-srgb",
    );
  const client = await connect(path.resolve(values.workspace));
  if (positionals[0] === "mcp") {
    await runMcp(client);
    return;
  }
  try {
    const print = async (result: import("@riloom/contracts").Receipt) => {
      const target = result.result.job as
        { jobId: string; kind?: string } | undefined;
      const jobId = result.result.jobId ?? target?.jobId;
      if (values.wait && typeof jobId === "string" && result.scope.projectId) {
        const job = await waitForJob(
          client,
          result.scope.projectId,
          jobId,
          target?.kind === "recipe"
            ? { timeoutMs: recipeLimits.timeoutMs + 10000 }
            : {},
        );
        console.log(
          JSON.stringify(
            { status: job.status, jobId: job.jobId, job, receipt: result },
            null,
            values.json ? undefined : 2,
          ),
        );
        if (job.status !== "succeeded" && job.status !== "paused")
          process.exitCode = exitCode(
            job.status === "cancelled" ? "CANCELLED" : job.error?.code,
          );
        return;
      }
      console.log(JSON.stringify(result, null, values.json ? undefined : 2));
      if (result.status === "failed")
        process.exitCode = exitCode(result.error?.code);
    };
    if (positionals[0] === "paint" || positionals[0] === "job") {
      await print(await paintCommand(client, positionals.join(" "), values));
      return;
    }
    if (!positionals.length || positionals[0] === "studio") {
      const url = await client.browserLink();
      console.log(values.json ? JSON.stringify({ url }) : url);
      return;
    }
    if (positionals[0] === "stop") {
      await client.shutdown();
      console.log(
        values.json ? JSON.stringify({ stopping: true }) : "工作区服务正在停止",
      );
      return;
    }
    let request: CommandRequest;
    if (positionals[0] === "call" && values.input)
      request = JSON.parse(
        readFileSync(values.input, "utf8"),
      ) as CommandRequest;
    else if (positionals[0] === "recipe")
      request = recipeCommand(client.workspaceId, positionals, values);
    else if (positionals[0] === "candidate")
      request = candidateCommand(positionals, values);
    else if (
      positionals[0] === "opening" ||
      positionals[0] === "geometry" ||
      positionals[0] === "layers"
    ) {
      const action = positionals[1],
        layers = positionals[0] === "layers",
        opening = positionals[0] === "opening";
      if (
        opening &&
        positionals.length === 2 &&
        action === "get" &&
        values.draft &&
        values.project
      ) {
        await print(
          await openingCommand(
            client,
            action,
            values.project,
            values["request-id"] ?? randomUUID(),
            { draftId: values.draft },
          ),
        );
        return;
      }
      if (
        positionals.length !== 2 ||
        !values.project ||
        !action ||
        !(
          opening
            ? ["prepare", "review", "apply", "discard"]
            : layers
              ? ["prepare", "sample"]
              : ["prepare", "pose"]
        ).includes(action) ||
        (action !== "pose" && !values.input)
      )
        throw new RiloomError(
          "INVALID_INPUT",
          opening
            ? "请选择 opening prepare、review、apply 或 discard，指定 --project 和 --input。查看候选使用 opening get --draft"
            : layers
              ? "请选择 layers prepare 或 sample，指定 --project 和 --input。"
              : "请选择 geometry prepare 或 pose，指定 --project，并用 --input 提供 JSON 输入",
        );
      let data: Record<string, unknown> = {};
      if (values.input) {
        try {
          if (!lstatSync(values.input).isFile()) throw new Error();
          const content: unknown = JSON.parse(
            readFileSync(values.input, "utf8"),
          );
          if (!content || typeof content !== "object" || Array.isArray(content))
            throw new Error();
          data = content as Record<string, unknown>;
        } catch {
          throw new RiloomError(
            "INVALID_INPUT",
            (opening ? "衣口" : layers ? "图层" : "几何") +
              "输入需要包含 JSON 对象的常规文件",
          );
        }
      }
      if (opening) {
        await print(
          await openingCommand(
            client,
            action,
            values.project,
            values["request-id"] ?? randomUUID(),
            data,
          ),
        );
        return;
      }
      const input = {
        ...data,
        projectId: values.project,
        requestId: values["request-id"] ?? randomUUID(),
      };
      request = layers
        ? action === "prepare"
          ? layersPrepareRequest(
              input as Parameters<typeof layersPrepareRequest>[0],
            )
          : layersSampleRequest(
              input as Parameters<typeof layersSampleRequest>[0],
            )
        : action === "prepare"
          ? geometryPrepareRequest(
              input as Parameters<typeof geometryPrepareRequest>[0],
            )
          : poseRequest(input);
    } else if (
      positionals[0] === "asset" &&
      (positionals[1] === "import" || positionals[1] === "inspect")
    ) {
      if (!values.source || !values.project)
        throw new RiloomError(
          "INVALID_INPUT",
          "请用 --source 和 --project 选择 PNG 或 PSD 文件及工程",
        );
      const info = lstatSync(values.source);
      if (
        !info.isFile() ||
        info.isSymbolicLink() ||
        info.size > 16 * 1024 * 1024
      )
        throw new RiloomError(
          "INVALID_INPUT",
          "请选择 16 MiB 以内的 PNG 或 PSD 常规文件",
        );
      const opened = await client.execute({
        requestId: randomUUID(),
        command: "riloom.project.open",
        commandVersion: "1.0.0",
        workspaceId: client.workspaceId,
        arguments: { projectId: values.project },
      });
      if (opened.status === "failed")
        throw new RiloomError(opened.error!.code, opened.error!.message);
      const project = opened.result.project as ProjectState;
      const bytes = readFileSync(values.source);
      const psd =
        bytes.toString("ascii", 0, 4) === "8BPS" ||
        path.extname(values.source).toLowerCase() === ".psd";
      const input = {
        requestId: values["request-id"] ?? randomUUID(),
        projectId: values.project,
        expectedStorageGeneration: project.storageGeneration,
        name:
          values.name ??
          path.basename(values.source, path.extname(values.source)),
        source: bytes,
      };
      if (positionals[1] === "inspect" && !psd)
        throw new RiloomError("INVALID_INPUT", "请选择要预检的 PSD 文件");
      request =
        positionals[1] === "inspect"
          ? psdInspectRequest(input)
          : artworkImportRequest({
              ...input,
              expectedDraftVersion: 0,
              format: psd ? "psd" : "png",
              ...(gamutPolicy ? { gamutPolicy } : {}),
              ...(psdMode ? { psdMode } : {}),
              ...(sourceHash
                ? {
                    expectedSourceHash: {
                      algorithm: "sha256" as const,
                      digest: sourceHash,
                    },
                  }
                : {}),
            });
    } else if (positionals[0] === "backup") {
      const workspaceRequest = (
        command: string,
        args: Record<string, unknown>,
      ): CommandRequest => ({
        requestId: randomUUID(),
        command,
        commandVersion: "1.0.0",
        workspaceId: client.workspaceId,
        arguments: args,
      });
      const query = async (command: string, args: Record<string, unknown>) => {
        const receipt = await client.execute(workspaceRequest(command, args));
        if (receipt.status === "failed")
          throw new RiloomError(
            receipt.error!.code,
            receipt.error!.message,
            receipt.error!.details,
          );
        return receipt.result;
      };
      switch (positionals[1]) {
        case "list":
          request = workspaceRequest(
            "riloom.project.listBackups",
            values.project ? { projectId: values.project } : {},
          );
          break;
        case "create": {
          if (!values.project)
            throw new RiloomError("INVALID_INPUT", "请指定要备份的工程");
          const project = (
            await query("riloom.project.open", { projectId: values.project })
          ).project as ProjectState;
          request = workspaceRequest("riloom.project.backup", {
            projectId: values.project,
            expectedRevision: project.revision,
            expectedStateHash: project.stateHash,
            expectedStorageGeneration: project.storageGeneration,
          });
          break;
        }
        case "import":
          if (!values.source)
            throw new RiloomError("INVALID_INPUT", "请指定备份目录");
          request = workspaceRequest("riloom.project.importBackup", {
            directory: path.resolve(values.source),
          });
          break;
        case "restore": {
          if (!values.backup || !values.directory)
            throw new RiloomError(
              "INVALID_INPUT",
              "请指定备份和恢复后的工程目录",
            );
          const plan = (
            await query("riloom.project.prepareRestore", {
              backupId: values.backup,
            })
          ).plan as RestorePlan;
          request = workspaceRequest("riloom.project.restore", {
            backupId: values.backup,
            directory: values.directory,
            ...(plan.expectedProject
              ? { expectedProject: plan.expectedProject }
              : {}),
          });
          break;
        }
        default:
          throw new RiloomError(
            "INVALID_INPUT",
            "请选择 backup create、list、import 或 restore",
          );
      }
    } else {
      const operation = positionals.join(" ");
      const command =
        operation === "project create"
          ? "riloom.project.create"
          : operation === "project list"
            ? "riloom.project.list"
            : operation === "project get"
              ? "riloom.project.get"
              : "";
      if (!command)
        throw new RiloomError(
          "INVALID_INPUT",
          "请选择 studio、mcp、project create/list/get、asset inspect/import、candidate、layers、geometry、recipe、opening、paint、job、backup、call 或 stop",
        );
      request = {
        requestId: randomUUID(),
        command,
        commandVersion: "1.0.0",
        ...(values.project
          ? { projectId: values.project }
          : { workspaceId: client.workspaceId }),
        arguments:
          operation === "project create"
            ? {
                name: values.name ?? "新工程",
                directory: values.directory ?? "新工程.riloom",
                canvas: {
                  width: Number(values.width ?? 1024),
                  height: Number(values.height ?? 1024),
                },
              }
            : {},
      };
    }
    await print(await client.execute(request));
  } finally {
    client.close();
  }
}
void main().catch((error) => {
  const code = error instanceof RiloomError ? error.code : "INTERNAL_ERROR";
  const message = error instanceof RiloomError ? error.message : "命令执行失败";
  if (process.argv.includes("--json"))
    console.log(JSON.stringify({ error: { code, message } }));
  else console.error(message);
  process.exitCode = exitCode(code);
});
