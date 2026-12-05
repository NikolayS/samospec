// Copyright 2026 Nikolay Samokhvalov.

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import * as readline from "node:readline/promises";
import path from "node:path";

import { ClaudeAdapter } from "./adapter/claude.ts";
import { CodexAdapter } from "./adapter/codex.ts";
import {
  buildLeadAdapter,
  buildReviewLoopAdaptersFromConfig,
} from "./adapter/from-config.ts";
import {
  BASELINE_SECTION_NAMES,
  type Adapter,
  type EffortLevel,
} from "./adapter/types.ts";
import {
  EFFORT_PROMPT_CHOOSE,
  EFFORT_PROMPT_INTRO,
  effortIsPinned,
  parseEffortFlag,
  resolveAllSeatEfforts,
  resolvePromptedEffort,
} from "./adapter/effort.ts";
import { runInit } from "./cli/init.ts";
import { runDoctor, type DoctorAdapterBinding } from "./cli/doctor.ts";
import {
  runIterate,
  type IterateResolvers,
  type ManualEditResolver,
  type PushConsentResolver,
  type PushOptions,
  type SeatDiagnostics,
} from "./cli/iterate.ts";
import {
  describePrCapability,
  loadPersistedConsent,
} from "./git/push-consent.ts";
import { runNew, type ChoiceResolvers } from "./cli/new.ts";
import {
  buildJsonlProtocolResolvers,
  buildNonInteractiveResolvers,
  emitProtocolComplete,
  loadAnswersFile,
  loadIdeaFile,
  loadInterviewRulesFile,
} from "./cli/non-interactive.ts";
import { runBrief } from "./cli/brief.ts";
import { runPublish } from "./cli/publish.ts";
import {
  PERSONA_FORM_RE,
  extractSkill,
  type PersonaChoice,
  type PersonaProposal,
} from "./cli/persona.ts";
import { runResume } from "./cli/resume.ts";
import { runStatus, type StatusAdapterBinding } from "./cli/status.ts";
import {
  allFilesAreSamospecManaged,
  type ManualEditChoice,
} from "./git/manual-edit.ts";
import { specSlugDirRelPosix } from "./paths.ts";
import packageJson from "../package.json" with { type: "json" };

export interface CliResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

/**
 * A parse failure that carries an explicit exit code. Most arg-parse
 * errors exit 1 (a plain `string` return), but a bad `--effort` value
 * exits 2 (usage error, distinct from "missing slug"). The command
 * handlers detect this shape and use its `exitCode`.
 */
interface ParseError {
  readonly parseError: true;
  readonly message: string;
  readonly exitCode: number;
}

function isParseError(v: unknown): v is ParseError {
  return (
    typeof v === "object" &&
    v !== null &&
    (v as Record<string, unknown>)["parseError"] === true
  );
}

/**
 * Parse a `--effort <level>` flag value (shared by `new` and `iterate`).
 * On a bad value, returns a {@link ParseError} with exit code 2 and a
 * message prefixed with the command name.
 */
function parseEffortArg(
  command: "new" | "iterate",
  raw: string,
): EffortLevel | ParseError {
  const parsed = parseEffortFlag(raw);
  if (parsed.ok) return parsed.value;
  return {
    parseError: true,
    message: `samospec ${command}: ${parsed.error}`,
    exitCode: 2,
  };
}

/**
 * Resolve the unified per-seat effort for a command, optionally prompting
 * the user interactively.
 *
 * Precedence (documented): `--effort` flag > per-seat
 * `adapters.<seat>.effort` config > unified `high` default.
 *
 * Interactive prompt: when stdin IS a TTY, no `--effort` flag was passed,
 * config doesn't pin any seat's effort, and we are NOT in a
 * non-interactive context (`--yes` / `--no-interactive` / jsonl), prompt
 * the user once at startup with a concise depth/speed tradeoff
 * explanation. The chosen level (default `high` on empty input)
 * overrides all seats uniformly — exactly as the `--effort` flag would.
 *
 * In any non-interactive context (piped stdin, `--yes`, jsonl) the prompt
 * is skipped and per-seat config / unified default apply.
 *
 * `promptFn` is injected so this is testable without a real TTY; the
 * production caller passes a readline-backed prompt. When `promptFn` is
 * undefined, no prompt is issued regardless of the gate.
 *
 * Exported for unit testing the interactive-prompt gate.
 */
export async function resolveSeatEffortsWithPrompt(input: {
  readonly cwd: string;
  readonly flagEffort?: EffortLevel;
  readonly stdinIsTty: boolean;
  readonly nonInteractive: boolean;
  readonly promptFn?: () => Promise<string>;
}): Promise<ReturnType<typeof resolveAllSeatEfforts>> {
  const pinned = effortIsPinned({
    cwd: input.cwd,
    ...(input.flagEffort !== undefined ? { flagEffort: input.flagEffort } : {}),
  });

  // Interactive prompt gate: TTY, not pinned, not a non-interactive run.
  if (
    !pinned &&
    input.stdinIsTty &&
    !input.nonInteractive &&
    input.promptFn !== undefined
  ) {
    const raw = await input.promptFn();
    const chosen = resolvePromptedEffort(raw);
    // The prompted choice behaves like the flag: overrides every seat.
    return resolveAllSeatEfforts({ cwd: input.cwd, flagEffort: chosen });
  }

  return resolveAllSeatEfforts({
    cwd: input.cwd,
    ...(input.flagEffort !== undefined ? { flagEffort: input.flagEffort } : {}),
  });
}

/**
 * Build the readline-backed effort prompt function for interactive runs.
 * Prints the tradeoff explanation to stdout, then asks for a choice.
 * Returns the raw answer (caller maps empty/unknown to the high
 * default via {@link resolvePromptedEffort}). The interface is closed
 * after the single question.
 */
function makeEffortPromptFn(): () => Promise<string> {
  return async (): Promise<string> => {
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
    });
    try {
      process.stdout.write(EFFORT_PROMPT_INTRO);
      const ans = await rl.question(EFFORT_PROMPT_CHOOSE);
      return ans.trim();
    } finally {
      rl.close();
    }
  };
}

/**
 * Compute whether `samospec new` runs non-interactively (so the effort
 * prompt — and any other readline prompt — is skipped). The prompt MUST
 * be skipped under `--interview-protocol jsonl`, `--yes`,
 * `--accept-persona`, or when stdin is not a TTY (piped / CI). Missing
 * any one of these (e.g. forgetting jsonl) would reintroduce the #114
 * class of readline-on-non-TTY crash, so the derivation is extracted and
 * pinned here. Behaviour-preserving extraction of the inline expression
 * in {@link runNewCommand}.
 *
 * Exported for unit testing the non-interactive seam.
 */
export function deriveNewNonInteractive(
  parsed: {
    readonly yes: boolean;
    readonly acceptPersona: boolean;
    readonly interviewProtocol?: "jsonl";
  },
  stdinIsTty: boolean,
): boolean {
  const jsonlMode = parsed.interviewProtocol === "jsonl";
  return jsonlMode || parsed.yes || parsed.acceptPersona || !stdinIsTty;
}

/**
 * Compute whether `samospec iterate` runs non-interactively. Unlike
 * `new`, iterate has NO persona/jsonl interview surface, so its
 * non-interactive set is intentionally narrower: only `--yes` or a
 * non-TTY stdin suppress the effort prompt. This asymmetry with
 * {@link deriveNewNonInteractive} is deliberate; the function is
 * extracted so a future drift (e.g. accidentally folding in
 * `acceptPersona`, which iterate doesn't even parse) is caught by a
 * test. Behaviour-preserving extraction of the inline expression in
 * {@link runIterateCommand}.
 *
 * Exported for unit testing the non-interactive seam.
 */
export function deriveIterateNonInteractive(
  parsed: { readonly yes: boolean },
  stdinIsTty: boolean,
): boolean {
  return parsed.yes || !stdinIsTty;
}

/**
 * Test-only dependency injection seam for `runCli`. Production callers
 * (`src/main.ts`) pass nothing, so every field falls back to the real
 * implementation (live `ClaudeAdapter`, `process.cwd()`) and behaviour
 * is byte-for-byte identical to before this seam existed.
 *
 * Tests use it to drive `samospec new` end-to-end against a scripted
 * fake adapter inside a throwaway git repo, so the full
 * argv → parse → idea resolution → `runNew` → on-disk spec path can be
 * asserted without contacting the real Claude CLI.
 */
export interface RunCliDeps {
  /** Adapter used by `samospec new`. Defaults to the live lead adapter. */
  readonly newAdapter?: Adapter;
  /** Working directory for `samospec new`. Defaults to `process.cwd()`. */
  readonly cwd?: string;
}

