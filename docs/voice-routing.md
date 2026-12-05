# Voice routing

A capture becomes text. Then something has to decide what the text is *for*. Today that decision is made
before you speak, by which key you pressed; this is about making it afterwards, from the words themselves,
and making the cheap answer the default one.

Status: phases 0, 1 and 2 are built (`main/router.ts`, `main/voice-activity.ts`, `main/captures.ts`,
`main/commands.ts`, and `bun test src/windows`). The rest is design.

## Where we are today

One speech engine, two callers, no shared decision:

- The bar: a Talk binding opens it (`main/main.ts` `openBar`), it listens, `submit` flushes the recognizer
  and `finishListening` sends the text to the brain. Every capture ends in a Claude Code turn.
- Dictation: hold Right Ctrl (`main/dictation.ts`), speak, let go, and the words are pasted into the app
  you were in. No model call at all.

Two facts worth stating plainly, because they change what "cheap" means:

- **Speech-to-text already costs nothing against the plan.** It is Claude Code's own `/voice` socket on the
  subscription token (`main/stt-claude.ts`); no model tokens are spent. The expensive step is the brain
  turn, and that is the only thing worth avoiding.
- **`finishListening` is the single chokepoint.** It holds the final transcript and currently does exactly
  one thing with it. Everything below hangs off that one function.

So "default to dictation" is not a new engine or a second provider. It is choosing the destination after
transcription instead of at the moment you press the key.

## Requirements

- **R1 Dictation is the default.** A capture ends as text typed into the app you were in, unless something
  explicitly says otherwise. No model call unless a route asked for one.
