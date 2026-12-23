import { useEffect, useState } from "react";
import type { AppSettings } from "../../shared/types";
import { api } from "../lib/api";

interface Props {
  theme: "dark" | "light";
  onToggleTheme: () => void;
  onSettingsSaved: () => void;
  onLogout?: () => void;
}

export function SettingsView({
  theme,
  onToggleTheme,
  onSettingsSaved,
  onLogout,
}: Props) {
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [form, setForm] = useState({
    llamaServerUrl: "",
    llamaApiKey: "",
    modelsIniPath: "",
    llamaLogPath: "",
    ompCwd: "",
    herdrSession: "",
    serviceTaskName: "",
  });
  const [macHost, setMacHost] = useState(window.location.hostname || "192.168.1.50");
  const [saving, setSaving] = useState(false);
  const [copied, setCopied] = useState(false);
  const [toast, setToast] = useState<string | null>(null);

  useEffect(() => {
    api.getSettings().then((s) => {
      setSettings(s);
      setForm({
        llamaServerUrl: s.llamaServerUrl,
        llamaApiKey: "",
        modelsIniPath: s.modelsIniPath,
        llamaLogPath: s.llamaLogPath,
        ompCwd: s.ompCwd,
        herdrSession: s.herdrSession,
        serviceTaskName: s.serviceTaskName,
      });
    });
  }, []);

  const handleSave = async (e: React.SyntheticEvent<HTMLFormElement>) => {
    e.preventDefault();
    setSaving(true);
    try {
      const payload: Record<string, string> = {
        llamaServerUrl: form.llamaServerUrl,
        modelsIniPath: form.modelsIniPath,
        llamaLogPath: form.llamaLogPath,
        ompCwd: form.ompCwd,
        herdrSession: form.herdrSession,
        serviceTaskName: form.serviceTaskName,
      };
      if (form.llamaApiKey.trim()) {
        payload.llamaApiKey = form.llamaApiKey.trim();
      }
      await api.saveSettings(payload);
      setForm((prev) => ({ ...prev, llamaApiKey: "" }));
      const updated = await api.getSettings();
      setSettings(updated);
      onSettingsSaved();
      setToast("Settings saved.");
      setTimeout(() => setToast(null), 3500);
    } finally {
      setSaving(false);
    }
  };

  let llamaPort = "8080";
  try {
    const u = new URL(form.llamaServerUrl || "http://127.0.0.1:8080");
    if (u.port) llamaPort = u.port;
  } catch {
    // keep 8080
  }

  const macSnippet = `# Add to ~/.omp/agent/models.yml on your Mac (or run ./scripts/macos/attach-omp.sh)
providers:
  home-gpu:
    baseUrl: http://${macHost}:${llamaPort}/v1
    api: openai-completions
    apiKey: HOME_GPU_API_KEY
    compat:
      supportsDeveloperRole: false
      reasoningContentField: reasoning_content
    models:
      - id: main
        name: "Home default (Home GPU)"
        input: [text]
        contextWindow: 16384
        maxTokens: 8192
        reasoning: true
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }`;

  const copySnippet = () => {
    navigator.clipboard.writeText(macSnippet).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    });
  };

  return (
    <div className="flex flex-col h-full bg-canvas overflow-hidden">
      <header className="shrink-0 px-4 py-3 bg-surface border-b border-border flex items-center justify-between gap-2 safe-top">
        <div>
          <h1 className="text-base font-semibold tracking-tight">Settings & Mac Integration</h1>
          <p className="text-xs text-muted">Runtime paths, theme, and macOS omp config</p>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={onToggleTheme}
            className="px-3 py-2 rounded-xl bg-elevated border border-border text-xs font-medium min-h-[38px]"
          >
            {theme === "dark" ? "Light Mode" : "Dark Mode"}
          </button>
          {settings?.authRequired && onLogout && (
            <button
              type="button"
              onClick={onLogout}
              className="px-3 py-2 rounded-xl bg-rose-500/15 text-rose-300 border border-rose-500/30 text-xs font-medium min-h-[38px]"
            >
              Sign Out
            </button>
          )}
        </div>
      </header>

      <div className="flex-1 overflow-y-auto p-4">
        <div className="max-w-3xl mx-auto space-y-5">
          {toast && (
            <div className="px-3 py-2 rounded-xl bg-emerald-500/12 border border-emerald-500/30 text-emerald-300 text-xs">
              {toast}
            </div>
          )}

          {/* Runtime Config Form */}
          <form
            onSubmit={handleSave}
            className="rounded-2xl bg-surface border border-border p-4 space-y-3"
          >
            <h2 className="text-sm font-semibold">Server & Agent Connection</h2>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <label className="space-y-1 text-xs">
                <span className="text-muted">llama-server URL</span>
                <input
                  type="text"
                  value={form.llamaServerUrl}
                  onChange={(e) => setForm({ ...form, llamaServerUrl: e.target.value })}
                  className="w-full px-3 py-2 rounded-xl bg-canvas border border-border font-mono text-xs text-ink"
                />
              </label>
              <label className="space-y-1 text-xs">
                <span className="text-muted">
                  llama-server API Key{" "}
                  {settings?.hasLlamaApiKey ? `(${settings.llamaApiKeyMasked})` : "(unset)"}
                </span>
                <input
                  type="password"
                  value={form.llamaApiKey}
                  onChange={(e) => setForm({ ...form, llamaApiKey: e.target.value })}
                  placeholder="Leave blank to keep current"
                  className="w-full px-3 py-2 rounded-xl bg-canvas border border-border font-mono text-xs text-ink"
                />
              </label>
              <label className="space-y-1 text-xs">
                <span className="text-muted">models.ini Path</span>
                <input
                  type="text"
                  value={form.modelsIniPath}
                  onChange={(e) => setForm({ ...form, modelsIniPath: e.target.value })}
                  className="w-full px-3 py-2 rounded-xl bg-canvas border border-border font-mono text-xs text-ink"
                />
              </label>
              <label className="space-y-1 text-xs">
                <span className="text-muted">llama-server Log Path</span>
                <input
                  type="text"
                  value={form.llamaLogPath}
                  onChange={(e) => setForm({ ...form, llamaLogPath: e.target.value })}
                  className="w-full px-3 py-2 rounded-xl bg-canvas border border-border font-mono text-xs text-ink"
                />
              </label>
              {settings?.agentEnabled && (
              <label className="space-y-1 text-xs">
                <span className="text-muted">Default omp Workspace (cwd)</span>
                <input
                  type="text"
                  value={form.ompCwd}
                  onChange={(e) => setForm({ ...form, ompCwd: e.target.value })}
                  className="w-full px-3 py-2 rounded-xl bg-canvas border border-border font-mono text-xs text-ink"
                />
              </label>
              )}
              {settings?.agentEnabled && (
              <label className="space-y-1 text-xs">
                <span className="text-muted">Herdr Session Name</span>
                <input
                  type="text"
                  value={form.herdrSession}
                  onChange={(e) => setForm({ ...form, herdrSession: e.target.value })}
                  className="w-full px-3 py-2 rounded-xl bg-canvas border border-border font-mono text-xs text-ink"
                />
              </label>
              )}
            </div>
            <div className="flex justify-end pt-1">
              <button
                type="submit"
                disabled={saving}
                className="px-4 py-2 rounded-xl bg-accent text-white text-xs font-medium disabled:opacity-50 min-h-[40px]"
              >
                {saving ? "Saving..." : "Save Settings"}
              </button>
            </div>
          </form>

          {/* macOS omp models.yml generator */}
          <section className="rounded-2xl bg-surface border border-border p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="text-sm font-semibold">Attach macOS omp (`models.yml`)</h2>
                <p className="text-xs text-muted">
                  Use this server&apos;s LAN IP or Tailscale hostname.
                </p>
              </div>
              <button
                type="button"
                onClick={copySnippet}
                className="px-3 py-2 rounded-xl bg-elevated border border-border hover:border-accent text-xs font-medium min-h-[38px]"
              >
                {copied ? "Copied!" : "Copy YAML"}
              </button>
            </div>
            <input
              type="text"
              value={macHost}
              onChange={(e) => setMacHost(e.target.value)}
              placeholder="Server LAN IP or Tailscale host"
              className="w-full sm:w-80 px-3 py-2 rounded-xl bg-canvas border border-border font-mono text-xs text-ink"
            />
            <pre className="p-3.5 rounded-xl bg-[#070b12] text-slate-200 border border-border font-mono text-[11px] leading-relaxed overflow-x-auto">
              {macSnippet}
            </pre>
          </section>

          {/* Diagnostics */}
          {settings && (
            <section className="rounded-2xl bg-surface border border-border p-4 space-y-2">
              <h2 className="text-sm font-semibold">Host Diagnostics</h2>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 text-xs font-mono">
                <div className="p-2.5 rounded-xl bg-elevated/70 border border-border">
                  <div className="text-[10px] text-muted">Platform</div>
                  <div>
                    {settings.hostPlatform}/{settings.hostArch}
                  </div>
                </div>
                <div className="p-2.5 rounded-xl bg-elevated/70 border border-border">
                  <div className="text-[10px] text-muted">Bun</div>
                  <div>{settings.versions.bun}</div>
                </div>
                {settings.agentEnabled && (
                <div className="p-2.5 rounded-xl bg-elevated/70 border border-border">
                  <div className="text-[10px] text-muted">omp</div>
                  <div className="truncate">{settings.versions.omp || "not found"}</div>
                </div>
                )}
                {settings.agentEnabled && (
                <div className="p-2.5 rounded-xl bg-elevated/70 border border-border">
                  <div className="text-[10px] text-muted">Herdr</div>
                  <div className="truncate">{settings.versions.herdr || "not found"}</div>
                </div>
                )}
              </div>
            </section>
          )}
        </div>
      </div>
    </div>
  );
}
