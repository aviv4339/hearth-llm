/**
 * Chooses model files and settings for the GPUs and RAM of this machine, and renders
 * models.ini. Pure: hardware goes in, text comes out. `fit-cli.ts` does the I/O.
 *
 * Sizes are decimal GB, as Hugging Face lists them.
 */

export interface Hardware {
  /** Total memory of each card in MiB, as nvidia-smi reports it. */
  gpusMiB: number[];
  ramMiB: number;
}

interface Tier {
  quant: string;
  /** Weights that must sit in GPU memory (or, for MoE experts, in RAM). */
  gb: number;
  /** Everything the download puts on disk. */
  diskGB: number;
}

export interface Preset {
  id: string;
  note: string;
  repo: string;
  include: string;
  dir: string;
  file: string;
  diskGB: number;
  settings: Array<[key: string, value: string | number]>;
}

export interface Plan {
  presets: Preset[];
  modelsMax: number;
}

const MIB_TO_GB = 1.048576 / 1000;
/** Kept free on every card: CUDA context, compute buffers, a little desktop use. */
const RESERVE_MIB = 1536;
/** Layers are placed whole, so a split model leaves a gap on each card. */
const SPLIT_LOSS_MIB = 512;
/** RAM that stays with the OS when MoE experts are offloaded. */
const OS_RAM_GB = 10;

const QWEN_REPO = "unsloth/Qwen4-35B-A3B-GGUF";
// The first shard holds the weights; the second is an n-gram table streamed from disk.
const QWEN: Tier[] = [
  { quant: "UD-IQ2_S", gb: 14.02, diskGB: 25.5 },
  { quant: "UD-Q2_K_XL", gb: 16.16, diskGB: 27.7 },
  { quant: "UD-IQ3_S", gb: 18.29, diskGB: 29.8 },
  { quant: "UD-IQ4_XS", gb: 20.52, diskGB: 32.0 },
  { quant: "UD-Q4_K_M", gb: 23.66, diskGB: 35.2 },
  { quant: "UD-Q5_K_M", gb: 27.02, diskGB: 42.4 },
  { quant: "UD-Q6_K", gb: 29.19, diskGB: 51.0 },
  { quant: "Q8_0", gb: 38.23, diskGB: 60.0 },
];
const QWEN_HYBRID = QWEN[3]!;
const QWEN_LAYERS = 40;
const qwenKvGB = (ctx: number) => (ctx / 32768) * 0.5;

const NEMOTRON_REPO = "0xref/Nemotron-Labs-Cascade-3-30B-A3B-FiskQ-GGUF";
const NEMOTRON: Tier[] = [
  { quant: "FiskQ-IQ4_NL", gb: 18.53, diskGB: 18.5 },
  { quant: "FiskQ-Q5_0", gb: 21.82, diskGB: 21.8 },
  { quant: "FiskQ-Q5_0_XL", gb: 24.41, diskGB: 24.4 },
];
const NEMOTRON_MOE_LAYERS = 23;
const NEMOTRON_CTX = 131072;
const NEMOTRON_KV_GB = 0.8;

const MUSE_REPO = "bartowski/Muse-Glimmer-1.5-30B-GGUF";
const MUSE: Tier[] = [
  { quant: "Q3_K_M", gb: 13.96, diskGB: 14.0 },
  { quant: "Q4_K_M", gb: 17.31, diskGB: 17.3 },
  { quant: "Q5_K_M", gb: 20.11, diskGB: 20.1 },
  { quant: "Q6_K", gb: 23.41, diskGB: 23.4 },
  { quant: "Q8_0", gb: 29.61, diskGB: 29.6 },
];
// Context memory of the dense model is an estimate, not a measurement.
const MUSE_KV_16K_Q4_GB = 1.2;
const MUSE_KV_32K_Q8_GB = 4.7;

/**
 * Share of a MoE model's weights that one offloaded layer moves to RAM. Set so that a
 * 16 GB card gets the values that were tuned by hand (Qwen 16 layers, Nemotron 8).
 */
const QWEN_LAYER_SHARE = 0.0213;
const NEMOTRON_LAYER_SHARE = 0.0255;

const best = (tiers: Tier[], budgetGB: number, extraGB: number): Tier | undefined =>
  tiers.findLast((t) => t.gb + extraGB <= budgetGB);

/** Layers to offload, or undefined when the model has too few or the RAM is too small. */
function offloadLayers(
  tier: Tier,
  extraGB: number,
  budgetGB: number,
  share: number,
  maxLayers: number,
  ramGB: number
): number | undefined {
  const missing = tier.gb + extraGB - budgetGB;
  const layers = Math.max(0, Math.ceil(missing / (tier.gb * share)));
  if (layers > maxLayers || layers * tier.gb * share + OS_RAM_GB > ramGB) return undefined;
  return layers;
}

