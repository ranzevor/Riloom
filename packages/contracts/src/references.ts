import type { FromSchema } from "json-schema-to-ts";
export type StateHash = { algorithm: "sha256"; digest: string };
export const id = {
  type: "string",
  minLength: 1,
  maxLength: 96,
  pattern: "^[A-Za-z0-9][A-Za-z0-9_.:-]*$",
} as const;
export const hash = {
  type: "object",
  additionalProperties: false,
  required: ["algorithm", "digest"],
  properties: {
    algorithm: { const: "sha256" },
    digest: { type: "string", pattern: "^[a-f0-9]{64}$" },
  },
} as const;
export const blobSchema = {
  type: "object",
  additionalProperties: false,
  required: ["hash", "bytes"],
  properties: {
    hash,
    bytes: { type: "integer", minimum: 1, maximum: 67108864 },
  },
} as const;
export type BlobRef = FromSchema<typeof blobSchema>;

export const maxDraftChanges = 256;
