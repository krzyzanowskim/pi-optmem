import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { initTheme, ToolExecutionComponent } from "@earendil-works/pi-coding-agent";
import { runMemo, stats } from "./memo.ts";
import { projectRoot, projectStoreDir } from "./index.ts";

const cleanups: string[] = [];
let instance = 0;
const savedEnv = {
	HOME: process.env.HOME,
	MEMORY_DIR: process.env.MEMORY_DIR,
	PI_OPTMEM_AUTONOTE: process.env.PI_OPTMEM_AUTONOTE,
};

afterEach(() => {
	while (cleanups.length) rmSync(cleanups.pop()!, { recursive: true, force: true });
	for (const [k, v] of Object.entries(savedEnv)) {
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}
});

function store(): { global: string; project: string; root: string } {
	const root = mkdtempSync(join(tmpdir(), "optmem-extension-test-"));
	cleanups.push(root);
	process.env.HOME = root;
	process.env.MEMORY_DIR = join(root, "memory");
	return { global: process.env.MEMORY_DIR, project: projectStoreDir(process.cwd()), root };
}

async function load(pi: ReturnType<typeof makePi>): Promise<void> {
	const { default: extension } = await import(`./index.ts?test=${instance++}`);
	extension(pi);
}

function makePi() {
	const events = new Map<string, (event: any, ctx: any) => Promise<any> | any>();
	return {
		events,
		tools: [] as any[],
		commands: new Map<string, any>(),
		registerTool(tool: any) {
			this.tools.push(tool);
		},
		registerCommand(name: string, command: any) {
			this.commands.set(name, command);
		},
		on(name: string, handler: (event: any, ctx: any) => Promise<any> | any) {
			events.set(name, handler);
		},
	};
}

function makeCtx(mode: string, branch: any[], answer: (context: any) => any) {
	const notifications: { text: string; type: string }[] = [];
	const statuses: string[] = [];
	const model = { provider: "test", id: "model", reasoning: false };
	return {
		notifications,
		statuses,
		mode,
		hasUI: true,
		cwd: process.cwd(),
		model,
		modelRegistry: {
			find(provider: string, id: string) {
				return provider === "test" && id === "model" ? model : undefined;
			},
			getAvailable() {
				return [model];
			},
			hasConfiguredAuth() {
				return true;
			},
			streamSimple(_model: any, context: any) {
				return { result: async () => answer(context) };
			},
		},
		sessionManager: { getBranch: () => branch },
		isIdle: () => true,
		ui: {
			theme: { fg: (_color: string, text: string) => text },
			notify(text: string, type: string) {
				notifications.push({ text, type });
			},
			setStatus(_key: string, text: string) {
				statuses.push(text);
			},
			async select() {},
		},
	};
}

function message(id: string, role: string, text: string) {
	return { id, type: "message", message: { role, content: [{ type: "text", text }] } };
}

async function flush(): Promise<void> {
	for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
}

function inDir<T>(dir: string, fn: () => T): T {
	const prev = process.env.MEMORY_DIR;
	process.env.MEMORY_DIR = dir;
	try {
		return fn();
	} finally {
		if (prev === undefined) delete process.env.MEMORY_DIR;
		else process.env.MEMORY_DIR = prev;
	}
}

test("project and global scopes write and wake separately", async () => {
	const dirs = store();
	const pi = makePi();
	await load(pi);
	const ctx = makeCtx("print", [], () => ({ stopReason: "stop", content: "unused" }));
	await pi.events.get("session_start")!({}, ctx);
	const tool = pi.tools[0];
	const r1 = await tool.execute("1", { command: "note", args: ["project build uses turbo"] }, undefined, undefined, ctx);
	assert.equal(r1.details.exitCode, 0);
	const r2 = await tool.execute(
		"2",
		{ command: "note", scope: "global", args: ["user prefers concise answers"] },
		undefined,
		undefined,
		ctx,
	);
	assert.equal(r2.details.exitCode, 0);
	assert.equal(inDir(dirs.global, () => stats()).memories, 1);
	assert.equal(inDir(dirs.project, () => stats()).memories, 1);

	const event = { systemPrompt: "BASE", systemPromptOptions: { sections: {} as Record<string, string> } };
	await pi.events.get("session_compact")!({}, ctx);
	await pi.events.get("before_agent_start")!(event, ctx);
	const block = event.systemPromptOptions.sections.optmem;
	assert.match(block, /Global memory[\s\S]*user prefers concise answers/);
	assert.match(block, /Project memory[\s\S]*project build uses turbo/);
	const globalPart = block.split("#### Project memory")[0];
	assert.doesNotMatch(globalPart, /project build uses turbo/);

	await pi.commands.get("optmem")!.handler("recall concise", ctx);
	assert.ok(ctx.notifications.some((n) => n.text.includes("user prefers concise answers")));
	await pi.events.get("session_shutdown")!({}, ctx);
});

