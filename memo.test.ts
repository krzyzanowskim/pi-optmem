import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdtempSync, mkdirSync, openSync, readFileSync, rmSync, rmdirSync, statSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { cleanNapTask, napGuarded, runMemo, stats } from "./memo.ts";

const cleanups: string[] = [];
const memoPath = new URL("./memo.ts", import.meta.url).pathname;

afterEach(() => {
	while (cleanups.length) rmSync(cleanups.pop()!, { recursive: true, force: true });
});

function fresh(init = true): string {
	const root = mkdtempSync(join(tmpdir(), "optmem-test-"));
	cleanups.push(root);
	process.env.MEMORY_DIR = join(root, "memory");
	if (init) assert.equal(runMemo(["init"]).code, 0);
	return process.env.MEMORY_DIR;
}

function run(...args: string[]) {
	return runMemo(args);
}

function settle(): void {
	for (let i = 0; i < 10000; i++) {
		const result = run("nap");
		if (result.output.includes("Nothing left to compress")) return;
		const match = result.output.match(/Run: memo nap (\d+-\d+) /);
		assert.ok(match, result.output);
		const saved = run("nap", match[1], `summary for ${match[1]}`);
		assert.equal(saved.code, 0, saved.output);
	}
	assert.fail("compression did not finish");
}

test("missing stores stay missing and empty stores validate notes", () => {
	const dir = fresh(false);
	const missing = run("wake");
	assert.equal(missing.code, 1);
	assert.match(missing.output, /No memory at/);
	assert.equal(run("init").code, 0);
	assert.equal(statSync(dir).isDirectory(), true);
	const empty = run("wake");
	assert.equal(empty.code, 0);
	assert.match(empty.output, /No memories yet/);
	assert.match(empty.output, /You are awake\.$/);
	assert.equal(run("note", "x".repeat(281)).code, 1);
	assert.equal(run("note", "two\nlines").code, 1);
	assert.equal(run("note", "   ").code, 1);
});

