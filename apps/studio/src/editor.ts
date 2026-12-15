import {
  applyChanges,
  replayChanges,
  orderedDrawItems,
  canonicalJson,
  requiredFormat,
  validateGeometry,
} from "@riloom/core";
import {
  RiloomError,
  assetImportVersion,
  type GamutRange,
  type Mesh,
  type Controller,
  type GeometryEdit,
  geometryFormat,
  maxDraftChanges,
  type BackupInfo,
  type Asset,
  type DrawItem,
  type LayerGroup,
  type BlobRef,
  type RestorePlan,
  type Candidate,
  type Change,
  type CommandRequest,
  type Draft,
  type Parameter,
  type ProjectModel,
  type ProjectState,
  type Receipt,
  type RegisteredProject,
} from "@riloom/contracts";

import { paintSourceChanges, prepareGeometry } from "@riloom/authoring";
import { evaluatePose } from "@riloom/evaluation";
import {
  attachmentChanges,
  drawingFormat,
  isGeometry,
  rebaseGeometry,
  sameGeometry,
  type GeometryStep,
} from "./geometry-history.js";
import { PaintSession } from "./paint-session.js";
import { OpeningSession } from "./opening-session.js";

export interface EditorState {
  gamutChoice: {
    name: string;
    ranges: (GamutRange & { layer: string; psdLayer?: number })[];
  } | null;
  projects: RegisteredProject[];
  backups: BackupInfo[];
  recovering: boolean;
  backupMessage: string | null;
  recoverableDrafts: {
    draftId: string;
    baseRevision: number;
    changes: number;
  }[];
  project: ProjectState | null;
  formatVersion: ProjectModel["formatVersion"];
  parameters: Parameter[];
  assets: Asset[];
  groups: LayerGroup[];
  drawItems: DrawItem[];
  meshes: Mesh[];
  controllers: Controller[];
  selectedDrawing: string | null;
  selected: string | null;
  generation: number;
  savedGeneration: number;
  saving: boolean;
  applying: boolean;
  loading: boolean;
  rechecking: boolean;
  error: string | null;
}
const parameterFields = [
  "name",
  "unit",
  "min",
  "max",
  "default",
  "value",
] as const;
function rebaseGroup(
  current: LayerGroup,
  before: LayerGroup,
  after: LayerGroup,
): LayerGroup {
  const merged = { ...current };
  const fields = Object.keys({ ...before, ...after }) as (keyof LayerGroup)[];
  for (const key of fields) {
    const original = canonicalJson(before[key] ?? null);
    const edited = canonicalJson(after[key] ?? null);
    if (edited === original) continue;
    const latest = canonicalJson(current[key] ?? null);
    if (edited === latest) continue;
    if (latest !== original)
      throw new RiloomError("REVISION_CONFLICT", "分组的同一字段已被修改", {
        groupId: current.id,
        field: key,
      });
    if (after[key] === undefined) delete merged[key];
    else Object.assign(merged, { [key]: after[key] });
  }
  return merged;
}

