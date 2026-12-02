/**
 * Response compression: brotli when the client takes it, else gzip. Bodies are encoded off the main
 * thread; event streams are flushed after every message so each arrives whole.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { brotliCompress, constants, createBrotliCompress, createGzip, gzip, type BrotliCompress, type Gzip } from "node:zlib";

export type Encoding = "br" | "gzip" | "identity";

/** The best encoding `req` accepts (q=0 refuses one). */
export function acceptedEncoding(req: IncomingMessage): Encoding {
  const accepted = new Set<string>();
  for (const part of String(req.headers["accept-encoding"] ?? "").split(",")) {
    const [name, ...params] = part.trim().toLowerCase().split(";");
    if (!name || params.some((param) => /^\s*q=0(\.0*)?\s*$/.test(param))) continue;
    accepted.add(name);
  }
  if (accepted.has("br")) return "br";
  if (accepted.has("gzip")) return "gzip";
  return "identity";
}

/**
 * `data` encoded. "fast" is for bodies made per request (snapshots); "small" for ones encoded once
 * and kept (built UI files).
 */
export function encode(data: string | Buffer, encoding: Exclude<Encoding, "identity">, effort: "fast" | "small"): Promise<Buffer> {
  const input = typeof data === "string" ? Buffer.from(data) : data;
  return new Promise((resolve, reject) => {
    const done = (error: Error | null, body: Buffer): void => (error ? reject(error) : resolve(body));
    if (encoding === "br") {
      brotliCompress(input, { params: { [constants.BROTLI_PARAM_QUALITY]: effort === "fast" ? 5 : 9, [constants.BROTLI_PARAM_SIZE_HINT]: input.length } }, done);
    } else {
      gzip(input, { level: effort === "fast" ? 4 : 9 }, done);
    }
  });
}

export interface StreamWriter {
  write(text: string): void;
  end(): void;
}

/**
 * Starts an event-stream response, compressed when the client allows. Brotli's window spans
 * several messages, so a message much like the previous one costs little.
 */
export function eventStream(req: IncomingMessage, res: ServerResponse, headers: Record<string, string>): StreamWriter {
  const encoding = acceptedEncoding(req);
  if (encoding === "identity") {
    res.writeHead(200, headers);
    return { write: (text) => void res.write(text), end: () => res.end() };
  }
  res.writeHead(200, { ...headers, "content-encoding": encoding, vary: "accept-encoding" });
  const encoder: BrotliCompress | Gzip =
    encoding === "br" ? createBrotliCompress({ params: { [constants.BROTLI_PARAM_QUALITY]: 5, [constants.BROTLI_PARAM_LGWIN]: 22 } }) : createGzip({ level: 4 });
  encoder.pipe(res);
  encoder.on("error", () => res.destroy());
  return {
    write: (text) => {
      if (encoder.destroyed || encoder.writableEnded) return;
      encoder.write(text);
      if (encoding === "br") (encoder as BrotliCompress).flush(constants.BROTLI_OPERATION_FLUSH);
      else (encoder as Gzip).flush(constants.Z_SYNC_FLUSH);
    },
    end: () => encoder.end(),
  };
}
