import {
  type CommandRequest,
  type GeometryPreparation,
  type Pose,
} from "@riloom/contracts";
export type {
  GeometryPreparation,
  GeometryPose,
  Pose,
  GeometryEdit,
  Mesh,
  Controller,
  Keyform,
  RemeshInput,
  VertexSource,
  PoseRange,
} from "@riloom/contracts";

export function geometryPrepareRequest(
  input: GeometryPreparation & {
    requestId: string;
    projectId: string;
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
    command: "riloom.authoring.geometry.prepare",
    commandVersion: "1.0.0",
    requestId,
    projectId,
    expectedDraftVersion,
    expectedStorageGeneration,
    arguments: args,
  };
}
export function poseRequest(
  input: { requestId: string; projectId: string; pose?: Pose } & (
    | { draftId: string; draftVersion: number }
    | { draftId?: never; draftVersion?: never }
  ),
): CommandRequest {
  const { requestId, projectId, ...args } = input;
  return {
    requestId,
    projectId,
    command: "riloom.evaluate.pose",
    commandVersion: "1.0.0",
    arguments: args,
  };
}
