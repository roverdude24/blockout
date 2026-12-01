# Upscale a video

The `/upscale` command in the chat sends "Upscale the latest video in the chat with SeedVR2 (blockout-render
skill)." plus anything the user typed after it ("1080p", "use plain 7B"). The prompt has a `video (the latest
in the chat): …` line. It names the original file when the agent attached it with `canvas say --attach`, and
otherwise the chat's copy in `.canvas/uploads/`. A request typed by hand ("upscale that render") works the
same way.

The rules in SKILL.md apply: nothing that spends credits runs before the user says go, questions go on cards,
every result is saved with what made it, and you never see a key.

## 1. Pick the input

- **Use the original, not the chat's copy.** When the line names only the chat's copy (an older message), find
  the original. Strip the upload prefix (`mx3mm1ob-c141ca-render-bass.mp4` → `render-bass.mp4`) and look for a
  file with that name and the same size under `<scene folder>/renders/*/`.
- **Feed the model the highest-quality version of those frames.** SeedVR2 sharpens compression blocks into
  invented texture. A render folder keeps the untouched download as `render-raw.mp4`, while `render.mp4` and
  mixes such as `render-bass.mp4` are re-encodes. Upscale `render-raw.mp4` when it exists and has the same frame
  count as the chosen video (`ffprobe -count_frames`). Take the audio from the video the user chose.
- **No video in the chat:** use the newest `renders/*/render.mp4`, and say which one in the confirm card.
- **Output folder:** `<render folder>/upscale-<model>-<time>/`. For a video outside a render folder, use
  `<scene folder>/renders/<name>-upscale-<date>-<time>/`. Keep `source.txt` there with the input path and
  the audio path.

## 2. Pick the recipe and size

| Where | Recipe | Model |
| --- | --- | --- |
| Comfy Cloud | `upscale-seedvr2-7b` (SeedVR2 node pack, fp16) | `dit.model`: `seedvr2_ema_7b_sharp_fp16` (7B Sharp, the default) or `seedvr2_ema_7b_fp16` (7B) |
| Comfy Cloud, SeedVR 3B | `upscale-seedvr2-core` | `66:52.unet_name`: `seedvr2_3b_int8_convrot` |
| The user's ComfyUI | `upscale-seedvr2-core` (core nodes, every model from the official repo) | `66:52.unet_name`: `seedvr2_7b_sharp_int8_convrot`, `seedvr2_7b_int8_convrot` or `seedvr2_3b_int8_convrot` |

Locally, use the node-pack recipe only when the user asks for it and has it installed. Read the recipe's `.md` first.
The size defaults to 2× the short edge (720 → 1440), at most 2160. A size in the request wins: "1080p" means 1080,
"4k" means 2160. Remember the user's last choice in `renders/settings.json` as `"upscale": { "recipe", "model", "where" }`.

Fill a copy:

```bash
node <skill>/scripts/recipe.mjs fill <skill>/recipes/upscale-seedvr2-7b.json --out <folder>/workflow.json \
  --video <uploaded name> --set dit.model=seedvr2_ema_7b_sharp_fp16.safetensors --set upscale.resolution=1440 \
  --prefix blockout/upscale/<scene>
node <skill>/scripts/recipe.mjs fill <skill>/recipes/upscale-seedvr2-core.json --out <folder>/workflow.json \
  --video <uploaded name> --set 66:52.unet_name=seedvr2_7b_sharp_int8_convrot.safetensors \
  --set 66:57.resize_type.multiplier=2 --prefix blockout/upscale/<scene>
