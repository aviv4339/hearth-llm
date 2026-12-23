import { randomUUID } from "node:crypto";
import type {
  AvailableModel,
  ChatMessage,
  ContentBlock,
  OmpSessionState,
  PendingDialog,
  ServerWsEvent,
} from "../shared/types";
import type { RuntimeConfig } from "./config";

interface PendingRequest {
  resolve: (data: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface ChunkAccumulator {
  count: number;
  byteLength: number;
  parts: Map<number, Buffer>;
}

type EventListener = (event: ServerWsEvent) => void;

export class OmpRpcSession {
  public readonly sessionId: string;
  public sessionPath: string;
  public cwd: string;
  public title: string;
  public lastActivity = Date.now();

  private proc: Bun.Subprocess | null = null;
  private writer: { write(chunk: string): unknown; flush?(): unknown; end?(): unknown } | null = null;
  private pending = new Map<string, PendingRequest>();
  private listeners = new Set<EventListener>();
  private chunks = new Map<string, ChunkAccumulator>();
  private maxReassembledBytes = 64 * 1024 * 1024;
  private readyPromise: Promise<void> | null = null;
  private resolveReady: (() => void) | null = null;
  private rejectReady: ((e: Error) => void) | null = null;
  private reqCounter = 0;
  private closed = false;

  public state: OmpSessionState;
  public messages: ChatMessage[] = [];
  private streamingMessages = new Map<string, ChatMessage>();

  constructor(
    private getConfig: () => RuntimeConfig,
    opts: {
      sessionId?: string;
      sessionPath?: string;
      cwd: string;
      title?: string;
      initialModel?: string;
      initialThinking?: string;
      existingMessages?: ChatMessage[];
    }
  ) {
    this.sessionId = opts.sessionId || randomUUID();
    this.sessionPath = opts.sessionPath || "";
    this.cwd = opts.cwd;
    this.title = opts.title || "New Chat";
    if (opts.existingMessages) {
      this.messages = [...opts.existingMessages];
    }
    this.state = {
      sessionId: this.sessionId,
      sessionPath: this.sessionPath,
      title: this.title,
      cwd: this.cwd,
      availableThinkingLevels: ["off", "minimal", "low", "medium", "high", "xhigh", "auto"],
      streaming: false,
      queue: { steering: [], followUp: [] },
      pendingDialog: null,
      activeTools: {},
    };
    this.initialModel = opts.initialModel;
    this.initialThinking = opts.initialThinking;
  }

  private initialModel?: string;
  private initialThinking?: string;

  public addListener(fn: EventListener): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  public listenerCount(): number {
    return this.listeners.size;
  }

  public isAlive(): boolean {
    return this.proc !== null && !this.closed;
  }

  private emit(ev: ServerWsEvent): void {
    this.lastActivity = Date.now();
    for (const fn of this.listeners) {
      try {
        fn(ev);
      } catch {
        // Isolate subscriber errors
      }
    }
  }

  public async ensureStarted(): Promise<void> {
    if (this.readyPromise && !this.closed) {
      return this.readyPromise;
    }
    this.closed = false;
    const deferred = Promise.withResolvers<void>();
    this.readyPromise = deferred.promise;
    this.resolveReady = deferred.resolve;
    this.rejectReady = deferred.reject;

    const cfg = this.getConfig();
    const args: string[] = ["--mode", "rpc-ui", "--cwd", this.cwd];
    if (this.sessionPath) {
      args.push("--resume", this.sessionPath);
    } else {
      args.push("--session-id", this.sessionId);
    }
    if (this.initialModel) {
      args.push("--model", this.initialModel);
    }
    if (this.initialThinking) {
      args.push("--thinking", this.initialThinking);
    }

    const proc = Bun.spawn([cfg.ompBin, ...args], {
      cwd: this.cwd,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env },
    });

    this.proc = proc;
    this.writer = proc.stdin as unknown as {
      write(chunk: string): unknown;
      flush?(): unknown;
      end?(): unknown;
    };

    const startupTimer = setTimeout(() => {
      if (this.rejectReady) {
        const rej = this.rejectReady;
        this.rejectReady = null;
        this.resolveReady = null;
        rej(new Error("Timed out waiting for omp --mode rpc ready frame"));
      }
    }, 30_000);

    this.readStdout(proc.stdout as ReadableStream<Uint8Array>, startupTimer);
    this.readStderr(proc.stderr as ReadableStream<Uint8Array>);

    proc.exited.then((code) => {
      clearTimeout(startupTimer);
      this.closed = true;
      this.proc = null;
      this.writer = null;
      this.state.streaming = false;
      if (this.rejectReady) {
        const rej = this.rejectReady;
        this.rejectReady = null;
        this.resolveReady = null;
        rej(new Error(`omp exited before ready (code ${code})`));
      }
      for (const [, p] of this.pending) {
        clearTimeout(p.timer);
        p.reject(new Error(`omp process exited (code ${code})`));
      }
      this.pending.clear();
      this.emit({ type: "session_state", sessionId: this.sessionId, state: this.state });
    });

    await this.readyPromise;

    // Negotiate protocol v2 for large frames (> 1 MiB)
    try {
      await this.sendCommand("negotiate_protocol", { protocolVersion: 2 });
    } catch {
      // Fallback gracefully to v1 if unsupported
    }

    await this.refreshState();
    return;
  }

  private async readStderr(stream: ReadableStream<Uint8Array>): Promise<void> {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const text = decoder.decode(value, { stream: true }).trim();
        if (text) {
          console.error(`[omp-rpc ${this.sessionId.slice(0, 8)}] ${text}`);
        }
      }
    } catch {
      // Ignore stream close
    }
  }

  private async readStdout(
    stream: ReadableStream<Uint8Array>,
    startupTimer: ReturnType<typeof setTimeout>
  ): Promise<void> {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let nl: number;
        while ((nl = buffer.indexOf("\n")) !== -1) {
          const line = buffer.slice(0, nl).trim();
          buffer = buffer.slice(nl + 1);
          if (!line) continue;
          let frame: Record<string, unknown>;
          try {
            frame = JSON.parse(line) as Record<string, unknown>;
          } catch {
            continue;
          }
          this.handleFrame(frame, startupTimer);
        }
      }
    } catch {
      // Process exited
    }
  }

  private handleFrame(
    frame: Record<string, unknown>,
    startupTimer: ReturnType<typeof setTimeout>
  ): void {
    const type = String(frame.type ?? "");

    // Protocol v2 chunk reassembly
    if (type === "rpc_chunk") {
      const chunkId = String(frame.chunkId ?? "");
      const index = Number(frame.index ?? -1);
      const count = Number(frame.count ?? 0);
      const byteLength = Number(frame.byteLength ?? 0);
      const data = String(frame.data ?? "");
      if (!chunkId || index < 0 || count <= 0 || byteLength > this.maxReassembledBytes) {
        return;
      }
      let acc = this.chunks.get(chunkId);
      if (!acc) {
        acc = { count, byteLength, parts: new Map() };
        this.chunks.set(chunkId, acc);
      }
      acc.parts.set(index, Buffer.from(data, "base64"));
      if (acc.parts.size === acc.count) {
        this.chunks.delete(chunkId);
        const ordered: Buffer[] = [];
        for (let i = 0; i < acc.count; i++) {
          const part = acc.parts.get(i);
          if (!part) return;
          ordered.push(part);
        }
        const combined = Buffer.concat(ordered);
        if (combined.length === acc.byteLength) {
          try {
            const inner = JSON.parse(combined.toString("utf-8")) as Record<string, unknown>;
            this.handleFrame(inner, startupTimer);
          } catch {
            // Invalid reassembled JSON
          }
        }
      }
      return;
    }

    if (type === "ready") {
      clearTimeout(startupTimer);
      if (typeof frame.maxReassembledFrameBytes === "number") {
        this.maxReassembledBytes = frame.maxReassembledFrameBytes;
      }
      if (this.resolveReady) {
        const res = this.resolveReady;
        this.resolveReady = null;
        this.rejectReady = null;
        res();
      }
      return;
    }

    if (type === "response") {
      const id = typeof frame.id === "string" ? frame.id : "";
      const req = this.pending.get(id);
      if (req) {
        this.pending.delete(id);
        clearTimeout(req.timer);
        if (frame.success) {
          req.resolve(frame.data);
        } else {
          req.reject(new Error(String(frame.error ?? "RPC command failed")));
        }
      }
      return;
    }

    if (type === "agent_start") {
      this.state.streaming = true;
      this.emit({ type: "session_state", sessionId: this.sessionId, state: this.state });
      return;
    }

    if (type === "agent_end") {
      if (frame.isTerminal !== false) {
        this.state.streaming = false;
        this.emit({ type: "session_state", sessionId: this.sessionId, state: this.state });
      }
      return;
    }

    if (type === "message_start") {
      const msgId = String(frame.messageId ?? randomUUID());
      const raw = (frame.message ?? {}) as Record<string, unknown>;
      const msg = this.normalizeRpcMessage(msgId, raw, true);
      this.streamingMessages.set(msgId, msg);
      this.upsertMessage(msg);
      this.emit({ type: "message_start", sessionId: this.sessionId, message: msg });
      return;
    }

    if (type === "message_update") {
      const msgId = String(frame.messageId ?? "");
      const ev = (frame.assistantMessageEvent ?? {}) as Record<string, unknown>;
      const evType = String(ev.type ?? "");
      if (evType === "text_delta" || evType === "thinking_delta") {
        const delta = String(ev.delta ?? "");
        const deltaType = evType === "thinking_delta" ? "thinking" : "text";
        let cur = this.streamingMessages.get(msgId);
        if (!cur) {
          cur = {
            id: msgId || randomUUID(),
            role: "assistant",
            timestamp: Date.now(),
            content: [],
            streaming: true,
          };
          this.streamingMessages.set(cur.id, cur);
          this.upsertMessage(cur);
        }
        const last = cur.content[cur.content.length - 1];
        if (deltaType === "text") {
          if (last && last.type === "text") {
            last.text = (last.text ?? "") + delta;
          } else {
            cur.content.push({ type: "text", text: delta });
          }
        } else {
          if (last && last.type === "thinking") {
            last.thinking = (last.thinking ?? "") + delta;
          } else {
            cur.content.push({ type: "thinking", thinking: delta });
          }
        }
        this.emit({
          type: "message_delta",
          sessionId: this.sessionId,
          messageId: cur.id,
          deltaType,
          delta,
        });
      }
      return;
    }

    if (type === "message_end") {
      const msgId = String(frame.messageId ?? randomUUID());
      const raw = (frame.message ?? {}) as Record<string, unknown>;
      const msg = this.normalizeRpcMessage(msgId, raw, false);
      this.streamingMessages.delete(msgId);
      this.upsertMessage(msg);
      this.emit({ type: "message_end", sessionId: this.sessionId, message: msg });
      return;
    }

    if (type === "tool_execution_start") {
      const toolCallId = String(frame.toolCallId ?? randomUUID());
      const toolName = String(frame.toolName ?? "tool");
      this.state.activeTools[toolCallId] = {
        toolCallId,
        toolName,
        args: frame.args,
        status: "running",
      };
      this.emit({
        type: "tool_update",
        sessionId: this.sessionId,
        toolCallId,
        toolName,
        status: "running",
        args: frame.args,
      });
      return;
    }

    if (type === "tool_execution_update") {
      const toolCallId = String(frame.toolCallId ?? "");
      const toolName = String(frame.toolName ?? "tool");
      const out = this.extractToolOutput(frame.partialResult);
      const existing = this.state.activeTools[toolCallId];
      if (existing) existing.partialOutput = out;
      this.emit({
        type: "tool_update",
        sessionId: this.sessionId,
        toolCallId,
        toolName,
        status: "running",
        output: out,
      });
      return;
    }

    if (type === "tool_execution_end") {
      const toolCallId = String(frame.toolCallId ?? "");
      const toolName = String(frame.toolName ?? "tool");
      const isError = Boolean(frame.isError);
      const out = this.extractToolOutput(frame.result);
      const status = isError ? "error" : "done";
      this.state.activeTools[toolCallId] = {
        ...(this.state.activeTools[toolCallId] ?? { toolCallId, toolName }),
        status,
        resultText: out,
      };
      this.emit({
        type: "tool_update",
        sessionId: this.sessionId,
        toolCallId,
        toolName,
        status,
        output: out,
      });
      return;
    }

    if (type === "prompt_result") {
      this.state.streaming = false;
      this.state.activeTools = {};
      const status = String(frame.status ?? "completed");
      const errObj = frame.error as { message?: string } | undefined;
      this.emit({
        type: "prompt_done",
        sessionId: this.sessionId,
        status,
        error: errObj?.message,
      });
      this.refreshState().catch(() => {});
      return;
    }

    if (type === "queue_update") {
      this.state.queue = {
        steering: Array.isArray(frame.steering) ? frame.steering.map(String) : [],
        followUp: Array.isArray(frame.followUp) ? frame.followUp.map(String) : [],
      };
      this.emit({ type: "session_state", sessionId: this.sessionId, state: this.state });
      return;
    }

    if (
      type === "model_changed" ||
      type === "thinking_level_changed" ||
      type === "config_update" ||
      type === "session_info_update"
    ) {
      if (type === "session_info_update" && typeof frame.title === "string") {
        this.title = frame.title;
        this.state.title = frame.title;
      }
      this.refreshState().catch(() => {});
      return;
    }

    if (type === "notice") {
      this.emit({
        type: "notice",
        sessionId: this.sessionId,
        level: String(frame.level ?? "info"),
        message: String(frame.message ?? ""),
      });
      return;
    }

    if (type === "command_output" && typeof frame.text === "string") {
      this.emit({
        type: "notice",
        sessionId: this.sessionId,
        level: "info",
        message: frame.text,
      });
      return;
    }

    if (type === "extension_ui_request") {
      const method = String(frame.method ?? "");
      if (method === "cancel") {
        const targetId = String(frame.targetId ?? "");
        if (this.state.pendingDialog?.id === targetId) {
          this.state.pendingDialog = null;
        }
        this.emit({ type: "dialog_cancel", sessionId: this.sessionId, targetId });
        return;
      }
      if (
        method === "notify" ||
        method === "setStatus" ||
        method === "setWidget" ||
        method === "set_editor_text" ||
        method === "open_url"
      ) {
        if (method === "notify" && typeof frame.message === "string") {
          this.emit({
            type: "notice",
            sessionId: this.sessionId,
            level: String(frame.notifyType ?? "info"),
            message: frame.message,
          });
        }
        return;
      }
      const dialog: PendingDialog = {
        id: String(frame.id ?? randomUUID()),
        method,
        title: typeof frame.title === "string" ? frame.title : undefined,
        message: typeof frame.message === "string" ? frame.message : undefined,
        options: Array.isArray(frame.options) ? frame.options.map(String) : undefined,
        placeholder: typeof frame.placeholder === "string" ? frame.placeholder : undefined,
        prefill: typeof frame.prefill === "string" ? frame.prefill : undefined,
        secret: Boolean(frame.secret),
        html: typeof frame.html === "string" ? frame.html : undefined,
        timeout: typeof frame.timeout === "number" ? frame.timeout : undefined,
      };
      this.state.pendingDialog = dialog;
      this.emit({ type: "dialog_request", sessionId: this.sessionId, dialog });
    }
  }

  private extractToolOutput(res: unknown): string {
    if (!res) return "";
    if (typeof res === "string") return res;
    if (typeof res === "object") {
      const obj = res as { content?: Array<{ type?: string; text?: string }> };
      if (Array.isArray(obj.content)) {
        return obj.content
          .filter((c) => c.type === "text" && c.text)
          .map((c) => c.text)
          .join("\n")
          .slice(0, 6000);
      }
      try {
        return JSON.stringify(res, null, 2).slice(0, 4000);
      } catch {
        return "";
      }
    }
    return String(res);
  }

  private normalizeRpcMessage(
    id: string,
    raw: Record<string, unknown>,
    streaming: boolean
  ): ChatMessage {
    const rawContent = raw.content;
    const content: ContentBlock[] = [];
    if (typeof rawContent === "string") {
      content.push({ type: "text", text: rawContent });
    } else if (Array.isArray(rawContent)) {
      for (const item of rawContent) {
        if (!item || typeof item !== "object") continue;
        const b = item as Record<string, unknown>;
        content.push({
          type: String(b.type ?? "text"),
          text: typeof b.text === "string" ? b.text : undefined,
          thinking: typeof b.thinking === "string" ? b.thinking : undefined,
          id: typeof b.id === "string" ? b.id : undefined,
          name: typeof b.name === "string" ? b.name : undefined,
          arguments:
            b.arguments && typeof b.arguments === "object"
              ? (b.arguments as Record<string, unknown>)
              : undefined,
          data: typeof b.data === "string" ? b.data : undefined,
          mimeType: typeof b.mimeType === "string" ? b.mimeType : undefined,
        });
      }
    }
    return {
      id,
      role: String(raw.role ?? "assistant"),
      timestamp: typeof raw.timestamp === "number" ? raw.timestamp : Date.now(),
      content,
      model: typeof raw.model === "string" ? raw.model : undefined,
      provider: typeof raw.provider === "string" ? raw.provider : undefined,
      stopReason: typeof raw.stopReason === "string" ? raw.stopReason : undefined,
      usage:
        raw.usage && typeof raw.usage === "object"
          ? (raw.usage as ChatMessage["usage"])
          : undefined,
      toolCallId: typeof raw.toolCallId === "string" ? raw.toolCallId : undefined,
      toolName: typeof raw.toolName === "string" ? raw.toolName : undefined,
      isError: typeof raw.isError === "boolean" ? raw.isError : undefined,
      streaming,
    };
  }

  private upsertMessage(msg: ChatMessage): void {
    const idx = this.messages.findIndex((m) => m.id === msg.id);
    if (idx >= 0) {
      this.messages[idx] = msg;
    } else {
      this.messages.push(msg);
    }
  }

  private writeRaw(obj: Record<string, unknown>): void {
    if (!this.writer || this.closed) {
      throw new Error("omp RPC process is not running");
    }
    this.writer.write(JSON.stringify(obj) + "\n");
    if (typeof this.writer.flush === "function") {
      this.writer.flush();
    }
  }

  public sendCommand<T = unknown>(
    type: string,
    payload: Record<string, unknown> = {},
    timeoutMs = 30_000
  ): Promise<T> {
    this.lastActivity = Date.now();
    const id = `req-${++this.reqCounter}`;
    const { promise, resolve, reject } = Promise.withResolvers<T>();
    const timer = setTimeout(() => {
      this.pending.delete(id);
      reject(new Error(`RPC command "${type}" timed out`));
    }, timeoutMs);
    this.pending.set(id, {
      resolve: resolve as (v: unknown) => void,
      reject,
      timer,
    });
    try {
      this.writeRaw({ id, type, ...payload });
    } catch (err) {
      clearTimeout(timer);
      this.pending.delete(id);
      reject(err instanceof Error ? err : new Error(String(err)));
    }
    return promise;
  }

  public async refreshState(): Promise<OmpSessionState> {
    const data = (await this.sendCommand<Record<string, unknown>>("get_state")) || {};
    if (typeof data.sessionFile === "string" && data.sessionFile) {
      this.sessionPath = data.sessionFile;
      this.state.sessionPath = data.sessionFile;
    }
    if (typeof data.sessionName === "string" && data.sessionName) {
      this.title = data.sessionName;
      this.state.title = data.sessionName;
    }
    if (data.model && typeof data.model === "object") {
      const m = data.model as Record<string, unknown>;
      this.state.model = {
        provider: String(m.provider ?? ""),
        id: String(m.id ?? ""),
        name: typeof m.name === "string" ? m.name : undefined,
      };
    }
    if (typeof data.thinkingLevel === "string") {
      this.state.thinkingLevel = data.thinkingLevel;
    }
    if (typeof data.isStreaming === "boolean") {
      this.state.streaming = data.isStreaming;
    }
    if (data.contextUsage && typeof data.contextUsage === "object") {
      const c = data.contextUsage as Record<string, unknown>;
      this.state.contextUsage = {
        tokens: typeof c.tokens === "number" ? c.tokens : undefined,
        contextWindow: typeof c.contextWindow === "number" ? c.contextWindow : undefined,
        percent: typeof c.percent === "number" ? c.percent : undefined,
      };
    }
    try {
      const lvls = await this.sendCommand<{ levels?: string[] }>(
        "get_available_thinking_levels"
      );
      if (Array.isArray(lvls?.levels) && lvls.levels.length > 0) {
        this.state.availableThinkingLevels = lvls.levels;
      }
    } catch {
      // Optional
    }
    this.emit({ type: "session_state", sessionId: this.sessionId, state: this.state });
    return this.state;
  }

  public async prompt(
    message: string,
    opts?: {
      images?: Array<{ type: "image"; data: string; mimeType: string }>;
      streamingBehavior?: "steer" | "followUp";
    }
  ): Promise<void> {
    await this.ensureStarted();
    const payload: Record<string, unknown> = { message };
    if (opts?.images && opts.images.length > 0) payload.images = opts.images;
    if (opts?.streamingBehavior) payload.streamingBehavior = opts.streamingBehavior;
    await this.sendCommand("prompt", payload);
  }

  public async steer(message: string): Promise<void> {
    await this.ensureStarted();
    await this.sendCommand("steer", { message });
  }

  public async followUp(message: string): Promise<void> {
    await this.ensureStarted();
    await this.sendCommand("follow_up", { message });
  }

  public async abort(): Promise<void> {
    if (!this.isAlive()) return;
    await this.sendCommand("abort");
  }

  public async setModel(provider: string, modelId: string): Promise<void> {
    await this.ensureStarted();
    await this.sendCommand("set_model", { provider, modelId });
    await this.refreshState();
  }

  public async setThinkingLevel(level: string): Promise<void> {
    await this.ensureStarted();
    await this.sendCommand("set_thinking_level", { level });
    await this.refreshState();
  }

  public async setSessionName(name: string): Promise<void> {
    this.title = name;
    this.state.title = name;
    if (this.isAlive()) {
      await this.sendCommand("set_session_name", { name });
    }
    this.emit({ type: "session_state", sessionId: this.sessionId, state: this.state });
  }

  public async compact(customInstructions?: string): Promise<unknown> {
    await this.ensureStarted();
    const res = await this.sendCommand(
      "compact",
      customInstructions ? { customInstructions } : {},
      120_000
    );
    await this.refreshState();
    return res;
  }

  public async getAvailableModels(): Promise<AvailableModel[]> {
    await this.ensureStarted();
    const data = await this.sendCommand<{ models?: AvailableModel[] }>(
      "get_available_models"
    );
    return Array.isArray(data?.models) ? data.models : [];
  }

  public replyDialog(
    id: string,
    reply: {
      value?: string;
      confirmed?: boolean;
      data?: Record<string, unknown>;
      cancelled?: boolean;
    }
  ): void {
    if (this.state.pendingDialog?.id === id) {
      this.state.pendingDialog = null;
    }
    this.writeRaw({
      type: "extension_ui_response",
      id,
      ...reply,
    });
    this.emit({ type: "session_state", sessionId: this.sessionId, state: this.state });
  }

  public async stop(): Promise<void> {
    if (!this.proc) return;
    this.closed = true;
    try {
      if (this.writer && typeof this.writer.end === "function") {
        this.writer.end();
      }
      await Promise.race([
        this.proc.exited,
        new Promise((r) => setTimeout(r, 4000)),
      ]);
      if (this.proc) {
        this.proc.kill();
      }
    } catch {
      // Ignore shutdown errors
    } finally {
      this.proc = null;
      this.writer = null;
    }
  }
}

