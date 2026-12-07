# Agent-steward

Agent-steward records subscription quota snapshots and assesses stopped agents. `stop check` assesses a user-prepared observation but does not send input. The bundled Herdr adapter is opt-in and can handle recovery and approval when separately enabled. Model selection belongs to Semantic Router, configured outside Steward.

See the [release notes](RELEASE_NOTES.md) for unreleased changes and published alpha history.

## Install and run

The Nix flake provides the pinned Bun development shell, a packaged executable with its runtime dependencies, and the default app:

```sh
nix develop path:.
bun install --frozen-lockfile --ignore-scripts
bun run build
bun test
bun run typecheck
bun run lint
bun run format:check
nix build path:.#agent-steward --no-update-lock-file
nix run path:. --no-update-lock-file -- --help
nix flake check path:. --no-update-lock-file
```

`bun run lint` runs Oxlint on `src` and `tests`; `bun run format:check` checks those files with Oxfmt. Run `bun run format` to apply formatting. TypeScript validation remains in `bun run typecheck`.

Package builds run the core test allowlist in `tests/package-checks.sh`, typecheck, lint, formatting, and a compiled CLI help smoke test. They do not run the full process, socket, PTY, lease-contention, or shutdown suites. To run the complete source test suite in its own offline Nix check:

```sh
system=$(nix eval --impure --raw --expr builtins.currentSystem)
nix build "path:.#checks.${system}.full-suite" --no-update-lock-file --no-link --max-jobs 1 -L
```

`nix flake check` includes that full-suite check and the existing installed-package checks. Native CI runs the full-suite Nix check separately before the remaining flake checks, with one Nix build job at a time; a failure still fails the native job. Keep the native CI status required for merges and releases. A successful package build alone does not certify integration behavior, and this split does not resolve the outstanding timing-sensitive failures or change runtime safety checks.

The package installs `result/bin/agent-steward` and `result/bin/agent-steward-herdr-adapter`, bundles the skill at `share/agent-steward/skills/agent-steward/SKILL.md`, and ships the disabled Herdr recovery plugin at `share/agent-steward/herdr-plugins/`. Both wrappers use the package-local Bun runtime. The TypeScript sources compile to `lib/agent-steward/dist/src/**/*.js`; the wrappers run that JavaScript with Bun. Source and emitted files retain Bun-compatible `node:` API imports, so a separate Node executable is not required. Offline checks do not need credentials, agent executables, user configuration, or live Jev access.

### Unreleased platform support

This development flake exports packages, the default app, a development shell,
and core/full-suite/installed checks for `x86_64-linux`, `aarch64-linux`
and `aarch64-darwin`. Release `v0.1.0-alpha.8` is validated for x86_64-linux only;
aarch64-linux and Darwin native validation remain outstanding. The published
`v0.1.0-alpha.3` tag is unchanged. Portable packaging is unreleased and is not a
cross-platform runtime claim for either alpha.

Export/evaluation is not native validation. The native CI matrix checks the
runner architecture and runs the complete frozen Bun and Nix gates on each
platform. Three-platform validation is established only when all three native
jobs for the reviewed revision pass; unavailable builders or failed native
observations remain verification gaps. Packaging tests use synthetic inputs and
fake native/Herdr boundaries; they do not certify live Herdr supervision or
real AGY quota collection. Installing the bundled adapter does not activate it.

The standalone skill is [`skills/agent-steward/SKILL.md`](skills/agent-steward/SKILL.md). If a harness supports skills, a user may manually copy or link it into a skills directory selected for that harness. For example, after choosing a destination, set `SKILLS_DIR` to that user-selected directory and run:

```sh
mkdir -p "$SKILLS_DIR/agent-steward"
cp skills/agent-steward/SKILL.md "$SKILLS_DIR/agent-steward/SKILL.md"
```

These are optional manual instructions only. Agent-steward does not install skills, edit harness configuration, or activate integrations.

## Commands and result shapes

```sh
agent-steward --help
agent-steward --config ./config.json doctor
agent-steward --config ./config.json doctor --json
agent-steward --config ./config.json quota refresh --json
agent-steward --config ./config.json quota show --json
agent-steward --config ./config.json stop check < stopped-state.json
agent-steward stop list
agent-steward stop list --json
agent-steward stop show "generated-id" --json
```


For `doctor`, `quota refresh`, `quota show`, and `stop check`, `--config <path>` can appear before or after the command tokens. Stop list and show reject `--config`.

### Local installation checks

Run `agent-steward doctor` to check config readability and schema validity, plus the selected evaluator's API-key presence. If Antigravity quota is configured, it also checks that PATH contains only nonempty absolute entries and resolves the `agy` executable. HTTP quota collectors do not require Codex or Pi executables.

Human output marks checks with ✅ (pass), ❌ (fail), or ⏭️ (skipped), with suggested fixes indented on separate lines. JSON retains `pass`, `fail`, and `skipped` status strings. Independent checks continue after a failure; checks needing valid config or a safe PATH are skipped. Exit status is 0 when all required checks pass and 1 otherwise. `--json` returns `{ "schema_version": 1, "ok": true|false, "checks": [...] }`; each check includes `id`, `status`, and `message`, with `fix` on failures. Config failures also include `kind` (`read`, `json`, or `schema`) and may include credential-checked field names, never values or raw errors.

