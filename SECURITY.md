# Security policy

## Reporting a vulnerability

Please report vulnerabilities privately, not in a public issue or pull request.

Use GitHub's private reporting: open the repository's **Security** tab and choose
**Report a vulnerability** ([direct link](https://github.com/hileamlakB/octoswarm/security/advisories/new)).
Include the version (`octoswarm --version`), how you run it (npm, Docker, from source), the steps
to reproduce and what an attacker gains.

You can expect an acknowledgement within a few days and a fix or a plan within two weeks for
confirmed issues. Fixed vulnerabilities are credited in the advisory and the changelog unless you
prefer otherwise.

## Supported versions

Octoswarm is pre-1.0. Security fixes go into the latest release only.

## Scope

In scope:

- the tracker and projects server (`ui`, `serve`, the tracker started by `run`): path traversal,
  answer-endpoint bypasses (Origin, Host and token checks), data exposure on the default loopback
  bind;
- starting runs from the dashboard (`serve --allow-launch`): starting, stopping or resuming a run,
  or adding a task, without the server's token or session, or from another origin; starting a run
  outside the allowed folders; any environment value or key reaching the UI or API. This is off by
  default; the model is in [docs/security.md](docs/security.md#starting-runs-from-the-dashboard);
- the per-run coordination server (MCP over loopback, per-agent credentials, lease enforcement in
  the pre-commit hook);
- key handling: Octoswarm reads keys from the environment and `.env`, passes them to agent CLIs and
  must never write them to the event log, memory, the tracker or the Docker images;
- the Docker images and the release workflow.

Out of scope, because Octoswarm delegates them by design (see [docs/security.md](docs/security.md)):

- what an agent does with the permissions its CLI grants it. Workers run their CLIs with edits and
  shell commands auto-approved; filesystem and network isolation come from the CLI's own sandbox, a
  container or a dedicated user;
- running the tracker on a non-loopback address (`--host 0.0.0.0`) without a tunnel, proxy or
  firewall in front of it;
- vulnerabilities in the agent CLIs themselves; report those to their vendors.
