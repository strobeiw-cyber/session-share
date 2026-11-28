#!/usr/bin/env node
// One-step setup and launch for Session Share.
//
//   node start.mjs                 set everything up, start the local relay, run the extension
//   node start.mjs --package       same setup, then build session-share.ablx to share
//   node start.mjs --sdk <path>    use the SDK zip or folder at <path>
//   node start.mjs --live <path>   use this Live app (.app on Mac, .exe on Windows)
//   node start.mjs --no-relay      don't start a local relay (you use a hosted one)
//   node start.mjs --share         also put the relay online with a free Cloudflare quick
//                                  tunnel and build the .ablx, so people anywhere can test
//
// Steps: check Node → find the SDK packages → find Live → write .env →
// install dependencies → start the relay → launch the extension in Live.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline/promises";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const EXT = path.join(ROOT, "extension");
const SERVER = path.join(ROOT, "server");
const VENDOR = path.join(EXT, "vendor");
const SDK_FILES = ["ableton-extensions-sdk-1.0.0-beta.1.tgz", "ableton-extensions-cli-1.0.0-beta.1.tgz"];
const MIN_NODE = [24, 14, 1];
const RELAY_PORT = 8787;
const isWin = process.platform === "win32";
const isMac = process.platform === "darwin";

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const option = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };

const c = { bold: (s) => `\x1b[1m${s}\x1b[0m`, green: (s) => `\x1b[32m${s}\x1b[0m`, yellow: (s) => `\x1b[33m${s}\x1b[0m`, red: (s) => `\x1b[31m${s}\x1b[0m`, dim: (s) => `\x1b[2m${s}\x1b[0m` };
const SHARE = flag("--share");
const TOTAL = SHARE ? 7 : 6;
const step = (n, text) => console.log(`\n${c.bold(`[${n}/${TOTAL}]`)} ${text}`);
const ok = (text) => console.log(`  ${c.green("✓")} ${text}`);
const warn = (text) => console.log(`  ${c.yellow("!")} ${text}`);
function fail(text) {
  console.log(`\n  ${c.red("✗")} ${text}\n`);
  if (isMac || isWin) pauseBeforeExit();
  process.exit(1);
}
function pauseBeforeExit() {
  // Keeps a double-clicked window open long enough to read the error.
  if (process.stdin.isTTY) spawnSync(isWin ? "cmd" : "sh", isWin ? ["/c", "pause"] : ["-c", "read -p 'Press Return to close…' _"], { stdio: "inherit" });
}

const run = (cmd, cmdArgs, cwd) =>
  spawnSync(cmd, cmdArgs, { cwd, stdio: "inherit", shell: isWin }).status === 0;

// One shared reader, so no typed or dragged-in input is lost between questions.
let lines = null;
async function ask(question) {
  process.stdout.write(question);
  if (!lines) lines = readline.createInterface({ input: process.stdin, terminal: false })[Symbol.asyncIterator]();
  const { value, done } = await lines.next();
  return done ? "" : String(value).trim();
}

console.log(c.bold("\nSession Share: setup and launch"));

// ---------- 1. Node ----------
step(1, "Checking Node.js");
const nodeVersion = process.versions.node.split(".").map(Number);
const newEnough = nodeVersion[0] > MIN_NODE[0] || (nodeVersion[0] === MIN_NODE[0] && (nodeVersion[1] > MIN_NODE[1] || (nodeVersion[1] === MIN_NODE[1] && nodeVersion[2] >= MIN_NODE[2])));
if (!newEnough) fail(`Node.js ${MIN_NODE.join(".")} or newer is needed (you have ${process.versions.node}). Install the LTS from https://nodejs.org and run this again.`);
ok(`Node.js ${process.versions.node}`);

// ---------- 2. SDK packages ----------
step(2, "Finding the Ableton Extensions SDK");
const haveVendor = () => SDK_FILES.every((f) => fs.existsSync(path.join(VENDOR, f)));