const VERSION_FLAGS: ReadonlySet<string> = new Set([
  "version",
  "-v",
  "--version",
]);

/**
 * Wrap a comma-separated list of items across lines of at most `width`
 * visible chars, prefixing every line (including the first) with `indent`.
 * Used so the baseline-sections enumeration in USAGE stays readable on
 * narrow terminals instead of blowing past 80 chars on one line.
 */
function wrapList(
  items: readonly string[],
  indent: string,
  width: number,
): string {
  const lines: string[] = [];
  let current = indent;
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (item === undefined) continue;
    const isLast = i === items.length - 1;
    const piece = isLast ? item : `${item},`;
    const candidate =
      current === indent ? current + piece : `${current} ${piece}`;
    if (candidate.length > width && current !== indent) {
      lines.push(current);
      current = indent + piece;
    } else {
      current = candidate;
    }
  }
  lines.push(current);
  return lines.join("\n");
}

const USAGE =
  "Usage: samospec <command> [options]\n" +
  "\n" +
  "Commands:\n" +
  "  init              Create or refresh .samo/ in the current repo.\n" +
  "  doctor            Diagnose CLI availability, auth, git, lock, and config.\n" +
  "  new <slug>        Start a new spec (persona + 5-question interview).\n" +
  "  resume [<slug>]   Resume an in-progress spec from state.json.\n" +
  "  iterate [<slug>]  Run review rounds until a stopping condition fires.\n" +
  "  status [<slug>]   Print phase, round, cost, wall-clock, and next action.\n" +
  "  publish [<slug>]  Promote to blueprints/<slug>/SPEC.md; commit, push, open PR.\n" +
  "  brief <slug>      Generate a summarized HTML brief — a derivative\n" +
  "                    summary of the published spec, NOT the spec itself.\n" +
  "  version           Print the samospec version and exit.\n" +
  "\n" +
  "Options for `new`:\n" +
  "  --idea <text>\n" +
  "      Initial idea text (default: the <slug>).\n" +
  "  --idea-file <path>\n" +
  "      Read the idea from a file instead of --idea. Preferred for long,\n" +
  "      structured ideas (AI agents, CI): avoids fragile shell-quoting.\n" +
  "      Mutually exclusive with --idea.\n" +
  "  --interview-rules-file <path>\n" +
  "      Rules from the operator running samospec (e.g. what the result\n" +
  "      cannot do yet), shown to the interview only; never added to\n" +
  "      the idea or the spec. UTF-8 text, at most 4000 bytes. Keep it\n" +
  "      outside the repository (or in a git-ignored path) and at a\n" +
  "      stable path until the interview has finished: `samospec\n" +
  "      resume` reads it again.\n" +
  "  --effort <max|high|medium|low|off>\n" +
  "      Unified reasoning effort for ALL seats (lead + both reviewers).\n" +
  "      Trades depth vs speed. Overrides per-seat config. Precedence:\n" +
  "      --effort flag > adapters.<seat>.effort in config > high\n" +
  "      (the default). In an interactive terminal with no flag/config\n" +
  "      pin, you are prompted once to choose. max is deepest/slowest;\n" +
  "      off is minimal/fastest; high is the deep default.\n" +
  "  --force\n" +
  "      Archive any existing run, then start fresh.\n" +
  "  --skip <sections>\n" +
  "      Omit baseline sections from the mandatory template\n" +
  "      (comma-separated, case-insensitive). Valid sections:\n" +
  wrapList(BASELINE_SECTION_NAMES, "      ", 78) +
  ".\n" +
  "  --max-session-wall-clock-ms <ms>\n" +
  "      Deprecated no-op. The session wall-clock kill was removed per\n" +
  "      Rule 10 (no wall-clock kill of dev LLM runs) and samo.team\n" +
  "      #415 + #424. The flag is still accepted (positive integer ms)\n" +
  "      for backward compatibility with existing scripts; the value is\n" +
  "      ignored. Allowed stop signals: inactivity heartbeat + SIGTERM.\n" +
  "  --verbose\n" +
  "      Emit per-phase and per-file diagnostics on stderr (stdout stays concise).\n" +
  "  --yes, --accept-persona\n" +
  "      Skip the persona-proposal readline prompt.\n" +
  "  --answers-file <path>\n" +
  "      Load 5-question interview answers from JSON\n" +
  '      (`{ "answers": [s, s, s, s, s] }`). One of --yes, --accept-persona,\n' +
  "      or --answers-file is required when stdin is not a TTY (#114).\n" +
  "  --interview-protocol jsonl\n" +
  "      Drive the interview over stdin/stdout using line-delimited JSON\n" +
  "      events. Stdout emits one JSON object per line:\n" +
  '      `{"type":"persona-proposal"…}`, `{"type":"question","id","text","options","select"?}`, `{"type":"complete"}`.\n' +
  '      Stdin consumes `{"type":"persona-answer","kind":"accept"|"edit"|"replace"}`\n' +
  '      and `{"type":"answer","id","choice","custom"?}`. Human-facing\n' +
  "      status messages route to stderr. Bypasses the non-TTY refusal\n" +
  "      (the protocol IS the non-TTY driver). For UI wrappers / CI.\n" +
  "\n" +
  "Options for `iterate`:\n" +
  "  --rounds <N>\n" +
  "      Cap the number of review rounds this session.\n" +
  "  --effort <max|high|medium|low|off>\n" +
  "      Unified reasoning effort for ALL seats (lead + both reviewers).\n" +
  "      Trades depth vs speed. Overrides per-seat config. Precedence:\n" +
  "      --effort flag > adapters.<seat>.effort in config > high\n" +
  "      (the default). In an interactive terminal with no flag/config\n" +
  "      pin, you are prompted once to choose. max is deepest/slowest;\n" +
  "      off is minimal/fastest; high is the deep default.\n" +
  "  --no-push\n" +
  "      Don't push round commits to the remote.\n" +
  "  --remote <name>\n" +
  "      Git remote name (default: origin).\n" +
  "  --quiet\n" +
  "      Suppress per-phase progress + heartbeat (default: verbose on stderr).\n" +
  "  --verbose\n" +
  "      Alias / no-op — iterate is verbose by default (see --quiet).\n" +
  "  --max-session-wall-clock-ms <ms>\n" +
  "      Deprecated no-op. The session wall-clock kill was removed per\n" +
  "      Rule 10 (no wall-clock kill of dev LLM runs) and samo.team\n" +
  "      #415 + #424. The flag is still accepted (positive integer ms)\n" +
  "      for backward compatibility; the value is ignored.\n" +
  "  --on-dirty <incorporate|overwrite|abort>\n" +
  "      Answer the uncommitted-edits prompt without reading stdin. Required\n" +
  "      when stdin is not a TTY and `.samo/spec/<slug>/` has dirty edits (#114).\n" +
  "  --push-consent <yes|no>\n" +
  "      Answer the first-push consent prompt without reading stdin. Required\n" +
  "      when stdin is not a TTY and the remote has no persisted consent (#136).\n" +
  "  --yes\n" +
  "      Accept everything non-interactively; implies --push-consent yes.\n" +
  "\n" +
  "Options for `publish`:\n" +
  "  --no-lint\n" +
  "      Skip the publish-time lint pass.\n" +
  "  --remote <name>\n" +
  "      Git remote name (default: origin).\n" +
  "\n" +
  "Options for `brief`:\n" +
  "  --out <path>\n" +
  "      Override the output path. Repo-relative or absolute.\n" +
  "      Default: <blueprints_dir>/<slug>/BRIEF.html. Use this to write\n" +
  "      directly into your static-site host's expected location\n" +
  "      (e.g. docs/<slug>/index.html for GitHub Pages /docs source,\n" +
  "      public/<slug>/index.html for GitLab Pages).\n" +
  "  --no-nojekyll\n" +
  "      Skip creating the repo-root `.nojekyll` marker file. By\n" +
  "      default `samospec brief` creates it (idempotently) so committed\n" +
  "      briefs render on GitHub Pages without a Jekyll round-trip.\n" +
  "  --ai\n" +
  "      Generate a rich HTML brief via the lead AI adapter (with a\n" +
  "      cross-vendor verifier pass) instead of the heuristic renderer.\n" +
  "      Produces SVG architecture diagrams (synthesized from\n" +
  "      architecture.json), scope tables, decision matrices, mobile-\n" +
  "      responsive layout. Result is cached in `.samo/cache/brief/`\n" +
  "      keyed by spec hash; re-runs return cached HTML for free.\n" +
  "  --no-cache\n" +
  "      With `--ai`: force fresh generation, ignore the cache.\n" +
  "  --no-verify\n" +
  "      With `--ai`: skip the verifier pass. Faster but the brief may\n" +
  "      contain claims that don't trace back to SPEC.md.\n";

