import {
  applyChanges,
  controllerChain,
  replayChanges,
  orderedDrawItems,
  validateGeometry,
} from "@riloom/core";
import {
  RiloomError,
  assetImportVersion,
  psdImportVersion,
  type GamutRange,
  type PsdMode,
  type PsdInspection,
  type Mesh,
  type Controller,
  type GeometryEdit,
  geometryFormat,
  maxDraftChanges,
  type BackupInfo,
  type Asset,
  type DrawItem,
  type LayerGroup,
  type LayerEdit,
  type BlobRef,
  type RestorePlan,
  type Candidate,
  type CandidateSummary,
  type Change,
  type CommandRequest,
  type Draft,
  type Parameter,
  type ProjectModel,
  type ProjectState,
  type Receipt,
  type RegisteredProject,
} from "@riloom/contracts";

import { evaluatePose } from "@riloom/evaluation";
import { geometryHistory, sameGeometry } from "./geometry-history.js";
import {
  compareChanges,
  objectChanges,
  paintSourceChanges,
  prepareGeometry,
  prepareLayers,
  maskUsers,
  clippingMembers,
  attachmentChanges,
  drawingFormat,
  isGeometry,
  type GeometryStep,
} from "@riloom/authoring";
import { CandidateSession } from "./candidate-session.js";
import { RecipeSession } from "./recipe-session.js";
import { PaintSession } from "./paint-session.js";
import { OpeningSession } from "./opening-session.js";
import { PreviewSession, type Target } from "./preview-session.js";

