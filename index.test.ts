import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { runMemo, stats } from "./memo.ts";
import { guardScope, projectRoot, projectStoreDir } from "./index.ts";

const cleanups: string[] = [];
let instance = 0;
const savedEnv = { HOME: process.env.HOME, MEMORY_DIR: process.env.MEMORY_DIR };

afterEach(() => {
	while (cleanups.length) rmSync(cleanups.pop()!, { recursive: true, force: true });
	if (savedEnv.HOME === undefined) delete process.env.HOME;
	else process.env.HOME = savedEnv.HOME;
	if (savedEnv.MEMORY_DIR === undefined) delete process.env.MEMORY_DIR;
	else process.env.MEMORY_DIR = savedEnv.MEMORY_DIR;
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

test("scope guard routes only pure user-preference notes without project mentions", () => {
	const root = "/Users/x/Devel/panda-app";
	assert.equal(guardScope("User rule: never force-push", root), "global");
	assert.equal(guardScope("User prefers tabs over spaces", root), "global");
	assert.equal(guardScope("User prefers running panda-app tests locally", root), "project");
	assert.equal(guardScope("User rule: build from /Users/x/Devel/panda-app", root), "project");
	assert.equal(guardScope("Tests use a deterministic store", root), "project");
});

test("memo note guard reroutes unscoped user rules to global unless scope given", async () => {
	const dirs = store();
	const pi = makePi();
	await load(pi);
	const ctx = makeCtx("print", [], () => ({ stopReason: "stop", content: [] }));
	await pi.events.get("session_start")!({}, ctx);
	const tool = pi.tools[0];
	const auto = await tool.execute("g1", { command: "note", args: ["User rule: always run tests before pushing"] }, undefined, undefined, ctx);
	assert.equal(auto.details.scope, "global");
	assert.match(auto.content[0].text, /Routed to global memory by scope guard/);
	const forced = await tool.execute(
		"g2",
		{ command: "note", scope: "project", args: ["User rule: always run tests before pushing"] },
		undefined,
		undefined,
		ctx,
	);
	assert.equal(forced.details.scope, "project");
	assert.equal(inDir(dirs.global, () => stats()).memories, 1);
	assert.equal(inDir(dirs.project, () => stats()).memories, 1);
	await pi.events.get("session_shutdown")!({}, ctx);
});

test("auto-note classifies GLOBAL and PROJECT replies into their stores", async () => {
	const dirs = store();
	const answers = ["GLOBAL: user prefers dark terminals", "PROJECT: repo builds with turbo", "GLOBAL: NOTHING"];
	let call = 0;
	const pi = makePi();
	await load(pi);
	const branch: any[] = [];
	const ctx = makeCtx("tui", branch, () => ({
		stopReason: "stop",
		content: [{ type: "text", text: answers[call++] ?? "NOTHING" }],
	}));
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

test("TUI auto-note writes to project store and auto-compress settles", async () => {
	const dirs = store();
	const pi = makePi();
	await load(pi);
	const branch: any[] = [];
	const ctx = makeCtx("tui", branch, () => ({ stopReason: "stop", content: [{ type: "text", text: "a lasting fact" }] }));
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
	assert.ok(ctx.statuses.some((line) => line.includes("compression failed")));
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
	const ctx = makeCtx("tui", branch, () => ({ stopReason: "stop", content: [{ type: "text", text: "post-compaction fact" }] }));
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
