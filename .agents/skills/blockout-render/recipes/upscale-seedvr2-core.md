# upscale-seedvr2-core

SeedVR2 video upscale built from core ComfyUI nodes only (ComfyUI 0.28 or later, no custom node pack). It is the
user's own workflow, the same graph as Comfy's template `utility_seedvr2_3b_int8_upscale_video`. The model is the
one setting that changes, so one recipe runs SeedVR 3B, 7B and 7B Sharp. This is the recipe for every local run: all
its files come from Comfy's official Hugging Face repo, so nothing needs a node pack. Open weights: free locally. On
Comfy Cloud it bills GPU time only.

- **Graph**: `LoadVideo → (optional trim) → resize ×2 lanczos → SeedVR2Preprocess → VAEEncodeTiled →
  split latent → SeedVR2Conditioning + KSampler (1 step, cfg 1) → merge → VAEDecodeTiled → SeedVR2PostProcessing →
  CreateVideo (source fps and audio) → SaveVideo`.
- **Model** (`--set 66:52.unet_name=…`), each from Hugging Face `Comfy-Org/SeedVR2` into `models/diffusion_models/`:

  | Card option | `unet_name` | Size |
  | --- | --- | --- |
  | SeedVR 3B | `seedvr2_3b_int8_convrot.safetensors` | 3.46 GB |
  | SeedVR 7B | `seedvr2_7b_int8_convrot.safetensors` | 8.33 GB |
  | SeedVR 7B Sharp | `seedvr2_7b_sharp_int8_convrot.safetensors` | 8.33 GB |

  The same folder in the repo also has fp16 versions (16.5 GB for 7B), fp8, mxfp8 and nvfp4 versions. Use int8
  unless the user asks for another.
  All three use the VAE `seedvr2_ema_vae_fp16.safetensors` (0.50 GB, `vae/` in the repo, into `models/vae/`).
- **Split latent is on** (`66:105.value` true, overlap 2 in `66:99`). With it off, a 20 s clip crashed Comfy
  Cloud: the whole video was sampled in one go.
- **Size**: `66:57.resize_type.multiplier` (default 2).
- **Colour**: `66:59.color_correction_method` is `lab` (it was `none` in the user's graph; lab keeps the chunks from
  drifting apart in colour).
- **Trim** (`66:79`, behind the switch `66:81.switch`): off. Turn it on for a quick test of a few seconds.
- **Tested on Comfy Cloud**, 1280×720 → 2560×1440:
  - 3B: 20 s took about 11 minutes. Sharper than the source, but grittier than 7B (an over-sharpened floor and lettering).
  - 7B Sharp (int8): a 5 s test came out close to the node pack's 7B Sharp fp16. The full-length time was not measured.
- The audio of the input is carried through. If the input has no audio (`render-raw.mp4`), mux it afterwards
  (references/upscale.md step 4).
- **Loader name** is a `REPLACE-…` placeholder. Fill it with the name the upload returns.
