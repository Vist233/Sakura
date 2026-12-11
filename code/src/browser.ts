// The browser as a plugin: the `browser` tool of the separate package sakura-agent-tools, loaded when the setting is on (it is, by default) and the package is installed. It is registered by a
// plugin, so sub-agents have it too (each with its own tab) and the review plugin sees its calls like any other.
import { readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { ConfigError } from "./config.ts";
import type { Plugin, Tool } from "./framework.ts";

/** What is used of sakura-agent-tools/browser. */
export interface BrowserPackage {
  createBrowserTool(options: { shots: string; chrome: { profile: string; headless?: boolean } }): Tool & { close(): Promise<void> };
  /** The virtual screen program of this machine, on Linux. */
  findScreen?(): string | undefined;
}

const PACKAGE: string = "sakura-agent-tools/browser"; // typed as a string: the package is optional, so its types cannot be asked for

/** The package is not installed: a distinct error, so that a default (not asked for) browser can go without. */
export class BrowserPackageMissing extends ConfigError {}

async function loadPackage(): Promise<BrowserPackage> {
  try {
    return (await import(PACKAGE)) as BrowserPackage;
  } catch (error) {
    throw loadFailure(error);
  }
}

/** What a failed import of the package means: not installed (quiet when not asked for), too old, or a real fault that is shown as it is. */
export function loadFailure(error: unknown): unknown {
  const { code, message } = error as NodeJS.ErrnoException;
  if (code === "ERR_PACKAGE_PATH_NOT_EXPORTED") return new ConfigError("the installed sakura-agent-tools is too old for the browser: npm install -g sakura-agent-tools@latest");
  // only the package itself missing is "not installed"; a missing dependency of it is a real fault and is shown
  if (code !== "ERR_MODULE_NOT_FOUND" || !/package 'sakura-agent-tools'/.test(message)) return error;
  return new BrowserPackageMissing("the browser needs the package sakura-agent-tools (0.2.0 or later) next to sakuracode: npm install -g sakura-agent-tools");
}

/**
 * The browser has a window by default (owner, 2026-12-10), so the person can watch and sign in. On macOS it opens behind what the person is doing and never takes
 * the keyboard. On Linux a window needs a display (X11 or Wayland) or the virtual screen (Xvfb); without any there is none.
 * BROWSER_USE_HEADLESS=1 says no window: our own tests and benchmarks use it, so that they never open a window on a person's screen.
 */
export function wantsWindow(platform: string, env: Record<string, string | undefined>, pack: Pick<BrowserPackage, "findScreen">): boolean {
  if (env.BROWSER_USE_HEADLESS === "1") return false;
  return platform !== "linux" || Boolean(env.DISPLAY) || Boolean(env.WAYLAND_DISPLAY) || Boolean(pack.findScreen?.());
}

export interface BrowserOptions {
  /** The directory of the user's settings. The browser's data is in it, one for all projects: sign-ins belong to the person, and a project directory gets committed. */
  directory: string;
  load?: () => Promise<BrowserPackage>;
}

/** The plugin, and how to let go of the browser (Chrome starts at the first call and is shared by the sessions that use it; the last one closes it). */
export async function openBrowser({ directory, load = loadPackage }: BrowserOptions): Promise<{ plugin: Plugin; close(): Promise<void> }> {
  const pack = await load();
  // one place for all sessions, so the browser can stay open when the session changes; old pictures go after a week
  const shots = join(directory, "browser", "shots");
  pruneOlderThan(shots, PICTURE_DAYS * 86_400_000);
  const window = wantsWindow(process.platform, process.env, pack);
  const tool = pack.createBrowserTool({
    shots,
    chrome: { profile: join(directory, "browser"), ...(window ? { headless: false } : {}) },
  });
  return { plugin: { name: "browser", setup: (api) => api.registerTool(tool) }, close: () => tool.close() };
}

/** Keeps one opened browser across the sessions of one conversation: a change of model or permissions closes the session, but the person's tabs stay. */
export interface BrowserKeeper {
  current?: Awaited<ReturnType<typeof openBrowser>> | undefined;
  close(): Promise<void>;
}

export function createBrowserKeeper(): BrowserKeeper {
  const keeper: BrowserKeeper = {
    async close() {
      const open = keeper.current;
      keeper.current = undefined;
      await open?.close();
    },
  };
  return keeper;
}

const PICTURE_DAYS = 7;

/** Removes the files of a directory that were last changed longer ago than the age; a directory that is not there or a file that cannot be removed is not an error. */
export function pruneOlderThan(directory: string, ageMs: number, now = Date.now()): void {
  let names: string[];
  try {
    names = readdirSync(directory);
  } catch {
    return;
  }
  for (const name of names) {
    try {
      const path = join(directory, name);
      if (now - statSync(path).mtimeMs > ageMs) rmSync(path, { force: true });
    } catch {}
  }
}
