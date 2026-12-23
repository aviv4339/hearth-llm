import fs from "node:fs";
import path from "node:path";
import type { ChatMessage, ChatSummary, ContentBlock } from "../shared/types";
import type { AppDatabase } from "./db";

const BLOB_REF_RE = /^blob:sha256:([a-f0-9]{64})$/;

interface RawEntry {
  type: string;
  id?: string;
  parentId?: string | null;
  activeLeafId?: string | null;
  timestamp?: string;
  title?: string;
  v?: number;
  cwd?: string;
  model?: string;
  summary?: string;
  message?: Record<string, unknown>;
  content?: unknown;
  customType?: string;
  display?: boolean;
}

export interface ParsedSession {
  id: string;
  sessionPath: string;
  title: string;
  cwd: string;
  createdAt: string;
  updatedAt: string;
  model?: string;
  messages: ChatMessage[];
  preview: string;
}

function normalizeContent(
  raw: unknown,
  blobsDir?: string
): ContentBlock[] {
  if (typeof raw === "string") {
    return raw ? [{ type: "text", text: raw }] : [];
  }
  if (!Array.isArray(raw)) return [];
  const blocks: ContentBlock[] = [];
  for (const item of raw) {
    if (typeof item === "string") {
      blocks.push({ type: "text", text: item });
      continue;
    }
    if (!item || typeof item !== "object") continue;
    const b = item as Record<string, unknown>;
    const type = String(b.type ?? "text");
    if (type === "text") {
      blocks.push({ type: "text", text: String(b.text ?? "") });
    } else if (type === "thinking") {
      blocks.push({ type: "thinking", thinking: String(b.thinking ?? "") });
    } else if (type === "toolCall") {
      blocks.push({
        type: "toolCall",
        id: b.id ? String(b.id) : undefined,
        name: b.name ? String(b.name) : undefined,
        arguments:
          b.arguments && typeof b.arguments === "object"
            ? (b.arguments as Record<string, unknown>)
            : undefined,
      });
    } else if (type === "image") {
      let data = typeof b.data === "string" ? b.data : undefined;
      if (data && blobsDir) {
        const match = BLOB_REF_RE.exec(data);
        if (match) {
          const blobFile = path.join(blobsDir, match[1]);
          try {
            if (fs.existsSync(blobFile)) {
              data = fs.readFileSync(blobFile).toString("base64");
            }
          } catch {
            // Keep reference if unreadable
          }
        }
      }
      blocks.push({
        type: "image",
        data,
        mimeType: typeof b.mimeType === "string" ? b.mimeType : "image/png",
      });
    } else {
      blocks.push({
        type,
        text: typeof b.text === "string" ? b.text : undefined,
      });
    }
  }
  return blocks;
}

export function extractPlainText(blocks: ContentBlock[]): string {
  return blocks
    .filter((b) => b.type === "text" && b.text)
    .map((b) => b.text)
    .join("\n")
    .trim();
}

