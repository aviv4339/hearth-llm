import { useCallback, useEffect, useState } from "react";
import type { HerdrSnapshot } from "../../shared/types";
import { api } from "../lib/api";
import { PlusIcon, RefreshIcon, SendIcon } from "./Icons";

export function HerdrView() {
  const [snap, setSnap] = useState<HerdrSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [selectedTarget, setSelectedTarget] = useState<{
    id: string;
    kind: "agent" | "pane";
    label: string;
  } | null>(null);
  const [output, setOutput] = useState("");
  const [autoPoll, setAutoPoll] = useState(false);
  const [promptText, setPromptText] = useState("");
  const [sending, setSending] = useState(false);
  const [startingAgent, setStartingAgent] = useState(false);
  const [toast, setToast] = useState<{ kind: "ok" | "err"; text: string } | null>(null);

  const notify = (kind: "ok" | "err", text: string) => {
    setToast({ kind, text });
    setTimeout(() => setToast(null), 4500);
  };

  const refreshSnap = useCallback(async () => {
    try {
      const data = await api.getHerdrSnapshot();
      setSnap(data);
      if (data.available && !selectedTarget) {
        if (data.agents.length > 0) {
          const a = data.agents[0];
          const id = a.name || a.paneId;
          setSelectedTarget({ id, kind: "agent", label: `${id} (${a.kind ?? "agent"})` });
        } else if (data.panes.length > 0) {
          const p = data.panes[0];
          setSelectedTarget({
            id: p.paneId,
            kind: "pane",
            label: `${p.paneId}${p.label ? ` · ${p.label}` : ""}`,
          });
        }
      }
    } catch (err) {
      notify("err", err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [selectedTarget]);

  const readSelected = useCallback(async () => {
    if (!selectedTarget) return;
    try {
      const res = await api.readHerdrOutput(selectedTarget.id, selectedTarget.kind, 140);
      setOutput(res.ok ? res.output : res.error || "Unable to read output");
    } catch (err) {
      setOutput(err instanceof Error ? err.message : String(err));
    }
  }, [selectedTarget]);

  useEffect(() => {
    refreshSnap();
  }, [refreshSnap]);

  useEffect(() => {
    if (!selectedTarget) return;
    readSelected();
    if (!autoPoll) return;
    const t = setInterval(readSelected, 3000);
    return () => clearInterval(t);
  }, [selectedTarget, autoPoll, readSelected]);

  const sendPrompt = async (textOverride?: string) => {
    const text = (textOverride ?? promptText).trim();
    if (!text || !selectedTarget) return;
    setSending(true);
    try {
      const res = await api.promptHerdrAgent(selectedTarget.id, text);
      if (!res.ok) throw new Error(res.error || "Prompt failed");
      if (!textOverride) setPromptText("");
      notify("ok", `Sent prompt to ${selectedTarget.id}`);
      setTimeout(readSelected, 1200);
    } catch (err) {
      notify("err", err instanceof Error ? err.message : String(err));
    } finally {
      setSending(false);
    }
  };

  const sendKey = async (key: string) => {
    if (!selectedTarget) return;
    try {
      const res = await api.sendHerdrKeys(
        selectedTarget.id,
        [key],
        selectedTarget.kind === "agent"
      );
      if (!res.ok) throw new Error(res.error || "send-keys failed");
      notify("ok", `Sent ${key} to ${selectedTarget.id}`);
      setTimeout(readSelected, 700);
    } catch (err) {
      notify("err", err instanceof Error ? err.message : String(err));
    }
  };

  const handleStartOmp = async () => {
    setStartingAgent(true);
    try {
      const res = await api.startHerdrOmp("home-ops");
      if (!res.ok) throw new Error(res.error || "Could not start omp agent");
      notify("ok", res.message || "Started home-ops omp agent");
      await refreshSnap();
    } catch (err) {
      notify("err", err instanceof Error ? err.message : String(err));
    } finally {
      setStartingAgent(false);
    }
  };

  return (
    <div className="flex flex-col h-full bg-canvas overflow-hidden">
      <header className="shrink-0 px-4 py-3 bg-surface border-b border-border flex flex-wrap items-center justify-between gap-2 safe-top">
        <div className="min-w-0">
          <h1 className="text-base font-semibold tracking-tight">Herdr Agent Ops</h1>
          <div className="text-xs text-muted font-mono truncate">
            session: {snap?.session || "hearth-llm"}
          </div>
        </div>
        <div className="flex items-center gap-2">
          <span
            className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium ${
              snap?.available
                ? "bg-emerald-500/15 text-emerald-300 border border-emerald-500/30"
                : "bg-amber-500/15 text-amber-300 border border-amber-500/30"
            }`}
          >
            {snap?.available ? "Running" : "Not Connected"}
          </span>
          <button
            type="button"
            onClick={refreshSnap}
            aria-label="Refresh Herdr snapshot"
            className="p-2 rounded-lg bg-elevated border border-border text-muted hover:text-ink min-h-[38px] min-w-[38px] flex items-center justify-center"
          >
            <RefreshIcon className="w-4 h-4" />
          </button>
        </div>
      </header>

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

      <div className="flex-1 overflow-y-auto p-4">
        <div className="max-w-5xl mx-auto space-y-4">
          {loading ? (
            <div className="rounded-2xl bg-surface border border-border p-6 text-center text-xs text-muted">
              Inspecting Herdr session...
            </div>
          ) : !snap?.available ? (
            <div className="rounded-2xl bg-surface border border-border p-5 space-y-3 text-xs">
              <h2 className="text-sm font-semibold text-amber-300">
                Herdr session &quot;{snap?.session || "hearth-llm"}&quot; is not running on this host
              </h2>
              <p className="text-muted leading-relaxed">
                {snap?.error ||
                  "Start the persistent Herdr server on your Windows 11 GPU box so the maintenance omp agent stays alive across reboots and disconnects."}
              </p>
              <pre className="p-3 rounded-xl bg-[#070b12] text-slate-200 border border-border font-mono text-[11px] overflow-x-auto">
{`# On Windows 11 (run scripts/windows/04-setup-omp-and-herdr.ps1):
herdr --session hearth-llm server --allow-unelevated-clients
herdr --session hearth-llm agent list`}
              </pre>
            </div>
          ) : (
            <>
              {/* Agents & Panes Grid */}
              <section className="rounded-2xl bg-surface border border-border p-4 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h2 className="text-sm font-semibold">
                    Live Agents & Panes ({snap.agents.length} agents · {snap.panes.length} panes)
                  </h2>
                  <button
                    type="button"
                    disabled={startingAgent}
                    onClick={handleStartOmp}
                    className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-accent text-white text-xs font-medium disabled:opacity-50 min-h-[38px]"
                  >
                    <PlusIcon className="w-3.5 h-3.5" />
                    {startingAgent ? "Starting..." : "Launch home-ops omp"}
                  </button>
                </div>

                <div className="flex flex-wrap gap-2">
                  {snap.agents.map((a) => {
                    const id = a.name || a.paneId;
                    const active = selectedTarget?.id === id && selectedTarget.kind === "agent";
                    return (
                      <button
                        key={a.paneId}
                        type="button"
                        onClick={() =>
                          setSelectedTarget({
                            id,
                            kind: "agent",
                            label: `${id} (${a.kind ?? "agent"})`,
                          })
                        }
                        className={`px-3 py-2 rounded-xl border text-left text-xs transition min-h-[44px] ${
                          active
                            ? "bg-accent/15 border-accent text-ink"
                            : "bg-elevated border-border text-muted hover:text-ink"
                        }`}
                      >
                        <div className="font-mono font-semibold text-ink">{id}</div>
                        <div className="text-[10px] font-mono">
                          {a.kind || "agent"} ·{" "}
                          <span className="text-emerald-400">{a.status || "idle"}</span>
                        </div>
                      </button>
                    );
                  })}

                  {snap.panes
                    .filter((p) => !p.agentName)
                    .map((p) => {
                      const active =
                        selectedTarget?.id === p.paneId && selectedTarget.kind === "pane";
                      return (
                        <button
                          key={p.paneId}
                          type="button"
                          onClick={() =>
                            setSelectedTarget({
                              id: p.paneId,
                              kind: "pane",
                              label: `${p.paneId}${p.label ? ` · ${p.label}` : ""}`,
                            })
                          }
                          className={`px-3 py-2 rounded-xl border text-left text-xs transition min-h-[44px] ${
                            active
                              ? "bg-accent/15 border-accent text-ink"
                              : "bg-elevated border-border text-muted hover:text-ink"
                          }`}
                        >
                          <div className="font-mono font-semibold text-ink">{p.paneId}</div>
                          <div className="text-[10px] font-mono">{p.label || "shell pane"}</div>
                        </button>
                      );
                    })}
                </div>
              </section>

              {/* Selected Pane/Agent Live Terminal View */}
              {selectedTarget && (
                <section className="rounded-2xl bg-surface border border-border p-4 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="font-mono text-xs font-semibold">
                      {selectedTarget.label}
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <label className="inline-flex items-center gap-1.5 text-xs text-muted px-2 py-1 rounded bg-elevated">
                        <input
                          type="checkbox"
                          checked={autoPoll}
                          onChange={(e) => setAutoPoll(e.target.checked)}
                        />
                        Auto-refresh
                      </label>
                      <button
                        type="button"
                        onClick={readSelected}
                        className="px-2.5 py-1.5 rounded-lg bg-elevated border border-border text-xs"
                      >
                        Read
                      </button>
                      <button
                        type="button"
                        onClick={() => sendKey("esc")}
                        className="px-2.5 py-1.5 rounded-lg bg-elevated border border-border text-xs font-mono"
                      >
                        ESC
                      </button>
                      <button
                        type="button"
                        onClick={() => sendKey("ctrl+c")}
                        className="px-2.5 py-1.5 rounded-lg bg-rose-500/15 text-rose-300 border border-rose-500/30 text-xs font-mono"
                      >
                        Ctrl+C
                      </button>
                    </div>
                  </div>

                  <pre className="p-3.5 rounded-xl bg-[#070b12] text-slate-200 border border-border font-mono text-[11px] leading-relaxed overflow-x-auto whitespace-pre-wrap max-h-[42vh]">
                    {output || "(no output captured yet)"}
                  </pre>

                  {selectedTarget.kind === "agent" && (
                    <div className="space-y-2.5">
                      <div className="flex flex-wrap gap-1.5">
                        {[
                          "Check nvidia-smi VRAM, temp, power limit, and confirm llama-server is healthy",
                          "Inspect C:\\AI\\logs\\llama-server.log for any OOM or CUDA errors",
                          "Verify C:\\AI\\config\\models.ini against 16 GB VRAM rules",
                        ].map((quick) => (
                          <button
                            key={quick}
                            type="button"
                            disabled={sending}
                            onClick={() => sendPrompt(quick)}
                            className="px-2.5 py-1.5 rounded-lg bg-elevated border border-border hover:border-accent text-[11px] text-left text-ink"
                          >
                            {quick}
                          </button>
                        ))}
                      </div>

                      <form
                        onSubmit={(e) => {
                          e.preventDefault();
                          sendPrompt();
                        }}
                        className="flex gap-2"
                      >
                        <input
                          type="text"
                          value={promptText}
                          onChange={(e) => setPromptText(e.target.value)}
                          placeholder={`Send prompt to Herdr agent ${selectedTarget.id}...`}
                          className="flex-1 min-w-0 px-3 py-2.5 rounded-xl bg-canvas border border-border text-xs text-ink"
                        />
                        <button
                          type="submit"
                          disabled={sending || !promptText.trim()}
                          className="inline-flex items-center gap-1.5 px-4 py-2.5 rounded-xl bg-accent text-white text-xs font-medium disabled:opacity-40 min-h-[42px]"
                        >
                          <SendIcon className="w-4 h-4" />
                          <span>Send</span>
                        </button>
                      </form>
                    </div>
                  )}
                </section>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
