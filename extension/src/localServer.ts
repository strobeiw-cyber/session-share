// A small web server on localhost that serves the window's page and lets it talk
// to the extension while it's open (live updates via Server-Sent Events).
import http from "node:http";
import crypto from "node:crypto";
import { URL } from "node:url";
import type { AddressInfo } from "node:net";
import { FILE_TYPES } from "./fileTypes.js";
import type { SessionManager } from "./session.js";
import type { LiveBridge } from "./live.js";

export class LocalServer {
  private servers: http.Server[] = [];
  private port = 0;
  private readonly token = crypto.randomBytes(16).toString("hex");
  private clients = new Set<http.ServerResponse>();

  constructor(private session: SessionManager, private live: LiveBridge, private html: string) {
    session.on("change", () => this.pushState());
  }

  get url() {
    return `http://localhost:${this.port}/?t=${this.token}`;
  }

  async start() {
    const handler = (req: http.IncomingMessage, res: http.ServerResponse) =>
      this.handle(req, res).catch((e) => {
        console.error(e);
        if (!res.headersSent) this.json(res, 500, { error: (e as Error).message });
      });

    // "localhost" can resolve to IPv4 or IPv6 inside the webview, so listen on both.
    const v4 = http.createServer(handler);
    await new Promise<void>((resolve, reject) => v4.once("error", reject).listen(0, "127.0.0.1", resolve));
    this.port = (v4.address() as AddressInfo).port;
    this.servers.push(v4);
    const v6 = http.createServer(handler);
    await new Promise<void>((resolve) => v6.once("error", () => resolve()).listen(this.port, "::1", () => { this.servers.push(v6); resolve(); }));
  }

  private authorized(req: http.IncomingMessage, url: URL) {
    const t = req.headers["x-token"] ?? url.searchParams.get("t");
    return t === this.token;
  }

  private json(res: http.ServerResponse, status: number, body: unknown) {
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify(body));
  }

  private async readJson(req: http.IncomingMessage): Promise<any> {
    let raw = "";
    for await (const chunk of req) {
      raw += chunk;
      if (raw.length > 64 * 1024) throw new Error("Request too large");
    }
    return raw ? JSON.parse(raw) : {};
  }

  private pushState() {
    const data = `data: ${JSON.stringify(this.session.snapshot())}\n\n`;
    for (const c of this.clients) c.write(data);
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse) {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (!this.authorized(req, url)) return this.json(res, 403, { error: "Forbidden" });

    if (req.method === "GET" && url.pathname === "/") {
      const boot = `window.BOOT = ${JSON.stringify({ token: this.token, fileTypes: FILE_TYPES })};`;
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      return res.end(this.html.replace("/*__BOOT__*/", boot));
    }

    if (req.method === "GET" && url.pathname === "/events") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
      res.write(`data: ${JSON.stringify(this.session.snapshot())}\n\n`);
      this.clients.add(res);
      const beat = setInterval(() => res.write(": keep-alive\n\n"), 15_000);
      req.on("close", () => { clearInterval(beat); this.clients.delete(res); });
      return;
    }

    if (req.method !== "POST") return this.json(res, 404, { error: "Not found" });

    // File upload: raw bytes in the body, metadata in the query string.
    if (url.pathname === "/api/upload") {
      const name = url.searchParams.get("name") ?? "";
      const size = Number(url.searchParams.get("size") ?? 0);
      const to = url.searchParams.get("to") ?? "all";
      try {
        await this.session.upload(req, { name, size, to });
        return this.json(res, 200, { ok: true });
      } catch (e) {
        req.resume(); // drain whatever is left
        return this.json(res, 400, { error: (e as Error).message });
      }
    }

    const body = await this.readJson(req);
    const s = this.session;
    try {
      switch (url.pathname) {
        case "/api/name": await s.setUserName(String(body.name ?? "")); break;
        case "/api/relay": await s.setRelayUrl(String(body.url ?? "")); break;
        case "/api/create": if (body.name) await s.setUserName(String(body.name)); await s.create(); break;
        case "/api/join": if (body.name) await s.setUserName(String(body.name)); await s.join(String(body.code ?? "")); break;
        case "/api/leave": s.leave(); break;
        case "/api/chat": s.sendChat(String(body.text ?? "")); break;
        case "/api/retry": await s.retryDownload(String(body.id)); break;
        case "/api/dismiss-upload": s.dismissUpload(String(body.id)); break;
        case "/api/send-staged": await s.sendStaged(String(body.id), String(body.to ?? "all")); break;
        case "/api/unstage": s.unstage(String(body.id)); break;
        case "/api/import": return this.json(res, 200, { path: await this.live.importFile(String(body.id)) });
        case "/api/add": await this.live.addToSet(String(body.id)); break;
        case "/api/reveal": this.live.reveal(body.id ? String(body.id) : undefined); break;
        default: return this.json(res, 404, { error: "Not found" });
      }
      return this.json(res, 200, { ok: true });
    } catch (e) {
      return this.json(res, 400, { error: (e as Error).message });
    }
  }
}