/**
 * Default adapter bindings for `samospec doctor`. Uses the real
 * ClaudeAdapter and CodexAdapter (shipped in Sprints 2–3) so that
 * doctor probes the actual installed CLIs on the user's PATH. The
 * fake adapter is for tests only and must not appear here.
 */
function defaultAdapterBindings(): readonly DoctorAdapterBinding[] {
  return [
    { label: "claude", adapter: new ClaudeAdapter() },
    { label: "codex", adapter: new CodexAdapter() },
  ];
}

/**
 * Dispatch subcommands. Returns a Promise so async subcommands (doctor)
 * can resolve; synchronous subcommands (version, init) are wrapped.
 */
export async function runCli(
  argv: readonly string[],
  deps: RunCliDeps = {},
): Promise<CliResult> {
  const [command, ...rest] = argv;

  if (command !== undefined && VERSION_FLAGS.has(command)) {
    return {
      exitCode: 0,
      stdout: `${packageJson.version}\n`,
      stderr: "",
    };
  }

  if (command === undefined) {
    return { exitCode: 1, stdout: "", stderr: USAGE };
  }

  if (command === "init") {
    const yes = rest.includes("--yes") || rest.includes("--no-interactive");
    return runInit({ cwd: process.cwd(), ...(yes ? { yes: true } : {}) });
  }

  if (command === "doctor") {
    void rest;
    return runDoctor({
      cwd: process.cwd(),
      homeDir: homedir(),
      adapters: defaultAdapterBindings(),
    });
  }

  if (command === "new") {
    return runNewCommand(rest, deps);
  }

  if (command === "resume") {
    return runResumeCommand(rest);
  }

  if (command === "iterate") {
    return runIterateCommand(rest);
  }

  if (command === "status") {
    return runStatusCommand(rest);
  }

  if (command === "publish") {
    return runPublishCommand(rest);
  }

  if (command === "brief") {
    return runBriefCommand(rest);
  }

  return {
    exitCode: 1,
    stdout: "",
    stderr: `samospec: unknown command '${command}'\n\n${USAGE}`,
  };
}

// ---------- command parsers ----------

interface NewArgs {
  readonly slug: string;
  readonly idea: string;
  readonly explain: boolean;
  readonly skipSections?: readonly string[];
  readonly force: boolean;
  readonly maxSessionWallClockMs?: number;
  readonly verbose: boolean;
  /**
   * #114: non-TTY automation surface.
   *   - `acceptPersona`: accept the lead's persona proposal without prompting.
   *   - `answersFile`: absolute or relative path to a JSON file with
   *     `{ "answers": [string x 5] }`. When present, skips the 5Q readline.
   *   - `yes`: broad "accept everything" — implies `acceptPersona=true` and
   *     lets interview fall back to `"decide for me"` for every question.
   */
  readonly acceptPersona: boolean;
  readonly yes: boolean;
  readonly answersFile?: string;
  /**
   * Read the idea from a file instead of `--idea <text>`. Preferred for
   * long, structured ideas (AI agents, CI) that are awkward to quote as a
   * single shell argument. Mutually exclusive with `--idea`. The file is
   * read in `runNewCommand` (kept out of `parseNewArgs` so parsing stays
   * free of filesystem I/O and remains unit-testable).
   */
  readonly ideaFile?: string;
  /**
   * `--interview-rules-file <path>`: rules from the operator running
   * samospec (e.g. what the result cannot do yet). Read and validated
   * in `runNewCommand` before any model call; the text reaches the
   * interview prompt only, and the absolute path is kept in state.json
   * until the interview is recorded, so `samospec resume` can read it
   * again.
   */
  readonly interviewRulesFile?: string;
  /**
   * v0.7.0: `--interview-protocol jsonl` — machine-driven interview.
   * When set, samospec emits one JSON event per line on stdout
   * ({"type":"persona-proposal"…}, {"type":"question"…}, {"type":"complete"})
   * and reads one JSON answer per line on stdin. Stdout carries NOTHING
   * else; status notices are rerouted to stderr. The #114 non-TTY
   * refusal is bypassed because the protocol IS the non-TTY driver.
   */
  readonly interviewProtocol?: "jsonl";
  /**
   * Global `--effort <max|high|medium|low|off>` knob. When set, it
   * OVERRIDES every seat's effort uniformly (lead + reviewer_a +
   * reviewer_b), winning over per-seat config. Validated against the
   * EffortLevel enum at parse time (bad value -> exit 2). When omitted,
   * effort resolves from per-seat config, else the unified `high`.
   */
  readonly effort?: EffortLevel;
}

interface ResumeArgs {
  readonly slug: string;
  readonly explain: boolean;
}

/**
 * Parse the `--skip` value (comma-separated) and validate each entry
 * against BASELINE_SECTION_NAMES (case-insensitive). Returns the
 * canonical list on success, or an error string on failure.
 */
function parseSkipList(raw: string): readonly string[] | string {
  const entries = raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  if (entries.length === 0) {
    return (
      "samospec new: --skip requires one or more section names " +
      `(comma-separated). Valid: ${BASELINE_SECTION_NAMES.join(", ")}.`
    );
  }
  const canonicalByLower = new Map<string, string>();
  for (const name of BASELINE_SECTION_NAMES) {
    canonicalByLower.set(name.toLowerCase(), name);
    // Also accept hyphen-for-space variant (`user-stories` ↔ `user stories`).
    canonicalByLower.set(name.toLowerCase().replace(/ /g, "-"), name);
  }
  const canonical: string[] = [];
  const unknown: string[] = [];
  for (const entry of entries) {
    const match = canonicalByLower.get(entry.toLowerCase());
    if (match === undefined) {
      unknown.push(entry);
    } else {
      canonical.push(match);
    }
  }
  if (unknown.length > 0) {
    return (
      `samospec new: unknown baseline section(s) in --skip: ` +
      `${unknown.join(", ")}. Valid section names: ` +
      `${BASELINE_SECTION_NAMES.join(", ")}.`
    );
  }
  return canonical;
}

