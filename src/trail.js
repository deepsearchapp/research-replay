import { openSync, readSync, closeSync, constants, fstatSync, lstatSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { check, compare, evaluate, number, shape, unmarked, validate } from './engine.js';

const FILE = 256 * 1024, TRAIL = 8 * 1024 * 1024, ENCODING = 'not UTF-8 text. Save it again as UTF-8.';
const hash = text => createHash('sha256').update(text).digest('hex');

function read(path, limit, name = path) {
  let fd;
  try {
    check(lstatSync(path).isFile(), 'not a regular file');
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const stat = fstatSync(fd);
    check(stat.isFile(), 'not a regular file');
    check(stat.size <= limit, 'more than ' + limit / 1024 + ' KiB of UTF-8 text');
    const buf = Buffer.alloc(stat.size + 1);
    let size = 0;
    while (size < buf.length) {
      const n = readSync(fd, buf, size, buf.length - size);
      if (!n) break;
      size += n;
    }
    check(size === stat.size, 'changed while it was read');
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buf.subarray(0, size));
    check(!text.includes('\0'), ENCODING);
    return text;
  } catch (e) {
    const reason = { ENOENT: 'not found', ERR_ENCODING_INVALID_ENCODED_DATA: ENCODING }[e.code] ?? e.message;
    throw new Error('Cannot read ' + name + ': ' + reason);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

// A trail contains the sources. Its errors don't show what is in them.
function parse(text, name, secret) {
  try {
    return JSON.parse(unmarked(text), (k, v, ctx) => {
      const value = typeof v === 'number' ? number(ctx.source) : v;
      if (value === undefined) throw new Error(ctx.source.slice(0, 40) + ' has an exponent or too many digits');
      return value;
    });
  } catch (e) {
    const reason = secret ? 'not a valid trail' : e.message.replace(/[\p{C}\p{Z}]+/gu, ' ');
    throw new Error('Cannot read ' + name + ': ' + reason);
  }
}

function load(names, dir) {
  try {
    check(lstatSync(dir).isDirectory(), '');
  } catch {
    throw new Error('Choose a local source directory without a symlink');
  }
  return names.map(file => {
    try {
      const text = read(join(dir, file), FILE, file);
      return { file, sha256: hash(text), text };
    } catch (e) {
      return { file, error: e.message };
    }
  });
}

function run(recipe, ...copies) {
  return evaluate(recipe, ...copies.map(sources => new Map(sources.map(s => [s.file, s]))));
}

function complete(steps) {
  const bad = steps.find(s => s.error);
  if (bad) throw new Error(bad.id + ': ' + bad.error);
}

function report(data, digest, current) {
  const { recipe, sources, steps } = data;
  const inputs = sources.map(({ file, sha256 }, i) => {
    const source = { file, sha256, citation: recipe.citations?.[file] };
    if (!current) return source;
    const next = current[i];
    return { ...source, current: next.sha256, error: next.error, changed: sha256 !== next.sha256 };
  });
  const results = current ? compare(steps, run(recipe, current, sources)) : steps;
  return {
    version: 1, question: recipe.question, sha256: digest,
    sources: inputs, steps: results, answers: recipe.answers,
    review: inputs.some(s => s.changed)
  };
}

export function record(recipePath, dir, output) {
  const recipe = parse(read(recipePath, FILE), recipePath);
  const sources = load(validate(recipe), dir);
  const steps = run(recipe, sources);
  complete(steps);
  const data = { version: 1, recipe, sources, steps };
  const bytes = JSON.stringify(data, null, 2) + '\n';
  check(Buffer.byteLength(bytes) <= TRAIL, 'Trail exceeds 8 MiB');
  if (output !== undefined) {
    try {
      writeFileSync(output, bytes, { flag: 'wx', mode: 0o600 });
    } catch {
      throw new Error('Cannot create trail. Choose a new writable filename.');
    }
  }
  return report(data, hash(bytes));
}

export function replay(path, expected, dir) {
  const bytes = read(path, TRAIL);
  const digest = hash(bytes);
  if (expected !== undefined) check(digest === expected, 'Trail SHA-256 differs from expected value');
  const data = parse(bytes, path, true);
  shape(data, ['version', 'recipe', 'sources', 'steps']);
  check(data.version === 1, 'Unsupported trail version');
  const names = validate(data.recipe);
  check(Array.isArray(data.sources) && data.sources.length === names.length, 'Source list mismatch');
  data.sources.forEach((s, i) => {
    shape(s, ['file', 'sha256', 'text']);
    check(s.file === names[i] && typeof s.text === 'string' && s.text.isWellFormed() &&
      !s.text.includes('\0') && Buffer.byteLength(s.text) <= FILE && hash(s.text) === s.sha256,
    'Source mismatch for ' + names[i]);
  });
  const steps = run(data.recipe, data.sources);
  complete(steps);
  check(isDeepStrictEqual(data.steps, steps), 'Recorded steps differ from replay');
  return report(data, digest, dir === undefined ? undefined : load(names, dir));
}
