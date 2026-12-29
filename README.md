# pi-optmem

[OptMem](https://github.com/VictorTaelin/OptMem) permanent memory for Pi. The TypeScript port is bundled, so installing the extension is the whole setup: no `python3`, no `curl | sh`.

## Install

```bash
pi install npm:@krzyzanowskim/pi-optmem
pi install git:github.com/krzyzanowskim/pi-optmem   # from git
pi install ./pi-optmem                              # from a local checkout
pi -e npm:@krzyzanowskim/pi-optmem                  # try once without installing
```

## What you get

Two memory stores so projects don't mix:

- **Global** (`~/.optmem/memory`, or `$MEMORY_DIR` if set): your preferences and cross-project facts, loaded in every project.
- **Project** (`~/.optmem/projects/`): facts about one project (scoped to its git root), loaded only there.

Both stores are added to the system prompt so they survive compaction, and refreshed after compaction or with `/optmem`. The agent writes to them through a `memo` tool, using `scope: "project"` (default) or `"global"`. Obvious user preferences saved without a `scope` get routed to global; `recall` without `scope` searches both.

In the interactive TUI, two background jobs run between runs:

- **Auto-note**: saves notable facts or preferences from the exchange into the right store, without interrupting you. You can see what it saved in the status line and in `/optmem`.
- **Auto-compress**: compresses memories while the session is idle instead of interrupting you. If background compression fails, the agent handles it on its next run.

In print and RPC modes, compression is left to the agent as usual.

## Settings

| Environment | `/optmem` | Default |
|---|---|---|
| `PI_OPTMEM_AUTONOTE=0` | `autonote on\|off` | on |
| `PI_OPTMEM_AUTONAP=0` | `autonap on\|off` | on |
| `PI_OPTMEM_MODEL=provider/model-id` | `model provider/model-id\|default` | the session model |

Environment variables set the defaults; `/optmem` overrides them for the session. Pick a cheap model for the background jobs; `/optmem model default` goes back to the session model.

- `/optmem` shows store sizes, switches, and this session's auto-notes, and re-reads memory.
- `/optmem recall <regex>` searches both stores.
- `/optmem config WAKE_LINES=300` sets how many memories `wake` injects (default 96, roughly 8k tokens); add `global` after `config` for the global store.

Both stores are created on first use.

## Good to know

- Uses the same store format as Python OptMem, and `memo.ts` runs standalone (`node memo.ts wake`, Node 22.18+ or 23.6+). Don't run Python `memo` and Pi on the same store at the same time.
- `recall` takes a case-insensitive JavaScript regex.
- Don't edit files under the memory directories by hand.

## License

The original code in this package (`index.ts` and tests) is MIT; see `LICENSE`. Upstream OptMem has no license, so none is granted here for `memo.ts`. It is included with attribution to Victor Taelin.
