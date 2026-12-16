Bol for Windows: the host that the Mac app (`src/swift/`) is on macOS. Electron, TypeScript, built with Bun.
It owns the tray icon, the global hotkey, the bar, the microphone and the voice; the brain
(`src/typescript/`) is unchanged and still speaks JSON lines over stdio.

```
main/              the main process: brain-bridge, claude-auth, stt-claude, config, tray and hotkey (main.ts)
main/control.ts    computer use: what to do and where on screen
main/control-helper.ps1   the only thing that touches the pointer, keyboard and framebuffer
main/router.ts     where a capture goes once it is text: one pure function, one table of transcripts
main/dictionary.ts what you say, written the way you want it: a list, applied to every transcript
main/preferred.ts  what words from this app are usually ended with, counted, for a ring on that button
main/tidy.ts       the optional Haiku pass over a dictation before it is typed (off by default)
main/commands.ts   the phrases that run something instead of reaching the model (~/.bol/commands.json),
                   read and written: the Commands pane edits them rather than handing you the file
main/deliver.ts    getting the words into the app you were in: the clipboard first, then Ctrl+V
main/task.ts       filing a capture in Tasker: its own ingest seam, the words and nothing else
main/memory.ts     writing a capture down in ~/.bol/memory: Haiku shapes the words, the host writes
                   the file and the one-line pointer in MEMORY.md
main/voice-activity.ts how much of a capture held speech, so a trigger nobody spoke into is dropped
main/vox.ts        the optional local voice: a `vox --serve` child this host owns, text in, PCM out
main/speakable.ts  the markdown taken back out of a reply before any voice reads it -- both use it
main/captures.ts   one line per capture in ~/.bol/captures.jsonl: what was heard, where it went, why
                   -- and reads it back for the History pane
main/dictation.ts  hold a key, speak, let go: the words are typed where you were
main/dictation-hotkey.ps1 watches the held key (and notices a shortcut, so Right Ctrl+C is not a sentence)
main/mouse-watcher.ts the mouse half of the Talk shortcut, and the names a `Mouse+...` binding can take
main/mouse-hotkey.ps1 a low-level mouse hook: the tilt wheel, the wheel click and the thumb buttons
main/plan-usage.ts how much of the Claude subscription is left
main/health.ts    Claude Code, the login, the speech endpoint and plan usage, checked for real
main/prompts.ts   the instructions appended to Claude Code's prompt (the brain owns both files)
main/mcp-config.ts the user's own MCP servers in ~/.bol/mcp.json: list, enable, add, remove
main/transcript.ts one conversation's transcript, reduced to what can be read back: a pure parser
main/threads.ts   which conversations are Bol's and where each transcript is -- all of it already on disk
renderer/          four pages: the bar (hud), the dictation pill, settings and threads; pcm-worklet.js
renderer/settings  a sidebar of ten panes over the Mac's cards and rows (src/swift/settings/)
renderer/threads   the conversations, and the turns of the one you pick (src/swift/threads/)
build.ts           bundles the entries into build/windows
check.ts           bun run check:windows — Claude Code, the login, the speech endpoint, the brain
control-check.ts   bun run control-check:windows — real clicks and keys, aimed at its own window
preview.ts         bun run preview:windows — pictures of every bar state, no microphone needed
```

- `bun run windows` builds and starts it. `--talk` opens the bar, `--say="…"` asks without the microphone,
  `--task="…"` files one in Tasker, `--memory="…"` writes one down, `--settings` and `--threads` open those
  windows, `--quit` stops the running copy; a second instance forwards its
  arguments to the first. `--task=` and `--memory=` are routes chosen by hand (router step 2), which is
  what the bar's buttons are too -- so they are the one way to exercise those two without a microphone.
- `bun run build:portable` packages it (electron-builder.yml at the repo root), writing two things into
  `build/release`: `bol.exe`, one file that extracts itself to %TEMP% on every launch, and
  `Bol-<version>-win.zip`, which you unpack once and run from. Bol is a tray app you leave running, so
  the zip is the better of the two unless you actually want one file to carry about; the portable exe
  pays its extraction every single time it starts.
- **Nothing under `src/` had to change to be packaged, and that is not luck.** `here.ts` already takes
  everything from `app.getAppPath()`, `resolveCommand` in brain-bridge.ts already tried
  `resources/brain/bol-brain.exe` before falling back to Bun and the source, and `bolVersion()` already
  branched on `app.isPackaged`. The config's whole job is to put files where that code looks:
  `build/windows` flattened into the app root so `HERE` lands on it, the brain and the tray icon beside
  the install folder so `ROOT` does.
