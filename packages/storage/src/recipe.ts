import type { DatabaseSync } from "node:sqlite";
import {
  RiloomError,
  validateRecipeShape,
  type RecipeJob,
  type RecipeRunSummary,
  type SavedRecipe,
  type StationRecipe,
  type Receipt,
} from "@riloom/contracts";
import { canonicalJson } from "@riloom/core";
import {
  hashValue,
  sameHash,
  type RecipeRecord,
  type WorkspaceOperation,
} from "@riloom/application";
import { ensurePaintTables } from "./paint.js";

function corrupt(): never {
  throw new RiloomError("DATA_CORRUPT", "配方数据或任务记录不完整");
}
export function hasRecipeJobs(db: DatabaseSync) {
  return db.prepare("PRAGMA user_version").get()!.user_version === 4;
}
export function storeRecord(db: DatabaseSync, record: RecipeRecord) {
  if (!hasRecipeJobs(db)) {
    ensurePaintTables(db);
    db.exec(`
      CREATE TABLE recipe_jobs(id TEXT PRIMARY KEY,job TEXT NOT NULL,changes TEXT NOT NULL,checkpoint TEXT NOT NULL);
      CREATE UNIQUE INDEX recipe_candidate ON recipe_jobs(json_extract(job,'$.result.candidateId'));
      PRAGMA user_version=4;
    `);
  }
  db.prepare(
    "INSERT INTO recipe_jobs VALUES (?,?,?,?) ON CONFLICT(id) DO UPDATE SET job=excluded.job,changes=excluded.changes,checkpoint=excluded.checkpoint",
  ).run(
    record.job.jobId,
    canonicalJson(record.job),
    canonicalJson(record.changes),
    canonicalJson(record.checkpointHash),
  );
}
function parseJob(id: unknown, value: unknown): RecipeJob {
  try {
    const job = JSON.parse(value as string) as RecipeJob;
    if (
      job.kind !== "recipe" ||
      job.jobId !== id ||
      !Number.isSafeInteger(job.jobVersion) ||
      job.jobVersion < 1 ||
      ![
        "queued",
        "running",
        "pausing",
        "paused",
        "cancelling",
        "cancelled",
        "failed",
        "succeeded",
      ].includes(job.status) ||
      !Array.isArray(job.steps) ||
      !sameHash(hashValue(job.source), job.inputHash)
    )
      corrupt();
    return job;
  } catch {
    return corrupt();
  }
}
export function readRecord(
  db: DatabaseSync,
  id: string,
  by: "job" | "candidate" | "draft" = "job",
): RecipeRecord | null {
  if (!hasRecipeJobs(db)) return null;
  const query =
    by === "candidate"
      ? "SELECT * FROM recipe_jobs WHERE json_extract(job,'$.result.candidateId')=?"
      : by === "draft"
        ? "SELECT * FROM recipe_jobs WHERE json_extract(job,'$.result.draftId')=?"
        : "SELECT * FROM recipe_jobs WHERE id=?";
  try {
    const row = db.prepare(query).get(id);
    if (!row) return null;
    const job = parseJob(row.id, row.job);
    const changes = JSON.parse(row.changes as string);
    const checkpointHash = JSON.parse(row.checkpoint as string);
    if (
      !Array.isArray(changes) ||
      !sameHash(hashValue({ job, changes }), checkpointHash)
    )
      corrupt();
    return { job, changes, checkpointHash };
  } catch {
    return corrupt();
  }
}
export function countBatches(db: DatabaseSync) {
  return hasRecipeJobs(db)
    ? Number(
        db.prepare("SELECT count(*) AS count FROM recipe_jobs").get()!.count,
      )
    : 0;
}
export function activeBatches(db: DatabaseSync) {
  if (!hasRecipeJobs(db)) return [];
  const rows = db
    .prepare(
      "SELECT id AS jobId,json_extract(job,'$.status') AS status FROM recipe_jobs WHERE status IN ('queued','running','pausing','cancelling')",
    )
    .all();
  return rows as unknown as Pick<RecipeJob, "jobId" | "status">[];
}
// Reading batch history does not load the pinned part outlines, step results
// or accumulated geometry into JS. Full checkpoint verification is reserved
// for an individual job, resumption and project validation.
export function readBatches(db: DatabaseSync): RecipeRunSummary[] {
  if (!hasRecipeJobs(db)) return [];
  const rows = db
    .prepare(
      `SELECT id AS jobId,
   json_extract(job,'$.jobVersion') AS jobVersion,
   json_extract(job,'$.status') AS status,
   json_extract(job,'$.source.saved.recipe.id') AS recipeId,
   json_extract(job,'$.source.saved.recordVersion') AS recipeVersion,
   json_extract(job,'$.source.saved.recipe.name') AS name,
   json_extract(job,'$.source.revision') AS sourceRevision,
   json_extract(job,'$.createdAt') AS createdAt,
   json_array_length(job,'$.steps') AS completed,
   (SELECT count(DISTINCT json_extract(value,'$.stepId')) FROM json_each(job,'$.plan.operations')) AS total,
   json_extract(job,'$.result') AS result
   FROM recipe_jobs ORDER BY id`,
    )
    .all();
  return rows.map((row) => {
    const { result, ...summary } = row;
    return {
      ...summary,
      recordVersion: row.jobVersion,
      ...(result ? { result: JSON.parse(String(result)) } : {}),
    } as RecipeRunSummary;
  });
}

