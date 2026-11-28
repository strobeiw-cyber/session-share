// Session Share relay server.
// Creates 7-character session codes, tracks up to 10 members per session,
// relays chat, and stores-and-forwards files between members.
import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { WebSocketServer } from "ws";
import { isAcceptedFile } from "./fileTypes.js";

const PORT = Number(process.env.PORT ?? 8787);
const DATA_DIR = path.resolve(process.env.DATA_DIR ?? "./data");
const MAX_FILE_MB = Number(process.env.MAX_FILE_MB ?? 500);
const MAX_MEMBERS = 10;
const CODE_LENGTH = 7;
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; // no I, L, O, 0, 1
const MEMBER_GRACE_MS = 2 * 60_000; // keep an offline member's slot this long
const SESSION_IDLE_MS = Number(process.env.SESSION_IDLE_MIN ?? 60) * 60_000;
const SESSION_MAX_MS = Number(process.env.SESSION_MAX_HOURS ?? 24) * 3_600_000;
const CHAT_HISTORY = 300;
const MAX_CHAT_LEN = 2000;
const MAX_NAME_LEN = 24;

/** @type {Map<string, Session>} */
const sessions = new Map();

/**
 * @typedef {{ id: string, name: string, token: string, ws: import("ws").WebSocket | null, lastSeen: number }} Member
 * @typedef {{ id: string, name: string, size: number, fromId: string, fromName: string, to: string, ts: number, path: string }} StoredFile
 * @typedef {{ code: string, createdAt: number, lastActive: number, members: Map<string, Member>, chat: any[], files: Map<string, StoredFile> }} Session
 */

// ---------- helpers ----------

function newCode() {
  for (;;) {
    let code = "";
    for (let i = 0; i < CODE_LENGTH; i++) code += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
    if (!sessions.has(code)) return code;
  }
}

const normalizeCode = (c) => String(c ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
const id = () => crypto.randomBytes(9).toString("base64url");

function cleanName(n) {
  const s = String(n ?? "").replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, MAX_NAME_LEN);
  return s;
}

