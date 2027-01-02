![Research Replay — a cream reel-to-reel recorder on blue](art/cover.jpg)

# Research Replay

**Can you still fit a group of 20?** An agent said yes this morning. Four more bookings came in. Which part of the answer changed?

Research Replay saves a question, local source files and the steps you used to answer it in one portable JSON file. A reviewer can rerun the calculation offline, check an exact quote and see which inputs changed the result. No account, API key, network requests or dependencies.

## Try it in a minute

With Git and Node.js 22 or newer, run the fictional workshop example.

```sh
git clone --depth 1 --branch v1.4.0 https://github.com/deepsearchapp/research-replay.git
cd research-replay
node src/cli.js demo
```

To give it to your agent as a skill, run `npx skills add deepsearchapp/research-replay` in your project.

The room seats 120. Four places go to the crew and 94 are booked. That leaves 22. Now save that answer, replay it without consulting the source folder and compare it with the afternoon files.

```sh
node src/cli.js record examples/workshop.json examples/morning morning.trail.json
node src/cli.js replay morning.trail.json --json
node src/cli.js compare morning.trail.json examples/afternoon
```

The last command deliberately exits **2** so a job can pause for review. Look for these lines.

```text
Changed desk.json
    ~ /saturday/confirmed  94 → 98

  booked = 94 → 98  [desk.json#/saturday/confirmed] changed
  left = 22 → 18  [subtract(public, booked)] changed via booked
* fits = true → false  [atLeast(left, 20)] changed via booked
* entrance = "Use the east door."  [notice.txt:2] same
```

Only the booking count changed. The notice still gives the same directions. Try changing `crew` to 0 in a copy of the afternoon folder. The group now fits again. Look for `same-result` and both contributing inputs.

## Record your own answer

1. Put only the files you intend to share in a dedicated folder. Review every line. **The trail includes each referenced file in full**, even if you only select one field. Remove secrets, private data and material you cannot redistribute first.
2. Write a recipe like [workshop.json](examples/workshop.json). A minimal one for a saved public GitHub repository response named `repo.json` looks like this.

```json
{
  "question": "Which license does the repository list?",
  "steps": [
    { "id": "license", "file": "repo.json", "pointer": "/license/spdx_id" }
  ],
  "answers": ["license"]
}
```

3. Run `node src/cli.js record recipe.json sources run.trail.json`. Choose a fresh filename on each run. Keep the printed SHA-256 separately in a trusted place.
4. Give a reviewer the trail. If they don't have this tool, add its `src` folder and `package.json`, which are all it needs besides Node.js. Run `node src/cli.js replay run.trail.json --expect "$DIGEST"` with that saved digest. Replay checks embedded file hashes, reruns every step and checks the recorded results. Without `--expect`, someone could replace the whole trail consistently.
5. To check another snapshot, put the same filenames in a new folder and run `node src/cli.js compare run.trail.json newer --expect "$DIGEST" --json`. Comparison leaves the trail untouched.
6. To start from the newer files next time, run `node src/cli.js record run.trail.json newer next.trail.json --date 2026-06-01`. This records the same procedure for them. Steps with `follow` stay with their entry, and the others read the same position as before. Changed files get this capture date in `citations`. Don't record the old recipe again instead, because its pointers still name the old position of a followed entry.
7. To change the procedure, for example to add a minimum order that a supplier has introduced, run `node src/cli.js recipe run.trail.json newer --date 2026-06-01 > next.json`. It prints the recipe of the trail with pointers and dates that fit the newer files. Edit it and record it as a new trail. Without the folder you get the recipe as it was recorded.

## Recipe reference

Steps run in order. Give each a unique ID of up to 48 ASCII letters, digits, hyphens or underscores starting with a letter. List one or more step IDs in `answers`. The terminal marks those with a star.

| Step | Input | Result |
| --- | --- | --- |
| `file`, `pointer` | JSON Pointer, e.g. `/items/0/count`. Use `~1` for slash and `~0` for tilde. Empty selects the root. | One short string, boolean or number |
| `file`, `pointer`, `follow` | The same, for one entry of a list. `follow` is a JSON Pointer inside the entry, e.g. `/id`, to a short text or integer that no other entry has. | The value of that entry, wherever it is when you compare |
| `file`, `quote` | A unique whole line of text, including spaces and punctuation | Exact text and 1-based line number |
| `op` of `add`, `subtract` or `multiply` | `inputs` with the IDs of two earlier numbers, in order. One of them can be a number such as `40` instead | Sum, first minus second, or product |
| `op` of `divide` | The same, and a whole number from 0 to 10 as `decimals` | First divided by second, rounded to that many decimals. A half is rounded up, or down for a negative number |
| `op` of `atLeast` | `inputs` as for `add`. Or one ID in `inputs` and a number as `threshold` | Whether the first number reaches the second |
| `op` of `choose` | `inputs` with the ID of an earlier true or false, then an ID or a number for each of the two | The second input if the first is true, otherwise the third |

