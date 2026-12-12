import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import type { Auth } from "./auth.ts";
import type { Config } from "./config.ts";
import type { Store } from "./db.ts";
import { AppError } from "./errors.ts";

const IMAGE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Allowed image MIME types. */
const ALLOWED_MIME_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

/** Metadata stored in the DB for each image. */
export interface ImageRecord {
  id: string;
  mimeType: string;
  sizeBytes: number;
  width?: number;
  height?: number;
  threadId?: string;
  url: string;
  createdAt: string;
  /** The original filename from upload (for reference only). */
  originalName?: string;
}

/** Public API response for an uploaded image. */
export interface ImageResponse {
  id: string;
  url: string;
  dataUrl?: string; // base64 data URL for preview (returned on upload)
  width?: number;
  height?: number;
  sizeBytes: number;
  mimeType: string;
}

function assertImageId(id: string): void {
  if (!IMAGE_ID.test(id)) throw new AppError("Image not found", 404);
}

/** Read the first bytes of a buffer to detect image type (magic bytes). */
function detectMimeType(bytes: Uint8Array): string | null {
  if (bytes.length < 4) return null;
  // PNG: 89 50 4E 47
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47)
    return "image/png";
  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  // WebP: 52 49 46 46 ... 57 45 42 50
  if (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes.length >= 12 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  )
    return "image/webp";
  // GIF: 47 49 46 38
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38)
    return "image/gif";
  return null;
}

export class ImageService {
  readonly #maxSizeBytes: number;

  constructor(
    private readonly db: Store,
    private readonly config: Config,
    private readonly auth: Auth,
  ) {
    this.#maxSizeBytes = (Number(process.env.IMAGE_MAX_SIZE_MB) || 10) * 1024 * 1024;
  }

  /** Absolute filesystem path for an image file. */
  private pathFor(id: string): string {
    assertImageId(id);
    const directory = resolve(this.config.dataDir, "images");
    const resolved = resolve(directory, id);
    if (!resolved.startsWith(`${directory}${sep}`)) throw new AppError("Image not found", 404);
    return resolved;
  }

  /**
   * Upload and store an image.
   *
   * @param owner — the authenticated user
   * @param bytes — raw image bytes
   * @param options.originalName — original filename (for reference)
   * @param options.threadId — optional thread association for cascade cleanup
   */
  async upload(
    owner: string,
    bytes: Uint8Array,
    options: { originalName?: string; threadId?: string } = {},
  ): Promise<ImageResponse> {
    // Size limit
    if (bytes.length > this.#maxSizeBytes) {
      const limitMB = this.#maxSizeBytes / (1024 * 1024);
      throw new AppError(`Image must be ${limitMB} MB or smaller`, 413);
    }

    // Type validation via magic bytes
    const mimeType = detectMimeType(bytes);
    if (!mimeType || !ALLOWED_MIME_TYPES.has(mimeType)) {
      throw new AppError("Only PNG, JPEG, WebP, and GIF images are accepted", 422);
    }

    const id = randomUUID();
    const directory = join(this.config.dataDir, "images");
    await mkdir(directory, { recursive: true, mode: 0o700 });

    const path = this.pathFor(id);
    await writeFile(path, bytes, { mode: 0o600, flag: "wx" });

    // Build base64 data URL for preview
    const base64 = Buffer.from(bytes).toString("base64");
    const dataUrl = `data:${mimeType};base64,${base64}`;

    const record: ImageRecord = {
      id,
      mimeType,
      sizeBytes: bytes.length,
      threadId: options.threadId,
      url: "", // filled by signed()
      createdAt: new Date().toISOString(),
      originalName: options.originalName,
    };

    await this.db.put(owner, "images", record);
    return this.signed(owner, record, dataUrl);
  }

  /** Sign the image URL for authenticated access. */
  signed(owner: string, image: ImageRecord, dataUrl?: string): ImageResponse {
    return {
      id: image.id,
      url: this.auth.sign(owner, `/api/images/${image.id}/content`),
      ...(dataUrl ? { dataUrl } : {}),
      width: image.width,
      height: image.height,
      sizeBytes: image.sizeBytes,
      mimeType: image.mimeType,
    };
  }

  /** List all images for an owner. */
  async list(owner: string): Promise<ImageResponse[]> {
    const records = await this.db.list<ImageRecord>(owner, "images");
    return records.map((r) => this.signed(owner, r));
  }

  /** Get a single image record. */
  async get(owner: string, id: string): Promise<ImageRecord> {
    assertImageId(id);
    const image = await this.db.get<ImageRecord>(owner, "images", id);
    if (!image) throw new AppError("Image not found", 404);
    return image;
  }

  /** Read raw image bytes from disk. */
  async bytes(owner: string, id: string): Promise<{ bytes: Uint8Array; mimeType: string }> {
    const image = await this.get(owner, id);
    const data = await readFile(this.pathFor(id));
    return { bytes: new Uint8Array(data), mimeType: image.mimeType };
  }

  /**
   * Store a generated image (from DALL-E / Wanxiang) and associate with a thread.
   * Accepts base64 data or a URL (URL is downloaded and stored locally).
   */
  async storeGenerated(
    owner: string,
    data: { base64?: string; url?: string; mimeType?: string },
    threadId?: string,
  ): Promise<ImageResponse> {
    let bytes: Uint8Array;
    let mimeType = data.mimeType ?? "image/png";

    if (data.base64) {
      bytes = Uint8Array.from(Buffer.from(data.base64, "base64"));
      // Try to detect real MIME type from bytes
      const detected = detectMimeType(bytes);
      if (detected) mimeType = detected;
    } else if (data.url) {
      // Download from URL
      const response = await fetch(data.url);
      if (!response.ok) throw new AppError("Failed to download generated image", 502);
      const buffer = await response.arrayBuffer();
      bytes = new Uint8Array(buffer);
      const contentType = response.headers.get("content-type");
      if (contentType && ALLOWED_MIME_TYPES.has(contentType)) mimeType = contentType;
      const detected = detectMimeType(bytes);
      if (detected) mimeType = detected;
    } else {
      throw new AppError("No image data provided", 400);
    }

    return this.upload(owner, bytes, { threadId, originalName: "generated-image" });
  }

  /**
   * Delete an image and its file. Called on explicit delete or cascade cleanup.
   */
  async remove(owner: string, id: string): Promise<void> {
    await this.get(owner, id); // validates existence
    await this.db.remove(owner, "images", id);
    // Best-effort file cleanup — don't fail if file is already gone
    await rm(this.pathFor(id), { force: true });
  }

  /**
   * Cascade-delete all images associated with a thread.
   */
  async removeByThread(owner: string, threadId: string): Promise<void> {
    const images = await this.db.list<ImageRecord>(owner, "images");
    for (const img of images) {
      if (img.threadId === threadId) {
        await this.remove(owner, img.id);
      }
    }
  }
}
