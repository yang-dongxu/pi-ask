import { readdirSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import { SESSION_IMAGE_MODES, type SessionImageMode, isSessionImageMode } from "./images.ts";
import { EFFORT_LEVELS, type EffortLevel, isEffortLevel } from "./runner.ts";

export interface ParsedAskArgs {
	ok: true;
	help: boolean;
	noContext: boolean;
	model?: string;
	effort?: EffortLevel;
	systemPrompt?: string;
	images: string[];
	sessionImages?: SessionImageMode;
	hasDoubleDash: boolean;
	userPrompt: string;
}

export interface ParsedAskArgsError {
	ok: false;
	error: string;
}

export type ParseAskArgsResult = ParsedAskArgs | ParsedAskArgsError;

export interface CachedModelChoice {
	ref: string;
	provider: string;
	id: string;
}

interface Token {
	value: string;
	raw: string;
	start: number;
	end: number;
	quoted: boolean;
}

const KNOWN_FLAGS = new Set([
	"-n",
	"--no-context",
	"-m",
	"--model",
	"-e",
	"--effort",
	"-s",
	"--system",
	"-i",
	"--image",
	"-I",
	"--session-images",
	"-h",
	"--help",
	"--",
]);

function readNextToken(input: string, fromIndex: number): Token | null {
	let i = fromIndex;
	const len = input.length;
	while (i < len && /\s/.test(input[i]!)) {
		i++;
	}
	if (i >= len) return null;

	const start = i;
	const startsWithQuote = input[i] === '"' || input[i] === "'";
	let value = "";

	while (i < len && !/\s/.test(input[i]!)) {
		const ch = input[i]!;
		if (ch === '"' || ch === "'") {
			const quote = ch;
			i++;
			while (i < len) {
				const inner = input[i]!;
				if (quote === '"' && inner === "\\" && i + 1 < len) {
					const next = input[i + 1]!;
					if (next === "n") value += "\n";
					else if (next === "t") value += "\t";
					else value += next;
					i += 2;
					continue;
				}
				if (inner === quote) {
					i++;
					break;
				}
				value += inner;
				i++;
			}
			continue;
		}
		if (ch === "\\" && i + 1 < len && /\s/.test(input[i + 1]!)) {
			value += input[i + 1]!;
			i += 2;
			continue;
		}
		value += ch;
		i++;
	}

	return {
		value,
		raw: input.slice(start, i),
		start,
		end: i,
		quoted: startsWithQuote,
	};
}

function isKnownFlagToken(token: Token): boolean {
	if (token.quoted) return false;
	if (KNOWN_FLAGS.has(token.value)) return true;
	return (
		token.value.startsWith("--model=") ||
		token.value.startsWith("--effort=") ||
		token.value.startsWith("--system=") ||
		token.value.startsWith("--image=") ||
		token.value.startsWith("--session-images=")
	);
}

export function parseAskArgs(rawArgs: string): ParseAskArgsResult {
	let noContext = false;
	let help = false;
	let model: string | undefined;
	let effort: EffortLevel | undefined;
	let systemPrompt: string | undefined;
	const images: string[] = [];
	let sessionImages: SessionImageMode | undefined;
	let hasDoubleDash = false;

	let cursor = 0;

	while (cursor < rawArgs.length) {
		const token = readNextToken(rawArgs, cursor);
		if (!token) break;

		if (!token.quoted && token.value === "--") {
			hasDoubleDash = true;
			cursor = token.end;
			break;
		}

		if (isKnownFlagToken(token)) {
			cursor = token.end;
			const flag = token.value;

			if (flag === "-h" || flag === "--help") {
				help = true;
				continue;
			}
			if (flag === "-n" || flag === "--no-context") {
				noContext = true;
				continue;
			}
			if (flag === "-m" || flag === "--model") {
				const next = readNextToken(rawArgs, cursor);
				if (!next) return { ok: false, error: `Missing value for ${flag}` };
				model = next.value;
				cursor = next.end;
				continue;
			}
			if (flag.startsWith("--model=")) {
				const val = flag.slice("--model=".length).trim();
				if (!val) return { ok: false, error: "Missing value for --model=" };
				model = val;
				continue;
			}
			if (flag === "-e" || flag === "--effort") {
				const next = readNextToken(rawArgs, cursor);
				if (!next) return { ok: false, error: `Missing value for ${flag}` };
				const lowered = next.value.toLowerCase();
				if (!isEffortLevel(lowered)) {
					return {
						ok: false,
						error: `Invalid effort "${next.value}". Expected one of: ${EFFORT_LEVELS.join(", ")}`,
					};
				}
				effort = lowered;
				cursor = next.end;
				continue;
			}
			if (flag.startsWith("--effort=")) {
				const val = flag.slice("--effort=".length).trim().toLowerCase();
				if (!isEffortLevel(val)) {
					return {
						ok: false,
						error: `Invalid effort "${val}". Expected one of: ${EFFORT_LEVELS.join(", ")}`,
					};
				}
				effort = val;
				continue;
			}
			if (flag === "-s" || flag === "--system") {
				const next = readNextToken(rawArgs, cursor);
				if (!next) return { ok: false, error: `Missing value for ${flag}` };
				systemPrompt = next.value;
				cursor = next.end;
				continue;
			}
			if (flag.startsWith("--system=")) {
				systemPrompt = flag.slice("--system=".length);
				continue;
			}
			if (flag === "-i" || flag === "--image") {
				const next = readNextToken(rawArgs, cursor);
				if (!next) return { ok: false, error: `Missing value for ${flag}` };
				images.push(next.value);
				cursor = next.end;
				continue;
			}
			if (flag.startsWith("--image=")) {
				const val = flag.slice("--image=".length).trim();
				if (!val) return { ok: false, error: "Missing value for --image=" };
				images.push(val);
				continue;
			}
			if (flag === "-I" || flag === "--session-images") {
				sessionImages = "latest";
				continue;
			}
			if (flag.startsWith("--session-images=")) {
				const val = flag.slice("--session-images=".length).trim().toLowerCase();
				if (!isSessionImageMode(val)) {
					return {
						ok: false,
						error: `Invalid session-images mode "${val}". Expected one of: ${SESSION_IMAGE_MODES.join(", ")}`,
					};
				}
				sessionImages = val;
				continue;
			}
		}

		// If model hasn't been specified yet, consume the first positional token as model
		if (model === undefined) {
			if (!token.quoted && token.value.startsWith("-")) {
				return {
					ok: false,
					error: `Unknown flag "${token.value}". Use /ask --help to see usage.`,
				};
			}
			model = token.value;
			cursor = token.end;
			continue;
		}

		// Otherwise, the prompt starts at this token — keep the remainder verbatim
		cursor = token.start;
		break;
	}

	const userPrompt = rawArgs.slice(cursor).trim();
	return {
		ok: true,
		help,
		noContext,
		model,
		effort,
		systemPrompt,
		images,
		sessionImages,
		hasDoubleDash,
		userPrompt,
	};
}

export const ASK_USAGE = [
	"Usage:",
	"  /ask                                           Interactive picker (model → effort → prompt)",
	"  /ask <model>[:<effort>] <prompt>               Ask model and inject answer into context",
	"  /ask -n <model>[:<effort>] <prompt>            Ask model WITHOUT injecting into context",
	"  /ask -i <img1> [-i <img2>] <model> <prompt>    Attach one or more local images",
	"  /ask -I <model> <prompt>                       Attach latest image(s) from current session",
	'  /ask -m <model> -e <effort> -s "<sys>" <prompt>',
	"",
	"Flags:",
	"  -n, --no-context          Display answer in chat only (do not add to LLM context)",
	"  -m, --model               Target model (provider/id or unique id)",
	`  -e, --effort              Reasoning effort (${EFFORT_LEVELS.join("|")})`,
	"  -s, --system              System prompt (wrap in quotes if it contains spaces)",
	"  -i, --image <path>        Attach image file or data URI (repeatable; jpg/png/gif/webp/bmp)",
	"  -I, --session-images      Attach latest session image(s) (or --session-images=all)",
	"  --                        End flags; treat remaining text as prompt verbatim",
	"",
	"Tips:",
	"  You can also reference images inline with @path/to/image.png or paste via Ctrl+V.",
].join("\n");

export function getAskArgumentCompletions(
	argumentPrefix: string,
	models: readonly CachedModelChoice[],
	cwd?: string,
): AutocompleteItem[] | null {
	const hasTrailingSpace = /\s$/.test(argumentPrefix);
	const tokens: Token[] = [];
	let cursor = 0;
	while (cursor < argumentPrefix.length) {
		const token = readNextToken(argumentPrefix, cursor);
		if (!token) break;
		tokens.push(token);
		cursor = token.end;
	}

	// Determine whether we already have a model or passed into the prompt
	let hasModel = false;
	let expectingValueFor: "-m" | "-e" | "-s" | "-i" | null = null;
	let inPrompt = false;

	const completeTokens = hasTrailingSpace ? tokens : tokens.slice(0, -1);
	const currentToken = hasTrailingSpace ? null : tokens[tokens.length - 1] ?? null;

	for (const tok of completeTokens) {
		if (expectingValueFor) {
			if (expectingValueFor === "-m") hasModel = true;
			expectingValueFor = null;
			continue;
		}
		if (!tok.quoted && tok.value === "--") {
			inPrompt = true;
			break;
		}
		if (isKnownFlagToken(tok)) {
			if (tok.value === "-m" || tok.value === "--model") expectingValueFor = "-m";
			else if (tok.value === "-e" || tok.value === "--effort") expectingValueFor = "-e";
			else if (tok.value === "-s" || tok.value === "--system") expectingValueFor = "-s";
			else if (tok.value === "-i" || tok.value === "--image") expectingValueFor = "-i";
			else if (tok.value.startsWith("--model=")) hasModel = true;
			continue;
		}
		if (!hasModel) {
			hasModel = true;
			continue;
		}
		inPrompt = true;
		break;
	}

	if (inPrompt) return null;

	const leading = currentToken ? argumentPrefix.slice(0, currentToken.start) : argumentPrefix;
	const partial = currentToken ? currentToken.value : "";

	// Case 1: completing value for -e / --effort
	if (expectingValueFor === "-e") {
		const lower = partial.toLowerCase();
		const items = EFFORT_LEVELS.filter((level) => level.startsWith(lower)).map((level) => ({
			value: `${leading}${level} `,
			label: level,
			description: "reasoning effort",
		}));
		return items.length > 0 ? items : null;
	}

	// Case 2: completing value for -s / --system (free text)
	if (expectingValueFor === "-s") {
		return null;
	}

	// Case 3: completing value for -i / --image
	if (expectingValueFor === "-i") {
		return cwd ? completeImagePaths(leading, partial, cwd) : null;
	}

	// Case 4: completing value for -m / --model
	if (expectingValueFor === "-m") {
		return completeModels(leading, partial, models);
	}

	// Case 5: completing inline --image=<path>
	if (partial.startsWith("--image=") && cwd) {
		return completeImagePaths(`${leading}--image=`, partial.slice("--image=".length), cwd);
	}

	// Case 6: completing inline --session-images=<mode>
	if (partial.startsWith("--session-images=")) {
		const modePrefix = partial.slice("--session-images=".length).toLowerCase();
		const items = SESSION_IMAGE_MODES.filter((mode) => mode.startsWith(modePrefix)).map((mode) => ({
			value: `${leading}--session-images=${mode} `,
			label: `--session-images=${mode}`,
			description: mode === "latest" ? "latest image-bearing message" : "all session images",
		}));
		return items.length > 0 ? items : null;
	}

	// Case 7: completing flags when typing '-'
	if (partial.startsWith("-")) {
		const flagSpecs = [
			{ flag: "--no-context", desc: "Do not add answer to LLM context" },
			{ flag: "-n", desc: "Short for --no-context" },
			{ flag: "--model", desc: "Target model (provider/id)" },
			{ flag: "-m", desc: "Short for --model" },
			{ flag: "--effort", desc: "Reasoning effort level" },
			{ flag: "-e", desc: "Short for --effort" },
			{ flag: "--system", desc: "System prompt" },
			{ flag: "-s", desc: "Short for --system" },
			{ flag: "--image", desc: "Attach image file (repeatable)" },
			{ flag: "-i", desc: "Short for --image" },
			{ flag: "--session-images", desc: "Attach latest image(s) from session" },
			{ flag: "--session-images=all", desc: "Attach all images from session" },
			{ flag: "-I", desc: "Short for --session-images" },
			{ flag: "--help", desc: "Show /ask usage" },
		];
		const items = flagSpecs
			.filter((spec) => spec.flag.startsWith(partial))
			.map((spec) => ({
				value: `${leading}${spec.flag} `,
				label: spec.flag,
				description: spec.desc,
			}));
		return items.length > 0 ? items : null;
	}

	// Case 8: completing positional model (or model:effort)
	if (!hasModel) {
		return completeModels(leading, partial, models);
	}

	return null;
}

const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp"]);

function hasImageExtension(name: string): boolean {
	const dot = name.lastIndexOf(".");
	if (dot < 0) return false;
	return IMAGE_EXTENSIONS.has(name.slice(dot).toLowerCase());
}

function quotePathIfNeeded(filePath: string): string {
	return /\s/.test(filePath) ? `"${filePath.replace(/"/g, '\\"')}"` : filePath;
}

function completeImagePaths(
	leading: string,
	partial: string,
	cwd: string,
): AutocompleteItem[] | null {
	try {
		const normalizedPartial = partial.startsWith("@") ? partial.slice(1) : partial;
		const lastSlash = normalizedPartial.lastIndexOf("/");
		const dirPrefix = lastSlash >= 0 ? normalizedPartial.slice(0, lastSlash + 1) : "";
		const namePrefix = lastSlash >= 0 ? normalizedPartial.slice(lastSlash + 1) : normalizedPartial;

		let searchDir: string;
		if (!dirPrefix) {
			searchDir = cwd;
		} else if (dirPrefix === "~/" || dirPrefix.startsWith("~/")) {
			searchDir = resolve(homedir(), dirPrefix.slice(2));
		} else if (isAbsolute(dirPrefix)) {
			searchDir = dirPrefix;
		} else {
			searchDir = resolve(cwd, dirPrefix);
		}

		const entries = readdirSync(searchDir, { withFileTypes: true });
		const lowerPrefix = namePrefix.toLowerCase();
		const items: AutocompleteItem[] = [];

		for (const entry of entries) {
			if (entry.name.startsWith(".") && !namePrefix.startsWith(".")) continue;
			if (lowerPrefix && !entry.name.toLowerCase().startsWith(lowerPrefix)) continue;

			if (entry.isDirectory()) {
				const candidate = `${dirPrefix}${entry.name}/`;
				items.push({
					value: `${leading}${quotePathIfNeeded(candidate)}`,
					label: `${entry.name}/`,
					description: "directory",
				});
			} else if (hasImageExtension(entry.name)) {
				const candidate = `${dirPrefix}${entry.name}`;
				items.push({
					value: `${leading}${quotePathIfNeeded(candidate)} `,
					label: entry.name,
					description: "image",
				});
			}
			if (items.length >= 25) break;
		}

		// Sort images before directories for quicker selection
		items.sort((a, b) => {
			if (a.description !== b.description) {
				return a.description === "image" ? -1 : 1;
			}
			return a.label.localeCompare(b.label);
		});

		return items.length > 0 ? items : null;
	} catch {
		return null;
	}
}

function completeModels(
	leading: string,
	partial: string,
	models: readonly CachedModelChoice[],
): AutocompleteItem[] | null {
	if (models.length === 0) return null;

	// If user typed "<model>:<effortPrefix>", complete effort levels
	const colonIdx = partial.lastIndexOf(":");
	if (colonIdx > 0) {
		const modelPart = partial.slice(0, colonIdx);
		const effortPart = partial.slice(colonIdx + 1).toLowerCase();
		const hasModelMatch = models.some(
			(m) =>
				m.ref.toLowerCase() === modelPart.toLowerCase() ||
				m.id.toLowerCase() === modelPart.toLowerCase(),
		);
		if (hasModelMatch) {
			const items = EFFORT_LEVELS.filter((level) => level.startsWith(effortPart)).map((level) => ({
				value: `${leading}${modelPart}:${level} `,
				label: `${modelPart}:${level}`,
				description: `effort: ${level}`,
			}));
			return items.length > 0 ? items : null;
		}
	}

	const lower = partial.toLowerCase();
	const items = models
		.filter(
			(m) =>
				!lower ||
				m.ref.toLowerCase().includes(lower) ||
				m.id.toLowerCase().includes(lower) ||
				m.provider.toLowerCase().includes(lower),
		)
		.slice(0, 30)
		.map((m) => ({
			value: `${leading}${m.ref} `,
			label: m.id,
			description: m.provider,
		}));

	return items.length > 0 ? items : null;
}
