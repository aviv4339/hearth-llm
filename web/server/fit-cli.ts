/**
 * Detects the hardware, writes models.ini for it, and prints the plan.
 *
 *   bun server/fit-cli.ts --models-dir <dir> --out <models.ini> [--plan <json>] [--omp <yml>]
 *                         [--port 8080] [--one-per-card] [--force] [--gpus 16376,16376] [--ram 65536]
 *
 * An existing models.ini is kept unless --force is given (then it is backed up first).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { modelPath, planModels, renderModelsIni, renderOmpModels, type Hardware } from "./fit";

const { values: args } = parseArgs({
  options: {
    "models-dir": { type: "string" },
    out: { type: "string" },
    plan: { type: "string" },
    omp: { type: "string" },
    port: { type: "string", default: "8080" },
    gpus: { type: "string" },
    ram: { type: "string" },
    "one-per-card": { type: "boolean", default: false },
    force: { type: "boolean", default: false },
  },
});

function detectGpus(): number[] {
  const proc = Bun.spawnSync(["nvidia-smi", "--query-gpu=memory.total", "--format=csv,noheader,nounits"]);
  return proc.stdout.toString().trim().split(/\r?\n/).map(Number).filter((n) => n > 0);
}

function main(): void {
  const modelsDir = args["models-dir"];
  if (!modelsDir || !args.out) throw new Error("--models-dir and --out are required");
  const hw: Hardware = {
    gpusMiB: args.gpus ? args.gpus.split(",").map(Number) : detectGpus(),
    ramMiB: args.ram ? Number(args.ram) : Math.round(os.totalmem() / 1024 ** 2),
  };
  if (hw.gpusMiB.some((n) => !(n > 0)) || !(hw.ramMiB > 0)) throw new Error("--gpus and --ram take MiB numbers");
  const plan = planModels(hw, { onePerCard: args["one-per-card"] });

  const write = (file: string, text: string) => {
    fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
    fs.writeFileSync(file, text);
  };
  const kept = fs.existsSync(args.out) && !args.force;
  if (!kept) {
    if (fs.existsSync(args.out)) fs.copyFileSync(args.out, `${args.out}.bak-${Date.now()}`);
    write(args.out, renderModelsIni(plan, hw, modelsDir));
  }
  // A kept models.ini may be hand-edited or from another mode, so the files beside it stay too.
  if (args.plan && !(kept && fs.existsSync(args.plan))) {
    const main = plan.presets[0]!;
    write(
      args.plan,
      JSON.stringify(
        {
          modelsMax: kept ? 1 : plan.modelsMax,
          main: { id: main.id, repo: main.repo, include: main.include, path: modelPath(modelsDir, main), diskGB: main.diskGB },
        },
        null,
        2
      )
    );
  }
  if (args.omp && !(kept && fs.existsSync(args.omp))) write(args.omp, renderOmpModels(plan, `http://127.0.0.1:${args.port}/v1`));

  console.log(`GPUs: ${hw.gpusMiB.join(" + ")} MiB, RAM: ${hw.ramMiB} MiB, models loaded at once: ${plan.modelsMax}`);
  for (const p of plan.presets) console.log(`  ${p.id}: ${p.file} (${Math.round(p.diskGB)} GB). ${p.note}`);
  console.log(kept ? `Kept your existing ${args.out} (--force replaces it).` : `Wrote ${args.out}`);
}

try {
  main();
} catch (err) {
  console.error(`ERROR: ${err instanceof Error ? err.message : err}`);
  process.exit(1);
}
