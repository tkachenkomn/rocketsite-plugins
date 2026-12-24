/**
 * Shared contract for the single-purpose agent tools vendored into `.agentkit/bin` (replace, json-set,
 * codemod, pkg-version, doctor, port, wait-http, img-diff, db-query, check-pkg).
 *
 * Every tool answers with one verdict: a short, stable text block or `--json`, and a non-zero exit on
 * any non-OK state together with the cause and exactly one fix. The shape lives here once because a
 * tool that prints a warning and exits 0 is indistinguishable from a healthy one — the defect the kit
 * contract names — and eight hand-rolled copies of "print and exit" would drift into exactly that.
 */
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { resolveProjectContextPath } from "./project-context.mjs";

/** A named non-OK state: the cause the agent reads and the one action that fixes it. */
export class ToolFailure extends Error {
  constructor(cause, fix, data = {}) {
    super(cause);
    this.name = "ToolFailure";
    this.reason = cause;
    this.fix = fix;
    this.data = data;
  }
}

/**
 * True when `importMetaUrl` is the module node was asked to run. Both sides are compared as real paths:
 * node loads the main module through its symlinks, so `import.meta.url` names the target while
 * `process.argv[1]` keeps the spelling it was given. Compared as written, a tool run through a symlinked
 * path — macOS `/var` → `/private/var` under `os.tmpdir()`, a symlinked checkout or kit install — never
 * ran its body and exited 0 with no output at all. `fileURLToPath`, not `URL.pathname`: on Windows the
 * latter yields `/D:/…`, which `resolve` reads as a root-relative path, and the CLI silently did nothing.
 * Every vendored entry point uses this one check; the agent hooks under `hooks/` keep their own copy of
 * the same real-path comparison because they load on every tool call and import nothing heavier.
 */
export function isMainModule(importMetaUrl) {
  const invoked = process.argv[1];
  if (!invoked || invoked === "-") return false;
  try {
    return realpathSync(resolve(invoked)) === realpathSync(fileURLToPath(importMetaUrl));
  } catch {
    return false;
  }
}

/**
 * Parses argv strictly with `node:util` parseArgs. An unknown flag is a failure, not an ignored word:
 * a typo in `--dry-run` must not turn a preview into a write. `options` uses parseArgs' option shape;
 * `--json` and `--help`/`-h` are added for every tool (the caller in `runTool` acts on `--help` before
 * the tool body ever sees argv, but a tool that re-parses argv on its own must not report it as an
 * unknown option either).
 */
export function parseToolArgs(argv, options = {}) {
  const allOptions = { ...options, json: { type: "boolean" }, help: { type: "boolean", short: "h" } };
  try {
    const { values, positionals } = parseArgs({
      args: argv,
      options: allOptions,
      allowPositionals: true,
      strict: true,
    });
    return { values, positionals };
  } catch (error) {
    throw new ToolFailure(
      `invalid arguments: ${error instanceof Error ? error.message : String(error)}`,
      `accepted flags: ${Object.keys(allOptions).map((name) => `--${name}`).join(", ")}; put \`--\` before a positional that starts with "-"`,
    );
  }
}

/**
 * Runs a tool body and renders its verdict. The body returns `{ ok, status, summary, lines, data }`
 * (a non-OK result also carries `cause` and `fix`) or throws ToolFailure. Text output: the status word
 * and summary, detail lines, then `CAUSE`/`FIX` on non-OK. JSON output carries the same fields.
 * Returns the exit code.
 *
 * `--help`/`-h` short-circuits before `body` runs at all: a help request must never perform the
 * tool's write, so it is not merely a fast path but the only path that skips the body entirely. It
 * exits 0 (not a failure) and prints `usage` — the caller's synopsis, since only the tool module knows
 * its own flags. `--help --json` answers `{ tool, usage }` so the JSON contract still holds under
 * `--help`. The flags are read straight off `argv`, before `--`, the same way `--json` already is:
 * that keeps this check independent of what a tool declares to `parseToolArgs`, so `-h` cannot collide
 * with an unrelated short flag a tool defines (db-query's `-f`, for instance).
 */