function copyFromFolder(dir) {
  // The packages sit at the top of the extracted SDK folder.
  const found = SDK_FILES.map((f) => findFile(dir, f, 3));
  if (found.some((p) => !p)) return false;
  fs.mkdirSync(VENDOR, { recursive: true });
  found.forEach((p, i) => fs.copyFileSync(p, path.join(VENDOR, SDK_FILES[i])));
  return true;
}

function findFile(dir, name, depth) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return null; }
  for (const e of entries) if (e.isFile() && e.name === name) return path.join(dir, e.name);
  if (depth <= 0) return null;
  for (const e of entries) {
    if (e.isDirectory() && !e.name.startsWith(".") && e.name !== "node_modules" && e.name !== "__MACOSX") {
      const hit = findFile(path.join(dir, e.name), name, depth - 1);
      if (hit) return hit;
    }
  }
  return null;
}

// A path dragged into Terminal arrives quoted or backslash-escaped, e.g.
// /Users/me/Downloads/extensions-sdk-1.0.0-beta.1\ \(1\).zip
function cleanDroppedPath(raw) {
  let p = raw.trim();
  if (/^file:\/\//.test(p)) p = decodeURIComponent(p.replace(/^file:\/\//, ""));
  if ((p.startsWith("'") && p.endsWith("'")) || (p.startsWith('"') && p.endsWith('"'))) p = p.slice(1, -1);
  else if (!isWin) p = p.replace(/\\(.)/g, "$1");
  if (p.startsWith("~")) p = path.join(os.homedir(), p.slice(1));
  return p.trim();
}

// Says why a dropped SDK path didn't work, instead of a generic error.
function explainSdkProblem(p) {
  if (!p) return "Nothing was entered. Drag the file into this window, then press Return.";
  try { fs.accessSync(p, fs.constants.R_OK); } catch (e) {
    if (e.code === "ENOENT") return `There's no file at: ${p}`;
    return `macOS won't let Terminal read that file (${e.code}). Allow it in System Settings → Privacy & Security → Files and Folders (or Full Disk Access) for Terminal, or move the zip to this project folder and run again.`;
  }
  if (fs.statSync(p).isFile() && !p.toLowerCase().endsWith(".zip")) return "That's not a .zip file. Drag the extensions-sdk .zip, or the folder you unzipped it into.";
  const where = fs.statSync(p).isDirectory() ? p : "the zip";
  return `${where} doesn't contain ${SDK_FILES.join(" and ")}. This project needs SDK 1.0.0-beta.1. If you have a newer SDK, update the version numbers in start.mjs and extension/package.json.`;
}

function useSdk(p) {
  if (!fs.existsSync(p)) return false;
  if (fs.statSync(p).isDirectory()) return copyFromFolder(p);
  if (p.endsWith(".zip")) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ableton-sdk-"));
    // tar handles zip files on Windows 10+ and macOS.
    const extracted = isWin ? run("tar", ["-xf", p, "-C", tmp]) : run("unzip", ["-q", "-o", p, "-d", tmp]);
    return extracted && copyFromFolder(tmp);
  }
  return false;
}

if (haveVendor()) {
  ok("SDK packages already in extension/vendor");
} else {
  const explicit = option("--sdk") && cleanDroppedPath(option("--sdk"));
  const home = os.homedir();
  const searchDirs = [path.dirname(ROOT), ROOT, path.join(home, "Downloads"), path.join(home, "Desktop"), path.join(home, "Documents")];
  const candidates = explicit ? [path.resolve(explicit)] : searchDirs.flatMap((d) => {
    try {
      return fs.readdirSync(d)
        .filter((n) => /^(\d+-)?extensions-sdk-.*(\.zip)?$/i.test(n))
        .map((n) => path.join(d, n))
        .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
    } catch { return []; }
  });
  const used = candidates.find((p) => useSdk(p));
  if (!used) {
    let manual = "";
    for (let attempt = 1; ; attempt++) {
      manual = cleanDroppedPath(await ask("  Couldn't find the SDK. Drag the extensions-sdk zip (or its unzipped folder) into this window, then press Return:\n  > "));
      if (useSdk(manual)) break;
      warn(explainSdkProblem(manual));
      if (attempt >= 3) fail("Still couldn't use the SDK. Try running: node start.mjs --sdk \"/full/path/to/extensions-sdk.zip\"");
    }
    ok(`Copied SDK packages from ${manual}`);
  } else {
    ok(`Copied SDK packages from ${used}`);
  }
}