export class OmpSessionPool {
  private sessions = new Map<string, OmpRpcSession>();
  private cleanupTimer: ReturnType<typeof setInterval>;

  constructor(private getConfig: () => RuntimeConfig) {
    // Reap idle sessions with no subscribers after 30 minutes
    this.cleanupTimer = setInterval(() => {
      const now = Date.now();
      for (const [id, sess] of this.sessions) {
        if (
          !sess.state.streaming &&
          sess.listenerCount() === 0 &&
          now - sess.lastActivity > 30 * 60 * 1000
        ) {
          sess.stop().catch(() => {});
          this.sessions.delete(id);
        }
      }
    }, 60_000);
  }

  get(sessionId: string): OmpRpcSession | undefined {
    return this.sessions.get(sessionId);
  }

  getStatus(sessionId: string): { active: boolean; streaming: boolean } {
    const s = this.sessions.get(sessionId);
    if (!s || !s.isAlive()) return { active: false, streaming: false };
    return { active: true, streaming: s.state.streaming };
  }

  getOrCreate(opts: {
    sessionId?: string;
    sessionPath?: string;
    cwd: string;
    title?: string;
    initialModel?: string;
    initialThinking?: string;
    existingMessages?: ChatMessage[];
  }): OmpRpcSession {
    if (opts.sessionId) {
      const existing = this.sessions.get(opts.sessionId);
      if (existing) return existing;
    }
    const created = new OmpRpcSession(this.getConfig, opts);
    this.sessions.set(created.sessionId, created);
    return created;
  }

  async stopSession(sessionId: string): Promise<void> {
    const s = this.sessions.get(sessionId);
    if (s) {
      await s.stop();
      this.sessions.delete(sessionId);
    }
  }

  async stopAll(): Promise<void> {
    clearInterval(this.cleanupTimer);
    await Promise.all([...this.sessions.values()].map((s) => s.stop()));
    this.sessions.clear();
  }
}
