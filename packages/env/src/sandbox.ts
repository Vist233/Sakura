// Minimal, fail-closed OS-level process sandbox for local environments:
//   - macOS: Seatbelt (`sandbox-exec -p <profile>`)
//   - Linux: bubblewrap (`bwrap`)
// No external runtime dependencies. Wraps spawned command argv + scrubs secret env vars + owns a per-session TMPDIR.
// Unlike unconfined local sessions, sandboxed background processes are not guaranteed to outlive session exit
// (dispose() removes the session TMPDIR and Linux bwrap passes --die-with-parent).
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { isInside } from "./confine.ts";

/** Thrown when sandboxing was requested but the host OS primitive is missing or disallowed (fail-closed, never runs unconfined). */
export class SandboxUnavailableError extends Error {
  readonly platform: string;
  constructor(message: string, platform: string = process.platform) {
    super(message);
    this.name = "SandboxUnavailableError";
    this.platform = platform;
  }
}

export interface SandboxOptions {
  /** Allow outbound network access inside the sandbox (default: true so package managers/git work unless explicitly cut off). */
  allowNetwork?: boolean;
  /** Extra directories the sandboxed process may write to, in addition to cwd, the shell's jobsDir, and the session TMPDIR. */
  extraWritableDirs?: readonly string[];
  /** Extra directories or files denied for reading/writing inside the sandbox, in addition to default credential paths (~/.ssh, ~/.aws, etc.). */
  extraDeniedReadDirs?: readonly string[];
}

export interface LocalSandbox {
  readonly tmpDir: string;
  readonly jobsDir: string;
  wrap(argv: readonly string[]): { command: string; args: string[] };
  env(base: Record<string, string | undefined>): Record<string, string | undefined>;
  isDenied(absoluteRealPath: string): boolean;
  /** Paths inside the writable directories that stay read-only (`.git`, `.agents` of cwd). */
  isReadOnly(absoluteRealPath: string): boolean;
  cleanup(): void;
}

const DEFAULT_DENIED_HOME_DIRS = [".ssh", ".aws", ".gnupg", ".kube", ".docker", ".sakura", ".config/gh", ".config/gcloud", ".npmrc", ".netrc", ".pypirc"] as const;

/**
 * What git runs (hooks, config commands) and what later sessions read as instructions (skills) run outside the sandbox later, with the person's rights:
 * read-only inside it. A `.git` file (worktree) also protects the git directory it points to.
 */
export function readOnlyPaths(cwd: string): string[] {
  const root = canonicalPath(cwd);
  const paths = [join(root, ".git"), join(root, ".agents")];
  try {
    if (lstatSync(join(root, ".git")).isFile()) {
      const gitdir = /^gitdir:\s*(.+)$/m.exec(readFileSync(join(root, ".git"), "utf8"))?.[1]?.trim();
      if (gitdir) {
        const real = canonicalPath(resolve(root, gitdir));
        paths.push(real);
        const common = existsSync(join(real, "commondir")) ? readFileSync(join(real, "commondir"), "utf8").trim() : "";
        if (common) paths.push(canonicalPath(resolve(real, common)));
      }
    }
  } catch {
    // no .git, or not readable: nothing more to protect
  }
  return paths;
}

// Judged by the words of the name (a part between underscores). A secret under a name that does not say so, for example inside DATABASE_URL, is not found.
const SECRET_ENV_PATTERN = /(?:^|_)(?:[A-Z]*KEYS?|SECRETS?|[A-Z]*TOKEN|[A-Z]*PASSWORD|PASS|PASSWD|PASSPHRASE|CREDENTIALS?|AUTH|COOKIES?)(?:_|\d|$)|_PWD$|^SSH_AGENT_PID$|^GPG_AGENT_INFO$/i;

/** Canonicalize a path even when leaf segments do not exist yet (resolves the deepest existing ancestor through symlinks like /var -> /private/var). */
export function canonicalPath(path: string): string {
  const below: string[] = [];
  let current = resolve(path);
  for (;;) {
    try {
      return resolve(realpathSync(current), ...below.reverse());
    } catch {
      const parent = dirname(current);
      if (parent === current) return resolve(current, ...below.reverse());
      below.push(basename(current));
      current = parent;
    }
  }
}

