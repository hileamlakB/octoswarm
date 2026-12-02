# Deployment

Octoswarm runs anywhere Node.js and git run. This page covers the two Docker images, Docker
Compose, and running on a remote server (a cloud VM such as an EC2 instance) that you watch through
an SSH tunnel.

- [Docker images](#docker-images)
- [Dashboard in Docker](#dashboard-in-docker)
- [Runs in Docker](#runs-in-docker)
- [Docker Compose](#docker-compose)
- [Remote server](#remote-server)
- [Binding and exposure](#binding-and-exposure)
- [Building the images](#building-the-images)

## Docker images

| Image | Contents | Use it for |
| --- | --- | --- |
| `ghcr.io/hileamlakb/octoswarm` (`latest`, `<version>`) | Octoswarm on Node.js Alpine, git | `octoswarm serve`: a read-only dashboard over mounted project folders |
| `ghcr.io/hileamlakb/octoswarm:full` (`<version>-full`) | Octoswarm on Node.js Debian, git, ripgrep, Claude Code, Codex (Gemini CLI, OpenCode and Cursor CLI optional at build time) | `octoswarm run` inside the container, on a mounted repository |

The images are not published to GHCR yet. Until they are, build them locally (see
[building the images](#building-the-images)) and use your local tags in place of the
`ghcr.io/...` names below.

Both images run as the unprivileged `node` user (uid 1000), use `tini` as init, set
`ENTRYPOINT ["octoswarm"]`, listen on port 4317 and have a healthcheck on `/api/info`. Neither
contains API keys or CLI logins; you pass them at run time.

## Dashboard in docker

Like [Dozzle](https://dozzle.dev) for logs, the default image is a dashboard you point at folders:

```sh
docker run -d --name octoswarm \
  -p 4317:4317 \
  -v /srv/projects:/projects:ro \
  ghcr.io/hileamlakb/octoswarm serve --root /projects
```

Open `http://localhost:4317`. Every project one level under `/srv/projects` appears, including ones
created later. Add more folders with more `-v` mounts and `--root` flags, or mount single projects
and list them as arguments (`serve /projects/api /projects/web`).

- **Read-only.** The image sets `OCTOSWARM_READ_ONLY=1`, so the dashboard never accepts answers,
  and the `:ro` mount means it cannot write to your projects. To answer blockers from this
  dashboard, mount the folders read-write and pass `-e OCTOSWARM_READ_ONLY=0`; answers then work
  only from a browser on the host's loopback (see [binding](#binding-and-exposure)).
- **Who can see it.** `-p 4317:4317` publishes the port on every interface of the host, and the
  dashboard shows goals, plans, agent transcripts and logs. On a shared or public machine, publish
  it on loopback (`-p 127.0.0.1:4317:4317`) and use an SSH tunnel, or put an authenticating proxy
  in front.
- **git.** Commit history in project pages comes from `git log` in the container. The image trusts
  every mounted repository (`safe.directory=*`) because it only reads them.
- **Port.** The container listens on 4317 (`OCTOSWARM_PORT`). Map any host port to it.

## Runs in Docker

The `full` image runs Octoswarm and the agent CLIs inside the container, against a repository you
mount at `/repo`. The container is the agents' sandbox: they can change only what you mount.

```sh
cd ~/work/my-project
docker run --rm -it \
  -v "$PWD":/repo \
  --env-file .env \
  -p 127.0.0.1:4317:4317 \
  ghcr.io/hileamlakb/octoswarm:full run "Add integration tests for the API"
```

Open `http://localhost:4317` for the tracker. Other commands work the same way: `doctor`,
`status`, `resume`, `answer`, `ui`.

- **Keys.** Pass API keys at run time with `--env-file` or `-e NAME`. Octoswarm also reads
  `/repo/.env` by default. Copy [`.env.example`](../.env.example) to start. Keys are never baked
  into the image.
- **CLI logins instead of keys.** Mount the CLI's config directory, for example
  `-v ~/.codex:/home/node/.codex` or `-v ~/.claude:/home/node/.claude`. The CLIs may write
  refreshed tokens there.
- **Codex sandbox.** Codex's bubblewrap sandbox cannot start inside a standard container, so the
  image sets `OCTOSWARM_CODEX_SANDBOX=bypass`. Codex agents then run without their own sandbox,
  inside the container's. See [security](security.md#the-codex-sandbox-bypass).
- **git identity.** Pass `-e GIT_AUTHOR_NAME=... -e GIT_AUTHOR_EMAIL=... -e GIT_COMMITTER_NAME=...
  -e GIT_COMMITTER_EMAIL=...` or mount `~/.gitconfig:/home/node/.gitconfig:ro`. Otherwise a run sets
  a repo-local `Octoswarm <octoswarm@localhost>` identity.
- **File ownership.** The container user is uid 1000. On Linux, if your repository belongs to
  another uid, run with `--user "$(id -u):$(id -g)" -e HOME=/tmp` so files stay yours (Docker
  Desktop on macOS and Windows maps ownership for you).
- **Pushing.** With `--push`, git needs credentials in the container: mount an SSH agent socket or a
  deploy key, or use an HTTPS token in the remote URL.
- **Interactive or detached.** With `-it`, the tracker keeps serving after the run until Ctrl-C.
  Detached (`-d`) runs end the container when the run ends; use `docker logs -f` to follow, and
  `octoswarm ui` in another container (or on the host) to view the finished run.
- **Stopping.** `docker stop` sends SIGTERM, which starts a graceful stop; give it time with
  `--stop-timeout 600` (or Compose `stop_grace_period`). A run killed anyway resumes with
  `octoswarm resume`.
- **Optional CLIs.** Build with `--build-arg INSTALL_GEMINI=true`, `INSTALL_OPENCODE=true` or
  `INSTALL_CURSOR=true` (see [building](#building-the-images)).

## Docker Compose

[`docker-compose.yml`](../docker-compose.yml) has both:

```sh
# dashboard over every project in /srv/projects, on http://localhost:4317
PROJECTS_DIR=/srv/projects docker compose up -d dashboard

# a run on ~/work/api, tracker on http://localhost:4318
REPO_DIR=~/work/api docker compose run --rm --service-ports run run "Add integration tests"
```

Both publish their ports on the host's loopback only.

## Remote server

Long runs are easier on a machine that stays on. A small cloud VM works; Octoswarm itself is light,
and the agent CLIs set the requirements.

1. **Prepare the server.** Install Node.js 22+, git and the agent CLIs you want, as an
   unprivileged user. Log the CLIs in or put keys in the repository's `.env` (mode `600`, never
   committed). Install Octoswarm: `npm install -g octoswarm`.
2. **Check it.** `octoswarm doctor` in the repository. On Ubuntu 24.04, Codex's sandbox may fail
   to start; see [troubleshooting](troubleshooting.md#codex-bwrap-loopback-failed-rtm_newaddr).
3. **Start the run in something that survives logout**, such as tmux:

   ```sh
   tmux new -s octoswarm
   octoswarm run "<goal>" --push      # --push also saves work in progress to origin
   # detach with Ctrl-b d; reattach with: tmux attach -t octoswarm
   ```

   If the server reboots or the process dies, `octoswarm resume` continues the run.
4. **Watch from your laptop through an SSH tunnel.** The tracker binds to the server's loopback,
   so nothing is exposed:

   ```sh
   ssh -N -L 4317:127.0.0.1:4317 user@your-server
   # then open http://localhost:4317 on your laptop
   ```

   Answers work through the tunnel, because the browser talks to `localhost`.
5. **One dashboard for every project on the server.** Run `octoswarm serve` there (port 4318) and
   tunnel that port, or run the dashboard image:

   ```sh
   # on the server
   octoswarm serve --root ~/work
   # on your laptop
   ssh -N -L 4318:127.0.0.1:4318 user@your-server
   ```

To keep `serve` running across reboots, use the dashboard container with `--restart
unless-stopped`, or a systemd user service that runs `octoswarm serve --root <dir>`.

### Deploying a checkout with `scripts/deploy-remote.sh`

To run a specific commit of Octoswarm from source on a server (for example a dashboard built from
your fork), `scripts/deploy-remote.sh` deploys it over SSH and runs it in a tmux session:

```sh
scripts/deploy-remote.sh --host ubuntu@203.0.113.7 --key ~/.ssh/deploy.pem \
  --target /srv/octoswarm/dashboard --tmux dash --port 4318 \
  --command 'node dist/cli.js serve --root /srv/projects --port 4318 --no-registry'
```

1. It exports the commit (`--ref`, default `HEAD`) with `git archive`, so uncommitted changes are
   never shipped, and refuses to continue unless the export contains `package.json` and `src/`.
2. It `rsync`s the export into `<target>/releases/<sha>/` and builds it there (`--build`, default
   `pnpm install --frozen-lockfile && pnpm run build`). The running service is untouched until the
   build succeeds.
3. It points `<target>/current` at the new release with an atomic rename, restarts the tmux
   session, and waits up to `--health-timeout` seconds (default 60) for HTTP 200 from
   `127.0.0.1:<port><health-path>`.
4. If the check fails, it points `current` back at the previous release, restarts it, and exits
   non-zero.

Deploying the commit that is already live does nothing unless `--force` is given. Releases beyond
`--keep` (default 5) are removed, never the live or previous one. `--dry-run` runs the export and
checks and prints the plan without contacting the host.

## Binding and exposure

The tracker binds to `127.0.0.1` unless told otherwise (`--host`, `OCTOSWARM_HOST`). A container
must bind `0.0.0.0` to be reachable through a published port, so both images set
`OCTOSWARM_HOST=0.0.0.0`. What stays protected:

- Answers (the only write the UI can make) require the request's Host and Origin to be a loopback
  name and the per-launch token, which `/api/info` hands out only to requests addressed to
  loopback. A browser on the host reaching `http://localhost:4317` can answer; a browser reaching
  the server by its IP or a domain name cannot.
- These checks stop browsers, not other programs. Anything that can reach the port directly can
  read run data and, unless the tracker is read-only, post answers. Octoswarm logs a warning when
  it binds beyond loopback.

So: publish container ports on `127.0.0.1`, reach remote machines through SSH tunnels, use
`--read-only` for dashboards, and put an authenticating reverse proxy in front if you must expose
a tracker on a network. More in [security](security.md).

## Building the images

```sh
docker build -t octoswarm .                                  # dashboard (default target)
docker build --target full -t octoswarm:full .               # Claude Code and Codex
docker build --target full -t octoswarm:full \
  --build-arg INSTALL_GEMINI=true \
  --build-arg INSTALL_OPENCODE=true \
  --build-arg INSTALL_CURSOR=true .                          # every backend
```

Pin CLI versions with `--build-arg CLAUDE_CODE_VERSION=<v>`, `CODEX_VERSION`, `GEMINI_VERSION` and
`OPENCODE_VERSION` (default `latest`), and Node.js with `NODE_VERSION` (default 22). The `full`
image is large (about 1.5 GB) because the Claude Code and Codex CLIs ship native binaries; the
dashboard image is a few hundred MB, mostly Node.js.