export async function runTool(tool, argv, body, io = { stdout: process.stdout, stderr: process.stderr }, usage) {
  const beforeSeparator = argv.slice(0, argv.includes("--") ? argv.indexOf("--") : argv.length);
  const json = beforeSeparator.includes("--json");
  const help = beforeSeparator.includes("--help") || beforeSeparator.includes("-h");
  if (help) {
    const text = usage ?? `usage: ${tool} [--json]\n(no detailed usage documented for this tool)`;
    io.stdout.write(json ? `${JSON.stringify({ tool, usage: text }, null, 2)}\n` : `${text}\n`);
    return 0;
  }
  let result;
  try {
    result = await body(argv);
  } catch (error) {
    if (!(error instanceof ToolFailure)) throw error;
    result = { ok: false, status: "FAIL", summary: error.reason, cause: error.reason, fix: error.fix, lines: [], data: error.data };
  }
  const ok = result.ok === true;
  if (!ok && (!result.cause || !result.fix)) throw new Error(`${tool}: a non-OK result must name its cause and fix`);
  const status = result.status ?? (ok ? "PASS" : "FAIL");
  if (json) {
    const payload = { tool, ok, status, summary: result.summary, ...(ok ? {} : { cause: result.cause, fix: result.fix }), ...result.data };
    io.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  } else {
    const out = ok ? io.stdout : io.stderr;
    const text = [`${status}\t${tool}: ${result.summary}`, ...(result.lines ?? [])];
    if (!ok) {
      if (result.cause !== result.summary) text.push(`CAUSE\t${result.cause}`);
      text.push(`FIX\t${result.fix}`);
    }
    out.write(`${text.join("\n")}\n`);
  }
  return ok ? 0 : 1;
}

/**
 * Entry point shared by every tool module: runs the body when the module is executed directly.
 * `usage` is the tool's own synopsis (its doc-comment header plus a line per flag); passed through to
 * `runTool` so `--help` prints it without running `body`. Omitting `usage` still works — existing call
 * sites are not broken — but then `--help` falls back to a bare, undocumented usage line.
 */
export function runToolIfMain(importMetaUrl, tool, body, usage) {
  if (!isMainModule(importMetaUrl)) return;
  runTool(tool, process.argv.slice(2), body, undefined, usage).then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      process.stderr.write(`FAIL\t${tool}: internal error: ${error instanceof Error ? error.stack : String(error)}\nFIX\treport this failure with the command that produced it\n`);
      process.exitCode = 2;
    },
  );
}

/**
 * Replaces `path` with `content` atomically: the bytes go to a sibling temp file that is fsynced and
 * renamed over the target, so a reader sees the old file or the new one, never a torn write.
 *
 * Not `managed-fs.writeManagedTextAtomic`: that writer serves generated artifacts, so it accepts only
 * project-relative paths and creates the file with default permissions. These tools edit existing
 * user files, where an absolute path is normal and a rewritten executable script must stay executable.
 */
export function atomicWriteFile(path, content) {
  const mode = statSync(path).mode & 0o7777;
  const temporary = join(dirname(path), `.${basename(path)}.${process.pid}.${Date.now()}.tmp`);
  let descriptor;
  try {
    descriptor = openSync(temporary, "wx", mode);
    writeSync(descriptor, content);
    fsyncSync(descriptor);
    closeSync(descriptor);
    descriptor = undefined;
    renameSync(temporary, path);
  } catch (error) {
    if (descriptor !== undefined) closeSync(descriptor);
    rmSync(temporary, { force: true });
    throw error;
  }
}

/**
 * Shortens a fragment for a one-line message without hiding that it was shortened.
 *
 * BOUND: one terminal line, because every caller interpolates this INTO a sentence that also has to
 * fit there. At 60 characters it was cutting the search text of a failed codemod mid-token — the
 * reader could not tell whether the needle was wrong or merely elided, which is the one question the
 * message exists to answer. 240 keeps a realistic needle whole; past it the count of omitted
 * characters is stated so the elision is a fact rather than an ambiguity.
 */
