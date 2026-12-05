// Copyright 2026 Nikolay Samokhvalov.

// `--interview-rules-file` — rules from the service that runs samospec
// for its customers (what the result can and cannot do). The rules
// reach the interview prompt only.
//
// Pins:
//   - loadInterviewRulesFile() accepts a regular UTF-8 text file of at
//     most INTERVIEW_RULES_MAX_BYTES bytes with non-whitespace content,
//     trims it, follows symbolic links like --idea-file does, and
//     returns one plain sentence naming the path and the reason
//     otherwise.
//   - `samospec new` stops with that sentence (exit 1, like
//     --idea-file) before any model call when the file is bad.
//   - With a good file, the rules reach the interview prompt; the
//     file's absolute path is stored in state.json
//     (`input.interview_rules_file`). The rules text does not reach the
//     persona prompt, the draft (revise) input or prompt, SPEC.md,
//     TLDR.md, interview.json or state.json (state.json is itself a
//     context file of the draft).
//   - `samospec resume` reads the stored path again and re-runs the
//     interview with the rules; a missing file stops it before any
//     model call; a session started without rules resumes without
//     them.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { buildRevisePrompt as buildClaudeRevisePrompt } from "../../src/adapter/claude.ts";
import { buildRevisePrompt as buildCodexRevisePrompt } from "../../src/adapter/codex.ts";
import { createFakeAdapter } from "../../src/adapter/fake-adapter.ts";
import type {
  Adapter,
  ReviseInput,
  ReviseOutput,
  StructuredAskInput,
  StructuredAskOutput,
} from "../../src/adapter/types.ts";
import { runInit } from "../../src/cli/init.ts";
import { runNew, type ChoiceResolvers } from "../../src/cli/new.ts";
import {
  INTERVIEW_RULES_MAX_BYTES,
  loadInterviewRulesFile,
} from "../../src/cli/non-interactive.ts";
import { runResume } from "../../src/cli/resume.ts";
import { runCli } from "../../src/cli.ts";
import { readState } from "../../src/state/store.ts";
import { createTempRepo, type TempRepo } from "../git/helpers/tempRepo.ts";

const RULES =
  "This website cannot send email yet. Never offer an answer option " +
  "that needs email.";
const RULES_HEADING =
  "## Rules from the service that hosts the website " +
  "(not the customer's words)\n";

// ---------- loader ----------

describe("loadInterviewRulesFile", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "samospec-rules-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("reads the file and trims surrounding whitespace", () => {
    const p = path.join(dir, "rules.txt");
    writeFileSync(p, `\n\n  ${RULES}\n- second rule\n\n`);
    const r = loadInterviewRulesFile(p);
    expect(r).toEqual({ ok: true, rules: `${RULES}\n- second rule` });
  });

  test(`a file of exactly ${String(INTERVIEW_RULES_MAX_BYTES)} bytes is accepted`, () => {
    expect(INTERVIEW_RULES_MAX_BYTES).toBe(4000);
    const p = path.join(dir, "rules.txt");
    writeFileSync(p, "r".repeat(INTERVIEW_RULES_MAX_BYTES));
    const r = loadInterviewRulesFile(p);
    expect(r.ok).toBe(true);
  });

  test("a file over the limit is refused with its size", () => {
    const p = path.join(dir, "big.txt");
    // Multi-byte characters: the limit counts bytes, not characters.
    writeFileSync(p, "é".repeat(2001));
    expect(loadInterviewRulesFile(p)).toEqual({
      ok: false,
      error:
        "samospec new: --interview-rules-file is larger than 4000 bytes " +
        `(4002 bytes): ${p}`,
    });
  });

  test("a missing file is refused", () => {
    const p = path.join(dir, "missing.txt");
    expect(loadInterviewRulesFile(p)).toEqual({
      ok: false,
      error: `samospec new: --interview-rules-file does not exist: ${p}`,
    });
  });

  test("a directory is refused", () => {
    expect(loadInterviewRulesFile(dir)).toEqual({
      ok: false,
      error: `samospec new: --interview-rules-file is not a regular file: ${dir}`,
    });
  });

  test("an empty or whitespace-only file is refused", () => {
    const p = path.join(dir, "blank.txt");
    writeFileSync(p, "  \n\t\n");
    expect(loadInterviewRulesFile(p)).toEqual({
      ok: false,
      error:
        "samospec new: --interview-rules-file is empty " +
        `(no non-whitespace content): ${p}`,
    });
  });

  test("a file that is not UTF-8 text is refused", () => {
    const bad = path.join(dir, "latin1.txt");
    writeFileSync(bad, Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]));
    expect(loadInterviewRulesFile(bad)).toEqual({
      ok: false,
      error: `samospec new: --interview-rules-file is not valid UTF-8 text: ${bad}`,
    });
    const binary = path.join(dir, "binary.bin");
    writeFileSync(binary, Buffer.from([0x72, 0x00, 0x72]));
    expect(loadInterviewRulesFile(binary).ok).toBe(false);
  });

  test("a symbolic link is followed, as for --idea-file", () => {
    const target = path.join(dir, "rules.txt");
    writeFileSync(target, RULES);
    const link = path.join(dir, "rules-link.txt");
    symlinkSync(target, link);
    expect(loadInterviewRulesFile(link)).toEqual({ ok: true, rules: RULES });

    const dirLink = path.join(dir, "dir-link");
    symlinkSync(dir, dirLink);
    expect(loadInterviewRulesFile(dirLink).ok).toBe(false);

    const dangling = path.join(dir, "dangling-link");
    symlinkSync(path.join(dir, "nowhere.txt"), dangling);
    expect(loadInterviewRulesFile(dangling)).toEqual({
      ok: false,
      error: `samospec new: --interview-rules-file does not exist: ${dangling}`,
    });
  });
});

