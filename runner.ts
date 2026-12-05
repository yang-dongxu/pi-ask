import {
	type Api,
	type Context,
	type ImageContent,
	type Model,
	type StopReason,
	type TextContent,
	type ThinkingLevel,
	type Usage,
	uuidv7,
} from "@earendil-works/pi-ai";
import type { ExtensionContext, Settings } from "@earendil-works/pi-coding-agent";
import type { ImageAttachmentSummary, PreparedImage } from "./images.ts";

export const EFFORT_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type EffortLevel = (typeof EFFORT_LEVELS)[number];

export function isEffortLevel(value: string): value is EffortLevel {
	return (EFFORT_LEVELS as readonly string[]).includes(value);
}

export interface ModelResolutionOk {
	ok: true;
	model: Model<Api>;
	inlineEffort?: EffortLevel;
}

export interface ModelResolutionErr {
	ok: false;
	error: string;
}

export type ModelResolution = ModelResolutionOk | ModelResolutionErr;

export interface AskProgress {
	phase: "connecting" | "thinking" | "responding";
	thinkingChars: number;
	text: string;
	elapsedMs: number;
}

export interface AskRunResult {
	provider: string;
	modelId: string;
	modelRef: string;
	requestedEffort?: EffortLevel;
	effectiveEffort: string;
	text: string;
	stopReason: StopReason;
	errorMessage?: string;
	usage: Usage;
	durationMs: number;
	thinkingChars: number;
	aborted: boolean;
}

export interface AskCardDetails {
	provider: string;
	modelId: string;
	modelRef: string;
	effectiveEffort: string;
	systemPrompt?: string;
	userPrompt: string;
	images?: ImageAttachmentSummary[];
	responseText: string;
	stopReason: StopReason;
	errorMessage?: string;
	usage?: Usage;
	durationMs: number;
	thinkingChars: number;
	inContext: boolean;
	truncated?: boolean;
	fullOutputPath?: string;
}

export function getModelRef(model: Pick<Model<Api>, "provider" | "id">): string {
	return `${model.provider}/${model.id}`;
}

export function getPrioritizedModels(ctx: ExtensionContext, settings?: Settings): Model<Api>[] {
	const available = ctx.modelRegistry.getAvailable();
	if (ctx.scopedModels.length > 0) {
		const scopedRefs = new Set(ctx.scopedModels.map((entry) => getModelRef(entry.model)));
		const scoped = available.filter((m) => scopedRefs.has(getModelRef(m)));
		if (scoped.length > 0) {
			return sortModels(scoped);
		}
	}

	const configuredThinkingProviders = new Set(
		Object.keys(settings?.modelThinkingLevels ?? {})
			.map((key) => key.split("/")[0])
			.filter(Boolean),
	);

	return [...available].sort((a, b) => {
		const aPriority = configuredThinkingProviders.has(a.provider) ? 0 : 1;
		const bPriority = configuredThinkingProviders.has(b.provider) ? 0 : 1;
		if (aPriority !== bPriority) return aPriority - bPriority;
		return getModelRef(a).localeCompare(getModelRef(b));
	});
}

function sortModels(models: readonly Model<Api>[]): Model<Api>[] {
	return [...models].sort((a, b) => getModelRef(a).localeCompare(getModelRef(b)));
}

export function formatAvailableModelsSummary(
	models: readonly Model<Api>[],
	maxModels = 40,
): string {
	if (models.length === 0) {
		return "No available models with configured authentication.";
	}

	const limited = models.slice(0, maxModels);
	const byProvider = new Map<string, string[]>();
	for (const model of limited) {
		const list = byProvider.get(model.provider) ?? [];
		const suffix = model.input.includes("image") ? "" : " [text-only]";
		list.push(`${model.id}${suffix}`);
		byProvider.set(model.provider, list);
	}

	const lines: string[] = [];
	for (const [provider, ids] of [...byProvider.entries()].sort(([a], [b]) => a.localeCompare(b))) {
		lines.push(`- ${provider}: ${ids.sort((a, b) => a.localeCompare(b)).join(", ")}`);
	}
	if (models.length > maxModels) {
		lines.push(`- (... and ${models.length - maxModels} more available models)`);
	}
	return lines.join("\n");
}

export function formatAvailableModelsSection(ctx: ExtensionContext, settings: Settings): string | undefined {
	const prioritized = getPrioritizedModels(ctx, settings);
	if (prioritized.length === 0) return undefined;

	const header = "Available models for ask_other_model (pass provider/id or unique id):";
	return `${header}\n${formatAvailableModelsSummary(prioritized, 40)}`;
}

