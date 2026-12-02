# syntax=docker/dockerfile:1.7
#
# Two images from one file:
#
#   dashboard (default)  octoswarm serve: a read-only view of mounted project folders
#     docker build -t octoswarm .
#     docker run -d -p 4317:4317 -v /srv/projects:/projects:ro octoswarm serve --root /projects
#
#   full                 git, Node and the agent CLIs, to run `octoswarm run` in the container
#     docker build --target full -t octoswarm:full .
#     docker run --rm -it -v "$PWD":/repo --env-file .env -p 127.0.0.1:4317:4317 octoswarm:full run "<goal>"
#
# No keys or CLI logins are ever baked into either image: pass them at run time.

ARG NODE_VERSION=22
ARG PNPM_VERSION=11.23.0

# ---------------------------------------------------------------------------
# build: compile the CLI and the tracker UI
# ---------------------------------------------------------------------------
FROM node:${NODE_VERSION}-bookworm-slim AS build
ARG PNPM_VERSION
WORKDIR /src
RUN npm install -g pnpm@${PNPM_VERSION} && npm cache clean --force
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile
COPY tsconfig.json tsconfig.ui.json vite.config.ts ./
COPY src ./src
COPY ui ./ui
RUN pnpm build

# ---------------------------------------------------------------------------
# deps: production dependencies only (pure JavaScript, so they run on Alpine too)
# ---------------------------------------------------------------------------
FROM node:${NODE_VERSION}-bookworm-slim AS deps
ARG PNPM_VERSION
WORKDIR /app
RUN npm install -g pnpm@${PNPM_VERSION} && npm cache clean --force
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --prod --frozen-lockfile --ignore-scripts

# ---------------------------------------------------------------------------
# app: the files every image ships, assembled once
# ---------------------------------------------------------------------------
FROM scratch AS app
COPY --from=deps /app/node_modules /app/node_modules
COPY --from=build /src/dist /app/dist
COPY package.json LICENSE NOTICE THIRD_PARTY_NOTICES.md /app/
COPY prompts /app/prompts
COPY examples /app/examples

# ---------------------------------------------------------------------------
# full: run Octoswarm inside the container with Claude Code and Codex
#   build args: INSTALL_GEMINI, INSTALL_OPENCODE, INSTALL_CURSOR (true/false) and *_VERSION pins
# ---------------------------------------------------------------------------
FROM node:${NODE_VERSION}-bookworm-slim AS full
ARG CLAUDE_CODE_VERSION=latest
ARG CODEX_VERSION=latest
ARG INSTALL_GEMINI=false
ARG GEMINI_VERSION=latest
ARG INSTALL_OPENCODE=false
ARG OPENCODE_VERSION=latest
ARG INSTALL_CURSOR=false
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl git openssh-client procps ripgrep tini \
 && rm -rf /var/lib/apt/lists/* \
 && git config --system --add safe.directory '*'
# The --version checks fail the layer when a release is installed before its platform binary is
# published, so a build cache never keeps a CLI that cannot start.
RUN packages="@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION} @openai/codex@${CODEX_VERSION}"; \
    if [ "$INSTALL_GEMINI" = "true" ]; then packages="$packages @google/gemini-cli@${GEMINI_VERSION}"; fi; \
    if [ "$INSTALL_OPENCODE" = "true" ]; then packages="$packages opencode-ai@${OPENCODE_VERSION}"; fi; \
    npm install -g $packages && npm cache clean --force \
 && claude --version && codex --version
COPY --from=app /app /app
RUN ln -s /app/dist/cli.js /usr/local/bin/octoswarm && chmod +x /app/dist/cli.js \
 && mkdir -p /repo && chown node:node /repo
USER node
RUN if [ "$INSTALL_CURSOR" = "true" ]; then curl -fsSL https://cursor.com/install | bash; fi
ENV HOME=/home/node \
    PATH=/home/node/.local/bin:$PATH \
    NODE_ENV=production \
    OCTOSWARM_HOST=0.0.0.0 \
    OCTOSWARM_PORT=4317 \
    OCTOSWARM_CODEX_SANDBOX=bypass
WORKDIR /repo
EXPOSE 4317
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.OCTOSWARM_PORT||4317)+'/api/info').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
ENTRYPOINT ["/usr/bin/tini", "--", "octoswarm"]
CMD ["--help"]

# ---------------------------------------------------------------------------
# dashboard (default, last stage): octoswarm serve over mounted folders, read-only
# ---------------------------------------------------------------------------
FROM node:${NODE_VERSION}-alpine AS dashboard
RUN apk add --no-cache git tini \
 && git config --system --add safe.directory '*'
COPY --from=app /app /app
RUN ln -s /app/dist/cli.js /usr/local/bin/octoswarm && chmod +x /app/dist/cli.js \
 && mkdir -p /projects
USER node
ENV NODE_ENV=production \
    OCTOSWARM_HOST=0.0.0.0 \
    OCTOSWARM_PORT=4317 \
    OCTOSWARM_READ_ONLY=1
EXPOSE 4317
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -q -O /dev/null "http://127.0.0.1:${OCTOSWARM_PORT}/api/info" || exit 1
ENTRYPOINT ["/sbin/tini", "--", "octoswarm"]
CMD ["serve", "--root", "/projects"]
