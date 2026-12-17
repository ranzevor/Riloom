import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import path from "node:path";
import {
  FramedConnection,
  OwnerLock,
  connectPipe,
  readResponseFile,
  responseFileProtocol,
} from "@riloom/platform";
import {
  RiloomError,
  assetImportVersion,
  psdImportVersion,
  version,
  type PsdMode,
  type GamutPolicy,
  type StateHash,
  type CommandRequest,
  type ErrorCode,
  type Json,
  type Receipt,
} from "@riloom/contracts";

export type {
  GamutPolicy,
  GamutRange,
  WorkingImage,
  PsdMode,
  PsdInspection,
  PsdLayerInfo,
  PsdThumbnail,
  PsdComposite,
} from "@riloom/contracts";
export * from "./paint.js";
export * from "./jobs.js";
export * from "./recipe.js";
export * from "./geometry.js";
export * from "./layers.js";
export * from "./opening.js";
export * from "./candidates.js";

export function psdInspectRequest(input: {
  requestId: string;
  projectId: string;
  name: string;
  source: Uint8Array;
  expectedStorageGeneration?: string;
  expectedDraftVersion?: number;
  draftId?: string;
  editorId?: string;
  baseRevision?: number;
  baseStateHash?: StateHash;
}): CommandRequest {
  const {
    source,
    requestId,
    projectId,
    expectedStorageGeneration,
    expectedDraftVersion,
    ...args
  } = input;
  return {
    requestId,
    projectId,
    ...(expectedStorageGeneration !== undefined
      ? { expectedStorageGeneration }
      : {}),
    ...(expectedDraftVersion !== undefined ? { expectedDraftVersion } : {}),
    command: "riloom.asset.inspectPsd",
    commandVersion: version,
    arguments: { ...args, psdBase64: Buffer.from(source).toString("base64") },
  };
}

export function artworkImportRequest(input: {
  requestId: string;
  projectId: string;
  expectedStorageGeneration: string;
  expectedDraftVersion: number;
  format: "png" | "psd";
  source: Uint8Array;
  name: string;
  gamutPolicy?: GamutPolicy;
  psdMode?: PsdMode;
  expectedSourceHash?: StateHash;
  draftId?: string;
  editorId?: string;
  baseRevision?: number;
  baseStateHash?: StateHash;
}): CommandRequest {
  const {
    requestId,
    projectId,
    expectedStorageGeneration,
    expectedDraftVersion,
    format,
    source,
    ...options
  } = input;
  const psd = format === "psd";
  if (
    !psd &&
    (options.psdMode !== undefined || options.expectedSourceHash !== undefined)
  )
    throw new RiloomError(
      "INVALID_INPUT",
      "只有 PSD 导入支持分层选择和预检摘要",
    );
  return {
    requestId,
    projectId,
    expectedStorageGeneration,
    expectedDraftVersion,
    command: psd ? "riloom.asset.importPsd" : "riloom.asset.import",
    commandVersion: psd ? psdImportVersion : assetImportVersion,
    arguments: {
      ...options,
      [psd ? "psdBase64" : "pngBase64"]: Buffer.from(source).toString("base64"),
    },
  };
}

