// Copyright 2026 Nikolay Samokhvalov.

// Issue #114 — non-TTY automation helpers for `samospec new` and
// `samospec iterate`.
//
// Three public surfaces:
//
//   - loadAnswersFile(path): parse a `--answers-file <path>` JSON file.
//     Shape: `{ "answers": [string, string, string, string, string] }`
//     (exactly 5 entries — the SPEC §5 interview cap). Returns a tagged
//     union so the caller can surface the error verbatim above USAGE.
//
//   - buildNonInteractiveResolvers({ acceptPersona, answers }): a
//     `ChoiceResolvers` that NEVER touches readline / stdin. Persona
//     accepts the lead's proposal as-is; questions pull from the
//     supplied answers list in order, falling back to `decide for me`
//     (a canonical schema option from SPEC §5) when no answer is
//     supplied or the list is exhausted.
//
//   - buildJsonlProtocolResolvers({ writeLine, nextLine }): v0.7.0 —
//     a `ChoiceResolvers` that speaks a line-delimited JSON protocol
//     over stdio. Each event is one JSON object per line on stdout
//     (`{"type":"persona-proposal"…}`, `{"type":"question"…}`); answers
//     arrive one JSON object per line on stdin. Designed so a consumer
//     wrapping samospec in a UI (samo.team wizard) can surface the
//     interview questions to a human without screen-scraping readline.
//
// All three surfaces are tested in isolation before the CLI wires them;
// see tests/cli/new-answers-file.test.ts, tests/cli/new-accept-persona.test.ts,
// and tests/cli/new-interview-protocol-jsonl.test.ts.

import { spawnSync } from "node:child_process";
import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";

import type { InterviewSelect } from "./interview.ts";
import type { ChoiceResolvers } from "./new.ts";
import type { PersonaChoice, PersonaProposal } from "./persona.ts";

// ---------- answers-file loader ----------

/** Expected interview answer count (SPEC §5 Phase 4 hard cap). */
export const INTERVIEW_ANSWER_COUNT = 5 as const;

export type LoadAnswersResult =
  | { readonly ok: true; readonly answers: readonly string[] }
  | { readonly ok: false; readonly error: string };

/**
 * Parse a `--answers-file <path>` JSON file. The file must be:
 *   { "answers": [string, ...] }  // length === INTERVIEW_ANSWER_COUNT
 *
 * Line numbers are reported for malformed JSON where possible so the
 * user can jump straight to the offending row.
 */
export function loadAnswersFile(filePath: string): LoadAnswersResult {
  let raw: string;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      error: `samospec new: --answers-file could not be read: ${filePath} (${reason})`,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const line = extractLineNumber(raw, err);
    const lineHint =
      line !== null ? ` (line ${String(line)})` : " (line unknown)";
    return {
      ok: false,
      error: `samospec new: --answers-file has invalid JSON${lineHint}: ${msg}`,
    };
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return {
      ok: false,
      error:
        "samospec new: --answers-file must be a JSON object with an `answers` array " +
        `(got ${Array.isArray(parsed) ? "array" : typeof parsed})`,
    };
  }
  const answersRaw = (parsed as Record<string, unknown>)["answers"];
  if (!Array.isArray(answersRaw)) {
    return {
      ok: false,
      error:
        "samospec new: --answers-file is missing `answers` array (expected " +
        `{ "answers": [string x${String(INTERVIEW_ANSWER_COUNT)}] })`,
    };
  }
  for (let i = 0; i < answersRaw.length; i += 1) {
    if (typeof answersRaw[i] !== "string") {
      return {
        ok: false,
        error: `samospec new: --answers-file[${String(i)}] is not a string (got ${typeof answersRaw[i]})`,
      };
    }
  }
  if (answersRaw.length !== INTERVIEW_ANSWER_COUNT) {
    return {
      ok: false,
      error:
        `samospec new: --answers-file must contain exactly ${String(INTERVIEW_ANSWER_COUNT)} ` +
        `answers (got ${String(answersRaw.length)})`,
    };
  }
  return { ok: true, answers: answersRaw as readonly string[] };
}

// ---------- idea-file loader ----------

