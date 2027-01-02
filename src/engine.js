// A recipe is a topological ordering. Only references to earlier steps are legal.
export function check(ok, message) {
  if (!ok) throw new Error(message);
}

export function shape(obj, keys, place = '') {
  check(obj && typeof obj === 'object' && !Array.isArray(obj) &&
    Object.keys(obj).length === keys.length && keys.every(k => Object.hasOwn(obj, k)),
    'Expected exactly these fields' + place + ': ' + keys.join(', '));
}

// Some programs start a file with an invisible byte order mark.
export const unmarked = text => text.replace(/^\ufeff/, '');

const label = s => typeof s === 'string' && s.isWellFormed() && s.trim() && s.length <= 1024 &&
  !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(s);
// JavaScript keeps a decimal such as 19.99 as it is written. Refuse a number that it would round.
export function number(text) {
  const [, whole, part] = /^(-?\d+)(?:\.(\d*[1-9])?0*)?$/.exec(text) ?? [];
  const value = Number(text);
  const kept = part ? String(value) === whole + '.' + part : Number.isSafeInteger(value);
  return whole && kept ? value || 0 : undefined;
}
const isNumber = v => typeof v === 'number' && number(String(v)) === v;
const selectable = v => isNumber(v) || typeof v === 'boolean' || label(v);
const isPointer = s => s === '' || (label(s) && s.startsWith('/') && !/~(?![01])/.test(s));
const has = (v, key) => v !== null && typeof v === 'object' && Object.hasOwn(v, key) &&
  (!Array.isArray(v) || /^(0|[1-9]\d*)$/.test(key));
const keys = pointer => pointer.split('/').slice(1)
  .map(part => part.replaceAll('~1', '/').replaceAll('~0', '~'));
const join = path => path.map(key => '/' + key.replaceAll('~', '~0').replaceAll('/', '~1')).join('');

const operations = new Map([
  ['add', 2], ['subtract', 2], ['multiply', 2], ['divide', 2], ['atLeast', 2], ['choose', 3]
]);

export function validate(recipe) {
  const cited = recipe && Object.hasOwn(recipe, 'citations');
  shape(recipe, ['question', 'steps', 'answers', ...(cited ? ['citations'] : [])]);
  const { question, steps, answers } = recipe;
  check(label(question), 'Expected a one-line question');
  check(Array.isArray(steps) && steps.length && steps.length <= 128, 'Expected 1–128 steps');
  const ids = new Set(), files = new Set();
  for (const s of steps) {
    check(typeof s?.id === 'string' && /^[A-Za-z][A-Za-z0-9_-]{0,47}$/.test(s.id)
      && !ids.has(s.id), 'Invalid or duplicate step ID');
    if (Object.hasOwn(s, 'file')) {
      const pointer = Object.hasOwn(s, 'pointer'), follows = pointer && Object.hasOwn(s, 'follow');
      shape(s, ['id', 'file', pointer ? 'pointer' : 'quote', ...(follows ? ['follow'] : [])], ' in ' + s.id);
      check(typeof s.file === 'string' && /^[a-z0-9][a-z0-9_-]{0,80}\.(json|txt|md)$/.test(s.file)
        && !/^(con|prn|aux|nul|com\d|lpt\d)\./.test(s.file), 'Unsafe source name for ' + s.id);
      files.add(s.file);
      if (pointer) {
        check(isPointer(s.pointer) && (!follows || (s.follow && isPointer(s.follow))),
          'Invalid JSON Pointer for ' + s.id);
      } else check(label(s.quote), 'Expected a single line to quote');
    } else {
      const fixed = s.op === 'atLeast' && Object.hasOwn(s, 'threshold'), rounds = s.op === 'divide';
      shape(s, ['id', 'op', 'inputs', ...(fixed ? ['threshold'] : rounds ? ['decimals'] : [])], ' in ' + s.id);
      check(operations.has(s.op), 'Use add, subtract, multiply, divide, atLeast or choose in ' + s.id);
      if (fixed) check(isNumber(s.threshold), 'Expected a number as threshold');
      if (rounds) check(Number.isInteger(s.decimals) && s.decimals >= 0 && s.decimals <= 10,
        'Expected a whole number from 0 to 10 as decimals in ' + s.id);
      const count = fixed ? 1 : operations.get(s.op);
      const needed = fixed ? 'the ID of one earlier step' : s.op === 'choose' ?
        'the ID of an earlier true or false, then a value for each' :
        'the IDs of two earlier steps, or one of them and a number';
      check(Array.isArray(s.inputs) && s.inputs.length === count && s.inputs.some(x => ids.has(x))
        && s.inputs.every((x, i) => ids.has(x) || (isNumber(x) && !(fixed || s.op === 'choose' && !i))),
      s.id + ' needs ' + needed + ' as inputs');
    }
    ids.add(s.id);
  }
  check(files.size <= 16, 'At most 16 source files');
  check(Array.isArray(answers) && answers.length && new Set(answers).size === answers.length
    && answers.every(x => ids.has(x)), 'Expected unique answer IDs from the recipe');
  if (cited) {
    shape(recipe.citations, [...files], ' in citations');
    for (const file of files) {
      const { origin, date } = recipe.citations[file] ?? {};
      shape(recipe.citations[file], ['origin', 'date'], ' in the citation of ' + file);
      check(label(origin), 'Expected a short source description');
      check(typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date) &&
        Number.isFinite(Date.parse(date)) && new Date(date).toISOString().startsWith(date),
      'Use a real YYYY-MM-DD capture date');
    }
  }
  return [...files];
}

