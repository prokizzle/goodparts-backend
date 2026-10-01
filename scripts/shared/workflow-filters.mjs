/**
 * Reads the two gates that decide whether a workflow's work runs on a change (GOO-886):
 *
 *   - the trigger's `paths` filter, which GitHub evaluates before a job starts, and
 *   - the in-job detect step (`id: changes`), which diffs the change and sets `run=false`
 *     so every later step skips while the check still reports green.
 *
 * A path both gates must admit but only one does is a silent skip: the filter starts the
 * workflow, the detect step finds "nothing it reads" and every step is skipped. No YAML
 * dependency: backend/scripts has no package.json, and the shapes read here are the narrow,
 * uniform ones every workflow in this repository uses. Anything outside them throws, so a
 * new shape fails the guard loudly instead of being read as "no filter".
 */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

const TRIGGER_KEYS = ['pull_request', 'push'];

/** A GitHub path-filter glob as a RegExp. `?`, `+` and `[` mean something else to GitHub. */
export function globToRegExp(glob) {
  if (/[?+[\]]/.test(glob)) throw new Error(`Unsupported filter syntax in "${glob}"`);
  let source = '';
  for (let i = 0; i < glob.length; i += 1) {
    const char = glob[i];
    if (char !== '*') {
      source += char.replace(/[\\^$.|(){}]/g, '\\$&');
    } else if (glob[i + 1] !== '*') {
      source += '[^/]*';
    } else if (glob[i + 2] === '/') {
      source += '(?:.*/)?';
      i += 2;
    } else {
      source += '.*';
      i += 1;
    }
  }
  return new RegExp(`^${source}$`);
}

/** GitHub's order-sensitive evaluation: the last pattern that matches decides. */
export function filterMatches(patterns, file) {
  let included = false;
  for (const pattern of patterns) {
    const negated = pattern.startsWith('!');
    if (globToRegExp(negated ? pattern.slice(1) : pattern).test(file)) included = !negated;
  }
  return included;
}

/** A concrete path a glob admits, for asking a detect regexp whether it would run on it. */
export function samplePath(glob) {
  return glob.replace(/\*\*/g, 'x/y').replace(/\*/g, 'x');
}

const indentOf = (line) => line.length - line.trimStart().length;
const isSkippable = (line) => line.trim() === '' || line.trim().startsWith('#');
const unquote = (value) => value.replace(/^(["'])(.*)\1$/, '$2');

/** Lines of the block that starts after `start`, ending at the first line indented <= `indent`. */
function blockAfter(lines, start, indent) {
  const block = [];
  for (let i = start + 1; i < lines.length; i += 1) {
    if (!isSkippable(lines[i]) && indentOf(lines[i]) <= indent) break;
    block.push(lines[i]);
  }
  return block;
}

/**
 * The `paths` list of each trigger under `on:`, or null for a trigger with no paths filter.
 * Throws on `paths-ignore`, which this reader does not model.
 */
export function triggerPaths(text) {
  const lines = text.split('\n');
  const onIndex = lines.findIndex((line) => /^(on|"on"):\s*$/.test(line));
  if (onIndex === -1) {
    // A flow-style `on: [push]` or `on: push` would otherwise read as "no filter".
    if (lines.some((line) => /^(on|"on"):\s*\S/.test(line))) throw new Error('Flow-style `on:` is not supported by this reader');
    return {};
  }
  const onBlock = blockAfter(lines, onIndex, 0);
  if (onBlock.some((line) => /^\s+paths-ignore:/.test(line))) {
    throw new Error('paths-ignore is not supported by this reader');
  }
  const flow = onBlock.find((line) => /^ {2}[\w-]+:\s*[[{]/.test(line) || /^ {4}paths:\s*\S/.test(line));
  if (flow) throw new Error(`Flow-style trigger is not supported by this reader: ${flow.trim()}`);
  const result = {};
  for (const key of TRIGGER_KEYS) {
    const at = onBlock.indexOf(`  ${key}:`);
    if (at === -1) continue;
    const triggerBlock = blockAfter(onBlock, at, 2);
    const pathsAt = triggerBlock.indexOf('    paths:');
    result[key] = pathsAt === -1
      ? null
      : blockAfter(triggerBlock, pathsAt, 4)
          .filter((line) => !isSkippable(line))
          .map((line) => {
            const match = /^\s+- (.+?)\s*$/.exec(line);
            if (!match) throw new Error(`Unreadable paths entry: ${line}`);
            return unquote(match[1]);
          });
  }
  return result;
}

/**
 * Every detect step (`id: changes`) as { job, patterns }, where patterns maps each shell
 * variable assigned a single-quoted ERE in that step (own, ignore, inputs, ...) to a RegExp.
 * Throws on an anchored pattern in another quoting, and on a job that writes run= to
 * $GITHUB_OUTPUT with no `id: changes` step, so neither drops out of the guard unseen.
 */
export function detectSteps(text) {
  const lines = text.split('\n');
  const jobOf = (index) => lines.slice(0, index).reverse()
    .find((l) => /^ {2}[\w-]+:\s*$/.test(l))?.trim().replace(/:$/, '');
  const steps = [];
  lines.forEach((line, index) => {
    if (!/^\s+(- )?id: changes\s*$/.test(line)) return;
    const patterns = {};
    for (let i = index + 1; i < lines.length && !/^\s+- (name|uses|id|run):/.test(lines[i]); i += 1) {
      const assignment = /^\s+([a-z_]+)='(.+)'\s*$/.exec(lines[i]);
      if (assignment) {
        patterns[assignment[1]] = new RegExp(assignment[2]);
      } else if (/^\s+[a-z_]+=["']?\^/.test(lines[i])) {
        // A pattern this reader cannot parse would silently drop out of every check.
        throw new Error(`Unreadable detect pattern at line ${i + 1}: ${lines[i].trim()}`);
      }
    }
    if (Object.keys(patterns).length === 0) throw new Error(`Detect step with no regexp at line ${index + 1}`);
    steps.push({ job: jobOf(index), patterns });
  });
  // A job that gates on run=true/false under another step id is invisible to this guard.
  const detectJobs = new Set(steps.map((step) => step.job));
  lines.forEach((line, index) => {
    if (!/\brun=(true|false)\b.*GITHUB_OUTPUT/.test(line)) return;
    const job = jobOf(index);
    if (!detectJobs.has(job)) throw new Error(`Job ${job} writes run= at line ${index + 1} without an \`id: changes\` step`);
  });
  return steps;
}

/**
 * Whether a detect step sets run=true for a change touching only `file`. An `ignore`
 * variable is a deny list whose other variables re-admit paths (ci.yml's $migrations and
 * $authority); without one, the variables are allow lists (own, inputs).
 */
export function detectRuns({ patterns }, file) {
  const { ignore, ...admits } = patterns;
  const admitted = Object.values(admits).some((re) => re.test(file));
  return ignore ? !ignore.test(file) || admitted : admitted;
}

/** Every workflow file under `dir`, read into { name, paths, detects }. */
export function readWorkflows(dir) {
  return readdirSync(dir)
    .filter((name) => /\.ya?ml$/.test(name))
    .sort()
    .map((name) => {
      const text = readFileSync(path.join(dir, name), 'utf8');
      return { name, paths: triggerPaths(text), detects: detectSteps(text) };
    });
}