function parseNewArgs(argv: readonly string[]): NewArgs | string | ParseError {
  let slug: string | null = null;
  let idea: string | null = null;
  let explain = false;
  let force = false;
  let verbose = false;
  let skipSections: readonly string[] | undefined;
  let maxSessionWallClockMs: number | undefined;
  let acceptPersona = false;
  let yes = false;
  let answersFile: string | undefined;
  let interviewProtocol: "jsonl" | undefined;
  let effort: EffortLevel | undefined;
  let ideaFile: string | undefined;
  let interviewRulesFile: string | undefined;
  let ideaSeen = false;
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === undefined) continue;
    if (token === "--explain") {
      explain = true;
      continue;
    }
    if (token === "--force") {
      force = true;
      continue;
    }
    if (token === "--verbose") {
      // Issue #77: gate targeted per-phase + per-file diagnostic lines
      // on stderr. stdout stays concise so pipelines that parse the
      // happy-path output don't break.
      verbose = true;
      continue;
    }
    if (token === "--yes" || token === "--no-interactive") {
      yes = true;
      continue;
    }
    if (token === "--accept-persona") {
      acceptPersona = true;
      continue;
    }
    if (token === "--answers-file") {
      const raw = argv[i + 1] ?? "";
      i += 1;
      if (raw.length === 0 || raw.startsWith("--")) {
        return "samospec new: --answers-file requires a path";
      }
      answersFile = raw;
      continue;
    }
    if (token.startsWith("--answers-file=")) {
      const raw = token.slice("--answers-file=".length);
      if (raw.length === 0) {
        return "samospec new: --answers-file requires a path";
      }
      answersFile = raw;
      continue;
    }
    if (token === "--interview-protocol") {
      const raw = argv[i + 1] ?? "";
      i += 1;
      if (raw !== "jsonl") {
        return (
          "samospec new: --interview-protocol must be 'jsonl' " +
          `(got '${raw}')`
        );
      }
      interviewProtocol = "jsonl";
      continue;
    }
    if (token.startsWith("--interview-protocol=")) {
      const raw = token.slice("--interview-protocol=".length);
      if (raw !== "jsonl") {
        return (
          "samospec new: --interview-protocol must be 'jsonl' " +
          `(got '${raw}')`
        );
      }
      interviewProtocol = "jsonl";
      continue;
    }
    if (token === "--effort") {
      const raw = argv[i + 1] ?? "";
      i += 1;
      const parsed = parseEffortArg("new", raw);
      if (isParseError(parsed)) return parsed;
      effort = parsed;
      continue;
    }
    if (token.startsWith("--effort=")) {
      const raw = token.slice("--effort=".length);
      const parsed = parseEffortArg("new", raw);
      if (isParseError(parsed)) return parsed;
      effort = parsed;
      continue;
    }
    if (token === "--idea-file") {
      const raw = argv[i + 1] ?? "";
      i += 1;
      if (raw.length === 0 || raw.startsWith("--")) {
        return "samospec new: --idea-file requires a path";
      }
      ideaFile = raw;
      continue;
    }
    if (token.startsWith("--idea-file=")) {
      const raw = token.slice("--idea-file=".length);
      if (raw.length === 0) {
        return "samospec new: --idea-file requires a path";
      }
      ideaFile = raw;
      continue;
    }
    if (token === "--interview-rules-file") {
      const raw = argv[i + 1] ?? "";
      i += 1;
      if (raw.length === 0 || raw.startsWith("--")) {
        return "samospec new: --interview-rules-file requires a path";
      }
      interviewRulesFile = raw;
      continue;
    }
    if (token.startsWith("--interview-rules-file=")) {
      const raw = token.slice("--interview-rules-file=".length);
      if (raw.length === 0) {
        return "samospec new: --interview-rules-file requires a path";
      }
      interviewRulesFile = raw;
      continue;
    }
    if (token === "--idea") {
      idea = argv[i + 1] ?? "";
      ideaSeen = true;
      i += 1;
      continue;
    }
    if (token.startsWith("--idea=")) {
      idea = token.slice("--idea=".length);
      ideaSeen = true;
      continue;
    }
    if (token === "--skip") {
      const raw = argv[i + 1] ?? "";
      i += 1;
      const parsed = parseSkipList(raw);
      if (typeof parsed === "string") return parsed;
      skipSections = parsed;
      continue;
    }
    if (token.startsWith("--skip=")) {
      const raw = token.slice("--skip=".length);
      const parsed = parseSkipList(raw);
      if (typeof parsed === "string") return parsed;
      skipSections = parsed;
      continue;
    }
    if (token === "--max-session-wall-clock-ms") {
      const raw = argv[i + 1] ?? "";
      i += 1;
      const parsed = parseMaxSessionWallClockMs(raw);
      if (typeof parsed === "string") return parsed;
      maxSessionWallClockMs = parsed;
      continue;
    }
    if (token.startsWith("--max-session-wall-clock-ms=")) {
      const raw = token.slice("--max-session-wall-clock-ms=".length);
      const parsed = parseMaxSessionWallClockMs(raw);
      if (typeof parsed === "string") return parsed;
      maxSessionWallClockMs = parsed;
      continue;
    }
    if (token.startsWith("--")) {
      // Unknown flags ignored (permissive for future flags).
      continue;
    }
    if (slug === null) {
      slug = token;
      continue;
    }
  }
  if (slug === null || slug.length === 0) {
    return "samospec new: missing <slug>";
  }
  if (ideaSeen && ideaFile !== undefined) {
    return "samospec new: --idea and --idea-file are mutually exclusive";
  }
  return {
    slug,
    idea: idea ?? slug,
    explain,
    force,
    verbose,
    acceptPersona,
    yes,
    ...(skipSections !== undefined ? { skipSections } : {}),
    ...(maxSessionWallClockMs !== undefined ? { maxSessionWallClockMs } : {}),
    ...(answersFile !== undefined ? { answersFile } : {}),
    ...(interviewProtocol !== undefined ? { interviewProtocol } : {}),
    ...(effort !== undefined ? { effort } : {}),
    ...(ideaFile !== undefined ? { ideaFile } : {}),
    ...(interviewRulesFile !== undefined ? { interviewRulesFile } : {}),
  };
}

/**
 * Parse and validate --max-session-wall-clock-ms. Accepts a positive
 * integer string (digits only; no decimals, no scientific notation).
 * Returns the integer ms on success, or an error string to be echoed
 * above the USAGE line.
 */
function parseMaxSessionWallClockMs(raw: string): number | string {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return "samospec new: --max-session-wall-clock-ms requires a value";
  }
  if (!/^\d+$/.test(trimmed)) {
    return (
      "samospec new: --max-session-wall-clock-ms must be a positive integer " +
      `(got '${raw}')`
    );
  }
  const n = Number.parseInt(trimmed, 10);
  if (!Number.isFinite(n) || n <= 0) {
    return (
      "samospec new: --max-session-wall-clock-ms must be a positive integer " +
      `(got '${raw}')`
    );
  }
  return n;
}

function parseResumeArgs(argv: readonly string[]): ResumeArgs | string {
  let slug: string | null = null;
  let explain = false;
  for (const token of argv) {
    if (token === "--explain") {
      explain = true;
      continue;
    }
    if (token.startsWith("--")) continue;
    slug ??= token;
  }
  if (slug === null || slug.length === 0) {
    return "samospec resume: missing <slug> (v1 does not auto-select)";
  }
  return { slug, explain };
}

// ---------- adapter + resolver wiring ----------

function leadAdapter(cwd: string): Adapter {
  // Config-driven (FIX 1): honor `adapters.lead.{model_id,fallback_chain}`
  // from `.samo/config.json`; fall back to the pinned default when absent.
  return buildLeadAdapter(cwd);
}

/**
 * Interactive resolvers: prompt via stdin/stdout. When stdin is not a
 * TTY (piped / CI), defaults to accepting the proposal and choosing
 * the first option. Tests drive `runNew` / `runResume` directly with
 * deterministic resolvers, so this path is exercised only from a real
 * terminal invocation.
 */
function interactiveResolvers(): ChoiceResolvers {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  return {
    persona: async (p: PersonaProposal): Promise<PersonaChoice> => {
      process.stdout.write(`\nPersona proposal: ${p.persona}\n`);
      process.stdout.write(`Rationale: ${p.rationale}\n`);
      const ans = (
        await rl.question(
          "[A]ccept / [E]dit skill / [R]eplace / [Enter=accept]: ",
        )
      )
        .trim()
        .toLowerCase();
      if (ans === "" || ans === "a" || ans === "accept") {
        return { kind: "accept" };
      }
      if (ans === "e" || ans === "edit") {
        const skill = (await rl.question("New skill: ")).trim();
        return { kind: "edit", skill };
      }
      if (ans === "r" || ans === "replace") {
        const persona = (
          await rl.question(
            'Full persona (must match Veteran "<skill>" expert): ',
          )
        ).trim();
        if (!PERSONA_FORM_RE.test(persona)) {
          return { kind: "accept" };
        }
        const skill = extractSkill(persona);
        if (skill === null) return { kind: "accept" };
        return { kind: "replace", persona };
      }
      return { kind: "accept" };
    },
    question: async (q) => {
      process.stdout.write(`\n${q.text}\n`);
      q.options.forEach((opt, idx) => {
        process.stdout.write(`  ${String(idx + 1)}. ${opt}\n`);
      });
      const pick = (
        await rl.question(`Pick 1-${String(q.options.length)} [1]: `)
      ).trim();
      const idx = pick === "" ? 0 : Number.parseInt(pick, 10) - 1;
      const chosen = q.options[idx] ?? q.options[0] ?? "decide for me";
      if (chosen === "custom") {
        const custom = (await rl.question("Custom answer: ")).trim();
        return { choice: "custom", custom };
      }
      return { choice: chosen };
    },
  };
}