test("global nap offers name global scope and scopeless recall searches both", async () => {
	const dirs = store();
	inDir(dirs.global, () => {
		runMemo(["init"]);
		runMemo(["note", "global rule one"]);
		runMemo(["note", "global rule two"]);
	});
	const pi = makePi();
	await load(pi);
	const ctx = makeCtx("print", [], () => ({ stopReason: "stop", content: [] }));
	await pi.events.get("session_start")!({}, ctx);
	const tool = pi.tools[0];
	const before = await pi.events.get("before_agent_start")!({ systemPrompt: "B", systemPromptOptions: { sections: {} } }, ctx);
	assert.match(before.message.content, /scope: "global"/);
	const note = await tool.execute(
		"n1",
		{ command: "note", scope: "global", args: ["third global rule about zebras"] },
		undefined,
		undefined,
		ctx,
	);
	assert.match(note.content[0].text, /Submit this compression with scope: "global"/);
	await tool.execute("n2", { command: "note", args: ["project fact about quokkas"] }, undefined, undefined, ctx);
	const both = await tool.execute("r1", { command: "recall", args: ["zebras|quokkas"] }, undefined, undefined, ctx);
	assert.match(both.content[0].text, /project:/);
	assert.match(both.content[0].text, /global:/);
	assert.match(both.content[0].text, /quokkas/);
	assert.match(both.content[0].text, /zebras/);
	const onlyGlobal = await tool.execute(
		"r2",
		{ command: "recall", scope: "global", args: ["quokkas"] },
		undefined,
		undefined,
		ctx,
	);
	assert.equal(onlyGlobal.content[0].text, "No match.");
	await pi.events.get("session_shutdown")!({}, ctx);
});