const EXCERPT_CHARS = 240;

export function excerpt(text, max = EXCERPT_CHARS) {
  const flat = JSON.stringify(text);
  if (flat.length <= max) return flat;
  return `${flat.slice(0, max)}…" [+${flat.length - max} more character(s)]`;
}

/** Counts non-overlapping literal occurrences of `needle` in `haystack`. */
export function countOccurrences(haystack, needle) {
  if (needle.length === 0) return 0;
  let count = 0;
  let index = haystack.indexOf(needle);
  while (index !== -1) {
    count += 1;
    index = haystack.indexOf(needle, index + needle.length);
  }
  return count;
}

/**
 * The project a tool acts on: `--target` when given, else the nearest ancestor of `cwd` holding
 * `.agentkit`, then `.git`, else `cwd` itself.
 */
export function resolveToolRoot(target, cwd = process.cwd()) {
  if (target) {
    const root = resolve(cwd, target);
    if (!existsSync(root)) throw new ToolFailure(`--target ${root} does not exist`, "pass an existing project directory to --target");
    return root;
  }
  for (const marker of [".agentkit", ".git"]) {
    let directory = resolve(cwd);
    for (;;) {
      if (existsSync(join(directory, marker))) return directory;
      const parent = dirname(directory);
      if (parent === directory) break;
      directory = parent;
    }
  }
  return resolve(cwd);
}

/**
 * Reads `agentTools.<key>` from the project's context manifest (`.agentkit/context.json` unless
 * `.agentkit/project.json` declares another path). No manifest means no configuration; an unreadable
 * one is a failure, because silently falling back to discovery would ignore settings the project wrote.
 */
export function readAgentToolConfig(root, key) {
  let path;
  try {
    ({ path } = resolveProjectContextPath(root, { mustExist: false }));
  } catch (error) {
    throw new ToolFailure(`project context is invalid: ${error.message}`, "fix .agentkit/project.json, then re-run");
  }
  if (!existsSync(path)) return { config: {}, path: null };
  let context;
  try {
    context = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new ToolFailure(`${path} is unreadable: ${error.message}`, `fix the JSON in ${path}`);
  }
  const config = context?.agentTools?.[key] ?? {};
  if (typeof config !== "object" || config === null || Array.isArray(config)) {
    throw new ToolFailure(`${path}: agentTools.${key} must be an object`, `set agentTools.${key} to an object in ${path}`);
  }
  return { config, path };
}

/** Asserts a config value is a non-empty string (or absent); names the key when it is not. */
export function configString(config, key, label) {
  const value = config[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length === 0) throw new ToolFailure(`${label}.${key} must be a non-empty string`, `fix ${label}.${key} in .agentkit/context.json`);
  return value;
}

/** Asserts a config value is a non-empty array of non-empty strings (or absent). */
export function configStringList(config, key, label) {
  const value = config[key];
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length === 0 || value.some((item) => typeof item !== "string" || item.length === 0)) {
    throw new ToolFailure(`${label}.${key} must be a non-empty array of non-empty strings`, `fix ${label}.${key} in .agentkit/context.json`);
  }
  return value;
}

/** Quotes one shell word only when it needs quoting, so printed fix commands stay copy-pasteable. */
export function shellQuote(word) {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(word) ? word : `'${String(word).replaceAll("'", `'\\''`)}'`;
}

/** Converts a child-process spawn error into a named failure; a missing binary gets its install hint. */
export function spawnFailure(binary, error, installHint) {
  if (error?.code === "ENOENT") return new ToolFailure(`${binary} not found on PATH`, installHint);
  return new ToolFailure(`${binary} could not run: ${error?.message ?? String(error)}`, `check that ${binary} is executable and on PATH`);
}