// ---------- 3. Live ----------
step(3, "Finding Ableton Live");
const envPath = path.join(EXT, ".env");
const currentEnv = fs.existsSync(envPath) ? fs.readFileSync(envPath, "utf8") : "";
const currentLive = /EXTENSION_HOST_PATH=(.+)/.exec(currentEnv)?.[1]?.trim();

function findLiveInstalls() {
  const found = [];
  if (isMac) {
    for (const dir of ["/Applications", path.join(os.homedir(), "Applications")]) {
      try { for (const n of fs.readdirSync(dir)) if (/^Ableton Live.*\.app$/i.test(n)) found.push(path.join(dir, n)); } catch { /* none */ }
    }
  } else if (isWin) {
    const base = "C:\\ProgramData\\Ableton";
    try {
      for (const n of fs.readdirSync(base)) {
        const prog = path.join(base, n, "Program");
        try { for (const exe of fs.readdirSync(prog)) if (/^Ableton Live.*\.exe$/i.test(exe)) found.push(path.join(prog, exe)); } catch { /* none */ }
      }
    } catch { /* none */ }
  }
  // Betas and newer versions first: they're the ones with Extensions.
  const score = (p) => (/beta/i.test(p) ? 1000 : 0) + Number(/Live (\d+)/i.exec(p)?.[1] ?? 0);
  return found.sort((a, b) => score(b) - score(a));
}

let livePath = option("--live");
if (!livePath && currentLive && fs.existsSync(currentLive)) livePath = currentLive;
if (!livePath) {
  const installs = findLiveInstalls();
  if (installs.length === 1) livePath = installs[0];
  else if (installs.length > 1) {
    console.log("  Found these copies of Live:");
    installs.forEach((p, i) => console.log(`    ${i + 1}) ${p}${i === 0 ? c.dim("  (suggested)") : ""}`));
    const pick = await ask(`  Which one has Extensions (the beta)? [1-${installs.length}, Return = 1]: `);
    livePath = installs[(Number(pick) || 1) - 1] ?? installs[0];
  } else {
    livePath = cleanDroppedPath(await ask("  Couldn't find Live. Drag the Ableton Live app into this window and press Return:\n  > "));
  }
}
if (!livePath || !fs.existsSync(livePath)) fail(`Can't find Live at "${livePath}".`);
fs.writeFileSync(envPath, `# Written by start.mjs\nEXTENSION_HOST_PATH=${livePath}\n`);
ok(`Using ${livePath}`);

// ---------- 4. Dependencies ----------
step(4, "Installing dependencies (first run takes a minute)");
function install(dir, label) {
  const marker = path.join(dir, "node_modules", ".package-lock.json");
  const pkg = path.join(dir, "package.json");
  if (fs.existsSync(marker) && fs.statSync(marker).mtimeMs >= fs.statSync(pkg).mtimeMs) {
    ok(`${label}: already installed`);
    return;
  }
  if (!run("npm", ["install", "--no-audit", "--no-fund", "--loglevel=error"], dir)) fail(`npm install failed in ${label}.`);
  ok(`${label}: installed`);
}
install(SERVER, "relay server");
install(EXT, "extension");