function safeFileName(n) {
  const base = String(n ?? "").split(/[\\/]/).pop() ?? "";
  return base.replace(/[\u0000-\u001f\u007f<>:"|?*]/g, "_").slice(0, 200) || "file";
}

function json(res, status, body) {
  res.writeHead(status, {
    "content-type": "application/json",
    "access-control-allow-origin": "*",
  });
  res.end(JSON.stringify(body));
}

function publicMember(m) {
  return { id: m.id, name: m.name, online: !!m.ws };
}

function publicFile(f) {
  const { path: _p, ...rest } = f;
  return rest;
}

function canSee(file, memberId) {
  return file.to === "all" || file.to === memberId || file.fromId === memberId;
}

function send(ws, msg) {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(msg));
}

function broadcast(session, msg, filter = () => true) {
  for (const m of session.members.values()) if (filter(m)) send(m.ws, msg);
}

function authMember(session, req, url) {
  const memberId = req.headers["x-member-id"] ?? url.searchParams.get("member");
  const token = req.headers["x-member-token"] ?? url.searchParams.get("token");
  const m = session.members.get(String(memberId ?? ""));
  if (!m || !token) return null;
  const a = Buffer.from(m.token);
  const b = Buffer.from(String(token));
  return a.length === b.length && crypto.timingSafeEqual(a, b) ? m : null;
}

// Simple per-IP rate limiting for session creation and failed joins.
const buckets = new Map();
function rateLimited(key, limit, windowMs) {
  const now = Date.now();
  const b = buckets.get(key) ?? { count: 0, reset: now + windowMs };
  if (now > b.reset) { b.count = 0; b.reset = now + windowMs; }
  b.count++;
  buckets.set(key, b);
  return b.count > limit;
}
// Behind Cloudflare (e.g. a quick tunnel) the real address is in cf-connecting-ip.
const clientIp = (req) => String(req.headers["cf-connecting-ip"] ?? req.headers["x-forwarded-for"] ?? req.socket.remoteAddress ?? "").split(",")[0].trim();

async function removeSession(code) {
  const s = sessions.get(code);
  if (!s) return;
  sessions.delete(code);
  for (const m of s.members.values()) m.ws?.close(4000, "session ended");
  await fsp.rm(path.join(DATA_DIR, code), { recursive: true, force: true });
}

// ---------- HTTP ----------

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? "/", "http://x");
    const parts = url.pathname.split("/").filter(Boolean);

    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "access-control-allow-origin": "*",
        "access-control-allow-headers": "*",
        "access-control-allow-methods": "GET, POST, OPTIONS",
      });
      return res.end();
    }

    if (req.method === "GET" && url.pathname === "/health") {
      return json(res, 200, { ok: true, sessions: sessions.size, maxFileMb: MAX_FILE_MB });
    }

    // POST /api/sessions -> create a session
    if (req.method === "POST" && url.pathname === "/api/sessions") {
      if (rateLimited(`create:${clientIp(req)}`, 30, 3_600_000)) return json(res, 429, { error: "Too many sessions created. Try again later." });
      const code = newCode();
      sessions.set(code, { code, createdAt: Date.now(), lastActive: Date.now(), members: new Map(), chat: [], files: new Map() });
      return json(res, 201, { code });
    }

    // /api/sessions/:code/files[/:fileId]
    if (parts[0] === "api" && parts[1] === "sessions" && parts[3] === "files") {
      const session = sessions.get(normalizeCode(parts[2]));
      if (!session) return json(res, 404, { error: "Session not found" });
      const member = authMember(session, req, url);
      if (!member) return json(res, 403, { error: "Not a member of this session" });
      session.lastActive = Date.now();

      // Upload
      if (req.method === "POST" && parts.length === 4) {
        const name = safeFileName(url.searchParams.get("name"));
        const to = url.searchParams.get("to") ?? "all";
        if (!isAcceptedFile(name)) return json(res, 415, { error: `${name} is not a file type Ableton Live accepts` });
        if (to !== "all" && !session.members.has(to)) return json(res, 400, { error: "That person is no longer in the session" });
        const declared = Number(req.headers["x-file-size"] ?? req.headers["content-length"] ?? 0);
        const max = MAX_FILE_MB * 1024 * 1024;
        if (declared > max) return json(res, 413, { error: `Files are limited to ${MAX_FILE_MB} MB` });

        const fileId = id();
        const dir = path.join(DATA_DIR, session.code);
        await fsp.mkdir(dir, { recursive: true });
        const filePath = path.join(dir, fileId);
        let size = 0;
        try {
          await pipeline(
            req,
            async function* (source) {
              for await (const chunk of source) {
                size += chunk.length;
                if (size > max) throw Object.assign(new Error("too large"), { status: 413 });
                yield chunk;
              }
            },
            fs.createWriteStream(filePath),
          );
        } catch (err) {
          await fsp.rm(filePath, { force: true });
          if (!res.headersSent) json(res, err.status ?? 400, { error: err.status === 413 ? `Files are limited to ${MAX_FILE_MB} MB` : "Upload interrupted" });
          return;
        }
        if (!sessions.has(session.code)) { await fsp.rm(filePath, { force: true }); return json(res, 410, { error: "Session ended" }); }

        /** @type {StoredFile} */
        const file = { id: fileId, name, size, fromId: member.id, fromName: member.name, to, ts: Date.now(), path: filePath };
        session.files.set(fileId, file);
        broadcast(session, { type: "file", file: publicFile(file) }, (m) => canSee(file, m.id));
        return json(res, 201, { file: publicFile(file) });
      }

      // Download
      if (req.method === "GET" && parts.length === 5) {
        const file = session.files.get(parts[4]);
        if (!file || !canSee(file, member.id)) return json(res, 404, { error: "File not found" });
        res.writeHead(200, {
          "content-type": "application/octet-stream",
          "content-length": file.size,
          "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(file.name)}`,
        });
        await pipeline(fs.createReadStream(file.path), res).catch(() => {});
        return;
      }
    }

    json(res, 404, { error: "Not found" });
  } catch (err) {
    console.error(err);
    if (!res.headersSent) json(res, 500, { error: "Server error" });
  }
});

// ---------- WebSocket ----------
// Connect to /ws?code=XXXXXXX, then send {type:"hello", name, memberId?, token?}.

const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });

server.on("upgrade", (req, socket, head) => {
  const url = new URL(req.url ?? "/", "http://x");
  if (url.pathname !== "/ws") return socket.destroy();
  wss.handleUpgrade(req, socket, head, (ws) => onConnection(ws, req, normalizeCode(url.searchParams.get("code"))));
});