Doctor runs offline without a terminal. It does not launch executables, read native auth stores or quota snapshots, contact providers, write history, or repair files. Executable versions, login state, and key validity remain unverified. Missing cloud evaluator keys fail the readiness check even though commands such as local history inspection do not need them. Local Ollama skips the key check; server and model availability remain unverified. A separate Node executable is not required by the packaged CLI.

### Local stop history

`stop list` and `stop show` read local stop history without config or Jev, never store pane/context, and are not delivery proof.

`stop list` shows the latest 20 recorded assessments and approval attempts; `--limit <n>` changes the display without pruning history. Run `stop show <request-id> --json` with an assessment or attempt ID from that list to inspect the recorded classification (`waiting_for`), confidence, risk, policy reason, and sanitized evaluator failure diagnostics. Both commands read local history without loading config, requiring credentials, or calling Jev. A missing ledger gives an empty list; an unknown request ID exits 2 with `agent-steward: not_found` on stderr.

New adapter approval attempts link up to one assessment request ID under `approval.attempt_id`; retained older attempts may link two. `approval.gate` and `approval.checkpoint` identify where processing stopped: for example, `assessment_rejected` at `assessment_1`, or `observation_changed` at `after_assessment_1`. `approval.no_send_cleanup` reports cleanup separately from the stopping gate. `approval_skip` distinguishes a previously handed-off or delivered prompt from an uncertain session; new skips carry the retained original gate and assessments forward across rotation. If no original summary remains, `approval_diagnostics_missing: true` makes that gap explicit. A `human` handoff is not itself a high-risk judgment. If an assessment's separate ledger entry is missing but its attempt summary survives, `stop show` returns that summary with `assessment_record_missing: true`. `recorded_at_source` identifies whether the surrogate timestamp is the original approval-attempt time or, for older summaries without that time, the latest attempt-event time. Older records remain readable, but missing diagnostics cannot be reconstructed. Logging is best-effort, waits at most two seconds in the approval handler, and never changes approval, quarantine, or retry rules. These records do not prove native command execution.

The ledger is `$XDG_STATE_HOME/agent-steward/stop.jsonl`, or `$HOME/.local/state/agent-steward/stop.jsonl` when XDG state is unset. Before an append would exceed 5 MiB, the current file replaces `stop.jsonl.1`; the reader folds both files. The directory uses mode `0700` and both files use `0600`. Reads and writes share the local `stop.jsonl.lock` with a five-second wait. Events record credential-checked assessment fields, evaluator usage, and bounded fixed-code approval diagnostics, never pane IDs, session IDs, command/screen/instruction text, raw provider responses, or credentials.

### Assess a stopped agent

`stop check` reads one user-prepared version-2 observation from stdin and returns one version-2 JSON result. It does not discover the stopped agent or create the input file; see [`examples/stop.json`](examples/stop.json). Without meaningful context it returns local manual review without calling the evaluator:

```json
{"schema_version":2,"request_id":"request-42","decision":"stop_decision","proposed_action":{"kind":"manual_review"},"reason_code":"insufficient_context","waiting_for":"other","waiting_confidence":null,"risk_probability":null,"evaluation":null}
```

Valid stop-command errors use version 2; malformed command lines use the generic version-1 error. `stop check` exits 0 for an approval, recovery, or quota-wait proposal; 2 for `manual_review`; 3 for `no_action`; and 1 for errors. No exit code authorizes delivery. Errors never contain a partial proposal.

Stop assessment uses the evaluator's returned choice label. Scores must be finite and between 0 and 1, cover all requested options, and contain at least one positive score. They need not sum to one. An unknown label is invalid; a valid label below the maximum prints `agent-steward: choice_mismatch` on stderr. A maximum-score tie still requires manual review.

## Configuration

The default file is `$XDG_CONFIG_HOME/agent-steward/config.json`. If `XDG_CONFIG_HOME` is unset or empty, the CLI uses `~/.config/agent-steward/config.json`; a nonempty relative XDG path is invalid. `--config <path>` selects another file. Relative overrides resolve from the current directory. Snapshot paths are generated state, not configurable paths.

Start from [`examples/config.json`](examples/config.json). Each `quota_buckets` entry names the quota to measure. A Codex entry also names the login source: use `{"bucket":"codex","auth_source":"pi"}` for Pi or `{"bucket":"codex","auth_source":"codex"}` for native Codex. Use `{"bucket":"xai"}` for Pi’s xAI login or `{"bucket":"antigravity"}` for native AGY. Legacy strings `pi_codex`, `codex`, `pi_xai`, and `antigravity` still work. An empty list opts out of collection. Credentials do not belong in this file.

For stop assessments, select the evaluator:

```json
"evaluator": {
  "provider": "openrouter",
  "model": "~typesafe/jev-latest"
}
```

Providers are `typesafe`, `openrouter`, and `ollama`; all use the System One API. Configure only `provider` and optional `model`; the former `evaluator.type` field is no longer accepted and must be removed from existing configs. An omitted model defaults to `jev-1.13.0` for TypeSafe and `~typesafe/jev-latest` for OpenRouter. Model IDs pass through unchanged; use `typesafe/jev-1.13` to pin OpenRouter's release family. OpenRouter uses its [System One endpoint](https://openrouter.ai/docs/api/api-reference/systemone/submit-a-system-one-request), not chat completions or `jev-router`. There is no credential or provider fallback.

