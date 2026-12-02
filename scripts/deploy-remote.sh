#!/usr/bin/env bash
# Deploys one commit of this repository to a remote host and runs it in a tmux session.
#
#   scripts/deploy-remote.sh --host ubuntu@203.0.113.7 --key ~/.ssh/deploy.pem \
#     --target /srv/octoswarm/dashboard --tmux dash --port 4318 \
#     --command 'node dist/cli.js serve --root /srv/projects --port 4318 --no-registry'
#
# Steps, each one only after the previous one succeeded:
#   1. export the commit with `git archive` into a temp dir (uncommitted changes are never shipped);
#   2. verify the export is non-empty and contains package.json and src/;
#   3. rsync --delete the export into <target>/releases/<sha>/ (node_modules/ and dist/ are kept);
#   4. build it remotely (--build, default: pnpm install --frozen-lockfile && pnpm run build);
#   5. atomically point <target>/current at releases/<sha>;
#   6. restart the tmux session with --command from <target>/current;
#   7. wait for HTTP 200 on 127.0.0.1:<port><health-path>; if it never comes, point current back,
#      restart the previous release and exit non-zero.
#
# --dry-run runs steps 1-2 and prints the plan without contacting the host.
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: scripts/deploy-remote.sh --host USER@HOST --key KEYFILE --target DIR --tmux NAME --port PORT --command CMD [options]

Required:
  --host USER@HOST       ssh destination
  --key FILE             ssh private key (passed to ssh -i; never read or printed)
  --target DIR           absolute remote directory; releases go to DIR/releases/<sha>, DIR/current links the live one
  --tmux NAME            tmux session to (re)start
  --port PORT            loopback port the service listens on, used for the health check
  --command CMD          command run inside the tmux session, from DIR/current

Options:
  --ref REF              commit to deploy (default: HEAD)
  --repo DIR             repository to export (default: the git repository containing the current directory)
  --build CMD            remote build command (default: pnpm install --frozen-lockfile && pnpm run build)
  --health-path PATH     path to GET for the health check (default: /)
  --health-timeout SECS  how long to wait for HTTP 200 (default: 60)
  --keep N               releases to keep, besides the live and previous ones (default: 5)
  --force                rebuild and restart even if the commit is already live
  --dry-run              export and verify locally, print the plan, touch nothing remote
  -h, --help             show this help
EOF
}

die() {
  echo "deploy-remote: $*" >&2
  exit 1
}

host="" key="" target="" tmux_name="" port="" command="" ref="HEAD" repo="" force=0 dry_run=0
build="pnpm install --frozen-lockfile && pnpm run build"
health_path="/" health_timeout=60 keep=5

need_value() {
  [ $# -ge 2 ] && [ -n "$2" ] || die "$1 needs a value"
}

while [ $# -gt 0 ]; do
  case "$1" in
    --host) need_value "$@"; host="$2"; shift 2 ;;
    --key) need_value "$@"; key="$2"; shift 2 ;;
    --target) need_value "$@"; target="$2"; shift 2 ;;
    --tmux) need_value "$@"; tmux_name="$2"; shift 2 ;;
    --port) need_value "$@"; port="$2"; shift 2 ;;
    --command) need_value "$@"; command="$2"; shift 2 ;;
    --ref) need_value "$@"; ref="$2"; shift 2 ;;
    --repo) need_value "$@"; repo="$2"; shift 2 ;;
    --build) need_value "$@"; build="$2"; shift 2 ;;
    --health-path) need_value "$@"; health_path="$2"; shift 2 ;;
    --health-timeout) need_value "$@"; health_timeout="$2"; shift 2 ;;
    --keep) need_value "$@"; keep="$2"; shift 2 ;;
    --force) force=1; shift ;;
    --dry-run) dry_run=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) usage >&2; die "unknown argument: $1" ;;
  esac
done

missing=""
for pair in "host:$host" "key:$key" "target:$target" "tmux:$tmux_name" "port:$port" "command:$command"; do
  [ -n "${pair#*:}" ] || missing="$missing --${pair%%:*}"
done
[ -z "$missing" ] || { usage >&2; die "missing required option(s):$missing"; }

