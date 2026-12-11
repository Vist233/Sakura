// The text of the script that runs one command. Pure: text in, text out, so that it can be tested and fuzzed alone.
const quote = (text: string): string => `'${text.replace(/'/g, `'\\''`)}'`;

export interface ScriptOptions {
  jobDir: string;
  /** The state to start from (a script saved by an earlier command), if any. */
  stateIn: string | undefined;
  /** Where to save the state at the end, if this command is one that carries state. */
  stateOut: string | undefined;
  /** The directory to go to after the state is loaded. */
  cwd: string | undefined;
}

/**
 * Load the state, go to the directory, run the command text as part of this shell (so that `cd`, `export` and functions it makes are kept), and on the way out,
 * however it ends (also `exit 3` and a stop signal), save the state and then write the exit code. The end file is the fact "this command is over": written
 * last, and by renaming, so that nobody reads half of it.
 */
export function commandScript({ jobDir, stateIn, stateOut, cwd }: ScriptOptions): string {
  const end = quote(`${jobDir}/end`);
  const lines = [
    "set -P",
    ...(stateIn ? [`. ${quote(stateIn)} 2>/dev/null`] : []),
    // defined after the state is loaded: the state holds the functions of the commands before, and this one must stay this command's own
    "__sakura_done() {",
    "  __sakura_code=$?",
    "  trap - EXIT",
    ...(stateOut
      ? [
          `  unset -f __sakura_done; umask 077`,
          `  { printf 'cd -- %q\\n' "$PWD"; export -p | grep -v -E '^declare -x (SHELLOPTS|BASHOPTS|PPID|UID|EUID|_|BASH_[A-Z_]*|OLDPWD)=' ; declare -f; } > ${quote(`${stateOut}.tmp`)} 2>/dev/null && mv -f ${quote(`${stateOut}.tmp`)} ${quote(stateOut)}`,
        ]
      : []),
    `  printf '%s' "$__sakura_code" > ${quote(`${jobDir}/end.tmp`)} && mv -f ${quote(`${jobDir}/end.tmp`)} ${end}`,
    "}",
    "trap __sakura_done EXIT",
    "trap 'exit 143' TERM",
    "trap 'exit 130' INT",
    ...(cwd !== undefined ? [`cd -- ${quote(cwd)} || exit 1`] : []),
    `. ${quote(`${jobDir}/cmd.sh`)}`,
  ];
  return `${lines.join("\n")}\n`;
}
