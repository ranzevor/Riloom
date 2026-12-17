import {
  defaultRecipeBudget,
  recipeProtocol,
  stationVersion,
  stationProtocol,
  RiloomError,
  type ProjectModel,
  type RecipeVisit,
  type RecipeBinding,
  type RecipeSourceBinding,
  type RecipeRunSummary,
  type RecipeJob,
  type RecipePart,
  type StationRecipe,
  type StationId,
  type StationOperation,
  type RecipeStep,
  type SavedRecipe,
  type RecipePlan,
  type CandidateComparison,
  type ProjectState,
  type CommandRequest,
  type Receipt,
} from "@riloom/contracts";
import type { Editor, Execute } from "./editor.js";

export interface RecipeEntry {
  recipeId: string;
  name: string;
  recordVersion: number;
  parts: number;
  steps: number;
}

const defaults: Record<StationId, StationOperation> = {
  "mesh.grid": { station: "mesh.grid", columns: 3, rows: 3 },
  "mesh.contour": { station: "mesh.contour", spacing: 32, pinBoundary: true },
  "control.rotate": { station: "control.rotate" },
  "control.warp": { station: "control.warp", columns: 3, rows: 3 },
  "control.attach": { station: "control.attach", preserve: true },
  "key.swing": { station: "key.swing", degrees: 12 },
  "key.bend": { station: "key.bend", offset: [8, 0] },
  "key.opacity": { station: "key.opacity", low: 0, high: 1 },
  "check.pose": { station: "check.pose", samples: 9, rejectFold: true },
};
export function newStep(
  station: StationId,
  id: string = crypto.randomUUID(),
): RecipeStep {
  return {
    ...structuredClone(defaults[station]),
    id,
    version: stationVersion,
    dependsOn: [],
    enabled: true,
    ...(station.startsWith("mesh.") ? { when: "without-mesh" as const } : {}),
  };
}
export function makePart(label: string): RecipePart {
  return { id: crypto.randomUUID(), label, pivot: [0.5, 1], gain: 1 };
}
function template(
  project: ProjectState,
  selected: string | null,
): { definition: StationRecipe; bindings: RecipeBinding[] } {
  const drawing = project.model.drawItems?.find((d) => d.id === selected);
  const part = drawing ? makePart(drawing.name) : undefined;
  const steps = (
    ["mesh.grid", "control.rotate", "key.swing", "check.pose"] as const
  ).map((value) => newStep(value));
  return {
    definition: {
      id: crypto.randomUUID(),
      name: "部件摆动",
      protocolVersion: recipeProtocol,
      driverName: "摆动",
      parts: part ? [part] : [],
      steps,
      budget: { ...defaultRecipeBudget },
    },
    bindings:
      part && drawing ? [{ partId: part.id, drawingId: drawing.id }] : [],
  };
}

function pendingReference(b: RecipeBinding) {
  return b.parameterId === "" || b.parentId === "";
}
function projectBindings(
  recipe: StationRecipe,
  projectId: string,
): RecipeBinding[] {
  const source = recipe.source;
  if (!source) return [];
  return source.bindings.flatMap((entry) => {
    if ((entry.projectId ?? source.projectId) !== projectId) return [];
    const binding = { ...entry };
    delete binding.projectId;
    return [binding];
  });
}

function confirmReferences(recipe: StationRecipe, bindings: RecipeBinding[]) {
  const missing = bindings.find(pendingReference);
  if (!missing) return;
  const part = recipe.parts.find((p) => p.id === missing.partId);
  throw new RiloomError(
    "INVALID_INPUT",
    "请为“" +
      (part?.label ?? "当前部件") +
      "”重新选择" +
      (missing.parameterId === "" ? "驱动参数" : "已有父控制"),
    { partId: missing.partId },
  );
}
const copyName = (name: string) =>
  Array.from(name).slice(0, 117).join("") + " 副本";
export const pendingBatch = (job: RecipeJob) =>
  ["queued", "running", "pausing", "cancelling"].includes(job.status);
interface View {
  definition: StationRecipe;
  bindings: RecipeBinding[];
  version: number;
  dirty: boolean;
  library: RecipeEntry[];
  batches: RecipeRunSummary[];
  stations: StationId[];
  selected: RecipeJob | null;
  comparison: CandidateComparison | null;
  inspection: {
    stepId: string;
    model: ProjectModel;
    visit?: RecipeVisit;
  } | null;
  plan: RecipePlan | null;
  busy: string;
  retry: boolean;
  error: string;
  message: string;
  badPart?: string | undefined;
  badStep?: string | undefined;
  page: "edit" | "results";
}

