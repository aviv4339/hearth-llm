import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  GpuInfo,
  GpuTelemetry,
  IniValidationIssue,
  LlamaModelInfo,
} from "../shared/types";
import type { RuntimeConfig } from "./config";

export function validateModelsIni(content: string): IniValidationIssue[] {
  const issues: IniValidationIssue[] = [];
  const lines = content.split(/\r?\n/);
  let currentSection = "";
  const sectionFlags = new Map<
    string,
    { flashAttnOff?: boolean; cacheVQuant?: { line: number; value: string } }
  >();

  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    const stripped = lines[i].trim();
    if (!stripped || stripped.startsWith(";") || stripped.startsWith("#")) {
      continue;
    }
    const secMatch = /^\[([^\]]+)\]$/.exec(stripped);
    if (secMatch) {
      currentSection = secMatch[1].trim();
      if (!sectionFlags.has(currentSection)) {
        sectionFlags.set(currentSection, {});
      }
      continue;
    }
    const eq = stripped.indexOf("=");
    if (eq === -1) continue;
    const key = stripped.slice(0, eq).trim().toLowerCase();
    const val = stripped.slice(eq + 1).trim();

    if (key === "default-model") {
      issues.push({
        level: "error",
        line: lineNo,
        message:
          "`default-model` is not a valid llama-server preset key. Use `load-on-startup = true` instead.",
      });
    }
    if (key === "models-max") {
      issues.push({
        level: "error",
        line: lineNo,
        message:
          "`models-max` is ignored inside models.ini (llama.cpp#18939). It is a llama-server command-line option.",
      });
    }
    if (key === "load-mode") {
      issues.push({
        level: "error",
        line: lineNo,
        message:
          "`load-mode` is not a valid llama-server flag. Use `no-mmap = true` or `lazy-mode = auto`.",
      });
    }
    if (key === "version" && !currentSection) {
      issues.push({
        level: "warn",
        line: lineNo,
        message:
          "`version = 1` triggers a cosmetic phantom `default` model entry in /models (llama.cpp#18428). Safe to omit.",
      });
    }
    if (key === "parallel" && Number(val) > 1) {
      issues.push({
        level: "warn",
        line: lineNo,
        message: `parallel = ${val} multiplies KV cache VRAM by ${val}× and can overflow a 16 GB GPU. Keep parallel = 1 for single-user serving.`,
      });
    }
    if (currentSection) {
      const rec = sectionFlags.get(currentSection)!;
      if (
        (key === "flash-attn" || key === "fa") &&
        (val.toLowerCase() === "off" || val === "0" || val.toLowerCase() === "false")
      ) {
        rec.flashAttnOff = true;
      }
      if (
        key === "cache-type-v" &&
        val.toLowerCase() !== "f16" &&
        val.toLowerCase() !== "f32"
      ) {
        rec.cacheVQuant = { line: lineNo, value: val };
      }
    }
  }

  for (const [sec, rec] of sectionFlags) {
    if (rec.flashAttnOff && rec.cacheVQuant) {
      issues.push({
        level: "error",
        line: rec.cacheVQuant.line,
        message: `Section [${sec}] disables flash-attn while setting cache-type-v = ${rec.cacheVQuant.value}. Quantized V-cache requires Flash Attention — use f16 or remove cache-type-v.`,
      });
    }
  }

  return issues;
}

interface PresetInfo {
  path?: string;
  isDefault?: boolean;
  download?: { repo?: string; include?: string };
}

/**
 * omp clients address `home-gpu/main`. The router alias of that name sits on exactly one
 * preset, so changing or removing models never means editing omp roles.
 */
const DEFAULT_ALIAS = "main";

/** Moves the default alias (and the single startup preload) to `model`. */
function withDefaultPreset(content: string, model: string): string {
  const out: string[] = [];
  for (const line of content.split(/\r?\n/)) {
    if (/^\s*(alias\s*=\s*main|load-on-startup\s*=.*)\s*$/i.test(line)) continue;
    out.push(line);
    if (/^\s*\[(.+)\]\s*$/.exec(line)?.[1].trim() === model) {
      out.push(`alias = ${DEFAULT_ALIAS}`, "load-on-startup = true");
    }
  }
  return out.join(content.includes("\r\n") ? "\r\n" : "\n");
}

interface DownloadTaskState {
  status: "downloading" | "error";
  totalBytes?: number;
  transferredBytes: number;
  writtenBytes: number;
  bytesPerSec?: number;
  transferDone?: boolean;
  updatedAt: number;
  error?: string;
}

const UNIT_POWER: Record<string, number> = { "": 0, k: 1, M: 2, G: 3, T: 4 };

function tqdmBytes(value: string, unit: string): number {
  return Math.round(Number(value) * 1000 ** UNIT_POWER[unit]);
}

