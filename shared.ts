import { spawnSync } from "node:child_process";
import {
	accessSync,
	constants,
	existsSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export type RunState = "starting" | "busy" | "idle" | "exited" | "error";
export type MultiplexerBackend = "tmux" | "rex";
export type RexPlacement = "split" | "window";

export interface RunMetadata {
	version: 1;
	handle: string;
	name?: string;
	parentSessionId?: string;
	parentSessionFile?: string;
	childSessionId?: string;
	backend?: MultiplexerBackend;
	tmuxSession?: string;
	rexSession?: string;
	rexBlock?: string;
	rexWindow?: string;
	runDir: string;
	sessionFile: string;
	cwd: string;
	provider: string;
	model: string;
	thinking: string;
	launchArgs?: string[];
	suspended?: boolean;
	state: RunState;
	hasStarted: boolean;
	createdAt: string;
	updatedAt: string;
	error?: string;
}

export interface InboxMessage {
	message: string;
	delivery: "auto" | "followUp";
}

interface SessionEntry {
	type: string;
	id: string;
	parentId: string | null;
	message?: unknown;
}

interface AssistantMessage {
	role: "assistant";
	content?: unknown;
	stopReason?: string;
	errorMessage?: string;
}

interface AssistantEntry extends SessionEntry {
	type: "message";
	message: AssistantMessage;
}

interface RexCreateResult {
	block_ids?: unknown;
	window_id?: unknown;
}

interface RexTiledBlock {
	blockId: string;
	windowId: string;
	x: number;
	y: number;
	width: number;
	height: number;
}

const REX_LOCK_STALE_MS = 10_000;
const REX_LOCK_TIMEOUT_MS = 15_000;
const REX_LOCK_POLL_MS = 25;
const REX_COLUMN_EPSILON = 0.01;
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

export function getAgentDir(): string {
	return process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
}

export function getRunsDir(): string {
	return join(getAgentDir(), "subagents");
}

export function metadataPath(runDir: string): string {
	return join(runDir, "metadata.json");
}

export function inboxDir(runDir: string): string {
	return join(runDir, "inbox");
}

export function isValidRunName(value: unknown): value is string {
	return (
		typeof value === "string" &&
		value.length > 0 &&
		value.length <= 64 &&
		value.trim() === value &&
		!/[\u0000-\u001f\u007f]/.test(value)
	);
}

export function runDisplayName(metadata: RunMetadata): string {
	return metadata.name ? `${metadata.name} (${metadata.handle})` : metadata.handle;
}

export function runBackend(metadata: Pick<RunMetadata, "backend">): MultiplexerBackend {
	return metadata.backend === "rex" ? "rex" : "tmux";
}

export function rexBlockLabel(metadata: Pick<RunMetadata, "name" | "handle">): string {
	return `subagent: ${metadata.name ?? metadata.handle}`;
}

export function rexAvailable(): boolean {
	return spawnSync("rex", ["version"], { stdio: "ignore" }).status === 0;
}

export function resolveDefaultBackend(): MultiplexerBackend {
	const configured = process.env.PI_SUBAGENT_BACKEND?.trim().toLowerCase();
	if (configured) {
		if (configured === "rex" || configured === "tmux") return configured;
		throw new Error(`Invalid PI_SUBAGENT_BACKEND: ${process.env.PI_SUBAGENT_BACKEND} (expected "rex" or "tmux")`);
	}
	if (process.env.REX_SESSION && rexAvailable()) return "rex";
	return "tmux";
}

export function resolveRexPlacement(): RexPlacement {
	const configured = process.env.PI_SUBAGENT_REX_PLACEMENT?.trim().toLowerCase();
	if (!configured || configured === "split") return "split";
	if (configured === "window") return "window";
	throw new Error(
		`Invalid PI_SUBAGENT_REX_PLACEMENT: ${process.env.PI_SUBAGENT_REX_PLACEMENT} (expected "split" or "window")`,
	);
}

export function readMetadata(runDir: string): RunMetadata | undefined {
	try {
		const value: unknown = JSON.parse(readFileSync(metadataPath(runDir), "utf8"));
		if (typeof value !== "object" || value === null) return undefined;
		const metadata = value as Partial<RunMetadata>;
		const backendValid = metadata.backend === undefined || metadata.backend === "tmux" || metadata.backend === "rex";
		const backend = metadata.backend === "rex" ? "rex" : "tmux";
		const targetValid =
			backend === "rex" ? typeof metadata.rexSession === "string" : typeof metadata.tmuxSession === "string";
		if (
			metadata.version !== 1 ||
			typeof metadata.handle !== "string" ||
			(metadata.name !== undefined && !isValidRunName(metadata.name)) ||
			!backendValid ||
			!targetValid ||
			typeof metadata.sessionFile !== "string" ||
			typeof metadata.runDir !== "string"
		) {
			return undefined;
		}
		return metadata as RunMetadata;
	} catch {
		return undefined;
	}
}

export function writeMetadata(metadata: RunMetadata): void {
	mkdirSync(dirname(metadataPath(metadata.runDir)), { recursive: true, mode: 0o700 });
	const target = metadataPath(metadata.runDir);
	const temporary = `${target}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
	writeFileSync(temporary, `${JSON.stringify(metadata, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
	renameSync(temporary, target);
}

export function updateMetadata(runDir: string, patch: Partial<RunMetadata>): RunMetadata | undefined {
	const current = readMetadata(runDir);
	if (!current) return undefined;
	const next: RunMetadata = {
		...current,
		...patch,
		version: 1,
		handle: current.handle,
		runDir: current.runDir,
		updatedAt: new Date().toISOString(),
	};
	writeMetadata(next);
	return next;
}

export async function waitForRunShutdown(runDir: string, timeoutMs = 2000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const metadata = readMetadata(runDir);
		if (!metadata || metadata.state === "exited") return;
		await new Promise<void>((resolveDelay) => setTimeout(resolveDelay, 50));
	}
}

export function removeRunDir(runDir: string): void {
	rmSync(runDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
}

export function tmuxSessionExists(session: string): boolean {
	return spawnSync("tmux", ["has-session", "-t", session], { stdio: "ignore" }).status === 0;
}

export type RunLiveness = "alive" | "dead" | "unknown";

export function rexListLiveBlocks(sessionId: string): Set<string> | undefined {
	const result = spawnSync("rex", ["block", "ls", "-s", sessionId, "-q", "--short=false"], {
		encoding: "utf8",
	});
	if (result.error) return undefined;
	if (result.status !== 0) {
		const stderr = (result.stderr ?? "").toLowerCase();
		if (stderr.includes("not_found") || stderr.includes("not found")) return new Set();
		return undefined;
	}
	const blocks = new Set<string>();
	for (const line of result.stdout.split("\n")) {
		const trimmed = line.trim();
		if (trimmed) blocks.add(trimmed);
	}
	return blocks;
}

export function collectLiveRexBlocks(runs: RunMetadata[]): Map<string, Set<string> | undefined> {
	const sessions = new Set<string>();
	for (const run of runs) {
		if (runBackend(run) === "rex" && run.rexSession) sessions.add(run.rexSession);
	}
	const result = new Map<string, Set<string> | undefined>();
	for (const sessionId of sessions) {
		result.set(sessionId, rexListLiveBlocks(sessionId));
	}
	return result;
}

export function runLiveness(metadata: RunMetadata, liveRexBlocks?: Map<string, Set<string> | undefined>): RunLiveness {
	if (runBackend(metadata) === "rex") {
		if (!metadata.rexSession || !metadata.rexBlock) return "dead";
		const blocks = liveRexBlocks?.has(metadata.rexSession)
			? liveRexBlocks.get(metadata.rexSession)
			: rexListLiveBlocks(metadata.rexSession);
		if (blocks === undefined) return "unknown";
		return blocks.has(metadata.rexBlock) ? "alive" : "dead";
	}
	return Boolean(metadata.tmuxSession) && tmuxSessionExists(metadata.tmuxSession!) ? "alive" : "dead";
}

export function isRunAlive(metadata: RunMetadata, liveRexBlocks?: Map<string, Set<string> | undefined>): boolean {
	return runLiveness(metadata, liveRexBlocks) === "alive";
}

export function runTargetHint(metadata: RunMetadata): string {
	if (runBackend(metadata) === "rex") {
		return metadata.rexSession && metadata.rexBlock
			? `Focus: rex block focus -s ${metadata.rexSession} ${metadata.rexBlock}`
			: `Focus: rex session ${metadata.rexSession ?? "(unknown)"}`;
	}
	return `Attach: tmux attach -t ${metadata.tmuxSession}`;
}

export function renameRunPane(metadata: RunMetadata): void {
	if (runBackend(metadata) !== "rex" || !metadata.rexSession || !metadata.rexBlock) return;
	spawnSync("rex", ["block", "rename", "-s", metadata.rexSession, metadata.rexBlock, rexBlockLabel(metadata)], {
		stdio: "ignore",
	});
}

export function killRun(metadata: RunMetadata): void {
	if (runBackend(metadata) === "rex") {
		if (!metadata.rexSession || !metadata.rexBlock) return;
		const rexSession = metadata.rexSession;
		const rexBlock = metadata.rexBlock;
		withRexLayoutLock(rexSession, () => {
			spawnSync("rex", ["block", "close", "-s", rexSession, rexBlock], { stdio: "ignore" });
			rebalanceRexSiblings(rexSession, metadata.parentSessionId, metadata.rexWindow);
		});
		return;
	}
	if (!metadata.tmuxSession) return;
	spawnSync("tmux", ["kill-session", "-t", metadata.tmuxSession], { stdio: "ignore" });
}

function resolveLauncher(cwd: string): string {
	const testLauncher = join(cwd, "pi-test.sh");
	try {
		accessSync(testLauncher, constants.X_OK);
		return testLauncher;
	} catch {
		return "pi";
	}
}

function buildChildCommand(metadata: RunMetadata, initialArgs: string[]): string[] {
	return [
		"env",
		`PI_SUBAGENT_RUN_DIR=${metadata.runDir}`,
		resolveLauncher(metadata.cwd),
		"--session",
		metadata.sessionFile,
		"--provider",
		metadata.provider,
		"--model",
		metadata.model,
		"--thinking",
		metadata.thinking,
		...(metadata.launchArgs ?? []),
		...initialArgs,
	];
}

function sleepSync(ms: number): void {
	Atomics.wait(SLEEP_BUFFER, 0, 0, ms);
}

function rexLayoutLockPath(sessionId: string): string {
	return join(getRunsDir(), `.rex-layout-${sessionId.replace(/[^a-zA-Z0-9_-]/g, "_")}.lock`);
}

function withRexLayoutLock<T>(sessionId: string, fn: () => T): T {
	mkdirSync(getRunsDir(), { recursive: true, mode: 0o700 });
	const lockDir = rexLayoutLockPath(sessionId);
	const deadline = Date.now() + REX_LOCK_TIMEOUT_MS;
	let acquired = false;

	while (Date.now() < deadline) {
		try {
			mkdirSync(lockDir, { mode: 0o700 });
			acquired = true;
			break;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code !== "EEXIST") throw error;
			try {
				const stats = statSync(lockDir);
				if (Date.now() - stats.mtimeMs > REX_LOCK_STALE_MS) {
					rmSync(lockDir, { recursive: true, force: true });
					continue;
				}
			} catch {
				continue;
			}
			sleepSync(REX_LOCK_POLL_MS);
		}
	}

	if (!acquired) {
		throw new Error(`Timed out waiting for Rex layout lock for ${sessionId}`);
	}

	try {
		return fn();
	} finally {
		rmSync(lockDir, { recursive: true, force: true });
	}
}

function collectTiledBlocksFromLayout(
	node: unknown,
	windowId: string,
	blocks: Map<string, RexTiledBlock>,
): void {
	if (typeof node !== "object" || node === null) return;
	const record = node as Record<string, unknown>;
	if (typeof record.block_id === "string" && Array.isArray(record.rect) && record.rect.length === 4) {
		const [x, y, width, height] = record.rect;
		if (
			typeof x === "number" &&
			typeof y === "number" &&
			typeof width === "number" &&
			typeof height === "number"
		) {
			blocks.set(record.block_id, { blockId: record.block_id, windowId, x, y, width, height });
		}
		return;
	}
	if (typeof record.split === "object" && record.split !== null) {
		const split = record.split as Record<string, unknown>;
		collectTiledBlocksFromLayout(split.before, windowId, blocks);
		collectTiledBlocksFromLayout(split.after, windowId, blocks);
	}
}

function readRexTiledBlocks(sessionId: string): Map<string, RexTiledBlock> | undefined {
	const result = spawnSync("rex", ["api", "call", "-s", sessionId, "session.view"], { encoding: "utf8" });
	if (result.error || result.status !== 0) return undefined;
	let parsed: unknown;
	try {
		parsed = JSON.parse(result.stdout);
	} catch {
		return undefined;
	}
	if (typeof parsed !== "object" || parsed === null) return undefined;
	const windows = (parsed as Record<string, unknown>).windows;
	if (!Array.isArray(windows)) return undefined;

	const blocks = new Map<string, RexTiledBlock>();
	for (const windowEntry of windows) {
		if (typeof windowEntry !== "object" || windowEntry === null) continue;
		const win = windowEntry as Record<string, unknown>;
		if (typeof win.window_id !== "string" || !Array.isArray(win.layers)) continue;
		for (const layerEntry of win.layers) {
			if (typeof layerEntry !== "object" || layerEntry === null) continue;
			const layer = layerEntry as Record<string, unknown>;
			if (layer.kind !== "tiled") continue;
			collectTiledBlocksFromLayout(layer.layout, win.window_id, blocks);
		}
	}
	return blocks;
}

function findActiveRexSiblings(
	metadata: Pick<RunMetadata, "handle" | "parentSessionId">,
	sessionId: string,
	liveBlocks: Set<string>,
	tiledBlocks?: Map<string, RexTiledBlock>,
): RunMetadata[] {
	if (!metadata.parentSessionId) return [];
	const siblings = listRuns(metadata.parentSessionId).filter(
		(candidate) =>
			candidate.handle !== metadata.handle &&
			runBackend(candidate) === "rex" &&
			candidate.rexSession === sessionId &&
			Boolean(candidate.rexBlock) &&
			liveBlocks.has(candidate.rexBlock!),
	);
	if (!tiledBlocks) return siblings;
	return siblings.sort((a, b) => {
		const rectA = a.rexBlock ? tiledBlocks.get(a.rexBlock) : undefined;
		const rectB = b.rexBlock ? tiledBlocks.get(b.rexBlock) : undefined;
		if (rectA && rectB) {
			if (Math.abs(rectA.y - rectB.y) > REX_COLUMN_EPSILON) return rectA.y - rectB.y;
			if (Math.abs(rectA.x - rectB.x) > REX_COLUMN_EPSILON) return rectA.x - rectB.x;
		}
		return a.createdAt.localeCompare(b.createdAt);
	});
}

function rebalanceRexSiblings(
	sessionId: string,
	parentSessionId: string | undefined,
	targetWindowId?: string,
): void {
	if (!parentSessionId) return;
	const tiledBlocks = readRexTiledBlocks(sessionId);
	if (!tiledBlocks) return;

	const siblingBlocks: RexTiledBlock[] = [];
	for (const run of listRuns(parentSessionId)) {
		if (runBackend(run) !== "rex" || run.rexSession !== sessionId || !run.rexBlock) continue;
		const block = tiledBlocks.get(run.rexBlock);
		if (!block) continue;
		if (targetWindowId && block.windowId !== targetWindowId) continue;
		siblingBlocks.push(block);
	}
	if (siblingBlocks.length < 2) return;

	const columns: RexTiledBlock[][] = [];
	for (const block of siblingBlocks) {
		const column = columns.find(
			(group) =>
				group[0].windowId === block.windowId &&
				Math.abs(group[0].x - block.x) < REX_COLUMN_EPSILON &&
				Math.abs(group[0].width - block.width) < REX_COLUMN_EPSILON,
		);
		if (column) column.push(block);
		else columns.push([block]);
	}

	for (const column of columns) {
		if (column.length < 2) continue;
		column.sort((a, b) => a.y - b.y);
		for (let i = 0; i < column.length - 1; i++) {
			const ratio = 1 / (column.length - i);
			const payload = JSON.stringify({
				session_id: sessionId,
				direction: "vertical",
				before_block_id: column[i].blockId,
				after_block_id: column[i + 1].blockId,
				ratio,
			});
			spawnSync("rex", ["api", "call", "-s", sessionId, "session.resize_pane", payload], { stdio: "ignore" });
		}
	}
}

function parseRexCreateResult(stdout: string): { blockId: string; windowId?: string } {
	let parsed: RexCreateResult;
	try {
		parsed = JSON.parse(stdout) as RexCreateResult;
	} catch {
		throw new Error(`Invalid JSON from rex: ${stdout.trim()}`);
	}
	const blockId =
		Array.isArray(parsed.block_ids) && typeof parsed.block_ids[0] === "string" ? parsed.block_ids[0] : undefined;
	if (!blockId) throw new Error("rex did not return a block ID");
	const windowId = typeof parsed.window_id === "string" ? parsed.window_id : undefined;
	return { blockId, windowId };
}

function launchRexRun(metadata: RunMetadata, initialArgs: string[]): RunMetadata {
	const rexSession = metadata.rexSession || process.env.REX_SESSION;
	if (!rexSession) throw new Error("REX_SESSION is not set; cannot create Rex pane");

	return withRexLayoutLock(rexSession, () => {
		const tiledBlocks = readRexTiledBlocks(rexSession);
		const liveBlocks = tiledBlocks
			? new Set(tiledBlocks.keys())
			: (rexListLiveBlocks(rexSession) ?? new Set<string>());
		const placement = resolveRexPlacement();
		const siblings = findActiveRexSiblings(metadata, rexSession, liveBlocks, tiledBlocks);
		const sibling = siblings.at(-1);
		const parentBlock = process.env.REX_BLOCK;
		const childCommand = buildChildCommand(metadata, initialArgs);

		let rexArgs: string[];
		if (sibling?.rexBlock) {
			rexArgs = [
				"split",
				"-s",
				rexSession,
				"-b",
				sibling.rexBlock,
				"--split=below",
				"--ratio",
				"50",
				"-c",
				metadata.cwd,
				"--label",
				rexBlockLabel(metadata),
				"--focus=false",
				"--json",
				"--",
				...childCommand,
			];
		} else if (placement === "split" && parentBlock && liveBlocks.has(parentBlock)) {
			rexArgs = [
				"split",
				"-s",
				rexSession,
				"-b",
				parentBlock,
				"--split=right",
				"--ratio",
				"45",
				"-c",
				metadata.cwd,
				"--label",
				rexBlockLabel(metadata),
				"--focus=false",
				"--json",
				"--",
				...childCommand,
			];
		} else {
			rexArgs = [
				"run",
				"-s",
				rexSession,
				"-c",
				metadata.cwd,
				"--label",
				rexBlockLabel(metadata),
				"--focus=false",
				"--json",
				"--",
				...childCommand,
			];
		}

		const result = spawnSync("rex", rexArgs, { encoding: "utf8" });
		if (result.status !== 0) {
			throw new Error(result.stderr.trim() || result.stdout.trim() || "Failed to create Rex pane");
		}
		const { blockId, windowId } = parseRexCreateResult(result.stdout);
		const resolvedWindowId =
			windowId ??
			(sibling?.rexBlock ? tiledBlocks?.get(sibling.rexBlock)?.windowId : undefined) ??
			(parentBlock ? tiledBlocks?.get(parentBlock)?.windowId : undefined) ??
			sibling?.rexWindow;
		const updated = updateMetadata(metadata.runDir, {
			backend: "rex",
			rexSession,
			rexBlock: blockId,
			rexWindow: resolvedWindowId,
		});
		if (!updated) {
			spawnSync("rex", ["block", "close", "-s", rexSession, blockId], { stdio: "ignore" });
			throw new Error("Failed to persist Rex pane metadata");
		}
		if (siblings.length > 0) {
			rebalanceRexSiblings(rexSession, metadata.parentSessionId, resolvedWindowId);
		}
		return updated;
	});
}

function launchTmuxRun(metadata: RunMetadata, initialArgs: string[]): RunMetadata {
	const tmuxSession = metadata.tmuxSession ?? `pi-subagent-${metadata.handle}`;
	const result = spawnSync(
		"tmux",
		[
			"new-session",
			"-d",
			"-s",
			tmuxSession,
			"-x",
			"120",
			"-y",
			"40",
			"-c",
			metadata.cwd,
			"--",
			...buildChildCommand(metadata, initialArgs),
		],
		{ encoding: "utf8" },
	);
	if (result.status !== 0) throw new Error(result.stderr.trim() || "Failed to create tmux session");
	if (metadata.tmuxSession !== tmuxSession || metadata.backend !== "tmux") {
		return updateMetadata(metadata.runDir, { backend: "tmux", tmuxSession }) ?? { ...metadata, backend: "tmux", tmuxSession };
	}
	return metadata;
}

export function launchRun(metadata: RunMetadata, initialArgs: string[] = []): RunMetadata {
	if (runBackend(metadata) === "rex") return launchRexRun(metadata, initialArgs);
	return launchTmuxRun(metadata, initialArgs);
}

export function effectiveRunState(
	metadata: RunMetadata,
	liveRexBlocks?: Map<string, Set<string> | undefined>,
): RunState {
	if (
		(metadata.state === "starting" || metadata.state === "busy" || metadata.state === "idle") &&
		runLiveness(metadata, liveRexBlocks) === "dead"
	) {
		return "exited";
	}
	return metadata.state;
}

export function listRuns(parentSessionId?: string): RunMetadata[] {
	const root = getRunsDir();
	if (!existsSync(root)) return [];
	const runs: RunMetadata[] = [];
	for (const entry of readdirSync(root, { withFileTypes: true })) {
		if (!entry.isDirectory()) continue;
		const metadata = readMetadata(join(root, entry.name));
		if (!metadata) continue;
		if (parentSessionId && metadata.parentSessionId !== parentSessionId) continue;
		runs.push(metadata);
	}
	return runs.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

function isSessionEntry(value: unknown): value is SessionEntry {
	if (typeof value !== "object" || value === null) return false;
	const entry = value as Record<string, unknown>;
	return (
		typeof entry.type === "string" &&
		typeof entry.id === "string" &&
		(entry.parentId === null || typeof entry.parentId === "string")
	);
}

function activeBranch(entries: SessionEntry[]): SessionEntry[] {
	const byId = new Map(entries.map((entry) => [entry.id, entry]));
	const branch: SessionEntry[] = [];
	const seen = new Set<string>();
	let current = entries.at(-1);
	while (current && !seen.has(current.id)) {
		branch.push(current);
		seen.add(current.id);
		current = current.parentId === null ? undefined : byId.get(current.parentId);
	}
	return branch.reverse();
}

function isAssistantEntry(entry: SessionEntry): entry is AssistantEntry {
	if (entry.type !== "message" || typeof entry.message !== "object" || entry.message === null) return false;
	return (entry.message as Record<string, unknown>).role === "assistant";
}

export function readLatestAssistant(sessionFile: string): AssistantMessage | undefined {
	let content: string;
	try {
		content = readFileSync(sessionFile, "utf8");
	} catch {
		return undefined;
	}
	const entries: SessionEntry[] = [];
	for (const line of content.split("\n")) {
		if (!line.trim()) continue;
		try {
			const value: unknown = JSON.parse(line);
			if (isSessionEntry(value)) entries.push(value);
		} catch {
			continue;
		}
	}
	return activeBranch(entries).findLast(isAssistantEntry)?.message;
}

export function assistantText(message: AssistantMessage): string {
	if (!Array.isArray(message.content)) return message.errorMessage ?? "(no response text)";
	const parts: string[] = [];
	for (const item of message.content) {
		if (typeof item !== "object" || item === null) continue;
		const block = item as Record<string, unknown>;
		if (block.type === "text" && typeof block.text === "string") parts.push(block.text);
	}
	return parts.join("\n").trim() || message.errorMessage || "(no response text)";
}
