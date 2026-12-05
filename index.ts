import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StringEnum, uuidv7 } from "@earendil-works/pi-ai";
import {
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	type ExtensionAPI,
	type ExtensionContext,
	formatSize,
	truncateHead,
} from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import {
	SESSION_IMAGE_MODES,
	extractInlinePromptImages,
	formatImageCountBadge,
	formatImageSummariesLine,
	prepareImagesForModel,
	toImageSummary,
} from "./images.ts";
import {
	ASK_USAGE,
	type CachedModelChoice,
	getAskArgumentCompletions,
	parseAskArgs,
} from "./parse.ts";
import {
	type AskToolDetails,
	renderAskCard,
	renderAskToolCall,
	renderAskToolResult,
	runAskWithLiveUi,
} from "./render.ts";
import {
	type AskCardDetails,
	EFFORT_LEVELS,
	type EffortLevel,
	callModelOnce,
	formatAvailableModelsSection,
	getModelRef,
	getPrioritizedModels,
	isEffortLevel,
	resolveEffectiveEffort,
	resolveModel,
} from "./runner.ts";

const MESSAGE_CUSTOM_TYPE = "ask-other-model";
const EPHEMERAL_ENTRY_TYPE = "ask-other-model-ephemeral";
const PROMPT_SECTION_KEY = "ask_other_model_models";

export const askOtherModelSchema = Type.Object({
	model: Type.String({
		description:
			'Target model configured in Pi, e.g. "provider/model-id" or a unique model id. An optional ":effort" suffix is also accepted if effort is omitted.',
	}),
	user_prompt: Type.String({
		description: "User prompt for the single-turn LLM call. Include all needed context.",
	}),
	system_prompt: Type.Optional(
		Type.String({
			description: "Optional system prompt for the target model.",
		}),
	),
	effort: Type.Optional(
		StringEnum(EFFORT_LEVELS, {
			description:
				"Optional reasoning effort level (off, minimal, low, medium, high, xhigh, max). Ignored if the model does not support reasoning.",
		}),
	),
	images: Type.Optional(
		Type.Array(Type.String(), {
			description:
				"Optional list of local image file paths (relative to cwd, absolute, or ~/...) or data:image/...;base64,... URIs to attach (supports jpeg, png, gif, webp, bmp).",
		}),
	),
	include_session_images: Type.Optional(
		StringEnum(SESSION_IMAGE_MODES, {
			description:
				'Optional: attach images already present in the current session context (such as user-pasted screenshots or images previously returned by tools). "latest" attaches all images from the most recent image-containing message; "all" attaches all images in the active session context.',
		}),
	),
});

export type AskOtherModelInput = Static<typeof askOtherModelSchema>;

function writeFullOutputTempFile(text: string): string {
	const filePath = join(tmpdir(), `pi-ask-other-model-${uuidv7()}.txt`);
	writeFileSync(filePath, text, "utf8");
	return filePath;
}

function formatContextMessageContent(details: AskCardDetails): string {
	const header = `[Output from /ask -> ${details.modelRef} (effort: ${details.effectiveEffort})]`;
	const lines: string[] = [header];
	if (details.systemPrompt?.trim()) {
		lines.push(`System prompt: ${details.systemPrompt.trim()}`);
	}
	if (details.images && details.images.length > 0) {
		lines.push(`Images (${details.images.length}): ${formatImageSummariesLine(details.images)}`);
	}
	lines.push(`User prompt: ${details.userPrompt}`);
	lines.push("");
	lines.push("Response:");
	lines.push(details.responseText || "(empty response)");
	return lines.join("\n");
}

