import type { Environment } from "@sakura/kernel";

/** An environment that can give a second agent a shell of its own. */
export interface ShellEnvironment extends Environment {
  /**
   * The same machine, files and limits with a shell of its own: commands do not wait for those of this one, and `cd` and `export` stay on their side. It ends
   * with this one at the latest. A wrapper that copied this environment gets itself back: its own `exec` must see every command.
   */
  ownShell(): Environment;
}