// Library membership lives in workspace.sqlite. Tombstones keep stale clients
// from recreating an id and let page cursors ignore display-only edits.
function hasLibrary(db: DatabaseSync) {
  return db.prepare("PRAGMA user_version").get()!.user_version === 3;
}
export function readRecipe(db: DatabaseSync, id: string): SavedRecipe | null {
  if (!hasLibrary(db)) return null;
  const row = db
    .prepare("SELECT * FROM recipes WHERE id=? AND data IS NOT NULL")
    .get(id);
  if (!row) return null;
  try {
    const recipe = JSON.parse(row.data as string);
    validateRecipeShape(recipe);
    if (
      recipe.id !== id ||
      !Number.isSafeInteger(row.version) ||
      Number(row.version) < 1
    )
      corrupt();
    return { recipe, recordVersion: Number(row.version) };
  } catch {
    return corrupt();
  }
}
export function recipeList(db: DatabaseSync) {
  const rows = hasLibrary(db)
    ? db
        .prepare(
          `SELECT id,version, data IS NULL AS deleted,
   json_extract(data,'$.name') AS name, json_array_length(data,'$.parts') AS parts,
   json_array_length(data,'$.steps') AS steps FROM recipes ORDER BY id`,
        )
        .all()
    : [];
  const items = rows
    .filter((r) => !r.deleted)
    .map((r) => ({
      recipeId: String(r.id),
      name: String(r.name),
      recordVersion: Number(r.version),
      parts: Number(r.parts),
      steps: Number(r.steps),
    }));
  return { version: rows.length * 2 - items.length, items };
}

export function storeRecipe(
  db: DatabaseSync,
  workspaceId: string,
  input: WorkspaceOperation,
  recipe: StationRecipe | null,
  error?: RiloomError,
): Receipt {
  const { request, inputHash, operationId } = input;
  const recipeId = recipe?.id ?? (request.arguments.recipeId as string);
  const { expectedVersion } = request.arguments;
  const row = hasLibrary(db)
    ? db
        .prepare(
          "SELECT version,data IS NULL AS deleted FROM recipes WHERE id=?",
        )
        .get(recipeId)
    : undefined;
  const actual = Number(row?.version ?? 0);
  const receipt: Receipt = {
    requestId: request.requestId,
    command: request.command,
    commandVersion: request.commandVersion,
    operationId,
    scope: { workspaceId },
    status: "succeeded",
    inputHash,
    result: {},
    artifactRefs: [],
    eventCursor: 0,
  };
  if (!error && ((!row && !recipe) || row?.deleted))
    error = new RiloomError("NOT_FOUND", "配方已移除，请另存新配方", {
      recipeId,
    });
  if (!error && actual !== expectedVersion)
    error = new RiloomError(
      "REVISION_CONFLICT",
      "配方版本已变化，请重新载入或另存副本",
      { recipeId, recordVersion: actual },
    );
  if (error) {
    receipt.status = "failed";
    receipt.error = {
      code: error.code,
      message: error.message,
      details: error.details,
    };
  } else {
    if (!hasLibrary(db))
      db.exec(
        "CREATE TABLE recipes(id TEXT PRIMARY KEY,version INTEGER NOT NULL,data TEXT); PRAGMA user_version=3;",
      );
    const recordVersion = actual + 1;
    db.prepare(
      "INSERT INTO recipes VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data,version=excluded.version",
    ).run(recipeId, recordVersion, recipe ? canonicalJson(recipe) : null);
    const collectionVersion = recipeList(db).version;
    const info = { recipeId, recordVersion, collectionVersion };
    const event = db
      .prepare("INSERT INTO events(operation_id,data) VALUES (?,?)")
      .run(
        operationId,
        canonicalJson({
          type: recipe ? "recipe.saved" : "recipe.deleted",
          ...info,
        }),
      );
    receipt.eventCursor = Number(event.lastInsertRowid);
    receipt.result = recipe ? { ...info, recipe } : info;
  }
  db.prepare("INSERT INTO operations VALUES (?,?)").run(
    receipt.requestId,
    canonicalJson(receipt),
  );
  return receipt;
}