// ---------- package-only mode ----------
if (flag("--package")) {
  step(5, "Building session-share.ablx");
  if (!run("npm", ["run", "package"], EXT)) fail("Packaging failed.");
  const ablx = fs.readdirSync(EXT).find((n) => n.endsWith(".ablx"));
  ok(`Built ${ablx ? path.join(EXT, ablx) : "the .ablx file"}. Install it by dropping it on Live's Settings → Extensions page.`);
  step(6, "Done");
  process.exit(0);
}

// ---------- 5. Relay ----------
step(5, "Starting the relay server");
let relay = null;
if (flag("--no-relay")) {
  ok("Skipped. Enter your hosted relay's address in the Session Share window.");
} else {
  const busy = await fetch(`http://localhost:${RELAY_PORT}/health`).then((r) => r.ok).catch(() => false);
  if (busy) {
    ok(`A relay is already running on port ${RELAY_PORT}`);
  } else {
    relay = spawn(process.execPath, ["server.js"], { cwd: SERVER, env: { ...process.env, PORT: String(RELAY_PORT) }, stdio: ["ignore", "pipe", "pipe"] });
    relay.stderr.on("data", (d) => process.stderr.write(c.dim(`  [relay] ${d}`)));
    const up = await new Promise((resolve) => {
      const t = setTimeout(() => resolve(false), 8000);
      relay.stdout.on("data", (d) => { if (String(d).includes("listening")) { clearTimeout(t); resolve(true); } });
      relay.on("exit", () => { clearTimeout(t); resolve(false); });
    });
    if (!up) fail(`The relay didn't start. Is something else using port ${RELAY_PORT}?`);
    ok(`Relay running at http://localhost:${RELAY_PORT}`);
    const lan = Object.values(os.networkInterfaces()).flat().find((i) => i && i.family === "IPv4" && !i.internal)?.address;
    if (lan) warn(`People on your Wi-Fi can use server address http://${lan}:${RELAY_PORT}`);
    if (!SHARE) warn("For people elsewhere, run with --share, or host the server/ folder online (see README).");
  }
}

// ---------- (--share) tunnel + .ablx ----------
let tunnel = null;
if (SHARE) {
  if (flag("--no-relay")) fail("--share needs the local relay, so it can't be combined with --no-relay.");
  step(6, "Putting the relay online and building the file for testers");

  // 1. The installable extension.
  if (!run("npm", ["run", "package", "--silent"], EXT)) fail("Building the .ablx failed.");
  const built = fs.readdirSync(EXT).filter((n) => n.endsWith(".ablx")).map((n) => path.join(EXT, n)).sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];
  if (!built) fail("Couldn't find the built .ablx file.");
  const ablx = path.join(ROOT, "Session-Share.ablx");
  fs.copyFileSync(built, ablx);
  ok(`Built ${ablx}`);

  // 2. A public https address for the relay.
  const cloudflared = await getCloudflared();
  tunnel = spawn(cloudflared, ["tunnel", "--no-autoupdate", "--url", `http://localhost:${RELAY_PORT}`], { stdio: ["ignore", "pipe", "pipe"] });
  const publicUrl = await new Promise((resolve) => {
    const t = setTimeout(() => resolve(null), 45_000);
    const scan = (d) => { const m = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/.exec(String(d)); if (m) { clearTimeout(t); resolve(m[0]); } };
    tunnel.stdout.on("data", scan);
    tunnel.stderr.on("data", scan);
    tunnel.on("exit", () => { clearTimeout(t); resolve(null); });
  });
  if (!publicUrl) { relay?.kill(); fail("Couldn't open a Cloudflare tunnel. Check your internet connection and try again."); }

  // The address can take a few seconds to start working.
  let reachable = false;
  for (let i = 0; i < 20 && !reachable; i++) {
    reachable = await fetch(`${publicUrl}/health`).then((r) => r.ok).catch(() => false);
    if (!reachable) await new Promise((r) => setTimeout(r, 2000));
  }
  if (reachable) ok(`Relay is online at ${c.bold(publicUrl)}`);
  else warn(`Tunnel opened at ${publicUrl}, but it isn't answering yet. It usually starts working within a minute.`);

  const post = [
    "**Session Share test – share files + chat between computers running Ableton Live**",
    "",
    "Needs Live Suite with Extensions (12.4.5 beta or later, or the Live 13 beta).",
    "1. Download the attached **Session-Share.ablx** and drop it onto Live → Settings → Extensions. Keep **Developer Mode OFF** there.",
    "2. In Live, right-click any track or clip → **Session Share…**",
    `3. Set **Server** to: ${publicUrl}  → click Save`,
    "4. Enter a user name, type the session code below, click **Join**.",
    "",
    "Session code: (paste it here after you click Create)",
    "",
    "Only works while I'm online. Unofficial community project, not made by Ableton.",
  ].join("\n");
  const postPath = path.join(ROOT, "discord-post.txt");
  fs.writeFileSync(postPath, post + "\n");
  console.log(`\n  ${c.bold("Post this in Discord")} (also saved to discord-post.txt) and attach Session-Share.ablx:\n`);
  console.log(post.split("\n").map((l) => "    " + l).join("\n"));
  console.log(c.dim(`\n  The address changes every time you run --share, so post the new one each time.`));
  if (isMac) spawn("open", ["-R", ablx], { detached: true, stdio: "ignore" }).unref();
}