test("summary trees support wake, recall, zoom, forget and rebuild", () => {
	const dir = fresh();
	const seed = join(dir, "seed.txt");
	writeFileSync(seed, Array.from({ length: 100 }, (_, i) => `2020-01-01 memory number ${i}, a lasting fact`).join("\n"));
	assert.equal(run("import", seed).code, 0);
	assert.equal(run("config", "WAKE_LINES=2").code, 0);
	assert.equal(run("wake").code, 1);
	settle();
	assert.deepEqual(stats(), { memories: 100, pending: 0 });
	assert.equal(run("config", "WAKE_LINES=96").code, 0);
	const awake = run("wake");
	assert.equal(awake.code, 0, awake.output);
	assert.match(awake.output, /#99 2020-01-01 memory number 99/);
	assert.match(run("recall", "^#7 ").output, /memory number 7,/);
	assert.match(run("zoom", "0-3").output, /#0-1 \[2020-01-01\.\.2020-01-01\] summary for 0-1/);
	assert.equal(run("zoom", "3-9").code, 1);
	assert.equal(run("config", "WAKE_LINES=2").code, 0);
	const before = statSync(join(dir, "TREE", "32")).size;
	assert.equal(run("forget", "16-31").code, 0);
	assert.ok(statSync(join(dir, "TREE", "32")).size < before);
	assert.equal(run("wake").code, 1);
	const duplicate = run("nap", "0-1", "overwrite");
	assert.equal(duplicate.code, 0);
	assert.match(duplicate.output, /already settled/);
	const wrong = run("nap", "0-31", "out of order");
	assert.equal(wrong.code, 1);
	assert.match(wrong.output, /Wrong block/);
	settle();
	assert.equal(run("wake").code, 0);
});

test("UTF-8 records and as-of-T wakes stay stable", () => {
	fresh();
	assert.equal(run("note", "reunião com João: coração tranquilo").code, 0);
	assert.equal(run("note", "plain ascii after accents").code, 0);
	assert.match(run("recall", "coração").output, /João/);
	assert.match(run("recall", "plain ascii after").output, /#1 /);
	assert.equal(run("note", "ã".repeat(150)).code, 1);
	settle();
	const before = run("wake", "1", "2");
	assert.equal(before.code, 0, before.output);
	assert.equal(run("note", "lands between wake calls").code, 0);
	assert.deepEqual(run("wake", "1", "2"), before);
	assert.equal(run("wake", "1", "99").code, 1);
});

test("config changes reading budgets and rejects invalid values", () => {
	fresh();
	for (let i = 0; i < 20; i++) assert.equal(run("note", `memory ${i}`).code, 0);
	settle();
	assert.equal(run("config", "WAKE_LINES=12").code, 0);
	assert.ok(run("wake").output.split("\n").length <= 13);
	assert.equal(run("config", "WAKE_LINES=").code, 0);
	for (const bad of ["WAKE_LINES=0", "WAKE_LINES=x", "ENTRY_CHARS=999", "NOPE=1", "WAKE_LINES"]) {
		assert.equal(run("config", bad).code, 1, bad);
	}
});

test("imports reject invalid dates without appending", () => {
	const dir = fresh();
	const badDate = join(dir, "bad-date.txt");
	writeFileSync(badDate, "2027-99-99 impossible\n");
	assert.equal(run("import", badDate).code, 1);
	assert.equal(stats().memories, 0);
	const invalidUtf8 = join(dir, "latin1.txt");
	writeFileSync(invalidUtf8, Buffer.from("2027-01-01 caf\xe9\n", "latin1"));
	assert.equal(run("import", invalidUtf8).code, 1);
	assert.equal(stats().memories, 0);
	const valid = join(dir, "valid.txt");
	writeFileSync(valid, "2027-01-01 first\n2027-01-02 second\n");
	assert.equal(run("import", valid).code, 0);
	const earlier = join(dir, "earlier.txt");
	writeFileSync(earlier, "2026-01-01 too early\n");
	assert.equal(run("import", earlier).code, 1);
	assert.equal(stats().memories, 2);
});

test("blank and corrupt summaries name forget as the recovery", () => {
	const dir = fresh();
	for (let i = 0; i < 4; i++) assert.equal(run("note", `memory ${i}`).code, 0);
	for (const [id, text] of [["0-1", "one"], ["2-3", "two"], ["0-3", "all"]]) {
		assert.equal(run("nap", id, text).code, 0);
	}
	assert.equal(run("config", "WAKE_LINES=2").code, 0);
	writeFileSync(join(dir, "TREE", "2"), `${" ".repeat(287)}\n`, { flag: "r+" });
	const blank = run("wake");
	assert.equal(blank.code, 1);
	assert.match(blank.output, /forget 0-1/);
	writeFileSync(join(dir, "TREE", "2"), Buffer.from([0xff, 0xfe, 1, 2]), { flag: "r+" });
	const corrupt = run("zoom", "0-3");
	assert.equal(corrupt.code, 1);
	assert.match(corrupt.output, /forget 0-1/);
});

test("parallel notes get unique fixed-width records", async () => {
	const dir = fresh();
	await Promise.all(
		Array.from({ length: 16 }, (_, i) =>
			new Promise<void>((resolve, reject) => {
				const child = spawn(process.execPath, [memoPath, "note", `parallel ${i}`], {
					env: { ...process.env, MEMORY_DIR: dir },
				});
				let stderr = "";
				child.stderr.on("data", (chunk) => (stderr += chunk));
				child.on("error", reject);
				child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(stderr || `exit ${code}`))));
			}),
		),
	);
	const bytes = readFileSync(join(dir, "LOG.txt"));
	assert.equal(bytes.length, 16 * 320);
	const ids = Array.from({ length: 16 }, (_, i) => bytes.subarray(i * 320, (i + 1) * 320).toString().split(" ")[0]);
	ids.sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));
	assert.deepEqual(ids, Array.from({ length: 16 }, (_, i) => `#${i}`));
});

test("config waits for the store lock", async () => {
	const dir = fresh();
	const lock = join(dir, ".lockdir");
	mkdirSync(lock);
	let exited = false;
	const child = spawn(process.execPath, [memoPath, "config", "WAKE_LINES=101"], {
		env: { ...process.env, MEMORY_DIR: dir },
	});
	let stderr = "";
	child.stderr.on("data", (chunk) => (stderr += chunk));
	const completion = new Promise<void>((resolve, reject) => {
		child.on("error", reject);
		child.on("close", (code) => {
			exited = true;
			code === 0 ? resolve() : reject(new Error(stderr || `exit ${code}`));
		});
	});
	await new Promise((resolve) => setTimeout(resolve, 200));
	assert.equal(exited, false);
	rmdirSync(lock);
	await completion;
	assert.match(readFileSync(join(dir, "config"), "utf8"), /^  WAKE_LINES\s+= 101/m);
});