- **No asar.** Three PowerShell helpers are spawned by path and `powershell.exe` cannot read inside an
  archive, so asar would mean teaching every one of those call sites to rewrite `app.asar` into
  `app.asar.unpacked` -- real complexity in the app, to save a few milliseconds of startup.
- **`ws` is bundled into main.cjs now rather than left external**, and that was a live bug rather than a
  packaging preference: it sat in devDependencies while the built main process required it at runtime.
  A checkout never notices, because the dev tree has it either way; a package would have started
  perfectly and then died the first time anyone spoke. Bundled, the packaged app reads no `node_modules`
  at all, which is also 341 MB of the agent SDK -- its own claude.exe included -- not shipped.
- `unpackDirName: true` on the portable target. The default is one temp folder per build, which the
  launcher wipes on every start and exit, so opening the exe a second time deletes the running copy's
  files underneath it.
- The app icon is rendered at build time like the tray icon and from the same geometry
  (`make-tray-icon.mjs` writes both): 256px on the bar's own `--surface`, because the tray icon is white
  on nothing and would vanish against Explorer. The tray icon itself stays 32px and hard-edged -- it is
  shown at one size on a dark strip, and anti-aliasing only muddies it.
- Audio and speech must stay in the renderer: `getUserMedia` and the SAPI voices behind `speechSynthesis`
  only exist there. The speech WebSocket must stay in main: a browser WebSocket cannot set the
  `Authorization` header the endpoint needs.
- Two voices, one rule. The Windows voices are the default and the fallback; vox (its own project, a
  command line tool, because a voice is worth more than one application) is opt-in per
  `voiceEngine`. The child lives in main, where child processes live, and sends PCM to the window,
  where the only audio context is -- so `main/vox.ts` never makes a sound. Main picks the voice
  *before* the reply is sent (`chooseVoice`, on `Vox.canSay`), because the window has to be told who
  is speaking in the same message as the words: vox not loaded, not installed, or a reply that is not
  English all fall back to Windows, and only a failure *after* that point is a silence.
- One microphone, two users. The bar's window owns capture for both itself and dictation, which is why it
  has `backgroundThrottling: false` — hidden, it is still recording. Audio goes to whichever is listening.
- **Neither the bar nor the dictation pill is focusable, and both only ever `showInactive()`.** A window
  that took focus would take the keystrokes with it, and the words would land in Bol instead of the app
  being dictated into. The bar used to take focus and hand it back; see the entry further down for why
  that could never be made to work.
- **The bar's window is sized to the bar, not the other way round.** The page reports what it drew
  (`size`) and `placeWindow` makes the window exactly that, bottom centre. A window does not have to
  take focus to take a *click*, so a fixed 760×520 window was 400-odd rows of transparent nothing
  swallowing clicks meant for the text box under it. The fix before this one was
  `setIgnoreMouseEvents(true, { forward: true })`, lifted by the renderer on mousemove; it measured
  correct in isolation and the buttons still did not work in the app, so it is gone. Size the window to
  what is painted and there is no margin left over to swallow anything.
- **The bar and the pill open on the screen the pointer is on, not the primary one.** They used to take
  `screen.getPrimaryDisplay()`, which on one display is right and on three is right by accident: the
  pill would appear on the main screen while the text box being dictated into was on the third, so you
  had to look away from your own typing to read it. The pointer rather than the foreground window
  because this has to be instant -- the pill appears on a key down -- and the only way the host can name
  the foreground window is a round trip to control-helper.ps1, whose first answer costs seconds. Parking
  the mouse on one screen and typing on another is the case this gets wrong, and it is still better than
  always guessing the primary.
- **The bar's screen is picked when it opens and then held** (`follow` in `placeWindow`, `barWork`).
  `placeWindow` runs again every time the page reports a new height -- every few words, as the
  transcript grows -- and re-reading the pointer there would walk the bar onto whatever screen the mouse
  drifted to in the middle of a sentence. The pill needs none of this: it is shown once per dictation
  and never moved. Both log the work area they chose, so "it opened on the wrong screen" is a question
  the log answers.
- Because the height follows the content, `#heard` caps at `max-height` and scrolls rather than
  stretching, and `html, body` must not be `height: 100%` -- that would make the page as tall as the
  window it is being measured for, which is a loop.
- Dictation makes no model call at all, which is the point of it: it costs nothing against the plan --
  unless the tidy-up pass is on, which is why that is off by default and says so in Settings.
