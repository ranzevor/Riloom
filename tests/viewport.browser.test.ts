import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import {
  chromium,
  type Browser,
  type BrowserServer,
  type Page,
} from "playwright";
import { PNG } from "pngjs";
import { clippedPsd } from "./psd-fixtures.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { prepareGeometry } from "../packages/authoring/dist/index.js";
import type { Change } from "../packages/contracts/dist/index.js";
import { iccp, withChunks, colorPsd } from "./color-fixtures.js";
import { existsSync } from "node:fs";
import path from "node:path";
import {
  startService,
  type RunningService,
} from "../apps/service/dist/index.js";
import {
  RiloomClient,
  readArtifact,
  recipeSaveRequest,
  recipeProtocol,
  stationVersion,
  defaultRecipeBudget,
} from "../packages/sdk/dist/index.js";
import type {
  Asset,
  Candidate,
  CommandRequest,
  Draft,
  ProjectState,
  Receipt,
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
  browser: Browser,
  browserServer: BrowserServer | undefined,
  client: RiloomClient | undefined;

// Share only the browser process. Each test opens a fresh context and workspace.
beforeAll(async () => {
  const executablePath =
    process.env.RILOOM_TEST_CHROMIUM ||
    (process.platform === "win32" && existsSync(chromium.executablePath())
      ? chromium.executablePath()
      : undefined);
  browserServer = await chromium.launchServer({
    headless: true,
    ...(executablePath ? { executablePath } : {}),
    args: [
      "--use-gl=angle",
      "--use-angle=swiftshader",
      "--enable-unsafe-swiftshader",
    ],
  });
  browser = await chromium.connect(browserServer.wsEndpoint());
});

afterEach(async () => {
  const contexts = browser?.contexts() ?? [];
  const workspace = service,
    sdk = client,
    testDirectory = directory;
  client = undefined;
  service = undefined;
  directory = undefined;
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      Promise.all(contexts.map((context) => context.close())),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("Browser context did not close")),
          5000,
        );
      }),
    ]);
    expect(browser.contexts()).toHaveLength(0);
  } finally {
    clearTimeout(timer);
    sdk?.close();
    try {
      await workspace?.close();
    } finally {
      if (testDirectory) removeDirectory(testDirectory);
    }
  }
});

afterAll(async () => {
  if (!browserServer) return;
  const child = browserServer.process();
  // Playwright awaits the child 'close' event, including the protocol pipes.
  // On Windows a helper may retain a pipe after Chromium itself has exited.
  if (process.platform === "win32") {
    const releasePipes = () => {
      for (const stream of child.stdio) stream?.destroy();
    };
    if (child.exitCode !== null || child.signalCode !== null) releasePipes();
    else child.once("exit", releasePipes);
  }
  try {
    // Disconnect our client before closing the server that owns the process.
    if (browser?.isConnected()) await browser.close();
  } finally {
    const stop = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill();
    }, 10000);
    try {
      await browserServer.close();
      expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
    } finally {
      clearTimeout(stop);
    }
  }
});

function image(
  red: number,
  green: number,
  blue: number,
  alpha: number,
): Buffer {
  const data = Buffer.alloc(64 * 64 * 4);
  for (let i = 0; i < data.length; i += 4)
    data.set([red, green, blue, alpha], i);
  return PNG.sync.write(
    Object.assign(new PNG(), { width: 64, height: 64, data, gamma: 0 }),
  );
}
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
          name: "画布",
          directory: "canvas.riloom",
          canvas: { width: 256, height: 256 },
        },
        { workspaceId: client.workspaceId },
      ),
    ),
  );
  const projectId = created.result.projectId as string;
  const page = await browser.newPage({
    viewport: { width: 1440, height: 900 },
  });
  return { page, projectId, client };
}

async function startPaint(context?: Awaited<ReturnType<typeof setup>>) {
  const { page, projectId, client } = context ?? (await setup());
  const dialog = page.getByRole("dialog", { name: "全画框补画" });
  const button = (name: string) =>
    dialog.getByRole("button", { name, exact: true });
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  const read = async () =>
    success(
      await client.execute(request("riloom.project.get", {}, { projectId })),
    ).result.project as ProjectState;
  const raw = Buffer.from(Array.from({ length: 48 }, (_, i) => i + 2));
  raw.set([200, 30, 90, 1], 24);
  raw.set([70, 80, 90, 0], 32);
  const png = (data: Buffer, width = 4) =>
    PNG.sync.write(
      Object.assign(new PNG(), { width, height: 3, data, gamma: 0 }),
    );
  const red = Buffer.alloc(48, Buffer.from([255, 0, 0, 255]));
  const open = async () => {
    await page.getByRole("button", { name: "补画", exact: true }).click();
    await dialog.waitFor();
  };
  await openProject(page);
  await importImage(page, "绣片", png(raw));
  await open();
  await button("应用草稿").click();
  await button("准备补画").waitFor();
  const upload = async (bytes: Buffer) =>
    dialog.getByLabel("补画返回文件", { exact: true }).setInputFiles({
      name: "补画.png",
      mimeType: "image/png",
      buffer: bytes,
    });
  return {
    page,
    projectId,
    client,
    dialog,
    button,
    open,
    upload,
    read,
    raw,
    red,
    png,
    errors,
  };
}
it("waits for the project to accept the first paint import", async () => {
  const context = await setup();
  const { page } = context;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let imports = 0;
  await page.route("**/api/v1/commands", async (route) => {
    const { command } = route.request().postDataJSON() as CommandRequest;
    if (command === "riloom.project.open") await gate;
    if (command === "riloom.asset.import") imports++;
    await route.continue();
  });
  const checkOpening = async () => {
    await page.waitForRequest(
      (req) =>
        req.url().endsWith("/api/v1/commands") &&
        req.postDataJSON().command === "riloom.project.open",
    );
    const importer = page.getByRole("button", {
      name: "导入 PSD 或 PNG",
      exact: true,
    });
    expect(await importer.isDisabled()).toBe(true);
    expect(imports).toBe(0);
  };
  const [, { read, errors }] = await Promise.all([
    checkOpening().finally(release),
    startPaint(context),
  ]);
  await page.unrouteAll({ behavior: "wait" });
  expect(imports).toBe(1);
  expect((await read()).model.drawItems).toMatchObject([{ name: "绣片" }]);
  expect(errors).toEqual([]);
});

it("prepares a full-frame PNG, downloads, reopens and compares protected paint before applying and undoing", async () => {
  const {
    page,
    client,
    projectId,
    dialog,
    button,
    open,
    upload,
    read,
    raw,
    red,
    png,
    errors,
  } = await startPaint();
  const source = await read();
  const shape = async (x: number, y: number, width: number, height: number) => {
    for (const [key, n] of Object.entries({
      X: x,
      Y: y,
      宽: width,
      高: height,
    }))
      await dialog.getByLabel("矩形" + key, { exact: true }).fill(String(n));
    await button("添加矩形").click();
  };
  await shape(1, 1, 2, 1);
  await shape(2, 2, 1, 1);
  await button("保护区").click();
  const area = dialog.getByRole("group", { name: /补画画布/ });
  const box = (await area.boundingBox())!;
  await page.mouse.click(
    box.x + (box.width * 2.5) / 4,
    box.y + (box.height * 1.5) / 3,
  );
  await expect
    .poll(() => dialog.locator(".paint-legend").innerText())
    .toMatch(/可编辑\s+2\s*受保护\s+1/);
  await button("准备补画").click();
  await button("下载编辑副本").waitFor();
  const download = async (name: string) => {
    const downloading = page.waitForEvent("download");
    await button(name).click();
    const file = await downloading;
    const chunks: Buffer[] = [];
    for await (const chunk of await file.createReadStream()) chunks.push(chunk);
    await file.delete();
    return PNG.sync.read(Buffer.concat(chunks));
  };
  const edit = await download("下载编辑副本"),
    mask = await download("下载选区预览");
  expect(edit.data).toEqual(raw);
  expect(mask.data[23]).toBe(255);
  expect(mask.data[3]).toBe(0);
  await upload(png(red.subarray(0, 36), 3));
  await dialog.getByRole("alert").filter({ hasText: /3 × 3/ }).waitFor();
  expect(await button("应用补画候选").isDisabled()).toBe(true);
  await upload(png(red));
  await dialog.getByText("回导差异").waitFor();
  expect((await read()).revision).toBe(source.revision);
  await page.reload();
  await open();
  await dialog.getByText("回导差异").waitFor();
  const ready = (mode: "difference" | "final") =>
    dialog.locator(".paint-image." + mode + '[aria-busy="false"]');
  await ready("final").waitFor();
  const draftId = await dialog
    .getByLabel("补画草稿", { exact: true })
    .inputValue();
  const draft = success(
    await client.execute(
      request("riloom.project.getDraft", { draftId }, { projectId }),
    ),
  ).result.draft as Draft;
  const difference = draft.paintResult!.differenceRef.hash.digest;
  let release!: () => void, markRequested!: () => void;
  const requested = new Promise<void>((resolve) => {
    markRequested = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/api/v1/commands", async (route) => {
    const input = route.request().postDataJSON();
    if (
      input.command === "riloom.asset.read" &&
      input.arguments.blob.hash.digest === difference
    ) {
      markRequested();
      await gate;
    }
    await route.continue();
  });
  try {
    await button("差异").click();
    await requested;
    await dialog.locator('.paint-image.difference[aria-busy="true"]').waitFor();
    expect(
      await dialog.getByLabel("已登记的返回图").locator("option").count(),
    ).toBe(2);
  } finally {
    release();
    await page.unrouteAll({ behavior: "wait" });
  }
  const colors = await ready("difference")
    .locator(".paint-overlay")
    .evaluate((element) => {
      const g = (element as HTMLCanvasElement).getContext("2d")!;
      const data = g.getImageData(0, 0, 4, 3).data;
      const channel = (x: number, y: number, index: number) =>
        data[(y * 4 + x) * 4 + index];
      return [channel(1, 1, 1), channel(2, 1, 0), channel(0, 2, 2)];
    });
  expect(colors).toEqual([174, 246, 129]);
  expect(await dialog.locator(".paint-legend").innerText()).toMatch(
    /实际修改\s+2\s*保护区变化\s+1\s*选区外变化\s+9/,
  );
  await button("最终画面").click();
  const finalPixels = await ready("final").evaluate((element) => {
    const pixel = (selector: string) =>
      Array.from(
        element
          .querySelector<HTMLCanvasElement>(selector)!
          .getContext("2d")!
          .getImageData(1, 1, 1, 1).data,
      );
    return { base: pixel(".paint-original"), overlay: pixel(".paint-overlay") };
  });
  expect(finalPixels).toEqual({
    base: [255, 0, 0, 255],
    overlay: [0, 0, 0, 0],
  });
  await button("应用补画候选").click();
  await dialog.waitFor({ state: "hidden" });
  const next = await read();
  const output = next.model.assets!.find(
    (a) => a.id === next.model.drawItems![0]!.assetId,
  )!;
  const expected = Buffer.from(raw);
  expected.set([255, 0, 0, 255], 20);
  expected.set([255, 0, 0, 255], 40);
  expect(await readArtifact(client, projectId, output.pixels)).toEqual(
    expected,
  );
  await page.getByRole("button", { name: "撤销", exact: true }).click();
  await expect.poll(async () => (await read()).model).toEqual(source.model);
  expect(errors).toEqual([]);
});

it("prepares paint with the keyboard, opts in to a local provider and recovers against another client's revision", async () => {
  const { page, client, projectId, dialog, button, read, errors } =
    await startPaint();
  const before = await read();
  const area = dialog.getByRole("group", { name: /补画画布/ });
  await area.focus();
  for (const key of ["ArrowDown", "ArrowRight", "Space", "ArrowRight", "Space"])
    await area.press(key);
  await button("保护区").click();
  await area.press("Space");
  await expect
    .poll(() => dialog.locator(".paint-legend").innerText())
    .toMatch(/可编辑\s+1\s*受保护\s+1/);
  await button("准备补画").click();
  await button("图像提供方").click();
  expect(await button("生成补画结果").isDisabled()).toBe(true);
  await dialog.getByRole("checkbox", { name: "允许本次使用编辑副本" }).check();
  await button("生成补画结果").click();
  await dialog.getByText("回导差异").waitFor();
  expect(await dialog.locator(".paint-result").innerText()).toMatch(
    /实际修改\s+1\s*保护区变化\s+1\s*选区外变化\s+10/,
  );
  const fields = {
    projectId,
    expectedDraftVersion: 0,
    expectedStorageGeneration: before.storageGeneration,
  };
  const other = success(
    await client.execute(
      request(
        "riloom.asset.import",
        {
          name: "另一个入口",
          pngBase64: image(52, 73, 95, 255).toString("base64"),
        },
        fields,
      ),
    ),
  ).result;
  const otherDraft = other.draft as Draft;
  const update = success(
    await client.execute(
      request(
        "riloom.project.apply",
        {
          draftId: otherDraft.draftId,
          candidateId: (other.candidate as Candidate).candidateId,
        },
        {
          ...fields,
          expectedDraftVersion: otherDraft.draftVersion,
          expectedRevision: before.revision,
          expectedStateHash: before.stateHash,
        },
      ),
    ),
  ).result.project as ProjectState;
  await button("复用返回图并重新准备").click();
  await button("应用补画候选").click();
  await dialog.waitFor({ state: "hidden" });
  const after = await read();
  expect(after.revision).toBe(update.revision + 1);
  expect(after.model.drawItems!.at(-1)).toEqual(update.model.drawItems!.at(-1));
  await page.getByRole("button", { name: "补画", exact: true }).click();
  const saved = dialog.getByLabel("补画草稿", { exact: true });
  await expect.poll(() => saved.locator("option").count()).toBe(2);
  await saved.selectOption({ index: 1 });
  await button("按当前绘画重新选区").waitFor();
  expect(await button("应用补画候选").isDisabled()).toBe(true);
  expect(await button("复用返回图并重新准备").count()).toBe(0);
  await button("丢弃草稿").click();
  await button("确认丢弃").click();
  await button("准备补画").waitFor();
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  expect(
    await page
      .getByRole("button", { name: "补画", exact: true })
      .evaluate((button) => document.activeElement === button),
  ).toBe(true);
  expect(errors).toEqual([]);
});

it("reopens A after A, B, A and reuses that candidate across an unrelated revision", async () => {
  const {
    page,
    client,
    projectId,
    dialog,
    button,
    open,
    upload,
    read,
    png,
    red,
    errors,
  } = await startPaint();
  const before = await read();
  await button("全画框可编辑").click();
  await button("准备补画").click();
  await button("导入补画结果").waitFor();
  await upload(png(red));
  await dialog.getByText("回导差异").waitFor();
  const picker = dialog.getByLabel("已登记的返回图");
  const marked = (index: number) =>
    picker
      .locator("option")
      .nth(index)
      .filter({ hasText: "当前候选" })
      .waitFor({ state: "attached" });
  await upload(png(Buffer.alloc(red.length, Buffer.from([0, 0, 255, 255]))));
  await marked(1);
  await picker.selectOption({ index: 0 });
  const chosen = await picker.inputValue();
  await button("使用已登记的返回图").click();
  await marked(0);
  await button("应用补画候选").waitFor();
  await page.reload();
  await open();
  await marked(0);
  expect(await picker.inputValue()).toBe(chosen);
  await otherEdit(client, before, [
    { type: "addParameter", after: parameter() },
  ]);
  await button("复用返回图并重新准备").waitFor();
  expect(await picker.inputValue()).toBe(chosen);
  await button("复用返回图并重新准备").click();
  await button("应用补画候选").click();
  await dialog.waitFor({ state: "hidden" });
  const { model } = await read();
  expect(model.parameters).toEqual([parameter()]);
  const asset = model.assets!.find(
    (a) => a.id === model.drawItems![0]!.assetId,
  )!;
  expect(asset.paint!.returnAssetRef.hash.digest).toBe(chosen);
  expect(await readArtifact(client, projectId, asset.pixels)).toEqual(red);
  expect(errors).toEqual([]);
});