function quote(step, text) {
  const lines = unmarked(text).split(/\r\n?|\n/);
  const index = lines.indexOf(step.quote);
  const part = lines.findIndex(line => line.includes(step.quote));
  check(index >= 0, part < 0 ? 'Quote missing' : 'Quote the whole line ' + (part + 1));
  check(index === lines.lastIndexOf(step.quote), 'Quote appears on several lines');
  return { value: step.quote, line: index + 1 };
}

function parse({ file, text }, convert = number) {
  try {
    return JSON.parse(unmarked(text), (key, v, context) => typeof v === 'number' ? convert(context.source) : v);
  } catch (e) {
    const place = / \(line \d+ column \d+\)$/.exec(e.message)?.[0] ?? '';
    throw new Error(file + ' has invalid or too deeply nested JSON' + place);
  }
}

// Entries of a list are told apart by a whole number or a short text inside them.
function name(entry, path) {
  for (const key of path) entry = has(entry, key) ? entry[key] : undefined;
  return Number.isSafeInteger(entry) || label(entry) ? entry : undefined;
}

// The position of the recorded entry in this copy of the list, if the step follows it.
function follow(step, list, recorded, key) {
  if (step.follow === undefined || !Array.isArray(recorded)) return;
  const inside = keys(step.follow), wanted = name(recorded[key], inside);
  const places = entries => entries.flatMap((x, i) => name(x, inside) === wanted ? [i] : []);
  if (wanted === undefined || places(recorded).length !== 1) return;
  const found = Array.isArray(list) ? places(list) : [];
  check(found.length === 1, (found.length ? 'Several entries' : 'Entry missing') + ': ' +
    step.follow + ' ' + JSON.stringify(wanted));
  return String(found[0]);
}

function select(step, value, recorded) {
  const path = [];
  let followed = step.follow === undefined;
  for (const key of keys(step.pointer)) {
    const place = follow(step, value, recorded, key), index = place ?? key;
    followed ||= place !== undefined;
    path.push(index);
    check(has(value, index), 'Nothing at ' + join(path) + ', or an unsupported number (exponent or too many digits)');
    value = value[index];
    recorded = has(recorded, key) ? recorded[key] : undefined;
  }
  check(followed, 'No list on the path has entries with a unique ' + step.follow);
  check(selectable(value), 'Select a number, boolean or short one-line string');
  const at = join(path);
  return { value, ...(at === step.pointer ? {} : { at }) };
}

const nested = x => x !== null && typeof x === 'object';

// The names of all entries of a list, if each one has its own.
function unique(list, path) {
  const names = new Set();
  for (const entry of list) {
    const is = name(entry, path);
    if (is === undefined || names.has(is)) return;
    names.add(is);
  }
  return names;
}

// Paths that tell the entries of a list apart in both copies. Keep those that recognize the most.
function identifiers(before, after, least = 1) {
  if (!before.length || ![...before, ...after].every(nested)) return [];
  let most = least, best = [];
  const paths = Object.entries(before[0]).flatMap(([key, x]) =>
    nested(x) && !Array.isArray(x) ? Object.keys(x).map(inner => [key, inner]) : [[key]]);
  for (const path of paths.filter(path => label(join(path)))) {
    const [old, now] = [before, after].map(list => unique(list, path));
    if (!old || !now) continue;
    // A number that only counts the positions says nothing about the entry.
    const [first] = old;
    if ([old, now].every(all => [...all].every((x, i) => x === first + i))) continue;
    const shared = old.intersection(now).size;
    if (shared > most) [most, best] = [shared, []];
    if (shared === most) best.push(path);
  }
  return best;
}

