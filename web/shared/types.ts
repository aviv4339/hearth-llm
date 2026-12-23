export interface ChatSummary {
  id: string;
  sessionPath: string;
  title: string;
  cwd: string;
  createdAt: string;
  updatedAt: string;
  messageCount?: number;
  preview: string;
  model?: string;
  pinned: boolean;
  archived: boolean;
  tags: string[];
  active: boolean;
  streaming: boolean;
}

export interface ContentBlock {
  type: "text" | "thinking" | "toolCall" | "image" | "redactedThinking" | string;
  text?: string;
  thinking?: string;
  id?: string;
  name?: string;
  arguments?: Record<string, unknown>;
  data?: string;
  mimeType?: string;
}

export interface ChatMessage {
  id: string;
  role:
    | "user"
    | "assistant"
    | "toolResult"
    | "developer"
    | "bashExecution"
    | "compactionSummary"
    | "branchSummary"
    | "custom"
    | string;
  timestamp: number;
  content: ContentBlock[];
  model?: string;
  provider?: string;
  stopReason?: string;
  usage?: {
    input?: number;
    output?: number;
    totalTokens?: number;
    cost?: { total?: number };
  };
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
  streaming?: boolean;
}

export interface PendingDialog {
  id: string;
  method: "select" | "confirm" | "input" | "editor" | "form" | string;
  title?: string;
  message?: string;
  options?: string[];
  placeholder?: string;
  prefill?: string;
  secret?: boolean;
  html?: string;
  timeout?: number;
}

export interface AvailableModel {
  provider: string;
  id: string;
  name?: string;
  reasoning?: boolean;
  contextWindow?: number;
  maxTokens?: number;
  input?: string[];
}

export interface OmpSessionState {
  sessionId: string;
  sessionPath: string;
  title: string;
  cwd: string;
  model?: { provider: string; id: string; name?: string };
  thinkingLevel?: string;
  availableThinkingLevels: string[];
  streaming: boolean;
  contextUsage?: {
    tokens?: number;
    contextWindow?: number;
    percent?: number;
  };
  queue: {
    steering: string[];
    followUp: string[];
  };
  pendingDialog?: PendingDialog | null;
  activeTools: Record<
    string,
    {
      toolCallId: string;
      toolName: string;
      args?: unknown;
      partialOutput?: string;
      status: "running" | "done" | "error";
      resultText?: string;
    }
  >;
}

export interface ModelDownloadInfo {
  repo: string;
  include: string;
  sizeBytes?: number;
}

export interface ModelDownloadState {
  status: "downloading" | "error";
  downloadedBytes?: number;
  totalBytes?: number;
  percent?: number;
  bytesPerSec?: number;
  etaSeconds?: number;
  /** Set once no new bytes have been reported for a while. */
  idleSeconds?: number;
  /** Network transfer is done; hf is still writing the file. */
  finishing?: boolean;
  error?: string;
}

export interface LlamaModelInfo {
  id: string;
  status: "unloaded" | "loading" | "loaded" | "sleeping" | "downloading" | "failed" | string;
  path?: string;
  available?: boolean;
  /** The preset `home-gpu/main` currently points at. */
  isDefault?: boolean;
  diskBytes?: number;
  download?: ModelDownloadInfo;
  downloadState?: ModelDownloadState;
  inCache?: boolean;
  meta?: Record<string, unknown>;
}

export interface GpuInfo {
  name?: string;
  driverVersion?: string;
  memoryUsedMiB?: number;
  memoryTotalMiB?: number;
  utilizationPct?: number;
  temperatureC?: number;
  powerDrawW?: number;
  powerLimitW?: number;
  fanSpeedPct?: number;
  pstate?: string;
}

export interface GpuTelemetry {
  available: boolean;
  /** One entry per card, in nvidia-smi index order. Empty when unavailable. */
  gpus: GpuInfo[];
  error?: string;
}

export interface IniValidationIssue {
  level: "error" | "warn";
  line: number;
  message: string;
}

export interface HerdrAgentInfo {
  name?: string;
  paneId: string;
  workspaceId?: string;
  tabId?: string;
  kind?: string;
  status?: string;
  cwd?: string;
  title?: string;
}

export interface HerdrSnapshot {
  available: boolean;
  session: string;
  serverStatus: string;
  workspaces: Array<{
    id: string;
    label?: string;
    cwd?: string;
    tabCount?: number;
  }>;
  agents: HerdrAgentInfo[];
  panes: Array<{
    paneId: string;
    workspaceId?: string;
    tabId?: string;
    label?: string;
    cwd?: string;
    agentName?: string;
    agentKind?: string;
    agentStatus?: string;
  }>;
  error?: string;
}

export interface AppSettings {
  llamaServerUrl: string;
  llamaApiKeyMasked: string;
  hasLlamaApiKey: boolean;
  modelsIniPath: string;
  llamaLogPath: string;
  ompCwd: string;
  herdrSession: string;
  serviceTaskName: string;
  authRequired: boolean;
  agentEnabled: boolean;
  hostPlatform: string;
  hostArch: string;
  versions: {
    bun: string;
    omp?: string;
    herdr?: string;
  };
}

export type ServerWsEvent =
  | { type: "session_state"; sessionId: string; state: OmpSessionState }
  | { type: "messages_snapshot"; sessionId: string; messages: ChatMessage[] }
  | { type: "message_start"; sessionId: string; message: ChatMessage }
  | {
      type: "message_delta";
      sessionId: string;
      messageId: string;
      deltaType: "text" | "thinking";
      delta: string;
    }
  | { type: "message_end"; sessionId: string; message: ChatMessage }
  | {
      type: "tool_update";
      sessionId: string;
      toolCallId: string;
      toolName: string;
      status: "running" | "done" | "error";
      args?: unknown;
      output?: string;
    }
  | { type: "dialog_request"; sessionId: string; dialog: PendingDialog }
  | { type: "dialog_cancel"; sessionId: string; targetId: string }
  | { type: "notice"; sessionId: string; level: string; message: string }
  | { type: "prompt_done"; sessionId: string; status: string; error?: string }
  | { type: "error"; sessionId?: string; message: string };