To replace Jev with local [Laya](https://ollama.com/library/laya), use:

```json
"evaluator": {
  "provider": "ollama",
  "model": "laya"
}
```

Laya requires Ollama 0.40.0 or later and a locally pulled model (`ollama pull laya`). The model defaults to `laya` when omitted; other System One-compatible models and tags, such as `kev:4b-q8_0`, pass through unchanged and require their own runtime compatibility and decision-quality checks. Requests use the fixed `http://localhost:11434/v1/systemone` endpoint, without an API key or authorization header. Other HTTP endpoints are not enabled. Stop assessments use the same response validation, privacy checks, approval thresholds, 30-second deadline, and no-retry policy. An unavailable server, missing model, or rejected request fails without cloud fallback. Ollama's model/context and option limits still apply; steward does not split or truncate requests to fit them. Confidence values from different models are not an assurance of equivalent decision quality.

Existing `"jev": { "model": "jev-1.13.0" }` config remains accepted as Jev via TypeSafe. Omit both selectors to keep that default; supplying both `jev` and `evaluator` is invalid.

Missing `thresholds.risky` and `thresholds.choiceConfidence` default to `0.60` and `0.45`. Both are probabilities in `[0,1]`.

Existing `tools` and `candidates` configurations still discover subscription buckets when `quota_buckets` is omitted. Only enabled tool entries contribute; API-paid entries do not trigger quota collection. These legacy mappings can also support optional Herdr reset hints. Keep them if you use that feature; `cost`, `capabilities`, and `thinking_levels` are no longer used. An explicit `quota_buckets` list overrides legacy bucket discovery, including for reset hints.

If you are upgrading, replace calls to the old router commands and `steward-spawn` in your launchers. Steward no longer ships the Herdr launcher plugin. Existing `router.jsonl` files are left untouched, but the new CLI does not read them. It does not configure or call Semantic Router.

## Show captured quota

Run `agent-steward quota show` to inspect the latest saved snapshots for enabled, configured quota buckets without refreshing them. It reads local snapshots only: no provider calls, credential reads, or writes. The text display groups windows by provider, with 20-character remaining-percentage bars and remaining percentages rounded to whole numbers. Capture and reset times are relative to the current time:

```text
codex · loaded
  primary   weekly  ████████░░░░░░░░░░░░  40% (↓39.1%)    resets in 1h

Weekly pacing: ↑ faster · ↓ slower than weekly budget (% of total quota)

Captured remaining · all captured 30m ago
```

Fresh weekly windows show burn pacing immediately after the remaining percentage: `60% (↑20.0%)` means usage is 20% of total quota ahead of an even weekly budget; `60% (↓20.0%)` means it is behind that budget. This is a gap in quota, not a relative change in burn speed. Pacing compares remaining quota with an even seven-day budget and shows one decimal place; gaps that round to zero display `(≈0.0%)`. Stale and non-weekly windows omit pacing.

On a terminal, the display uses standard terminal colors: cyan provider headings; green remaining bars and percentages above 25%, yellow at 25% or below, and red at 10% or below. Faster burn is red, slower burn is green, and on-pace indicators, historical measurements, timestamps, and the footer are dimmed. Historical warnings are yellow; snapshot failures are red. Set `NO_COLOR` (including an empty value) or `TERM=dumb` to disable color. Redirected output is always plain text.

When capture timestamps differ, each row shows its own capture time instead of a shared footer. `--json` is unchanged: it preserves full percentage precision and does not include display pacing or colors.

Stale measurements are labeled `historical` with a reason, such as `expired` or `reset_passed`; they are not current availability. `--json` returns `decision: "quota_show"` and a `buckets` array with exact timestamps. Each window includes `captured_remaining_percent`; its usable `remaining_percent` is null when stale. Identity fingerprints are omitted. Missing, unreadable, malformed, or identity-mismatched snapshots are reported per bucket and exit 1. Successfully reading every snapshot exits 0, even if measurements are stale or the inventory is empty.

## Refresh quota snapshots

Run `agent-steward quota refresh` when you want fresh measured limits. It refreshes each configured credential bucket once, without a TTY, Jev, or a TypeSafe key. Human output is one line per bucket, such as `codex: written`. `--json` returns one object and a newline:

```json
{"schema_version":1,"request_id":"generated-id","decision":"quota_refresh","buckets":[{"bucket":"codex","status":"written"},{"bucket":"antigravity","status":"written"}]}
```

Statuses retain `written`, `unsupported`, `auth`, `fetch`, and `malformed`; Antigravity is now collectable, not unsupported. Exit 0 requires every enabled, referenced bucket to be written; an empty inventory also exits 0. Failures exit 1. Fixed diagnostics include `quota_auth`, `quota_fetch`, `quota_malformed`, `quota_agy_setup`, and `quota_agy_trust`; refresh output never includes upstream bodies, terminal/renderer output, or auth paths.

Collectors read existing logins only:

| Quota and login source | Auth store | Measured endpoint |
| --- | --- | --- |
| Codex, `auth_source: "codex"` | `$CODEX_HOME/auth.json`, default `~/.codex/auth.json`; ChatGPT login | ChatGPT WHAM usage |
| Codex, `auth_source: "pi"` | `$PI_CODING_AGENT_DIR/auth.json`, default `~/.pi/agent/auth.json`; `openai-codex` OAuth | ChatGPT WHAM usage |
| xAI | `$PI_CODING_AGENT_DIR/auth.json`, default `~/.pi/agent/auth.json`; `xai` OAuth (SuperGrok) | Grok CLI-proxy billing credits; omitted `creditUsagePercent` with a usable reset is stored as 100% remaining |
| `antigravity` | `~/.gemini/antigravity-cli/antigravity-oauth-token`; consumer OAuth | Native AGY `/usage` and request-correlated statusLine quota |

Configure either or both Codex login sources. There is no fallback between stores. WHAM quota is account-scoped: these can be different accounts, and selecting a source only affects quota measurement, not the login used by an agent. Native Codex and Pi logins retain separate cache files, `codex.json` and `pi_codex.json`, respectively. `quota show` and Herdr read only the configured bucket’s file.

Explicit `CODEX_HOME` and `PI_CODING_AGENT_DIR` values must be absolute and nonempty. Codex/Pi collectors do not renew tokens: missing, expired, or unusable credentials report `quota_auth`. Their pinned HTTPS requests have a 15-second deadline, no retries, and at most one same-host redirect. Steward never implements OAuth renewal, writes credentials, scans browsers/keyrings, scrapes CSRF tokens, or sends model prompts. AGY may renew its existing consumer login itself, provided the native principal remains unchanged. Steward identifies legacy credentials by the Google ID-token subject and, when `id_token` is absent, newer credentials by `id_token_email`. Only a namespaced hash is stored; switching formats invalidates previous AGY snapshots.

Snapshots live at `$XDG_STATE_HOME/agent-steward/quota/<bucket>.json`, falling back to `~/.local/state/agent-steward/quota/<bucket>.json` when XDG state is unset or empty. The directory is `0700`; files are atomically replaced with mode `0600`. A same-identity failure preserves the original snapshot and timestamps. A detected login change invalidates old data; AGY also invalidates it when native identity becomes unknown.

### One-time AGY setup and service operation

Run as the user who owns the intended native AGY login:

```sh
agent-steward quota setup agy
cd "${XDG_STATE_HOME:-$HOME/.local/state}/agent-steward/agy-quota-workdir"
agy
```

Explicitly trust that directory in native AGY if prompted, then exit without a model prompt. Setup creates the directory but never grants trust or performs login. `HOME` and a nonempty `XDG_STATE_HOME` must be absolute. The collector always uses this dedicated directory, not the caller's repository or service cwd, and rejects a symlinked workdir. Give the service the same HOME/state environment and a PATH containing the intended `agy` executable. Scheduling, service units and deployment pins remain separate work.

Setup preserves unrelated native settings and statusLine options. It saves the original renderer privately in `$XDG_STATE_HOME/agent-steward/agy/statusline.json` (default `~/.local/state/agent-steward/agy/statusline.json`) and installs `quota hook agy`. Ordinary native sessions still render the original admitted stdin unchanged and never refresh snapshots. A previously disabled or absent renderer stays disabled or absent. Renderer execution is limited to two seconds and 1 MiB of stdout; capture failures do not suppress the old display. Re-run setup after package upgrades; it refuses unexpected user edits rather than overwriting them. To restore manually, copy the manifest's `previousStatusLine` into the native settings `statusLine` field, or remove that field when the saved value is null. Preserve unrelated settings and stop active refreshes before restoring.

On-demand refresh uses a private Bun PTY even with closed caller stdin. It starts AGY without a task, confirms `/usage` is a recognized built-in before submitting Enter, then requires a refreshed `Models & Quota` panel and a correlated hook observation. Startup cache alone is not accepted. AGY 1.2.12's native `/usage` backend-refresh behavior is the freshness assumption, not an independently traced backend request. Changed/unrecognized UI fails closed. Native invocation has a 45-second deadline plus five seconds for process cleanup; terminal and hook input are bounded to 1 MiB. Automatic CLI updates are disabled for that invocation. Trust/login/settings dialogs are never approved; cloud/ADC/gateway and inherited external language-server/auth overrides are unsupported. Native identity is re-read after shutdown; changed or unknown principal invalidates prior data. Local ID-token claims and the native email identity field are identity sources, not independent serving-account proof.

Migrate AGY candidates from `quota_pool: "primary"` to `"gemini"` or `"third_party"`. Native `gemini-5h`/`gemini-weekly` map to `gemini`; `3p-5h`/`3p-weekly` map to `third_party`. A pool needs both limits with future resets. Incomplete or expired pools are omitted without hiding a separate fresh pool. An invalid present measurement rejects refresh, and unmatched pools remain unknown. No pool aliases or terminal-percentage scraping are used. Linux PTY/service behavior is tested; Darwin needs its native check run before a portability claim.

### Snapshot contract

[`examples/quota.json`](examples/quota.json) illustrates collector-shaped data, not live measurements. A snapshot has `schema_version: 1`, a `source` (`codex`, `pi_codex`, `pi_xai`, or `antigravity`), a 64-character lowercase SHA-256 `identity_fingerprint`, and `windows`. The fingerprint hashes the bucket prefix and provider identity; raw account IDs, emails, and tokens are never stored. Each window has a scope (`{"type":"account"}` or `{"type":"pool","pool_id":"primary"}`), `remaining_percent`, `observed_at`, `reset_at`, and `valid_until`. Optional `id` and `cadence` (`weekly` or `other`) preserve measured window labels. Times must be RFC 3339 with an offset; observation must precede reset and validity. Collectors cap validity at the earlier of reset and one hour after observation.

Account-scoped windows are shared within a bucket; pool-scoped windows apply only to the matching pool. Extra HTTP-provider limits stay account-scoped, and AGY uses the explicit native pool mapping above. Missing or stale measurements do not imply full quota. A snapshot does not bind a running agent to the measured login.

Config files, snapshots, stop stdin, quota responses, and Jev request/response bodies are each limited to 1,048,576 UTF-8 bytes and 64 nested object/array levels. Inputs over a limit are rejected rather than truncated.

## Decision and privacy boundaries

`stop check` sends the supplied version-2 observation, including context and any structured action hints, with fixed classification questions to the configured evaluator when needed. Send only the excerpt around the current stop. The standalone command does not inspect terminal history, repository files, native provider credentials, live account state, or Herdr, and does not persist request/response bodies. Only explicit quota refresh reads the documented native auth stores and contacts quota endpoints; those credentials never enter evaluator state. If context is absent, blank, null, or empty, even action hints produce local manual review without an evaluator call or API-key requirement.

Before sending, the CLI rejects either configured TypeSafe or OpenRouter key if it appears in outbound data and checks a limited set of recognizable credential patterns: private-key headers, common `sk-`/GitHub token prefixes, AWS `AKIA` keys, Bearer tokens, and values under credential-named fields. It also checks caller IDs and output for both configured keys. Detection is incomplete and may miss unfamiliar or encoded secrets, while rejecting token-like ordinary text. Do not rely on it to make sensitive input safe. The opt-in evaluation sends the supplied context through the configured provider to Jev.

A stop observation identifies the agent and pane, current status and episode, and retry history. Those adapter-supplied fields are separate from untrusted context and action text. Approval proposals require a blocked agent, meaningful context, and a nonblank `pending_action.action`; they do not approve or execute anything. The assessment preserves the existing restriction and risk cutoff: ties, low confidence, unclear state, explicit caller restrictions, or risk at/above the threshold require `manual_review`. Jev's Noul value is not a calibrated probability of harm. `automatic_approval_forbidden: true` records a known restriction; `false` never grants permission.

Other stop proposals are a fixed recovery instruction for a classified recoverable API error, a wait deadline for a classified quota limit, `manual_review` for uncertain or non-actionable cases, and `no_action` for classified completion at ready `idle` or `done`. The CLI neither waits nor sends the instruction. A caller must re-read the agent before delivery and identify the permission request and its accepting control. The optional adapter's explicitly enabled best-effort approval mode uses repeated screen observations, not exact native request-binding proof. It must preserve the tool's existing permission controls, never guess a UI key, and never treat a proposal as a capability. Asserted reset data and refreshed snapshots do not establish a live account or quota binding. Stop assessments do not launch, restart, or change another session.

### Optional Herdr adapter (not activated)

The bundled Herdr 0.9.1 adapter watches Herdr panes that report a live `agent_session` when a status or exit event runs. There is no supervisor pane, startup worker, or menu polling. Ordinary terminals without a session are not watched. An optional `targets.json` `pane_ids` list restricts watching; omitted or empty `pane_ids` watches every agent pane. It starts with 12 detection lines and uses possible permission cues, not complete-menu grammar, to select context. It probes 16, 24, and then 48 lines while older text is available, selecting the first bounded read containing the permission header. Question/control captions alone allow further expansion to find the missing header/action; if no header appears, the largest bounded cue-bearing read is used. Marker-free output keeps the original short excerpt. Every probe must extend the same detection snapshot; changed, malformed, or credential-bearing captures reject the whole observation.

Classification receives at most 48 actual lines (2,048 UTF-8 bytes). Oversized probes are credential-scanned but never clipped or forwarded. When such a probe contains permission cues, the adapter can separately acquire intermediate sizes, with at most 37 unique requested sizes from 12 through 48 per capture. It preserves all text in the selected read, including unknown or conflicting prefixes. Known omitted oversized permission context carries a local restriction: it may be classified but cannot authorize keys, recovery, jobs, or completion/budget reset. Herdr may mark the read truncated and its read revision is independent of `agent.get`.

Selected context goes through the existing combined Jev waiting-type/risk assessment. There is no preliminary assessment pass: ordinary classification and successful qualifying automatic approval each use one call. Eligible partial menus previously handed off before assessment now use one instead of zero. Partial or locally restricted evidence is handed off after classification and a fresh matching observation, before any recovery/completion effect. Recognized unrestricted menus still hand off immediately when approval is disabled or a due wake-up is being handled. The excerpt can include earlier screen lines and may be sent to TypeSafe. It is not proof of a current permission request or error. For best-effort recovery, a fresh matching classification plus ready-state and same-session checks may trigger the fixed conditional instruction; an older error can cause an unnecessary prompt. Approval is disabled by default. The adapter does not install a plugin, start an agent, or restart a process. Status events are triggers, not native request identity.

After separate review and explicit authorization, an operator can link the **disabled** packaged plugin without a source checkout (replace `<package-path>` with the absolute Nix build output path):

```sh
herdr plugin link --disabled "<package-path>/share/agent-steward/herdr-plugins/agent-steward-recover"
```

The package supplies `herdr-plugins/agent-steward-recover` with its manifest, run script, and adapter link. Linking disabled does not activate the plugin. Review bounded text disclosure and retry behavior before opting in. Packaging tests use an isolated fake Herdr socket and CLI; they do not establish safe live activation.

The adapter classifies fresh stopped observations even after an earlier recovery handoff. Changed screens, revisions, and idle transitions do not reset retry counters: unresolved failures share their original budget and timing. An explicit fresh `completed` classification at `idle` or `done` closes ordinary recovery history so a later failure can start a new budget. Confirmed API-retry deliveries can also be rearmed after sustained reported activity, as described below. Neither signal certifies native success. Prior stop records and quarantine files remain retained; uncertain delivery, canceled provenance, corrupt state, and ambiguous association still require human review. An already attempted snapshot cannot be replayed after completion. Retained recovery records grow per stopped observation and are not automatically garbage-collected.

A recovery proposal waits until its episode-anchored deadline, then re-observes and asks `stop check` again before using Herdr's `agent prompt` command with the fixed instruction. Only an unchanged, ready `idle` or `done` agent is eligible. This is best-effort babysitting, not proof that the error is still current: the instruction asks the agent to continue from the last unfinished step, check prior success before repeating an operation, and avoid repeating completed actions. It permits one retry if the same failure is still current and asks for a report if the task is already complete. Blocked dialogs, including error and permission UI, require a person: no Codex/Pi non-approval dismissal has been proven. With approval disabled, approval proposals hand off to a human and never send keys. Herdr's status/session interfaces do not prove an exact current permission request or accepting control; the native verifier still returns no proof. An explicitly enabled best-effort path is described below. Quota exhaustion schedules bounded rechecks (5, 15, 45, 120 minutes, then up to six hours) and hands off at 24 hours. A unique, literal configured-model match in the existing screen excerpt can bring a check forward to one minute after the latest applicable exhausted limit resets, using fresh cached quota. This is a best-effort hint under the assumption of one stable login per tool/bucket in standard credential directories, not verified model/account binding. Missing or ambiguous matches and stale or unavailable quota retain deadline-driven quota rechecks; hints never delay a check or authorize input. The adapter reads the default steward config and snapshots, makes no extra Jev call, and does not refresh quota. Rechecks still re-observe the same session and reassess before any delivery. A prompt timeout, stall, or unknown write outcome is recorded as uncertain and is never automatically resent.

#### Explicit reconciliation after manual recovery

An uncertain recovery delivery stays fenced automatically, even after manual work resumes. To re-enable recovery for future failures, the adapter now accepts an explicit reconciliation command in the recovery plugin's environment:

```bash
agent-steward-herdr-adapter reconcile --pane <pane-id> --attempt <failure-episode-id> --confirm-manual-recovery
```

Use the exact 64-character `failure_episode_id` selected by that session's retry-history head, not an assessment request ID. The command requires an enabled plugin, a targeted pane reporting `working`, exclusive session authority, and an unchanged observation and selected uncertain attempt. Confirmation asserts that you manually recovered the agent and want a fresh retry budget; it does not assert that the old prompt was delivered. Quota history, lifecycle handoff, cancellation, unsafe association, and approval uncertainty are not reconciled.

The operation sends no agent input. It preserves the old uncertain episode, writes a separate `confirmed_manual_recovery` receipt, and retires the selected history. A later fresh failure may start a new budget, but retained historical snapshots remain ineligible for replay. Failure or contention returns nonzero; do not delete state to force success. This command needs the same `HERDR_PLUGIN_*` and socket context as the event adapter; it does not discover a state root from the current directory. Reconciliation and installing a new package are separate operations.

#### Activity-based recovery reset

For long-running agents, the plugin's `targets.json` controls how long reported work must continue before an ordinary API-retry streak can end:

```json
{ "recovery_reset_after_seconds": 60 }
```

The default is 60 seconds; accepted values are integers from 1 through 2,147,483. An invalid value refuses adapter admission. After a working hook or a delivered recovery, one temporary confirmation job records the current agent/session and state sequence, waits once, then reads `agent.get` once. It closes the old budget only if the same pane, workspace, agent, session source/kind, and state sequence still report `working`. Other agents' status changes do not affect this comparison. There are no screen reads or extra Jev calls. This is best-effort activity evidence: a stuck tool can still report `working`.

Only confirmed delivered API retries qualify. Quota timers, manual handoffs, uncertain delivery, canceled provenance, corrupt history, and changed sessions stay protected. Brief working/error loops retain their counters. A lost confirmation is not reconstructed from elapsed wall time; a later working hook can start another full window. Changing the setting invalidates captured work, including pending confirmations; subsequent hooks use the new value. This setting does not change the three-attempt cap or retry delays.

#### Global best-effort approval

To authorize best-effort approval across all watched agent panels, including newly opened panels, set one global adapter option in the plugin's `targets.json`:

```json
{ "auto_approve": true }
```

No per-pane setup is required. `pane_ids` is optional for testing or restricting observation. Missing, malformed, or non-boolean enablement stays off. Event hooks re-read the setting, live plugin registry, config, and socket identity on each invocation and before later authorization. A changed target or approval setting invalidates captured work instead of extending it. Pause closes the server admission epoch without evaluator credentials or valid targets; resume opens a new epoch only while the plugin is enabled and does not start a worker or clear history. For durable stop, pause then disable the plugin. Reenabling does not implicitly resume paused work. Native plugin disable prevents new launches but does not kill an already running recovery job.

For explicit approval menus, the adapter checks `idle`, `blocked`, and `done` panes: AGY 1.2.15 was observed reporting `idle` and, after an approval, `done` at permission prompts. Recovery separately accepts `idle` and `done` only through its unchanged-session, fresh-classification, deadline, and at-most-once gates. There is no menu polling. A trimmed `Requesting permission for:` line selects the excerpt for Jev; complete-menu grammar is not required. Auto-approve may send `1` when Jev returns `approve_request` for a command or edit permission, the observation is unrestricted, and setup/trust/login text is absent. Truncated captures, credentials, session/owner loss, and high-risk or low-confidence results stay human-only. This is not native request proof. All agents use the same Herdr transport; this does not establish support for every agent's UI. One manual AGY 1.2.15 command dialog accepted `1`; other agent/control mappings and the edit layout have no live validation.

A recognized permission menu is assessed as logically blocked even when Herdr reports `idle`. The action and bounded excerpt go through the existing `stop check` risk/confidence/restriction policy once. Approval rechecks independently request the same detection-line capture size selected for assessment, which may exceed the number of actual returned lines. They compare the actual line count and SHA-256 hash of the complete assessed text without trimming, clipping, fresh-menu parsing or another Jev call. Any text change, including a footer change, stops input. Status, revision and sequence may change between observations if the text and actor/session match; each individual observation still requires stable before/read/after actor metadata. Delivery also requires the same session/occupant, unrestricted evidence, a live server-bound lease, the per-pane lock and an agent/session attempt lock shared across panes. The only input is one `1`, with no Enter, persistent grant, native hook, or permission-bypass flag.

**Enabling this option accepts a real race:** Herdr cannot atomically bind the final observation to the keypress. A dialog or occupant can change after the last check, and `1` could approve a different, dangerous action. Screen text can also be misleading. These are best-effort checks, not exact native proof or a guarantee of safe approval. No exit status or classifier result alone grants delivery authority.

Private approval-attempt files are keyed by agent/session, retaining only agent/pane/session identity, an action/control digest, time, delivery state and a fixed no-send reason, separately from recovery budgets. An intervening session or pane move cannot overwrite an older session's quarantine; retained records grow per agent/session. An unchanged menu is not approved again merely because the footer, revision or status sequence changes. A different menu can be assessed after a settled attempt. Before sending, the attempt is persisted as uncertain; a timeout, lost acknowledgment, shutdown or unknown outcome is never automatically retried, even after a restart or a different prompt in that session. An invocation that proves it never called the key transport may record `not_sent` with `observation_changed` or `delivery_not_started`, while it still owns the same session and both locks. A later status event may reassess that menu from scratch, including a new policy assessment. Lost authority, failed no-send publication and genuinely unknown delivery outcomes remain quarantined; existing uncertain records are not automatically cleared. Human review is required to resolve uncertain state. A successful Herdr write records submission, not command success or completion. Do not delete attempt records from a running adapter to force a retry.

For approval reread refusals, inspect the Herdr plugin's stderr logs for `observation_rejected`. Each best-effort line contains only the opaque approval attempt UUID, existing checkpoint, purpose (`revalidation` or `no_send_cleanup`), read phase (`request`, `before`, `read`, `after`) and first failed guard's allowlisted reason, such as `sequence_changed` or `credentials`. Correlate the attempt UUID with `stop show`; the public stop schema is unchanged. Lines are credential-checked and capped at 256 UTF-8 bytes, with no screen, command, pane/session ID, hash, metadata value or raw error. Reporting failures do not change approval or retry behavior, and missing logs cannot reconstruct earlier refusals.

Human handoffs emit fixed, credential-free stderr text and, when Herdr supplies its executable path, call Herdr 0.9.1 `notification show` with a fixed title and body. A successful notification call does not prove that a person saw the toast. Socket device/inode is only a local server-instance proxy, not authenticated session identity. Disposable tests demonstrated genuine Pi HTTP-503 recovery via installed hooks, manually triggered Codex HTTP-503 recovery, and native Codex HTTP-429 quota scheduling in `done`. A person confirmed seeing the direct fixed-title/body toast. Attached adapter-generated notification delivery, Pi quota behavior, and general blocked-dialog mappings remain unverified. Enabling the plugin in a normal session still needs separate review and explicit authorization.

A qualifying recovery or quota proposal can promote the current event command into one temporary job for that Herdr server, agent, and session. A confirmed API retry followed by reported work may instead start the one-shot activity confirmation described above. Agents without unresolved retry history create no jobs. Recovery, quota, and activity-confirmation jobs share the same eight-slot limit per Herdr server; duplicates consume no extra slot. The job waits for its deadline without holding pane locks or reading screens, then re-observes under current permission. API-error delays stay 30 seconds, 2 minutes, and 8 minutes; quota rechecks stay 5, 15, 45, and 120 minutes, then up to six hours, with a 24-hour cutoff from first observation.

Each workflow uses a version-2 generation lease with a 15-second heartbeat TTL under `$HERDR_PLUGIN_STATE_DIR/workflows/<scope-hash>/scheduler-lease/generations/<UUID>/`. Server control lives at `$HERDR_PLUGIN_STATE_DIR/automation/<server-hash>/control.json`. Capacity slots use the same lease layout under that server's `capacity/` directory. Old global `$HERDR_PLUGIN_STATE_DIR/scheduler-lease/` state is retained, not garbage-collected by this feature. A live, unknown, corrupt, stranded, or unconfirmed old global owner blocks new orchestration until offline repair. Confirmed released or expired-plus-proven-dead old ownership may pass without deleting retained artifacts. Package install and startup never restore pending jobs; only a later qualifying event may associate unambiguous legacy history inside its original budget.

On stop, the invocation closes local admission immediately and independently publishes a generation revocation marker. On a responsive event loop, the result is reported within five seconds: confirmed revocation, or `shutdown_incomplete` with a fixed **release unconfirmed** warning and nonzero exit status. Native pause/resume uses the same five-second result budget, including context lookup. A denied control prints a fixed **control denied; no change confirmed** warning and exits nonzero; it is not a confirmed stop or a timeout. This bounds the reported result, not Bun process exit or blocked filesystem calls. After confirmed pause or release, old epochs cannot authorize later callbacks. pre-admitted writes or commands may still finish, and uncertain deliveries are never automatically resent. Private diagnostics rotate at 1 MiB with one backup and must not log heartbeats, context, prompts, credentials, or model responses.

After publishing a new lease, the adapter automatically collects unselected generations under the publication guard, but only when valid private owner metadata matches the directory and the host PID probe proves the owner dead. The selected generation stays, including its release marker after shutdown. These generation tombstones also remain for released owners that are still alive. Released-but-living owners, reused PIDs, unknown liveness, unsafe paths and corrupt or ownerless generations remain untouched; age and a release marker alone never justify deletion. Collector budgets stay 128 inspected entries, 32 deleted generation directories, and 64 validated children per candidate.

Each cleanup pass inspects at most 128 entries, deletes at most 32 generation directories, and validates at most 64 children per candidate. Eligible dead-owner heartbeat temp files are removed with their generation. Iteration is best-effort, not guaranteed fair, and unverifiable remnants can still accumulate: these budgets are neither a global disk quota nor a filesystem-operation deadline. Lease storage requires a coherent local filesystem and common host/PID namespace; it does not provide network-filesystem fencing or power-loss durability guarantees. Disk-full errors do not grant ownership, and failure to create a revocation marker is incomplete shutdown, not successful cleanup.

Offline repair is required for corrupt or ownerless remnants, shared selector temp files, legacy `scheduler-lease/owner.json` and stranded `takeover-guard` state. Disable the plugin and prevent restart, stop every adapter process sharing the state root, and independently verify all are dead in the same host/PID namespace before reviewing and removing only identified obsolete state. Preserve selected generations and selectors, episode records, approval-attempt/quarantine records and unrelated files. Guard and legacy recovery remain deliberate offline operations: do not infer guard safety from lease expiry or the selected owner's death, since another publisher may own it. Do not remove the version-2 lease directory to make a timeout appear successful. Enabling the plugin remains a separate explicit opt-in.

Stable error codes are `invalid_input`, `invalid_config`, `missing_credentials`, `credential_detected`, `invalid_response`, and `evaluation_failed`. Messages are fixed and do not contain paths, submitted data, credentials, or raw evaluator errors. Diagnostics use stderr; JSON stdout contains one result and a newline.

Recognized other-pane writer contention temporarily blocks legacy association without creating a quarantine marker or initializing a recovery budget. After the writer finishes, a later fresh eligible event must repeat the full scan and ordinary authorization checks; lock release alone schedules no recovery. Unknown or malformed writer metadata, ambiguous history, uncertainty and cancellation remain blocked.

This alpha fix assumes an offline, single-version cutover: stop all old adapter invocations before upgrading. It does not automatically repair existing quarantine markers or provide mixed-version revalidation.

#### One-time alpha quarantine maintenance

Automatic retirement of historical association-quarantine markers is not shipped. A single-user alpha may instead use separately authorized offline maintenance for a confirmed orphan marker; this is not a normal upgrade step or reset facility.

Disable the plugin and prevent restart, then independently verify that every adapter invocation sharing the state root has exited. Disabling alone, lease expiry or a missing selected record does not establish quiescence or orphanhood. Back up the complete state root and review canonical and legacy history, heads, references, bindings and lease evidence. If ownership, cancellation or delivery is uncertain, stop for human review.

Archive only the confirmed orphan association-quarantine marker outside the active state root, preserving its bytes. Keep all retry/quota counters, approval attempts, cancellation and delivery uncertainty, other markers and locks; never wipe the state directory or apply this exception to approval quarantine. Reenabling remains a separate explicit opt-in. Any later recovery still needs a fresh eligible observation and ordinary authorization; archiving a veto does not authorize input.