export interface EditorState {
  psdReview: PsdInspection | null;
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
export type Execute = (request: CommandRequest) => Promise<Receipt>;
type LayerState = Pick<EditorState, "groups" | "drawItems" | "formatVersion">;
export class Editor {
  private state: EditorState = {
    psdReview: null,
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
  readonly preview: PreviewSession;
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
    this.preview = new PreviewSession(storage, workspaceId);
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
    const choices: (EditorState["recoverableDrafts"][number] &
      Pick<CandidateSummary, "draftStatus" | "currentDraftVersion">)[] = [];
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
            draftStatus: draft.draftStatus,
            currentDraftVersion: draft.draftVersion,
            baseRevision: draft.baseRevision,
            changes: draft.changes.length,
          });
      }
      cursor = result.nextCursor as string | null;
    } while (cursor);
    return choices;
  }
  async open(
    projectId: string,
    restoreId?: string,
    expectedDraftVersion?: number,
  ): Promise<void> {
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
        if (
          restoreId &&
          (!draft ||
            (expectedDraftVersion !== undefined &&
              draft.draftVersion !== expectedDraftVersion))
        )
          throw new RiloomError(
            "REVISION_CONFLICT",
            "所选草稿已变化，请重新打开工程。",
          );
        // A different editor can overwrite a previously saved draft while
        // the destination is loading. Check the outgoing version last.
        if (this.state.project && this.draftVersion && this.changes().length) {
          const previous = (
            await this.call(
              "riloom.project.getDraft",
              { draftId: this.draftId },
              this.state.project.model.projectId,
            )
          ).result.draft as Draft;
          this.checkActiveDraft([
            {
              draftId: previous.draftId,
              draftStatus: previous.draftStatus,
              currentDraftVersion: previous.draftVersion,
            },
          ]);
        }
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
        this.versionConflict = false;
        this.pendingSave = null;
        this.preview.open(project);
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
          ...this.selection(viewModel),
          recoverableDrafts: choices.filter(
            (choice) => choice.draftId !== this.draftId && choice.changes > 0,
          ),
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
  private selection(model: ProjectModel) {
    const target = this.preview.target();
    if (target?.kind === "control") {
      const controls = new Map(model.controllers?.map((c) => [c.id, c]));
      if (controls.has(target.id)) {
        const driven = model.meshes?.filter((mesh) =>
          controllerChain(mesh, controls).some((c) => c.id === target.id),
        );
        const member =
          driven?.find((m) => m.drawItemId === target.drawingId) ?? driven?.[0];
        return { selectedDrawing: member?.drawItemId ?? null, selected: null };
      }
    }
    if (
      target?.kind === "group" &&
      model.groups?.some((g) => g.id === target.id)
    )
      return { selectedDrawing: null, selected: null };
    const drawing = target?.kind === "drawing" ? target.id : target?.drawingId;
    const selectedDrawing =
      model.drawItems?.find((d) => d.id === drawing)?.id ?? null;
    const selected =
      target?.kind === "parameter"
        ? model.parameters.find((p) => p.id === target.id)?.id
        : undefined;
    return {
      selectedDrawing,
      selected: selectedDrawing
        ? null
        : (selected ?? model.parameters[0]?.id ?? null),
    };
  }
  private locate(target: Target | null) {
    this.preview.locate(target);
    this.publish(this.selection(this.viewModel()));
  }
  select(id: string) {
    this.locate({ kind: "parameter", id });
  }
  selectGroup(id: string) {
    this.locate({ kind: "group", id });
  }
  selectControl(id: string, preferred = this.state.selectedDrawing) {
    this.locate({
      kind: "control",
      id,
      ...(preferred ? { drawingId: preferred } : {}),
    });
    return this.state.selectedDrawing;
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
      this.select(parameter.id);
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
      this.locate(
        this.state.parameters[0]
          ? { kind: "parameter", id: this.state.parameters[0].id }
          : null,
      );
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
  private scheduleEdit(patch: Partial<EditorState>, layerGesture = false) {
    if (!layerGesture) this.clearLayerHistory();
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
    return objectChanges(base, {
      parameters: this.state.parameters,
      assets: this.state.assets,
      groups: this.state.groups,
      drawItems: this.state.drawItems,
      formatVersion: format,
    });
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
    this.clearLayerHistory();
    this.geometry = changes.some(isGeometry) ? { model, changes } : null;
    this.earlier = geometryHistory(this.base, model, changes);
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
      ...this.selection(model),
      formatVersion,
      meshes: model.meshes ?? [],
      controllers: model.controllers ?? [],
    });
    return true;
  }
  private layerPast: LayerState[] = [];
  private layerFuture: LayerState[] = [];
  private clearLayerHistory() {
    this.layerPast = [];
    this.layerFuture = [];
  }
  private layerState(): LayerState {
    const { groups, drawItems, formatVersion } = this.state;
    return { groups, drawItems, formatVersion };
  }
  get canUndoLayers() {
    return this.layerPast.length > 0;
  }
  get canRedoLayers() {
    return this.layerFuture.length > 0;
  }
  editLayers(edits: LayerEdit | LayerEdit[]) {
    if (!this.canEdit() || !this.base) return false;
    try {
      const { model } = prepareLayers(
        this.viewModel(),
        Array.isArray(edits) ? edits : [edits],
      );
      const groups = model.groups ?? [],
        drawItems = model.drawItems ?? [];
      const anchor = this.geometry?.model ?? this.base;
      const fields = {
        ...model,
        groups,
        drawItems,
        formatVersion: anchor.formatVersion,
      };
      // Removing a new link before application should not upgrade a
      // legacy project that has no other use for the new format.
      const formatVersion = drawingFormat(
        anchor,
        objectChanges(anchor, fields),
      );
      const changes = objectChanges(anchor, { ...fields, formatVersion });
      if (
        changes.length + (this.geometry?.changes.length ?? 0) >
        maxDraftChanges
      )
        throw new RiloomError(
          "RESOURCE_LIMIT",
          "当前草稿已满，请先应用或撤回部分操作",
        );
      this.layerPast.push(this.layerState());
      this.layerFuture = [];
      this.scheduleEdit({ groups, drawItems, formatVersion }, true);
      return true;
    } catch (e) {
      this.showError(e);
      return false;
    }
  }
  navigateLayers(direction: "undo" | "redo") {
    if (!this.canEdit()) return;
    const [from, to] =
      direction === "undo"
        ? [this.layerPast, this.layerFuture]
        : [this.layerFuture, this.layerPast];
    const next = from.pop();
    if (!next) return;
    to.push(this.layerState());
    this.scheduleEdit(next, true);
  }
  selectDrawing(id: string) {
    this.locate({ kind: "drawing", id });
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
    const clipped = clippingMembers(this.state, id);
    if (clipped.length) {
      this.showError(
        new RiloomError(
          "INVALID_INPUT",
          "请先在“分组与遮罩”中解除或改绑 " +
            clipped.map((n) => n.name).join("、") +
            " 的剪贴基底。",
        ),
      );
      return;
    }
    const users = maskUsers(this.state, id);
    if (users.length) {
      this.showError(
        new RiloomError(
          "INVALID_INPUT",
          "此绘画是 " +
            users.map((n) => n.name).join("、") +
            " 的遮罩源。请先在“分组与遮罩”中移除引用。",
        ),
      );
      return;
    }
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
      this.locate(null);
  }
  moveDrawing(id: string, direction: -1 | 1) {
    const selected = this.state.drawItems.find((drawing) => drawing.id === id);
    if (!selected) return;
    const siblings = orderedDrawItems<DrawItem | LayerGroup>(
      [...this.state.drawItems, ...this.state.groups].filter(
        (node) =>
          node.parentId === selected.parentId &&
          node.clipBaseId === selected.clipBaseId,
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
    review = false,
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
      const target = {
        draftId: this.draftId,
        editorId: this.draftEditorId,
        baseRevision: this.baseRevision,
        baseStateHash: this.baseHash,
      };
      const inspection =
        format === "psd"
          ? ((
              await this.call(
                "riloom.asset.inspectPsd",
                { name, psdBase64: encoded, ...target },
                this.state.project.model.projectId,
                { expectedDraftVersion: this.draftVersion },
              )
            ).result.inspection as PsdInspection)
          : undefined;
      this.pendingImport = {
        requestId: crypto.randomUUID(),
        command:
          format === "psd" ? "riloom.asset.importPsd" : "riloom.asset.import",
        commandVersion:
          format === "psd" ? psdImportVersion : assetImportVersion,
        projectId: this.state.project.model.projectId,
        expectedDraftVersion: this.draftVersion,
        expectedStorageGeneration: this.state.project.storageGeneration,
        arguments: {
          name,
          [format === "psd" ? "psdBase64" : "pngBase64"]: encoded,
          ...(inspection ? { expectedSourceHash: inspection.sourceHash } : {}),
          ...target,
        },
      };
      if (
        inspection &&
        (review ||
          !inspection.editable ||
          inspection.layers.some((l) => l.clipped))
      ) {
        this.publish({ psdReview: inspection });
        return;
      }
      await this.retryImport();
    } catch (error) {
      this.showError(error);
    } finally {
      this.importing = false;
      this.publish({ loading: false });
    }
  }
  async resolvePsd(choice: PsdMode | "cancel") {
    const review = this.state.psdReview;
    if (!review || !this.pendingImport || this.state.loading) return;
    if (choice === "cancel") {
      this.pendingImport = null;
      this.publish({ psdReview: null });
      await this.refreshCurrent();
      return;
    }
    if (choice === "editable" ? !review.editable : !review.bake.available)
      return;
    this.pendingImport = {
      ...this.pendingImport,
      arguments: { ...this.pendingImport.arguments, psdMode: choice },
    };
    this.publish({ psdReview: null });
    await this.retryImport();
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
    if (
      !this.pendingImport ||
      !this.base ||
      this.state.gamutChoice ||
      this.state.psdReview
    )
      return;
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
      // Layer snapshots predate the imported drawings and their assets.
      this.clearLayerHistory();
      const imported = (result.result.drawing as DrawItem | null)?.id;
      if (imported) this.preview.locate({ kind: "drawing", id: imported });
      this.publish({
        formatVersion: model.formatVersion,
        meshes: model.meshes ?? [],
        controllers: model.controllers ?? [],
        parameters: model.parameters,
        assets: model.assets ?? [],
        groups: model.groups ?? [],
        drawItems: model.drawItems ?? [],
        ...this.selection(model),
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
  get activeDraftId() {
    return this.draftVersion ? this.draftId : null;
  }
  async candidateCount(projectId: string) {
    const { result } = await this.call(
      "riloom.project.listCandidates",
      { activeOnly: true, limit: 1 },
      projectId,
    );
    return result.total as number;
  }
  recipeSession() {
    if (!this.state.project) throw new RiloomError("NOT_FOUND", "请打开工程");
    return new RecipeSession(
      this,
      this.execute,
      this.editorId,
      this.state.project,
    );
  }
  candidateSession(initialCandidateId?: string) {
    if (!this.state.project) throw new RiloomError("NOT_FOUND", "请打开工程");
    return new CandidateSession(
      this,
      this.execute,
      this.editorId,
      this.state.project,
      initialCandidateId,
    );
  }
  async acceptCandidate(
    project: ProjectState,
    source: CandidateSummary,
    applied?: Draft,
  ) {
    const view = this.viewGeneration;
    const current = this.state.project;
    if (
      !current ||
      current.model.projectId !== project.model.projectId ||
      current.storageGeneration !== project.storageGeneration
    )
      return;
    try {
      const drafts = await this.editingDrafts(project.model.projectId);
      if (view !== this.viewGeneration) return;
      const state = this.state;
      const latest =
        state.project!.revision > project.revision ? state.project! : project;
      const ownsSource =
        this.draftId === source.draftId &&
        this.draftVersion === source.draftVersion;
      // Only applying this precise draft legitimately terminates our version.
      // Applying a prepared copy does not tell us if the original still exists.
      const consumed =
        applied?.draftId === this.draftId &&
        applied.draftStatus === "applied" &&
        applied.draftVersion === this.draftVersion + 1;
      if (!consumed) this.checkActiveDraft(drafts);
      if (
        !state.saving &&
        state.generation === state.savedGeneration &&
        (ownsSource || consumed || !this.changes().length)
      ) {
        this.acceptProject(latest);
      } else if (latest.revision !== this.baseRevision) {
        this.publish({
          project: latest,
          error: applied
            ? "候选已应用。本地草稿已保留，请比较后继续编辑。"
            : "当前工程已更新。本地草稿已保留，请比较后继续编辑。",
        });
      }
      this.publish({
        recoverableDrafts: drafts.filter(
          (item) => item.draftId !== this.draftId && item.changes > 0,
        ),
      });
    } catch (error) {
      if (view !== this.viewGeneration) return;
      if (project.revision > this.state.project!.revision)
        this.publish({ project });
      this.showError(error);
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
  private versionConflict = false;
  checkActiveDraft(
    sources: Pick<
      CandidateSummary,
      "draftId" | "currentDraftVersion" | "draftStatus"
    >[],
  ) {
    if (!this.draftVersion || !this.changes().length) return;
    if (
      sources.some(
        (item) =>
          item.draftId === this.draftId &&
          item.draftStatus === "editing" &&
          item.currentDraftVersion === this.draftVersion,
      )
    )
      return;
    this.versionConflict = true;
    const message =
      "其他会话已更新或终结同一草稿，请另存本地编辑以保留两份内容。";
    this.publish({ error: message });
    throw new RiloomError("REVISION_CONFLICT", message);
  }
  get canSaveCopy() {
    return this.versionConflict && this.draftVersion > 0 && !this.pendingSave;
  }
  async saveCopy() {
    if (!this.canSaveCopy || !this.canEdit() || this.state.saving) return;
    this.draftId = crypto.randomUUID();
    this.draftVersion = 0;
    this.draftEditorId = this.editorId;
    this.versionConflict = false;
    this.publish({ savedGeneration: 0 });
    // Switch the recovery pointer only after the fork has a durable receipt.
    await this.save();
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
          this.versionConflict = false;
          this.pendingSave = null;
          this.publish({ savedGeneration: draft.editGeneration, error: null });
        }
      } catch (error) {
        this.versionConflict =
          error instanceof RiloomError && error.code === "REVISION_CONFLICT";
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
    this.preview.open(project);
    this.base = project.model;
    this.baseRevision = project.revision;
    this.baseHash = project.stateHash;
    this.draftId = crypto.randomUUID();
    this.versionConflict = false;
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
      ...this.selection(project.model),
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
      const step = compareChanges(this.base, project.model, changes).resolve();
      if (!step.changes.length) {
        this.acceptProject(project);
        return;
      }
      const { model } = step;
      // Keep the old recovery pointer until the replacement is persisted.
      this.acceptProject(project, false);
      this.publish({
        ...this.resumeGeometry(model, step.changes),
        ...this.selection(model),
        formatVersion: model.formatVersion,
        parameters: model.parameters,
        assets: model.assets ?? [],
        groups: model.groups ?? [],
        drawItems: model.drawItems ?? [],
        generation: 1,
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
