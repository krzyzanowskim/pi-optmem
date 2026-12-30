/**
 * memo.ts — TypeScript port of OptMem (https://github.com/VictorTaelin/OptMem),
 * vendored at upstream commit f5b6a24a59b4.
 *
 * Divergences from the Python original:
 * - Tree summaries above span 16 have larger per-level budgets and record
 *   widths in TREE/<size> (legacy levels are rebuilt on first use), plus date
 *   ranges in wake/zoom block labels. Do not mix Python memo on the same store.
 * - Extra commands: `search` (BM25 keyword ranking), `delete` (in-place log
 *   tombstone), and `supersede` (SUPERSEDED sidecar). Superseded and deleted
 *   entries are skipped by recall, zoom, wake and naps.
 * - Locking: Python uses fcntl.flock on `.lock`; Node has no flock, so this
 *   port uses an atomic mkdir lock (`.lockdir`) with stale breaking. The two
 *   locks do NOT interlock.
 * - Regexes in `recall` are JS RegExp (flag "iu", retried with "i" when
 *   Unicode mode rejects an escape such as `\-`), not Python re.
 * - Messages name the tool as `memo` instead of the script path, and `init`
 *   does not print the AGENTS.md template (the extension injects it).
 *
 * The memories live in ~/.optmem/memory, or in $MEMORY_DIR if set.
 */

