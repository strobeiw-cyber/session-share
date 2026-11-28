import * as esbuild from "esbuild";
import * as fs from "node:fs";

const manifest = JSON.parse(fs.readFileSync("manifest.json", "utf8"));
const production = process.argv.includes("--production");

// Live's extension host doesn't provide every global that Node normally does
// (for example URL). Pull them from Node's built-in modules so the bundled code
// and its libraries always find them.
const polyfills = [
  `var URL = globalThis.URL || require("node:url").URL;`,
  `var URLSearchParams = globalThis.URLSearchParams || require("node:url").URLSearchParams;`,
  `var Buffer = globalThis.Buffer || require("node:buffer").Buffer;`,
  `var TextEncoder = globalThis.TextEncoder || require("node:util").TextEncoder;`,
  `var TextDecoder = globalThis.TextDecoder || require("node:util").TextDecoder;`,
  `var setImmediate = globalThis.setImmediate || require("node:timers").setImmediate;`,
  `var clearImmediate = globalThis.clearImmediate || require("node:timers").clearImmediate;`,
  `var queueMicrotask = globalThis.queueMicrotask || ((fn) => Promise.resolve().then(fn));`,
].join("\n");

await esbuild.build({
  entryPoints: ["src/extension.ts"],
  outfile: manifest.entry,
  bundle: true,
  format: "cjs",
  platform: "node",
  sourcesContent: false,
  logLevel: "info",
  minify: production,
  sourcemap: !production,
  loader: { ".html": "text" },
  banner: { js: polyfills },
});