it("uses a narrow paint workspace and keeps the old draft intact on a failed reimport", async () => {
  const { page, dialog, button, upload, read, png, red, errors } =
    await startPaint();
  await page.setViewportSize({ width: 390, height: 844 });
  const width = () => dialog.evaluate((el) => el.scrollWidth - el.clientWidth);
  await expect.poll(width).toBe(0);
  await button("全画框可编辑").click();
  await button("保护区").click();
  await button("多边形").click();
  const area = dialog.getByRole("group", { name: /补画画布/ });
  await area.scrollIntoViewIfNeeded();
  const box = (await area.boundingBox())!;
  for (const [x, y] of [
    [0, 0],
    [1, 0],
    [0, 1],
  ] as const)
    await page.mouse.click(
      box.x + (box.width * (x + 0.5)) / 4,
      box.y + (box.height * (y + 0.5)) / 3,
    );
  await dialog.getByRole("button", { name: /闭合多边形/ }).click();
  await expect
    .poll(() => dialog.locator(".paint-legend").innerText())
    .toMatch(/受保护\s+3/);
  await button("准备补画").click();
  await button("导入补画结果").waitFor();
  // Register the same rejected image before and after a valid return.
  const invalid = png(red.subarray(0, 36), 3);
  await upload(invalid);
  await dialog.getByRole("alert").filter({ hasText: /3 × 3/ }).waitFor();
  expect(await button("应用补画候选").isDisabled()).toBe(true);
  await upload(png(red));
  await dialog.getByText("回导差异").waitFor();
  await expect.poll(width).toBe(0);
  const before = await read();
  await upload(invalid);
  await dialog.getByRole("alert").filter({ hasText: /3 × 3/ }).waitFor();
  expect((await read()).revision).toBe(before.revision);
  expect(await button("应用上次候选").isEnabled()).toBe(true);
  expect(
    await dialog.getByLabel("已登记的返回图").locator("option").count(),
  ).toBe(2);
  await expect.poll(width).toBe(0);
  await button("应用上次候选").click();
  await dialog.waitFor({ state: "hidden" });
  expect((await read()).revision).toBe(before.revision + 1);
  expect(errors).toEqual([]);
});
it("imports PNG through Studio and renders real WebGL layers with linear alpha", async () => {
  const { page, projectId, client } = await setup();
  const errors: string[] = [];
  page.on("requestfailed", (event) =>
    errors.push(event.failure()?.errorText ?? "request failed"),
  );

  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(await client.browserLink());
  try {
    await page
      .getByRole("button", { name: "画布", exact: false })
      .click({ timeout: 5000 });
  } catch {
    throw new Error(
      (await page.locator("body").innerText()) + "\\n" + errors.join("\\n"),
    );
  }
  await waitForImporter(page);
  await page.getByLabel("PSD 或 PNG 文件", { exact: true }).setInputFiles({
    name: "红色.png",
    mimeType: "image/png",
    buffer: image(255, 0, 0, 255),
  });
  try {
    await page
      .getByRole("button", { name: "红色", exact: true })
      .waitFor({ timeout: 7000 });
  } catch {
    throw new Error(
      (await page.locator("body").innerText()) + errors.join(" | "),
    );
  }
  await page.getByRole("button", { name: "应用草稿", exact: true }).click();
  await page.waitForFunction(
    () => document.querySelector(".save-state")?.textContent === "工程已保存",
  );
  await page.getByLabel("PSD 或 PNG 文件", { exact: true }).setInputFiles({
    name: "蓝色.png",
    mimeType: "image/png",
    buffer: image(0, 0, 255, 128),
  });
  await page.getByRole("button", { name: "蓝色", exact: true }).waitFor();
  await page.reload();
  await page.getByRole("button", { name: "蓝色", exact: true }).waitFor();
  await page.getByRole("button", { name: "应用草稿", exact: true }).click();
  await page.waitForFunction(
    () => document.querySelector(".save-state")?.textContent === "工程已保存",
  );
  const center = () => samplePixel(page, 128, 128);
  await expect.poll(async () => (await center())[2]).toBeCloseTo(128 / 255, 2);
  const mixed = await center();
  expect(mixed[0]).toBeCloseTo(127 / 255, 2);
  expect(mixed[3]).toBeCloseTo(1, 3);
  await page.getByRole("button", { name: "隐藏 蓝色", exact: true }).click();
  await expect.poll(async () => (await center())[0]).toBeCloseTo(1, 3);
  await expect.poll(async () => (await center())[2]).toBeCloseTo(0, 3);
  await page.getByRole("button", { name: "蓝色", exact: true }).click();
  await page.getByLabel("图层不透明度").fill("0.25");
  await page.getByRole("button", { name: "显示 蓝色", exact: true }).click();
  await expect
    .poll(async () => (await center())[2])
    .toBeCloseTo((128 / 255) * 0.25, 2);
  await page.getByRole("button", { name: "下移", exact: true }).click();
  await expect.poll(async () => (await center())[0]).toBeCloseTo(1, 3);
  await page.getByRole("button", { name: "应用草稿", exact: true }).click();
  await page.waitForFunction(
    () => document.querySelector(".save-state")?.textContent === "工程已保存",
  );
  const state = success(
    await client.execute(request("riloom.project.get", {}, { projectId })),
  ).result.project as {
    model: {
      assets: unknown[];
      drawItems: { visible: boolean; opacity: number }[];
    };
  };
  expect(state.model.assets).toHaveLength(2);
  expect(
    state.model.drawItems.some((item) => item.opacity === 0.25 && item.visible),
  ).toBe(true);
  await page.getByRole("button", { name: "撤销", exact: true }).click();
  await page.waitForFunction(
    () => document.querySelector(".save-state")?.textContent === "工程已保存",
  );
  await expect.poll(async () => (await center())[2]).toBeCloseTo(128 / 255, 2);
  await page.getByRole("button", { name: "适合画布", exact: true }).click();
  await page.evaluate(() => {
    const gl = document
      .querySelector<HTMLCanvasElement>("canvas")!
      .getContext("webgl2")!;
    const loss = gl.getExtension("WEBGL_lose_context")!;
    loss.loseContext();
    setTimeout(() => loss.restoreContext(), 100);
  });
  await expect.poll(async () => (await center())[2]).toBeCloseTo(128 / 255, 2);
  expect(await page.locator(".viewport-message").count()).toBe(0);
});

async function openProject(page: Page) {
  await page.goto(await client!.browserLink());
  await page.getByRole("button", { name: "画布", exact: false }).click();
  await waitForImporter(page);
}
async function waitForImporter(page: Page) {
  // Opening a project can require several service round trips.
  await page
    .getByRole("button", {
      name: "导入 PSD 或 PNG",
      exact: true,
      disabled: false,
    })
    .waitFor({ state: "visible" });
}
async function importImage(page: Page, name: string, buffer: Buffer) {
  await page.getByLabel("PSD 或 PNG 文件", { exact: true }).setInputFiles({
    name: name + ".png",
    mimeType: "image/png",
    buffer,
  });
  await page.getByRole("button", { name, exact: true }).waitFor();
}
it("keeps loaded pixels visible and retries only the failed viewport read", async () => {
  const { page } = await setup();
  await openProject(page);
  const reads: string[] = [];
  let interruptRead = false;
  await page.route("**/api/v1/commands", async (route) => {
    const input = route.request().postDataJSON();
    if (input.command !== "riloom.asset.read") return route.continue();
    const digest = input.arguments.blob.hash.digest as string;
    reads.push(digest);
    if (interruptRead && digest !== reads[0]) {
      interruptRead = false;
      await route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({
          error: { code: "RESOURCE_BUSY", message: "读取稍后重试" },
        }),
      });
    } else await route.continue();
  });
  await importImage(page, "底层", image(0, 255, 0, 255));
  await expect
    .poll(async () => (await samplePixel(page, 128, 128))[1])
    .toBeCloseTo(1, 3);
  expect(reads).toHaveLength(1);
  interruptRead = true;
  await importImage(page, "重试", image(255, 0, 0, 255));
  const retry = page.getByRole("button", { name: "重新加载素材" });
  await retry.waitFor({ timeout: 10000 });
  expect((await samplePixel(page, 128, 128))[1]).toBeCloseTo(1, 3);
  await retry.click();
  await expect
    .poll(async () => (await samplePixel(page, 128, 128))[0])
    .toBeCloseTo(1, 3);
  expect(await retry.count()).toBe(0);
  expect(reads).toHaveLength(3);
  expect(reads[0]).not.toBe(reads[1]);
  expect(reads[2]).toBe(reads[1]);
});

async function samplePixel(
  page: Page,
  x: number,
  y: number,
  zoom = 1,
  label = "模型画布",
) {
  return page.evaluate(
    ({ x, y, zoom, label }) => {
      const canvas = document.querySelector<HTMLCanvasElement>(
        'canvas[aria-label="' + label + '"]',
      )!;
      const gl = canvas.getContext("webgl2")!;
      const old = gl.getParameter(
        gl.FRAMEBUFFER_BINDING,
      ) as WebGLFramebuffer | null;
      const texture = gl.getParameter(
        gl.TEXTURE_BINDING_2D,
      ) as WebGLTexture | null;
      const target = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, target);
      gl.framebufferTexture2D(
        gl.FRAMEBUFFER,
        gl.COLOR_ATTACHMENT0,
        gl.TEXTURE_2D,
        texture,
        0,
      );
      const scale = Math.min(canvas.width / 256, canvas.height / 256) * zoom;
      const data = new Float32Array(4);
      gl.readPixels(
        Math.floor((canvas.width - 256 * scale) / 2 + x * scale),
        canvas.height -
          1 -
          Math.floor((canvas.height - 256 * scale) / 2 + y * scale),
        1,
        1,
        gl.RGBA,
        gl.FLOAT,
        data,
      );
      gl.bindFramebuffer(gl.FRAMEBUFFER, old);
      gl.deleteFramebuffer(target);
      return [...data];
    },
    { x, y, zoom, label },
  );
}
function sizedImage(
  width: number,
  height: number,
  bitDepth: 8 | 16,
  data: Buffer,
) {
  return PNG.sync.write(
    Object.assign(new PNG(), { width, height, data, gamma: 0 }),
    { bitDepth },
  );
}

it("asks before clipping P3, can cancel, reuses only unresolved requests, and renders blue over converted red", async () => {
  const { page, client, projectId } = await setup();
  await page.addInitScript(() => {
    const draw = WebGL2RenderingContext.prototype.drawArrays;
    WebGL2RenderingContext.prototype.drawArrays = function (
      mode,
      first,
      count,
    ) {
      draw.call(this, mode, first, count);
      if (this.getParameter(this.FRAMEBUFFER_BINDING) !== null) return;
      const pixel = new Uint8Array(4);
      this.readPixels(
        Math.floor(this.drawingBufferWidth / 2),
        Math.floor(this.drawingBufferHeight / 2),
        1,
        1,
        this.RGBA,
        this.UNSIGNED_BYTE,
        pixel,
      );
      Reflect.set(window, "iccOutput", [...pixel]);
    };
  });
  await openProject(page);
  const requests: CommandRequest[] = [];
  let drop = true;
  await page.route("**/api/v1/commands", async (route) => {
    const command = route.request().postDataJSON() as CommandRequest;
    if (command.command === "riloom.asset.import") {
      requests.push(command);
      if (drop && command.arguments.gamutPolicy === "clip-srgb") {
        drop = false;
        await route.fetch();
        await route.abort();
        return;
      }
    }
    await route.continue();
  });
  const select = () =>
    page.getByLabel("PSD 或 PNG 文件", { exact: true }).setInputFiles({
      name: "广色域.png",
      mimeType: "image/png",
      buffer: withChunks(image(255, 0, 0, 255), iccp()),
    });
  await select();
  const prompt = page.getByRole("dialog", { name: "颜色超出 sRGB 色域" });
  await prompt.waitFor();
  expect(await prompt.innerText()).toContain("64 × 64");
  expect(await page.getByRole("button", { name: "应用草稿" }).isEnabled()).toBe(
    false,
  );
  await page.keyboard.press("Escape");
  await prompt.waitFor({ state: "detached" });
  expect(await page.locator(".layer-row").count()).toBe(0);
  await select();
  await prompt.getByRole("button", { name: "裁切到 sRGB 并预览" }).click();
  await page.getByRole("button", { name: "核对导入结果" }).click();
  await page.getByRole("button", { name: "广色域", exact: true }).waitFor();
  expect(requests).toHaveLength(4);
  expect(requests[2]!.requestId).not.toBe(requests[1]!.requestId);
  expect(requests[2]).toEqual(requests[3]);
  expect(requests[1]!.arguments.pngBase64).toBe(
    requests[2]!.arguments.pngBase64,
  );
  await importImage(page, "半透蓝", image(0, 0, 255, 128));
  await expect
    .poll(() => samplePixel(page, 128, 128))
    .toEqual([
      expect.closeTo(127 / 255, 3),
      0,
      expect.closeTo(128 / 255, 3),
      1,
    ]);
  expect(await page.evaluate(() => Reflect.get(window, "iccOutput"))).toEqual([
    187, 0, 188, 255,
  ]);
  await page.getByRole("button", { name: "应用草稿" }).click();
  await page.waitForFunction(
    () => document.querySelector(".save-state")?.textContent === "工程已保存",
  );
  const project = success(
    await client.execute(request("riloom.project.get", {}, { projectId })),
  ).result.project as ProjectState;
  expect(project.model.assets).toHaveLength(2);
  expect(project.model.assets![0]!.working?.outOfGamut?.pixels).toBe(4096);
  expect(project.revision).toBe(1);
});

it("separates identical raw textures with different profiles and compares exact working samples after reload", async () => {
  const { page } = await setup();
  await openProject(page);
  const raw = image(141, 90, 66, 255);
  const red = (r: number) => ((r / 255 + 0.055) / 1.055) ** 2.4;
  const check = async (r: number) => {
    await page.getByLabel("模型画布").waitFor();
    await expect
      .poll(async () => (await samplePixel(page, 128, 128))[0])
      .toBeCloseTo(red(r), 3);
  };
  await importImage(page, "未标记", raw);
  await check(141);
  await importImage(page, "带配置", withChunks(raw, iccp()));
  await check(150);
  await page.getByRole("button", { name: "隐藏 带配置" }).click();
  await check(141);
  await page.getByRole("button", { name: "显示 带配置" }).click();
  await check(150);
  await page.getByRole("button", { name: "应用草稿" }).click();
  await page.waitForFunction(
    () => document.querySelector(".save-state")?.textContent === "工程已保存",
  );
  await page.reload();
  await check(150);
  await page.getByRole("button", { name: "带配置", exact: true }).click();
  await page.getByRole("button", { name: "比较颜色通道" }).click();
  await page.getByText("RGBA (141, 90, 66, 255)", { exact: true }).waitFor();
  await page.getByText("RGBA (150, 87, 61, 255)", { exact: true }).waitFor();
  await page.getByRole("button", { name: "关闭比较" }).click();
  expect(await page.getByRole("dialog").count()).toBe(0);
});