function matchInList(query: string, models: readonly Model<Api>[]): {
	match?: Model<Api>;
	ambiguous?: Model<Api>[];
} {
	const trimmed = query.trim();
	const lower = trimmed.toLowerCase();

	// 1. Exact provider/id (case-sensitive, then case-insensitive)
	const exactFull = models.filter((m) => getModelRef(m) === trimmed);
	if (exactFull.length === 1) return { match: exactFull[0] };

	const ciFull = models.filter((m) => getModelRef(m).toLowerCase() === lower);
	if (ciFull.length === 1) return { match: ciFull[0] };
	if (ciFull.length > 1) return { ambiguous: ciFull };

	// 2. Exact bare id (case-sensitive, then case-insensitive)
	const exactId = models.filter((m) => m.id === trimmed);
	if (exactId.length === 1) return { match: exactId[0] };
	if (exactId.length > 1) return { ambiguous: exactId };

	const ciId = models.filter((m) => m.id.toLowerCase() === lower);
	if (ciId.length === 1) return { match: ciId[0] };
	if (ciId.length > 1) return { ambiguous: ciId };

	// 3. Unique substring match on provider/id, id, or name
	const sub = models.filter(
		(m) =>
			getModelRef(m).toLowerCase().includes(lower) ||
			m.id.toLowerCase().includes(lower) ||
			m.name.toLowerCase().includes(lower),
	);
	if (sub.length === 1) return { match: sub[0] };
	if (sub.length > 1) return { ambiguous: sub };

	return {};
}

export function resolveModel(
	rawQuery: string,
	ctx: ExtensionContext,
	settings?: Settings,
): ModelResolution {
	const query = rawQuery.trim();
	const available = getPrioritizedModels(ctx, settings);

	if (!query) {
		return {
			ok: false,
			error: `Model is required.\nAvailable models:\n${formatAvailableModelsSummary(available)}`,
		};
	}

	if (available.length === 0) {
		return {
			ok: false,
			error: "No available models with configured authentication found in Pi.",
		};
	}

	// First try the full query as-is (handles model ids containing colons, e.g. OpenRouter variants)
	const direct = matchInList(query, available);
	if (direct.match) {
		return { ok: true, model: direct.match };
	}

	// If not found directly, check trailing :<effort>
	const colonIdx = query.lastIndexOf(":");
	if (colonIdx > 0) {
		const candidateModel = query.slice(0, colonIdx).trim();
		const candidateSuffix = query.slice(colonIdx + 1).trim().toLowerCase();
		if (candidateModel && isEffortLevel(candidateSuffix)) {
			const withSuffix = matchInList(candidateModel, available);
			if (withSuffix.match) {
				return { ok: true, model: withSuffix.match, inlineEffort: candidateSuffix };
			}
			if (withSuffix.ambiguous) {
				const list = withSuffix.ambiguous
					.slice(0, 12)
					.map((m) => getModelRef(m))
					.join(", ");
				return {
					ok: false,
					error: `Ambiguous model "${candidateModel}". Matches: ${list}. Specify provider/id.`,
				};
			}
		}
	}

	if (direct.ambiguous) {
		const list = direct.ambiguous
			.slice(0, 12)
			.map((m) => getModelRef(m))
			.join(", ");
		return {
			ok: false,
			error: `Ambiguous model "${query}". Matches: ${list}. Specify provider/id.`,
		};
	}

	// Check if it exists in all models but lacks auth
	const allModels = ctx.modelRegistry.getAll();
	const unauthed = matchInList(query, allModels);
	if (unauthed.match) {
		return {
			ok: false,
			error: `Model "${getModelRef(unauthed.match)}" is configured in Pi, but provider "${unauthed.match.provider}" has no configured authentication.\nAvailable models:\n${formatAvailableModelsSummary(available)}`,
		};
	}

	return {
		ok: false,
		error: `Model "${query}" not found among available models.\nAvailable models:\n${formatAvailableModelsSummary(available)}`,
	};
}

export function resolveEffectiveEffort(
	explicitEffort: EffortLevel | undefined,
	model: Model<Api>,
	settings?: Settings,
): { reasoning?: ThinkingLevel; effectiveEffort: string } {
	const configured = settings?.modelThinkingLevels?.[getModelRef(model)];
	const chosen: EffortLevel | undefined = explicitEffort ?? configured;

	if (!model.reasoning) {
		return { reasoning: undefined, effectiveEffort: "off" };
	}

	if (!chosen) {
		return { reasoning: undefined, effectiveEffort: "default" };
	}

	if (chosen === "off") {
		return { reasoning: undefined, effectiveEffort: "off" };
	}

	return { reasoning: chosen, effectiveEffort: chosen };
}

