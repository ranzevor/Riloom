import { afterEach, expect, it } from "vitest";
import path from "node:path";
import { readFileSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { PNG } from "pngjs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  startService,
  type RunningService,
} from "../apps/service/dist/index.js";
import {
  artworkImportRequest,
  paintPrepareRequest,
  paintReceiveRequest,
  readArtifact,
  registerPaintReturn,
  RiloomClient,
} from "../packages/sdk/dist/index.js";
import { randomUUID } from "node:crypto";
import { colorPsd, profile, colorPng } from "./color-fixtures.js";
import type {
  Receipt,
  BlobRef,
  PaintJob,
  Candidate,
  Asset,
  Draft,
  DrawItem,
  LayerGroup,
  ProjectState,
} from "../packages/contracts/dist/index.js";
import {
  temporaryDirectory,
  removeDirectory,
  request,
  success,
} from "./helpers.js";

let directory: string | undefined,
  service: RunningService | undefined,
  client: RiloomClient | undefined,
  transport: StdioClientTransport | undefined;
afterEach(async () => {
  const current = { transport, client, service, directory };
  transport = undefined;
  client = undefined;
  service = undefined;
  directory = undefined;
  try {
    await current.transport?.close();
  } finally {
    current.client?.close();
    try {
      await current.service?.close();
    } finally {
      if (current.directory) removeDirectory(current.directory);
    }
  }
});

