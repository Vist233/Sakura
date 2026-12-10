// The browser as a plugin: the `browser` tool of the separate package sakura-agent-tools, loaded only when the setting asks for it. It is registered by a
// plugin, so sub-agents have it too (each with its own tab) and the review plugin sees its calls like any other.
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
    if ((error as NodeJS.ErrnoException).code !== "ERR_MODULE_NOT_FOUND") throw error;
    throw new BrowserPackageMissing("the browser needs the package sakura-agent-tools (0.2.0 or later) next to sakuracode: npm install -g sakura-agent-tools");
  }
}

export interface BrowserOptions {
  /** The directory of the user's settings. The browser's data is in it, one for all projects: sign-ins belong to the person, and a project directory gets committed. */
  directory: string;
  /** Pictures are kept with the session, because its messages refer to them. */
  sessionFile: string;
  load?: () => Promise<BrowserPackage>;
}

/** The plugin, and how to let go of the browser (Chrome starts at the first call and is shared by the sessions that use it; the last one closes it). */
export async function openBrowser({ directory, sessionFile, load = loadPackage }: BrowserOptions): Promise<{ plugin: Plugin; close(): Promise<void> }> {
  const pack = await load();
  // The browser has a window by default (owner, 2026-12-10), so the person can watch and sign in; the tool itself is off until asked for. On macOS it opens behind
  // what the person is doing and never takes the keyboard. On Linux a window needs a display or the virtual screen (Xvfb); without either there is none.
  // BROWSER_USE_HEADLESS=1 says no window: our own tests and benchmarks use it, so that they never open a window on a person's screen.
  const window = process.env.BROWSER_USE_HEADLESS !== "1" && (process.platform !== "linux" || Boolean(process.env.DISPLAY) || Boolean(pack.findScreen?.()));
  const tool = pack.createBrowserTool({
    shots: join(sessionFile.replace(/\.jsonl$/, ""), "shots"),
    chrome: { profile: join(directory, "browser"), ...(window ? { headless: false } : {}) },
  });
  return { plugin: { name: "browser", setup: (api) => api.registerTool(tool) }, close: () => tool.close() };
}
