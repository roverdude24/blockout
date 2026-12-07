@AGENTS.md

## Claude Code specifics

- When the user says "listen", "watch the canvas" or "I'll prompt from the canvas", run
  `node bin/canvas.mjs listen on`, reply with one line saying you're listening, and end your turn. On "stop",
  run `listen off`. Without hooks, run `canvas wait --timeout 600` as a background command instead.
- Big builds with several separate areas: you orchestrate. Spawn `canvas-builder` helpers in one message,
  following `skills/blockout/references/orchestration.md`. Helpers never listen, reply or touch the camera.
- `.claude/agents/canvas-builder.md` is generated from `skills/blockout/references/builder.md`; edit that file.
