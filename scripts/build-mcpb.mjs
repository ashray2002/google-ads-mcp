// Builds google-ads-mcp-<version>.mcpb: a one-click install for Claude Desktop
// and other clients that support MCP bundles. Prints the file name and SHA-256.
import { build } from "esbuild";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";

const manifest = JSON.parse(readFileSync("mcpb/manifest.json", "utf8"));
const pkg = JSON.parse(readFileSync("package.json", "utf8"));
if (manifest.version !== pkg.version) throw new Error(`manifest ${manifest.version} != package.json ${pkg.version}`);

rmSync("build/mcpb", { recursive: true, force: true });
mkdirSync("build/mcpb/server", { recursive: true });
await build({
  entryPoints: ["src/stdio.ts"],
  outfile: "build/mcpb/server/index.js",
  bundle: true,
  platform: "node",
  target: "node20",
  format: "cjs",
  legalComments: "none",
});
cpSync("mcpb/manifest.json", "build/mcpb/manifest.json");
cpSync("LICENSE", "build/mcpb/LICENSE");
writeFileSync("build/mcpb/README.md", readFileSync("README.md"));

const file = `build/google-ads-mcp-${manifest.version}.mcpb`;
execFileSync("npx", ["--no-install", "mcpb", "validate", "build/mcpb/manifest.json"], { stdio: "inherit" });
execFileSync("npx", ["--no-install", "mcpb", "pack", "build/mcpb", file], { stdio: "inherit" });
const sha = createHash("sha256").update(readFileSync(file)).digest("hex");
console.log(JSON.stringify({ file, sha256: sha }));