const slug = (quant: string) => quant.replace(/^(UD|FiskQ)-/, "").replace(/[^A-Za-z0-9]/g, "").toLowerCase();

function qwen(id: string, tier: Tier, note: string, ctx: number, offload: number): Preset {
  return {
    id,
    note,
    repo: QWEN_REPO,
    include: `${tier.quant}/*`,
    dir: `qwen4-${slug(tier.quant)}`,
    file: `Qwen4-35B-A3B-${tier.quant}-00001-of-00002.gguf`,
    diskGB: tier.diskGB,
    settings: [
      ["ctx-size", ctx],
      ["cache-type-k", "q8_0"],
      ["cache-type-v", "q8_0"],
      ...(offload > 0 ? ([["n-cpu-moe", offload]] as Preset["settings"]) : []),
      ["temp", "1.0"],
      ["top-p", "0.95"],
      ["top-k", 20],
    ],
  };
}

function qwenFast(budgetGB: number, ramGB: number): Preset | undefined {
  // Long context is worth more than one more step of precision once there is room for both.
  const wantedCtx = budgetGB > 20 ? 65536 : 32768;
  const tier = best(QWEN, budgetGB, qwenKvGB(wantedCtx));
  if (!tier) {
    const smallest = QWEN[0]!;
    const layers = offloadLayers(smallest, qwenKvGB(32768), budgetGB, QWEN_LAYER_SHARE, QWEN_LAYERS, ramGB);
    if (layers === undefined) return undefined;
    return qwen("qwen4-35b-a3b", smallest, "General use. Part of the model runs from RAM on this GPU.", 32768, layers);
  }
  // On a single small card 64K would fit on paper, but a desktop on the same GPU would push it into RAM.
  const ctx = wantedCtx === 65536 && tier.gb + qwenKvGB(131072) <= budgetGB ? 131072 : wantedCtx;
  return qwen("qwen4-35b-a3b", tier, "General use. Runs entirely on the GPU.", ctx, 0);
}

/** A more precise, slower Qwen for machines whose GPUs only hold a small one. */
function qwenHybrid(budgetGB: number, ramGB: number): Preset | undefined {
  const draftGB = 1.0;
  if (best(QWEN, budgetGB, qwenKvGB(65536))?.gb! >= QWEN_HYBRID.gb) return undefined;
  const layers = offloadLayers(
    QWEN_HYBRID, qwenKvGB(65536) + draftGB, budgetGB, QWEN_LAYER_SHARE, QWEN_LAYERS, ramGB
  );
  if (layers === undefined) return undefined;
  const p = qwen("qwen4-35b-hq", QWEN_HYBRID, "Higher accuracy, slower: some experts run from RAM.", 65536, layers);
  p.settings.push(["spec-type", "draft-mtp"], ["spec-draft-n-max", 1]);
  return p;
}

function nemotron(budgetGB: number, ramGB: number): Preset | undefined {
  const full = best(NEMOTRON, budgetGB, NEMOTRON_KV_GB);
  const tier = full ?? NEMOTRON[0]!;
  const layers = full
    ? 0
    : offloadLayers(tier, NEMOTRON_KV_GB, budgetGB, NEMOTRON_LAYER_SHARE, NEMOTRON_MOE_LAYERS, ramGB);
  if (layers === undefined) return undefined;
  const file = `Nemotron-Labs-Cascade-3-30B-A3B-${tier.quant}.gguf`;
  return {
    id: "nemotron-cascade-3-30b",
    note: "Very long context (128K).",
    repo: NEMOTRON_REPO,
    include: file,
    dir: full && tier !== NEMOTRON[0] ? `nemotron-cascade-3-${slug(tier.quant)}` : "nemotron-cascade-3",
    file,
    diskGB: tier.diskGB,
    settings: [
      ["ctx-size", NEMOTRON_CTX],
      ...(layers > 0 ? ([["n-cpu-moe", layers]] as Preset["settings"]) : []),
      ["temp", "1.0"],
      ["top-p", "0.95"],
      ["top-k", 0],
      ["min-p", "0.0"],
    ],
  };
}

function muse(budgetGB: number): Preset | undefined {
  const tier = best(MUSE, budgetGB, MUSE_KV_16K_Q4_GB);
  if (!tier) return undefined;
  const roomy = tier.gb + MUSE_KV_32K_Q8_GB <= budgetGB;
  const kv = roomy ? "q8_0" : "q4_0";
  const file = `Muse-Glimmer-1.5-30B-${tier.quant}.gguf`;
  return {
    id: "muse-glimmer-30b",
    note: "Dense model for coding and careful reasoning. Slower.",
    repo: MUSE_REPO,
    include: file,
    dir: `muse-glimmer-${slug(tier.quant)}`,
    file,
    diskGB: tier.diskGB,
    settings: [
      ["ctx-size", roomy ? 32768 : 16384],
      ["cache-type-k", kv],
      ["cache-type-v", kv],
      ["chat-template-kwargs", '{"reasoning_strength":"medium"}'],
      ["temp", "0.4"],
      ["top-p", "0.9"],
      ["min-p", "0.05"],
    ],
  };
}

