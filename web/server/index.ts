import fs from "node:fs";
import path from "node:path";
import type { ServerWebSocket } from "bun";
import type { AppSettings, ServerWsEvent } from "../shared/types";
import { loadConfig, maskSecret, type RuntimeConfig } from "./config";
import { AppDatabase } from "./db";
import { HerdrClient } from "./herdr-client";
import { LlamaClient } from "./llama-client";
import { OmpSessionPool } from "./omp-rpc";
import { SessionStore } from "./session-store";

interface WsClientData {
  subscribedSessionId: string | null;
  unsubscribe: (() => void) | null;
}

const COOKIE_NAME = "hearth_llm_token";
const WEB_ROOT = path.resolve(import.meta.dir, "..");
const DIST_DIR = path.join(WEB_ROOT, "dist");

async function readVersion(bin: string): Promise<string | undefined> {
  try {
    const proc = Bun.spawn([bin, "--version"], { stdout: "pipe", stderr: "pipe" });
    const [out, code] = await Promise.all([
      new Response(proc.stdout).text(),
      proc.exited,
    ]);
    return code === 0 ? out.trim().split(/\r?\n/)[0] : undefined;
  } catch {
    return undefined;
  }
}

function parseCookies(req: Request): Record<string, string> {
  const raw = req.headers.get("cookie") || "";
  const out: Record<string, string> = {};
  for (const part of raw.split(";")) {
    const eq = part.indexOf("=");
    if (eq > 0) {
      out[part.slice(0, eq).trim()] = decodeURIComponent(part.slice(eq + 1).trim());
    }
  }
  return out;
}

const LOOPBACK_HOSTS: Record<string, true> = { "127.0.0.1": true, localhost: true, "::1": true, "[::1]": true };

/**
 * Browsers send `Origin` on cross-site requests; it must name the host being called.
 * Without a passphrase the `Host` must also be loopback, which stops DNS rebinding.
 */
function isTrustedRequest(req: Request, hasToken: boolean): boolean {
  const host = req.headers.get("host") ?? "";
  if (!hasToken && LOOPBACK_HOSTS[host.replace(/:\d+$/, "")] !== true) return false;
  const origin = req.headers.get("origin");
  if (!origin) return true;
  return URL.canParse(origin) && new URL(origin).host === host;
}

/** Everything that can start or drive a process with a shell. */
const AGENT_ROUTES = /^\/(ws|api\/(chats|omp|herdr))(\/|$)/;

function json(data: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...(extraHeaders ?? {}),
    },
  });
}

