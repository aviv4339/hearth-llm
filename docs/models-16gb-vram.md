# Model Notes (December 2026)

Setup picks the version of each model that fits your GPUs (`web/server/fit.ts`). This page describes the versions it picks for one 16 GB card, and tuning notes that apply to all.

Hardware baseline:
- **Reference GPU:** one 16 GB card (RTX 4070 Ti SUPER: 16,376 MiB, Ada Lovelace `sm_89`; an RTX 4080 has the same memory size)
- **Recommended System RAM:** ≥ 32 GB DDR4/DDR5 (64 GB ideal for hybrid MoE offload & OS file cache)
- **Storage:** PCIe Gen4 NVMe SSD (model swap time: ~2–4s vs ~25s on SATA)
- **Minimum `llama.cpp` build:** **`b12969+`** (required for `qwen4` pre-tokenizer; `b13361+` recommended for `--lazy-mode auto` n-gram streaming and latest Ada CUDA fixes)

## Presets on one 16 GB card

| Preset ID | Category | Recommended GGUF | GPU Weights | Context & KV Cache | Total VRAM | Est. Speed | Best Role |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `qwen4-35b-a3b` | Standard (MoE) | `unsloth/Qwen4-35B-A3B-GGUF:UD-IQ2_S` | 14.0 GB (+11.5 GB disk n-gram) | 32,768–65,536 (`q8_0` KV = 0.5–1.0 GB) | ~15.0–15.7 GB | **95–125 tok/s** | Fast daily `omp` driver, tool calling |
| `qwen4-35b-hq` | Standard (MoE Hybrid) | `unsloth/Qwen4-35B-A3B-GGUF:UD-IQ4_XS` | 20.5 GB split (`n-cpu-moe` / `moe-cache-mib`) | 65,536 (`q8_0` KV) | ~14.5 GB (+ ~8 GB RAM) | **60–80 tok/s** | Highest-accuracy Qwen4 coding on 16 GB + 32 GB RAM |
| `nemotron-cascade-3-30b` | Standard (Mamba-2 + MoE Hybrid) | `0xref/Nemotron-Labs-Cascade-3-30B-A3B-FiskQ-GGUF` (`FiskQ-IQ4_NL`, 18.53 GB) or `FiskQ-MXFP4` | 18.5 GB split (`n-cpu-moe = 8`, ≥32 GB RAM) | 131,072 (FP16 KV = **0.75 GiB** + 48 MiB Mamba state) | ~13–14.5 GB (+ ~7–8 GB RAM) | *Run `llama-bench` sweep on host* | Agentic coding, Terminal Bench, huge 128K context |
| `muse-glimmer-30b` | Standard (Dense) | `Muse-Glimmer-1.5-30B` `Q3_K_M` (community quant; Meta's official `Q4_K_M` is ~17 GB) | ~14.2–14.5 GB | 16,384 (`q4_0` or `q8_0` KV) | ~15.1–15.5 GB | **~35–40 tok/s** | Deep code refactoring & messy reasoning |

Measured on the reference GPU: `qwen4-35b-a3b` at 32K uses 15,277 MiB and runs at about 100–105 tok/s. The other rows are estimates.

The preset holding `alias = main` + `load-on-startup = true` is the default that `omp` uses (`home-gpu/main`); move it with the web app's **Make default**.

## Model-Specific Engineering Notes

### 1. Qwen4-35B-A3B (`qwen4`)
- **Hybrid architecture:** 40 layers = 30 Gated DeltaNet (linear attention, fixed state) + 10 Qwen Sparse Attention. Context memory is tiny: **0.5 GB for 32K at `q8_0`**, **1.0 GB for 65K at `q8_0`** (0.8 GB / 1.7 GB at FP16). Never cripple Qwen4 with `q4_0` KV cache!
- **20B N-Gram table:** Stored as a second GGUF shard (~11.5 GB for ≤4-bit quants). `llama.cpp` b13361+ uses `--lazy-mode auto` by default to stream only 16 rows per token from NVMe SSD with near-zero VRAM/RAM cost. Always keep Qwen4 GGUFs on an **NVMe SSD**.
- **Vision (`mmproj`):** Only add `input: [text, image]` in `omp`'s `models.yml` if `mmproj` (`~0.9 GB`) is present in `models.ini` (`mmproj = C:\AI\models\Qwen4-35B-A3B-mmproj-F16.gguf`). Remember `mmproj` adds ~0.9 GB VRAM! On 16 GB, keep text-only for full-VRAM `UD-IQ2_S`, or attach `mmproj` to the hybrid `qwen4-35b-hq` preset.
- **Ada (`sm_89`) CUDA Flash Attention Caveat (`llama.cpp#33871`):** If you see `CUDA error: an illegal memory access was encountered` on 20K+ token prefills on Windows 11 with an Ada GPU:
  1. Update `llama.cpp` to the newest nightly (`02-install-llamacpp-cuda.ps1 -ReleaseTag latest -RestartService`).
  2. If it still reproduces, set `flash-attn = off` and remove `cache-type-v = q8_0` (leave V-cache at FP16 `f16`, since quantized V-cache requires Flash Attention).
- **Speculative decoding (built-in MTP draft head):** Add `spec-type = draft-mtp` and `spec-draft-n-max = 1` for a ~15–25% free decode boost on hybrid MoE runs.
- **Reasoning effort:** Pass top-level `"reasoning_effort": "high"` (or `"xhigh"`, `"low"`, `"none"` — **not** `"off"` inside `chat_template_kwargs`).

### 2. NVIDIA Nemotron-Labs-Cascade-3-30B-A3B (`nemotron-cascade-3-30b`)
- **Architecture:** `nemotron_h` hybrid (31.6B total / ~3B active; 52 layers = 23 Mamba-2, 23 MoE with 128 routed + 1 shared expert, 6 Attention with 2 KV heads; 1M native context; OpenMDW-1.1 license).
- **Tiny long-context memory:** Because only 6 layers use Attention (2 KV heads × 128 head dim), FP16 KV cache is just **6 KiB/token** (**0.19 GiB @ 32K**, **0.75 GiB @ 128K**, **1.50 GiB @ 256K**) plus **~48 MiB** fixed FP32 Mamba state per sequence.
- **Why FiskQ (`0xref`) instead of generic `llama-quantize`:** Base layer dimensions are multiples of 32 (not 256), causing standard `llama-quantize` to hit an ~18.0 GB floor even at `IQ1_S`/`IQ2_XXS`. `0xref`'s Fisher-Knapsack mixed-precision GGUFs (`Nemotron-Labs-Cascade-3-30B-A3B-FiskQ-IQ4_NL.gguf` = 18.53 GB, `Nemotron-Labs-Cascade-3-30B-A3B-FiskQ-MXFP4.gguf`) keep Mamba-2/Attention in `Q8_0` while compressing cold MoE experts cleanly for stock `llama.cpp`. (Alternative: `Xylolabs` `Q4_K_M` at 21.21 GiB with `n-cpu-moe = 11`.)
- **Offload rule:** Always offload *only* routed MoE layers via `n-cpu-moe` — keep all 23 Mamba-2 and 6 Attention layers on GPU (`n-gpu-layers = 999`). Tune `n-cpu-moe` on your exact Windows box with `llama-bench`:
  ```powershell
  foreach ($n in 4, 6, 8, 10) {
    Write-Host "`n=== n-cpu-moe $n ===" -ForegroundColor Cyan
    C:\AI\llama.cpp\llama-bench.exe `
      -m C:\AI\models\nemotron-cascade-3\Nemotron-Labs-Cascade-3-30B-A3B-FiskQ-IQ4_NL.gguf `
      -ngl 99 -fa 1 --n-cpu-moe $n -p 2048 -n 128
  }
  ```
  Pick the smallest `$n` that succeeds without OOM and set it in `C:\AI\config\models.ini`.
- **Sampling & Thinking:** NVIDIA model card recommends `temp = 1.0`, `top-p = 0.95`, `top-k = 0`, `min-p = 0.0`. Thinking mode (`<think>`) is enabled by default; set `chat-template-kwargs = {"enable_thinking":false}` for faster non-reasoning edits.

### 3. Muse Glimmer 1.5 30B (`muse-glimmer`)
- Requires `llama.cpp b10353+`. Embedded Jinja chat template automatically activates the ATEM tool-call parser — **do not pass `--chat-template-file`**.
- **Reasoning control:** Muse Glimmer uses `chat_template_kwargs.reasoning_strength` (`low`, `medium`, `high`, `xhigh`), NOT OpenAI's `reasoning_effort`. Reasoning cannot be turned completely off; use `chat-template-kwargs = {"reasoning_strength":"low"}` for fast turns.
- **Official vs 16 GB quant:** Meta's official `Q4_K_M` is ~17 GB (needs 24 GB VRAM or partial CPU offload). For 100% GPU residency on 16 GB, use a verified community `Q3_K_M` (~14.5 GB) or `IQ3_M`, OR let `llama-server` auto-fit (`n-gpu-layers = auto`, `fit = on`) the 17 GB `Q4_K_M` with a few layers on CPU if you prioritize quality over pure speed.
- **Context length check:** Watch startup logs for `n_ctx_slot`. Never set `parallel > 1` on 16 GB VRAM.

## Downloading GGUFs on Windows

```powershell
# Ensure Hugging Face CLI is installed (done by 01-install-prereqs.ps1)
hf download unsloth/Qwen4-35B-A3B-GGUF --include "*UD-IQ2_S*" --local-dir C:\AI\models\qwen4-iq2s
hf download unsloth/Qwen4-35B-A3B-GGUF --include "*UD-IQ4_XS*" --local-dir C:\AI\models\qwen4-iq4xs
hf download 0xref/Nemotron-Labs-Cascade-3-30B-A3B-FiskQ-GGUF Nemotron-Labs-Cascade-3-30B-A3B-FiskQ-IQ4_NL.gguf --local-dir C:\AI\models\nemotron-cascade-3
hf download bartowski/Muse-Glimmer-1.5-30B-GGUF --include "Muse-Glimmer-1.5-30B-Q3_K_M.gguf" --local-dir C:\AI\models\muse-glimmer-q3km

# The unsloth Qwen4 repos put shards in a subfolder; move them up to where models.ini looks
foreach ($d in 'C:\AI\models\qwen4-iq2s', 'C:\AI\models\qwen4-iq4xs') {
  Get-ChildItem $d -Recurse -Filter *.gguf | Where-Object DirectoryName -ne $d | Move-Item -Destination $d
}
```

Run only the lines for models you actually want; the full list is over 80 GiB.

The web app's **Models** tab shows which presets are downloaded, their on-disk size, and for missing presets the expected download size plus a **Download** button (sources come from the `; download-repo` / `; download-include` comments in `models.ini`), and offers **Make default** and **Remove** for downloaded ones. Each download is written to that preset's `model =` folder. Multi-shard downloads are flattened into the folder root so the `model =` path resolves.

Tip: Multi-shard GGUFs (like `UD-IQ2_S-00001-of-00002.gguf` + `00002-of-00002.gguf`) only need `model = ...\*-00001-of-00002.gguf` in `models.ini`; `llama.cpp` automatically discovers all remaining shards in the same folder.
