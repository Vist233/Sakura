// Capture complete file versions around execution. Events can arrive after the file changed; replay must use recorded versions.
import type { Content, Environment, Log, Plugin } from "../framework.ts";
import { MAX_CARD_TEXT, SNAPSHOT_ENTRY } from "./tool-mapping.ts";
import type { ToolSnapshot } from "./tool-mapping.ts";
import { IMAGE_FILE_ENTRY, IMAGE_MIME_TYPES, MAX_TOOL_IMAGE_BYTES, MAX_TOOL_IMAGES, imageSnapshots } from "./image-snapshot.ts";
import type { ImageFileRef } from "./image-snapshot.ts";
import { saveImageFile } from "./attachments.ts";
import type { ImageBlock } from "./types.ts";

/** Bounded file versions, by tool call id. Unknown content never means a new file. */
export type Snapshots = Map<string, ToolSnapshot>;

async function imageSnapshot(env: Environment, part: Extract<Content, { type: "image" }>): Promise<ImageBlock | undefined> {
  try {
    if (!IMAGE_MIME_TYPES.has(part.mediaType)) return undefined;
    if (part.ref.startsWith("data:")) {
      const prefix = `data:${part.mediaType};base64,`;
      return part.ref.startsWith(prefix) ? imageSnapshots([{ type: "image", mimeType: part.mediaType, data: part.ref.slice(prefix.length) }])?.[0] : undefined;
    }
    if (part.ref.includes("://") || part.ref.startsWith("file:")) return undefined;
    const path = env.resolve(part.ref);
    const stat = await env.stat(path);
    if (!stat?.isFile || stat.size > MAX_TOOL_IMAGE_BYTES) return undefined;
    const bytes = await env.readFile(path);
    if (bytes.length === 0 || bytes.length > MAX_TOOL_IMAGE_BYTES) return undefined;
    return { type: "image", mimeType: part.mediaType, data: Buffer.from(bytes).toString("base64") };
  } catch {
    return undefined;
  }
}

async function fileText(env: Environment, path: string): Promise<string | null | undefined> {
  try {
    const absolute = env.resolve(path);
    const info = await env.stat(absolute);
    if (!info) return null;
    if (info.isDirectory || info.size > MAX_CARD_TEXT) return undefined;
    const bytes = await env.readFile(absolute);
    if (bytes.length > MAX_CARD_TEXT || bytes.includes(0)) return undefined;
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

/**
 * `imageDirectory` is where the image previews of tool results are kept (the session's image folder): the live card shows the
 * bytes, the log names the file, so a screenshot does not grow the session file by megabytes.
 */
export function snapshotPlugin(snapshots: Snapshots, imageDirectory: string): Plugin {
  let context: { env: Environment; log: Log } | undefined;
  return {
    name: "acp-snapshots",
    async prepare(prepared) {
      context = prepared;
    },
    setup(api) {
      api.on("tool.run", async (call, next) => {
        if (!context) return next();
        const argument = (call.args as { path?: unknown } | null)?.path;
        const path = (call.name === "write" || call.name === "edit") && typeof argument === "string" && argument !== "" ? argument : undefined;
        const { env, log } = context;
        const persist = async (customType: string, data: unknown) => {
          try {
            await log.append({ type: "custom", customType, data });
          } catch {
            api.emit({ type: "snapshot_persistence_failed", callId: call.id });
          }
        };
        const before = path ? await fileText(env, path) : undefined;
        const result = await next();
        if (!result.isError) {
          const snapshot: ToolSnapshot = {};
          if (path) snapshot.file = { before, after: (await fileText(env, path)) ?? undefined };
          const parts = result.content.filter((part): part is Extract<Content, { type: "image" }> => part.type === "image");
          if (parts.length > 0) {
            const images: ImageBlock[] = [];
            for (const part of parts.slice(0, MAX_TOOL_IMAGES)) {
              const image = await imageSnapshot(env, part);
              if (image && imageSnapshots([...images, image])) images.push(image);
            }
            snapshot.images = images;
            snapshot.omittedImages = parts.length - images.length;
          }
          if (!path && parts.length === 0) return result;
          snapshots.set(call.id, snapshot);
          if (snapshot.file?.before !== undefined && snapshot.file.after !== undefined) {
            // Custom entries are presentation data, never model context. Replay must not read today's file.
            // A tool.run hook that throws is retried without the wrapper. Presentation storage must never execute a tool twice.
            await persist(SNAPSHOT_ENTRY, { callId: call.id, ...snapshot.file });
          }
          if (snapshot.images) {
            const files: ImageFileRef[] = [];
            for (const image of snapshot.images) {
              try {
                const path = await saveImageFile(imageDirectory, Buffer.from(image.data, "base64"), image.mimeType);
                if (path) files.push({ mimeType: image.mimeType, path });
              } catch {
                // the live card still has the picture; a replay counts it as omitted
              }
            }
            await persist(IMAGE_FILE_ENTRY, { callId: call.id, images: files, omittedImages: (snapshot.omittedImages ?? 0) + snapshot.images.length - files.length });
          }
        }
        return result;
      });
    },
  };
}
