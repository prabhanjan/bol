# Bol

**Talk to your Mac. Claude does the work.** Press ⌘J, say what you need, and Claude Code does it on your
Mac, then tells you when it's done. Runs on your Claude subscription. [agentbol.com](https://agentbol.com)

## Install

1. Install [Claude Code](https://claude.com/claude-code) and sign in with Claude Pro or Max.
2. [Download Bol](https://agentbol.com/download), drag it to Applications, open it. Setup takes two minutes.
3. Press **⌘J** anywhere and talk.

macOS 13+, Apple silicon or Intel. Signed, notarized, and it updates itself when it's idle.

> [!WARNING]
> Bol runs Claude Code with **permission checks off**: it acts on your Mac without asking first.

> [!NOTE]
> Listening and plan usage use Anthropic endpoints that aren't public APIs (the ones behind Claude Code's
> `/voice` and `/usage`). If they break, Bol says so and can listen with OpenAI instead. Not affiliated
> with Anthropic.

## What it does

- **Talk:** ⌘J, speak, Enter to send, Esc to stop. Replies are spoken (macOS, OpenAI or Noiz AI voices).
- **Work:** every Claude Code tool, MCP servers, Claude in Chrome, and its own computer use.
- **Models:** Claude Opus 5.5 or Fable 5.2 only, never below medium effort.
- **Tasks:** long jobs run in the background; Bol comes back when they're done.
- **Dictation:** hold fn in any app, speak, let go to paste. Optional.
- **Threads and memory:** every conversation and step, kept in `~/.bol`.

## Windows

Bol also runs on Windows 10/11, through an Electron host that replaces the Mac app around the same brain.
Press **Ctrl+Alt+J**, talk, Enter to send, Esc to stop; replies are read back in a Windows voice.

```powershell
bun install
bun run check:windows           # Claude Code, your login, the speech endpoint, the brain
bun run control-check:windows   # real clicks and keystrokes, aimed at the test's own window
bun run windows                 # build and start it
```

Hold **Right Ctrl** anywhere to dictate: speak, let go, and the words are typed where you were. Dictation
never calls the model, so it costs nothing against your Claude plan. The tray icon opens Settings, which
has the Mac app's panes: Assistant (engine, health, plan usage, model, effort, instructions, MCP servers,
skills, access), Voice, Listening, Dictation, Shortcuts, Memory and General. The Talk shortcut can hold
several bindings at once, and one of them can be a mouse control: the tilt wheel, the wheel click or a
thumb button.

Needs Bun 1.4 or newer (the lockfile is version 2) and Claude Code on your PATH. Listening uses the same
Claude endpoint the Mac app uses, with the login Claude Code already stored in `~/.claude/.credentials.json`.
Computer use works too — screenshots, clicking, typing, scrolling and the clipboard, across every monitor,
through a PowerShell helper rather than a native module, so there is nothing to compile.

```powershell
bun run usage:windows   # how much of your Claude plan is left
```

Not there yet: the threads window and an installer. See `src/windows/CLAUDE.md`.

## Develop

```sh
./build.sh --install --run   # build, copy to /Applications, launch
./test.sh                    # type check, formatting, Swift tests
```

On Windows: `bun run typecheck`, `bun fmt --check .`, and `bun run preview:windows` for pictures of the bar.

Needs Bun and the Swift command-line tools. For permissions that survive rebuilds, create a code-signing
certificate named "Bol Local Signing" in Keychain Access (or set `BOL_LOCAL_IDENTITY`).

```
src/swift/        the menu-bar app (app, audio, speech-to-text, text-to-speech, hud, dictation, threads, settings…)
src/windows/      the same, for Windows: an Electron host around the brain (main, renderer, checks, preview)
src/typescript/   the brain: Claude Agent SDK, compiled to one executable
tests/swift/      Swift Testing suites
website/          agentbol.com and the update feed (latest.json), a Cloudflare Worker
assets/           app icon, entitlements, DMG window design
```

Speech-to-text and voice providers are plugins: one file each under `providers/`.

## Release

```sh
export BOL_SIGN_IDENTITY="Developer ID Application: <Name> (<TEAM ID>)"
./release.sh 0.2.0 5 "What's new."
```

Builds a universal app, signs and notarizes it and its DMG, uploads to R2 (`dl.agentbol.com`), and updates
the feed and `/download`. The build number must go up each time. One-time setup is at the top of the script.

## Contributing

Pull requests welcome. Run `./test.sh` first; commits use [Conventional Commits](https://www.conventionalcommits.org).

## License

[MIT](LICENSE). Claude is a trademark of Anthropic.