function onConnection(ws, req, code) {
  let session = null;
  let member = null;
  const helloTimer = setTimeout(() => ws.close(4001, "no hello"), 10_000);

  const fail = (errCode, message) => {
    send(ws, { type: "error", code: errCode, message });
    ws.close(4002, errCode);
  };

  ws.on("message", (raw) => {
    let msg;
    try { msg = JSON.parse(String(raw)); } catch { return; }

    if (!member) {
      if (msg.type !== "hello") return;
      clearTimeout(helloTimer);
      if (rateLimited(`join:${clientIp(req)}`, 60, 600_000)) return fail("rate_limited", "Too many attempts. Wait a few minutes.");
      session = sessions.get(code);
      if (!session) return fail("not_found", "No session with that code. Check the code and try again.");
      const name = cleanName(msg.name);
      if (!name) return fail("bad_name", "Pick a user name first.");

      const existing = msg.memberId ? session.members.get(String(msg.memberId)) : null;
      if (existing && existing.token === msg.token) {
        // Reconnect: take over the slot.
        existing.ws?.close(4003, "replaced");
        member = existing;
        member.ws = ws;
        if (member.name !== name) {
          member.name = name;
          broadcast(session, { type: "member_renamed", member: publicMember(member) }, (m) => m !== member);
        }
        broadcast(session, { type: "member_online", member: publicMember(member) }, (m) => m !== member);
      } else {
        if (session.members.size >= MAX_MEMBERS) return fail("full", `This session is full (${MAX_MEMBERS} people max).`);
        member = { id: id(), name, token: crypto.randomBytes(24).toString("base64url"), ws, lastSeen: Date.now() };
        session.members.set(member.id, member);
        broadcast(session, { type: "member_joined", member: publicMember(member) }, (m) => m !== member);
      }
      session.lastActive = Date.now();
      send(ws, {
        type: "welcome",
        code: session.code,
        you: { id: member.id, name: member.name, token: member.token },
        members: [...session.members.values()].map(publicMember),
        chat: session.chat,
        files: [...session.files.values()].filter((f) => canSee(f, member.id)).map(publicFile),
        maxMembers: MAX_MEMBERS,
        maxFileMb: MAX_FILE_MB,
      });
      return;
    }

    session.lastActive = Date.now();
    member.lastSeen = Date.now();

    if (msg.type === "chat") {
      const text = String(msg.text ?? "").slice(0, MAX_CHAT_LEN).trim();
      if (!text) return;
      const chat = { id: id(), fromId: member.id, fromName: member.name, text, ts: Date.now() };
      session.chat.push(chat);
      if (session.chat.length > CHAT_HISTORY) session.chat.shift();
      broadcast(session, { type: "chat", message: chat });
    } else if (msg.type === "rename") {
      const name = cleanName(msg.name);
      if (!name || name === member.name) return;
      member.name = name;
      broadcast(session, { type: "member_renamed", member: publicMember(member) });
    } else if (msg.type === "leave") {
      session.members.delete(member.id);
      broadcast(session, { type: "member_left", memberId: member.id });
      member.ws = null;
      member = null;
      ws.close(1000, "left");
    } else if (msg.type === "ping") {
      send(ws, { type: "pong" });
    }
  });

  ws.on("close", () => {
    clearTimeout(helloTimer);
    if (member && member.ws === ws) {
      member.ws = null;
      member.lastSeen = Date.now();
      broadcast(session, { type: "member_offline", member: publicMember(member) });
    }
  });
}

// ---------- cleanup ----------

setInterval(() => {
  const now = Date.now();
  for (const s of sessions.values()) {
    for (const m of s.members.values()) {
      if (!m.ws && now - m.lastSeen > MEMBER_GRACE_MS) {
        s.members.delete(m.id);
        broadcast(s, { type: "member_left", memberId: m.id });
      }
    }
    const empty = ![...s.members.values()].some((m) => m.ws);
    if ((empty && now - s.lastActive > SESSION_IDLE_MS) || now - s.createdAt > SESSION_MAX_MS) removeSession(s.code);
  }
  for (const [k, b] of buckets) if (now > b.reset) buckets.delete(k);
}, 30_000).unref();

await fsp.rm(DATA_DIR, { recursive: true, force: true });
await fsp.mkdir(DATA_DIR, { recursive: true });
server.listen(PORT, () => console.log(`Session Share relay listening on :${PORT} (max ${MAX_FILE_MB} MB per file)`));