- **The dictionary goes where the words are assembled, not where they are delivered** (`spokenText()` in
  main.ts, `spoken()` in dictation.ts). One list behind both, so a correction shows in the bar as you
  speak and in what dictation types, and the capture, the log and History all read the corrected text.
  It is one pass, so a replacement is never itself replaced, and each entry carries its own word-edge
  guards because "c++" has no word edge to demand after it.
- **The suggested ending is a ring, never a changed default.** preferred.ts counts what captures from each
  app were ended with and the bar draws a ring round that button: at least three captures, a strict
  majority, never `dictate` (the shortcut already does that), never a button the bar is not drawing. A
  route that changed itself because of a counter would be the classifier this document twice refused.
- **The tidy-up pass has a short leash.** Eight seconds, and an answer less than half or more than twice
  the length is thrown away with the reason logged: a cleanup that rewrote the sentence is worse than no
  cleanup, and the words are about to be typed into whatever you were writing. The raw words reach the
  clipboard first, as always, and the pass runs before the keyboard is handed back -- a model call on the
  far side of that handoff would leave the bar gone and the words still being rewritten.
- **The transcript can be clicked and typed in, and that is the one time the bar takes the keyboard.**
  It is not the old mistake: the microphone is off by then, no paste is pending, and clicking into the
  text means you have already left the box you were dictating into. The page stops accepting transcripts
  once editing begins and sends the edited words with the ending; `edited` beats what was heard
  everywhere, History included. Focusability goes off again when the bar hides, so every capture still
  starts with a window that cannot take the keyboard. The paste afterwards is pasteTarget's fallback
  path, which is what it was written for.
- **"Listening failed: self signed certificate in certificate chain" is antivirus, not Bol.** A product
  with HTTPS inspection (Kaspersky, on this machine) terminates TLS itself and presents its own
  certificate — to *some* connections and not others: a measured run against the speech endpoint had
  roughly half the handshakes carrying `Kaspersky Anti-Virus Personal Root Certificate` instead of
  `WE1`/GlobalSign, interleaved minute by minute. So the session opens up to three sockets before giving
  up, and only for errors that say a chain could not be verified; a refused login is never retried. The
  real cure is the user's: allow api.anthropic.com in the product's encrypted-connection scanning.
- Audio is queued until the socket opens (thirty seconds of it, oldest dropped first). The microphone is
  live before the socket is, so this is what makes a second attempt cost a few words instead of the
  sentence — and it stops the start of every capture being clipped, which it quietly was before. It was
  three seconds, and the log had connections taking 5-13 s whenever the login was being renewed: every
  one of those lost its opening words.
- **The hotkey never waits on a login renewal.** `keepLoginFresh` (claude-auth.ts) renews it in the
  background 15 minutes before expiry, and a token close to expiry but still good is used at once with
  the renewal behind it. Before, 24 captures in the log sat 9-13 s on `claude` refreshing the token.
- **The start tick means "recording now", not "the bar was asked to listen".** It sounds on the first
  audio the microphone delivers, and `mic: live N ms` in the log says how long that took and on which
  device. Measured here, in a process that has captured once: the built-in microphone array delivers
  sound 50 ms after the request, a Bluetooth headset 610 ms -- every time, because it has to switch to
  its hands-free profile. The first capture after launch adds about 300 ms to either. That is what the
  Microphone setting is for (`microphone`, a device name, Bol's alone: the Windows default is left as
  it is). The tick used to play before `getUserMedia` returned, which told you to speak into a
  microphone that was not open yet.
- The capture's AudioContext and worklet are made once at page load and suspended between captures;
  only the microphone stream is opened and closed per capture (the privacy light follows the stream).
  Making them per press cost 0.86-1.28 s here. A stop while a capture is still opening now closes the
  microphone it was opening, which used to stay on with no bar.
- vox is warmed when an ask goes to the brain, never when the bar opens: that moment belongs to the
  microphone and the recognizer, and most captures are dictations that are never spoken.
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

- The Talk shortcut is a list, not one binding, the way Typeless does it: every entry opens the bar.
  Electron's globalShortcut is keyboard-only, so an entry of the form `Mouse+TiltLeft` goes to
  mouse-watcher.ts instead, which runs a hook only while such a binding exists. The hook always calls the
  next one: Bol listens to the mouse and never takes an event away from the app under the pointer.
- A tilt wheel is not a button. Windows sends it as WM_MOUSEHWHEEL, a delta with no down or up, so it can
  open the bar but could never be the dictation hold key; the thumb buttons and the wheel click are real
  virtual keys and could be, if that is ever wanted.
