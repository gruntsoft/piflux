/**
 * Real-harness smoke test: unlike index.test.ts, this file registers **no**
 * module resolve hook, so the extension's bare `@earendil-works/pi-coding-agent`
 * and `@earendil-works/pi-tui` specifiers resolve through `node_modules` — the
 * actual installed packages, not the test stubs. It then invokes the
 * extension's default factory with a minimal stub `ExtensionAPI` and asserts
 * that everything the extension registers survives contact with the real
 * package surface (a renamed or removed export fails the import loudly).
 *
 * It also diffs the extension's replicas of pi internals (`parseCommandArgs`,
 * `encodeSessionDirName`) against the installed package's own implementations,
 * reached by file URL derived from `import.meta.resolve` — a moved or renamed
 * internal module fails loudly with a message naming the path, never a skip.
 *
 * This test intentionally does not skip when `node_modules` is missing: a
 * silent skip would recreate the drift blind spot it exists to close. Run
 * `npm install` first.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { encodeSessionDirName } from "../extensions/paths.ts";

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

if (!existsSync(join(packageRoot, "node_modules"))) {
	throw new Error(
		"node_modules is missing — the real-harness smoke test resolves the actual installed @earendil-works packages. Run `npm install` before testing.",
	);
}

let extensionModule: typeof import("../extensions/index.ts");
try {
	extensionModule = await import("../extensions/index.ts");
} catch (error) {
	const detail = error instanceof Error ? error.stack ?? error.message : String(error);
	throw new Error(
		`Failed to import the extension against the real installed @earendil-works packages — run \`npm install\` and retry (installed copies may be missing or drifted).\n${detail}`,
	);
}

interface RecordedCommand {
	description?: string;
	handler: (args: string, ctx: unknown) => Promise<void> | void;
}

async function loadHarnessInternals(): Promise<{
	parseCommandArgs: (argsString: string) => string[];
	getDefaultSessionDir: (cwd: string, agentDir: string) => string;
}> {
	const distDir = dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent")));
	const load = async (relativePath: string): Promise<Record<string, unknown>> => {
		try {
			return (await import(pathToFileURL(join(distDir, relativePath)).href)) as Record<string, unknown>;
		} catch (error) {
			throw new Error(
				`Cannot load pi's internal module dist/${relativePath} — pi moved it. Update this test's path and re-check the extension's replicas against the new implementation.`,
				{ cause: error },
			);
		}
	};
	const templates = await load("core/prompt-templates.js");
	const sessions = await load("core/session-manager.js");
	if (typeof templates.parseCommandArgs !== "function" || typeof sessions.getDefaultSessionDir !== "function") {
		throw new Error("pi's prompt-templates / session-manager modules no longer export parseCommandArgs / getDefaultSessionDir — re-check the extension's replicas.");
	}
	return {
		parseCommandArgs: templates.parseCommandArgs as (argsString: string) => string[],
		getDefaultSessionDir: sessions.getDefaultSessionDir as (cwd: string, agentDir: string) => string,
	};
}

test("replica parity: parseCommandArgs matches the installed pi implementation", async () => {
	const { parseCommandArgs: piParseCommandArgs } = await loadHarnessInternals();
	const corpus = [
		"",
		"   ",
		"branch-name",
		"fix the user's auth",
		"handle don't-crash and it's edge",
		'one "two words" three',
		'say "it\\"s fine"',
		'say "unclosed',
		'keep "" empty',
		"a 'single quoted' b",
		"don't 'mix' it's \"fine\"",
		"trailing space ",
		'  "leading"',
		'"quoted branch" extra',
	];
	for (const input of corpus) {
		assert.equal(
			JSON.stringify(extensionModule.parseCommandArgs(input)),
			JSON.stringify(piParseCommandArgs(input)),
			`parseCommandArgs(${JSON.stringify(input)}) diverges from pi — re-sync the replica in extensions/index.ts`,
		);
	}
});

test("replica parity: encodeSessionDirName matches the installed pi session-dir encoding", async () => {
	const { getDefaultSessionDir } = await loadHarnessInternals();
	const agentDir = mkdtempSync(join(packageRoot, "node_modules", ".pi-session-dir-test-"));
	try {
		const cwds = [packageRoot, "/", "/a/b c/d", "/with:colon/x", "/héllo/ü", join(packageRoot, "deep", "nested")];
		for (const cwd of cwds) {
			assert.equal(
				encodeSessionDirName(cwd),
				basename(getDefaultSessionDir(cwd, agentDir)),
				`encodeSessionDirName(${JSON.stringify(cwd)}) diverges from pi's session-dir encoding — re-sync the replica in extensions/paths.ts`,
			);
		}
	} finally {
		rmSync(agentDir, { recursive: true, force: true });
	}
});

test("real harness: the extension registers all 10 commands and 3 events against the installed pi packages", () => {
	const commands = new Map<string, RecordedCommand>();
	const events = new Map<string, unknown[]>();

	const fakePi = {
		registerCommand(name: string, options: RecordedCommand) {
			commands.set(name, options);
		},
		on(event: string, handler: unknown) {
			const list = events.get(event) ?? [];
			list.push(handler);
			events.set(event, list);
		},
	} as unknown as ExtensionAPI;

	extensionModule.default(fakePi);

	assert.deepEqual(
		[...commands.keys()].sort(),
		["abandon", "code", "done", "icode", "ireview", "piflux", "plan", "review", "ship", "start"],
		"the extension must register exactly the 10 workflow commands",
	);
	for (const [name, options] of commands) {
		assert.equal(typeof options.handler, "function", `command /${name} must have a handler function`);
	}

	assert.deepEqual(
		[...events.keys()].sort(),
		["before_agent_start", "input", "session_start"],
		"the extension must register exactly the 3 lifecycle events",
	);
	for (const [event, handlers] of events) {
		assert.equal(handlers.length, 1, `event ${event} must be registered exactly once`);
		for (const handler of handlers) {
			assert.equal(typeof handler, "function", `event ${event} must have a handler function`);
		}
	}
});