// ---------- CLI parse ----------

describe("samospec new --interview-rules-file — parse-time path validation", () => {
  const cases: readonly (readonly string[])[] = [
    ["new", "demo", "--interview-rules-file"],
    ["new", "demo", "--interview-rules-file", "--yes"],
    ["new", "demo", "--interview-rules-file="],
  ];
  for (const argv of cases) {
    test(`${argv.slice(2).join(" ")} => requires a path (exit 1)`, async () => {
      const res = await runCli(argv);
      expect(res.exitCode).toBe(1);
      expect(res.stderr).toContain(
        "samospec new: --interview-rules-file requires a path",
      );
    });
  }

  test("the usage text documents the option", async () => {
    const res = await runCli([]);
    expect(res.stderr).toContain("--interview-rules-file <path>");
  });
});

// ---------- CLI end to end with a fake lead ----------

function structuredAskOut(rawJson: string): StructuredAskOutput {
  return { rawJson, usage: null, effort_used: "high" };
}

const PERSONA_JSON = JSON.stringify({
  persona: 'Veteran "web product" expert',
  rationale: "fits the idea",
});

const QUESTIONS_JSON = JSON.stringify({
  questions: [
    { id: "q1", text: "Who visits?", options: ["members", "everyone"] },
  ],
});

const DRAFT_SPEC =
  "# walking club\n\n## Goal\n\nShow the next walks to signed-in members.\n";

interface RecordingLead {
  readonly adapter: Adapter;
  readonly asks: StructuredAskInput[];
  readonly revises: ReviseInput[];
}

function makeRecordingLead(
  answers: readonly string[] = [PERSONA_JSON, QUESTIONS_JSON],
): RecordingLead {
  const base = createFakeAdapter();
  const asks: StructuredAskInput[] = [];
  const revises: ReviseInput[] = [];
  const adapter: Adapter = {
    ...base,
    structuredAsk: (input: StructuredAskInput) => {
      const a = answers[asks.length] ?? answers[answers.length - 1] ?? "{}";
      asks.push(input);
      return Promise.resolve(structuredAskOut(a));
    },
    revise: (input: ReviseInput): Promise<ReviseOutput> => {
      revises.push(input);
      return Promise.resolve({
        spec: DRAFT_SPEC,
        ready: false,
        rationale: "v0.1 draft",
        usage: null,
        effort_used: "high",
      });
    },
  };
  return { adapter, asks, revises };
}