test("a broken project store disables only itself, leaving global working", async () => {
	const dirs = store();
	const projectDir = projectStoreDir(process.cwd());
	mkdirSync(projectDir, { recursive: true });
	// A corrupt config makes init/wake fail for the project store only.
	writeFileSync(join(projectDir, "config"), "BOGUS_KNOB = 1\n", "utf8");
	inDir(dirs.global, () => {
		runMemo(["init"]);
		runMemo(["note", "global survives"]);
	});
	const pi = makePi();
	await load(pi);
	const ctx = makeCtx("tui", [], () => ({ stopReason: "stop", content: [{ type: "text", text: "unused" }] }));
	await pi.events.get("session_start")!({}, ctx);
	assert.ok(ctx.notifications.some((n) => n.text.includes("project store disabled")));
	const event = { systemPrompt: "BASE", systemPromptOptions: { sections: {} as Record<string, string> } };
	await pi.events.get("before_agent_start")!(event, ctx);
	assert.match(event.systemPromptOptions.sections.optmem, /global survives/);
	assert.doesNotMatch(event.systemPromptOptions.sections.optmem, /#### Project memory/);
	await pi.events.get("session_shutdown")!({}, ctx);
});

test("unscoped notes go to project even for user-preference phrasing; explicit scope wins", async () => {
	const dirs = store();
	const pi = makePi();
	await load(pi);
	const ctx = makeCtx("print", [], () => ({ stopReason: "stop", content: [] }));
	await pi.events.get("session_start")!({}, ctx);
	const tool = pi.tools[0];
	const unscoped = await tool.execute("g1", { command: "note", args: ["User rule: always run tests before pushing"] }, undefined, undefined, ctx);
	assert.equal(unscoped.details.scope, "project");
	const globalNote = await tool.execute(
		"g2",
		{ command: "note", scope: "global", args: ["User rule: always run tests before pushing"] },
		undefined,
		undefined,
		ctx,
	);
	assert.equal(globalNote.details.scope, "global");
	assert.equal(inDir(dirs.global, () => stats()).memories, 1);
	assert.equal(inDir(dirs.project, () => stats()).memories, 1);
	await pi.events.get("session_shutdown")!({}, ctx);
});

test("memo tool delete, supersede and scopeless search span the chosen stores", async () => {
	const dirs = store();
	const pi = makePi();
	await load(pi);
	const ctx = makeCtx("print", [], () => ({ stopReason: "stop", content: [] }));
	await pi.events.get("session_start")!({}, ctx);
	const tool = pi.tools[0];
	await tool.execute("n1", { command: "note", args: ["project quokka alpha"] }, undefined, undefined, ctx);
	await tool.execute("n2", { command: "note", scope: "global", args: ["user prefers quokka tabs"] }, undefined, undefined, ctx);
	const both = await tool.execute("s1", { command: "search", args: ["quokka"] }, undefined, undefined, ctx);
	assert.match(both.content[0].text, /project:/);
	assert.match(both.content[0].text, /global:/);
	const sup = await tool.execute("s2", { command: "supersede", args: ["0", "project wombat beta"] }, undefined, undefined, ctx);
	assert.equal(sup.details.exitCode, 0, sup.content[0].text);
	assert.equal(runMemoIn(dirs.project, ["recall", "alpha"]).output, "No match.");
	const del = await tool.execute("d1", { command: "delete", scope: "global", args: ["0"] }, undefined, undefined, ctx);
	assert.equal(del.details.exitCode, 0);
	assert.equal(runMemoIn(dirs.global, ["recall", "quokka"]).output, "No match.");
	await pi.events.get("session_shutdown")!({}, ctx);
});

function runMemoIn<T>(dir: string, args: string[]): ReturnType<typeof runMemo> {
	return inDir(dir, () => runMemo(args));
}

function toolCall(scope: string, line: string) {
	return {
		stopReason: "toolUse",
		content: [{ type: "toolCall", id: "tc", name: "save_memory", arguments: { scope, line } }],
	};
}

test("auto-note uses structured tool calls to pick global or project stores", async () => {
	const dirs = store();
	const answers = [
		toolCall("global", "user prefers dark terminals"),
		toolCall("project", "repo builds with turbo"),
		{ stopReason: "stop", content: [] },
	];
	let call = 0;
	const pi = makePi();
	await load(pi);
	const branch: any[] = [];
	const ctx = makeCtx("tui", branch, () => answers[call++] ?? { stopReason: "stop", content: [] });
	await pi.events.get("session_start")!({}, ctx);
	for (let i = 0; i < 3; i++) {
		branch.push(
			message(`u${i}`, "user", `Exchange number ${i}: a sufficiently long user message about workflow preferences or project build tooling.`),
			message(`a${i}`, "assistant", "A sufficiently long assistant reply confirming the workflow details and next steps for the project."),
		);
		await pi.events.get("agent_settled")!({ aborted: false }, ctx);
		await flush();
	}
	assert.deepEqual(inDir(dirs.global, () => stats()).memories, 1);
	assert.deepEqual(inDir(dirs.project, () => stats()).memories, 1);
	assert.match(inDir(dirs.global, () => runMemo(["recall", "dark terminals"])).output, /user prefers dark terminals/);
	assert.match(inDir(dirs.project, () => runMemo(["recall", "turbo"])).output, /repo builds with turbo/);
	await pi.events.get("session_shutdown")!({}, ctx);
});

test("failed auto-note calls back off until settings reset the backoff", async () => {
	store();
	let noteCalls = 0;
	const pi = makePi();
	await load(pi);
	const branch: any[] = [];
	const ctx = makeCtx("tui", branch, (c: any) => {
		if (c.tools) {
			noteCalls++;
			return { stopReason: "error", content: [] };
		}
		return { stopReason: "stop", content: [{ type: "text", text: "summary" }] };
	});
	await pi.events.get("session_start")!({}, ctx);
	const pushExchange = async (n: number) => {
		branch.push(
			message(`u${n}`, "user", `User question number ${n} with enough characters to pass the transcript minimum length check.`),
			message(`a${n}`, "assistant", "Assistant answer with plenty of detail to exceed the minimum exchange length threshold."),
		);
		await pi.events.get("agent_settled")!({ aborted: false }, ctx);
		await flush();
	};
	await pushExchange(1);
	assert.equal(noteCalls, 1);
	await pushExchange(2);
	assert.equal(noteCalls, 1);
	await pi.commands.get("optmem")!.handler("autonote on", ctx);
	await pushExchange(3);
	assert.equal(noteCalls, 2);
	await pi.events.get("session_shutdown")!({}, ctx);
});

test("failed compressions back off between idle stretches until autonap resets", async () => {
	const dirs = store();
	inDir(dirs.project, () => {
		runMemo(["init"]);
		runMemo(["note", "compress me one"]);
		runMemo(["note", "compress me two"]);
	});
	process.env.PI_OPTMEM_AUTONOTE = "0";
	let napCalls = 0;
	const pi = makePi();
	await load(pi);
	const ctx = makeCtx("tui", [], (c: any) => {
		if (!c.tools) napCalls++;
		return { stopReason: "error", content: [] };
	});
	await pi.events.get("session_start")!({}, ctx);
	await flush();
	assert.equal(napCalls, 1);
	await pi.events.get("agent_settled")!({ aborted: false }, ctx);
	await flush();
	assert.equal(napCalls, 1);
	await pi.commands.get("optmem")!.handler("autonap on", ctx);
	await flush();
	assert.equal(napCalls, 2);
	await pi.events.get("session_shutdown")!({}, ctx);
});

test("projectStoreDir uses git root for subdirectories and isolates different roots", () => {
	const dirs = store();
	const repo = join(dirs.root, "repo");
	const sub = join(repo, "a", "b");
	const other = join(dirs.root, "other");
	mkdirSync(join(repo, ".git"), { recursive: true });
	mkdirSync(sub, { recursive: true });
	mkdirSync(other, { recursive: true });
	assert.equal(projectRoot(sub), realpathSync(repo));
	assert.equal(projectStoreDir(sub), projectStoreDir(repo));
	assert.notEqual(projectStoreDir(other), projectStoreDir(repo));
});

test("print mode injects the fixed snapshot and offers pending compression", async () => {
	store();
	const pi = makePi();
	await load(pi);
	const ctx = makeCtx("print", [], () => ({ stopReason: "stop", content: "unused" }));
	await pi.events.get("session_start")!({}, ctx);
	const tool = pi.tools[0];
	let result = await tool.execute("1", { command: "note", args: ["first memory"] }, undefined, undefined, ctx);
	assert.equal(result.details.exitCode, 0);
	result = await tool.execute("2", { command: "note", args: ["second memory"] }, undefined, undefined, ctx);
	assert.match(result.content[0].text, /Compress memories #0-1/);
	const event = { systemPrompt: "BASE", systemPromptOptions: { sections: {} as Record<string, string> } };
	const before = await pi.events.get("before_agent_start")!(event, ctx);
	assert.match(event.systemPromptOptions.sections.optmem, /No memories yet/);
	assert.match(before.message.content, /\(project memory\)/);
	assert.match(before.message.content, /Compress memories #0-1/);
	result = await tool.execute("3", { command: "nap", args: ["0-1", "both memories"] }, undefined, undefined, ctx);
	assert.equal(result.details.exitCode, 0);
	const next = await pi.events.get("before_agent_start")!({ systemPrompt: "BASE", systemPromptOptions: { sections: {} } }, ctx);
	assert.equal(next, undefined);
	await pi.events.get("session_shutdown")!({}, ctx);
});

test("transcript hides failures the agent handles and keeps those the user must fix", async () => {
	const dirs = store();
	const pi = makePi();
	await load(pi);
	const ctx = makeCtx("print", [], () => ({ stopReason: "stop", content: "unused" }));
	await pi.events.get("session_start")!({}, ctx);
	const tool = pi.tools[0];
	initTheme("dark");
	const show = async (params: any) => {
		const result = await tool.execute("1", params, undefined, undefined, ctx);
		const component = new ToolExecutionComponent("memo", "1", params, {}, tool, { requestRender() {} } as any, process.cwd());
		component.updateResult(result);
		const collapsed = component.render(200).join("\n").trim();
		component.setExpanded(true);
		return { result, collapsed, expanded: component.render(200).join("\n") };
	};
	await show({ command: "note", args: ["first"] });
	await show({ command: "note", args: ["second"] });
	inDir(dirs.project, () => runMemo(["config", "WAKE_LINES=1"]));
	for (const [params, error] of [
		[{ command: "nap", args: ["0-1", "x".repeat(281)] }, "Too long: 281 bytes"],
		[{ command: "nap", args: ["2-3", "x"] }, "Wrong block: 2-3"],
		[{ command: "delete", args: ["99"] }, "No memory #99."],
		[{ command: "recall", args: ["("] }, "bad regex"],
		[{ command: "config", args: ["ENTRY_CHARS=0"] }, "must be a positive whole number"],
		[{ command: "wake" }, "Cannot wake"],
	] as [any, string][]) {
		const shown = await show(params);
		assert.ok(shown.result.content[0].text.includes(error), error);
		assert.equal(shown.collapsed, "", error);
		assert.ok(shown.expanded.includes(error), error);
	}
	assert.match((await show({ command: "recall", args: ["first"] })).collapsed, /recall/);
	const search = await show({ command: "search", args: ["first", "unrelated"] });
	assert.equal(search.result.details.exitCode, 0);
	assert.match(search.result.content[0].text, /#0 .*first/);
	assert.match((await show({ command: "import", args: [join(dirs.root, "missing.txt")] })).collapsed, /No such file/);
	const bad = join(dirs.root, "bad.txt");
	writeFileSync(bad, "not a memory\n");
	assert.match((await show({ command: "import", args: [bad] })).collapsed, /expected 'YYYY-MM-DD/);
	mkdirSync(join(dirs.project, ".lockdir"));
	const realNow = Date.now;
	let clock = realNow();
	Date.now = () => (clock += 11_000);
	try {
		assert.match((await show({ command: "note", args: ["blocked"] })).collapsed, /locked by another process/);
	} finally {
		Date.now = realNow;
	}
	rmSync(join(dirs.project, ".lockdir"), { recursive: true });
	writeFileSync(join(dirs.project, "config"), "ENTRY_CHARS = nope\n");
	assert.match((await show({ command: "note", args: ["third"] })).collapsed, /must be a positive whole number/);
	assert.match((await show({ command: "recall", args: ["first"] })).collapsed, /config line 1: ENTRY_CHARS must be/);
	rmSync(dirs.project, { recursive: true });
	assert.match((await show({ command: "note", args: ["fourth"] })).collapsed, /No memory at/);
	await pi.events.get("session_shutdown")!({}, ctx);
});

test("TUI auto-note writes to project store and auto-compress settles", async () => {
	const dirs = store();
	const pi = makePi();
	await load(pi);
	const branch: any[] = [];
	const ctx = makeCtx("tui", branch, (c: any) =>
		c.tools
			? toolCall("project", "a lasting fact")
			: { stopReason: "stop", content: [{ type: "text", text: "compressed" }] },
	);
	await pi.events.get("session_start")!({}, ctx);
	branch.push(
		message("u1", "user", "Please remember that this project uses a deterministic test store for every memory check."),
		message("a1", "assistant", "I will keep the test store isolated and verify the behavior."),
	);
	await pi.events.get("agent_settled")!({ aborted: false }, ctx);
	await flush();
	assert.deepEqual(inDir(dirs.project, () => stats()), { memories: 1, pending: 0 });
	assert.equal(inDir(dirs.global, () => stats()).memories, 0);
	assert.match(inDir(dirs.project, () => runMemo(["recall", "lasting fact"])).output, /a lasting fact/);
	assert.ok(ctx.statuses.some((line) => line.includes("noted #0")));
	await pi.events.get("session_shutdown")!({}, ctx);
});

test("failed background compression returns to the agent", async () => {
	const dirs = store();
	inDir(dirs.project, () => {
		runMemo(["init"]);
		runMemo(["note", "first"]);
		runMemo(["note", "second"]);
	});
	const pi = makePi();
	await load(pi);
	const ctx = makeCtx("tui", [], () => ({ stopReason: "error", content: [] }));
	await pi.events.get("session_start")!({}, ctx);
	await flush();
	const event = { systemPrompt: "BASE", systemPromptOptions: { sections: {} as Record<string, string> } };
	const before = await pi.events.get("before_agent_start")!(event, ctx);
	assert.match(before.message.content, /Compress memories #0-1/);
	assert.ok(!ctx.statuses.some((line) => line.includes("compression failed")));
	await pi.events.get("session_shutdown")!({}, ctx);
});

test("wake includes every paginated memory", async () => {
	const dirs = store();
	inDir(dirs.project, () => {
		runMemo(["init"]);
		for (let i = 0; i < 25; i++) runMemo(["note", `memory ${i}`]);
		runMemo(["config", "PART_LINES=1"]);
	});
	const pi = makePi();
	await load(pi);
	const ctx = makeCtx("print", [], () => ({ stopReason: "stop", content: [] }));
	await pi.events.get("session_start")!({}, ctx);
	const event = { systemPrompt: "BASE", systemPromptOptions: { sections: {} as Record<string, string> } };
	await pi.events.get("before_agent_start")!(event, ctx);
	assert.match(event.systemPromptOptions.sections.optmem, /#24 .*memory 24/);
	await pi.events.get("session_shutdown")!({}, ctx);
});

test("wake ignores pagination lookalikes inside a memory line", async () => {
	const dirs = store();
	inDir(dirs.project, () => {
		runMemo(["init"]);
		runMemo(["note", "Not awake yet. Run: memo wake 99 1"]);
	});
	const pi = makePi();
	await load(pi);
	const ctx = makeCtx("print", [], () => ({ stopReason: "stop", content: [] }));
	await pi.events.get("session_start")!({}, ctx);
	assert.equal(ctx.notifications.some((n) => n.type === "error"), false);
	const event = { systemPrompt: "BASE", systemPromptOptions: { sections: {} as Record<string, string> } };
	await pi.events.get("before_agent_start")!(event, ctx);
	assert.match(event.systemPromptOptions.sections.optmem, /Not awake yet\. Run: memo wake 99 1/);
	await pi.events.get("session_shutdown")!({}, ctx);
});

test("auto-note captures the first exchange after compaction", async () => {
	const dirs = store();
	const pi = makePi();
	await load(pi);
	const branch: any[] = [message("old", "user", "before compaction")];
	const ctx = makeCtx("tui", branch, () => toolCall("project", "post-compaction fact"));
	await pi.events.get("session_start")!({}, ctx);
	branch.splice(0, branch.length, { id: "compaction", type: "compaction" });
	await pi.events.get("session_compact")!({}, ctx);
	branch.push(
		message("u1", "user", "Please remember the decision made immediately after this compaction boundary."),
		message("a1", "assistant", "I will retain that post-compaction decision."),
	);
	await pi.events.get("agent_settled")!({ aborted: false }, ctx);
	await flush();
	assert.equal(inDir(dirs.project, () => stats()).memories, 1);
	assert.match(inDir(dirs.project, () => runMemo(["recall", "post-compaction"])).output, /post-compaction fact/);
	await pi.events.get("session_shutdown")!({}, ctx);
});

test("auto-note truncates long non-Latin lines to valid UTF-8 within byte budget", async () => {
	const dirs = store();
	const pi = makePi();
	await load(pi);
	const branch: any[] = [];
	const longLine = "日本語の設定と🚀絵文字の組み合わせ。".repeat(20);
	const ctx = makeCtx("tui", branch, () => toolCall("project", longLine));
	await pi.events.get("session_start")!({}, ctx);
	branch.push(
		message("u1", "user", "日本語で長い会話の内容を共有します。十分な文字数のメッセージです。"),
		message("a1", "assistant", "了解しました。設定内容を記録する準備ができましたので確認します。"),
	);
	await pi.events.get("agent_settled")!({ aborted: false }, ctx);
	await flush();
	const raw = readFileSync(join(dirs.project, "LOG.txt"), "utf8");
	assert.equal(raw.includes("\uFFFD"), false);
	const savedText = raw.trimEnd().split(" ").slice(2).join(" ");
	assert.ok(Buffer.byteLength(savedText, "utf8") <= 280);
	assert.ok(savedText.length > 0);
	await pi.events.get("session_shutdown")!({}, ctx);
});

test("auto-compress keeps memory text resembling its footer", async () => {
	const dirs = store();
	inDir(dirs.project, () => {
		runMemo(["init"]);
		runMemo(["note", "1 compression remains after this one."]);
		runMemo(["note", "another memory"]);
	});
	const seen: string[] = [];
	const pi = makePi();
	await load(pi);
	const ctx = makeCtx("tui", [], (context: any) => {
		seen.push(context.messages[0].content);
		return { stopReason: "stop", content: [{ type: "text", text: "compressed" }] };
	});
	await pi.events.get("session_start")!({}, ctx);
	await flush();
	assert.ok(seen.some((prompt) => prompt.includes("#0") && prompt.includes("1 compression remains after this one.")));
	await pi.events.get("session_shutdown")!({}, ctx);
});

test("background compressor discards stale summary after concurrent supersede and continues", async () => {
	const dirs = store();
	inDir(dirs.project, () => {
		runMemo(["init"]);
		runMemo(["note", "original alpha fact"]);
		runMemo(["note", "second beta fact"]);
		runMemo(["note", "third gamma fact"]);
		runMemo(["note", "fourth delta fact"]);
		runMemo(["note", "fifth epsilon fact"]);
		runMemo(["note", "sixth zeta fact"]);
	});
	process.env.PI_OPTMEM_AUTONOTE = "0";
	let calls = 0;
	const pi = makePi();
	await load(pi);
	const ctx = makeCtx("tui", [], () => {
		calls++;
		if (calls === 1) {
			inDir(dirs.project, () => runMemo(["supersede", "0", "updated alpha fact by concurrent session"]));
			return { stopReason: "stop", content: [{ type: "text", text: "STALE_MARKER summary from old alpha" }] };
		}
		return { stopReason: "stop", content: [{ type: "text", text: "clean summary number " + calls }] };
	});
	await pi.events.get("session_start")!({}, ctx);
	const deadline = Date.now() + 10_000;
	while (Date.now() < deadline && inDir(dirs.project, () => stats()).pending > 0) {
		await new Promise((r) => setTimeout(r, 25));
	}
	await flush();
	await pi.events.get("session_shutdown")!({}, ctx);
	assert.equal(inDir(dirs.project, () => stats()).pending, 0, "remaining compressions completed after discard");
	const treeText = readFileSync(join(dirs.project, "TREE", "2"), "utf8");
	assert.ok(!treeText.includes("STALE_MARKER"), "stale summary never written into TREE");
});

test("background compressor does not loop 32 times on real write error in path containing already", async () => {
	const dirs = store();
	const repo = join(dirs.root, "already-settled-app");
	mkdirSync(join(repo, ".git"), { recursive: true });
	const pDir = projectStoreDir(repo);
	inDir(pDir, () => {
		runMemo(["init"]);
		for (let i = 0; i < 8; i++) runMemo(["note", "fact " + i]);
		runMemo(["nap", "0-1", "pre compressed block"]);
	});
	const treeFile = join(pDir, "TREE", "2");
	chmodSync(treeFile, 0o444);
	const prevAutoNap = process.env.PI_OPTMEM_AUTONAP;
	process.env.PI_OPTMEM_AUTONAP = "1";
	try {
		process.env.PI_OPTMEM_AUTONOTE = "0";
		let modelCalls = 0;
		const pi = makePi();
		await load(pi);
		const ctx = makeCtx("tui", [], () => {
			modelCalls++;
			return { stopReason: "stop", content: [{ type: "text", text: "clean summary line" }] };
		});
		ctx.cwd = repo;
		await pi.events.get("session_start")!({}, ctx);
		const deadline = Date.now() + 10_000;
		while (modelCalls < 1 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
		await new Promise((r) => setTimeout(r, 300));
		await pi.events.get("session_shutdown")!({}, ctx);
		assert.ok(modelCalls >= 1, "background compression attempted at least one model call");
		assert.equal(modelCalls, 1, `real write failure must break after 1 model call, got ${modelCalls}`);
	} finally {
		chmodSync(treeFile, 0o644);
		if (prevAutoNap === undefined) delete process.env.PI_OPTMEM_AUTONAP;
		else process.env.PI_OPTMEM_AUTONAP = prevAutoNap;
	}
});