export function parseOmpSessionFile(
  filePath: string,
  blobsDir?: string,
  includeFullMessages = true
): ParsedSession | null {
  let raw: string;
  let stat: fs.Stats;
  try {
    stat = fs.statSync(filePath);
    if (!stat.isFile()) return null;
    raw = fs.readFileSync(filePath, "utf-8");
  } catch {
    return null;
  }

  const lines = raw.split(/\r?\n/);
  let titleSlot: string | undefined;
  let header: RawEntry | null = null;
  const entries: RawEntry[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    let obj: RawEntry;
    try {
      obj = JSON.parse(line) as RawEntry;
    } catch {
      // Truncated trailing line in a live session is normal; skip safely.
      continue;
    }
    if (!obj || typeof obj !== "object") continue;

    if (obj.type === "title" && obj.v === 1) {
      if (typeof obj.title === "string" && obj.title.trim()) {
        titleSlot = obj.title.trim();
      }
      continue;
    }
    if (obj.type === "session" && !header) {
      header = obj;
      continue;
    }
    entries.push(obj);
  }

  const fallbackId = path
    .basename(filePath, ".jsonl")
    .replace(/^.*_/, "");
  const id = typeof header?.id === "string" && header.id ? header.id : fallbackId;
  const cwd = typeof header?.cwd === "string" ? header.cwd : "";
  const createdAt =
    typeof header?.timestamp === "string"
      ? header.timestamp
      : stat.birthtime.toISOString();
  const updatedAt = stat.mtime.toISOString();

  // Resolve active branch via parentId tree (v2/v3) or flat list (v1)
  const hasTree = entries.some((e) => typeof e.id === "string" && "parentId" in e);
  let ordered: RawEntry[];
  if (hasTree) {
    const byId = new Map<string, RawEntry>();
    for (const e of entries) {
      if (e.id) byId.set(e.id, e);
    }
    const last = entries[entries.length - 1];
    let leaf: RawEntry | undefined = last;
    if (last && "activeLeafId" in last) {
      if (last.activeLeafId && byId.has(last.activeLeafId)) {
        leaf = byId.get(last.activeLeafId);
      } else if (last.activeLeafId === null) {
        leaf = undefined;
      } else {
        // activeLeafId missing -> fallback to newest entry without activeLeafId
        for (let i = entries.length - 1; i >= 0; i--) {
          if (!("activeLeafId" in entries[i])) {
            leaf = entries[i];
            break;
          }
        }
      }
    }
    const chain: RawEntry[] = [];
    const seen = new Set<string>();
    let cur = leaf;
    while (cur) {
      if (cur.id) {
        if (seen.has(cur.id)) break;
        seen.add(cur.id);
      }
      chain.push(cur);
      if (cur.parentId && byId.has(cur.parentId)) {
        cur = byId.get(cur.parentId);
      } else {
        break;
      }
    }
    ordered = chain.reverse();
  } else {
    ordered = entries;
  }

  let latestModel: string | undefined;
  let lastTitleChange: string | undefined;
  let firstUserText = "";
  let preview = "";
  const messages: ChatMessage[] = [];

  for (let i = 0; i < ordered.length; i++) {
    const e = ordered[i];
    if (e.type === "model_change" && typeof e.model === "string") {
      latestModel = e.model;
      continue;
    }
    if (e.type === "title_change" && typeof e.title === "string" && e.title.trim()) {
      lastTitleChange = e.title.trim();
      continue;
    }
    if (e.type === "compaction" && typeof e.summary === "string") {
      if (includeFullMessages) {
        messages.push({
          id: e.id ?? `compact-${i}`,
          role: "compactionSummary",
          timestamp: e.timestamp ? Date.parse(e.timestamp) : Date.now(),
          content: [{ type: "text", text: e.summary }],
        });
      }
      continue;
    }
    if (e.type === "branch_summary" && typeof e.summary === "string") {
      if (includeFullMessages) {
        messages.push({
          id: e.id ?? `branch-${i}`,
          role: "branchSummary",
          timestamp: e.timestamp ? Date.parse(e.timestamp) : Date.now(),
          content: [{ type: "text", text: e.summary }],
        });
      }
      continue;
    }
    if (e.type === "message" && e.message && typeof e.message === "object") {
      const m = e.message;
      const role = String(m.role ?? "user");
      const blocks = normalizeContent(
        m.content,
        includeFullMessages ? blobsDir : undefined
      );
      if (role === "assistant" && typeof m.provider === "string" && typeof m.model === "string") {
        latestModel = `${m.provider}/${m.model}`;
      }
      const plain = extractPlainText(blocks);
      if (role === "user" && !firstUserText && plain) {
        firstUserText = plain;
      }
      if ((role === "user" || role === "assistant") && plain) {
        preview = plain.slice(0, 140);
      }

      if (includeFullMessages) {
        messages.push({
          id: e.id ?? `msg-${i}`,
          role,
          timestamp:
            typeof m.timestamp === "number"
              ? m.timestamp
              : e.timestamp
                ? Date.parse(e.timestamp)
                : Date.now(),
          content: blocks,
          model: typeof m.model === "string" ? m.model : undefined,
          provider: typeof m.provider === "string" ? m.provider : undefined,
          stopReason: typeof m.stopReason === "string" ? m.stopReason : undefined,
          usage:
            m.usage && typeof m.usage === "object"
              ? (m.usage as ChatMessage["usage"])
              : undefined,
          toolCallId: typeof m.toolCallId === "string" ? m.toolCallId : undefined,
          toolName: typeof m.toolName === "string" ? m.toolName : undefined,
          isError: typeof m.isError === "boolean" ? m.isError : undefined,
        });
      } else if (role === "user" || role === "assistant") {
        messages.push({
          id: e.id ?? `msg-${i}`,
          role,
          timestamp: 0,
          content: [],
        });
      }
    }
  }

  const title =
    titleSlot ||
    lastTitleChange ||
    (typeof header?.title === "string" && header.title.trim()) ||
    (firstUserText ? firstUserText.split(/\r?\n/)[0].slice(0, 64) : "New Chat");

  return {
    id,
    sessionPath: filePath,
    title,
    cwd,
    createdAt,
    updatedAt,
    model: latestModel,
    messages,
    preview,
  };
}

