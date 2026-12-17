import { afterEach, expect, it } from "vitest";
import path from "node:path";
import { readFileSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { PNG } from "pngjs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { clippedPsd } from "./psd-fixtures.js";
import { paintCommand } from "../apps/cli/dist/paint.js";
import {
  startService,
  type RunningService,
} from "../apps/service/dist/index.js";
import {
  artworkImportRequest,
  psdInspectRequest,
  type PsdInspection,
  candidateCompareRequest,
  candidateReprepareRequest,
  recipeSaveRequest,
  recipeStationsRequest,
  recipeRunRequest,
  jobGetRequest,
  waitForRecipeJob,
  type StationRecipe,
  candidateApplyRequest,
  type CandidateComparison,
  geometryPrepareRequest,
  layersPrepareRequest,
  layersSampleRequest,
  openingPrepareRequest,
  openingReviewRequest,
  openingApplyRequest,
  poseRequest,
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
  CommandRequest,
  Asset,
  Draft,
  DrawItem,
  LayerGroup,
  ProjectState,
} from "../packages/contracts/dist/index.js";
import {
  temporaryDirectory,
  removeDirectory,
  parameter,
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

async function openWorkspace() {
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
  const state = success(
    await client.execute(request("riloom.project.get", {}, { projectId })),
  ).result.project as ProjectState;
  return { directory, workspace, client, projectId, state };
}

async function setup() {
  const project = await openWorkspace();
  const { workspace, directory, projectId } = project;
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
  const entry = cliEntry(directory, projectId);
  async function cliImport(filename: string, clip = false): Promise<Receipt> {
    return success(
      await entry([
        "asset",
        "import",
        "--source",
        filename,
        ...(clip ? ["--gamut-policy", "clip-srgb"] : []),
      ]),
    );
  }

  return { ...project, mcp, cliImport };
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

function cliEntry(directory: string, projectId: string) {
  return async (args: string[], code = 0, input?: unknown) => {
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
      { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] },
    );
    child.stdin.end(input === undefined ? undefined : JSON.stringify(input));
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
}

it("limits paint discard to paint drafts and replays CLI preparation with its original source", async () => {
  const { client, directory, projectId, state } = await openWorkspace();
  const entry = cliEntry(directory, projectId);
  const scope = {
    projectId,
    expectedStorageGeneration: state.storageGeneration,
  };
  const call = async (
    name: string,
    args: Record<string, unknown>,
    extra: Partial<CommandRequest> = {},
  ) =>
    success(
      await client.execute(
        request("riloom.project." + name, args, { ...scope, ...extra }),
      ),
    ).result;
  const input = path.join(directory, "selection.json");
  const selection = {
    editable: [
      [
        { x: 0, y: 0 },
        { x: 1, y: 0 },
        { x: 1, y: 1 },
        { x: 0, y: 1 },
      ],
    ],
    protected: [],
  };
  const imp = success(
    await client.execute(
      artworkImportRequest({
        ...scope,
        requestId: randomUUID(),
        expectedDraftVersion: 0,
        format: "png",
        name: "画片",
        source: colorPng([1, 2, 3, 255, 10, 20, 30, 1], []),
      }),
    ),
  ).result;
  const apply = async (
    model: ProjectState,
    draft: Draft,
    candidate: Candidate,
  ) =>
    (
      await call(
        "apply",
        { draftId: draft.draftId, candidateId: candidate.candidateId },
        {
          expectedRevision: model.revision,
          expectedStateHash: model.stateHash,
          expectedDraftVersion: draft.draftVersion,
        },
      )
    ).project as ProjectState;
  const project = await apply(
    state,
    imp.draft as Draft,
    imp.candidate as Candidate,
  );
  const ordinary = (
    await call(
      "saveDraft",
      {
        draftId: randomUUID(),
        editorId: "sdk",
        baseRevision: project.revision,
        baseStateHash: project.stateHash,
        editGeneration: 1,
        changes: [{ type: "addParameter", after: parameter() }],
      },
      { expectedDraftVersion: 0 },
    )
  ).draft as Draft;
  const discard = (id: string) => [
    "paint",
    "discard",
    "--draft",
    id,
    "--draft-version",
    "1",
  ];
  expect((await entry(discard(ordinary.draftId), 2)).error?.code).toBe(
    "INVALID_INPUT",
  );
  expect((await call("getDraft", { draftId: ordinary.draftId })).draft).toEqual(
    ordinary,
  );
  const drawing = project.model.drawItems![0]!.id;
  const id = randomUUID(),
    failedId = randomUUID();
  const cli = (requestId: string, drawItem = drawing) =>
    paintCommand(client, "paint prepare", {
      project: projectId,
      input,
      drawing: drawItem,
      "request-id": requestId,
    });
  writeFileSync(input, JSON.stringify(selection));
  const prepared = success(
    await entry([
      "paint",
      "prepare",
      "--drawing",
      drawing,
      "--input",
      input,
      "--request-id",
      id,
    ]),
  );
  const paint = prepared.result.draft as Draft;
  expect(await cli(id)).toEqual(prepared);
  const blocked = JSON.stringify({
    ...selection,
    protected: selection.editable,
  });
  writeFileSync(input, blocked);
  const failed = await cli(failedId);
  expect(failed.error?.code).toBe("INVALID_INPUT");
  const candidate = (
    await call(
      "prepareDraft",
      { draftId: ordinary.draftId },
      { expectedDraftVersion: 1 },
    )
  ).candidate as Candidate;
  const changed = await apply(project, ordinary, candidate);
  expect(changed.revision).toBe(project.revision + 1);
  expect(await cli(failedId)).toEqual(failed);
  await expect(cli(id)).rejects.toMatchObject({ code: "REQUEST_ID_REUSED" });
  writeFileSync(input, JSON.stringify(selection));
  expect(await cli(id)).toEqual(prepared);
  await expect(cli(id, "other")).rejects.toMatchObject({
    code: "REQUEST_ID_REUSED",
  });
  const terminal = success(await entry(discard(paint.draftId)));
  expect(terminal.result.draft).toMatchObject({
    draftStatus: "discarded",
    draftVersion: 2,
  });
  expect(await cli(id)).toEqual(prepared);
  expect((await call("getDraft", { draftId: paint.draftId })).draft).toEqual(
    terminal.result.draft,
  );
}, 60000);

it("hands a paint draft from the SDK to CLI export, MCP return and HTTP application, then waits for the local provider", async () => {
  const { client, directory, projectId, mcp, state } = await setup();
  const browser = await browserCommands(client);
  const entry = cliEntry(directory, projectId);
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
      commandVersion: {
        default: name === "riloom.asset.importPsd" ? "1.2.0" : "1.1.0",
      },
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

it("hands PSD preflight from MCP to CLI, samples the shared editable draft, then bakes the same source through HTTP", async () => {
  const { projectId, directory, client, mcp, state } = await setup();
  const cli = cliEntry(directory, projectId);
  const source = clippedPsd(),
    file = path.join(directory, "glaze.psd");
  writeFileSync(file, source);
  const input = {
    name: "glaze",
    source,
    projectId,
    expectedStorageGeneration: state.storageGeneration,
  };
  const check = psdInspectRequest({ ...input, requestId: randomUUID() });
  const { command, ...body } = check;
  const inspected = await mcp.callTool({ name: command, arguments: body });
  const inspection = success(inspected.structuredContent as unknown as Receipt)
    .result.inspection as PsdInspection;
  expect(inspection.layers[2]).toMatchObject({ clipped: true, clipBase: 1 });
  expect(
    success(await cli(["asset", "inspect", "--source", file])).result
      .inspection,
  ).toEqual(inspection);
  const id = randomUUID();
  const receipt = success(
    await cli([
      "asset",
      "import",
      "--source",
      file,
      "--psd-mode",
      "editable",
      "--source-hash",
      inspection.sourceHash.digest,
      "--request-id",
      id,
    ]),
  );
  expect(
    await client.execute(
      artworkImportRequest({
        ...input,
        requestId: id,
        expectedDraftVersion: 0,
        format: "psd",
        psdMode: "editable",
        expectedSourceHash: inspection.sourceHash,
      }),
    ),
  ).toEqual(receipt);
  const draft = receipt.result.draft as Draft;
  const [base, clip] = receipt.result.drawings as DrawItem[];
  const sample = layersSampleRequest({
    projectId,
    requestId: randomUUID(),
    targetId: clip!.id,
    x: 8.5,
    y: 12.5,
    draftId: draft.draftId,
    draftVersion: draft.draftVersion,
  });
  expect(success(await client.execute(sample)).result).toMatchObject({
    clipBaseId: base!.id,
    clipCoverage: expect.closeTo(128 / 255, 6),
    drawingId: clip!.id,
  });
  const http = await browserCommands(client);
  const bake = artworkImportRequest({
    ...input,
    requestId: randomUUID(),
    expectedDraftVersion: 0,
    format: "psd",
    psdMode: "bake",
    expectedSourceHash: inspection.sourceHash,
  });
  const baked = success((await (await http(bake)).json()) as Receipt);
  expect(baked.result).toMatchObject({
    psdMode: "bake",
    assets: [{ psdComposite: { method: "psd-merged-v1" } }],
  });
  expect(await client.execute(bake)).toEqual(baked);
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

it("shares one versioned geometry candidate and world pose across CLI, MCP, SDK and Studio's HTTP transport", async () => {
  const { client, mcp, projectId, state, directory } = await setup();
  const cli = cliEntry(directory, projectId);
  const commands = await browserCommands(client);
  const scope = {
    projectId,
    expectedStorageGeneration: state.storageGeneration,
  };
  const imported = success(
    await client.execute(
      artworkImportRequest({
        ...scope,
        requestId: randomUUID(),
        expectedDraftVersion: 0,
        format: "png",
        name: "双翼",
        source: colorPng([255, 0, 0, 1, 0, 0, 255, 255], []),
      }),
    ),
  ).result;
  const draft = imported.draft as Draft;
  const drawing = imported.drawing as DrawItem;
  const args = {
    expectedStorageGeneration: state.storageGeneration,
    draftId: draft.draftId,
    editorId: draft.editorId,
    expectedDraftVersion: draft.draftVersion,
    baseRevision: state.revision,
    baseStateHash: state.stateHash,
    edits: [
      {
        op: "grid" as const,
        drawItemId: drawing.id,
        meshId: "wings",
        columns: 3,
        rows: 2,
      },
    ],
  };
  const input = path.join(directory, "grid.json");
  writeFileSync(input, JSON.stringify(args));
  const requestId = randomUUID();
  const cliReceipt = success(
    await cli([
      "geometry",
      "prepare",
      "--input",
      input,
      "--request-id",
      requestId,
    ]),
  );
  const replay = geometryPrepareRequest({ ...args, requestId, projectId });
  expect(success(await client.execute(replay))).toEqual(cliReceipt);
  const { command, ...body } = replay;
  const tools = await mcp.listTools();
  expect(tools.tools.map((t) => t.name)).toEqual(
    expect.arrayContaining([command, "riloom.evaluate.pose"]),
  );
  expect(
    (await mcp.callTool({ name: command, arguments: body })).structuredContent,
  ).toEqual(cliReceipt);
  const version = (cliReceipt.result.draft as Draft).draftVersion;
  const preview = poseRequest({
    projectId,
    requestId: randomUUID(),
    draftId: draft.draftId,
    draftVersion: version,
  });
  const { command: query, ...params } = preview;
  const pose = success(await client.execute(preview)).result.geometry;
  expect(pose).toMatchObject({
    meshes: [
      {
        vertices: [
          [drawing.x, drawing.y],
          [drawing.x + 1, drawing.y],
          [drawing.x + 2, drawing.y],
          [drawing.x, drawing.y + 1],
          [drawing.x + 1, drawing.y + 1],
          [drawing.x + 2, drawing.y + 1],
        ],
      },
    ],
  });
  const inspection = await mcp.callTool({ name: query, arguments: params });
  expect(
    (inspection.structuredContent as unknown as Receipt).result.geometry,
  ).toEqual(pose);
  expect(
    success(await cli(["geometry", "pose"])).result.geometry,
  ).toMatchObject({ meshes: [] });
  const applied = await commands(
    request(
      "riloom.project.apply",
      {
        draftId: draft.draftId,
        candidateId: (cliReceipt.result.candidate as Candidate).candidateId,
      },
      {
        ...scope,
        expectedDraftVersion: version,
        expectedRevision: state.revision,
        expectedStateHash: state.stateHash,
      },
    ),
  );
  expect(applied.ok).toBe(true);
  expect(
    success((await applied.json()) as Receipt).result.project,
  ).toMatchObject({
    revision: state.revision + 1,
    model: { formatVersion: "1.6.0" },
  });
  expect(success(await cli(["geometry", "pose"])).result.geometry).toEqual(
    pose,
  );
}, 30000);

it("prepares one PSD opening through CLI, inspects it through MCP, reviews in Studio and applies through the SDK", async () => {
  const { client, mcp, projectId, state, directory } = await setup();
  const cli = cliEntry(directory, projectId);
  const commands = await browserCommands(client);
  const scope = {
    projectId,
    expectedStorageGeneration: state.storageGeneration,
  };
  const imported = success(
    await client.execute(
      artworkImportRequest({
        ...scope,
        requestId: randomUUID(),
        expectedDraftVersion: 0,
        format: "psd",
        name: "双层窗",
        source: readFileSync(path.resolve("tests/fixtures/masked-window.psd")),
      }),
    ),
  ).result;
  const base = success(
    await client.execute(
      request(
        "riloom.project.apply",
        {
          draftId: (imported.draft as Draft).draftId,
          candidateId: (imported.candidate as Candidate).candidateId,
        },
        {
          ...scope,
          expectedDraftVersion: 1,
          expectedRevision: state.revision,
          expectedStateHash: state.stateHash,
        },
      ),
    ),
  ).result.project as ProjectState;
  const [body, fabric] = base.model.drawItems!;
  const args = {
    expectedStorageGeneration: base.storageGeneration,
    sourceRevision: base.revision,
    sourceStateHash: base.stateHash,
    editorId: "tailor",
    recipe: {
      fabricId: fabric!.id,
      bodyId: body!.id,
      frontOrder: 1,
      backOrder: -1,
      cut: {
        axis: "x" as const,
        front: "positive" as const,
        points: [
          { x: 0, y: 15 },
          { x: 48, y: 17 },
        ],
      },
    },
  };
  const input = path.join(directory, "opening.json"),
    requestId = randomUUID();
  writeFileSync(input, JSON.stringify(args));
  const receipt = success(
    await cli([
      "opening",
      "prepare",
      "--input",
      input,
      "--request-id",
      requestId,
    ]),
  );
  const replay = openingPrepareRequest({ ...args, projectId, requestId });
  expect(await client.execute(replay)).toEqual(receipt);
  const { command, ...bodyArgs } = replay;
  const inspection = await mcp.callTool({ name: command, arguments: bodyArgs });
  expect(inspection.structuredContent).toEqual(receipt);
  const draft = receipt.result.draft as Draft;
  const target = {
    ...scope,
    draftId: draft.draftId,
    candidateId: draft.opening!.candidateId,
  };
  const reviewed = await commands(
    openingReviewRequest({
      ...target,
      requestId: randomUUID(),
      expectedDraftVersion: 1,
      visualReview: "accepted",
    }),
  );
  expect(reviewed.ok).toBe(true);
  const review = success((await reviewed.json()) as Receipt).result;
  expect(review.draft).toMatchObject({
    draftVersion: 2,
    opening: { visualReview: "accepted" },
  });
  const read = success(await cli(["opening", "get", "--draft", draft.draftId]));
  expect(read.result.candidate).toEqual(review.candidate);
  const applied = success(
    await client.execute(
      openingApplyRequest({
        ...target,
        requestId: randomUUID(),
        expectedDraftVersion: 2,
        expectedRevision: base.revision,
        expectedStateHash: base.stateHash,
      }),
    ),
  );
  const model = (applied.result.project as ProjectState).model;
  expect(model.drawItems).toHaveLength(3);
  expect(model.drawItems).toContainEqual(body);
  expect(model.assets!.filter((a) => a.opening)).toHaveLength(2);
}, 30000);

it("S2 shares field choices and the same prepared result across CLI, MCP, HTTP and SDK", async () => {
  const { client, mcp, projectId, state, directory } = await setup();
  const cli = cliEntry(directory, projectId),
    http = await browserCommands(client);
  const scope = {
    projectId,
    expectedStorageGeneration: state.storageGeneration,
  };
  const local = parameter("angle", "手工角度"),
    remote = { ...local, name: "外部角度", value: 10 };
  async function save(editorId: string, after: typeof local) {
    const draftId = randomUUID();
    success(
      await client.execute(
        request(
          "riloom.project.saveDraft",
          {
            draftId,
            editorId,
            baseRevision: state.revision,
            baseStateHash: state.stateHash,
            editGeneration: 1,
            changes: [{ type: "addParameter", after }],
          },
          { ...scope, expectedDraftVersion: 0 },
        ),
      ),
    );
    const candidate = success(
      await client.execute(
        request(
          "riloom.project.prepareDraft",
          { draftId },
          { ...scope, expectedDraftVersion: 1 },
        ),
      ),
    ).result.candidate as Candidate;
    return {
      draftId,
      candidateId: candidate.candidateId,
      expectedDraftVersion: 1,
    };
  }
  const first = await save("manual", local);
  const current = success(
    await client.execute(
      candidateApplyRequest({
        ...scope,
        ...first,
        expectedRevision: state.revision,
        expectedStateHash: state.stateHash,
        requestId: randomUUID(),
      }),
    ),
  ).result.project as ProjectState;
  const target = await save("incoming", remote);
  const listing = success(
    await cli(["candidate", "list", "--input", "-"], 0, { activeOnly: true }),
  );
  expect(listing.result).toMatchObject({
    total: 1,
    items: [{ candidateId: target.candidateId }],
  });
  const compare = candidateCompareRequest({
    ...target,
    projectId,
    requestId: randomUUID(),
  });
  const detail = success((await (await http(compare)).json()) as Receipt).result
    .comparison as CandidateComparison;
  expect(detail.differences).toMatchObject([
    { status: "conflict", field: "object", current: local, candidate: remote },
  ]);
  const viaCli = success(
    await cli([
      "candidate",
      "compare",
      "--draft",
      target.draftId,
      "--candidate",
      target.candidateId,
    ]),
  );
  expect(viaCli.result.comparison).toEqual(detail);
  const invalid = {
    ...target,
    projectId,
    requestId: randomUUID(),
    expectedStorageGeneration: "",
  };
  const malformed = candidateCompareRequest(invalid);
  expect(malformed.expectedStorageGeneration).toBe("");
  await expect(client.execute(malformed)).rejects.toMatchObject({
    code: "INVALID_INPUT",
  });
  const direct = await http({ ...compare, expectedStorageGeneration: "" });
  expect(((await direct.json()) as Receipt).error?.code).toBe("INVALID_INPUT");
  expect(
    (await cli(["candidate", "compare", "--input", "-"], 2, invalid)).error
      ?.code,
  ).toBe("INVALID_INPUT");
  expect(
    (
      await cli(["candidate", "compare", "--input", "-"], 2, {
        ...target,
        expectedStateHash: null,
      })
    ).error?.code,
  ).toBe("INVALID_INPUT");
  const pinned = {
    ...scope,
    ...target,
    expectedRevision: current.revision,
    expectedStateHash: current.stateHash,
  };
  const proposed = {
    ...pinned,
    requestId: randomUUID(),
    editorId: "author",
    choices: [
      {
        kind: "parameter" as const,
        objectId: local.id,
        field: "object",
        choice: "candidate" as const,
      },
    ],
  };
  const result = success(
    await cli(["candidate", "reprepare", "--input", "-"], 0, proposed),
  );
  const replay = candidateReprepareRequest(proposed);
  expect(await client.execute(replay)).toEqual(result);
  const { command, ...args } = replay;
  expect(
    (await mcp.callTool({ name: command, arguments: args })).structuredContent,
  ).toEqual(result);
  const candidate = result.result.candidate as Candidate;
  const apply = {
    ...pinned,
    draftId: candidate.draftId,
    candidateId: candidate.candidateId,
    requestId: randomUUID(),
  };
  const applied = success(
    await cli(["candidate", "apply", "--input", "-"], 0, apply),
  );
  expect((applied.result.project as ProjectState).model.parameters).toEqual([
    remote,
  ]);
  expect(await client.execute(candidateApplyRequest(apply))).toEqual(applied);
  expect(
    (
      await cli(["candidate", "reprepare", "--input", "-"], 3, {
        ...proposed,
        requestId: randomUUID(),
      })
    ).error?.code,
  ).toBe("REVISION_CONFLICT");
});

it("T14 shares the workspace library, pinned input, worker receipt and resulting candidate across CLI, MCP, HTTP and SDK", async () => {
  const { client, projectId, state, directory, mcp } = await setup();
  const api = await browserCommands(client);
  const cli = cliEntry(directory, projectId);
  const input = success(
    await client.execute(
      artworkImportRequest({
        projectId,
        expectedStorageGeneration: state.storageGeneration,
        requestId: randomUUID(),
        expectedDraftVersion: 0,
        format: "psd",
        name: "纸舟",
        source: readFileSync(path.resolve("tests/fixtures/paper-boat.psd")),
      }),
    ),
  ).result;
  const base = success(
    await client.execute(
      candidateApplyRequest({
        projectId,
        expectedStorageGeneration: state.storageGeneration,
        expectedRevision: state.revision,
        expectedStateHash: state.stateHash,
        requestId: randomUUID(),
        expectedDraftVersion: 1,
        draftId: (input.draft as Draft).draftId,
        candidateId: (input.candidate as Candidate).candidateId,
      }),
    ),
  ).result.project as ProjectState;
  const catalog = success(
    await client.execute(
      recipeStationsRequest({
        workspaceId: client.workspaceId,
        requestId: randomUUID(),
      }),
    ),
  );
  expect(catalog.result.capabilities).toContainEqual(
    expect.objectContaining({
      station: "check.pose",
      resultType: "CheckResult",
      inputSchema: expect.any(Object),
      outputSchema: expect.any(Object),
    }),
  );
  const recipe: StationRecipe = {
    protocolVersion: "riloom.recipe/1",
    id: "sails",
    name: "帆与灯",
    driverName: "风",
    parts: [
      { id: "sail", label: "帆", gain: 1, pivot: [0.5, 1] },
      { id: "light", label: "灯", gain: 0.5, pivot: [0.5, 1] },
    ],
    steps: [
      {
        id: "grid",
        version: "1.0.0",
        station: "mesh.grid",
        columns: 4,
        rows: 3,
        enabled: true,
        dependsOn: [],
      },
      {
        id: "check",
        version: "1.0.0",
        station: "check.pose",
        samples: 3,
        rejectFold: true,
        enabled: true,
        dependsOn: ["grid"],
      },
    ],
    budget: {
      maxSamples: 20,
      maxOperations: 20,
      maxVertices: 1000,
      timeoutMs: 60000,
    },
  };
  const save = recipeSaveRequest({
    workspaceId: client.workspaceId,
    requestId: randomUUID(),
    recipe,
    expectedVersion: 0,
  });
  const callMcp = async ({ command, ...fields }: CommandRequest) =>
    (await mcp.callTool({ name: command, arguments: fields }))
      .structuredContent as unknown as Receipt;
  const recorded = success(await callMcp(save));
  expect(success(await client.execute(save))).toEqual(recorded);
  expect((await (await api(save)).json()) as Receipt).toEqual(recorded);
  const runInput = {
    projectId,
    requestId: randomUUID(),
    expectedStorageGeneration: base.storageGeneration,
    expectedRevision: base.revision,
    expectedStateHash: base.stateHash,
    editorId: "maker",
    recipeId: recipe.id,
    recipeVersion: 1,
    bindings: recipe.parts.map((p, i) => ({
      partId: p.id,
      drawingId: base.model.drawItems!.find(
        (d) => d.name === ["船帆", "灯芯"][i],
      )!.id,
    })),
  };
  const ready = success(
    await cli(["recipe", "plan", "--input", "-"], 0, {
      ...runInput,
      requestId: randomUUID(),
    }),
  );
  expect(ready.result.plan).toMatchObject({ operations: expect.any(Array) });
  const accepted = await cli(["recipe", "run", "--input", "-"], 0, runInput);
  expect(accepted.status).toBe("accepted");
  const run = recipeRunRequest(runInput);
  expect(await callMcp(run)).toEqual(accepted);
  expect(await client.execute(run)).toEqual(accepted);
  const job = await waitForRecipeJob(
    client,
    projectId,
    accepted.result.jobId as string,
  );
  expect(job.status, job.error?.message).toBe("succeeded");
  expect(job.steps.map((s) => s.visits.length)).toEqual([2, 2]);
  const polled = (await (
    await api(
      jobGetRequest({ projectId, requestId: randomUUID(), jobId: job.jobId }),
    )
  ).json()) as Receipt;
  expect(success(polled).result.job).toEqual(job);
  const result = job.result!;
  if (!("candidateId" in result)) throw new Error("expected candidate");
  const { candidateId, draftId } = result;
  const detail = success(
    await callMcp(
      candidateCompareRequest({
        requestId: randomUUID(),
        projectId,
        candidateId,
        draftId,
        includeModels: true,
      }),
    ),
  ).result.comparison as CandidateComparison;
  expect(detail.models!.current).toEqual(base.model);
  expect(
    detail.models!.candidate.meshes?.map((m) => m.vertices.length),
  ).toEqual([12, 12]);
  expect(detail.source.recipe?.jobId).toBe(job.jobId);
  const stage = success(
    await cli(["recipe", "preview", "--job", job.jobId, "--step", "grid"]),
  );
  expect(stage.result.model).toEqual(detail.models!.candidate);
  const summary = success(await cli(["recipe", "runs"])).result;
  expect(summary.items).toHaveLength(1);
  const applied = success(
    await client.execute(
      candidateApplyRequest({
        projectId,
        candidateId,
        draftId,
        requestId: randomUUID(),
        expectedDraftVersion: 1,
        expectedStorageGeneration: base.storageGeneration,
        expectedRevision: base.revision,
        expectedStateHash: base.stateHash,
      }),
    ),
  ).result.project as ProjectState;
  expect(applied.model).toEqual(detail.models!.candidate);
  expect(applied.revision).toBe(base.revision + 1);
}, 60000);

it("shares group edits, object coverage, picking, replay and one undo group between CLI, MCP, SDK and Studio", async () => {
  const { client, mcp, projectId, state, directory } = await setup();
  const cli = cliEntry(directory, projectId),
    http = await browserCommands(client);
  const scope = {
    projectId,
    expectedStorageGeneration: state.storageGeneration,
  };
  const imported = success(
    await client.execute(
      artworkImportRequest({
        ...scope,
        requestId: randomUUID(),
        expectedDraftVersion: 0,
        format: "psd",
        name: "双层窗",
        source: readFileSync("tests/fixtures/masked-window.psd"),
      }),
    ),
  ).result;
  const draft = imported.draft as Draft,
    drawings = imported.drawings as DrawItem[];
  const bottom = drawings.find((d) => d.name === "底色")!,
    blue = drawings.find((d) => d.name === "蓝光")!;
  const args = {
    expectedStorageGeneration: scope.expectedStorageGeneration,
    draftId: draft.draftId,
    editorId: draft.editorId,
    expectedDraftVersion: draft.draftVersion,
    baseRevision: state.revision,
    baseStateHash: state.stateHash,
    edits: [
      {
        op: "createGroup" as const,
        id: "cut",
        name: "底片",
        parentId: bottom.parentId!,
        members: [bottom.id],
      },
      { op: "setLayer" as const, id: "cut", opacity: 0.5 },
      {
        op: "setObjectMask" as const,
        id: blue.id,
        mask: {
          combineMode: "intersect" as const,
          inputs: [{ sourceId: "cut" }],
        },
      },
    ],
  };
  const input = path.join(directory, "layers.json");
  writeFileSync(input, JSON.stringify(args));
  const requestId = randomUUID();
  const receipt = success(
    await cli([
      "layers",
      "prepare",
      "--input",
      input,
      "--request-id",
      requestId,
    ]),
  );
  const replay = layersPrepareRequest({ ...args, projectId, requestId });
  expect(success(await client.execute(replay))).toEqual(receipt);
  const { command, ...params } = replay;
  expect(
    (await mcp.callTool({ name: command, arguments: params }))
      .structuredContent,
  ).toEqual(receipt);
  const version = (receipt.result.draft as Draft).draftVersion;
  const sample = {
    x: 46.5,
    y: 22.5,
    targetId: blue.id,
    draftId: draft.draftId,
    draftVersion: version,
  };
  const { command: query, ...body } = layersSampleRequest({
    ...sample,
    projectId,
    requestId: randomUUID(),
  });
  const preview = (await mcp.callTool({ name: query, arguments: body }))
    .structuredContent as unknown as Receipt;
  expect(success(preview).result).toMatchObject({
    coverage: 0.5,
    drawingId: blue.id,
    draftVersion: version,
  });
  writeFileSync(input, JSON.stringify(sample));
  expect(
    success(await cli(["layers", "sample", "--input", input])).result,
  ).toEqual(preview.result);
  const loop = await client.execute(
    layersPrepareRequest({
      ...args,
      ...scope,
      expectedDraftVersion: version,
      requestId: randomUUID(),
      edits: [
        {
          op: "setObjectMask",
          id: "cut",
          mask: { combineMode: "union", inputs: [{ sourceId: blue.id }] },
        },
      ],
    }),
  );
  expect(loop).toMatchObject({
    status: "failed",
    error: { code: "INVALID_INPUT" },
    result: { changes: [] },
  });
  const response = await http(
    request(
      "riloom.project.apply",
      {
        draftId: draft.draftId,
        candidateId: (receipt.result.candidate as Candidate).candidateId,
      },
      {
        ...scope,
        expectedDraftVersion: version,
        expectedRevision: state.revision,
        expectedStateHash: state.stateHash,
      },
    ),
  );
  const applied = success((await response.json()) as Receipt).result
    .project as ProjectState;
  expect(applied.revision).toBe(state.revision + 1);
  const read = success(
    await client.execute(
      layersSampleRequest({
        projectId,
        requestId: randomUUID(),
        x: sample.x,
        y: sample.y,
        targetId: blue.id,
      }),
    ),
  );
  expect(read.result).toMatchObject({
    coverage: 0.5,
    drawingId: blue.id,
    rgba: preview.result.rgba,
  });
  const undo = success(
    await client.execute(
      request(
        "riloom.project.undo",
        { undoGroupId: applied.undoGroupId },
        {
          ...scope,
          expectedHistoryVersion: applied.historyVersion,
          expectedStateHash: applied.stateHash,
          expectedRevision: applied.revision,
        },
      ),
    ),
  );
  expect((undo.result.project as ProjectState).model).toEqual(state.model);
});
