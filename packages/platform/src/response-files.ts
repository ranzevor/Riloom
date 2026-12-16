import { File } from "node:buffer";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import { createHash, randomUUID } from "node:crypto";
import { RiloomError } from "@riloom/contracts";

// The reference is usable only on the authenticated connection that owns
// the response. The file is an immutable, in-memory copy of that envelope.
export const responseFileProtocol = "riloom.response-file/1";
const partBytes = 1024 * 1024;
const idleMs = 30_000;

interface ResponseFileRef {
  fileId: string;
  bytes: number;
  sha256: string;
}
interface PartRequest {
  fileId: string;
  offset: number;
}
interface OpenFile {
  body: File;
  offset: number;
  verify: () => void;
  expires: NodeJS.Timeout;
}

export class ResponseFiles {
  private readonly entries = new Map<string, OpenFile>();

  register(bytes: Buffer<ArrayBuffer>, verify: () => void): ResponseFileRef {
    const fileId = randomUUID();
    const body = new File([bytes], "response.json", {
      type: "application/json",
    });
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const expires = setTimeout(() => this.entries.delete(fileId), idleMs);
    expires.unref();
    this.entries.set(fileId, { body, offset: 0, verify, expires });
    return { fileId, bytes: body.size, sha256 };
  }

  async read(request: unknown) {
    const { fileId, offset } = (request ?? {}) as Partial<PartRequest>;
    if (
      typeof fileId !== "string" ||
      typeof offset !== "number" ||
      !Number.isSafeInteger(offset) ||
      offset < 0
    )
      throw new RiloomError("INVALID_INPUT", "响应文件或分段位置无效");
    const entry = this.entries.get(fileId);
    if (!entry)
      throw new RiloomError("NOT_FOUND", "响应文件已失效，请重新读取原结果");
    if (entry.offset !== offset)
      throw new RiloomError("INVALID_INPUT", "请按顺序读取响应分段");
    const end = Math.min(offset + partBytes, entry.body.size);
    entry.offset = end;
    try {
      entry.verify();
      const bytes = await entry.body.slice(offset, end).arrayBuffer();
      entry.verify();
      if (end === entry.body.size) this.release(fileId, entry);
      else entry.expires.refresh();
      // Each part is independently compressed. Offsets and the digest are
      // always over the original UTF-8 bytes, including for repeated meshes.
      const data = deflateRawSync(Buffer.from(bytes), { level: 1 }).toString(
        "base64",
      );
      return { fileId, offset, data };
    } catch (error) {
      this.release(fileId, entry);
      throw error;
    }
  }

  private release(id: string, entry: OpenFile) {
    clearTimeout(entry.expires);
    this.entries.delete(id);
  }
  close() {
    for (const [id, entry] of this.entries) this.release(id, entry);
  }
}

function incomplete(): never {
  throw new RiloomError(
    "EFFECT_UNRESOLVED",
    "响应文件不完整，请用原请求核对结果",
  );
}

// Decode incrementally. A multibyte character can cross a part boundary.
export async function readResponseFile(
  value: unknown,
  responseId: string,
  read: (request: PartRequest) => Promise<unknown>,
): Promise<unknown> {
  const { fileId, bytes, sha256 } = (value ?? {}) as Partial<ResponseFileRef>;
  if (
    !fileId ||
    typeof fileId !== "string" ||
    typeof bytes !== "number" ||
    !Number.isSafeInteger(bytes) ||
    bytes <= 0 ||
    typeof sha256 !== "string" ||
    !/^[0-9a-f]{64}$/.test(sha256)
  )
    incomplete();
  const digest = createHash("sha256");
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let json = "";
  try {
    for (let offset = 0; offset < bytes; offset += partBytes) {
      const part = (await read({ fileId, offset })) as PartRequest & {
        data: string;
      };
      if (
        part?.fileId !== fileId ||
        part.offset !== offset ||
        typeof part.data !== "string"
      )
        incomplete();
      const packed = Buffer.from(part.data, "base64");
      if (packed.toString("base64") !== part.data) incomplete();
      const expected = Math.min(partBytes, bytes - offset);
      const chunk = inflateRawSync(packed, { maxOutputLength: expected });
      if (chunk.length !== expected) incomplete();
      digest.update(chunk);
      json += decoder.decode(chunk, { stream: true });
    }
    if (digest.digest("hex") !== sha256) incomplete();
    const reply = JSON.parse(json + decoder.decode());
    if (
      reply?.kind !== "response" ||
      reply.id !== responseId ||
      reply.ok !== true ||
      !Object.hasOwn(reply, "value")
    )
      incomplete();
    return reply.value;
  } catch {
    // Receiving the reference means the original command already ran.
    // A broken transfer cannot be reported as a failed edit.
    return incomplete();
  }
}