it("rebases an ICC import after a second client undoes the original upgrade and resumes it after reload", async () => {
  const { page, projectId, client } = await setup();
  const read = async () =>
    success(
      await client.execute(request("riloom.project.get", {}, { projectId })),
    ).result.project as ProjectState;
  const apply = async () => {
    await page.getByRole("button", { name: "应用草稿", exact: true }).click();
    await page.waitForFunction(
      () => document.querySelector(".save-state")?.textContent === "工程已保存",
    );
  };
  await openProject(page);
  await importImage(
    page,
    "原图层",
    withChunks(image(105, 173, 83, 255), iccp()),
  );
  await apply();
  const before = await read();
  expect(before.model.formatVersion).toBe("1.4.0");
  await importImage(
    page,
    "待保留图层",
    withChunks(image(141, 90, 66, 255), iccp()),
  );
  success(
    await client.execute(
      request(
        "riloom.project.undo",
        { undoGroupId: before.undoGroupId },
        {
          projectId,
          expectedRevision: before.revision,
          expectedStateHash: before.stateHash,
          expectedHistoryVersion: before.historyVersion,
          expectedStorageGeneration: before.storageGeneration,
        },
      ),
    ),
  );
  expect((await read()).model.formatVersion).toBe("1.1.0");
  await page.getByRole("button", { name: "保留编辑并重新准备" }).click();
  const original = page.getByRole("button", { name: "原图层", exact: true });
  await original.waitFor({ state: "detached" });
  await page.waitForFunction(
    () =>
      document.querySelector(".save-state")?.textContent ===
      "草稿已保存，待应用",
  );
  await page.reload();
  await page.getByRole("button", { name: "待保留图层", exact: true }).waitFor();
  expect(await original.count()).toBe(0);
  await page.getByLabel("模型画布").waitFor();
  await expect
    .poll(async () => (await samplePixel(page, 128, 128))[0])
    .toBeCloseTo(((150 / 255 + 0.055) / 1.055) ** 2.4, 3);
  await apply();
  const project = await read();
  expect(project.model.formatVersion).toBe("1.4.0");
  expect(project.model.assets?.map((asset) => asset.name)).toEqual([
    "待保留图层",
  ]);
  expect(project.model.assets![0]!.working?.changedPixels).toBe(4096);
});

it("uses the PSD document ICC once and preserves nested mask picking in Studio", async () => {
  const { page } = await setup();
  await openProject(page);
  await page.getByLabel("PSD 或 PNG 文件", { exact: true }).setInputFiles({
    name: "图层色样.psd",
    mimeType: "image/vnd.adobe.photoshop",
    buffer: colorPsd(),
  });
  await page.getByRole("button", { name: "上色", exact: true }).waitFor();
  const alpha = ((128 / 255) * 192) / 255;
  const expected = (a: number, b: number) =>
    alpha *
    ((((((a / 255 + 0.055) / 1.055) ** 2.4 * 240) / 255) * 254) / 255 +
      ((b / 255 + 0.055) / 1.055) ** 2.4 / 255);
  await expect
    .poll(() => samplePixel(page, 0.5, 0.5))
    .toEqual([
      expect.closeTo(expected(150, 79), 3),
      expect.closeTo(expected(87, 175), 3),
      expect.closeTo(expected(61, 69), 3),
      expect.closeTo(alpha * (1 / 255 + ((240 / 255) * 254) / 255), 3),
    ]);
  await expect.poll(() => samplePixel(page, 1.5, 0.5)).toEqual([0, 0, 0, 0]);
  const canvas = page.getByLabel("模型画布");
  const bounds = (await canvas.boundingBox())!,
    scale = Math.min(bounds.width, bounds.height) / 256;
  const click = async (x: number) => {
    await canvas.click({
      position: {
        x: bounds.width / 2 + (x - 128) * scale,
        y: bounds.height / 2 - 127.5 * scale,
      },
    });
  };
  await page.getByRole("button", { name: "底色", exact: true }).click();
  await click(1.5);
  expect(await page.locator(".layer-row .selected").textContent()).toBe("底色");
  await click(0.5);
  await expect
    .poll(() => page.locator(".layer-row .selected").textContent())
    .toBe("上色");
});

it("keeps textures distinct for identical bytes with different dimensions and bit depths", async () => {
  const { page } = await setup();
  await openProject(page);
  const data = Buffer.alloc(64 * 32 * 4);
  for (let pixel = 0; pixel < data.length / 4; pixel++)
    data.set(pixel % 64 < 32 ? [255, 0, 0, 255] : [0, 0, 255, 255], pixel * 4);
  await importImage(page, "横图", sizedImage(64, 32, 8, data));
  await expect
    .poll(async () => (await samplePixel(page, 120, 116.5))[0])
    .toBeCloseTo(1, 3);
  await importImage(page, "竖图", sizedImage(32, 64, 8, data));
  await expect
    .poll(async () => (await samplePixel(page, 120, 116.5))[0])
    .toBeCloseTo(1, 3);
  await expect
    .poll(async () => (await samplePixel(page, 120, 117.5))[2])
    .toBeCloseTo(1, 3);
  await importImage(page, "深色通道", sizedImage(32, 32, 16, data));
  await expect
    .poll(async () => (await samplePixel(page, 120, 120))[1])
    .toBeGreaterThan(0.98);
  expect((await samplePixel(page, 120, 120))[0]).toBeLessThan(0.01);
  expect((await samplePixel(page, 120, 120))[2]).toBeLessThan(0.01);
});

it("uses updated geometry for drawing and picking when a second client replaces an asset with the same pixels", async () => {
  const { page, projectId, client } = await setup();
  const run = async (
    command: string,
    args: Record<string, unknown> = {},
    fields: Partial<CommandRequest> = {},
  ) =>
    success(
      await client.execute(request(command, args, { projectId, ...fields })),
    ).result;
  await openProject(page);
  const data = Buffer.alloc(64 * 32 * 4, 255);
  await importImage(page, "横图", sizedImage(64, 32, 8, data));
  await page.getByRole("button", { name: "应用草稿", exact: true }).click();
  await page.waitForFunction(
    () => document.querySelector(".save-state")?.textContent === "工程已保存",
  );
  await expect
    .poll(async () => (await samplePixel(page, 145, 120))[3])
    .toBeCloseTo(1, 3);
  expect((await samplePixel(page, 105, 156))[3]).toBeCloseTo(0, 3);

  const state = (await run("riloom.project.get")).project as ProjectState;
  const original = state.model.assets![0]!;
  const imported = await run(
    "riloom.asset.import",
    {
      name: "竖图",
      pngBase64: sizedImage(32, 64, 8, data).toString("base64"),
    },
    { expectedDraftVersion: 0 },
  );
  const replacement = { ...(imported.asset as Asset), id: original.id };
  expect(replacement.pixels).toEqual(original.pixels);
  const draft = imported.draft as Draft;
  const saved = (
    await run(
      "riloom.project.saveDraft",
      {
        draftId: draft.draftId,
        editorId: draft.editorId,
        baseRevision: state.revision,
        baseStateHash: state.stateHash,
        editGeneration: draft.editGeneration + 1,
        changes: [
          { type: "removeAsset", before: original },
          { type: "addAsset", after: replacement },
        ],
      },
      { expectedDraftVersion: draft.draftVersion },
    )
  ).draft as Draft;
  const version = { expectedDraftVersion: saved.draftVersion };
  const candidate = (
    await run(
      "riloom.project.prepareDraft",
      { draftId: saved.draftId },
      version,
    )
  ).candidate as Candidate;
  await run(
    "riloom.project.apply",
    { candidateId: candidate.candidateId, draftId: saved.draftId },
    {
      ...version,
      expectedRevision: state.revision,
      expectedStateHash: state.stateHash,
    },
  );

  await expect
    .poll(async () => (await samplePixel(page, 105, 156))[3])
    .toBeCloseTo(1, 3);
  expect((await samplePixel(page, 145, 120))[3]).toBeCloseTo(0, 3);
  const canvas = page.getByLabel("模型画布");
  const bounds = (await canvas.boundingBox())!;
  const scale = Math.min(bounds.width, bounds.height) / 256;
  await canvas.click({
    position: {
      x: bounds.width / 2 + (105 - 128) * scale,
      y: bounds.height / 2 + (156 - 128) * scale,
    },
  });
  await expect
    .poll(() => page.locator(".selection-overlay rect").count())
    .toBe(1);
});

it.each([8, 16] as const)(
  "reports an oversized %i-bit layer before uploading and recovers when hidden",
  async (bitDepth) => {
    const { page } = await setup();
    await page.addInitScript(() => {
      const original = WebGL2RenderingContext.prototype.getParameter;
      WebGL2RenderingContext.prototype.getParameter = function (parameter) {
        return parameter === this.MAX_TEXTURE_SIZE
          ? 64
          : original.call(this, parameter);
      };
      const upload = WebGL2RenderingContext.prototype.texImage2D;
      const state = { oversizedUploads: 0 };
      Object.assign(window, { textureLimitTest: state });
      WebGL2RenderingContext.prototype.texImage2D = function (
        ...args: unknown[]
      ) {
        if (
          typeof args[3] === "number" &&
          typeof args[4] === "number" &&
          (args[3] > 64 || args[4] > 64)
        )
          state.oversizedUploads++;
        Reflect.apply(upload, this, args);
      };
    });
    await openProject(page);
    await importImage(
      page,
      "超限图层",
      sizedImage(
        65,
        16,
        bitDepth,
        Buffer.alloc(65 * 16 * 4 * (bitDepth / 8), 255),
      ),
    );
    await expect
      .poll(() => page.locator(".viewport-message").textContent())
      .toContain("65×16");
    const message = await page.locator(".viewport-message").textContent();
    expect(message).toContain("超限图层");
    expect(message).toContain("64");
    expect(message).toContain("缩小或拆分");
    expect(
      await page.evaluate(
        () => Reflect.get(window, "textureLimitTest").oversizedUploads,
      ),
    ).toBe(0);
    expect(
      await page
        .locator("canvas")
        .evaluate((canvas) => (canvas as HTMLCanvasElement).width),
    ).toBeLessThanOrEqual(64);
    await page
      .getByRole("button", { name: "隐藏 超限图层", exact: true })
      .click();
    await expect.poll(() => page.locator(".viewport-message").count()).toBe(0);
    await importImage(page, "可显示图层", image(0, 255, 0, 255));
    await expect
      .poll(async () => (await samplePixel(page, 128, 128))[1])
      .toBeCloseTo(1, 3);
  },
);

it.each([8, 16] as const)(
  "discards a failed %i-bit upload and retries without a stale cache entry",
  async (bitDepth) => {
    const { page } = await setup();
    await page.addInitScript(() => {
      const upload = WebGL2RenderingContext.prototype.texImage2D;
      const remove = WebGL2RenderingContext.prototype.deleteTexture;
      const state = {
        failed: false,
        discarded: false,
        uploads: 0,
        texture: null as WebGLTexture | null,
      };
      Object.assign(window, { textureFailureTest: state });
      WebGL2RenderingContext.prototype.texImage2D = function (
        ...args: unknown[]
      ) {
        if (args[2] === this.RGBA8 || args[2] === this.RGBA32F) {
          state.uploads++;
          if (!state.failed) {
            state.failed = true;
            state.texture = this.getParameter(
              this.TEXTURE_BINDING_2D,
            ) as WebGLTexture;
            args[0] = 0;
          }
        }
        Reflect.apply(upload, this, args);
      };
      WebGL2RenderingContext.prototype.deleteTexture = function (texture) {
        if (texture === state.texture) state.discarded = true;
        remove.call(this, texture);
      };
    });
    await openProject(page);
    await importImage(
      page,
      "重试图层",
      sizedImage(
        64,
        64,
        bitDepth,
        Buffer.alloc(64 * 64 * 4 * (bitDepth / 8), 255),
      ),
    );
    await expect
      .poll(() => page.locator(".viewport-message").textContent())
      .toContain("上传失败");
    expect(
      await page.evaluate(
        () => Reflect.get(window, "textureFailureTest").discarded,
      ),
    ).toBe(true);
    await page
      .getByRole("button", { name: "隐藏 重试图层", exact: true })
      .click();
    await page
      .getByRole("button", { name: "显示 重试图层", exact: true })
      .click();
    await expect.poll(() => page.locator(".viewport-message").count()).toBe(0);
    await expect
      .poll(async () => (await samplePixel(page, 128, 128))[0])
      .toBeCloseTo(1, 3);
    expect(
      await page.evaluate(
        () => Reflect.get(window, "textureFailureTest").uploads,
      ),
    ).toBe(2);
  },
);
it("imports a layered PSD in Studio, toggles one layer and reopens the saved hierarchy", async () => {
  const { page, projectId, client } = await setup();
  await openProject(page);
  await page
    .getByLabel("PSD 或 PNG 文件", { exact: true })
    .setInputFiles(path.resolve("tests/fixtures/paper-boat.psd"));
  const hull = page.getByRole("button", { name: "船身", exact: true });
  await hull.waitFor();
  const ship = page
    .getByRole("navigation", { name: "图层列表" })
    .getByText("纸舟", { exact: true });
  await ship.click();
  expect(await hull.isVisible()).toBe(false);
  await ship.click();
  expect(await hull.isVisible()).toBe(true);
  expect(await page.getByText("备用", { exact: true }).count()).toBe(1);
  const lamp = () => samplePixel(page, 175, 85);
  await expect.poll(async () => (await lamp())[3]).toBeCloseTo(128 / 255, 2);
  const bright = (await lamp())[2]!;
  await page.getByRole("button", { name: "隐藏 灯芯", exact: true }).click();
  await expect.poll(async () => (await lamp())[2]!).toBeLessThan(bright / 2);
  await page.getByRole("button", { name: "应用草稿", exact: true }).click();
  await page.waitForFunction(
    () => document.querySelector(".save-state")?.textContent === "工程已保存",
  );
  await page.reload();
  await page.getByRole("button", { name: "显示 灯芯", exact: true }).waitFor();
  expect(await page.getByText("备用", { exact: true }).count()).toBe(1);
  await expect.poll(async () => (await lamp())[3]).toBeCloseTo(128 / 255, 2);
  expect((await lamp())[2]!).toBeLessThan(bright / 2);
  const state = success(
    await client.execute(request("riloom.project.get", {}, { projectId })),
  ).result.project as ProjectState;
  const paper = state.model.groups!.find((g) => g.name === "纸舟")!;
  const saved = success(
    await client.execute(
      request(
        "riloom.project.saveDraft",
        {
          draftId: "outer-opacity",
          editorId: "second-editor",
          baseRevision: state.revision,
          baseStateHash: state.stateHash,
          editGeneration: 1,
          changes: [
            {
              type: "updateGroup",
              before: paper,
              after: { ...paper, opacity: 0.5 },
            },
          ],
        },
        { projectId, expectedDraftVersion: 0 },
      ),
    ),
  ).result.draft as Draft;
  const { candidateId } = success(
    await client.execute(
      request(
        "riloom.project.prepareDraft",
        { draftId: saved.draftId },
        { projectId, expectedDraftVersion: saved.draftVersion },
      ),
    ),
  ).result.candidate as Candidate;
  success(
    await client.execute(
      request(
        "riloom.project.apply",
        { candidateId, draftId: saved.draftId },
        {
          projectId,
          expectedRevision: state.revision,
          expectedStateHash: state.stateHash,
          expectedDraftVersion: saved.draftVersion,
        },
      ),
    ),
  );
  await expect
    .poll(async () => (await lamp())[3])
    .toBeCloseTo((0.5 * 128) / 255, 2);
});