case "$port" in ''|*[!0-9]*) die "--port must be a number, got '$port'" ;; esac
[ "$port" -ge 1 ] && [ "$port" -le 65535 ] || die "--port must be between 1 and 65535"
case "$health_timeout" in ''|*[!0-9]*) die "--health-timeout must be a whole number of seconds" ;; esac
case "$keep" in ''|*[!0-9]*) die "--keep must be a whole number" ;; esac
case "$tmux_name" in *[!A-Za-z0-9_-]*) die "--tmux may only contain letters, digits, '-' and '_'" ;; esac
case "$health_path" in /*) ;; *) die "--health-path must start with /" ;; esac
case "$target" in
  /*) ;;
  *) die "--target must be an absolute path" ;;
esac
case "$target" in
  *[!A-Za-z0-9_./-]*|*/../*|*/..|*/./*|*/.) die "--target must be a plain path (letters, digits, '_', '-', '.', '/')" ;;
esac
target="${target%/}"
depth=$(printf '%s' "$target" | tr -cd '/' | wc -c | tr -d ' ')
[ "$depth" -ge 2 ] || die "--target '$target' is too close to / (need at least two levels, e.g. /srv/app)"
[ "$dry_run" = 1 ] || [ -f "$key" ] || die "--key file not found: $key"

if [ -z "$repo" ]; then
  repo=$(git rev-parse --show-toplevel 2>/dev/null) || die "not inside a git repository (use --repo)"
fi
sha=$(git -C "$repo" rev-parse --verify --quiet "$ref^{commit}") || die "cannot resolve '$ref' to a commit in $repo"
short=${sha:0:12}
if [ -n "$(git -C "$repo" status --porcelain 2>/dev/null)" ]; then
  echo "deploy-remote: note: the working tree has uncommitted changes; only commit $short is deployed"
fi

workdir=$(mktemp -d "${TMPDIR:-/tmp}/deploy-remote.XXXXXX")
trap 'rm -rf "$workdir"' EXIT
export_dir="$workdir/export"
mkdir "$export_dir"

echo "deploy-remote: exporting $short from $repo"
git -C "$repo" archive --format=tar "$sha" | tar -x -C "$export_dir" || die "git archive of $short failed"

# The export is the rsync --delete source; an empty or wrong tree would wipe the release.
verify_export() {
  local dir="$1"
  [ -n "$(ls -A "$dir")" ] || die "export of $short is empty; refusing to deploy"
  [ -f "$dir/package.json" ] || die "export of $short has no package.json; refusing to deploy"
  [ -d "$dir/src" ] || die "export of $short has no src/ directory; refusing to deploy"
  [ -n "$(ls -A "$dir/src")" ] || die "export of $short has an empty src/ directory; refusing to deploy"
}
verify_export "$export_dir"
file_count=$(find "$export_dir" -type f | wc -l | tr -d ' ')
echo "deploy-remote: export checks passed ($file_count files, package.json and src/ present)"
printf '%s\n' "$sha" > "$export_dir/DEPLOYED_COMMIT"

release="$target/releases/$sha"
ssh_opts=(-i "$key" -o BatchMode=yes -o StrictHostKeyChecking=accept-new -o ConnectTimeout=20 -o LogLevel=ERROR)
rsync_cmd=(rsync -az --delete --exclude /node_modules/ --exclude /dist/ -e "ssh ${ssh_opts[*]}" "$export_dir/" "$host:$release/")

# Values reach the remote shell as %q-quoted assignments, so --command and --build pass through intact.
remote_vars() {
  printf 'TARGET=%q\nSHA=%q\nTMUX_NAME=%q\nPORT=%q\nRUN_COMMAND=%q\nBUILD_COMMAND=%q\nHEALTH_PATH=%q\nHEALTH_TIMEOUT=%q\nKEEP=%q\nFORCE=%q\n' \
    "$target" "$sha" "$tmux_name" "$port" "$command" "$build" "$health_path" "$health_timeout" "$keep" "$force"
}

remote_preflight() {
  cat <<'EOF'
set -euo pipefail
mkdir -p "$TARGET/releases"
if [ -e "$TARGET/current" ] && [ ! -L "$TARGET/current" ]; then
  echo "remote: $TARGET/current exists and is not a symlink; refusing to replace it" >&2
  exit 1
fi
live=$(readlink "$TARGET/current" 2>/dev/null || true)
if [ "$live" = "releases/$SHA" ] && [ "$FORCE" != 1 ]; then
  echo "ALREADY_LIVE"
fi
EOF
}