export default function askOtherModelExtension(pi: ExtensionAPI) {
	let cachedModels: CachedModelChoice[] = [];
	let cachedCwd: string | undefined;

	const refreshModelCache = (ctx: ExtensionContext) => {
		const settings = pi.getSettings();
		cachedCwd = ctx.cwd;
		cachedModels = getPrioritizedModels(ctx, settings).map((m) => ({
			ref: getModelRef(m),
			provider: m.provider,
			id: m.id,
		}));
	};

	pi.on("session_start", (_event, ctx) => {
		refreshModelCache(ctx);
	});

	pi.on("model_select", (_event, ctx) => {
		refreshModelCache(ctx);
	});

	pi.on("before_agent_start", (event, ctx) => {
		refreshModelCache(ctx);
		const selectedTools = event.systemPromptOptions?.selectedTools;
		if (!selectedTools?.includes("ask_other_model")) {
			return;
		}
		const section = formatAvailableModelsSection(ctx, pi.getSettings());
		if (section) {
			event.systemPromptOptions.sections[PROMPT_SECTION_KEY] = section;
		}
	});

	pi.registerMessageRenderer<AskCardDetails>(MESSAGE_CUSTOM_TYPE, (message, options, theme) => {
		const details = message.details;
		if (!details) return undefined;
		return renderAskCard(
			details,
			{ expanded: options.expanded, outputPad: options.outputPad, keyHint: options.keyHint },
			theme,
		);
	});

	pi.registerEntryRenderer<AskCardDetails>(EPHEMERAL_ENTRY_TYPE, (entry, options, theme) => {
		const details = entry.data;
		if (!details) return undefined;
		return renderAskCard(
			details,
			{ expanded: options.expanded, outputPad: 1, keyHint: options.keyHint },
			theme,
		);
	});

	pi.registerTool({
		name: "ask_other_model",
		label: "Ask Other Model",
		description:
			"Make a single-turn LLM call to another model configured in Pi (no conversation history, no tool access). Supports text and image inputs via 'images' (local file paths or data URIs) and 'include_session_images' (images already in the current session). Returns only the model's final text response (truncated to 50KB / 2000 lines if longer).",
		promptSnippet:
			"Make a single-turn LLM call to another configured model with custom system_prompt, user_prompt, optional images / session images, model, and effort",
		promptGuidelines: [
			"Use ask_other_model when you want a single-turn response from another configured model (for a second opinion, review, vision analysis, or specialized capability).",
			"When calling ask_other_model, put all required background in system_prompt and user_prompt because the target model cannot see this conversation or invoke tools.",
			'To ask another model about images, pass local image paths or data URIs in "images", or set "include_session_images" to "latest" (most recent image-bearing message) or "all" to forward images already in the current session.',
		],
		annotations: {
			readOnlyHint: true,
			destructiveHint: false,
			idempotentHint: false,
			openWorldHint: true,
		},
		parameters: askOtherModelSchema,

		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const settings = pi.getSettings();
			const resolved = resolveModel(params.model, ctx, settings);

			if (!resolved.ok) {
				const details: AskToolDetails = {
					status: "error",
					modelRef: params.model,
					effectiveEffort: params.effort ?? "default",
					systemPrompt: params.system_prompt,
					userPrompt: params.user_prompt,
					responseText: "",
					errorMessage: resolved.error,
					durationMs: 0,
					thinkingChars: 0,
				};
				return {
					content: [{ type: "text", text: resolved.error }],
					details,
					isError: true,
				};
			}

			const targetModel = resolved.model;
			const targetRef = getModelRef(targetModel);
			const requestedEffort = params.effort ?? resolved.inlineEffort;
			const { effectiveEffort } = resolveEffectiveEffort(requestedEffort, targetModel, settings);

			if (signal?.aborted) {
				const details: AskToolDetails = {
					status: "aborted",
					modelRef: targetRef,
					effectiveEffort,
					systemPrompt: params.system_prompt,
					userPrompt: params.user_prompt,
					responseText: "",
					durationMs: 0,
					thinkingChars: 0,
				};
				return {
					content: [{ type: "text", text: "Cancelled." }],
					details,
					isError: true,
				};
			}

			const preparedImages = await prepareImagesForModel({
				ctx,
				model: targetModel,
				settings,
				imageInputs: params.images,
				sessionImageMode: params.include_session_images,
				signal,
			});

			if (!preparedImages.ok) {
				if (signal?.aborted) {
					const details: AskToolDetails = {
						status: "aborted",
						modelRef: targetRef,
						effectiveEffort,
						systemPrompt: params.system_prompt,
						userPrompt: params.user_prompt,
						responseText: "",
						durationMs: 0,
						thinkingChars: 0,
					};
					return {
						content: [{ type: "text", text: "Cancelled." }],
						details,
						isError: true,
					};
				}
				const details: AskToolDetails = {
					status: "error",
					modelRef: targetRef,
					effectiveEffort,
					systemPrompt: params.system_prompt,
					userPrompt: params.user_prompt,
					responseText: "",
					errorMessage: preparedImages.error,
					durationMs: 0,
					thinkingChars: 0,
				};
				return {
					content: [{ type: "text", text: preparedImages.error }],
					details,
					isError: true,
				};
			}

			if (!params.user_prompt.trim() && preparedImages.images.length === 0) {
				const errMsg = "user_prompt is required when no images are attached.";
				const details: AskToolDetails = {
					status: "error",
					modelRef: targetRef,
					effectiveEffort,
					systemPrompt: params.system_prompt,
					userPrompt: params.user_prompt,
					responseText: "",
					errorMessage: errMsg,
					durationMs: 0,
					thinkingChars: 0,
				};
				return {
					content: [{ type: "text", text: errMsg }],
					details,
					isError: true,
				};
			}

			const imageSummaries =
				preparedImages.images.length > 0 ? preparedImages.images.map(toImageSummary) : undefined;

			try {
				const result = await callModelOnce({
					ctx,
					model: targetModel,
					systemPrompt: params.system_prompt,
					userPrompt: params.user_prompt,
					images: preparedImages.images,
					effort: requestedEffort,
					settings,
					signal,
					onProgress: (progress) => {
						onUpdate?.({
							content: [
								{
									type: "text",
									text: progress.text || `${progress.phase}...`,
								},
							],
							details: {
								status: "running",
								modelRef: targetRef,
								effectiveEffort,
								imageCount: preparedImages.images.length,
								phase: progress.phase,
								thinkingChars: progress.thinkingChars,
								textChars: progress.text.length,
								preview: progress.text,
								elapsedMs: progress.elapsedMs,
							} satisfies AskToolDetails,
						});
					},
				});

				if (result.aborted) {
					const details: AskToolDetails = {
						status: "aborted",
						modelRef: result.modelRef,
						effectiveEffort: result.effectiveEffort,
						systemPrompt: params.system_prompt,
						userPrompt: params.user_prompt,
						images: imageSummaries,
						responseText: result.text,
						usage: result.usage,
						durationMs: result.durationMs,
						thinkingChars: result.thinkingChars,
					};
					return {
						content: [{ type: "text", text: "Request was cancelled." }],
						details,
						usage: result.usage,
						isError: true,
					};
				}

				if (result.stopReason === "error") {
					const errMsg = result.errorMessage || "Model returned an error response.";
					const details: AskToolDetails = {
						status: "error",
						modelRef: result.modelRef,
						effectiveEffort: result.effectiveEffort,
						systemPrompt: params.system_prompt,
						userPrompt: params.user_prompt,
						images: imageSummaries,
						responseText: result.text,
						errorMessage: errMsg,
						usage: result.usage,
						durationMs: result.durationMs,
						thinkingChars: result.thinkingChars,
					};
					return {
						content: [{ type: "text", text: `Error calling ${result.modelRef}: ${errMsg}` }],
						details,
						usage: result.usage,
						isError: true,
					};
				}

				const rawText = result.text || "(empty response)";
				const truncation = truncateHead(rawText, {
					maxLines: DEFAULT_MAX_LINES,
					maxBytes: DEFAULT_MAX_BYTES,
				});

				let finalContent = truncation.content;
				let fullOutputPath: string | undefined;
				if (truncation.truncated) {
					fullOutputPath = writeFullOutputTempFile(rawText);
					finalContent += `\n\n[Output truncated: ${truncation.outputLines} of ${truncation.totalLines} lines (${formatSize(truncation.outputBytes)} of ${formatSize(truncation.totalBytes)}). Full output saved to: ${fullOutputPath}]`;
				}

				const details: AskToolDetails = {
					status: "done",
					modelRef: result.modelRef,
					effectiveEffort: result.effectiveEffort,
					systemPrompt: params.system_prompt,
					userPrompt: params.user_prompt,
					images: imageSummaries,
					responseText: rawText,
					usage: result.usage,
					durationMs: result.durationMs,
					thinkingChars: result.thinkingChars,
					truncated: truncation.truncated,
					fullOutputPath,
				};

				return {
					content: [{ type: "text", text: finalContent }],
					details,
					usage: result.usage,
				};
			} catch (err: unknown) {
				const errMsg = err instanceof Error ? err.message : String(err);
				const details: AskToolDetails = {
					status: "error",
					modelRef: targetRef,
					effectiveEffort,
					systemPrompt: params.system_prompt,
					userPrompt: params.user_prompt,
					images: imageSummaries,
					responseText: "",
					errorMessage: errMsg,
					durationMs: 0,
					thinkingChars: 0,
				};
				return {
					content: [{ type: "text", text: `Error calling ${targetRef}: ${errMsg}` }],
					details,
					isError: true,
				};
			}
		},

		renderCall(args, theme, context) {
			return renderAskToolCall(args, theme, context.lastComponent);
		},

		renderResult(result, { expanded, isPartial }, theme, context) {
			const fallbackText = result.content
				.filter((c): c is { type: "text"; text: string } => c.type === "text")
				.map((c) => c.text)
				.join("\n");
			return renderAskToolResult(
				result.details as AskToolDetails | undefined,
				fallbackText,
				{ expanded, isPartial, keyHint: context.keyHint },
				theme,
			);
		},
	});

	pi.registerCommand("ask", {
		description:
			"Single-turn call to another configured model (supports images via -i/-I/@path/Ctrl+V; use -n/--no-context to keep out of context)",
		getArgumentCompletions: (prefix) => getAskArgumentCompletions(prefix, cachedModels, cachedCwd),
		handler: async (args, ctx) => {
			refreshModelCache(ctx);
			const settings = pi.getSettings();
			const parsed = parseAskArgs(args);

			if (!parsed.ok) {
				if (ctx.hasUI) ctx.ui.notify(parsed.error, "error");
				return;
			}

			if (parsed.help) {
				if (ctx.hasUI) ctx.ui.notify(ASK_USAGE, "info");
				return;
			}

			let modelQuery = parsed.model;
			let effort: EffortLevel | undefined = parsed.effort;
			const systemPrompt = parsed.systemPrompt;
			let userPrompt = parsed.userPrompt;
			const noContext = parsed.noContext;
			const imageInputs = [...parsed.images];
			const sessionImages = parsed.sessionImages;

			if (!parsed.hasDoubleDash && userPrompt) {
				const extracted = await extractInlinePromptImages(userPrompt, ctx.cwd);
				userPrompt = extracted.cleanedPrompt;
				imageInputs.push(...extracted.inlinePaths);
			}

			// Interactive picker when model is omitted
			if (!modelQuery) {
				if (!ctx.hasUI) {
					return;
				}
				const allAvailable = getPrioritizedModels(ctx, settings);
				if (allAvailable.length === 0) {
					ctx.ui.notify("No available models with configured authentication.", "error");
					return;
				}

				const requiresVision = imageInputs.length > 0 || sessionImages !== undefined;
				const available = requiresVision
					? allAvailable.filter((m) => m.input.includes("image"))
					: allAvailable;
				if (available.length === 0) {
					ctx.ui.notify("No available vision-capable models with configured authentication.", "error");
					return;
				}

				const choice = await ctx.ui.select(
					requiresVision ? "Select vision model for /ask:" : "Select model for /ask:",
					available.map((m) => getModelRef(m)),
				);
				if (!choice) return;
				modelQuery = choice;

				if (!effort) {
					const pickedModel = resolveModel(modelQuery, ctx, settings);
					if (pickedModel.ok && pickedModel.model.reasoning) {
						const defaultEffort = settings.modelThinkingLevels?.[getModelRef(pickedModel.model)];
						const effortOptions = [
							`default${defaultEffort ? ` (${defaultEffort})` : ""}`,
							...EFFORT_LEVELS,
						];
						const pickedEffort = await ctx.ui.select("Select effort level:", effortOptions);
						if (!pickedEffort) return;
						if (isEffortLevel(pickedEffort)) {
							effort = pickedEffort;
						}
					}
				}
			}

			const resolved = resolveModel(modelQuery, ctx, settings);
			if (!resolved.ok) {
				if (ctx.hasUI) ctx.ui.notify(resolved.error, "error");
				return;
			}

			const targetModel = resolved.model;
			const targetRef = getModelRef(targetModel);
			const effectiveRequestedEffort = effort ?? resolved.inlineEffort;

			// Prompt editor when userPrompt is omitted
			if (!userPrompt) {
				if (!ctx.hasUI) {
					if (imageInputs.length === 0 && !sessionImages) {
						return;
					}
				} else {
					const attachBadges: string[] = [];
					if (imageInputs.length > 0) attachBadges.push(formatImageCountBadge(imageInputs.length));
					if (sessionImages) attachBadges.push(`session:${sessionImages}`);
					const attachSuffix = attachBadges.length > 0 ? ` [${attachBadges.join(" + ")}]` : "";
					const edited = await ctx.ui.editor(
						`Prompt for ${targetRef}${effectiveRequestedEffort ? ` (${effectiveRequestedEffort})` : ""}${attachSuffix}:`,
						"",
					);
					if (edited === undefined) {
						ctx.ui.notify("Cancelled", "info");
						return;
					}
					const trimmedEdited = edited.trim();
					if (!trimmedEdited && imageInputs.length === 0 && !sessionImages) {
						ctx.ui.notify("Cancelled", "info");
						return;
					}
					userPrompt = trimmedEdited;
					if (!parsed.hasDoubleDash && userPrompt) {
						const extracted = await extractInlinePromptImages(userPrompt, ctx.cwd);
						userPrompt = extracted.cleanedPrompt;
						imageInputs.push(...extracted.inlinePaths);
					}
				}
			}

			const preparedImages = await prepareImagesForModel({
				ctx,
				model: targetModel,
				settings,
				imageInputs,
				sessionImageMode: sessionImages,
			});

			if (!preparedImages.ok) {
				if (ctx.hasUI) ctx.ui.notify(preparedImages.error, "error");
				return;
			}

			if (!userPrompt.trim() && preparedImages.images.length === 0) {
				if (ctx.hasUI) ctx.ui.notify("Cancelled", "info");
				return;
			}

			const result = await runAskWithLiveUi({
				ctx,
				model: targetModel,
				systemPrompt,
				userPrompt,
				images: preparedImages.images,
				effort: effectiveRequestedEffort,
				settings,
			});

			if (result === null) {
				if (ctx.hasUI) ctx.ui.notify("Cancelled", "info");
				return;
			}

			if (result.stopReason === "error") {
				const errText = result.errorMessage || "Unknown error";
				if (ctx.hasUI) ctx.ui.notify(`/ask ${targetRef} failed: ${errText}`, "error");
				return;
			}

			const cardDetails: AskCardDetails = {
				provider: result.provider,
				modelId: result.modelId,
				modelRef: result.modelRef,
				effectiveEffort: result.effectiveEffort,
				systemPrompt,
				userPrompt,
				images:
					preparedImages.images.length > 0 ? preparedImages.images.map(toImageSummary) : undefined,
				responseText: result.text,
				stopReason: result.stopReason,
				errorMessage: result.errorMessage,
				usage: result.usage,
				durationMs: result.durationMs,
				thinkingChars: result.thinkingChars,
				inContext: !noContext,
			};

			if (noContext) {
				pi.appendEntry(EPHEMERAL_ENTRY_TYPE, cardDetails);
				if (ctx.mode !== "tui" && ctx.hasUI) {
					ctx.ui.notify(result.text || "(empty response)", "info");
				}
			} else {
				pi.sendMessage(
					{
						customType: MESSAGE_CUSTOM_TYPE,
						content: formatContextMessageContent(cardDetails),
						display: true,
						details: cardDetails,
					},
					{ triggerTurn: false },
				);
			}
		},
	});
}
