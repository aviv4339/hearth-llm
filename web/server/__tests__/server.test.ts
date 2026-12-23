import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createAppServer } from "../index";
import { parseHfProgress, parseNvidiaSmiCsv, validateModelsIni } from "../llama-client";
import { planModels, renderModelsIni } from "../fit";
import { runDoctor } from "../doctor";
import { OmpRpcSession } from "../omp-rpc";
import { AppDatabase } from "../db";
import { parseOmpSessionFile, SessionStore } from "../session-store";
import { loadConfig } from "../config";

describe("hf download progress", () => {
  // Lines captured from `hf download` 2.8 with TQDM_POSITION=-1.
  test("reads network bytes and speed, and bytes written to disk", () => {
    expect(parseHfProgress("Downloading bytes: \u2588\u258f        | 3.73MB, 1.62MB/s  ")).toEqual({
      transferredBytes: 3_730_000,
      bytesPerSec: 1_620_000,
      transferDone: false,
    });
    expect(parseHfProgress("Downloading bytes:           | 32.8kB            ")).toEqual({
      transferredBytes: 32_800,
      bytesPerSec: undefined,
      transferDone: false,
    });
    expect(
      parseHfProgress("Reconstructing (incomplete total...):   2%|\u258f         |  334kB / 19.1MB            ")
    ).toEqual({ writtenBytes: 334_000 });
    expect(parseHfProgress("Download complete: \u2588\u2588| 10.1MB, 9.90MB/s  ")?.transferDone).toBe(true);
  });

  test("ignores lines that are not byte progress", () => {
    expect(parseHfProgress("Fetching 1 files:   0%|          | 0/1 [00:00<?, ?it/s]")).toBeNull();
    expect(parseHfProgress("Error: Repository not found")).toBeNull();
  });
});

describe("nvidia-smi parser", () => {
  test("reports every card of a multi-GPU box, with [N/A] sensors left unset", () => {
    const cards = parseNvidiaSmiCsv(
      "NVIDIA GeForce RTX 4080, 580.10, 15000, 16376, 99, 71, 280.5, 320.00, 60, P2\r\n" +
        "NVIDIA GeForce RTX 4080, 580.10, 12, 16376, 0, 34, 9.1, 320.00, [N/A], P8\r\n"
    );
    expect(cards.map((c) => c.memoryUsedMiB)).toEqual([15000, 12]);
    expect(cards[1]!.fanSpeedPct).toBeUndefined();
    expect(cards[1]!.pstate).toBe("P8");
  });
});

describe("hardware planner", () => {
  const fit = (gpusMiB: number[], ramMiB: number, onePerCard = false) => {
    const hw = { gpusMiB, ramMiB };
    const plan = planModels(hw, { onePerCard });
    const ini = renderModelsIni(plan, hw, "/models");
    expect(validateModelsIni(ini)).toEqual([]);
    expect(ini.match(/^alias = main$/gm)).toHaveLength(1);
    const get = (id: string, key: string) => {
      const p = plan.presets.find((x) => x.id === id);
      return key === "file" ? p?.file : p?.settings.find(([k]) => k === key)?.[1];
    };
    return { ...plan, get, ids: plan.presets.map((p) => p.id) };
  };

  test("one 16 GB card gets the hand-tuned settings", () => {
    const p = fit([16376], 65536);
    expect(p.get("qwen4-35b-a3b", "file")).toContain("UD-IQ2_S");
    expect(p.get("qwen4-35b-a3b", "ctx-size")).toBe(32768);
    expect(p.get("qwen4-35b-a3b", "n-cpu-moe")).toBeUndefined();
    expect(p.get("qwen4-35b-hq", "n-cpu-moe")).toBe(16);
    expect(p.get("nemotron-cascade-3-30b", "n-cpu-moe")).toBe(8);
    expect(p.get("muse-glimmer-30b", "file")).toContain("Q3_K_M");
  });

  test("two cards get a more precise model fully on GPU, and no hybrid", () => {
    const p = fit([16376, 16376], 65536);
    expect(p.get("qwen4-35b-a3b", "file")).toContain("UD-Q5_K_M");
    expect(p.get("qwen4-35b-a3b", "ctx-size")).toBe(131072);
    expect(p.ids).not.toContain("qwen4-35b-hq");
    expect(p.modelsMax).toBe(1);
  });

  test("one model per card pins each to its own GPU and never plans more than fit", () => {
    const p = fit([16376, 24564], 65536, true);
    expect(p.modelsMax).toBe(2);
    expect(p.ids.map((id) => p.get(id, "device"))).toEqual(["CUDA0", "CUDA1"]);
  });

  test("small RAM drops presets that need it; a small card offloads; no GPU is an error", () => {
    expect(fit([16376], 12000).ids).toEqual(["qwen4-35b-a3b", "muse-glimmer-30b"]);
    expect(fit([8192], 32000).get("qwen4-35b-a3b", "n-cpu-moe")).toBeGreaterThan(16);
    expect(() => fit([8192], 8000)).toThrow("No preset fits");
    expect(() => fit([], 65536)).toThrow("No NVIDIA GPU");
  });
});

