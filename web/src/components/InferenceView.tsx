import { useCallback, useEffect, useState } from "react";
import type {
  GpuInfo,
  GpuTelemetry,
  IniValidationIssue,
  LlamaModelInfo,
  ModelDownloadState,
} from "../../shared/types";
import { api } from "../lib/api";
import { RefreshIcon } from "./Icons";

function formatBytes(bytes?: number): string {
  if (bytes === undefined) return "?";
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GiB`;
  if (bytes >= 1024 ** 2) return `${Math.round(bytes / 1024 ** 2)} MiB`;
  return `${bytes} B`;
}

function formatEta(seconds: number): string {
  if (seconds < 60) return "under a minute left";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `~${minutes} min left`;
  return `~${Math.floor(minutes / 60)} h ${minutes % 60} min left`;
}

function downloadActivity(d: ModelDownloadState): string {
  if (d.finishing) return "Writing to disk...";
  if (d.idleSeconds !== undefined) return `No new data for ${d.idleSeconds}s`;
  if (d.bytesPerSec === undefined) return d.downloadedBytes ? "Downloading..." : "Starting...";
  const eta = d.etaSeconds !== undefined ? ` · ${formatEta(d.etaSeconds)}` : "";
  return `${formatBytes(d.bytesPerSec)}/s${eta}`;
}

function GpuCard({ index, card }: { index: number; card: GpuInfo }) {
  const vramPct =
    card.memoryUsedMiB !== undefined && card.memoryTotalMiB
      ? Math.min(100, Math.round((card.memoryUsedMiB / card.memoryTotalMiB) * 100))
      : 0;
  const stats = [
    ["GPU Load", `${card.utilizationPct ?? "—"}%`],
    ["Temperature", `${card.temperatureC ?? "—"}°C`],
    ["Power Draw", `${card.powerDrawW ?? "—"}W / ${card.powerLimitW ?? "—"}W`],
    ["Fan Speed", `${card.fanSpeedPct ?? "—"}%`],
  ] as const;

  return (
    <div className="space-y-2 border-t border-border pt-3">
      <div className="flex flex-wrap justify-between gap-x-3 text-xs">
        <span className="font-semibold">
          GPU {index} · {card.name}
        </span>
        <span className="text-muted font-mono">P-State {card.pstate ?? "?"}</span>
      </div>
      <div className="space-y-1">
        <div className="flex justify-between text-xs font-mono">
          <span className="text-muted">VRAM Used</span>
          <span>
            {card.memoryUsedMiB?.toLocaleString()} / {card.memoryTotalMiB?.toLocaleString()} MiB (
            {vramPct}%)
          </span>
        </div>
        <div className="h-2.5 rounded-full bg-elevated overflow-hidden">
          <div
            className={`h-full rounded-full transition-all ${
              vramPct > 92 ? "bg-rose-500" : vramPct > 75 ? "bg-amber-400" : "bg-emerald-400"
            }`}
            style={{ width: `${vramPct}%` }}
          />
        </div>
      </div>
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
        {stats.map(([label, value]) => (
          <div key={label} className="rounded-xl bg-elevated/70 border border-border p-2.5">
            <div className="text-[11px] text-muted">{label}</div>
            <div className="text-base font-mono font-semibold">{value}</div>
          </div>
        ))}
      </div>
    </div>
  );
}

export function InferenceView() {
  const [subTab, setSubTab] = useState<"models" | "ini" | "logs">("models");
  const [loading, setLoading] = useState(true);
  const [busyModel, setBusyModel] = useState<string | null>(null);
  const [llama, setLlama] = useState<{
    reachable: boolean;
    url: string;
    models: LlamaModelInfo[];
    loadedModel: string | null;
    error?: string;
  } | null>(null);
  const [gpu, setGpu] = useState<GpuTelemetry | null>(null);
  const [toast, setToast] = useState<{ kind: "ok" | "err"; text: string } | null>(null);

  // Benchmark state
  const [benchModel, setBenchModel] = useState("");
  const [benchPrompt, setBenchPrompt] = useState(
    "Reply in one sentence: what is llama.cpp Router Mode?"
  );
  const [benchRunning, setBenchRunning] = useState(false);
  const [benchResult, setBenchResult] = useState<{
    model: string;
    content: string;
    latencyMs: number;
    promptTokPerSec?: number;
    genTokPerSec?: number;
    tokens?: number;
  } | null>(null);

  // models.ini editor state
  const [iniPath, setIniPath] = useState("");
  const [iniText, setIniText] = useState("");
  const [iniIssues, setIniIssues] = useState<IniValidationIssue[]>([]);
  const [iniSaving, setIniSaving] = useState(false);

  // logs state
  const [logPath, setLogPath] = useState("");
  const [logText, setLogText] = useState("");

  const notify = (kind: "ok" | "err", text: string) => {
    setToast({ kind, text });
    setTimeout(() => setToast(null), 5000);
  };

  const refreshStatus = useCallback(async () => {
    try {
      const data = await api.getInferenceStatus();
      setLlama(data.llama);
      setGpu(data.gpu);
    } catch (err) {
      notify("err", err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  const refreshIni = useCallback(async () => {
    try {
      const data = await api.getModelsIni();
      setIniPath(data.path);
      setIniText(data.content);
      setIniIssues(data.issues);
    } catch (err) {
      notify("err", err instanceof Error ? err.message : String(err));
    }
  }, []);

  const refreshLogs = useCallback(async () => {
    try {
      const data = await api.getLogs(160);
      setLogPath(data.path);
      setLogText(data.exists ? data.text : `Log file not found at ${data.path}`);
    } catch (err) {
      notify("err", err instanceof Error ? err.message : String(err));
    }
  }, []);

  useEffect(() => {
    refreshStatus();
    const timer = setInterval(refreshStatus, 3000);
    return () => clearInterval(timer);
  }, [refreshStatus]);

  // Keep the benchmark selection valid: prefer the loaded model or the first downloaded preset.
  useEffect(() => {
    const available = (llama?.models ?? []).filter((m) => m.available !== false);
    if (available.length === 0) {
      if (benchModel !== "") setBenchModel("");
      return;
    }
    if (benchModel && available.some((m) => m.id === benchModel)) return;
    const preferred =
      (llama?.loadedModel &&
        available.find((m) => m.id === llama.loadedModel)?.id) ||
      available[0].id;
    setBenchModel(preferred);
  }, [llama, benchModel]);

  useEffect(() => {
    if (subTab === "ini") refreshIni();
    if (subTab === "logs") refreshLogs();
  }, [subTab, refreshIni, refreshLogs]);

  const handleLoad = async (model: string) => {
    setBusyModel(model);
    try {
      await api.loadModel(model);
      notify("ok", `Loaded ${model} into GPU VRAM`);
      await refreshStatus();
    } catch (err) {
      notify("err", err instanceof Error ? err.message : String(err));
    } finally {
      setBusyModel(null);
    }
  };

  const handleUnload = async (model?: string) => {
    setBusyModel(model ?? "__all__");
    try {
      await api.unloadModel(model);
      notify("ok", model ? `Unloaded ${model}` : "Unloaded all active models (VRAM freed)");
      await refreshStatus();
    } catch (err) {
      notify("err", err instanceof Error ? err.message : String(err));
    } finally {
      setBusyModel(null);
    }
  };

  const handleDownload = async (model: string) => {
    setBusyModel(model);
    try {
      const res = await api.downloadModel(model);
      if (res.status === "already-downloaded") {
        notify("ok", `${model} is already downloaded`);
      } else {
        notify("ok", `Download started for ${model}...`);
      }
      await refreshStatus();
    } catch (err) {
      notify("err", err instanceof Error ? err.message : String(err));
    } finally {
      setBusyModel(null);
    }
  };

  const handleMakeDefault = async (model: string) => {
    setBusyModel("__default__");
    try {
      const res = await api.setDefaultModel(model);
      notify(
        "ok",
        res.ompUpdated
          ? `${model} is now the default`
          : `${model} is now the default (omp models.yml has no "main" entry to update)`
      );
      await refreshStatus();
    } catch (err) {
      notify("err", err instanceof Error ? err.message : String(err));
    } finally {
      setBusyModel(null);
    }
  };

  const handleDelete = async (m: LlamaModelInfo) => {
    const lines = [`Delete ${m.id} from disk? This frees ${formatBytes(m.diskBytes)}.`];
    // Removing the default hands it to another downloaded model, so omp keeps working.
    const successor = m.isDefault
      ? llama?.models.find((other) => other.id !== m.id && other.available)
      : undefined;
    if (successor) {
      lines.push(`It is your default model, so ${successor.id} becomes the default.`);
    } else if (m.isDefault) {
      lines.push("It is your only downloaded model: nothing can answer until you download one.");
    }
    lines.push(
      m.download
        ? "You can download it again later."
        : "No download source is configured, so it cannot be re-downloaded from here."
    );
    if (!window.confirm(lines.join("\n\n"))) return;
    // Not m.id: that would label the card's Load button "Loading...".
    setBusyModel("__remove__");
    try {
      if (successor) await api.setDefaultModel(successor.id);
      const res = await api.deleteModel(m.id);
      notify("ok", `Removed ${m.id}, freed ${formatBytes(res.freedBytes)}`);
      await refreshStatus();
    } catch (err) {
      notify("err", err instanceof Error ? err.message : String(err));
    } finally {
      setBusyModel(null);
    }
  };

  const handleBenchmark = async () => {
    if (!benchModel) return;
    setBenchRunning(true);
    try {
      const res = await api.benchmarkModel(benchModel, benchPrompt);
      setBenchResult(res.result);
      await refreshStatus();
    } catch (err) {
      notify("err", err instanceof Error ? err.message : String(err));
    } finally {
      setBenchRunning(false);
    }
  };

  const handleSaveIni = async () => {
    setIniSaving(true);
    try {
      const res = await api.saveModelsIni(iniText);
      setIniIssues(res.issues);
      notify(
        "ok",
        res.backupPath
          ? `Saved models.ini (backup: ${res.backupPath})`
          : "Saved models.ini"
      );
    } catch (err) {
      notify("err", err instanceof Error ? err.message : String(err));
    } finally {
      setIniSaving(false);
    }
  };

  const handleService = async (action: "restart" | "start" | "stop") => {
    try {
      const res = await api.controlService(action);
      notify(res.ok ? "ok" : "err", res.message);
      setTimeout(refreshStatus, 2500);
    } catch (err) {
      notify("err", err instanceof Error ? err.message : String(err));
    }
  };

  const availableModels = (llama?.models ?? []).filter(
    (m) => m.available !== false
  );
  const missingCount = (llama?.models ?? []).filter(
    (m) => m.available === false
  ).length;
  const anyDownloading = (llama?.models ?? []).some(
    (m) => m.downloadState?.status === "downloading"
  );

  return (
    <div className="flex flex-col h-full bg-canvas overflow-hidden">
      {/* Header */}
      <header className="shrink-0 px-4 py-3 bg-surface border-b border-border flex flex-wrap items-center justify-between gap-2 safe-top">
        <div className="min-w-0">
          <h1 className="text-base font-semibold tracking-tight">Inference & GPU</h1>
          <div className="text-xs text-muted font-mono truncate">
            {llama?.url || "llama-server Router Mode"}
          </div>
        </div>
        <div className="flex items-center gap-2">
          <span
            className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium ${
              llama?.reachable
                ? "bg-emerald-500/15 text-emerald-300 border border-emerald-500/30"
                : "bg-rose-500/15 text-rose-300 border border-rose-500/30"
            }`}
          >
            <span
              className={`w-1.5 h-1.5 rounded-full ${
                llama?.reachable ? "bg-emerald-400" : "bg-rose-400"
              }`}
            />
            {llama?.reachable ? "Online" : "Offline"}
          </span>
          <button
            type="button"
            onClick={() => {
              refreshStatus();
              if (subTab === "ini") refreshIni();
              if (subTab === "logs") refreshLogs();
            }}
            aria-label="Refresh status"
            className="p-2 rounded-lg bg-elevated border border-border text-muted hover:text-ink min-h-[38px] min-w-[38px] flex items-center justify-center"
          >
            <RefreshIcon className="w-4 h-4" />
          </button>
        </div>
      </header>

      {/* Sub-navigation */}
      <div className="shrink-0 px-4 pt-3 pb-2 flex items-center gap-2 border-b border-border bg-surface/50">
        {(
          [
            ["models", "Models & GPU"],
            ["ini", "models.ini"],
            ["logs", "Server Logs"],
          ] as const
        ).map(([id, label]) => (
          <button
            key={id}
            type="button"
            onClick={() => setSubTab(id)}
            className={`px-3.5 py-2 rounded-lg text-xs font-medium transition min-h-[38px] ${
              subTab === id
                ? "bg-accent text-white"
                : "bg-elevated text-muted hover:text-ink"
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      {toast && (
        <div className="px-4 pt-3 shrink-0">
          <div
            className={`px-3 py-2 rounded-xl text-xs border ${
              toast.kind === "ok"
                ? "bg-emerald-500/12 border-emerald-500/30 text-emerald-300"
                : "bg-rose-500/12 border-rose-500/30 text-rose-300"
            }`}
          >
            {toast.text}
          </div>
        </div>
      )}

      {/* Body */}
      <div className="flex-1 overflow-y-auto p-4 space-y-4">
        {subTab === "models" && (
          <div className="max-w-5xl mx-auto space-y-4">
            {/* GPU Telemetry Card */}
            <section className="rounded-2xl bg-surface border border-border p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="text-sm font-semibold">
                    {gpu?.available
                      ? `${gpu.gpus.length} GPU${gpu.gpus.length === 1 ? "" : "s"}`
                      : "GPU Telemetry"}
                  </h2>
                  <p className="text-xs text-muted font-mono">
                    {gpu?.available
                      ? `Driver ${gpu.gpus[0]?.driverVersion ?? "?"}`
                      : gpu?.error || "Waiting for nvidia-smi..."}
                  </p>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  <button
                    type="button"
                    disabled={!llama?.reachable || busyModel !== null}
                    onClick={() => handleUnload()}
                    className="px-3 py-2 rounded-lg bg-amber-500/15 border border-amber-500/30 text-amber-300 text-xs font-medium disabled:opacity-40 min-h-[38px]"
                  >
                    {busyModel === "__all__" ? "Unloading..." : "Free All VRAM"}
                  </button>
                  <button
                    type="button"
                    onClick={() => handleService("restart")}
                    className="px-3 py-2 rounded-lg bg-elevated border border-border text-ink text-xs font-medium hover:border-accent min-h-[38px]"
                  >
                    Restart Service
                  </button>
                </div>
              </div>

              {gpu?.gpus.map((card, i) => (
                <GpuCard key={i} index={i} card={card} />
              ))}
            </section>

            {/* Model Roster */}
            <section className="space-y-2.5">
              <div className="flex items-center justify-between">
                <h2 className="text-sm font-semibold">Model presets</h2>
                <span className="text-xs text-muted font-mono">
                  {llama?.models.length ?? 0} preset{llama?.models.length === 1 ? "" : "s"} · {availableModels.length} downloaded
                </span>
              </div>
              {missingCount > 0 && (
                <div className="rounded-xl bg-amber-500/10 border border-amber-500/30 px-3 py-2 text-xs text-amber-200">
                  {missingCount} preset{missingCount === 1 ? "" : "s"} not downloaded yet. Download sizes are shown below; downloads go to the preset's model folder.
                </div>
              )}

              {loading ? (
                <div className="rounded-2xl bg-surface border border-border p-6 text-center text-xs text-muted">
                  Querying llama-server...
                </div>
              ) : !llama?.reachable ? (
                <div className="rounded-2xl bg-surface border border-border p-5 space-y-2 text-xs">
                  <div className="font-semibold text-rose-300">
                    Cannot reach llama-server at {llama?.url}
                  </div>
                  <p className="text-muted">
                    {llama?.error || "Verify HearthServer is running and LLAMA_SERVER_URL / LLAMA_API_KEY in Settings match your server."}
                  </p>
                </div>
              ) : llama.models.length === 0 ? (
                <div className="rounded-2xl bg-surface border border-border p-6 text-center text-xs text-muted">
                  Server online, no presets reported by <code>GET /models</code>.
                </div>
              ) : (
                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                  {llama.models.map((m) => {
                    const isLoaded = m.status === "loaded";
                    const isMissing = m.available === false;
                    const dlState = m.downloadState;
                    const isDownloading = dlState?.status === "downloading";
                    const downloadError =
                      dlState?.status === "error" ? dlState.error : undefined;
                    const isBusy = busyModel === m.id || m.status === "loading";
                    const hasSource = !!m.download?.repo && !!m.download?.include;
                    const downloadSize = m.download?.sizeBytes;
                    return (
                      <div
                        key={m.id}
                        className={`rounded-2xl bg-surface border p-3.5 flex flex-col justify-between gap-3 ${
                          isLoaded
                            ? "border-emerald-500/50"
                            : isDownloading
                              ? "border-blue-500/50"
                              : isMissing
                                ? "border-amber-500/40"
                                : "border-border"
                        }`}
                      >
                        <div className="space-y-1 min-w-0">
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-mono text-sm font-semibold truncate">
                              {m.id}
                            </span>
                            {m.isDefault && (
                              <span className="shrink-0 mr-auto px-2 py-0.5 rounded-full text-[11px] font-medium bg-accent/20 text-ink">
                                Default
                              </span>
                            )}
                            <span
                              className={`shrink-0 px-2 py-0.5 rounded-full text-[11px] font-medium capitalize ${
                                isLoaded
                                  ? "bg-emerald-500/15 text-emerald-300"
                                  : isDownloading
                                    ? "bg-blue-500/15 text-blue-300 animate-pulse"
                                    : m.status === "loading"
                                      ? "bg-blue-500/15 text-blue-300 animate-pulse"
                                      : downloadError
                                        ? "bg-rose-500/15 text-rose-300"
                                        : isMissing
                                          ? "bg-amber-500/15 text-amber-200"
                                          : m.status === "failed"
                                            ? "bg-rose-500/15 text-rose-300"
                                            : "bg-elevated text-muted"
                              }`}
                            >
                              {isDownloading
                                ? `Downloading ${dlState?.percent ?? 0}%`
                                : downloadError
                                  ? "Download failed"
                                  : isMissing
                                    ? "Not downloaded"
                                    : m.status}
                            </span>
                          </div>
                          {!isDownloading && m.path && (
                            <div className="text-[11px] font-mono text-muted truncate" title={m.path}>
                              {m.path}
                            </div>
                          )}
                          {!isDownloading && (
                            <div className="text-[11px] text-muted flex flex-wrap gap-x-3 gap-y-1">
                              {isMissing ? (
                                <span>
                                  Download size:{" "}
                                  {downloadSize !== undefined
                                    ? formatBytes(downloadSize)
                                    : "unavailable"}
                                </span>
                              ) : (
                                <span>On disk: {formatBytes(m.diskBytes)}</span>
                              )}
                              {isMissing && m.download?.repo && (
                                <span className="font-mono truncate">
                                  hf.co/{m.download.repo}
                                </span>
                              )}
                            </div>
                          )}
                          {isDownloading && dlState && (
                            <div className="pt-1.5 space-y-1.5">
                              <div
                                className="h-2.5 rounded-full bg-elevated overflow-hidden"
                                role="progressbar"
                                aria-valuenow={dlState.percent ?? 0}
                                aria-valuemin={0}
                                aria-valuemax={100}
                              >
                                {/* Transition matches the 3s poll, so the bar glides instead of stepping. */}
                                <div
                                  className="h-full rounded-full bg-blue-400 transition-[width] duration-[3000ms] ease-linear"
                                  style={{ width: `${dlState.percent ?? 0}%` }}
                                />
                              </div>
                              <div className="flex flex-wrap justify-between gap-x-3 text-[11px] font-mono tabular-nums">
                                <span className="text-ink">
                                  {formatBytes(dlState.downloadedBytes)}
                                  {dlState.totalBytes !== undefined &&
                                    ` of ${formatBytes(dlState.totalBytes)}`}
                                </span>
                                <span
                                  className={
                                    dlState.idleSeconds !== undefined && !dlState.finishing
                                      ? "text-amber-200"
                                      : "text-muted"
                                  }
                                >
                                  {downloadActivity(dlState)}
                                </span>
                              </div>
                            </div>
                          )}
                          {downloadError && (
                            <div className="text-[11px] text-rose-300 break-words">
                              {downloadError}
                            </div>
                          )}
                        </div>

                        <div className="flex items-center gap-2">
                          {isMissing ? (
                            isDownloading ? null : hasSource ? (
                              <button
                                type="button"
                                disabled={busyModel !== null || anyDownloading}
                                onClick={() => handleDownload(m.id)}
                                className="flex-1 py-2 px-3 rounded-xl bg-accent text-white text-xs font-medium disabled:opacity-40 min-h-[40px]"
                              >
                                {busyModel === m.id
                                  ? "Starting download..."
                                  : `${downloadError ? "Retry download" : "Download"}${
                                      downloadSize !== undefined
                                        ? ` (${formatBytes(downloadSize)})`
                                        : ""
                                    }`}
                              </button>
                            ) : (
                              <button
                                type="button"
                                disabled
                                className="flex-1 py-2 px-3 rounded-xl bg-elevated border border-border text-muted text-xs font-medium min-h-[40px] opacity-70"
                              >
                                No download source configured
                              </button>
                            )
                          ) : (
                            <>
                              <button
                                type="button"
                                disabled={isBusy || isLoaded}
                                onClick={() => handleLoad(m.id)}
                                className="flex-1 py-2 px-3 rounded-xl bg-accent text-white text-xs font-medium disabled:opacity-40 min-h-[40px]"
                              >
                                {isBusy && !isLoaded
                                  ? "Loading..."
                                  : isLoaded
                                    ? "Active in VRAM"
                                    : "Load into VRAM"}
                              </button>
                              {!m.isDefault && m.available && (
                                <button
                                  type="button"
                                  disabled={busyModel !== null}
                                  onClick={() => handleMakeDefault(m.id)}
                                  className="py-2 px-3 rounded-xl bg-elevated border border-border text-ink text-xs font-medium hover:border-accent disabled:opacity-40 min-h-[40px]"
                                >
                                  Make default
                                </button>
                              )}
                              {!isLoaded && m.status !== "loading" && m.available && (
                                <button
                                  type="button"
                                  disabled={busyModel !== null}
                                  onClick={() => handleDelete(m)}
                                  className="py-2 px-3 rounded-xl bg-elevated border border-border text-rose-300 text-xs font-medium hover:border-rose-400 disabled:opacity-40 min-h-[40px]"
                                >
                                  Remove
                                </button>
                              )}
                              {isLoaded && (
                                <button
                                  type="button"
                                  disabled={busyModel !== null}
                                  onClick={() => handleUnload(m.id)}
                                  className="py-2 px-3 rounded-xl bg-elevated border border-border text-ink text-xs font-medium hover:border-rose-400 min-h-[40px]"
                                >
                                  Unload
                                </button>
                              )}
                            </>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>

            {/* Quick Latency & Throughput Test */}
            {llama?.reachable &&
              llama.models.length > 0 &&
              availableModels.length === 0 && (
                <section className="rounded-2xl bg-surface border border-border p-4 text-xs text-muted">
                  Quick Inference Test needs a downloaded model. Use Download on a preset above first.
                </section>
              )}
            {llama?.reachable && availableModels.length > 0 && (
              <section className="rounded-2xl bg-surface border border-border p-4 space-y-3">
                <h2 className="text-sm font-semibold">Quick Inference Test (tok/s)</h2>
                <div className="flex flex-col sm:flex-row gap-2">
                  <select
                    value={benchModel}
                    onChange={(e) => setBenchModel(e.target.value)}
                    className="sm:w-56 px-3 py-2 rounded-xl bg-canvas border border-border text-xs font-mono text-ink min-h-[42px]"
                  >
                    {availableModels.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.id}
                        {m.status === "loaded" ? " (loaded)" : ""}
                      </option>
                    ))}
                  </select>
                  <input
                    type="text"
                    value={benchPrompt}
                    onChange={(e) => setBenchPrompt(e.target.value)}
                    className="flex-1 min-w-0 px-3 py-2 rounded-xl bg-canvas border border-border text-xs text-ink min-h-[42px]"
                  />
                  <button
                    type="button"
                    disabled={benchRunning || !benchModel}
                    onClick={handleBenchmark}
                    className="px-4 py-2 rounded-xl bg-accent text-white text-xs font-medium disabled:opacity-50 min-h-[42px] shrink-0"
                  >
                    {benchRunning ? "Running..." : "Run Test"}
                  </button>
                </div>
                {benchModel && llama.models.find((m) => m.id === benchModel)?.status !== "loaded" && (
                  <p className="text-[11px] text-muted">
                    Running this test loads{" "}
                    <span className="font-mono">{benchModel}</span> into VRAM first
                    (replacing the currently loaded model).
                  </p>
                )}

                {benchResult && (
                  <div className="rounded-xl bg-canvas border border-border p-3 space-y-2 text-xs">
                    <div className="flex flex-wrap gap-3 font-mono text-[11px] text-emerald-300">
                      <span>Latency: {benchResult.latencyMs} ms</span>
                      {benchResult.genTokPerSec !== undefined && (
                        <span>Decode: {benchResult.genTokPerSec} tok/s</span>
                      )}
                      {benchResult.promptTokPerSec !== undefined && (
                        <span>Prefill: {benchResult.promptTokPerSec} tok/s</span>
                      )}
                      {benchResult.tokens !== undefined && (
                        <span>Tokens: {benchResult.tokens}</span>
                      )}
                    </div>
                    <p className="text-ink whitespace-pre-wrap">{benchResult.content}</p>
                  </div>
                )}
              </section>
            )}
          </div>
        )}

        {subTab === "ini" && (
          <div className="max-w-5xl mx-auto space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="text-xs font-mono text-muted truncate">{iniPath}</div>
              <button
                type="button"
                disabled={iniSaving}
                onClick={handleSaveIni}
                className="px-4 py-2 rounded-xl bg-accent text-white text-xs font-medium disabled:opacity-50 min-h-[40px]"
              >
                {iniSaving ? "Saving..." : "Save models.ini (with backup)"}
              </button>
            </div>

            {iniIssues.length > 0 && (
              <div className="space-y-1.5">
                {iniIssues.map((iss, idx) => (
                  <div
                    key={idx}
                    className={`px-3 py-2 rounded-xl text-xs border ${
                      iss.level === "error"
                        ? "bg-rose-500/12 border-rose-500/40 text-rose-300"
                        : "bg-amber-500/12 border-amber-500/40 text-amber-300"
                    }`}
                  >
                    <strong className="font-mono">Line {iss.line}:</strong> {iss.message}
                  </div>
                ))}
              </div>
            )}

            <textarea
              value={iniText}
              onChange={(e) => setIniText(e.target.value)}
              spellCheck={false}
              rows={24}
              className="w-full p-3.5 rounded-2xl bg-[#070b12] text-slate-200 border border-border font-mono text-xs leading-relaxed focus:outline-none focus:border-accent"
            />
          </div>
        )}

        {subTab === "logs" && (
          <div className="max-w-5xl mx-auto space-y-3">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-mono text-muted truncate">{logPath}</span>
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => handleService("start")}
                  className="px-3 py-1.5 rounded-lg bg-emerald-600/20 text-emerald-300 text-xs font-medium"
                >
                  Start
                </button>
                <button
                  type="button"
                  onClick={() => handleService("stop")}
                  className="px-3 py-1.5 rounded-lg bg-rose-600/20 text-rose-300 text-xs font-medium"
                >
                  Stop
                </button>
                <button
                  type="button"
                  onClick={refreshLogs}
                  className="px-3 py-1.5 rounded-lg bg-elevated border border-border text-xs font-medium"
                >
                  Reload
                </button>
              </div>
            </div>
            <pre className="p-3.5 rounded-2xl bg-[#070b12] text-slate-200 border border-border font-mono text-[11px] leading-relaxed overflow-x-auto whitespace-pre-wrap max-h-[65vh]">
              {logText || "(empty log)"}
            </pre>
          </div>
        )}
      </div>
    </div>
  );
}
