import { createHash } from "node:crypto";
import { RiloomError, type Draft, type StateHash } from "@riloom/contracts";
import { canonicalJson } from "@riloom/core";
import type { ProjectTransaction } from "./ports.js";
export function hashValue(value: unknown): StateHash {
  return {
    algorithm: "sha256",
    digest: createHash("sha256").update(canonicalJson(value)).digest("hex"),
  };
}
export function sameHash(a: StateHash, b: StateHash): boolean {
  return (
    a?.algorithm === "sha256" &&
    b?.algorithm === "sha256" &&
    a.digest === b.digest
  );
}
export function requireDraft(
  tx: ProjectTransaction,
  id: string,
  expected: number | undefined,
): Draft {
  const draft = tx.draft(id);
  if (!draft) throw new RiloomError("NOT_FOUND", "草稿不存在");
  if (draft.draftStatus !== "editing" || draft.draftVersion !== expected)
    throw new RiloomError("REVISION_CONFLICT", "草稿版本已变化", {
      draftId: id,
      draftVersion: draft.draftVersion,
      draftStatus: draft.draftStatus,
    });
  return draft;
}