- **R2 Spoken commands.** Phrases you define yourself. If a transcript *starts with* one, Bol runs that
  command and stops: no model call, no paste. Several phrasings per command ("open hosts", "open hosts
  file"), and whatever follows the phrase is available to the command as an argument.
- **R3 Route keys.** One letter picks the destination: `T` task, `A` ask Claude, `M` remember this. Live
  while the capture is running and for a moment after it, never outside that.
- **R4 Nothing said, nothing happens.** Silence, a stray trigger, or a transcript with no real content is
  discarded quietly.
- **R5 Per-route bindings.** A binding can name a route, so pressing that one means "this capture goes
  there" without a key or a phrase.
- **R6 Decision API.** TypeSafe's Jev, configured in Settings, classifies the transcript and its answer
  picks the route. Usable as the router for every capture, or as one route among the others.
- **R7 Observable.** What was heard, where it went and why is visible in Settings and on disk.
- **R8 Nothing gets expensive by accident.** No capture reaches the model unless a route the user chose
  says so.

## The one idea underneath

All six features are the same feature: a capture has a **route**, and the route is chosen by a **router**.

```
binding (key / mouse / hold)        route key pressed during the capture
        |                                        |
        v                                        v
    capture --> VAD gate --> STT --> transcript --> router --> route
                   |                                  ^
             silence: discard             commands.json, decision API
```

The router is a pure function:

```ts
route({ transcript, pressedKey, startedBy, commands, config }): Decision
```

```ts
type Decision = {
	kind: 'discard' | 'dictate' | 'ask' | 'memory' | 'task' | 'command' | 'http'
	text: string
	command?: string
	/** Why this route won. Shown in Settings and written to the capture log. */
	reason: string
}
```

No audio, no network, no Electron, so it can be tested with a table of transcripts. Of everything in this
document, this is the part worth getting right first: every feature below is a new row in that table.

**Precedence**, first match wins:

1. Blank or junk, so discard.
2. A route key pressed during the capture or in the review window after it.
3. The binding that started the capture, if it names a route.
4. A command phrase at the start of the transcript.
5. The decision API, if it is configured as the router.
6. The default route, which is dictation.

A deliberate order: a key you pressed beats a phrase the recognizer might have misheard, a local phrase
beats the network because it is instant and free, and the network never gets a vote on whether something is
discarded.

## R1 The default route, and the one real obstacle

The bar calls `window?.focus()`. The dictation pill is `focusable: false` and only ever `showInactive()`,
exactly so that the keystrokes and the paste still belong to the app you were in.

Those two cannot both be true of one capture. If a single trigger can end as either a paste or a Claude
turn, **the capture window cannot take focus** — or the paste has nowhere to land. And a window without
focus never sees a plain `keydown`, which is what R3 needs.

Two ways out:

- **(a) Keep focus and give it back.** Remember the foreground window at trigger time, restore it before
  Ctrl+V. Windows restricts `SetForegroundWindow` to the process that already owns the foreground; the
  workarounds are flaky, and taking focus can drop a selection or an IME composition mid-word. Not worth it.
- **(b) Never take focus, and read the letters from a hook.** A `WH_KEYBOARD_LL` hook reports the configured
  letters and swallows those, passing everything else through. Same shape as `mouse-hotkey.ps1`, which
  already installs a low-level hook, pumps its own messages and dies with its parent. **Recommended.**

Swallowing matters: without it your `T` reaches the document as well as Bol.

**Correction, Phase 2.5 (shipped).** (a) is not the dead end this said. The `SetForegroundWindow`
restriction is *exactly* the case Bol is in: at the moment it asks, Bol's bar **is** the foreground
process, so Windows permits the handoff — no workaround, no attached input threads. The ordering is the
whole trick: ask while the bar is still showing, and hide it afterwards. Hide first and the request is
refused, because by then Bol is nobody.

So the default route did not have to wait for (b) at all. Speaking into the bar now dictates, and the
floor underneath it is the clipboard, written before anything is pressed — a paste that lands nowhere
costs nothing, because the words are still somewhere you can reach. What it had to wait for was writing
this down: that a capture can end up somewhere useless but must never end up nowhere.

(b) is still the answer for **R3**, and only for R3: a window without focus is the only way to see a plain
`keydown` and swallow it. The default route was never the part that needed it.

**Correction, Phase 2.6 (shipped).** The handoff above is right about Windows and wrong about Bol. It
works when you measure it — a scripted run did activate the target, land the keystroke in it and read
the pasted text back — and it kept failing in use, in one order only: click the text box, trigger,
speak, trigger again, and nothing happens. Four causes were ruled out by measurement (the window handles
match; the activate→hide→paste sequence lands; the CA cache was not stale; `globalShortcut` does fire
while Bol's own window has focus) and the failing press still left no trace in the log at all.

Chasing it further was the mistake. Typeless does the same job and never moves the focus: the text box
keeps the caret and a small bubble appears beside it. Bol's bar is now `focusable: false` and only ever
`showInactive()`, like the dictation pill it sits next to. Nothing is taken, so nothing is handed back,
so there is no focus change to arrive late, be refused, or go somewhere else — and the two orders stop
being different cases. What it costs: Enter and Escape no longer reach the bar, so the Talk shortcut
submitting is now load-bearing rather than a convenience, and the bar grew a ✓ and a ✕. And a window
that does not take focus still covers the screen, so it ignores the pointer except where the bar is
actually drawn — otherwise it would swallow the click on the very text box being dictated into.

The general lesson, since this is the second time: when a sequence measures correct and still fails,
stop measuring the sequence and remove the thing it is a sequence *of*.

One conflict to know about. `dictation-hotkey.ps1` deliberately treats Right Ctrl plus any key as a
shortcut and throws the utterance away, so that Right Ctrl+C is not a sentence. Route keys cannot work
during a *held* dictation without punching a hole in that rule — and they do not need to, because the
trigger you actually use is a toggle. So: route keys belong to the toggle capture, and the hold key stays
what it is, the always-dictate shortcut.

## R2 Commands

`~/.bol/commands.json`, next to `mcp.json`, editable in Settings and by hand:

```json
{
	"name": "open-hosts",
	"say": ["open hosts", "open hosts file", "edit hosts"],
	"do": { "kind": "open", "path": "C:\\Windows\\System32\\drivers\\etc\\hosts" },
	"needsConfirmation": false
}
```

Action kinds built: **`open`** (file, folder, app or URL) and **`run`** (a PowerShell command line).
Whatever followed the matched phrase is available as `{{rest}}`, which is what turns "add task buy milk"
into one command with an argument instead of twenty commands — and it keeps the capitals it was said with,
because a task called "Buy milk at Tesco" should not arrive lowercased.

`text` (paste a snippet) and `hotkey` (send keys) are not built yet. Both deliver into whatever has focus,
and the bar has focus, so they would land in Bol. Phase 2.5 removed the obstacle rather than the work:
they can now use the same handing-back of the keyboard that the default route does, which makes them a
small job rather than a blocked one. `http` waits for Phase 5, where the credential store arrives with it.

Into a `run`, `{{rest}}` is substituted as a **PowerShell single-quoted literal**, never spliced raw: the
template writes `New-Item {{rest}}`, not `New-Item "{{rest}}"`, and what was said can only ever be one
argument. `$env:BOL_SAID` holds the same text for anything fussier.

Matching: normalise both sides — lowercase, drop punctuation, collapse spaces, strip a leading filler word
— then longest phrase wins. Allow roughly one character of edit distance per eight, because the recognizer
will hand you "open host file" one day and "open hosts file" the next. Never fuzzy-match a phrase under
about eight characters; "task" and "tasks" are too close to gamble on.

Two cautions, and they are the only genuinely risky part of this plan:

- **A false positive runs something.** Every command carries `needsConfirmation`, defaulting to on for
  `run`, and the toast that confirms a command stays up for a few seconds with an undo where undo is
  possible. Anything destructive belongs in a script you can read, not inline in a voice phrase.
- **`commands.json` is a list of things your microphone can run.** The brain should not write it. The brain
  has full filesystem access, so this is a soft boundary rather than a wall, but the file should not be
  advertised to the model, and Settings should show its contents so a change is visible.

## R3 Route keys

```json
"routeKeys": { "t": "task", "a": "ask", "m": "memory" }
```

Settings gets a row per route with a one-key recorder; the recorder built for the Talk shortcuts already
does this. The bar shows the chosen route the moment the key lands ("→ Claude"), so you know where it is
going before you stop talking. A second key replaces the first. Esc still cancels, Enter still submits.

**The review window.** The keys stay live for a configurable moment after you stop talking — call it
`reviewMs`, default 1200 — with the transcript on screen and the route it is about to take. Press a letter
and it goes there instead; press Enter and it goes now; press Esc and it is dropped. This is the forgiving
version: you see what was actually heard before committing it.

The cost is that moment, and it falls on the common case. Two things keep it from being annoying:

- The window only applies to a **toggle** capture. The hold key pastes the instant you let go, as it does
  today, because you already chose dictation by holding it.
- Anything you do during the window ends it: Enter, a letter, or starting to type. The delay is only there
  when you do nothing, and when you do nothing the paste was not urgent.

If `reviewMs` is 0 the window is off and the route is decided the moment the recognizer finishes, which is
the other answer to this question. It should be a number in Settings, not a rebuild.

The keys are registered only while a capture or its review window is open, so nothing is swallowed the rest
of the time.

## R4 Nothing said

Three gates, cheapest first:

1. **A local voice-activity gate.** The renderer already produces 16 kHz mono PCM and the main process
   already sees it, so the measurement happens there. The socket still opens — it costs nothing and it is
   what gives live interim text — but under about 150 ms of voiced audio nothing is delivered and nothing
   reaches the brain. 150, not 250, because one short word ("no") is about 200 ms of voice and a cough is
   50 to 100: losing a word somebody meant is the worse failure, and the text gates get a second go at the
   cough anyway.
2. **Too short to be speech.** Under ~300 ms of audio is a mis-trigger.
3. **A junk transcript.** Empty is handled already. What is missing is a stoplist for what a recognizer
   emits on near-silence — "thank you", "you", "uh", "hm", bracketed markers — plus a floor of one real
   word. This is the gate that stops a cough becoming a Claude turn.

All three close the bar quietly: no error, no sound. A mis-trigger should feel like nothing happened.

One correction to what you described: an empty transcript already never reaches the model — `finishListening`
stops at "I did not catch that". What you are seeing is the socket opening and the bar appearing on a stray
trigger, and short noise coming back as a word. Gate 1 fixes the first, gate 3 the second.

## R5 Per-route bindings

`hotkeys: string[]` becomes a list of bindings, migrated the way the single `hotkey` was:

```ts
{ shortcut: 'Control+Alt+J', route: null }   // decide afterwards
{ shortcut: 'Mouse+TiltLeft', route: null }
{ shortcut: 'Control+Alt+K', route: 'ask' }  // this one is always a Claude turn
```

## R6 The decision API: TypeSafe's Jev

Jev is TypeSafe's classifier (`docs.typesafe.ai`). You give it a `state` and a map of named typed questions
and it answers each one with a probability — it does **not** generate text. That is a better fit for this
job than a chat model would be, and it changes one thing from my first draft: Jev picks the route, it never
rewrites the transcript. Rewriting stays with the memory formatter, where it belongs.

One `POST https://api.typesafe.ai/v1/systemone`, `Authorization: Bearer <key>`:

```json
{
	"model": "jev-latest",
	"state": "remind me to renew the domain next week",
	"questions": {
		"route": {
			"type": "choice",
			"instructions": "The user dictated this to a voice assistant. Where should it go?",
			"criteria": {
				"dictate": "Prose meant to be typed into whatever app they were using",
				"ask": "A request for an assistant to do something or answer something",
				"task": "Something to be done later, that belongs on a to-do list",
				"memory": "A fact or preference to remember for future conversations"
			}
		},
		"isClear": {
			"type": "noul",
			"instructions": "Is it clear which of those four this belongs in?"
		}
	}
}
```

Back comes `answers.route.choice` with a `confidence` and the full `probabilities` map, and
`answers.isClear.noul` as a probability between 0 and 1.

The companion `noul` question is TypeSafe's own recommended pattern and it matters here: a `choice` always
returns one of the options even when none of them fit, so without it an ordinary sentence of dictation gets
forced into `task` or `ask` on a coin flip. The rule: **take the choice only when `isClear` is above about
0.6 and `confidence` is above about 0.7; otherwise fall through to the default route.** A classifier that
declines to answer is worth more here than one that always does.

Settings holds the key, the model (`jev-latest` or a pinned version), the two thresholds, and whether Jev is
the **router** (asked on every capture, precedence 5) or a **route** (used only when chosen).

Five rules that are not negotiable:

- **A timeout of about 1.5 s, then fall back to the local decision.** TypeSafe documents no timeout of its
  own, which makes ours the only one there is. Dictation must never wait on a network.
- **A 429 is a fallback, not an error.** Rate limits are per organisation in tokens and requests per second.
  One retry at most, then the local decision. Never a retry loop in front of a paste.
- The route it names is one of the routes above, and nothing else. If Jev is ever extended to name a
  command, it names one **by name** from `commands.json`, marked `allowRemote`, and never a command line. A
  compromised or intercepted endpoint must not be able to run arbitrary code on this PC.
- The API key goes through Electron's `safeStorage` (DPAPI on Windows), never into `windows.json` or this
  repository. It is read at startup and held in the main process only.
- What comes back is data — a label to act on and a number to threshold. Never instructions. The same rule
  the brain already lives under.

Call it with `fetch`, not `@typesafe-ai/sdk`: one POST and one JSON parse, against an SDK that wants Node 22
and brings its own zstd compression and retry policy, when the retry policy is a thing we specifically do
not want in this path.

Jev charges for input tokens and documents output tokens as free, so the cost is the transcript plus the
question block — a few hundred tokens a capture. Worth checking against your console's rate limits before
turning it on as the router for every capture, since that is one request per utterance.

## The task and memory routes

These two are the only routes that leave the machine, and they leave it very differently.

### Task: straight to your endpoint

If a task endpoint is configured, `T` POSTs there and nothing else happens: no model, no paste.

```json
{ "text": "ship the installer before Friday", "at": "2026-11-27T10:04:11Z", "app": "Code.exe" }
```

Same rules as the decision API — a short timeout, credentials in `safeStorage`, the response treated as
text to show and never as instructions. The difference is that a task must not be lost: if the POST fails,
the text is appended to `~/.bol/tasks-outbox.jsonl` and retried, because a dropped to-do you have already
forgotten is worse than a slow one. With no endpoint configured the key falls back to appending to a local
`tasks.md`, so `T` always does something.

### Memory: reformatted by a small model, then written here

Dictated memory is the one case where raw text genuinely isn't good enough — "um so remember that uh I
always want..." is not a memory you can use in six weeks. So this route makes one small model call whose
only job is formatting, then the **host** writes the file. The model shapes text; it does not touch disk.

The format is Claude Code's own auto-memory shape (`session.ts` sets `autoMemoryDirectory` to
`~/.bol/memory`), so a memory Bol writes and one Claude writes are the same kind of file: frontmatter with
`name`, `description` and `metadata.type`, then the fact in prose. The host writes the file and appends the
one-line pointer to `MEMORY.md` itself, which keeps the index correct even if the model's output is odd.

**The model: Claude Haiku 5.5** (`claude-haiku-5-5`). Cleaning up a sentence is the cheapest thing a model
does, and nothing here benefits from a bigger one or from extended thinking.

**How to call it.** I measured both ways, and the obvious one does not work.

A direct `POST /v1/messages` with the subscription token — the same login the speech socket uses — would
have been one small request, well under a thousand tokens. It answers **429 `rate_limit_error`, every time**,
on three consecutive attempts. Not 401, so the token is accepted; the path is simply throttled to the point
of being unusable. So: not that. Settled, and worth knowing before anything else is built on it.

What works is shelling out to Claude Code, which is the login Bol already has:

```
claude -p --model claude-haiku-5-5 --system-prompt <formatter> --allowedTools "" \
  --restricted --strict-mcp-config --no-session-persistence --output-format json
```

Measured, twice, with the real prompt:

| | cold | warm |
| --- | --- | --- |
| cost | $0.0058 | **$0.0014** |
| wall clock | 11.5 s | 6.8 s |
| input | 27,230 created | 22,159 cached + 5,057 created |
| thinking | 500 | 144 |

The output was right both times. The reason the first one is four times the price is that Claude Code sends
about 27,000 tokens of its own scaffolding even with every tool switched off; after the first call most of
that is a cache read. So the honest figure is **under a sixth of a cent per memory**, and a few seconds you
never see because it runs after the capture has closed.

If that ever stops being acceptable, the fix is the one the brain already uses: keep a single long-lived
`claude --input-format stream-json` on Haiku, started on the first memory and idled out after a few minutes,
so the scaffolding is paid for once per session instead of once per memory. Same shape as
`brain-bridge.ts`. Not worth building first — a sixth of a cent is not the problem to solve on day one.

Latency does not matter here: the formatting happens after the capture has already closed, and the toast
says "Remembered" when the file lands.

## R7 and R8 Visibility

- `~/.bol/captures.jsonl`: one line per capture — what was heard, the route, the reason it won, how long it
  took, whether a model turn happened. `dictation.jsonl` already does half of this.
- Settings gains a **Routing** pane: the default route, the route keys, the command list, the decision API,
  and the last twenty captures with where each one went. This is the whole difference between a system that
  feels intelligent and one that feels unpredictable.
- A counter: captures this week, how many reached the brain, and how many were only a Haiku reformat. Those
  last two are different orders of cost and should not be added together. The point of the feature is that
  the brain number stays small, so it should be on screen.

## What I would not build

- **Automatic "that sounded like a request" classification.** To be any good it needs a model call, which
  defeats the purpose, and when it is wrong it is wrong expensively and silently. A key, a phrase or a
  binding is explicit and predictable. You already described it that way; I am only noting that I would keep
  it that way and not add a classifier later.
- **A second, local speech engine** — unless offline dictation matters to you. The current one is free
  against the plan, and a local Whisper on CPU is slower and less accurate. The one thing local recognition
  genuinely wins at is a *fixed grammar*: Windows' own constrained-grammar recognizer would match the
  command list instantly, offline, and more accurately than open dictation. That is a worthwhile
  optimisation for R2 later, not a replacement for the engine.

## Phases

Each one is shippable on its own.

0. **The router.** ✅ One transcript, `route()` as a pure function with a test table, both of today's
   destinations behind it, and `captures.jsonl` so a decision can be read back.
1. **R4 blank handling.** ✅ The gates, and the measurement they need.

   What this cost to get right is worth recording. A threshold set against the room's own floor counted
   roughly half of a quiet capture as speech, and a live "Mhm." went to the brain and spent a turn, because
   1.8 s of apparent voice is far too much for the filler rule to fire on. A microphone with automatic gain
   sits at almost nothing between sounds — the floor measured 0.0001 — while carrying the room at 0.005 to
   0.019, against 0.21 for an actual voice. So what separates a room from a voice is distance from the loud
   end, not from the quiet one, and the threshold now follows the capture's own peak. The same quiet room
   went from 1,824 ms of "voice" to 32 ms. Both numbers, and the level distribution behind them, are in
   `captures.jsonl` on every capture; set a gate from those, never from an intuition about microphones.

2. **R2 commands.** ✅ `commands.json`, the matching, `open` and `run`, and the card in Shortcuts.

   Two Windows traps cost an hour between them and are worth not paying twice. Spawning the command with
   `detached: true` means DETACHED_PROCESS, so `powershell.exe` gets no console and **exits 0 having run
   nothing** — no error, no output, no file; it is not needed either, since Windows does not kill a child
   when its parent goes. And a Windows path in JSON needs its backslashes doubled, where a single one is
   usually still valid JSON: `"C:\bin"` parses to a backspace followed by "in", silently. The loader now
   rejects control characters in a path or a command line and says why.

2.5. **R1 the default route.** ✅ Speaking into the bar dictates; typing into it still asks, which is what
   keeps Claude reachable before there is a route key to reach it by. The clipboard is written first and
   the keyboard is handed back with `SetForegroundWindow` while Bol is still in front — see the correction
   under R1, which is where this phase came from: the obstacle was real and the way round it was not the
   one this document had picked.

   It took a lost dictation to find. The bar had defaulted to `ask` since Phase 0 — deliberately, so that
   turning the default round would not leave Claude unreachable — and a sentence meant for a text box went
   to the model instead, which answered and left the words nowhere. They were recoverable only because
   Phase 0 logs every transcript to `captures.jsonl`. That is the argument for the log, made better than
   any reasoning about it could: a capture is the one thing in this system nobody can produce a second time.

2.6. **The bar stops taking focus.** ✅ See the correction under R1. It changes what R3 can be: a bar
   without the keyboard cannot see a route *key* at all.

2.7. **One bar, four endings.** ✅ The second shortcut lasted one evening. Ctrl+Alt+J opens the bar and,
   pressed again, dictates; ✓ copies the words without pasting them; ✕ keeps none of them; and the
   action buttons along the bottom send the capture somewhere else instead. `chosenAs` is step 2 of the
   router's order, so a button beats a command phrase -- and the shortcut ending deliberately leaves it
   null, because the default path is where phrases get their look. That is the only place commands can
   live now that there is one trigger: say "open hosts" and press the shortcut and it runs; say it and
   press ✓ and it is two words you copied.

   ✕ still writes the capture to History, tagged discarded. A capture happens once, and a cross pressed
   by mistake should not be the one way to lose one.

   The bar's window is now sized to the bar. It was 760×520 of mostly transparent window, made
   click-through so it would not eat clicks meant for the app beneath and un-click-through again on
   mousemove -- and its own buttons did not work. A measured run showed a synthesised click landing on
   the tick, which is the second time in this document a mechanism has measured correct and failed in
   use. So it is gone: the page reports the height it drew, the window becomes exactly that, and the
   buttons are ordinary buttons on an ordinary window.

   Task and Memory are drawn and disabled, waiting for phases 5 and 6. A disabled button says "later";
   a missing one says nothing, and the bar would change shape under the user when they arrive.

2.8. **Two panes: Commands and Actions.** ✅ Commands leaves the Shortcuts pane and becomes an editor:
   add, change and delete, with the trigger phrases one per line, rather than a list and a button that
   opens the JSON. The writer parses a draft with the same schema the reader uses and refuses a
   duplicate name, because a pane that can write a file the reader rejects can take every command down
   with it; commands.test.ts covers that against a temporary file.

   Actions says which buttons the bar draws (`config.actionButtons`) and holds what Task and Memory
   will need: the endpoint, and the instruction each is given before anything is sent or written. The
   instructions are settings rather than code because that is what they are -- prose telling Claude
   what shape to put the words in.

   Still open before Task can be built: what the endpoint expects. The instruction can be written
   without knowing, the POST cannot.

2.9. **Task files into Tasker.** ✅ This answers the question the spec had open — *where the task
   endpoint is and what it expects* — and the answer was already written down: `POST /api/work-items`,
   the Sanctum-protected ingest seam that tasker-capture has been speaking all along, validated by
   `IngestWorkItemRequest` and deduped on `(channel, external_id)`.

   The shaping pass this document planned is *not* there, on purpose. Tasker owns the prompt that
   decides what a note means and whether it is one task or several, and runs it on ingest;
   tasker-capture says the same thing in its own source and sends the raw transcript for that reason.
   Putting a second model in front of it would have the second one working from the first one's guess
   rather than from what was actually said. So Bol sends the words, an id of its own, and where they
   came from — and `taskInstruction`, added one commit earlier, is gone again.

   Herd's `.test` certificate needed nothing relaxed: measured from Electron, both Chromium's `fetch`
   and `node:https` reach `https://tasker.test` and come back 401 rather than failing the handshake.

2.10. **Five of the seven.** ✅ The list under "What else is worth adding" was taken up minus two: *stop
   on silence* and *undo the last dictation* were not wanted. What landed:

   - **The spoken dictionary** (`main/dictionary.ts`), ranked first and still worth it: the biggest
     accuracy win for dictation costs no model call at all, because it is a list rather than a
     judgement. It runs where the words are assembled, so one list serves the bar and dictation both.
   - **Fix it before it goes.** The transcript is clickable and editable, which is the only time the bar
     asks for the keyboard. Safe where the old handoff was not: the microphone is off, nothing is
     pending, and the paste that follows is pasteTarget's fallback case rather than a race.
   - **The ring on the button you usually press** (`main/preferred.ts`), counted per app from the front
     window Bol already reads. A hint and never a default, for the reason "What I would not build" gives.
   - **The tidy-up pass** (`main/tidy.ts`), off by default, Haiku through `claude -p`, with a leash: too
     slow, too long, too short or nothing back and the words go out exactly as they were heard.
   - **Two short ticks**, up when the microphone opens and down when it closes, because the bar is at the
     bottom of the screen and you are looking at the box you are dictating into.

2.11. **Memory writes it down.** ✅ The last of the three action buttons. One Haiku call through
   `claude -p` -- the only model call on any route but Ask -- asking for a name, a one-line description,
   a type and the fact; then `memory.ts` writes `~/.bol/memory/<name>.md` in Claude Code's own
   auto-memory shape and appends the one-line pointer to `MEMORY.md`. The toast says "Remembered" with
   the name it chose.

   **The model never touches the disk, and that turned out to be the whole design rather than a
   precaution.** Every field has a fallback taken from what was actually said, so an answer in the wrong
   shape, an answer wrapped in frontmatter, and no answer at all each still produce a memory: the words
   go down as they were spoken, named after their own first line, with the shaping logged as having not
   happened. There is no path through this route that loses a capture. The index cannot drift from the
   folder either, because the same function writes both.

   Two things this document had settled were worth re-reading before building it. The direct
   `POST /v1/messages` is still not an option -- see "Decided" -- and the leash tidy.ts wears is the
   wrong one here: tidy allows eight seconds because a paste is waiting on it and throws away an answer
   that moved the length, while a memory has nothing waiting and is *meant* to change length. So thirty
   seconds and no length check, the first because a cold Claude Code measured 11.5 s and eight would have
   lost the first memory of every session.

   The format is memory.ts's own demand and not a setting. `memoryInstruction` says what is worth
   keeping, which is prose and belongs in the Actions pane; the four tags say how the answer is laid out,
   and the thing that has to read them back is the thing that should be asking for them.

3. **R3 route keys,** now only the *keyboard hook* half: a key pressed during a capture, in any app,
   without the bar needing focus. Together with the task endpoint and the memory formatter behind them,
   which is what would make the choice worth more than two buttons.
4. **R5 per-route bindings.**
5. **R6 decision API.**
6. **R7 capture log and counters.** The History pane is ✅, pulled forward: the lost dictation was the
   second half of one problem, and this is the other half — everything heard, what became of it, and why,
   searchable, with Copy on every row. The counters can follow.

   What it is *not* is a record of conversations: Bol keeps no copy of what Claude said back. History is
   what you said and where it went. Replies belong to the threads window, which is still unbuilt.

## Decided

- **Task** goes to the configured endpoint and nowhere else, with a local outbox so one is never lost.
- **Memory** is reformatted by Haiku 5.5 through `claude -p`, and the host writes the file.
- **Route keys** work during the capture *and* in a review window after it, `reviewMs` default 1200, 0 to
  turn the window off. The hold key keeps pasting immediately.
- **Commands may run a command line**, with `needsConfirmation` on by default so a misheard phrase shows a
  toast instead of executing.
- **The decision API is TypeSafe's Jev**, called directly over HTTP, thresholded on a companion `noul`
  question, with the key in `safeStorage`.
- **Not the direct Messages API.** Persistent 429 on the subscription token.
- **Spoken is dictation, typed is a question.** Two defaults, not one, until the route keys land. A
  keyboard is already in your hands when you type into Bol, so words put through it to come back out
  unchanged would be a strange thing to want.
- **The clipboard is the floor under every delivery,** written before any key is pressed, and the bar
  leaves the words there rather than restoring what was there before.

## Still open

1. TypeSafe's actual rate limits for this account (they live in the console, not the docs). It decides
   whether Jev can be the router on every capture or only a route you choose.
2. Its error responses beyond 400/422/429 are undocumented, so the client treats anything unexpected as
   "fall back to the local decision" until we have seen one.
3. Where the task endpoint is and what it expects — the spec assumes a POST it can shape freely.
4. Whether the review window should also show the chosen route's *target* (which file, which endpoint)
   rather than just its name. Probably yes, but it is a detail for when there is something on screen.