describe("models.ini validator", () => {
  test("catches all known llama.cpp router mode pitfalls", () => {
    const buggy = `
version = 1

[*]
models-max = 1
parallel = 4

[bad-preset]
default-model = true
load-mode = none
flash-attn = off
cache-type-v = q8_0
`;
    const issues = validateModelsIni(buggy);
    expect(issues.some((i) => i.message.includes("default-model") && i.level === "error")).toBe(true);
    expect(issues.some((i) => i.message.includes("models-max") && i.level === "error")).toBe(true);
    expect(issues.some((i) => i.message.includes("load-mode") && i.level === "error")).toBe(true);
    expect(issues.some((i) => i.message.includes("version = 1") && i.level === "warn")).toBe(true);
    expect(issues.some((i) => i.message.includes("parallel = 4") && i.level === "warn")).toBe(true);
    expect(issues.some((i) => i.message.includes("Quantized V-cache") && i.level === "error")).toBe(true);
  });
});

describe("omp JSONL session parser", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hearth-llm-sess-"));

  afterAll(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  test("parses v3 title slot, tree activeLeafId, tool calls, blob images, and truncated trailing line", () => {
    const blobsDir = path.join(tmp, "blobs");
    fs.mkdirSync(blobsDir, { recursive: true });
    const fakeHash = "a".repeat(64);
    fs.writeFileSync(path.join(blobsDir, fakeHash), Buffer.from("PNGDATA"));

    const sessFile = path.join(tmp, "2026-12-21_11111111-2222-3333-4444-555555555555.jsonl");
    const lines = [
      JSON.stringify({
        type: "title",
        v: 1,
        title: "GPU Health Audit",
        source: "user",
        updatedAt: "2026-12-21T10:00:00.000Z",
        pad: " ".repeat(80),
      }),
      JSON.stringify({
        type: "session",
        version: 3,
        id: "11111111-2222-3333-4444-555555555555",
        timestamp: "2026-12-21T09:59:00.000Z",
        cwd: "/tmp/proj",
      }),
      JSON.stringify({
        type: "message",
        id: "e1",
        parentId: null,
        timestamp: "2026-12-21T10:00:01.000Z",
        message: {
          role: "user",
          content: [
            { type: "text", text: "Check VRAM" },
            { type: "image", data: `blob:sha256:${fakeHash}`, mimeType: "image/png" },
          ],
          timestamp: 1797847201000,
        },
      }),
      // Alternate dead branch that should NOT appear when activeLeafId points to e3
      JSON.stringify({
        type: "message",
        id: "e_alt",
        parentId: "e1",
        timestamp: "2026-12-21T10:00:02.000Z",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Abandoned branch" }],
          timestamp: 1797847202000,
        },
      }),
      JSON.stringify({
        type: "message",
        id: "e2",
        parentId: "e1",
        timestamp: "2026-12-21T10:00:03.000Z",
        message: {
          role: "assistant",
          provider: "home-gpu",
          model: "qwen4-35b-a3b",
          content: [
            { type: "thinking", thinking: "Checking nvidia-smi" },
            { type: "toolCall", id: "tc1", name: "bash", arguments: { command: "nvidia-smi" } },
            { type: "text", text: "VRAM looks healthy." },
          ],
          timestamp: 1797847203000,
        },
      }),
      JSON.stringify({
        type: "message",
        id: "e3",
        parentId: "e2",
        timestamp: "2026-12-21T10:00:04.000Z",
        message: {
          role: "toolResult",
          toolCallId: "tc1",
          toolName: "bash",
          content: [{ type: "text", text: "14200 MiB / 16376 MiB" }],
          isError: false,
          timestamp: 1797847204000,
        },
      }),
      // Late background entry pointing activeLeafId back to e3
      JSON.stringify({
        type: "model_usage",
        id: "e4",
        parentId: "e_alt",
        activeLeafId: "e3",
        timestamp: "2026-12-21T10:00:05.000Z",
      }),
      '{"type":"message","partial_truncated_json',
    ];
    fs.writeFileSync(sessFile, lines.join("\n"), "utf-8");

    const parsed = parseOmpSessionFile(sessFile, blobsDir, true);
    expect(parsed).not.toBeNull();
    expect(parsed!.title).toBe("GPU Health Audit");
    expect(parsed!.model).toBe("home-gpu/qwen4-35b-a3b");
    expect(parsed!.messages.length).toBe(3);
    expect(parsed!.messages.some((m) => m.content.some((c) => c.text === "Abandoned branch"))).toBe(
      false
    );
    const imgBlock = parsed!.messages[0].content.find((c) => c.type === "image");
    expect(imgBlock?.data).toBe(Buffer.from("PNGDATA").toString("base64"));
  });

  test("listChats preserves older pinned chats beyond limit and never fabricates messageCount for >64 KiB files", () => {
    const subTmp = fs.mkdtempSync(path.join(os.tmpdir(), "hearth-llm-pin-"));
    const projDir = path.join(subTmp, "sessions", "-proj");
    fs.mkdirSync(projDir, { recursive: true });
    const db = new AppDatabase(path.join(subTmp, "test.db"));
    try {
      const oldPinId = "00000000-0000-0000-0000-000000000001";
      const oldFile = path.join(projDir, `2026-01-01_${oldPinId}.jsonl`);
      fs.writeFileSync(
        oldFile,
        JSON.stringify({ type: "session", version: 3, id: oldPinId, timestamp: "2026-01-01T00:00:00Z", cwd: subTmp }) +
          "\n" +
          JSON.stringify({
            type: "message",
            id: "u1",
            parentId: null,
            timestamp: "2026-01-01T00:00:01Z",
            message: { role: "user", content: "Old pinned session", timestamp: 1700000001000 },
          }) +
          "\n" +
          // Pad past 64 KiB so fast head/tail summary path is exercised
          JSON.stringify({
            type: "message",
            id: "a1",
            parentId: "u1",
            timestamp: "2026-01-01T00:00:02Z",
            message: { role: "assistant", content: "x".repeat(70_000), timestamp: 1700000002000 },
          }) +
          "\n",
        "utf-8"
      );
      const past = new Date("2026-01-01T00:00:00Z");
      fs.utimesSync(oldFile, past, past);

      // Write 3 newer sessions so limit=2 would normally exclude oldPinId
      for (let i = 2; i <= 4; i++) {
        const sid = `00000000-0000-0000-0000-00000000000${i}`;
        fs.writeFileSync(
          path.join(projDir, `2026-12-21_${sid}.jsonl`),
          JSON.stringify({ type: "session", version: 3, id: sid, timestamp: "2026-12-21T00:00:00Z", cwd: subTmp }) + "\n",
          "utf-8"
        );
      }

      db.upsertChatMeta(oldPinId, { pinned: true, customTitle: "Must Stay Visible" });
      const store = new SessionStore(
        () => path.join(subTmp, "sessions"),
        () => path.join(subTmp, "blobs"),
        db
      );
      const list = store.listChats(() => ({ active: false, streaming: false }), { limit: 2 });
      expect(list.length).toBe(2);
      expect(list[0].id).toBe(oldPinId);
      expect(list[0].title).toBe("Must Stay Visible");
      expect(list[0].messageCount).toBeUndefined();
    } finally {
      db.close();
      fs.rmSync(subTmp, { recursive: true, force: true });
    }
  });
});