- **The preview's settings pass is not a check you can rely on.** It hangs partway through the panes on a
  loaded machine, and did so before the Dictionary pane existed (rebuilt from the commit before it, it
  managed no settings pictures at all). The hang is `capturePage()` on the settings window, not the page:
  a throwaway script that drives the same window and only reads from it finishes in seconds, and the same
  script hangs the moment a `capturePage()` is added to it. So read the page; do not photograph it. The bar and the pill are reliable. What does answer "did I break
  Settings" in seconds is a throwaway Electron script that loads `build/windows/settings.html` with the
  real preload, waits for the page's own `ready` on `bol:settings-input`, and then asks the page what it
  drew (`nav button` count, the ids a change added, any console message above a warning). Write the path
  with forward slashes: a Windows one through a shell heredoc loses its backslashes -- `\bol` becomes a
  backspace and "ol" -- `loadFile` then rejects unhandled, and the script hangs looking exactly like the
  bug being hunted.
- Settings is one page with ten panes, not ten windows: the host sends one `config` event and the page
  fills every control from it. Everything saves as you change it, so there is no Save button to forget.
  Values the host cannot know (the installed Windows voices) are read in the renderer instead. The cards
  that need more than the config get an event each: `prompts`, `skills`, `mcp`, `health`, `plan`.
- Anything the brain reads from its environment (effort, model, Chrome, screen access, the working folder)
  only changes with a new brain, so `applyConfig` restarts it; the Instructions are read when a session
  starts, so applying them restarts it too.
- Skills and MCP status are the brain's to report, not the host's to discover: it emits `skills` and
  `mcpStatus` (src/typescript/protocol.ts) and Settings shows whatever arrived last.

Threads is the other half of History. History is everything you have said and where it went; Threads is
what came back -- a reply used to be read out loud once and then gone.

- **It reads what the brain already keeps, and that is why it needed no storage and no protocol event.**
  `thread-archive.ts` mirrors every transcript line Claude Code writes into `~/.bol/threads/<id>.jsonl`
  for its own resume, `threads.jsonl` says which sessions are Bol's and `tasks.jsonl` which tasks a
  conversation started. The two things the window can do to a conversation -- continue it, delete it --
  were already `continue` and `forgetThread` on the brain's stdin. So the window writes nothing but a
  deletion, and the brain is not asked a question it was not already answering.
- **Bol's own copy of a transcript always wins, and here the Mac is wrong.** thread-store.swift takes
  whichever file is bigger; measured on one real conversation on this machine, Claude Code's copy is
  423 KB over 39 lines and holds one turn, while Bol's is 328 KB over 65 lines and holds three. Claude
  Code's lines are fatter -- hook output, encoded command lines -- and its file is the one its own
  `cleanupPeriodDays` shortens and then deletes. Bytes were never what "fuller" meant.
- `transcript.ts` is pure, like `router.ts`, and for a better reason: it is a reader of somebody else's
  file format. Claude Code writes a great deal that is not conversation -- hook attachments, queue
  bookkeeping, latches, subagent chatter -- and the rule is that anything unrecognised is dropped rather
  than guessed at. `transcript.test.ts` is a table over that format, so the day it changes is a failing
  test rather than a window that quietly shows less than was said.
- **A turn is one request and everything that followed it, with the steps folded into one row above the
  reply.** Fourteen tool calls between a question and its answer are not what a conversation is read for
  -- but they are one click away, which is most of why the window exists: "what is going on in there" is
  the question it answers. The interleaving of what Bol said *between* its tools is dropped on purpose; a
  folded row has nowhere to show it.
- **It opens on the newest conversation, not on the newest file.** A task that is still running writes
  after the conversation that started it, so by activity alone the window would open on a background job
  rather than on what was said this morning.
- **The list parses nothing.** A conversation is named for the day it started -- it runs all day across
  topics, so that is the only honest name, and it is what the Mac does -- and a task is named by
  `tasks.jsonl`. Only the first thing asked is read out of each file, from the front, and kept until the
  file's mtime moves. The open transcript is re-read on the same test: the list is bytes and a transcript
  is megabytes, so the page asks for one again only when it has actually changed.
