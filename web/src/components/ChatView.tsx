import { useEffect, useRef, useState } from "react";
import type {
  AvailableModel,
  ChatMessage,
  OmpSessionState,
  PendingDialog,
} from "../../shared/types";
import { renderMarkdown } from "../lib/markdown";
import {
  CloseIcon,
  ImageIcon,
  MenuIcon,
  PlusIcon,
  SendIcon,
  StopIcon,
} from "./Icons";

interface Props {
  sessionId: string | null;
  title: string;
  messages: ChatMessage[];
  state: OmpSessionState | null;
  availableModels: AvailableModel[];
  wsConnected: boolean;
  notices: Array<{ id: string; level: string; message: string }>;
  onOpenDrawer: () => void;
  onQuickNewChat: () => void;
  onSendPrompt: (
    text: string,
    opts?: {
      images?: Array<{ type: "image"; data: string; mimeType: string }>;
      mode?: "prompt" | "steer" | "followUp";
    }
  ) => void;
  onAbort: () => void;
  onSelectModel: (provider: string, modelId: string) => void;
  onSelectThinking: (level: string) => void;
  onCompact: () => void;
  onReplyDialog: (
    dialogId: string,
    reply: {
      value?: string;
      confirmed?: boolean;
      data?: Record<string, unknown>;
      cancelled?: boolean;
    }
  ) => void;
}

function DialogCard({
  dialog,
  onReply,
}: {
  dialog: PendingDialog;
  onReply: Props["onReplyDialog"];
}) {
  const [inputVal, setInputVal] = useState(dialog.prefill ?? "");
  const formRef = useRef<HTMLDivElement>(null);

  const submitHtmlForm = (e: React.SyntheticEvent) => {
    e.preventDefault();
    const form = formRef.current?.querySelector("form");
    if (!form) {
      onReply(dialog.id, { cancelled: true });
      return;
    }
    const fd = new FormData(form);
    const data: Record<string, unknown> = {};
    for (const [k, v] of fd.entries()) {
      if (k in data) {
        const cur = data[k];
        data[k] = Array.isArray(cur) ? [...cur, String(v)] : [cur, String(v)];
      } else {
        data[k] = String(v);
      }
    }
    onReply(dialog.id, { data });
  };

  return (
    <div className="mx-3 mb-2 p-3.5 rounded-xl bg-amber-500/10 border border-amber-500/40 space-y-2.5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-semibold text-amber-300">
          {dialog.title || "omp needs your input"}
        </span>
        <button
          type="button"
          onClick={() => onReply(dialog.id, { cancelled: true })}
          className="text-[11px] text-muted hover:text-ink px-2 py-0.5 rounded bg-elevated"
        >
          Dismiss
        </button>
      </div>
      {dialog.message && (
        <p className="text-xs text-ink whitespace-pre-wrap">{dialog.message}</p>
      )}

      {dialog.method === "confirm" && (
        <div className="flex gap-2">
          <button
            type="button"
            onClick={() => onReply(dialog.id, { confirmed: true })}
            className="px-3.5 py-2 rounded-lg bg-emerald-600 text-white text-xs font-medium min-h-[40px]"
          >
            Approve
          </button>
          <button
            type="button"
            onClick={() => onReply(dialog.id, { confirmed: false })}
            className="px-3.5 py-2 rounded-lg bg-rose-600/80 text-white text-xs font-medium min-h-[40px]"
          >
            Deny
          </button>
        </div>
      )}

      {dialog.method === "select" && dialog.options && (
        <div className="flex flex-wrap gap-2">
          {dialog.options.map((opt) => (
            <button
              key={opt}
              type="button"
              onClick={() => onReply(dialog.id, { value: opt })}
              className="px-3 py-2 rounded-lg bg-elevated hover:bg-accent hover:text-white border border-border text-xs font-medium min-h-[40px] transition"
            >
              {opt}
            </button>
          ))}
        </div>
      )}

      {(dialog.method === "input" || dialog.method === "editor") && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            onReply(dialog.id, { value: inputVal });
          }}
          className="flex gap-2"
        >
          <input
            type={dialog.secret ? "password" : "text"}
            value={inputVal}
            onChange={(e) => setInputVal(e.target.value)}
            placeholder={dialog.placeholder || "Type response..."}
            className="flex-1 min-w-0 px-3 py-2 text-xs rounded-lg bg-canvas border border-border text-ink"
          />
          <button
            type="submit"
            className="px-3.5 py-2 rounded-lg bg-accent text-white text-xs font-medium min-h-[40px]"
          >
            Submit
          </button>
        </form>
      )}

      {dialog.method === "form" && dialog.html && (
        <div className="space-y-2">
          <div
            ref={formRef}
            className="text-xs space-y-2 [&_fieldset]:border [&_fieldset]:border-border [&_fieldset]:rounded-lg [&_fieldset]:p-2.5 [&_label]:flex [&_label]:items-center [&_label]:gap-2 [&_label]:py-1 [&_input]:bg-canvas [&_input]:border [&_input]:border-border [&_input]:rounded [&_input]:px-2 [&_input]:py-1"
            dangerouslySetInnerHTML={{ __html: dialog.html }}
          />
          <button
            type="button"
            onClick={submitHtmlForm}
            className="px-3.5 py-2 rounded-lg bg-accent text-white text-xs font-medium min-h-[40px]"
          >
            Submit Form
          </button>
        </div>
      )}
    </div>
  );
}