export class RiloomClient {
  private session = "";
  private responseFiles = false;
  workspaceId = "";
  private readonly pending = new Map<
    string,
    {
      resolve: (value: unknown) => void;
      reject: (error: Error) => void;
      timer: ReturnType<typeof setTimeout>;
      method: string;
    }
  >();
  private constructor(private readonly connection: FramedConnection) {
    connection.on("close", () => {
      for (const entry of this.pending.values()) {
        clearTimeout(entry.timer);
        entry.reject(
          new RiloomError("EFFECT_UNRESOLVED", "连接已中断，请查询原请求回执"),
        );
      }
      this.pending.clear();
    });
    connection.on("message", (value: unknown) => {
      if (!value || typeof value !== "object") return;
      const message = value as {
        kind?: string;
        id?: string;
        ok?: boolean;
        value?: unknown;
        file?: unknown;
        error?: {
          code: ErrorCode;
          message: string;
          details: Record<string, Json>;
        };
      };
      if (message.kind !== "response" || !message.id) return;
      const pending = this.pending.get(message.id);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pending.delete(message.id);
      if (message.ok && message.file !== undefined) {
        if (!this.responseFiles || pending.method !== "command") {
          pending.reject(
            new RiloomError(
              "EFFECT_UNRESOLVED",
              "工作区返回了未协商的响应文件",
            ),
          );
          return;
        }
        void readResponseFile(message.file, message.id, (part) =>
          this.request("response.read", part),
        ).then(pending.resolve, pending.reject);
      } else if (message.ok) pending.resolve(message.value);
      else
        pending.reject(
          new RiloomError(
            message.error?.code ?? "INTERNAL_ERROR",
            message.error?.message ?? "操作失败",
            message.error?.details ?? {},
          ),
        );
    });
  }
  static async connect(workspace: string): Promise<RiloomClient> {
    const root = realpathSync(workspace),
      owner = OwnerLock.read(path.join(root, ".riloom", "owner.sqlite"));
    if (!owner) throw new RiloomError("RESOURCE_BUSY", "工作区服务没有运行");
    const wire = await connectPipe(owner.endpoint);
    if (wire.peerPid !== owner.pid) {
      wire.close();
      throw new RiloomError("PERMISSION_DENIED", "端点与工作区所有者不一致");
    }
    const connection = new FramedConnection(wire),
      client = new RiloomClient(connection);
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          connection.close();
          reject(new RiloomError("PERMISSION_DENIED", "本地握手超时"));
        }, 10000);
        const close = () => {
          clearTimeout(timer);
          reject(new RiloomError("PERMISSION_DENIED", "本地握手失败"));
        };
        connection.once("close", close);
        const message = (value: {
          kind?: string;
          nonce?: string;
          session?: string;
          workspaceId?: string;
          generation?: string;
          responseFiles?: string;
        }) => {
          if (value.kind === "challenge" && typeof value.nonce === "string")
            void connection
              .send({ kind: "authorize", nonce: value.nonce })
              .catch(reject);
          if (
            value.kind === "ready" &&
            typeof value.session === "string" &&
            typeof value.workspaceId === "string" &&
            value.generation === owner.generation
          ) {
            client.session = value.session;
            client.workspaceId = value.workspaceId;
            client.responseFiles = value.responseFiles === responseFileProtocol;
            clearTimeout(timer);
            connection.off("close", close);
            connection.off("message", message);
            resolve();
          }
        };
        connection.on("message", message);
        void connection
          .send({
            kind: "hello",
            protocol: "riloom.ipc/1",
            responseFiles: responseFileProtocol,
            workspace: root,
            generation: owner.generation,
            clientId: randomUUID(),
          })
          .catch(reject);
      });
      return client;
    } catch (error) {
      connection.close();
      throw error;
    }
  }
  async execute(request: CommandRequest): Promise<Receipt> {
    // Materializing a complete geometry revision and its inverse can take
    // longer than reading an individual part. The budget ends at the header.
    const buildsRevision =
      this.responseFiles &&
      [
        "riloom.project.apply",
        "riloom.project.undo",
        "riloom.project.redo",
        "riloom.project.reprepareCandidate",
      ].includes(request.command);
    return this.request(
      "command",
      request,
      buildsRevision ? 120_000 : 30_000,
    ) as Promise<Receipt>;
  }
  async browserLink(): Promise<string> {
    const result = (await this.request("browser")) as { url: string };
    return result.url;
  }
  async shutdown(): Promise<void> {
    await this.request("shutdown");
  }
  close(): void {
    this.connection.close();
  }
  private async request(
    method: string,
    body?: unknown,
    timeoutMs = 30_000,
  ): Promise<unknown> {
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new RiloomError("EFFECT_UNRESOLVED", "请求超时，请查询原请求回执"),
        );
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, method });
      void this.connection
        .send({
          kind: "request",
          id,
          session: this.session,
          method,
          ...(body === undefined ? {} : { body }),
        })
        .catch((error) => {
          clearTimeout(timer);
          this.pending.delete(id);
          reject(error);
        });
    });
  }
}
