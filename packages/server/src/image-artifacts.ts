/**
 * Authorized image artifact handles for Pim's codemode-first agent runtime.
 *
 * Image-producing tools (`file_read`, `outpost_file_read`, `outpost_desktop_look`, `outpost_desktop_act`,
 * `outpost_browser_screenshot`, `generate_image`, and image-bearing `connector_call` results) store or reference
 * image bytes in Pim-managed object storage and return compact metadata plus an `ImageArtifactRef` handle.
 *
 * Pixels enter the model context ONLY when a script explicitly passes an authorized handle to `image()`.
 * Resolution verifies owner identity, `api:read` authorization, canonical `/workspace/...` confinement,
 * SHA-256 content integrity, and real image magic bytes before fitting pixels for model input.
 */
import { createHash } from "node:crypto";
import { posix } from "node:path";
import { Type } from "typebox";
import type { App } from "@pim/app/app";
import { BadRequestError } from "@pim/app/errors";
import { newId } from "@pim/app/ids";
import { sniffImage } from "@pim/app/objects";
import { ForbiddenError } from "@pim/contracts/authz";
import type { Principal } from "@pim/contracts/identity";
import { fitImage } from "./message-images.ts";

export const MAX_IMAGE_ARTIFACT_BYTES = 25_000_000;
const FILES_ROOT = "/workspace";
const CAPTURES_ROOT = "/workspace/.pim/captures";
const MIME_EXT: Readonly<Record<string, string>> = {
	"image/png": "png",
	"image/jpeg": "jpg",
	"image/webp": "webp",
	"image/gif": "gif",
};

export type ImageArtifactOutpost = {
	readonly id: string;
	readonly label: string;
	readonly incarnation?: string;
};

export const ImageArtifactOutpostSchema = Type.Object({
	id: Type.String({ minLength: 1 }),
	label: Type.String({ minLength: 1 }),
	incarnation: Type.Optional(Type.String({ minLength: 1 })),
});

export type ImageArtifactRef = {
	readonly type: "image_artifact";
	readonly artifactId: string;
	readonly ownerId: string;
	readonly path: string;
	readonly mimeType: string;
	readonly bytes: number;
	readonly sha256: string;
	readonly sourceTool: string;
	readonly outpost?: ImageArtifactOutpost;
};

export const ImageArtifactRefSchema = Type.Object({
	type: Type.Literal("image_artifact"),
	artifactId: Type.String({ minLength: 1 }),
	ownerId: Type.String({ minLength: 1 }),
	path: Type.String({ minLength: 1 }),
	mimeType: Type.String({ minLength: 1 }),
	bytes: Type.Integer({ minimum: 1 }),
	sha256: Type.String({ minLength: 64, maxLength: 64 }),
	sourceTool: Type.String({ minLength: 1 }),
	outpost: Type.Optional(ImageArtifactOutpostSchema),
});

export type ResolvedImageArtifact = {
	readonly path: string;
	readonly mimeType: string;
	readonly bytes: number;
	readonly data: string;
	readonly sourceTool: string;
	readonly outpost?: ImageArtifactOutpost;
};

const sha256Hex = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

function canonicalWorkspaceFile(rawPath: string): string {
	if (typeof rawPath !== "string" || !rawPath.startsWith("/") || rawPath.includes("\0")) {
		throw new BadRequestError("Image artifact path must be an absolute path under /workspace.");
	}
	const resolved = posix.normalize(rawPath).replace(/\/+$/, "");
	if (!resolved.startsWith(`${FILES_ROOT}/`)) {
		throw new BadRequestError("Image artifact path must stay under /workspace/.");
	}
	return resolved;
}

export function isImageArtifactRef(value: unknown): value is ImageArtifactRef {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const r = value as Record<string, unknown>;
	if (
		r.type !== "image_artifact" ||
		typeof r.artifactId !== "string" ||
		!r.artifactId ||
		typeof r.ownerId !== "string" ||
		!r.ownerId ||
		typeof r.path !== "string" ||
		!r.path ||
		typeof r.mimeType !== "string" ||
		!r.mimeType ||
		typeof r.bytes !== "number" ||
		!Number.isInteger(r.bytes) ||
		r.bytes <= 0 ||
		typeof r.sha256 !== "string" ||
		!/^[0-9a-f]{64}$/i.test(r.sha256) ||
		typeof r.sourceTool !== "string" ||
		!r.sourceTool
	) {
		return false;
	}
	if (r.outpost !== undefined) {
		if (typeof r.outpost !== "object" || r.outpost === null || Array.isArray(r.outpost)) return false;
		const o = r.outpost as Record<string, unknown>;
		if (typeof o.id !== "string" || !o.id || typeof o.label !== "string" || !o.label) return false;
		if (o.incarnation !== undefined && (typeof o.incarnation !== "string" || !o.incarnation)) return false;
	}
	return true;
}

