import { createHash } from "node:crypto";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  assertPluginManifestSafety,
  desktopCodePluginSchema,
  toPluginDescriptor,
} from "@bitsentry/plugin-sdk";
import * as esbuild from "esbuild";

const require = createRequire(import.meta.url);
const rootDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const buildDir = path.join(rootDir, "build");
const bundlePath = path.join(buildDir, "outline.plugin.js");

await mkdir(buildDir, { recursive: true });
await esbuild.build({
  entryPoints: [path.join(rootDir, "src", "plugin.ts")],
  outfile: bundlePath,
  bundle: true,
  platform: "node",
  format: "cjs",
  target: ["node22"],
  sourcemap: false,
  legalComments: "none",
  logLevel: "silent",
});

const tempDir = await mkdtemp(path.join(os.tmpdir(), "outline-plugin-smoke-"));
let rawPlugin;
try {
  const isolatedArtifactPath = path.join(tempDir, "outline.plugin.js");
  await copyFile(bundlePath, isolatedArtifactPath);
  rawPlugin = require(isolatedArtifactPath).plugin;
} finally {
  await rm(tempDir, { recursive: true, force: true });
}

const plugin = desktopCodePluginSchema.parse(rawPlugin);
const metadata = JSON.parse(
  await readFile(path.join(rootDir, "package.json"), "utf8"),
);
if (plugin.version !== metadata.version) {
  throw new Error("Plugin and package versions differ");
}
const descriptor = toPluginDescriptor(plugin);
assertPluginManifestSafety(descriptor);
for (const verb of ["create", "get", "update", "delete"]) {
  if (!plugin.actions.some((action) => action.id.startsWith(`${verb}_`))) {
    throw new Error(`Missing CRUD action: ${verb}`);
  }
}

const artifact = await readFile(bundlePath);
const artifactName = `${plugin.id}.plugin.js`;
await writeFile(
  path.join(buildDir, "descriptor.json"),
  JSON.stringify(descriptor, null, 2) + "\n",
);
await writeFile(
  path.join(buildDir, "index.yaml"),
  `plugins:\n  ${plugin.id}:\n    description: ${JSON.stringify(plugin.description)}\n    artifactUrl: "./${artifactName}"\n`,
);
await writeFile(
  path.join(buildDir, "checksums.sha256"),
  `${createHash("sha256").update(artifact).digest("hex")}  ${artifactName}\n`,
);
process.stdout.write(
  `Validated standalone bundle and built build/${artifactName}\n`,
);
