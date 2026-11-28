// Keeps the connection to the relay server, the session state, and received files.
// Lives in the extension process, so it stays connected when the window is closed.
import { EventEmitter } from "node:events";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import WebSocket from "ws";
import { request } from "./net.js";
import { isAcceptedFile, kindOf, type FileKind } from "./fileTypes.js";

export const DEFAULT_RELAY_URL = "http://localhost:8787";

type ConnectionState = "idle" | "connecting" | "connected" | "reconnecting";

export interface Member { id: string; name: string; online: boolean }
export interface ChatMessage { id: string; fromId: string; fromName: string; text: string; ts: number }
interface RemoteFile { id: string; name: string; size: number; fromId: string; fromName: string; to: string; ts: number }

export interface SharedFile extends RemoteFile {
  kind: FileKind | null;
  direction: "in" | "out";
  status: "sent" | "queued" | "downloading" | "ready" | "error";
  progress: number; // 0..1
  localPath?: string;
  imported?: boolean;
  added?: boolean;
  error?: string;
}

export interface Upload { id: string; name: string; size: number; to: string; sent: number; status: "uploading" | "error"; error?: string }
export interface Staged { id: string; name: string; size: number; path: string }

interface Config {
  relayUrl: string;
  userName: string;
  lastSession?: { code: string; memberId: string; token: string };
}

const FATAL = new Set(["not_found", "full", "bad_name", "rate_limited"]);

export class SessionManager extends EventEmitter {
  private config: Config = { relayUrl: DEFAULT_RELAY_URL, userName: "" };
  private ws: WebSocket | null = null;
  private wantConnected = false;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private reconnectAttempt = 0;
  private pingTimer: NodeJS.Timeout | null = null;
  private emitTimer: NodeJS.Timeout | null = null;
  private activeDownloads = 0;
  private downloadIndex: Record<string, string> = {};

  connection: ConnectionState = "idle";
  error: string | null = null;
  code: string | null = null;
  me: { id: string; name: string; token: string } | null = null;
  members: Member[] = [];
  chat: ChatMessage[] = [];
  files = new Map<string, SharedFile>();
  uploads = new Map<string, Upload>();
  staged = new Map<string, Staged>();
  maxMembers = 10;
  maxFileMb = 500;

  constructor(private storageDir: string, private tempDir: string) {
    super();
  }

  // ---------- config ----------

  private get configPath() { return path.join(this.storageDir, "config.json"); }

  async init() {
    await fsp.mkdir(this.storageDir, { recursive: true });
    await fsp.mkdir(this.tempDir, { recursive: true });
    try {
      this.config = { ...this.config, ...JSON.parse(await fsp.readFile(this.configPath, "utf8")) };
    } catch { /* first run */ }
    // Rejoin the last session automatically (e.g. after Live restarts).
    const last = this.config.lastSession;
    if (last && this.config.userName) this.join(last.code).catch(() => {});
    this.changed();
  }

  private async saveConfig() {
    await fsp.writeFile(this.configPath, JSON.stringify(this.config, null, 2)).catch((e) => console.error("Saving config failed", e));
  }

  get relayUrl() { return this.config.relayUrl; }
  get userName() { return this.config.userName; }

  async setRelayUrl(url: string) {
    const clean = url.trim().replace(/\/+$/, "");
    if (!/^https?:\/\/[^\s/]+/.test(clean)) throw new Error("Enter a server address starting with http:// or https://");
    this.config.relayUrl = clean;
    await this.saveConfig();
    this.changed();
  }

