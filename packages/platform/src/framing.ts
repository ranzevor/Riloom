import { EventEmitter } from "node:events";
import type { Wire } from "./pipes.js";

export const maxFrameBytes = 24 * 1024 * 1024;
export class FramedConnection extends EventEmitter {
  private readonly header = Buffer.alloc(4);
  private body: Buffer | undefined;
  private filled = 0;
  constructor(readonly wire: Wire) {
    super();
    wire.on("data", (chunk: Buffer) => this.receive(chunk));
    wire.on("close", () => this.emit("close"));
  }
  private receive(chunk: Buffer): void {
    let offset = 0;
    while (offset < chunk.length) {
      const target = this.body ?? this.header;
      const count = Math.min(
        target.length - this.filled,
        chunk.length - offset,
      );
      chunk.copy(target, this.filled, offset, offset + count);
      this.filled += count;
      offset += count;
      if (this.filled < target.length) return;
      this.filled = 0;
      if (!this.body) {
        const length = this.header.readUInt32LE(0);
        if (!length || length > maxFrameBytes) {
          this.close();
          return;
        }
        // Copy each fragment once, including on 64 KiB Windows pipes.
        this.body = Buffer.allocUnsafe(length);
        continue;
      }
      this.body = undefined;
      try {
        this.emit(
          "message",
          JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(target)),
        );
      } catch {
        this.close();
        return;
      }
    }
  }
  send(
    value: unknown,
    oversized?: (body: Buffer<ArrayBuffer>) => Promise<void>,
  ): Promise<void> {
    const body = Buffer.from(JSON.stringify(value));
    if (body.length > maxFrameBytes && oversized) return oversized(body);
    if (!body.length || body.length > maxFrameBytes)
      return Promise.reject(new Error("Frame exceeds limit"));
    const prefix = Buffer.alloc(4);
    prefix.writeUInt32LE(body.length);
    return this.wire.send(Buffer.concat([prefix, body]));
  }
  close(): void {
    this.wire.close();
  }
}