For example, these steps calculate 40 boxes with free shipping from a certain amount. Earlier steps read `price`, `freeFrom` and `flat` from a price list.

```json
{ "id": "goods", "op": "multiply", "inputs": ["price", 40] },
{ "id": "free", "op": "atLeast", "inputs": ["goods", "freeFrom"] },
{ "id": "shipping", "op": "choose", "inputs": ["free", 0, "flat"] },
{ "id": "total", "op": "add", "inputs": ["goods", "shipping"] }
```

These calculate by how many percent a number has grown, for example 20.6.

```json
{ "id": "growth", "op": "subtract", "inputs": ["now", "before"] },
{ "id": "hundredfold", "op": "multiply", "inputs": ["growth", 100] },
{ "id": "percent", "op": "divide", "inputs": ["hundredfold", "before"], "decimals": 1 }
```

Later steps calculate with the rounded number. To check whether the growth is at least 20 percent, compare `hundredfold` with 20 times `before` instead.

Optional `citations` maps every filename to an `origin` (label or URL) and capture `date` (YYYY-MM-DD). These are your notes about the original files. The CLI never opens a URL. See [agent instructions](SKILL.md).

## Use in a pipeline

Add `--json` to `demo`, `record`, `replay` or `compare` for a single JSON document. `recipe` always prints JSON. Reports include `version`, `question`, trail `sha256`, `sources`, ordered `steps`, `answers` and `review`. The demo calculates the morning report in memory. Record writes a separate self-contained trail. Treat both reports and trails as potentially sensitive.

- **0** means success. For comparison all referenced file bytes matched.
- **1** means bad arguments, invalid evidence at capture, a failed replay or an I/O error. Read the error from stderr.
- **2** means comparison found changed or unavailable files. Read stdout. Even an edit outside a selected field triggers review.

For each changed file, `changes` lists everything that differs, also outside the selected fields. A change has a `kind` (`changed`, `added`, `removed` or `reordered`), its `pointer` or `line`, and the values as `before` and `value`. For `removed`, that is the place in the recorded file. `entry` names the list entry that a change belongs to, wherever it is now. Texts over 200 characters are cut, and longer objects or lists are left out. After 50 changes in a file, `moreChanges` counts the rest. An empty list means that the file has the same content, written differently.

Compare each step's `before` and `value`. Status is `same`, `changed`, `moved` (the same quote on another line, or the same value of an entry that changed places), `other-entry`, `same-result` (changed inputs with an equal result) or `unresolved`. An unresolved step has an `error` and no new value. Its dependents stop, while independent steps still run. The `roots` array lists changed or unavailable source step IDs in that branch.

A pointer such as `/items/0/count` reads a position in a list, for example the newest item. When the list has changed and another entry is there now, the status is `other-entry`, and `entry` tells you about the recorded one.

```text
  customers = 94 → 12  [outages.json#/open/0/people] other-entry
    The recorded entry (/id "INC-71") is now at /open/3/people with 98
```

In JSON, `entry` has the identifying field in `by` and `is`, the new `pointer` (`null` if the entry is gone) and the `value` there. Steps that use the result still calculate with the value at the recorded position. To stay with one entry, add `"follow": "/id"` to the step. If the entry has moved, `at` holds its new pointer. If it is gone, the step is `unresolved`.

## Boundaries

- Replay checks the procedure you supply. It cannot establish authenticity, completeness, meaning, units or the truth of a claim. It does not record hidden model reasoning, rerun searches or execute scripts.
- Use trusted local folders. File names are flat lowercase ASCII names with digits, underscores or hyphens and a single .json, .txt or .md extension. Start with a letter or digit. No symlinked source files. Use UTF-8 without NULs. Up to 128 steps, 16 files, 256 KiB per file or recipe and 8 MiB per trail.
- Without `follow`, a comparison recognizes list entries by an integer or short text that is different in every entry of both copies. Lists without one are compared by position alone.
- Only `divide` rounds. Decimals such as 19.99 are read and calculated exactly, so 0.1 plus 0.2 is 0.3. They can have up to 15 digits, and more if JavaScript keeps them. Whole numbers go up to ±9,007,199,254,740,991. Anything beyond that is refused, as are exponents such as 1e3 and decimals closer to zero than 0.000001.
- Use unique JSON keys (the last duplicate wins). Text labels, quotes and selected strings are nonblank single lines of up to 1,024 UTF-16 units without controls or formatting characters.

## Development

Run `npm test` from the checkout. No install needed. The [GitHub release](https://github.com/deepsearchapp/research-replay/releases/tag/v1.4.0) includes an installable tarball, PNG and checksums. To install the downloaded tarball locally in an empty folder, run `npm install --offline --ignore-scripts --no-audit --no-fund ./deepsearchapp-research-replay-1.4.0.tgz` and then `./node_modules/.bin/research-replay demo`.

Built by [DeepSearch](https://deepsearch.app), a public-information lookup and AI research tool. [MIT license](LICENSE). The cover uses an AI-generated recorder image. The DeepSearch name and logo remain their owner's marks.