/**
 * Reads one `hf download` progress line. Network bytes ("Downloading bytes") advance
 * continuously; bytes written to disk ("Reconstructing") arrive in bursts minutes apart,
 * so file sizes on disk make a healthy download look frozen.
 */
export function parseHfProgress(line: string): {
  transferredBytes?: number;
  writtenBytes?: number;
  bytesPerSec?: number;
  transferDone?: boolean;
} | null {
  const kind = /^(Downloading bytes|Download complete|Reconstructing|Reconstruction complete)/.exec(line)?.[1];
  if (!kind) return null;
  const tail = line.slice(line.lastIndexOf("|") + 1);
  if (kind.startsWith("Reconstruct")) {
    const written = /([\d.]+)([kMGT]?)B\s*\//.exec(tail);
    return written ? { writtenBytes: tqdmBytes(written[1], written[2]) } : null;
  }
  const bytes = /([\d.]+)([kMGT]?)B(?!\/)/.exec(tail);
  if (!bytes) return null;
  const rate = /([\d.]+)([kMGT]?)B\/s/.exec(tail);
  return {
    transferredBytes: tqdmBytes(bytes[1], bytes[2]),
    bytesPerSec: rate ? tqdmBytes(rate[1], rate[2]) : undefined,
    transferDone: kind === "Download complete",
  };
}

export function parsePresetModels(content: string): Map<string, PresetInfo> {
  const presets = new Map<string, PresetInfo>();
  let current = "";
  for (const raw of content.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith(";") || line.startsWith("#")) {
      // Optional web-app download metadata lives in comments so llama.cpp ignores it:
      //   ; download-repo = unsloth/Qwen4-35B-A3B-GGUF
      //   ; download-include = *UD-IQ2_S*
      if (!current || current === "*") continue;
      const m = /^[;#]\s*download-(repo|include)\s*=\s*(.+)$/i.exec(line);
      if (!m) continue;
      const rec = presets.get(current);
      if (!rec) continue;
      rec.download ??= {};
      if (m[1].toLowerCase() === "repo") rec.download.repo = m[2].trim();
      else rec.download.include = m[2].trim();
      continue;
    }
    const sec = /^\[(.+)\]$/.exec(line);
    if (sec) {
      current = sec[1].trim();
      if (current !== "*" && !presets.has(current)) presets.set(current, {});
      continue;
    }
    if (!current || current === "*") continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim().toLowerCase();
    let val = line.slice(eq + 1).trim();
    if (key === "alias" && val.split(",").some((a) => a.trim() === DEFAULT_ALIAS)) {
      presets.get(current)!.isDefault = true;
    }
    if (key !== "model") continue;
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (val) presets.get(current)!.path = val;
  }
  return presets;
}

export function resolvePresetPath(iniPath: string, modelPath: string): string {
  return path.isAbsolute(modelPath)
    ? modelPath
    : path.resolve(path.dirname(iniPath), modelPath);
}

function globToRegExp(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`);
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GiB`;
  if (bytes >= 1024 ** 2) return `${Math.round(bytes / 1024 ** 2)} MiB`;
  return `${bytes} B`;
}

/** One row per card from the `--format=csv,noheader,nounits` query in `getGpuTelemetry`. */
export function parseNvidiaSmiCsv(out: string): GpuInfo[] {
  const num = (v?: string) => {
    if (!v || v === "[N/A]") return undefined;
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined;
  };
  return out
    .trim()
    .split(/\r?\n/)
    .map((line) => {
      const p = line.split(",").map((s) => s.trim());
      return {
        name: p[0],
        driverVersion: p[1],
        memoryUsedMiB: num(p[2]),
        memoryTotalMiB: num(p[3]),
        utilizationPct: num(p[4]),
        temperatureC: num(p[5]),
        powerDrawW: num(p[6]),
        powerLimitW: num(p[7]),
        fanSpeedPct: num(p[8]),
        pstate: p[9],
      };
    });
}

/** `hf` is often installed in ~/.local/bin, which services do not have on PATH. */
export function resolveHfBin(cfg: RuntimeConfig): string {
  if (cfg.hfBin !== "hf") return cfg.hfBin;
  const candidate = path.join(os.homedir(), ".local", "bin", process.platform === "win32" ? "hf.exe" : "hf");
  return fs.existsSync(candidate) ? candidate : cfg.hfBin;
}

export function flattenGgufs(rootDir: string): void {
  const move = (dir: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name === ".cache") continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        move(full);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".gguf")) {
        // hf mirrors the repo's subdirectory layout (e.g. UD-IQ2_S\*.gguf); flatten it so
        // models.ini's `model = <targetDir>\<file>.gguf` path resolves after download.
        const dest = path.join(rootDir, entry.name);
        if (path.resolve(full) !== path.resolve(dest)) {
          if (fs.existsSync(dest)) fs.rmSync(dest, { force: true });
          fs.renameSync(full, dest);
        }
      }
    }
  };
  move(rootDir);
}