/**
 * Default: one model at a time, spread over all cards.
 * `onePerCard`: several smaller models loaded together, each on its own card.
 */
export function planModels(hw: Hardware, opts: { onePerCard?: boolean } = {}): Plan {
  if (hw.gpusMiB.length === 0) throw new Error("No NVIDIA GPU found.");
  const ramGB = hw.ramMiB * MIB_TO_GB;
  const present = (list: Array<Preset | undefined>) => list.filter((p) => p !== undefined);

  let presets: Preset[];
  let modelsMax = 1;
  if (opts.onePerCard && hw.gpusMiB.length > 1) {
    // Sized for the smallest card, because CUDA may number the cards differently from nvidia-smi.
    const budget = (Math.min(...hw.gpusMiB) - RESERVE_MIB) * MIB_TO_GB;
    // Never more presets than cards: the router evicts by age, not by card.
    presets = present([qwenFast(budget, ramGB), muse(budget), nemotron(budget, ramGB)]).slice(0, hw.gpusMiB.length);
    presets.forEach((p, i) => p.settings.unshift(["device", `CUDA${i}`]));
    modelsMax = presets.length;
  } else {
    const reserve = RESERVE_MIB + (hw.gpusMiB.length > 1 ? SPLIT_LOSS_MIB : 0);
    const budget = hw.gpusMiB.reduce((sum, mib) => sum + Math.max(0, mib - reserve), 0) * MIB_TO_GB;
    presets = present([qwenFast(budget, ramGB), qwenHybrid(budget, ramGB), nemotron(budget, ramGB), muse(budget)]);
  }
  if (presets.length === 0) {
    throw new Error("No preset fits this GPU memory and RAM. Add your own section to models.ini.");
  }
  return { presets, modelsMax };
}

export function modelPath(modelsDir: string, p: Preset): string {
  const sep = modelsDir.includes("\\") ? "\\" : "/";
  return [modelsDir.replace(/[\\/]+$/, ""), p.dir, p.file].join(sep);
}

export function renderModelsIni(plan: Plan, hw: Hardware, modelsDir: string): string {
  const out = [
    `; Generated for ${hw.gpusMiB.length} GPU(s): ${hw.gpusMiB.join(" + ")} MiB, RAM ${hw.ramMiB} MiB.`,
    "; Safe to edit. Comments starting with download- tell the web app where a model comes from.",
    "; The preset with `alias = main` is the default; the web app's \"Make default\" moves it.",
    "",
    "[*]",
    "n-gpu-layers = 999",
    "flash-attn = on",
    "parallel = 1",
    "jinja = true",
    "stop-timeout = 10",
  ];
  plan.presets.forEach((p, i) => {
    out.push("", `[${p.id}]`);
    if (i === 0) out.push("alias = main", "load-on-startup = true");
    out.push(
      `; ${p.note} Download: about ${Math.round(p.diskGB)} GB.`,
      `; download-repo = ${p.repo}`,
      `; download-include = ${p.include}`,
      `model = ${modelPath(modelsDir, p)}`,
      ...p.settings.map(([k, v]) => `${k} = ${v}`)
    );
  });
  return out.join("\n") + "\n";
}

const contextOf = (p: Preset) => Number(p.settings.find(([k]) => k === "ctx-size")![1]);

/** The `home-gpu` provider for omp, with the context sizes that were really configured. */
export function renderOmpModels(plan: Plan, baseUrl: string): string {
  const entry = (id: string, name: string, ctx: number) => [
    `      - id: ${id}`,
    `        name: "${name} (Home GPU)"`,
    "        input: [text]",
    `        contextWindow: ${ctx}`,
    `        maxTokens: ${ctx > 32768 ? 16384 : 8192}`,
    "        reasoning: true",
    "        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }",
  ];
  return [
    "providers:",
    "  home-gpu:",
    `    baseUrl: ${baseUrl}`,
    "    api: openai-completions",
    "    apiKey: HOME_GPU_API_KEY",
    "    compat:",
    "      supportsDeveloperRole: false",
    "      reasoningContentField: reasoning_content",
    "    models:",
    "      # Whatever preset holds `alias = main`; the web app keeps these limits matched to it.",
    ...entry("main", "Home default", contextOf(plan.presets[0]!)),
    ...plan.presets.flatMap((p) => entry(p.id, p.id, contextOf(p))),
    "",
  ].join("\n");
}
