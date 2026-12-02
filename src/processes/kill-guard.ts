/**
 * Owner-scoped `pkill` and `killall` on agents' PATH (`processes.guardKills`). Agents and gate
 * commands run as the same OS user, so an agent's `pkill -f tools/check.sh` used to SIGTERM the
 * merge or promotion gate running the same script. The wrappers find what the real command would
 * match (with `pgrep`) and never signal a process in a live gate's process group (gate commands
 * run in a session of their own) or the orchestrator, which the run lists in the guard's
 * `protected` file. Where a process's environment can be read (Linux `/proc/<pid>/environ`, macOS
 * `ps -E` when it shows environments), they signal only processes stamped with the caller's
 * `OCTOSWARM_OWNER`, which also spares other agents' work and the user's own processes; where it
 * cannot, only the protected list applies. What was spared is counted on stderr.
 *
 * Not covered: a full path (`/usr/bin/pkill`), `kill <pid>` with someone else's PID, `docker kill`
 * of a gate's container, a gate process that left its process group (`setsid`), and, without
 * readable environments, other agents' processes and other runs' gates.
 */
import { chmodSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { logger } from "../log.js";
import { OWNER_ENV, RUN_ENV } from "./scan.js";

const PROTECTED_FILE = "protected";

export function killGuardDir(runDir: string): string {
  return join(runDir, "kill-guard");
}

const COMMON = `
owner="\${${OWNER_ENV}:-}"
guard_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)

# The real command: the first one on PATH that is not this wrapper.
real() {
  IFS=:
  for dir in $PATH; do
    [ "$dir" = "$guard_dir" ] && continue
    [ "$dir/$1" -ef "$0" ] && continue
    if [ -x "$dir/$1" ]; then
      unset IFS
      printf '%s\\n' "$dir/$1"
      return 0
    fi
  done
  unset IFS
  return 1
}

# Outside an Octoswarm agent there is nobody to scope to: behave like the real command.
if [ -z "$owner" ]; then
  if cmd=$(real "$name"); then exec "$cmd" "$@"; fi
  echo "$name: not found" >&2
  exit 127
fi

# Octoswarm's gate process groups and the orchestrator, listed by the run while they live.
protected() {
  [ -r "$guard_dir/${PROTECTED_FILE}" ] || return 1
  group=$(ps -o pgid= -p "$1" 2>/dev/null | tr -d ' ')
  grep -Eqx "p $1|g \${group:-none}" "$guard_dir/${PROTECTED_FILE}"
}

# "yes" or "no" when the process's environment can be read (whether it carries this agent's
# stamp), "unknown" when it cannot (macOS where ps -E shows no environments).
mine() {
  if [ -r "/proc/$1/environ" ]; then
    if tr '\\0' '\\n' < "/proc/$1/environ" 2>/dev/null | grep -Fqx "${OWNER_ENV}=$owner"; then echo yes; else echo no; fi
    return
  fi
  line=$(ps -E -ww -o command= -p "$1" 2>/dev/null)
  case " $line " in
    *" ${OWNER_ENV}=$owner "*) echo yes ;;
    *" ${RUN_ENV}="*) echo no ;;
    *) echo unknown ;;
  esac
}

if ! pgrep_cmd=$(real pgrep); then
  echo "$name (octoswarm): pgrep is not installed, so this agent's processes cannot be told apart from others'; nothing was signalled. Stop the processes you started by PID with kill." >&2
  exit 1
fi
tmp=$(mktemp "\${TMPDIR:-/tmp}/octoswarm-kill.XXXXXX") || exit 1
trap 'rm -f "$tmp"' EXIT

signalled=0
spared=0
# Signals every PID listed in $tmp that may be this agent's; counts the rest.
signal_mine() {
  while read -r pid; do
    [ -n "$pid" ] || continue
    [ "$pid" = "$$" ] && continue
    [ "$pid" = "$PPID" ] && continue
    if ! protected "$pid" && [ "$(mine "$pid")" != no ]; then
      if kill "-$sig" "$pid" 2>/dev/null; then
        signalled=$((signalled + 1))
        [ "$echo" = 1 ] && echo "$name: signalled $pid"
      fi
    else
      spared=$((spared + 1))
    fi
  done < "$tmp"
}

finish() {
  if [ "$spared" -gt 0 ] && [ "$quiet" != 1 ]; then
    echo "$name (octoswarm): left $spared matching process(es) alone: they were not started by this agent ($owner), for example Octoswarm's merge checks or another agent's work. Stop only processes you started, by PID." >&2
  fi
  [ "$signalled" -gt 0 ]
  exit $?
}
`;

const PKILL = `#!/bin/sh
# Octoswarm's owner-scoped pkill; see src/processes/kill-guard.ts.
name=pkill
${COMMON}
sig=TERM
echo=0
quiet=0
n=$#
i=0
while [ "$i" -lt "$n" ]; do
  arg=$1
  shift
  i=$((i + 1))
  case $arg in
    --signal) sig=$1; shift; i=$((i + 1)) ;;
    --signal=*) sig=\${arg#--signal=} ;;
    -e | --echo) echo=1 ;;
    -[0-9]* | -[A-Z][A-Z0-9][A-Z0-9]*) sig=\${arg#-} ;;
    *) set -- "$@" "$arg" ;;
  esac
done
sig=\${sig#SIG}
"$pgrep_cmd" "$@" > "$tmp"
status=$?
[ "$status" -gt 1 ] && exit "$status"
signal_mine
finish
`;

const KILLALL = `#!/bin/sh
# Octoswarm's owner-scoped killall; see src/processes/kill-guard.ts.
name=killall
${COMMON}
sig=TERM
echo=0
quiet=0
exact=-x
users=
names=
while [ "$#" -gt 0 ]; do
  case $1 in
    -s | --signal) sig=$2; shift ;;
    --signal=*) sig=\${1#--signal=} ;;
    -q | --quiet) quiet=1 ;;
    -v | --verbose) echo=1 ;;
    -r | --regexp) exact= ;;
    -u | --user) users=$2; shift ;;
    -[0-9]* | -[A-Z][A-Z0-9][A-Z0-9]*) sig=\${1#-} ;;
    -*) ;;
    *) names="$names $1" ;;
  esac
  shift
done
sig=\${sig#SIG}
if [ -z "$names" ]; then
  echo "usage: killall [-SIGNAL | -s SIGNAL] [-q] [-r] [-u user] name..." >&2
  exit 2
fi
for process in $names; do
  if [ -n "$users" ]; then "$pgrep_cmd" $exact -u "$users" -- "$process"; else "$pgrep_cmd" $exact -- "$process"; fi
done > "$tmp"
signal_mine
[ "$signalled" -eq 0 ] && [ "$spared" -eq 0 ] && [ "$quiet" != 1 ] && echo "killall: no process found" >&2
finish
`;

/** Writes the wrappers into `dir` and returns it, for the front of agents' PATH. */
export function installKillGuard(dir: string): string {
  mkdirSync(dir, { recursive: true });
  for (const [name, script] of [["pkill", PKILL], ["killall", KILLALL]] as const) {
    const path = join(dir, name);
    writeFileSync(path, script);
    chmodSync(path, 0o755);
  }
  return dir;
}

/** A run's guard: the wrappers, and the gate process groups (and orchestrator) they must spare. */
export class KillGuard {
  private readonly groups = new Map<string, number[]>();

  constructor(
    readonly dir: string,
    private readonly selfPid = process.pid,
  ) {
    installKillGuard(dir);
    this.write();
  }

  /** A gate command's shell started `pgid`, a process group of its own. */
  protect(owner: string, pgid: number): void {
    this.groups.set(owner, [...(this.groups.get(owner) ?? []), pgid]);
    this.write();
  }

  /** The gate command is over (and reaped). */
  release(owner: string): void {
    if (this.groups.delete(owner)) this.write();
  }

  private write(): void {
    const lines = [`p ${this.selfPid}`, ...[...this.groups.values()].flat().map((pgid) => `g ${pgid}`)];
    const path = join(this.dir, PROTECTED_FILE);
    try {
      writeFileSync(`${path}.tmp`, `${lines.join("\n")}\n`);
      renameSync(`${path}.tmp`, path);
    } catch (error) {
      logger.warn("Could not update the kill guard's protected list", { error: error instanceof Error ? error.message : String(error) });
    }
  }
}
