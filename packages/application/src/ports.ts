import type {
  BackupInfo,
  BlobRef,
  RestorePlan,
  Candidate,
  CandidateSummary,
  Change,
  CommandRequest,
  Draft,
  ProjectModel,
  PixelMask,
  ProjectState,
  Receipt,
  RiloomError,
  RegisteredProject,
  StateHash,
  PaintJob,
  RecipeJob,
  RecipeRunSummary,
  SavedRecipe,
  StationRecipe,
} from "@riloom/contracts";
export interface HistoryGroup {
  id: string;
  ordinal: number;
  changes: Change[];
  inverse: Change[];
}
export interface RecipeRecord {
  job: RecipeJob;
  // Only the application can read the unpublished prefix.
  changes: Change[];
  checkpointHash: StateHash;
}
export interface ProjectTransaction {
  state(): ProjectState;
  storageGeneration(): string;
  putBlob(data: Uint8Array): BlobRef;
  readBlob(reference: BlobRef): Uint8Array;
  blobs(): BlobRef[];
  requireBlobs(references: BlobRef[]): void;
  events(
    after: number,
    limit: number,
  ): import("@riloom/contracts").ProjectEvent[];
  receiptById(operationId: string): Receipt | null;

  modelAt(revision: number): ProjectModel;
  requiresStorageGeneration(): boolean;
  draft(id: string): Draft | null;
  drafts(): Draft[];
  draftsVersion(): number;
  saveDraft(draft: Draft): void;
  paintReturns(draftId: string): BlobRef[];
  registerPaintReturn(draftId: string, ref: BlobRef): void;
  stagePaintPart(
    draftId: string,
    draftVersion: number,
    ref: BlobRef,
    offset: number,
    part: Uint8Array,
  ): Uint8Array | null;
  recipeRecord(id: string): RecipeRecord | null;
  recipeForCandidate(candidateId: string): RecipeRecord | null;
  recipeForDraft(draftId: string): RecipeRecord | null;
  recipeSummaries(): RecipeRunSummary[];
  recipeCount(): number;
  activeRecipes(): Pick<RecipeJob, "jobId" | "status">[];
  saveRecipeRecord(record: RecipeRecord): void;
  paintJobs(draftId?: string): PaintJob[];
  paintJob(id: string): PaintJob | null;
  savePaintJob(job: PaintJob): void;
  candidate(id: string): Candidate | null;
  candidateSummaries(includeDrafts: boolean): {
    items: CandidateSummary[];
    version: number;
  };
  saveCandidate(candidate: Candidate): void;
  receipt(requestId: string): Receipt | null;
  saveReceipt(receipt: Receipt): void;
  addEvent(
    type: string,
    operationId: string,
    data: Record<string, unknown>,
  ): number;
  apply(
    model: ProjectModel,
    changes: Change[],
    inverse: Change[],
    operationId: string,
    navigation?: { direction: "undo" | "redo"; group: HistoryGroup },
  ): ProjectState;
  historyGroup(direction: "undo" | "redo"): HistoryGroup | null;
  atomic<T>(action: () => T): T;
}
export interface ProjectPersistence {
  read<T>(action: (transaction: ProjectTransaction) => T): T;
  write<T>(action: (transaction: ProjectTransaction) => T): T;
}
export interface CreateProjectInput {
  request: CommandRequest;
  inputHash: StateHash;
  operationId: string;
  model: ProjectModel;
  directory: string;
}
export interface WorkspaceOperation {
  request: CommandRequest;
  inputHash: StateHash;
  operationId: string;
}
export interface WorkspacePersistence {
  readonly workspaceId: string;
  listProjects(): { version: number; items: RegisteredProject[] };
  recipe(id: string): SavedRecipe | null;
  recipes(): {
    version: number;
    items: {
      recipeId: string;
      name: string;
      recordVersion: number;
      parts: number;
      steps: number;
    }[];
  };
  changeRecipe(
    input: WorkspaceOperation,
    recipe: StationRecipe | null,
    error?: RiloomError,
  ): Receipt;
  receipt(requestId: string): Receipt | null;
  createProject(input: CreateProjectInput): Receipt;
  manageBackup(input: WorkspaceOperation): Receipt;
  listBackups(projectId?: string): { version: number; items: BackupInfo[] };
  prepareRestore(backupId: string): RestorePlan;
  openProject(projectId: string): ProjectPersistence;
  projectGeneration(projectId: string): string;
  close(): void;
}
export interface PsdPixelMask extends Omit<
  PixelMask,
  "source" | "psdLayer" | "coverage"
> {
  coverage?: Uint8Array;
}
interface PsdNode {
  mask?: PsdPixelMask;
  realMask?: PsdPixelMask;
  clipBase?: number;
  name: string;
  parent: number | null;
  order: number;
  visible: boolean;
  opacity: number;
}
export interface PsdGroup extends PsdNode {
  kind: "group";
  compositeMode: "isolated" | "pass-through";
}
export interface PsdRaster extends PsdNode {
  kind: "raster";
  left: number;
  top: number;
  width: number;
  height: number;
  pixels: Uint8Array;
}
export interface LayeredPsd {
  width: number;
  height: number;
  iccProfile?: Uint8Array;
  nodes: (PsdGroup | PsdRaster)[];
  layers?: import("@riloom/contracts").PsdLayerInfo[];
  merged?: Uint8Array;
  bakeReason?: string;
}
export type PsdDecoder = (
  source: Uint8Array,
  mode?: "inspect" | "editable" | "bake",
) => LayeredPsd;