// Equal entries have the same text, whatever the order of their fields.
const exact = entry => JSON.stringify(entry, (key, x) => nested(x) && !Array.isArray(x) ?
  Object.fromEntries(Object.entries(x).sort(([a], [b]) => a < b ? -1 : 1)) : x);

// Gives every entry of two lists an ID. Entries with the same ID belong together.
function match(before, after) {
  const lists = [before, after];
  let [by] = identifiers(before, after);
  // Several entries that all have other names are other entries. A single one can have been renamed.
  if (!by && lists.some(list => list.length > 1))
    by = identifiers(before, after, 0).find(path => typeof name(before[0], path) === 'string');
  if (by) return { by, ids: lists.map(list => list.map(x => name(x, by))) };
  // Without names, equal entries belong together, or those at the same position if fewer of them differ.
  const [old, now] = lists.map(list => list.map(exact));
  const ids = [old, now].map(texts => {
    const count = new Map();
    return texts.map(text => {
      count.set(text, (count.get(text) ?? 0) + 1);
      return count.get(text) + ' ' + text;
    });
  });
  const unequal = new Set(ids[0]).symmetricDifference(new Set(ids[1])).size;
  const differ = Math.max(old.length, now.length) - old.filter((text, i) => text === now[i]).length;
  return unequal < differ ? { ids } : {};
}

// Long texts are cut to the part where they differ. Long objects and lists are left out.
const short = (x, from = 0) => typeof x !== 'string' || x.length <= 200 ? x :
  (from ? '…' : '') + x.slice(from, from + 200) + (from + 200 < x.length ? '…' : '');
const shown = (key, x, from) => nested(x) && JSON.stringify(x).length > 200 ? {} : { [key]: short(x, from) };

function walk(old, now, found = [], from = [], to = [], entry = {}) {
  const list = Array.isArray(old);
  if (![old, now].every(nested) || list !== Array.isArray(now)) {
    if (old === now) return found;
    let same = 0;
    if (typeof old === 'string' && typeof now === 'string') while (old[same] === now[same]) same++;
    const cut = Math.max(0, same - 40);
    found.push({ kind: 'changed', pointer: join(to), ...shown('before', old, cut), ...shown('value', now, cut), ...entry });
    return found;
  }
  const places = [old, now].map(Object.keys);
  const { by, ids = places } = list ? match(old, now) : {};
  const own = id => by ? { entry: { by: join(by), is: id } } : entry;
  const rest = new Map(ids[1].map((id, i) => [id, places[1][i]]));
  const order = list ? ids[0].filter(id => rest.has(id)).map(id => Number(rest.get(id))) : [];
  if (order.some((place, i) => place < order[i - 1])) found.push({ kind: 'reordered', pointer: join(to), ...entry });
  ids[0].forEach((id, i) => {
    const key = places[0][i], place = rest.get(id);
    if (rest.delete(id)) walk(old[key], now[place], found, [...from, key], [...to, place], own(id));
    else found.push({ kind: 'removed', pointer: join([...from, key]), ...shown('before', old[key]), ...own(id) });
  });
  for (const [id, key] of rest)
    found.push({ kind: 'added', pointer: join([...to, key]), ...shown('value', now[key]), ...own(id) });
  return found;
}

// Everything that differs between two copies of a file, for a person who has to review it.
export function differences(...copies) {
  if (copies[0].file.endsWith('.json')) {
    try {
      // A number that can't be used in a step is shown as it is written.
      return walk(...copies.map(source => parse(source, text => number(text) ?? text)));
    } catch {
      // Compare the lines of a file that isn't valid JSON.
    }
  }
  const [old, now] = copies.map(source => unmarked(source.text).split(/\r\n?|\n/)
    .map((text, i) => ({ text, line: i + 1 })).filter(x => x.text.trim()));
  return walk(...[old, now].map(lines => lines.map(x => x.text)))
    .map(({ kind, pointer, ...values }) =>
      ({ kind, line: (kind === 'removed' ? old : now)[pointer.slice(1)]?.line, ...values }))
    .sort((a, b) => (a.line ?? 0) - (b.line ?? 0));
}