export type Execute = (request: CommandRequest) => Promise<Receipt>;
export class Editor {
  private state: EditorState = {
    gamutChoice: null,
    projects: [],
    backups: [],
    recovering: false,
    backupMessage: null,
    recoverableDrafts: [],
    project: null,
    formatVersion: "1.1.0",
    parameters: [],
    assets: [],
    groups: [],
    drawItems: [],
    meshes: [],
    controllers: [],
    selectedDrawing: null,
    selected: null,
    generation: 0,
    savedGeneration: 0,
    saving: false,
    applying: false,
    loading: false,
    rechecking: false,
    error: null,
  };
  private readonly listeners = new Set<() => void>();
  private base: ProjectModel | null = null;
  private viewGeneration = 0;
  private opening = false;
  private rebasing = false;
  private baseRevision = 0;
  private baseHash: ProjectState["stateHash"] | null = null;
  private draftId: string = crypto.randomUUID();
  private draftVersion = 0;
  private readonly editorId: string;
  private draftEditorId: string;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private savePromise: Promise<void> | undefined;
  private pendingSave: CommandRequest | null = null;
  private pendingRestore: CommandRequest | null = null;
  private pendingImport: CommandRequest | null = null;
  private importing = false;
  private pendingApplication: {
    prepare: CommandRequest;
    apply?: CommandRequest;
  } | null = null;
  constructor(
    private readonly execute: Execute,
    readonly workspaceId: string,
    private readonly storage: Pick<
      Storage,
      "getItem" | "setItem" | "removeItem"
    >,
  ) {
    this.editorId = storage.getItem("riloom.editor") ?? crypto.randomUUID();
    this.draftEditorId = this.editorId;
    storage.setItem("riloom.editor", this.editorId);
  }
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  getSnapshot = () => this.state;
  private publish(update: Partial<EditorState>) {
    this.state = { ...this.state, ...update };
    for (const listener of this.listeners) listener();
  }
  private async call(
    command: string,
    args: Record<string, unknown>,
    projectId?: string,
    fields: Partial<CommandRequest> = {},
  ): Promise<Receipt> {
    const receipt = await this.execute({
      requestId: crypto.randomUUID(),
      command,
      commandVersion: "1.0.0",
      ...(projectId ? { projectId } : { workspaceId: this.workspaceId }),
      arguments: args,
      ...(projectId && this.state.project?.model.projectId === projectId
        ? { expectedStorageGeneration: this.state.project.storageGeneration }
        : {}),
      ...fields,
    });
    if (receipt.status === "failed")
      throw new RiloomError(
        receipt.error!.code,
        receipt.error!.message,
        receipt.error!.details,
      );
    return receipt;
  }
  async initialize(): Promise<void> {
    await this.refreshProjects();
    const selected = this.storage.getItem("riloom.project");
    if (
      selected &&
      this.state.projects.some((project) => project.projectId === selected)
    )
      await this.open(selected);
  }
  async refreshProjects(): Promise<void> {
    const projects: RegisteredProject[] = [];
    let cursor: string | null = null;
    do {
      const result = (
        await this.call("riloom.project.list", {
          limit: 100,
          ...(cursor ? { cursor } : {}),
        })
      ).result;
      projects.push(...(result.items as RegisteredProject[]));
      cursor = result.nextCursor as string | null;
    } while (cursor);
    this.publish({ projects });
  }
  async create(name: string, directory: string): Promise<void> {
    if (
      this.opening ||
      this.rebasing ||
      this.state.applying ||
      this.state.rechecking
    )
      return;
    this.publish({ loading: true, error: null });
    try {
      const result = await this.call("riloom.project.create", {
        name,
        directory,
        canvas: { width: 1024, height: 1024 },
      });
      await this.refreshProjects();
      await this.open(result.result.projectId as string);
    } catch (error) {
      this.showError(error);
    } finally {
      this.publish({ loading: false });
    }
  }
  private async editingDrafts(projectId: string) {
    const choices: EditorState["recoverableDrafts"] = [];
    let cursor: string | null = null;
    do {
      const { result } = await this.call(
        "riloom.project.listDrafts",
        {
          limit: 100,
          ...(cursor ? { cursor } : {}),
        },
        projectId,
      );
      for (const draft of result.items as Draft[]) {
        if (draft.draftStatus === "editing" && draft.kind === undefined)
          choices.push({
            draftId: draft.draftId,
            baseRevision: draft.baseRevision,
            changes: draft.changes.length,
          });
      }
      cursor = result.nextCursor as string | null;
    } while (cursor);
    return choices;
  }
  async open(projectId: string, restoreId?: string): Promise<void> {
    if (
      this.opening ||
      this.rebasing ||
      this.importPending ||
      this.state.applying ||
      this.state.rechecking ||
      this.state.recovering
    )
      return;
    this.opening = true;
    try {
      if (
        this.state.project &&
        this.state.generation > this.state.savedGeneration
      ) {
        await this.save();
        if (this.state.generation > this.state.savedGeneration) return;
      }
      this.publish({ loading: true, error: null });
      try {
        const project = (await this.call("riloom.project.open", { projectId }))
          .result.project as ProjectState;
        const choices = await this.editingDrafts(projectId);
        const pointer =
          restoreId ?? this.storage.getItem("riloom.draft." + projectId);
        let draft: Draft | undefined,
          base = project.model;
        if (pointer && choices.some((choice) => choice.draftId === pointer)) {
          const { result } = await this.call(
            "riloom.project.getDraft",
            { draftId: pointer },
            projectId,
          );
          const saved = result.draft as Draft;
          if (saved.draftStatus === "editing" && saved.kind === undefined) {
            draft = saved;
            base = result.base as ProjectModel;
          }
        }
        if (restoreId && !draft)
          throw new RiloomError(
            "REVISION_CONFLICT",
            "所选草稿已变化，请重新打开工程。",
          );
        const viewModel = draft?.changes.length
          ? applyChanges(base, draft.changes).model
          : base;
        const parameters = viewModel.parameters;
        const generation = draft?.editGeneration ?? 0;
        this.viewGeneration++;
        this.base = base;
        this.baseRevision = draft?.baseRevision ?? project.revision;
        this.baseHash = draft?.baseStateHash ?? project.stateHash;
        this.draftId = draft?.draftId ?? crypto.randomUUID();
        this.draftEditorId = draft?.editorId ?? this.editorId;
        this.draftVersion = draft?.draftVersion ?? 0;
        this.pendingSave = null;
        this.storage.setItem("riloom.project", projectId);
        this.storage.setItem("riloom.draft." + projectId, this.draftId);
        this.publish({
          project,
          ...this.resumeGeometry(viewModel, draft?.changes ?? []),
          formatVersion: viewModel.formatVersion,
          parameters: structuredClone(parameters),
          assets: structuredClone(viewModel.assets ?? []),
          groups: structuredClone(viewModel.groups ?? []),
          drawItems: structuredClone(viewModel.drawItems ?? []),
          selectedDrawing: null,
          recoverableDrafts: choices.filter(
            (choice) => choice.draftId !== this.draftId && choice.changes > 0,
          ),
          selected: parameters[0]?.id ?? null,
          generation,
          savedGeneration: generation,
        });
      } catch (error) {
        this.showError(error);
      } finally {
        this.publish({ loading: false });
      }
    } finally {
      this.opening = false;
    }
  }
  select(id: string) {
    this.publish({ selected: id, selectedDrawing: null });
  }
  addParameter() {
    const parameter: Parameter = {
      id: crypto.randomUUID(),
      name: "参数 " + (this.state.parameters.length + 1),
      unit: "",
      min: -1,
      default: 0,
      max: 1,
      value: 0,
    };
    if (this.edited([...this.state.parameters, parameter]))
      this.publish({ selected: parameter.id });
  }
  updateParameter(id: string, update: Partial<Parameter>) {
    this.edited(
      this.state.parameters.map((parameter) =>
        parameter.id === id ? { ...parameter, ...update, id } : parameter,
      ),
    );
  }
  removeParameter(id: string) {
    if (
      this.edited(
        this.state.parameters.filter((parameter) => parameter.id !== id),
      )
    )
      this.publish({ selected: this.state.parameters[0]?.id ?? null });
  }
  private edited(
    parameters: Parameter[],
    assets = this.state.assets,
    drawItems = this.state.drawItems,
    groups = this.state.groups,
  ) {
    if (!this.canEdit()) return false;
    if (this.state.meshes.length || this.state.controllers.length) {
      try {
        const view = this.viewModel();
        const detached = attachmentChanges(view, parameters);
        const model = {
          ...(detached.length ? replayChanges(view, detached).model : view),
          parameters,
          drawItems,
          assets,
          groups,
        };
        validateGeometry(model);
        evaluatePose(model);
        if (detached.length) {
          this.scheduleEdit({
            parameters,
            assets,
            groups,
            drawItems,
            meshes: model.meshes!,
            controllers: model.controllers!,
          });
          return true;
        }
      } catch (error) {
        this.showError(error);
        return false;
      }
    }
    this.scheduleEdit({ parameters, assets, groups, drawItems });
    return true;
  }
  private canEdit() {
    return (
      !!this.state.project &&
      !this.importPending &&
      !this.rebasing &&
      !this.state.loading &&
      !this.state.recovering &&
      !this.state.applying &&
      !this.state.rechecking
    );
  }
  private scheduleEdit(patch: Partial<EditorState>) {
    this.publish({
      ...patch,
      generation: this.state.generation + 1,
      error: null,
    });
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.save(), 650);
  }
  changes(): Change[] {
    if (!this.base) return [];
    const anchor = this.geometry?.model ?? this.base;
    return [
      ...(this.geometry?.changes ?? []),
      ...this.fieldChanges(anchor, this.state.formatVersion),
    ];
  }
  private fieldChanges(
    base: ProjectModel,
    format: ProjectModel["formatVersion"],
  ): Change[] {
    const result: Change[] = attachmentChanges(base, this.state.parameters),
      current = new Map(
        this.state.parameters.map((parameter) => [parameter.id, parameter]),
      );
    const positions = new Map(
      base.parameters.map((parameter, index) => [parameter.id, index]),
    );
    const retained = new Set<string>();
    let lastPosition = -1;
    for (const parameter of this.state.parameters) {
      const index = positions.get(parameter.id);
      if (index !== undefined && index > lastPosition) {
        retained.add(parameter.id);
        lastPosition = index;
      }
    }
    for (const before of base.parameters) {
      const after = current.get(before.id);
      if (!after || !retained.has(before.id))
        result.push({ type: "removeParameter", before });
      else if (
        parameterFields.some((key) => !Object.is(before[key], after[key]))
      )
        result.push({ type: "updateParameter", before, after });
    }
    let length = retained.size;
    for (const [index, after] of this.state.parameters.entries()) {
      if (retained.has(after.id)) continue;
      result.push({
        type: "addParameter",
        after,
        ...(index < length ? { index } : {}),
      });
      length++;
    }
    const beforeAssets = base.assets ?? [],
      beforeDrawings = base.drawItems ?? [];
    const oldGroups = new Map(base.groups?.map((group) => [group.id, group]));
    for (const after of this.state.groups) {
      const before = oldGroups.get(after.id);
      oldGroups.delete(after.id);
      if (!before) result.push({ type: "addGroup", after });
      else if (canonicalJson(before) !== canonicalJson(after))
        result.push({ type: "updateGroup", before, after });
    }
    for (const asset of this.state.assets)
      if (!beforeAssets.some((item) => item.id === asset.id))
        result.push({ type: "addAsset", after: asset });
    for (const before of beforeDrawings) {
      const after = this.state.drawItems.find((item) => item.id === before.id);
      if (!after) result.push({ type: "removeDrawItem", before });
      else if (JSON.stringify(before) !== JSON.stringify(after))
        result.push({ type: "updateDrawItem", before, after });
    }
    for (const after of this.state.drawItems)
      if (!beforeDrawings.some((item) => item.id === after.id))
        result.push({ type: "addDrawItem", after });
    for (const before of beforeAssets)
      if (!this.state.assets.some((asset) => asset.id === before.id))
        result.push({ type: "removeAsset", before });
    for (const before of oldGroups.values())
      result.push({ type: "removeGroup", before });
    const before = base.formatVersion,
      after = format;
    if (before < after) result.unshift({ type: "setFormat", before, after });
    if (before > after) result.push({ type: "setFormat", before, after });
    return result;
  }

  private geometry: GeometryStep | null = null;
  private earlier: (Change[] | null)[] = [];
  private later: (Change[] | null)[] = [];
  get canUndoGeometry() {
    return this.earlier.length > 0;
  }
  get canRedoGeometry() {
    return this.later.length > 0;
  }
  private resumeGeometry(model: ProjectModel, changes: Change[]) {
    this.geometry = changes.some(isGeometry) ? { model, changes } : null;
    this.earlier = [];
    // Parameter deletion may project stored poses before the first actual
    // gesture. Replaying field changes already restores that projection.
    const cleanup =
      this.base && changes.some((c) => c.type === "removeParameter")
        ? attachmentChanges(this.base, model.parameters)
        : [];
    let previousEnd = -1,
      projected = 0;
    for (const [i, c] of changes.entries()) {
      if (!isGeometry(c)) continue;
      if (
        previousEnd < 0 &&
        !c.gestureStart &&
        projected < cleanup.length &&
        canonicalJson(c) === canonicalJson(cleanup[projected])
      ) {
        projected++;
        continue;
      }
      if (previousEnd < 0) this.earlier.push(null);
      else if (c.gestureStart)
        this.earlier.push(changes.slice(0, previousEnd + 1));
      previousEnd = i;
    }
    this.later = [];
    return { meshes: model.meshes ?? [], controllers: model.controllers ?? [] };
  }
  get hasNewRevision() {
    return this.state.project?.revision !== this.baseRevision;
  }
  get originalModel() {
    return this.base;
  }
  viewModel(): ProjectModel {
    if (!this.base) throw new RiloomError("NOT_FOUND", "请打开工程");
    const {
      parameters,
      assets,
      drawItems,
      groups,
      meshes,
      controllers,
      formatVersion,
    } = this.state;
    const { projectId, name, canvas } = this.base;
    return {
      projectId,
      name,
      canvas,
      parameters,
      formatVersion,
      ...(formatVersion >= "1.1.0" ? { assets, drawItems } : {}),
      ...(formatVersion >= "1.2.0" ? { groups } : {}),
      ...(formatVersion >= geometryFormat ? { meshes, controllers } : {}),
    };
  }
  geometryDetails: unknown;
  editGeometry(edits: GeometryEdit | GeometryEdit[]) {
    this.geometryDetails = undefined;
    if (!this.base) return false;
    try {
      const { model, changes } = prepareGeometry(
        this.viewModel(),
        Array.isArray(edits) ? edits : [edits],
      );
      const step = sameGeometry(model, this.base)
        ? null
        : { model, changes: [...this.changes(), ...changes] };
      return this.useGeometry(step, this.earlier);
    } catch (error) {
      if (error instanceof RiloomError) this.geometryDetails = error.details;
      this.showError(error);
      return false;
    }
  }
  navigateGeometry(direction: "undo" | "redo") {
    const stack = direction === "undo" ? this.earlier : this.later;
    if (!stack.length || !this.base) return;
    try {
      const changes = stack.at(-1);
      const step = changes
        ? { changes, model: replayChanges(this.base, changes).model }
        : null;
      this.useGeometry(
        step,
        direction === "undo" ? this.later : this.earlier,
        stack,
      );
    } catch (error) {
      this.showError(error);
    }
  }
  private useGeometry(
    step: GeometryStep | null,
    undo: (Change[] | null)[],
    from?: (Change[] | null)[],
  ) {
    if (!this.base || !this.canEdit()) return false;
    const anchor = step?.model ?? this.base;
    const formatVersion = drawingFormat(
      anchor,
      this.fieldChanges(anchor, anchor.formatVersion),
    );
    const changes = [
      ...(step?.changes ?? []),
      ...this.fieldChanges(anchor, formatVersion),
    ];
    if (changes.length > maxDraftChanges)
      throw new RiloomError(
        "RESOURCE_LIMIT",
        "草稿修改已达上限，请先应用或撤回部分操作",
      );
    const model = changes.length
      ? applyChanges(this.base, changes).model
      : this.base;
    evaluatePose(model);
    if (from) from.pop();
    else this.later = [];
    undo.push(this.geometry?.changes ?? null);
    this.geometry = step;
    this.scheduleEdit({
      formatVersion,
      meshes: model.meshes ?? [],
      controllers: model.controllers ?? [],
    });
    return true;
  }
  selectDrawing(id: string) {
    this.publish({ selectedDrawing: id, selected: null });
  }
  updateDrawing(id: string, fields: Partial<DrawItem>) {
    this.edited(
      this.state.parameters,
      this.state.assets,
      this.state.drawItems.map((item) =>
        item.id === id
          ? {
              ...item,
              ...fields,
              id,
              assetId: item.assetId,
              orderToken: item.orderToken,
            }
          : item,
      ),
    );
  }
  setMaskEnabled(id: string, enabled: boolean) {
    const owner =
      this.state.drawItems.find((d) => d.id === id) ??
      this.state.groups.find((g) => g.id === id);
    if (!owner?.mask || owner.mask.disabled === !enabled) return;
    const mask = { ...owner.mask, disabled: !enabled };
    if ("assetId" in owner) this.updateDrawing(id, { mask });
    else
      this.edited(
        this.state.parameters,
        this.state.assets,
        this.state.drawItems,
        this.state.groups.map((group) =>
          group.id === id ? { ...group, mask } : group,
        ),
      );
  }
  removeDrawing(id: string) {
    const mesh = this.state.meshes.find((m) => m.drawItemId === id);
    if (mesh) {
      this.showError(
        new RiloomError("INVALID_INPUT", "请先移除绘画关联的网格 " + mesh.id),
      );
      return;
    }
    if (
      this.edited(
        this.state.parameters,
        this.state.assets,
        this.state.drawItems.filter((item) => item.id !== id),
      )
    )
      this.publish({ selectedDrawing: null });
  }
  moveDrawing(id: string, direction: -1 | 1) {
    const selected = this.state.drawItems.find((drawing) => drawing.id === id);
    if (!selected) return;
    const siblings = orderedDrawItems<DrawItem | LayerGroup>(
      [...this.state.drawItems, ...this.state.groups].filter(
        (node) => node.parentId === selected.parentId,
      ),
    );
    const index = siblings.findIndex((node) => node.id === id),
      target = index + direction;
    if (target < 0 || target >= siblings.length) return;
    siblings.splice(index, 1);
    siblings.splice(target, 0, selected);
    const order = new Map(siblings.map((node, i) => [node.id, i]));
    const reordered = <T extends DrawItem | LayerGroup>(node: T): T => ({
      ...node,
      drawOrder: order.get(node.id) ?? node.drawOrder,
    });
    this.edited(
      this.state.parameters,
      this.state.assets,
      this.state.drawItems.map(reordered),
      this.state.groups.map(reordered),
    );
  }
  get importPending() {
    return this.importing || this.pendingImport !== null;
  }
  importPng(
    name: string,
    source: string | (() => Promise<string>),
  ): Promise<void> {
    return this.importArtwork(name, source, "png");
  }
  async importArtwork(
    name: string,
    source: string | (() => Promise<string>),
    format: "psd" | "png",
  ): Promise<void> {
    if (
      !this.state.project ||
      this.opening ||
      this.rebasing ||
      this.state.loading ||
      this.state.applying ||
      this.state.rechecking ||
      this.state.recovering ||
      this.importPending
    )
      return;
    this.importing = true;
    this.publish({ loading: true, error: null });
    try {
      await this.save();
      if (this.state.generation !== this.state.savedGeneration) return;
      const encoded = typeof source === "string" ? source : await source();
      this.pendingImport ??= {
        requestId: crypto.randomUUID(),
        command:
          format === "psd" ? "riloom.asset.importPsd" : "riloom.asset.import",
        commandVersion: assetImportVersion,
        projectId: this.state.project.model.projectId,
        expectedDraftVersion: this.draftVersion,
        expectedStorageGeneration: this.state.project.storageGeneration,
        arguments: {
          name,
          [format === "psd" ? "psdBase64" : "pngBase64"]: encoded,
          draftId: this.draftId,
          editorId: this.draftEditorId,
          baseRevision: this.baseRevision,
          baseStateHash: this.baseHash,
        },
      };
      await this.retryImport();
    } catch (error) {
      this.showError(error);
    } finally {
      this.importing = false;
      this.publish({ loading: false });
    }
  }
  async resolveGamut(choice: "clip-srgb" | "cancel"): Promise<void> {
    if (!this.pendingImport || !this.state.gamutChoice || this.state.loading)
      return;
    if (choice === "cancel") {
      this.pendingImport = null;
      this.publish({ gamutChoice: null });
      await this.refreshCurrent();
      return;
    }
    this.pendingImport = {
      ...this.pendingImport,
      requestId: crypto.randomUUID(),
      arguments: { ...this.pendingImport.arguments, gamutPolicy: choice },
    };
    this.publish({ gamutChoice: null });
    await this.retryImport();
  }
  async retryImport(): Promise<void> {
    if (!this.pendingImport || !this.base || this.state.gamutChoice) return;
    this.publish({ loading: true, error: null });
    try {
      const result = await this.execute(this.pendingImport);
      const details = result.error?.details;
      if (
        result.status === "failed" &&
        details?.feature === "out-of-gamut" &&
        Array.isArray(details.ranges) &&
        details.ranges.length
      ) {
        this.publish({
          gamutChoice: {
            name: this.pendingImport.arguments.name as string,
            ranges: details.ranges as NonNullable<
              EditorState["gamutChoice"]
            >["ranges"],
          },
        });
        return;
      }
      if (result.status === "failed")
        throw new RiloomError(
          result.error!.code,
          result.error!.message,
          result.error!.details,
        );
      const draft = result.result.draft as Draft;
      const model = applyChanges(this.base, draft.changes).model;
      this.draftVersion = draft.draftVersion;
      this.pendingImport = null;
      this.publish({
        formatVersion: model.formatVersion,
        meshes: model.meshes ?? [],
        controllers: model.controllers ?? [],
        parameters: model.parameters,
        assets: model.assets ?? [],
        groups: model.groups ?? [],
        drawItems: model.drawItems ?? [],
        selected: null,
        selectedDrawing: (result.result.drawing as DrawItem | null)?.id ?? null,
        generation: draft.editGeneration,
        savedGeneration: draft.editGeneration,
      });
    } catch (error) {
      if (error instanceof RiloomError && error.code !== "EFFECT_UNRESOLVED")
        this.pendingImport = null;
      this.showError(error);
    } finally {
      this.publish({ loading: false });
    }
  }
  openingSession() {
    if (!this.state.project) throw new RiloomError("NOT_FOUND", "请打开工程");
    return new OpeningSession(
      this,
      this.execute,
      this.editorId,
      this.storage,
      this.state.project,
    );
  }
  paintSession() {
    if (!this.state.project) throw new RiloomError("NOT_FOUND", "请打开工程");
    return new PaintSession(
      this,
      this.execute,
      this.editorId,
      this.storage,
      this.state.project,
    );
  }
  pendingPaintSource(id: string) {
    if (!this.base || !this.changes().length) return false;
    if (!this.base.drawItems?.some((d) => d.id === id))
      return this.state.drawItems.some((d) => d.id === id);
    const local = this.viewModel();
    return paintSourceChanges(this.base, local, id).length > 0;
  }
  acceptPainting(project: ProjectState, id: string, label = "补画") {
    const current = this.state.project;
    if (
      !current ||
      current.model.projectId !== project.model.projectId ||
      current.storageGeneration !== project.storageGeneration ||
      current.revision > project.revision
    )
      return;
    if (
      this.changes().length ||
      this.state.saving ||
      this.state.generation !== this.state.savedGeneration
    )
      this.publish({
        project,
        error: label + "已应用。原编辑草稿已保留，可基于当前工程重新准备。",
      });
    else {
      this.acceptProject(project);
      this.selectDrawing(id);
    }
  }
  async readPixels(reference: BlobRef, projectId: string): Promise<Uint8Array> {
    const output = new Uint8Array(reference.bytes);
    let offset = 0;
    while (offset < reference.bytes) {
      const result = (
        await this.call(
          "riloom.asset.read",
          { blob: reference, offset },
          projectId,
        )
      ).result;
      const chunk = atob(result.data as string);
      if (
        !chunk.length ||
        offset + chunk.length > output.length ||
        result.offset !== offset ||
        result.bytes !== reference.bytes ||
        result.nextOffset !== offset + chunk.length
      )
        throw new Error("素材响应长度无效");
      for (let at = 0; at < chunk.length; at++)
        output[offset + at] = chunk.charCodeAt(at);
      offset += chunk.length;
    }
    return output;
  }
  async save(): Promise<void> {
    if (this.pendingImport) return;
    clearTimeout(this.timer);
    if (this.savePromise) return this.savePromise;
    const run = async () => {
      if (!this.state.project || !this.baseHash) return;
      this.publish({ saving: true });
      try {
        while (this.state.generation > this.state.savedGeneration) {
          const generation = this.state.generation;
          this.pendingSave ??= {
            requestId: crypto.randomUUID(),
            command: "riloom.project.saveDraft",
            commandVersion: "1.0.0",
            projectId: this.state.project!.model.projectId,
            expectedDraftVersion: this.draftVersion,
            expectedStorageGeneration: this.state.project!.storageGeneration,
            arguments: {
              draftId: this.draftId,
              editorId: this.draftEditorId,
              baseRevision: this.baseRevision,
              baseStateHash: this.baseHash,
              editGeneration: generation,
              changes: this.changes(),
            },
          };
          const response = await this.execute(this.pendingSave);
          if (response.status === "failed") {
            this.pendingSave = null;
            throw new RiloomError(
              response.error!.code,
              response.error!.message,
              response.error!.details,
            );
          }
          const draft = response.result.draft as Draft;
          if (this.draftVersion === 0)
            this.storage.setItem(
              "riloom.draft." + draft.projectId,
              draft.draftId,
            );
          this.draftVersion = draft.draftVersion;
          this.pendingSave = null;
          this.publish({ savedGeneration: draft.editGeneration, error: null });
        }
      } catch (error) {
        if (error instanceof RiloomError && error.code !== "EFFECT_UNRESOLVED")
          this.pendingSave = null;
        this.showError(error);
      } finally {
        this.publish({ saving: false });
      }
    };
    this.savePromise = run();
    try {
      await this.savePromise;
    } finally {
      this.savePromise = undefined;
    }
  }
  async apply(): Promise<void> {
    if (
      !this.state.project ||
      this.importPending ||
      this.rebasing ||
      this.opening ||
      (!this.changes().length && !this.pendingApplication) ||
      this.state.applying
    )
      return;
    this.publish({ applying: true, error: null });
    try {
      if (!this.pendingApplication) {
        await this.save();
        if (this.state.generation !== this.state.savedGeneration) return;
        this.pendingApplication = {
          prepare: {
            requestId: crypto.randomUUID(),
            command: "riloom.project.prepareDraft",
            commandVersion: "1.0.0",
            projectId: this.state.project.model.projectId,
            expectedDraftVersion: this.draftVersion,
            expectedStorageGeneration: this.state.project!.storageGeneration,
            arguments: { draftId: this.draftId },
          },
        };
      }
      this.publish({ rechecking: true });
      if (!this.pendingApplication.apply) {
        const prepared = await this.execute(this.pendingApplication.prepare);
        if (prepared.status === "failed")
          throw new RiloomError(
            prepared.error!.code,
            prepared.error!.message,
            prepared.error!.details,
          );
        const candidate = prepared.result.candidate as Candidate;
        this.pendingApplication.apply = {
          requestId: crypto.randomUUID(),
          command: "riloom.project.apply",
          commandVersion: "1.0.0",
          projectId: this.state.project.model.projectId,
          expectedDraftVersion: this.draftVersion,
          expectedStorageGeneration: this.state.project!.storageGeneration,
          expectedRevision: this.state.project.revision,
          expectedStateHash: this.state.project.stateHash,
          arguments: {
            candidateId: candidate.candidateId,
            draftId: this.draftId,
          },
        };
      }
      const result = await this.execute(this.pendingApplication.apply);
      if (result.status === "failed")
        throw new RiloomError(
          result.error!.code,
          result.error!.message,
          result.error!.details,
        );
      this.pendingApplication = null;
      this.publish({ rechecking: false });
      this.acceptProject(result.result.project as ProjectState);
    } catch (error) {
      if (error instanceof RiloomError && error.code !== "EFFECT_UNRESOLVED") {
        this.pendingApplication = null;
        this.publish({ rechecking: false });
      }
      this.showError(error);
    } finally {
      this.publish({ applying: false });
    }
  }
  private acceptProject(project: ProjectState, rememberDraft = true) {
    this.viewGeneration++;
    this.base = project.model;
    this.baseRevision = project.revision;
    this.baseHash = project.stateHash;
    this.draftId = crypto.randomUUID();
    this.draftEditorId = this.editorId;
    this.draftVersion = 0;
    this.pendingSave = null;
    if (rememberDraft)
      this.storage.setItem(
        "riloom.draft." + project.model.projectId,
        this.draftId,
      );
    this.publish({
      project,
      ...this.resumeGeometry(project.model, []),
      formatVersion: project.model.formatVersion,
      parameters: structuredClone(project.model.parameters),
      assets: structuredClone(project.model.assets ?? []),
      groups: structuredClone(project.model.groups ?? []),
      drawItems: structuredClone(project.model.drawItems ?? []),
      selectedDrawing: null,
      generation: 0,
      savedGeneration: 0,
      error: null,
    });
  }
  async refreshCurrent(): Promise<void> {
    if (
      !this.state.project ||
      this.importPending ||
      this.rebasing ||
      this.state.applying ||
      this.state.loading
    )
      return;
    const view = this.viewGeneration,
      projectId = this.state.project.model.projectId;
    try {
      const project = (await this.call("riloom.project.get", {}, projectId))
        .result.project as ProjectState;
      if (
        view !== this.viewGeneration ||
        this.importPending ||
        this.rebasing ||
        this.state.applying ||
        this.state.loading ||
        project.revision < this.state.project!.revision
      )
        return;
      if (project.storageGeneration !== this.state.project.storageGeneration) {
        this.publish({
          error: "工程已恢复到另一份存储。本次编辑已保留，请重新准备。",
        });
        return;
      }
      if (
        project.revision === this.state.project.revision &&
        project.revision === this.baseRevision
      )
        return;
      if (
        !this.changes().length &&
        !this.state.saving &&
        !this.state.rechecking &&
        this.state.generation === this.state.savedGeneration
      )
        this.acceptProject(project);
      else
        this.publish({
          project,
          error:
            "工程已由其他入口修改。本次草稿已保留，可基于当前工程重新准备。",
        });
    } catch (error) {
      this.showError(error);
    }
  }
  async rebase(): Promise<void> {
    if (
      !this.state.project ||
      !this.base ||
      this.opening ||
      this.rebasing ||
      this.importPending ||
      this.state.applying ||
      this.state.rechecking ||
      this.state.loading
    )
      return;
    this.rebasing = true;
    this.publish({ loading: true, error: null });
    try {
      if (this.savePromise) await this.savePromise;
      if (this.pendingSave) {
        await this.save();
        if (this.pendingSave) return;
      }
      const changes = this.changes();
      const project = (
        await this.call("riloom.project.open", {
          projectId: this.state.project.model.projectId,
        })
      ).result.project as ProjectState;
      if (changes.some(isGeometry)) {
        const step = rebaseGeometry(this.base, project.model, changes);
        const { model } = step;
        this.acceptProject(project, false);
        this.publish({
          ...this.resumeGeometry(model, step.changes),
          formatVersion: model.formatVersion,
          parameters: model.parameters,
          assets: model.assets ?? [],
          groups: model.groups ?? [],
          drawItems: model.drawItems ?? [],
          generation: 1,
        });
        await this.save();
        return;
      }
      const parameters = structuredClone(project.model.parameters);
      for (const change of changes) {
        if (change.type === "addParameter") {
          const index = change.index ?? parameters.length;
          if (
            parameters.some((p) => p.id === change.after.id) ||
            index > parameters.length
          )
            throw new RiloomError(
              "REVISION_CONFLICT",
              "新增参数与当前工程冲突",
            );
          parameters.splice(index, 0, change.after);
        } else if (change.type === "removeParameter") {
          const index = parameters.findIndex((p) => p.id === change.before.id);
          if (index >= 0) parameters.splice(index, 1);
        } else if (change.type === "updateParameter") {
          const current = parameters.find((p) => p.id === change.before.id);
          if (!current)
            throw new RiloomError(
              "REVISION_CONFLICT",
              "本次编辑的参数已经删除",
            );
          for (const key of parameterFields) {
            if (change.before[key] !== change.after[key])
              Object.assign(current, { [key]: change.after[key] });
          }
        }
      }
      const latest = { ...project.model, parameters };
      const pending: Change[] = [];
      let targetFormat = latest.formatVersion;
      for (const change of changes) {
        if (
          isGeometry(change) ||
          change.type === "addParameter" ||
          change.type === "removeParameter" ||
          change.type === "updateParameter"
        )
          continue;
        if (change.type === "setFormat") {
          if (change.after < change.before) {
            if (latest.formatVersion !== change.after) pending.push(change);
          } else if (targetFormat < change.after) targetFormat = change.after;
          continue;
        }
        if (
          change.type === "removeGroup" ||
          change.type === "removeAsset" ||
          change.type === "removeDrawItem"
        ) {
          const items =
            change.type === "removeGroup"
              ? latest.groups
              : change.type === "removeAsset"
                ? latest.assets
                : latest.drawItems;
          if (items?.some((item) => item.id === change.before.id))
            pending.push(change);
          continue;
        }
        if (
          change.type === "addGroup" ||
          change.type === "addAsset" ||
          change.type === "addDrawItem"
        ) {
          const items =
            change.type === "addGroup"
              ? latest.groups
              : change.type === "addAsset"
                ? latest.assets
                : latest.drawItems;
          const current = items?.find((item) => item.id === change.after.id);
          if (!current) pending.push(change);
          else if (canonicalJson(current) !== canonicalJson(change.after))
            throw new RiloomError(
              "REVISION_CONFLICT",
              "导入对象与当前工程冲突",
              {
                id: current.id,
                name: change.after.name,
              },
            );
          continue;
        }
        if (change.type === "updateGroup") {
          const current = latest.groups?.find(
            (group) => group.id === change.before.id,
          );
          if (!current)
            throw new RiloomError(
              "REVISION_CONFLICT",
              "本次编辑的分组已经删除",
            );
          const after = rebaseGroup(current, change.before, change.after);
          if (canonicalJson(current) !== canonicalJson(after))
            pending.push({ ...change, before: current, after });
          continue;
        }
        const current = latest.drawItems?.find(
          (item) => item.id === change.before.id,
        );
        if (!current)
          throw new RiloomError("REVISION_CONFLICT", "本次编辑的绘画已经删除");
        const after = { ...current };
        for (const key of [
          "name",
          "assetId",
          "x",
          "y",
          "visible",
          "opacity",
          "drawOrder",
          "orderToken",
        ] as const)
          if (change.before[key] !== change.after[key])
            Object.assign(after, { [key]: change.after[key] });
        const beforeMask = canonicalJson(change.before.mask ?? null);
        const afterMask = canonicalJson(change.after.mask ?? null);
        if (beforeMask !== afterMask) {
          const currentMask = canonicalJson(current.mask ?? null);
          if (currentMask !== beforeMask && currentMask !== afterMask)
            throw new RiloomError(
              "REVISION_CONFLICT",
              "绘画遮罩已被其他入口修改",
            );
          if (change.after.mask) after.mask = change.after.mask;
          else delete after.mask;
        }
        if (change.before.parentId !== change.after.parentId) {
          if (change.after.parentId === undefined) delete after.parentId;
          else after.parentId = change.after.parentId;
        }
        if (canonicalJson(current) !== canonicalJson(after))
          pending.push({ ...change, before: current, after });
      }
      // A saved draft may refer to groups or assets that it adds later in the same batch.
      for (const change of pending) {
        const needed = requiredFormat(change);
        if (targetFormat < needed) targetFormat = needed;
      }
      if (targetFormat > latest.formatVersion)
        pending.unshift({
          type: "setFormat",
          before: latest.formatVersion,
          after: targetFormat,
        });
      const rebased = pending.length
        ? applyChanges(latest, pending).model
        : latest;
      validateGeometry(rebased);
      // Until the replacement has a successful receipt, reopening must still
      // recover the previous saved draft, including after an interrupted save.
      this.acceptProject(project, false);
      this.publish({
        formatVersion: rebased.formatVersion,
        parameters: rebased.parameters,
        assets: rebased.assets ?? [],
        groups: rebased.groups ?? [],
        drawItems: rebased.drawItems ?? [],
        generation: this.state.generation + 1,
      });
      await this.save();
    } catch (error) {
      this.showError(error);
    } finally {
      this.rebasing = false;
      this.publish({ loading: false });
    }
  }
  async navigate(direction: "undo" | "redo"): Promise<void> {
    if (
      !this.state.project ||
      this.changes().length ||
      this.state.applying ||
      this.state.rechecking ||
      this.state.loading
    )
      return;
    this.publish({ applying: true, error: null });
    try {
      await this.save();
      if (
        this.state.generation !== this.state.savedGeneration ||
        this.changes().length
      )
        return;
      const project = this.state.project,
        group =
          direction === "undo" ? project.undoGroupId : project.redoGroupId;
      if (!group) return;
      const result = await this.call(
        "riloom.project." + direction,
        { undoGroupId: group },
        project.model.projectId,
        {
          expectedRevision: project.revision,
          expectedStateHash: project.stateHash,
          expectedHistoryVersion: project.historyVersion,
        },
      );
      this.acceptProject(result.result.project as ProjectState);
    } catch (error) {
      this.showError(error);
    } finally {
      this.publish({ applying: false });
    }
  }
  async refreshBackups(): Promise<void> {
    const backups: BackupInfo[] = [];
    let cursor: string | null = null;
    do {
      const receipt = await this.call("riloom.project.listBackups", {
        limit: 100,
        ...(cursor ? { cursor } : {}),
      });
      backups.push(...(receipt.result.items as BackupInfo[]));
      cursor = receipt.result.nextCursor as string | null;
    } while (cursor);
    this.publish({ backups });
  }
  async backup(): Promise<void> {
    if (
      !this.state.project ||
      this.state.loading ||
      this.state.applying ||
      this.state.rechecking ||
      this.state.recovering
    )
      return;
    await this.save();
    if (this.state.generation !== this.state.savedGeneration) return;
    this.publish({ loading: true, error: null, backupMessage: null });
    try {
      const project = this.state.project;
      await this.call("riloom.project.backup", {
        projectId: project.model.projectId,
        expectedRevision: project.revision,
        expectedStateHash: project.stateHash,
        expectedStorageGeneration: project.storageGeneration,
      });
      await this.refreshBackups();
      this.publish({ backupMessage: "工程备份已保存" });
    } catch (error) {
      this.showError(error);
    } finally {
      this.publish({ loading: false });
    }
  }
  async importBackup(directory: string): Promise<void> {
    if (this.state.loading || this.state.recovering) return;
    this.publish({ loading: true, error: null, backupMessage: null });
    try {
      await this.call("riloom.project.importBackup", { directory });
      await this.refreshBackups();
      this.publish({ backupMessage: "备份已导入，可选择恢复" });
    } catch (error) {
      this.showError(error);
    } finally {
      this.publish({ loading: false });
    }
  }
  async restoreBackup(backupId: string, directory: string): Promise<void> {
    if (this.state.loading || this.state.applying || this.state.rechecking)
      return;
    if (!this.pendingRestore) {
      await this.save();
      if (this.state.generation !== this.state.savedGeneration) return;
    }
    this.publish({
      loading: true,
      recovering: true,
      error: null,
      backupMessage: null,
    });
    try {
      if (!this.pendingRestore) {
        const plan = (
          await this.call("riloom.project.prepareRestore", { backupId })
        ).result.plan as RestorePlan;
        this.pendingRestore = {
          requestId: crypto.randomUUID(),
          command: "riloom.project.restore",
          commandVersion: "1.0.0",
          workspaceId: this.workspaceId,
          arguments: {
            backupId,
            directory,
            ...(plan.expectedProject
              ? { expectedProject: plan.expectedProject }
              : {}),
          },
        };
      }
      const receipt = await this.execute(this.pendingRestore);
      if (receipt.status === "failed")
        throw new RiloomError(
          receipt.error!.code,
          receipt.error!.message,
          receipt.error!.details,
        );
      const projectId = (receipt.result.project as ProjectState).model
        .projectId;
      this.pendingRestore = null;
      this.publish({ recovering: false });
      await this.refreshProjects();
      await this.open(projectId);
      if (!this.state.error)
        this.publish({ backupMessage: "工程已恢复到新目录" });
    } catch (error) {
      if (error instanceof RiloomError && error.code !== "EFFECT_UNRESOLVED") {
        this.pendingRestore = null;
        this.publish({ recovering: false });
      }
      this.showError(error);
    } finally {
      this.publish({ loading: false });
    }
  }
  showError(error: unknown) {
    this.publish({
      error:
        error instanceof RiloomError
          ? error.message +
            (typeof error.details?.objectId === "string"
              ? " · " + error.details.objectId
              : "")
          : "连接中断，草稿输入已保留，请重试保存。",
    });
  }
  dispose() {
    clearTimeout(this.timer);
    this.listeners.clear();
  }
}