export type LoadIdeaResult =
  | { readonly ok: true; readonly idea: string }
  | { readonly ok: false; readonly error: string };

/**
 * Parse a `--idea-file <path>`: read the file and use its contents as the
 * idea text. AI agents and CI pipelines pass long, structured ideas that
 * are awkward and error-prone to quote as a single shell argument; a file
 * is the UNIX-friendly input channel the CLI design principles call for
 * (accept input through flags, stdin, files, or environment variables).
 *
 * The file must be readable and contain at least one non-whitespace
 * character. Leading/trailing whitespace is trimmed so an accidental
 * trailing newline never changes the idea, but internal formatting
 * (paragraphs, lists, markdown) is preserved verbatim.
 */
export function loadIdeaFile(filePath: string): LoadIdeaResult {
  let raw: string;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      error: `samospec new: --idea-file could not be read: ${filePath} (${reason})`,
    };
  }
  const idea = raw.trim();
  if (idea.length === 0) {
    return {
      ok: false,
      error: `samospec new: --idea-file is empty (no non-whitespace content): ${filePath}`,
    };
  }
  return { ok: true, idea };
}

// ---------- interview-rules-file loader ----------

/** Largest accepted `--interview-rules-file`, in bytes (before trimming). */
export const INTERVIEW_RULES_MAX_BYTES = 4000 as const;

export type LoadInterviewRulesResult =
  | { readonly ok: true; readonly rules: string }
  | { readonly ok: false; readonly error: string };

export interface LoadInterviewRulesOptions {
  /**
   * `"resume"` when `samospec resume` reads the path `new` recorded:
   * the message then names that file instead of a flag the user did
   * not type.
   */
  readonly command?: "new" | "resume";
  /**
   * The working directory samospec runs in. When given and it is in a
   * git work tree, a file inside that work tree is refused unless git
   * ignores it: context discovery for the draft reads every other file
   * there, so the rules would reach the draft prompt.
   */
  readonly repoPath?: string;
}

/**
 * Read a `--interview-rules-file <path>`: rules from the operator
 * running samospec (for example what the result cannot do yet). They
 * reach the interview prompt only, never the idea, the spec or a file
 * samospec writes.
 *
 * The file must be a regular file (a symbolic link is followed, as
 * for `--idea-file`), at most INTERVIEW_RULES_MAX_BYTES bytes, valid
 * UTF-8 text without NUL bytes, contain at least one non-whitespace
 * character, and (with `repoPath`) lie outside the repository or in a
 * path git ignores. Surrounding whitespace is trimmed. Errors are one
 * sentence naming the path and the reason.
 */
export function loadInterviewRulesFile(
  filePath: string,
  options: LoadInterviewRulesOptions = {},
): LoadInterviewRulesResult {
  const prefix =
    options.command === "resume"
      ? "samospec resume: the interview rules file recorded by samospec new"
      : "samospec new: --interview-rules-file";
  const fail = (reason: string): LoadInterviewRulesResult => ({
    ok: false,
    error: `${prefix} ${reason}: ${filePath}`,
  });
  const tooLarge = (bytes: number): LoadInterviewRulesResult =>
    fail(
      `is larger than ${String(INTERVIEW_RULES_MAX_BYTES)} bytes ` +
        `(${String(bytes)} bytes)`,
    );
  let raw: Buffer;
  try {
    const stat = statSync(filePath);
    if (!stat.isFile()) return fail("is not a regular file");
    if (stat.size > INTERVIEW_RULES_MAX_BYTES) return tooLarge(stat.size);
    raw = readFileSync(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return fail("does not exist");
    }
    const reason = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      error: `${prefix} could not be read: ${filePath} (${reason})`,
    };
  }
  // The file may have grown between stat and read.
  if (raw.length > INTERVIEW_RULES_MAX_BYTES) return tooLarge(raw.length);
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(raw);
  } catch {
    return fail("is not valid UTF-8 text");
  }
  if (text.includes("\u0000")) return fail("is not text (contains a NUL byte)");
  const rules = text.trim();
  if (rules.length === 0) {
    return fail("is empty (no non-whitespace content)");
  }
  if (
    options.repoPath !== undefined &&
    isReadByContextDiscovery(filePath, options.repoPath)
  ) {
    const resolved = lstatSync(filePath).isSymbolicLink()
      ? ` (resolves to ${realpathSync(filePath)})`
      : "";
    return {
      ok: false,
      error:
        `${prefix} must be outside the repository or in a path git ` +
        `ignores: ${filePath}${resolved}`,
    };
  }
  return { ok: true, rules };
}

