# Security Policy

Newview is designed to review untrusted pull requests, forks, and multi-repository diffs locally without silently executing repository code or exposing credentials. We take security issues across the CLI, Local Review Hub, Git execution layer, schemas, and release pipeline seriously.

## Supported Versions

| Version | Supported | Notes |
| :--- | :---: | :--- |
| `0.1.x` (`main`) | Yes | Active v1 specification, `@newview/cli`, and Local Review Hub |
| `< 0.1.0` | No | Pre-release prototypes and retired editor extension builds |

## Reporting a Vulnerability Privately

**Do not open a public GitHub issue or pull request for suspected security vulnerabilities.**

Please report vulnerabilities privately through **[GitHub Private Vulnerability Reporting](https://github.com/aKnaupp/Newview-OSS/security/advisories/new)** (**Security** tab → **Report a vulnerability**).

Include:
1. Affected version or commit SHA and operating system (`Linux`, `macOS`, or `Windows`).
2. Affected component (`@newview/cli` Hub HTTP/SSE server, `@newview/git` process/path confinement, `@newview/core` YAML/secret scanner, skills, or CI/release workflows).
3. Minimal reproduction steps using **synthetic** tokens/data only (never include live credentials; revoke any accidentally exposed secret with its issuer immediately).
4. Concrete security impact (for example: arbitrary command execution in Read-only mode, path confinement escape via symlink/traversal, cross-origin loopback request forgery, or credential redaction bypass).

If GitHub Private Vulnerability Reporting is unavailable on a mirror, open a minimal inquiry asking only *"How can I reach the security maintainer privately?"* without sharing technical details until a private channel is established.

### Response & Coordinated Disclosure SLA

| Stage | Target Timeline |
| :--- | :--- |
| Initial acknowledgment | Within **72 hours** |
| Triage, severity assessment & reproduction | Within **7 calendar days** |
| Fix validation, advisory draft & coordinated disclosure | Within **90 calendar days** (sooner for critical RCE/auth/confinement issues) |

We credit reporters in published GitHub Security Advisories unless anonymity is requested.

## Security Architecture & Trust Model Summary

### 1. Git Execution & Path Confinement (`@newview/git`, `@newview/engine`)
- **Zero shell interpolation:** Git binaries are resolved strictly (`NoDefaultCurrentDirectoryInExePath=1` on Windows) and spawned as argument arrays with `shell: false`, `--no-replace-objects`, `--no-ext-diff`, `--no-textconv`, `GIT_CONFIG_NOSYSTEM=1`, `GIT_CONFIG_GLOBAL=/dev/null`, `GIT_NO_LAZY_FETCH=1`, leading-`-` ref rejection, and `--end-of-options` / `--` path separation.
- **Three explicit safety profiles:**
  - **Profile A (Stored Git objects only):** Default for `check`, `diff`, `outline`, `index`, CI, and Read-only Hub sessions. Never executes repository hooks, clean/smudge filters, or fsmonitor helpers.
  - **Profile B (Read-only working-tree probes):** Uses `GIT_OPTIONAL_LOCKS=0` and fail-closed `realpathSync` confinement rejecting symlinks and `..` traversal beneath the repository root.
  - **Profile C (Authorized local actions):** Checkout switching, `git hash-object` clean filters (`--trust-filters`), `Test locally` setup recipes, and Local Workbench commands run **only** after explicit per-repository trust and 2-phase confirmation.

### 2. Local Review Hub Loopback & Origin Defense (`newview hub` / `newview review`)
- **Strict loopback & DNS-rebinding defense:** Binds exclusively to `127.0.0.1` (non-loopback `--host` exits with code `2`). Every request must carry the exact `Host: 127.0.0.1:<port>` header (`localhost:<port>` and foreign hosts return `403`), `Cross-Origin-Resource-Policy: same-origin`, and a restrictive `Content-Security-Policy` (`default-src 'none'`; zero `dangerouslySetInnerHTML`; inert link badges in Markdown previews).
- **Three-class HTTP authentication:**
  1. *Static assets & HMAC `/api/health`:* Confined bundle assets and `HMAC-SHA256(instanceToken, nonce:pid:port)` liveness probes.
  2. *Browser API:* Single-use `#auth=<code>` URL fragment immediately stripped via `history.replaceState` and exchanged for an origin-scoped Bearer token (`credentials: 'omit'`, zero cookies). Browser `POST` mutations unconditionally require matching `Origin` and `Sec-Fetch-Site: same-origin`.
  3. *CLI Control API (`/api/open`, `/api/shutdown`):* Authenticated via `0o600` per-user `hub.json` `instanceToken` and rejects **any** request carrying a browser `Origin` or `Sec-Fetch-Site` header (`403`).
- **Read-only default & generation-fenced 2-phase confirmations:** Repositories open **Read-only** by default. Every mutating or command-executing operation requires a single-use, 120s-TTL confirmation token (`POST /api/confirm`) bound to session generation and SHA-256 file/script/artifact digests to prevent TOCTOU swaps. Local Workbench parameters are passed strictly via `NEWVIEW_ACTION_PARAM_*` environment variables and never shell-interpolated.

### 3. Credential Detection & Copy/Log Redaction (`@newview/core`)
- Guides are scanned across both raw UTF-8 source (including YAML comments) and decoded AST scalars for provider tokens (GitHub, GitLab, AWS, Slack, OpenAI, Anthropic, Google, Stripe, npm, PyPI), `Bearer` tokens, URI credentials, PEM private keys, and high-entropy secret assignments (`secret.detected`).
- Copied AI context (`YAML` / `TOON`) and streaming local-runner logs redact matched secrets to `[REDACTED]` before leaving memory, including across chunk boundaries. Normative rules are specified in [spec/v1/SECURITY.md](spec/v1/SECURITY.md).

### 4. Supply Chain & Release Isolation
- `@newview/cli` ships as a self-contained tarball with **zero** runtime `dependencies`, **zero** native `.node` addons, and 100% OSI-approved permissive SPDX third-party notices verified by `scripts/verify-hub-bundle.mjs`.
- Tagged releases build in an unprivileged `build` job and publish from an isolated `attest-publish` job (`environment: release`) that never executes repository lifecycle scripts, mints GitHub build provenance attestations, and publishes via npm OIDC Trusted Publishing.
