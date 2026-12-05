# Changelog

All notable changes to SamoSpec are documented in this file.
Format follows [Keep a Changelog](https://keepachangelog.com/en/1.0.0/).

---

## [Unreleased]

### Added

- **Interview questions say whether they take one answer or several.**
  The lead now marks each interview question with an optional
  `select`: `"one"` when the options exclude each other (either/or),
  `"many"` when several can apply. It is stored in `interview.json`
  and sent on the `--interview-protocol jsonl` `question` event as an
  optional field (protocol stays `v: 1`; the field is omitted when the
  lead does not state it or sends an unknown value). Lets UI wrappers
  show a pick-one control for either/or questions instead of "pick all
  that apply". The answer contract is unchanged.
- **Rollback note:** `interview.json` may now contain `select` on a
  question. samospec versions before this change validate
  `interview.json` with a strict schema and cannot `resume` a file that
  contains it, so do not roll back across this change while interviews
  are in progress.
- **`samospec new --interview-rules-file <path>` — rules from the
  operator for the interview.** The operator running samospec can say
  what the result cannot do (for example "cannot send email yet"), so
  the lead does not offer answer options that cannot be built. The
  text goes into the interview prompt only, in a delimited block after
  the idea; never into the idea, the spec, the persona, draft or
  review prompts. UTF-8 text, at most 4000 bytes, not empty, outside
  the repository or in a git-ignored path; checked before any model
  call (exit 1 otherwise). Until the interview is recorded,
  `state.json` keeps the file's absolute path
  (`input.interview_rules_file`) and `resume` reads the file again.
  Without the flag every prompt is byte-identical.
- **Rollback note:** while an interview started with
  `--interview-rules-file` is unfinished, its `state.json` contains
  `input.interview_rules_file`, which samospec versions before this
  change refuse (strict schema). The key is removed once the interview
  is recorded, so finished specs stay readable; do not roll back across
  this change while such interviews are in progress.

## [0.9.0] - 2026-05-29

### Added

- **Unified `--effort` knob for `new` and `iterate`.** One global
  `--effort <max|high|medium|low|off>` flag sets the reasoning effort for
  ALL seats at once (lead + reviewer_a + reviewer_b), trading depth vs
  speed. It OVERRIDES every seat's per-adapter config effort uniformly.
  Bad values exit 2 with a usage error naming the valid set. Effort now
  resolves through ONE documented precedence everywhere
  (persona/interview/draft + every review-round critique/revise):
  `--effort` flag > per-seat `adapters.<seat>.effort` in
  `.samo/config.json` > a NEW unified default of **`high`** (deep, strong
  review out of the box; previously the scattered default was `max`). In
  an interactive terminal with no flag and no config pin, samospec
  prompts once at startup to pick a level, explaining the speed/depth
  tradeoff with a rough per-level ETA (max ~20-40, high ~15-30, medium
  ~5-12, low ~2-5, off ~1-2 min/round) and a caveat that the ETAs are
  rough and scale with spec size + provider speed. The prompt is skipped
  under `--yes`, `--no-interactive`, the jsonl interview protocol, and any
  non-TTY (piped/CI) context, which fall back to the flag/config/high
  default.
  New module: `src/adapter/effort.ts`.
- **`samospec new --idea-file <path>` — read the idea from a file.**
  Preferred input channel for long, structured ideas from AI agents and
  CI: no fragile shell-quoting of a multi-paragraph `--idea` argument.
  Surrounding whitespace is trimmed, internal markdown preserved.
  Mutually exclusive with `--idea`; empty or unreadable files are clear,
  tagged-union errors (`loadIdeaFile` in `src/cli/non-interactive.ts`).
- **`samospec brief <slug>` — summarized HTML brief (heuristic mode).**
  Generates a single self-contained `BRIEF.html` from a published spec
  — a derivative summary, not a 1:1 conversion of `SPEC.md`. Pure
  heuristic renderer (no model call, deterministic, regenerable).
  Walks H2 sections in spec order; each section captures up to three
  leading paragraphs, the first bullet list (with a "(N more)"
  indicator), `###` subsection names, and fenced code blocks
  preserved verbatim (so ASCII diagrams, mermaid, SQL, schemas
  survive). Inline `**bold**`, `*italic*`, `` `code` `` are
  rendered as `<strong>`/`<em>`/`<code>`. Sections classify by
  heading name into `scope-out`, `risks`, `open-questions`,
  `decisions`, `architecture`, `thesis`, or `generic` so layout
  adapts. Provenance (rounds, lead/reviewer adapters) is one
  compact footer line; coupled-fallback warning surfaces near the
  top when recorded.
- **`samospec brief --ai` — AI-generated rich HTML brief.**
  Routes through the lead adapter (`claude-opus-4-7`, effort `max`)
  to produce the rich visual artifact Thariq's "unreasonable
  effectiveness of HTML" post describes: SVG architecture diagrams
  synthesized from `architecture.json`, side-by-side scope tables,
  decision matrices, callouts for risks/open questions,
  mobile-responsive layout. A cross-vendor verifier pass
  (`codex/gpt-5.4`) compares the generated brief against `SPEC.md`
  and flags any claims that don't trace back; up to two
  regeneration retries with the verifier's findings as guidance.
  Output is sanitized (`<script>`, `<iframe>`, `on*=` event
  handlers, `javascript:` URLs scrubbed). Cached at
  `.samo/cache/brief/<slug>-<spec-hash>.html` so re-runs return
  cached HTML without spending more model calls.
- **`samospec brief --out <path>`** to write the brief anywhere
  (`docs/<slug>/index.html`, `public/<slug>/index.html`, etc.).
- **Idempotent `.nojekyll`** marker at the repo root so committed
  briefs render on GitHub Pages without a Jekyll round-trip.
  `--no-nojekyll` opts out.
- **`paths` section in `.samo/config.json`** with `spec_dir` and
  `blueprints_dir` keys. Both repo-relative; absolute paths and
  `..`-escapes are rejected. Defaults preserve current behavior
  (`.samo/spec`, `blueprints`); a forthcoming release will flip these
  to `samospec/spec` and `samospec/blueprints` (configuration is the
  opt-out).
- New `src/paths.ts` config-aware path resolver underpins the brief
  command and prepares for the upcoming dir rename.

### Changed

- **Raised default per-call timeouts** so long-running lead revises and
  reviewer critiques are not preempted mid-flight at any effort level:
  revise `600s -> 1800s`, critique `300s -> 900s` (round loop, `draft`,
  and `status` defaults). Per-call overrides
  (`budget.max_revise_call_ms` / `budget.max_critique_call_ms` /
  `input.callTimeouts`) still take precedence.
- **Real Claude `--effort`.** The Claude adapter now passes
  `--effort <level>` (mapping samospec's `EffortLevel` onto the CLI's
  `low|medium|high|max`, with `max -> max`) so effort is a genuine knob
  rather than advisory.
- **Latest-model defaults.** `samospec init` and the adapter / resolver
  pinned defaults now lead with `claude-opus-4-8` (lead + reviewer B) and
  `gpt-5.5` (reviewer A), each prepended ahead of the prior pin in its
  fallback chain.
- **Unified effort default is now `high` (was `max`).** The previously
  scattered `effort ?? "max"` fallbacks (persona, interview, draft) and
  the hardcoded `effort: "max"` in the review-round runner are replaced
  by a single unified `high` default (deep, strong review out of the box)
  applied consistently across all seats. `samospec init` now writes
  `effort: "high"` for each seat instead of `effort: "max"`. For the
  deepest review pass `--effort max`; to trade depth for speed pass a
  lower level or pin `adapters.<seat>.effort` in `.samo/config.json`.

### Fixed

- **Wall-clock between-round gate no longer collapses a default session
  (#180).** `shouldStartNextRound` gated on the 3.5× capped-retry
  worst-case round duration, which assumes every round exhausts every
  retry tier. With the raised SPEC §7 per-call timeouts (critique 900s,
  revise 1800s) that worst case is ≈157.5 min, so the 240-min default
  budget admitted only ~2 rounds before halting with `wall-clock` — far
  short of `DEFAULT_MAX_ROUNDS` (10). The between-round gate now estimates
  a _realistic_ round (one critique pass + one revise) via the new
  `typicalRoundDurationMs` (a small ~1.2× safety factor, not the 3.5×
  retry inflation), and the default session budget is bumped from 240 to
  600 min so wall-clock is no longer the binding limit before max-rounds.
  The 3.5× `worstCaseRoundDuration` is retained for the per-call cap and
  shown in `samospec status` as the worst-case ceiling. A regression test
  pins ≥5 startable rounds at the default budget and that the gate still
  halts when a realistic round genuinely cannot fit, so a future timeout
  bump cannot silently re-collapse the budget.
- **Prior-context truncation keeps the lead-decisions section (#180).**
  The reviewer prior-context block assembled `[your prior findings, lead
decisions]` with decisions LAST and truncated by keeping the head, so
  once a seat's own findings filled the 8000-char budget in later rounds
  the "Lead decisions on prior findings" section (the deferred/rejected
  rulings convergence depends on) was sliced off entirely. Decisions are
  now emitted FIRST, capped to a reserved sub-budget that keeps the TAIL
  (most-recent rulings), so a reviewer always sees the lead's recent
  rulings even when its own prior findings are long. Fixed the misleading
  `capBlock` comment that claimed the head carried the convergence
  instruction (it is added later by `renderPriorContextPromptBlock`).
- **`reviewer_b` divergent model config now warns instead of silently
  ignored (#180).** SPEC §11 couples reviewer-B to the lead's shared
  Claude resolver, so an `adapters.reviewer_b.{model_id,fallback_chain}`
  that differs from the lead is inert by design — but silently. When the
  resolved reviewer_b chain differs from lead's,
  `buildReviewLoopAdaptersFromConfig` now emits a one-line stderr warning
  explaining the config is ignored per SPEC §11. The coupling behavior is
  unchanged.
- **`round.json` no longer records a misleading "failed" for a reused
  seat whose critique file is present (#180).** On the resumable-reuse
  path a seat that could not be recovered (its `codex.md`/`claude.md`
  exists on disk but, e.g., is unparseable) was mapped to a `failed`
  seat and written to `round.json` as `failed` even though the artifact
  was still on disk. Such a seat is now recorded as `pending` (artifact
  present, not completed this round) rather than `failed`; a genuinely
  absent file is still recorded `failed`.
- **`samospec doctor` warns when `claude` lacks `--effort` (#180).**
  samospec appends `--effort` to every `claude` work-call spawn, so a
  CLI older than v2.1.0 (when `--effort` was added) would fail every
  call. A new doctor check probes the installed `claude` version and
  WARNs (never FAILs) when it predates the minimum, naming the required
  version. Minimum version documented in README and CLAUDE.md.
- **Reviewer context preservation across rounds (convergence fix).** Each
  reviewer now "remembers what it noticed on previous rounds" so the
  review loop converges instead of re-litigating. Previously every seat
  was called each round with ONLY the current spec — the one-shot
  `claude --print` / `codex exec` subprocesses carry no session memory and
  the lead's `decisions.md` was fed to the LEAD's `revise()`, never to the
  reviewers — so each reviewer reviewed cold, re-raising consciously
  deferred/rejected findings and re-discovering issues, making the major
  count oscillate. On round N>1 the round runner now reconstructs each
  seat's prior context from PERSISTED artifacts (its OWN prior critique
  files — `reviews/rNN/codex.md` for Reviewer A, `reviews/rNN/claude.md`
  for Reviewer B — plus the lead's per-finding rulings from
  `decisions.md`) and passes it as `CritiqueInput.prior_context`. Each
  reviewer sees ONLY its own history (never the other seat's), framed by
  an explicit convergence instruction (verify whether each prior finding
  is now resolved; do not re-raise a finding the lead consciously
  deferred/rejected with a rationale unless it regressed; concentrate on
  new or still-unresolved issues). Because the context is rebuilt from
  on-disk artifacts it survives `resume` automatically, and missing /
  partial / unparseable files degrade gracefully to round-1 behavior.
  Bounded to the last 3 rounds and capped at 8000 chars so the prompt
  cannot grow unboundedly. New module: `src/loop/prior-context.ts`.
- **Config-driven models (headline fix).** `samospec` now honors
  `adapters.{lead,reviewer_a,reviewer_b}.{model_id,fallback_chain}` from
  `.samo/config.json` everywhere adapters are built (`new`, `resume`,
  `iterate`, `status`, `brief`). Previously every call-site constructed
  adapters with their hardcoded pinned defaults and a fresh resolver, so
  editing `model_id` in the config did nothing. A new
  `src/adapter/from-config.ts` factory reads the config and builds the
  lead / reviewer-A / reviewer-B adapters (and the shared Claude resolver
  for the lead + reviewer-B coupled fallback) from the configured pins,
  falling back to sensible defaults when the config is absent.
- **Resumable reviews.** A revise timeout drops a round into
  `lead_terminal`; `resume`/`iterate` no longer dead-end there. When the
  round's reviewer critiques are persisted under
  `.samo/spec/<slug>/reviews/rNN/`, the lead revise is retried reusing the
  saved critiques without re-running (or re-paying for) the reviewers.
  Falls back to a fresh round only when the critiques are missing or
  unparseable.
- **Non-TTY iterate robustness.** Multi-round `iterate` in a non-TTY
  context no longer dies between rounds on samospec's own artifact churn
  (the post-commit `state.json` rewrite, freshly written `reviews/rNN/`
  files). When the only dirty paths are samospec-managed artifacts, the
  non-TTY dirty guard auto-incorporates them; a genuine `SPEC.md` edit or
  any foreign file still triggers the `--on-dirty` refusal.
- **Dedupe interview questions (samo.team #435, blocks #433).** The lead
  was observed emitting two interview questions with identical text
  (Q5 = Q6), which then hung the downstream persona/spec pipeline
  forever on the duplicate. Fix layers: (a) prompt now explicitly
  forbids duplicates and paraphrases ("Every question must be
  DISTINCT"), (b) `runInterview` normalizes question text (trim +
  collapse whitespace + lowercase) and re-prompts the lead once with a
  stricter instruction that names the offending text when a duplicate
  is detected, (c) if the retry still contains duplicates,
  `runInterview` throws `InterviewTerminalError` rather than handing a
  malformed question set downstream — the caller surfaces it as the
  existing `lead_terminal` exit-code-4 path instead of silently
  hanging. Hard cap of 1 retry; covered by 4 new test cases.

---

## [0.8.0] - 2026-05-08

### Added

- **Implementation-stage first sprint planning (#152).**
  Added a planner that extracts the accepted spec's team and Sprint 1
  tasks, builds deterministic GitHub issue titles/bodies, supports
  dry-run output, and uses duplicate-resistant issue markers through an
  injectable GitHub issue adapter.

- **Implementation autonomy policy model (#153).**
  Added conservative defaults, explicit policy parsing, auditable
  implementation-run snapshots, and prompt rendering for merge
  authority, work scope, follow-up issue authority, and review
  authority. Snapshot rendering is validated against the structured
  policy so prompt authority cannot be silently widened.

- **PR lifecycle gate model (#155).**
  Added lifecycle evaluation for GitHub CI, REV status, blocking review
  findings, required testing evidence, and merge/release policy.

### Changed

- Lead and reviewer prompts can now carry the selected implementation
  autonomy policy so downstream implementation agents receive the
  manager's operating constraints.

## [0.7.1] - 2026-05-07

### Fixed

- **Persona proposal now preserves the original idea in lead ask calls (#150).**
  The persona phase now forwards `input.idea` into the adapter `AskInput`
  on both the initial persona proposal and schema-repair retry, so the
  lead keeps the user's project intent when the adapter builds its
  authoritative idea prompt context.

- **Reviewer A no longer silently dropped on auth/exit failures (#148).**
  Three diagnostic bugs combined to misclassify codex CLI failures as
  `schema_violation` and bury the real cause:
  1. `classifyReviewerError` matched the literal word "schema" in the
     prompt-echo (the critique prompt itself describes the JSON
     review-taxonomy schema) before any other keyword. An auth/exit-1
     failure with a stderr-echoed prompt got stamped
     `schema_violation`.
  2. `sanitizeErrorMessage` truncated the error to the FIRST 500
     chars. Codex emits its banner + prompt-echo first and the
     actionable diagnostic (e.g. `401 Unauthorized`) last, so the
     prefix slice discarded exactly what operators needed.
  3. `classifyExit`'s retryable-stderr regex `\b5\d{2}\b` matched ANY
     three-digit number 500-599, including token counts and 3-digit
     substrings of session UUIDs, false-positiving exit failures into
     "timeout" and chewing through the capped-retry budget.

  The classifier now (a) prefers the adapter's structured
  `payload.reason` (Codex/Claude both expose one), (b) when falling
  back to keywords, checks auth/exit/timeout BEFORE schema, (c) keeps
  the TAIL of the message preserving the adapter prefix, and
  (d) requires an `HTTP` or `status` tag on 5xx digits. Fixes the
  silent reviewer-A failure observed in samo.team production where
  the service user lacked codex auth — auth failures now surface as
  `auth_failed` with the `401 Unauthorized` line visible in
  `round.json`. Cross-filed against samo.team#188.

- **Interview questions focus on project substance instead of repeatedly
  reopening tech-stack choices (#146).**

- **Reviewer revise timing has a wider CI-safe clamp margin (#147).**

## [0.7.0] - 2026-04-23

### Added

- **`samospec new --interview-protocol jsonl` for machine consumers.**
  A new opt-in mode that makes the 5-question interview drivable over
  stdio by a wrapping UI (or any CI tool). When the flag is set, stdout
  is reserved exclusively for a newline-delimited JSON event stream:
  `{"type":"persona-proposal","v":1,"persona":"…","skill":"…","rationale":"…"}`,
  one `{"type":"question","v":1,"id":"qN","text":"…","options":[…]}`
  per interview question, and a terminal `{"type":"complete","v":1}`
  emitted after the run succeeds. The consumer replies on stdin with
  one JSON object per line:
  `{"type":"persona-answer","v":1,"kind":"accept|edit|replace",…}` and
  `{"type":"answer","v":1,"id":"qN","choice":"…","custom"?:"…"}`. Every
  event on the wire — outbound and inbound — carries `v: 1`, the
  protocol version. Consumers can sniff breaking changes without a
  negotiation handshake, and samospec rejects inbound events with a
  missing or unsupported `v` field with a clear, non-stack-trace error
  message. When a breaking change lands the number bumps; additive
  fields within a major version do not. Question count is bounded by
  the lead's output (0..5) — consumers must not hard-code a fixed
  count. When both `--yes` and `--interview-protocol jsonl` are passed,
  the JSONL resolver wins (interview runs via the protocol; `--yes`
  auto-accept is ignored) so persona-adaptive questions are not
  silently bypassed. Human-facing status notices are rerouted from
  stdout to stderr (same channel as `--verbose` diagnostics from #77)
  so the stdout event stream stays parseable by any JSON-line reader.
  The flag bypasses the non-TTY refusal from #114 because the protocol
  _is_ the non-TTY driver — consumers that were forced to pick `--yes`
  and lose persona-adaptive questions now have a faithful alternative.
  Back-compat: all existing modes (interactive TTY, `--yes`,
  `--accept-persona`, `--answers-file`) are unchanged. New exports from
  `src/cli/non-interactive.ts`: `PROTOCOL_VERSION`,
  `buildJsonlProtocolResolvers`, `emitProtocolComplete`,
  `JsonlProtocolOptions`, `PersonaProposalEvent`, `QuestionEvent`,
  `CompleteEvent`, `ProtocolOutEvent`. New field on `RunNewInput`:
  `suppressStdout` (reroutes notice lines to stderr when `true`).

---

## [0.6.2] - 2026-04-23

### Added

- **`--verbose` now listed in `samospec iterate --help`** (#137). The
  flag was accepted (as a no-op alias for default-verbose behavior)
  since v0.6.1, but the help block didn't document it. Now
  discoverable.

### Fixed

- **Claude adapter: invalid-key detection now covers the repair-retry
  path too** (#138). Previously, if the Anthropic API key became
  invalid between the first spawn and the repair-retry spawn (rare but
  possible), the error fell through to `schema_violation` instead of
  the actionable `claude_cli_auth_failed` reason. The check now fires
  only when JSON parsing has already failed, so valid spec JSON
  containing the phrase as body text cannot false-positive.
- **Protected-branch refusal in `samospec iterate`** (#139). The
  commit path was still using the pre-#126 bare wording; now matches
  `src/cli/new.ts` — names the "built-in default" source and
  recommends the `samospec/<slug>` branch convention.

### Changed

- **Codex `effort: "max"` now maps to `xhigh` reasoning** (was
  `high`) (#140). Matches CLAUDE.md's "strongest latest" product
  thesis. Users with `effort: "max"` in `.samo/config.json` will see
  higher reasoning cost and higher review quality. To pin the previous
  behavior, set `"effort": "high"` explicitly. Closes #140.

### CI

- **CI release path verified with rotated NPM_TOKEN.** This release
  exercises the publish workflow end-to-end after NPM_TOKEN was
  rotated to a granular token with explicit "all unscoped" packages.
  Closes #121 if the publish lands cleanly.

---

## [Unreleased]

### Fixed

- **`samospec iterate` no longer crashes at the first-push consent
  prompt in non-TTY contexts** (#136). Headless / CI / background-shell
  runs that reached a round boundary in a fresh repo crashed with
  `ERR_USE_AFTER_CLOSE` when the push-consent readline fired after
  round 1. The prompt now participates in the #114 non-TTY safety net:
  new `--push-consent <yes|no>` flag answers the prompt without
  touching stdin, `--yes` on `iterate` implies `--push-consent yes`,
  and non-TTY runs with neither flag (nor persisted consent) fail fast
  BEFORE round 1 with a message naming the four escape hatches
  (`--push-consent yes`, `--push-consent no`, `--yes`, `--no-push`).
  TTY behavior is unchanged.

---

## [0.6.1] - 2026-04-23

### Added

- **`--yes` flag documented in README (#122):** README now lists
  `samospec new --yes` under the useful-flags section so samo.team's
  headless UI (and any other automation surface) can discover it
  without grepping the CHANGELOG. Also mentions `iterate`'s
  `--on-dirty` for symmetry. SPEC §10 v1 surface updated to include
  the three non-TTY automation flags. No behavior change — the flag
  itself landed in #114 / v0.6.0.

### Changed

- **Readable `samospec` help output:** the zero-arg / unknown-command
  USAGE banner was a dense wall of text — flag lists wrapped across
  3 lines under each command header, and 30-char-indented paragraphs
  ran together unreadably on wider terminals. Restructured into two
  clean sections: a one-line-per-command summary table, followed by
  per-command `Options for …` groups where each flag sits on its own
  line with a wrapped, indented description. The baseline-sections
  enumeration for `--skip` now word-wraps at 78 cols via a small
  `wrapList` helper rather than emitting a single ~105-char line.

### Tests

- **Contract test for `--yes` headless path (#122):** new regression
  test pins three invariants the UI depends on:
  `state.json.persona.accepted === true`, every interview answer has
  `choice === "decide for me"`, and the resolver path never reads
  from `process.stdin`. Previous coverage only asserted `exitCode`.

### CI

- **npm publish HTTP trace + sanitized diagnostics (#125):** the
  `publish` workflow now runs `npm publish --access public --loglevel=http`
  and prints a filtered `npm config ls -l` plus a `whoami` HTTP status
  probe before the PUT. Produces the trace issue #121 needs to resolve
  the CI-only 404-on-new-version behavior. npm 11 redacts credential
  fields from `config ls -l` output; the grep filter is belt-and-
  suspenders; Authorization is redacted in npm's own HTTP log and
  GitHub Actions secret masking is a final backstop. No change to the
  publish path itself — diagnostics only.

---

## [0.6.0] - 2026-04-22

### Added

- **Non-TTY automation for `new` + `iterate` (#114 / #117):**
  `samospec new` now accepts `--yes`, `--accept-persona`, and
  `--answers-file <path>` so it can run in CI / piped / background
  contexts without touching readline. `--answers-file` loads a JSON
  file shaped `{ "answers": [s, s, s, s, s] }` (exactly 5 entries).
  `samospec iterate` gained `--on-dirty <incorporate|overwrite|abort>`
  for the uncommitted-edits prompt. When stdin is not a TTY and no
  automation flag is set, both commands exit 1 fast with an actionable
  message instead of crashing with `ERR_USE_AFTER_CLOSE` or
  readline-deadlocking.
- **`--verbose` on `samospec new` (#77 / #116):** flag was wired
  through the parser in v0.3.0 but silently ignored; now emits
  `[verbose +Nms] ...` diagnostic lines on stderr — per-phase entry
  traces (persona / context / interview / draft) and post-write
  byte-size notices for SPEC.md and TLDR.md. Stdout unchanged in both
  modes so scripts parsing final-summary lines keep working.

### Fixed

- **`iterate` honors `--max-session-wall-clock-ms` (#91 / #115):** the
  flag was silently dropped by `parseIterateArgs` (only `new` honored
  it). Now parsed, threaded into `runIterate`, and enforced both
  between rounds and inside each seat call via `withSessionDeadline`.
  On cap: exit 4 with `session-wall-clock` in stderr and
  `state.exit.reason = "lead-terminal:wall_clock"`. The argv parser
  also replaces the previous silent-drop of unknown `--` flags with an
  explicit error, so typos like `--rouns 5` now fail fast.
- **`iterate` lead revise per-call timeout + whole-round retry
  (#92 / #118):** the lead's `revise()` call now has a hard outer
  deadline enforced at the round runner. When revise exceeds the
  configured timeout (default 600 s, override via
  `budget.max_revise_call_ms` or `callTimeouts.revise_ms`), the round
  cancels, re-runs reviewers, and calls revise once more. A second
  timeout surfaces as `lead_terminal` (exit 4) with
  `state.exit.reason = "lead-terminal:revise_timeout"`. Observed live
  on `todo-stream` r07 — 25+ min hung before SIGKILL; now capped at
  `2 × timeout`. The per-call cap honors the session wall-clock budget
  from #91 (iterate threads `remainingSessionMsFn` into `runRound`),
  so a hang near the end of a session still terminates at the session
  cap. `RunRoundOutcome` exposes separate `reviewersRetried` /
  `reviseRetried` signals (legacy `retried` kept as their OR) and
  `changelog.md` emits a distinct note per retry kind — "reviewers
  retried this round (SPEC §7)" vs. "lead revise retried after
  timeout (#92)".
- **CI publish 404 (#113 / #119):** the publish workflow failed
  every run under node 20 (npm 10.8.2) with
  `npm error 404 PUT /samospec`, while the same token published fine
  from local under npm 11.x. Root cause: an npm 10.8.2 regression
  with granular-token PUTs. Upgraded the publish job to node 24
  (ships npm 11.x) and added a diagnostic step that logs
  node / npm / registry before publish. Validated end-to-end via
  `workflow_dispatch` with `tag=v0.5.0` — got the correct
  "cannot publish over previously-published version" response.
  Future releases will publish automatically.

---

## [0.5.0] - 2026-04-22

### Added

- **Architecture schema + ASCII diagram (#107 / #109):** every spec now
  ships a machine-readable `.samo/spec/<slug>/architecture.json`
  (Zod-validated; `version: "1"`, nodes / edges / groups / notes)
  alongside SPEC.md, and an auto-rendered ASCII diagram embedded
  between `<!-- architecture:begin -->` / `<!-- architecture:end -->`
  sentinels inside SPEC.md. The renderer is deterministic, capped at
  80 cols hard and ~40 lines soft (sibling groups collapse to
  `[N label]` when the soft cap trips), and zero-node schemas render
  a `(architecture not yet specified)` placeholder. `new` / `iterate`
  / `resume` all maintain architecture.json and re-render the SPEC.md
  block from it each round.
- **Progress + heartbeat during `iterate` (#101 / #104):**
  `samospec iterate` now emits a human-readable progress stream on stderr —
  round-start, per-phase start/complete with adapter identity + duration,
  and a heartbeat line every ~30 s for each active child (so long
  phases no longer look frozen). Stdout unchanged so scripts parsing
  the final-summary lines keep working. New `--quiet` flag suppresses
  progress + heartbeat; the final summary still lands on stdout.
- **npm publish workflow (#108):** `.github/workflows/publish.yml`
  triggers on GitHub Release publish (or manual `workflow_dispatch`
  with an explicit tag), verifies `package.json` version matches the
  tag, re-runs the CI gate (lint / format / typecheck / tests), then
  `npm publish --access public`. Release flow documented in
  `CLAUDE.md`. `--provenance` is deferred until a trusted-publisher
  config is set up on npmjs (tracked as a follow-up).

### Fixed

- **state.json bookkeeping after round commits (#102 / #105):** iterate
  now opens a small `spec(<slug>): finalize round N` follow-up commit
  so the working tree is clean on exit — including `lead_terminal`
  exit-4 and `push-consent-interrupted` exit-3 paths. A shared
  `finalizeBookkeeping` helper routes all terminal paths through the
  same flow. `state.head_sha` is populated with a reachable 40-char
  SHA (equals HEAD when no finalize follow-up commit was opened,
  HEAD~1 when it was) instead of `null`. `state.updated_at` tracks
  wall-clock via a central `nowIso()` helper rather than the frozen
  round-start timestamp. `verifyHeadSha` accepts both shapes.
- **Real `round.json` `started_at` / `completed_at` (#100 / #103):**
  timestamps are now captured at the actual round boundaries (start
  when the round begins, complete after the revise commit lands),
  not the invocation-time stamps that previously collapsed to the
  same instant.
- **Auto-commit the initial draft on `samospec new` (#94 / #99):**
  `new` used to leave the v0.1 draft staged-but-uncommitted in some
  phase orderings, so the immediately-following `iterate` hit the
  uncommitted-edits guard. The draft now commits cleanly as
  `spec(<slug>): draft v0.1` on every `new` path.
- **Unified next-action across `status` / `tldr` / `iterate` (#96 /
  #98):** the three commands previously emitted slightly different
  next-step phrasings for the same phase + round state. Consolidated
  into one `computeNextAction(state)` helper used by all three; every
  phase+round state transition has an assertion test.
- **Substitute finding IDs in `decisions.md` (#95 / #97):** template
  placeholders like `{{finding_id}}` persisted in committed
  decisions.md entries instead of the real IDs (`rA.3.missing-risk`,
  etc.). The template interpolation now runs at emit time.

### Changed

- **License → Apache-2.0 (#106):** `LICENSE` file added (verbatim
  canonical text); `package.json` `license` flipped from `UNLICENSED`
  to `Apache-2.0` and the `LICENSE` ships in the npm tarball.
- **README rewrite (#106):** live demo link, panel-architecture ASCII
  diagram, safety model, full command table, OAuth-first auth,
  deferred items rescoped from v0.1.0 to v1.1+. Badges (CI / npm /
  license / Bun).

### Known limitations

- Architecture schema + ASCII diagram shipped (#107 / #109); the lead
  adapter does not yet populate `architecture.json`, so all specs
  produced by this release render the
  `(architecture not yet specified)` placeholder until the
  lead-prompt enrichment lands.

---

## [0.4.1] - 2026-04-21

### Fixed

- **Codex pinned-model fallback under ChatGPT-auth (#88):** `gpt-5.1-codex-max`
  returns `exit 1` with an `invalid_request_error` JSON on stdout when
  rejected under ChatGPT-account auth. The adapter used to call
  `classifyExit(exitCode, stderr)` first and the empty stderr yielded
  "other", so the account-default fallback chain never fired. Fix scans
  stdout AND stderr for the error signature before classifying exit —
  stdout-carried error JSON wins regardless of exit code. Also adds
  `"not supported"` to the unavailable-phrase list.
- **Codex agentic-wrapper output parser (#88):** codex v0.120+ emits an
  agentic banner followed by `codex\n<JSON>\ntokens used…`. The legacy
  extractor matched the literal `codex\n` prefix anywhere and produced a
  partial JSON fragment, failing with `schema_violation`. Now requires the
  next non-blank line after `codex\n` to start with `{`, guarded against
  stray `codex` tokens inside the wrapped content.

---

## [0.4.0] - 2026-04-21

### Added

- **Idea precedence over slug cues (#85):** lead and reviewer prompts now
  include an AUTHORITATIVE idea framing block ahead of any slug-derived
  hint. Fixes a failure mode where e.g. a slug `todo-stream` made Claude
  draft a CRUD todo app despite an explicit "NOT a CRUD app" clarifier in
  `--idea`.
- **Reviewer B contradiction detection (#85):** when an idea is present,
  Reviewer B's critique prompt receives a contradiction-detection directive
  that flags any section of the revised spec that deviates from the
  original idea.

---

## [0.3.1] - 2026-04-21

### Fixed

- **Bun spawn hang on SIGKILL (#81):** `new Response(stream).text()` blocks
  waiting for EOF even after `SIGKILL`, so `spawnCli` never resolved on
  timeout (observed live: a 22+ minute hang). Fix uses an `AbortController`
  with a manual `ReadableStream` reader and `Promise.race` so the stream
  read unblocks within `timeoutMs` of the kill signal.
- **Per-call timeout + session wall-clock in `runNew` (#83):** the session
  wall-clock budget is now honored on every `ask`/`revise` call — each is
  wrapped in `withDeadline()` against the session deadline, so a hung
  adapter can no longer pin the full session. On cap, `runNew` exits 4
  with `session-wall-clock` in stderr.

---

## [0.3.0] - 2026-04-21

### Added

- **Auto-init git + empty commit (#72 / #65):** first `samospec init` in
  a non-git or empty-HEAD directory either prompts or (`--yes`)
  auto-creates `.git/` plus an initial empty commit.
- **Next-step hints everywhere (#71):** `samospec resume <slug>` prints
  `next: samospec iterate <slug>` or `next: samospec publish <slug>`
  depending on phase. `samospec iterate` prints
  `next: samospec publish <slug>` on success stops and recovery
  guidance on failure stops.
- **`--force` archive naming matches SPEC §10 (#69):**
  `.samo/spec/<slug>.archived-YYYY-MM-DDThhmmssZ/` (ISO 8601 UTC, no
  colons so it's Windows-portable, with `-1` / `-2` collision suffix on
  same-second runs). Was `.bak.<ts>` in v0.2.0.
- **`scripts/bump-version.ts` (#57):** release-prep script that bumps
  `package.json` and scaffolds a CHANGELOG entry. Prevents the tag /
  `package.json` drift that caused v0.1.0 / v0.1.1 mismatches.

### Fixed

- **Reviewer-failure convergence guard (#64):** when both reviewers fail
  in a round, the lead's `ready=true` is no longer silently accepted.
  `reviewers-exhausted` is now the dominant stopping reason over `ready`
  / `semantic-convergence`. Prevents shipping an un-reviewed v0.N spec.
- **Codex preflight label under OAuth (#70 / #80):** under ChatGPT OAuth
  (no `OPENAI_API_KEY`), reviewer_a preflight cost now reads
  `unknown — OAuth (no per-token cost visibility)` instead of a
  misleading dollar figure. Wired end-to-end through `runPreflight`.
- **`--force` on existing slug dir (#63 / #68):** `samospec new --force`
  was silently ignored when the slug dir already existed. Now archives
  the existing dir and proceeds.
- **`samospec publish` base-branch push (#67):** `gh pr create` failed
  when local `main` had not been pushed to the remote. Now pushes the
  base branch first.
- **`samospec init --yes` on non-git dirs (#79):** `runInitCommand` was
  discarding `--yes`, so auto-git-init never fired from the CLI path.

---

## [0.1.1] - 2026-04-20

### Fixed

- **Codex under ChatGPT-account auth (#54 / #55):** the pinned models
  `gpt-5.1-codex-max` / `gpt-5.1-codex` are not available on ChatGPT
  subscription accounts, so v0.1.0 exhausted the fallback chain and left
  Reviewer A failing every round. v0.1.1 adds an implicit account-default
  tier after the explicit pins (one more call with `--model` omitted),
  correctly classifies codex's exit-0 `invalid_request_error` stdout JSON
  as `model_unavailable` instead of `schema_violation`, and lists every
  attempted tier in the terminal error message. New opt-out:
  `codex.accountDefaultFallback: false`.

---

## [0.2.0] - 2026-04-20

### Added

- **Baseline SPEC.md section template (#58):** every generated spec now
  includes nine mandatory sections by default: version header, goal &
  why, user stories (≥3), architecture, implementation details, tests
  plan with red/green TDD, team of veteran experts, implementation plan
  with sprints, and embedded changelog. Pass `--skip <list>` to opt out
  of specific sections. `buildRevisePrompt` and `buildAskPrompt` are
  now exported for tests.
- **Structured decisions array on `revise()` (#59):** `ReviseOutput` gains an
  optional `decisions[]` field (verdict: accepted/rejected/deferred). When
  present, the loop serializes it to `decisions.md` with per-round headers and
  updates `changelog.md` with real accepted/rejected/deferred counts. When
  absent, falls back to "no decisions recorded this round" (backward compat).
- `buildBaselineSectionsBlock()` helper exported from `claude.ts`.
- `ReviseDecisionSchema`, `ReviseDecision`, `BASELINE_SECTION_NAMES`,
  `BaselineSectionName` exported from `schemas.ts` / `types.ts`.
- `reviseDecisionsToReviewDecisions()` helper in `decisions.ts`.

### Changed

- **Reviewer B persona (#58):** system prompt now explicitly instructs
  Reviewer B to raise `missing-requirement` findings for any missing
  mandatory baseline section.
- **Round decision extraction (#59):** `runRound` prefers
  `revised.decisions` array (v0.2.0+) over the legacy
  `extractDecisions(rationale, spec)` path.

### Fixed

- **Stale scaffolding text (#60):** removed "review loop lands in
  Sprint 3" and "--no-push default active; push consent gate ships in
  Sprint 3" from `samospec new` stdout. Replaced with accurate
  next-step hint: `samospec iterate <slug>` or `samospec resume <slug>`.
  Same cleanup in `samospec resume` happy-path output.
- `decisions.md` seed no longer contains "Populated during Sprint 3".
- **Codex ChatGPT-account auth (#54):** three tangled bugs fixed together.
  (1) Exit-0 stdout `invalid_request_error` JSON (the real shape Codex emits
  when a pinned model is unsupported under ChatGPT-account auth) was
  misclassified as `schema_violation`; now correctly classified as
  `model_unavailable` via a pre-parse stdout check.
  (2) After both explicit pins (`gpt-5.1-codex-max`, `gpt-5.1-codex`) fail
  with `model_unavailable`, the adapter now attempts one final call with
  `--model` omitted (account-default tier), letting codex pick the
  account's supported model. On success, `AskOutput.account_default: true`
  is set and `samospec status` surfaces the degraded resolution.
  (3) When all three tiers fail, the terminal error detail lists every
  attempted tier for diagnosis.
  New config key: `adapters.reviewer_a.account_default_fallback` (default
  `true`); set to `false` to force explicit-pin-only mode.
- **OAuth is the primary auth mode** (#48): reverts PR #47's architectural
  error. `claude /login` OAuth sessions are now fully supported for
  non-interactive work calls — no `ANTHROPIC_API_KEY` required. Stale env
  vars preempt OAuth; `samospec doctor` warns with unset guidance.
- Preflight cost label for OAuth adapters changed from
  `unknown — subscription auth (API key required)` to
  `unknown — OAuth (no per-token cost visibility)`.
- Doctor auth check now runs a live probe (`echo "probe" | claude -p`)
  and classifies the result: OK on success, WARN with specific guidance on
  `Invalid API key` (stale env var), not-authenticated (run `claude /login`),
  or other failure (generic message).
- SPEC §11 rewritten: OAuth is primary; API key is alternative; §18 open
  question refined to per-call token visibility (not whether non-interactive
  works at all).

---

## [0.1.0] - 2026-04-19

First public release. v1.0 feature set per `.samo/blueprints/SPEC.md`.

### Added

- `samospec init` — initialise `.samo/` config directory in any git repo
  (SPEC §5 Phase 1, §10).
- `samospec new <slug> --idea "..."` — lead persona proposal, five-question
  strategic interview, v0.1 draft commit on `samospec/<slug>` branch
  (SPEC §5 Phases 2-5).
- `samospec iterate [<slug>]` — review loop: Reviewer A (Codex, security/ops
  persona) and Reviewer B (Claude, QA/testability persona) in parallel; lead
  revision; version bump; convergence detection via trigram-Jaccard (§12).
- `samospec publish <slug>` — promote SPEC.md to `blueprints/<slug>/SPEC.md`,
  commit, consent-gated push, PR via `gh`/`glab` (SPEC §5 Phase 7).
- `samospec resume [<slug>]` — resume a paused session from last committed
  round state; offline and non-fast-forward paths handled (SPEC §8).
- `samospec status [<slug>]` — print phase, round, version, exit reason, and
  push-consent summary (SPEC §10).
- `samospec doctor` — full environment check: CLI availability, auth (including
  subscription-auth escape per §11), git health, lockfile, config sanity,
  entropy scan, global-config contamination (§14), push-consent per remote,
  calibration state, PR-open capability.
- Publish lint (SPEC §14): hard warnings for missing file paths; soft warnings
  for unknown commands, ghost branches, and adapter/model drift.
- First-push consent flow: per-repo, per-remote-URL, persisted in
  `.samo/config.json` (SPEC §8).
- Preflight cost estimate: calibrated from prior sessions, shown before any
  paid lead call (SPEC §11).
- Dogfood scorecard test (`tests/dogfood/scorecard.test.ts`): 5-criterion
  version-agnostic check against frozen template (SPEC §13 item 11, §17).
- Subscription-auth escape: wall-clock + iteration caps replace token budgets
  when Claude Max/Pro cannot report usage (SPEC §11).
- Entropy scan (best-effort) + global-config contamination detection in doctor.

### Distribution

- npm package: `bunx samospec` or `bun install -g samospec`.
- Requires Bun >= 1.2.0. `npx` not supported in v0.1.0.
- Source: https://github.com/NikolayS/samospec

### Not in v0.1.0 (deferred)

- Homebrew / apt / standalone binary.
- Gemini and OpenCode adapters.
- Non-software persona packs.
- `samospec compare`, `samospec diff`, `samospec export`.
- `samospec experts set` — edit `.samo/config.json` manually.
- Weekly live CI workflow against real CLIs (TODO, post-v0.1).