it("picks the displayed pixel at fractional mask edges and respects both horizontal layer edges", async () => {
  const { page } = await setup();
  await openProject(page);
  const canvas = page.getByLabel("模型画布");
  const resize = async (size: number) => {
    await canvas.evaluate((node, size) => {
      node.style.width = node.style.height = size + "px";
    }, size);
    await expect
      .poll(() =>
        canvas.evaluate((node: HTMLCanvasElement) => [node.width, node.height]),
      )
      .toEqual([size, size]);
  };
  await page
    .getByLabel("PSD 或 PNG 文件", { exact: true })
    .setInputFiles(path.resolve("tests/fixtures/masked-window.psd"));
  await resize(192);
  const alpha = (128 * 192) / 255 ** 2;
  const pick = async (column: number, row: number, layer: string) => {
    await canvas.evaluate(
      (node, { column, row }) => {
        const box = node.getBoundingClientRect();
        node.dispatchEvent(
          new PointerEvent("pointerdown", {
            bubbles: true,
            clientX: box.left + column + 0.125,
            clientY: box.top + row + 0.125,
          }),
        );
      },
      { column, row },
    );
    await expect
      .poll(() => page.locator(".layer-row .selected").textContent())
      .toBe(layer);
  };
  // Column 35 spans x=46.67..48. Its center is outside the linked blue mask.
  await expect
    .poll(() => samplePixel(page, 47, 22))
    .toEqual([expect.closeTo(alpha, 2), 0, 0, expect.closeTo(alpha, 2)]);
  await pick(34, 16, "蓝光");
  await pick(35, 16, "底色");
  await resize(320);
  // Row centers 7.5 and 47.5 land exactly on the layer's top and bottom.
  await expect
    .poll(() => samplePixel(page, 12, 6))
    .toEqual([expect.closeTo(alpha, 2), 0, 0, expect.closeTo(alpha, 2)]);
  expect(await samplePixel(page, 12, 38)).toEqual([0, 0, 0, 0]);
  await resize(440);
  // At 55/32 scale, column 27 is exactly on the left edge of the blue mask.
  const blue = (128 * 128) / 255 ** 2;
  await expect
    .poll(() => samplePixel(page, 16, 12))
    .toEqual([
      expect.closeTo(alpha * (1 - blue), 2),
      0,
      expect.closeTo(alpha * blue, 2),
      expect.closeTo(alpha, 2),
    ]);
  await pick(27, 20, "蓝光");
  await resize(432);
  await page.getByRole("button", { name: "缩小视口" }).click();
  // At 80% the bottom edge is exactly at the center of row 94.
  await expect
    .poll(async () => (await samplePixel(page, 8.5, 37, 0.8))[3])
    .toBeCloseTo(192 / 255, 2);
  expect(await samplePixel(page, 8.5, 38, 0.8)).toEqual([0, 0, 0, 0]);
  await pick(54, 94, "蓝光");
  await pick(54, 93, "底色");
});

it("renders nested PSD masks once, retries a missing plane and restores the saved mask state", async () => {
  const { page, projectId, client } = await setup();
  await page.addInitScript(() => {
    const draw = WebGL2RenderingContext.prototype.drawArrays;
    WebGL2RenderingContext.prototype.drawArrays = function (
      mode,
      first,
      count,
    ) {
      draw.call(this, mode, first, count);
      if (this.getParameter(this.FRAMEBUFFER_BINDING) !== null) return;
      const w = this.drawingBufferWidth,
        h = this.drawingBufferHeight,
        scale = Math.min(w, h) / 256;
      const pixel = new Uint8Array(4);
      this.readPixels(
        Math.floor((w - 256 * scale) / 2 + 20.5 * scale),
        h - 1 - Math.floor((h - 256 * scale) / 2 + 12.5 * scale),
        1,
        1,
        this.RGBA,
        this.UNSIGNED_BYTE,
        pixel,
      );
      Reflect.set(window, "maskedWindowOutput", Array.from(pixel));
    };
  });
  await openProject(page);
  let leafReads = 0;
  await page.route("**/api/v1/commands", async (route) => {
    const command = route.request().postDataJSON();
    if (
      command.command === "riloom.asset.read" &&
      command.arguments.blob.bytes === 31 * 20 &&
      ++leafReads === 1
    ) {
      await route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({
          error: { code: "RESOURCE_BUSY", message: "遮罩读取稍后重试" },
        }),
      });
    } else await route.continue();
  });
  await page
    .getByLabel("PSD 或 PNG 文件", { exact: true })
    .setInputFiles(path.resolve("tests/fixtures/masked-window.psd"));
  const checkPixel = async (
    x: number,
    y: number,
    alpha: number,
    blue: number,
  ) => {
    const expected = [(1 - blue) * alpha, 0, blue * alpha, alpha];
    await expect
      .poll(() => samplePixel(page, x + 0.5, y + 0.5))
      .toEqual(expected.map((v) => expect.closeTo(v, 2)));
  };
  const retry = page.getByRole("button", { name: "重新加载素材" });
  await retry.waitFor();
  const topAlpha = (128 * 192) / 255 ** 2,
    partialBlue = (128 * 128) / 255 ** 2;
  await checkPixel(20, 12, topAlpha, 0);
  await retry.click();
  await checkPixel(20, 12, topAlpha, partialBlue);
  expect(leafReads).toBe(2);
  const output = await page.evaluate(
    () => Reflect.get(window, "maskedWindowOutput") as number[],
  );
  for (const [i, v] of [85, 0, 52, 96].entries())
    expect(Math.abs(output[i]! - v)).toBeLessThanOrEqual(1);
  await checkPixel(35, 22, (64 * 128 * 192) / 255 ** 3, 128 / 255);
  await checkPixel(46, 22, (128 * 192) / 255 ** 2, 128 / 255);
  await checkPixel(47, 22, (128 * 192) / 255 ** 2, 0);
  await checkPixel(10, 32, 0, 0);
  await checkPixel(53, 12, 0, 0);
  const canvas = page.getByLabel("模型画布");
  const pick = async (x: number, y: number, name: string) => {
    const bounds = (await canvas.boundingBox())!,
      scale = Math.min(bounds.width, bounds.height) / 256;
    await canvas.click({
      position: {
        x: bounds.width / 2 + (x + 0.5 - 128) * scale,
        y: bounds.height / 2 + (y + 0.5 - 128) * scale,
      },
    });
    await expect
      .poll(() => page.locator(".layer-row .selected").textContent())
      .toBe(name);
  };
  await pick(47, 22, "底色");
  await pick(20, 12, "蓝光");
  const leaf = page.getByRole("checkbox", { name: "蓝光的像素遮罩" });
  await leaf.uncheck();
  await checkPixel(20, 12, topAlpha, 128 / 255);
  await leaf.check();
  await checkPixel(20, 12, topAlpha, partialBlue);
  const outer = page.getByRole("checkbox", { name: "外窗的像素遮罩" });
  await outer.uncheck();
  await checkPixel(53, 12, 192 / 255, 0);
  await page.getByRole("button", { name: "应用草稿", exact: true }).click();
  await page.waitForFunction(
    () => document.querySelector(".save-state")?.textContent === "工程已保存",
  );
  await page.reload();
  await outer.waitFor();
  expect(await outer.isChecked()).toBe(false);
  await checkPixel(53, 12, 192 / 255, 0);
  const model = (
    success(
      await client.execute(request("riloom.project.get", {}, { projectId })),
    ).result.project as ProjectState
  ).model;
  expect(model.formatVersion).toBe("1.3.0");
  expect(model.groups!.find((g) => g.name === "外窗")!.mask?.disabled).toBe(
    true,
  );
  await outer.check();
  await checkPixel(53, 12, 0, 0);
  await checkPixel(20, 12, topAlpha, partialBlue);
});

async function geometryStudio() {
  const { page, projectId, client } = await setup();
  page.setDefaultTimeout(8000);
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await openProject(page);
  const data = Buffer.alloc(64 * 64 * 4);
  for (let y = 0; y < 64; y++)
    for (let x = 0; x < 64; x++)
      data.set(
        x < 32 ? [255, 0, 0, 255] : y < 16 ? [0, 255, 0, 0] : [0, 0, 255, 255],
        (y * 64 + x) * 4,
      );
  await importImage(page, "彩翼", sizedImage(64, 64, 8, data));
  const dialog = page.getByRole("dialog", { name: "网格与控制" });
  const button = (name: string) =>
    dialog.getByRole("button", { name, exact: true });
  const open = async () => {
    await page.getByRole("button", { name: "网格与控制", exact: true }).click();
    await dialog.locator("canvas[data-ready=true]").waitFor();
  };
  const read = async () =>
    success(
      await client.execute(request("riloom.project.get", {}, { projectId })),
    ).result.project as ProjectState;
  await open();
  return { page, dialog, button, open, errors, read };
}
it("drags a real mesh, edits mirrored UV and a local key, samples a retopology and reopens one applied geometry group", async () => {
  const { page, dialog, button, read, errors } = await geometryStudio();
  await button("创建网格").click();
  const overlay = dialog.getByLabel("网格编辑画布", { exact: true });
  const center = overlay.locator('circle[data-index="4"]');
  await center.waitFor();
  const box = (await center.boundingBox())!;
  const firstHandle = overlay.locator('circle[data-index="0"]');
  const left = (await firstHandle.boundingBox())!.x;
  await button("聚焦选中对象").click();
  await expect
    .poll(async () => (await firstHandle.boundingBox())!.x)
    .toBeLessThan(left - 50);
  await button("适合画布").click();
  await expect
    .poll(async () => (await firstHandle.boundingBox())!.x)
    .toBeCloseTo(left, 1);
  const x = box.x + box.width / 2,
    y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 23, y - 17, { steps: 3 });
  await page.mouse.up();
  const localX = dialog.getByLabel("静止 X", { exact: true });
  await expect
    .poll(async () => Number(await localX.inputValue()))
    .toBeGreaterThan(32);
  const moved = Number(await localX.inputValue());
  await button("撤销").click();
  expect(Number(await localX.inputValue())).toBe(32);
  await button("重做").click();
  expect(Number(await localX.inputValue())).toBe(moved);
  await button("UV").click();
  await button("水平镜像 UV").click();
  await button("网格").click();
  await expect
    .poll(async () => await samplePixel(page, 104, 144, 1, "几何预览画布"))
    .toEqual([0, 0, 1, 1]);
  await expect
    .poll(async () => await samplePixel(page, 104, 102, 1, "几何预览画布"))
    .toEqual([0, 0, 0, 0]);
  await button("＋ 添加参数").click();
  await button("关键形").click();
  await dialog.getByRole("checkbox", { name: /参数 1/ }).check();
  await button("创建关键形").click();
  await button("关键形 1").click();
  await overlay.focus();
  await page.keyboard.press("Shift+ArrowRight");
  await expect
    .poll(async () =>
      Number(await dialog.getByLabel("顶点位移 X").inputValue()),
    )
    .toBeCloseTo(10, 8);
  await button("控制").click();
  await button("创建旋转控制").click();
  await dialog.getByLabel("平移 X", { exact: true }).fill("12");
  await dialog.getByLabel("平移 X", { exact: true }).press("Enter");
  await button("重布网").click();
  await dialog.getByLabel("保留方式").selectOption("sampled");
  await button("加入当前预览姿态").click();
  await button("复位").click();
  await button("加入当前预览姿态").click();
  await dialog.getByLabel("每段线性轨迹的步数").fill("3");
  await dialog.getByLabel("每段线性轨迹的步数").press("Enter");
  await button("检查并重布网").click();
  await dialog.getByText("采样范围已核对", { exact: true }).waitFor();
  await button("查看原稿").click();
  expect(await button("检查并重布网").isDisabled()).toBe(true);
  await button("预览草稿").click();
  await button("应用草稿").click();
  await dialog.getByText("工程已保存", { exact: true }).waitFor();
  const project = await read();
  expect(project.revision).toBe(1);
  const mesh = project.model.meshes![0]!;
  expect(mesh.vertices).toHaveLength(10);
  expect(mesh.uv[0]).toEqual([1, 0]);
  expect(mesh.vertices[4]![0]).toBe(moved);
  expect(mesh.keyforms[0]).toMatchObject({
    mode: "grid-linear",
    target: "vertices",
  });
  expect(mesh.remesh!.errors).toHaveLength(4);
  expect(project.model.controllers).toMatchObject([
    { id: mesh.parent, translation: [12, 0] },
  ]);
  await button("完成").click();
  await page.reload();
  await page
    .locator('canvas[aria-label="模型画布"][data-ready=true]')
    .waitFor();
  await expect.poll(() => samplePixel(page, 116, 144)).toEqual([0, 0, 1, 1]);
  await expect.poll(() => samplePixel(page, 104, 144)).toEqual([0, 0, 0, 0]);
  const canvas = page.getByLabel("模型画布", { exact: true });
  const bounds = (await canvas.boundingBox())!;
  const scale = Math.min(bounds.width, bounds.height) / 256;
  const pick = async (u: number, v: number) =>
    canvas.click({
      position: {
        x: bounds.width / 2 + (u - 128) * scale,
        y: bounds.height / 2 + (v - 128) * scale,
      },
    });
  // Reopening restores the working selection. Select a parameter before
  // testing that the transparent area leaves that selection untouched.
  await page
    .getByRole("navigation", { name: "参数列表" })
    .getByRole("button", { name: /参数 1/ })
    .click();
  await pick(116, 102);
  expect(await page.getByLabel("图层不透明度").count()).toBe(0);
  await pick(116, 144);
  await page.getByLabel("图层不透明度").waitFor();
  await page.getByRole("button", { name: "撤销", exact: true }).click();
  await expect.poll(async () => (await read()).model.meshes).toBeUndefined();
  await page.getByRole("button", { name: "重做", exact: true }).click();
  await expect.poll(async () => (await read()).model).toEqual(project.model);
  expect(errors).toEqual([]);
});

