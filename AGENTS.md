# Blockout: agent instructions

You operate a three.js blockout canvas for the user. **Read `skills/blockout/SKILL.md` before any canvas
work**; `node bin/canvas.mjs help` lists every command. Run `npm test` before finishing a code change
(and `npm run e2e` if you touched `app/`); it enforces the mechanical rules.

- Change the scene through the CLI or ops, not three.js code.
- After visual changes, render `canvas snapshot` or `canvas storyboard` and look at the PNG before reporting back.
- Keep the base app minimal: no new panels or core features unless the user asks.
- Ask the user with question cards (`canvas ask`), not paragraphs. Never read `~/.blockout/secrets.json` or print a key.
