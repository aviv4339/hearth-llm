import { Database } from "bun:sqlite";
import fs from "node:fs";
import path from "node:path";

export interface ChatMetaRow {
  sessionId: string;
  customTitle: string | null;
  pinned: boolean;
  archived: boolean;
  tags: string[];
  updatedAt: string;
}

export class AppDatabase {
  private db: Database;

  constructor(dbPath: string) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new Database(dbPath, { create: true });
    this.db.run("PRAGMA journal_mode = WAL;");
    this.db.run(`
      CREATE TABLE IF NOT EXISTS chat_meta (
        session_id TEXT PRIMARY KEY,
        custom_title TEXT,
        pinned INTEGER NOT NULL DEFAULT 0,
        archived INTEGER NOT NULL DEFAULT 0,
        tags_json TEXT NOT NULL DEFAULT '[]',
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);
  }

  getAllChatMeta(): Map<string, ChatMetaRow> {
    const rows = this.db
      .query(
        "SELECT session_id, custom_title, pinned, archived, tags_json, updated_at FROM chat_meta"
      )
      .all() as Array<{
      session_id: string;
      custom_title: string | null;
      pinned: number;
      archived: number;
      tags_json: string;
      updated_at: string;
    }>;

    const map = new Map<string, ChatMetaRow>();
    for (const r of rows) {
      let tags: string[] = [];
      try {
        const parsed = JSON.parse(r.tags_json);
        if (Array.isArray(parsed)) tags = parsed.map(String);
      } catch {
        tags = [];
      }
      map.set(r.session_id, {
        sessionId: r.session_id,
        customTitle: r.custom_title,
        pinned: Boolean(r.pinned),
        archived: Boolean(r.archived),
        tags,
        updatedAt: r.updated_at,
      });
    }
    return map;
  }

  getChatMeta(sessionId: string): ChatMetaRow | null {
    const r = this.db
      .query(
        "SELECT session_id, custom_title, pinned, archived, tags_json, updated_at FROM chat_meta WHERE session_id = ?"
      )
      .get(sessionId) as {
      session_id: string;
      custom_title: string | null;
      pinned: number;
      archived: number;
      tags_json: string;
      updated_at: string;
    } | null;
    if (!r) return null;
    let tags: string[] = [];
    try {
      tags = JSON.parse(r.tags_json);
    } catch {
      tags = [];
    }
    return {
      sessionId: r.session_id,
      customTitle: r.custom_title,
      pinned: Boolean(r.pinned),
      archived: Boolean(r.archived),
      tags,
      updatedAt: r.updated_at,
    };
  }

  upsertChatMeta(
    sessionId: string,
    patch: {
      customTitle?: string | null;
      pinned?: boolean;
      archived?: boolean;
      tags?: string[];
    }
  ): ChatMetaRow {
    const existing = this.getChatMeta(sessionId);
    const next: ChatMetaRow = {
      sessionId,
      customTitle:
        patch.customTitle !== undefined
          ? patch.customTitle
          : (existing?.customTitle ?? null),
      pinned: patch.pinned !== undefined ? patch.pinned : (existing?.pinned ?? false),
      archived:
        patch.archived !== undefined ? patch.archived : (existing?.archived ?? false),
      tags: patch.tags !== undefined ? patch.tags : (existing?.tags ?? []),
      updatedAt: new Date().toISOString(),
    };
    this.db
      .query(
        `INSERT INTO chat_meta (session_id, custom_title, pinned, archived, tags_json, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET
           custom_title = excluded.custom_title,
           pinned = excluded.pinned,
           archived = excluded.archived,
           tags_json = excluded.tags_json,
           updated_at = excluded.updated_at`
      )
      .run(
        next.sessionId,
        next.customTitle,
        next.pinned ? 1 : 0,
        next.archived ? 1 : 0,
        JSON.stringify(next.tags),
        next.updatedAt
      );
    return next;
  }

  deleteChatMeta(sessionId: string): void {
    this.db.query("DELETE FROM chat_meta WHERE session_id = ?").run(sessionId);
  }

  getSettings(): Record<string, string> {
    const rows = this.db
      .query("SELECT key, value FROM settings")
      .all() as Array<{ key: string; value: string }>;
    const out: Record<string, string> = {};
    for (const r of rows) out[r.key] = r.value;
    return out;
  }

  setSetting(key: string, value: string): void {
    this.db
      .query(
        "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
      )
      .run(key, value);
  }

  close(): void {
    this.db.close();
  }
}
