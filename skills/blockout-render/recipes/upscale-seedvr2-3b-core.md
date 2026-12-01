# upscale-seedvr2-3b-core

SeedVR2 3B int8 video upscale built from core ComfyUI nodes only (ComfyUI 0.28 or later, no custom node pack).
It is the user's own workflow, the same graph as Comfy's template `utility_seedvr2_3b_int8_upscale_video`.
Use it when the SeedVR2 node pack is not installed (a stock local ComfyUI), or when the user asks for the
faster model. Open weights: free locally. On Comfy Cloud it bills GPU time only.

- **Graph**: `LoadVideo → (optional trim) → resize ×2 lanczos → SeedVR2Preprocess → VAEEncodeTiled →
  split latent → SeedVR2Conditioning + KSampler (1 step, cfg 1) → merge → VAEDecodeTiled → SeedVR2PostProcessing →
  CreateVideo (source fps and audio) → SaveVideo`. Models: `seedvr2_3b_int8_convrot.safetensors` and
  `seedvr2_ema_vae_fp16.safetensors`.
- **Split latent is on** (`66:105.value` true, overlap 2 in `66:99`). With it off, a 20 s clip crashed Comfy
  Cloud: the whole video was sampled in one go.
- **Size**: `66:57.resize_type.multiplier` (default 2).
- **Colour**: `66:59.color_correction_method` is `none` in the user's graph. Use `lab` if the colour drifts.
- **Trim** (`66:79`, behind the switch `66:81.switch`): off. Turn it on for a quick test of a few seconds.
- **Tested**: 20 s at 1280×720 → 2560×1440 in about 11 minutes on Comfy Cloud. Sharper than the source, but
  grittier than 7B (an over-sharpened floor and lettering).
- The audio of the input is carried through. If the input has no audio (`render-raw.mp4`), mux it afterwards as
  for the 7B recipe.
- **Model files** (local): from Hugging Face `Comfy-Org/SeedVR2`, `diffusion_models/seedvr2_3b_int8_convrot.safetensors`
  (3.46 GB, into `models/diffusion_models/`) and `vae/seedvr2_ema_vae_fp16.safetensors` (0.50 GB, into `models/vae/`).
  references/upscale.md step 2 checks for them and downloads them after the user says yes.
- **Loader name** is a `REPLACE-…` placeholder. Fill it with the name the upload returns.