describe("HTTP API, auth, chat history CRUD & mock llama-server", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hearth-llm-api-"));
  const sessionsDir = path.join(tmp, "sessions", "-proj");
  const dataDir = path.join(tmp, "data");
  const iniPath = path.join(tmp, "models.ini");
  const logPath = path.join(tmp, "llama-server.log");
  const ompModelsPath = path.join(tmp, "omp-models.yml");
  const modelFile = path.join(tmp, "fake-model.gguf");
  let mockLlama: ReturnType<typeof Bun.serve>;
  let app: ReturnType<typeof createAppServer>;
  let loadedModel: string | null = "qwen4-35b-a3b";
  let loadingModel: string | null = null;
  let loadingPollsRemaining = 0;
  let reloads = 0;
  let mainAlias: string | null = null;

  beforeAll(() => {
    fs.mkdirSync(sessionsDir, { recursive: true });
    fs.writeFileSync(modelFile, "", "utf-8");
    fs.writeFileSync(
      iniPath,
      [
        "[*]",
        "n-gpu-layers = 999",
        "[qwen4-35b-a3b]",
        "load-on-startup = true",
        `model = ${modelFile}`,
        "; download-repo = unsloth/Qwen4-35B-A3B-GGUF",
        "; download-include = *UD-IQ2_S*",
        "[muse-glimmer-30b]",
        `model = ${modelFile}`,
        "",
      ].join("\n"),
      "utf-8"
    );
    fs.writeFileSync(logPath, "line 1\nline 2\nsrv ready\n", "utf-8");

    // Seed one session file
    const sid = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    fs.writeFileSync(
      path.join(sessionsDir, `2026-12-21_${sid}.jsonl`),
      [
        JSON.stringify({ type: "session", version: 3, id: sid, timestamp: "2026-12-21T10:00:00Z", cwd: tmp }),
        JSON.stringify({
          type: "message",
          id: "m1",
          parentId: null,
          timestamp: "2026-12-21T10:00:01Z",
          message: { role: "user", content: "Hello home GPU", timestamp: 1797847201000 },
        }),
      ].join("\n") + "\n",
      "utf-8"
    );

    mockLlama = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const u = new URL(req.url);
        if (req.headers.get("authorization") !== "Bearer test-llama-key") {
          return new Response("Unauthorized", { status: 401 });
        }
        if (u.pathname === "/models") {
          // Like llama.cpp: a preset with a live instance needs a second reload before its alias applies.
          if (u.searchParams.has("reload") && ++reloads >= 2) {
            mainAlias = /\[([^\]]+)\]\r?\nalias = main/.exec(fs.readFileSync(iniPath, "utf-8"))?.[1] ?? null;
          }
          const aliasesOf = (id: string) => (mainAlias === id ? ["main"] : []);
          if (loadingModel) {
            loadingPollsRemaining--;
            if (loadingPollsRemaining <= 0) {
              loadedModel = loadingModel;
              loadingModel = null;
            }
          }
          const statusOf = (id: string) =>
            loadedModel === id
              ? "loaded"
              : loadingModel === id
                ? "loading"
                : "unloaded";
          return Response.json({
            data: [
              { id: "default", status: { value: "unloaded" } },
              { id: "qwen4-35b-a3b", aliases: aliasesOf("qwen4-35b-a3b"), status: { value: statusOf("qwen4-35b-a3b") } },
              { id: "muse-glimmer-30b", aliases: aliasesOf("muse-glimmer-30b"), status: { value: statusOf("muse-glimmer-30b") } },
            ],
          });
        }
        if (u.pathname === "/models/load" && req.method === "POST") {
          // Router Mode returns success immediately; the first /models poll reports
          // "loading", the next one reports "loaded" (deterministic, no real timer).
          const b = (await req.json()) as { model: string };
          loadedModel = null;
          loadingModel = b.model;
          loadingPollsRemaining = 2;
          return Response.json({ success: true });
        }
        if (u.pathname === "/models/unload" && req.method === "POST") {
          const b = (await req.json()) as { model: string };
          if (loadedModel === b.model) loadedModel = null;
          if (loadingModel === b.model) {
            loadingModel = null;
            loadingPollsRemaining = 0;
          }
          return Response.json({ success: true });
        }
        if (u.pathname === "/v1/chat/completions" && req.method === "POST") {
          const b = (await req.json()) as { model: string };
          if (b.model === "muse-glimmer-30b") {
            return Response.json({
              model: b.model,
              choices: [
                {
                  message: { content: "", reasoning_content: "Reasoning fallback works." },
                  finish_reason: "length",
                },
              ],
              usage: { completion_tokens: 512 },
              timings: { prompt_per_second: 900, predicted_per_second: 55.5 },
            });
          }
          return Response.json({
            model: b.model,
            choices: [{ message: { content: "Router mode works." } }],
            usage: { completion_tokens: 4 },
            timings: { prompt_per_second: 1800.5, predicted_per_second: 112.4 },
          });
        }
        return new Response("Not found", { status: 404 });
      },
    });

    app = createAppServer({
      PORT: "0",
      HOST: "127.0.0.1",
      DATA_DIR: dataDir,
      OMP_SESSIONS_DIR: path.join(tmp, "sessions"),
      OMP_CWD: tmp,
      MODELS_INI_PATH: iniPath,
      LLAMA_LOG_PATH: logPath,
      OMP_MODELS_PATH: ompModelsPath,
      LLAMA_SERVER_URL: `http://127.0.0.1:${mockLlama.port}`,
      LLAMA_API_KEY: "test-llama-key",
      WEB_AUTH_TOKEN: "secret-pass",
      AGENT_ENABLED: "1",
    });
  });

  afterAll(async () => {
    await app.shutdown();
    mockLlama.stop(true);
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const base = () => `http://127.0.0.1:${app.server.port}`;
  const authHeaders = { Authorization: "Bearer secret-pass", "Content-Type": "application/json" };

  test("rejects other web pages' origins and refuses to expose an unauthenticated server", async () => {
    const crossSite = await fetch(`${base()}/api/chats`, {
      headers: { ...authHeaders, Origin: "http://evil.example" },
    });
    expect(crossSite.status).toBe(403);
    const sameOrigin = await fetch(`${base()}/api/chats`, {
      headers: { ...authHeaders, Origin: base() },
    });
    expect(sameOrigin.status).toBe(200);
    expect(() => createAppServer({ PORT: "0", HOST: "0.0.0.0", WEB_AUTH_TOKEN: "" })).toThrow(
      "WEB_AUTH_TOKEN"
    );
  });

  test("without the agent, nothing that can run commands is reachable", async () => {
    const plain = createAppServer({
      PORT: "0", HOST: "127.0.0.1", DATA_DIR: path.join(tmp, "plain"), WEB_AUTH_TOKEN: "secret-pass",
      MODELS_INI_PATH: iniPath, LLAMA_SERVER_URL: `http://127.0.0.1:${mockLlama.port}`, LLAMA_API_KEY: "test-llama-key",
    });
    try {
      const get = (p: string) => fetch(`http://127.0.0.1:${plain.server.port}${p}`, { headers: authHeaders });
      for (const p of ["/ws", "/api/chats", "/api/omp/models", "/api/herdr/snapshot"]) {
        expect((await get(p)).status).toBe(404);
      }
      expect((await get("/api/inference/status")).status).toBe(200);
    } finally {
      await plain.shutdown();
    }
  });

  test("doctor names a missing default model and a wrong API key", async () => {
    const cfg = { MODELS_INI_PATH: iniPath, LLAMA_SERVER_URL: `http://127.0.0.1:${mockLlama.port}`, PORT: String(app.server.port), WEB_AUTH_TOKEN: "secret-pass" };
    const byName = async (key: string) =>
      Object.fromEntries((await runDoctor({ ...cfg, LLAMA_API_KEY: key })).map((c) => [c.name, c]));
    const good = await byName("test-llama-key");
    expect(good["API key"]!.status).toBe("ok");
    expect(good["Web app"]!.status).toBe("ok");
    expect(good["Default model"]!.detail).toContain("alias = main");
    expect((await byName("wrong"))["Model server"]!.status).toBe("fail");
  });

  test("enforces WEB_AUTH_TOKEN and supports cookie login", async () => {
    const unauth = await fetch(`${base()}/api/chats`);
    expect(unauth.status).toBe(401);

    const badLogin = await fetch(`${base()}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: "wrong" }),
    });
    expect(badLogin.status).toBe(401);

    const goodLogin = await fetch(`${base()}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: "secret-pass" }),
    });
    expect(goodLogin.status).toBe(200);
    const cookie = goodLogin.headers.get("set-cookie");
    expect(cookie).toContain("hearth_llm_token=secret-pass");
  });

  test("lists, renames, pins, forks, exports, and deletes chats", async () => {
    const list1 = await fetch(`${base()}/api/chats`, { headers: authHeaders }).then((r) =>
      r.json()
    );
    expect(list1.chats.length).toBe(1);
    const id = list1.chats[0].id;

    // Rename & pin
    await fetch(`${base()}/api/chats/${id}`, {
      method: "PATCH",
      headers: authHeaders,
      body: JSON.stringify({ title: "Pinned Test Chat", pinned: true }),
    });
    const list2 = await fetch(`${base()}/api/chats`, { headers: authHeaders }).then((r) =>
      r.json()
    );
    expect(list2.chats[0].title).toBe("Pinned Test Chat");
    expect(list2.chats[0].pinned).toBe(true);

    // Export Markdown
    const md = await fetch(`${base()}/api/chats/${id}/export?format=md`, {
      headers: authHeaders,
    }).then((r) => r.text());
    expect(md).toContain("# Pinned Test Chat");
    expect(md).toContain("Hello home GPU");

    // Fork
    const forkRes = await fetch(`${base()}/api/chats/${id}/fork`, {
      method: "POST",
      headers: authHeaders,
    }).then((r) => r.json());
    expect(forkRes.ok).toBe(true);
    expect(forkRes.sessionId).not.toBe(id);

    // Delete forked chat
    const delRes = await fetch(`${base()}/api/chats/${forkRes.sessionId}`, {
      method: "DELETE",
      headers: authHeaders,
    }).then((r) => r.json());
    expect(delRes.deleted).toBe(true);
  });

  test("controls llama-server router mode (filters phantom default, load/unload-all, benchmark, models.ini backup)", async () => {
    const st1 = await fetch(`${base()}/api/inference/status`, {
      headers: authHeaders,
    }).then((r) => r.json());
    expect(st1.llama.reachable).toBe(true);
    expect(st1.llama.models.map((m: { id: string }) => m.id)).toEqual([
      "qwen4-35b-a3b",
      "muse-glimmer-30b",
    ]);
    expect(st1.llama.loadedModel).toBe("qwen4-35b-a3b");
    const qwenInfo = st1.llama.models.find((m: { id: string }) => m.id === "qwen4-35b-a3b");
    expect(qwenInfo.available).toBe(true);
    expect(qwenInfo.path).toBe(modelFile);
    expect(qwenInfo.download).toEqual({
      repo: "unsloth/Qwen4-35B-A3B-GGUF",
      include: "*UD-IQ2_S*",
    });

    // Already-downloaded preset short-circuits without spawning hf
    const already = await fetch(`${base()}/api/inference/download`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ model: "qwen4-35b-a3b" }),
    }).then((r) => r.json());
    expect(already.status).toBe("already-downloaded");

    // Load different model — waits for async router load to finish
    const loadRes = await fetch(`${base()}/api/inference/load`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ model: "muse-glimmer-30b" }),
    });
    expect(loadRes.status).toBe(200);
    const st2 = await fetch(`${base()}/api/inference/status`, {
      headers: authHeaders,
    }).then((r) => r.json());
    expect(st2.llama.loadedModel).toBe("muse-glimmer-30b");

    // Zero-arg unload all
    const unl = await fetch(`${base()}/api/inference/unload`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({}),
    }).then((r) => r.json());
    expect(unl.unloaded).toEqual(["muse-glimmer-30b"]);

    // Benchmark
    const bench = await fetch(`${base()}/api/inference/benchmark`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ model: "qwen4-35b-a3b" }),
    }).then((r) => r.json());
    expect(bench.result.genTokPerSec).toBe(112.4);

    // Quick test on an unloaded model auto-loads it and falls back to reasoning_content
    const benchReason = await fetch(`${base()}/api/inference/benchmark`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ model: "muse-glimmer-30b" }),
    }).then((r) => r.json());
    expect(benchReason.result.content).toBe("Reasoning fallback works.");
    expect(benchReason.result.genTokPerSec).toBe(55.5);

    // Missing GGUF file: reported in status, load/benchmark reject without unloading the active model
    fs.writeFileSync(
      iniPath,
      [
        "[*]",
        "n-gpu-layers = 999",
        "[qwen4-35b-a3b]",
        `model = ${path.join(tmp, "missing.gguf")}`,
        "[muse-glimmer-30b]",
        `model = ${modelFile}`,
        "",
      ].join("\n"),
      "utf-8"
    );
    const stMissing = await fetch(`${base()}/api/inference/status`, {
      headers: authHeaders,
    }).then((r) => r.json());
    const missingInfo = stMissing.llama.models.find(
      (m: { id: string }) => m.id === "qwen4-35b-a3b"
    );
    expect(missingInfo.available).toBe(false);
    expect(stMissing.llama.loadedModel).toBe("muse-glimmer-30b");

    const badLoad = await fetch(`${base()}/api/inference/load`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ model: "qwen4-35b-a3b" }),
    });
    expect(badLoad.status).toBe(400);
    expect((await badLoad.json()).error).toContain("not downloaded");

    const badBench = await fetch(`${base()}/api/inference/benchmark`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ model: "qwen4-35b-a3b" }),
    });
    expect(badBench.status).toBe(400);
    expect((await badBench.json()).error).toContain("not downloaded");

    const badDownload = await fetch(`${base()}/api/inference/download`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ model: "qwen4-35b-a3b" }),
    });
    expect(badDownload.status).toBe(400);
    expect((await badDownload.json()).error).toContain("No download source");

    // The active model was not unloaded by the rejected requests
    const stStill = await fetch(`${base()}/api/inference/status`, {
      headers: authHeaders,
    }).then((r) => r.json());
    expect(stStill.llama.loadedModel).toBe("muse-glimmer-30b");

    // Remove a downloaded model: all its shards and hf cache go, unrelated files stay
    const shardDir = path.join(tmp, "shards");
    const shard1 = path.join(shardDir, "m-00001-of-00002.gguf");
    const shard2 = path.join(shardDir, "m-00002-of-00002.gguf");
    const neighbor = path.join(shardDir, "mmproj.gguf");
    fs.mkdirSync(path.join(shardDir, ".cache"), { recursive: true });
    for (const f of [shard1, shard2, neighbor, path.join(shardDir, ".cache", "part.incomplete")]) {
      fs.writeFileSync(f, "1234");
    }
    fs.writeFileSync(
      iniPath,
      `[qwen4-35b-a3b]\nmodel = ${shard1}\n[muse-glimmer-30b]\nmodel = ${modelFile}\n`,
      "utf-8"
    );
    const remove = (model: string) =>
      fetch(`${base()}/api/inference/delete`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ model }),
      });

    // muse is in VRAM: refused, file kept
    expect((await remove("muse-glimmer-30b")).status).toBe(409);
    expect(fs.existsSync(modelFile)).toBe(true);

    const removed = await remove("qwen4-35b-a3b");
    expect(removed.status).toBe(200);
    expect((await removed.json()).freedBytes).toBe(12);
    expect([shard1, shard2, neighbor].map((f) => fs.existsSync(f))).toEqual([false, false, true]);
    expect(fs.existsSync(path.join(shardDir, ".cache"))).toBe(false);
    expect((await remove("qwen4-35b-a3b")).status).toBe(400);

    // Make default: moves the alias in models.ini and copies context limits to omp's "main" entry
    const other = path.join(tmp, "other.gguf");
    fs.writeFileSync(other, "1234");
    fs.writeFileSync(
      iniPath,
      `[qwen4-35b-a3b]\r\nalias = main\r\nload-on-startup = true\r\nmodel = ${neighbor}\r\n[muse-glimmer-30b]\r\nmodel = ${other}\r\n`,
      "utf-8"
    );
    fs.writeFileSync(
      ompModelsPath,
      [
        "      - id: main",
        "        contextWindow: 16384",
        "        maxTokens: 4096",
        "      - id: muse-glimmer-30b",
        "        contextWindow: 131072",
        "        maxTokens: 16384",
        "",
      ].join("\n"),
      "utf-8"
    );
    // The default cannot be removed while another downloaded model could take over
    expect((await remove("qwen4-35b-a3b")).status).toBe(409);

    const made = await fetch(`${base()}/api/inference/default`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ model: "muse-glimmer-30b" }),
    }).then((r) => r.json());
    expect(made.ompUpdated).toBe(true);
    expect(mainAlias).toBe("muse-glimmer-30b");
    expect(fs.readFileSync(iniPath, "utf-8")).toBe(
      `[qwen4-35b-a3b]\r\nmodel = ${neighbor}\r\n[muse-glimmer-30b]\r\nalias = main\r\nload-on-startup = true\r\nmodel = ${other}\r\n`
    );
    expect(fs.readFileSync(ompModelsPath, "utf-8")).toStartWith(
      "      - id: main\n        contextWindow: 131072\n        maxTokens: 16384\n"
    );

    // Two presets on one file: refuse rather than break the other preset
    fs.writeFileSync(
      iniPath,
      `[a]\nmodel = ${neighbor}\n[b]\nmodel = ${neighbor}\n`,
      "utf-8"
    );
    expect((await remove("a")).status).toBe(409);
    expect(fs.existsSync(neighbor)).toBe(true);

    // Save models.ini creates backup & validates
    const save = await fetch(`${base()}/api/inference/models-ini`, {
      method: "PUT",
      headers: authHeaders,
      body: JSON.stringify({ content: "[*]\nn-gpu-layers = 999\n[qwen]\ndefault-model = true\n" }),
    }).then((r) => r.json());
    expect(save.ok).toBe(true);
    expect(fs.existsSync(save.backupPath)).toBe(true);
    expect(save.issues.length).toBeGreaterThan(0);
  });
});

describe("live omp --mode rpc-ui v2 handshake", () => {
  test.skipIf(!Bun.which("omp"))("starts real omp child process, negotiates v2, queries state & models, and exits cleanly", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hearth-llm-rpc-"));
    const cfg = loadConfig({ OMP_CWD: tmp });
    const rpc = new OmpRpcSession(() => cfg, { cwd: tmp, title: "RPC Smoke" });
    try {
      await rpc.ensureStarted();
      expect(rpc.isAlive()).toBe(true);
      const models = await rpc.getAvailableModels();
      expect(Array.isArray(models)).toBe(true);
      expect(models.length).toBeGreaterThan(0);
    } finally {
      await rpc.stop();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);
});