it("authors a sparse opacity surface and a Warp in a narrow workspace, then recovers an exact remesh conflict explicitly", async () => {
  const { page, dialog, button, read, errors } = await geometryStudio();
  await page.setViewportSize({ width: 630, height: 790 });
  expect(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(
    true,
  );
  await button("创建网格").click();
  await button("＋ 添加参数").click();
  await button("＋ 添加参数").click();
  await button("关键形").click();
  await dialog.getByLabel("驱动属性").selectOption("opacity");
  await dialog.getByLabel("插值方式").selectOption("simplex-linear");
  await dialog.getByRole("checkbox", { name: /参数 2/ }).check();
  await dialog.getByRole("checkbox", { name: /参数 1/ }).check();
  await dialog.getByLabel("域外处理").selectOption("fallback");
  await button("创建关键形").click();
  await button("关键形 3").click();
  const alpha = dialog.getByLabel("透明度键值");
  await alpha.fill("0.25");
  await alpha.press("Enter");
  await button("复位").click();
  await button("记录当前姿态为关键形").click();
  await button("关键形 4").waitFor();
  await button("控制").click();
  await button("变形笼").click();
  await button("创建变形笼").click();
  const size = dialog.getByLabel("尺寸 X");
  await size.fill("62");
  await size.press("Enter");
  const warp = dialog.getByLabel("控制编辑画布");
  await warp.focus();
  await page.keyboard.press("ArrowRight");
  await expect
    .poll(async () =>
      Number(await dialog.getByLabel("节点位移 X").inputValue()),
    )
    .toBe(1);
  await button("重布网").click();
  await button("检查并重布网").click();
  await dialog
    .getByRole("alert")
    .getByText(/无法证明/)
    .waitFor();
  expect(await button("应用草稿").isDisabled()).toBe(true);
  expect((await read()).revision).toBe(0);
  await dialog.getByLabel("保留方式").selectOption("sampled");
  await button("加入当前预览姿态").click();
  const tolerance = dialog.getByLabel("位置容差（像素）");
  await tolerance.fill("1");
  await tolerance.press("Enter");
  await button("检查并重布网").click();
  await dialog.getByText("采样范围已核对", { exact: true }).waitFor();
  await button("应用草稿").click();
  await dialog.getByText("工程已保存", { exact: true }).waitFor();
  const { model } = await read();
  expect(model.meshes?.[0]?.keyforms[0]).toMatchObject({
    target: "opacity",
    mode: "simplex-linear",
    outside: "nearest-key",
    axes: model.parameters.map((p) => p.id).reverse(),
  });
  expect(model.controllers?.[0]).toMatchObject({
    mode: "warp",
    size: [62, 64],
  });
  expect(model.meshes?.[0]?.remesh?.sampling).toMatchObject({
    positionTolerance: 1,
    uvTolerance: 1e-6,
  });
  await button("完成").click();
  await page.setViewportSize({ width: 1240, height: 850 });
  await expect
    .poll(async () => (await samplePixel(page, 144, 144))[3])
    .toBeCloseTo(0.625, 3);
  expect(errors).toEqual([]);
});

it("moves linked mask texels through a bound mesh, preserving nested group coverage after WebGL context restoration", async () => {
  const { page } = await setup();
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await openProject(page);
  await page
    .getByLabel("PSD 或 PNG 文件", { exact: true })
    .setInputFiles(path.resolve("tests/fixtures/masked-window.psd"));
  await page.getByRole("button", { name: "蓝光", exact: true }).click();
  const alpha = (128 * 192) / 255 ** 2;
  await expect
    .poll(async () => (await samplePixel(page, 46.5, 22.5))[2])
    .toBeCloseTo((alpha * 128) / 255, 3);
  await page.getByRole("button", { name: "网格与控制", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "网格与控制" }),
    button = (name: string) =>
      dialog.getByRole("button", { name, exact: true });
  await button("创建网格").click();
  await button("控制").click();
  await button("创建旋转控制").click();
  const x = dialog.getByLabel("平移 X", { exact: true });
  await x.fill("-1");
  await x.press("Enter");
  await button("应用草稿").click();
  await dialog.getByText("工程已保存", { exact: true }).waitFor();
  await button("完成").click();
  const canvas = page.getByLabel("模型画布", { exact: true });
  const edge = () => samplePixel(page, 46.5, 22.5);
  await expect
    .poll(edge)
    .toEqual([expect.closeTo(alpha, 3), 0, 0, expect.closeTo(alpha, 3)]);
  await canvas.evaluate(async (element) => {
    const canvas = element as HTMLCanvasElement;
    const extension = canvas
      .getContext("webgl2")!
      .getExtension("WEBGL_lose_context")!;
    await new Promise<void>((resolve) => {
      canvas.addEventListener(
        "webglcontextlost",
        () => setTimeout(() => extension.restoreContext(), 0),
        { once: true },
      );
      canvas.addEventListener("webglcontextrestored", () => resolve(), {
        once: true,
      });
      extension.loseContext();
    });
  });
  await expect
    .poll(edge)
    .toEqual([expect.closeTo(alpha, 3), 0, 0, expect.closeTo(alpha, 3)]);
  const bounds = (await canvas.boundingBox())!,
    scale = Math.min(bounds.width, bounds.height) / 256;
  for (const [u, name] of [
    [46.5, "底色"],
    [45.5, "蓝光"],
  ] as const) {
    await canvas.click({
      position: {
        x: bounds.width / 2 + (u - 128) * scale,
        y: bounds.height / 2 + (22.5 - 128) * scale,
      },
    });
    await expect
      .poll(() => page.locator(".layer-row .selected").textContent())
      .toBe(name);
  }
  expect(errors).toEqual([]);
});

it("draws an editable outline on the original texture, recovers invalid input and retains fixed boundaries", async () => {
  const { page, dialog, button, read, errors } = await geometryStudio();
  await button("轮廓布网").click();
  await button("重画轮廓").click();
  const canvas = dialog.getByLabel("源轮廓画布");
  const points = dialog.getByLabel("轮廓坐标");
  const box = (await canvas.boundingBox())!;
  const span = Math.min(box.width, box.height);
  for (const [x, y] of [
    [4, 4],
    [60, 60],
    [4, 60],
    [60, 4],
  ] as const) {
    await canvas.click({
      position: {
        x: (box.width - span) / 2 + (span * x) / 64,
        y: (box.height - span) / 2 + (span * y) / 64,
      },
    });
  }
  const crossed = "4, 4\n60, 60\n4, 60\n60, 4";
  expect(await points.inputValue()).toBe(crossed);
  await button("创建网格").click();
  await dialog.getByRole("alert").getByText(/相交/).waitFor();
  expect(await points.inputValue()).toBe(crossed);
  expect((await read()).revision).toBe(0);
  await points.fill("4, 4\n60, 4\n60, 30\n32, 30\n32, 60\n4, 60");
  await dialog.getByRole("checkbox", { name: "固定轮廓顶点" }).check();
  await button("创建网格").click();
  await dialog.getByText(/已固定.*个顶点/).waitFor();
  expect(await dialog.getByLabel("静止 X").isDisabled()).toBe(true);
  await button("解除顶点固定").click();
  expect(await dialog.getByLabel("静止 X").isEnabled()).toBe(true);
  await button("撤销").click();
  expect(await dialog.getByLabel("静止 X").isDisabled()).toBe(true);
  await button("应用草稿").click();
  await dialog.getByText("工程已保存", { exact: true }).waitFor();
  const mesh = (await read()).model.meshes![0]!;
  expect(mesh.pinned!.slice(0, 6)).toEqual([0, 1, 2, 3, 4, 5]);
  expect(mesh.vertices.length).toBeGreaterThan(6);
  await button("完成").click();
  await expect.poll(() => samplePixel(page, 112, 142)).toEqual([1, 0, 0, 1]);
  await expect.poll(() => samplePixel(page, 144, 142)).toEqual([0, 0, 0, 0]);
  expect(errors).toEqual([]);
});

it("uses indexed WebGL triangles and falls back to exact addresses for vertices outside the clip precision budget", async () => {
  const { page, projectId, client } = await setup();
  await page.addInitScript(() => {
    const context = WebGL2RenderingContext.prototype,
      draw = context.drawElements,
      upload = context.texImage2D;
    const calls = { indexed: 0, pages: 0 };
    Object.assign(window, { geometryCalls: calls });
    context.drawElements = function (...args: unknown[]) {
      calls.indexed++;
      Reflect.apply(draw, this, args);
    };
    context.texImage2D = function (...args: unknown[]) {
      if (args[2] === this.R32UI && args[8] instanceof Uint32Array)
        calls.pages++;
      Reflect.apply(upload, this, args);
    };
  });
  const calls = () =>
    page.evaluate(
      () =>
        Reflect.get(window, "geometryCalls") as {
          indexed: number;
          pages: number;
        },
    );
  await openProject(page);
  await importImage(page, "底图", image(255, 0, 0, 255));
  const bytes = Buffer.alloc(64 * 64 * 4);
  for (let y = 0; y < 64; y++)
    for (let x = 0; x < 64; x++)
      bytes.set(
        x < 32 ? [0, 255, 0, 255] : [0, 0, 255, y < 16 ? 0 : 128],
        4 * (64 * y + x),
      );
  await importImage(page, "翼片", sizedImage(64, 64, 8, bytes));
  await page.getByRole("button", { name: "网格与控制", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "网格与控制" }),
    button = (name: string) =>
      dialog.getByRole("button", { name, exact: true });
  await button("创建网格").click();
  await expect.poll(async () => (await calls()).indexed).toBeGreaterThan(0);
  expect((await calls()).pages).toBe(0);
  await expect
    .poll(async () => samplePixel(page, 112, 144, 1, "几何预览画布"))
    .toEqual([0, 1, 0, 1]);
  await dialog.locator("summary").filter({ hasText: "网格数据" }).click();
  const input = dialog.getByLabel("网格数据", { exact: true });
  const mesh = JSON.parse(
    await input.inputValue(),
  ) as import("../packages/contracts/dist/index.js").Mesh;
  // The texel at column 32 is transparent here. A nearby Float32 value
  // still addresses the opaque green column on the left.
  for (const u of [0.5, 0.5 - 2 ** -24]) {
    await input.fill(
      JSON.stringify({ ...mesh, uv: mesh.uv.map(([, v]) => [u, v]) }),
    );
    await button("校验并写入草稿").click();
    await expect
      .poll(() => samplePixel(page, 112, 105, 1, "几何预览画布"))
      .toEqual(u === 0.5 ? [1, 0, 0, 1] : [0, 1, 0, 1]);
    expect((await calls()).pages).toBe(0);
  }
  for (let i = 0; i < mesh.vertices.length; i++)
    if (i % 3 !== 2) mesh.vertices[i]![0] -= 1048576.123456;
  await input.fill(JSON.stringify(mesh));
  await button("校验并写入草稿").click();
  await expect.poll(async () => (await calls()).pages).toBeGreaterThan(0);
  const expected = [
    expect.closeTo(127 / 255, 3),
    0,
    expect.closeTo(128 / 255, 3),
    1,
  ];
  await expect
    .poll(() => samplePixel(page, 112, 144, 1, "几何预览画布"))
    .toEqual(expected);
  await button("应用草稿").click();
  await dialog.getByText("工程已保存", { exact: true }).waitFor();
  await button("完成").click();
  const state = success(
    await client.execute(request("riloom.project.get", {}, { projectId })),
  ).result.project as ProjectState;
  expect(state.model.meshes![0]!.vertices).toEqual(mesh.vertices);
  const canvas = page.getByLabel("模型画布", { exact: true }),
    box = (await canvas.boundingBox())!,
    scale = Math.min(box.width, box.height) / 256;
  for (const [y, selected] of [
    [105, "底图"],
    [144, "翼片"],
  ] as const) {
    await canvas.click({
      position: {
        x: box.width / 2 - 16 * scale,
        y: box.height / 2 + (y - 128) * scale,
      },
    });
    await expect
      .poll(() => page.locator(".layer-row .selected").textContent())
      .toBe(selected);
  }
});

async function otherCandidate(
  client: RiloomClient,
  before: ProjectState,
  changes: Change[],
) {
  const { projectId } = before.model;
  const scope = {
    projectId,
    expectedStorageGeneration: before.storageGeneration,
  };
  const draft = success(
    await client.execute(
      request(
        "riloom.project.saveDraft",
        {
          draftId: crypto.randomUUID(),
          editorId: "other",
          baseRevision: before.revision,
          baseStateHash: before.stateHash,
          editGeneration: 1,
          changes,
        },
        { ...scope, expectedDraftVersion: 0 },
      ),
    ),
  ).result.draft as Draft;
  const draftScope = { ...scope, expectedDraftVersion: draft.draftVersion };
  const candidate = success(
    await client.execute(
      request(
        "riloom.project.prepareDraft",
        { draftId: draft.draftId },
        draftScope,
      ),
    ),
  ).result.candidate as Candidate;
  return { draftScope, candidate, draftId: draft.draftId };
}
async function otherEdit(
  client: RiloomClient,
  before: ProjectState,
  changes: Change[],
) {
  const { draftScope, candidate, draftId } = await otherCandidate(
    client,
    before,
    changes,
  );
  success(
    await client.execute(
      request(
        "riloom.project.apply",
        { draftId, candidateId: candidate.candidateId },
        {
          ...draftScope,
          expectedRevision: before.revision,
          expectedStateHash: before.stateHash,
        },
      ),
    ),
  );
}
async function wingStudio() {
  const { page, projectId, client } = await setup();
  const button = (name: string) =>
    page.getByRole("button", { name, exact: true });
  const canvas = (label: string) =>
    page.locator('canvas[aria-label="' + label + '"][data-ready="true"]');
  const read = async () =>
    success(
      await client.execute(request("riloom.project.get", {}, { projectId })),
    ).result.project as ProjectState;
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await openProject(page);
  await importImage(page, "内翼", image(0, 0, 255, 255));
  await importImage(page, "翼尖", image(255, 0, 0, 255));
  await button("应用草稿").click();
  await page.waitForFunction(
    () => document.querySelector(".save-state")?.textContent === "工程已保存",
  );
  const start = await read();
  const [inner, tip] = start.model.drawItems!;
  return {
    page,
    client,
    projectId,
    button,
    canvas,
    read,
    errors,
    start,
    inner: inner!,
    tip: tip!,
  };
}

it("S1 carries a joint pose, selection and camera through editing, masks, opening inspection and reload", async () => {
  const {
    page,
    client,
    projectId,
    button,
    canvas,
    read,
    errors,
    start,
    inner,
    tip,
  } = await wingStudio();
  const axes = ["展翼", "发光"].map((name, i) => ({
    ...parameter("wing" + i, name),
    min: 0,
    max: 1,
    default: 0,
    value: 0,
  }));
  const geometry = prepareGeometry({ ...start.model, parameters: axes }, [
    { op: "grid", drawItemId: inner.id, meshId: "inner", columns: 2, rows: 2 },
    { op: "grid", drawItemId: tip.id, meshId: "tip", columns: 2, rows: 2 },
    {
      op: "setKeyform",
      id: "inner",
      target: "opacity",
      keyform: {
        id: "fade",
        algorithm: "riloom.deformation/1",
        target: "opacity",
        mode: "grid-linear",
        axes: ["wing0"],
        coordinates: [[0, 1]],
        values: [[1], [0.5]],
        outside: "clamp-axis",
      },
    },
    {
      op: "setKeyform",
      id: "tip",
      target: "opacity",
      keyform: {
        id: "reveal",
        algorithm: "riloom.deformation/1",
        target: "opacity",
        mode: "grid-linear",
        axes: ["wing0", "wing1"],
        coordinates: [
          [0, 1],
          [0, 1],
        ],
        values: [[1], [1], [1], [0]],
        outside: "clamp-axis",
      },
    },
  ]);
  await otherEdit(client, start, [
    ...axes.map((after) => ({ type: "addParameter" as const, after })),
    ...geometry.changes,
  ]);
  const initial = await read();
  await button("翼尖").click();
  await page.getByLabel("试调 展翼").fill("1");
  await page.getByLabel("预览值 发光").fill("1");
  await page.getByLabel("预览值 发光").press("Enter");
  const point = success(
    await client.execute({
      ...request(
        "riloom.evaluate.layers",
        { x: 128.5, y: 128.5, pose: { wing0: 1, wing1: 1 } },
        { projectId },
      ),
      commandVersion: "1.1.0",
    }),
  ).result;
  expect(point.drawingId).toBe(inner.id);
  expect(point.rgba).toEqual([0, 0, expect.closeTo(1, 6), 0.5]);
  const blue = [0, 0, expect.closeTo(0.5, 3), expect.closeTo(0.5, 3)];
  // The first WebGL readback can still be in flight after assets are ready.
  const posedPixel = (label = "模型画布") =>
    expect
      .poll(() => samplePixel(page, 178, 128, 1.25, label), { timeout: 10000 })
      .toEqual(blue);
  await expect.poll(() => samplePixel(page, 128, 128)).toEqual(blue);
  await button("暂看原值").click();
  await expect.poll(() => samplePixel(page, 128, 128)).toEqual([1, 0, 0, 1]);
  await button("恢复试姿").click();
  const stage = canvas("模型画布");
  await stage.click();
  await expect
    .poll(() => page.locator(".layer-row .selected").textContent())
    .toBe("内翼");
  await button("放大视口").click();
  for (let i = 0; i < 5; i++) await stage.press("Shift+ArrowRight");
  await expect
    .poll(() => samplePixel(page, 128, 128, 1.25))
    .toEqual([0, 0, 0, 0]);
  await button("网格与控制").click();
  await canvas("几何预览画布").waitFor();
  expect(await page.getByLabel("展翼 预览").inputValue()).toBe("1");
  expect(await button("适合画布").textContent()).toBe("125%");
  await posedPixel("几何预览画布");
  // Pick through the transparent tip without turning off its geometry overlay.
  const geometryItem = (name: string) =>
    page
      .getByRole("dialog", { name: "网格与控制" })
      .getByRole("button", { name, exact: true });
  await geometryItem("翼尖").click();
  await canvas("几何预览画布").waitFor();
  const overlay = page.getByLabel("网格编辑画布", { exact: true });
  const area = (await overlay.boundingBox())!;
  await overlay.click({
    modifiers: ["Alt"],
    position: {
      x: area.width / 2 + (50 * 1.25 * Math.min(area.width, area.height)) / 256,
      y: area.height / 2,
    },
  });
  expect(await geometryItem("内翼").getAttribute("aria-pressed")).toBe("true");
  await button("UV").click();
  expect(await button("适合画布").textContent()).toBe("100%");
  await button("缩小视口").click();
  await button("网格").click();
  expect(await button("适合画布").textContent()).toBe("125%");
  await button("完成").click();
  await button("分组与遮罩").click();
  await canvas("分组与遮罩画布").waitFor();
  expect(await button("绘画 内翼").getAttribute("aria-pressed")).toBe("true");
  await page.getByLabel("显示分辨率").selectOption("0.5");
  await posedPixel("分组与遮罩画布");
  await button("绘画 翼尖").click();
  const layer = canvas("分组与遮罩画布");
  const box = (await layer.boundingBox())!;
  await layer.click({
    position: {
      x: box.width / 2 + (50 * 1.25 * Math.min(box.width, box.height)) / 256,
      y: box.height / 2,
    },
  });
  expect(await button("绘画 内翼").getAttribute("aria-pressed")).toBe("true");
  await button("返回工作台").click();
  await button("衣口分层").click();
  await button("原稿").click();
  await canvas("衣口合成画布").waitFor();
  await posedPixel("衣口合成画布");
  await button("加入当前姿态").click();
  await button("自动范围").click();
  expect(await page.getByLabel("展翼 预览").inputValue()).toBe("1");
  expect(await page.getByLabel("发光 预览").inputValue()).toBe("1");
  await button("关闭衣口分层").click();
  await page.reload();
  await stage.waitFor();
  expect(await page.getByLabel("试调 发光").inputValue()).toBe("1");
  expect(await page.locator(".layer-row .selected").textContent()).toBe("内翼");
  await posedPixel();
  expect(await button("应用草稿").isDisabled()).toBe(true);
  await button("复位试姿").click();
  await button("适合画布").click();
  await expect.poll(() => samplePixel(page, 128, 128)).toEqual([1, 0, 0, 1]);
  const after = await read();
  expect(after.revision).toBe(initial.revision);
  expect(after.historyVersion).toBe(initial.historyVersion);
  expect(after.model).toEqual(initial.model);
  expect(errors).toEqual([]);
});

it("S1 focuses a control and its direct and indirect meshes at the displayed pose", async () => {
  const { page, client, button, canvas, start, inner, tip } =
    await wingStudio();
  const left = { ...inner, x: 20 },
    right = { ...tip, x: 172 };
  const parent = {
    id: "pair",
    name: "双翼",
    algorithm: "riloom.deformation/1",
    kernel: "riloom.binary64/1",
    binding: [1, 0, 0, 1, 0, 0],
    mode: "rotate",
    angle: 0,
    translation: [0, 0],
    pivot: [128, 128],
    keyforms: [],
  } satisfies import("../packages/contracts/dist/index.js").Rotate;
  const axis = { ...parameter("extension", "收翼"), min: 0, max: 1, unit: "" };
  const geometry = prepareGeometry(
    { ...start.model, drawItems: [left, right], parameters: [axis] },
    [
      { op: "grid", drawItemId: left.id, meshId: "left", columns: 2, rows: 2 },
      {
        op: "grid",
        drawItemId: right.id,
        meshId: "right",
        columns: 2,
        rows: 2,
      },
      { op: "replaceController", controller: parent },
      {
        op: "replaceController",
        controller: { ...parent, id: "child", name: "翼端", parent: parent.id },
      },
      { op: "reparent", id: "left", parent: parent.id },
      { op: "reparent", id: "right", parent: "child" },
      {
        op: "setKeyform",
        id: "child",
        target: "translation",
        keyform: {
          id: "shift",
          algorithm: "riloom.deformation/1",
          target: "translation",
          mode: "grid-linear",
          axes: [axis.id],
          coordinates: [[0, 1]],
          values: [
            [0, 0],
            [-24, 0],
          ],
          outside: "clamp-axis",
        },
      },
    ],
  );
  await otherEdit(client, start, [
    { type: "updateDrawItem", before: inner, after: left },
    { type: "updateDrawItem", before: tip, after: right },
    { type: "addParameter", after: axis },
    ...geometry.changes,
  ]);
  await page.getByLabel("试调 收翼").fill("1");
  await button("选择控制 双翼").click();
  const focus = async (label: string) => {
    await canvas(label).waitFor();
    await button("聚焦选中对象").click();
    // Left edge 20, right edge 236 - 24. The framing margin adds half the span.
    const zoom = 256 / (1.5 * (212 - 20));
    await expect
      .poll(() => button("适合画布").textContent(), { timeout: 10000 })
      .toBe(Math.round(zoom * 100) + "%");
    for (const [x, rgba] of [
      [64, [0, 0, 1, 1]],
      [192, [1, 0, 0, 1]],
    ] as const)
      await expect
        .poll(() => samplePixel(page, x, 128, zoom, label), { timeout: 10000 })
        .toEqual(rgba);
  };
  await focus("模型画布");
  await button("网格与控制").click();
  await button("适合画布").click();
  await focus("几何预览画布");
});

it("S1 compares a local opening sample at the same pose without publishing it", async () => {
  const { page, client, button, canvas, read, start, tip } = await wingStudio();
  const axis = { ...parameter("show", "遮挡"), min: 0, max: 1, unit: "" };
  const geometry = prepareGeometry({ ...start.model, parameters: [axis] }, [
    { op: "grid", drawItemId: tip.id, meshId: "fold", columns: 2, rows: 2 },
    {
      op: "setKeyform",
      id: "fold",
      target: "opacity",
      keyform: {
        id: "fade",
        algorithm: "riloom.deformation/1",
        target: "opacity",
        mode: "grid-linear",
        axes: [axis.id],
        coordinates: [[0, 1]],
        values: [[1], [0]],
        outside: "clamp-axis",
      },
    },
  ]);
  await otherEdit(client, start, [
    { type: "addParameter", after: axis },
    ...geometry.changes,
  ]);
  await page.getByLabel("试调 遮挡").waitFor();
  await button("翼尖").click();
  await button("衣口分层").click();
  const dialog = page.getByRole("dialog", { name: "衣口分层" });
  const slider = dialog.getByLabel("遮挡 预览");
  for (const value of ["1", "0.25"]) {
    await slider.fill(value);
    await button("加入当前姿态").click();
  }
  await button("复位姿态").click();
  await button("检查并准备分层").click();
  await button("应用分层候选").waitFor();
  const pixel = async (expected: number[]) => {
    await canvas("衣口合成画布").waitFor();
    await expect
      .poll(() => samplePixel(page, 128, 144, 1, "衣口合成画布"), {
        timeout: 10000,
      })
      .toEqual(expected);
  };
  await button("原稿").click();
  expect(await slider.inputValue()).toBe("1");
  await pixel([0, 0, 1, 1]);
  await otherEdit(client, await read(), [
    { type: "addParameter", after: parameter("other", "风") },
  ]);
  await button("当前修订").click();
  expect(await dialog.getByLabel("试调 遮挡").inputValue()).toBe("1");
  await dialog.getByText("风 · 新参数，使用本版数值").waitFor();
  await pixel([0, 0, 1, 1]);
  await button("原稿").click();
  expect(await slider.inputValue()).toBe("1");
  await button("当前修订").click();
  await button("返回自由试姿").click();
  await pixel([1, 0, 0, 1]);
  await button("关闭衣口分层").click();
  expect(await page.getByLabel("试调 遮挡").inputValue()).toBe("0");
  expect(await button("复位试姿").count()).toBe(0);
});

it("S2 locates group members in the displayed version when a candidate replaces them", async () => {
  const { page, client, button, canvas, read, start, inner, tip } =
    await wingStudio();
  const group = {
    id: "winggroup",
    name: "翼组",
    orderToken: "winggroup",
    drawOrder: 0,
    opacity: 1,
    visible: true,
    compositeMode: "isolated" as const,
  };
  const left = { ...inner, x: 20, parentId: group.id },
    right = { ...tip, x: 172 };
  await otherEdit(client, start, [
    { type: "setFormat", before: start.model.formatVersion, after: "1.8.0" },
    { type: "addGroup", after: group },
    { type: "updateDrawItem", before: inner, after: left },
    { type: "updateDrawItem", before: tip, after: right },
  ]);
  const base = await read();
  await otherEdit(client, base, [
    { type: "updateGroup", before: group, after: { ...group, name: "新翼组" } },
  ]);
  await otherCandidate(client, base, [
    { type: "updateDrawItem", before: left, after: { ...inner, x: left.x } },
    {
      type: "updateDrawItem",
      before: right,
      after: { ...right, parentId: group.id },
    },
  ]);
  await page.locator(".comparison-trigger span", { hasText: "1" }).waitFor();
  await button("候选对比").click();
  const dialog = page.getByRole("dialog", { name: "候选对比" });
  const jump = button("定位画面 · 新翼组 · 名称");
  await jump.waitFor();
  for (const [name, member] of [
    ["基线", "内翼"],
    ["当前工程", "内翼"],
    ["原候选", "翼尖"],
    ["合并结果", "翼尖"],
  ] as const) {
    await button(name).click();
    await canvas(name + "画布").waitFor();
    await jump.click();
    expect(
      await dialog.locator(".comparison-scene .comparison-note").textContent(),
    ).toContain(member);
  }
  await button("基线").click();
  expect(
    await dialog.locator(".comparison-scene .comparison-note").textContent(),
  ).toContain("内翼");
  const baseCanvas = canvas("基线画布"),
    box = (await baseCanvas.boundingBox())!;
  await baseCanvas.click({
    position: {
      x: box.width / 2 + (76 * Math.min(box.width, box.height)) / 256,
      y: box.height / 2,
    },
  });
  expect(
    await dialog.locator('tr[data-highlight="true"] th').first().textContent(),
  ).toContain("翼尖");
});

it("makes an opening, locates dynamic occlusion, previews both sides, resumes after another edit and undoes the split", async () => {
  const { page, client, projectId } = await setup();
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  const read = async () =>
    success(
      await client.execute(request("riloom.project.get", {}, { projectId })),
    ).result.project as ProjectState;
  const action = (name: string) =>
    page.getByRole("button", { name, exact: true });
  const dialog = page.getByRole("dialog", { name: "衣口分层" });
  const button = (name: string) =>
    dialog.getByRole("button", { name, exact: true });
  const color = async (y: number, channel: number, label = "衣口合成画布") => {
    await page
      .locator('canvas[aria-label="' + label + '"][data-ready="true"]')
      .waitFor();
    await expect
      .poll(async () => (await samplePixel(page, 128, y, 1, label))[channel], {
        timeout: 10000,
      })
      .toBeCloseTo(1, 3);
  };
  await openProject(page);
  await importImage(page, "脖颈", image(0, 0, 255, 255));
  await importImage(page, "翻领", image(255, 0, 0, 255));
  await action("应用草稿").click();
  await page.waitForFunction(
    () => document.querySelector(".save-state")?.textContent === "工程已保存",
  );
  const start = await read();
  const [body, cloth] = start.model.drawItems!;
  const bend = parameter("bend", "转头");
  const geometry = prepareGeometry({ ...start.model, parameters: [bend] }, [
    { op: "grid", drawItemId: body!.id, meshId: "neck", columns: 2, rows: 2 },
    {
      op: "setKeyform",
      id: "neck",
      target: "drawOrder",
      keyform: {
        id: "order",
        algorithm: "riloom.deformation/1",
        target: "drawOrder",
        mode: "grid-linear",
        axes: ["bend"],
        coordinates: [[0, 1, 2, 18]],
        values: [[0], [1.5], [0], [0]],
        outside: "clamp-axis",
      },
    },
  ]);
  await otherEdit(client, start, [
    { type: "addParameter", after: bend },
    ...geometry.changes,
  ]);
  await page.reload();
  await action("翻领").click();
  await action("衣口分层").click();
  await dialog.getByLabel("完整衣料").selectOption(cloth!.id);
  expect(await dialog.getByLabel("中间绘画").inputValue()).toBe(body!.id);
  await button("保护前沿").click();
  await dialog
    .getByRole("group", { name: "衣口画布 · 选区画面" })
    .press("Space");
  await dialog.getByText("1 个保护轮廓").waitFor();
  await button("检查并准备分层").click();
  await dialog.getByText(/衣口穿层/).waitFor();
  expect(await dialog.getByLabel("转头", { exact: true }).inputValue()).toBe(
    "1",
  );
  await color(144, 2);
  const order = dialog.getByLabel("前沿层号");
  await order.fill("3");
  await order.press("Enter");
  await color(144, 0);
  await button("检查并准备分层").click();
  await button("应用分层候选").waitFor();
  await dialog.getByText("保护 1 纹素", { exact: true }).waitFor();
  await color(112, 2);
  await color(144, 0);
  await button("只看衣口").click();
  await button("暂隐中间绘画").click();
  await color(112, 0);
  await color(144, 0);
  await button("暂隐中间绘画").click();
  await color(112, 2);
  await button("原稿").click();
  await color(112, 0);
  await button("后沿素材").click();
  await dialog.getByRole("group", { name: "衣口画布 · 工作原图" }).waitFor();
  await button("前沿素材").click();
  await button("合成候选").click();
  await button("下一处").click();
  const review = dialog.getByLabel("视觉评审");
  expect(await review.inputValue()).toBe("unreviewed");
  await review.selectOption("accepted");
  await dialog.getByText("草稿 v2").waitFor();
  const previous = await dialog.getByLabel("衣口草稿").inputValue();
  await button("稍后继续").click();
  await page.reload();
  await action("衣口分层").click();
  await button("应用分层候选").waitFor();
  expect(await review.inputValue()).toBe("accepted");
  const before = await read();
  await otherEdit(client, before, [
    { type: "addParameter", after: parameter() },
  ]);
  await button("保留设置并重新准备").waitFor();
  expect(await button("应用分层候选").isDisabled()).toBe(true);
  await button("保留设置并重新准备").click();
  await dialog.getByText("草稿 v1").waitFor();
  expect(await dialog.getByLabel("衣口草稿").inputValue()).not.toBe(previous);
  expect(await review.inputValue()).toBe("unreviewed");
  await page.setViewportSize({ width: 720, height: 740 });
  await button("应用分层候选").click();
  await dialog.waitFor({ state: "hidden" });
  await page.setViewportSize({ width: 1440, height: 900 });
  await color(112, 2, "模型画布");
  await color(144, 0, "模型画布");
  expect((await read()).model.parameters).toEqual([bend, parameter()]);
  await action("撤销").click();
  await color(112, 0, "模型画布");
  await action("重做").click();
  await color(112, 2, "模型画布");
  await page.reload();
  await action("翻领 · 前沿").waitFor();
  await color(112, 2, "模型画布");
  await action("翻领 · 前沿").click();
  await action("衣口分层").click();
  await button("调整这组前后沿").click();
  await dialog.getByText("调整已有分层", { exact: true }).waitFor();
  const position = dialog.getByLabel("直线位置");
  await position.fill("8");
  await position.press("Enter");
  await button("检查并准备分层").click();
  await dialog.getByText(/已复验原分层/).waitFor();
  await color(112, 0);
  await button("应用分层候选").click();
  await dialog.waitFor({ state: "hidden" });
  expect((await read()).model.drawItems).toHaveLength(3);
  await color(112, 0, "模型画布");
  expect(errors).toEqual([]);
}, 120000);

it("retains the opening cut and protected texels when another editor removes the only path parameter", async () => {
  const { page, client, projectId } = await setup();
  const read = async () =>
    success(
      await client.execute(request("riloom.project.get", {}, { projectId })),
    ).result.project as ProjectState;
  const dialog = page.getByRole("dialog", { name: "衣口分层" });
  const button = (name: string) =>
    dialog.getByRole("button", { name, exact: true });
  await openProject(page);
  await importImage(page, "中层", image(0, 0, 255, 255));
  await importImage(page, "袖口", image(255, 0, 0, 255));
  await page.getByRole("button", { name: "应用草稿", exact: true }).click();
  await page.waitForFunction(
    () => document.querySelector(".save-state")?.textContent === "工程已保存",
  );
  const extra = parameter("extra", "试穿");
  await otherEdit(client, await read(), [
    { type: "addParameter", after: extra },
  ]);
  await page.reload();
  await page.getByRole("button", { name: "袖口", exact: true }).click();
  await page.getByRole("button", { name: "衣口分层", exact: true }).click();
  const position = dialog.getByLabel("直线位置");
  await position.fill("20");
  await position.press("Enter");
  await button("保护前沿").click();
  await dialog
    .getByRole("group", { name: "衣口画布 · 选区画面" })
    .press("Space");
  const value = dialog.getByLabel("试穿", { exact: true });
  await value.fill("4");
  await value.press("Enter");
  await button("加入当前姿态").click();
  await button("检查并准备分层").click();
  await button("应用分层候选").waitFor();
  await otherEdit(client, await read(), [
    { type: "removeParameter", before: extra },
  ]);
  await button("保留切线和保护区，重选轨迹").click();
  expect(await position.inputValue()).toBe("20");
  await button("保护前沿").click();
  await dialog.getByText("1 个保护轮廓").waitFor();
  await button("检查并准备分层").click();
  await dialog.getByText("保护 1 纹素", { exact: true }).waitFor();
  await button("应用分层候选").click();
  await dialog.waitFor({ state: "hidden" });
  expect((await read()).model.parameters).toEqual([]);
}, 60000);

it("S2 compares an old MCP candidate in Studio, preserves the manual edit and applies a new candidate in one undo group", async () => {
  const { page, client, projectId } = await setup();
  const failures: string[] = [];
  page.on("pageerror", (error) => failures.push(error.message));
  const read = async () =>
    success(
      await client.execute(request("riloom.project.get", {}, { projectId })),
    ).result.project as ProjectState;
  const button = (name: string) =>
    page.getByRole("button", { name, exact: true });
  const saved = () =>
    page.waitForFunction(
      () => document.querySelector(".save-state")?.textContent === "工程已保存",
    );
  await openProject(page);
  await importImage(page, "灯片", image(255, 0, 0, 255));
  await button("添加参数").click();
  await button("应用草稿").click();
  await saved();
  await page.getByLabel("试调 参数 1").fill("0.75");
  const baseline = await read(),
    drawing = baseline.model.drawItems![0]!;
  await button("灯片").click();
  await page.getByLabel("水平位置", { exact: true }).fill("24");
  await page.getByLabel("名称", { exact: true }).fill("手调灯片");
  await button("应用草稿").click();
  await saved();
  const manual = await read();
  const draftId = crypto.randomUUID(),
    scope = {
      projectId,
      expectedStorageGeneration: baseline.storageGeneration,
    };
  const mcp = new Client({ name: "studio-collaboration", version: "1.0.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [
      path.resolve("apps/cli/dist/index.js"),
      "mcp",
      "--workspace",
      path.join(directory!, "workspace"),
    ],
    stderr: "pipe",
  });
  const viaMcp = async ({ command, ...body }: CommandRequest) =>
    (await mcp.callTool({ name: command, arguments: body }))
      .structuredContent as unknown as Receipt;
  let original: Candidate;
  try {
    await mcp.connect(transport);
    success(
      await viaMcp(
        request(
          "riloom.project.saveDraft",
          {
            draftId,
            editorId: "mcp-light",
            baseRevision: baseline.revision,
            baseStateHash: baseline.stateHash,
            editGeneration: 1,
            changes: [
              {
                type: "updateDrawItem",
                before: drawing,
                after: { ...drawing, x: 160, y: 24 },
              },
            ],
          },
          { ...scope, expectedDraftVersion: 0 },
        ),
      ),
    );
    original = success(
      await viaMcp(
        request(
          "riloom.project.prepareDraft",
          { draftId },
          { ...scope, expectedDraftVersion: 1 },
        ),
      ),
    ).result.candidate as Candidate;
    expect(
      (
        await viaMcp(
          request(
            "riloom.project.apply",
            { draftId, candidateId: original.candidateId },
            {
              ...scope,
              expectedDraftVersion: 1,
              expectedRevision: baseline.revision,
              expectedStateHash: baseline.stateHash,
            },
          ),
        )
      ).error?.code,
    ).toBe("REVISION_CONFLICT");
  } finally {
    await transport.close();
  }
  await page.locator(".comparison-trigger span", { hasText: "1" }).waitFor();
  await button("候选对比").click();
  const dialog = page.getByRole("dialog", { name: "候选对比" });
  const pixel = async (name: string, x: number, y: number) => {
    await dialog
      .locator('canvas[aria-label="' + name + '画布"][data-ready="true"]')
      .waitFor();
    await expect
      .poll(async () => (await samplePixel(page, x, y, 1, name + "画布"))[0], {
        timeout: 10000,
      })
      .toBeCloseTo(1);
  };
  const keep = button("保留当前 · 手调灯片 · 横坐标");
  await keep.waitFor();
  expect(await button("重新准备候选").isDisabled()).toBe(true);
  await pixel("原候选", 175, 45);
  const axis = dialog.getByLabel("试调 参数 1");
  expect(await axis.inputValue()).toBe("0.75");
  await button("定位画面 · 手调灯片 · 横坐标").click();
  await button("基线").click();
  expect(await axis.inputValue()).toBe("0.75");
  await button("当前工程").click();
  expect(await axis.inputValue()).toBe("0.75");
  await pixel("当前工程", 40, drawing.y + 16);
  await keep.click();
  await pixel("合并结果", 40, 45);
  expect(await axis.inputValue()).toBe("0.75");
  await button("暂看原值").click();
  expect(await axis.inputValue()).toBe("0");
  await button("恢复试姿").click();
  const requests: string[] = [];
  await page.route("**/api/v1/commands", async (route) => {
    const q = route.request().postDataJSON() as CommandRequest;
    if (q.command !== "riloom.project.reprepareCandidate")
      return route.continue();
    requests.push(q.requestId);
    if (requests.length === 1) {
      await route.fetch();
      await route.abort();
      return;
    }
    await route.continue();
  });
  await button("重新准备候选").click();
  await button("核对上次操作").click();
  await button("应用新候选").waitFor();
  expect(requests).toEqual([requests[0], requests[0]]);
  expect((await read()).model).toEqual(manual.model);
  await button("应用新候选").click();
  await dialog.waitFor({ state: "detached" });
  const merged = await read();
  expect(merged.model.drawItems).toEqual([
    { ...drawing, x: 24, y: 24, name: "手调灯片" },
  ]);
  expect(merged.revision).toBe(manual.revision + 1);
  expect(merged.model.parameters).toEqual(baseline.model.parameters);
  expect(await page.getByLabel("试调 参数 1").inputValue()).toBe("0.75");
  await page.reload();
  await button("手调灯片").waitFor();
  await button("撤销").click();
  await expect.poll(async () => (await read()).model).toEqual(manual.model);
  await button("重做").click();
  await expect.poll(async () => (await read()).model).toEqual(merged.model);
  const old = success(
    await client.execute(
      request(
        "riloom.project.compareCandidate",
        { draftId, candidateId: original.candidateId },
        scope,
      ),
    ),
  );
  expect(old.result.comparison).toMatchObject({
    source: {
      draftStatus: "editing",
      draftVersion: 1,
      candidateId: original.candidateId,
    },
  });
  expect(failures).toEqual([]);
});