export function buildUserMessageContent(
	userPrompt: string,
	images?: readonly PreparedImage[],
): (TextContent | ImageContent)[] {
	const content: (TextContent | ImageContent)[] = [];
	const hasImages = Boolean(images && images.length > 0);

	if (userPrompt.trim().length > 0 || !hasImages) {
		content.push({ type: "text", text: userPrompt });
	}

	if (images && images.length > 0) {
		for (let i = 0; i < images.length; i++) {
			const img = images[i]!;
			if (images.length > 1 || img.notes.length > 0) {
				const headerParts: string[] = [];
				if (images.length > 1) {
					headerParts.push(`[Image ${i + 1}: ${img.label}]`);
				}
				if (img.notes.length > 0) {
					headerParts.push(...img.notes);
				}
				content.push({ type: "text", text: headerParts.join(" ") });
			}
			content.push(img.content);
		}
	}

	return content;
}

export async function callModelOnce(params: {
	ctx: ExtensionContext;
	model: Model<Api>;
	systemPrompt?: string;
	userPrompt: string;
	images?: readonly PreparedImage[];
	effort?: EffortLevel;
	settings?: Settings;
	signal?: AbortSignal;
	onProgress?: (progress: AskProgress) => void;
}): Promise<AskRunResult> {
	const { ctx, model, systemPrompt, userPrompt, images, effort, settings, signal, onProgress } =
		params;
	const startedAt = Date.now();
	const modelRef = getModelRef(model);
	const { reasoning, effectiveEffort } = resolveEffectiveEffort(effort, model, settings);

	const trimmedSystem = systemPrompt?.trim();
	const context: Context = {
		...(trimmedSystem ? { systemPrompt: trimmedSystem } : {}),
		messages: [
			{
				role: "user",
				content: buildUserMessageContent(userPrompt, images),
				timestamp: Date.now(),
			},
		],
	};

	const stream = ctx.modelRegistry.streamSimple(model, context, {
		reasoning,
		signal,
		cacheRetention: "none",
		sessionId: uuidv7(),
	});

	let phase: AskProgress["phase"] = "connecting";
	let thinkingChars = 0;
	let streamedText = "";
	let lastEmitAt = 0;

	const emitProgress = (force = false) => {
		if (!onProgress) return;
		const now = Date.now();
		if (!force && now - lastEmitAt < 80) return;
		lastEmitAt = now;
		onProgress({
			phase,
			thinkingChars,
			text: streamedText,
			elapsedMs: now - startedAt,
		});
	};

	emitProgress(true);

	for await (const event of stream) {
		switch (event.type) {
			case "thinking_start":
				phase = "thinking";
				emitProgress(true);
				break;
			case "thinking_delta":
				phase = "thinking";
				thinkingChars += event.delta.length;
				emitProgress(false);
				break;
			case "text_start":
				phase = "responding";
				emitProgress(true);
				break;
			case "text_delta":
				phase = "responding";
				streamedText += event.delta;
				emitProgress(false);
				break;
			default:
				break;
		}
	}

	const message = await stream.result();
	const durationMs = Date.now() - startedAt;

	// Only extract final text content (exclude thinking blocks)
	const finalText = message.content
		.filter((block): block is { type: "text"; text: string } => block.type === "text")
		.map((block) => block.text)
		.join("\n")
		.trim();

	if (thinkingChars === 0) {
		for (const block of message.content) {
			if (block.type === "thinking") {
				thinkingChars += block.thinking.length;
			}
		}
	}

	return {
		provider: model.provider,
		modelId: model.id,
		modelRef,
		requestedEffort: effort,
		effectiveEffort,
		text: finalText,
		stopReason: message.stopReason,
		errorMessage: message.errorMessage,
		usage: message.usage,
		durationMs,
		thinkingChars,
		aborted: message.stopReason === "aborted" || Boolean(signal?.aborted),
	};
}

export function formatUsageBrief(usage: Usage | undefined, durationMs?: number): string {
	const parts: string[] = [];
	if (usage) {
		const inTok = formatTokens(usage.input);
		const outTok = formatTokens(usage.output);
		parts.push(`${inTok}→${outTok} tok`);
		if (usage.cost?.total > 0) {
			parts.push(`$${usage.cost.total.toFixed(4)}`);
		}
	}
	if (durationMs !== undefined) {
		parts.push(`${(durationMs / 1000).toFixed(1)}s`);
	}
	return parts.join(" · ");
}

function formatTokens(count: number): string {
	if (count >= 1000) {
		return `${(count / 1000).toFixed(1)}k`;
	}
	return String(count);
}
