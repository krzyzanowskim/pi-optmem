# pi-optmem

[OptMem](https://github.com/VictorTaelin/OptMem) as a Pi extension. OptMem is Victor Taelin's permanent memory for AI agents; this package ships a TypeScript port, so installing the extension is the only setup. No python3, no `curl | sh`.

## Install

```bash
pi install npm:@krzyzanowskim/pi-optmem
pi install git:github.com/krzyzanowskim/pi-optmem   # from git; a local checkout: pi install ./pi-optmem
pi -e npm:@krzyzanowskim/pi-optmem                  # try once without installing
```

## What it does

It keeps two stores so unrelated projects don't mix:

- **Global** (`~/.optmem/memory`, or `$MEMORY_DIR` if set): user preferences and cross-project facts, injected in every project.
- **Project** (`~/.optmem/projects/<slug>-<hash>`): scoped to the nearest git root above the session cwd (or cwd itself outside git), injected only in that project.

At session start it runs `memo wake` on both stores and puts both snapshots into the system prompt of every run, so they survive compaction. Snapshots stay fixed for the session (so the prompt cache holds) and are re-read after compaction or with `/optmem`; notes taken mid-session are in the transcript meanwhile. It registers a `memo` tool the agent uses instead of bash: `wake`, `note`, `nap`, `recall`, `zoom`, `forget`, `config`, `import`, with an optional `scope` (`"project"` default, or `"global"`). An unscoped `note` that is clearly a general user rule/preference ("User rule: …", "User prefers …") and doesn't mention the project name or path is routed to global; `recall` without `scope` searches both stores. Each call is drawn as one line (`noted #41`, `compressed 0-15`); expand it for the full output.

In the interactive TUI, the extension also works between runs, with a nested model call:

- **Auto-note**: after each settled exchange it may save one more memory line, classified by the model into `GLOBAL:` (cross-project preference) or `PROJECT:` (project fact) and written to that store. The log is append-only, so each one shows in the status line (`optmem: noted #412 "…"`) and in `/optmem`.
- **Auto-compress**: it does the compressions notes make due in both stores, up to 32 per store per idle stretch, pausing when you start a run. The agent is no longer interrupted for them, unless the model call fails; then the agent does them until the next attempt succeeds. In print and RPC modes the agent does them, as upstream intends.

## Settings

| Environment | `/optmem` | Default |
|---|---|---|
| `PI_OPTMEM_AUTONOTE=0` | `autonote on\|off` | on |
| `PI_OPTMEM_AUTONAP=0` | `autonap on\|off` | on |
| `PI_OPTMEM_MODEL=provider/model-id` | `model provider/model-id\|default` | the session model |

Environment variables set the defaults; `/optmem` switches last for the session. A small, cheap model is enough for both jobs.

`/optmem` alone shows both stores, their sizes, the switches and this session's auto-notes, and re-reads the memory. `/optmem recall <regex>` searches both stores. `/optmem config WAKE_LINES=300` changes sizes on the project store (`/optmem config global WAKE_LINES=300` for the global store); 96 lines is about 8k tokens, and every line goes into every prompt.

Both stores are created on first use.

## The port

`memo.ts` is a TypeScript port of upstream OptMem (commit `f5b6a24a59b4`; `memo` is unchanged through upstream `main` at `1fb164c`) with the same fixed-width record format, so both implementations can read one store. Differences:

- Locking: the Python original uses `fcntl.flock` (`msvcrt` on Windows); Node has no flock, so this port locks with an atomic mkdir. The two locks don't interlock, so don't run the Python tool at the same time as a Pi session on the same store. Sequential use is fine.
- `recall` takes JavaScript regex: no Python-only syntax such as `(?i)` or `(?P<name>…)`. Searches are case-insensitive either way.
- Messages name the tool `memo` rather than the script's path, and `init` prints no AGENTS.md block, because the extension injects the instructions itself.

Standalone: `node memo.ts wake`. That needs Node 22.18+ or 23.6+ to run TypeScript directly (22.6–22.17: add `--experimental-strip-types`).

Don't edit anything under the memory directories; `memo` manages them. Parallel Pi sessions in the same project share that project's store (and the global store); subagents must not run `memo` (the injected instructions already say so).

## License

Upstream OptMem has no license, so none is granted here for `memo.ts`, the port; it is included with attribution to Victor Taelin. The rest of this package (`index.ts`) is MIT.
