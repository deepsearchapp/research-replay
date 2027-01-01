#!/usr/bin/env node
import { join } from 'node:path';
import { record, replay } from './trail.js';
import { check } from './engine.js';

const help = [
  'Research Replay 1.0.0 · offline evidence trails',
  '  research-replay demo',
  '  research-replay record RECIPE SOURCE_DIR NEW_TRAIL',
  '  research-replay replay TRAIL [--expect SHA256]',
  '  research-replay compare TRAIL SOURCE_DIR [--expect SHA256]',
  'Add --json to any command. Compare exits 2 for any changed or missing file.',
  'Record embeds complete source files. Review the recipe and use a dedicated folder.'
].join('\n');

function render(report) {
  const lines = [report.question, 'Trail SHA-256 ' + report.sha256, ''];
  for (const f of report.sources) {
    if (f.citation) lines.push(f.file + ' · recorded ' + f.citation.date + ' · ' + f.citation.origin);
    if (f.changed) lines.push((f.error ? 'Unavailable ' : 'Changed ') + f.file);
  }
  for (const s of report.steps) {
    const location = s.file ? s.file + (s.line ? ':' + s.line : '#' + (s.at ?? s.pointer ?? '')) :
      s.op + '(' + [...s.inputs, ...(s.op === 'atLeast' ? [s.threshold] : [])].join(', ') + ')';
    const prefix = report.answers.includes(s.id) ? '* ' : '  ';
    const before = s.status && s.status !== 'same' ? JSON.stringify(s.before) + ' → ' : '';
    const value = s.error ? '?' + ' ' + s.error : JSON.stringify(s.value);
    const cause = s.roots?.length && !s.file ? ' via ' + s.roots.join(', ') : '';
    lines.push(prefix + s.id + ' = ' + before + value + '  [' + location + ']' +
      (s.status ? ' ' + s.status + cause : ''));
    if (s.entry) {
      const { by, is, pointer, value: now } = s.entry;
      lines.push('    The recorded entry (' + by + ' ' + JSON.stringify(is) + ') is ' +
        (pointer === null ? 'no longer in the list' : 'now at ' + pointer) +
        (now === undefined ? '' : ' with ' + JSON.stringify(now)));
    }
  }
  const others = report.steps.filter(s => s.entry).length;
  lines.push('', '* answer' + (report.review ? ' · review changed sources' : '') +
    (others ? ' · ' + others + (others === 1 ? ' step reads' : ' steps read') + ' another list entry' : ''));
  return lines.join('\n');
}

const args = process.argv.slice(2);
const json = args.includes('--json');
function main() {
  if (json) args.splice(args.indexOf('--json'), 1);
  const command = args.shift();
  if (json) check(command && !command.startsWith('-'), 'Choose demo, record, replay or compare');
  if (!command || command === '--help' || command === '-h') return console.log(help);
  if (command === '--version') return console.log('1.0.0');
  const index = args.indexOf('--expect');
  let expected;
  if (index >= 0) {
    expected = args.splice(index, 2)[1];
    check(['replay', 'compare'].includes(command) && /^[a-f0-9]{64}$/.test(expected ?? ''),
      'Use --expect with a lowercase SHA-256 on replay or compare');
  }
  const counts = new Map([['demo', 0], ['record', 3], ['replay', 1], ['compare', 2]]);
  check(counts.get(command) === args.length && args.every(x => x && !x.startsWith('-')),
    'Check arguments with --help');
  let result;
  if (command === 'demo') {
    const root = join(import.meta.dirname, '../examples');
    result = record(join(root, 'workshop.json'), join(root, 'morning'));
  } else if (command === 'record') result = record(...args);
  else result = replay(args[0], expected, args[1]);
  console.log(json ? JSON.stringify(result, null, 2) : render(result));
  if (result.review) process.exitCode = 2;
}

try {
  main();
} catch (e) {
  console.error(json ? JSON.stringify({ error: e.message }) : 'Error: ' + e.message);
  process.exitCode = 1;
}
