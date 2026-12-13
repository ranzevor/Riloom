import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import {
  chromium,
  type Browser,
  type BrowserServer,
  type Page,
} from "playwright";
import { PNG } from "pngjs";
import { iccp, withChunks, colorPsd } from "./color-fixtures.js";
import { existsSync } from "node:fs";
import path from "node:path";
import {
  startService,
  type RunningService,
} from "../apps/service/dist/index.js";
import { RiloomClient, readArtifact } from "../packages/sdk/dist/index.js";
import type {
  Asset,
  Candidate,
  CommandRequest,
  Draft,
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
  // Chromium helpers on Windows can retain the stdout/stderr handles after
  // the browser exits. Playwright awaits 'close', including both read ends.
  if (process.platform === "win32")
    child.once("exit", () => {
      child.stdout?.destroy();
      child.stderr?.destroy();
    });
  const stop = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
  }, 10000);
  try {
    await browserServer.close();
    expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
  } finally {
    clearTimeout(stop);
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
          changes: [{ type: "addParameter", after: parameter() }],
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
  success(
    await client.execute(
      request(
        "riloom.project.apply",
        { draftId: draft.draftId, candidateId: candidate.candidateId },
        {
          ...draftScope,
          expectedRevision: before.revision,
          expectedStateHash: before.stateHash,
        },
      ),
    ),
  );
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
  await expect
    .poll(() =>
      page
        .getByRole("button", { name: "导入 PSD 或 PNG", exact: true })
        .isEnabled(),
    )
    .toBe(true);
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
  await expect
    .poll(() =>
      page
        .getByRole("button", { name: "导入 PSD 或 PNG", exact: true })
        .isEnabled(),
    )
    .toBe(true);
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

async function samplePixel(page: Page, x: number, y: number, zoom = 1) {
  return page.evaluate(
    ({ x, y, zoom }) => {
      const canvas = document.querySelector<HTMLCanvasElement>(
        '[aria-label="模型画布"]',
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
    { x, y, zoom },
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
  const ship = page.getByText("纸舟", { exact: true });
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