# The body is one brace group so bash parses all of it before running anything; children read
# /dev/null, never the rest of the script on stdin.
remote_deploy() {
  cat <<'EOF'
{
set -euo pipefail
export COREPACK_ENABLE_DOWNLOAD_PROMPT=0 CI=true
release="releases/$SHA"
cd "$TARGET"

previous=$(readlink current 2>/dev/null || true)
previous_dir=""
if [ -n "$previous" ]; then
  previous_dir="$TARGET/$previous"
elif tmux has-session -t "=$TMUX_NAME" 2>/dev/null; then
  previous_dir=$(tmux display-message -p -t "=$TMUX_NAME:" '#{pane_current_path}' 2>/dev/null || true)
fi

echo "remote: building $release"
(cd "$release" && bash -c "$BUILD_COMMAND" </dev/null)

http_ok() {
  [ "$(curl -s -o /dev/null -m 5 -w '%{http_code}' "http://127.0.0.1:$PORT$HEALTH_PATH" || true)" = 200 ]
}

port_free() {
  ! curl -s -o /dev/null -m 2 "http://127.0.0.1:$PORT/" 2>/dev/null
}

start_session() {
  local dir="$1" cmd="$2"
  if tmux has-session -t "=$TMUX_NAME" 2>/dev/null; then
    tmux kill-session -t "=$TMUX_NAME"
  fi
  for _ in $(seq 1 20); do port_free && break; sleep 0.5; done
  port_free || { echo "remote: port $PORT is still answering after stopping $TMUX_NAME" >&2; return 1; }
  tmux new-session -d -s "$TMUX_NAME" -c "$dir" "$cmd" </dev/null
}

healthy() {
  local deadline=$((SECONDS + HEALTH_TIMEOUT))
  while [ "$SECONDS" -lt "$deadline" ]; do
    if http_ok; then
      sleep 2
      tmux has-session -t "=$TMUX_NAME" 2>/dev/null && http_ok && return 0
    fi
    sleep 1
  done
  return 1
}

swap_current() {
  ln -sfn "$1" current.next
  mv -T current.next current
}

previous_command="$RUN_COMMAND"
if [ -n "$previous_dir" ] && [ -f "$previous_dir/.deploy-command" ]; then
  previous_command=$(cat "$previous_dir/.deploy-command")
fi
printf '%s' "$RUN_COMMAND" > "$release/.deploy-command"

swap_current "$release"
echo "remote: current -> $release"

if start_session "$TARGET/current" "$RUN_COMMAND" && healthy; then
  echo "remote: healthy: HTTP 200 from 127.0.0.1:$PORT$HEALTH_PATH"
  kept=0
  for dir in $(ls -1t releases); do
    case "$dir" in "$SHA"|"${previous#releases/}") continue ;; esac
    kept=$((kept + 1))
    [ "$kept" -le "$KEEP" ] || rm -rf "releases/$dir"
  done
  exit 0
fi

echo "remote: health check failed for $release; rolling back" >&2
if [ -n "$previous" ]; then
  swap_current "$previous"
  echo "remote: current -> $previous" >&2
else
  rm -f current
fi
if [ -n "$previous_dir" ] && start_session "$previous_dir" "$previous_command" && healthy; then
  echo "remote: rolled back to $previous_dir and it is healthy" >&2
else
  echo "remote: rollback did not come up healthy; inspect tmux session $TMUX_NAME" >&2
fi
exit 1
}
EOF
}

if [ "$dry_run" = 1 ]; then
  echo "deploy-remote: dry run, nothing sent to $host"
  echo "  release:  $release"
  echo "  rsync:    ${rsync_cmd[*]}"
  echo "  build:    $build"
  echo "  swap:     $target/current -> releases/$sha"
  echo "  restart:  tmux session '$tmux_name' in $target/current: $command"
  echo "  health:   HTTP 200 from 127.0.0.1:$port$health_path within ${health_timeout}s, else roll back"
  exit 0
fi

echo "deploy-remote: preflight on $host"
preflight=$({ remote_vars; remote_preflight; } | ssh "${ssh_opts[@]}" "$host" bash -s) || die "remote preflight failed"
if [ "$preflight" = "ALREADY_LIVE" ]; then
  echo "deploy-remote: $short is already live in $target (use --force to rebuild and restart)"
  exit 0
fi

echo "deploy-remote: syncing $file_count files to $host:$release"
"${rsync_cmd[@]}" || die "rsync failed"

echo "deploy-remote: building and switching on $host"
{ remote_vars; remote_deploy; } | ssh "${ssh_opts[@]}" "$host" bash -s || die "deploy of $short failed (see messages above)"
echo "deploy-remote: $short is live in $target (tmux '$tmux_name', port $port)"
