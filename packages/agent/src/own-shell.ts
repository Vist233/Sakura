import type { ShellEnvironment } from "@sakura/env";
import type { Environment } from "@sakura/kernel";

/** The environment of a sub-agent: a shell of its own where the environment can give one; one that somebody else wrote may not, and is shared as it is. */
export function withOwnShell(env: Environment): Environment {
  return "ownShell" in env && typeof env.ownShell === "function" ? (env as ShellEnvironment).ownShell() : env;
}
