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
      const compare = s.op === 'atLeast';
      shape(s, compare ? ['id', 'op', 'inputs', 'threshold'] : ['id', 'op', 'inputs'], ' in ' + s.id);
      check(['add', 'subtract', 'multiply', 'atLeast'].includes(s.op),
        'Use add, subtract, multiply or atLeast in ' + s.id);
      if (compare) check(isNumber(s.threshold), 'Expected a number as threshold');
      check(Array.isArray(s.inputs) && s.inputs.length === (compare ? 1 : 2)
        && s.inputs.every(x => ids.has(x)),
      s.id + ' needs ' + (compare ? 'the ID of one earlier step' : 'the IDs of two earlier steps') + ' as inputs');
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

function parse({ file, text }) {
  try {
    return JSON.parse(unmarked(text), (key, v, context) => typeof v === 'number' ? number(context.source) : v);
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

// Paths that tell the entries of a list apart in both copies. Keep those that recognize the most.
function identifiers(before, after) {
  const entry = x => x !== null && typeof x === 'object';
  if (![...before, ...after].every(entry)) return [];
  let most = 1, best = [];
  const paths = Object.entries(before[0]).flatMap(([key, x]) =>
    entry(x) && !Array.isArray(x) ? Object.keys(x).map(inner => [key, inner]) : [[key]]);
  for (const path of paths.filter(path => label(join(path)))) {
    const [old, now] = [before, after].map(list =>
      new Set(list.map(x => name(x, path)).filter(x => x !== undefined)));
    if (old.size < before.length || now.size < after.length) continue;
    // A number that only counts the positions says nothing about the entry.
    const [first] = old;
    if ([old, now].every(all => [...all].every((x, i) => x === first + i))) continue;
    const shared = old.intersection(now).size;
    if (shared > most) [most, best] = [shared, []];
    if (shared === most) best.push(path);
  }
  return best;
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

function calculate(step, rows) {
  const args = step.inputs.map(x => rows.get(x).value);
  check(args.every(isNumber), 'Arithmetic requires numbers');
  if (step.op === 'atLeast') return { value: args[0] >= step.threshold };
  // Calculate with whole numbers, because 0.1 + 0.2 is not exactly 0.3 in JavaScript.
  const most = Math.max(...args.map(x => String(x).split('.')[1]?.length ?? 0));
  const [a, b] = args.map(x => digits(x, most));
  const result = step.op === 'add' ? a + b : step.op === 'subtract' ? a - b : a * b;
  const places = step.op === 'multiply' ? 2 * most : most;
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
    const blocked = step.inputs?.filter(id => rows.get(id).error);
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
      [...new Set(row.inputs.flatMap(id => causes.get(id)))];
    causes.set(row.id, roots);
    const status = row.error ? 'unresolved' : row.entry ? 'other-entry' : changed ? 'changed' :
      roots.length ? 'same-result' : row.line !== old.line || row.at ? 'moved' : 'same';
    return { ...row, before: old.value, beforeLine: old.line, status, roots };
  });
}