it("T14 binds two PSD parts, saves a reusable recipe, previews the result and undoes a single batch", async () => {
  const { page, projectId, client } = await setup();
  const button = (name: string) =>
    page.getByRole("button", { name, exact: true });
  const read = async () =>
    success(
      await client.execute(request("riloom.project.get", {}, { projectId })),
    ).result.project as ProjectState;
  await openProject(page);
  await page
    .getByLabel("PSD 或 PNG 文件", { exact: true })
    .setInputFiles(path.resolve("tests/fixtures/paper-boat.psd"));
  await button("船帆").waitFor();
  await button("应用草稿").click();
  await page.waitForFunction(
    () => document.querySelector(".save-state")?.textContent === "工程已保存",
  );
  const before = await read();
  await button("船帆").click();
  await button("工位配方").click();
  const recipe = page.getByRole("dialog", { name: "工位配方" });
  await recipe.getByLabel("配方名称").fill("随风摆动");
  await recipe.getByLabel("共享参数名称").fill("风");
  await recipe
    .getByLabel("添加绘画")
    .selectOption(before.model.drawItems!.find((d) => d.name === "灯芯")!.id);
  const selected = () => page.locator(".layer-row .selected").textContent();
  expect(await selected()).toBe("灯芯");
  const binding = recipe.getByRole("combobox", {
    name: "对应绘画",
    exact: true,
  });
  for (const name of ["船身", "灯芯"]) {
    await binding.selectOption(
      before.model.drawItems!.find((d) => d.name === name)!.id,
    );
    expect(await selected()).toBe(name);
  }
  await recipe.getByLabel("摆动与变形幅度倍数").fill("0.5");
  await button("保存配方").click();
  await button("检查计划").click();
  await recipe.getByText("8 项操作 · 18 个计划采样").waitFor();
  const requests: string[] = [];
  await page.route("**/api/v1/commands", async (route) => {
    const command = route.request().postDataJSON() as CommandRequest;
    if (command.command !== "riloom.authoring.recipe.run")
      return route.continue();
    requests.push(command.requestId);
    if (requests.length === 1) {
      await route.fetch();
      await route.abort();
      return;
    }
    return route.continue();
  });
  await button("运行配方").click();
  await button("核对上次操作").click();
  await button("比较与应用").waitFor();
  expect(requests).toEqual([requests[0], requests[0]]);
  await page.setViewportSize({ width: 720, height: 450 });
  await button("结果").press("Enter");
  expect(await recipe.locator("progress").getAttribute("value")).toBe("4");
  await button("查看第 1 步").press("Enter");
  await recipe
    .locator('canvas[aria-label="步骤预览画布"][data-ready="true"]')
    .waitFor();
  expect(await recipe.getByLabel("试调 风").count()).toBe(0);
  await button("返回完整候选").press("Enter");
  await recipe.getByLabel("试调 风").fill("1");
  await recipe
    .locator('canvas[aria-label="批次候选画布"][data-ready="true"]')
    .waitFor();
  expect((await read()).model).toEqual(before.model);
  await button("比较与应用").click();
  const comparison = page.getByRole("dialog", { name: "候选对比" });
  await button("查看画面").click();
  expect(await comparison.getByLabel("试调 风").inputValue()).toBe("1");
  await button("基线").click();
  await comparison.getByText("风 · 本版无此参数").waitFor();
  await button("原候选").click();
  expect(await comparison.getByLabel("试调 风").inputValue()).toBe("1");
  await button("应用此候选").click();
  await page
    .getByRole("dialog", { name: "候选对比" })
    .waitFor({ state: "detached" });
  const applied = await read();
  expect(applied.revision).toBe(before.revision + 1);
  expect(applied.model.parameters[0]).toMatchObject({ name: "风", value: 0 });
  expect(applied.model.meshes).toHaveLength(2);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.reload();
  await button("船帆").waitFor();
  expect(await page.getByLabel("试调 风").inputValue()).toBe("1");
  await button("撤销").click();
  await expect
    .poll(async () => (await read()).model, { timeout: 10000 })
    .toEqual(before.model);
  await page.getByText("风 · 本版无此参数").waitFor();
  await button("重做").click();
  await expect
    .poll(async () => (await read()).model, { timeout: 10000 })
    .toEqual(applied.model);
  expect(await page.getByLabel("试调 风").inputValue()).toBe("1");
  await button("工位配方").click();
  await button("制作批次 1").click();
  await button("查看原候选").waitFor();
  await button("复制批次设置").click();
  expect(await recipe.getByLabel("配方名称").inputValue()).toBe(
    "随风摆动 副本",
  );
});

