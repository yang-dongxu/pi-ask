import type { Api, Model } from "@earendil-works/pi-ai";
import {
	DynamicBorder,
	type ExtensionCommandContext,
	type KeybindingHints,
	type Settings,
	type Theme,
	getMarkdownTheme,
} from "@earendil-works/pi-coding-agent";
import {
	Box,
	type Component,
	Container,
	Markdown,
	Text,
	matchesKey,
	truncateToWidth,
} from "@earendil-works/pi-tui";
import {
	type ImageAttachmentSummary,
	type PreparedImage,
	formatImageCountBadge,
	formatImageSummariesLine,
} from "./images.ts";
import {
	type AskCardDetails,
	type AskProgress,
	type AskRunResult,
	type EffortLevel,
	callModelOnce,
	formatUsageBrief,
	getModelRef,
} from "./runner.ts";

export interface ToolPartialDetails {
	status: "running";
	modelRef: string;
	effectiveEffort: string;
	imageCount?: number;
	phase: AskProgress["phase"];
	thinkingChars: number;
	textChars: number;
	preview: string;
	elapsedMs: number;
}

export interface ToolDoneDetails {
	status: "done" | "error" | "aborted";
	modelRef: string;
	effectiveEffort: string;
	systemPrompt?: string;
	userPrompt: string;
	images?: ImageAttachmentSummary[];
	responseText: string;
	errorMessage?: string;
	usage?: AskRunResult["usage"];
	durationMs: number;
	thinkingChars: number;
	truncated?: boolean;
	fullOutputPath?: string;
}

export type AskToolDetails = ToolPartialDetails | ToolDoneDetails;

function singleLineSnippet(text: string, maxLen = 72): string {
	const clean = text.replace(/\s+/g, " ").trim();
	if (clean.length <= maxLen) return clean;
	return `${clean.slice(0, maxLen - 1)}…`;
}

export function renderAskCard(
	data: AskCardDetails,
	options: { expanded: boolean; outputPad: number; keyHint: KeybindingHints["keyHint"] },
	theme: Theme,
): Component {
	const box = new Box(options.outputPad, 1, (text) => theme.bg("customMessageBg", text));
	const mdTheme = getMarkdownTheme();

	const badge = data.inContext
		? theme.fg("accent", theme.bold("[ask]"))
		: theme.fg("warning", theme.bold("[ask · no-context]"));

	const metaParts = [theme.bold(data.modelRef), `effort: ${data.effectiveEffort}`];
	if (data.images && data.images.length > 0) {
		metaParts.push(formatImageCountBadge(data.images.length));
	}
	const usageText = formatUsageBrief(data.usage, data.durationMs);
	if (usageText) metaParts.push(usageText);

	box.addChild(new Text(`${badge} ${theme.fg("muted", metaParts.join(" · "))}`, 0, 0));

	if (options.expanded) {
		if (data.systemPrompt?.trim()) {
			box.addChild(new Text(theme.fg("dim", `System: ${data.systemPrompt.trim()}`), 0, 0));
		}
		if (data.images && data.images.length > 0) {
			box.addChild(
				new Text(theme.fg("dim", `Images: ${formatImageSummariesLine(data.images)}`), 0, 0),
			);
		}
		box.addChild(new Text(theme.fg("dim", `Prompt: ${data.userPrompt}`), 0, 0));
		if (data.thinkingChars > 0) {
			box.addChild(
				new Text(theme.fg("dim", `Thinking: ${data.thinkingChars} chars (omitted)`), 0, 0),
			);
		}
		box.addChild(new Text("", 0, 0));
	} else {
		const hint = options.keyHint("app.tools.expand", "to expand prompt");
		const promptPreview = singleLineSnippet(data.userPrompt, 80);
		box.addChild(
			new Text(
				`${theme.fg("dim", `Q: ${promptPreview}`)}${hint ? `  ${theme.fg("dim", `(${hint})`)}` : ""}`,
				0,
				0,
			),
		);
	}

	if (data.errorMessage) {
		box.addChild(new Text(theme.fg("error", `Error: ${data.errorMessage}`), 0, 0));
	} else if (data.responseText) {
		box.addChild(new Markdown(data.responseText, 0, 0, mdTheme));
	} else {
		box.addChild(new Text(theme.fg("dim", "(empty response)"), 0, 0));
	}

	return box;
}

