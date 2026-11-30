# upscale-seedvr2-7b

SeedVR2 7B video upscale with the SeedVR2 custom node pack (`ComfyUI-SeedVR2_VideoUpscaler`:
`SeedVR2LoadDiTModel`, `SeedVR2LoadVAEModel`, `SeedVR2VideoUpscaler`). The default for `/upscale`
(references/upscale.md). Open weights, no partner nodes: free on the user's own GPU. On Comfy Cloud it bills
GPU time only.

- **Graph**: `LoadVideo → GetVideoComponents → SeedVR2VideoUpscaler → CreateVideo (source fps) → SaveVideo`.
  The audio is not wired in. Mux it back with ffmpeg afterwards, from the video the user picked.
- **Model** (`dit.model`): `seedvr2_ema_7b_sharp_fp16.safetensors` (default: crisper) or
  `seedvr2_ema_7b_fp16.safetensors` (softer, the most natural texture). The fp8 and GGUF versions in the
  same list are for small GPUs. `get_node SeedVR2LoadDiTModel` lists them all.
- **Size** (`upscale.resolution`): the short edge in pixels. The aspect ratio is kept. Default 2× the source
  (720 → 1440). Keep it at 2160 or below. `max_resolution` caps the long edge (0 means no cap).
- **Settings, tested on a 20 s 1280×720 Seedance render**: `batch_size` 33 frames (4n+1; more is steadier and
  needs more VRAM), `temporal_overlap` 3, `prepend_frames` 4 (cleans up the first second), `color_correction` lab,
  VAE tiles 1024 with 128 overlap, everything offloaded to the CPU between phases. Seed 42.
- **Length**: the whole clip goes in one run. 20 s at 24 fps took about 16 minutes on Comfy Cloud for each 7B model (two runs at once, queue included).
  The output can be a few frames longer or shorter than the source (481 and 476 for a 480-frame source). It
  starts in step with the source, so match the length when you mux (references/upscale.md).
- **Artifacts**: crunchy, invented texture means the input was too compressed. Use the highest-bitrate copy
  (`render-raw.mp4`). Still too sharp: try `seedvr2_ema_7b_fp16`, or raise `upscale.input_noise_scale` to 0.1–0.3.
- **Loader name** is a `REPLACE-…` placeholder. Fill it with the name the upload returns.