it("T14 retains foreign driver and parent choices across JSON, partial save, copy and reopen", async () => {
  const { page, projectId, client } = await setup();
  const button = (name: string) =>
    page.getByRole("button", { name, exact: true });
  await openProject(page);
  await page
    .getByLabel("PSD 或 PNG 文件", { exact: true })
    .setInputFiles(path.resolve("tests/fixtures/paper-boat.psd"));
  await button("船帆").waitFor();
  await button("应用草稿").click();
  await page.waitForFunction(
    () => document.querySelector(".save-state")?.textContent === "工程已保存",
  );
  const state = success(
    await client.execute(request("riloom.project.get", {}, { projectId })),
  ).result.project as ProjectState;
  const wick = state.model.drawItems!.find((d) => d.name === "灯芯")!.id;
  const original = "wind-rebind";
  const source = success(
    await client.execute(
      recipeSaveRequest({
        workspaceId: client.workspaceId,
        requestId: crypto.randomUUID(),
        expectedVersion: 0,
        recipe: {
          id: original,
          name: "跨工程摆动",
          protocolVersion: recipeProtocol,
          driverName: "风",
          budget: defaultRecipeBudget,
          parts: ["船帆", "灯芯"].map((label, i) => ({
            id: "p" + i,
            label,
            gain: 1,
            pivot: [0, 0],
          })),
          steps: [
            {
              id: "grid",
              version: stationVersion,
              station: "mesh.grid",
              columns: 2,
              rows: 2,
              enabled: true,
              dependsOn: [],
            },
          ],
          source: {
            projectId: "other",
            bindings: [
              {
                partId: "p0",
                drawingId: wick,
                parameterId: "pitch",
                parentId: "spin",
              },
              { partId: "p1", drawingId: "old-wick" },
            ],
          },
        },
      }),
    ),
  );
  expect(source.result.recordVersion).toBe(1);
  const dialog = page.getByRole("dialog", { name: "工位配方" });
  const library = dialog.getByLabel("个人配方");
  const choose = (name: string) =>
    dialog.getByRole("combobox", { name, exact: true });
  const structured = async (edit: boolean) => {
    await dialog.getByText("更多", { exact: true }).click();
    await button("结构化编辑").click();
    const json = dialog.getByLabel("配方 JSON");
    if (edit) {
      const content = JSON.parse(await json.inputValue());
      content.steps[0].columns = 3;
      await json.fill(JSON.stringify(content));
    }
    await button("使用这些设置").click();
  };
  await button("工位配方").click();
  await library.selectOption(original);
  await dialog.getByText("按名称匹配 2 个部件").waitFor();
  await structured(false);
  await dialog
    .locator(".recipe-part-list")
    .getByRole("button", { name: /灯芯/ })
    .click();
  await choose("对应绘画").selectOption(wick);
  await structured(true);
  await button("保存配方").click();
  await dialog.getByText("配方已保存 · 版本 2").waitFor();
  await button("另存副本").click();
  await dialog.getByText("配方已保存 · 版本 1").waitFor();
  const copy = await library.inputValue();
  expect(copy).not.toBe(original);
  await button("关闭工位配方").click();
  await button("工位配方").click();
  await library.selectOption(copy);
  await button("按名称匹配 1 个部件").click();
  await button("检查计划").click();
  await dialog
    .getByRole("alert")
    .filter({ hasText: "重新选择驱动参数" })
    .waitFor();
  await choose("驱动参数").selectOption("");
  await button("检查计划").click();
  await dialog
    .getByRole("alert")
    .filter({ hasText: "重新选择已有父控制" })
    .waitFor();
  await choose("已有父控制").selectOption("");
  await button("检查计划").click();
  await dialog.getByText("2 项操作 · 0 个计划采样").waitFor();
  await dialog.getByText(/网格至少 12 个顶点/).waitFor();
});

