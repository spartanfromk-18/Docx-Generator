/**
 * Structured logging (R6): pino JSON lines (Fastify's built-in logger) with the
 * request id on every request log line, passed through a redacting stream so a
 * secret that slips into a message can never reach stdout.
 */
import { Writable } from "node:stream";
import { scanAndRedactSecrets } from "../util.js";

/**
 * Wraps a target stream and redacts secret patterns from every complete line.
 * Incomplete lines are buffered until the next newline (pino writes one JSON
 * object per line, so splitting mid-line can only happen at a chunk boundary).
 */
export function createRedactingLogStream(target: NodeJS.WritableStream): Writable {
  let pending = "";
  return new Writable({
    decodeStrings: true,
    write(chunk: Buffer | string, _encoding, callback) {
      pending += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      let newline = pending.indexOf("\n");
      while (newline !== -1) {
        const line = pending.slice(0, newline);
        pending = pending.slice(newline + 1);
        target.write(`${scanAndRedactSecrets(line).text}\n`);
        newline = pending.indexOf("\n");
      }
      callback();
    },
    final(callback) {
      if (pending.length > 0) {
        target.write(`${scanAndRedactSecrets(pending).text}\n`);
        pending = "";
      }
      callback();
    },
  });
}
