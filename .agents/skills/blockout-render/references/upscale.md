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

| Recipe | When |
| --- | --- |
| `upscale-seedvr2-7b` with `seedvr2_ema_7b_sharp_fp16.safetensors` | the default |
| `upscale-seedvr2-7b` with `seedvr2_ema_7b_fp16.safetensors` | "plain 7B", "softer", "less sharp" |
| `upscale-seedvr2-3b-core` | "fast", "3B", or a local ComfyUI without the SeedVR2 node pack |

Read the recipe's `.md` first. The size defaults to 2× the short edge (720 → 1440), at most 2160. A size in the
request wins: "1080p" means 1080, "4k" means 2160. Remember the user's last choice in `renders/settings.json` as
`"upscale": { "recipe", "model", "where" }`.

Fill a copy:

```bash
node <skill>/scripts/recipe.mjs fill <skill>/recipes/upscale-seedvr2-7b.json --out <folder>/workflow.json \
  --video <uploaded name> --set dit.model=seedvr2_ema_7b_sharp_fp16.safetensors --set upscale.resolution=1440 \
  --prefix blockout/upscale/<scene>
```

The 3B recipe takes `--set 66:57.resize_type.multiplier=2` for the size instead.

Locally, check that the nodes exist before you offer 7B (`get_node SeedVR2VideoUpscaler` /
`comfy nodes show SeedVR2VideoUpscaler`). If they are missing, offer the 3B core recipe, or tell the user the
node pack to install (`ComfyUI-SeedVR2_VideoUpscaler`).

## 3. Confirm, then go

Upload the input first (free). Then show one card and end your turn. The model is the choice on the card:

```json
{ "title": "Upscale video", "questions": [
  { "id": "go", "q": "Upscale this video?",
    "rows": [["Video", "<name>, <length>s, <w>×<h>"], ["Output", "<W>×<H>"], ["Runs on", "<Comfy Cloud | your GPU>"],
             ["Cost", "Cloud GPU time, no estimate | free on your GPU"]],
    "options": [{ "value": "7b-sharp", "label": "SeedVR 7B Sharp", "note": "Crisp detail. About <n> min." },
                { "value": "7b", "label": "SeedVR 7B", "note": "Softer, the most natural texture. About <n> min." },
                { "value": "3b", "label": "SeedVR 3B", "note": "Fastest, a little gritty. About <n> min." }, "Not yet"],
    "other": "Change something" } ] }
```

Put the user's last choice (`renders/settings.json`) first, otherwise SeedVR 7B Sharp first. When the request
names a model, show only that option and "Not yet". Locally, without the SeedVR2 node pack, show only
SeedVR 3B. Only `7b-sharp`, `7b` or `3b` is a go. Each maps to a recipe:
`upscale-seedvr2-7b` with `seedvr2_ema_7b_sharp_fp16`, the same recipe with `seedvr2_ema_7b_fp16`, and
`upscale-seedvr2-3b-core`. Times on Comfy Cloud: about 1 minute per second of video for 7B and half that for 3B
(20 s took about 20 and 11 minutes). Use the last `upscale.json` with the same recipe when there is one.
Partner nodes are not involved, so `estimate_credits` has nothing to price. Cloud GPU time still costs credits,
so the card says so.

## 4. Run, then put the audio back

Run it as in SKILL.md step 5 (references/running.md), with a progress card
(`--steps "Upload|Queue|Upscale|Download"`). Save the download as `<folder>/upscaled-raw.mp4`.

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
  "Upscaled to 2560×1440 with SeedVR 7B Sharp in 19 min. Compare wipes between it and the original. Saved in <folder>."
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