export class RecipeSession {
  private view: View;
  private closed = false;
  private pollInFlight = false;
  private sequence = 0;
  private stageVersion = 0;
  private plannedAt?: number;
  private pending: {
    request: CommandRequest;
    accept: (result: Receipt["result"]) => Promise<void>;
  } | null = null;
  private readonly listeners = new Set<() => void>();
  constructor(
    private readonly editor: Editor,
    private readonly execute: Execute,
    private readonly editorId: string,
    private readonly original: ProjectState,
  ) {
    this.view = {
      ...template(original, editor.getSnapshot().selectedDrawing),
      version: 0,
      dirty: false,
      library: [],
      batches: [],
      stations: [],
      selected: null,
      comparison: null,
      inspection: null,
      busy: "",
      retry: false,
      error: "",
      message: "",
      plan: null,
      page: "edit",
    };
  }
  getSnapshot = () => this.view;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  dispose() {
    this.closed = true;
    this.listeners.clear();
  }
  private update(patch: Partial<View>) {
    if (this.closed) return;
    this.view = { ...this.view, ...patch };
    for (const listener of this.listeners) listener();
  }
  private current() {
    const state = this.editor.getSnapshot().project;
    if (
      this.closed ||
      state?.model.projectId !== this.original.model.projectId ||
      state.storageGeneration !== this.original.storageGeneration
    )
      throw new RiloomError(
        "REVISION_CONFLICT",
        "工程已切换或恢复，请重新打开工位配方",
      );
    return state;
  }
  private command(
    name: string,
    args: Record<string, unknown>,
    scope: "workspace" | "project",
    fields: Partial<CommandRequest> = {},
  ): CommandRequest {
    const current = this.current();
    return {
      command: "riloom." + name,
      commandVersion: "1.0.0",
      requestId: crypto.randomUUID(),
      arguments: args,
      ...(scope === "project"
        ? {
            projectId: current.model.projectId,
            expectedStorageGeneration: current.storageGeneration,
          }
        : { workspaceId: this.editor.workspaceId }),
      ...fields,
    };
  }
  private async send(request: CommandRequest) {
    this.current();
    let receipt: Receipt;
    try {
      receipt = await this.execute(request);
    } catch (e) {
      if (
        e instanceof RiloomError &&
        e.code !== "EFFECT_UNRESOLVED" &&
        this.pending?.request === request
      )
        this.pending = null;
      throw e;
    }
    this.current();
    if (this.pending?.request === request) this.pending = null;
    if (receipt.error)
      throw new RiloomError(
        receipt.error.code,
        receipt.error.message,
        receipt.error.details,
      );
    return receipt.result;
  }
  private async write(
    request: CommandRequest,
    accept: (result: Receipt["result"]) => Promise<void>,
  ) {
    this.pending = { request, accept };
    await accept(await this.send(request));
  }
  private failure(e: unknown) {
    const details = e instanceof RiloomError ? e.details : {};
    this.update({
      error: this.pending
        ? "操作结果尚未确认，请核对原请求。"
        : e instanceof Error
          ? e.message
          : "工位操作失败",
      badPart: typeof details.partId === "string" ? details.partId : undefined,
      badStep: typeof details.stepId === "string" ? details.stepId : undefined,
    });
  }
  private async run(title: string, work: () => Promise<void>, retry = false) {
    if (this.closed || this.view.busy || (this.pending && !retry)) return;
    this.sequence++;
    this.update({
      busy: title,
      error: "",
      message: "",
      badStep: undefined,
      badPart: undefined,
    });
    try {
      this.current();
      await work();
    } catch (e) {
      this.failure(e);
    } finally {
      this.update({ busy: "", retry: !!this.pending });
    }
  }
  retry() {
    return this.run(
      "核对操作",
      async () => {
        if (this.pending)
          await this.write(this.pending.request, this.pending.accept);
      },
      true,
    );
  }
  private async list<T>(action: "list" | "runs") {
    const items: T[] = [];
    let cursor: string | null = null;
    do {
      const page = await this.send(
        this.command(
          "authoring.recipe." + action,
          { limit: 100, ...(cursor ? { cursor } : {}) },
          action === "list" ? "workspace" : "project",
        ),
      );
      items.push(...(page.items as T[]));
      cursor = page.nextCursor as string | null;
    } while (cursor);
    return items;
  }
  private async library() {
    const library = await this.list<RecipeEntry>("list");
    this.update({
      library: library.sort((a, b) => a.name.localeCompare(b.name, "zh")),
    });
  }
  private async history() {
    const batches = await this.list<RecipeRunSummary>("runs");
    this.update({ batches: batches.sort((a, b) => b.createdAt - a.createdAt) });
  }
  refresh(initial = false) {
    return this.run("读取工位和配方", async () => {
      if (!initial) await this.editor.refreshCurrent();
      const result = await this.send(
        this.command(
          "authoring.recipe.stations",
          { protocolVersion: stationProtocol },
          "workspace",
        ),
      );
      const capabilities = result.capabilities as {
        station: StationId;
        version: string;
      }[];
      this.update({
        stations: capabilities
          .filter(
            (c) =>
              c.version === stationVersion &&
              Object.hasOwn(defaults, c.station),
          )
          .map((c) => c.station),
      });
      await this.library();
      await this.history();
      const active = this.view.batches.find((b) =>
        ["running", "queued", "pausing", "cancelling"].includes(b.status),
      );
      const id =
        this.view.selected?.jobId ??
        active?.jobId ??
        (this.view.page === "results"
          ? this.view.batches[0]?.jobId
          : undefined);
      if (id) await this.readBatch(id);
      if (initial && active) this.update({ page: "results" });
    });
  }
  page(page: View["page"]) {
    this.update({ page });
  }
  fresh() {
    this.update({
      ...template(this.current(), this.editor.getSnapshot().selectedDrawing),
      version: 0,
      dirty: false,
      page: "edit",
      error: "",
      message: "",
      plan: null,
    });
  }
  change(definition: StationRecipe, bindings = this.view.bindings) {
    this.update({
      definition,
      bindings,
      dirty: true,
      error: "",
      message: "",
      plan: null,
      badPart: undefined,
      badStep: undefined,
    });
  }
  bind(bindings: RecipeBinding[]) {
    // A run may override the drawing or the axis without rewriting the library.
    this.update({
      bindings,
      plan: null,
      error: "",
      message: "",
      badPart: undefined,
      badStep: undefined,
    });
  }
  // Keep a foreign slot's original references until that slot has been
  // explicitly rebound. The form, JSON view and library use the same projection.
  structured(): StationRecipe {
    const { definition, bindings } = this.view;
    const projectId = this.current().model.projectId;
    const next = { ...definition };
    const saved: RecipeSourceBinding[] = bindings.filter(
      (b) => !pendingReference(b),
    );
    const original = definition.source;
    for (const link of original?.bindings ?? []) {
      const owner = link.projectId ?? original!.projectId;
      if (
        owner === projectId ||
        saved.some((b) => b.partId === link.partId) ||
        !definition.parts.some((p) => p.id === link.partId)
      )
        continue;
      saved.push({ ...link, projectId: owner });
    }
    if (saved.length) next.source = { projectId, bindings: saved };
    else delete next.source;
    return next;
  }
  editStructured(next: StationRecipe) {
    const links = projectBindings(next, this.current().model.projectId);
    for (const pending of this.view.bindings) {
      if (
        pendingReference(pending) &&
        next.parts.some((p) => p.id === pending.partId) &&
        !links.some((b) => b.partId === pending.partId)
      )
        links.push(pending);
    }
    this.change(next, links);
  }
  private use(saved: SavedRecipe) {
    const { recipe: definition, recordVersion: version } = saved;
    const bindings = projectBindings(
      definition,
      this.current().model.projectId,
    );
    this.update({
      definition,
      version,
      bindings,
      plan: null,
      dirty: false,
      page: "edit",
      error: "",
      message: "",
    });
  }
  load(id: string) {
    return this.run("载入配方", async () => {
      const entry = await this.send(
        this.command("authoring.recipe.get", { recipeId: id }, "workspace"),
      );
      this.use(entry as unknown as SavedRecipe);
    });
  }
  copyFromBatch() {
    const job = this.view.selected;
    if (!job) return;
    const recipe = job.source.saved.recipe;
    this.update({
      definition: {
        ...recipe,
        id: crypto.randomUUID(),
        name: copyName(recipe.name),
      },
      bindings: job.source.bindings,
      version: 0,
      dirty: true,
      page: "edit",
      plan: null,
      error: "",
      message: "已载入本批次的设置，可调整后另存。",
    });
  }
  save(copy = false) {
    return this.run(copy ? "另存副本" : "保存配方", async () => {
      const { definition, bindings, version } = this.view;
      confirmReferences(definition, bindings);
      const recipe = {
        ...this.structured(),
        ...(copy
          ? { id: crypto.randomUUID(), name: copyName(definition.name) }
          : {}),
      };
      if (!recipe.parts.length)
        throw new RiloomError("INVALID_INPUT", "请先添加部件");
      if (!recipe.steps.length)
        throw new RiloomError("INVALID_INPUT", "请至少添加一个制作步骤");
      const { orderSteps } = await import("@riloom/plugin-api");
      orderSteps(recipe);
      await this.write(
        this.command(
          "authoring.recipe.save",
          { recipe, expectedVersion: copy ? 0 : version },
          "workspace",
        ),
        async (result) => {
          this.use(result as unknown as SavedRecipe);
          this.update({ message: "配方已保存 · 版本 " + result.recordVersion });
          await this.library();
        },
      );
    });
  }
  remove() {
    return this.run("移除配方", async () => {
      const { definition, version } = this.view;
      await this.write(
        this.command(
          "authoring.recipe.delete",
          { recipeId: definition.id, expectedVersion: version },
          "workspace",
        ),
        async () => {
          this.fresh();
          this.update({ message: "已从个人配方移除，已有批次仍可查看。" });
          await this.library();
        },
      );
    });
  }