- **The search matches names as you type and what was said a moment later.** A conversation's name and
  its first words are already in the page, so those filter on the keystroke. The words *inside* a
  conversation mean reading every transcript, so that waits 220 ms for typing to stop and happens in the
  main process -- a page that searched them would have megabytes of JSON crossing the bridge per
  keystroke. The page sends the ids it is showing, so a search covers the list and not the hundreds of
  other Claude Code transcripts a working PC has; the searchable text of each file is kept folded until
  its mtime moves, so only the conversation being had now is ever read twice. Tool results are left out
  of it: they are the contents of files, and a word in one would match every conversation that ever read
  it. Typing another letter keeps the previous answer while the new one is read -- more letters can only
  match fewer conversations, so the rows that are going go a moment late instead of every row blinking
  out and back; deleting a letter widens it, and there the old answer is no help. A task matches on its
  own words rather than its parent's, which the Mac does the other way round because a task is a card
  under its thread there and a row of its own here.
- Deleting marks `threads.jsonl` with an `isDeleted` line rather than rewriting it. The index is
  append-only and the brain is appending to it too; rewriting a file something else is writing to is how
  lines get lost. The brain is told first, because it may be the conversation it is talking in.
- The reliable way to check this window is the throwaway Electron script described above for Settings:
  load `build/windows/threads.html` with the real preload, answer its channel with the real reader, and
  then ask the page what it drew. That is how the Mac's "bigger file wins" was caught -- it put one turn
  on screen where the conversation had three.

What it costs is its own pane, because a thing you cannot see the price of is a thing you cannot weigh.

- **The numbers are the model's, never a tariff table here.** `claude -p --output-format json` reports its
  own usage and cost and the brain's result carries the same, so `spend.ts` only writes down what it was
  told. A price list in this repo would be wrong the week the prices change, and wrong silently.
- `spend.jsonl` is its own file rather than a field on a capture. The price is never known when a capture
  is written -- tidy runs mid-dictation, an answer lands long after -- and `captures.jsonl` is the only
  copy of anything said, which is a file to append to and never to go back and rewrite.
- **Input is kept split the way it is billed.** A cached read is a tenth of a fresh token and a cache write
  a quarter more than one, so a single "input" number would hide the one lever that moves the bill:
  whether the prompt in front of the words stayed byte-identical between calls.
- **Every row shows characters sent beside tokens spent, and that ratio is the whole argument.** Measured
  on this machine: a 40-word dictation is about 120 tokens of words and cost 49,403 tokens to tidy, which
  is Claude Code's harness, not the sentence. Trimming the call -- its own system prompt instead of the
  preset, no settings, no MCP servers, none of the tools it was never going to use -- took it to 27,881 at
  a third of the price and 1.7s faster. Ask Claude is the expensive one: 90,000-102,000 tokens and about
  $0.12-$0.15 a turn on Opus 5.5, to answer "ok".
- **Compaction is on the ledger under its own kind.** Bol starts it unasked when a conversation outgrows
  its window, which makes it exactly the kind of spend that would otherwise never be seen.
- **A turn's price is a difference, not a total.** `total_cost_usd` is cumulative over a streaming session,
  and a resumed one opens with everything the process before it spent. `spend_baseline.json` remembers
  where each session had got to, so the first turn after a restart is priced instead of guessed; losing
  that file costs one unpriced turn and nothing else, which is why it is a cache and not the book.

The bar and dictation both end in `router.ts`, which is the only place that knows what Bol does with
something it heard. It is a pure function of the transcript and the capture's measurements -- no audio, no
network, no Electron -- so `bun test src/windows` covers it from a table instead of a microphone. The
routes it does not have yet each become one more case in the order it documents; docs/voice-routing.md is
the plan and explains why the order is that way round.

- Two gates, and the audio one comes first: a transcript can read perfectly well and still be the
  recognizer's guess at a cough. `voice-activity.ts` measures how much of the capture stood above the room.
- What a window has to beat is set by the loud end of the capture, not only the quiet end. A microphone
  with automatic gain sits at almost nothing between sounds while carrying a room well above any absolute
  floor, so a floor-relative threshold counted half of a quiet room as speech and "Mhm." reached the brain
  and cost a turn. Both measurements are in `captures.jsonl` for exactly this reason: set a gate from
  numbers, never from an intuition about what a microphone does.
- **One shortcut, four endings.** `Ending` in main.ts is what a capture is being ended *for*, set by
  whichever button or key ends it: the Talk shortcut again, ✓ and Enter all mean `dictate`, the clipboard
  button means `copy` (the words, nothing done with them), an action button means that route, and ✕ keeps
  nothing. There is no second shortcut and no "which route?" state; a button settles it on the spot.
- **✓ types the words where you were; the clipboard button is the one that only copies.** It was the other
  way round at first, and it was wrong: a tick on a bar full of dictated words reads as "yes, that one",
  and finding them on the clipboard instead of in the box is a second thing to do after having already
  said yes. Copying is the fallback -- for when the window has moved on, or the words are for somewhere
  Bol cannot reach -- so it is the button you have to choose rather than the one under your hand.