/**
 * True when `filePath` (after resolving symbolic links) lies in the git
 * work tree around `repoPath` and git does not ignore it: context
 * discovery (`git ls-files` + untracked, not ignored) would then read
 * it into the draft prompt. Outside a git work tree there is no
 * context discovery, so nothing is refused.
 */
function isReadByContextDiscovery(filePath: string, repoPath: string): boolean {
  const top = spawnSync("git", ["rev-parse", "--show-toplevel"], {
    cwd: repoPath,
    encoding: "utf8",
  });
  if (top.status !== 0) return false;
  const root = realpathSync(top.stdout.trim());
  const relative = path.relative(root, realpathSync(filePath));
  if (
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    return false;
  }
  // `check-ignore` exits 0 only for an ignored path; a tracked file is
  // never reported as ignored, which is right: discovery reads it.
  const ignored = spawnSync("git", ["check-ignore", "-q", "--", relative], {
    cwd: root,
  });
  return ignored.status !== 0;
}

/**
 * Best-effort line extractor for JSON.parse errors. V8 messages look
 * like `... in JSON at position 42 (line 3 column 5)`; older runtimes
 * only carry the character offset. We handle both.
 */
function extractLineNumber(raw: string, err: unknown): number | null {
  if (!(err instanceof Error)) return null;
  // V8 ≥ 20: "line 3 column 5".
  const lineMatch = /line (\d+)/i.exec(err.message);
  if (lineMatch !== null) {
    const n = Number.parseInt(lineMatch[1] ?? "", 10);
    if (Number.isFinite(n) && n > 0) return n;
  }
  // V8 < 20 / Bun fallback: "position 42".
  const posMatch = /position (\d+)/i.exec(err.message);
  if (posMatch !== null) {
    const pos = Number.parseInt(posMatch[1] ?? "", 10);
    if (Number.isFinite(pos) && pos >= 0) {
      // Count newlines up to pos.
      const before = raw.slice(0, Math.min(pos, raw.length));
      const nl = before.split("\n").length; // line = count(\n) + 1
      return nl;
    }
  }
  return null;
}

// ---------- non-interactive resolvers ----------

export interface NonInteractiveResolverInput {
  /** `--accept-persona` / `--yes`: accept the lead's proposal as-is. */
  readonly acceptPersona: boolean;
  /**
   * Pre-loaded answer list. When undefined OR shorter than the question
   * count, remaining slots fall back to `"decide for me"` (a canonical
   * option the interview prompt always accepts).
   */
  readonly answers: readonly string[] | undefined;
}

/**
 * Build a `ChoiceResolvers` that NEVER calls readline. Safe for CI,
 * piped invocations, background tool-use.
 *
 * - persona: ignores the proposal-shape; always returns `accept`.
 * - question: consumes `answers` in order. If an answer matches one of
 *   the question's `options`, returns that; otherwise falls back to
 *   `"decide for me"` (always a valid interview escape hatch). When
 *   the answers list is exhausted, continues to return `"decide for me"`
 *   so the flow never stalls.
 */
export function buildNonInteractiveResolvers(
  input: NonInteractiveResolverInput,
): ChoiceResolvers {
  const answers = input.answers ?? [];
  let cursor = 0;
  return {
    persona: (_p) => {
      // `acceptPersona: false` here would be nonsensical — if we're in
      // non-interactive mode and did NOT opt in to accepting the
      // persona, the CLI should have aborted before building resolvers.
      // Treat this as accept for safety.
      void input.acceptPersona;
      return Promise.resolve({ kind: "accept" });
    },
    question: (q) => {
      const next = answers[cursor];
      cursor += 1;
      if (next === undefined) {
        return Promise.resolve({ choice: "decide for me" });
      }
      // If the provided answer matches an option, pass through;
      // otherwise treat as a `custom` answer (the interview schema
      // always accepts custom free-text).
      if (q.options.includes(next)) {
        return Promise.resolve({ choice: next });
      }
      return Promise.resolve({ choice: "custom", custom: next });
    },
  };
}

