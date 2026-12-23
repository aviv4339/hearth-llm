import type {
  AppSettings,
  AvailableModel,
  ChatMessage,
  ChatSummary,
  GpuTelemetry,
  HerdrSnapshot,
  IniValidationIssue,
  LlamaModelInfo,
  OmpSessionState,
  ServerWsEvent,
} from "../../shared/types";

async function req<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    credentials: "same-origin",
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...(init?.headers ?? {}),
    },
  });
  if (!res.ok) {
    let msg = `HTTP ${res.status}`;
    try {
      const body = (await res.json()) as { error?: string; message?: string };
      msg = body.error || body.message || msg;
    } catch {
      // ignore
    }
    throw new Error(msg);
  }
  return (await res.json()) as T;
}

export const api = {
  authStatus: () =>
    req<{ required: boolean; authenticated: boolean; agent: boolean }>("/api/auth/status"),
  login: (token: string) =>
    req<{ ok: boolean }>("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ token }),
    }),
  logout: () => req<{ ok: boolean }>("/api/auth/logout", { method: "POST" }),

  // Chats
  listChats: (params?: { q?: string; archived?: boolean }) => {
    const sp = new URLSearchParams();
    if (params?.q) sp.set("q", params.q);
    if (params?.archived !== undefined) sp.set("archived", String(params.archived));
    const qs = sp.toString();
    return req<{ chats: ChatSummary[] }>(`/api/chats${qs ? `?${qs}` : ""}`);
  },
  createChat: (body: {
    title?: string;
    cwd?: string;
    model?: string;
    thinkingLevel?: string;
  }) =>
    req<{ sessionId: string; state: OmpSessionState }>("/api/chats", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  getChat: (id: string) =>
    req<{
      sessionId: string;
      title: string;
      cwd: string;
      pinned: boolean;
      archived: boolean;
      tags: string[];
      state: OmpSessionState | null;
      messages: ChatMessage[];
    }>(`/api/chats/${encodeURIComponent(id)}`),
  updateChat: (
    id: string,
    patch: { title?: string; pinned?: boolean; archived?: boolean; tags?: string[] }
  ) =>
    req<{ ok: boolean }>(`/api/chats/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),
  deleteChat: (id: string) =>
    req<{ ok: boolean; deleted: boolean }>(`/api/chats/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
  forkChat: (id: string) =>
    req<{ ok: boolean; sessionId: string }>(
      `/api/chats/${encodeURIComponent(id)}/fork`,
      { method: "POST" }
    ),
  getChatModels: (id: string) =>
    req<{ models: AvailableModel[] }>(
      `/api/chats/${encodeURIComponent(id)}/models`
    ),
  getGlobalModels: () => req<{ models: AvailableModel[] }>("/api/omp/models"),

  // Inference & GPU
  getInferenceStatus: () =>
    req<{
      llama: {
        reachable: boolean;
        url: string;
        models: LlamaModelInfo[];
        loadedModel: string | null;
        error?: string;
      };
      gpu: GpuTelemetry;
    }>("/api/inference/status"),
  loadModel: (model: string) =>
    req<{ ok: boolean }>("/api/inference/load", {
      method: "POST",
      body: JSON.stringify({ model }),
    }),
  unloadModel: (model?: string) =>
    req<{ ok: boolean; unloaded?: string[] }>("/api/inference/unload", {
      method: "POST",
      body: JSON.stringify(model ? { model } : {}),
    }),
  downloadModel: (model: string) =>
    req<{ ok: boolean; model: string; status: string; totalBytes?: number }>(
      "/api/inference/download",
      {
        method: "POST",
        body: JSON.stringify({ model }),
      }
    ),
  setDefaultModel: (model: string) =>
    req<{ ok: boolean; model: string; ompUpdated: boolean }>("/api/inference/default", {
      method: "POST",
      body: JSON.stringify({ model }),
    }),
  deleteModel: (model: string) =>
    req<{ ok: boolean; model: string; freedBytes: number }>("/api/inference/delete", {
      method: "POST",
      body: JSON.stringify({ model }),
    }),
  benchmarkModel: (model: string, prompt?: string) =>
    req<{
      ok: boolean;
      result: {
        model: string;
        content: string;
        latencyMs: number;
        promptTokPerSec?: number;
        genTokPerSec?: number;
        tokens?: number;
      };
    }>("/api/inference/benchmark", {
      method: "POST",
      body: JSON.stringify({ model, prompt }),
    }),
  getModelsIni: () =>
    req<{
      path: string;
      exists: boolean;
      content: string;
      issues: IniValidationIssue[];
    }>("/api/inference/models-ini"),
  saveModelsIni: (content: string) =>
    req<{
      ok: boolean;
      path: string;
      backupPath?: string;
      issues: IniValidationIssue[];
    }>("/api/inference/models-ini", {
      method: "PUT",
      body: JSON.stringify({ content }),
    }),
  getLogs: (lines = 120) =>
    req<{ path: string; exists: boolean; text: string }>(
      `/api/inference/logs?lines=${lines}`
    ),
  controlService: (action: "restart" | "start" | "stop") =>
    req<{ ok: boolean; message: string }>("/api/inference/service", {
      method: "POST",
      body: JSON.stringify({ action }),
    }),

  // Herdr
  getHerdrSnapshot: () => req<HerdrSnapshot>("/api/herdr/snapshot"),
  readHerdrOutput: (target: string, kind: "agent" | "pane" = "agent", lines = 120) =>
    req<{ ok: boolean; output: string; error?: string }>(
      `/api/herdr/read?target=${encodeURIComponent(target)}&kind=${kind}&lines=${lines}`
    ),
  promptHerdrAgent: (target: string, text: string) =>
    req<{ ok: boolean; error?: string }>("/api/herdr/prompt", {
      method: "POST",
      body: JSON.stringify({ target, text }),
    }),
  sendHerdrKeys: (target: string, keys: string[], isAgent = true) =>
    req<{ ok: boolean; error?: string }>("/api/herdr/keys", {
      method: "POST",
      body: JSON.stringify({ target, keys, isAgent }),
    }),
  startHerdrOmp: (name: string, cwd?: string) =>
    req<{ ok: boolean; message?: string; error?: string }>("/api/herdr/start-omp", {
      method: "POST",
      body: JSON.stringify({ name, cwd }),
    }),

  // Settings
  getSettings: () => req<AppSettings>("/api/settings"),
  saveSettings: (patch: Record<string, string>) =>
    req<{ ok: boolean }>("/api/settings", {
      method: "PUT",
      body: JSON.stringify(patch),
    }),
};

export class ChatSocket {
  private ws: WebSocket | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;
  private currentSessionId: string | null = null;
  private queue: string[] = [];

  constructor(
    private onEvent: (ev: ServerWsEvent) => void,
    private onStatus: (connected: boolean) => void
  ) {}

  connect(): void {
    this.closed = false;
    const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
    const ws = new WebSocket(`${proto}//${window.location.host}/ws`);
    this.ws = ws;

    ws.onopen = () => {
      this.onStatus(true);
      if (this.currentSessionId) {
        ws.send(
          JSON.stringify({ type: "subscribe", sessionId: this.currentSessionId })
        );
      }
      while (this.queue.length > 0) {
        const msg = this.queue.shift()!;
        ws.send(msg);
      }
    };

    ws.onmessage = (e) => {
      try {
        const ev = JSON.parse(String(e.data)) as ServerWsEvent;
        this.onEvent(ev);
      } catch {
        // ignore
      }
    };

    ws.onclose = () => {
      this.onStatus(false);
      this.ws = null;
      if (!this.closed) {
        this.reconnectTimer = setTimeout(() => this.connect(), 2000);
      }
    };

    ws.onerror = () => {
      ws.close();
    };
  }

  subscribe(sessionId: string): void {
    this.currentSessionId = sessionId;
    this.send({ type: "subscribe", sessionId });
  }

  send(payload: Record<string, unknown>): void {
    const raw = JSON.stringify(payload);
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(raw);
    } else {
      this.queue.push(raw);
    }
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.reconnectTimer ?? undefined);
    this.ws?.close();
    this.ws = null;
  }
}