async function getCloudflared() {
  const onPath = spawnSync(isWin ? "where" : "which", ["cloudflared"], { encoding: "utf8" });
  if (onPath.status === 0) return onPath.stdout.split(/\r?\n/)[0].trim();
  const tools = path.join(ROOT, ".tools");
  const exe = path.join(tools, isWin ? "cloudflared.exe" : "cloudflared");
  if (fs.existsSync(exe)) return exe;
  const arch = process.arch === "arm64" ? "arm64" : "amd64";
  const asset = isMac ? `cloudflared-darwin-${arch}.tgz` : isWin ? "cloudflared-windows-amd64.exe" : `cloudflared-linux-${arch}`;
  console.log(c.dim(`  Downloading Cloudflare's tunnel tool (${asset}, one time only)…`));
  const res = await fetch(`https://github.com/cloudflare/cloudflared/releases/latest/download/${asset}`).catch(() => null);
  if (!res?.ok) fail("Couldn't download cloudflared. Install it yourself (on a Mac: brew install cloudflared) and run this again.");
  fs.mkdirSync(tools, { recursive: true });
  const data = Buffer.from(await res.arrayBuffer());
  if (asset.endsWith(".tgz")) {
    const tgz = path.join(tools, asset);
    fs.writeFileSync(tgz, data);
    if (!run("tar", ["-xzf", tgz, "-C", tools])) fail("Couldn't unpack cloudflared.");
    fs.rmSync(tgz);
  } else {
    fs.writeFileSync(exe, data);
  }
  if (!isWin) fs.chmodSync(exe, 0o755);
  ok("Downloaded cloudflared");
  return exe;
}

// ---------- 6. Extension ----------
step(TOTAL, "Launching the extension in Live");
console.log(`  Before continuing, make sure that:
    • ${c.bold("Live is open")}
    • ${c.bold("Settings → Extensions → Developer Mode")} is turned on`);
await ask("  Press Return when ready… ");

const ext = spawn("npm", ["start"], { cwd: EXT, stdio: "inherit", shell: isWin });
console.log(c.dim("\n  In Live, right-click any track, clip or scene → Session Share…\n  Press Ctrl+C here to stop.\n"));

const shutdown = () => { tunnel?.kill(); relay?.kill(); ext.kill(); };
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
ext.on("exit", (code) => {
  tunnel?.kill();
  relay?.kill();
  if (code && code !== 130) {
    console.log(c.red(`\n  The extension stopped (exit code ${code}). Check that Developer Mode is on, then run this again.`));
    pauseBeforeExit();
  }
  process.exit(code ?? 0);
});
