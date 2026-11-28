// HTTP helpers built on node:http/https. Live's extension host doesn't provide
// browser-style globals such as URL, fetch or WebSocket, so nothing here uses them.
import http from "node:http";
import https from "node:https";
import { URL } from "node:url";
import type { Readable } from "node:stream";

export interface HttpResponse {
  status: number;
  stream: http.IncomingMessage;
  json<T = any>(): Promise<T>;
}

export function request(
  method: string,
  urlString: string,
  opts: { headers?: Record<string, string>; body?: string | Readable } = {},
): Promise<HttpResponse> {
  return new Promise((resolve, reject) => {
    let url: URL;
    try { url = new URL(urlString); } catch { return reject(new Error(`Invalid server address: ${urlString}`)); }
    const lib = url.protocol === "https:" ? https : http;
    const headers: Record<string, string> = { ...opts.headers };
    if (typeof opts.body === "string") headers["content-length"] = String(Buffer.byteLength(opts.body));
    const req = lib.request(url, { method, headers }, (res) => {
      resolve({
        status: res.statusCode ?? 0,
        stream: res,
        async json() {
          let raw = "";
          res.setEncoding("utf8");
          for await (const chunk of res) raw += chunk;
          try { return JSON.parse(raw); } catch { return {} as any; }
        },
      });
    });
    req.on("error", (e: NodeJS.ErrnoException) =>
      reject(new Error(e.code === "ECONNREFUSED" || e.code === "ENOTFOUND" ? `Can't reach the server at ${url.origin}` : e.message)),
    );
    if (opts.body === undefined) req.end();
    else if (typeof opts.body === "string") req.end(opts.body);
    else {
      opts.body.on("error", (e) => req.destroy(e));
      opts.body.pipe(req);
    }
  });
}
