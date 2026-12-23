import { useCallback, useEffect, useRef, useState } from "react";
import type {
  AvailableModel,
  ChatMessage,
  ChatSummary,
  OmpSessionState,
  ServerWsEvent,
} from "../shared/types";
import { ChatSidebar } from "./components/ChatSidebar";
import { ChatView } from "./components/ChatView";
import { HerdrView } from "./components/HerdrView";
import {
  ChatIcon,
  CpuIcon,
  SettingsIcon,
  TerminalIcon,
} from "./components/Icons";
import { InferenceView } from "./components/InferenceView";
import { SettingsView } from "./components/SettingsView";
import { api, ChatSocket } from "./lib/api";

type NavTab = "chat" | "inference" | "herdr" | "settings";

function readUrlState(): { tab: NavTab; chatId: string | null } {
  const sp = new URLSearchParams(window.location.search);
  const rawTab = sp.get("tab");
  const tab: NavTab =
    rawTab === "inference" || rawTab === "herdr" || rawTab === "settings"
      ? rawTab
      : "chat";
  return { tab, chatId: sp.get("chat") };
}

export default function App() {
  const initial = readUrlState();
  const [authState, setAuthState] = useState<"checking" | "login" | "ok">("checking");
  const [agentEnabled, setAgentEnabled] = useState(false);
  const [authToken, setAuthToken] = useState("");
  const [authError, setAuthError] = useState("");

  const [tab, setTab] = useState<NavTab>(initial.tab);
  const [theme, setTheme] = useState<"dark" | "light">(() => {
    const saved = localStorage.getItem("hearth-llm-theme");
    return saved === "light" ? "light" : "dark";
  });

  const [drawerOpen, setDrawerOpen] = useState(false);
  const [chats, setChats] = useState<ChatSummary[]>([]);
  const [chatsLoading, setChatsLoading] = useState(true);
  const [activeChatId, setActiveChatId] = useState<string | null>(initial.chatId);
  const [activeTitle, setActiveTitle] = useState("New Chat");
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [sessionState, setSessionState] = useState<OmpSessionState | null>(null);
  const [availableModels, setAvailableModels] = useState<AvailableModel[]>([]);
  const [defaultCwd, setDefaultCwd] = useState("");
  const [wsConnected, setWsConnected] = useState(false);
  const [notices, setNotices] = useState<
    Array<{ id: string; level: string; message: string }>
  >([]);

  const socketRef = useRef<ChatSocket | null>(null);
  const activeChatIdRef = useRef<string | null>(activeChatId);
  activeChatIdRef.current = activeChatId;

  // Apply dark/light theme class
  useEffect(() => {
    document.documentElement.classList.toggle("dark", theme === "dark");
    document.documentElement.classList.toggle("light", theme === "light");
    localStorage.setItem("hearth-llm-theme", theme);
  }, [theme]);

  // Sync URL query params for deep links (?tab=...&chat=...)
  useEffect(() => {
    const sp = new URLSearchParams();
    if (tab !== "chat") sp.set("tab", tab);
    if (activeChatId && tab === "chat") sp.set("chat", activeChatId);
    const qs = sp.toString();
    const target = qs ? `${window.location.pathname}?${qs}` : window.location.pathname;
    window.history.replaceState(null, "", target);
  }, [tab, activeChatId]);

  const pushNotice = useCallback((level: string, message: string) => {
    const id = `${Date.now()}-${Math.random()}`;
    setNotices((prev) => [...prev.slice(-4), { id, level, message }]);
    setTimeout(() => {
      setNotices((prev) => prev.filter((n) => n.id !== id));
    }, 6000);
  }, []);

  // Check auth status
  useEffect(() => {
    api
      .authStatus()
      .then((res) => {
        setAgentEnabled(res.agent);
        if (!res.agent) setTab((t) => (t === "settings" ? t : "inference"));
        setAuthState(!res.required || res.authenticated ? "ok" : "login");
      })
      .catch(() => setAuthState("ok"));
  }, []);

  const refreshChats = useCallback(async () => {
    try {
      const res = await api.listChats();
      setChats(res.chats);
    } catch {
      // ignore
    } finally {
      setChatsLoading(false);
    }
  }, []);

  const loadBootstrap = useCallback(async () => {
    await refreshChats();
    api
      .getSettings()
      .then((s) => setDefaultCwd(s.ompCwd))
      .catch(() => {});
    api
      .getGlobalModels()
      .then((res) => {
        if (Array.isArray(res.models)) {
          setAvailableModels(
            res.models.map((m) => ({
              provider: String(m.provider ?? ""),
              id: String(m.id ?? ""),
              name: typeof m.name === "string" ? m.name : undefined,
            }))
          );
        }
      })
      .catch(() => {});
  }, [refreshChats]);

  // Connect WebSocket once authenticated
  useEffect(() => {
    if (authState !== "ok" || !agentEnabled) return;
    loadBootstrap();

    const sock = new ChatSocket(
      (ev: ServerWsEvent) => {
        if (
          "sessionId" in ev &&
          ev.sessionId &&
          ev.sessionId !== activeChatIdRef.current
        ) {
          return;
        }
        if (ev.type === "messages_snapshot") {
          setMessages(ev.messages);
        } else if (ev.type === "session_state") {
          setSessionState(ev.state);
          if (ev.state.title) setActiveTitle(ev.state.title);
        } else if (ev.type === "message_start") {
          setMessages((prev) => {
            const idx = prev.findIndex((m) => m.id === ev.message.id);
            if (idx >= 0) {
              const copy = [...prev];
              copy[idx] = ev.message;
              return copy;
            }
            return [...prev, ev.message];
          });
        } else if (ev.type === "message_delta") {
          setMessages((prev) => {
            const copy = [...prev];
            const idx = copy.findIndex((m) => m.id === ev.messageId);
            if (idx < 0) {
              copy.push({
                id: ev.messageId,
                role: "assistant",
                timestamp: Date.now(),
                streaming: true,
                content:
                  ev.deltaType === "thinking"
                    ? [{ type: "thinking", thinking: ev.delta }]
                    : [{ type: "text", text: ev.delta }],
              });
              return copy;
            }
            const msg = { ...copy[idx], content: [...copy[idx].content] };
            const last = msg.content[msg.content.length - 1];
            if (ev.deltaType === "thinking") {
              if (last && last.type === "thinking") {
                msg.content[msg.content.length - 1] = {
                  ...last,
                  thinking: (last.thinking ?? "") + ev.delta,
                };
              } else {
                msg.content.push({ type: "thinking", thinking: ev.delta });
              }
            } else {
              if (last && last.type === "text") {
                msg.content[msg.content.length - 1] = {
                  ...last,
                  text: (last.text ?? "") + ev.delta,
                };
              } else {
                msg.content.push({ type: "text", text: ev.delta });
              }
            }
            copy[idx] = msg;
            return copy;
          });
        } else if (ev.type === "message_end") {
          setMessages((prev) => {
            const idx = prev.findIndex((m) => m.id === ev.message.id);
            if (idx >= 0) {
              const copy = [...prev];
              copy[idx] = ev.message;
              return copy;
            }
            return [...prev, ev.message];
          });
        } else if (ev.type === "tool_update") {
          setSessionState((prev) => {
            if (!prev) return prev;
            return {
              ...prev,
              activeTools: {
                ...prev.activeTools,
                [ev.toolCallId]: {
                  toolCallId: ev.toolCallId,
                  toolName: ev.toolName,
                  args: ev.args ?? prev.activeTools[ev.toolCallId]?.args,
                  status: ev.status,
                  partialOutput:
                    ev.status === "running"
                      ? ev.output
                      : prev.activeTools[ev.toolCallId]?.partialOutput,
                  resultText: ev.status !== "running" ? ev.output : undefined,
                },
              },
            };
          });
        } else if (ev.type === "dialog_request") {
          setSessionState((prev) =>
            prev ? { ...prev, pendingDialog: ev.dialog } : prev
          );
        } else if (ev.type === "dialog_cancel") {
          setSessionState((prev) =>
            prev && prev.pendingDialog?.id === ev.targetId
              ? { ...prev, pendingDialog: null }
              : prev
          );
        } else if (ev.type === "notice") {
          pushNotice(ev.level, ev.message);
        } else if (ev.type === "prompt_done") {
          if (ev.error) pushNotice("error", ev.error);
          refreshChats();
        } else if (ev.type === "error") {
          pushNotice("error", ev.message);
        }
      },
      setWsConnected
    );
    sock.connect();
    socketRef.current = sock;
    return () => sock.close();
  }, [authState, agentEnabled, loadBootstrap, pushNotice, refreshChats]);

  // Subscribe to selected chat
  const selectChat = useCallback((id: string) => {
    setActiveChatId(id);
    setTab("chat");
    setMessages([]);
    setSessionState(null);
    api
      .getChat(id)
      .then((res) => {
        if (activeChatIdRef.current !== id) return;
        setActiveTitle(res.title);
        setMessages(res.messages);
        if (res.state) setSessionState(res.state);
      })
      .catch(() => {});
    socketRef.current?.subscribe(id);
  }, []);

  // Open deep-linked chat on first load
  useEffect(() => {
    if (authState === "ok" && agentEnabled && initial.chatId) {
      selectChat(initial.chatId);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [authState]);

  // Global keyboard shortcuts (ignoring inputs/textareas/selects)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName;
      if (
        tag === "INPUT" ||
        tag === "TEXTAREA" ||
        tag === "SELECT" ||
        target?.isContentEditable
      ) {
        return;
      }
      if (e.key === "Escape" && drawerOpen) {
        setDrawerOpen(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [drawerOpen]);

  const handleCreateChat = async (opts: {
    title?: string;
    cwd?: string;
    model?: string;
  }) => {
    const res = await api.createChat(opts);
    await refreshChats();
    setActiveChatId(res.sessionId);
    setActiveTitle(res.state.title || opts.title || "New Chat");
    setSessionState(res.state);
    setMessages([]);
    socketRef.current?.subscribe(res.sessionId);
    setTab("chat");
  };

  const handleSendPrompt = (
    text: string,
    opts?: {
      images?: Array<{ type: "image"; data: string; mimeType: string }>;
      mode?: "prompt" | "steer" | "followUp";
    }
  ) => {
    if (!activeChatId) return;
    if (opts?.mode === "steer") {
      socketRef.current?.send({
        type: "steer",
        sessionId: activeChatId,
        message: text,
      });
    } else if (opts?.mode === "followUp") {
      socketRef.current?.send({
        type: "follow_up",
        sessionId: activeChatId,
        message: text,
      });
    } else {
      socketRef.current?.send({
        type: "prompt",
        sessionId: activeChatId,
        message: text,
        images: opts?.images,
      });
    }
  };

  const handleLogin = async (e: React.SyntheticEvent<HTMLFormElement>) => {
    e.preventDefault();
    setAuthError("");
    try {
      await api.login(authToken);
      setAuthToken("");
      setAuthState("ok");
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : "Authentication failed");
    }
  };

  if (authState === "checking") {
    return (
      <div className="h-full flex items-center justify-center bg-canvas text-muted text-sm">
        Connecting...
      </div>
    );
  }

  if (authState === "login") {
    return (
      <div className="h-full flex items-center justify-center bg-canvas p-4">
        <form
          onSubmit={handleLogin}
          className="w-full max-w-sm rounded-2xl bg-surface border border-border p-6 space-y-4 shadow-xl"
        >
          <div className="space-y-1">
            <h1 className="text-lg font-semibold">Hearth LLM Control Center</h1>
            <p className="text-xs text-muted">
              Enter the passphrase that setup printed (<code>WEB_AUTH_TOKEN</code>).
            </p>
          </div>
          {authError && (
            <div className="px-3 py-2 rounded-lg bg-rose-500/15 text-rose-300 text-xs">
              {authError}
            </div>
          )}
          <input
            type="password"
            autoFocus
            value={authToken}
            onChange={(e) => setAuthToken(e.target.value)}
            placeholder="Passphrase / Token"
            className="w-full px-3.5 py-2.5 rounded-xl bg-canvas border border-border text-sm text-ink focus:outline-none focus:border-accent"
          />
          <button
            type="submit"
            className="w-full py-2.5 rounded-xl bg-accent text-white text-sm font-medium min-h-[44px]"
          >
            Unlock
          </button>
        </form>
      </div>
    );
  }

  const allNavItems: Array<{ id: NavTab; label: string; icon: typeof ChatIcon }> = [
    { id: "chat", label: "Chat", icon: ChatIcon },
    { id: "inference", label: "Models", icon: CpuIcon },
    { id: "herdr", label: "Herdr", icon: TerminalIcon },
    { id: "settings", label: "Settings", icon: SettingsIcon },
  ];
  const navItems = agentEnabled
    ? allNavItems
    : allNavItems.filter((i) => i.id === "inference" || i.id === "settings");

  const renderSidebar = (closeDrawer?: () => void) => (
    <ChatSidebar
      chats={chats}
      activeChatId={activeChatId}
      defaultCwd={defaultCwd}
      availableModels={availableModels}
      loading={chatsLoading}
      onSelect={selectChat}
      onCreate={handleCreateChat}
      onRename={async (id, title) => {
        await api.updateChat(id, { title });
        if (id === activeChatId) setActiveTitle(title);
        await refreshChats();
      }}
      onTogglePin={async (id, pinned) => {
        await api.updateChat(id, { pinned });
        await refreshChats();
      }}
      onToggleArchive={async (id, archived) => {
        await api.updateChat(id, { archived });
        await refreshChats();
      }}
      onFork={async (id) => {
        const res = await api.forkChat(id);
        await refreshChats();
        selectChat(res.sessionId);
      }}
      onDelete={async (id) => {
        await api.deleteChat(id);
        if (id === activeChatId) {
          setActiveChatId(null);
          setMessages([]);
          setSessionState(null);
        }
        await refreshChats();
      }}
      onCloseDrawer={closeDrawer}
    />
  );

  return (
    <div className="flex flex-col md:flex-row h-full w-full overflow-hidden bg-canvas text-ink">
      {/* Desktop / Tablet Left Icon Rail */}
      <aside className="hidden md:flex flex-col items-center w-16 shrink-0 bg-surface border-r border-border py-3 gap-2">
        <div
          className="w-10 h-10 rounded-xl bg-accent/15 border border-accent/30 flex items-center justify-center text-accent font-bold text-base mb-2"
          title="Hearth LLM Control Center"
        >
          π
        </div>
        {navItems.map((item) => {
          const Icon = item.icon;
          const active = tab === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => setTab(item.id)}
              className={`w-12 py-2 rounded-xl flex flex-col items-center gap-1 text-[10px] font-medium transition ${
                active
                  ? "bg-accent/15 text-accent"
                  : "text-muted hover:text-ink hover:bg-elevated"
              }`}
            >
              <Icon className="w-5 h-5" />
              <span>{item.label}</span>
            </button>
          );
        })}
      </aside>

      {/* Main Workspace */}
      <div className="flex-1 flex min-h-0 min-w-0 overflow-hidden relative">
        {tab === "chat" && (
          <>
            {/* Tablet/Desktop Persistent Chat History Sidebar */}
            <div className="hidden md:block w-72 lg:w-80 shrink-0 h-full overflow-hidden">
              {renderSidebar()}
            </div>

            {/* Mobile Slide-Over Chat History Drawer */}
            {drawerOpen && (
              <div className="md:hidden fixed inset-0 z-40 flex">
                <div
                  className="fixed inset-0 bg-black/60 backdrop-blur-xs"
                  onClick={() => setDrawerOpen(false)}
                />
                <div className="relative z-10 w-[86vw] max-w-xs h-full shadow-2xl">
                  {renderSidebar(() => setDrawerOpen(false))}
                </div>
              </div>
            )}

            <main className="flex-1 min-w-0 h-full overflow-hidden">
              <ChatView
                sessionId={activeChatId}
                title={activeTitle}
                messages={messages}
                state={sessionState}
                availableModels={availableModels}
                wsConnected={wsConnected}
                notices={notices}
                onOpenDrawer={() => setDrawerOpen(true)}
                onQuickNewChat={() => handleCreateChat({})}
                onSendPrompt={handleSendPrompt}
                onAbort={() =>
                  activeChatId &&
                  socketRef.current?.send({ type: "abort", sessionId: activeChatId })
                }
                onSelectModel={(provider, modelId) =>
                  activeChatId &&
                  socketRef.current?.send({
                    type: "set_model",
                    sessionId: activeChatId,
                    provider,
                    modelId,
                  })
                }
                onSelectThinking={(level) =>
                  activeChatId &&
                  socketRef.current?.send({
                    type: "set_thinking",
                    sessionId: activeChatId,
                    level,
                  })
                }
                onCompact={() =>
                  activeChatId &&
                  socketRef.current?.send({ type: "compact", sessionId: activeChatId })
                }
                onReplyDialog={(dialogId, reply) =>
                  activeChatId &&
                  socketRef.current?.send({
                    type: "dialog_reply",
                    sessionId: activeChatId,
                    dialogId,
                    ...reply,
                  })
                }
              />
            </main>
          </>
        )}

        {tab === "inference" && (
          <main className="flex-1 min-w-0 h-full overflow-hidden">
            <InferenceView />
          </main>
        )}

        {tab === "herdr" && (
          <main className="flex-1 min-w-0 h-full overflow-hidden">
            <HerdrView />
          </main>
        )}

        {tab === "settings" && (
          <main className="flex-1 min-w-0 h-full overflow-hidden">
            <SettingsView
              theme={theme}
              onToggleTheme={() => setTheme((t) => (t === "dark" ? "light" : "dark"))}
              onSettingsSaved={loadBootstrap}
              onLogout={async () => {
                await api.logout();
                setAuthState("login");
              }}
            />
          </main>
        )}
      </div>

      {/* Mobile Bottom Navigation Bar */}
      <nav className="md:hidden shrink-0 bg-surface border-t border-border grid grid-flow-col auto-cols-fr safe-bottom">
        {navItems.map((item) => {
          const Icon = item.icon;
          const active = tab === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => setTab(item.id)}
              className={`py-2 flex flex-col items-center justify-center gap-0.5 text-[11px] font-medium min-h-[52px] transition ${
                active ? "text-accent" : "text-muted"
              }`}
            >
              <Icon className="w-5 h-5" />
              <span>{item.label}</span>
            </button>
          );
        })}
      </nav>
    </div>
  );
}