// ---------- JSONL protocol resolvers (v0.7.0) ----------

/**
 * Wire-format version of the JSONL interview protocol. v1 is the
 * initial release (v0.7.0). Every emitted event carries `v:
 * PROTOCOL_VERSION`; every inbound event MUST carry the same value or
 * the resolver rejects it with a clear error. Bumping this number is
 * the canonical breaking-change signal for downstream consumers — any
 * additive field MUST be compatible with consumers on the current `v`,
 * and removing/renaming a field is the only reason to bump.
 */
export const PROTOCOL_VERSION = 1 as const;

/**
 * Line-oriented I/O seam for the JSONL protocol. Kept abstract so unit
 * tests can drive it without spawning a subprocess: `writeLine` receives
 * the raw JSON string (no trailing newline — the caller appends one),
 * `nextLine` resolves to the next inbound line (no trailing newline).
 */
export interface JsonlProtocolOptions {
  readonly writeLine: (line: string) => void;
  readonly nextLine: () => Promise<string>;
}

/**
 * The event shapes emitted on stdout. Kept permissive (string literal
 * types only) so consumers in other languages / runtimes can round-trip
 * them via any JSON parser. `v` carries the protocol version so
 * consumers can sniff breaking changes without negotiation.
 */
export interface PersonaProposalEvent {
  readonly type: "persona-proposal";
  readonly v: typeof PROTOCOL_VERSION;
  readonly persona: string;
  readonly skill: string;
  readonly rationale: string;
}

export interface QuestionEvent {
  readonly type: "question";
  readonly v: typeof PROTOCOL_VERSION;
  readonly id: string;
  readonly text: string;
  readonly options: readonly string[];
  /**
   * Optional, additive within v1: "one" when the options exclude each
   * other, "many" when several can apply. Omitted when the lead did not
   * state it; consumers must treat absence as "not stated". The answer
   * is still a single `choice` string either way.
   */
  readonly select?: InterviewSelect;
}

export interface CompleteEvent {
  readonly type: "complete";
  readonly v: typeof PROTOCOL_VERSION;
}

export type ProtocolOutEvent =
  | PersonaProposalEvent
  | QuestionEvent
  | CompleteEvent;

/**
 * Build a `ChoiceResolvers` that speaks the JSONL protocol:
 *
 *   Stdout (one JSON object per line, stdout is protocol-ONLY):
 *     {"type":"persona-proposal","persona":"…","skill":"…","rationale":"…"}
 *     {"type":"question","id":"q1","text":"…","options":["…", …],
 *       "select"?:"one"|"many"}
 *     {"type":"complete"}
 *
 *   Stdin (one JSON object per line):
 *     {"type":"persona-answer","kind":"accept"|"edit"|"replace",
 *       "skill"?:"…","persona"?:"…"}
 *     {"type":"answer","id":"q1","choice":"…","custom"?:"…"}
 *
 * Extra / unknown fields are tolerated. Missing required fields throw
 * so the caller can surface a clear error instead of silently advancing
 * with nonsense input.
 */
