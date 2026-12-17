import { layersVersion } from "@riloom/contracts";
import type {
  CommandRequest,
  LayerPreparation,
  LayerSample,
} from "@riloom/contracts";
export type {
  LayerPreparation,
  LayerEdit,
  ObjectMask,
  MaskInput,
  LayerSample,
  DrawItem,
  LayerGroup,
} from "@riloom/contracts";
interface Target {
  requestId: string;
  projectId: string;
}
export function layersPrepareRequest(
  input: Target &
    LayerPreparation & {
      expectedDraftVersion: number;
      expectedStorageGeneration: string;
    },
): CommandRequest {
  const {
    requestId,
    projectId,
    expectedDraftVersion,
    expectedStorageGeneration,
    ...args
  } = input;
  return {
    command: "riloom.authoring.layers.prepare",
    commandVersion: layersVersion,
    requestId,
    projectId,
    expectedDraftVersion,
    expectedStorageGeneration,
    arguments: args,
  };
}
export function layersSampleRequest(
  input: Target &
    LayerSample &
    (
      | { draftId: string; draftVersion: number }
      | { draftId?: never; draftVersion?: never }
    ),
): CommandRequest {
  const { requestId, projectId, ...args } = input;
  return {
    command: "riloom.evaluate.layers",
    commandVersion: layersVersion,
    requestId,
    projectId,
    arguments: args,
  };
}