it("keeps faint intersections selectable and repeated mask references accurate", async () => {
  const { page, client, projectId } = await setup();
  await openProject(page);
  await importImage(page, "光晕", image(255, 0, 0, 255));
  await page.getByRole("button", { name: "应用草稿", exact: true }).click();
  await page.waitForFunction(
    () => document.querySelector(".save-state")?.textContent === "工程已保存",
  );
  const read = async () =>
    success(
      await client.execute(request("riloom.project.get", {}, { projectId })),
    ).result.project as ProjectState;
  const initial = await read();
  const item = initial.model.drawItems![0]!;
  const source = (id: string, opacity: number) => ({
    ...item,
    id,
    name: id,
    orderToken: id,
    opacity,
    parentId: "hidden",
  });
  const mask = (ids: string[]) => ({
    combineMode: "intersect" as const,
    inputs: ids.map((sourceId) => ({ sourceId })),
  });
  const weak = 1 / 65535;
  const a = source("a", weak),
    b = source("b", weak);
  const masked = { ...item, objectMask: mask(["a", "b"]) };
  await otherEdit(client, initial, [
    { type: "setFormat", before: initial.model.formatVersion, after: "1.8.0" },
    {
      type: "addGroup",
      after: {
        id: "hidden",
        name: "参考",
        orderToken: "hidden",
        drawOrder: 0,
        opacity: 1,
        visible: false,
        compositeMode: "isolated",
      },
    },
    { type: "addDrawItem", after: a },
    { type: "addDrawItem", after: b },
    { type: "updateDrawItem", before: item, after: masked },
  ]);
  const check = async (alpha: number) => {
    await page.reload();
    const canvas = page.locator(
      'canvas[aria-label="模型画布"][data-ready="true"]',
    );
    await canvas.waitFor();
    const color = await samplePixel(page, 128, 128);
    expect(color[3]! / alpha).toBeCloseTo(1, 4);
    await canvas.click();
    await expect
      .poll(() => page.locator(".layer-row .selected").textContent())
      .toBe("光晕");
  };
  await check(weak * weak);

  // Two consumers use the same preceding pair. Rounding the source to
  // opaque even once would change coverage from roughly 44% to 100%.
  const changes: Change[] = [
    { type: "updateDrawItem", before: a, after: source("a", 0.9999) },
  ];
  let ids = ["a"];
  for (let i = 0; i < 13; i++) {
    const next = ["left" + i, "right" + i];
    for (const id of next)
      changes.push({
        type: "addDrawItem",
        after: { ...source(id, 1), objectMask: mask(ids) },
      });
    ids = next;
  }
  changes.push({
    type: "updateDrawItem",
    before: masked,
    after: { ...item, objectMask: mask(ids) },
  });
  await otherEdit(client, await read(), changes);
  await check(0.9999 ** (2 ** 13));

  // Inverting two nearly opaque layers exposes their tiny remaining gap.
  const next = await read();
  await otherEdit(client, next, [
    {
      type: "addGroup",
      after: {
        id: "pair",
        name: "双层",
        parentId: "hidden",
        visible: true,
        opacity: 1,
        orderToken: "pair",
        drawOrder: 0,
        compositeMode: "isolated",
      },
    },
    ...["near1", "near2"].map((id) => ({
      type: "addDrawItem" as const,
      after: { ...source(id, 1 - weak), parentId: "pair" },
    })),
    {
      type: "updateDrawItem",
      before: next.model.drawItems!.find((d) => d.id === item.id)!,
      after: {
        ...item,
        objectMask: {
          combineMode: "intersect",
          inputs: [{ sourceId: "pair", invert: true }],
        },
      },
    },
  ]);
  await check(weak * weak);
});

it("combines object masks with nested PSD masks, picks through cutouts and restores a grouped draft", async () => {
  const { page, client, projectId } = await setup();
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await openProject(page);
  await page
    .getByLabel("PSD 或 PNG 文件", { exact: true })
    .setInputFiles(path.resolve("tests/fixtures/masked-window.psd"));
  const open = page.getByRole("button", { name: "分组与遮罩", exact: true });
  await page.getByRole("button", { name: "蓝光", exact: true }).click();
  await open.click();
  const panel = page.getByRole("dialog", { name: "分组与遮罩" });
  const button = (name: string) =>
    panel.getByRole("button", { name, exact: true });
  const name = "分组与遮罩画布";
  const canvas = panel.getByLabel(name, { exact: true });
  const ready = () =>
    panel
      .locator('canvas[aria-label="分组与遮罩画布"][data-ready="true"]')
      .waitFor();
  await ready();
  const source = "masked-window / 外窗 / 内窗 / 底色";
  await panel.getByLabel("选择遮罩源").selectOption({ label: source });
  await button("添加来源").click();
  const inverse = panel.getByRole("checkbox", { name: "反相 " + source });
  await inverse.check();
  const alpha = (128 * 192) / 255 ** 2;
  const sample = async () => {
    await ready();
    return samplePixel(page, 46.5, 22.5, 1, name);
  };
  expect(await sample()).toEqual([
    expect.closeTo(alpha, 3),
    0,
    0,
    expect.closeTo(alpha, 3),
  ]);
  const initialWidth = await canvas.evaluate(
    (c) => (c as HTMLCanvasElement).width,
  );
  await panel.getByLabel("显示分辨率").selectOption("0.5");
  await ready();
  expect(
    await canvas.evaluate((c) => (c as HTMLCanvasElement).width),
  ).toBeLessThan(initialWidth);
  await canvas.evaluate((element) => {
    const gl = (element as HTMLCanvasElement).getContext("webgl2")!;
    const reset = gl.getExtension("WEBGL_lose_context")!;
    Reflect.set(window, "maskDevice", reset);
    reset.loseContext();
  });
  await panel.getByText(/上下文已丢失/).waitFor();
  await button("离线检查").click();
  const inspection = panel.locator('.cpu-inspection canvas[data-ready="true"]');
  await inspection.waitFor();
  expect(
    await inspection.evaluate((c) => [
      ...(c as HTMLCanvasElement).getContext("2d")!.getImageData(46, 22, 1, 1)
        .data,
    ]),
  ).toEqual([255, 0, 0, 96]);
  await button("返回画布").click();
  await canvas.evaluate(() => {
    (Reflect.get(window, "maskDevice") as WEBGL_lose_context).restoreContext();
  });
  await ready();
  await button("查看覆盖率").click();
  expect(await sample()).toEqual([0, 0, 0, 1]);
  await button("合成画面").click();
  const bounds = (await canvas.boundingBox())!,
    scale = Math.min(bounds.width, bounds.height) / 256;
  await canvas.click({
    position: {
      x: bounds.width / 2 + (46.5 - 128) * scale,
      y: bounds.height / 2 + (22.5 - 128) * scale,
    },
  });
  await expect
    .poll(() => button("绘画 底色").getAttribute("aria-pressed"))
    .toBe("true");
  await panel.getByLabel("新分组名称").fill("内景");
  await button("将所选成组").click();
  await button("分组 内景").waitFor();
  await panel.getByLabel("不透明度 %").fill("50");
  await panel.getByLabel("不透明度 %").press("Enter");
  await button("绘画 蓝光").click();
  const nested = "masked-window / 外窗 / 内窗 / 内景 / 底色";
  await panel.getByRole("checkbox", { name: "反相 " + nested }).uncheck();
  const local = 128 / 255;
  expect((await sample())[2]).toBeCloseTo(alpha * local, 3);
  await panel.getByLabel("透明度范围 " + nested).selectOption("global");
  const global = local * 0.5 * alpha;
  expect((await sample())[2]).toBeCloseTo(alpha * global, 3);
  await button("撤回操作").click();
  expect((await sample())[2]).toBeCloseTo(alpha * local, 3);
  await button("重做操作").click();
  const sourceGroup = "masked-window / 外窗 / 内窗 / 内景";
  await panel.getByLabel("选择遮罩源").selectOption({ label: sourceGroup });
  await button("添加来源").click();
  expect((await sample())[2]).toBeCloseTo(alpha * global * 0.5, 3);
  await button("并集").click();
  expect((await sample())[2]).toBeCloseTo(
    alpha * local * (0.5 + 0.25 * alpha),
    3,
  );
  await button("移除来源 " + sourceGroup).click();
  await button("应用草稿").click();
  await panel.getByText("工程已保存", { exact: true }).waitFor();
  await button("返回工作台").click();
  await page.reload();
  await page.getByRole("button", { name: "蓝光", exact: true }).waitFor();
  await page.locator('canvas[data-ready="true"]').waitFor();
  expect((await samplePixel(page, 46.5, 22.5))[2]).toBeCloseTo(
    alpha * global,
    3,
  );
  const project = success(
    await client.execute(request("riloom.project.get", {}, { projectId })),
  ).result.project as ProjectState;
  expect(project.model.formatVersion).toBe("1.8.0");
  expect(
    project.model.drawItems!.find((n) => n.name === "蓝光")?.objectMask
      ?.inputs[0]?.alphaScope,
  ).toBe("global");
  expect(errors).toEqual([]);
});

it("previews editable PSD clipping, edits the link and checks the actual WebGL surface after reopening", async () => {
  const { page, client, projectId } = await setup();
  await openProject(page);
  const pick = () =>
    page.getByLabel("PSD 或 PNG 文件", { exact: true }).setInputFiles({
      name: "青瓷.psd",
      mimeType: "image/vnd.adobe.photoshop",
      buffer: clippedPsd(),
    });
  const review = page.getByRole("dialog", { name: "PSD 导入预检" });
  const preview = review.getByLabel("分层合成预览");
  await pick();
  await preview.waitFor();
  await review.getByRole("button", { name: "剪贴 1" }).click();
  await review.getByRole("button", { name: /剪贴至 轮廓/ }).click();
  await expect
    .poll(() =>
      preview.evaluate((e) =>
        Array.from(
          (e as HTMLCanvasElement).getContext("2d")!.getImageData(12, 12, 1, 1)
            .data,
        ),
      ),
    )
    .toEqual([0, 0, 255, 128]);
  await page.keyboard.press("Escape");
  await review.waitFor({ state: "hidden" });
  expect(
    await page.getByRole("button", { name: "蓝釉", exact: true }).count(),
  ).toBe(0);
  await pick();
  await review.getByRole("button", { name: "分层导入" }).click();
  await page.getByRole("button", { name: "蓝釉", exact: true }).click();
  await page.getByRole("button", { name: "分组与遮罩", exact: true }).click();
  const panel = page.getByRole("dialog", { name: "分组与遮罩" });
  const button = (name: string) =>
    panel.getByRole("button", { name, exact: true });
  const label = "分组与遮罩画布";
  const sample = async (x = 12.5) => {
    await panel
      .locator('canvas[aria-label="分组与遮罩画布"][data-ready="true"]')
      .waitFor();
    return samplePixel(page, x, 14.5, 1, label);
  };
  const a = 128 / 255;
  expect(await sample()).toEqual([
    0,
    0,
    expect.closeTo(a, 3),
    expect.closeTo(a, 3),
  ]);
  expect(await sample(48.5)).toEqual([0, 0, 0, 0]);
  await button("查看范围").click();
  expect(await sample()).toEqual([
    expect.closeTo(a, 3),
    expect.closeTo(a, 3),
    expect.closeTo(a, 3),
    1,
  ]);
  await button("定位基底").click();
  await button("绘画 蓝釉").click();
  await button("解除剪贴").click();
  expect(await sample(48.5)).toEqual([0, 0, 1, 1]);
  await button("撤回操作").click();
  expect(await sample(48.5)).toEqual([0, 0, 0, 0]);
  await button("重做操作").click();
  await panel
    .getByLabel("剪贴基底", { exact: true })
    .selectOption({ label: "青瓷 / 纹样 / 轮廓" });
  await button("应用草稿").click();
  await panel.getByText("工程已保存", { exact: true }).waitFor();
  await button("返回工作台").click();
  await page.reload();
  await page.getByRole("button", { name: "蓝釉", exact: true }).waitFor();
  await page
    .locator('canvas[aria-label="模型画布"][data-ready="true"]')
    .waitFor();
  expect((await samplePixel(page, 12.5, 14.5))[3]).toBeCloseTo(a, 3);
  const project = success(
    await client.execute(request("riloom.project.get", {}, { projectId })),
  ).result.project as ProjectState;
  expect(project.model.formatVersion).toBe("1.9.0");
  expect(project.model.drawItems![1]!.clipBaseId).toBe(
    project.model.drawItems![0]!.id,
  );
});

it("requires a deliberate bake, preserves the selected PSD, and can inspect it again from Studio", async () => {
  const { page } = await setup();
  await openProject(page);
  const review = page.getByRole("dialog", { name: "PSD 导入预检" });
  await page.getByLabel("待预检的 PSD 文件").setInputFiles({
    name: "叠色.psd",
    mimeType: "image/vnd.adobe.photoshop",
    buffer: clippedPsd({ multiply: true }),
  });
  await review.getByText(/不支持混合模式 multiply/).waitFor();
  await page.setViewportSize({ width: 640, height: 800 });
  const bake = review.getByRole("button", { name: "烘焙到草稿" });
  expect(
    await bake.evaluate(
      (el) => el.getBoundingClientRect().bottom <= innerHeight,
    ),
  ).toBe(true);
  expect(await bake.isDisabled()).toBe(true);
  await review.getByRole("checkbox", { name: /我接受合并/ }).check();
  await bake.click();
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.getByRole("button", { name: "叠色", exact: true }).click();
  await page.getByRole("button", { name: "应用草稿", exact: true }).click();
  await page.getByText("工程已保存", { exact: true }).waitFor();
  await page.reload();
  await page.getByRole("button", { name: "叠色", exact: true }).click();
  await page.getByRole("button", { name: "重新预检原 PSD" }).click();
  await review.getByText(/不支持混合模式 multiply/).waitFor();
  await review.getByRole("button", { name: "取消导入" }).click();
  await review.waitFor({ state: "hidden" });
  expect(
    await page.getByRole("button", { name: "叠色", exact: true }).count(),
  ).toBe(1);
});