  async setUserName(name: string) {
    const clean = name.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 24);
    if (!clean) throw new Error("User name can't be empty");
    this.config.userName = clean;
    await this.saveConfig();
    if (this.me) this.sendWs({ type: "rename", name: clean });
    this.changed();
  }

  // ---------- session lifecycle ----------

  async create() {
    this.requireName();
    const res = await request("POST", `${this.config.relayUrl}/api/sessions`);
    const body = (await res.json()) as { code?: string; error?: string };
    if (res.status >= 400 || !body.code) throw new Error(body.error ?? "Couldn't create a session");
    await this.join(body.code);
  }

  async join(rawCode: string) {
    this.requireName();
    const code = rawCode.toUpperCase().replace(/[^A-Z0-9]/g, "");
    if (code.length !== 7) throw new Error("Session codes are 7 characters");
    if (this.code && this.code !== code) this.leave();
    this.code = code;
    this.error = null;
    this.wantConnected = true;
    this.reconnectAttempt = 0;
    this.connect();
  }

  leave() {
    this.wantConnected = false;
    this.sendWs({ type: "leave" });
    this.teardownSocket();
    this.config.lastSession = undefined;
    void this.saveConfig();
    this.connection = "idle";
    this.code = null;
    this.me = null;
    this.members = [];
    this.chat = [];
    this.files.clear();
    this.uploads.clear();
    this.changed();
  }

  sendChat(text: string) {
    const t = text.trim();
    if (!t) return;
    if (!this.sendWs({ type: "chat", text: t })) throw new Error("Not connected");
  }

  private requireName() {
    if (!this.config.userName) throw new Error("Pick a user name first");
  }

  // ---------- websocket ----------

  private connect() {
    this.teardownSocket();
    if (!this.code) return;
    this.connection = this.reconnectAttempt > 0 ? "reconnecting" : "connecting";
    this.changed();

    const wsUrl = `${this.config.relayUrl.replace(/^http/, "ws")}/ws?code=${this.code}`;
    let ws: WebSocket;
    try {
      ws = new WebSocket(wsUrl);
    } catch {
      this.error = `Invalid server address: ${this.config.relayUrl}`;
      this.wantConnected = false;
      this.connection = "idle";
      this.changed();
      return;
    }
    this.ws = ws;

    ws.on("open", () => {
      const last = this.config.lastSession;
      const resume = last && last.code === this.code ? { memberId: last.memberId, token: last.token } : {};
      ws.send(JSON.stringify({ type: "hello", name: this.config.userName, ...resume }));
    });
    ws.on("message", (data) => {
      try { this.onMessage(JSON.parse(String(data))); } catch (e) { console.error("Bad message from relay", e); }
    });
    ws.on("close", () => {
      if (this.ws !== ws) return;
      this.ws = null;
      if (this.pingTimer) clearInterval(this.pingTimer);
      if (this.wantConnected) this.scheduleReconnect();
      else { this.connection = "idle"; this.changed(); }
    });
    ws.on("error", () => { /* close follows */ });
  }

  private scheduleReconnect() {
    this.connection = "reconnecting";
    const delays = [1000, 2000, 5000, 10000, 20000];
    const delay = delays[Math.min(this.reconnectAttempt, delays.length - 1)];
    this.reconnectAttempt++;
    if (this.reconnectAttempt > 2 && !this.error) this.error = `Can't reach the server at ${this.config.relayUrl}. Retrying…`;
    this.reconnectTimer = setTimeout(() => this.connect(), delay);
    this.changed();
  }

  private teardownSocket() {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.reconnectTimer = null;
    const ws = this.ws;
    this.ws = null;
    try { ws?.close(); } catch { /* ignore */ }
  }

  private sendWs(msg: unknown): boolean {
    if (this.ws?.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify(msg));
    return true;
  }

  private onMessage(msg: any) {
    switch (msg.type) {
      case "welcome": {
        this.connection = "connected";
        this.error = null;
        this.reconnectAttempt = 0;
        this.code = msg.code;
        this.me = msg.you;
        this.members = msg.members;
        this.chat = msg.chat;
        this.maxMembers = msg.maxMembers;
        this.maxFileMb = msg.maxFileMb;
        this.config.lastSession = { code: msg.code, memberId: msg.you.id, token: msg.you.token };
        void this.saveConfig();
        void this.loadDownloadIndex().then(() => { for (const f of msg.files) this.addRemoteFile(f); this.changed(); });
        this.pingTimer = setInterval(() => this.sendWs({ type: "ping" }), 25_000);
        break;
      }
      case "error": {
        this.error = msg.message;
        if (FATAL.has(msg.code)) {
          this.wantConnected = false;
          if (this.config.lastSession?.code === this.code) { this.config.lastSession = undefined; void this.saveConfig(); }
          this.code = null;
          this.connection = "idle";
        }
        break;
      }
      case "member_joined":
        this.members = [...this.members.filter((m) => m.id !== msg.member.id), msg.member];
        break;
      case "member_online":
      case "member_offline":
      case "member_renamed":
        this.members = this.members.map((m) => (m.id === msg.member.id ? msg.member : m));
        if (this.me && msg.member.id === this.me.id) this.me.name = msg.member.name;
        break;
      case "member_left":
        this.members = this.members.filter((m) => m.id !== msg.memberId);
        break;
      case "chat":
        this.chat = [...this.chat, msg.message].slice(-300);
        break;
      case "file":
        this.addRemoteFile(msg.file);
        break;
    }
    this.changed();
  }

  // ---------- files ----------

  private get receivedDir() { return path.join(this.storageDir, "received", this.code ?? "unknown"); }

  private async loadDownloadIndex() {
    try {
      this.downloadIndex = JSON.parse(await fsp.readFile(path.join(this.receivedDir, "index.json"), "utf8"));
    } catch { this.downloadIndex = {}; }
  }

  private async saveDownloadIndex() {
    await fsp.mkdir(this.receivedDir, { recursive: true });
    await fsp.writeFile(path.join(this.receivedDir, "index.json"), JSON.stringify(this.downloadIndex));
  }

  private addRemoteFile(f: RemoteFile) {
    if (this.files.has(f.id)) return;
    const mine = f.fromId === this.me?.id;
    const known = this.downloadIndex[f.id];
    const file: SharedFile = {
      ...f,
      kind: kindOf(f.name),
      direction: mine ? "out" : "in",
      status: mine ? "sent" : known && fs.existsSync(known) ? "ready" : "queued",
      progress: mine || known ? 1 : 0,
      localPath: known && fs.existsSync(known) ? known : undefined,
    };
    this.files.set(f.id, file);
    this.pumpDownloads();
  }

  private pumpDownloads() {
    for (const f of this.files.values()) {
      if (this.activeDownloads >= 2) return;
      if (f.status === "queued") void this.download(f);
    }
  }

  async retryDownload(id: string) {
    const f = this.files.get(id);
    if (f && f.status === "error") { f.status = "queued"; f.error = undefined; this.pumpDownloads(); this.changed(); }
  }

  private async download(f: SharedFile) {
    if (!this.me || !this.code) return;
    this.activeDownloads++;
    f.status = "downloading";
    f.progress = 0;
    this.changed();
    const dir = this.receivedDir;
    try {
      await fsp.mkdir(dir, { recursive: true });
      const dest = await uniquePath(dir, f.name);
      const res = await request("GET", `${this.config.relayUrl}/api/sessions/${this.code}/files/${f.id}`, {
        headers: { "x-member-id": this.me.id, "x-member-token": this.me.token },
      });
      if (res.status !== 200) { res.stream.resume(); throw new Error(`Download failed (${res.status})`); }
      let received = 0;
      const self = this;
      await pipeline(
        res.stream,
        async function* (src: AsyncIterable<Buffer>) {
          for await (const chunk of src) {
            received += chunk.length;
            f.progress = f.size ? received / f.size : 0;
            self.changed();
            yield chunk;
          }
        },
        fs.createWriteStream(dest),
      );
      f.localPath = dest;
      f.status = "ready";
      f.progress = 1;
      this.downloadIndex[f.id] = dest;
      await this.saveDownloadIndex();
    } catch (e) {
      f.status = "error";
      f.error = (e as Error).message;
    } finally {
      this.activeDownloads--;
      this.changed();
      this.pumpDownloads();
    }
  }

  /** Streams bytes to the relay. `to` is "all" or a member id. */
  async upload(body: AsyncIterable<Uint8Array>, opts: { name: string; size: number; to: string }) {
    if (!this.me || !this.code || this.connection !== "connected") throw new Error("Not connected to a session");
    if (!isAcceptedFile(opts.name)) throw new Error(`${opts.name} isn't a file type Ableton Live accepts`);
    if (opts.size > this.maxFileMb * 1024 * 1024) throw new Error(`${opts.name} is larger than ${this.maxFileMb} MB`);

    const up: Upload = { id: crypto.randomUUID(), name: opts.name, size: opts.size, to: opts.to, sent: 0, status: "uploading" };
    this.uploads.set(up.id, up);
    this.changed();
    const self = this;
    async function* counted() {
      for await (const chunk of body) {
        up.sent += chunk.length;
        self.changed();
        yield chunk;
      }
    }
    try {
      const url = `${this.config.relayUrl}/api/sessions/${this.code}/files?to=${encodeURIComponent(opts.to)}&name=${encodeURIComponent(opts.name)}`;
      const res = await request("POST", url, {
        headers: {
          "x-member-id": this.me.id,
          "x-member-token": this.me.token,
          "x-file-size": String(opts.size),
          "content-type": "application/octet-stream",
        },
        body: Readable.from(counted()),
      });
      const result = (await res.json()) as { error?: string };
      if (res.status >= 400) throw new Error(result.error ?? `Upload failed (${res.status})`);
      this.uploads.delete(up.id);
    } catch (e) {
      up.status = "error";
      up.error = (e as Error).message;
      throw e;
    } finally {
      this.changed();
    }
  }

  dismissUpload(id: string) {
    this.uploads.delete(id);
    this.changed();
  }

  async uploadLocalFile(filePath: string, name: string, to: string) {
    const { size } = await fsp.stat(filePath);
    await this.upload(fs.createReadStream(filePath), { name, size, to });
  }

  // ---------- files staged from Live (right-click → Share) ----------

  async stage(filePath: string, name: string) {
    const { size } = await fsp.stat(filePath);
    const item: Staged = { id: crypto.randomUUID(), name, size, path: filePath };
    this.staged.set(item.id, item);
    this.changed();
    return item;
  }

  async sendStaged(id: string, to: string) {
    const s = this.staged.get(id);
    if (!s) throw new Error("That item is gone");
    await this.uploadLocalFile(s.path, s.name, to);
  }

  unstage(id: string) {
    this.staged.delete(id);
    this.changed();
  }

  get tempDirectory() { return this.tempDir; }

  /** A received file that has finished downloading. */
  readyFile(id: string): SharedFile & { localPath: string } {
    const f = this.files.get(id);
    if (!f || !f.localPath || f.status !== "ready") throw new Error("That file hasn't finished downloading yet");
    return f as SharedFile & { localPath: string };
  }

  markFile(id: string, patch: Partial<Pick<SharedFile, "imported" | "added">>) {
    const f = this.files.get(id);
    if (f) Object.assign(f, patch);
    this.changed();
  }

  get receivedFolder() { return this.receivedDir; }

  // ---------- state for the UI ----------

  snapshot() {
    return {
      relayUrl: this.config.relayUrl,
      userName: this.config.userName,
      connection: this.connection,
      error: this.error,
      code: this.code,
      me: this.me ? { id: this.me.id, name: this.me.name } : null,
      members: this.members,
      maxMembers: this.maxMembers,
      maxFileMb: this.maxFileMb,
      chat: this.chat,
      files: [...this.files.values()].map(({ localPath, ...f }) => ({ ...f, hasLocal: !!localPath })),
      uploads: [...this.uploads.values()],
      staged: [...this.staged.values()].map(({ path: _p, ...s }) => s),
    };
  }

  /** Coalesces rapid changes (e.g. transfer progress) into one update every 150 ms. */
  changed() {
    if (this.emitTimer) return;
    this.emitTimer = setTimeout(() => {
      this.emitTimer = null;
      this.emit("change");
    }, 150);
  }
}

async function uniquePath(dir: string, name: string) {
  const ext = path.extname(name);
  const base = path.basename(name, ext);
  for (let i = 1; ; i++) {
    const candidate = path.join(dir, i === 1 ? name : `${base} (${i})${ext}`);
    try { await fsp.access(candidate); } catch { return candidate; }
  }
}
