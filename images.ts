import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { access, readFile, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, isAbsolute, relative, resolve, sep } from "node:path";
import type { Api, ImageContent, Model } from "@earendil-works/pi-ai";
import {
	type ExtensionContext,
	type Settings,
	convertToPng,
	detectSupportedImageMimeTypeFromFile,
	formatDimensionNote,
	formatSize,
	resizeImage,
} from "@earendil-works/pi-coding-agent";

export const SESSION_IMAGE_MODES = ["latest", "all"] as const;
export type SessionImageMode = (typeof SESSION_IMAGE_MODES)[number];

export function isSessionImageMode(value: string): value is SessionImageMode {
	return (SESSION_IMAGE_MODES as readonly string[]).includes(value);
}

export type ImageSourceKind = "file" | "data-uri" | "session";

export interface PreparedImage {
	label: string;
	source: ImageSourceKind;
	filePath?: string;
	content: ImageContent;
	width?: number;
	height?: number;
	originalWidth?: number;
	originalHeight?: number;
	wasResized?: boolean;
	notes: string[];
	byteSize: number;
}

export interface ImageAttachmentSummary {
	label: string;
	source: ImageSourceKind;
	mimeType: string;
	width?: number;
	height?: number;
	originalWidth?: number;
	originalHeight?: number;
	wasResized?: boolean;
	byteSize: number;
}

export type PrepareImagesResult =
	| { ok: true; images: PreparedImage[] }
	| { ok: false; error: string };

interface RawImageCandidate {
	label: string;
	source: ImageSourceKind;
	filePath?: string;
	bytes: Uint8Array;
	mimeType: string;
}

const SUPPORTED_INLINE_MIMES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const DEFAULT_MAX_BASE64_BYTES = 4.5 * 1024 * 1024;
const NARROW_NO_BREAK_SPACE = "\u202F";

function baseMimeType(mimeType: string): string {
	return mimeType.split(";")[0]?.trim().toLowerCase() ?? mimeType.toLowerCase();
}

function normalizeInlineMimeType(mimeType: string): string | null {
	const base = baseMimeType(mimeType);
	if (base === "image/jpg") return "image/jpeg";
	if (SUPPORTED_INLINE_MIMES.has(base)) return base;
	return null;
}

export function detectImageMimeFromBuffer(bytes: Uint8Array): string | null {
	if (bytes.length < 4) return null;
	// JPEG
	if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff && bytes[3] !== 0xf7) {
		return "image/jpeg";
	}
	// PNG
	if (
		bytes.length >= 16 &&
		bytes[0] === 0x89 &&
		bytes[1] === 0x50 &&
		bytes[2] === 0x4e &&
		bytes[3] === 0x47 &&
		bytes[4] === 0x0d &&
		bytes[5] === 0x0a &&
		bytes[6] === 0x1a &&
		bytes[7] === 0x0a
	) {
		return "image/png";
	}
	// GIF
	if (
		bytes.length >= 6 &&
		bytes[0] === 0x47 &&
		bytes[1] === 0x49 &&
		bytes[2] === 0x46 &&
		bytes[3] === 0x38 &&
		(bytes[4] === 0x37 || bytes[4] === 0x39) &&
		bytes[5] === 0x61
	) {
		return "image/gif";
	}
	// WEBP (RIFF....WEBP)
	if (
		bytes.length >= 12 &&
		bytes[0] === 0x52 &&
		bytes[1] === 0x49 &&
		bytes[2] === 0x46 &&
		bytes[3] === 0x46 &&
		bytes[8] === 0x57 &&
		bytes[9] === 0x45 &&
		bytes[10] === 0x42 &&
		bytes[11] === 0x50
	) {
		return "image/webp";
	}
	// BMP
	if (bytes.length >= 26 && bytes[0] === 0x42 && bytes[1] === 0x4d) {
		return "image/bmp";
	}
	return null;
}

export function isDataUri(value: string): boolean {
	return /^data:/i.test(value.trim());
}

