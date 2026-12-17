import { blobSchema, type StateHash } from "./references.js";
import type { FromSchema } from "json-schema-to-ts";

export const clippingFormat = "1.9.0";
export const psdModes = ["editable", "bake"] as const;
export type PsdMode = (typeof psdModes)[number];

export interface PsdLayerInfo {
  psdLayer: number;
  parent: number | null;
  order: number;
  name: string;
  kind: "group" | "raster";
  visible: boolean;
  opacity: number;
  blend: string;
  blendClipped?: boolean;
  mask: boolean;
  clipped: boolean;
  clipBase?: number;
  left: number;
  top: number;
  width: number;
  height: number;
  issues: string[];
}

export interface PsdThumbnail {
  width: number;
  height: number;
  rgbaBase64: string;
}

export interface PsdInspection {
  name: string;
  sourceHash: StateHash;
  width: number;
  height: number;
  profile: "icc" | "assumed-srgb";
  layers: PsdLayerInfo[];
  editable: boolean;
  editableChanges: number;
  editableReason?: string;
  bake: {
    available: boolean;
    reason: string;
    scope: "document";
    losses: string[];
  };
  issues: number;
  editablePreview?: PsdThumbnail;
  mergedPreview?: PsdThumbnail;
  // Preview conversion never constitutes consent to persist clipped colors.
  gamut: {
    mode: PsdMode;
    psdLayer?: number;
    layer: string;
    pixels: number;
    x: number;
    y: number;
    width: number;
    height: number;
    min: number;
    max: number;
  }[];
}

const plane = {
  type: "object",
  additionalProperties: false,
  required: ["width", "height", "data"],
  properties: {
    width: { type: "integer", minimum: 1, maximum: 32768 },
    height: { type: "integer", minimum: 1, maximum: 32768 },
    data: blobSchema,
  },
} as const;

// Keep original channel planes addressable even when only the saved
// composite is editable. The array uses the same source order as psdLayer.
export const psdCompositeSchema = {
  type: "object",
  additionalProperties: false,
  required: ["method", "originals"],
  properties: {
    method: { const: "psd-merged-v1" },
    originals: {
      type: "array",
      minItems: 1,
      maxItems: 255,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["name", "kind", "parent"],
        properties: {
          name: { type: "string", minLength: 1, maxLength: 120 },
          kind: { enum: ["group", "raster"] },
          parent: {
            anyOf: [
              { type: "integer", minimum: 0, maximum: 254 },
              { type: "null" },
            ],
          },
          pixels: plane,
          mask: plane,
          realMask: plane,
        },
      },
    },
  },
} as const;
export type PsdComposite = FromSchema<typeof psdCompositeSchema>;