```

### Running locally: check the nodes and the models first

Every model is offered locally. Check before the card (free, nothing runs):

- **Nodes.** The core recipe needs the SeedVR2 nodes that come with ComfyUI 0.28 or later (`get_node SeedVR2Conditioning` /
  `comfy nodes show SeedVR2Conditioning`). Missing: tell the user to update ComfyUI, and run on Comfy Cloud if it is connected.
- **Model files.** Read the installed names from the loaders: `get_node UNETLoader` (`unet_name`) and `get_node VAELoader`
  (`vae_name`), or `comfy nodes show` for each. Any file a model needs and the list lacks is a download. It comes from
  Comfy's official Hugging Face repo, `Comfy-Org/SeedVR2`:

  | File in the repo | Folder in the ComfyUI workspace | Size | For |
  | --- | --- | --- | --- |
  | `diffusion_models/seedvr2_7b_sharp_int8_convrot.safetensors` | `models/diffusion_models/` | 8.33 GB | SeedVR 7B Sharp |
  | `diffusion_models/seedvr2_7b_int8_convrot.safetensors` | `models/diffusion_models/` | 8.33 GB | SeedVR 7B |
  | `diffusion_models/seedvr2_3b_int8_convrot.safetensors` | `models/diffusion_models/` | 3.46 GB | SeedVR 3B |
  | `vae/seedvr2_ema_vae_fp16.safetensors` | `models/vae/` | 0.50 GB | all three |

A download only happens after the user says yes on the card. Give its files, sizes and source there (step 3).

## 3. Confirm, then go

**Where it runs.** The request decides first ("/upscale local", "on my machine", "on cloud"). Next comes the user's last
choice (`renders/settings.json` → `upscale.where`). Otherwise use what is connected (references/running.md). When both
Comfy Cloud and a local ComfyUI are connected and neither of those settles it, ask on the card (the `where` question
below). When only one is connected, drop that question and name the place in the `Runs on` row.

Upload the input to the place it will run (free). Then show one card and end your turn:

```json
{ "title": "Upscale video", "questions": [
  { "id": "where", "q": "Where should it run?",
    "options": [{ "value": "cloud", "label": "Comfy Cloud", "note": "Nothing to set up. Uses cloud GPU time." },
                { "value": "local", "label": "My ComfyUI", "note": "Free on your GPU." }] },
  { "id": "go", "q": "Upscale this video?",
    "rows": [["Video", "<name>, <length>s, <w>×<h>"], ["Output", "<W>×<H>"], ["Runs on", "<Comfy Cloud | your ComfyUI>"],
             ["Cost", "Cloud GPU time, no estimate | free on your GPU"]],
    "options": [{ "value": "7b-sharp", "label": "SeedVR 7B Sharp", "note": "Crisp detail." },
                { "value": "7b", "label": "SeedVR 7B", "note": "Softer, the most natural texture." },
                { "value": "3b", "label": "SeedVR 3B", "note": "Fastest, a little gritty." }, "Not yet"],
    "other": "Change something" } ] }
```

**Downloads.** For each model option that needs files that are not there (step 2), add a download question after
`go`. Its `when` is that option, and `where: ["local"]` when the `where` question is asked. The 7B Sharp one, with the
VAE missing too:

```json
  { "id": "download_7b_sharp", "q": "Download SeedVR 7B Sharp first?", "when": { "where": ["local"], "go": ["7b-sharp"] },
    "rows": [["Files", "seedvr2_7b_sharp_int8_convrot, seedvr2_ema_vae_fp16"], ["Size", "8.83 GB"],
             ["From", "Hugging Face, Comfy-Org/SeedVR2 (official)"], ["To", "<workspace>/models/…"]],
    "options": [{ "value": "download", "label": "Download and upscale" }, "Not yet"] }
```

List only the files that are missing, and give the total size. A model that is already there gets no download
question. Only `download` is a yes to the download. Then download each file into the
ComfyUI workspace that comfy-mcp's `server_info` or the `comfy` CLI reports (references/running.md). Use the official CLI when it is installed,
otherwise `curl` from the same repo, resuming and writing to a `.part` file first:

```bash
hf download Comfy-Org/SeedVR2 diffusion_models/seedvr2_7b_sharp_int8_convrot.safetensors --local-dir <tmp>   # then move into models/diffusion_models/
curl -L --fail -C - -o <workspace>/models/diffusion_models/seedvr2_7b_sharp_int8_convrot.safetensors.part \
  https://huggingface.co/Comfy-Org/SeedVR2/resolve/main/diffusion_models/seedvr2_7b_sharp_int8_convrot.safetensors \
  && mv <…>.part <workspace>/models/diffusion_models/seedvr2_7b_sharp_int8_convrot.safetensors