export function renderAskToolCall(
	args: {
		model?: string;
		effort?: string;
		system_prompt?: string;
		user_prompt?: string;
		images?: string[];
		include_session_images?: string;
	},
	theme: Theme,
	lastComponent?: Component,
): Component {
	const text = lastComponent instanceof Text ? lastComponent : new Text("", 0, 0);
	let line = theme.fg("toolTitle", theme.bold("ask_other_model "));
	if (args.model) {
		line += theme.fg("accent", args.model);
	}
	if (args.effort) {
		line += theme.fg("muted", ` (${args.effort})`);
	}
	const imgBadges: string[] = [];
	if (args.images && args.images.length > 0) {
		imgBadges.push(formatImageCountBadge(args.images.length));
	}
	if (args.include_session_images) {
		imgBadges.push(`session:${args.include_session_images}`);
	}
	if (imgBadges.length > 0) {
		line += theme.fg("muted", ` [${imgBadges.join(" + ")}]`);
	}
	if (args.user_prompt) {
		line += ` ${theme.fg("dim", `"${singleLineSnippet(args.user_prompt, 64)}"`)}`;
	}
	text.setText(line);
	return text;
}

export function renderAskToolResult(
	details: AskToolDetails | undefined,
	fallbackText: string,
	options: { expanded: boolean; isPartial: boolean; keyHint: KeybindingHints["keyHint"] },
	theme: Theme,
): Component {
	if (!details) {
		return new Text(fallbackText || theme.fg("dim", "(no output)"), 0, 0);
	}

	if (options.isPartial || details.status === "running") {
		const running = details as ToolPartialDetails;
		const elapsed = `${(running.elapsedMs / 1000).toFixed(1)}s`;
		const imgPart =
			running.imageCount && running.imageCount > 0
				? ` · ${formatImageCountBadge(running.imageCount)}`
				: "";
		let statusLine = `${theme.fg("warning", "⋯")} ${theme.fg("muted", `${running.modelRef} (${running.effectiveEffort})${imgPart}`)}`;
		if (running.phase === "thinking") {
			statusLine += theme.fg("dim", ` · thinking (${running.thinkingChars} chars) · ${elapsed}`);
		} else if (running.phase === "responding") {
			statusLine += theme.fg("dim", ` · streaming (${running.textChars} chars) · ${elapsed}`);
		} else {
			statusLine += theme.fg("dim", ` · connecting · ${elapsed}`);
		}
		if (running.preview) {
			const tailLines = running.preview.split("\n").slice(-4).join("\n");
			return new Text(`${statusLine}\n${theme.fg("dim", tailLines)}`, 0, 0);
		}
		return new Text(statusLine, 0, 0);
	}

	if (details.status === "aborted") {
		return new Text(theme.fg("warning", `✕ Cancelled (${details.modelRef})`), 0, 0);
	}

	if (details.status === "error") {
		return new Text(
			theme.fg("error", `✕ ${details.modelRef}: ${details.errorMessage ?? fallbackText}`),
			0,
			0,
		);
	}

	const usageStr = formatUsageBrief(details.usage, details.durationMs);
	const headerMeta: string[] = [`(${details.effectiveEffort})`];
	if (details.images && details.images.length > 0) {
		headerMeta.push(formatImageCountBadge(details.images.length));
	}
	if (usageStr) headerMeta.push(usageStr);
	const header = `${theme.fg("success", "✓")} ${theme.fg("accent", details.modelRef)} ${theme.fg(
		"muted",
		headerMeta.join(" · "),
	)}`;

	const container = new Container();
	container.addChild(new Text(header, 0, 0));

	if (options.expanded) {
		if (details.systemPrompt?.trim()) {
			container.addChild(new Text(theme.fg("dim", `System: ${details.systemPrompt.trim()}`), 0, 0));
		}
		if (details.images && details.images.length > 0) {
			container.addChild(
				new Text(theme.fg("dim", `Images: ${formatImageSummariesLine(details.images)}`), 0, 0),
			);
		}
		container.addChild(new Text(theme.fg("dim", `Prompt: ${details.userPrompt}`), 0, 0));
		if (details.thinkingChars > 0) {
			container.addChild(
				new Text(theme.fg("dim", `Thinking: ${details.thinkingChars} chars (omitted)`), 0, 0),
			);
		}
		container.addChild(new Text("", 0, 0));
		container.addChild(new Markdown(details.responseText || "(empty response)", 0, 0, getMarkdownTheme()));
		if (details.truncated && details.fullOutputPath) {
			container.addChild(
				new Text(theme.fg("warning", `Output truncated. Full output: ${details.fullOutputPath}`), 0, 0),
			);
		}
		return container;
	}

	const lines = (details.responseText || "(empty response)").split("\n");
	const previewLines = lines.slice(0, 6);
	const previewText = previewLines.join("\n");
	container.addChild(new Text(theme.fg("muted", previewText), 0, 0));

	const hiddenCount = lines.length - previewLines.length;
	const hint = options.keyHint("app.tools.expand", "to expand");
	const footerParts: string[] = [];
	if (hiddenCount > 0) footerParts.push(`+${hiddenCount} more lines`);
	if (hint) footerParts.push(hint);
	if (footerParts.length > 0) {
		container.addChild(new Text(theme.fg("dim", `(${footerParts.join(" · ")})`), 0, 0));
	}

	return container;
}