function clientError(message: string, status = 400): Error & { status: number } {
  return Object.assign(new Error(message), { status });
}

export class LlamaClient {
  private hfSizeCache = new Map<string, { size?: number; at: number }>();
  private downloadStates = new Map<string, DownloadTaskState>();
  private activeDownloadModel: string | null = null;

  constructor(private getConfig: () => RuntimeConfig) {}

  private headers(extra?: Record<string, string>): Record<string, string> {
    const cfg = this.getConfig();
    const h: Record<string, string> = { ...(extra ?? {}) };
    if (cfg.llamaApiKey) {
      h.Authorization = `Bearer ${cfg.llamaApiKey}`;
    }
    return h;
  }

  private readPresets(): Map<string, PresetInfo> {
    const iniPath = this.getConfig().modelsIniPath;
    try {
      if (!fs.existsSync(iniPath)) return new Map();
      return parsePresetModels(fs.readFileSync(iniPath, "utf-8"));
    } catch {
      return new Map();
    }
  }

  private dirBytes(dir: string, ggufOnly = false): number {
    let total = 0;
    try {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          total += this.dirBytes(full, ggufOnly);
        } else if (
          entry.isFile() &&
          (!ggufOnly || entry.name.toLowerCase().endsWith(".gguf"))
        ) {
          try {
            total += fs.statSync(full).size;
          } catch {
            // file disappeared mid-scan
          }
        }
      }
    } catch {
      // directory does not exist yet
    }
    return total;
  }

  private getFreeBytes(dir: string): number | undefined {
    try {
      const st = fs.statfsSync(dir);
      return Number(st.bavail) * Number(st.bsize);
    } catch {
      return undefined;
    }
  }

  private async getDownloadSize(
    repo: string,
    include: string
  ): Promise<number | undefined> {
    const key = `${repo}::${include}`;
    const hit = this.hfSizeCache.get(key);
    const ttl = hit?.size !== undefined ? 6 * 3600_000 : 5 * 60_000;
    if (hit && Date.now() - hit.at < ttl) return hit.size;
    try {
      const res = await fetch(
        `https://huggingface.co/api/models/${repo}/tree/main?recursive=true`,
        {
          headers: { "User-Agent": "hearth-llm-webapp" },
          signal: AbortSignal.timeout(5000),
        }
      );
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const entries = (await res.json()) as Array<{
        type?: string;
        path: string;
        size?: number;
        lfs?: { size?: number };
      }>;
      const re = globToRegExp(include);
      let total = 0;
      let matched = 0;
      for (const e of entries) {
        if (e.type && e.type !== "file") continue;
        if (!re.test(e.path)) continue;
        total += e.lfs?.size ?? e.size ?? 0;
        matched++;
      }
      if (matched === 0) throw new Error(`no files matched "${include}"`);
      this.hfSizeCache.set(key, { size: total, at: Date.now() });
      return total;
    } catch {
      this.hfSizeCache.set(key, { size: hit?.size, at: Date.now() });
      return hit?.size;
    }
  }

  async startDownload(
    model: string
  ): Promise<{ model: string; status: string; totalBytes?: number }> {
    const iniPath = this.getConfig().modelsIniPath;
    const preset = this.readPresets().get(model);
    if (!preset) throw clientError(`Unknown model preset "${model}".`);
    if (!preset.path) {
      throw clientError(`Preset "${model}" has no "model =" path in models.ini.`);
    }
    const modelPath = resolvePresetPath(iniPath, preset.path);
    if (fs.existsSync(modelPath)) {
      return { model, status: "already-downloaded" };
    }
    const repo = preset.download?.repo;
    const include = preset.download?.include;
    if (!repo || !include) {
      throw clientError(
        `No download source configured for "${model}". Add "; download-repo" and "; download-include" comments under the preset in models.ini.`
      );
    }
    const existing = this.downloadStates.get(model);
    if (existing?.status === "downloading" && this.activeDownloadModel === model) {
      return { model, status: "downloading", totalBytes: existing.totalBytes };
    }
    if (this.activeDownloadModel && this.activeDownloadModel !== model) {
      throw clientError(
        `Another model download is already in progress: ${this.activeDownloadModel}. Wait for it to finish.`,
        409
      );
    }

    const targetDir = path.dirname(modelPath);
    fs.mkdirSync(targetDir, { recursive: true });
    const totalBytes = await this.getDownloadSize(repo, include);
    const alreadyOnDisk = this.dirBytes(targetDir);
    const freeBytes = this.getFreeBytes(targetDir);
    if (totalBytes && freeBytes !== undefined) {
      const remaining = Math.max(0, totalBytes - alreadyOnDisk);
      if (freeBytes < remaining) {
        throw clientError(
          `Not enough disk space to download "${model}": need ${formatBytes(remaining)} more, but only ${formatBytes(freeBytes)} free.`
        );
      }
    }

    const hf = resolveHfBin(this.getConfig());
    // "human" keeps progress bars on even when hf thinks an agent is calling it.
    const args = ["download", repo, "--include", include, "--local-dir", targetDir, "--format", "human"];
    const state: DownloadTaskState = {
      status: "downloading",
      totalBytes,
      transferredBytes: 0,
      writtenBytes: 0,
      updatedAt: Date.now(),
    };
    this.downloadStates.set(model, state);
    this.activeDownloadModel = model;
    void this.runDownload(model, hf, args, targetDir, modelPath, state);
    return { model, status: "downloading", totalBytes };
  }

  private async runDownload(
    model: string,
    hfBin: string,
    args: string[],
    targetDir: string,
    modelPath: string,
    state: DownloadTaskState
  ): Promise<void> {
    try {
      const proc = Bun.spawn([hfBin, ...args], {
        stdout: "pipe",
        stderr: "pipe",
        // TQDM_POSITION=-1 makes hf emit progress bars even though stderr is a pipe.
        env: {
          ...process.env,
          HF_HUB_DISABLE_PROGRESS_BARS: "0",
          TQDM_POSITION: "-1",
          PYTHONIOENCODING: "utf-8",
        },
      });
      const [stdout, stderr, code] = await Promise.all([
        new Response(proc.stdout).text(),
        this.followProgress(proc.stderr, state),
        proc.exited,
      ]);
      if (code !== 0) {
        const detail = (stderr || stdout)
          .trim()
          .split(/\r?\n/)
          .slice(-3)
          .join(" | ");
        throw new Error(
          `hf download exited with code ${code}${detail ? `: ${detail.slice(0, 300)}` : ""}`
        );
      }
      flattenGgufs(targetDir);
      if (!fs.existsSync(modelPath)) {
        throw new Error(
          `Download finished but expected model file was not found: ${modelPath}`
        );
      }
      this.downloadStates.delete(model);
    } catch (err) {
      state.status = "error";
      state.error = err instanceof Error ? err.message : String(err);
    } finally {
      if (this.activeDownloadModel === model) this.activeDownloadModel = null;
    }
  }

  /** Applies progress lines to `state` as they arrive; returns the other stderr lines. */
  private async followProgress(
    stream: ReadableStream<Uint8Array>,
    state: DownloadTaskState
  ): Promise<string> {
    const messages: string[] = [];
    const decoder = new TextDecoder();
    const reader = stream.getReader();
    let pending = "";
    const consume = (line: string) => {
      const progress = parseHfProgress(line);
      if (!progress) {
        // Keep the last few non-bar lines for the error message.
        if (line.trim() && !line.includes("|")) {
          messages.push(line);
          if (messages.length > 20) messages.shift();
        }
        return;
      }
      const { transferredBytes = 0, writtenBytes = 0 } = progress;
      if (transferredBytes > state.transferredBytes || writtenBytes > state.writtenBytes) {
        state.updatedAt = Date.now();
      }
      state.transferredBytes = Math.max(state.transferredBytes, transferredBytes);
      state.writtenBytes = Math.max(state.writtenBytes, writtenBytes);
      if (progress.bytesPerSec !== undefined) state.bytesPerSec = progress.bytesPerSec;
      if (progress.transferDone) state.transferDone = true;
    };
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      pending += decoder.decode(value, { stream: true });
      // tqdm redraws with "\r" and cursor-up escapes rather than newlines.
      const lines = pending.split(/\r|\n|\x1b\[A/);
      pending = lines.pop() ?? "";
      lines.forEach(consume);
    }
    consume(pending);
    return messages.join("\n");
  }

  /** Makes `model` the one `home-gpu/main` points at, without restarting the router. */
  async setDefault(model: string): Promise<{ model: string; ompUpdated: boolean }> {
    if (!this.readPresets().get(model)?.path) throw clientError(`Unknown model preset "${model}".`);
    this.assertModelAvailable(model);
    this.saveModelsIni(withDefaultPreset(this.readModelsIni().content, model));
    await this.moveRouterAlias(model);
    return { model, ompUpdated: this.copyLimitsToMainEntry(model) };
  }

  /**
   * Reloads until the router reports `main` on `model` alone. A preset with a live instance
   * (loaded or sleeping) is only unloaded by the first reload; its new lines apply on a later one.
   */
  private async moveRouterAlias(model: string): Promise<void> {
    const cfg = this.getConfig();
    for (let attempt = 0; attempt < 20; attempt++) {
      let res: Response;
      try {
        res = await fetch(`${cfg.llamaServerUrl}/models?reload=1`, {
          headers: this.headers(),
          signal: AbortSignal.timeout(15_000),
        });
      } catch {
        return; // Router not running: it reads models.ini when it starts.
      }
      if (!res.ok) break;
      const { data } = (await res.json()) as { data: Array<{ id: string; aliases?: string[] }> };
      if (data.every((m) => !!m.aliases?.includes(DEFAULT_ALIAS) === (m.id === model))) return;
      await Bun.sleep(500);
    }
    throw new Error(`Saved, but llama-server did not move "${DEFAULT_ALIAS}" to ${model}. Restart the service.`);
  }

  /** `main` must advertise the context size of whatever it points at, or omp overflows it. */
  private copyLimitsToMainEntry(model: string): boolean {
    const file = this.getConfig().ompModelsPath;
    if (!fs.existsSync(file)) return false;
    const blocks = fs.readFileSync(file, "utf-8").split(/^(?=\s*- id:)/m);
    const ids = blocks.map((b) => /^\s*- id:\s*["']?([^\s"']+)/.exec(b)?.[1]);
    const source = blocks[ids.indexOf(model)];
    const main = ids.indexOf(DEFAULT_ALIAS);
    if (!source || main < 0) return false;
    for (const key of ["contextWindow", "maxTokens"]) {
      const value = new RegExp(`${key}:\\s*(\\d+)`).exec(source)?.[1];
      if (value) blocks[main] = blocks[main].replace(new RegExp(`(${key}:\\s*)\\d+`), `$1${value}`);
    }
    fs.writeFileSync(file, blocks.join(""), "utf-8");
    return true;
  }

  /** Deletes a preset's GGUF file(s) from disk. The preset stays in models.ini. */
  async deleteModel(model: string): Promise<{ model: string; freedBytes: number }> {
    const iniPath = this.getConfig().modelsIniPath;
    const presets = this.readPresets();
    const preset = presets.get(model);
    if (!preset?.path) throw clientError(`Unknown model preset "${model}".`);
    if (this.activeDownloadModel === model) {
      throw clientError(`"${model}" is still downloading.`, 409);
    }
    const modelPath = resolvePresetPath(iniPath, preset.path);
    if (!fs.existsSync(modelPath)) throw clientError(`Model "${model}" is not downloaded.`);

    const dir = path.dirname(modelPath);
    let dirShared = false;
    for (const [id, other] of presets) {
      if (id === model || !other.path) continue;
      const otherPath = resolvePresetPath(iniPath, other.path);
      if (preset.isDefault && otherPath !== modelPath && fs.existsSync(otherPath)) {
        throw clientError(`"${model}" is the default. Make another model the default first.`, 409);
      }
      if (otherPath === modelPath) {
        throw clientError(`Preset "${id}" uses the same file; remove it from models.ini first.`, 409);
      }
      if (path.dirname(otherPath) === dir) dirShared = true;
    }

    const status = (await this.getStatus()).models.find((m) => m.id === model)?.status;
    if (status === "loaded" || status === "loading") {
      throw clientError(`"${model}" is in VRAM. Unload it first.`, 409);
    }
    if (status === "sleeping") await this.unloadModel(model);

    // Multi-shard models are "<name>-00001-of-0000N.gguf"; remove every shard of this one only.
    const name = path.basename(modelPath);
    const shard = /^(.*)-\d{5}-of-\d{5}\.gguf$/i.exec(name);
    const files = shard
      ? fs
          .readdirSync(dir)
          .filter((f) => f.startsWith(shard[1]) && /^-\d{5}-of-\d{5}\.gguf$/i.test(f.slice(shard[1].length)))
      : [name];
    let freedBytes = 0;
    for (const file of files) {
      const full = path.join(dir, file);
      const { size } = fs.statSync(full);
      fs.rmSync(full);
      freedBytes += size;
    }
    if (!dirShared) {
      // hf keeps metadata and unfinished partial downloads here.
      const cache = path.join(dir, ".cache");
      freedBytes += this.dirBytes(cache);
      fs.rmSync(cache, { recursive: true, force: true });
      if (fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
    }
    this.downloadStates.delete(model);
    return { model, freedBytes };
  }

  private assertModelAvailable(model: string): void {
    const iniPath = this.getConfig().modelsIniPath;
    const rec = this.readPresets().get(model);
    if (!rec?.path) return;
    const resolved = resolvePresetPath(iniPath, rec.path);
    if (!fs.existsSync(resolved)) {
      throw clientError(
        `Model "${model}" is not downloaded: ${resolved} was not found. Download the GGUF or update models.ini.`
      );
    }
  }

  private lastLoadErrorSnippet(fromOffset = 0): string {
    try {
      const p = this.getConfig().llamaLogPath;
      const stat = fs.statSync(p);
      const start =
        fromOffset > 0 && fromOffset < stat.size
          ? fromOffset
          : Math.max(0, stat.size - 16_384);
      const len = Math.min(stat.size - start, 65_536);
      if (len <= 0) return "";
      const fd = fs.openSync(p, "r");
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, start);
      fs.closeSync(fd);
      const line = buf
        .toString("utf-8")
        .split(/\r?\n/)
        .reverse()
        .find((l) => /failed to load model|error loading model|failed to open GGUF|exited with status/i.test(l));
      if (line) {
        return ` (${line.trim().replace(/^\[[^\]]+\]\s*/, "").slice(0, 180)})`;
      }
    } catch {
      // log unavailable — omit snippet
    }
    return "";
  }

  private async waitForModelLoaded(
    model: string,
    logOffset: number,
    timeoutMs = 100_000
  ): Promise<void> {
    const started = Date.now();
    let sawLoading = false;
    while (Date.now() - started < timeoutMs) {
      const st = await this.getStatus();
      if (!st.reachable) throw new Error(st.error || "llama-server not reachable");
      const info = st.models.find((m) => m.id === model);
      if (info?.status === "loaded") return;
      if (info?.status === "failed") {
        throw new Error(
          `Model "${model}" failed to load${this.lastLoadErrorSnippet(logOffset)}.`
        );
      }
      if (info?.status === "loading") {
        sawLoading = true;
      } else if (
        info?.status === "unloaded" &&
        (sawLoading || Date.now() - started > 10_000)
      ) {
        throw new Error(
          `Model "${model}" failed to load${this.lastLoadErrorSnippet(logOffset)}.`
        );
      }
      await Bun.sleep(400);
    }
    throw new Error(
      `Timed out waiting for model "${model}" to load${this.lastLoadErrorSnippet(logOffset)}.`
    );
  }

  async getStatus(): Promise<{
    reachable: boolean;
    url: string;
    models: LlamaModelInfo[];
    loadedModel: string | null;
    error?: string;
  }> {
    const cfg = this.getConfig();
    const url = cfg.llamaServerUrl;
    try {
      const res = await fetch(`${url}/models`, {
        headers: this.headers(),
        signal: AbortSignal.timeout(4000),
      });
      if (!res.ok) {
        return {
          reachable: false,
          url,
          models: [],
          loadedModel: null,
          error: `HTTP ${res.status} ${res.statusText}`,
        };
      }
      const json = (await res.json()) as {
        data?: Array<{
          id: string;
          status?: { value?: string } | string;
          path?: string;
          in_cache?: boolean;
          meta?: Record<string, unknown>;
        }>;
      };
      const rawList = Array.isArray(json.data) ? json.data : [];
      const nonDefault = rawList.filter((m) => m.id !== "default");
      const list = nonDefault.length > 0 ? nonDefault : rawList;

      const iniPath = cfg.modelsIniPath;
      const presets = this.readPresets();
      const models: LlamaModelInfo[] = list.map((m) => {
        const preset = presets.get(m.id);
        const rawPath = m.path ?? preset?.path;
        const resolved = rawPath ? resolvePresetPath(iniPath, rawPath) : undefined;
        const available = resolved ? fs.existsSync(resolved) : undefined;
        const download =
          preset?.download?.repo && preset.download.include
            ? { repo: preset.download.repo, include: preset.download.include }
            : undefined;
        return {
          id: m.id,
          status:
            typeof m.status === "string"
              ? m.status
              : (m.status?.value ?? "unloaded"),
          path: rawPath,
          available,
          isDefault: preset?.isDefault,
          diskBytes:
            available && resolved
              ? this.dirBytes(path.dirname(resolved), true)
              : undefined,
          download,
          inCache: m.in_cache,
          meta: m.meta,
        };
      });

      // Fetch expected download size for missing presets (cached, concurrent).
      await Promise.all(
        models.map(async (m) => {
          if (!m.download || m.available !== false) return;
          m.download.sizeBytes = await this.getDownloadSize(
            m.download.repo,
            m.download.include
          );
        })
      );

      // Merge in-progress / failed downloads.
      for (const m of models) {
        const st = this.downloadStates.get(m.id);
        if (!st) continue;
        const presetPath = presets.get(m.id)?.path;
        const resolved = presetPath
          ? resolvePresetPath(iniPath, presetPath)
          : undefined;
        // Transfer can stay below the file size (compression), so written bytes take over at the end.
        const downloadedBytes =
          Math.max(st.transferredBytes, st.writtenBytes) ||
          (resolved ? this.dirBytes(path.dirname(resolved)) : 0);
        const idleSeconds = Math.floor((Date.now() - st.updatedAt) / 1000);
        const stalled = idleSeconds >= 15;
        const bytesPerSec = stalled || st.transferDone ? undefined : st.bytesPerSec;
        m.downloadState = {
          status: st.status,
          downloadedBytes,
          totalBytes: st.totalBytes,
          percent:
            st.totalBytes && st.totalBytes > 0
              ? Math.min(
                  99,
                  Math.floor((downloadedBytes / st.totalBytes) * 100)
                )
              : undefined,
          bytesPerSec,
          etaSeconds:
            bytesPerSec && st.totalBytes
              ? Math.ceil(Math.max(0, st.totalBytes - downloadedBytes) / bytesPerSec)
              : undefined,
          idleSeconds: stalled ? idleSeconds : undefined,
          finishing: st.transferDone,
          error: st.error,
        };
      }

      const loaded = models.find((m) => m.status === "loaded")?.id ?? null;
      return { reachable: true, url, models, loadedModel: loaded };
    } catch (err) {
      return {
        reachable: false,
        url,
        models: [],
        loadedModel: null,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async loadModel(model: string): Promise<unknown> {
    this.assertModelAvailable(model);

    const before = await this.getStatus();
    if (before.models.some((m) => m.id === model && m.status === "loaded")) {
      return { success: true, model, alreadyLoaded: true };
    }

    const cfg = this.getConfig();
    let logOffset = 0;
    try {
      logOffset = fs.statSync(cfg.llamaLogPath).size;
    } catch {
      // log file may not exist yet
    }
    const res = await fetch(`${cfg.llamaServerUrl}/models/load`, {
      method: "POST",
      headers: this.headers({ "Content-Type": "application/json" }),
      body: JSON.stringify({ model }),
      signal: AbortSignal.timeout(120_000),
    });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`Failed to load ${model}: HTTP ${res.status} ${text}`);
    }
    // llama.cpp Router Mode returns success before the child process finishes loading;
    // wait until the preset is actually resident (or failed) so the UI reports the truth.
    await this.waitForModelLoaded(model, logOffset);
    try {
      return JSON.parse(text);
    } catch {
      return { ok: true, raw: text };
    }
  }

  async unloadModel(model: string): Promise<unknown> {
    const cfg = this.getConfig();
    const res = await fetch(`${cfg.llamaServerUrl}/models/unload`, {
      method: "POST",
      headers: this.headers({ "Content-Type": "application/json" }),
      body: JSON.stringify({ model }),
      signal: AbortSignal.timeout(30_000),
    });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`Failed to unload ${model}: HTTP ${res.status} ${text}`);
    }
    try {
      return JSON.parse(text);
    } catch {
      return { ok: true, raw: text };
    }
  }

  async unloadAll(): Promise<{ unloaded: string[] }> {
    const status = await this.getStatus();
    if (!status.reachable) {
      throw new Error(status.error || "llama-server not reachable");
    }
    const targets = status.models.filter((m) =>
      ["loaded", "loading", "sleeping"].includes(m.status)
    );
    const unloaded: string[] = [];
    for (const m of targets) {
      await this.unloadModel(m.id);
      unloaded.push(m.id);
    }
    return { unloaded };
  }

  async quickBenchmark(
    model: string,
    prompt = "Reply with a one-sentence summary of why NVMe SSDs help local LLM swapping."
  ): Promise<{
    model: string;
    content: string;
    latencyMs: number;
    promptTokPerSec?: number;
    genTokPerSec?: number;
    tokens?: number;
  }> {
    this.assertModelAvailable(model);
    const status = await this.getStatus();
    if (!status.reachable) {
      throw new Error(status.error || "llama-server not reachable");
    }
    const info = status.models.find((m) => m.id === model);
    if (!info) throw clientError(`Unknown model preset "${model}".`);
    if (info.status !== "loaded" && info.status !== "sleeping") {
      // A reasoning-model request triggers a router swap anyway; do it explicitly first so
      // missing files fail before touching the active model, and failures surface clearly.
      await this.loadModel(model);
    }

    const cfg = this.getConfig();
    const t0 = performance.now();
    const res = await fetch(`${cfg.llamaServerUrl}/v1/chat/completions`, {
      method: "POST",
      headers: this.headers({ "Content-Type": "application/json" }),
      body: JSON.stringify({
        model,
        messages: [{ role: "user", content: prompt }],
        max_tokens: 512,
      }),
      signal: AbortSignal.timeout(120_000),
    });
    const latencyMs = Math.round(performance.now() - t0);
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`Benchmark failed (HTTP ${res.status}): ${text.slice(0, 300)}`);
    }
    const json = (await res.json()) as {
      model?: string;
      choices?: Array<{
        message?: { content?: string; reasoning_content?: string };
        finish_reason?: string;
      }>;
      usage?: { completion_tokens?: number };
      timings?: { prompt_per_second?: number; predicted_per_second?: number };
    };
    const message = json.choices?.[0]?.message;
    const content =
      message?.content?.trim() || message?.reasoning_content?.trim() || "";
    if (!content) {
      const fr = json.choices?.[0]?.finish_reason;
      throw new Error(
        `Model "${model}" returned no text${fr ? ` (finish_reason: ${fr})` : ""}. See Server Logs.`
      );
    }
    return {
      model: json.model || model,
      content,
      latencyMs,
      promptTokPerSec: json.timings?.prompt_per_second
        ? Math.round(json.timings.prompt_per_second * 10) / 10
        : undefined,
      genTokPerSec: json.timings?.predicted_per_second
        ? Math.round(json.timings.predicted_per_second * 10) / 10
        : undefined,
      tokens: json.usage?.completion_tokens,
    };
  }

  async getGpuTelemetry(): Promise<GpuTelemetry> {
    try {
      const proc = Bun.spawn(
        [
          "nvidia-smi",
          "--query-gpu=name,driver_version,memory.used,memory.total,utilization.gpu,temperature.gpu,power.draw,power.limit,fan.speed,pstate",
          "--format=csv,noheader,nounits",
        ],
        { stdout: "pipe", stderr: "pipe" }
      );
      const [out, code] = await Promise.all([
        new Response(proc.stdout).text(),
        proc.exited,
      ]);
      if (code !== 0 || !out.trim()) {
        return { available: false, gpus: [], error: "nvidia-smi returned no data" };
      }
      return { available: true, gpus: parseNvidiaSmiCsv(out) };
    } catch {
      return {
        available: false,
        gpus: [],
        error: "nvidia-smi not installed on this host (normal on macOS dev)",
      };
    }
  }

  readModelsIni(): {
    path: string;
    exists: boolean;
    content: string;
    issues: IniValidationIssue[];
  } {
    const filePath = this.getConfig().modelsIniPath;
    if (!fs.existsSync(filePath)) {
      return { path: filePath, exists: false, content: "", issues: [] };
    }
    const content = fs.readFileSync(filePath, "utf-8");
    return {
      path: filePath,
      exists: true,
      content,
      issues: validateModelsIni(content),
    };
  }

  saveModelsIni(content: string): {
    path: string;
    backupPath?: string;
    issues: IniValidationIssue[];
  } {
    const filePath = this.getConfig().modelsIniPath;
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    let backupPath: string | undefined;
    if (fs.existsSync(filePath)) {
      backupPath = `${filePath}.bak-${Date.now()}`;
      fs.copyFileSync(filePath, backupPath);
    }
    fs.writeFileSync(filePath, content, "utf-8");
    return {
      path: filePath,
      backupPath,
      issues: validateModelsIni(content),
    };
  }

  tailLog(lines = 120): { path: string; exists: boolean; text: string } {
    const filePath = this.getConfig().llamaLogPath;
    if (!fs.existsSync(filePath)) {
      return { path: filePath, exists: false, text: "" };
    }
    const raw = fs.readFileSync(filePath, "utf-8");
    const split = raw.split(/\r?\n/);
    return {
      path: filePath,
      exists: true,
      text: split.slice(-Math.max(10, Math.min(lines, 1000))).join("\n"),
    };
  }

  async controlService(
    action: "restart" | "start" | "stop"
  ): Promise<{ ok: boolean; message: string }> {
    const cfg = this.getConfig();
    if (process.platform !== "win32") {
      return {
        ok: false,
        message: "The web app cannot restart the model server here. On the server, run: docker compose restart llama",
      };
    }
    const task = cfg.serviceTaskName.replace(/[^A-Za-z0-9_-]/g, "");
    const script =
      action === "stop"
        ? `Stop-ScheduledTask -TaskName '${task}' -ErrorAction SilentlyContinue; Get-Process -Name 'llama-server' -ErrorAction SilentlyContinue | Stop-Process -Force`
        : action === "start"
          ? `Start-ScheduledTask -TaskName '${task}'`
          : `Stop-ScheduledTask -TaskName '${task}' -ErrorAction SilentlyContinue; Get-Process -Name 'llama-server' -ErrorAction SilentlyContinue | Stop-Process -Force; Start-Sleep -Seconds 1; Start-ScheduledTask -TaskName '${task}'`;

    const proc = Bun.spawn(
      ["powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", script],
      { stdout: "pipe", stderr: "pipe" }
    );
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (code !== 0) {
      return { ok: false, message: stderr.trim() || stdout.trim() || `Exit code ${code}` };
    }
    return { ok: true, message: `Scheduled task "${task}" ${action} triggered.` };
  }
}
