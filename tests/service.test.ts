import { afterEach, describe, expect, it, vi } from "vitest";
import { once, EventEmitter } from "node:events";
import path from "node:path";
import { fileURLToPath } from "node:url";
import http from "node:http";
import { spawn } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  startService,
  type RunningService,
} from "../apps/service/dist/index.js";
import { RiloomClient } from "../packages/sdk/dist/index.js";
import { Application } from "../packages/application/dist/index.js";
import { RiloomError } from "../packages/contracts/dist/index.js";
import {
  connectPipe,
  FramedConnection,
  maxFrameBytes,
  ResponseFiles,
  readResponseFile,
  OwnerLock,
  type Wire,
} from "../packages/platform/dist/index.js";
import {
  fixture,
  temporaryDirectory,
  removeDirectory,
  request,
  success,
  parameter,
} from "./helpers.js";
import type {
  Draft,
  Candidate,
  Receipt,
} from "../packages/contracts/dist/index.js";

let directory: string | undefined, service: RunningService | undefined;
const clients: RiloomClient[] = [];
const transports: StdioClientTransport[] = [];
afterEach(async () => {
  for (const transport of transports.splice(0)) await transport.close();
  for (const client of clients.splice(0)) client.close();
  await service?.close();
  service = undefined;
  if (directory) removeDirectory(directory);
  directory = undefined;
});
async function setup() {
  directory = temporaryDirectory();
  const workspace = path.join(directory, "workspace");
  const storage = { lockDirectory: path.join(directory, "locks") };
  service = await startService({ workspace, storage });
  const client = await RiloomClient.connect(workspace);
  clients.push(client);
  return { workspace, storage, client, running: service };
}
async function browser(client: RiloomClient, existingCookie?: string) {
  const url = new URL(await client.browserLink()),
    origin = url.origin;
  const response = await fetch(origin + "/api/v1/session", {
    method: "POST",
    headers: {
      Origin: origin,
      "Content-Type": "application/json",
      ...(existingCookie ? { Cookie: existingCookie } : {}),
    },
    body: JSON.stringify({ token: url.hash.slice(1) }),
  });
  expect(response.status).toBe(200);
  const session = (await response.json()) as { csrf: string };
  return {
    origin,
    token: url.hash.slice(1),
    cookie: response.headers.get("set-cookie")!.split(";")[0]!,
    csrf: session.csrf,
  };
}
function rawHttp(url: string, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { headers: { Host: host } }, (res) => {
      res.resume();
      resolve(res.statusCode!);
    });
    req.on("error", reject);
  });
}
describe("workspace service transports", () => {
  it("keeps an existing tab authorized after a second launch for that workspace", async () => {
    const { client } = await setup();
    const first = await browser(client);
    const next = await browser(client, first.cookie);
    expect(next.cookie === first.cookie).toBe(true);
    expect(next.csrf === first.csrf).toBe(true);
    const res = await fetch(first.origin + "/api/v1/commands", {
      method: "POST",
      headers: {
        Cookie: next.cookie,
        Origin: first.origin,
        "Content-Type": "application/json",
        "X-Riloom-CSRF": first.csrf,
      },
      body: JSON.stringify(
        request(
          "riloom.project.list",
          { limit: 1 },
          { workspaceId: client.workspaceId },
        ),
      ),
    });
    expect(res.status).toBe(200);
  });
  it("keeps browser sessions usable in two running workspaces", async () => {
    const { client, storage } = await setup();
    const workspace = path.join(directory!, "second-workspace");
    const second = await startService({ workspace, storage });
    try {
      const other = await RiloomClient.connect(workspace);
      clients.push(other);
      const sessions = [await browser(client), await browser(other)];
      const jar = new Map(
        sessions.map(({ cookie }) => {
          const i = cookie.indexOf("=");
          return [cookie.slice(0, i), cookie] as const;
        }),
      );
      expect(jar.size).toBe(2);
      for (const [index, session] of sessions.entries()) {
        const res = await fetch(session.origin + "/api/v1/session", {
          headers: { Cookie: [...jar.values()].join("; ") },
        });
        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({
          workspaceId: [client, other][index]!.workspaceId,
        });
      }
    } finally {
      await second.close();
    }
  });
  it.skipIf(process.platform === "win32")(
    "allows discovery to retry a Unix endpoint that is not listening yet",
    async () => {
      directory = temporaryDirectory();
      await expect(
        connectPipe(path.join(directory, "starting.sock")),
      ).rejects.toMatchObject({ code: "RESOURCE_BUSY" });
    },
  );
  it("accepts new clients after a connection closes before its handshake", async () => {
    const { running, workspace } = await setup();
    const abandoned = await connectPipe(running.endpoint);
    abandoned.close();
    await new Promise((resolve) => setTimeout(resolve, 30));
    const connected = await RiloomClient.connect(workspace);
    clients.push(connected);
    expect(
      (
        await connected.execute(
          request(
            "riloom.project.list",
            {},
            { workspaceId: connected.workspaceId },
          ),
        )
      ).status,
    ).toBe("succeeded");
  });
  it("serves one model through IPC, HTTP and real MCP stdio", async () => {
    const { client, workspace, running } = await setup();
    const session = await browser(client);
    const created = success(
      await client.execute(
        request(
          "riloom.project.create",
          {
            name: "共享工程",
            directory: "shared.riloom",
            canvas: { width: 256, height: 256 },
          },
          { workspaceId: client.workspaceId },
        ),
      ),
    );
    const projectId = created.result.projectId as string;
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [
        fileURLToPath(new URL("../apps/cli/dist/index.js", import.meta.url)),
        "mcp",
        "--workspace",
        workspace,
      ],
      stderr: "pipe",
    });
    transports.push(transport);
    const mcp = new Client({ name: "riloom-integration", version: "1.0.0" });
    await mcp.connect(transport);
    const workspaceTool = (await mcp.listTools()).tools.find(
      (tool) => tool.name === "riloom.workspace.get",
    )!;
    expect(workspaceTool.inputSchema.required).not.toContain("workspaceId");
    const currentWorkspace = await mcp.callTool({
      name: "riloom.workspace.get",
      arguments: {
        requestId: "discover-workspace",
        commandVersion: "1.0.0",
        arguments: {},
      },
    });
    expect(currentWorkspace.isError).not.toBe(true);
    expect(currentWorkspace.structuredContent).toMatchObject({
      scope: { workspaceId: client.workspaceId },
    });

    const catalog = await mcp.listTools();
    expect(
      catalog.tools.some((tool) => tool.name === "riloom.project.saveDraft"),
    ).toBe(true);
    const base = await client.execute(
      request("riloom.project.get", {}, { projectId }),
    );
    const state = base.result.project as { stateHash: unknown };
    const input = request(
      "riloom.project.saveDraft",
      {
        draftId: "shared-draft",
        editorId: "mcp-editor",
        baseRevision: 0,
        baseStateHash: state.stateHash,
        editGeneration: 1,
        changes: [{ type: "addParameter", after: parameter() }],
      },
      { projectId, expectedDraftVersion: 0 },
    );
    const { command: toolName, ...arguments_ } = input;
    const saved = await mcp.callTool({ name: toolName, arguments: arguments_ });
    expect(saved.isError).toBe(false);
    const draft = (saved.structuredContent as unknown as Receipt).result
      .draft as Draft;
    const candidate = success(
      await client.execute(
        request(
          "riloom.project.prepareDraft",
          { draftId: draft.draftId },
          { projectId, expectedDraftVersion: draft.draftVersion },
        ),
      ),
    ).result.candidate as Candidate;
    const applied = await fetch(session.origin + "/api/v1/commands", {
      method: "POST",
      headers: {
        Origin: session.origin,
        Cookie: session.cookie,
        "Content-Type": "application/json",
        "X-Riloom-CSRF": session.csrf,
      },
      body: JSON.stringify(
        request(
          "riloom.project.apply",
          { draftId: draft.draftId, candidateId: candidate.candidateId },
          {
            projectId,
            expectedDraftVersion: 1,
            expectedRevision: 0,
            expectedStateHash: state.stateHash as never,
          },
        ),
      ),
    });
    expect(success((await applied.json()) as Receipt).afterRevision).toBe(1);
    const queried = await fetch(
      session.origin + "/api/v1/projects/" + projectId,
      { headers: { Cookie: session.cookie } },
    );
    expect(((await queried.json()) as Receipt).result.project).toMatchObject({
      revision: 1,
      model: { parameters: [parameter()] },
    });
    await mcp.close();
    expect(
      (await client.execute(request("riloom.project.get", {}, { projectId })))
        .result.project,
    ).toMatchObject({ revision: 1 });
    expect((await fetch(running.url)).status).toBe(200);
  });
  it("rejects untrusted Host, Origin, missing CSRF and reused launch tokens", async () => {
    const { client, running } = await setup(),
      session = await browser(client);
    expect(await rawHttp(running.url, "attacker.invalid")).toBe(403);
    const endpoint = session.origin + "/api/v1/commands";
    const body = JSON.stringify(
      request("riloom.project.list", {}, { workspaceId: client.workspaceId }),
    );
    expect(
      (
        await fetch(endpoint, {
          method: "POST",
          headers: {
            Origin: "https://attacker.invalid",
            Cookie: session.cookie,
            "Content-Type": "application/json",
            "X-Riloom-CSRF": session.csrf,
          },
          body,
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(endpoint, {
          method: "POST",
          headers: {
            Origin: session.origin,
            Cookie: session.cookie,
            "Content-Type": "application/json",
          },
          body,
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(session.origin + "/api/v1/session", {
          method: "POST",
          headers: {
            Origin: session.origin,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ token: session.token }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(endpoint, {
          method: "POST",
          headers: {
            Origin: session.origin,
            Cookie: session.cookie,
            "Content-Type": "application/json",
            "X-Riloom-CSRF": session.csrf,
          },
          body,
        })
      ).status,
    ).toBe(200);
  });
  it("rejects a second owner and releases locks after a failed HTTP listen", async () => {
    const { workspace, storage, running } = await setup();
    await expect(startService({ workspace, storage })).rejects.toThrow("使用");
    const other = path.join(directory!, "other");
    await expect(
      startService({
        workspace: other,
        storage,
        port: Number(new URL(running.url).port),
      }),
    ).rejects.toMatchObject({ code: "EADDRINUSE" });
    const recovered = await startService({ workspace: other, storage });
    await recovered.close();
  });
  it("replays persisted project events across reconnect and service restart", async () => {
    const { client, running, workspace, storage } = await setup(),
      session = await browser(client);
    const created = success(
      await client.execute(
        request(
          "riloom.project.create",
          {
            name: "事件工程",
            directory: "events.riloom",
            canvas: { width: 256, height: 256 },
          },
          { workspaceId: client.workspaceId },
        ),
      ),
    );
    const projectId = created.result.projectId as string,
      stateHash = created.result.stateHash;
    await client.execute(
      request(
        "riloom.project.saveDraft",
        {
          draftId: "events-draft",
          editorId: "editor",
          baseRevision: 0,
          baseStateHash: stateHash,
          editGeneration: 1,
          changes: [],
        },
        { projectId, expectedDraftVersion: 0 },
      ),
    );
    const response = await fetch(
      running.url + "/api/v1/events?projectId=" + projectId + "&after=0",
      { headers: { Cookie: session.cookie } },
    );
    const reader = response.body!.getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toContain(
      '"type":"draft.saved"',
    );
    await reader.cancel();
    client.close();
    await running.close();
    service = await startService({ workspace, storage });
    const restarted = await RiloomClient.connect(workspace);
    clients.push(restarted);
    const fresh = await browser(restarted);
    expect(
      (
        await fetch(service.url + "/api/v1/session", {
          headers: { Cookie: session.cookie },
        })
      ).status,
    ).toBe(403);
    const replay = await fetch(
      service.url + "/api/v1/events?projectId=" + projectId + "&after=0",
      { headers: { Cookie: fresh.cookie } },
    );
    const replayReader = replay.body!.getReader();
    expect(
      new TextDecoder().decode((await replayReader.read()).value),
    ).toContain('"sequence":1');
    await replayReader.cancel();
  });
  it("rejects a discovered endpoint with a different operating-system process", async () => {
    const { running, storage } = await setup();
    const fakeWorkspace = path.join(directory!, "fake");
    const isolated = await startService({ workspace: fakeWorkspace, storage });
    await isolated.close();
    const fake = new OwnerLock(
      path.join(fakeWorkspace, ".riloom", "owner.sqlite"),
      {
        pid: process.pid + 1000000,
        generation: running.generation,
        endpoint: running.endpoint,
      },
    );
    try {
      await expect(RiloomClient.connect(fakeWorkspace)).rejects.toThrow(
        "所有者不一致",
      );
    } finally {
      fake.close();
    }
  });
  it("starts through the CLI, reuses the same service and stops cleanly", async () => {
    directory = temporaryDirectory();
    const workspace = path.join(directory, "cli");
    const entry = fileURLToPath(
      new URL("../apps/cli/dist/index.js", import.meta.url),
    );
    const run = async (...args: string[]) => {
      const child = spawn(
        process.execPath,
        [entry, ...args, "--workspace", workspace, "--json"],
        {
          windowsHide: true,
          stdio: ["ignore", "pipe", "pipe"],
          env: {
            ...process.env,
            LOCALAPPDATA: path.join(directory!, "state"),
            XDG_STATE_HOME: path.join(directory!, "state"),
          },
        },
      );
      let stdout = "",
        stderr = "";
      child.stdout.on("data", (chunk) => {
        stdout += chunk;
      });
      child.stderr.on("data", (chunk) => {
        stderr += chunk;
      });
      const [code] = await once(child, "exit");
      expect(code, stderr).toBe(0);
      return JSON.parse(stdout) as Receipt;
    };
    try {
      const created = await run(
        "project",
        "create",
        "--name",
        "命令行工程",
        "--directory",
        "cli.riloom",
      );
      expect(
        (
          await run(
            "project",
            "get",
            "--project",
            created.result.projectId as string,
          )
        ).result.project,
      ).toMatchObject({ revision: 0, model: { name: "命令行工程" } });
      const saved = await run(
        "backup",
        "create",
        "--project",
        created.result.projectId as string,
      );
      const info = saved.result
        .backup as import("../packages/contracts/dist/index.js").BackupInfo;
      const restored = await run(
        "backup",
        "restore",
        "--backup",
        info.backupId,
        "--directory",
        "restored-cli.riloom",
      );
      expect(restored.result.project).toMatchObject({
        revision: 0,
        model: { name: "命令行工程" },
      });
      const listed = await run("backup", "list");
      expect(listed.result.items).toHaveLength(1);
    } finally {
      const client = await RiloomClient.connect(workspace);
      await client.shutdown();
      client.close();
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  });

  it("shares backup restoration across MCP and HTTP and requires reopening old sessions", async () => {
    const { client, workspace } = await setup(),
      session = await browser(client);
    const created = success(
      await client.execute(
        request(
          "riloom.project.create",
          {
            name: "恢复授权",
            directory: "authorization.riloom",
            canvas: { width: 100, height: 100 },
          },
          { workspaceId: client.workspaceId },
        ),
      ),
    );
    const projectId = created.result.projectId as string;
    const state = success(
      await client.execute(request("riloom.project.get", {}, { projectId })),
    ).result
      .project as import("../packages/contracts/dist/index.js").ProjectState;
    await fetch(session.origin + "/api/v1/projects/" + projectId, {
      headers: { Cookie: session.cookie },
    });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [
        fileURLToPath(new URL("../apps/cli/dist/index.js", import.meta.url)),
        "mcp",
        "--workspace",
        workspace,
      ],
      stderr: "pipe",
    });
    transports.push(transport);
    const mcp = new Client({
      name: "riloom-backup-integration",
      version: "1.0.0",
    });
    await mcp.connect(transport);
    expect(
      (await mcp.listTools()).tools.find(
        (tool) => tool.name === "riloom.project.restore",
      )?.annotations?.destructiveHint,
    ).toBe(true);
    const saved = await mcp.callTool({
      name: "riloom.project.backup",
      arguments: {
        requestId: "mcp-backup",
        commandVersion: "1.0.0",
        workspaceId: client.workspaceId,
        arguments: {
          projectId,
          expectedRevision: state.revision,
          expectedStateHash: state.stateHash,
          expectedStorageGeneration: state.storageGeneration,
        },
      },
    });
    expect(saved.isError).toBe(false);
    const backup = (saved.structuredContent as unknown as Receipt).result
      .backup as import("../packages/contracts/dist/index.js").BackupInfo;
    const response = await fetch(session.origin + "/api/v1/commands", {
      method: "POST",
      headers: {
        Origin: session.origin,
        Cookie: session.cookie,
        "Content-Type": "application/json",
        "X-Riloom-CSRF": session.csrf,
      },
      body: JSON.stringify(
        request(
          "riloom.project.restore",
          {
            backupId: backup.backupId,
            directory: "restored-auth.riloom",
            expectedProject: {
              storageGeneration: state.storageGeneration,
              revision: state.revision,
              stateHash: state.stateHash,
            },
          },
          { workspaceId: client.workspaceId },
        ),
      ),
    });
    expect(
      success((await response.json()) as Receipt).result.project,
    ).toMatchObject({ revision: 0 });
    await expect(
      client.execute(request("riloom.project.get", {}, { projectId })),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    expect(
      (
        await fetch(session.origin + "/api/v1/projects/" + projectId, {
          headers: { Cookie: session.cookie },
        })
      ).status,
    ).toBe(403);
    const reopened = success(
      await client.execute(
        request(
          "riloom.project.open",
          { projectId },
          { workspaceId: client.workspaceId },
        ),
      ),
    );
    expect(reopened.result.project).toMatchObject({ revision: 0 });
    expect(
      (await client.execute(request("riloom.project.get", {}, { projectId })))
        .status,
    ).toBe("succeeded");
    await mcp.close();
  });
});

describe("internal framing", () => {
  it("reassembles an apply, its replay and the stored receipt through the SDK without advancing twice", async () => {
    const f = fixture();
    try {
      const { projectId } = f.create();
      const draft = success(
        f.save(projectId, [{ type: "addParameter", after: parameter() }]),
      ).result.draft as Draft;
      const submit = f.applyRequest(
        projectId,
        draft,
        f.prepare(projectId, draft),
      );
      f.close();
      const running = await startService({
        workspace: f.directory,
        storage: { lockDirectory: f.lockDirectory },
      });
      try {
        const client = await RiloomClient.connect(f.directory);
        const original = FramedConnection.prototype.send;
        let references = 0;
        // Exercise negotiation and retrieval with the real service. Only the
        // inline/file boundary is forced here; the size test uses a 24 MiB frame.
        const transport = vi
          .spyOn(FramedConnection.prototype, "send")
          .mockImplementation(function (
            this: FramedConnection,
            message,
            oversized,
          ) {
            if (oversized) {
              references++;
              return oversized(Buffer.from(JSON.stringify(message)));
            }
            return original.call(this, message);
          });
        try {
          const applied = success(await client.execute(submit));
          expect(applied.afterRevision).toBe(1);
          expect(await client.execute(submit)).toEqual(applied);
          const saved = success(
            await client.execute(
              request(
                "riloom.project.getOperation",
                { requestId: submit.requestId },
                { projectId },
              ),
            ),
          );
          expect(saved.result.operation).toEqual(applied);
          expect(references).toBe(3);
          expect(
            success(
              await client.execute(
                request("riloom.project.get", {}, { projectId }),
              ),
            ).result.project,
          ).toMatchObject({ revision: 1 });
        } finally {
          transport.mockRestore();
          client.close();
        }
      } finally {
        await running.close();
      }
    } finally {
      f.dispose();
    }
  });

  it("delivers an oversized response by reference and checks identity, order and UTF-8 across parts", async () => {
    const wire = new EventEmitter() as Wire;
    const connection = new FramedConnection(wire);
    const files = new ResponseFiles();
    const other = new ResponseFiles();
    const head = { kind: "response", id: "large-apply", ok: true };
    const prefix = JSON.stringify({ ...head, value: "" }).indexOf('""') + 1;
    const text =
      "a".repeat(1024 * 1024 - 1 - prefix) +
      "纸舟" +
      "b".repeat(maxFrameBytes - 1024 * 1024);
    const message = { ...head, value: text };
    let checks = 0;
    try {
      await expect(connection.send(message)).rejects.toThrow(
        "Frame exceeds limit",
      );
      let recovered: unknown;
      await connection.send(message, async (bytes) => {
        const ref = files.register(bytes, () => {
          checks++;
        });
        expect(ref.bytes).toBeGreaterThan(maxFrameBytes);
        const first = { fileId: ref.fileId, offset: 0 };
        await expect(other.read(first)).rejects.toMatchObject({
          code: "NOT_FOUND",
        });
        await expect(files.read({ ...first, offset: 1 })).rejects.toMatchObject(
          { code: "INVALID_INPUT" },
        );
        recovered = await readResponseFile(ref, head.id, (part) =>
          files.read(part),
        );
        await expect(files.read(first)).rejects.toMatchObject({
          code: "NOT_FOUND",
        });
      });
      expect(recovered === text).toBe(true);
      expect(checks).toBeGreaterThan(1);
      const small = Buffer.from(JSON.stringify({ ...head, value: "原操作" }));
      const register = () => files.register(small, () => {});
      await expect(
        readResponseFile(register(), "another", (part) => files.read(part)),
      ).rejects.toMatchObject({ code: "EFFECT_UNRESOLVED" });
      await expect(
        readResponseFile(
          { ...register(), sha256: "0".repeat(64) },
          head.id,
          (part) => files.read(part),
        ),
      ).rejects.toMatchObject({ code: "EFFECT_UNRESOLVED" });
      const left = register();
      files.close();
      await expect(
        files.read({ fileId: left.fileId, offset: 0 }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
    } finally {
      files.close();
      other.close();
    }
  });

  it("rolls back an apply that cannot return a receipt to an inline-only client", async () => {
    const f = fixture();
    try {
      const { projectId } = f.create();
      const app = new Application(f.store, "service", "test-cursor");
      const draft = success(
        f.save(projectId, [{ type: "addParameter", after: parameter() }]),
      ).result.draft as Draft;
      const candidate = f.prepare(projectId, draft);
      const input = f.applyRequest(projectId, draft, candidate);
      const before = f.project(projectId);
      const failed = await app.executeWithWorker(
        input,
        async () => {
          throw new Error("unexpected worker");
        },
        () => {},
        (receipt) => {
          expect(receipt.afterRevision).toBe(before.revision + 1);
          throw new RiloomError("RESOURCE_LIMIT", "回执超出可用帧");
        },
      );
      expect(failed.error?.code).toBe("RESOURCE_LIMIT");
      expect(f.execute(input)).toEqual(failed);
      expect(f.project(projectId)).toEqual(before);
      const accepted = success(
        f.execute(f.applyRequest(projectId, draft, candidate)),
      );
      expect(accepted.afterRevision).toBe(before.revision + 1);
    } finally {
      f.dispose();
    }
  });

  it("accepts fragmented frames and rejects oversized or invalid UTF-8 input", async () => {
    class TestWire extends EventEmitter {
      peerPid = process.pid;
      peerUser = "test";
      closed = false;
      async send() {}
      close() {
        this.closed = true;
        this.emit("close");
      }
    }
    const wire = new TestWire(),
      connection = new FramedConnection(wire as Wire),
      messages: unknown[] = [];
    connection.on("message", (value) => messages.push(value));
    const body = Buffer.from('{"kind":"message"}'),
      header = Buffer.alloc(4);
    header.writeUInt32LE(body.length);
    const frame = Buffer.concat([header, body]);
    wire.emit("data", frame.subarray(0, 2));
    wire.emit("data", frame.subarray(2));
    expect(messages).toEqual([{ kind: "message" }]);
    const invalid = Buffer.from([1, 0, 0, 0, 255]);
    wire.emit("data", invalid);
    expect(wire.closed).toBe(true);
    const other = new TestWire();
    new FramedConnection(other as Wire);
    header.writeUInt32LE(maxFrameBytes + 1);
    other.emit("data", header);
    expect(other.closed).toBe(true);
  });
});
