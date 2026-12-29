# pi-optmem

[OptMem](https://github.com/VictorTaelin/OptMem) permanent memory for Pi. It bundles a TypeScript port of OptMem, so installing the extension is the whole setup: no `python3`, no `curl | sh`.

## Install

```bash
pi install npm:@krzyzanowskim/pi-optmem
pi install git:github.com/krzyzanowskim/pi-optmem   # from git
pi install ./pi-optmem                              # from a local checkout
pi -e npm:@krzyzanowskim/pi-optmem                  # try once without installing
```

## What it does

Memory lives in two stores so projects don't mix:

- **Global** (`~/.optmem/memory`, or `$MEMORY_DIR` if set): your preferences and cross-project facts. Loaded in every project.
- **Project** (`~/.optmem/projects/<slug>-<hash>`): facts about one project, keyed by the nearest git root above the session cwd (or the cwd itself outside git). Loaded only there.

At session start the extension runs `memo wake` on both stores and adds both snapshots to the system prompt, so they survive compaction. The snapshots stay fixed between refreshes to keep the prompt cache warm. They refresh at session start, after compaction, after `import` or `config` changes, and when you run `/optmem`. Notes saved mid-session sit in the transcript until then.

The agent gets a `memo` tool instead of shelling out: `wake`, `note`, `nap`, `recall`, `zoom`, `forget`, `config`, and `import`, with an optional `scope` (`"project"` by default, or `"global"`). Tool calls render as one line (`noted #41`, `compressed 0-15`); expand them for full output. Two `scope` exceptions:

- `note` without `scope` still goes to project memory, unless the line is clearly a general user rule or preference (like `User rule: …` or `User prefers …`) that doesn't mention the project name or path. Those are rerouted to global.
- `recall` without `scope` searches both stores.

### Background work in the TUI

In the interactive TUI, the extension makes nested model calls between runs. Both use a small, cheap model if you pick one (see Settings):

- **Auto-note**: after a settled exchange, it may save one more memory line, classified by the model as `GLOBAL:` (cross-project) or `PROJECT:` (project-specific). Each save updates the status line (`optmem: noted #412 "…"`, or `noted global #…` for global notes) and appears under `Auto-noted this session` in `/optmem`.
- **Auto-compress**: it handles pending compressions in both stores, up to 32 per store per idle stretch, and pauses while a run is active. You don't get interrupted with compression prompts. If a model call fails, pending compressions are offered to the agent on its next run and background compression retries on later idle stretches.

In print and RPC modes neither job runs in the background; the agent does compressions itself.

## Settings

| Environment | `/optmem` | Default |
|---|---|---|
| `PI_OPTMEM_AUTONOTE=0` | `autonote on\|off` | on |
| `PI_OPTMEM_AUTONAP=0` | `autonap on\|off` | on |
| `PI_OPTMEM_MODEL=provider/model-id` | `model provider/model-id\|default` | the session model |

Environment variables set the defaults; `/optmem` overrides them for the session. Running `/optmem autonote` or `/optmem autonap` with no argument toggles the switch.

Other `/optmem` commands:

- `/optmem` shows both stores, their sizes, the switches, and this session's auto-notes, and re-reads memory.
- `/optmem recall <regex>` searches both stores.
- `/optmem config WAKE_LINES=300` changes the project store's sizes; `/optmem config global WAKE_LINES=300` changes the global store's. The default is 96 lines (about 8k tokens), and every line goes into every prompt.

Both stores are created on first use.

## The port

`memo.ts` is a TypeScript port of upstream OptMem at commit `f5b6a24a59b4` (`memo` is unchanged on upstream `main` at `1fb164c`). It uses the same fixed-width record format, so the Python original and this port can read the same store.

Differences from the Python script:

- **Locking**: Python uses `fcntl.flock` (`msvcrt` on Windows); Node has no `flock`, so this port uses an atomic `mkdir` lock. The two locks don't interlock. Don't run the Python script and a Pi session on the same store at the same time; sequential use is fine.
- **Regex**: `recall` takes a JavaScript regex, so Python-only syntax like `(?i)` or `(?P<name>…)` fails. Searches are case-insensitive either way.
- **Messages**: they name the tool `memo` instead of a script path, and `memo init` doesn't print an `AGENTS.md` block because the extension injects the instructions itself.

You can also run `memo.ts` standalone:

```bash
node memo.ts wake
```

That needs Node 22.18+ or 23.6+ to run TypeScript directly (on Node 22.6–22.17, add `--experimental-strip-types`).

Don't edit anything inside the memory directories; `memo` manages them. Parallel Pi sessions in the same project share that project's store and the global store. Subagents must not run `memo` (the injected instructions already tell them so).

## License

The original code in this package (`index.ts` and tests) is MIT; see `LICENSE`. Upstream OptMem has no license, so none is granted here for `memo.ts`. It is included with attribution to Victor Taelin.