export function ChatView({
  sessionId,
  title,
  messages,
  state,
  availableModels,
  wsConnected,
  notices,
  onOpenDrawer,
  onQuickNewChat,
  onSendPrompt,
  onAbort,
  onSelectModel,
  onSelectThinking,
  onCompact,
  onReplyDialog,
}: Props) {
  const [draft, setDraft] = useState("");
  const [attachedImages, setAttachedImages] = useState<
    Array<{ data: string; mimeType: string; name: string }>
  >([]);
  const [streamMode, setStreamMode] = useState<"steer" | "followUp">("steer");
  const bottomRef = useRef<HTMLDivElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const isStreaming = Boolean(state?.streaming);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [messages.length, isStreaming]);

  // Delegate code-block copy buttons inside rendered markdown
  const handleProseClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const btn = (e.target as HTMLElement).closest(
      "[data-copy-code]"
    ) as HTMLButtonElement | null;
    if (!btn) return;
    const pre = btn.closest(".group")?.querySelector("pre code");
    if (!pre) return;
    navigator.clipboard.writeText(pre.textContent || "").then(() => {
      const orig = btn.textContent;
      btn.textContent = "Copied!";
      setTimeout(() => {
        btn.textContent = orig;
      }, 1400);
    });
  };

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []);
    for (const file of files) {
      if (!file.type.startsWith("image/")) continue;
      const reader = new FileReader();
      reader.onload = () => {
        const result = String(reader.result ?? "");
        const comma = result.indexOf(",");
        const base64 = comma >= 0 ? result.slice(comma + 1) : result;
        setAttachedImages((prev) => [
          ...prev,
          { data: base64, mimeType: file.type, name: file.name },
        ]);
      };
      reader.readAsDataURL(file);
    }
    e.target.value = "";
  };

  const submitDraft = () => {
    const text = draft.trim();
    if (!text && attachedImages.length === 0) return;
    const images = attachedImages.map((img) => ({
      type: "image" as const,
      data: img.data,
      mimeType: img.mimeType,
    }));
    onSendPrompt(text || "Describe the attached image(s).", {
      images: images.length > 0 ? images : undefined,
      mode: isStreaming ? streamMode : "prompt",
    });
    setDraft("");
    setAttachedImages([]);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      submitDraft();
    }
  };

  // Match tool results by toolCallId so tool calls show their paired output cleanly
  const toolResultsById = new Map<string, ChatMessage>();
  for (const m of messages) {
    if (m.role === "toolResult" && m.toolCallId) {
      toolResultsById.set(m.toolCallId, m);
    }
  }

  const currentModelValue = state?.model
    ? `${state.model.provider}/${state.model.id}`
    : "";

  const activeToolsList = Object.values(state?.activeTools ?? {});

  return (
    <div className="flex flex-col h-full min-w-0 bg-canvas">
      {/* Top Chat Header */}
      <header className="shrink-0 px-3 py-2.5 bg-surface border-b border-border flex flex-wrap items-center justify-between gap-2 safe-top">
        <div className="flex items-center gap-2 min-w-0 flex-1">
          <button
            type="button"
            onClick={onOpenDrawer}
            aria-label="Open chat history"
            className="md:hidden p-2 -ml-1 rounded-lg text-muted hover:text-ink hover:bg-elevated min-h-[40px] min-w-[40px] flex items-center justify-center shrink-0"
          >
            <MenuIcon className="w-5 h-5" />
          </button>
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <span
                className={`w-2 h-2 rounded-full shrink-0 ${
                  wsConnected ? "bg-emerald-400" : "bg-amber-400"
                }`}
                title={wsConnected ? "Connected to omp RPC" : "Reconnecting..."}
              />
              <h1 className="text-sm font-semibold truncate">{title || "Hearth LLM Chat"}</h1>
            </div>
            {state?.cwd && (
              <div className="text-[11px] text-muted font-mono truncate max-w-[200px] sm:max-w-[360px]">
                {state.cwd}
              </div>
            )}
          </div>
        </div>

        {/* Model + Thinking + Context Controls */}
        {sessionId && (
          <div className="flex items-center gap-1.5 flex-wrap justify-end max-w-full">
            <select
              aria-label="Model"
              value={currentModelValue}
              onChange={(e) => {
                const v = e.target.value;
                const slash = v.indexOf("/");
                if (slash > 0) {
                  onSelectModel(v.slice(0, slash), v.slice(slash + 1));
                }
              }}
              className="max-w-[165px] sm:max-w-[220px] truncate px-2 py-1.5 text-[11px] font-mono rounded-lg bg-elevated border border-border text-ink focus:outline-none focus:border-accent min-h-[34px]"
            >
              {currentModelValue &&
                !availableModels.some(
                  (m) => `${m.provider}/${m.id}` === currentModelValue
                ) && <option value={currentModelValue}>{currentModelValue}</option>}
              {availableModels.length === 0 && !currentModelValue && (
                <option value="">Loading models...</option>
              )}
              {availableModels.map((m) => (
                <option key={`${m.provider}/${m.id}`} value={`${m.provider}/${m.id}`}>
                  {m.provider}/{m.id}
                </option>
              ))}
            </select>

            <select
              aria-label="Thinking level"
              value={state?.thinkingLevel || "auto"}
              onChange={(e) => onSelectThinking(e.target.value)}
              className="px-2 py-1.5 text-[11px] font-mono rounded-lg bg-elevated border border-border text-ink focus:outline-none focus:border-accent min-h-[34px]"
            >
              {(state?.availableThinkingLevels ?? ["off", "low", "medium", "high", "auto"]).map(
                (lvl) => (
                  <option key={lvl} value={lvl}>
                    think:{lvl}
                  </option>
                )
              )}
            </select>

            {state?.contextUsage?.percent !== undefined && (
              <button
                type="button"
                onClick={onCompact}
                title="Context usage — tap to compact conversation"
                className="px-2 py-1.5 text-[11px] font-mono rounded-lg bg-elevated border border-border text-muted hover:text-ink min-h-[34px]"
              >
                {Math.round(state.contextUsage.percent)}% ctx
              </button>
            )}
          </div>
        )}
      </header>

      {/* Notices */}
      {notices.length > 0 && (
        <div className="px-3 pt-2 space-y-1 shrink-0">
          {notices.slice(-2).map((n) => (
            <div
              key={n.id}
              className={`px-3 py-1.5 rounded-lg text-xs border ${
                n.level === "error"
                  ? "bg-rose-500/10 border-rose-500/40 text-rose-300"
                  : "bg-blue-500/10 border-blue-500/30 text-blue-300"
              }`}
            >
              {n.message}
            </div>
          ))}
        </div>
      )}

      {/* Messages Area */}
      <div
        ref={listRef}
        onClick={handleProseClick}
        className="flex-1 overflow-y-auto px-3 sm:px-5 py-4 space-y-4"
      >
        {!sessionId ? (
          <div className="h-full flex flex-col items-center justify-center text-center max-w-md mx-auto gap-4 px-4">
            <div className="w-12 h-12 rounded-2xl bg-accent/15 border border-accent/30 flex items-center justify-center text-accent font-bold text-lg">
              π
            </div>
            <div className="space-y-1.5">
              <h2 className="text-lg font-semibold">Hearth LLM + omp Control Center</h2>
              <p className="text-xs text-muted leading-relaxed">
                Start a live <code>omp</code> agent chat powered by your own NVIDIA GPUs
                (<code>home-gpu/*</code>) or cloud providers, with full tool execution, history
                management, and remote approvals from your phone or tablet.
              </p>
            </div>
            <div className="flex flex-wrap justify-center gap-2">
              <button
                type="button"
                onClick={onQuickNewChat}
                className="inline-flex items-center gap-1.5 px-4 py-2.5 rounded-xl bg-accent text-white text-sm font-medium hover:brightness-110 min-h-[44px]"
              >
                <PlusIcon className="w-4 h-4" />
                New omp Chat
              </button>
              <button
                type="button"
                onClick={onOpenDrawer}
                className="md:hidden inline-flex items-center gap-1.5 px-4 py-2.5 rounded-xl bg-elevated border border-border text-ink text-sm font-medium min-h-[44px]"
              >
                Browse History
              </button>
            </div>
          </div>
        ) : messages.length === 0 ? (
          <div className="max-w-xl mx-auto py-8 space-y-3 text-center">
            <p className="text-sm font-medium text-ink">Session ready</p>
            <p className="text-xs text-muted">
              Ask <code>omp</code> anything — code, debug, inspect <code>nvidia-smi</code>, tune{" "}
              <code>models.ini</code>, or chat with your local models.
            </p>
            <div className="flex flex-wrap justify-center gap-2 pt-2">
              {[
                "Check GPU VRAM, temperature, and llama-server health",
                "Review C:\\AI\\config\\models.ini for 16 GB VRAM fit",
                "Summarize the latest entries in llama-server.log",
              ].map((preset) => (
                <button
                  key={preset}
                  type="button"
                  onClick={() => onSendPrompt(preset)}
                  className="px-3 py-2 text-xs rounded-xl bg-surface border border-border hover:border-accent text-left text-ink transition"
                >
                  {preset}
                </button>
              ))}
            </div>
          </div>
        ) : (
          <div className="max-w-3xl mx-auto space-y-4">
            {messages.map((msg) => {
              if (msg.role === "toolResult") return null;

              if (msg.role === "compactionSummary" || msg.role === "branchSummary") {
                const summary = msg.content.map((b) => b.text).join("\n");
                return (
                  <details
                    key={msg.id}
                    className="rounded-xl bg-elevated/60 border border-border px-3 py-2 text-xs text-muted"
                  >
                    <summary className="cursor-pointer font-medium text-ink">
                      {msg.role === "compactionSummary" ? "Context Compacted" : "Branch Summary"}
                    </summary>
                    <div className="mt-2 whitespace-pre-wrap">{summary}</div>
                  </details>
                );
              }

              const isUser = msg.role === "user";

              return (
                <div
                  key={msg.id}
                  className={`flex ${isUser ? "justify-end" : "justify-start"}`}
                >
                  <div
                    className={`max-w-[94%] sm:max-w-[85%] rounded-2xl px-3.5 py-2.5 text-sm ${
                      isUser
                        ? "bg-accent text-white rounded-br-sm"
                        : "bg-surface border border-border text-ink rounded-bl-sm w-full"
                    }`}
                  >
                    {!isUser && (
                      <div className="flex items-center justify-between gap-2 mb-1.5 text-[11px] text-muted font-mono">
                        <span>{msg.model ? `${msg.provider ?? ""}/${msg.model}` : "omp"}</span>
                        {msg.usage?.totalTokens ? (
                          <span>{msg.usage.totalTokens.toLocaleString()} tok</span>
                        ) : null}
                      </div>
                    )}

                    <div className="space-y-2.5">
                      {msg.content.map((block, idx) => {
                        if (block.type === "thinking" && block.thinking) {
                          return (
                            <details
                              key={idx}
                              className="rounded-lg bg-elevated/70 border border-border/80 px-2.5 py-1.5 text-xs"
                            >
                              <summary className="cursor-pointer text-muted font-medium select-none">
                                Reasoning ({block.thinking.length} chars)
                              </summary>
                              <div className="mt-1.5 whitespace-pre-wrap text-muted font-mono text-[11px] leading-relaxed">
                                {block.thinking}
                              </div>
                            </details>
                          );
                        }

                        if (block.type === "image" && block.data) {
                          const src = block.data.startsWith("data:")
                            ? block.data
                            : `data:${block.mimeType || "image/png"};base64,${block.data}`;
                          return (
                            <img
                              key={idx}
                              src={src}
                              alt="Attachment"
                              className="max-h-64 rounded-lg border border-border object-contain"
                            />
                          );
                        }

                        if (block.type === "toolCall") {
                          const resMsg = block.id ? toolResultsById.get(block.id) : undefined;
                          const resText = resMsg
                            ? resMsg.content
                                .filter((c) => c.type === "text" && c.text)
                                .map((c) => c.text)
                                .join("\n")
                            : undefined;
                          return (
                            <details
                              key={idx}
                              className="rounded-lg bg-canvas border border-border px-3 py-2 text-xs"
                            >
                              <summary className="cursor-pointer font-mono flex items-center justify-between gap-2 select-none">
                                <span className="font-semibold text-blue-400">
                                  tool: {block.name || "call"}
                                </span>
                                <span
                                  className={`text-[10px] px-1.5 py-0.5 rounded ${
                                    resMsg?.isError
                                      ? "bg-rose-500/20 text-rose-300"
                                      : resMsg
                                        ? "bg-emerald-500/15 text-emerald-300"
                                        : "bg-amber-500/15 text-amber-300"
                                  }`}
                                >
                                  {resMsg?.isError ? "error" : resMsg ? "done" : "running"}
                                </span>
                              </summary>
                              {block.arguments && (
                                <pre className="mt-2 p-2 rounded bg-elevated text-[11px] font-mono overflow-x-auto max-h-40">
                                  {JSON.stringify(block.arguments, null, 2)}
                                </pre>
                              )}
                              {resText && (
                                <pre className="mt-1.5 p-2 rounded bg-[#070b12] text-slate-300 text-[11px] font-mono overflow-x-auto max-h-56 whitespace-pre-wrap">
                                  {resText.slice(0, 4000)}
                                </pre>
                              )}
                            </details>
                          );
                        }

                        if (block.type === "text" && block.text) {
                          if (isUser) {
                            return (
                              <div key={idx} className="whitespace-pre-wrap break-words">
                                {block.text}
                              </div>
                            );
                          }
                          return (
                            <div
                              key={idx}
                              className="md-prose text-sm"
                              dangerouslySetInnerHTML={{
                                __html: renderMarkdown(block.text),
                              }}
                            />
                          );
                        }
                        return null;
                      })}

                      {msg.streaming && (
                        <span className="inline-block w-2 h-4 bg-accent animate-pulse rounded-xs align-middle" />
                      )}
                    </div>
                  </div>
                </div>
              );
            })}

            {/* Active live tools banner */}
            {activeToolsList.length > 0 && (
              <div className="space-y-1.5">
                {activeToolsList.map((t) => (
                  <div
                    key={t.toolCallId}
                    className="rounded-xl bg-surface border border-blue-500/30 px-3 py-2 text-xs font-mono"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-blue-400 font-semibold">
                        Running {t.toolName}...
                      </span>
                      <span
                        className={`text-[10px] px-1.5 py-0.5 rounded ${
                          t.status === "error"
                            ? "bg-rose-500/20 text-rose-300"
                            : t.status === "done"
                              ? "bg-emerald-500/20 text-emerald-300"
                              : "bg-blue-500/20 text-blue-300 animate-pulse"
                        }`}
                      >
                        {t.status}
                      </span>
                    </div>
                    {(t.partialOutput || t.resultText) && (
                      <pre className="mt-1.5 text-[11px] text-muted overflow-x-auto max-h-32 whitespace-pre-wrap">
                        {(t.resultText || t.partialOutput || "").slice(0, 1200)}
                      </pre>
                    )}
                  </div>
                ))}
              </div>
            )}
            <div ref={bottomRef} />
          </div>
        )}
      </div>

      {/* Pending interactive approval/form dialog */}
      {state?.pendingDialog && (
        <DialogCard dialog={state.pendingDialog} onReply={onReplyDialog} />
      )}

      {/* Composer */}
      {sessionId && (
        <div className="shrink-0 bg-surface border-t border-border px-3 py-2.5">
          {attachedImages.length > 0 && (
            <div className="flex flex-wrap gap-2 mb-2">
              {attachedImages.map((img, i) => (
                <div
                  key={i}
                  className="relative group rounded-lg overflow-hidden border border-border w-14 h-14"
                >
                  <img
                    src={`data:${img.mimeType};base64,${img.data}`}
                    alt={img.name}
                    className="w-full h-full object-cover"
                  />
                  <button
                    type="button"
                    onClick={() =>
                      setAttachedImages((prev) => prev.filter((_, idx) => idx !== i))
                    }
                    className="absolute top-0.5 right-0.5 bg-black/70 text-white rounded-full p-0.5"
                    aria-label="Remove image"
                  >
                    <CloseIcon className="w-3 h-3" />
                  </button>
                </div>
              ))}
            </div>
          )}

          {isStreaming && (
            <div className="flex items-center justify-between gap-2 mb-2 text-[11px] text-muted">
              <div className="flex items-center gap-2">
                <span className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse" />
                <span>omp is working...</span>
              </div>
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => setStreamMode("steer")}
                  className={`px-2 py-0.5 rounded ${
                    streamMode === "steer"
                      ? "bg-accent text-white"
                      : "bg-elevated text-muted"
                  }`}
                >
                  Steer
                </button>
                <button
                  type="button"
                  onClick={() => setStreamMode("followUp")}
                  className={`px-2 py-0.5 rounded ${
                    streamMode === "followUp"
                      ? "bg-accent text-white"
                      : "bg-elevated text-muted"
                  }`}
                >
                  Queue
                </button>
              </div>
            </div>
          )}

          <div className="max-w-3xl mx-auto flex items-end gap-2">
            <input
              ref={fileRef}
              type="file"
              accept="image/*"
              multiple
              onChange={handleFileChange}
              className="hidden"
            />
            <button
              type="button"
              onClick={() => fileRef.current?.click()}
              aria-label="Attach image"
              className="p-2.5 rounded-xl bg-elevated border border-border text-muted hover:text-ink min-h-[44px] min-w-[44px] flex items-center justify-center shrink-0"
            >
              <ImageIcon className="w-5 h-5" />
            </button>

            <textarea
              rows={1}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={handleKeyDown}
              placeholder={
                isStreaming
                  ? streamMode === "steer"
                    ? "Steer the active turn..."
                    : "Queue follow-up message..."
                  : "Message omp (Shift+Enter for newline)..."
              }
              className="flex-1 min-w-0 resize-none max-h-36 px-3.5 py-2.5 text-sm rounded-xl bg-canvas border border-border text-ink placeholder:text-muted focus:outline-none focus:border-accent"
            />

            {isStreaming && !draft.trim() ? (
              <button
                type="button"
                onClick={onAbort}
                aria-label="Stop generation"
                className="p-2.5 rounded-xl bg-rose-600 text-white hover:bg-rose-500 min-h-[44px] min-w-[44px] flex items-center justify-center shrink-0"
              >
                <StopIcon className="w-5 h-5" />
              </button>
            ) : (
              <button
                type="button"
                onClick={submitDraft}
                disabled={!draft.trim() && attachedImages.length === 0}
                aria-label="Send message"
                className="p-2.5 rounded-xl bg-accent text-white hover:brightness-110 disabled:opacity-40 min-h-[44px] min-w-[44px] flex items-center justify-center shrink-0"
              >
                <SendIcon className="w-5 h-5" />
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
