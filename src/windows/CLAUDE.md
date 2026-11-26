Bol for Windows: the host that the Mac app (`src/swift/`) is on macOS. Electron, TypeScript, built with Bun.
It owns the tray icon, the global hotkey, the bar, the microphone and the voice; the brain
(`src/typescript/`) is unchanged and still speaks JSON lines over stdio.

```
main/              the main process: brain-bridge, claude-auth, stt-claude, config, tray and hotkey (main.ts)
main/control.ts    computer use: what to do and where on screen
main/control-helper.ps1   the only thing that touches the pointer, keyboard and framebuffer
renderer/          the bar: hud.html, hud.ts (microphone and speech), pcm-worklet.js
build.ts           bundles the entries into build/windows
check.ts           bun run check:windows — Claude Code, the login, the speech endpoint, the brain
control-check.ts   bun run control-check:windows — real clicks and keys, aimed at its own window
preview.ts         bun run preview:windows — pictures of every bar state, no microphone needed
```

- `bun run windows` builds and starts it. `--talk` opens the bar, `--say="…"` asks without the microphone,
  `--quit` stops the running copy; a second instance forwards its arguments to the first.
- Audio and speech must stay in the renderer: `getUserMedia` and the SAPI voices behind `speechSynthesis`
  only exist there. The speech WebSocket must stay in main: a browser WebSocket cannot set the
  `Authorization` header the endpoint needs.
- Never `__dirname` for paths at runtime — the bundler replaces it with the source directory. Use `HERE`
  and `ROOT` from `main/here.ts`.
- Chromium rewrites the command line and mixes its own switches into `argv`, so options carry their value
  (`--say=…`), never as the next argument.
- The login is Claude Code's own, read from `~/.claude/.credentials.json` (the Mac app reads the same JSON
  out of the login keychain) and refreshed by running `claude`. Never an API key.
- Style follows the brain: tabs, no semicolons, single quotes, width 120; functions take one object
  argument; booleans are `is…`/`has…`; compare to null with `== null`.

Computer control goes through `control-helper.ps1`, a long-lived PowerShell process driven over JSON lines
(the same shape of conversation the host has with the brain). SendInput through P/Invoke, because Electron
cannot synthesize input and a native module would mean a build toolchain on every machine. Two things to
know when touching it:

- One coordinate space: physical pixels of the virtual desktop. Screenshots come from the helper too, so
  the pixel in a picture and the pixel the pointer can reach are the same pixel at any display scaling.
  The helper makes itself DPI-aware at startup; Electron's own DIP bounds are never used for aiming.
- PowerShell unrolls arrays on the way out of a function, and an unrolled empty one reaches C# as `null`.
  Return arrays with a leading comma (`return , $array`), as `Read-Numbers` does.

Not built yet: dictation, the threads and settings windows, onboarding, and packaging into an installer.
