import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { runMemo, stats } from "./memo.ts";

const cleanups: string[] = [];
let instance = 0;

afterEach(() => {
	while (cleanups.length) rmSync(cleanups.pop()!, { recursive: true, force: true });
});

function store(): string {
	const root = mkdtempSync(join(tmpdir(), "optmem-extension-test-"));
	cleanups.push(root);
	process.env.MEMORY_DIR = join(root, "memory");
	return process.env.MEMORY_DIR;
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

test("print mode injects the fixed snapshot and offers pending compression", async () => {
	store();
	const pi = makePi();
	await load(pi);
	const ctx = makeCtx("print", [], () => ({ stopReason: "stop", content: "unused" }));
	await pi.events.get("session_start")!({}, ctx);
	assert.equal(pi.tools.length, 1);
	const tool = pi.tools[0];
	let result = await tool.execute("1", { command: "note", args: ["first memory"] }, undefined, undefined, ctx);
	assert.equal(result.details.exitCode, 0);
	result = await tool.execute("2", { command: "note", args: ["second memory"] }, undefined, undefined, ctx);
	assert.match(result.content[0].text, /Compress memories #0-1/);
	const event = { systemPrompt: "BASE", systemPromptOptions: { sections: {} as Record<string, string> } };
	const before = await pi.events.get("before_agent_start")!(event, ctx);
	assert.match(event.systemPromptOptions.sections.optmem, /No memories yet/);
	assert.match(before.message.content, /Compress memories #0-1/);
	result = await tool.execute("3", { command: "nap", args: ["0-1", "both memories"] }, undefined, undefined, ctx);
	assert.equal(result.details.exitCode, 0);
	const next = await pi.events.get("before_agent_start")!({ systemPrompt: "BASE", systemPromptOptions: { sections: {} } }, ctx);
	assert.equal(next, undefined);
	await pi.events.get("session_shutdown")!({}, ctx);
});

test("TUI auto-note and auto-compress settle without a model service", async () => {
	store();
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
	assert.deepEqual(stats(), { memories: 1, pending: 0 });
	assert.match(runMemo(["recall", "lasting fact"]).output, /a lasting fact/);
	assert.ok(ctx.statuses.some((line) => line.includes("noted #0")));
	await pi.events.get("session_shutdown")!({}, ctx);
});

test("failed background compression returns to the agent", async () => {
	store();
	runMemo(["init"]);
	runMemo(["note", "first"]);
	runMemo(["note", "second"]);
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
	store();
	runMemo(["init"]);
	for (let i = 0; i < 25; i++) runMemo(["note", `memory ${i}`]);
	runMemo(["config", "PART_LINES=1"]);
	const pi = makePi();
	await load(pi);
	const ctx = makeCtx("print", [], () => ({ stopReason: "stop", content: [] }));
	await pi.events.get("session_start")!({}, ctx);
	const event = { systemPrompt: "BASE", systemPromptOptions: { sections: {} as Record<string, string> } };
	await pi.events.get("before_agent_start")!(event, ctx);
	assert.match(event.systemPromptOptions.sections.optmem, /#24 .*memory 24/);
	await pi.events.get("session_shutdown")!({}, ctx);
});

test("auto-note captures the first exchange after compaction", async () => {
	store();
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
	assert.equal(stats().memories, 1);
	assert.match(runMemo(["recall", "post-compaction"]).output, /post-compaction fact/);
	await pi.events.get("session_shutdown")!({}, ctx);
});

test("auto-compress keeps memory text resembling its footer", async () => {
	store();
	runMemo(["init"]);
	runMemo(["note", "1 compression remains after this one."]);
	runMemo(["note", "another memory"]);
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
