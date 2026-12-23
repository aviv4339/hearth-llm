import type { HerdrAgentInfo, HerdrSnapshot } from "../shared/types";
import type { RuntimeConfig } from "./config";

export class HerdrClient {
  constructor(private getConfig: () => RuntimeConfig) {}

  private async exec(
    args: string[],
    timeoutMs = 15_000
  ): Promise<{ ok: boolean; stdout: string; stderr: string; code: number }> {
    const cfg = this.getConfig();
    const fullArgs = cfg.herdrSession
      ? ["--session", cfg.herdrSession, ...args]
      : args;
    try {
      const proc = Bun.spawn([cfg.herdrBin, ...fullArgs], {
        stdout: "pipe",
        stderr: "pipe",
      });
      const timer = setTimeout(() => {
        try {
          proc.kill();
        } catch {
          // ignore
        }
      }, timeoutMs);
      const [stdout, stderr, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      clearTimeout(timer);
      return { ok: code === 0, stdout: stdout.trim(), stderr: stderr.trim(), code };
    } catch (err) {
      return {
        ok: false,
        stdout: "",
        stderr: err instanceof Error ? err.message : String(err),
        code: -1,
      };
    }
  }

  async getSnapshot(): Promise<HerdrSnapshot> {
    const cfg = this.getConfig();
    const snapRes = await this.exec(["api", "snapshot"], 8000);
    if (!snapRes.ok) {
      const statusRes = await this.exec(["status", "server"], 5000);
      return {
        available: false,
        session: cfg.herdrSession,
        serverStatus: statusRes.ok ? statusRes.stdout : "stopped",
        workspaces: [],
        agents: [],
        panes: [],
        error:
          snapRes.stderr ||
          statusRes.stderr ||
          `Herdr session "${cfg.herdrSession}" is not running. Start with: herdr --session ${cfg.herdrSession} server`,
      };
    }

    try {
      const parsed = JSON.parse(snapRes.stdout) as {
        result?: {
          workspaces?: Array<Record<string, unknown>>;
          panes?: Array<Record<string, unknown>>;
          agents?: Array<Record<string, unknown>>;
        };
      };
      const result = parsed.result ?? {};
      const workspaces = (result.workspaces ?? []).map((w) => ({
        id: String(w.workspace_id ?? w.id ?? ""),
        label: typeof w.label === "string" ? w.label : undefined,
        cwd: typeof w.cwd === "string" ? w.cwd : undefined,
        tabCount: Array.isArray(w.tabs) ? w.tabs.length : undefined,
      }));
      const agents: HerdrAgentInfo[] = (result.agents ?? []).map((a) => ({
        name: typeof a.name === "string" ? a.name : undefined,
        paneId: String(a.pane_id ?? a.paneId ?? ""),
        workspaceId: typeof a.workspace_id === "string" ? a.workspace_id : undefined,
        tabId: typeof a.tab_id === "string" ? a.tab_id : undefined,
        kind: typeof a.kind === "string" ? a.kind : typeof a.agent_kind === "string" ? a.agent_kind : undefined,
        status: typeof a.status === "string" ? a.status : typeof a.state === "string" ? a.state : undefined,
        cwd: typeof a.cwd === "string" ? a.cwd : undefined,
        title: typeof a.title === "string" ? a.title : undefined,
      }));
      const agentByPane = new Map(agents.map((a) => [a.paneId, a]));
      const panes = (result.panes ?? []).map((p) => {
        const paneId = String(p.pane_id ?? p.id ?? "");
        const ag = agentByPane.get(paneId);
        return {
          paneId,
          workspaceId: typeof p.workspace_id === "string" ? p.workspace_id : undefined,
          tabId: typeof p.tab_id === "string" ? p.tab_id : undefined,
          label: typeof p.label === "string" ? p.label : undefined,
          cwd: typeof p.cwd === "string" ? p.cwd : undefined,
          agentName: ag?.name,
          agentKind: ag?.kind,
          agentStatus: ag?.status,
        };
      });
      return {
        available: true,
        session: cfg.herdrSession,
        serverStatus: "running",
        workspaces,
        agents,
        panes,
      };
    } catch (err) {
      return {
        available: false,
        session: cfg.herdrSession,
        serverStatus: "error",
        workspaces: [],
        agents: [],
        panes: [],
        error: `Failed to parse herdr snapshot: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  async readOutput(
    target: string,
    isAgent: boolean,
    lines = 120
  ): Promise<{ ok: boolean; output: string; error?: string }> {
    const safeLines = String(Math.max(10, Math.min(lines, 500)));
    const cmd = isAgent
      ? ["agent", "read", target, "--source", "recent-unwrapped", "--lines", safeLines]
      : ["pane", "read", target, "--source", "recent-unwrapped", "--lines", safeLines];
    const res = await this.exec(cmd, 10_000);
    if (!res.ok) {
      return { ok: false, output: "", error: res.stderr || "Failed to read output" };
    }
    try {
      const parsed = JSON.parse(res.stdout) as {
        result?: { text?: string; content?: string; output?: string };
      };
      const text =
        parsed.result?.text ??
        parsed.result?.content ??
        parsed.result?.output ??
        res.stdout;
      return { ok: true, output: text };
    } catch {
      return { ok: true, output: res.stdout };
    }
  }

  async promptAgent(
    target: string,
    text: string
  ): Promise<{ ok: boolean; result?: unknown; error?: string }> {
    const res = await this.exec(["agent", "prompt", target, text], 20_000);
    if (!res.ok) {
      return { ok: false, error: res.stderr || "Failed to prompt Herdr agent" };
    }
    try {
      return { ok: true, result: JSON.parse(res.stdout) };
    } catch {
      return { ok: true, result: res.stdout };
    }
  }

  async sendKeys(
    target: string,
    keys: string[],
    isAgent = true
  ): Promise<{ ok: boolean; error?: string }> {
    const safeKeys = keys.filter((k) => /^[a-zA-Z0-9+_.-]{1,24}$/.test(k));
    if (safeKeys.length === 0) {
      return { ok: false, error: "No valid keys supplied" };
    }
    const res = await this.exec(
      [isAgent ? "agent" : "pane", "send-keys", target, ...safeKeys],
      10_000
    );
    return res.ok ? { ok: true } : { ok: false, error: res.stderr || "send-keys failed" };
  }

  async startOmpAgent(
    name: string,
    cwd: string
  ): Promise<{ ok: boolean; message?: string; error?: string }> {
    if (!/^[a-z][a-z0-9_-]{0,31}$/.test(name)) {
      return { ok: false, error: "Agent name must match [a-z][a-z0-9_-]{0,31}" };
    }
    const wsRes = await this.exec(["workspace", "create", "--cwd", cwd, "--label", name], 15_000);
    if (!wsRes.ok) {
      return { ok: false, error: wsRes.stderr || "Failed to create workspace" };
    }
    let paneId = "";
    try {
      const parsed = JSON.parse(wsRes.stdout) as {
        result?: { root_pane?: { pane_id?: string } };
      };
      paneId = parsed.result?.root_pane?.pane_id ?? "";
    } catch {
      return { ok: false, error: "Could not parse created workspace pane_id" };
    }
    if (!paneId) return { ok: false, error: "Missing pane_id from workspace create" };

    const startRes = await this.exec(
      ["agent", "start", name, "--kind", "omp", "--pane", paneId, "--", "--cwd", cwd],
      35_000
    );
    if (!startRes.ok) {
      return { ok: false, error: startRes.stderr || "Failed to start omp in Herdr pane" };
    }
    return { ok: true, message: `Started omp agent "${name}" in pane ${paneId}` };
  }
}