interface CachedSummary {
  mtimeMs: number;
  size: number;
  id: string;
  sessionPath: string;
  title: string;
  cwd: string;
  createdAt: string;
  updatedAt: string;
  messageCount?: number;
  preview: string;
  model?: string;
}

function parseSessionSummaryFast(filePath: string, stat: fs.Stats): CachedSummary | null {
  // For small files (<= 64 KiB), full parse is instant and gives exact counts.
  if (stat.size <= 65_536) {
    const parsed = parseOmpSessionFile(filePath, undefined, false);
    if (!parsed) return null;
    return {
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      id: parsed.id,
      sessionPath: parsed.sessionPath,
      title: parsed.title,
      cwd: parsed.cwd,
      createdAt: parsed.createdAt,
      updatedAt: parsed.updatedAt,
      messageCount: parsed.messages.length,
      preview: parsed.preview,
      model: parsed.model,
    };
  }

  // For large sessions, read only head (16 KiB) + tail (16 KiB) — zero multi-MB allocations!
  let headStr = "";
  let tailStr = "";
  let fd: number | null = null;
  try {
    fd = fs.openSync(filePath, "r");
    const headLen = Math.min(16_384, stat.size);
    const headBuf = Buffer.allocUnsafe(headLen);
    fs.readSync(fd, headBuf, 0, headLen, 0);
    headStr = headBuf.toString("utf-8");

    const tailLen = Math.min(16_384, stat.size);
    const tailBuf = Buffer.allocUnsafe(tailLen);
    fs.readSync(fd, tailBuf, 0, tailLen, Math.max(0, stat.size - tailLen));
    tailStr = tailBuf.toString("utf-8");
  } catch {
    return null;
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }

  let titleSlot: string | undefined;
  let header: RawEntry | null = null;
  let firstUserText = "";
  let latestModel: string | undefined;
  let preview = "";

  const inspectLine = (line: string) => {
    const t = line.trim();
    if (!t.startsWith("{") || !t.endsWith("}")) return;
    let obj: RawEntry;
    try {
      obj = JSON.parse(t) as RawEntry;
    } catch {
      return;
    }
    if (obj.type === "title" && obj.v === 1 && typeof obj.title === "string" && obj.title.trim()) {
      titleSlot = obj.title.trim();
    } else if (obj.type === "session" && !header) {
      header = obj;
    } else if (obj.type === "model_change" && typeof obj.model === "string") {
      latestModel = obj.model;
    } else if (obj.type === "message" && obj.message && typeof obj.message === "object") {
      const m = obj.message;
      const role = String(m.role ?? "");
      if (role === "assistant" && typeof m.provider === "string" && typeof m.model === "string") {
        latestModel = `${m.provider}/${m.model}`;
      }
      if (role === "user" || role === "assistant") {
        const plain = extractPlainText(normalizeContent(m.content));
        if (role === "user" && !firstUserText && plain) firstUserText = plain;
        if (plain) preview = plain.slice(0, 140);
      }
    }
  };

  for (const line of headStr.split(/\r?\n/)) inspectLine(line);
  for (const line of tailStr.split(/\r?\n/)) inspectLine(line);

  const fallbackId = path.basename(filePath, ".jsonl").replace(/^.*_/, "");
  const h = header as RawEntry | null;
  const id = typeof h?.id === "string" && h.id ? h.id : fallbackId;
  const cwd = typeof h?.cwd === "string" ? h.cwd : "";
  const createdAt =
    typeof h?.timestamp === "string" ? h.timestamp : stat.birthtime.toISOString();
  const title =
    titleSlot ||
    (typeof h?.title === "string" && h.title.trim()) ||
    (firstUserText ? firstUserText.split(/\r?\n/)[0].slice(0, 64) : "Chat Session");

  return {
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    id,
    sessionPath: filePath,
    title,
    cwd,
    createdAt,
    updatedAt: stat.mtime.toISOString(),
    messageCount: undefined,
    preview,
    model: latestModel,
  };
}

