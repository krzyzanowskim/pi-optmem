/**
 * pi-optmem — OptMem permanent memory for Pi, bundled.
 *
 * Installing this extension is the whole setup: OptMem ships inside this
 * package (./memo.ts, a dependency-free TypeScript port of the Python
 * original) and the memory store self-initializes on first session. No python3, no curl, no PATH edits,
 * no AGENTS.md block to paste.
 *
 * What it does:
 * - Keeps two stores: global (~/.optmem/memory or $MEMORY_DIR, shared across
 *   projects for user preferences and cross-project facts) and project
 *   (~/.optmem/projects/<slug>-<hash>, scoped to the git root or cwd).
 *   Both snapshots are injected into the system prompt of every run.
 * - Registers a `memo` tool with an optional `scope` ("project" default,
 *   or "global") so the agent records/searches/compresses in either store.
 * - In the TUI, between runs: distills each settled exchange into at most
 *   one global or project memory (auto-note) and does pending compressions
 *   in both stores (auto-compress), with a nested model call.
 * - Adds /optmem: status and re-read, recall, config, and the switches for
 *   auto-note, auto-compress and the model they use.
 *
 * Upstream: https://github.com/VictorTaelin/OptMem
 */

import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { defineTool, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { cleanNapTask, memoryDir, type MemoResult, napGuarded, pretty, recent, runMemo, stats } from "./memo.ts";

/** Compressions one idle stretch may do; the rest wait for the next one. */
const NAPS_PER_IDLE = 32;

/** The memory as injected: the text, and whether wake refused to produce it. */
interface Wake {
	text: string;
	refused: boolean;
	/** ENTRY_CHARS: the byte limit of one memory line. */
	limit: number;
}

interface Slot {
	scope: "global" | "project";
	title: string;
	dir: string;
	wake: Wake | null;
	offerNap: boolean;
	napStalled: boolean;
	napFailures: number;
	napRetryAt: number;
}

export function projectRoot(cwd: string): string {
	let start = resolve(cwd);
	try {
		start = realpathSync(start);
	} catch {
		/* keep resolved path */
	}
	const home = homedir();
	let dir = start;
	for (;;) {
		if (existsSync(join(dir, ".git"))) return dir;
		if (dir === home || dirname(dir) === dir) return start;
		dir = dirname(dir);
	}
}

export function projectStoreDir(cwd: string): string {
	const root = projectRoot(cwd);
	const name = root.slice(root.lastIndexOf(sep) + 1) || "root";
	const slug = name.replace(/[^a-zA-Z0-9._-]/g, "-");
	const hash = createHash("sha256").update(root).digest("hex").slice(0, 8);
	return join(homedir(), ".optmem", "projects", `${slug}-${hash}`);
}

function globalStoreDir(): string {
	return memoryDir();
}

/** Run a synchronous memo call against one store without touching callers' env. */
function inStore<T>(dir: string, fn: () => T): T {
	const prev = process.env.MEMORY_DIR;
	process.env.MEMORY_DIR = dir;
	try {
		return fn();
	} finally {
		if (prev === undefined) delete process.env.MEMORY_DIR;
		else process.env.MEMORY_DIR = prev;
	}
}

function makeSlots(cwd: string): Slot[] {
	const gDir = globalStoreDir();
	const pDir = projectStoreDir(cwd);
	const global: Slot = { scope: "global", title: "Global memory", dir: gDir, wake: null, offerNap: false, napStalled: false, napFailures: 0, napRetryAt: 0 };
	if (pDir === gDir) return [global];
	return [
		global,
		{
			scope: "project",
			title: `Project memory (${projectRoot(cwd)})`,
			dir: pDir,
			wake: null,
			offerNap: false,
			napStalled: false,
			napFailures: 0,
			napRetryAt: 0,
		},
	];
}

/** Transport lines of a multi-part wake; the injected memory needs none. */
const WAKE_CHROME = /^(Your memory, part \d+ of \d+, .*|Not awake yet\. Run: .*)$/;

function wakeAll(dir: string): Wake {
	return inStore(dir, () => {
		const parts: string[] = [];
		let res = runMemo(["wake"]);
		for (;;) {
			if (res.code !== 0) {
				if (!res.output.startsWith("Cannot wake")) throw new Error(res.output);
				return { text: [...parts, res.output].join("\n"), refused: true, limit: recent(0).entryChars };
			}
			parts.push(res.output);
			const more = res.output.match(/^Not awake yet\. Run: \S+ wake (\d+) (\d+)$/m);
			if (!more) break;
			res = runMemo(["wake", more[1], more[2]]);
		}
		// Memory lines start with "#", so a bare "You are awake." line is the end.
		const lines = parts.join("\n").split("\n");
		const end = lines.indexOf("You are awake.");
		return {
			text: (end >= 0 ? lines.slice(0, end) : lines)
				.filter((l) => !WAKE_CHROME.test(l))
				.join("\n")
				.trimEnd(),
			refused: false,
			limit: recent(0).entryChars,
		};
	});
}

function memoryBlock(ready: Slot[]): string {
	const limit = ready[0]?.wake?.limit ?? 280;
	const sections = ready.map((s) => `#### ${s.title}\n\n${s.wake!.text}`);
	return `## Memory

Your memory is OptMem — permanent memory that outlives every session, compaction, model and vendor change. It has two stores: global (user preferences and cross-project facts, shared by every project) and project (facts about this project only, never loaded in other projects).

Use the \`memo\` tool for everything below — never bash, and never edit or delete anything under the memory directories. The tool's \`scope\` argument selects the store: omit it or pass \`"project"\` for project facts, pass \`"global"\` ONLY for cross-project facts or user preferences (and pass the same \`scope\` for nap/forget of blocks listed under that store). When memo output says \`Run: memo <command> <args>\`, translate it into a memo tool call with that scope: \`memo nap 0-15 "summary"\` means memo({ command: "nap", args: ["0-15", "summary"], scope }).

### Register memories

Call memo with command "note" only for what will still matter in three months: durable user preferences, non-obvious project decisions and facts. Skip one-off task progress, temporary state, and anything the repo or git log already shows. One line, at most ${limit} bytes, and pass \`scope\` ("global" for user preferences and cross-project facts, "project" otherwise). Do not register redundant memories.

When a saved fact changes, use memo "supersede" with the old memory's id and store to replace it rather than adding a contradicting note. Use memo "delete" (with the id and store) to permanently erase a secret or private detail noted by mistake.

If a memo result or an OptMem message asks for a compression, do it before your next action.

### When you need an old memory: search, or navigate

- memo "recall" takes a case-insensitive JavaScript regex for exact matches; memo "search" ranks results by keywords when you don't know exact wording. Omitting \`scope\` searches both stores for either.
- Memories form a binary tree of summaries — every \`#a-b\` line below is one node (brackets show its date range). memo command "zoom" opens a node into its two halves, down to raw memories.

### Subagents

Parallel sessions on this machine are all you, and may all write memories. A subagent is not: it must never run memo, because it cannot judge what is already known. When you spawn one, write: \`You are a subagent. Don't run memo.\`

### Your memory, read at session start

Memories recorded during this session are not repeated here; recall finds them.

${sections.join("\n\n")}`;
}

/** A path the agent typed: ~ is home, and relative means the session's cwd. */
function userPath(cwd: string, p: string): string {
	if (p === "~" || p.startsWith("~/")) p = join(homedir(), p.slice(1));
	return resolve(cwd, p);
}

function clip(s: string, n: number): string {
	s = s.replace(/\s+/g, " ").trim();
	return s.length > n ? s.slice(0, n - 1) + "…" : s;
}

/** A line cut to at most `limit` UTF-8 bytes, never mid-character. */
function fitBytes(line: string, limit: number): string {
	const raw = Buffer.from(line, "utf8");
	if (raw.length <= limit) return line;
	// a sliced multibyte char decodes to U+FFFD
	return raw.subarray(0, limit).toString("utf8").replace(/�+$/g, "").trimEnd();
}

function plural(n: number, one: string, many = `${one}s`): string {
	return `${n} ${n === 1 ? one : many}`;
}

/** The text blocks of a message, thinking and tool calls left out. */
function textOf(m: any): string {
	const c = m?.content;
	if (typeof c === "string") return c;
	return Array.isArray(c)
		? c.filter((b: any) => b?.type === "text").map((b: any) => b.text ?? "").join(" ")
		: "";
}

/** A "provider/model-id" spec, looked up; undefined when there is no such model. */
function findModel(registry: ExtensionContext["modelRegistry"], spec: string): ExtensionContext["model"] {
	const slash = spec.indexOf("/");
	return slash > 0 ? registry.find(spec.slice(0, slash), spec.slice(slash + 1)) : undefined;
}

function needsUser(command: string, res: MemoResult): boolean {
	return res.code !== 0 && (command === "import" || /^(?:No memory at |The memory at |[~/]|[A-Z]:\\)/.test(res.output));
}

/** One line for a memo result in the transcript; expanding shows it all. */
function summarize(command: string, output: string, failed: boolean): string {
	const first = output.split("\n")[0];
	if (failed) return first;
	const due = output.match(/^Compress memories #(\d+-\d+)/m);
	switch (command) {
		case "note": {
			const m = output.match(/^Saved as #(\d+)\./);
			return m ? `noted #${m[1]}${due ? " · compression due" : ""}` : first;
		}
		case "nap": {
			const saved = output.match(/^(\d+-\d+) saved\./m);
			if (saved) return `compressed ${saved[1]}${due ? ` · next #${due[1]}` : " · nothing left"}`;
			return due && first.startsWith("Compress") ? `compression due: #${due[1]}` : first;
		}
		case "recall":
		case "search":
			return output.split("\n").pop() ?? first;
		case "wake": {
			const n = output.split("\n").filter((l) => l.startsWith("#")).length;
			return `${n} memory lines${/Not awake yet/.test(output) ? " · more parts" : ""}`;
		}
		case "zoom":
			return output.split("\n").map((l) => clip(l, 60)).join("  ");
		default:
			return first;
	}
}

export default function (pi: ExtensionAPI) {
	let slots: Slot[] = makeSlots(process.cwd());
	const globalSlot = () => slots.find((s) => s.scope === "global") ?? slots[0];
	const projectSlot = () => slots.find((s) => s.scope === "project") ?? slots[0];
	const slotFor = (scope?: string) => (scope === "global" ? globalSlot() : projectSlot());

	// Session switches: the environment sets the defaults, /optmem flips them.
	let autoNote = process.env.PI_OPTMEM_AUTONOTE !== "0";
	let autoNap = process.env.PI_OPTMEM_AUTONAP !== "0";
	/** "provider/model-id" for the nested calls; empty means the session model. */
	let helperSpec = process.env.PI_OPTMEM_MODEL?.trim() ?? "";
	let helperWarned = false;
	let noteFailures = 0;
	let noteRetryAt = 0;
	const backoffMs = (failures: number) => Math.min(60_000 * 2 ** (failures - 1), 30 * 60_000);
	const resetBackoffs = () => {
		noteFailures = 0;
		noteRetryAt = 0;
		for (const s of slots) {
			s.napStalled = false;
			s.napFailures = 0;
			s.napRetryAt = 0;
			s.offerNap = true;
		}
	};
	/** For /optmem completions, which get no context. */
	let registry: ExtensionContext["modelRegistry"] | null = null;
	/** What auto-note saved this session: the log is append-only, so show it. */
	const autoNoted: string[] = [];

	/** Auto-note and auto-compress run between runs, in the TUI only: print and
	 * RPC sessions end or move on before a background call could land. */
	const background = (ctx: ExtensionContext) => ctx.mode === "tui";
	/** Auto-compress is on here; whether it is currently working is napsInBackground. */
	const compressor = (ctx: ExtensionContext) => autoNap && background(ctx);
	const napsInBackground = (ctx: ExtensionContext, s: Slot) => compressor(ctx) && !s.napStalled;
	/** Aborts in-flight nested calls when this runtime is torn down. */
	const shutdown = new AbortController();

	function status(ctx: ExtensionContext, text: string): void {
		if (ctx.mode === "tui") ctx.ui.setStatus("optmem", ctx.ui.theme.fg("dim", `optmem: ${text}`));
	}

	function countsLine(s: Slot): string {
		const st = inStore(s.dir, stats);
		return `${plural(st.memories, "memory", "memories")}${st.pending ? `, ${plural(st.pending, "compression")} pending` : ""}`;
	}

	function refreshWake(s: Slot): void {
		// First run ever: create the store. `memo init` never touches existing
		// memories, it only creates what is missing.
		inStore(s.dir, () => {
			if (!existsSync(s.dir)) runMemo(["init"]);
		});
		s.wake = wakeAll(s.dir);
		s.offerNap = true;
	}

	/** A refused snapshot is wrong, not just old: re-read it once compressions
	 * let wake through. Returns true when it did. */
	function settleRefusal(s: Slot): boolean {
		if (!s.wake?.refused) return false;
		try {
			const w = wakeAll(s.dir);
			if (w.refused) return false;
			s.wake = w;
			return true;
		} catch {
			return false; // keep the previous snapshot
		}
	}

	/** The injected memory is a snapshot, re-read at session start, /optmem
	 * and compaction only. */
	function afterTool(s: Slot, command: string, args: string[], code: number): void {
		if (code !== 0) return;
		if (command === "note" || command === "import" || command === "delete" || command === "supersede") s.offerNap = true;
		if (command === "nap" || command === "forget" || command === "delete" || command === "supersede") {
			settleRefusal(s);
			return;
		}
		if (command !== "import" && !(command === "config" && args.length)) return;
		try {
			s.wake = wakeAll(s.dir);
		} catch {
		}
	}

	function helperModel(ctx: ExtensionContext): ExtensionContext["model"] {
		if (helperSpec) {
			const m = findModel(ctx.modelRegistry, helperSpec);
			if (m && ctx.modelRegistry.hasConfiguredAuth(m)) return m;
			if (!helperWarned) {
				helperWarned = true;
				if (ctx.hasUI) ctx.ui.notify(`OptMem: model ${helperSpec} is unavailable; using the session model.`, "warning");
			}
		}
		return ctx.model;
	}

	/** One nested model call that answers with one line, or null. */
	async function ask(ctx: ExtensionContext, systemPrompt: string, content: string): Promise<string | null> {
		const model = helperModel(ctx);
		if (!model) return null;
		// No `reasoning` option turns thinking off where the API allows it; where
		// it does not (OpenAI reasoning models), thinking spends the same budget.
		const maxTokens = model.reasoning ? 4096 : 1024;
		const msg = await ctx.modelRegistry
			.streamSimple(
				model,
				{ systemPrompt, messages: [{ role: "user", content, timestamp: Date.now() }] },
				{ maxTokens, maxRetries: 1, signal: shutdown.signal },
			)
			.result();
		if (msg.stopReason === "error" || msg.stopReason === "aborted") return null;
		const line = textOf(msg)
			.trim()
			.split("\n")[0]
			.trim()
			// models echo the shape of the memories they were shown
			.replace(/^(?:[-*•]\s+|#\d+(?:-\d+)?\s+(?:\d{4}-\d{2}-\d{2}\s+)?)/, "")
			.replace(/^['"]|['". ]+$/g, "");
		return line || null;
	}

	const memoTool = defineTool({
		name: "memo",
		label: "OptMem",
		description: `OptMem permanent memory with two stores: project (default, this project only) and global (user preferences / cross-project facts only). Snapshots of both are already in your system prompt — do not re-wake unless a memo result or the user asks you to.

Commands, with CLI arguments split into the args array (no shell quoting; a note/summary text is ONE array element):
- wake [part] [T] — re-read the memory in the chosen scope.
- note "<one line>" — record one memory, within the byte limit in your Memory instructions. If the result asks for a compression, do it before anything else in the same scope: read the block it prints, then nap with your one-line summary.
- nap — show the next pending compression. nap <lo-hi> "<one-line summary>" — submit one within the byte limit it prints (e.g. args ["0-15", "…"]).
- recall <regex> — exact regex search over live memories (JavaScript regex, case-insensitive); both stores if scope is omitted, or one store's.
- search <words> — ranked keyword search (BM25) over live memories; both stores if scope is omitted. Use it when you don't know exact wording.
- supersede <id> "<one line>" — replace outdated memory #id with a new line in the same store.
- delete <id> — permanently erase memory #id in that store (e.g. a secret or private detail).
- zoom <lo-hi> — open a tree node into its two halves (e.g. "0-15"), down to raw memories.
- forget <lo-hi> — drop a bad summary; the next nap rebuilds it.
- config [NAME=VALUE …] — show or change sizes (e.g. WAKE_LINES=300).
- import <file> — bulk-load lines of "YYYY-MM-DD <text>" (bootstrap only; the path is relative to the working directory).`,
		parameters: Type.Object({
			command: Type.Union(
				[
					Type.Literal("wake"),
					Type.Literal("note"),
					Type.Literal("nap"),
					Type.Literal("recall"),
					Type.Literal("search"),
					Type.Literal("supersede"),
					Type.Literal("delete"),
					Type.Literal("zoom"),
					Type.Literal("forget"),
					Type.Literal("config"),
					Type.Literal("import"),
				],
				{ description: "memo subcommand" },
			),
			scope: Type.Optional(
				Type.Union([Type.Literal("project"), Type.Literal("global")], {
					description:
						"Store to use: 'project' (default) for project facts, 'global' for user preferences and cross-project facts. Pass explicitly for notes; must match the store of an id for delete/supersede/nap/forget.",
				}),
			),
			args: Type.Optional(
				Type.Array(Type.String(), {
					description: "Arguments for the subcommand, already split — no shell quoting.",
				}),
			),
		}),

		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const args = [...(params.args ?? [])];
			if (params.command === "import" && args.length === 1) args[0] = userPath(ctx.cwd, args[0]);
			if ((params.command === "recall" || params.command === "search") && params.scope === undefined && slots.length > 1) {
				const parts: string[] = [];
				let code = 0;
				let userError = "";
				for (const s of slots) {
					const res = inStore(s.dir, () => runMemo([params.command, ...args]));
					if (res.code !== 0) code = res.code;
					if (needsUser(params.command, res)) userError = res.output;
					if (res.code !== 0 || res.output !== "No match.") parts.push(`${s.scope}:\n${res.output}`);
				}
				const text = parts.join("\n\n") || "No match.";
				return {
					content: [{ type: "text", text }],
					details: { command: params.command, exitCode: code, agentHandles: code !== 0 && !userError, summary: summarize(params.command, userError || text, code !== 0) },
					...(code !== 0 ? { isError: true } : {}),
				};
			}
			const slot = slotFor(params.scope);
			const res = inStore(slot.dir, () => runMemo([params.command, ...args]));
			afterTool(slot, params.command, args, res.code);
			let text = res.output;
			// Auto-compress pays the compression a note makes due, after the run;
			// the agent goes on with its work instead.
			if (params.command === "note" && res.code === 0 && napsInBackground(ctx, slot)) {
				text = text.split("\n\n")[0];
			} else if (params.command === "note" && text.includes("Run: memo nap")) {
				text += `\n(Submit this compression with scope: "${slot.scope}".)`;
			}
			// "Cannot wake" (exit 1) is not a failure: it carries the compression
			// the model must do next. Everything else non-zero is a usage error.
			const failed = res.code !== 0 && !res.output.startsWith("Cannot wake");
			return {
				content: [{ type: "text", text: text || "(no output)" }],
				details: { command: params.command, exitCode: res.code, agentHandles: res.code !== 0 && !needsUser(params.command, res), scope: slot.scope, summary: summarize(params.command, text, failed) },
				...(failed ? { isError: true } : {}),
			};
		},

		renderCall(args, theme, context) {
			let text = theme.fg("toolTitle", theme.bold("memo ")) + theme.fg("muted", args.command ?? "");
			if (args.scope === "global") text += theme.fg("dim", " (global)");
			const rest = (args.args ?? []).join(" ");
			if (rest) text += ` ${theme.fg("dim", clip(rest, 80))}`;
			context.state.call = new Text(text, 0, 0);
			return context.state.call;
		},

		renderResult(result, { expanded, isPartial }, theme, context) {
			if (isPartial) return new Text(theme.fg("dim", "…"), 0, 0);
			const out = result.content[0]?.type === "text" ? result.content[0].text : "";
			const d = result.details as { command: string; exitCode: number; agentHandles?: boolean; summary?: string } | undefined;
			const failed = !!d && d.exitCode !== 0 && !out.startsWith("Cannot wake");
			if (expanded) return new Text(failed ? theme.fg("error", out) : out, 0, 0);
			if (d?.agentHandles) {
				context.state.call.setText("");
				return new Text("", 0, 0);
			}
			const line = d?.summary ?? summarize(d?.command ?? "", out, failed);
			return new Text(theme.fg(failed ? "error" : "muted", clip(line, 120)), 0, 0);
		},
	});

	// ---- between runs: auto-note and auto-compress ----
	let noteMarker: string | null = null; // last session entry already distilled
	let busy = false;

	function markBranch(ctx: ExtensionContext): void {
		const branch = ctx.sessionManager.getBranch();
		noteMarker = branch.length ? branch[branch.length - 1].id : null;
	}

	/** New transcript tail since the marker, as "role: text" lines. */
	function collectNew(ctx: ExtensionContext): { id: string | null; text: string; hasUser: boolean } {
		const branch = ctx.sessionManager.getBranch();
		const lines: string[] = [];
		let lastId = noteMarker;
		let started = noteMarker === null;
		let hasUser = false;
		for (const e of branch) {
			if (!started) {
				if (e.id === noteMarker) started = true;
				continue;
			}
			lastId = e.id;
			if (e.type !== "message") continue;
			const m = (e as any).message;
			const role = m?.role;
			if (role !== "user" && role !== "assistant") continue;
			let t = textOf(m).trim();
			if (!t) continue;
			if (role === "user") hasUser = true;
			const cp = Array.from(t);
			if (cp.length > 400) t = cp.slice(0, 400).join("") + "…";
			lines.push(`${role}: ${t}`);
		}
		if (!started) {
			markBranch(ctx);
			return { id: null, text: "", hasUser: false };
		}
		let text = lines.join("\n");
		const all = Array.from(text);
		if (all.length > 6000) text = all.slice(-6000).join("");
		return { id: lastId, text, hasUser };
	}

	const distillTool = {
		name: "save_memory",
		description: "Save one durable memory. Call at most once; make no call when nothing qualifies.",
		parameters: Type.Object({
			scope: Type.Union([Type.Literal("global"), Type.Literal("project")]),
			line: Type.String(),
		}),
	};

	async function distill(ctx: ExtensionContext, conversation: string): Promise<void> {
		const pSlot = projectSlot();
		const gSlot = globalSlot();
		if (!pSlot.wake && !gSlot.wake) return;
		const model = helperModel(ctx);
		if (!model) return;
		const pKnown = pSlot.wake ? inStore(pSlot.dir, () => recent(8)) : { lines: [], entryChars: 280 };
		const gKnown = gSlot.wake ? inStore(gSlot.dir, () => recent(8)) : { lines: [], entryChars: 280 };
		const msg = await ctx.modelRegistry
			.streamSimple(
				model,
				{
					systemPrompt: `You maintain two permanent memory stores for an AI agent. global holds the user's cross-project preferences and facts that apply everywhere; project holds non-obvious decisions and facts specific to this project. Save at most ONE line via save_memory that will still matter in three months — skip task progress, trivia, and anything already known below. Make no tool call when nothing qualifies.`,
					messages: [
						{
							role: "user",
							content: `Already known (global):\n${gKnown.lines.join("\n") || "(none)"}\n\nAlready known (project):\n${pKnown.lines.join("\n") || "(none)"}\n\nConversation:\n${conversation}`,
							timestamp: Date.now(),
						},
					],
					tools: [distillTool],
				},
				{ maxTokens: model.reasoning ? 4096 : 1024, maxRetries: 1, signal: shutdown.signal },
			)
			.result();
		if (msg.stopReason === "aborted") return;
		if (msg.stopReason === "error") throw new Error("auto-note model call failed");
		const call = Array.isArray(msg.content)
			? msg.content.find((b: any) => b?.type === "toolCall" && b.name === "save_memory")
			: undefined;
		if (!call) return;
		const body = typeof (call as any).arguments?.line === "string" ? (call as any).arguments.line.trim() : "";
		const scope = (call as any).arguments?.scope === "global" ? "global" : "project";
		if (!body) return;
		const slot = slotFor(scope);
		if (!slot.wake) return;
		const text = fitBytes(body, slot.wake.limit);
		const res = inStore(slot.dir, () => runMemo(["note", text]));
		if (res.code !== 0) return;
		const id = res.output.match(/^Saved as #(\d+)\./)?.[1] ?? "?";
		const tag = slot.scope === "global" ? "global " : "";
		autoNoted.push(`[${slot.scope}] #${id} ${text}`);
		status(ctx, `noted ${tag}#${id} "${clip(text, 60)}"`);
		slot.offerNap = true;
	}

	/** Do pending compressions in one store while the session is idle. */
	async function compress(s: Slot, ctx: ExtensionContext): Promise<void> {
		let done = 0;
		for (let i = 0; i < NAPS_PER_IDLE && ctx.isIdle() && !shutdown.signal.aborted; i++) {
			const res = inStore(s.dir, () => runMemo(["nap"]));
			const m = res.code === 0 ? res.output.match(/^Compress memories #(\d+-\d+) into one line of at most (\d+) bytes\./) : null;
			if (!m) break;
			const task = cleanNapTask(res.output);
			let line: string | null = null;
			try {
				line = await ask(
					ctx,
					"You compress memories for a permanent memory store. Reply with only the one compressed line: no preamble, no quotes.",
					task,
				);
			} catch {
				/* treated as no answer */
			}
			if (shutdown.signal.aborted) return;
			if (!line) {
				s.napStalled = true;
				s.napFailures++;
				s.napRetryAt = Date.now() + backoffMs(s.napFailures);
				s.offerNap = true;
				return;
			}
			const out = inStore(s.dir, () => napGuarded(m[1], fitBytes(line, +m[2]), res.output));
			if (out.code !== 0) {
				if (/^(?:Wrong block:|Block content changed since)/.test(out.output)) continue;
				break;
			}
			s.napFailures = 0;
			done++;
		}
		if (!done) return;
		const ready = settleRefusal(s) ? " · memory ready" : "";
		const left = inStore(s.dir, stats).pending;
		status(ctx, `compressed ${plural(done, "block")}${s.scope === "global" ? " (global)" : ""}${left ? `, ${left} pending` : ""}${ready}`);
	}

	/** One background job at a time; a settle that finds it busy leaves its
	 * transcript tail for the next one. */
	function work(ctx: ExtensionContext, conversation: string | null): void {
		busy = true;
		void (async () => {
			try {
				if (conversation && Date.now() >= noteRetryAt) {
					try {
						await distill(ctx, conversation);
						noteFailures = 0;
					} catch {
						noteFailures++;
						noteRetryAt = Date.now() + backoffMs(noteFailures);
					}
				}
				if (compressor(ctx)) {
					for (const s of slots) {
						if (!s.wake || Date.now() < s.napRetryAt) continue;
						s.napStalled = false;
						try {
							await compress(s, ctx);
						} catch {
						}
					}
				}
			} finally {
				busy = false;
			}
		})();
	}

	pi.registerTool(memoTool);

	// ---- /optmem ----
	const SUBCOMMANDS: [string, string][] = [
		["recall", "<regex> — search both stores"],
		["config", "[global] [NAME=VALUE …] — show or change sizes"],
		["autonote", "on|off — distill each exchange into a global or project memory"],
		["autonap", "on|off — do compressions between runs"],
		["model", "<provider/id>|default — the model auto-note and auto-compress use"],
	];

	function onOff(arg: string, current: boolean): boolean | null {
		if (arg === "on") return true;
		if (arg === "off") return false;
		return arg === "" ? !current : null;
	}

	async function show(ctx: ExtensionContext, title: string, output: string, type: "info" | "error" = "info"): Promise<void> {
		if (!ctx.hasUI) return;
		const lines = output.split("\n");
		// Long output gets a scrollable list instead of a wall of notification.
		if (lines.length > 12 && type === "info") await ctx.ui.select(title, lines);
		else ctx.ui.notify(`${title}\n${output}`, type);
	}

	pi.registerCommand("optmem", {
		description: "OptMem: status and re-read; recall, config, autonote, autonap, model",
		getArgumentCompletions(prefix) {
			const sp = prefix.indexOf(" ");
			if (sp < 0) {
				const items = SUBCOMMANDS.filter(([n]) => n.startsWith(prefix)).map(([n, d]) => ({ value: `${n} `, label: n, description: d }));
				return items.length ? items : null;
			}
			const sub = prefix.slice(0, sp);
			const rest = prefix.slice(sp + 1);
			let options: string[] = [];
			if (sub === "autonote" || sub === "autonap") options = ["on", "off"];
			else if (sub === "config") options = ["global", "WAKE_LINES=", "ENTRY_CHARS=", "PART_CHARS=", "PART_LINES="];
			else if (sub === "model" && registry) {
				options = ["default", ...registry.getAvailable().map((m) => `${m.provider}/${m.id}`)];
			}
			// config takes several NAME=VALUE words: complete the last one.
			const cut = sub === "config" ? rest.lastIndexOf(" ") + 1 : 0;
			const word = rest.slice(cut);
			const head = `${sub} ${rest.slice(0, cut)}`;
			const items = options.filter((o) => o.startsWith(word)).map((o) => ({ value: `${head}${o}`, label: o }));
			return items.length ? items : null;
		},
		handler: async (raw, ctx) => {
			const input = raw.trim();
			const sp = input.indexOf(" ");
			const sub = sp < 0 ? input : input.slice(0, sp);
			const arg = sp < 0 ? "" : input.slice(sp + 1).trim();
			try {
				switch (sub) {
					case "": {
						for (const s of slots) {
							try {
								refreshWake(s);
							} catch {
								/* keep previous */
							}
						}
						const model = helperSpec || "the session model";
						const lines = [
							...slots.map((s) => `${s.scope}: ${pretty(s.dir)} — ${s.wake ? countsLine(s) : "unavailable"}`),
							`auto-note ${autoNote ? "on" : "off"} · auto-compress ${autoNap ? "on" : "off"} · model: ${model}`,
							...(autoNoted.length ? ["Auto-noted this session:", ...autoNoted.map((l) => `  ${clip(l, 100)}`)] : []),
							"Memory re-read; active from the next message.",
						];
						ctx.ui.notify(`OptMem\n${lines.join("\n")}`, "info");
						return;
					}
					case "recall": {
						if (!arg) return ctx.ui.notify("Usage: /optmem recall <regex>", "error");
						const parts: string[] = [];
						let failed = false;
						for (const s of slots) {
							const res = inStore(s.dir, () => runMemo(["recall", arg]));
							if (res.code) failed = true;
							if (res.code || res.output !== "No match.") {
								parts.push(slots.length > 1 ? `${s.scope}:\n${res.output}` : res.output);
							}
						}
						return show(ctx, `OptMem recall /${arg}/`, parts.join("\n\n") || "No match.", failed ? "error" : "info");
					}
					case "config": {
						const words = arg.split(/\s+/).filter(Boolean);
						const target = words[0]?.toLowerCase() === "global" ? globalSlot() : projectSlot();
						if (words[0]?.toLowerCase() === "global" || words[0]?.toLowerCase() === "project") words.shift();
						const res = inStore(target.dir, () => runMemo(["config", ...words]));
						afterTool(target, "config", words, res.code);
						return show(ctx, `OptMem sizes (${target.scope})`, res.output, res.code ? "error" : "info");
					}
					case "autonote":
					case "autonap": {
						const v = onOff(arg, sub === "autonote" ? autoNote : autoNap);
						if (v === null) return ctx.ui.notify(`Usage: /optmem ${sub} on|off`, "error");
						if (sub === "autonote") {
							autoNote = v;
							if (v) {
								noteFailures = 0;
								noteRetryAt = 0;
							}
						} else {
							autoNap = v;
							for (const s of slots) {
								s.napStalled = false;
								s.napFailures = 0;
								s.napRetryAt = 0;
								s.offerNap = true;
							}
						}
						ctx.ui.notify(`OptMem: ${sub === "autonote" ? "auto-note" : "auto-compress"} ${v ? "on" : "off"} for this session.`, "info");
						if (sub === "autonap" && v && !busy && compressor(ctx)) work(ctx, null);
						return;
					}
					case "model": {
						if (!arg || arg === "default") {
							helperSpec = "";
							resetBackoffs();
							return ctx.ui.notify("OptMem: auto-note and auto-compress use the session model.", "info");
						}
						const m = findModel(ctx.modelRegistry, arg);
						if (!m) return ctx.ui.notify(`OptMem: no model ${arg}. Use provider/model-id.`, "error");
						if (!ctx.modelRegistry.hasConfiguredAuth(m)) return ctx.ui.notify(`OptMem: ${arg} has no credentials configured.`, "error");
						helperSpec = arg;
						helperWarned = false;
						resetBackoffs();
						return ctx.ui.notify(`OptMem: auto-note and auto-compress use ${arg} for this session.`, "info");
					}
					default:
						return ctx.ui.notify(
							`Usage: /optmem [${SUBCOMMANDS.map(([n]) => n).join("|")}]\n${SUBCOMMANDS.map(([n, d]) => `  ${n} ${d}`).join("\n")}`,
							"error",
						);
				}
			} catch (err) {
				if (ctx.hasUI) ctx.ui.notify(`OptMem: ${(err as Error).message}`, "error");
			}
		},
	});

	pi.on("session_start", async (_event, ctx) => {
		registry = ctx.modelRegistry;
		slots = makeSlots(ctx.cwd);
		const notes: string[] = [];
		for (const s of slots) {
			try {
				const fresh = !existsSync(s.dir);
				refreshWake(s);
				if (fresh) notes.push(s.scope);
			} catch (err) {
				s.wake = null;
				if (ctx.hasUI) ctx.ui.notify(`OptMem ${s.scope} store disabled: ${(err as Error).message}`, "error");
			}
		}
		if (notes.length && ctx.hasUI) {
			ctx.ui.notify(`OptMem: created new ${notes.join(" and ")} memory`, "info");
		}
		const ready = slots.filter((s) => s.wake);
		if (ready.length) {
			status(ctx, ready.map((s) => `${s.scope}: ${countsLine(s)}`).join(" · "));
			if (compressor(ctx) && ready.some((s) => inStore(s.dir, stats).pending)) work(ctx, null);
		}
		// Resume: never re-distill history that predates this session.
		markBranch(ctx);
	});

	// Compaction already invalidated the cached prompt, and summarized away the
	// notes taken this session: the moment to bring the snapshot up to date.
	pi.on("session_compact", async (_event, ctx) => {
		for (const s of slots) {
			if (!s.wake) continue;
			try {
				refreshWake(s);
			} catch {
				/* keep the previous snapshot */
			}
		}
		markBranch(ctx);
	});

	pi.on("session_shutdown", async () => {
		shutdown.abort();
	});

	// Moving in the session tree: what is "new" restarts from the new leaf.
	pi.on("session_tree", async (_event, ctx) => {
		markBranch(ctx);
	});

	pi.on("agent_settled", async (event, ctx) => {
		if (!background(ctx) || busy || !slots.some((s) => s.wake)) return;
		let conversation: string | null = null;
		// An aborted run may be half an exchange; its tail is taken next time.
		if (autoNote && !event.aborted) {
			const { id, text, hasUser } = collectNew(ctx);
			if (id && hasUser && text.length >= 80) {
				noteMarker = id; // dispatched; a failed distill loses this tail (best-effort)
				conversation = text;
			}
		}
		if (conversation || compressor(ctx)) work(ctx, conversation);
	});

	// Inject both stores into every run's system prompt, so they survive
	// compaction. A named section lets pi send a change as a delta.
	pi.on("before_agent_start", async (event, ctx) => {
		const ready = slots.filter((s) => s.wake);
		if (!ready.length) return undefined;
		const block = memoryBlock(ready);
		let message: { customType: string; content: string; display: boolean } | undefined;
		for (const s of ready) {
			if (!s.offerNap || s.wake!.refused || napsInBackground(ctx, s)) continue;
			s.offerNap = false;
			const res = inStore(s.dir, () => runMemo(["nap"]));
			if (res.code === 0 && !res.output.startsWith("Nothing left")) {
				message = {
					customType: "optmem",
					content: `OptMem: a compression is due (${s.scope} memory). Submit it with memo scope: "${s.scope}".\n\n${res.output}`,
					display: false,
				};
				break;
			}
		}
		const sections = event.systemPromptOptions?.sections;
		if (sections) {
			sections.optmem = block;
			return message ? { message } : undefined;
		}
		return { systemPrompt: `${event.systemPrompt}\n\n${block}`, ...(message ? { message } : {}) };
	});
}