export function createAppServer(initialOverrides?: Record<string, string>) {
  const baseCfg = loadConfig(initialOverrides);
  const db = new AppDatabase(path.join(baseCfg.dataDir, "hearth-llm.db"));

  const getConfig = (): RuntimeConfig => {
    const saved = db.getSettings();
    return loadConfig({ ...saved, ...(initialOverrides ?? {}) });
  };

  const sessions = new SessionStore(
    () => getConfig().ompSessionsDir,
    () => getConfig().ompBlobsDir,
    db
  );
  const pool = new OmpSessionPool(getConfig);
  const llama = new LlamaClient(getConfig);
  const herdr = new HerdrClient(getConfig);

  let cachedVersions: { bun: string; omp?: string; herdr?: string } | null = null;
  const getVersions = async () => {
    if (!cachedVersions) {
      const cfg = getConfig();
      const [ompV, herdrV] = await Promise.all([
        readVersion(cfg.ompBin),
        readVersion(cfg.herdrBin),
      ]);
      cachedVersions = { bun: Bun.version, omp: ompV, herdr: herdrV };
    }
    return cachedVersions;
  };

  const isAuthorized = (req: Request, url: URL): boolean => {
    const token = getConfig().webAuthToken;
    if (!token) return true;
    const auth = req.headers.get("authorization");
    if (auth === `Bearer ${token}`) return true;
    const cookies = parseCookies(req);
    if (cookies[COOKIE_NAME] === token) return true;
    return false;
  };

  const sendWs = (ws: ServerWebSocket<WsClientData>, ev: ServerWsEvent) => {
    try {
      ws.send(JSON.stringify(ev));
    } catch {
      // Closed socket
    }
  };

  const cfg0 = getConfig();
  // The chat runs tools as this user, so an open port without a passphrase is a remote shell.
  if (!cfg0.webAuthToken && LOOPBACK_HOSTS[cfg0.host] !== true) {
    throw new Error(
      `Refusing to listen on ${cfg0.host} without WEB_AUTH_TOKEN. Set a passphrase, or HOST=127.0.0.1.`
    );
  }
  const server = Bun.serve<WsClientData>({
    port: cfg0.port,
    hostname: cfg0.host,
    // Model loads / benchmarks can take 10-60s; keep the socket alive longer than Bun's 10s default.
    idleTimeout: 255,
    async fetch(req, srv) {
      const url = new URL(req.url);
      const pathname = url.pathname;

      // A web page the user happens to visit must not be able to drive this API.
      if (
        (pathname === "/ws" || pathname.startsWith("/api/")) &&
        !isTrustedRequest(req, Boolean(getConfig().webAuthToken))
      ) {
        return json({ error: "Forbidden origin" }, 403);
      }

      if (!cfg0.agentEnabled && AGENT_ROUTES.test(pathname)) {
        return json({ error: "The agent is not enabled on this server" }, 404);
      }

      // WebSocket upgrade
      if (pathname === "/ws") {
        if (!isAuthorized(req, url)) {
          return new Response("Unauthorized", { status: 401 });
        }
        const ok = srv.upgrade(req, {
          data: { subscribedSessionId: null, unsubscribe: null },
        });
        return ok ? undefined : new Response("WebSocket upgrade failed", { status: 400 });
      }

      // Auth endpoints (always reachable)
      if (pathname === "/api/auth/status" && req.method === "GET") {
        const required = Boolean(getConfig().webAuthToken);
        return json({ required, authenticated: isAuthorized(req, url), agent: cfg0.agentEnabled });
      }
      if (pathname === "/api/auth/login" && req.method === "POST") {
        const expected = getConfig().webAuthToken;
        if (!expected) return json({ ok: true });
        const body = (await req.json().catch(() => ({}))) as { token?: string };
        if (body.token !== expected) {
          return json({ error: "Invalid passphrase / token" }, 401);
        }
        return json(
          { ok: true },
          200,
          {
            "Set-Cookie": `${COOKIE_NAME}=${encodeURIComponent(expected)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000`,
          }
        );
      }
      if (pathname === "/api/auth/logout" && req.method === "POST") {
        return json(
          { ok: true },
          200,
          {
            "Set-Cookie": `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`,
          }
        );
      }

      // Protect all other /api routes
      if (pathname.startsWith("/api/")) {
        if (!isAuthorized(req, url)) {
          return json({ error: "Unauthorized" }, 401);
        }

        try {
          // --- Chats & History ---
          if (pathname === "/api/chats" && req.method === "GET") {
            const q = url.searchParams.get("q") || undefined;
            const archivedParam = url.searchParams.get("archived");
            const archived =
              archivedParam === "true"
                ? true
                : archivedParam === "false"
                  ? false
                  : undefined;
            const list = sessions.listChats((id) => pool.getStatus(id), { q, archived });
            return json({ chats: list });
          }

          if (pathname === "/api/chats" && req.method === "POST") {
            const body = (await req.json().catch(() => ({}))) as {
              title?: string;
              cwd?: string;
              model?: string;
              thinkingLevel?: string;
            };
            const cfg = getConfig();
            const cwd = body.cwd?.trim() || cfg.ompCwd;
            if (!fs.existsSync(cwd)) {
              return json({ error: `Directory does not exist: ${cwd}` }, 400);
            }
            const rpc = pool.getOrCreate({
              cwd,
              title: body.title?.trim() || "New Chat",
              initialModel: body.model?.trim() || undefined,
              initialThinking: body.thinkingLevel?.trim() || undefined,
            });
            await rpc.ensureStarted();
            if (body.title?.trim()) {
              await rpc.setSessionName(body.title.trim());
              db.upsertChatMeta(rpc.sessionId, { customTitle: body.title.trim() });
            }
            return json({
              sessionId: rpc.sessionId,
              state: rpc.state,
            });
          }

          const chatMatch = /^\/api\/chats\/([^/]+)(?:\/(export|fork|models|compact))?$/.exec(
            pathname
          );
          if (chatMatch) {
            const sessionId = decodeURIComponent(chatMatch[1]);
            const action = chatMatch[2];

            if (!action && req.method === "GET") {
              const live = pool.get(sessionId);
              const saved = sessions.readSession(sessionId);
              if (!live && !saved) {
                return json({ error: "Chat session not found" }, 404);
              }
              const meta = db.getChatMeta(sessionId);
              return json({
                sessionId,
                title: meta?.customTitle || live?.title || saved?.title || "Chat",
                cwd: live?.cwd || saved?.cwd || getConfig().ompCwd,
                pinned: meta?.pinned ?? false,
                archived: meta?.archived ?? false,
                tags: meta?.tags ?? [],
                state: live?.state ?? null,
                messages: live && live.messages.length > 0 ? live.messages : (saved?.messages ?? []),
              });
            }

            if (!action && req.method === "PATCH") {
              const body = (await req.json().catch(() => ({}))) as {
                title?: string;
                pinned?: boolean;
                archived?: boolean;
                tags?: string[];
              };
              const meta = db.upsertChatMeta(sessionId, {
                customTitle: body.title !== undefined ? body.title.trim() : undefined,
                pinned: body.pinned,
                archived: body.archived,
                tags: body.tags,
              });
              const live = pool.get(sessionId);
              if (body.title?.trim() && live) {
                await live.setSessionName(body.title.trim()).catch(() => {});
              }
              return json({ ok: true, meta });
            }

            if (!action && req.method === "DELETE") {
              await pool.stopSession(sessionId);
              const deleted = sessions.deleteSession(sessionId);
              return json({ ok: true, deleted });
            }

            if (action === "export" && req.method === "GET") {
              const format = url.searchParams.get("format") || "md";
              if (format === "json") {
                const parsed = sessions.readSession(sessionId);
                if (!parsed) return json({ error: "Not found" }, 404);
                return new Response(JSON.stringify(parsed, null, 2), {
                  headers: {
                    "Content-Type": "application/json; charset=utf-8",
                    "Content-Disposition": `attachment; filename="chat-${sessionId.slice(0, 8)}.json"`,
                  },
                });
              }
              const md = sessions.exportMarkdown(sessionId);
              if (!md) return json({ error: "Not found" }, 404);
              return new Response(md, {
                headers: {
                  "Content-Type": "text/markdown; charset=utf-8",
                  "Content-Disposition": `attachment; filename="chat-${sessionId.slice(0, 8)}.md"`,
                },
              });
            }

            if (action === "models" && req.method === "GET") {
              const live = pool.get(sessionId);
              if (live && live.isAlive()) {
                const models = await live.getAvailableModels();
                return json({ models });
              }
              // Fallback: spin up session or read via CLI
              const saved = sessions.readSession(sessionId);
              const rpc = pool.getOrCreate({
                sessionId,
                sessionPath: saved?.sessionPath,
                cwd: saved?.cwd && fs.existsSync(saved.cwd) ? saved.cwd : getConfig().ompCwd,
                title: saved?.title,
                existingMessages: saved?.messages,
              });
              await rpc.ensureStarted();
              const models = await rpc.getAvailableModels();
              return json({ models });
            }

            if (action === "compact" && req.method === "POST") {
              const body = (await req.json().catch(() => ({}))) as {
                instructions?: string;
              };
              const live = pool.get(sessionId);
              if (!live) return json({ error: "Session is not active" }, 400);
              const result = await live.compact(body.instructions);
              return json({ ok: true, result });
            }

            if (action === "fork" && req.method === "POST") {
              const saved = sessions.readSession(sessionId);
              if (!saved) return json({ error: "Session file not found" }, 404);
              // Copy session JSONL to a new forked session ID
              const newId = crypto.randomUUID();
              const dir = path.dirname(saved.sessionPath);
              const stamp = new Date().toISOString().replace(/[:.]/g, "-");
              const target = path.join(dir, `${stamp}_${newId}.jsonl`);
              const rawLines = fs.readFileSync(saved.sessionPath, "utf-8").split(/\r?\n/);
              const rewritten = rawLines.map((line) => {
                if (!line.trim()) return line;
                try {
                  const obj = JSON.parse(line) as Record<string, unknown>;
                  if (obj.type === "session") {
                    obj.parentSession = saved.id;
                    obj.id = newId;
                    obj.title = `${saved.title} (Fork)`;
                    return JSON.stringify(obj);
                  }
                  if (obj.type === "title" && obj.v === 1) {
                    return ""; // Let omp regenerate clean 256-byte title slot
                  }
                } catch {
                  return line;
                }
                return line;
              }).filter(Boolean);
              fs.writeFileSync(target, rewritten.join("\n") + "\n", "utf-8");
              db.upsertChatMeta(newId, { customTitle: `${saved.title} (Fork)` });
              return json({ ok: true, sessionId: newId, sessionPath: target });
            }
          }

          // --- Global omp models list (via CLI --json) ---
          if (pathname === "/api/omp/models" && req.method === "GET") {
            const cfg = getConfig();
            const proc = Bun.spawn([cfg.ompBin, "models", "--json"], {
              stdout: "pipe",
              stderr: "pipe",
            });
            const [out, code] = await Promise.all([
              new Response(proc.stdout).text(),
              proc.exited,
            ]);
            if (code !== 0) return json({ models: [] });
            try {
              return json({ models: JSON.parse(out) });
            } catch {
              return json({ models: [] });
            }
          }

          // --- Inference Server & GPU ---
          if (pathname === "/api/inference/status" && req.method === "GET") {
            const [llamaStatus, gpu] = await Promise.all([
              llama.getStatus(),
              llama.getGpuTelemetry(),
            ]);
            return json({ llama: llamaStatus, gpu });
          }

          if (pathname === "/api/inference/load" && req.method === "POST") {
            const body = (await req.json().catch(() => ({}))) as { model?: string };
            if (!body.model) return json({ error: "Missing model" }, 400);
            const res = await llama.loadModel(body.model);
            return json({ ok: true, result: res });
          }

          if (pathname === "/api/inference/unload" && req.method === "POST") {
            const body = (await req.json().catch(() => ({}))) as { model?: string };
            if (body.model) {
              const res = await llama.unloadModel(body.model);
              return json({ ok: true, result: res });
            }
            const res = await llama.unloadAll();
            return json({ ok: true, ...res });
          }

          if (pathname === "/api/inference/download" && req.method === "POST") {
            const body = (await req.json().catch(() => ({}))) as { model?: string };
            if (!body.model) return json({ error: "Missing model" }, 400);
            const res = await llama.startDownload(body.model);
            return json({ ok: true, ...res });
          }

          if (pathname === "/api/inference/default" && req.method === "POST") {
            const body = (await req.json().catch(() => ({}))) as { model?: string };
            if (!body.model) return json({ error: "Missing model" }, 400);
            const res = await llama.setDefault(body.model);
            return json({ ok: true, ...res });
          }

          if (pathname === "/api/inference/delete" && req.method === "POST") {
            const body = (await req.json().catch(() => ({}))) as { model?: string };
            if (!body.model) return json({ error: "Missing model" }, 400);
            const res = await llama.deleteModel(body.model);
            return json({ ok: true, ...res });
          }

          if (pathname === "/api/inference/benchmark" && req.method === "POST") {
            const body = (await req.json().catch(() => ({}))) as {
              model?: string;
              prompt?: string;
            };
            if (!body.model) return json({ error: "Missing model" }, 400);
            const result = await llama.quickBenchmark(body.model, body.prompt);
            return json({ ok: true, result });
          }

          if (pathname === "/api/inference/models-ini" && req.method === "GET") {
            return json(llama.readModelsIni());
          }

          if (pathname === "/api/inference/models-ini" && req.method === "PUT") {
            const body = (await req.json().catch(() => ({}))) as { content?: string };
            if (typeof body.content !== "string") {
              return json({ error: "Missing content" }, 400);
            }
            return json({ ok: true, ...llama.saveModelsIni(body.content) });
          }

          if (pathname === "/api/inference/logs" && req.method === "GET") {
            const lines = Number(url.searchParams.get("lines") || "120");
            return json(llama.tailLog(lines));
          }

          if (pathname === "/api/inference/service" && req.method === "POST") {
            const body = (await req.json().catch(() => ({}))) as {
              action?: "restart" | "start" | "stop";
            };
            if (!body.action || !["restart", "start", "stop"].includes(body.action)) {
              return json({ error: "Invalid action" }, 400);
            }
            const res = await llama.controlService(body.action);
            return json(res, res.ok ? 200 : 400);
          }

          // --- Herdr Maintenance Agent ---
          if (pathname === "/api/herdr/snapshot" && req.method === "GET") {
            return json(await herdr.getSnapshot());
          }

          if (pathname === "/api/herdr/read" && req.method === "GET") {
            const target = url.searchParams.get("target") || "";
            const isAgent = url.searchParams.get("kind") !== "pane";
            const lines = Number(url.searchParams.get("lines") || "120");
            if (!target) return json({ error: "Missing target" }, 400);
            return json(await herdr.readOutput(target, isAgent, lines));
          }

          if (pathname === "/api/herdr/prompt" && req.method === "POST") {
            const body = (await req.json().catch(() => ({}))) as {
              target?: string;
              text?: string;
            };
            if (!body.target || !body.text) {
              return json({ error: "Missing target or text" }, 400);
            }
            return json(await herdr.promptAgent(body.target, body.text));
          }

          if (pathname === "/api/herdr/keys" && req.method === "POST") {
            const body = (await req.json().catch(() => ({}))) as {
              target?: string;
              keys?: string[];
              isAgent?: boolean;
            };
            if (!body.target || !Array.isArray(body.keys)) {
              return json({ error: "Missing target or keys" }, 400);
            }
            return json(await herdr.sendKeys(body.target, body.keys, body.isAgent !== false));
          }

          if (pathname === "/api/herdr/start-omp" && req.method === "POST") {
            const body = (await req.json().catch(() => ({}))) as {
              name?: string;
              cwd?: string;
            };
            const name = body.name?.trim() || "home-ops";
            const cwd = body.cwd?.trim() || getConfig().ompCwd;
            return json(await herdr.startOmpAgent(name, cwd));
          }

          // --- Settings & Diagnostics ---
          if (pathname === "/api/settings" && req.method === "GET") {
            const cfg = getConfig();
            const versions = await getVersions();
            const payload: AppSettings = {
              llamaServerUrl: cfg.llamaServerUrl,
              llamaApiKeyMasked: maskSecret(cfg.llamaApiKey),
              hasLlamaApiKey: Boolean(cfg.llamaApiKey),
              modelsIniPath: cfg.modelsIniPath,
              llamaLogPath: cfg.llamaLogPath,
              ompCwd: cfg.ompCwd,
              herdrSession: cfg.herdrSession,
              serviceTaskName: cfg.serviceTaskName,
              authRequired: Boolean(cfg.webAuthToken),
              agentEnabled: cfg0.agentEnabled,
              hostPlatform: process.platform,
              hostArch: process.arch,
              versions,
            };
            return json(payload);
          }

          if (pathname === "/api/settings" && req.method === "PUT") {
            const body = (await req.json().catch(() => ({}))) as Record<string, string>;
            const allowed: Record<string, string> = {
              llamaServerUrl: "LLAMA_SERVER_URL",
              llamaApiKey: "LLAMA_API_KEY",
              modelsIniPath: "MODELS_INI_PATH",
              llamaLogPath: "LLAMA_LOG_PATH",
              ompCwd: "OMP_CWD",
              herdrSession: "HERDR_SESSION",
              serviceTaskName: "SERVICE_TASK_NAME",
            };
            for (const [field, envKey] of Object.entries(allowed)) {
              if (typeof body[field] === "string" && body[field].trim() !== "") {
                db.setSetting(envKey, body[field].trim());
              }
            }
            return json({ ok: true });
          }

          return json({ error: "Not found" }, 404);
        } catch (err) {
          let status = 500;
          if (err && typeof err === "object" && "status" in err && typeof err.status === "number") {
            status = err.status;
          }
          return json(
            { error: err instanceof Error ? err.message : String(err) },
            status
          );
        }
      }

      // Serve static built SPA from web/dist
      if (fs.existsSync(DIST_DIR)) {
        const cleanRel = pathname.replace(/^\/+/, "");
        const candidate = path.resolve(DIST_DIR, cleanRel);
        if (
          cleanRel !== "index.html" &&
          candidate.startsWith(DIST_DIR + path.sep) &&
          fs.existsSync(candidate) &&
          fs.statSync(candidate).isFile()
        ) {
          return new Response(Bun.file(candidate));
        }
        const indexHtml = path.join(DIST_DIR, "index.html");
        if (fs.existsSync(indexHtml)) {
          // Assets are content-hashed and old ones are deleted on rebuild, so the page must revalidate.
          return new Response(Bun.file(indexHtml), {
            headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache" },
          });
        }
      }

      return new Response(
        "Hearth LLM Web App API is running. Build frontend with `bun run build` or run Vite dev server.",
        { status: 200 }
      );
    },

    websocket: {
      open() {},
      close(ws) {
        if (ws.data.unsubscribe) {
          ws.data.unsubscribe();
          ws.data.unsubscribe = null;
        }
      },
      async message(ws, raw) {
        let cmd: Record<string, unknown>;
        try {
          cmd = JSON.parse(String(raw)) as Record<string, unknown>;
        } catch {
          sendWs(ws, { type: "error", message: "Invalid JSON command" });
          return;
        }
        const type = String(cmd.type ?? "");
        const sessionId = typeof cmd.sessionId === "string" ? cmd.sessionId : ws.data.subscribedSessionId || "";

        try {
          if (type === "subscribe") {
            if (!sessionId) return;
            if (ws.data.unsubscribe) {
              ws.data.unsubscribe();
              ws.data.unsubscribe = null;
            }
            ws.data.subscribedSessionId = sessionId;

            const saved = sessions.readSession(sessionId);
            const rpc = pool.getOrCreate({
              sessionId,
              sessionPath: saved?.sessionPath,
              cwd:
                saved?.cwd && fs.existsSync(saved.cwd)
                  ? saved.cwd
                  : getConfig().ompCwd,
              title: saved?.title,
              existingMessages: saved?.messages,
            });
            ws.data.unsubscribe = rpc.addListener((ev) => sendWs(ws, ev));
            sendWs(ws, {
              type: "messages_snapshot",
              sessionId: rpc.sessionId,
              messages: rpc.messages,
            });
            sendWs(ws, {
              type: "session_state",
              sessionId: rpc.sessionId,
              state: rpc.state,
            });
            // Lazily boot omp RPC in background so opening history is instant
            rpc
              .ensureStarted()
              .then(() => {
                sendWs(ws, {
                  type: "session_state",
                  sessionId: rpc.sessionId,
                  state: rpc.state,
                });
              })
              .catch((err) => {
                sendWs(ws, {
                  type: "error",
                  sessionId,
                  message: err instanceof Error ? err.message : String(err),
                });
              });
            return;
          }

          if (!sessionId) {
            sendWs(ws, { type: "error", message: "No active sessionId" });
            return;
          }

          const saved = sessions.readSession(sessionId);
          const rpc = pool.getOrCreate({
            sessionId,
            sessionPath: saved?.sessionPath,
            cwd:
              saved?.cwd && fs.existsSync(saved.cwd)
                ? saved.cwd
                : getConfig().ompCwd,
            title: saved?.title,
            existingMessages: saved?.messages,
          });

          if (type === "prompt") {
            const message = String(cmd.message ?? "");
            const images = Array.isArray(cmd.images)
              ? (cmd.images as Array<{ type: "image"; data: string; mimeType: string }>)
              : undefined;
            const streamingBehavior =
              cmd.streamingBehavior === "steer" || cmd.streamingBehavior === "followUp"
                ? cmd.streamingBehavior
                : undefined;
            await rpc.prompt(message, { images, streamingBehavior });
          } else if (type === "steer") {
            await rpc.steer(String(cmd.message ?? ""));
          } else if (type === "follow_up") {
            await rpc.followUp(String(cmd.message ?? ""));
          } else if (type === "abort") {
            await rpc.abort();
          } else if (type === "set_model") {
            await rpc.setModel(String(cmd.provider ?? ""), String(cmd.modelId ?? ""));
          } else if (type === "set_thinking") {
            await rpc.setThinkingLevel(String(cmd.level ?? "auto"));
          } else if (type === "compact") {
            await rpc.compact(
              typeof cmd.instructions === "string" ? cmd.instructions : undefined
            );
          } else if (type === "dialog_reply") {
            rpc.replyDialog(String(cmd.dialogId ?? ""), {
              value: typeof cmd.value === "string" ? cmd.value : undefined,
              confirmed: typeof cmd.confirmed === "boolean" ? cmd.confirmed : undefined,
              data:
                cmd.data && typeof cmd.data === "object"
                  ? (cmd.data as Record<string, unknown>)
                  : undefined,
              cancelled: Boolean(cmd.cancelled),
            });
          }
        } catch (err) {
          sendWs(ws, {
            type: "error",
            sessionId,
            message: err instanceof Error ? err.message : String(err),
          });
        }
      },
    },
  });

  const shutdown = async () => {
    await pool.stopAll();
    db.close();
    server.stop(true);
  };

  return { server, shutdown, db, pool, sessions, llama, herdr };
}

if (import.meta.main) {
  const { server, shutdown } = createAppServer();
  console.log(
    `Hearth LLM Control Center listening on http://${server.hostname}:${server.port}`
  );
  process.on("SIGINT", async () => {
    await shutdown();
    process.exit(0);
  });
  process.on("SIGTERM", async () => {
    await shutdown();
    process.exit(0);
  });
}