export function buildJsonlProtocolResolvers(
  opts: JsonlProtocolOptions,
): ChoiceResolvers {
  const emit = (event: ProtocolOutEvent): void => {
    opts.writeLine(JSON.stringify(event));
  };

  const readNextObject = async (): Promise<Record<string, unknown>> => {
    // Skip blank lines so consumers can format readably.
    for (;;) {
      const line = await opts.nextLine();
      const trimmed = line.trim();
      if (trimmed.length === 0) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch (err) {
        throw new Error(
          `samospec interview-protocol: stdin line is not valid JSON: ${
            err instanceof Error ? err.message : String(err)
          }`,
          { cause: err },
        );
      }
      if (
        typeof parsed !== "object" ||
        parsed === null ||
        Array.isArray(parsed)
      ) {
        throw new Error(
          "samospec interview-protocol: stdin line must be a JSON object",
        );
      }
      const obj = parsed as Record<string, unknown>;
      // v0.7.0 M2: every inbound event MUST carry the protocol version
      // so consumers can't silently ship a breaking client. Unknown or
      // missing `v` is an immediate reject with a clear error.
      const v = obj["v"];
      if (v === undefined) {
        throw new Error(
          "samospec interview-protocol: stdin event is missing protocol version " +
            `field \`v\` (expected ${String(PROTOCOL_VERSION)})`,
        );
      }
      if (v !== PROTOCOL_VERSION) {
        throw new Error(
          `samospec interview-protocol: unsupported protocol version v=${JSON.stringify(v)} ` +
            `(this build speaks v=${String(PROTOCOL_VERSION)})`,
        );
      }
      return obj;
    }
  };

  const persona = async (proposal: PersonaProposal): Promise<PersonaChoice> => {
    emit({
      type: "persona-proposal",
      v: PROTOCOL_VERSION,
      persona: proposal.persona,
      skill: proposal.skill,
      rationale: proposal.rationale,
    });
    const obj = await readNextObject();
    if (obj["type"] !== "persona-answer") {
      throw new Error(
        `samospec interview-protocol: expected {"type":"persona-answer"}, got ` +
          `${JSON.stringify(obj["type"])}`,
      );
    }
    const kind = obj["kind"];
    if (kind === "accept" || kind === undefined) {
      return { kind: "accept" };
    }
    if (kind === "edit") {
      const skill = obj["skill"];
      if (typeof skill !== "string" || skill.trim().length === 0) {
        throw new Error(
          "samospec interview-protocol: persona-answer kind=edit requires non-empty `skill`",
        );
      }
      return { kind: "edit", skill: skill.trim() };
    }
    if (kind === "replace") {
      const personaText = obj["persona"];
      if (typeof personaText !== "string" || personaText.trim().length === 0) {
        throw new Error(
          "samospec interview-protocol: persona-answer kind=replace requires non-empty `persona`",
        );
      }
      return { kind: "replace", persona: personaText.trim() };
    }
    throw new Error(
      `samospec interview-protocol: persona-answer kind must be ` +
        `accept|edit|replace (got ${JSON.stringify(kind)})`,
    );
  };

  const question = async (q: {
    readonly id: string;
    readonly text: string;
    readonly options: readonly string[];
    readonly select?: InterviewSelect;
  }): Promise<{ readonly choice: string; readonly custom?: string }> => {
    emit({
      type: "question",
      v: PROTOCOL_VERSION,
      id: q.id,
      text: q.text,
      options: [...q.options],
      ...(q.select !== undefined ? { select: q.select } : {}),
    });
    const obj = await readNextObject();
    if (obj["type"] !== "answer") {
      throw new Error(
        `samospec interview-protocol: expected {"type":"answer"}, got ` +
          `${JSON.stringify(obj["type"])}`,
      );
    }
    const id = obj["id"];
    if (id !== q.id) {
      throw new Error(
        `samospec interview-protocol: answer id ${JSON.stringify(id)} ` +
          `does not match question id ${JSON.stringify(q.id)}`,
      );
    }
    const choice = obj["choice"];
    if (typeof choice !== "string" || choice.trim().length === 0) {
      throw new Error(
        "samospec interview-protocol: answer requires non-empty `choice`",
      );
    }
    if (choice === "custom") {
      const custom = obj["custom"];
      if (typeof custom !== "string" || custom.trim().length === 0) {
        throw new Error(
          "samospec interview-protocol: answer choice='custom' requires non-empty `custom`",
        );
      }
      return { choice: "custom", custom };
    }
    return { choice };
  };

  return { persona, question };
}

/**
 * Emit the terminal `complete` event. Called after the interview finishes
 * but before samospec proceeds to the draft / write phases, so the
 * consumer can tear down its input pump (e.g. close stdin).
 */
export function emitProtocolComplete(writeLine: (line: string) => void): void {
  writeLine(
    JSON.stringify({
      type: "complete",
      v: PROTOCOL_VERSION,
    } satisfies CompleteEvent),
  );
}