test("torn appends are repaired before the next note", () => {
	const dir = fresh();
	writeFileSync(join(dir, "LOG.txt"), "#99 2026-01-01 half written", { flag: "a" });
	const saved = run("note", "after torn write");
	assert.equal(saved.code, 0, saved.output);
	assert.match(saved.output, /Saved as #0\./);
	assert.equal(statSync(join(dir, "LOG.txt")).size % 320, 0);
	assert.match(run("recall", "after torn").output, /#0 /);
});

test("larger tree levels get larger summary budgets and legacy widths rebuild", () => {
	const dir = fresh();
	for (let i = 0; i < 40; i++) assert.equal(run("note", `memory ${i}`).code, 0);
	let prompted32 = "";
	for (let i = 0; i < 200; i++) {
		const res = run("nap");
		if (res.output.includes("#0-31")) {
			prompted32 = res.output;
			break;
		}
		const m = res.output.match(/Run: memo nap (\d+-\d+) /);
		assert.ok(m, res.output);
		assert.equal(run("nap", m[1], `summary ${m[1]}`).code, 0);
	}
	assert.match(prompted32, /#0-31 into one line of at most 350 bytes/);
	assert.equal(run("nap", "0-31", "s".repeat(340)).code, 0);
	settle();
	const width32 = statSync(join(dir, "TREE", "32")).size;
	assert.ok(width32 > 288);
	writeFileSync(join(dir, "TREE", "32"), `${" ".repeat(287)}\n`);
	assert.equal(statSync(join(dir, "TREE", "32")).size, 288);
	stats();
	assert.equal(run("config", "WAKE_LINES=8").code, 0);
	settle();
	assert.equal(statSync(join(dir, "TREE", "32")).size, width32);
	assert.match(run("wake").output, /\[\d{4}-\d{2}-\d{2}\.\.\d{4}-\d{2}-\d{2}\]/);
});

test("delete erases in place and keeps secrets out of recall and rebuilt summaries", () => {
	const dir = fresh();
	for (const text of ["alpha fact", "secret-token-xyz", "omega fact"]) run("note", text);
	settle();
	const del = run("delete", "1");
	assert.equal(del.code, 0, del.output);
	assert.equal(statSync(join(dir, "LOG.txt")).size, 3 * 320);
	assert.equal(run("recall", "secret-token-xyz").output, "No match.");
	const prompt = run("nap").output;
	assert.ok(prompt.includes("alpha fact"));
	assert.ok(!prompt.includes("secret-token-xyz"));
	settle();
	const awake = run("wake");
	assert.equal(awake.code, 0);
	assert.ok(!awake.output.includes("secret-token-xyz"));
	assert.match(run("delete", "1").output, /already deleted/);
	assert.equal(run("delete", "99").code, 1);
});

test("supersede replaces a memory and excludes the stale version from recall and naps", () => {
	fresh();
	run("note", "Q4 scope is A");
	run("note", "unrelated quokka fact");
	const res = run("supersede", "0", "Q4 scope is B");
	assert.equal(res.code, 0, res.output);
	assert.equal(stats().memories, 3);
	const rec = run("recall", "Q4 scope").output;
	assert.match(rec, /Q4 scope is B/);
	assert.doesNotMatch(rec, /Q4 scope is A/);
	const awake = run("wake").output;
	assert.match(awake, /#0 .*Q4 scope is A \[superseded by #2\]/);
});

test("naps skip superseded entries when rebuilding", () => {
	fresh();
	run("note", "obsolete plan alpha");
	run("note", "keep beta plan");
	assert.equal(run("supersede", "0", "revised gamma plan").code, 0);
	const prompt = run("nap").output;
	assert.ok(!prompt.includes("obsolete plan alpha"), prompt);
	assert.ok(prompt.includes("keep beta plan"));
});

test("search ranks by keywords and skips deleted and superseded memories", () => {
	fresh();
	run("note", "postgres postgres postgres tuning");
	run("note", "postgres backup");
	run("note", "deprecated postgres postgres docs");
	run("delete", "2");
	const res = run("search", "postgres");
	assert.equal(res.code, 0);
	const lines = res.output.split("\n").filter((l) => l.startsWith("#"));
	assert.equal(lines.length, 2);
	assert.match(lines[0], /^#0 /);
	assert.match(lines[1], /^#1 /);
	assert.match(res.output, /ranked/);
	run("supersede", "1", "mysql backup");
	assert.doesNotMatch(run("search", "postgres backup").output, /^#1 /m);
	assert.equal(run("search", "zzzznotaword").output, "No match.");
});

test("non-Latin notes round-trip UTF-8 and respect byte limits", () => {
	fresh();
	assert.equal(run("note", "漢".repeat(94)).code, 1);
	assert.equal(run("note", "漢".repeat(90)).code, 0);
	assert.equal(run("note", "Пользователь предпочитает тихий терминал 🚀").code, 0);
	assert.match(run("recall", "пользователь ПРЕДПОЧИТАЕТ").output, /тихий терминал 🚀/);
	assert.equal(run("delete", "0").code, 0);
	assert.equal(run("recall", "漢").output, "No match.");
	settle();
	const awake = run("wake");
	assert.equal(awake.code, 0);
	assert.ok(!awake.output.includes("漢"));
	assert.ok(awake.output.includes("🚀"));
});

test("search tokenizes non-Latin scripts without spaces and folds diacritics", () => {
	fresh();
	run("note", "数据库迁移方案已经确定");
	run("note", "การย้ายฐานข้อมูลสำเร็จแล้ว");
	run("note", "إعدادات قاعدة البيانات محفوظة");
	run("note", "Décision sur le café servi");
	assert.notEqual(run("search", "数据库").output, "No match.");
	assert.match(run("search", "数据库").output, /数据库迁移方案/);
	assert.match(run("search", "ฐานข้อมูล").output, /การย้ายฐานข้อมูล/);
	assert.match(run("search", "قاعدة البيانات").output, /إعدادات قاعدة البيانات/);
	assert.match(run("search", "cafe").output, /café/);
	assert.match(run("search", "café").output, /café/);
});

test("supersede works on non-Latin memories", () => {
	fresh();
	run("note", "设定使用旧数据库");
	assert.equal(run("supersede", "0", "设定改用新数据库").code, 0);
	const rec = run("recall", "数据库").output;
	assert.match(rec, /设定改用新数据库/);
	assert.doesNotMatch(rec, /设定使用旧数据库/);
});

test("note skips exact live duplicates and rejects NUL bytes", () => {
	fresh();
	assert.match(run("note", "repeatable fact").output, /Saved as #0\./);
	assert.match(run("note", "repeatable fact").output, /Already noted as #0\./);
	assert.equal(stats().memories, 1);
	assert.equal(run("note", "bad\0byte").code, 1);
});

test("napGuarded saves when prompt unchanged and rejects replay", () => {
	fresh();
	for (let i = 0; i < 4; i++) run("note", "fact " + i);
	const p = run("nap").output;
	const r = napGuarded("0-1", "clean pair summary", p);
	assert.equal(r.code, 0, r.output);
	assert.match(r.output, /0-1 saved\./);
	assert.match(run("zoom", "0-3").output, /clean pair summary/);
	const again = napGuarded("0-1", "replay summary", p);
	assert.notEqual(again.code, 0);
	assert.doesNotMatch(run("zoom", "0-3").output, /replay summary/);
});

test("napGuarded discards stale summary after delete or supersede changed block content", () => {
	fresh();
	run("note", "token SECRETabc here");
	for (let i = 1; i < 4; i++) run("note", "fact " + i);
	const p = run("nap").output;
	assert.equal(run("delete", "0").code, 0);
	const r = napGuarded("0-1", "compressed summary SECRETabc", p);
	assert.equal(r.code, 1);
	assert.ok(!run("zoom", "0-3").output.includes("compressed summary SECRETabc"));
	assert.ok(!run("wake").output.includes("compressed summary SECRETabc"));

	fresh();
	for (let i = 0; i < 4; i++) run("note", "old fact " + i);
	const p2 = run("nap").output;
	assert.equal(run("supersede", "0", "new replacement fact").code, 0);
	const r2 = napGuarded("0-1", "stale summary from before supersede", p2);
	assert.equal(r2.code, 1);
	assert.ok(!run("zoom", "0-3").output.includes("stale summary from before supersede"));
});

test("napGuarded releases store lock when napPrompt throws inside lock", () => {
	const dir = fresh();
	for (let i = 0; i < 32; i++) run("note", "fact " + i);
	for (let i = 0; i < 200; i++) {
		const r = run("nap");
		const m = r.output.match(/^Compress memories #(\d+-\d+)/);
		if (!m || m[1] === "0-31") break;
		run("nap", m[1], "s");
	}
	const p = run("nap").output;
	assert.ok(p.includes("#0-31"), "next nap block is 0-31: " + p.slice(0, 80));
	const t16 = join(dir, "TREE", "16");
	const recBytes = statSync(t16).size / 2;
	const fd = openSync(t16, "r+");
	try {
		writeSync(fd, Buffer.alloc(recBytes, 0x20), 0, recBytes, 0);
	} finally {
		closeSync(fd);
	}
	const r = napGuarded("0-31", "summary", p);
	assert.equal(r.code, 1, r.output);
	assert.ok(!existsSync(join(dir, ".lockdir")), "lock released after napPrompt threw inside lock");
	const t0 = Date.now();
	assert.equal(run("config", "WAKE_LINES=96").code, 0);
	assert.ok(Date.now() - t0 < 2_000, "store lock free immediately after inside-lock error");
});

test("napGuarded checks content after acquiring lock, rejecting summaries stale before lock release", async () => {
	const mpath = new URL("./memo.ts", import.meta.url).href;
	for (let round = 0; round < 3; round++) {
		const dir = fresh();
		run("note", "token SECRETxyz");
		for (let i = 1; i < 4; i++) run("note", "f" + i);
		const prompt = run("nap").output;
		const lockDir = join(dir, ".lockdir");
		mkdirSync(lockDir);
		let exited = false;
		const code = [
			`import { napGuarded } from ${JSON.stringify(mpath)};`,
			`console.log("ready");`,
			`console.log(JSON.stringify(napGuarded("0-1", "stale summary SECRETxyz", process.argv[1])));`,
		].join("\n");
		const child = spawn(process.execPath, ["--input-type=module", "-e", code, prompt], {
			env: { ...process.env, MEMORY_DIR: dir },
		});
		let out = "", err = "";
		child.stdout.on("data", (d) => (out += d));
		child.stderr.on("data", (d) => (err += d));
		const done = new Promise<number | null>((resolve) => {
			child.on("close", (c) => {
				exited = true;
				resolve(c);
			});
		});
		let exitedWhileHeld = true;
		try {
			try {
				const startDeadline = Date.now() + 10_000;
				while (!out.includes("ready") && Date.now() < startDeadline) await new Promise((r) => setTimeout(r, 5));
				assert.ok(out.includes("ready"), "guarded child started");
				await new Promise((r) => setTimeout(r, 300));
				exitedWhileHeld = exited;
				const f = join(dir, "LOG.txt");
				const b = readFileSync(f);
				const date = b.subarray(3, 13).toString();
				b.fill(0x20, 0, 319);
				b.write(`#0 ${date} \0deleted`, 0);
				writeFileSync(f, b);
			} finally {
				if (existsSync(lockDir)) rmdirSync(lockDir);
			}
			await done;
		} finally {
			if (!exited) child.kill();
		}
		assert.equal(exitedWhileHeld, false, `child must block on held lock until release (round ${round})`);
		const res = JSON.parse(out.trim().split("\n").pop()!);
		assert.notEqual(res.code, 0, `stale summary rejected after lock release: ${out} ${err}`);
		const t2 = join(dir, "TREE", "2");
		assert.ok(!existsSync(t2) || !readFileSync(t2, "utf8").includes("SECRETxyz"), "stale secret summary never written to TREE/2");
	}
});

test("napGuarded ignores remaining-count-only changes and still rejects real block changes", () => {
	for (const startN of [5, 13]) {
		fresh();
		for (let i = 0; i < startN; i++) run("note", "fact number " + i);
		const p = run("nap").output;
		assert.equal(run("note", "extra note changing count " + startN).code, 0);
		const after = run("nap").output;
		const lineOf = (s: string) => s.split("\n").find((l) => /compressions? remain after this one/.test(l));
		assert.notEqual(lineOf(after), lineOf(p), `count line changed for startN=${startN}`);
		const r = napGuarded("0-1", "valid summary for start " + startN, p);
		assert.equal(r.code, 0, r.output);
		assert.match(run("zoom", "0-3").output, new RegExp("valid summary for start " + startN));
	}
});

test("cleanNapTask strips only Run and remaining-count lines, preserving block lines", () => {
	const prompt = [
		"Compress memories #0-1 into one line of at most 280 bytes.",
		"Keep what has lasting effect, drop what does not. Invent nothing.",
		"",
		"  #0 2026-12-30 Note containing Run: inline text",
		"  #1 2026-12-30 2 compressions remain after this one. with trailing text",
		"2 compressions remain after this one.",
		'Run: memo nap 0-1 "<your line>"',
	].join("\n");
	assert.equal(
		cleanNapTask(prompt),
		[
			"Compress memories #0-1 into one line of at most 280 bytes.",
			"Keep what has lasting effect, drop what does not. Invent nothing.",
			"",
			"  #0 2026-12-30 Note containing Run: inline text",
			"  #1 2026-12-30 2 compressions remain after this one. with trailing text",
		].join("\n"),
	);
});