async function runNewCommand(rest: readonly string[], deps: RunCliDeps = {}) {
  const parsed = parseNewArgs(rest);
  if (isParseError(parsed)) {
    return {
      exitCode: parsed.exitCode,
      stdout: "",
      stderr: `${parsed.message}\n\n${USAGE}`,
    };
  }
  if (typeof parsed === "string") {
    return { exitCode: 1, stdout: "", stderr: `${parsed}\n\n${USAGE}` };
  }
  // Non-TTY / automation guard (#114). Decide the resolver strategy
  // BEFORE any readline interface is created — the pre-#114 code
  // constructed a readline at module-import time, which crashed with
  // ERR_USE_AFTER_CLOSE the moment a non-TTY stdin got closed.
  const resolversOrErr = buildNewResolvers(parsed);
  if (typeof resolversOrErr === "string") {
    return {
      exitCode: 1,
      stdout: "",
      stderr: `${resolversOrErr}\n\n${USAGE}`,
    };
  }
  // Resolve --idea-file → idea text here (kept out of parseNewArgs so
  // parsing stays free of filesystem I/O and remains unit-testable).
  let effectiveIdea = parsed.idea;
  if (parsed.ideaFile !== undefined) {
    const loaded = loadIdeaFile(parsed.ideaFile);
    if (!loaded.ok) {
      return { exitCode: 1, stdout: "", stderr: `${loaded.error}\n\n${USAGE}` };
    }
    effectiveIdea = loaded.idea;
  }
  // Same for --interview-rules-file: read and validate it before any
  // model call, refusing a file the draft's context discovery would
  // read. The absolute path is kept so `resume` can read it again.
  const effectiveCwd = deps.cwd ?? process.cwd();
  let interviewRules: { file: string; text: string } | undefined;
  if (parsed.interviewRulesFile !== undefined) {
    const loaded = loadInterviewRulesFile(parsed.interviewRulesFile, {
      repoPath: effectiveCwd,
    });
    if (!loaded.ok) {
      return { exitCode: 1, stdout: "", stderr: `${loaded.error}\n\n${USAGE}` };
    }
    interviewRules = {
      file: path.resolve(parsed.interviewRulesFile),
      text: loaded.rules,
    };
  }
  // Config-driven lead adapter (PR #180), with the PR #179 test-seam
  // override taking precedence when injected.
  const adapter = deps.newAdapter ?? leadAdapter(effectiveCwd);
  const jsonlMode = parsed.interviewProtocol === "jsonl";
  // Resolve the lead effort: `--effort` flag > per-seat config > high.
  // In a TTY without a flag/config pin (and not in a non-interactive
  // run), prompt the user once with a depth/speed tradeoff explanation.
  const stdinIsTty = process.stdin.isTTY === true;
  const nonInteractive = deriveNewNonInteractive(parsed, stdinIsTty);
  const seatEfforts = await resolveSeatEffortsWithPrompt({
    cwd: effectiveCwd,
    ...(parsed.effort !== undefined ? { flagEffort: parsed.effort } : {}),
    stdinIsTty,
    nonInteractive,
    ...(nonInteractive ? {} : { promptFn: makeEffortPromptFn() }),
  });
  const result = await runNew(
    {
      cwd: effectiveCwd,
      slug: parsed.slug,
      idea: effectiveIdea,
      explain: parsed.explain,
      force: parsed.force,
      verbose: parsed.verbose,
      resolvers: resolversOrErr,
      now: new Date().toISOString(),
      leadEffort: seatEfforts.lead,
      ...(jsonlMode ? { suppressStdout: true } : {}),
      ...(interviewRules !== undefined ? { interviewRules } : {}),
      ...(parsed.skipSections !== undefined
        ? { skipSections: [...parsed.skipSections] }
        : {}),
      ...(parsed.maxSessionWallClockMs !== undefined
        ? { maxSessionWallClockMs: parsed.maxSessionWallClockMs }
        : {}),
    },
    adapter,
  );
  // v0.7.0: emit the terminal `complete` protocol event so consumers
  // wrapping the subprocess can tear down their stdin pump cleanly.
  // Emitted on stdout only when the run produced a protocol stream
  // (jsonl mode) AND the interview actually reached completion, i.e.
  // the run succeeded (exitCode === 0). On early exits (preflight
  // refusal, lead_terminal) we skip the completion event so the
  // consumer isn't confused into thinking the interview finished.
  if (jsonlMode && result.exitCode === 0) {
    emitProtocolComplete((line: string): void => {
      process.stdout.write(`${line}\n`);
    });
  }
  return result;
}

/**
 * #114 — pick the `ChoiceResolvers` strategy for `samospec new` based
 * on the parsed flags and whether stdin is a TTY.
 *
 *   - `--interview-protocol jsonl` (v0.7.0): build a JSONL-protocol
 *     resolver that speaks events over stdin/stdout. Bypasses the
 *     non-TTY refusal below because the protocol IS the non-TTY driver.
 *   - stdin is TTY: default to the interactive readline resolver.
 *   - stdin is NOT a TTY and any of `--yes`, `--accept-persona`,
 *     `--answers-file` is present: build a non-interactive resolver.
 *   - stdin is NOT a TTY and NO automation flag: return an error
 *     string so the CLI exits 1 fast with actionable guidance, rather
 *     than crashing on the first `rl.question()` call.
 *
 * When `--answers-file` is present but malformed, surface the loader's
 * error verbatim so the user can jump to the offending line.
 */
function buildNewResolvers(parsed: NewArgs): ChoiceResolvers | string {
  if (parsed.interviewProtocol === "jsonl") {
    // Stdout: protocol events only. Stdin: line-delimited JSON answers.
    // readline.Interface over a piped stdin works fine — the pre-#114
    // crash was rl.question() against a closed stdout; we never call
    // question() here, only consume inbound lines via the `line` event.
    const rl = readline.createInterface({
      input: process.stdin,
      crlfDelay: Infinity,
    });
    const pending: {
      resolve: (v: string) => void;
      reject: (e: unknown) => void;
    }[] = [];
    const queued: string[] = [];
    let closed = false;
    rl.on("line", (line: string) => {
      const waiter = pending.shift();
      if (waiter !== undefined) {
        waiter.resolve(line);
      } else {
        queued.push(line);
      }
    });
    rl.on("close", () => {
      closed = true;
      for (const w of pending.splice(0)) {
        w.reject(
          new Error(
            "samospec interview-protocol: stdin closed before answer arrived",
          ),
        );
      }
    });
    return buildJsonlProtocolResolvers({
      writeLine: (line: string): void => {
        process.stdout.write(`${line}\n`);
      },
      nextLine: (): Promise<string> => {
        const next = queued.shift();
        if (next !== undefined) return Promise.resolve(next);
        if (closed) {
          return Promise.reject(
            new Error(
              "samospec interview-protocol: stdin closed before answer arrived",
            ),
          );
        }
        return new Promise<string>((resolve, reject) => {
          pending.push({ resolve, reject });
        });
      },
    });
  }

  const hasAutomationFlag =
    parsed.yes || parsed.acceptPersona || parsed.answersFile !== undefined;
  const stdinIsTty = process.stdin.isTTY === true;

  if (!stdinIsTty && !hasAutomationFlag) {
    return (
      "samospec new: stdin is not a TTY (piped, CI, background). " +
      "Pass one of --yes, --accept-persona, or --answers-file <path> " +
      "to run non-interactively."
    );
  }

  let answers: readonly string[] | undefined;
  if (parsed.answersFile !== undefined) {
    const loaded = loadAnswersFile(parsed.answersFile);
    if (!loaded.ok) return loaded.error;
    answers = loaded.answers;
  }

  if (hasAutomationFlag) {
    return buildNonInteractiveResolvers({
      acceptPersona: parsed.yes || parsed.acceptPersona,
      answers,
    });
  }
  return interactiveResolvers();
}

async function runResumeCommand(rest: readonly string[]) {
  const parsed = parseResumeArgs(rest);
  if (typeof parsed === "string") {
    return { exitCode: 1, stdout: "", stderr: `${parsed}\n\n${USAGE}` };
  }
  const adapter = leadAdapter(process.cwd());
  return runResume(
    {
      cwd: process.cwd(),
      slug: parsed.slug,
      now: new Date().toISOString(),
      resolvers: interactiveResolvers(),
      explain: parsed.explain,
    },
    adapter,
  );
}

// ---------- iterate / status ----------

interface IterateArgs {
  readonly slug: string;
  readonly rounds?: number;
  readonly noPush: boolean;
  readonly remote: string;
  readonly quiet: boolean;
  readonly maxSessionWallClockMs?: number;
  /**
   * #114: when set, `iterate` answers the uncommitted-edits prompt
   * without reading stdin. Required in non-TTY contexts where
   * `.samo/spec/<slug>/` has dirty edits.
   */
  readonly onDirty?: ManualEditChoice;
  /**
   * #136: when set, `iterate` answers the first-push consent prompt
   * without reading stdin. Required in non-TTY contexts where no
   * persisted consent exists for the target remote URL. `--yes`
   * implies `pushConsent: "yes"`.
   */
  readonly pushConsent?: "yes" | "no";
  /**
   * #136: broad "accept everything non-interactively". Currently
   * implies `pushConsent: "yes"`; future automation flags may fold in
   * here too (mirrors the `new` precedent).
   */
  readonly yes: boolean;
  /**
   * Global `--effort <max|high|medium|low|off>` knob. When set, it
   * OVERRIDES every seat's effort uniformly (lead + reviewer_a +
   * reviewer_b), winning over per-seat config. Bad value -> exit 2.
   * When omitted, effort resolves from per-seat config, else `high`.
   */
  readonly effort?: EffortLevel;
}