// A pointer reads a position. Find the recorded entry if another one has taken its place.
function displaced(step, value, recorded, known) {
  const path = [];
  let entry;
  for (const key of keys(step.pointer)) {
    let index = follow(step, value, recorded, key) ?? key;
    if (index === key && Array.isArray(recorded) && Array.isArray(value)) {
      if (known.get(recorded)?.value !== value)
        known.set(recorded, { value, by: identifiers(recorded, value) });
      const { by } = known.get(recorded);
      const places = new Set(by.map(inside => {
        const wanted = name(recorded[key], inside);
        return value.findIndex(x => name(x, inside) === wanted);
      }));
      const [place] = places;
      if (places.size === 1 && place !== Number(key)) {
        entry ??= { by: join(by[0]), is: name(recorded[key], by[0]) };
        if (place < 0) return { ...entry, pointer: null };
        index = String(place);
      }
    }
    path.push(index);
    value = has(value, index) ? value[index] : undefined;
    recorded = recorded[key];
  }
  return entry && { ...entry, pointer: join(path), ...(selectable(value) ? { value } : {}) };
}

// 19.9 becomes 1990 with two decimal places.
function digits(x, places) {
  const [whole, part = ''] = String(x).split('.');
  return BigInt(whole + part.padEnd(places, '0'));
}

// The whole number closest to a / b. A half goes away from zero, as in 2.5 to 3 and -2.5 to -3.
const round = (a, b) => (2n * a + (a < 0n === b < 0n ? b : -b)) / (2n * b);

function calculate(step, rows) {
  const args = step.inputs.map(x => typeof x === 'number' ? x : rows.get(x).value);
  if (step.op === 'choose') {
    check(typeof args[0] === 'boolean', 'The first input of choose must be true or false');
    return { value: args[0] ? args[1] : args[2] };
  }
  check(args.every(isNumber), 'Arithmetic requires numbers');
  if (step.op === 'atLeast') return { value: args[0] >= (step.threshold ?? args[1]) };
  // Calculate with whole numbers, because 0.1 + 0.2 is not exactly 0.3 in JavaScript.
  const most = Math.max(...args.map(x => String(x).split('.')[1]?.length ?? 0));
  const [a, b] = args.map(x => digits(x, most));
  check(step.op !== 'divide' || b, 'Cannot divide by zero');
  const result = step.op === 'add' ? a + b : step.op === 'subtract' ? a - b : step.op === 'multiply' ? a * b :
    round(a * 10n ** BigInt(step.decimals), b);
  const places = step.op === 'multiply' ? 2 * most : step.decimals ?? most;
  const value = Number(result + 'e-' + places);
  check(isNumber(value) && digits(value, places) === result, 'Arithmetic overflow: too many digits');
  return { value: value || 0 };
}

export function evaluate(recipe, sources, recorded = sources) {
  const rows = new Map(), cache = new Map(), known = new Map();
  const json = source => {
    if (!cache.has(source.text)) cache.set(source.text, parse(source));
    return cache.get(source.text);
  };
  for (const step of recipe.steps) {
    const blocked = step.inputs?.filter(id => rows.get(id)?.error);
    let result, entry;
    try {
      check(!blocked?.length, 'Blocked by ' + blocked?.join(', '));
      if (step.file) {
        const src = sources.get(step.file);
        check(!src.error, src.error);
        if ('quote' in step) result = quote(step, src.text);
        else {
          const [now, then] = [src, recorded.get(step.file)].map(json);
          if (now !== then) entry = displaced(step, now, then, known);
          result = select(step, now, then);
        }
      } else result = calculate(step, rows);
    } catch (e) {
      result = { error: e.message };
    }
    rows.set(step.id, { ...step, ...result, ...(entry && { entry }) });
  }
  return [...rows.values()];
}

// Changes to evidence can cancel out. Keep the input trail even in that case.
export function compare(original, current) {
  const causes = new Map();
  return current.map((row, i) => {
    const old = original[i];
    const changed = row.value !== old.value;
    const roots = row.file ? (changed || row.entry ? [row.id] : []) :
      [...new Set(row.inputs.flatMap(id => causes.get(id) ?? []))];
    causes.set(row.id, roots);
    const status = row.error ? 'unresolved' : row.entry ? 'other-entry' : changed ? 'changed' :
      roots.length ? 'same-result' : row.line !== old.line || row.at ? 'moved' : 'same';
    return { ...row, before: old.value, beforeLine: old.line, status, roots };
  });
}