export async function runAskWithLiveUi(params: {
	ctx: ExtensionCommandContext;
	model: Model<Api>;
	systemPrompt?: string;
	userPrompt: string;
	images?: readonly PreparedImage[];
	effort?: EffortLevel;
	settings: Settings;
}): Promise<AskRunResult | null> {
	const { ctx, model, systemPrompt, userPrompt, images, effort, settings } = params;

	if (ctx.mode !== "tui") {
		return callModelOnce({
			ctx,
			model,
			systemPrompt,
			userPrompt,
			images,
			effort,
			settings,
		});
	}

	const modelRef = getModelRef(model);
	const imageBadge =
		images && images.length > 0 ? ` · ${formatImageCountBadge(images.length)}` : "";

	return ctx.ui.custom<AskRunResult | null>((tui, theme, keybindings, done) => {
		const controller = new AbortController();
		const border = new DynamicBorder((s: string) => theme.fg("accent", s));
		let finished = false;
		let progress: AskProgress = {
			phase: "connecting",
			thinkingChars: 0,
			text: "",
			elapsedMs: 0,
		};

		const finish = (value: AskRunResult | null) => {
			if (finished) return;
			finished = true;
			done(value);
		};

		callModelOnce({
			ctx,
			model,
			systemPrompt,
			userPrompt,
			images,
			effort,
			settings,
			signal: controller.signal,
			onProgress: (next) => {
				progress = next;
				tui.requestRender();
			},
		})
			.then((result) => {
				if (result.aborted) {
					finish(null);
				} else {
					finish(result);
				}
			})
			.catch((err: unknown) => {
				if (controller.signal.aborted) {
					finish(null);
					return;
				}
				const message = err instanceof Error ? err.message : String(err);
				finish({
					provider: model.provider,
					modelId: model.id,
					modelRef,
					requestedEffort: effort,
					effectiveEffort: effort ?? "default",
					text: "",
					stopReason: "error",
					errorMessage: message,
					usage: {
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 0,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					durationMs: progress.elapsedMs,
					thinkingChars: progress.thinkingChars,
					aborted: false,
				});
			});

		return {
			render(width: number): string[] {
				const lines: string[] = [];
				lines.push(...border.render(width));

				const elapsed = `${(progress.elapsedMs / 1000).toFixed(1)}s`;
				const effortLabel = effort ? ` (${effort})` : "";
				let status = "connecting…";
				if (progress.phase === "thinking") {
					status = `thinking (${progress.thinkingChars} chars)…`;
				} else if (progress.phase === "responding") {
					status = `streaming (${progress.text.length} chars)…`;
				}

				lines.push(
					truncateToWidth(
						` ${theme.fg("accent", theme.bold("/ask"))} ${theme.bold(modelRef)}${theme.fg("muted", `${effortLabel}${imageBadge}`)} ${theme.fg("dim", `· ${status} · ${elapsed}`)}`,
						width,
					),
				);

				if (progress.text) {
					lines.push("");
					const previewLines = progress.text.split("\n").slice(-8);
					for (const rawLine of previewLines) {
						lines.push(truncateToWidth(` ${rawLine}`, width));
					}
				}

				lines.push("");
				lines.push(truncateToWidth(` ${theme.fg("dim", "Press Esc to cancel")}`, width));
				lines.push(...border.render(width));
				return lines;
			},
			handleInput(data: string): void {
				if (
					keybindings.matches(data, "tui.select.cancel") ||
					matchesKey(data, "escape") ||
					matchesKey(data, "ctrl+c")
				) {
					controller.abort();
					finish(null);
				}
			},
			invalidate(): void {
				border.invalidate();
			},
		};
	});
}