const ON_DIRTY_CHOICES: readonly ManualEditChoice[] = [
  "incorporate",
  "overwrite",
  "abort",
];

type ParseOnDirtyResult =
  | { readonly ok: true; readonly value: ManualEditChoice }
  | { readonly ok: false; readonly error: string };

function parseOnDirty(raw: string): ParseOnDirtyResult {
  const norm = raw.trim().toLowerCase();
  if (ON_DIRTY_CHOICES.includes(norm as ManualEditChoice)) {
    return { ok: true, value: norm as ManualEditChoice };
  }
  return {
    ok: false,
    error:
      `samospec iterate: --on-dirty must be one of ${ON_DIRTY_CHOICES.join("|")} ` +
      `(got '${raw}')`,
  };
}

type ParsePushConsentResult =
  | { readonly ok: true; readonly value: "yes" | "no" }
  | { readonly ok: false; readonly error: string };

/**
 * #136 — parse `--push-consent <yes|no>`. Rejects anything else with a
 * message that names the valid token set so users can self-correct.
 */
function parsePushConsent(raw: string): ParsePushConsentResult {
  const norm = raw.trim().toLowerCase();
  if (norm === "yes" || norm === "no") {
    return { ok: true, value: norm };
  }
  return {
    ok: false,
    error: `samospec iterate: --push-consent must be yes|no (got '${raw}')`,
  };
}

/**
 * Centralised allow-list of long flags recognised by `samospec iterate`
 * (Issue #91). Parser compares every `--…` token against this set and
 * rejects unknown flags instead of silently dropping them — this catches
 * typos like `--rouns 5`. Keep bare names (no `=value` suffix); the
 * parser strips `=…` before lookup.
 */
const ITERATE_ALLOWED_FLAGS: ReadonlySet<string> = new Set([
  "--rounds",
  "--no-push",
  "--remote",
  "--quiet",
  // #128: no-op alias so `iterate --verbose` matches muscle-memory from `new`.
  "--verbose",
  "--max-session-wall-clock-ms",
  // #114: non-TTY automation.
  "--on-dirty",
  // #136: non-TTY automation for first-push consent.
  "--push-consent",
  "--yes",
  // Unified effort knob — overrides every seat's effort uniformly.
  "--effort",
]);

function parseIterateArgs(
  argv: readonly string[],
): IterateArgs | string | ParseError {
  let slug: string | null = null;
  let rounds: number | undefined;
  let noPush = false;
  let remote = "origin";
  let quiet = false;
  let maxSessionWallClockMs: number | undefined;
  let onDirty: ManualEditChoice | undefined;
  let pushConsent: "yes" | "no" | undefined;
  let yes = false;
  let effort: EffortLevel | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const t = argv[i];
    if (t === undefined) continue;
    if (t === "--rounds") {
      const v = argv[i + 1];
      i += 1;
      if (v !== undefined) {
        const n = Number.parseInt(v, 10);
        if (Number.isFinite(n) && n > 0) rounds = n;
      }
      continue;
    }
    if (t.startsWith("--rounds=")) {
      const n = Number.parseInt(t.slice("--rounds=".length), 10);
      if (Number.isFinite(n) && n > 0) rounds = n;
      continue;
    }
    if (t === "--no-push") {
      noPush = true;
      continue;
    }
    if (t === "--quiet") {
      // Issue #101: suppress per-phase + heartbeat; final summary still
      // prints. No-op when combined with `--rounds 0` or similar.
      quiet = true;
      continue;
    }
    if (t === "--verbose") {
      // Issue #128: iterate is verbose by default; accept --verbose as a
      // no-op alias so muscle-memory from `samospec new --verbose` works.
      continue;
    }
    if (t === "--on-dirty") {
      const raw = argv[i + 1] ?? "";
      i += 1;
      const parsed = parseOnDirty(raw);
      if (!parsed.ok) return parsed.error;
      onDirty = parsed.value;
      continue;
    }
    if (t.startsWith("--on-dirty=")) {
      const raw = t.slice("--on-dirty=".length);
      const parsed = parseOnDirty(raw);
      if (!parsed.ok) return parsed.error;
      onDirty = parsed.value;
      continue;
    }
    // #136: --push-consent <yes|no>
    if (t === "--push-consent") {
      const raw = argv[i + 1] ?? "";
      i += 1;
      const parsed = parsePushConsent(raw);
      if (!parsed.ok) return parsed.error;
      pushConsent = parsed.value;
      continue;
    }
    if (t.startsWith("--push-consent=")) {
      const raw = t.slice("--push-consent=".length);
      const parsed = parsePushConsent(raw);
      if (!parsed.ok) return parsed.error;
      pushConsent = parsed.value;
      continue;
    }
    // #136: --yes on iterate implies push-consent=yes (matches the
    // `new` precedent of --yes as "accept everything non-interactively").
    if (t === "--yes") {
      yes = true;
      continue;
    }
    if (t === "--effort") {
      const raw = argv[i + 1] ?? "";
      i += 1;
      const parsed = parseEffortArg("iterate", raw);
      if (isParseError(parsed)) return parsed;
      effort = parsed;
      continue;
    }
    if (t.startsWith("--effort=")) {
      const raw = t.slice("--effort=".length);
      const parsed = parseEffortArg("iterate", raw);
      if (isParseError(parsed)) return parsed;
      effort = parsed;
      continue;
    }
    if (t === "--remote") {
      const v = argv[i + 1];
      i += 1;
      if (v !== undefined && v.length > 0) remote = v;
      continue;
    }
    if (t.startsWith("--remote=")) {
      remote = t.slice("--remote=".length);
      continue;
    }
    if (t === "--max-session-wall-clock-ms") {
      const raw = argv[i + 1] ?? "";
      i += 1;
      const parsed = parseMaxSessionWallClockMs(raw);
      if (typeof parsed === "string") {
        // Rewrite the `new`-prefixed error so the CLI path matches
        // `iterate` (same helper; different subcommand).
        return parsed.replace("samospec new", "samospec iterate");
      }
      maxSessionWallClockMs = parsed;
      continue;
    }
    if (t.startsWith("--max-session-wall-clock-ms=")) {
      const raw = t.slice("--max-session-wall-clock-ms=".length);
      const parsed = parseMaxSessionWallClockMs(raw);
      if (typeof parsed === "string") {
        return parsed.replace("samospec new", "samospec iterate");
      }
      maxSessionWallClockMs = parsed;
      continue;
    }
    if (t.startsWith("--")) {
      // Issue #91: reject unknown flags instead of silently dropping
      // them. Strip any `=value` suffix before the allow-list lookup
      // so `--rouns=5` is caught the same as `--rouns 5`.
      const bareFlag = t.includes("=") ? t.slice(0, t.indexOf("=")) : t;
      if (!ITERATE_ALLOWED_FLAGS.has(bareFlag)) {
        return `samospec iterate: unknown flag '${bareFlag}'`;
      }
      continue;
    }
    slug ??= t;
  }
  if (slug === null || slug.length === 0) {
    return "samospec iterate: missing <slug>";
  }
  return {
    slug,
    noPush,
    remote,
    quiet,
    yes,
    ...(rounds !== undefined ? { rounds } : {}),
    ...(maxSessionWallClockMs !== undefined ? { maxSessionWallClockMs } : {}),
    ...(onDirty !== undefined ? { onDirty } : {}),
    ...(pushConsent !== undefined ? { pushConsent } : {}),
    ...(effort !== undefined ? { effort } : {}),
  };
}

function parseStatusArgs(argv: readonly string[]): { slug: string } | string {
  let slug: string | null = null;
  for (const t of argv) {
    if (t.startsWith("--")) continue;
    slug ??= t;
  }
  if (slug === null || slug.length === 0) {
    return "samospec status: missing <slug>";
  }
  return { slug };
}

function buildReviewLoopAdapters(cwd: string): {
  readonly lead: Adapter;
  readonly reviewerA: Adapter;
  readonly reviewerB: Adapter;
} {
  // Config-driven (FIX 1): build lead / reviewer-A / reviewer-B from
  // `adapters.{lead,reviewer_a,reviewer_b}.{model_id,fallback_chain}` in
  // `.samo/config.json`. The lead + reviewer-B still share ONE
  // ClaudeResolver (built from the configured lead chain) to express the
  // SPEC §11 coupled-fallback linkage. Absent config -> pinned defaults.
  return buildReviewLoopAdaptersFromConfig(cwd);
}