  prepare(run: boolean) {
    return this.run(run ? "提交批次" : "核对执行计划", async () => {
      const { definition, version, bindings, dirty } = this.view;
      if (!version || dirty)
        throw new RiloomError("INVALID_INPUT", "请先保存当前配方");
      confirmReferences(definition, bindings);
      const missing = definition.parts.find(
        (p) => !bindings.some((b) => b.partId === p.id),
      );
      if (missing)
        throw new RiloomError(
          "INVALID_INPUT",
          "请为“" + missing.label + "”选择对应绘画",
          { partId: missing.id },
        );
      const project = this.current();
      if (run && this.view.plan && this.plannedAt !== project.revision) {
        this.update({ plan: null });
        throw new RiloomError(
          "REVISION_CONFLICT",
          "上次核对后工程已更新，请检查当前部件和计划",
        );
      }
      const request = this.command(
        "authoring.recipe." + (run ? "run" : "plan"),
        {
          recipeId: definition.id,
          recipeVersion: version,
          editorId: this.editorId,
          bindings,
        },
        "project",
        {
          expectedRevision: project.revision,
          expectedStateHash: project.stateHash,
        },
      );
      if (!run) {
        const { plan } = await this.send(request);
        this.plannedAt = project.revision;
        this.update({
          plan: plan as RecipePlan,
          message: "执行计划已核对 · 工程修订 " + project.revision,
        });
        return;
      }
      await this.write(request, async ({ job }) => {
        this.update({
          selected: job as RecipeJob,
          comparison: null,
          inspection: null,
          page: "results",
          plan: null,
        });
        await this.history();
      });
    });
  }
  control(action: "pause" | "cancel" | "resume") {
    return this.run(
      action === "cancel"
        ? "取消任务"
        : action === "pause"
          ? "暂停任务"
          : "恢复任务",
      async () => {
        const shown = this.view.selected;
        if (!shown) return;
        // The acceptance receipt predates dispatch. Follow progress within
        // the selected attempt, never a replacement lease started elsewhere.
        const mayAdvance = pendingBatch(shown);
        const lastLease = shown.leaseEpoch + Number(shown.status === "queued");
        for (let pass = 0; pass < 2; pass++) {
          if (mayAdvance) await this.readBatch(shown.jobId);
          const current = this.view.selected;
          if (!current || current.jobId !== shown.jobId) return;
          if (mayAdvance && !pendingBatch(current)) return;
          if (current.leaseEpoch > lastLease)
            throw new RiloomError(
              "REVISION_CONFLICT",
              "批次已由其他入口恢复，请核对当前步骤后再操作",
            );
          try {
            await this.write(
              this.command(
                "job." + action,
                { jobId: current.jobId },
                "project",
                {
                  expectedJobVersion: current.jobVersion,
                },
              ),
              async () => {
                // A replayed receipt describes the earlier action. The worker
                // may have resumed or finished in another client since then.
                this.update({ page: "results" });
                await this.history();
                await this.readBatch(shown.jobId);
              },
            );
            return;
          } catch (error) {
            if (
              !mayAdvance ||
              pass ||
              this.pending ||
              !(error instanceof RiloomError) ||
              error.code !== "REVISION_CONFLICT" ||
              error.details.jobId !== shown.jobId
            )
              throw error;
          }
        }
      },
    );
  }
  private async readBatch(jobId: string, sequence = this.sequence) {
    const receipt = await this.send(
      this.command("job.get", { jobId }, "project"),
    );
    if (sequence !== this.sequence) return;
    const job = receipt.job as RecipeJob;
    if (job.kind !== "recipe")
      throw new RiloomError("INVALID_INPUT", "请选择配方批次");
    const previous = this.view.selected;
    if (previous?.jobId === jobId && previous.jobVersion > job.jobVersion)
      return;
    this.update({
      selected: job,
      comparison: null,
      inspection: null,
      batches: this.view.batches.map((entry) =>
        entry.jobId === jobId
          ? {
              ...entry,
              status: job.status,
              recordVersion: job.jobVersion,
              jobVersion: job.jobVersion,
              completed: job.steps.length,
              ...(job.result ? { result: job.result } : {}),
            }
          : entry,
      ),
    });
    if (job.result && "candidateId" in job.result) {
      const { candidateId, draftId, draftVersion } = job.result;
      const result = await this.send(
        this.command(
          "project.compareCandidate",
          { draftId, candidateId, includeModels: true },
          "project",
          { expectedDraftVersion: draftVersion },
        ),
      );
      if (sequence === this.sequence)
        this.update({ comparison: result.comparison as CandidateComparison });
    } else if (job.status === "succeeded" && job.steps.length) {
      await this.readStage(job.jobId, job.steps.at(-1)!.stepId, sequence);
    }
  }
  private async readStage(
    jobId: string,
    stepId: string,
    sequence: number,
    visit?: RecipeVisit,
  ) {
    const version = this.stageVersion;
    const preview = this.editor.preview;
    const gesture = preview.selectionAndPoseVersion;
    const current = () =>
      !this.closed &&
      sequence === this.sequence &&
      this.view.selected?.jobId === jobId &&
      version === this.stageVersion &&
      gesture === preview.selectionAndPoseVersion;
    let result: Receipt["result"];
    try {
      result = await this.send(
        this.command("authoring.recipe.preview", { jobId, stepId }, "project"),
      );
    } catch (error) {
      if (current()) throw error;
      return;
    }
    if (current()) {
      const model = result.model as ProjectModel;
      if (visit?.check?.firstIssue) {
        this.current();
        this.editor.selectDrawing(visit.drawingId);
        preview.visit(
          model,
          visit.parameterId
            ? { [visit.parameterId]: visit.check.firstIssue.value }
            : {},
        );
      }
      this.update({
        inspection: {
          stepId,
          model,
          ...(visit ? { visit } : {}),
        },
      });
    }
  }
  preview(stepId: string, visit?: RecipeVisit) {
    const job = this.view.selected;
    if (!job || job.status !== "succeeded") return;
    return this.run("读取步骤画面", () =>
      this.readStage(job.jobId, stepId, this.sequence, visit),
    );
  }
  showCandidate() {
    // Returning to a full version supersedes even a still-pending step.
    this.stageVersion++;
    this.update({ inspection: null });
  }
  select(jobId: string) {
    return this.run("读取批次", () => this.readBatch(jobId));
  }
  async poll() {
    const job = this.view.selected;
    if (
      this.closed ||
      this.pending ||
      this.view.busy ||
      this.pollInFlight ||
      !job ||
      !pendingBatch(job)
    )
      return;
    this.pollInFlight = true;
    const sequence = this.sequence;
    try {
      await this.readBatch(job.jobId, sequence);
    } catch (e) {
      if (sequence === this.sequence) this.failure(e);
    } finally {
      this.pollInFlight = false;
    }
  }
  async openDraft() {
    const result = this.view.selected?.result;
    if (!result || !("candidateId" in result)) return false;
    await this.run("打开制作草稿", async () => {
      await this.editor.open(
        this.current().model.projectId,
        result.draftId,
        result.draftVersion,
      );
      if (this.editor.activeDraftId !== result.draftId)
        throw new RiloomError(
          "REVISION_CONFLICT",
          this.editor.getSnapshot().error ?? "草稿已变化，请重新比较",
        );
    });
    return this.editor.activeDraftId === result.draftId && !this.view.error;
  }
}