- **Only the shortcut ending leaves `chosenAs` null, and that is the whole design.** Null means "take
  the default", and the default path is the one place a command phrase gets a look (step 4). A button
  is a decision and decisions sit at step 2, above the phrases -- so saying "open the hosts file" and
  pressing the clipboard button copies four words rather than running anything.
- ✕ writes the capture to History tagged `discard`, with its text. A capture happens once, and a cross
  pressed by mistake should not be the one way to lose one. Nothing is copied and nothing is pasted.
- **↻ is a false start, and it is not an ending.** The first words of a capture are the ones most often
  wrong -- the shortcut lands before you have started speaking, or you start again mid-sentence -- and
  until this button the only cure was ✕ and a second trigger, which is two deliberate acts to undo half
  a second of mistiming. It drops what has been heard and listens again without the bar leaving the
  screen, so there is no re-trigger and no second window placement.
- **It replaces the recognizer, not just the words on screen.** The session's socket is carrying the audio
  of everything said so far, so clearing `#heard` alone would leave the old words arriving again as the
  next final. `startListening` exists as its own function for exactly this: the bar can start listening
  more than once without closing, and `generation` is bumped there so a token fetch still in flight from
  the capture being replaced cannot start a second session on top of the new one.
- **The microphone is not touched.** `startCapture` in the page is a no-op while a stream is already
  running, so ↻ never tears down `getUserMedia` and asks for it again -- the gap is one cached token,
  and the recognizer's own three-second audio queue covers the socket opening.
- What ↻ drops still goes to History tagged `discard`, the way ✕'s does and for the same reason, with
  `you started again` as the decision's reason so the two can be told apart afterwards.
- ↻ sits to the left of ✓. The three buttons that were there keep their order and ✕ keeps the far
  edge, so no pixel that used to do one thing now does another; ✓ is the one that moves because it is
  the one with a key of its own. Its icon is a stroked arc with a *filled* head -- a stroked chevron
  closes into a knot at 13px against the ring behind it, which the first version of it did.
- All three action buttons go somewhere now. The disabled branch in `drawActions` is kept all the same,
  for the next route: a label arrives before the route behind it does, and a disabled button says "later"
  where a missing one would change the bar's shape under the user the day it lands.
- Which buttons the bar draws is `config.actionButtons`, sent to the page with the rest of the bar's
  `config`. The page draws whatever arrives, so adding a route later is a config value and a label --
  `ACTION_READY` in hud.ts is the list of the ones that go anywhere yet.
- **Task sends the raw transcript, deliberately.** `POST /api/work-items` is Tasker's own ingest seam
  (Sanctum, `IngestWorkItemRequest`, deduped on `(channel, external_id)`), and the app tasker-capture
  already speaks it the same way. Tasker owns the prompt that decides what a note *means* and whether
  it is one task or three, and it runs that on ingest. A shaping pass in Bol would be the same job
  done twice, with the second model working from the first one's guess instead of from what was said.
  So `task.ts` only decides the title (first sentence, cut at a word, never mid-word, because Tasker
  shows it) and keeps the whole transcript in `raw` even when the snippet is cut at 5,000.
- The Tasker token is in `windows.json` like every other setting. It is never logged, never echoed into
  an error, and goes nowhere but the Authorization header -- which is also why the endpoint is one you
  set by hand rather than one that can arrive from anywhere.