/**
 * #114 — build the manual-edit resolver.
 *
 *   - `onDirty` flag set: return a resolver that answers without any
 *     readline call, so `iterate` never touches stdin.
 *   - stdin is NOT a TTY and `onDirty` is NOT set: return a resolver
 *     that surfaces a clear error string via `throw` when the dirty
 *     path fires. `iterate` catches this and exits 1 cleanly rather
 *     than deadlocking the readline prompt.
 *   - default: the legacy interactive prompt.
 */
function buildManualEditResolver(
  rl: readline.Interface,
  onDirty: ManualEditChoice | undefined,
  slugDirRelPosix: string,
): ManualEditResolver {
  if (onDirty !== undefined) {
    return (_files) => Promise.resolve(onDirty);
  }
  const stdinIsTty = process.stdin.isTTY === true;
  if (!stdinIsTty) {
    return (files) => {
      // FIX 5 — non-TTY robustness: between rounds, the only dirty paths
      // are frequently samospec's OWN artifact churn (the post-commit
      // `state.json` head_sha rewrite, freshly-written `reviews/rNN/`
      // files). That is not a user edit, so auto-`incorporate` it
      // (commits the churn) rather than dead-ending on "Pass --on-dirty".
      // A genuine SPEC.md edit or any foreign file still triggers the
      // refusal so real user work is never silently committed.
      if (allFilesAreSamospecManaged(files, slugDirRelPosix)) {
        return Promise.resolve<ManualEditChoice>("incorporate");
      }
      const detail =
        files.length === 0 ? "(0 files)" : `(${String(files.length)} file(s))`;
      return Promise.reject(
        new Error(
          `samospec iterate: uncommitted edits under .samo/spec/ ${detail} ` +
            "but stdin is not a TTY. Pass --on-dirty " +
            "<incorporate|overwrite|abort> to run non-interactively.",
        ),
      );
    };
  }
  return async (files) => {
    process.stdout.write(
      `\nUncommitted edits detected under .samo/spec/ (${String(files.length)} file(s)):\n`,
    );
    for (const f of files) process.stdout.write(`  - ${f}\n`);
    const ans = (
      await rl.question(
        "[I]ncorporate / [O]verwrite / [A]bort [Enter=incorporate]: ",
      )
    )
      .trim()
      .toLowerCase();
    if (ans === "o" || ans === "overwrite") return "overwrite";
    if (ans === "a" || ans === "abort") return "abort";
    return "incorporate";
  };
}

/**
 * #136 — build the push-consent resolver.
 *
 *   - `pushConsent` flag set (`yes` / `no`): return a resolver that
 *     answers without any readline call, so `iterate` never touches
 *     stdin for push consent.
 *   - stdin is NOT a TTY and no flag set: return a resolver that
 *     rejects with a clear error string. `runIterateCommand` preflights
 *     the non-TTY + unresolved-consent case BEFORE round 1 to avoid
 *     wasting a round on a run that would die at the round boundary;
 *     this resolver is a defence-in-depth backstop for the unusual
 *     case where the preflight missed (e.g., remote URL probe failed).
 *   - default: the legacy interactive readline prompt.
 */
function buildPushConsentResolver(
  rl: readline.Interface,
  pushConsent: "yes" | "no" | undefined,
): PushConsentResolver {
  if (pushConsent === "yes") return () => Promise.resolve("accept");
  if (pushConsent === "no") return () => Promise.resolve("refuse");
  const stdinIsTty = process.stdin.isTTY === true;
  if (!stdinIsTty) {
    return () =>
      Promise.reject(
        new Error(
          "samospec iterate: push consent is required and stdin is not a TTY. " +
            "Pass one of --push-consent yes, --push-consent no, --yes, or --no-push " +
            "to run non-interactively.",
        ),
      );
  }
  return async (payload) => {
    process.stdout.write(`\nFirst push in this repo — consent required.\n`);
    process.stdout.write(`  remote: ${payload.remoteName}\n`);
    process.stdout.write(`  remote URL: ${payload.remoteUrl}\n`);
    process.stdout.write(`  branch: ${payload.targetBranch}\n`);
    process.stdout.write(`  default branch: ${payload.defaultBranch}\n`);
    process.stdout.write(`  ${describePrCapability(payload.prCapability)}\n`);
    const ans = (
      await rl.question(
        "[A]ccept (persist) / [R]efuse (persist) [Enter=refuse]: ",
      )
    )
      .trim()
      .toLowerCase();
    if (ans === "a" || ans === "accept") return "accept";
    return "refuse";
  };
}

function interactiveIterateResolvers(
  onDirty: ManualEditChoice | undefined,
  pushConsent: "yes" | "no" | undefined,
  slugDirRelPosix: string,
): IterateResolvers {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  return {
    onManualEdit: buildManualEditResolver(rl, onDirty, slugDirRelPosix),
    onDegraded: async (summary) => {
      process.stdout.write(`\n${summary}\n`);
      const ans = (await rl.question("[A]ccept / [B]bort [Enter=accept]: "))
        .trim()
        .toLowerCase();
      if (ans === "b" || ans === "abort") return "abort";
      return "accept";
    },
    onReviewerExhausted: async (diag?: SeatDiagnostics) => {
      process.stdout.write(
        `\nBoth reviewers failed after a whole-round retry.\n`,
      );
      // Per-seat diagnostics (Issue #52).
      if (diag !== undefined) {
        for (const [seatKey, seat] of [
          ["reviewer_a", diag.reviewer_a],
          ["reviewer_b", diag.reviewer_b],
        ] as const) {
          if (seat.errorDetail !== undefined) {
            const truncated = seat.errorDetail.message.slice(0, 120);
            process.stdout.write(
              `  ${seatKey} (${seat.vendor}): ${seat.errorDetail.reason} — "${truncated}"\n`,
            );
          } else {
            process.stdout.write(
              `  ${seatKey} (${seat.vendor}): no detail available\n`,
            );
          }
        }
      }
      const ans = (await rl.question("[C]ontinue / [A]bort [Enter=abort]: "))
        .trim()
        .toLowerCase();
      if (ans === "c" || ans === "continue") return "continue";
      return "abort";
    },
    onPushConsent: buildPushConsentResolver(rl, pushConsent),
  };
}

/**
 * #136 — resolve the effective push-consent flag, folding `--yes` in.
 * `--yes` implies `--push-consent yes` UNLESS `--push-consent no` was
 * explicitly set (explicit flag wins, matches `new` precedent where
 * explicit values beat broad `--yes`).
 */
function effectivePushConsent(parsed: IterateArgs): "yes" | "no" | undefined {
  if (parsed.pushConsent !== undefined) return parsed.pushConsent;
  if (parsed.yes) return "yes";
  return undefined;
}

/**
 * #136 — preflight refusal for the first-push consent prompt.
 *
 * When stdin is not a TTY, pushOptions would fire (i.e., `--no-push` is
 * NOT set), no automation flag is supplied, and there is no persisted
 * consent for the target remote URL, round 1 would complete and then
 * crash at the round-boundary readline prompt with ERR_USE_AFTER_CLOSE.
 * Fail fast BEFORE round 1 starts so the user doesn't waste a round.
 *
 * Returns the error string on refusal, or `null` when the run may
 * proceed.
 */
function preflightPushConsent(cwd: string, parsed: IterateArgs): string | null {
  if (parsed.noPush) return null;
  if (effectivePushConsent(parsed) !== undefined) return null;
  if (process.stdin.isTTY === true) return null;

  // If the spec doesn't exist, let `runIterate` surface its own
  // "no spec found" error — don't preempt it with a push-consent
  // message that would mislead the user.
  const statePath = path.join(cwd, ".samo", "spec", parsed.slug, "state.json");
  if (!existsSync(statePath)) return null;

  const remoteUrl = resolveRemoteUrlForPreflight(cwd, parsed.remote);
  if (remoteUrl === null) {
    // No remote configured — the push path treats this as a silent
    // local-only run (see handleRoundBoundaryPush). No refusal needed.
    return null;
  }

  let persisted: boolean | null;
  try {
    persisted = loadPersistedConsent({ repoPath: cwd, remoteUrl });
  } catch {
    // Corrupt config.json — let the push layer surface its own error
    // during the actual push flow. Don't double-report here.
    return null;
  }
  if (persisted !== null) return null; // already decided — no prompt needed.

  return (
    "samospec iterate: push consent is required on first push and stdin " +
    "is not a TTY. Pass one of:\n" +
    `\n    samospec iterate ${parsed.slug} --push-consent yes\n` +
    `    samospec iterate ${parsed.slug} --push-consent no\n` +
    `    samospec iterate ${parsed.slug} --yes\n` +
    `    samospec iterate ${parsed.slug} --no-push`
  );
}

