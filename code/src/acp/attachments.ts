// The image files of a session, in `<store>/<session id>.images/`: pictures that come with a prompt (the framework reads an
// image by its path) and the image previews of tool results, which the log names by path instead of holding their bytes.
import { createHash } from "node:crypto";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { basename, isAbsolute, join } from "node:path";
import type { Content } from "../framework.ts";
import type { PromptImage } from "./content.ts";
import { MAX_TOOL_IMAGE_BYTES } from "./image-snapshot.ts";
import type { ImageFileRef } from "./image-snapshot.ts";
import type { ImageBlock } from "./types.ts";

const EXTENSIONS: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/jpg": "jpg", "image/gif": "gif", "image/webp": "webp", "image/bmp": "bmp" };
/** The names this module gives: a hash and an extension. A log entry naming any other file is not followed. */
const FILE_NAME = /^[0-9a-f]{16}\.(?:png|jpg|gif|webp|bmp)$/;

/** Writes the picture once under its hash (the same picture twice is one file) and returns the path; undefined for a type no model reads. */
export async function saveImageFile(directory: string, bytes: Uint8Array, mimeType: string): Promise<string | undefined> {
  const extension = EXTENSIONS[mimeType.toLowerCase()];
  if (!extension || bytes.length === 0) return undefined;
  const path = join(directory, `${createHash("sha256").update(bytes).digest("hex").slice(0, 16)}.${extension}`);
  await mkdir(directory, { recursive: true });
  await writeFile(path, bytes);
  return path;
}

/** The framework content for the images of a prompt. A type the models do not read becomes a text note. */
export async function saveImages(directory: string, images: readonly PromptImage[]): Promise<Content[]> {
  const content: Content[] = [];
  for (const image of images) {
    const path = await saveImageFile(directory, Buffer.from(image.data, "base64"), image.mimeType);
    if (!path) {
      content.push({ type: "text", text: `[an image of type ${image.mimeType} was sent but cannot be read]` });
      continue;
    }
    content.push({ type: "image", mediaType: image.mimeType.toLowerCase() === "image/jpg" ? "image/jpeg" : image.mimeType.toLowerCase(), ref: path });
  }
  return content;
}

/** Reads the preview files a log names, by path. A file that is gone, renamed or too large is left out; its card says so. */
export async function loadImageFiles(refs: readonly ImageFileRef[]): Promise<Map<string, ImageBlock>> {
  const loaded = new Map<string, ImageBlock>();
  for (const { path, mimeType } of refs) {
    if (loaded.has(path) || !isAbsolute(path) || !FILE_NAME.test(basename(path))) continue;
    try {
      const info = await stat(path);
      if (!info.isFile() || info.size === 0 || info.size > MAX_TOOL_IMAGE_BYTES) continue;
      loaded.set(path, { type: "image", mimeType, data: (await readFile(path)).toString("base64") });
    } catch {
      // a missing preview is not an error: the replayed card says it was omitted
    }
  }
  return loaded;
}