export class SessionStore {
  private summaryCache = new Map<string, CachedSummary>();

  constructor(
    private getSessionsDir: () => string,
    private getBlobsDir: () => string,
    private db: AppDatabase
  ) {}

  private scanJsonlFiles(): string[] {
    const root = this.getSessionsDir();
    if (!fs.existsSync(root)) return [];
    const results: string[] = [];
    const walk = (dir: string, depth: number) => {
      // Top-level omp sessions live at <sessionsDir>/<project>/*.jsonl (depth 1).
      // Deeper folders are per-session artifact directories (subagents, advisor drafts).
      if (depth > 1) return;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const ent of entries) {
        const full = path.join(dir, ent.name);
        if (ent.isDirectory() && depth < 1) {
          walk(full, depth + 1);
        } else if (ent.isFile() && ent.name.endsWith(".jsonl")) {
          results.push(full);
        }
      }
    };
    walk(root, 0);
    return results;
  }

  findSessionFileById(sessionId: string): string | null {
    const files = this.scanJsonlFiles();
    // Fast match by filename first
    for (const f of files) {
      const name = path.basename(f, ".jsonl");
      if (name === sessionId || name.endsWith(`_${sessionId}`)) {
        return f;
      }
    }
    // Fallback: inspect headers
    for (const f of files) {
      const parsed = parseOmpSessionFile(f, undefined, false);
      if (parsed?.id === sessionId) return f;
    }
    return null;
  }

  listChats(
    activeStatus: (id: string) => { active: boolean; streaming: boolean },
    filter?: { q?: string; archived?: boolean; limit?: number }
  ): ChatSummary[] {
    const files = this.scanJsonlFiles();
    const withStat: Array<{ file: string; stat: fs.Stats }> = [];
    const seenFiles = new Set<string>();
    for (const f of files) {
      try {
        const st = fs.statSync(f);
        if (st.isFile()) {
          withStat.push({ file: f, stat: st });
          seenFiles.add(f);
        }
      } catch {
        // skip deleted file
      }
    }
    // Prune deleted files from cache
    for (const cachedKey of this.summaryCache.keys()) {
      if (!seenFiles.has(cachedKey)) this.summaryCache.delete(cachedKey);
    }
    const metaMap = this.db.getAllChatMeta();
    // Always keep files that have pinned/archived metadata so older pinned chats never vanish under `limit`
    const mustIncludeIds = new Set<string>();
    for (const [sid, m] of metaMap) {
      if (m.pinned || (filter?.archived === true && m.archived)) {
        mustIncludeIds.add(sid);
      }
    }

    // Newest first, prioritizing must-include metadata sessions ahead of the scan cap
    withStat.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs);
    const limit = filter?.limit ?? 120;
    const candidates: Array<{ file: string; stat: fs.Stats }> = [];
    if (filter?.q) {
      candidates.push(...withStat);
    } else {
      const picked = new Set<string>();
      for (const entry of withStat) {
        const suffixId = path.basename(entry.file, ".jsonl").replace(/^.*_/, "");
        if (mustIncludeIds.has(suffixId)) {
          candidates.push(entry);
          picked.add(entry.file);
        }
      }
      for (const entry of withStat) {
        if (candidates.length >= limit && !picked.has(entry.file)) break;
        if (!picked.has(entry.file)) {
          candidates.push(entry);
          picked.add(entry.file);
        }
      }
    }

    const items: ChatSummary[] = [];

    for (const { file, stat } of candidates) {
      let cached = this.summaryCache.get(file);
      if (!cached || cached.mtimeMs !== stat.mtimeMs || cached.size !== stat.size) {
        const fresh = parseSessionSummaryFast(file, stat);
        if (!fresh) continue;
        cached = fresh;
        this.summaryCache.set(file, cached);
      }
      const meta = metaMap.get(cached.id);
      const status = activeStatus(cached.id);
      const summary: ChatSummary = {
        id: cached.id,
        sessionPath: cached.sessionPath,
        title: meta?.customTitle || cached.title,
        cwd: cached.cwd,
        createdAt: cached.createdAt,
        updatedAt: cached.updatedAt,
        messageCount: cached.messageCount,
        preview: cached.preview,
        model: cached.model,
        pinned: meta?.pinned ?? false,
        archived: meta?.archived ?? false,
        tags: meta?.tags ?? [],
        active: status.active,
        streaming: status.streaming,
      };
      if (filter?.archived !== undefined && summary.archived !== filter.archived) {
        continue;
      }
      if (filter?.q) {
        const needle = filter.q.toLowerCase();
        const hay = `${summary.title} ${summary.preview} ${summary.cwd} ${summary.tags.join(" ")}`.toLowerCase();
        if (!hay.includes(needle)) continue;
      }
      items.push(summary);
    }

    items.sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      return Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
    });
    return items;
  }

  readSession(sessionId: string): ParsedSession | null {
    const file = this.findSessionFileById(sessionId);
    if (!file) return null;
    const parsed = parseOmpSessionFile(file, this.getBlobsDir(), true);
    if (!parsed) return null;
    const meta = this.db.getChatMeta(parsed.id);
    if (meta?.customTitle) parsed.title = meta.customTitle;
    return parsed;
  }

  deleteSession(sessionId: string): boolean {
    const root = path.resolve(this.getSessionsDir());
    const file = this.findSessionFileById(sessionId);
    this.db.deleteChatMeta(sessionId);
    if (!file) return false;

    const resolved = path.resolve(file);
    if (!resolved.startsWith(root + path.sep)) {
      throw new Error("Refusing to delete file outside sessions directory");
    }
    fs.unlinkSync(resolved);
    // Remove sibling artifact directory if present
    const artifactDir = resolved.slice(0, -".jsonl".length);
    if (fs.existsSync(artifactDir) && fs.statSync(artifactDir).isDirectory()) {
      fs.rmSync(artifactDir, { recursive: true, force: true });
    }
    return true;
  }

  exportMarkdown(sessionId: string): string | null {
    const parsed = this.readSession(sessionId);
    if (!parsed) return null;
    const lines: string[] = [
      `# ${parsed.title}`,
      "",
      `- **Session ID:** \`${parsed.id}\``,
      `- **Working Directory:** \`${parsed.cwd || "unknown"}\``,
      `- **Model:** \`${parsed.model || "unknown"}\``,
      `- **Created:** ${parsed.createdAt}`,
      "",
      "---",
      "",
    ];
    for (const msg of parsed.messages) {
      if (msg.role === "user") {
        lines.push("## User", "", extractPlainText(msg.content), "");
      } else if (msg.role === "assistant") {
        lines.push("## Assistant", "");
        for (const b of msg.content) {
          if (b.type === "thinking" && b.thinking) {
            lines.push("<details><summary>Thinking</summary>", "", b.thinking, "", "</details>", "");
          } else if (b.type === "text" && b.text) {
            lines.push(b.text, "");
          } else if (b.type === "toolCall") {
            lines.push(
              `> **Tool Call:** \`${b.name ?? "tool"}\``,
              "```json",
              JSON.stringify(b.arguments ?? {}, null, 2),
              "```",
              ""
            );
          }
        }
      } else if (msg.role === "toolResult") {
        const text = extractPlainText(msg.content);
        if (text) {
          lines.push(
            `<details><summary>Tool Result: ${msg.toolName ?? "tool"}${msg.isError ? " (error)" : ""}</summary>`,
            "",
            "```text",
            text.slice(0, 4000),
            "```",
            "",
            "</details>",
            ""
          );
        }
      }
    }
    return lines.join("\n");
  }
}