describe("samospec new --interview-rules-file — end to end (CLI level)", () => {
  let repo: TempRepo;
  let outside: string;

  beforeEach(() => {
    repo = createTempRepo({ initialBranch: "work" });
    runInit({ cwd: repo.dir });
    repo.run(["add", ".samo"]);
    repo.run(["commit", "-m", "chore: init .samo"]);
    // The caller may keep the rules outside the working directory.
    outside = mkdtempSync(path.join(tmpdir(), "samospec-rules-outside-"));
  });

  afterEach(() => {
    repo.cleanup();
    rmSync(outside, { recursive: true, force: true });
  });

  const badFiles: readonly {
    readonly name: string;
    readonly make: (dir: string) => string;
    readonly reason: string;
  }[] = [
    {
      name: "missing file",
      make: (dir) => path.join(dir, "missing.txt"),
      reason: "does not exist",
    },
    {
      name: "directory",
      make: (dir) => {
        const p = path.join(dir, "rules-dir");
        mkdirSync(p);
        return p;
      },
      reason: "is not a regular file",
    },
    {
      name: "empty file",
      make: (dir) => {
        const p = path.join(dir, "empty.txt");
        writeFileSync(p, "\n  \n");
        return p;
      },
      reason: "is empty (no non-whitespace content)",
    },
    {
      name: "file over 4000 bytes",
      make: (dir) => {
        const p = path.join(dir, "big.txt");
        writeFileSync(p, "r".repeat(4001));
        return p;
      },
      reason: "is larger than 4000 bytes (4001 bytes)",
    },
  ];

  for (const bad of badFiles) {
    test(`${bad.name}: stops with one sentence before any model call`, async () => {
      const rulesPath = bad.make(outside);
      const lead = makeRecordingLead();
      const res = await runCli(
        [
          "new",
          "demo",
          "--yes",
          "--idea",
          "A walking club site.",
          "--interview-rules-file",
          rulesPath,
        ],
        { newAdapter: lead.adapter, cwd: repo.dir },
      );
      expect(res.exitCode).toBe(1);
      expect(res.stderr.split("\n")[0]).toBe(
        `samospec new: --interview-rules-file ${bad.reason}: ${rulesPath}`,
      );
      expect(lead.asks.length).toBe(0);
      expect(lead.revises.length).toBe(0);
      expect(existsSync(path.join(repo.dir, ".samo", "spec", "demo"))).toBe(
        false,
      );
    });
  }

  test("the rules reach the interview prompt and nothing else", async () => {
    const rulesPath = path.join(outside, "rules.txt");
    writeFileSync(rulesPath, `${RULES}\n`);
    const lead = makeRecordingLead();
    const res = await runCli(
      [
        "new",
        "demo",
        "--yes",
        "--idea",
        "A walking club site.",
        "--interview-rules-file",
        rulesPath,
      ],
      { newAdapter: lead.adapter, cwd: repo.dir },
    );
    expect(res.exitCode).toBe(0);

    // asks[0] is the persona proposal, asks[1] the interview.
    expect(lead.asks.length).toBe(2);
    expect(lead.asks[0]?.prompt).not.toContain(RULES);
    expect(lead.asks[0]?.prompt).not.toContain(RULES_HEADING);
    const interviewPrompt = lead.asks[1]?.prompt ?? "";
    expect(interviewPrompt.split(RULES_HEADING).length - 1).toBe(1);
    expect(interviewPrompt.split(RULES).length - 1).toBe(1);

    // The specification-writing call (v0.1 draft) carries no rules: not
    // in its input, and not in the prompt either lead adapter builds.
    expect(lead.revises.length).toBe(1);
    const reviseInput = lead.revises[0];
    if (reviseInput === undefined) throw new Error("expected a revise call");
    expect(JSON.stringify(reviseInput)).not.toContain("cannot send email");
    expect(reviseInput.idea).toBe("A walking club site.");
    for (const prompt of [
      buildClaudeRevisePrompt(reviseInput),
      buildCodexRevisePrompt(reviseInput),
    ]) {
      expect(prompt).not.toContain("cannot send email");
      expect(prompt).not.toContain("Rules from the service");
    }

    const slugDir = path.join(repo.dir, ".samo", "spec", "demo");
    for (const file of [
      "SPEC.md",
      "TLDR.md",
      "interview.json",
      "state.json",
      "context.json",
    ]) {
      expect(readFileSync(path.join(slugDir, file), "utf8")).not.toContain(
        "cannot send email",
      );
    }

    // The path (not the text) is stored next to the idea, for resume.
    const st = readState(path.join(slugDir, "state.json"));
    expect(st?.input).toEqual({
      idea: "A walking club site.",
      interview_rules_file: rulesPath,
    });
  });

  test("a relative path is stored as an absolute path", async () => {
    const rulesPath = path.join(outside, "rules.txt");
    writeFileSync(rulesPath, RULES);
    const lead = makeRecordingLead();
    const res = await runCli(
      [
        "new",
        "demo",
        "--yes",
        "--idea",
        "A walking club site.",
        "--interview-rules-file",
        path.relative(process.cwd(), rulesPath),
      ],
      { newAdapter: lead.adapter, cwd: repo.dir },
    );
    expect(res.exitCode).toBe(0);
    const st = readState(
      path.join(repo.dir, ".samo", "spec", "demo", "state.json"),
    );
    expect(st?.input?.interview_rules_file).toBe(rulesPath);
  });

  test("equals form `--interview-rules-file=<path>` works the same", async () => {
    const rulesPath = path.join(outside, "rules.txt");
    writeFileSync(rulesPath, RULES);
    const lead = makeRecordingLead();
    const res = await runCli(
      [
        "new",
        "demo",
        "--yes",
        "--idea=A walking club site.",
        `--interview-rules-file=${rulesPath}`,
      ],
      { newAdapter: lead.adapter, cwd: repo.dir },
    );
    expect(res.exitCode).toBe(0);
    expect(lead.asks[1]?.prompt).toContain(`${RULES_HEADING}<caller_content_`);
  });

  test("without the option state.json has no rules field", async () => {
    const lead = makeRecordingLead();
    const res = await runCli(
      ["new", "demo", "--yes", "--idea", "A walking club site."],
      { newAdapter: lead.adapter, cwd: repo.dir },
    );
    expect(res.exitCode).toBe(0);
    expect(lead.asks[1]?.prompt).not.toContain("Rules from the service");
    const st = readState(
      path.join(repo.dir, ".samo", "spec", "demo", "state.json"),
    );
    expect(st?.input).toEqual({ idea: "A walking club site." });
  });
});

