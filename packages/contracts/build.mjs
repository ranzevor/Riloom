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
} from "./dist/schema.js";

const ajv = new Ajv2020({
  allErrors: true,
  strict: false,
  strictNumbers: true,
  code: { source: true, esm: true },
});
ajv.addSchema(assetSchema, "asset");
ajv.addSchema(drawItemSchema, "drawing");
ajv.addSchema(groupSchema, "group");
const shapes = {
  assetValidator: "asset",
  drawingValidator: "drawing",
  groupValidator: "group",
};
const requests = {};
const entries = [];
for (const [index, command] of Object.keys(commands).entries()) {
  const name = "request" + index;
  ajv.addSchema(requestSchema(command), name);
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
  new URL("./dist/compiled.js", import.meta.url),
  compile(shapes) +
    '\nexport { requestValidators } from "./compiled-requests.js";\n',
);
