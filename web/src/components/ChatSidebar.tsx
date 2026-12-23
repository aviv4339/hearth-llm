import { useState } from "react";
import type { AvailableModel, ChatSummary } from "../../shared/types";
import {
  ArchiveIcon,
  CloseIcon,
  DownloadIcon,
  ForkIcon,
  PinIcon,
  PlusIcon,
  TrashIcon,
} from "./Icons";

interface Props {
  chats: ChatSummary[];
  activeChatId: string | null;
  defaultCwd: string;
  availableModels: AvailableModel[];
  loading: boolean;
  onSelect: (id: string) => void;
  onCreate: (opts: { title?: string; cwd?: string; model?: string }) => Promise<void>;
  onRename: (id: string, title: string) => Promise<void>;
  onTogglePin: (id: string, pinned: boolean) => Promise<void>;
  onToggleArchive: (id: string, archived: boolean) => Promise<void>;
  onFork: (id: string) => Promise<void>;
  onDelete: (id: string) => Promise<void>;
  onCloseDrawer?: () => void;
}

function formatRelTime(iso: string): string {
  const diff = Date.now() - Date.parse(iso);
  if (Number.isNaN(diff) || diff < 60_000) return "now";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h`;
  return `${Math.floor(diff / 86_400_000)}d`;
}

export function ChatSidebar({
  chats,
  activeChatId,
  defaultCwd,
  availableModels,
  loading,
  onSelect,
  onCreate,
  onRename,
  onTogglePin,
  onToggleArchive,
  onFork,
  onDelete,
  onCloseDrawer,
}: Props) {
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<"active" | "pinned" | "archived">("active");
  const [showNew, setShowNew] = useState(false);
  const [newTitle, setNewTitle] = useState("");
  const [newCwd, setNewCwd] = useState(defaultCwd);
  const [newModel, setNewModel] = useState("");
  const [creating, setCreating] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState("");
  const [menuId, setMenuId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const filtered = chats.filter((c) => {
    if (filter === "active" && c.archived) return false;
    if (filter === "pinned" && (!c.pinned || c.archived)) return false;
    if (filter === "archived" && !c.archived) return false;
    if (search.trim()) {
      const q = search.trim().toLowerCase();
      const hay = `${c.title} ${c.preview} ${c.cwd} ${c.model ?? ""}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  const handleCreate = async (e: React.SyntheticEvent<HTMLFormElement>) => {
    e.preventDefault();
    setCreating(true);
    try {
      await onCreate({
        title: newTitle.trim() || undefined,
        cwd: newCwd.trim() || defaultCwd,
        model: newModel || undefined,
      });
      setNewTitle("");
      setNewModel("");
      setShowNew(false);
      onCloseDrawer?.();
    } finally {
      setCreating(false);
    }
  };

  const commitRename = async (id: string) => {
    const t = editTitle.trim();
    setEditingId(null);
    if (t) await onRename(id, t);
  };

  return (
    <div className="flex flex-col h-full bg-surface border-r border-border w-full select-none">
      {/* Header */}
      <div className="flex items-center justify-between px-3.5 py-3 border-b border-border gap-2">
        <div className="min-w-0">
          <div className="text-sm font-semibold tracking-tight truncate">omp Chats</div>
          <div className="text-[11px] text-muted">{chats.length} saved sessions</div>
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            onClick={() => {
              setNewCwd(defaultCwd);
              setShowNew((v) => !v);
            }}
            className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-accent text-white text-xs font-medium hover:brightness-110 active:scale-95 transition min-h-[38px]"
          >
            <PlusIcon className="w-4 h-4" />
            <span>New</span>
          </button>
          {onCloseDrawer && (
            <button
              type="button"
              onClick={onCloseDrawer}
              aria-label="Close chats drawer"
              className="p-2 rounded-lg text-muted hover:text-ink hover:bg-elevated min-h-[38px] min-w-[38px] flex items-center justify-center"
            >
              <CloseIcon className="w-4 h-4" />
            </button>
          )}
        </div>
      </div>

      {/* New Chat Form */}
      {showNew && (
        <form
          onSubmit={handleCreate}
          className="p-3 border-b border-border bg-elevated/60 space-y-2.5"
        >
          <input
            type="text"
            value={newTitle}
            onChange={(e) => setNewTitle(e.target.value)}
            placeholder="Chat title (optional)"
            className="w-full px-2.5 py-2 text-xs rounded-lg bg-canvas border border-border text-ink placeholder:text-muted focus:outline-none focus:border-accent"
          />
          <input
            type="text"
            value={newCwd}
            onChange={(e) => setNewCwd(e.target.value)}
            placeholder="Working directory"
            className="w-full px-2.5 py-2 text-xs font-mono rounded-lg bg-canvas border border-border text-ink placeholder:text-muted focus:outline-none focus:border-accent"
          />
          {availableModels.length > 0 && (
            <select
              value={newModel}
              onChange={(e) => setNewModel(e.target.value)}
              className="w-full px-2.5 py-2 text-xs rounded-lg bg-canvas border border-border text-ink focus:outline-none focus:border-accent"
            >
              <option value="">Default omp model</option>
              {availableModels.map((m) => (
                <option key={`${m.provider}/${m.id}`} value={`${m.provider}/${m.id}`}>
                  {m.provider}/{m.id}
                </option>
              ))}
            </select>
          )}
          <div className="flex items-center justify-end gap-2">
            <button
              type="button"
              onClick={() => setShowNew(false)}
              className="px-2.5 py-1.5 text-xs rounded-lg text-muted hover:text-ink"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={creating}
              className="px-3 py-1.5 text-xs font-medium rounded-lg bg-accent text-white disabled:opacity-50"
            >
              {creating ? "Starting..." : "Start Chat"}
            </button>
          </div>
        </form>
      )}

      {/* Search & Filter */}
      <div className="p-2.5 space-y-2 border-b border-border">
        <input
          type="search"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Search history, folder, model..."
          className="w-full px-3 py-2 text-xs rounded-lg bg-canvas border border-border text-ink placeholder:text-muted focus:outline-none focus:border-accent"
        />
        <div className="grid grid-cols-3 gap-1 bg-canvas p-1 rounded-lg border border-border text-[11px] font-medium">
          {(["active", "pinned", "archived"] as const).map((tab) => (
            <button
              key={tab}
              type="button"
              onClick={() => setFilter(tab)}
              className={`py-1.5 rounded-md capitalize transition ${
                filter === tab
                  ? "bg-elevated text-ink shadow-xs"
                  : "text-muted hover:text-ink"
              }`}
            >
              {tab}
            </button>
          ))}
        </div>
      </div>

      {/* Chat List */}
      <div className="flex-1 overflow-y-auto divide-y divide-border/50">
        {loading && chats.length === 0 ? (
          <div className="p-6 text-center text-xs text-muted">Loading sessions...</div>
        ) : filtered.length === 0 ? (
          <div className="p-6 text-center text-xs text-muted">
            No {filter} chats found. Tap <strong>New</strong> to start an <code>omp</code> session.
          </div>
        ) : (
          filtered.map((chat) => {
            const isSelected = chat.id === activeChatId;
            const isEditing = editingId === chat.id;
            const isMenuOpen = menuId === chat.id;
            const isConfirmingDel = confirmDeleteId === chat.id;

            return (
              <div
                key={chat.id}
                className={`relative px-3 py-2.5 transition ${
                  isSelected ? "bg-accent/12 border-l-2 border-l-accent" : "hover:bg-elevated/60"
                }`}
              >
                {isEditing ? (
                  <form
                    onSubmit={(e) => {
                      e.preventDefault();
                      commitRename(chat.id);
                    }}
                    className="flex gap-1.5"
                  >
                    <input
                      autoFocus
                      type="text"
                      value={editTitle}
                      onChange={(e) => setEditTitle(e.target.value)}
                      onBlur={() => commitRename(chat.id)}
                      className="flex-1 min-w-0 px-2 py-1 text-xs rounded bg-canvas border border-accent text-ink"
                    />
                  </form>
                ) : (
                  <div className="flex items-start gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        onSelect(chat.id);
                        setMenuId(null);
                        onCloseDrawer?.();
                      }}
                      className="flex-1 min-w-0 text-left"
                    >
                      <div className="flex items-center gap-1.5">
                        {chat.pinned && (
                          <PinIcon className="w-3 h-3 text-amber-400 shrink-0" />
                        )}
                        {chat.streaming && (
                          <span className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse shrink-0" />
                        )}
                        <span className="text-xs font-semibold text-ink truncate">
                          {chat.title}
                        </span>
                      </div>
                      {chat.preview && (
                        <p className="text-[11px] text-muted truncate mt-0.5">
                          {chat.preview}
                        </p>
                      )}
                      <div className="flex items-center gap-2 mt-1 text-[10px] text-muted font-mono">
                        <span>{formatRelTime(chat.updatedAt)}</span>
                        {chat.messageCount !== undefined && (
                          <>
                            <span>·</span>
                            <span>{chat.messageCount} msgs</span>
                          </>
                        )}
                        {chat.model && (
                          <span className="truncate max-w-[110px] text-blue-400/90">
                            {chat.model.split("/").pop()}
                          </span>
                        )}
                      </div>
                    </button>

                    <button
                      type="button"
                      aria-label="Chat actions"
                      onClick={() => {
                        setConfirmDeleteId(null);
                        setMenuId(isMenuOpen ? null : chat.id);
                      }}
                      className="p-1.5 rounded-md text-muted hover:text-ink hover:bg-elevated min-h-[32px] min-w-[32px] flex items-center justify-center shrink-0"
                    >
                      ···
                    </button>
                  </div>
                )}

                {isMenuOpen && (
                  <div className="mt-2 pt-2 border-t border-border flex flex-wrap gap-1.5">
                    <button
                      type="button"
                      onClick={() => {
                        setEditTitle(chat.title);
                        setEditingId(chat.id);
                        setMenuId(null);
                      }}
                      className="px-2 py-1 text-[11px] rounded bg-elevated hover:bg-border text-ink"
                    >
                      Rename
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        onTogglePin(chat.id, !chat.pinned);
                        setMenuId(null);
                      }}
                      className="inline-flex items-center gap-1 px-2 py-1 text-[11px] rounded bg-elevated hover:bg-border text-ink"
                    >
                      <PinIcon className="w-3 h-3" />
                      {chat.pinned ? "Unpin" : "Pin"}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        onFork(chat.id);
                        setMenuId(null);
                      }}
                      className="inline-flex items-center gap-1 px-2 py-1 text-[11px] rounded bg-elevated hover:bg-border text-ink"
                    >
                      <ForkIcon className="w-3 h-3" />
                      Fork
                    </button>
                    <a
                      href={`/api/chats/${encodeURIComponent(chat.id)}/export?format=md`}
                      download
                      onClick={() => setMenuId(null)}
                      className="inline-flex items-center gap-1 px-2 py-1 text-[11px] rounded bg-elevated hover:bg-border text-ink"
                    >
                      <DownloadIcon className="w-3 h-3" />
                      MD
                    </a>
                    <button
                      type="button"
                      onClick={() => {
                        onToggleArchive(chat.id, !chat.archived);
                        setMenuId(null);
                      }}
                      className="inline-flex items-center gap-1 px-2 py-1 text-[11px] rounded bg-elevated hover:bg-border text-ink"
                    >
                      <ArchiveIcon className="w-3 h-3" />
                      {chat.archived ? "Restore" : "Archive"}
                    </button>
                    {isConfirmingDel ? (
                      <button
                        type="button"
                        onClick={() => {
                          onDelete(chat.id);
                          setConfirmDeleteId(null);
                          setMenuId(null);
                        }}
                        className="inline-flex items-center gap-1 px-2 py-1 text-[11px] rounded bg-rose-600 text-white font-semibold"
                      >
                        Confirm Delete
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setConfirmDeleteId(chat.id)}
                        className="inline-flex items-center gap-1 px-2 py-1 text-[11px] rounded bg-rose-500/15 text-rose-400 hover:bg-rose-500/25"
                      >
                        <TrashIcon className="w-3 h-3" />
                        Delete
                      </button>
                    )}
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
