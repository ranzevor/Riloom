import { randomUUID } from "node:crypto";
import { RiloomError, type Draft } from "@riloom/contracts";
import {
  type RiloomClient,
  openingPrepareRequest,
  openingReviewRequest,
  openingApplyRequest,
} from "@riloom/sdk";

export async function openingCommand(
  client: RiloomClient,
  action: string,
  projectId: string,
  requestId: string,
  data: Record<string, unknown>,
) {
  const input = { ...data, projectId, requestId };
  if (action === "prepare")
    return client.execute(
      openingPrepareRequest(
        input as Parameters<typeof openingPrepareRequest>[0],
      ),
    );
  if (action === "review")
    return client.execute(
      openingReviewRequest(input as Parameters<typeof openingReviewRequest>[0]),
    );
  if (typeof data.draftId !== "string")
    throw new RiloomError("INVALID_INPUT", "请选择衣口草稿");
  // Apply and discard use shared project commands. Keep this UI scoped
  // to opening drafts, including retries after a terminal transition.
  const receipt = await client.execute({
    command: "riloom.project.getDraft",
    commandVersion: "1.0.0",
    projectId,
    requestId: action === "get" ? requestId : randomUUID(),
    arguments: { draftId: data.draftId },
  });
  if (receipt.error) return receipt;
  const draft = receipt.result.draft as Draft;
  if (draft.kind !== "opening" || !draft.opening)
    throw new RiloomError("INVALID_INPUT", "请选择衣口草稿");
  if (action === "get") return receipt;
  if (action === "apply")
    return client.execute(
      openingApplyRequest(input as Parameters<typeof openingApplyRequest>[0]),
    );
  if (action !== "discard")
    throw new RiloomError("INVALID_INPUT", "未知的衣口命令");
  const { expectedStorageGeneration, expectedDraftVersion, ...args } = data;
  return client.execute({
    projectId,
    requestId,
    command: "riloom.project.discardDraft",
    commandVersion: "1.0.0",
    expectedStorageGeneration: expectedStorageGeneration as string,
    expectedDraftVersion: expectedDraftVersion as number,
    arguments: args,
  });
}