/** Escape a path for Seatbelt SBPL string literals. */
function sbplQuote(text: string): string {
  return `"${text.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/** Build a macOS Seatbelt SBPL profile: deny all writes except writableDirs, deny both read and write on deniedReadPaths (last-match-wins). */
export function buildSeatbeltProfile(policy: { writableDirs: readonly string[]; deniedReadPaths: readonly string[]; allowNetwork: boolean; readOnlyPaths?: readonly string[] }): string {
  const lines = [
    "(version 1)",
    "(allow default)",
    "(deny file-write*)",
    '(allow file-write* (literal "/dev/null") (literal "/dev/zero") (literal "/dev/tty") (literal "/dev/dtracehelper") (regex #"^/dev/fd/"))',
  ];
  for (const dir of policy.writableDirs) {
    lines.push(`(allow file-write* (subpath ${sbplQuote(canonicalPath(dir))}))`);
  }
  // read-only paths inside the writable dirs (also where they do not exist yet: creating them is a write)
  for (const path of policy.readOnlyPaths ?? []) {
    const real = canonicalPath(path);
    lines.push(`(deny file-write* (subpath ${sbplQuote(real)}))`);
    lines.push(`(deny file-write* (literal ${sbplQuote(real)}))`);
  }
  // Emit denied paths AFTER allow file-write* so denied paths nested inside cwd (or cwd = $HOME) cannot be read, overwritten, or renamed.
  for (const denied of policy.deniedReadPaths) {
    const real = canonicalPath(denied);
    lines.push(`(deny file-read* (subpath ${sbplQuote(real)}))`);
    lines.push(`(deny file-read* (literal ${sbplQuote(real)}))`);
    lines.push(`(deny file-write* (subpath ${sbplQuote(real)}))`);
    lines.push(`(deny file-write* (literal ${sbplQuote(real)}))`);
  }
  if (!policy.allowNetwork) {
    lines.push("(deny network*)");
  }
  return lines.join("\n");
}

/** Build Linux bubblewrap (`bwrap`) args: read-only root, tmpfs /tmp & $HOME, bind writable dirs, then mask denied paths ON TOP so nested secrets stay hidden. */
export function buildBwrapArgs(
  argv: readonly string[],
  policy: { writableDirs: readonly string[]; deniedReadPaths: readonly string[]; tmpDir: string; allowNetwork: boolean; home?: string; readOnlyPaths?: readonly string[] },
): string[] {
  const args: string[] = ["--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--die-with-parent", "--tmpfs", "/tmp"];
  const home = policy.home ? canonicalPath(policy.home) : undefined;
  if (home && existsSync(home)) args.push("--tmpfs", home);
  const seen = new Set<string>();
  const boundDirs: string[] = [];
  for (const dir of [...policy.writableDirs, policy.tmpDir]) {
    const real = canonicalPath(dir);
    if (seen.has(real) || !existsSync(real)) continue;
    seen.add(real);
    boundDirs.push(real);
    args.push("--bind", real, real);
  }
  // read-only paths AFTER --bind of their writable dir; a mount needs an existing path, so one that does not exist yet can be created (docs/76 §6)
  for (const path of policy.readOnlyPaths ?? []) {
    const real = canonicalPath(path);
    if (existsSync(real) && boundDirs.some((bound) => isInside(bound, real))) args.push("--ro-bind", real, real);
  }
  // Mask denied paths AFTER --bind so denied paths nested inside writableDirs (including cwd = $HOME) are never exposed.
  for (const denied of policy.deniedReadPaths) {
    const real = canonicalPath(denied);
    if (!existsSync(real)) continue;
    const underHome = home !== undefined && (real === home || real.startsWith(`${home}/`));
    const exposedByBind = boundDirs.some((bound) => isInside(bound, real));
    if (underHome && !exposedByBind) continue; // already hidden by --tmpfs $HOME
    try {
      if (lstatSync(real).isDirectory()) args.push("--tmpfs", real);
      else args.push("--ro-bind", "/dev/null", real);
    } catch {
      // vanished between existsSync and lstatSync
    }
  }
  args.push(...networkFlags(policy.allowNetwork));
  args.push("--", ...argv);
  return args;
}

/** Strip host API keys/tokens/agent sockets and pin TMPDIR to the session's private scratch directory. */
export function scrubSandboxEnv(base: Record<string, string | undefined>, sessionTmpDir: string): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(base)) {
    if (value === undefined) continue;
    if (SECRET_ENV_PATTERN.test(key)) continue;
    out[key] = value;
  }
  out.TMPDIR = sessionTmpDir;
  out.TMP = sessionTmpDir;
  out.TEMP = sessionTmpDir;
  return out;
}

// A new user namespace lets bwrap configure its private loopback without host NET_ADMIN.
function networkFlags(allowNetwork: boolean): string[] {
  return allowNetwork ? [] : ["--unshare-user", "--unshare-net"];
}

const verifiedPlatforms = new Set<string>();

function assertPrimitiveAvailable(platform: string, allowNetwork: boolean): void {
  const key = `${platform}:${allowNetwork}`;
  if (verifiedPlatforms.has(key)) return;
  if (platform === "darwin") {
    const probe = spawnSync("/usr/bin/sandbox-exec", ["-p", "(version 1)(allow default)", "/usr/bin/true"], { encoding: "utf8", timeout: 5_000 });
    if (probe.status !== 0) {
      throw new SandboxUnavailableError(`macOS sandbox-exec is unavailable (${(probe.error?.message ?? probe.stderr?.trim()) || `exit ${probe.status}`})`, platform);
    }
    verifiedPlatforms.add(key);
    return;
  }
  if (platform === "linux") {
    const probe = spawnSync("bwrap", ["--ro-bind", "/", "/", "--tmpfs", "/tmp", ...networkFlags(allowNetwork), "/bin/true"], { encoding: "utf8", timeout: 5_000 });
    if (probe.status !== 0) {
      throw new SandboxUnavailableError(
        `Linux bubblewrap (bwrap) is unavailable or user namespaces are disabled (${(probe.error?.message ?? probe.stderr?.trim()) || `exit ${probe.status}`})`,
        platform,
      );
    }
    verifiedPlatforms.add(key);
    return;
  }
  throw new SandboxUnavailableError(`OS sandbox is not supported on platform '${platform}'`, platform);
}

/** Return whether the host OS sandbox primitive (`sandbox-exec` on macOS, `bwrap` with userns on Linux) is available. */
export function isLocalSandboxAvailable(platform: string = process.platform, options: Pick<SandboxOptions, "allowNetwork"> = {}): boolean {
  try {
    assertPrimitiveAvailable(platform, options.allowNetwork !== false);
    return true;
  } catch (err) {
    if (err instanceof SandboxUnavailableError) return false;
    throw err;
  }
}

/** Create a per-environment OS sandbox (fail-closed). If `explicitJobsDir` is omitted, allocates a private per-session jobsDir inside tmpDir. */
export function createLocalSandbox(cwd: string, explicitJobsDir: string | undefined, options: SandboxOptions = {}): LocalSandbox {
  const platform = process.platform;
  assertPrimitiveAvailable(platform, options.allowNetwork !== false);
  const tmpDir = canonicalPath(mkdtempSync(join(tmpdir(), "sakura-sbx-")));
  const jobsDir = explicitJobsDir ? canonicalPath(explicitJobsDir) : join(tmpDir, "jobs");
  if (!explicitJobsDir) mkdirSync(jobsDir, { recursive: true, mode: 0o700 });
  const home = homedir();
  const writableDirs = [canonicalPath(cwd), jobsDir, tmpDir, ...(options.extraWritableDirs ?? []).map(canonicalPath)];
  const deniedReadPaths = [...DEFAULT_DENIED_HOME_DIRS.map((rel) => canonicalPath(join(home, rel))), ...(options.extraDeniedReadDirs ?? []).map(canonicalPath)];
  const allowNetwork = options.allowNetwork !== false;
  const protectedPaths = readOnlyPaths(cwd);
  const seatbeltProfile = platform === "darwin" ? buildSeatbeltProfile({ writableDirs, deniedReadPaths, allowNetwork, readOnlyPaths: protectedPaths }) : undefined;

  return {
    tmpDir,
    jobsDir,
    wrap(argv) {
      if (platform === "darwin") {
        return { command: "/usr/bin/sandbox-exec", args: ["-p", seatbeltProfile!, ...argv] };
      }
      return { command: "bwrap", args: buildBwrapArgs(argv, { writableDirs, deniedReadPaths, tmpDir, allowNetwork, home, readOnlyPaths: protectedPaths }) };
    },
    env(base) {
      return scrubSandboxEnv(base, tmpDir);
    },
    isDenied(absoluteRealPath) {
      return deniedReadPaths.some((denied) => isInside(denied, absoluteRealPath));
    },
    isReadOnly(absoluteRealPath) {
      return protectedPaths.some((path) => isInside(path, absoluteRealPath));
    },
    cleanup() {
      rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}