/** Stores image bytes in Pim-managed workspace object storage and returns an authorized `ImageArtifactRef` handle. */
export async function storeImageArtifact(
	app: App,
	p: Principal,
	input: { bytes: Uint8Array; sourceTool: string; outpost?: ImageArtifactOutpost; path?: string },
): Promise<ImageArtifactRef> {
	if (input.bytes.length === 0 || input.bytes.length > MAX_IMAGE_ARTIFACT_BYTES) {
		throw new BadRequestError(`Image artifact must be between 1 and ${MAX_IMAGE_ARTIFACT_BYTES} bytes.`);
	}
	const mimeType = sniffImage(input.bytes);
	if (!mimeType) throw new BadRequestError("Image artifact bytes are not a valid PNG, JPEG, WebP, or GIF image.");
	// A header alone is not a readable picture: bytes cut short part-way pass the sniff above and would
	// only fail later, when the handle is emitted to a model and the provider rejects the whole request.
	if (!(await fitImage(input.bytes))) throw new BadRequestError("Image artifact bytes are not a readable PNG, JPEG, WebP, or GIF image.");
	const artifactId = newId("img");
	const ext = MIME_EXT[mimeType] ?? "bin";
	const path = input.path ? canonicalWorkspaceFile(input.path) : `${CAPTURES_ROOT}/${artifactId}.${ext}`;
	const key = `${p.ownerId}/files${path}`;
	await app.objects.put(p, { bytes: input.bytes, contentType: mimeType, purpose: "file", key });
	return {
		type: "image_artifact",
		artifactId,
		ownerId: p.ownerId,
		path,
		mimeType,
		bytes: input.bytes.length,
		sha256: sha256Hex(input.bytes),
		sourceTool: input.sourceTool,
		...(input.outpost ? { outpost: input.outpost } : {}),
	};
}

/** Builds an `ImageArtifactRef` for an image file already stored in Pim's `ObjectWorkspace` without duplicating bytes. */
export async function artifactFromWorkspaceFile(
	p: Principal,
	input: { path: string; bytes: Uint8Array; sourceTool: string; outpost?: ImageArtifactOutpost },
): Promise<ImageArtifactRef> {
	if (input.bytes.length === 0 || input.bytes.length > MAX_IMAGE_ARTIFACT_BYTES) {
		throw new BadRequestError(`Image artifact must be between 1 and ${MAX_IMAGE_ARTIFACT_BYTES} bytes.`);
	}
	const mimeType = sniffImage(input.bytes);
	if (!mimeType) throw new BadRequestError("File bytes are not a valid PNG, JPEG, WebP, or GIF image.");
	if (!(await fitImage(input.bytes))) throw new BadRequestError("File bytes are not a readable PNG, JPEG, WebP, or GIF image.");
	const path = canonicalWorkspaceFile(input.path);
	return {
		type: "image_artifact",
		artifactId: newId("img"),
		ownerId: p.ownerId,
		path,
		mimeType,
		bytes: input.bytes.length,
		sha256: sha256Hex(input.bytes),
		sourceTool: input.sourceTool,
		...(input.outpost ? { outpost: input.outpost } : {}),
	};
}

/**
 * Verifies ownership, `api:read` authorization, canonical `/workspace/...` path confinement, SHA-256 integrity,
 * and image magic bytes before returning fitted image pixels for explicit `image()` emission.
 */
export async function resolveAuthorizedImageArtifact(app: App, p: Principal, ref: ImageArtifactRef): Promise<ResolvedImageArtifact> {
	if (!isImageArtifactRef(ref)) throw new BadRequestError("Invalid image artifact handle.");
	if (ref.ownerId !== p.ownerId) throw new ForbiddenError("image_artifact", "Cross-owner image artifact access is forbidden.");
	const path = canonicalWorkspaceFile(ref.path);
	const key = `${p.ownerId}/files${path}`;
	const served = await app.objects.serve(p, key);
	const actualSha = sha256Hex(served.body);
	if (actualSha !== ref.sha256.toLowerCase()) {
		throw new BadRequestError(`Image artifact ${path} changed on disk (sha256 mismatch); capture or read it again.`);
	}
	const fitted = await fitImage(served.body);
	if (!fitted) throw new BadRequestError(`Image artifact ${path} is not a readable PNG, JPEG, WebP, or GIF image.`);
	return {
		path,
		mimeType: fitted.mimeType,
		bytes: served.body.length,
		data: fitted.data,
		sourceTool: ref.sourceTool,
		...(ref.outpost ? { outpost: ref.outpost } : {}),
	};
}