- **A request from main goes through `net.fetch`, not Node's `fetch`.** Both reach `https://tasker.test`
  from a bare Electron (measured: 401 and Valet's own CA, ten out of ten, no TLS error), so nothing has
  to be relaxed to talk to a local site -- and yet Node's `fetch` inside *Bol's* main process failed
  every time, in about 120ms, with nothing but the generic "fetch failed". On Electron's own stack, which
  uses the system certificate store and the system proxy, the same request files a task in under two
  seconds. The cause of the Node failure was never named; the stack it happened on is gone instead.
  `whyItFailed` in task.ts walks `error.cause` for the next one, because "fetch failed" on its own
  cannot tell a name that will not resolve from a port with nothing on it from a chain that will not
  verify.
- **Memory is the one route where the raw transcript is not good enough, and the only one that makes a
  model call to fix that.** "um so remember that uh I always want the installer signed" is a thing you
  said; it is not a memory anybody can read back in six weeks. So `memory.ts` makes one Haiku call
  (`claude -p`, the lean flags copied from tidy.ts and for the same reason) and asks for four things: a
  name, a one-line description, a type and the fact.
- **The model shapes the text; the host writes the file.** Haiku is asked for tags and gets nowhere near
  the disk. memory.ts picks the filename, writes the Markdown and appends the pointer to `MEMORY.md`
  itself. That is what keeps the index right when the answer comes back in the wrong shape -- and the
  reason every field has a fallback drawn from what was actually said, so there is no answer, including
  no answer at all, that stops a memory being written. A model that said nothing is logged and the words
  go down as they were spoken, named after their own first line. Nothing here can lose a capture; the
  worst it can do is file one badly, and a badly filed memory can be edited.
- The leash is the opposite shape to tidy's, because nothing is waiting on this one. Thirty seconds, not
  eight -- a cold Claude Code measured 11.5 s for the first call of a session, so tidy's budget would
  have thrown away the first memory every time -- and no length check at all: reshaping a sentence into a
  memory is meant to change its length, which is the one thing tidy refuses.
- **The file shape is Claude Code's, not Bol's.** The brain points its auto-memory at `~/.bol/memory`
  (`autoMemoryDirectory` in src/typescript/session.ts), so a memory Bol writes and one Claude writes are
  the same kind of file in the same index: frontmatter with `name`, `description` and `metadata.type`,
  then the fact in prose. `metadata.source: bol` is the only thing added, so "which of you wrote this"
  has an answer when both have been writing into the same folder.
- `MEMORY.md` is appended to and never rewritten, for the reason `threads.jsonl` is: Claude Code is
  appending to this file too, and rewriting a file something else is writing to is how lines get lost. A
  name already taken becomes `-2`, never an overwrite -- two memories about one thing are two memories,
  and overwriting the first is the one failure this route must not have. memory.test.ts covers the
  shaping and the writing against a temporary folder, never the real ~/.bol.
- `memoryInstruction` is a setting (the Actions pane) because that is what it is: prose saying what is
  worth keeping. The *format* is not a setting -- the four tags are memory.ts's own demand, because it is
  memory.ts that has to read the answer back.
- **Settings can write commands.json, so it is checked against the same schema reading uses**
  (`upsertCommand`, `removeCommand`). A pane that could write a file the reader then refuses would
  take every other command down with it, so the writer parses the draft with `Command`, refuses a
  duplicate name, and only then replaces the file. commands.test.ts covers the destructive cases
  against a temporary file, with electron and paths mocked out -- never the real ~/.bol.
- The Commands editor reads and writes `editing.draft` in place, so changing the kind or having a save
  refused redraws the form without losing what was typed into it. The form stays up until a `commands`
  event comes back with no error, which is the only signal that the save took.
- Speaking into the bar dictates; typing into it (--say, and the tray) asks. The split is about intent:
  you are at a keyboard already, so words typed into Bol are meant for Bol, and words spoken into it are
  meant for wherever you were. Ask Claude is now a button rather than the only way to reach him.
- **The bar dictates by never taking the keyboard, not by handing it back.** It was the other way round
  first — read the foreground, show, take focus, `SetForegroundWindow` back, hide, Ctrl+V — and that
  sequence measured correct in isolation while still failing in use, because every step of it depends on
  a focus change landing when and where it was asked to. Typeless keeps focus in the text box and shows a
  bubble beside it; that is the design, and with it the two orders (click the box then trigger, or
  trigger then click the box) stop being different cases at all.
- `control.activate()` and `wasInFront` survive as the fallback for the one case left: a capture that
  ends with one of Bol's own windows in front, because you opened the bar from the tray or clicked it.
- The paste goes to whatever is in front **when the capture ends** (`pasteTarget`), which with a bar that
  takes no focus is simply the window you were in. Only if Bol itself is in front does the window from
  trigger time stand, and only then is anything handed over.
- The Talk shortcut ends a capture as well as starting one: pressing it while the bar is listening is
  `submit({ as: 'dictate' })` -- and so is Enter, which means the same thing by the same path.
- **Escape and Enter are taken from every other app, and only while the bar is up.** The bar is never
  focusable, so its own `keydown` can never fire for them; the one way these two keys can reach it is
  globalShortcut, and that means taking them from whatever you were typing in. So they are held for as
  little time as possible: Escape for as long as the bar is on screen, because "put this away" should
  work while Bol is thinking or reading an answer out loud, and Enter only while it is actually
  listening -- ending a capture is all Enter means, and a Bol that swallowed the Enter key for the ten
  seconds it spent talking would be worse than one that never had it. `syncBarKeys` is called from
  `setState` and from every place the bar is shown or hidden, and both the taking and the releasing are
  logged, so "why did Escape do nothing" is a question the log answers.
- Shift+Enter is a different accelerator and is never taken, which is what still lets a newline be typed
  into a transcript being fixed by hand. Mid-edit, Escape means "stop fixing it" rather than "throw it
  away": the words were still spoken once.
- Both keys reach the page as a `key` event rather than a keystroke, and join the page's own `keydown`
  in one `onKey` -- one answer per key, rather than two that can drift apart. The host does not submit
  on Enter itself, because the edited transcript lives in the page: it asks the page, and the page sends
  back the words it has.
- `registerHotkeys` opens with `globalShortcut.unregisterAll()`, which takes the bar's two keys with it
  when the bar happens to be up. It forgets them and re-syncs at the end rather than leaving them
  half-held.
- **The control helper's first request costs seconds, not milliseconds** — a PowerShell start and a C#
  compile. `warmControl` pays that at launch, and `readFront` waits longer while the helper has never
  answered (`COLD_WINDOW_BUDGET_MS`). Opening the bar no longer waits on it at all, since there is no
  focus to read before showing; it only matters for the fallback.
- A dictation logs where it aimed and, when they differ, where the keyboard actually was a moment later
  (`paste target:` / `paste landing:`). A paste that goes nowhere looks identical to one that works from
  inside Bol, so these two lines are the only way to tell them apart afterwards.
- **The bar stays up until the words have landed. Hiding it first was what lost them.** A window going
  away makes Windows pick a new foreground, and on a desk with always-on-top overlays -- a launcher,
  another dictation app's status window, the shell itself -- the one it picks is not always the one you
  were typing in. Bol cannot take it back either: `SetForegroundWindow` is refused to a process that is
  not already in front, which is what `Windows would not go back to` in the log means. So the fix is not
  to fight for the focus but never to give it up: paste, then hide. The bar takes no focus and, by the
  time a capture is being delivered, holds no key that can appear in typed text, so its being on screen
  costs the paste nothing.
- `aimAt` is the safety net behind that, for the handover case where Bol did have to call `activate`. It
  checks that the keyboard is where it was aimed, tries once to put it back, and if that fails presses
  nothing at all -- the words are on the clipboard and the bar says so. One re-aim, not a loop: a second
  would be a fight with whatever keeps taking the focus, and the clipboard is the better answer to a
  fight. Bol used to notice the mismatch, log it, and press Ctrl+V regardless, which is how four
  dictations in a row went into a launcher with `dictated:` logged for every one of them.
- The settle is only paid on a handover. A window that never lost the keyboard needs no time to get it
  back, and waiting anyway cost every dictation an eighth of a second for nothing.
- `dictated:` means the keystroke was sent, never that it arrived somewhere useful. Read the
  `paste landing:` lines above it before believing a dictation worked.
- The clipboard is written before anything is pressed, every time (`deliver.ts`). A paste can fail for
  reasons Bol cannot see, and the words were spoken once. Dictation puts the old clipboard back afterwards
  because it typed into the box you were already in; the bar leaves the words on the clipboard, because it
  cannot be as sure its paste landed anywhere.
- A spoken command only beats the default; it never beats what a capture was started for. Hold the
  dictation key and "open the hosts file" is three words you typed, not a command, which is the only way
  dictating those words can work at all.
- `captures.jsonl` is the only copy of anything said. Nothing else in Bol keeps a transcript, and a
  capture cannot be produced a second time, so History reads it rather than a store of its own, Forget
  rewrites the file, and nothing prunes it on a timer.
- `--say` goes through the router too, as a typed capture, so a phrase works from the command line and the
  audio gates stay out of its way. It is also how commands get tested without a microphone — and being
  typed, it asks rather than dictates.

Two Windows traps, both found the hard way, both now guarded:

- **Never `detached: true` to run a command.** On Windows that means DETACHED_PROCESS, the child gets no
  console, and `powershell.exe` then exits 0 having run nothing: no error, no output, no file. It buys
  nothing either, since Windows does not kill a child when its parent goes.
- **A Windows path in JSON needs its backslashes doubled**, and a single one is usually still valid JSON:
  `"C:\bin"` parses to a backspace and "in". `commands.ts` rejects control characters in a path or a
  command line and says so, because the alternative is a command that silently does nothing.

Not built yet: onboarding and an installer -- `bun run build:portable` packages
Bol, it does not install it: no Start menu entry and no file associations. Settings leaves out what
Windows has no equivalent for (the Mac permission rows) and what the host cannot do yet: follow-up
listening, double-tap dictation lock, ducking other apps' audio, and the updater.