import {
	closeSync,
	existsSync,
	fsyncSync,
	mkdirSync,
	openSync,
	readFileSync,
	readSync,
	readdirSync,
	renameSync,
	statSync,
	writeFileSync,
	writeSync,
	rmdirSync,
	truncateSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

/** How the tool names itself in the messages it prints. */
export const ME = "memo";

/** The sizes a memory may override in its own `config` file. */
const KNOBS: Record<string, [number, string]> = {
	WAKE_LINES: [96, "the memory context: how many lines wake prints"],
	ENTRY_CHARS: [280, "the longest raw memory (and span <= 16 summary) in bytes"],
	PART_CHARS: [20000, "output paging: largest part, in bytes"],
	PART_LINES: [500, "output paging: largest part, in lines"],
};

const RAW_MAX = 16;
const TOMBSTONE = "\0deleted";

function isDeleted(text: string): boolean {
	return text.startsWith("\0");
}

function treeChars(size: number): number {
	if (size <= RAW_MAX) return KNOBS.ENTRY_CHARS[0];
	return Math.min(2048, Math.round((KNOBS.ENTRY_CHARS[0] * Math.log2(size)) / 4));
}

function treeRec(size: number): number {
	return size <= RAW_MAX ? TREE_REC : treeChars(size) + 8;
}

// Records are FIXED WIDTH, so a memory or a block is found by seeking to its
// offset — no scanning, no index file to keep in sync. Position IS identity.
const LOG_REC = 320;
const TREE_REC = 288;

class MemoError extends Error {}

function die(msg: string): never {
	throw new MemoError(msg);
}

/** A path as the user would type it: fold $HOME to ~. */
export function pretty(p: string): string {
	const a = resolve(p);
	const home = homedir();
	return a.startsWith(home + sep) ? "~" + a.slice(home.length) : a;
}

export function memoryDir(): string {
	const p = process.env.MEMORY_DIR || "~/.optmem/memory";
	if (p === "~") return homedir();
	if (p.startsWith("~/") || p.startsWith("~\\")) return join(homedir(), p.slice(2));
	return p;
}

function byteLen(s: string): number {
	return Buffer.byteLength(s, "utf8");
}

function plural(n: number, word: string): string {
	if (n === 1) return "1 " + word;
	if (word.endsWith("y")) word = word.slice(0, -1) + "ie";
	else if (/[shx]$/.test(word)) word += "e";
	return `${n} ${word}s`;
}

function today(): string {
	const t = new Date();
	const p = (n: number) => String(n).padStart(2, "0");
	return `${t.getFullYear()}-${p(t.getMonth() + 1)}-${p(t.getDate())}`;
}

// ---------------------------------------------------------------- blocks

function coverAlpha(T: number, alpha: number): [number, number][] {
	let root = 1;
	while (root < T) root *= 2;
	const out: [number, number][] = [];
	const stack: [number, number][] = [[0, root]];
	while (stack.length) {
		const [lo, hi] = stack.pop()!;
		if (lo >= T) continue;
		const size = hi - lo;
		if (size > 1 && (hi > T || size > alpha * (T - lo))) {
			const mid = Math.floor((lo + hi) / 2);
			stack.push([mid, hi]);
			stack.push([lo, mid]);
		} else {
			out.push([lo, hi]);
		}
	}
	out.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
	return out;
}

/** The blocks `memo wake` prints: at most `budget` of them, finest near T. */
function cover(T: number, budget: number): [number, number][] {
	if (T <= 0) return [];
	if (T <= budget) return Array.from({ length: T }, (_, i) => [i, i + 1] as [number, number]);
	let lo = 0.0;
	let hi = 1.0;
	for (let i = 0; i < 60; i++) {
		const mid = (lo + hi) / 2;
		if (coverAlpha(T, mid).length > budget) lo = mid;
		else hi = mid;
	}
	const out = coverAlpha(T, hi);
	// Block sizes jump in powers of two, so alpha alone can undershoot the
	// budget. Spend what is left on the present, where detail is worth most.
	while (out.length < budget) {
		let best = -1;
		for (let i = 0; i < out.length; i++) if (out[i][1] - out[i][0] > 1) best = i;
		if (best === -1) break;
		const [l, h] = out[best];
		const mid = Math.floor((l + h) / 2);
		out.splice(best, 1, [l, mid], [mid, h]);
	}
	return out;
}

// ---------------------------------------------------------------- store

/** The per-call context: the store dir plus the sizes after overrides. */
interface Ctx {
	d: string;
	knobs: { WAKE_LINES: number; ENTRY_CHARS: number; PART_CHARS: number; PART_LINES: number };
}

function isDir(p: string): boolean {
	try {
		return statSync(p).isDirectory();
	} catch {
		return false;
	}
}

function store(): string {
	const d = memoryDir();
	// The directory is only ever created by `memo init`: creating it IS
	// creating the identity, and that is a deliberate act.
	if (!isDir(d)) {
		die(
			`No memory at ${d}.\nTo create one, run: ${ME} init\n` +
				"To use an existing one, point MEMORY_DIR at it.",
		);
	}
	mkdirSync(join(d, "TREE"), { recursive: true });
	if (!existsSync(logPath(d))) closeSync(openSync(logPath(d), "a"));
	migrateTree(d);
	return d;
}

function migrateTree(d: string): void {
	const dir = join(d, "TREE");
	const levels = readdirSync(dir)
		.filter((n) => /^\d+$/.test(n))
		.map(Number)
		.sort((a, b) => a - b);
	const legacy = levels.find((s) => s > RAW_MAX && statSync(join(dir, String(s))).size % treeRec(s) !== 0);
	if (legacy === undefined) return;
	const unlock = locked(d);
	try {
		for (const s of levels) if (s >= legacy) truncateSync(treePath(d, s), 0);
	} finally {
		unlock();
	}
}

function size(k: string, v: string, where = ""): number {
	if (!/^\d+$/.test(v) || parseInt(v, 10) < 1) {
		die(`${where}${k} must be a positive whole number, not '${v}'.`);
	}
	const top = Math.min(TREE_REC - 8, LOG_REC - 40);
	if (k === "ENTRY_CHARS" && parseInt(v, 10) > top) {
		die(`${where}ENTRY_CHARS is at most ${top}: a memory has to fit the fixed-width records.`);
	}
	return parseInt(v, 10);
}

/** The knobs this memory sets for itself, read from its `config` file. */
function overrides(d: string): Record<string, number> {
	const out: Record<string, number> = {};
	const p = join(d, "config");
	if (!existsSync(p)) return out;
	readFileSync(p, "utf8")
		.split("\n")
		.forEach((raw, idx) => {
			const line = raw.split("#")[0].trim();
			if (!line.includes("=")) return;
			const eq = line.indexOf("=");
			const k = line.slice(0, eq).trim().toUpperCase();
			const v = line.slice(eq + 1).trim();
			const where = `${pretty(p)} line ${idx + 1}: `;
			if (!Object.hasOwn(KNOBS, k)) {
				die(`${where}${k} is not a size. Delete the line, or name one of: ${Object.keys(KNOBS).join(", ")}.`);
			}
			out[k] = size(k, v, where);
		});
	return out;
}

function writeConfig(d: string, over: Record<string, number>): void {
	const out = [
		"# OptMem sizes for this memory. A commented line means: follow the",
		`# tool's default. Edit with \`${ME} config NAME=VALUE\`.`,
		"",
	];
	for (const [k, [def, what]] of Object.entries(KNOBS)) {
		const prefix = Object.hasOwn(over, k) ? "" : "# ";
		out.push(`${prefix.padEnd(2)}${k.padEnd(12)} = ${String(Object.hasOwn(over, k) ? over[k] : def).padEnd(6)} # ${what}`);
	}
	const path = join(d, "config");
	const temporary = `${path}.${process.pid}.tmp`;
	writeFileSync(temporary, out.join("\n") + "\n", "utf8");
	renameSync(temporary, path);
}

function logPath(d: string): string {
	return join(d, "LOG.txt");
}

function treePath(d: string, size: number): string {
	return join(d, "TREE", String(size));
}

function count(path: string, rec: number): number {
	try {
		return Math.floor(statSync(path).size / rec);
	} catch (e: any) {
		if (e?.code === "ENOENT") return 0; // any other failure is real and must surface
		throw e;
	}
}

function logLen(d: string): number {
	return count(logPath(d), LOG_REC);
}

/** Drop a partial trailing record left by a crash. Callers hold the lock. */
function repair(path: string, rec: number): void {
	let n: number;
	try {
		n = statSync(path).size;
	} catch (e: any) {
		if (e?.code === "ENOENT") return;
		throw e;
	}
	if (n % rec) truncateSync(path, n - (n % rec));
}

// ---------------------------------------------------------------- records

function parse(line: string): [number, string, string] {
	const sp1 = line.indexOf(" ");
	if (sp1 < 0) return [parseInt(line.slice(1), 10), "", ""];
	const head = line.slice(0, sp1);
	const rest = line.slice(sp1 + 1);
	const sp2 = rest.indexOf(" ");
	if (sp2 < 0) return [parseInt(head.slice(1), 10), rest, ""];
	return [parseInt(head.slice(1), 10), rest.slice(0, sp2), rest.slice(sp2 + 1)];
}

/** Decode a run of log records: sliced as BYTES, decoded one by one. */
function records(buf: Buffer): [number, string, string][] {
	const out: [number, string, string][] = [];
	for (let i = 0; i + LOG_REC <= buf.length; i += LOG_REC) {
		out.push(parse(buf.subarray(i, i + LOG_REC).toString("utf8").trimEnd()));
	}
	return out;
}

/** Memories [lo,hi) in one read. */
function logSlice(d: string, lo: number, hi: number): [number, string, string][] {
	const fd = openSync(logPath(d), "r");
	try {
		const buf = Buffer.alloc((hi - lo) * LOG_REC);
		const n = readSync(fd, buf, 0, buf.length, lo * LOG_REC);
		return records(buf.subarray(0, n));
	} finally {
		closeSync(fd);
	}
}

/** (id, date, text) of memory i, in one seek. */
function logGet(d: string, i: number): [number, string, string] {
	return logSlice(d, i, i + 1)[0];
}

/** Every memory, streamed. A search reads the whole log but must not HOLD it. */
function* logScan(d: string): Generator<[number, string, string]> {
	const fd = openSync(logPath(d), "r");
	try {
		const chunk = LOG_REC * 4096;
		const buf = Buffer.alloc(chunk);
		for (;;) {
			const n = readSync(fd, buf, 0, chunk, null);
			if (!n) return;
			yield* records(buf.subarray(0, n));
		}
	} finally {
		closeSync(fd);
	}
}

/** The summary of block [lo,hi), in one seek. null if not built yet. */
function treeGet(d: string, lo: number, hi: number): string | null {
	const size = hi - lo;
	const width = treeRec(size);
	let rec: Buffer;
	try {
		const fd = openSync(treePath(d, size), "r");
		try {
			const buf = Buffer.alloc(width);
			const n = readSync(fd, buf, 0, width, Math.floor(lo / size) * width);
			rec = buf.subarray(0, n);
		} finally {
			closeSync(fd);
		}
	} catch (e: any) {
		if (e?.code === "ENOENT") return null; // not built yet; any other failure is real
		throw e;
	}
	// Decode strictly, like Python's rec.decode(): invalid UTF-8 is a corrupt
	// summary, not garbage text. (A literal U+FFFD in a summary is fine.)
	let s: string;
	try {
		s = new TextDecoder("utf-8", { fatal: true }).decode(rec);
	} catch {
		die(`The summary of #${lo}-${hi - 1} is corrupt. Run: ${ME} forget ${lo}-${hi - 1}`);
	}
	return s!.trimEnd() || null;
}

function pad(text: string, rec: number): Buffer {
	const b = Buffer.from(text, "utf8");
	if (b.length > rec - 1) die(`Too long: ${b.length} bytes. The record holds ${rec - 1}.`);
	return Buffer.concat([b, Buffer.alloc(rec - 1 - b.length, 0x20), Buffer.from("\n")]);
}

// ---------------------------------------------------------------- lock

/** Exclusive, cross-process lock: an atomic mkdir with spin/backoff and stale
 * breaking. (The Python original uses flock; see the header comment.) */
function locked(d: string): () => void {
	const p = join(d, ".lockdir");
	const start = Date.now();
	const wait = new Int32Array(new SharedArrayBuffer(4));
	for (;;) {
		try {
			mkdirSync(p);
			return () => {
				try {
					rmdirSync(p);
				} catch {
					/* already gone */
				}
			};
		} catch (e: any) {
			if (e?.code !== "EEXIST") throw e;
			try {
				// A crashed holder never releases; a live holder holds it for
				// milliseconds, so a lock far older than that is debris.
				if (Date.now() - statSync(p).mtimeMs > 60_000) {
					rmdirSync(p);
					continue;
				}
			} catch {
				/* vanished between stat and rmdir: retry */
				continue;
			}
			if (Date.now() - start > 30_000) die(`The memory at ${pretty(d)} is locked by another process.`);
			Atomics.wait(wait, 0, 0, 10);
		}
	}
}

/** Append memories; ids are assigned INSIDE the lock. Returns the first id. */
function logAppend(d: string, items: [string, string][]): number {
	const unlock = locked(d);
	try {
		repair(logPath(d), LOG_REC);
		const base = logLen(d);
		const fd = openSync(logPath(d), "a");
		try {
			items.forEach(([date, text], k) => {
				writeSync(fd, pad(`#${base + k} ${date} ${text}`, LOG_REC));
			});
			fsyncSync(fd);
		} finally {
			closeSync(fd);
		}
		return base;
	} finally {
		unlock();
	}
}

/** Write block [lo,hi). Only ever appends one record to one level file. */
function treePutLocked(d: string, lo: number, hi: number, text: string): boolean {
	const size = hi - lo;
	const width = treeRec(size);
	const p = treePath(d, size);
	repair(p, width);
	if (count(p, width) !== Math.floor(lo / size)) return false;
	const fd = openSync(p, "a");
	try {
		writeSync(fd, pad(text, width));
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
	return true;
}

function treePut(d: string, lo: number, hi: number, text: string): boolean {
	const unlock = locked(d);
	try {
		return treePutLocked(d, lo, hi, text);
	} finally {
		unlock();
	}
}

/** Forget block [lo,hi) and every block built from it. The log is untouched. */
function treeDrop(d: string, lo: number, hi: number): [number, number][] {
	const gone: [number, number][] = [];
	let size = hi - lo;
	const unlock = locked(d);
	try {
		while (size <= logLen(d)) {
			const p = treePath(d, size);
			const width = treeRec(size);
			const k = Math.floor(lo / size);
			const n = count(p, width);
			if (n > k) {
				for (let i = k; i < n; i++) gone.push([i * size, (i + 1) * size]);
				truncateSync(p, k * width);
			}
			size *= 2;
		}
		return gone;
	} finally {
		unlock();
	}
}

function supersededMap(d: string): Map<number, number> {
	const out = new Map<number, number>();
	const p = join(d, "SUPERSEDED");
	if (!existsSync(p)) return out;
	for (const line of readFileSync(p, "utf8").split("\n")) {
		const m = /^(\d+) (\d+)$/.exec(line.trim());
		if (m) out.set(+m[1], +m[2]);
	}
	return out;
}

function markSuperseded(d: string, oldId: number, newId: number): void {
	const unlock = locked(d);
	try {
		const p = join(d, "SUPERSEDED");
		const prev = existsSync(p) ? readFileSync(p, "utf8") : "";
		const tmp = `${p}.${process.pid}.tmp`;
		writeFileSync(tmp, `${prev}${prev && !prev.endsWith("\n") ? "\n" : ""}${oldId} ${newId}\n`, "utf8");
		renameSync(tmp, p);
	} finally {
		unlock();
	}
}

function logTombstone(d: string, id: number, date: string): void {
	const unlock = locked(d);
	try {
		repair(logPath(d), LOG_REC);
		const fd = openSync(logPath(d), "r+");
		try {
			const rec = pad(`#${id} ${date} ${TOMBSTONE}`, LOG_REC);
			writeSync(fd, rec, 0, rec.length, id * LOG_REC);
			fsyncSync(fd);
		} finally {
			closeSync(fd);
		}
	} finally {
		unlock();
	}
}

function dropLeaf(d: string, id: number): void {
	const lo = id % 2 === 0 ? id : id - 1;
	treeDrop(d, lo, lo + 2);
}

// ---------------------------------------------------------------- parsing

function blockId(s: string): [number, number] {
	const m = /^(\d+)-(\d+)$/.exec(s);
	if (!m) die(`'${s}' is not a block id. Copy it from the prompt.`);
	const lo = parseInt(m[1], 10);
	const hi = parseInt(m[2], 10) + 1;
	const n = hi - lo;
	if (n < 2 || n & (n - 1) || lo % n) {
		die(`${s} is not a block. Copy the id printed by wake, like 16-31.`);
	}
	return [lo, hi];
}

function summaryChars(ctx: Ctx, size: number): number {
	return size <= RAW_MAX ? ctx.knobs.ENTRY_CHARS : treeChars(size);
}

function check(ctx: Ctx, text: string, limit = ctx.knobs.ENTRY_CHARS): string {
	text = text.trim();
	if (!text) die("Empty. A memory is one line of text.");
	if (text.includes("\n") || text.includes("\r")) {
		die(`${text.split("\n").length} lines. A memory is one line: merge them, or note them separately.`);
	}
	if (text.includes("\0")) die("A memory cannot contain NUL bytes.");
	const n = byteLen(text);
	if (n > limit) {
		die(`Too long: ${n} bytes, limit ${limit}. Non-ASCII characters cost 2–4 bytes each. Compress it further.`);
	}
	return text;
}

// ---------------------------------------------------------------- naps

/** Blocks that can be built and have not been, smallest first. */
function pending(ctx: Ctx, T: number, limit?: number): [number, number][] {
	const todo: [number, number][] = [];
	let size = 2;
	while (size <= T) {
		const have = count(treePath(ctx.d, size), treeRec(size));
		for (let k = have; k < Math.floor(T / size); k++) {
			todo.push([k * size, (k + 1) * size]);
			if (limit && todo.length >= limit) return todo;
		}
		size *= 2;
	}
	return todo;
}

function pendingCount(ctx: Ctx, T: number): number {
	let n = 0;
	let size = 2;
	while (size <= T) {
		n += Math.max(0, Math.floor(T / size) - count(treePath(ctx.d, size), treeRec(size)));
		size *= 2;
	}
	return n;
}

function napPrompt(ctx: Ctx, lo: number, hi: number, left: number): string {
	const limit = summaryChars(ctx, hi - lo);
	let body: string;
	if (hi - lo <= RAW_MAX) {
		const sup = supersededMap(ctx.d);
		const rows = logSlice(ctx.d, lo, hi)
			.filter((e) => !isDeleted(e[2]) && !sup.has(e[0]))
			.map((e) => `  #${e[0]} ${e[1]} ${e[2]}`);
		body = rows.join("\n") || "  (every memory in this block was deleted or superseded)";
	} else {
		const mid = Math.floor((lo + hi) / 2);
		const halves: string[] = [];
		for (const [a, b] of [
			[lo, mid],
			[mid, hi],
		] as [number, number][]) {
			const s = treeGet(ctx.d, a, b);
			if (s === null) {
				die(`The summary of #${a}-${b - 1} is blank. Run: ${ME} forget ${a}-${b - 1}`);
			}
			halves.push(`  #${a}-${b - 1} ${s}`);
		}
		body = halves.join("\n");
	}
	const tail = !left
		? ""
		: `\n${left === 1 ? "1 compression remains" : `${left} compressions remain`} after this one.`;
	return (
		`Compress memories #${lo}-${hi - 1} into one line of at most ${limit} bytes.\n` +
		`Keep what has lasting effect, drop what does not. Invent nothing.\n\n` +
		`${body}\n${tail}\n` +
		`Run: ${ME} nap ${lo}-${hi - 1} "<your line>"`
	);
}

function nextNap(ctx: Ctx, T: number): string | null {
	const todo = pending(ctx, T, 1);
	if (!todo.length) return null;
	return napPrompt(ctx, todo[0][0], todo[0][1], pendingCount(ctx, T) - 1);
}

// ---------------------------------------------------------------- commands

function cmdInit(args: string[]): string {
	if (args.length) die(`usage: ${ME} init`);
	const d = memoryDir();
	const fresh = !isDir(d);
	mkdirSync(join(d, "TREE"), { recursive: true });
	closeSync(openSync(logPath(d), "a"));
	if (!existsSync(join(d, "config"))) writeConfig(d, {});
	overrides(d); // validate the config file, as the original does
	const head = fresh
		? `Created ${pretty(d)}: this machine's memory, one identity, forever.`
		: `Found ${pretty(d)}: ${plural(logLen(d), "memory")}.`;
	return `${head}\nSizes live in ${pretty(d)}/config; the defaults are fine.`;
}

/** Split the document into parts that survive any harness's output cap. */
function paginate(ctx: Ctx, lines: string[]): string[][] {
	const parts: string[][] = [];
	let cur: string[] = [];
	let size = 0;
	for (const line of lines) {
		const n = byteLen(line) + 1;
		if (cur.length && (cur.length >= ctx.knobs.PART_LINES || size + n > ctx.knobs.PART_CHARS)) {
			parts.push(cur);
			cur = [];
			size = 0;
		}
		cur.push(line);
		size += n;
	}
	if (cur.length) parts.push(cur);
	return parts;
}

function fmtEntry(e: [number, string, string], sup?: Map<number, number>): string {
	const tag = sup?.has(e[0]) ? ` [superseded by #${sup.get(e[0])}]` : "";
	return `#${e[0]} ${e[1]} ${e[2]}${tag}`;
}

function blockLine(d: string, lo: number, hi: number, text: string): string {
	return `#${lo}-${hi - 1} [${logGet(d, lo)[1]}..${logGet(d, hi - 1)[1]}] ${text}`;
}

function cmdWake(ctx: Ctx, args: string[]): string {
	const now = logLen(ctx.d);
	let k = 1;
	let T = now;
	if (args.length) {
		if (args.length > 2 || !args.every((a) => /^\d+$/.test(a))) die(`usage: ${ME} wake [part [T]]`);
		k = parseInt(args[0], 10);
		if (args.length === 2) {
			T = parseInt(args[1], 10);
			if (T > now) die(`T=${T}, but the log holds ${plural(now, "memory")}. Run: ${ME} wake`);
		}
	}
	if (!T) {
		return `No memories yet. Record the first with: ${ME} note "<one line>"\nYou are awake.`;
	}
	const lines: string[] = [];
	const sup = supersededMap(ctx.d);
	for (const [lo, hi] of cover(T, ctx.knobs.WAKE_LINES)) {
		if (hi - lo === 1) {
			const e = logGet(ctx.d, lo);
			if (!isDeleted(e[2])) lines.push(fmtEntry(e, sup));
		} else {
			let s = treeGet(ctx.d, lo, hi);
			if (s === null) {
				const nap = nextNap(ctx, T);
				if (nap) {
					die(
						`Cannot wake: the memory context needs #${lo}-${hi - 1}, which is not compressed yet.\n` +
							`Do the ${plural(pendingCount(ctx, T), "compression")} below, then run ${ME} wake again.\n\n${nap}`,
					);
				}
				s = treeGet(ctx.d, lo, hi); // a parallel session may have paid it
			}
			if (s === null) {
				die(`The summary of #${lo}-${hi - 1} is blank. Run: ${ME} forget ${lo}-${hi - 1}`);
			}
			lines.push(blockLine(ctx.d, lo, hi, s));
		}
	}
	const parts = paginate(ctx, lines);
	if (k < 1 || k > parts.length) {
		die(`No part ${k}: the memory has ${plural(parts.length, "part")}. Run: ${ME} wake`);
	}
	const out: string[] = [];
	if (parts.length > 1) {
		out.push(`Your memory, part ${k} of ${parts.length}, oldest first (${plural(T, "memory")}).`);
	}
	out.push(parts[k - 1].join("\n"));
	if (k < parts.length) {
		out.push(`Not awake yet. Run: ${ME} wake ${k + 1} ${T}`);
	} else {
		out.push("You are awake.");
		const nap = nextNap(ctx, T);
		if (nap) out.push("", nap);
	}
	return out.join("\n");
}

function cmdNote(ctx: Ctx, args: string[]): string {
	if (args.length !== 1) die(`usage: ${ME} note "<one line, at most ${ctx.knobs.ENTRY_CHARS} bytes>"`);
	const text = check(ctx, args[0]);
	for (const e of logScan(ctx.d)) {
		if (!isDeleted(e[2]) && e[2] === text) return `Already noted as #${e[0]}.`;
	}
	const i = logAppend(ctx.d, [[today(), text]]);
	let out = `Saved as #${i}.`;
	const nap = nextNap(ctx, i + 1);
	if (nap) out += `\n\n${nap}`;
	return out;
}

function cmdNap(ctx: Ctx, args: string[]): string {
	const T = logLen(ctx.d);
	let said = false;
	const out: string[] = [];
	if (args.length) {
		said = true;
		if (args.length !== 2) die(`usage: ${ME} nap <lo>-<hi> "<one line>"`);
		const [lo, hi] = blockId(args[0]);
		const todo = pending(ctx, T, 1);
		if (!todo.length) return "Nothing left to compress.";
		if (lo !== todo[0][0] || hi !== todo[0][1]) {
			if (treeGet(ctx.d, lo, hi) !== null) {
				out.push(`${lo}-${hi - 1} is already settled.`);
			} else {
				die(`Wrong block: ${args[0]}. Blocks are built in order; the next is ${todo[0][0]}-${todo[0][1] - 1}. Run: ${ME} nap`);
			}
		} else if (!treePut(ctx.d, lo, hi, check(ctx, args[1], summaryChars(ctx, hi - lo)))) {
			out.push(`${lo}-${hi - 1} was settled or forgotten meanwhile.`);
		} else {
			out.push(`${lo}-${hi - 1} saved.`);
		}
	}
	const nap = nextNap(ctx, T);
	if (!nap) {
		out.push("Nothing left to compress.");
		return out.join("\n");
	}
	out.push((said ? "\n" : "") + nap);
	return out.join("\n");
}

function cmdConfig(ctx: Ctx, args: string[]): string {
	let over: Record<string, number>;
	if (args.length) {
		const unlock = locked(ctx.d);
		try {
			over = overrides(ctx.d);
			for (const a of args) {
				const eq = a.indexOf("=");
				const k = (eq < 0 ? a : a.slice(0, eq)).trim().toUpperCase();
				const v = eq < 0 ? "" : a.slice(eq + 1).trim();
				if (eq < 0 || !Object.hasOwn(KNOBS, k)) {
					die(`usage: ${ME} config [NAME=VALUE ...]   # NAME one of ${Object.keys(KNOBS).join(", ")}`);
				}
				if (v) over[k] = size(k, v);
				else delete over[k];
			}
			writeConfig(ctx.d, over);
		} finally {
			unlock();
		}
	} else {
		over = overrides(ctx.d);
	}
	return Object.entries(KNOBS)
		.map(
			([k, [def, what]]) =>
				`${k.padEnd(12)} ${String(Object.hasOwn(over, k) ? over[k] : def).padEnd(7)} ${what}${Object.hasOwn(over, k) ? ` (default ${def})` : ""}`,
		)
		.join("\n");
}

function cmdForget(ctx: Ctx, args: string[]): string {
	if (args.length !== 1) die(`usage: ${ME} forget <lo>-<hi>`);
	const [lo, hi] = blockId(args[0]);
	const gone = treeDrop(ctx.d, lo, hi);
	if (!gone.length) die(`No summary at ${args[0]}.`);
	return `Forgot ${plural(gone.length, "summary")}, from ${gone[0][0]}-${gone[0][1] - 1} up. Run: ${ME} nap`;
}

function cmdDelete(ctx: Ctx, args: string[]): string {
	if (args.length !== 1 || !/^\d+$/.test(args[0])) die(`usage: ${ME} delete <id>`);
	const id = +args[0];
	if (id >= logLen(ctx.d)) die(`No memory #${id}.`);
	const e = logGet(ctx.d, id);
	if (isDeleted(e[2])) return `#${id} is already deleted.`;
	logTombstone(ctx.d, id, e[1]);
	dropLeaf(ctx.d, id);
	let msg = `Deleted #${id}.`;
	const p = pendingCount(ctx, logLen(ctx.d));
	if (p) msg += `\n${plural(p, "compression")} pending. Run: ${ME} nap`;
	return msg;
}

function cmdSupersede(ctx: Ctx, args: string[]): string {
	if (args.length !== 2 || !/^\d+$/.test(args[0])) die(`usage: ${ME} supersede <id> "<one line>"`);
	const oldId = +args[0];
	if (oldId >= logLen(ctx.d)) die(`No memory #${oldId}.`);
	if (isDeleted(logGet(ctx.d, oldId)[2])) die(`#${oldId} is deleted.`);
	const text = check(ctx, args[1]);
	const newId = logAppend(ctx.d, [[today(), text]]);
	markSuperseded(ctx.d, oldId, newId);
	dropLeaf(ctx.d, oldId);
	let msg = `Superseded #${oldId} with #${newId}.`;
	const p = pendingCount(ctx, logLen(ctx.d));
	if (p) msg += `\n${plural(p, "compression")} pending. Run: ${ME} nap`;
	return msg;
}

const wordSegmenter = new Intl.Segmenter("und", { granularity: "word" });

function tokens(text: string): string[] {
	const out: string[] = [];
	for (const part of wordSegmenter.segment(text.normalize("NFC").toLowerCase())) {
		if (!part.isWordLike) continue;
		const w = part.segment.normalize("NFC");
		out.push(w);
		const bare = w.normalize("NFD").replace(/\p{M}/gu, "");
		if (bare && bare !== w) out.push(bare);
	}
	return out;
}

function cmdSearch(ctx: Ctx, args: string[]): string {
	if (!args.length) die(`usage: ${ME} search <words>`);
	const terms = [...new Set(tokens(args.join(" ")))];
	if (!terms.length) die("Query has no searchable words.");
	const want = new Set(terms);
	const sup = supersededMap(ctx.d);
	let totalDocs = 0;
	let totalLen = 0;
	const matched: { e: [number, string, string]; tf: Map<string, number>; len: number }[] = [];
	for (const e of logScan(ctx.d)) {
		if (isDeleted(e[2]) || sup.has(e[0])) continue;
		totalDocs++;
		const tk = tokens(`${e[1]} ${e[2]}`);
		totalLen += tk.length;
		const tf = new Map<string, number>();
		let hits = 0;
		for (const t of tk) {
			if (!want.has(t)) continue;
			tf.set(t, (tf.get(t) ?? 0) + 1);
			hits++;
		}
		if (hits) matched.push({ e, tf, len: tk.length });
	}
	if (!matched.length) return "No match.";
	const avgdl = totalLen / Math.max(1, totalDocs);
	const df = new Map<string, number>();
	for (const m of matched) for (const t of m.tf.keys()) df.set(t, (df.get(t) ?? 0) + 1);
	const k1 = 1.2;
	const b = 0.75;
	const scored = matched
		.map((m) => {
			let s = 0;
			for (const [t, f] of m.tf) {
				const n = df.get(t) ?? 0;
				const idf = Math.log(1 + (totalDocs - n + 0.5) / (n + 0.5));
				s += idf * ((f * (k1 + 1)) / (f + k1 * (1 - b + (b * m.len) / avgdl)));
			}
			return { e: m.e, score: s };
		})
		.sort((a, b2) => b2.score - a.score || b2.e[0] - a.e[0]);
	const out: string[] = [];
	let size = 0;
	for (const s of scored) {
		const line = fmtEntry(s.e);
		const n = byteLen(line) + 1;
		if (out.length && size + n > ctx.knobs.PART_CHARS) break;
		out.push(line);
		size += n;
	}
	const tail = out.length < scored.length ? `Top ${out.length} of ${scored.length} matches (ranked).` : `${plural(scored.length, "match")} (ranked).`;
	return out.join("\n") + "\n" + tail;
}

function cmdRecall(ctx: Ctx, args: string[]): string {
	if (args.length !== 1) die(`usage: ${ME} recall <regex>`);
	let pat: RegExp;
	try {
		pat = new RegExp(args[0], "iu");
	} catch {
		try {
			pat = new RegExp(args[0], "i");
		} catch (e) {
			die(`bad regex: ${(e as Error).message}`);
		}
	}
	const sup = supersededMap(ctx.d);
	let hits = 0;
	let size = 0;
	const out: string[] = [];
	for (const e of logScan(ctx.d)) {
		if (isDeleted(e[2]) || sup.has(e[0])) continue;
		const line = `#${e[0]} ${e[1]} ${e[2]}`;
		if (!pat.test(line)) continue;
		hits++;
		out.push(line);
		size += byteLen(line) + 1;
		while (size > ctx.knobs.PART_CHARS) size -= byteLen(out.shift()!) + 1;
	}
	if (!hits) return "No match.";
	const tail =
		out.length < hits
			? `Newest ${out.length} of ${plural(hits, "match")}. Narrow the regex.`
			: `${plural(hits, "match")}.`;
	return out.join("\n") + "\n" + tail;
}

function cmdZoom(ctx: Ctx, args: string[]): string {
	if (args.length !== 1) die(`usage: ${ME} zoom <lo>-<hi>   # a block id, as wake prints them`);
	const [lo, hi] = blockId(args[0]);
	const T = logLen(ctx.d);
	if (lo >= T) die(`#${args[0]} is beyond the memory: it holds ${plural(T, "memory")}. Run: ${ME} wake`);
	const mid = Math.floor((lo + hi) / 2);
	const sup = supersededMap(ctx.d);
	const out: string[] = [];
	for (const [a, b] of [
		[lo, mid],
		[mid, hi],
	] as [number, number][]) {
		if (a >= T) continue; // the future: no memories there yet
		if (b - a === 1) {
			const e = logGet(ctx.d, a);
			if (!isDeleted(e[2])) out.push(fmtEntry(e, sup));
		} else {
			const s = treeGet(ctx.d, a, b);
			out.push(blockLine(ctx.d, a, b, s ?? "not compressed yet"));
		}
	}
	return out.join("\n");
}

function validDate(s: string): boolean {
	const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
	if (!m) return false;
	// setFullYear, not the constructor: new Date(50, …) means 1950.
	const d = new Date(0);
	d.setFullYear(+m[1], +m[2] - 1, +m[3]);
	return +m[1] >= 1 && d.getFullYear() === +m[1] && d.getMonth() === +m[2] - 1 && d.getDate() === +m[3];
}

/** Bulk-append historical memories: 'YYYY-MM-DD <text>' per line. */
function cmdImport(ctx: Ctx, args: string[]): string {
	if (args.length !== 1) die(`usage: ${ME} import <file>   # lines of 'YYYY-MM-DD <text>'`);
	const bytes = readFileSync(args[0]); // a missing file is a filesystem error, reported as such
	let raw: string;
	try {
		raw = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
	} catch {
		die(`${pretty(args[0])} is not UTF-8 text. Convert it, then import again.`);
	}
	let last = logLen(ctx.d) ? logGet(ctx.d, logLen(ctx.d) - 1)[1] : "0000-00-00";
	const out: [string, string][] = [];
	const lines = raw.split("\n");
	for (let i = 1; i <= lines.length; i++) {
		const line = lines[i - 1];
		if (!line.trim()) continue;
		const sp = line.indexOf(" ");
		const date = sp < 0 ? line : line.slice(0, sp);
		let text = sp < 0 ? "" : line.slice(sp + 1);
		if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) die(`line ${i}: expected 'YYYY-MM-DD <text>', got: ${line}`);
		if (!validDate(date)) die(`line ${i}: ${date} is not a real date.`);
		if (date < last) die(`line ${i}: date ${date} precedes the previous memory (${last}).`);
		text = text.trim();
		const n = byteLen(text);
		if (!text || n > ctx.knobs.ENTRY_CHARS) die(`line ${i}: ${n} bytes, limit ${ctx.knobs.ENTRY_CHARS}.`);
		out.push([date, text]);
		last = date;
	}
	if (!out.length) die(`${pretty(args[0])} has no memories.`);
	const base = logAppend(ctx.d, out);
	let msg = `Imported ${plural(out.length, "memory")}, #${base} to #${base + out.length - 1}.`;
	const p = pendingCount(ctx, logLen(ctx.d));
	if (p) msg += `\n${plural(p, "compression")} pending. Run: ${ME} nap`;
	return msg;
}

// ---------------------------------------------------------------- entry

type Cmd = (ctx: Ctx, args: string[]) => string;

const COMMANDS: Record<string, Cmd> = {
	wake: cmdWake,
	note: cmdNote,
	nap: cmdNap,
	recall: cmdRecall,
	search: cmdSearch,
	zoom: cmdZoom,
	delete: cmdDelete,
	supersede: cmdSupersede,
	forget: cmdForget,
	config: cmdConfig,
	import: cmdImport,
};

const USAGE = `OptMem: a permanent memory for AI agents.

  ${ME} init                  create this memory.
  ${ME} wake [part [T]]       read your memory. Run first, every session.
  ${ME} note "..."            record one memory: one short line.
  ${ME} nap [id "..."]        do the pending compressions.
  ${ME} recall <regex>        search live memories by JavaScript regex.
  ${ME} search <words>        search live memories ranked by BM25 keywords.
  ${ME} supersede <id> "..."  record a replacement for memory #id.
  ${ME} delete <id>           erase memory #id in place.
  ${ME} zoom <lo>-<hi>        open a tree node: its two halves.
  ${ME} forget <lo>-<hi>      drop a bad summary; nap rebuilds it.
  ${ME} config [NAME=N]       show this memory's sizes, or change one.
  ${ME} import <file>         bulk-load dated memories (bootstrap only).

The memories live in ~/.optmem/memory, or in $MEMORY_DIR if set.`;

/** The existing store, with this memory's sizes applied over the defaults. */
function context(): Ctx {
	const d = store();
	const ctx: Ctx = {
		d,
		knobs: {
			WAKE_LINES: KNOBS.WAKE_LINES[0],
			ENTRY_CHARS: KNOBS.ENTRY_CHARS[0],
			PART_CHARS: KNOBS.PART_CHARS[0],
			PART_LINES: KNOBS.PART_LINES[0],
		},
	};
	Object.assign(ctx.knobs, overrides(d));
	return ctx;
}

export interface MemoResult {
	code: number;
	output: string;
}

function toMemoError(e: unknown): MemoResult | null {
	if (e instanceof MemoError) return { code: 1, output: (e as Error).message };
	const pe = e as NodeJS.ErrnoException;
	if (pe && typeof pe.code === "string") {
		const where = pretty(pe.path ? String(pe.path) : memoryDir());
		// "ENOENT: no such file or directory, open '…'" -> "No such file or directory"
		const why = String(pe.message).split(",")[0].replace(/^[A-Z]+: /, "");
		return { code: 1, output: `${where}: ${why.charAt(0).toUpperCase()}${why.slice(1)}.` };
	}
	return null;
}

/** Run one memo command, same contract as the Python CLI: exit code + text. */
export function runMemo(argv: string[]): MemoResult {
	try {
		const cmd = argv[0];
		if (!cmd) return { code: 0, output: USAGE };
		if (cmd === "init") return { code: 0, output: cmdInit(argv.slice(1)) };
		if (!Object.hasOwn(COMMANDS, cmd)) return { code: 1, output: `No such command: ${cmd}\n\n${USAGE}` };
		return { code: 0, output: COMMANDS[cmd](context(), argv.slice(1)) };
	} catch (e) {
		const r = toMemoError(e);
		if (r) return r;
		throw e;
	}
}

export function napGuarded(range: string, text: string, expectedPrompt: string): MemoResult {
	try {
		const ctx = context();
		const [lo, hi] = blockId(range);
		const clean = check(ctx, text, summaryChars(ctx, hi - lo));
		const unlock = locked(ctx.d);
		try {
			const T = logLen(ctx.d);
			const todo = pending(ctx, T, 1);
			if (!todo.length || todo[0][0] !== lo || todo[0][1] !== hi) {
				return { code: 1, output: `Wrong block: ${range}. Run: ${ME} nap` };
			}
			if (cleanNapTask(napPrompt(ctx, lo, hi, 0)) !== cleanNapTask(expectedPrompt)) {
				return { code: 1, output: `Block content changed since ${ME} nap prompt was read; stale summary discarded. Run: ${ME} nap` };
			}
			if (!treePutLocked(ctx.d, lo, hi, clean)) {
				return { code: 1, output: `${lo}-${hi - 1} was settled or forgotten meanwhile.` };
			}
			return { code: 0, output: `${lo}-${hi - 1} saved.` };
		} finally {
			unlock();
		}
	} catch (e) {
		const r = toMemoError(e);
		if (r) return r;
		return { code: 1, output: (e as Error).message };
	}
}

export function cleanNapTask(p: string): string {
	return p
		.split("\n")
		.filter((l) => !/^Run: /.test(l) && !/^(?:1 compression remains|\d+ compressions remain) after this one\.$/.test(l))
		.join("\n")
		.trim();
}

/** The newest `n` memories and this memory's entry limit: what auto-note
 * already knows, and how long its line may be. Throws like any command. */
export function recent(n: number): { lines: string[]; entryChars: number } {
	const ctx = context();
	const T = logLen(ctx.d);
	const sup = supersededMap(ctx.d);
	const lines = logSlice(ctx.d, Math.max(0, T - n), T)
		.filter((e) => !isDeleted(e[2]) && !sup.has(e[0]))
		.map((e) => `#${e[0]} ${e[1]} ${e[2]}`);
	return { lines, entryChars: ctx.knobs.ENTRY_CHARS };
}

/** How many memories there are, and how many compressions are pending.
 * Throws like any command. */
export function stats(): { memories: number; pending: number } {
	const ctx = context();
	const T = logLen(ctx.d);
	return { memories: T, pending: pendingCount(ctx, T) };
}

// CLI entry: `node memo.ts <command> [args]`.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	const res = runMemo(process.argv.slice(2));
	console.log(res.output);
	process.exit(res.code);
}