function expandHomeAndAtPrefix(rawPath: string): string {
	let p = rawPath.trim();
	if (p.startsWith("@")) {
		p = p.slice(1);
	}
	if (p === "~") {
		return homedir();
	}
	if (p.startsWith("~/") || p.startsWith(`~${sep}`)) {
		return resolve(homedir(), p.slice(2));
	}
	return p;
}

async function pathExists(filePath: string): Promise<boolean> {
	try {
		await access(filePath, constants.F_OK);
		return true;
	} catch {
		return false;
	}
}

export async function resolveImageFilePath(rawPath: string, cwd: string): Promise<string> {
	const expanded = expandHomeAndAtPrefix(rawPath);
	const resolved = isAbsolute(expanded) ? resolve(expanded) : resolve(cwd, expanded);
	if (await pathExists(resolved)) {
		return resolved;
	}

	// macOS screenshot filename variants (matching Pi's read tool path resolution)
	const amPmVariant = resolved.replace(/ (AM|PM)\./gi, `${NARROW_NO_BREAK_SPACE}$1.`);
	if (amPmVariant !== resolved && (await pathExists(amPmVariant))) {
		return amPmVariant;
	}

	const nfdVariant = resolved.normalize("NFD");
	if (nfdVariant !== resolved && (await pathExists(nfdVariant))) {
		return nfdVariant;
	}

	const curlyVariant = resolved.replace(/'/g, "\u2019");
	if (curlyVariant !== resolved && (await pathExists(curlyVariant))) {
		return curlyVariant;
	}

	const nfdCurlyVariant = nfdVariant.replace(/'/g, "\u2019");
	if (nfdCurlyVariant !== resolved && (await pathExists(nfdCurlyVariant))) {
		return nfdCurlyVariant;
	}

	return resolved;
}

function displayLabelForFile(absolutePath: string, cwd: string): string {
	const tmpPrefix = resolve(tmpdir()) + sep;
	if (absolutePath.startsWith(tmpPrefix) && basename(absolutePath).startsWith("pi-clipboard-")) {
		return basename(absolutePath);
	}
	const rel = relative(cwd, absolutePath);
	if (rel && !rel.startsWith("..") && !isAbsolute(rel)) {
		return rel;
	}
	return absolutePath;
}

async function loadImageFromFile(
	rawPath: string,
	cwd: string,
): Promise<{ ok: true; candidate: RawImageCandidate } | { ok: false; error: string }> {
	const trimmed = rawPath.trim();
	if (!trimmed) {
		return { ok: false, error: "Empty image path." };
	}

	const absolutePath = await resolveImageFilePath(trimmed, cwd);

	let fileStat;
	try {
		fileStat = await stat(absolutePath);
	} catch (err: unknown) {
		const code = (err as NodeJS.ErrnoException)?.code;
		if (code === "ENOENT") {
			return { ok: false, error: `Image file not found: ${rawPath}` };
		}
		const msg = err instanceof Error ? err.message : String(err);
		return { ok: false, error: `Cannot access image file "${rawPath}": ${msg}` };
	}

	if (fileStat.isDirectory()) {
		return { ok: false, error: `Image path is a directory, not a file: ${rawPath}` };
	}

	try {
		await access(absolutePath, constants.R_OK);
	} catch {
		return { ok: false, error: `Image file is not readable: ${rawPath}` };
	}

	const mimeType = await detectSupportedImageMimeTypeFromFile(absolutePath);
	if (!mimeType) {
		return {
			ok: false,
			error: `Unsupported or invalid image file: ${rawPath} (supported formats: jpeg, png, gif, webp, bmp).`,
		};
	}

	const bytes = await readFile(absolutePath);
	return {
		ok: true,
		candidate: {
			label: displayLabelForFile(absolutePath, cwd),
			source: "file",
			filePath: absolutePath,
			bytes,
			mimeType,
		},
	};
}

function loadImageFromDataUri(
	uri: string,
	index: number,
): { ok: true; candidate: RawImageCandidate } | { ok: false; error: string } {
	const match = /^data:([^;,]+);base64,(.+)$/is.exec(uri.trim());
	if (!match) {
		return {
			ok: false,
			error: `Invalid data URI at image #${index + 1}. Expected format: data:image/<type>;base64,<data>.`,
		};
	}

	const declaredMime = baseMimeType(match[1]!);
	const rawBase64 = match[2]!.replace(/\s+/g, "");
	if (!rawBase64 || !/^[A-Za-z0-9+/]*={0,2}$/.test(rawBase64)) {
		return { ok: false, error: `Invalid base64 payload in data URI at image #${index + 1}.` };
	}

	const bytes = Buffer.from(rawBase64, "base64");
	if (bytes.byteLength === 0) {
		return { ok: false, error: `Empty image payload in data URI at image #${index + 1}.` };
	}

	const sniffedMime = detectImageMimeFromBuffer(bytes);
	const effectiveMime = sniffedMime ?? (declaredMime === "image/jpg" ? "image/jpeg" : declaredMime);
	if (
		!sniffedMime &&
		!SUPPORTED_INLINE_MIMES.has(effectiveMime) &&
		effectiveMime !== "image/bmp"
	) {
		return {
			ok: false,
			error: `Unsupported image data URI format "${declaredMime}" at image #${index + 1} (supported: jpeg, png, gif, webp, bmp).`,
		};
	}

	return {
		ok: true,
		candidate: {
			label: `inline-image-${index + 1}`,
			source: "data-uri",
			bytes,
			mimeType: effectiveMime,
		},
	};
}

interface MessageLike {
	role?: string;
	customType?: string;
	toolName?: string;
	content?: unknown;
}

function isImageContentBlock(block: unknown): block is ImageContent {
	if (!block || typeof block !== "object") return false;
	const rec = block as Record<string, unknown>;
	return (
		rec.type === "image" &&
		typeof rec.data === "string" &&
		rec.data.length > 0 &&
		typeof rec.mimeType === "string" &&
		rec.mimeType.length > 0
	);
}

export function extractSessionImages(
	ctx: ExtensionContext,
	mode: SessionImageMode,
): RawImageCandidate[] {
	const projection = ctx.sessionManager?.buildSessionProjection?.();
	const messages = (projection?.messages ?? []) as MessageLike[];

	const perMessage: Array<{ sourceDesc: string; blocks: ImageContent[] }> = [];

	for (const msg of messages) {
		if (!msg || !Array.isArray(msg.content)) continue;
		if (msg.role === "custom" && msg.customType === "ask-other-model") continue;

		const blocks = msg.content.filter(isImageContentBlock);
		if (blocks.length === 0) continue;

		let sourceDesc = "session";
		if (msg.role === "user") {
			sourceDesc = "user message";
		} else if (msg.role === "toolResult") {
			sourceDesc = msg.toolName ? `tool:${msg.toolName}` : "tool result";
		} else if (msg.role === "custom") {
			sourceDesc = msg.customType ? `custom:${msg.customType}` : "custom message";
		}
		perMessage.push({ sourceDesc, blocks });
	}

	if (perMessage.length === 0) {
		return [];
	}

	const selected = mode === "latest" ? [perMessage[perMessage.length - 1]!] : perMessage;
	const candidates: RawImageCandidate[] = [];
	let counter = 0;

	for (const entry of selected) {
		for (const block of entry.blocks) {
			counter++;
			const bytes = Buffer.from(block.data, "base64");
			const sniffed = detectImageMimeFromBuffer(bytes);
			const mimeType = sniffed ?? baseMimeType(block.mimeType);
			candidates.push({
				label: `session #${counter} (${entry.sourceDesc})`,
				source: "session",
				bytes,
				mimeType,
			});
		}
	}

	return candidates;
}

function hashBytes(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex");
}

async function normalizeAndResizeCandidate(
	candidate: RawImageCandidate,
	model: Model<Api>,
	settings?: Settings,
): Promise<{ ok: true; image: PreparedImage } | { ok: false; error: string }> {
	const notes: string[] = [];
	let currentBytes: Uint8Array = candidate.bytes;
	let currentMime = normalizeInlineMimeType(candidate.mimeType);

	if (!currentMime) {
		const originalMime = baseMimeType(candidate.mimeType);
		const converted = await convertToPng(Buffer.from(currentBytes).toString("base64"), originalMime);
		if (!converted) {
			return {
				ok: false,
				error: `Could not convert image "${candidate.label}" (${originalMime}) to a supported PNG format.`,
			};
		}
		currentBytes = Buffer.from(converted.data, "base64");
		currentMime = converted.mimeType;
		notes.push(`[Image converted from ${originalMime} to ${currentMime}.]`);
	}

	const autoResize = settings?.images?.autoResize !== false;
	const resizeOptions = model.inputLimits?.images?.resize;
	const maxBase64Bytes = resizeOptions?.maxBytes ?? DEFAULT_MAX_BASE64_BYTES;

	if (autoResize) {
		const resized = await resizeImage(currentBytes, currentMime, resizeOptions);
		if (resized) {
			const dimNote = formatDimensionNote(resized);
			if (dimNote) notes.push(dimNote);
			const finalBytes = Math.floor((resized.data.length * 3) / 4);
			return {
				ok: true,
				image: {
					label: candidate.label,
					source: candidate.source,
					filePath: candidate.filePath,
					content: {
						type: "image",
						data: resized.data,
						mimeType: resized.mimeType,
					},
					width: resized.width,
					height: resized.height,
					originalWidth: resized.originalWidth,
					originalHeight: resized.originalHeight,
					wasResized: resized.wasResized,
					notes,
					byteSize: finalBytes,
				},
			};
		}

		// resizeImage returns null if Photon isn't available or the image cannot fit under maxBytes
		const rawBase64 = Buffer.from(currentBytes).toString("base64");
		if (Buffer.byteLength(rawBase64, "utf8") > maxBase64Bytes) {
			return {
				ok: false,
				error: `Image "${candidate.label}" exceeds the inline image size limit (${formatSize(maxBase64Bytes)}) and could not be resized.`,
			};
		}
		return {
			ok: true,
			image: {
				label: candidate.label,
				source: candidate.source,
				filePath: candidate.filePath,
				content: {
					type: "image",
					data: rawBase64,
					mimeType: currentMime,
				},
				notes,
				byteSize: currentBytes.byteLength,
			},
		};
	}

	const rawBase64 = Buffer.from(currentBytes).toString("base64");
	return {
		ok: true,
		image: {
			label: candidate.label,
			source: candidate.source,
			filePath: candidate.filePath,
			content: {
				type: "image",
				data: rawBase64,
				mimeType: currentMime,
			},
			notes,
			byteSize: currentBytes.byteLength,
		},
	};
}

export async function prepareImagesForModel(params: {
	ctx: ExtensionContext;
	model: Model<Api>;
	settings?: Settings;
	imageInputs?: readonly string[];
	sessionImageMode?: SessionImageMode;
	signal?: AbortSignal;
}): Promise<PrepareImagesResult> {
	const { ctx, model, settings, imageInputs, sessionImageMode, signal } = params;
	const explicitInputs = (imageInputs ?? []).map((s) => s.trim()).filter(Boolean);
	const wantsImages = explicitInputs.length > 0 || sessionImageMode !== undefined;

	if (!wantsImages) {
		return { ok: true, images: [] };
	}

	if (settings?.images?.blockImages) {
		return {
			ok: false,
			error: "Sending images is disabled by Pi setting images.blockImages.",
		};
	}

	if (!model.input.includes("image")) {
		const supported = model.input.length > 0 ? model.input.join(", ") : "text";
		return {
			ok: false,
			error: `Model "${model.provider}/${model.id}" does not support image inputs (supported inputs: ${supported}). Choose a vision-capable model.`,
		};
	}

	const rawCandidates: RawImageCandidate[] = [];
	const seenHashes = new Set<string>();

	const pushDeduped = (candidate: RawImageCandidate) => {
		const digest = hashBytes(candidate.bytes);
		if (seenHashes.has(digest)) return;
		seenHashes.add(digest);
		rawCandidates.push(candidate);
	};

	for (let i = 0; i < explicitInputs.length; i++) {
		if (signal?.aborted) {
			return { ok: false, error: "Cancelled." };
		}
		const item = explicitInputs[i]!;
		const loaded = isDataUri(item)
			? loadImageFromDataUri(item, i)
			: await loadImageFromFile(item, ctx.cwd);
		if (!loaded.ok) {
			return loaded;
		}
		pushDeduped(loaded.candidate);
	}

	if (sessionImageMode) {
		if (signal?.aborted) {
			return { ok: false, error: "Cancelled." };
		}
		const sessionCandidates = extractSessionImages(ctx, sessionImageMode);
		if (sessionCandidates.length === 0) {
			return {
				ok: false,
				error: "No images found in the current session context.",
			};
		}
		for (const candidate of sessionCandidates) {
			pushDeduped(candidate);
		}
	}

	const limits = model.inputLimits?.images;
	const maxAllowed =
		limits?.maxPerMessage !== undefined && limits?.maxPerRequest !== undefined
			? Math.min(limits.maxPerMessage, limits.maxPerRequest)
			: (limits?.maxPerMessage ?? limits?.maxPerRequest);

	if (maxAllowed !== undefined && rawCandidates.length > maxAllowed) {
		return {
			ok: false,
			error: `Too many images (${rawCandidates.length}): model "${model.provider}/${model.id}" allows at most ${maxAllowed} image${maxAllowed === 1 ? "" : "s"} per request.`,
		};
	}

	const prepared: PreparedImage[] = [];
	for (const candidate of rawCandidates) {
		if (signal?.aborted) {
			return { ok: false, error: "Cancelled." };
		}
		const result = await normalizeAndResizeCandidate(candidate, model, settings);
		if (!result.ok) {
			return result;
		}
		prepared.push(result.image);
	}

	return { ok: true, images: prepared };
}

export function toImageSummary(image: PreparedImage): ImageAttachmentSummary {
	return {
		label: image.label,
		source: image.source,
		mimeType: image.content.mimeType,
		width: image.width,
		height: image.height,
		originalWidth: image.originalWidth,
		originalHeight: image.originalHeight,
		wasResized: image.wasResized,
		byteSize: image.byteSize,
	};
}

export function formatImageCountBadge(count: number): string {
	return count === 1 ? "1 image" : `${count} images`;
}

export function formatImageSummariesLine(images: readonly ImageAttachmentSummary[]): string {
	return images
		.map((img) => {
			const meta: string[] = [img.mimeType];
			if (img.width && img.height) {
				if (img.wasResized && img.originalWidth && img.originalHeight) {
					meta.push(`${img.width}×${img.height} from ${img.originalWidth}×${img.originalHeight}`);
				} else {
					meta.push(`${img.width}×${img.height}`);
				}
			}
			return `${img.label} (${meta.join(", ")})`;
		})
		.join(", ");
}

interface PromptSpanToken {
	value: string;
	raw: string;
	start: number;
	end: number;
	quoted: boolean;
}

function scanPromptTokens(input: string): PromptSpanToken[] {
	const tokens: PromptSpanToken[] = [];
	let i = 0;
	const len = input.length;

	while (i < len) {
		while (i < len && /\s/.test(input[i]!)) i++;
		if (i >= len) break;

		const start = i;
		const quoted = input[i] === '"' || input[i] === "'";
		let value = "";

		while (i < len && !/\s/.test(input[i]!)) {
			const ch = input[i]!;
			if (ch === '"' || ch === "'") {
				const quote = ch;
				i++;
				while (i < len) {
					const inner = input[i]!;
					if (quote === '"' && inner === "\\" && i + 1 < len) {
						value += input[i + 1]!;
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

		tokens.push({
			value,
			raw: input.slice(start, i),
			start,
			end: i,
			quoted,
		});
	}

	return tokens;
}

function isPiClipboardTempPath(resolvedPath: string): boolean {
	const tmpBase = resolve(tmpdir());
	const prefix = tmpBase.endsWith(sep) ? tmpBase : tmpBase + sep;
	return resolvedPath.startsWith(prefix) && basename(resolvedPath).startsWith("pi-clipboard-");
}

/**
 * Extract inline image references from a `/ask` prompt:
 * - `@path/to/image.png` (only if the path exists and is a supported image file)
 * - Pi Ctrl+V clipboard temp paths (`/tmp/pi-clipboard-*.png`)
 *
 * Non-existent `@mentions` or non-image `@files` are left untouched in the prompt.
 */
export async function extractInlinePromptImages(
	prompt: string,
	cwd: string,
): Promise<{ cleanedPrompt: string; inlinePaths: string[] }> {
	if (!prompt.trim()) {
		return { cleanedPrompt: prompt.trim(), inlinePaths: [] };
	}

	const tokens = scanPromptTokens(prompt);
	const matched = new Map<
		number,
		{ resolvedPath: string; isClipboard: boolean; displayName: string }
	>();

	for (let idx = 0; idx < tokens.length; idx++) {
		const tok = tokens[idx]!;
		const isAtToken = tok.value.startsWith("@") && tok.value.length > 1;
		const maybeClipboard = !isAtToken && tok.value.includes("pi-clipboard-");

		if (!isAtToken && !maybeClipboard) continue;

		const candidatePath = isAtToken ? tok.value.slice(1) : tok.value;
		const resolvedPath = await resolveImageFilePath(candidatePath, cwd);

		if (maybeClipboard && !isPiClipboardTempPath(resolvedPath)) {
			continue;
		}

		try {
			const st = await stat(resolvedPath);
			if (!st.isFile()) continue;
			const mime = await detectSupportedImageMimeTypeFromFile(resolvedPath);
			if (!mime) continue;
			matched.set(idx, {
				resolvedPath,
				isClipboard: maybeClipboard || isPiClipboardTempPath(resolvedPath),
				displayName: basename(resolvedPath),
			});
		} catch {
			// Ignore non-existent or unreadable paths — leave token untouched in prompt
		}
	}

	if (matched.size === 0) {
		return { cleanedPrompt: prompt.trim(), inlinePaths: [] };
	}

	const inlinePaths: string[] = [];
	const parts: string[] = [];
	let cursor = 0;

	// Determine whether a matched token is purely leading/trailing (can be stripped cleanly)
	// vs mid-sentence (replace with filename/label to keep grammar intact).
	const firstNonMatched = tokens.findIndex((_, idx) => !matched.has(idx));
	let lastNonMatched = -1;
	for (let idx = tokens.length - 1; idx >= 0; idx--) {
		if (!matched.has(idx)) {
			lastNonMatched = idx;
			break;
		}
	}

	for (let idx = 0; idx < tokens.length; idx++) {
		const info = matched.get(idx);
		if (!info) continue;
		inlinePaths.push(info.resolvedPath);

		const tok = tokens[idx]!;
		const isEdgeToken =
			firstNonMatched === -1 || idx < firstNonMatched || idx > lastNonMatched;

		if (isEdgeToken) {
			parts.push(prompt.slice(cursor, tok.start));
			let nextCursor = tok.end;
			// Consume horizontal whitespace right after a leading edge token so we don't leave a stray space
			if (idx < firstNonMatched) {
				while (nextCursor < prompt.length && (prompt[nextCursor] === " " || prompt[nextCursor] === "\t")) {
					nextCursor++;
				}
			}
			cursor = nextCursor;
		} else {
			parts.push(prompt.slice(cursor, tok.start));
			parts.push(info.isClipboard ? "[attached image]" : info.displayName);
			cursor = tok.end;
		}
	}
	parts.push(prompt.slice(cursor));

	const cleanedPrompt = parts.join("").trim();

	return { cleanedPrompt, inlinePaths };
}