```

Run it in the background and show it as the first step of the progress card (`--steps "Models|Upload|Queue|Upscale|Download"`).
Check that the size matches the table, then read the loader's names again (`get_node UNETLoader`, after a
`refresh` if the tool has one) before you submit. Never download from anywhere else.

The options carry no time estimates: the time goes on the progress card (step 4). When the `where` question is
shown and you can't know the place for the rows yet, leave `Runs on` and `Cost` out. Put the user's last choices
(`renders/settings.json`) first, otherwise Comfy Cloud and SeedVR 7B Sharp. When the request names a model, show only
that option and "Not yet". Every model shows, on the cloud and locally. Only `7b-sharp`, `7b` or `3b` is a go, and it
maps to a recipe and model by the table in step 2. Partner nodes are not involved, so `estimate_credits` has
nothing to price. Cloud GPU time still costs credits, so the card says so.

## 4. Run, then put the audio back

Run it as in SKILL.md step 5 (references/running.md), with a progress card
(`--steps "Upload|Queue|Upscale|Download"`). Pass `--eta` in seconds. Take it from the last `upscale.json` with the
same recipe, model and where (`seconds`, scaled by the video length). With none, use what was measured on Comfy Cloud
for a 20 s 720p video at 1440p: about 16 min for either 7B model on the node pack (about 48 s per second of video) and about 11 min for 3B (about 33 s per second of video). The core-node 7B is untimed: start from the node pack's figure. Leave `--eta` out for a local run
with no earlier `upscale.json`. Save the download as `<folder>/upscaled-raw.mp4`.

The output frame count can be off by a few frames from the input (481 or 476 frames for a 480-frame source).
It starts in step with the source. Mux the audio and match the source's length:

```bash
N=$(ffprobe -v error -select_streams v -count_frames -show_entries stream=nb_read_frames -of csv=p=0 <input>)
ffmpeg -i <folder>/upscaled-raw.mp4 -i <audio from the chosen video> -map 0:v -map 1:a -c:v copy -c:a copy -frames:v $N <folder>/<model>-<size>.mp4
```

When the output is shorter, re-encode it with the last frame held:
`-vf tpad=stop_mode=clone:stop=<missing frames> -c:v libx264 -crf 14 -preset slow`, in place of `-c:v copy`.
Write `upscale.json`:
`{ "recipe", "model", "where", "job", "input", "audio", "size": "2560x1440", "seconds", "frames": [in, out] }`.
Then show the result:

```bash
node bin/canvas.mjs say --reply <promptId> --attach <folder>/seedvr-7b-sharp-1440p.mp4 --compare <the chosen video> \
  "Upscaled to 2560×1440 with SeedVR 7B Sharp in 16 min. Compare wipes between it and the original. Saved in <folder>."
```

`--compare` puts a **Compare** button under the video. It opens a wipe compare over the canvas: the original on
the left of the line, the upscale on the right. Name the upscaled file after the model and size, for example
`seedvr-7b-sharp-1440p.mp4`, because the file names label the two sides. Large files (over 1 GB) cannot go in the
chat. Give the path instead.

## Follow-ups

- "Softer" or "too sharp": run again with `seedvr2_ema_7b_fp16`, or raise `upscale.input_noise_scale` to 0.1–0.3.
- "Flicker" between batches: raise `upscale.batch_size` (4n+1: 45, 65) or `temporal_overlap` (4–8). Both need
  more GPU memory.
- "Bigger" or "4k": set `upscale.resolution=2160`. It takes about twice as long as 1440.
