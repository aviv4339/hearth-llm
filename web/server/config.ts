import os from "node:os";
import path from "node:path";
import fs from "node:fs";

export interface RuntimeConfig {
  port: number;
  host: string;
  llamaServerUrl: string;
  llamaApiKey: string;
  webAuthToken: string;
  /** Chat and Herdr run tools as this user; off unless the owner opts in. */
  agentEnabled: boolean;
  modelsIniPath: string;
  llamaLogPath: string;
  ompBin: string;
  hfBin: string;
  ompCwd: string;
  ompSessionsDir: string;
  ompBlobsDir: string;
  ompModelsPath: string;
  herdrBin: string;
  herdrSession: string;
  serviceTaskName: string;
  dataDir: string;
}

function loadDotEnv(envPath: string): void {
  if (!fs.existsSync(envPath)) return;
  const raw = fs.readFileSync(envPath, "utf-8");
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (process.env[key] === undefined) {
      process.env[key] = val;
    }
  }
}

export function loadConfig(overrides: Record<string, string> = {}): RuntimeConfig {
  const webRoot = path.resolve(import.meta.dir, "..");
  loadDotEnv(path.join(webRoot, ".env"));

  const get = (key: string, fallback = ""): string => {
    if (overrides[key] !== undefined && overrides[key] !== "") {
      return overrides[key];
    }
    return process.env[key] ?? fallback;
  };

  const home = os.homedir();
  const ompAgentDir =
    process.env.PI_CODING_AGENT_DIR || path.join(home, ".omp", "agent");
  const isWin = process.platform === "win32";
  const defaultIni = isWin
    ? "C:\\AI\\config\\models.ini"
    : path.join(webRoot, "data", "models.ini");
  const defaultLog = isWin
    ? "C:\\AI\\logs\\llama-server.log"
    : path.join(webRoot, "data", "llama-server.log");
  const defaultCwd = path.resolve(webRoot, "..");
  const portRaw = Number(get("PORT") || "3080");

  return {
    port: Number.isFinite(portRaw) ? portRaw : 3080,
    host: get("HOST", "127.0.0.1"),
    llamaServerUrl: get("LLAMA_SERVER_URL", "http://127.0.0.1:8080").replace(
      /\/+$/,
      ""
    ),
    llamaApiKey: get("LLAMA_API_KEY", ""),
    webAuthToken: get("WEB_AUTH_TOKEN", ""),
    agentEnabled: get("AGENT_ENABLED", "0") === "1",
    modelsIniPath: get("MODELS_INI_PATH", defaultIni),
    llamaLogPath: get("LLAMA_LOG_PATH", defaultLog),
    ompBin: get("OMP_BIN", "omp"),
    hfBin: get("HF_BIN", "hf"),
    ompCwd: get("OMP_CWD", defaultCwd),
    ompSessionsDir: get("OMP_SESSIONS_DIR", path.join(ompAgentDir, "sessions")),
    ompBlobsDir: path.join(ompAgentDir, "blobs"),
    ompModelsPath: get("OMP_MODELS_PATH") || path.join(ompAgentDir, "models.yml"),
    herdrBin: get("HERDR_BIN", "herdr"),
    herdrSession: get("HERDR_SESSION", "hearth-llm"),
    serviceTaskName: get("SERVICE_TASK_NAME", "HearthServer"),
    dataDir: get("DATA_DIR", path.join(webRoot, "data")),
  };
}

export function maskSecret(val: string): string {
  if (!val) return "";
  if (val.length <= 8) return "••••••••";
  return `${val.slice(0, 4)}••••${val.slice(-4)}`;
}
