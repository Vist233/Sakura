import type { ImageBlock } from "./types.ts";

/** Version 0.5.5 and 0.5.6 kept the bytes in the log; such entries are still read, never written. */
export const IMAGE_SNAPSHOT_ENTRY = "acp_image_snapshot";
/** The previews of a tool result as files next to the session; the log holds only their paths. */
export const IMAGE_FILE_ENTRY = "acp_image_file";
export const MAX_TOOL_IMAGE_BYTES = 2_000_000;
export const MAX_TOOL_IMAGE_TOTAL_BYTES = 3_000_000;
export const MAX_TOOL_IMAGES = 4;
const MAX_BASE64 = 4 * Math.ceil(MAX_TOOL_IMAGE_BYTES / 3);
export const IMAGE_MIME_TYPES: ReadonlySet<string> = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

export function imageSnapshots(value: unknown): ImageBlock[] | undefined {
  if (!Array.isArray(value) || value.length > MAX_TOOL_IMAGES) return undefined;
  const images: ImageBlock[] = [];
  let totalBytes = 0;
  for (const item of value) {
    if (
      typeof item !== "object" ||
      item === null ||
      item.type !== "image" ||
      !IMAGE_MIME_TYPES.has(item.mimeType) ||
      typeof item.data !== "string" ||
      item.data.length > MAX_BASE64 ||
      item.data.length % 4 !== 0 ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(item.data)
    )
      return undefined;
    const bytes = (item.data.length / 4) * 3 - (item.data.endsWith("==") ? 2 : item.data.endsWith("=") ? 1 : 0);
    if (bytes > MAX_TOOL_IMAGE_BYTES) return undefined;
    totalBytes += bytes;
    if (totalBytes > MAX_TOOL_IMAGE_TOTAL_BYTES) return undefined;
    images.push({ type: "image", mimeType: item.mimeType, data: item.data });
  }
  return images;
}

export interface ImageFileRef {
  mimeType: string;
  path: string;
}

/** The file references of an `acp_image_file` entry, or undefined when they are not well formed. */
export function imageFileRefs(value: unknown): ImageFileRef[] | undefined {
  if (!Array.isArray(value) || value.length > MAX_TOOL_IMAGES) return undefined;
  const refs: ImageFileRef[] = [];
  for (const item of value) {
    if (typeof item !== "object" || item === null || !IMAGE_MIME_TYPES.has(item.mimeType) || typeof item.path !== "string" || item.path === "") return undefined;
    refs.push({ mimeType: item.mimeType, path: item.path });
  }
  return refs;
}