async function setup() {
  directory = temporaryDirectory();
  const workspace = path.join(directory, "workspace");
  service = await startService({
    workspace,
    storage: { lockDirectory: path.join(directory, "locks") },
  });
  client = await RiloomClient.connect(workspace);
  const created = success(
    await client.execute(
      request(
        "riloom.project.create",
        {
          name: "素材",
          directory: "images.riloom",
          canvas: { width: 1024, height: 1024 },
        },
        { workspaceId: client.workspaceId },
      ),
    ),
  );
  const projectId = created.result.projectId as string;
  transport = new StdioClientTransport({
    command: process.execPath,
    args: [
      path.resolve("apps/cli/dist/index.js"),
      "mcp",
      "--workspace",
      workspace,
    ],
    stderr: "pipe",
  });
  const mcp = new Client({ name: "asset-protocol", version: "1.0.0" });
  await mcp.connect(transport);
  const state = success(
    await client.execute(request("riloom.project.get", {}, { projectId })),
  ).result.project as ProjectState;
  async function cliImport(filename: string, clip = false): Promise<Receipt> {
    const child = spawn(
      process.execPath,
      [
        path.resolve("apps/cli/dist/index.js"),
        "asset",
        "import",
        "--workspace",
        workspace,
        "--project",
        projectId,
        "--source",
        filename,
        ...(clip ? ["--gamut-policy", "clip-srgb"] : []),
        "--json",
      ],
      { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
    );
    let stdout = "",
      stderr = "";
    child.stdout.on("data", (value) => {
      stdout += value;
    });
    child.stderr.on("data", (value) => {
      stderr += value;
    });
    const exitCode = await new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    expect(exitCode, stderr + stdout).toBe(0);
    return success(JSON.parse(stdout) as Receipt);
  }

  return { directory, client, projectId, mcp, state, cliImport };
}
async function browserCommands(client: RiloomClient) {
  const launch = new URL(await client.browserLink());
  const sessionResponse = await fetch(launch.origin + "/api/v1/session", {
    method: "POST",
    headers: { Origin: launch.origin, "Content-Type": "application/json" },
    body: JSON.stringify({ token: launch.hash.slice(1) }),
  });
  const cookie = sessionResponse.headers.get("set-cookie")!.split(";")[0]!,
    session = (await sessionResponse.json()) as { csrf: string };
  return (command: unknown) =>
    fetch(launch.origin + "/api/v1/commands", {
      method: "POST",
      headers: {
        Origin: launch.origin,
        Cookie: cookie,
        "Content-Type": "application/json",
        "X-Riloom-CSRF": session.csrf,
      },
      body: JSON.stringify(command),
    });
}

it("hands a paint draft from the SDK to CLI export, MCP return and HTTP application, then waits for the local provider", async () => {
  const { client, directory, projectId, mcp, state } = await setup();
  const browser = await browserCommands(client);
  const entry = async (args: string[], code = 0) => {
    const child = spawn(
      process.execPath,
      [
        path.resolve("apps/cli/dist/index.js"),
        ...args,
        "--project",
        projectId,
        "--workspace",
        path.join(directory, "workspace"),
        "--json",
      ],
      { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
    );
    let stdout = "",
      stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    const exit = await new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    expect(exit, stderr + stdout).toBe(code);
    return JSON.parse(stdout) as Receipt;
  };
  const raw = Buffer.from([17, 20, 31, 1, 70, 80, 90, 0]);
  const png = (pixels: Buffer) =>
    PNG.sync.write(
      Object.assign(new PNG(), { width: 2, height: 1, data: pixels, gamma: 0 }),
    );
  const scope = {
    projectId,
    expectedStorageGeneration: state.storageGeneration,
  };
  const imp = success(
    await client.execute(
      artworkImportRequest({
        ...scope,
        requestId: randomUUID(),
        expectedDraftVersion: 0,
        source: png(raw),
        name: "线条",
        format: "png",
      }),
    ),
  );
  const apply = (s: ProjectState, draft: Draft, candidate: Candidate) =>
    request(
      "riloom.project.apply",
      { draftId: draft.draftId, candidateId: candidate.candidateId },
      {
        ...scope,
        expectedRevision: s.revision,
        expectedStateHash: s.stateHash,
        expectedDraftVersion: draft.draftVersion,
      },
    );
  const model = success(
    await client.execute(
      apply(
        state,
        imp.result.draft as Draft,
        imp.result.candidate as Candidate,
      ),
    ),
  ).result.project as ProjectState;
  const prepare = (s: ProjectState) =>
    paintPrepareRequest({
      ...scope,
      requestId: randomUUID(),
      editorId: "sdk",
      sourceRevision: s.revision,
      sourceStateHash: s.stateHash,
      drawItemId: s.model.drawItems![0]!.id,
      selection: {
        editable: [
          [
            { x: 0, y: 0 },
            { x: 1, y: 0 },
            { x: 1, y: 1 },
            { x: 0, y: 1 },
          ],
        ],
        protected: [],
      },
    });
  const prep = success(await client.execute(prepare(model)));
  const draft = prep.result.draft as Draft;
  const external = path.join(directory, "edit.png");
  const download = [
    "paint",
    "export",
    "--draft",
    draft.draftId,
    "--output",
    external,
  ];
  await entry(download);
  expect(readFileSync(external)).toEqual(
    await readArtifact(client, projectId, draft.paintPreparation!.editImageRef),
  );
  const red = png(Buffer.from([255, 0, 0, 255, 255, 0, 0, 255]));
  writeFileSync(external, red);
  await entry(download, 2);
  const { tools } = await mcp.listTools();
  expect(tools.map((t) => t.name)).toEqual(
    expect.arrayContaining([
      "riloom.authoring.paint.prepare",
      "riloom.authoring.paint.receive",
      "riloom.authoring.paint.run",
      "riloom.job.cancel",
    ]),
  );
  const registered = success(
    await registerPaintReturn(client, {
      ...scope,
      requestId: randomUUID(),
      draftId: draft.draftId,
      expectedDraftVersion: 1,
      source: readFileSync(external),
    }),
  );
  const { command, ...input } = paintReceiveRequest({
    ...scope,
    requestId: randomUUID(),
    draftId: draft.draftId,
    expectedDraftVersion: 1,
    returnAssetRef: registered.result.returnAssetRef as BlobRef,
  });
  const result = await mcp.callTool({ name: command, arguments: input });
  expect(result.isError).toBe(false);
  const returned = success(result.structuredContent as unknown as Receipt);
  const sent = await browser(
    apply(
      model,
      returned.result.draft as Draft,
      returned.result.candidate as Candidate,
    ),
  );
  expect(sent.ok).toBe(true);
  const updated = success((await sent.json()) as Receipt).result
    .project as ProjectState;
  const working = updated.model.assets!.at(-1)!;
  expect(await readArtifact(client, projectId, working.pixels)).toEqual(
    Buffer.from([255, 0, 0, 255, 70, 80, 90, 0]),
  );
  const again = success(await client.execute(prepare(updated))).result
    .draft as Draft;
  const provider = [
    "paint",
    "run",
    "--draft",
    again.draftId,
    "--draft-version",
    "1",
    "--color",
    "3571c5ff",
    "--max-pixels",
    "2",
    "--timeout-ms",
    "15000",
  ];
  await entry(provider, 2);
  const done = (await entry([
    ...provider,
    "--allow-edit-image",
    "--wait",
  ])) as unknown as { status: string; job: PaintJob; receipt: Receipt };
  expect(done.receipt.status).toBe("accepted");
  expect(done.status).toBe("succeeded");
  expect(done.job.result).toMatchObject({
    changedPixels: 1,
    outsideChanges: 1,
  });
  const next = await entry([
    "paint",
    "receive",
    "--source",
    external,
    "--draft",
    again.draftId,
    "--draft-version",
    "2",
  ]);
  expect(next.result.draftVersion).toBe(3);
  expect(readFileSync(external)).toEqual(red);
}, 60000);

it("shares large PNG imports across real MCP, HTTP, CLI and SDK entry points", async () => {
  const { directory, client, projectId, mcp, state, cliImport } = await setup();
  const data = Buffer.alloc(640 * 640 * 4);
  let seed = 1234567;
  for (let i = 0; i < data.length; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    data[i] = seed >>> 24;
  }
  const source = PNG.sync.write(
    Object.assign(new PNG(), { width: 640, height: 640, data, gamma: 0 }),
  );
  expect(source.length).toBeGreaterThan(1048576);
  const catalog = await mcp.listTools();
  for (const name of ["riloom.asset.import", "riloom.asset.importPsd"]) {
    expect(
      catalog.tools.find((tool) => tool.name === name)?.inputSchema.properties,
    ).toMatchObject({
      commandVersion: { default: "1.1.0" },
      arguments: {
        properties: { gamutPolicy: { enum: ["reject", "clip-srgb"] } },
      },
    });
  }
  expect(
    catalog.tools.find((tool) => tool.name === "riloom.asset.import")
      ?.annotations?.readOnlyHint,
  ).toBe(false);
  const input = request(
    "riloom.asset.import",
    { name: "噪声", pngBase64: source.toString("base64") },
    { projectId, expectedDraftVersion: 0 },
  );
  const { command, ...arguments_ } = input;
  const response = await mcp.callTool({ name: command, arguments: arguments_ });
  expect(
    response.isError,
    JSON.stringify(response.structuredContent ?? response.content).slice(
      0,
      1200,
    ),
  ).toBe(false);
  const imported = response.structuredContent as unknown as Receipt;
  expect(await client.execute(input)).toEqual(imported);
  const post = await browserCommands(client);
  const candidate = imported.result.candidate as Candidate;
  const applied = await post(
    request(
      "riloom.project.apply",
      { draftId: candidate.draftId, candidateId: candidate.candidateId },
      {
        projectId,
        expectedDraftVersion: 1,
        expectedRevision: state.revision,
        expectedStateHash: state.stateHash,
      },
    ),
  );
  expect(success((await applied.json()) as Receipt).afterRevision).toBe(1);
  const asset = imported.result.asset as Asset;
  const read = success(
    await client.execute(
      request("riloom.asset.read", { blob: asset.pixels }, { projectId }),
    ),
  );
  expect(Buffer.from(read.result.data as string, "base64")).toEqual(data);
  const filename = path.join(directory, "input.png");
  writeFileSync(filename, source);
  expect((await cliImport(filename)).result.asset).toMatchObject({
    width: 640,
    height: 640,
  });
}, 60000);

it("reads layered PSD and mask channels through MCP, CLI and SDK", async () => {
  const { client, projectId, mcp, cliImport } = await setup();
  const psdFile = path.resolve("tests/fixtures/paper-boat.psd");
  const cliPsd = await cliImport(psdFile);
  expect(cliPsd.result.assets).toHaveLength(5);
  expect(cliPsd.result.groups).toHaveLength(5);
  const maskedFile = path.resolve("tests/fixtures/masked-window.psd");
  const cliMasked = await cliImport(maskedFile);
  expect(
    (cliMasked.result.groups as LayerGroup[]).filter((group) => group.mask),
  ).toHaveLength(2);
  const psd = request(
    "riloom.asset.importPsd",
    { name: "双层窗", psdBase64: readFileSync(maskedFile).toString("base64") },
    { projectId, expectedDraftVersion: 0 },
  );
  const { command: psdName, ...psdArgs } = psd;
  const psdResult = await mcp.callTool({ name: psdName, arguments: psdArgs });
  expect(psdResult.isError).toBe(false);
  const replay = success(await client.execute(psd));
  expect(replay).toEqual(psdResult.structuredContent);
  const mask = (replay.result.drawings as DrawItem[]).find(
    (drawing) => drawing.mask,
  )!.mask!;
  expect(mask.coverage).toEqual(
    (cliMasked.result.drawings as DrawItem[]).find((drawing) => drawing.mask)!
      .mask!.coverage,
  );
  const { command: readName, ...readArgs } = request(
    "riloom.asset.read",
    { blob: mask.coverage, offset: 10, length: 4 },
    { projectId },
  );
  const readMask = await mcp.callTool({ name: readName, arguments: readArgs });
  expect(readMask.isError).toBe(false);
  const readReceipt = success(readMask.structuredContent as unknown as Receipt);
  expect(Buffer.from(readReceipt.result.data as string, "base64")).toEqual(
    Buffer.from([128, 128, 255, 255]),
  );
}, 60000);

it("shares ICC diagnostics, clipping and draft verification across clients", async () => {
  const { directory, client, projectId, mcp, state, cliImport } = await setup();
  const icc = colorPsd(profile(), true);
  const args = artworkImportRequest({
    projectId,
    expectedDraftVersion: 0,
    expectedStorageGeneration: state.storageGeneration,
    requestId: "icc-protocol",
    format: "psd",
    source: icc,
    name: "广色域",
  });
  const { command: iccTool, ...toolInput } = args;
  const rejected = await mcp.callTool({ name: iccTool, arguments: toolInput });
  expect(rejected.isError).toBe(true);
  expect(rejected.structuredContent).toMatchObject({
    error: {
      details: {
        feature: "out-of-gamut",
        ranges: [
          { psdLayer: 3, pixels: 1 },
          { psdLayer: 4, pixels: 1 },
        ],
      },
    },
  });
  expect(await client.execute(args)).toEqual(rejected.structuredContent);
  const clip = {
    ...args,
    requestId: "icc-clip",
    arguments: { ...args.arguments, gamutPolicy: "clip-srgb" },
  };
  const converted = success(await client.execute(clip));
  const clippedDraft = converted.result.draft as Draft;
  const recheck = request(
    "riloom.project.saveDraft",
    {
      draftId: "rebased-icc",
      editorId: "studio",
      editGeneration: 1,
      baseRevision: clippedDraft.baseRevision,
      baseStateHash: clippedDraft.baseStateHash,
      changes: clippedDraft.changes,
    },
    {
      projectId,
      expectedDraftVersion: 0,
      expectedStorageGeneration: state.storageGeneration,
    },
  );
  const rechecked = success(await client.execute(recheck));
  expect(rechecked.result.draft).toMatchObject({
    draftVersion: 1,
    changes: clippedDraft.changes,
  });
  const { command: saveTool, ...saveArgs } = recheck;
  expect(
    (await mcp.callTool({ name: saveTool, arguments: saveArgs }))
      .structuredContent,
  ).toEqual(rechecked);
  const replacement = structuredClone(clippedDraft.changes);
  replacement.find((c) => c.type === "addAsset")!.after.working!
    .changedPixels++;
  const invalid = await client.execute({
    ...recheck,
    requestId: "invalid-icc-edit",
    expectedDraftVersion: 1,
    arguments: {
      ...recheck.arguments,
      editGeneration: 2,
      changes: replacement,
    },
  });
  expect(invalid.error?.code).toBe("INVALID_INPUT");
  const { command: clipTool, ...clipArgs } = clip;
  expect(
    (await mcp.callTool({ name: clipTool, arguments: clipArgs }))
      .structuredContent,
  ).toEqual(converted);
  const post = await browserCommands(client);
  const fromHttp = await post(clip);
  expect(await fromHttp.json()).toEqual(converted);
  const iccFile = path.join(directory, "input.psd");
  writeFileSync(iccFile, icc);
  const throughCli = await cliImport(iccFile, true);
  const first = (converted.result.assets as Asset[])[0]!;
  expect((throughCli.result.assets as Asset[])[0]!.working).toEqual(
    first.working,
  );
  for (const [blob, expected] of [
    [first.pixels, Buffer.from([141, 90, 66, 255, 255, 0, 0, 0])],
    [first.working!.profile, profile()],
    [first.working!.pixels, Buffer.from([150, 87, 61, 255, 255, 0, 0, 0])],
  ] as const) {
    const { command: name, ...reader } = request(
      "riloom.asset.read",
      { blob },
      { projectId },
    );
    const result = await mcp.callTool({ name, arguments: reader });
    const content = success(result.structuredContent as unknown as Receipt);
    expect(Buffer.from(content.result.data as string, "base64")).toEqual(
      expected,
    );
  }
  const filename = path.join(directory, "input.png");
  writeFileSync(filename, colorPng([141, 90, 66, 255]));
  expect((await cliImport(filename)).result.asset).toMatchObject({
    colorSource: "icc",
    working: { mode: "convert", changedPixels: 1, gamutPolicy: "reject" },
  });
}, 60000);