/**
 * Return the origin remote URL for the preflight, or `null` when no
 * such remote is configured. Kept preflight-local (not reusing
 * iterate.ts's copy) because cli.ts is not supposed to depend on
 * iterate internals.
 */
function resolveRemoteUrlForPreflight(
  cwd: string,
  remoteName: string,
): string | null {
  const res = spawnSync("git", ["remote", "get-url", remoteName], {
    cwd,
    encoding: "utf8",
  });
  if ((res.status ?? 1) !== 0) return null;
  const url = (res.stdout ?? "").trim();
  return url.length > 0 ? url : null;
}

async function runIterateCommand(rest: readonly string[]) {
  const parsed = parseIterateArgs(rest);
  if (isParseError(parsed)) {
    return {
      exitCode: parsed.exitCode,
      stdout: "",
      stderr: `${parsed.message}\n\n${USAGE}`,
    };
  }
  if (typeof parsed === "string") {
    return { exitCode: 1, stdout: "", stderr: `${parsed}\n\n${USAGE}` };
  }
  // #136: fail-fast refusal BEFORE round 1 starts when push consent
  // would be needed mid-loop and we can't prompt for it.
  const refusal = preflightPushConsent(process.cwd(), parsed);
  if (refusal !== null) {
    return { exitCode: 1, stdout: "", stderr: `${refusal}\n` };
  }
  const adapters = buildReviewLoopAdapters(process.cwd());
  const pushOptions: PushOptions = {
    remote: parsed.remote,
    noPush: parsed.noPush,
  };
  // Resolve per-seat effort: `--effort` flag > per-seat config > high.
  // In a TTY without a flag/config pin (and not under `--yes`), prompt
  // the user once with a depth/speed tradeoff explanation; the choice
  // overrides every seat uniformly.
  const stdinIsTty = process.stdin.isTTY === true;
  const nonInteractive = deriveIterateNonInteractive(parsed, stdinIsTty);
  const seatEfforts = await resolveSeatEffortsWithPrompt({
    cwd: process.cwd(),
    ...(parsed.effort !== undefined ? { flagEffort: parsed.effort } : {}),
    stdinIsTty,
    nonInteractive,
    ...(nonInteractive ? {} : { promptFn: makeEffortPromptFn() }),
  });
  try {
    const result = await runIterate({
      cwd: process.cwd(),
      slug: parsed.slug,
      now: new Date().toISOString(),
      resolvers: interactiveIterateResolvers(
        parsed.onDirty,
        effectivePushConsent(parsed),
        specSlugDirRelPosix(process.cwd(), parsed.slug),
      ),
      adapters,
      pushOptions,
      quiet: parsed.quiet,
      seatEfforts,
      ...(parsed.rounds !== undefined ? { maxRounds: parsed.rounds } : {}),
      ...(parsed.maxSessionWallClockMs !== undefined
        ? { maxSessionWallClockMs: parsed.maxSessionWallClockMs }
        : {}),
    });
    return {
      exitCode: result.exitCode,
      stdout: result.stdout,
      stderr: result.stderr,
    };
  } catch (err) {
    // #114: the non-TTY manual-edit resolver rejects with an Error so
    // iterate exits cleanly instead of readline-deadlocking. Translate
    // the rejection to an exit-1 CliResult with the actionable message.
    // #136: same translation for the push-consent backstop resolver.
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes("--on-dirty") || msg.includes("--push-consent")) {
      return { exitCode: 1, stdout: "", stderr: `${msg}\n` };
    }
    throw err;
  }
}

async function runStatusCommand(rest: readonly string[]) {
  const parsed = parseStatusArgs(rest);
  if (typeof parsed === "string") {
    return { exitCode: 1, stdout: "", stderr: `${parsed}\n\n${USAGE}` };
  }
  const adapters = buildReviewLoopAdapters(process.cwd());
  const bindings: readonly StatusAdapterBinding[] = [
    { role: "lead", adapter: adapters.lead },
    { role: "reviewer_a", adapter: adapters.reviewerA },
    { role: "reviewer_b", adapter: adapters.reviewerB },
  ];
  return runStatus({
    cwd: process.cwd(),
    slug: parsed.slug,
    now: new Date().toISOString(),
    adapters: bindings,
  });
}

// ---------- publish ----------

interface PublishArgs {
  readonly slug: string;
  readonly noLint: boolean;
  readonly remote: string;
}

function parsePublishArgs(argv: readonly string[]): PublishArgs | string {
  let slug: string | null = null;
  let noLint = false;
  let remote = "origin";
  for (let i = 0; i < argv.length; i += 1) {
    const t = argv[i];
    if (t === undefined) continue;
    if (t === "--no-lint") {
      noLint = true;
      continue;
    }
    if (t === "--remote") {
      const v = argv[i + 1];
      i += 1;
      if (v !== undefined && v.length > 0) remote = v;
      continue;
    }
    if (t.startsWith("--remote=")) {
      remote = t.slice("--remote=".length);
      continue;
    }
    if (t.startsWith("--")) continue;
    slug ??= t;
  }
  if (slug === null || slug.length === 0) {
    return "samospec publish: missing <slug>";
  }
  return { slug, noLint, remote };
}

async function runPublishCommand(rest: readonly string[]) {
  const parsed = parsePublishArgs(rest);
  if (typeof parsed === "string") {
    return { exitCode: 1, stdout: "", stderr: `${parsed}\n\n${USAGE}` };
  }
  return runPublish({
    cwd: process.cwd(),
    slug: parsed.slug,
    now: new Date().toISOString(),
    remote: parsed.remote,
    noLint: parsed.noLint,
  });
}

// ---------- brief ----------

interface BriefArgs {
  readonly slug: string;
  readonly out: string | undefined;
  readonly noNojekyll: boolean;
  readonly ai: boolean;
  readonly noCache: boolean;
  readonly noVerify: boolean;
}

function parseBriefArgs(argv: readonly string[]): BriefArgs | string {
  let slug: string | null = null;
  let out: string | undefined;
  let noNojekyll = false;
  let ai = false;
  let noCache = false;
  let noVerify = false;
  for (let i = 0; i < argv.length; i += 1) {
    const t = argv[i];
    if (t === undefined) continue;
    if (t === "--no-nojekyll") {
      noNojekyll = true;
      continue;
    }
    if (t === "--ai") {
      ai = true;
      continue;
    }
    if (t === "--no-cache") {
      noCache = true;
      continue;
    }
    if (t === "--no-verify") {
      noVerify = true;
      continue;
    }
    if (t === "--out") {
      const v = argv[i + 1];
      i += 1;
      if (v === undefined || v.length === 0) {
        return "samospec brief: --out requires a path";
      }
      out = v;
      continue;
    }
    if (t.startsWith("--out=")) {
      const v = t.slice("--out=".length);
      if (v.length === 0) {
        return "samospec brief: --out requires a path";
      }
      out = v;
      continue;
    }
    if (t.startsWith("--")) continue;
    slug ??= t;
  }
  if (slug === null || slug.length === 0) {
    return "samospec brief: missing <slug>";
  }
  return { slug, out, noNojekyll, ai, noCache, noVerify };
}

async function runBriefCommand(rest: readonly string[]) {
  const parsed = parseBriefArgs(rest);
  if (typeof parsed === "string") {
    return { exitCode: 1, stdout: "", stderr: `${parsed}\n\n${USAGE}` };
  }
  // AI mode: instantiate real adapters here so the CLI seam stays
  // injectable (tests pass fakes via runBrief directly).
  const aiAdapters = parsed.ai
    ? {
        // Config-driven (FIX 1): the brief lead + verifier honor the
        // configured model pins (lead = Claude, verifier = reviewer-A's
        // codex pin) instead of the hardcoded adapter defaults.
        leadAdapter: buildLeadAdapter(process.cwd()),
        verifierAdapter: parsed.noVerify
          ? null
          : buildReviewLoopAdaptersFromConfig(process.cwd()).reviewerA,
      }
    : {};
  return runBrief({
    cwd: process.cwd(),
    slug: parsed.slug,
    now: new Date().toISOString(),
    ...(parsed.out !== undefined ? { out: parsed.out } : {}),
    ...(parsed.noNojekyll ? { noNojekyll: true } : {}),
    ...(parsed.ai ? { ai: true } : {}),
    ...(parsed.noCache ? { noCache: true } : {}),
    ...(parsed.noVerify ? { noVerify: true } : {}),
    ...aiAdapters,
  });
}
