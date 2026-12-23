/**
 * `bun run doctor`: checks the whole chain and says what to fix. Exit code 1 if anything failed.
 * Reads the same settings as the web app.
 */
import { loadConfig } from "./config";
import { LlamaClient } from "./llama-client";

export interface Check {
  name: string;
  status: "ok" | "warn" | "fail";
  detail: string;
}

/** `waitMs`: how long a server that is still starting or loading its model may take. */
export async function runDoctor(overrides: Record<string, string> = {}, waitMs = 0): Promise<Check[]> {
  const cfg = loadConfig(overrides);
  const llama = new LlamaClient(() => cfg);
  const checks: Check[] = [];
  const add = (name: string, status: Check["status"], detail: string) => checks.push({ name, status, detail });

  const gpu = await llama.getGpuTelemetry();
  if (!gpu.available) add("GPU", "fail", `${gpu.error}. Install or repair the NVIDIA driver.`);
  for (const [i, g] of gpu.gpus.entries()) {
    add(`GPU ${i}`, "ok", `${g.name}, ${g.memoryTotalMiB} MiB, driver ${g.driverVersion}`);
  }

  const ini = llama.readModelsIni();
  const errors = ini.issues.filter((i) => i.level === "error");
  if (!ini.exists) add("models.ini", "fail", `${ini.path} does not exist. Run setup again.`);
  else if (errors.length) add("models.ini", "fail", errors.map((e) => `line ${e.line}: ${e.message}`).join(" "));
  else add("models.ini", "ok", ini.path);

  const deadline = Date.now() + waitMs;
  let status = await llama.getStatus();
  while (Date.now() < deadline && (!status.reachable || status.models.some((m) => m.status === "loading"))) {
    await Bun.sleep(1000);
    status = await llama.getStatus();
  }
  if (!status.reachable) {
    add("Model server", "fail", `${status.url}: ${status.error}. Look at ${cfg.llamaLogPath}.`);
  } else {
    add("Model server", "ok", status.url);
    const open = await fetch(`${cfg.llamaServerUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    if (open.status === 401 || open.status === 403) add("API key", "ok", "requests without the key are refused");
    else add("API key", "fail", "the API answers without a key. Set one before exposing the port.");

    const main = status.models.find((m) => m.isDefault);
    if (!main) {
      add("Default model", "fail", "no preset has `alias = main`. Press Make default in the web app.");
    } else if (main.available === false) {
      add("Default model", "fail", `${main.id} is not downloaded. Press Download in the web app.`);
    } else {
      try {
        const r = await llama.quickBenchmark(main.id);
        // Below this, weights have usually spilled into system memory.
        const slow = r.genTokPerSec !== undefined && r.genTokPerSec < 15;
        add("Default model", slow ? "warn" : "ok",
          `${main.id}: ${r.genTokPerSec ?? "?"} tokens/s` + (slow ? ". Slow: lower ctx-size or raise n-cpu-moe in models.ini." : ""));
        add("Tool calling", ...(await checkToolCall(cfg.llamaServerUrl, cfg.llamaApiKey, main.id)));
      } catch (err) {
        add("Default model", "fail", err instanceof Error ? err.message : String(err));
      }
    }
  }

  const askWeb = () =>
    fetch(`http://127.0.0.1:${cfg.port}/api/inference/status`, { signal: AbortSignal.timeout(10_000) }).catch(() => null);
  let res = await askWeb();
  while (!res && Date.now() < deadline) {
    await Bun.sleep(1000);
    res = await askWeb();
  }
  if (!res) add("Web app", "fail", `nothing answers on port ${cfg.port}. Start the web app.`);
  else if (res.status === 401) add("Web app", "ok", `port ${cfg.port}, passphrase required`);
  else if (cfg.webAuthToken) add("Web app", "fail", `port ${cfg.port} answered ${res.status} without the passphrase`);
  else add("Web app", "warn", `port ${cfg.port}, no passphrase (local use only)`);
  return checks;
}

/** Agents depend on this; a model can chat well and still fail it. */
async function checkToolCall(url: string, key: string, model: string): Promise<[Check["status"], string]> {
  const res = await fetch(`${url}/v1/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
    body: JSON.stringify({
      model,
      max_tokens: 1024,
      messages: [{ role: "user", content: "What is the weather in Paris? Use the tool." }],
      tools: [{
        type: "function",
        function: {
          name: "get_weather",
          description: "Current weather for a city",
          parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
        },
      }],
    }),
    signal: AbortSignal.timeout(120_000),
  });
  if (!res.ok) return ["fail", `HTTP ${res.status}`];
  const body = (await res.json()) as {
    choices?: Array<{ message?: { tool_calls?: Array<{ function?: { name?: string; arguments?: string } }> } }>;
  };
  const call = body.choices?.[0]?.message?.tool_calls?.[0]?.function;
  try {
    if (call?.name === "get_weather" && /paris/i.test(JSON.parse(call.arguments ?? "").city)) {
      return ["ok", "the model called a tool with correct arguments"];
    }
  } catch {
    // Arguments were not JSON.
  }
  return ["warn", "the model did not make a correct tool call. Chat works, agents may not."];
}

if (import.meta.main) {
  const checks = await runDoctor({}, 300_000);
  for (const c of checks) console.log(`${c.status.toUpperCase().padEnd(4)}  ${c.name}: ${c.detail}`);
  const failed = checks.filter((c) => c.status === "fail").length;
  const warned = checks.filter((c) => c.status === "warn").length;
  if (failed) console.log(`\n${failed} problem(s) to fix.`);
  else console.log(warned ? `\nRunning, with ${warned} warning(s).` : "\nEverything works.");
  process.exit(failed ? 1 : 0);
}