// ---------- resume ----------

describe("samospec resume — rules from the hosting service", () => {
  let tmp: string;
  let rulesDir: string;
  let rulesPath: string;

  beforeEach(() => {
    tmp = mkdtempSync(path.join(tmpdir(), "samospec-rules-resume-"));
    runInit({ cwd: tmp });
    rulesDir = mkdtempSync(path.join(tmpdir(), "samospec-rules-file-"));
    rulesPath = path.join(rulesDir, "rules.txt");
    writeFileSync(rulesPath, `${RULES}\n`);
  });
  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
    rmSync(rulesDir, { recursive: true, force: true });
  });

  const killAtFirstQuestion: ChoiceResolvers = {
    persona: () => Promise.resolve({ kind: "accept" }),
    question: (_q) => Promise.reject(new Error("simulated kill")),
  };
  const acceptAll: ChoiceResolvers = {
    persona: () => Promise.resolve({ kind: "accept" }),
    question: (_q) => Promise.resolve({ choice: "decide for me" }),
  };

  function statePath(): string {
    return path.join(tmp, ".samo", "spec", "demo", "state.json");
  }

  async function startAndKill(withRules: boolean): Promise<string> {
    const lead = makeRecordingLead();
    const first = await runNew(
      {
        cwd: tmp,
        slug: "demo",
        idea: "A walking club site.",
        explain: false,
        resolvers: killAtFirstQuestion,
        now: "2026-12-05T10:00:00Z",
        ...(withRules
          ? { interviewRules: { file: rulesPath, text: RULES } }
          : {}),
      },
      lead.adapter,
    );
    expect(first.exitCode).toBe(3);
    // The interrupted run's own interview prompt.
    return lead.asks[1]?.prompt ?? "";
  }

  async function resume(): Promise<{
    readonly exitCode: number;
    readonly stderr: string;
    readonly lead: RecordingLead;
  }> {
    const lead = makeRecordingLead([QUESTIONS_JSON]);
    const res = await runResume(
      {
        cwd: tmp,
        slug: "demo",
        now: "2026-12-05T11:00:00Z",
        resolvers: acceptAll,
      },
      lead.adapter,
    );
    return { exitCode: res.exitCode, stderr: res.stderr, lead };
  }

  async function resumeInterviewPrompt(): Promise<string> {
    const { exitCode, lead } = await resume();
    expect(exitCode).toBe(0);
    expect(lead.asks.length).toBe(1);
    expect(lead.revises.length).toBe(1);
    expect(JSON.stringify(lead.revises[0])).not.toContain("cannot send email");
    return lead.asks[0]?.prompt ?? "";
  }

  test("resume reads the stored file again and re-runs the interview with the rules", async () => {
    const firstPrompt = await startAndKill(true);
    expect(firstPrompt.split(RULES_HEADING).length - 1).toBe(1);
    expect(readState(statePath())?.input).toEqual({
      idea: "A walking club site.",
      interview_rules_file: rulesPath,
    });

    const prompt = await resumeInterviewPrompt();
    expect(prompt.split(RULES_HEADING).length - 1).toBe(1);
    expect(prompt.split(RULES).length - 1).toBe(1);
  });

  test("resume uses the file's current text", async () => {
    await startAndKill(true);
    const updated = "This website cannot take payments yet.";
    writeFileSync(rulesPath, updated);
    const prompt = await resumeInterviewPrompt();
    expect(prompt).toContain(updated);
    expect(prompt).not.toContain(RULES);
  });

  test("resume stops before any model call when the rules file is gone", async () => {
    await startAndKill(true);
    const before = readFileSync(statePath(), "utf8");
    rmSync(rulesPath);

    const { exitCode, stderr, lead } = await resume();
    expect(exitCode).toBe(1);
    expect(stderr.split("\n")[0]).toBe(
      `samospec resume: --interview-rules-file does not exist: ${rulesPath}`,
    );
    expect(lead.asks.length).toBe(0);
    expect(lead.revises.length).toBe(0);
    expect(readFileSync(statePath(), "utf8")).toBe(before);
  });

  test("a session started without rules resumes without them", async () => {
    await startAndKill(false);
    expect(readState(statePath())?.input).toEqual({
      idea: "A walking club site.",
    });

    const prompt = await resumeInterviewPrompt();
    expect(prompt).not.toContain("Rules from the service");
    expect(prompt).not.toContain("caller_content_");
  });
});
