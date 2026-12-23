/**
 * `bun server/pull.ts [preset]`: downloads a preset's model with visible progress.
 * Without a name it takes the default preset. Skips a model that is already there.
 */
import fs from "node:fs";
import path from "node:path";
import { loadConfig } from "./config";
import { flattenGgufs, parsePresetModels, resolveHfBin, resolvePresetPath } from "./llama-client";

const cfg = loadConfig();
const presets = parsePresetModels(fs.readFileSync(cfg.modelsIniPath, "utf-8"));
const id = process.argv[2] ?? [...presets].find(([, p]) => p.isDefault)?.[0];
const preset = id ? presets.get(id) : undefined;
if (!preset?.path) {
  console.error(`ERROR: no preset "${id ?? "main"}" in ${cfg.modelsIniPath}`);
  process.exit(1);
}
const file = resolvePresetPath(cfg.modelsIniPath, preset.path);
if (fs.existsSync(file)) {
  console.log(`${id} is already downloaded: ${file}`);
  process.exit(0);
}
if (!preset.download?.repo || !preset.download.include) {
  console.error(`ERROR: preset "${id}" has no download source in ${cfg.modelsIniPath}`);
  process.exit(1);
}
const dir = path.dirname(file);
fs.mkdirSync(dir, { recursive: true });
const proc = Bun.spawn(
  [resolveHfBin(cfg), "download", preset.download.repo, "--include", preset.download.include, "--local-dir", dir],
  { stdout: "inherit", stderr: "inherit" }
);
if ((await proc.exited) !== 0) {
  console.error("ERROR: the download failed. Run the same command again to resume it.");
  process.exit(1);
}
flattenGgufs(dir);
if (!fs.existsSync(file)) {
  console.error(`ERROR: the download finished, but ${file} is missing.`);
  process.exit(1);
}
console.log(`Downloaded ${id}: ${file}`);
