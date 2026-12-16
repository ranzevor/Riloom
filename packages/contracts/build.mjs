import { URL } from "node:url";
import { writeFile } from "node:fs/promises";
import { Ajv2020 } from "ajv/dist/2020.js";
import standalone from "ajv/dist/standalone/index.js";
import {
  commands,
  requestSchema,
  assetSchema,
  drawItemSchema,
  groupSchema,
  meshSchema,
  controllerSchema,
  geometryEditSchema,
  keyformSchema,
  recipeSchema,
  stationOutputSchemas,
} from "./dist/schema.js";

const ajv = new Ajv2020({
  allErrors: true,
  inlineRefs: false,
  strict: false,
  strictNumbers: true,
  code: { source: true, esm: true },
});
// Subschemas are shared by identity. Keep published command schemas self-contained
// while compiling their repeated objects only once per standalone module.
const references = new Map();
function reference(value) {
  if (references.has(value)) return { $ref: references.get(value) };
  if (Array.isArray(value)) return value.map(reference);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([key, field]) => [key, reference(field)]),
    );
  return value;
}
function register(schema, name) {
  ajv.addSchema(reference(schema), name);
  references.set(schema, name);
}
register(recipeSchema, "recipe");
register(keyformSchema, "keyform");
register(assetSchema, "asset");
register(drawItemSchema, "drawing");
register(groupSchema, "group");
register(meshSchema, "mesh");
register(controllerSchema, "controller");
register(geometryEditSchema, "geometryEdit");
register(stationOutputSchemas.Candidate, "stationCandidate");
register(stationOutputSchemas.CheckResult, "stationCheck");
const shapes = {
  meshValidator: "mesh",
  controllerValidator: "controller",
  geometryEditValidator: "geometryEdit",
  assetValidator: "asset",
  drawingValidator: "drawing",
  groupValidator: "group",
};
const requests = {};
const entries = [];
for (const [index, command] of Object.keys(commands).entries()) {
  const name = "request" + index;
  ajv.addSchema(reference(requestSchema(command)), name);
  requests[name] = name;
  entries.push(JSON.stringify(command) + ": " + name);
}
function compile(schemas) {
  return standalone
    .default(ajv, schemas)
    .replace(
      /const (\w+) = require\("([^"\n]+)"\)\.default;/g,
      'import * as $1Module from "$2.js"; const $1 = typeof $1Module.default === "function" ? $1Module.default : $1Module.default.default;',
    );
}
// A client rendering the model only needs the shape validators. Keep the
// full command schemas available to consumers of validateRequest separately.
await writeFile(
  new URL("./dist/compiled-requests.js", import.meta.url),
  compile(requests) +
    "\nexport const requestValidators = {" +
    entries.join(",") +
    "};\n",
);
await writeFile(
  new URL("./dist/compiled-recipe.js", import.meta.url),
  compile({ recipeValidator: "recipe" }),
);
await writeFile(
  new URL("./dist/compiled-station-results.js", import.meta.url),
  compile({
    stationCandidateValidator: "stationCandidate",
    stationCheckValidator: "stationCheck",
  }),
);
await writeFile(
  new URL("./dist/compiled.js", import.meta.url),
  compile(shapes) +
    '\nexport { requestValidators } from "./compiled-requests.js";\nexport { recipeValidator } from "./compiled-recipe.js";\nexport { stationCandidateValidator, stationCheckValidator } from "./compiled-station-results.js";\n',
);
