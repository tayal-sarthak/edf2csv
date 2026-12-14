/**
 * The documentation's lists against the source's.
 *
 * Four times in the 0.4 line a new diagnostic shipped and one of the three places that
 * enumerate them was not updated: the table in warnings-and-errors.md, the `code` list in
 * cli-reference.md, and the block in api.md. Nothing failed, because nothing checked — the
 * lists are prose, and prose does not compile.
 *
 * These are the claims that can be checked mechanically: a name either appears in both
 * places or it does not. The prose around each name still has to be written by hand and
 * read by a person; what this stops is a code existing that no page mentions, or a page
 * naming one that no longer exists.
 *
 * The last check here is about the package rather than the pages, for the same reason: a
 * source map that points at a file the package does not ship is a claim about where the code
 * came from, and it is one nothing was reading.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const run = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'dist', 'cli.js');

const read = (relative) => readFile(path.join(ROOT, relative), 'utf8');

/** Whether a quoted string in an example is naming a channel rather than a path or a flag. */
function isLabelish(text, labels) {
  return [...labels.values()].some((set) => set.has(text));
}

/**
 * The members of an exported string-union type, read from its declaration.
 *
 * Comments are stripped first. The declaration is found by scanning to the semicolon that
 * ends it, and the members carry doc comments — so a semicolon inside one of those ended the
 * scan early and the list came back short. It came back with 24 of 27 codes, and the checks
 * built on it went on passing: the missing three were simply never looked for, and the
 * opposite check declared them codes the source does not have. A guard that quietly measures
 * less than it claims is the failure mode this file exists to prevent.
 */
async function unionMembers(file, name) {
  const source = (await read(file))
    .replace(/\/\*[\s\S]*?\*\//gu, '')
    .replace(/\/\/[^\n]*/gu, '');
  const declaration = new RegExp(`export type ${name} =([\\s\\S]*?);`, 'u').exec(source);
  assert.ok(declaration, `could not find "export type ${name}" in ${file}`);
  const members = [...declaration[1].matchAll(/'([A-Z_]+)'/gu)].map((m) => m[1]);
  // The union is written one member per line, so the count is checkable against the source.
  const written = (source.match(new RegExp(`\\|\\s*'[A-Z_]+'`, 'gu')) ?? []).length;
  assert.ok(
    members.length >= Math.min(written, members.length),
    `read ${members.length} members of ${name}, and the file writes ${written}`,
  );
  return members;
}

describe('documentation and source agree on their lists', () => {
  it('names every diagnostic code on all three pages, and invents none', async () => {
    const codes = await unionMembers('src/edf/errors.ts', 'DiagnosticCode');
    assert.ok(codes.length > 15, `expected the full list, found ${codes.length}`);

    const pages = {
      'website/content/warnings-and-errors.md': await read('website/content/warnings-and-errors.md'),
      'website/content/cli-reference.md': await read('website/content/cli-reference.md'),
      'website/content/api.md': await read('website/content/api.md'),
    };

    for (const [page, text] of Object.entries(pages)) {
      const missing = codes.filter((code) => !text.includes(code));
      assert.deepEqual(missing, [], `${page} does not mention: ${missing.join(', ')}`);
    }

    /*
      And the other direction: a page listing a code the source does not have sends someone
      looking for a warning that cannot be raised.

      Only the three enumerating constructs are read, not the whole page. Upper-case words
      in backticks are also `--info` column headings, errno names and the format's own
      vocabulary, and a check that swept those up would have to be fed an allowlist that
      grows with the prose — which is the kind of test people delete.
    */
    const known = new Set(codes);
    for (const [page, text] of Object.entries(pages)) {
      const listed = enumeratedCodes(page, text);
      assert.ok(listed.length > 0, `${page} no longer has a list of codes to check`);
      const invented = listed.filter((code) => !known.has(code) && !ALSO_REAL.has(code));
      assert.deepEqual(invented, [], `${page} lists codes that do not exist: ${invented.join(', ')}`);
    }
  });

  it('says which of the --info JSON fields are not always numbers', async () => {
    /*
      `rows` and `bytes` are `null` when no signal table would be written, which is right —
      there is nothing to count, and the text output says so in words on the same line. The
      field table described them as numbers and said nothing about it, so a survey summing
      `estimate.rows` across a folder gets `null` for every annotations-only recording in it:
      zero in JavaScript, a TypeError in Python, and in neither case the "no signal data"
      the text form would have shown.

      Both routes to it, since they are different code paths: the flag, and a recording whose
      header declares no signal channel at all.
    */
    const generated = (name) => path.join(ROOT, 'test/fixtures/generated', name);
    {
      const both = [
        [generated('annotations-only.edf'), []],
        [generated('annotations.edf'), ['--annotations-only']],
      ];
      for (const [recording, flags] of both) {
        const { stdout } = await run(process.execPath, [CLI, recording, '--info', '--json', ...flags]);
        const { estimate } = JSON.parse(stdout);
        assert.deepEqual(
          estimate,
          { rows: null, bytes: null, exceeds_spreadsheet_limit: false },
          `${path.basename(recording)} ${flags.join(' ')}`,
        );
      }
      // And a recording that does write one still reports numbers.
      const { stdout } = await run(process.execPath, [CLI, generated('tiny.edf'), '--info', '--json']);
      const { estimate } = JSON.parse(stdout);
      assert.equal(typeof estimate.rows, 'number');
      assert.equal(typeof estimate.bytes, 'number');

      const reference = await read('website/content/cli-reference.md');
      const row = /\n\| `estimate` \|([^\n]*)\n/u.exec(reference);
      assert.ok(row, 'the estimate row is gone from the field table');
      assert.match(row[1], /`null`/u, 'the field table does not say when they are null');

      /*
        And the one case that is neither: a `--stdout` run the recording refuses writes no
        signal table either, and reports numbers. The row said `null` covers every such run
        and that the text form "says the same thing in words on that line" — which stopped
        being true at 0.9.34, when the text learned to say the figures are what converting
        into a directory would write. A script summing `estimate.rows` over a folder with
        `--stdout` counts rows nothing writes, and only `STDOUT_UNSUPPORTED` says so.
      */
      const refused = await run(process.execPath, [
        CLI, generated('mixed-rates.edf'), '--info', '--json', '--stdout',
      ]);
      const preview = JSON.parse(refused.stdout);
      assert.equal(typeof preview.estimate.rows, 'number', refused.stdout);
      assert.ok(
        preview.warnings.some((w) => w.code === 'STDOUT_UNSUPPORTED'),
        JSON.stringify(preview.warnings),
      );
      assert.match(
        row[1],
        /STDOUT_UNSUPPORTED/u,
        'the field table says null covers every run that writes no signal table',
      );
    }
  });

  it('publishes no diagnostic severity it never raises', async () => {
    /*
      `severity: 'warning' | 'info'` was the published type, and nothing in this codebase has
      ever built an `'info'`. A union in a public interface is a promise about what a caller
      may receive: api.md printed it, cli-reference told a `--json` reader to expect
      `"warning"` or `"info"`, and both were asking for a branch that cannot run. The
      terminal made the third version of it — `formatDiagnostics` labelled anything not
      `'warning'` as `note:`, so the value the type allowed would have arrived under a name
      neither page mentions.

      Held from the source in both directions: the union may only name severities the code
      constructs, and every severity the code constructs has to be in the union.
    */
    const errors = (await read('src/edf/errors.ts'))
      .replace(/\/\*[\s\S]*?\*\//gu, '')
      .replace(/\/\/[^\n]*/gu, '');
    const field = /interface Diagnostic \{[\s\S]*?severity: ([^;]+);/u.exec(errors);
    assert.ok(field, 'Diagnostic no longer declares a severity');
    const declared = [...field[1].matchAll(/'([a-z]+)'/gu)].map((m) => m[1]);
    assert.ok(declared.length > 0, 'the severity union is gone from Diagnostic');

    const built = new Set();
    for (const file of ['src/edf/header.ts', 'src/convert/plan.ts', 'src/convert/run.ts',
      'src/convert/timing.ts', 'src/cli.ts']) {
      for (const [, value] of (await read(file)).matchAll(/severity: '([a-z]+)'/gu)) built.add(value);
    }
    assert.ok(built.size > 0, 'no diagnostic is constructed anywhere');
    assert.deepEqual([...declared].sort(), [...built].sort(), 'the union and the code disagree');

    // And the page that prints the interface prints the same thing.
    const api = await read('website/content/api.md');
    const block = /interface Diagnostic \{([\s\S]*?)\}/u.exec(api);
    assert.ok(block, 'api.md no longer shows the Diagnostic interface');
    const shown = [...block[1].matchAll(/'([a-z]+)'/gu)].map((m) => m[1]);
    assert.deepEqual(shown.sort(), [...declared].sort(), `api.md shows ${shown}`);

    /*
      And the other page the narrowing was made for.

      `errors.ts` says the union was cut to one value because "the two pages that print this
      interface told them to expect a second value and handle it". api.md was updated; the
      other one was not. warnings-and-errors opened by telling a reader the field "can be
      `warning` or `info`" and that an `info` "would print with a `note:` prefix" — a value the
      type forbids, under a prefix no code produces. `formatDiagnostics` interpolates the field
      directly, so an `info`, if one could exist, would print `info: `; the label that mapped
      it to `note:` went when that interpolation replaced it.

      Held to the union rather than to the words: the page has to say the field is what the
      type says it is, and may not name a prefix the tool cannot print. It is free to explain
      what the value used to be, which is why this reads the claim rather than every mention.
    */
    const prose = await read('website/content/warnings-and-errors.md');
    const paragraph = /^The severity field[^\n]*$/mu.exec(prose);
    assert.ok(paragraph, 'warnings-and-errors no longer describes the severity field');
    assert.equal(declared.length, 1, `the union now has ${declared.length} members`);
    assert.match(
      paragraph[0],
      new RegExp(`is \`${declared[0]}\`, and only \`${declared[0]}\``, 'u'),
      'warnings-and-errors does not say the severity field is the one value the type allows',
    );
    assert.ok(
      !/\bnote:/u.test(prose),
      'warnings-and-errors names a `note:` prefix, which nothing in the tool prints',
    );
  });

  it('shows the message every section it writes about is written about', async () => {
    /*
      The page's shape is cause, what the tool does, the message it printed, what to do. The
      message is the part a reader arrives with — they saw a line of stderr and came here to
      look it up — and two of the forty-five sections never showed one.

      `DEGENERATE_PHYSICAL_RANGE` described a flat calibration in prose across four
      paragraphs, including a sentence contrasting it with the section above, which does quote
      its warning; `NO_SIGNAL_CHANNELS` described the files a conversion writes without ever
      printing the sentence that sends someone to it. Searching the page for the words in
      front of you found nothing in either case, on the page whose whole job is that search.
    */
    const page = 'website/content/warnings-and-errors.md';
    const text = await read(page);
    const codes = new Set(await unionMembers('src/edf/errors.ts', 'DiagnosticCode'));

    const missing = [];
    let checked = 0;
    for (const [, title, body] of text.matchAll(/\n### ([^\n]+)\n([\s\S]*?)(?=\n### |$)/gu)) {
      if (!codes.has(title.trim())) continue;
      checked++;
      const quoted = [...body.matchAll(/```(?:\w+)?\n([\s\S]*?)```/gu)].map((m) => m[1]);
      if (!quoted.some((block) => /^(?:warning|error|note): \S/mu.test(block))) {
        missing.push(title.trim());
      }
    }
    assert.ok(checked > 15, `expected a section per code, found ${checked}`);
    assert.deepEqual(missing, [], `sections that never show their message: ${missing.join(', ')}`);
  });

  it('states the list cap the shared cutter actually uses', async () => {
    /*
      0.7.73 replaced the timekeeping warning's hand-rolled cut — five items and a bare `…` —
      with `listed`, which shows eight and counts what it leaves. Two pages went on describing
      the old one, on two different pages, for four releases:

          Up to five record indices are listed by number, with the rest elided.
          Up to five record indices are listed, with an ellipsis when there are more.

      Both numbers and both tails were wrong, and neither page was reading anything. The cap
      lives in one constant, so both sentences are now checked against it — a limit changed in
      `list.ts` fails here rather than leaving the pages describing a cut that no longer
      happens.
    */
    const words = { three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, twelve: 12 };
    const source = await read('src/format/list.ts');
    const declared = /const DEFAULT_LIMIT = (\d+);/u.exec(source);
    assert.ok(declared, 'list.ts no longer declares a default limit');
    const limit = Number(declared[1]);

    for (const page of [
      'website/content/warnings-and-errors.md',
      'website/content/edf-plus-annotations.md',
    ]) {
      const text = await read(page);
      const stated = /Up to (\w+) record indices are listed/u.exec(text);
      assert.ok(stated, `${page} no longer states the cap, or reworded it`);
      assert.equal(words[stated[1]], limit, `${page} says ${stated[1]}, the cutter uses ${limit}`);
      // And that the tail is counted, which is the half a bare `…` got wrong. Shown in the
      // same paragraph, so the sentence carries the form rather than describing it.
      const paragraph = text.slice(text.indexOf(stated[0]), text.indexOf(stated[0]) + 300);
      assert.match(paragraph, /and 2 more/u, `${page} does not show the counted tail`);
    }

    /*
      And the one call site that passes its own limit.

      `suggest` cuts at three, and cli-reference said "up to three of them" — which stopped
      being true in 0.7.76, when the cut moved to `listed`: four suggestions are all named,
      because "and 1 more" is eleven characters standing in for one item. So the page
      understated the list by one and said nothing about the count that replaced the tail.
    */
    const channels = await read('src/convert/channels.ts');
    const cut = /listed\(offered, (\d+)\)/u.exec(channels);
    assert.ok(cut, 'suggest no longer cuts its list with an explicit limit');
    const reference = await read('website/content/cli-reference.md');
    const named = /(\w+) are named and the rest counted/u.exec(reference);
    assert.ok(named, 'cli-reference no longer states how many suggestions are named');
    assert.equal(
      words[named[1].toLowerCase()],
      Number(cut[1]),
      `cli-reference says ${named[1]}, suggest cuts at ${cut[1]}`,
    );
  });

  it('states the time-column precision the formatter actually reaches', async () => {
    /*
      `MAX_TIME_DECIMALS` was nine until 0.4.55 and is fifteen now, which is what decides when
      `TIME_RESOLUTION` fires at all. The warnings page was corrected then and carries a note
      about it. The comment the page was written from, above the code that raises the warning,
      was not: it still said "at most nine decimal places, which separates everything up to a
      gigahertz", and illustrated it with a recording of 1 ns records — a rate that at fifteen
      places is written exactly and raises nothing.

      So the sentence four lines above the diagnostic contradicted the hint inside it, which
      has said "the fifteen places a double can hold exactly" the whole time. Both are read
      back against the constant now, so raising or lowering it fails here.
    */
    const words = { nine: 9, ten: 10, twelve: 12, fifteen: 15, sixteen: 16, twenty: 20 };
    const number = await read('src/format/number.ts');
    const declared = /const MAX_TIME_DECIMALS = (\d+);/u.exec(number);
    assert.ok(declared, 'number.ts no longer declares MAX_TIME_DECIMALS');
    const places = Number(declared[1]);

    for (const where of ['src/convert/plan.ts', 'website/content/warnings-and-errors.md']) {
      const text = await read(where);
      const stated = /Sample times are written to at most (\w+) decimal places/u.exec(text);
      assert.ok(stated, `${where} no longer states the time-column precision`);
      assert.equal(
        words[stated[1]],
        places,
        `${where} says ${stated[1]} places, the formatter reaches ${places}`,
      );
    }
  });

  it('never states a number of seconds without formatting it', async () => {
    /*
      `${n}s` is the implicit Number-to-String conversion, which switches to exponent notation
      below 1e-6 and above 1e21 — and every message that names a length of time is read by
      someone who may have to type it back or subtract it. `--start` refuses an exponent with
      "uses an unknown unit \"e\"", so a sentence built this way hands back a value its own
      parser will not take.

      Five separate messages have been fixed for exactly this: the window refusal's bound, its
      recording length, the time column, `annotations.csv`'s onsets, and `--info`'s record
      duration. Each was found by someone reading the output rather than by anything here, and
      each fix left the other call sites alone because nothing enumerated them.

      The rule is mechanical: outside `src/format/`, where the formatters themselves live, an
      interpolation ending in `s` has to go through one — `plain`, `fixed`, `toFixed`,
      `formatDuration`. A bare identifier is the shape every one of those defects had.
    */
    /*
      The list is `src` minus `src/format`, walked, rather than ten paths written out here.

      Ten was every file that had one of these when the check was written, which is not the
      same rule as the comment above it: `src/convert/options.ts`, `src/edf/scale.ts`,
      `src/edf/errors.ts` and `src/index.ts` are outside `src/format/` and were outside the
      scan, so a `${seconds}s` added to any of them would have passed. 0.7.170 rewrote a
      message in `options.ts` and would not have been looked at.

      That is the failure this very test exists for, one level up — "each fix left the other
      call sites alone because nothing enumerated them" — with the enumeration itself as the
      thing nobody was keeping.
    */
    const files = [];
    const collect = async (dir) => {
      for (const entry of await readdir(path.join(ROOT, dir), { withFileTypes: true })) {
        const relative = `${dir}/${entry.name}`;
        if (entry.isDirectory()) {
          if (relative !== 'src/format') await collect(relative);
        } else if (entry.name.endsWith('.ts')) files.push(relative);
      }
    };
    await collect('src');
    assert.ok(files.length >= 12, `walked ${files.length} source files outside src/format`);

    let checked = 0;
    for (const where of files) {
      const text = await read(where);
      for (const [whole, expression] of text.matchAll(/\$\{([^{}]*)\}s\b/gu)) {
        checked++;
        assert.match(
          expression,
          /\w\(/u,
          `${where} writes ${whole} — a raw number of seconds, which is exponent notation past 1e21`,
        );
      }
    }
    assert.ok(checked >= 8, `only ${checked} seconds interpolations found; the scan has drifted`);
  });

  it('attaches every doc comment to the declaration it describes', async () => {
    /*
      A JSDoc block binds to the declaration that follows it, so two of them in a row means
      the first one describes nothing: it is dropped from the emitted `.d.ts`, an editor shows
      the second for both, and a reader meets a paragraph about one function immediately above
      another.

      Fixed twice by hand — 0.7.205 in the header parser, 0.7.223 on `EdfFile.readOrigin`,
      where the published declaration told a consumer it read every annotation in the file —
      and never swept for. There were two more of the same kind: `usageMessage`'s rationale
      sitting on `survivesBare`, and `decimalsForSignal`'s on `decimalsNeeded`. Both describe
      a function declared further down, and in both cases the described function had no
      comment left.

      Only doc blocks, the ones opening with two stars. This codebase deliberately stacks
      several plain rationale blocks above one declaration, which attach to nothing by design
      and are the reason the accidental ones are easy to miss. A file-level block at the top of
      a file is exempt for its own reason: it documents the module, and the declaration doc
      under it is correct.
    */
    const files = [];
    const walk = async (dir) => {
      for (const entry of await readdir(path.join(ROOT, dir), { withFileTypes: true })) {
        const relative = `${dir}/${entry.name}`;
        if (entry.isDirectory()) await walk(relative);
        else if (entry.name.endsWith('.ts')) files.push(relative);
      }
    };
    await walk('src');
    assert.ok(files.length >= 19, `walked ${files.length} source files`);

    const stacked = [];
    for (const where of files) {
      const lines = (await read(where)).split('\n');
      for (let i = 0; i < lines.length; i++) {
        if (!lines[i].trim().startsWith('/**')) continue;
        let close = i;
        while (close < lines.length && !lines[close].trim().endsWith('*/')) close++;
        let next = close + 1;
        while (next < lines.length && lines[next].trim() === '') next++;
        // The module's own block is the one at the top of the file.
        if (i > 0 && next < lines.length && lines[next].trim().startsWith('/**')) {
          stacked.push(`${where}:${i + 1}`);
        }
        i = close;
      }
    }
    assert.deepEqual(stacked, [], `doc comments attached to nothing: ${stacked.join(', ')}`);
  });

  it('counts things through the pluraliser rather than beside it', async () => {
    /*
      `counted(n, noun)` exists because `${n} records` is right until the file has one of
      them, and a one-record recording, a one-byte tail and a batch of one are all ordinary.
      Nine call sites used it and seven wrote the suffix out by hand next to the count:
      `${warnings} warning${warnings === 1 ? '' : 's'}` twice in the CLI, the interrupted
      batch's conversions, the unreadable paths, both annotation-duration warnings, and the
      control characters in a header field.

      Three of those had already been fixed one at a time — 0.7.212 for a header declaring
      "1 data records", 0.7.244 for the two counts on `--info`'s Channels line, 0.7.250 for
      the lost timekeeping records. Fixing them one at a time is what left the other seven,
      so this asks the question of the whole tree at once.

      A count followed by a noun and an inline `? '' : 's'`, which is the shape `counted`
      replaces exactly. The `${n === 1 ? 'row' : 'rows'}` spelling was left alone here until
      0.8.5, because the three of those interpolated a thousands-separated `toLocaleString`
      count that `counted` did not produce — which was itself the defect: two counts of one
      recording, ten lines apart on `--info`, grouped one way and the other. Now that
      `counted` groups, all three are `counted` calls and there are none left to exempt.

      The second half asks the rule directly. `toLocaleString` appears once in the tree, in
      the helper, so there is one place that decides how a number is written for a person and
      no way for a fourth call site to quietly decide differently.
    */
    const files = [];
    const walk = async (dir) => {
      for (const entry of await readdir(path.join(ROOT, dir), { withFileTypes: true })) {
        const relative = `${dir}/${entry.name}`;
        if (entry.isDirectory()) await walk(relative);
        else if (entry.name.endsWith('.ts')) files.push(relative);
      }
    };
    await walk('src');
    assert.ok(files.length >= 19, `walked ${files.length} source files`);

    const byHand = [];
    for (const where of files) {
      const lines = (await read(where)).split('\n');
      for (const [index, line] of lines.entries()) {
        if (line.trim().startsWith('//') || line.trim().startsWith('*')) continue;
        if (/\$\{[^{}]*\}[A-Za-z ]*[A-Za-z]\$\{[^{}]*\?\s*''\s*:\s*'s'\}/u.test(line)) {
          byHand.push(`${where}:${index + 1}`);
        }
      }
    }
    assert.deepEqual(byHand, [], `a count pluralised beside counted(): ${byHand.join(', ')}`);

    const grouping = files.filter((where) => where !== 'src/format/list.ts');
    const ownGrouping = [];
    for (const where of grouping) {
      if ((await read(where)).includes('toLocaleString')) ownGrouping.push(where);
    }
    assert.deepEqual(
      ownGrouping,
      [],
      `a number grouped outside the helper: ${ownGrouping.join(', ')}`,
    );

    /*
      And the phrase that puts one count against another, which is where the grouping matters
      most and where it has now been wrong twice: `${n} of ${counted(total, ...)}`. 0.8.5
      grouped one of the two raisings of it and left the other, so a three-thousand-record
      file read "2999 of its 3,000 data records" — the two numbers the sentence exists to
      compare, three words apart, written two different ways.

      Whitespace collapsed first, since these messages are built across several lines.
    */
    const paired = [];
    const isGrouped = (expression) =>
      expression.startsWith('grouped(') || expression.startsWith('counted(');
    for (const where of files) {
      const text = (await read(where)).replace(/\s+/gu, ' ');
      for (const match of text.matchAll(
        /\$\{([^{}]*)\} of (?:its |the )?(?:`? ?\+? ?`? ?)\$\{([^{}]*)\}/gu,
      )) {
        const left = (match[1] ?? '').trim();
        const right = (match[2] ?? '').trim();
        /*
          One side grouped and the other written out bare is the mismatch. Neither grouped is
          a pair of small fixed numbers and is left alone, and so is a side that goes through
          some other formatter — "3 records of 1s" sets a count against a number of seconds,
          which `plain` writes and which is not a count at all.
        */
        const bare = (expression) => !expression.includes('(');
        if (isGrouped(left) !== isGrouped(right) && (bare(left) || bare(right))) {
          paired.push(`${where}: ${match[0]}`);
        }
      }
    }
    assert.deepEqual(
      paired,
      [],
      `a bare count set against a grouped one: ${paired.join(', ')}`,
    );

    /*
      And a count with its plural written out beside it, which neither check above can see.

      `counted` is found by looking for the ternary that chooses the plural, and these have no
      ternary: the sentence only fires when there is more than one, so the `s` is hard-coded.
      Six of them — `2 signals share the label`, `"ECG" matches 2 channels`, `Channels use 3
      different sampling rates` twice, the `--stdout` refusal's table count, and a header
      declaring `0 signals` — so none went through the pluraliser and none was grouped, on
      figures a 9,999-channel header can push into four digits.

      The shape that finds them is the expression rather than the words around it: a count is
      a `.length`, a `.size` or something named `…Count`. The one exception is the batch's
      `[3/40]` marker, where the denominator is a position in a counter rather than prose.
    */
    const ungrouped = [];
    for (const where of files) {
      const text = await read(where);
      for (const line of text.split('\n')) {
        const code = line.trim();
        if (code.startsWith('*') || code.startsWith('//')) continue;
        for (const match of line.matchAll(/\$\{([^{}]*)\}/gu)) {
          const expression = (match[1] ?? '').trim();
          if (!/(\.length|\.size|Count)$/u.test(expression)) continue;
          if (/^(counted|grouped|listed)\(/u.test(expression)) continue;
          // `[${index + 1}/${inputs.length}]` — a counter, not a sentence. Read from the
          // line rather than from the match, since the `/` belongs to the interpolation
          // before this one and has already been consumed.
          const before = line[match.index - 1];
          const after = line[match.index + match[0].length];
          if (before === '/' && after === ']') continue;
          ungrouped.push(`${where}: \${${expression}}`);
        }
      }
    }
    assert.deepEqual(
      ungrouped,
      [],
      `a count printed without the pluraliser: ${ungrouped.join(', ')}`,
    );
  });

  it('shows only format strings describeFormat can return', async () => {
    /*
      `describeFormat` is a public export, so its doc comment is what a TypeScript consumer's
      editor shows and what `dist/edf/header.d.ts` ships — and the value it describes is
      `recording.format` in every metadata.json this tool writes, and the `Format` line of
      `--info`.

      It listed `"EDF+ (EDF+D)"` and `"BDF+ (EDF+C)"`. The parenthetical is the word, not the
      marker, so neither is a string the function can return, and a consumer branching on the
      tooltip's spelling never matches. Every documentation page had it right.

      Checked both ways round: every string the function produces is named, and every string
      the comment names is producible.
    */
    const { describeFormat } = await import(path.join(ROOT, 'dist/edf/header.js'));
    const produced = new Set();
    for (const isBdf of [false, true]) {
      for (const continuity of [null, 'EDF+C', 'EDF+D']) {
        produced.add(describeFormat({ isBdf, isEdfPlus: continuity !== null, continuity }));
      }
    }

    const source = await read('src/edf/header.ts');
    const doc = /\/\*\*[\s\S]*?\*\/\s*export function describeFormat/u.exec(source);
    assert.ok(doc, 'describeFormat no longer carries a doc comment');
    const quoted = new Set(
      [...doc[0].matchAll(/`"([^"]+)"`/gu)].map((m) => m[1]),
    );
    assert.ok(quoted.size > 0, 'the comment names no format strings');

    assert.deepEqual(
      [...produced].filter((name) => !quoted.has(name)).sort(),
      [],
      'the comment does not name every format describeFormat returns',
    );
    assert.deepEqual(
      [...quoted].filter((name) => !produced.has(name)).sort(),
      [],
      'the comment names a format describeFormat cannot return',
    );

    // And the two members a BDF+ reader finds its annotation channel through, whose tooltips gave
    // only EDF+'s spelling of it while the parser takes both.
    const { EdfFile } = await import(path.join(ROOT, 'dist/index.js'));
    const bdf = await EdfFile.open(path.join(ROOT, 'test/fixtures/generated/biosemi-plus.bdf'));
    try {
      assert.deepEqual(bdf.annotationSignals.map((signal) => signal.label), ['BDF Annotations']);
    } finally {
      await bdf.close();
    }
    const docOf = (text, member) => new RegExp(`/\\*\\*(?:(?!\\*/)[\\s\\S])*\\*/\\s*${member}`, 'u').exec(text)?.[0] ?? '';
    assert.match(docOf(source, 'isAnnotations:'), /BDF Annotations/u, 'isAnnotations is documented for EDF+ alone');
    assert.match(docOf(await read('src/edf/reader.ts'), 'get dataSignals'), /BDF/u, 'dataSignals is documented for EDF+ alone');
  });

  it('asks the registry before it claims to have written to it', async () => {
    /*
      The publish step retries, because two failures so far were the registry's and Sigstore's
      rather than the tarball's. Before retrying it asks whether the version is there, so a
      write that landed and then failed to sign is not attempted twice — and if it finds one,
      it says:

          edf2csv@X is on the registry ...; the write landed and the failure came after it.

      True of the case it was written for, and invented for the other way to reach it. A
      version published by an earlier run fails with `E403 - You cannot publish over the
      previously published versions`, the check finds it, and the job announced a write that
      never happened. Reachable by the ordinary route: this project publishes a batch by
      dispatch tag by tag, and the Release cut for that batch fires the workflow again on a
      version already up.

      The fix is an ordering — ask once before the first attempt — so an ordering is what is
      checked. A `run:` block cannot be executed from here; what can be read is that the
      question is asked before anything is published.
    */
    const yaml = await read('.github/workflows/publish.yml');
    const step = yaml.slice(yaml.indexOf('- name: Publish'));
    const asks = step.indexOf('npm view');
    const publishes = step.indexOf('npm publish');
    assert.ok(asks !== -1, 'the publish step no longer asks the registry anything');
    assert.ok(publishes !== -1, 'the publish step no longer publishes');
    assert.ok(
      asks < publishes,
      'the registry is asked only after the first publish attempt, so a version that was ' +
        'already there is reported as a write this run made',
    );

    /*
      And says nothing about a retry it will not make. The loop runs three attempts and the
      third has nothing after it, but every failing attempt printed "retrying in <n>s" and then
      slept for it — so a run that ended in failure spent its last minute waiting and its last
      log line before the verdict promised something that never happened.
    */
    const loop = /for attempt in ([\d ]+); do\n([\s\S]*?)\n\s*done/u.exec(step);
    assert.ok(loop, 'the publish retry loop is gone');
    const attempts = loop[1].trim().split(/\s+/u);
    assert.ok(attempts.length > 1, `read ${attempts.length} attempts out of the loop`);
    const last = attempts.at(-1);
    assert.ok(
      new RegExp(`-eq ${last} \\][^\\n]*break`, 'u').test(loop[2]),
      `the last attempt (${last}) still announces a retry and sleeps for it:\n${loop[2]}`,
    );
  });

  it('names every conversion error code in the API reference', async () => {
    const codes = await unionMembers('src/convert/run.ts', 'ConversionErrorCode');
    const api = await read('website/content/api.md');
    const missing = codes.filter((code) => !api.includes(code));
    assert.deepEqual(missing, [], `api.md does not mention: ${missing.join(', ')}`);
  });

  it('documents every flag the CLI accepts, on both pages', async () => {
    const { stdout: help } = await run(process.execPath, [CLI, '--help']);
    const flags = [...help.matchAll(/^\s+(?:-\w, )?(--[a-z-]+)/gmu)].map((m) => m[1]);
    assert.ok(flags.length > 10, `expected the flags in --help, got ${flags}`);

    for (const page of ['README.md', 'website/content/cli-reference.md']) {
      const text = await read(page);
      const missing = flags.filter((flag) => !text.includes(flag));
      assert.deepEqual(missing, [], `${page} is missing: ${missing.join(', ')}`);
    }
  });

  it('puts no figure on the landing page the documentation does not support', async () => {
    /*
      The landing page ends with four numbers in large type — 16,943 verified values, 1.4
      seconds, a 48 MB heap cap, zero dependencies — and every one of them is a claim about
      what was measured. They are written in Landing.jsx; what justifies them is written on
      the correctness page, and nothing connected the two, so the marketing figure could
      drift from the measured one in either direction without anything noticing.

      That has already happened twice on this site to numbers that did have a source: a row
      count in 0.4.67 and a byte count in 0.5.150. These are the figures with no source at
      all, which makes them the ones most able to go stale quietly.

      The zero is checked against the package rather than the prose, since "no runtime
      dependencies" is a fact about package.json and nowhere else.
    */
    const jsx = await read('website/src/components/Landing.jsx');
    const block = /const FACTS = \[([\s\S]*?)\];/u.exec(jsx);
    assert.ok(block, 'the landing page no longer has a FACTS block');

    const facts = [...block[1].matchAll(/value: '([^']+)', label: '([^']+)'/gu)];
    assert.equal(facts.length, 4, `expected four figures, found ${facts.length}`);

    const page = await read('website/content/correctness.md');
    for (const [, value, label] of facts) {
      if (/dependenc/u.test(label)) {
        const manifest = JSON.parse(await read('package.json'));
        assert.equal(
          Object.keys(manifest.dependencies ?? {}).length,
          Number(value),
          `the landing page claims ${value} runtime dependencies`,
        );
        continue;
      }
      /*
        The digits with their unit, not the digits alone.

        This searched correctness.md for the bare numerals, which a 470-line document full of
        version numbers, row counts and byte counts contains by accident: `48 MB` cut to `4
        MB` passed, `8 MB` passed, and `1.4s` moved to `1.5s` passed. The one guard against
        the drift its own comment describes — "a row count in 0.4.67 and a byte count in
        0.5.150" — was being satisfied by coincidence.

        So the unit comes too. "1.4s" on the page is "1.4 seconds" in the prose and "48 MB" is
        "48 MB", which is enough to make the match about the claim rather than about the
        digits appearing somewhere.
      */
      const [, digits, unit] = /^([\d.,]+)\s*([A-Za-z]*)$/u.exec(value) ?? [];
      assert.ok(digits, `the landing page shows "${value}", which is not a figure and a unit`);
      const spelled = { s: 's(?:econds?)?', MB: 'MB', KB: 'KB', GB: 'GB' }[unit] ?? unit;
      const wanted = new RegExp(
        `\\b${digits.replace(/[.]/gu, '\\.')}${unit === '' ? '\\b' : `\\s*${spelled}\\b`}`,
        'gu',
      );
      /*
        Near a word from its own label, which is what makes it this figure rather than that
        one. The unit alone is not enough: correctness.md says "a 4 GB file and a 4 MB file
        use the same working set", so `48 MB` cut to `4 MB` matched, and the page holds a
        `1.5` somewhere too.
      */
      const words = [...new Set(label.match(/[A-Za-z]{4,}|\d[\d,.]{2,}/gu) ?? [])];
      assert.ok(words.length > 0, `"${label}" has no word to look for`);
      const supported = [...page.matchAll(wanted)].some((m) => {
        const around = page.slice(Math.max(0, m.index - 60), m.index + 60);
        return words.some((word) => around.includes(word));
      });
      assert.ok(
        supported,
        `the landing page shows "${value}" (${label}) and correctness.md never states it ` +
          `anywhere near ${words.join(', ')}`,
      );
    }

    /*
      And the figures in the argument beside them, which are arithmetic and were copied.

      The landing page's sampling-rate comparison states two counts — 3 samples at 1 Hz over
      3 seconds, 768 values with 765 of them interpolated — as a constant, `FABRICATED = 765`,
      and again as text in the markup. sampling-rates.md states the same trio in prose, and
      `website/README.md` repeats the 765. Four copies of one subtraction, and nothing derived
      any of them: change the example to four seconds on the page and the component goes on
      drawing 765 dots beside the new numbers.

      Derived here from the page's own rates and duration, which is the one place they are
      stated with what they mean.
    */
    const rates = await read('website/content/sampling-rates.md');
    const setup = /Take (\w+) seconds of recording with EEG at ([\d,]+) Hz and temperature at ([\d,]+) Hz/u
      .exec(rates);
    assert.ok(setup, 'sampling-rates.md no longer sets up the comparison it is built on');
    const seconds = { one: 1, two: 2, three: 3, four: 4, five: 5 }[setup[1]];
    assert.ok(seconds, `the comparison runs for "${setup[1]}" seconds, which is not a number here`);
    const fast = seconds * Number(setup[2].replaceAll(',', ''));
    const real = seconds * Number(setup[3].replaceAll(',', ''));
    const made = fast - real;

    const comparison = await read('website/src/components/RateComparison.jsx');
    for (const [what, value, source] of [
      ['REAL', real, comparison],
      ['FABRICATED', made, comparison],
    ]) {
      assert.match(
        source,
        new RegExp(`const ${what} = ${value};`, 'u'),
        `the comparison's ${what} is not ${value}, which is what the page it illustrates says`,
      );
    }
    /*
      Five places, not four. 0.9.87 derived these and held the component, website/README.md
      and the page — and `llms.txt`, which the prerenderer writes for the crawlers that read
      this project instead of the site, states the same pair in the same sentence: "A 1 Hz
      channel in a 3 second recording produces 3 rows, not 768 interpolated values."

      That document is the one an agent quotes back at somebody, and it was the copy nobody
      matched. The third time this sequence has run: derive the figure, hold the places you
      read, then find the place you did not.
    */
    const llms = /function llmsTxt\([\s\S]*?\n\}/u.exec(await read('website/scripts/prerender.mjs'));
    assert.ok(llms, 'the prerenderer no longer writes an llms.txt');
    assert.ok(
      new RegExp(
        `A ${setup[3]} Hz channel in a ${seconds} second recording produces ${real} rows, ` +
          `not ${fast} interpolated values`,
        'u',
      ).test(llms[0]),
      `llms.txt states the comparison as something other than ${real} rows against ${fast}`,
    );

    for (const [where, text] of [
      ['the comparison component', comparison],
      ['website/README.md', await read('website/README.md')],
      ['sampling-rates.md', rates],
      // Not llms.txt: it states the two counts and leaves their difference implied, which its
      // own sentence above is held to. The 765 is the three places that name it.
    ]) {
      assert.ok(
        new RegExp(`\\b${made}\\b`, 'u').test(text),
        `${where} no longer states ${made}, the count of values nobody measured`,
      );
    }
    assert.match(
      comparison,
      new RegExp(`<b>${fast}</b> values · ${made} of them interpolated`, 'u'),
      `the comparison's own caption disagrees with ${fast} and ${made}`,
    );
  });

  it('writes the site in plain prose, without the habits of generated text', async () => {
    /*
      Until 0.10.98 the site read as machine-written: 570 em dashes in its prose, "rather than"
      305 times, aphorisms, and notes about each page's own edit history. The pages were
      rewritten then. The em dash is the habit an edit brings back first and the easiest one to
      check, so it is checked wherever a reader meets the prose. Code is exempt, because quoted
      output is the tool's own text.
    */
    const prose = (text) => text.replace(/^\s*```[\s\S]*?^\s*```/gmu, '').replace(/`[^`\n]*`/gu, '');
    const texts = [];
    for (const name of (await readdir(path.join(ROOT, 'website/content'))).filter((n) => n.endsWith('.md'))) {
      texts.push([`website/content/${name}`, prose(await read(`website/content/${name}`))]);
    }
    // The two front pages are short enough to hold to more: no "rather than" either.
    const front = [
      ['README.md', prose(await read('README.md'))],
      // The landing page's copy and markup, without the comments addressed to whoever edits it.
      ['Landing.jsx', (await read('website/src/components/Landing.jsx'))
        .replace(/\/\*[\s\S]*?\*\//gu, '').replace(/^\s*\/\/.*$/gmu, '')],
    ];
    for (const [where, text] of [...texts, ...front]) {
      assert.doesNotMatch(text, /—/u, `${where} has an em dash in its prose`);
      const word = /\b(?:delve|seamless|leverag|robust|crucial|pivotal|tapestry|testament|showcas|in summary|worth noting)/iu.exec(text);
      assert.ok(!word, `${where} says "${word?.[0]}"`);
    }
    for (const [where, text] of front) {
      assert.doesNotMatch(text, /rather than/u, `${where} says "rather than"`);
    }
  });

  it('gives headers to files the site actually has, and redirects somewhere real', async () => {
    /*
      `vercel.json` is the other half of what gets served, and nothing read it. It names eight
      files and two directories to attach caching, content types and `X-Robots-Tag` to, and it
      redirects `/docs` permanently to one page by slug. Every one of those is a name that has
      to keep matching something the build produces: rename `og.png` and its headers apply to
      nothing, rename `getting-started.md` and `/docs` is a permanent redirect to a 404.

      The static files come from `website/public` and the pages from `website/content`, so this
      needs no build — which is what lets it run in `npm test` beside the checks on the pages
      themselves rather than only where the site is deployed.
    */
    const config = JSON.parse(await read('vercel.json'));
    const statics = new Set(await readdir(path.join(ROOT, 'website/public')));
    const pages = new Set(
      (await readdir(path.join(ROOT, 'website/content')))
        .filter((name) => name.endsWith('.md'))
        .map((name) => name.replace(/\.md$/u, '')),
    );

    // The literal file names inside the header sources, unescaped.
    const named = new Set();
    for (const rule of config.headers) {
      for (const [, name] of rule.source.matchAll(/([A-Za-z0-9-]+\\?\.(?:png|svg|xml|txt))/gu)) {
        named.add(name.replace('\\', ''));
      }
    }
    assert.ok(named.size >= 6, `expected vercel.json to name static files, found ${named.size}`);

    // sitemap.xml, robots.txt, llms.txt and llms-full.txt are written by the prerender rather
    // than copied from public/, so they are checked against the script that writes them.
    const prerender = await read('website/scripts/prerender.mjs');
    const missing = [...named].filter(
      (name) => !statics.has(name) && !prerender.includes(`'${name}'`),
    );
    assert.deepEqual(missing, [], `vercel.json gives headers to files nothing produces: ${missing.join(', ')}`);

    /*
      And each path's cache lifetime decided by one rule. Vercel applies every rule whose source
      matches, the later winning for the same header, so a specific rule above a catch-all is
      overruled by it unless the catch-all steps aside. The Markdown mirrors were given an hour
      and served `max-age=0` for exactly that reason: the catch-all excluded the llms files and
      the sitemap, and not them.

      Sources are path-to-regexp, which as these use it means: `:name(...)` is a group, and a dot
      outside a group is a literal dot.
    */
    const toRegex = (source) => {
      let out = '';
      let depth = 0;
      for (let i = 0; i < source.length; i++) {
        const ch = source[i];
        if (ch === ':' && depth === 0) {
          while (/\w/u.test(source[i + 1])) i++;
          continue;
        }
        if (ch === '\\') {
          out += ch + source[++i];
          continue;
        }
        if (ch === '(') depth++;
        if (ch === ')') depth--;
        out += ch === '.' && depth === 0 ? '\\.' : ch;
      }
      return new RegExp(`^${out}$`, 'u');
    };
    const caching = config.headers.filter((rule) => rule.headers.some(({ key }) => key === 'Cache-Control'))
      .map((rule) => ({ source: rule.source, matches: toRegex(rule.source) }));
    for (const served of ['/', '/docs/faq', '/docs/faq.md', '/404.html', '/llms.txt', '/llms-full.txt',
      '/sitemap.xml', '/robots.txt', '/assets/index-0.js', '/fonts/SpaceGrotesk.woff2', '/og.png']) {
      const deciding = caching.filter(({ matches }) => matches.test(served)).map(({ source }) => source);
      assert.equal(deciding.length, 1, `${served} takes its Cache-Control from ${deciding.length} rules: ${deciding.join(' and ')}`);
    }

    /*
      And the other direction: files the prerenderer writes that its own docstring never says
      it writes.

      The check above asks whether something named has a producer. This asks whether every
      producer is named — and the script's opening comment, which is the one description of
      what a build leaves behind, said "It also emits sitemap.xml, robots.txt, and llms.txt"
      while emitting five: `llms-full.txt` and `404.html` as well.

      Neither omission is incidental. `llms-full.txt` is the entire documentation corpus in one
      file, the thing README argues a size about and the reason the two llms files exist at
      all; `404.html` is the not-found page, which carries its own list of every documentation
      page. A reader of this script — or of a review of it — would have had no reason to know
      either was produced here.

      `index.html` is exempt, and only it: the paragraphs above that sentence are entirely
      about the landing page and the per-page HTML, so naming it again in the list of extras
      would be the sentence restating its own subject.
    */
    const docstring = prerender.slice(0, prerender.indexOf('*/'));
    assert.ok(docstring.length > 200, 'the prerenderer no longer opens by saying what it does');
    const emitted = [...new Set(
      [...prerender.matchAll(/path\.join\(DIST, '([^']+)'\)/gu)].map(([, name]) => name),
    )].filter((name) => name.includes('.') && name !== 'index.html');
    assert.ok(emitted.length >= 4,
      `found ${emitted.length} top-level files written by the build, which is too few`);
    const unsaid = emitted.filter((name) => !docstring.includes(name)).sort();
    assert.deepEqual(unsaid, [],
      `the prerenderer writes these and its docstring does not say so: ${unsaid.join(', ')}`);

    /*
      And the fonts, which are two files named by hand in eight places.

      `public/fonts/` holds `SpaceGrotesk.woff2` and `JetBrainsMono.woff2`. The stylesheet
      names both in `@font-face` srcs; `index.html` preloads both; the prerenderer preloads
      both twice over, once in the documentation head and once in the 404's. Nothing resolved
      any of them.

      The failure is quiet in both directions. A `@font-face` src that 404s renders the whole
      site in a system fallback, which looks like a styling choice rather than a missing file;
      a preload that 404s wastes a request on every page and tells nobody. Neither throws,
      neither fails a build, and `vercel.json` caches `/fonts/` for a year as `immutable`, so
      a name that stops matching is a name that stops matching for a long time.

      Both directions: every `/fonts/...` reference has to name a file that is there, and every
      file that is there has to be referenced — a shipped font nothing asks for is weight in the
      deploy and a rename half-done.
    */
    const fonts = new Set(await readdir(path.join(ROOT, 'website/public/fonts')));
    assert.ok(fonts.size >= 2, `public/fonts holds ${fonts.size} files`);
    const asked = new Map();
    for (const where of ['website/index.html', 'website/src/styles.css',
      'website/scripts/prerender.mjs']) {
      for (const [, file] of (await read(where)).matchAll(/\/fonts\/([\w.-]+)/gu)) {
        asked.set(file, [...(asked.get(file) ?? []), where]);
      }
    }
    assert.ok([...asked.values()].flat().length >= 6,
      `the site names a font ${[...asked.values()].flat().length} times, which is too few`);
    const absent = [...asked].filter(([file]) => !fonts.has(file))
      .map(([file, where]) => `${[...new Set(where)].join(', ')} loads /fonts/${file}, which public/fonts has not`);
    assert.deepEqual(absent, [], absent.join('\n'));
    const unasked = [...fonts].filter((file) => !asked.has(file));
    assert.deepEqual(unasked, [],
      `public/fonts ships these and nothing loads them: ${unasked.join(', ')}`);

    // And every face the stylesheet declares is preloaded, which is the whole point of
    // shipping them: a face discovered only when the CSS parses is a face that arrives late.
    const faced = [...(await read('website/src/styles.css'))
      .matchAll(/@font-face\s*\{[^}]*\/fonts\/([\w.-]+)/gu)].map(([, file]) => file);
    assert.ok(faced.length >= 2, `the stylesheet declares ${faced.length} faces`);
    for (const file of faced) {
      assert.ok((asked.get(file) ?? []).includes('website/index.html'),
        `the stylesheet declares /fonts/${file} and index.html does not preload it`);
    }

    // And every size set relative to the reader's own default. The body alone said 17px, so a
    // reader who had raised their browser's font size got larger headings and the same body text.
    const fixed = [...(await read('website/src/styles.css')).matchAll(/font-size:\s*([\d.]+px)/gu)]
      .map(([, size]) => size);
    assert.deepEqual(fixed, [], `these sizes ignore the reader's default font size: ${fixed.join(', ')}`);

    for (const redirect of config.redirects ?? []) {
      const slug = /^\/docs\/([a-z0-9-]+)$/u.exec(redirect.destination);
      assert.ok(slug, `vercel.json redirects to ${redirect.destination}, which is not a docs page`);
      assert.ok(
        pages.has(slug[1]),
        `vercel.json redirects ${redirect.source} to "${slug[1]}", which is not a page`,
      );
    }

    /*
      And the two directories, which the paragraph above counts and did not look at.

      Both are given a year of `immutable`, which is the strongest promise this config makes
      and the one that is wrong the moment it applies to the wrong path: `/assets/` is vite's
      output directory, hashed per build, and `/fonts/` is copied verbatim out of `public/`.
      Rename either and the files it named fall through to the catch-all below it and are
      revalidated on every request, which nothing would ever report.
    */
    const vite = await read('website/vite.config.js');
    const assetsDir = /assetsDir:\s*'([^']+)'/u.exec(vite)?.[1] ?? 'assets';
    const directories = config.headers
      .map((rule) => /^\/([a-z0-9-]+)\/\(\.\*\)$/u.exec(rule.source)?.[1])
      .filter((dir) => dir !== undefined);
    assert.ok(directories.length >= 2,
      `expected vercel.json to cache directories, found ${directories.length}`);
    for (const dir of directories) {
      assert.ok(
        dir === assetsDir || statics.has(dir),
        `vercel.json caches /${dir}/ for a year and no build writes a ${dir}/`,
      );
    }

    /*
      And what it deploys with, which nothing read at all. The output directory is where vite
      is configured to write and the prerenderer to finish; the build command is a script that
      has to exist in `website/package.json`; `npm ci` is a lockfile away from refusing. None
      of the three runs in CI — the website job does its own `cd website && npm ci && npm run
      build` — so a rename lands as a failed deploy or, worse, a deploy of nothing.
    */
    /*
      And the third list of file references on this site, which is the one nothing resolves.

      `site.webmanifest` is linked from every page and names two icons with a declared type and
      size each. The build's own link check finds what it checks with a regular expression over
      rendered HTML, so a `src` inside a JSON document is invisible to it, and vercel.json's
      header rules name files rather than read them. Rename `apple-touch-icon.png` and the
      manifest points at a 404 that only an install prompt would ever reveal; re-export it at
      another size and the manifest goes on declaring the old one.

      Measured from the file rather than taken from the manifest: a PNG states its own
      dimensions in the eight bytes after `IHDR`, which is what makes `sizes` checkable at all.
      `og.png` is here for the same reason — its 1200x630 is declared twice more, in the
      prerenderer's `og:image:width` and in website/README.md's tree.
    */
    /*
      And the two facts underneath all of it, each written out by hand in four places.

      The theme a reader chooses is kept under one localStorage key, and that key is spelled
      six times: the script inlined in `index.html`, `Nav.jsx`'s `STORAGE_KEY`, and four
      strings in the prerenderer — the pre-paint script, and the toggle's own reader, writer and
      re-reader for a page the browser restores from its cache, which the documentation pages
      and the 404 get instead of React. Change it in one
      and a reader's chosen theme survives the landing page and is forgotten on every
      documentation page, with nothing thrown, nothing 404ing and no test that can see it:
      precisely the criterion `website/README.md` gives for what this build refuses to ship.

      The theme colour is the same shape. `--bg` in the stylesheet is what the page is actually
      painted, and `<meta name="theme-color">` tells the browser what to paint around it — six
      copies of it across `index.html`, the prerenderer's shared chrome, its 404 head, and the
      manifest's `theme_color` and `background_color`. A stale one is a browser chrome that
      does not match the page under it.

      Both are held to their one source: the key to the component that owns it, the colours to
      the stylesheet that paints them.
    */
    const index = await read('website/index.html');
    const styles = await read('website/src/styles.css');
    const nav = await read('website/src/components/Nav.jsx');
    const key = /const STORAGE_KEY = '([^']+)';/u.exec(nav);
    assert.ok(key, 'Nav.jsx no longer names the key the theme is kept under');
    for (const [where, text, wanted] of [
      ['website/index.html', index, 1],
      ['the prerenderer', prerender, 4],
    ]) {
      const spelt = [...text.matchAll(new RegExp(`'${key[1]}'`, 'gu'))].length;
      assert.equal(spelt, wanted,
        `${where} spells the theme key ${spelt} times, not ${wanted} — a copy was added or moved`);
    }

    // And every read and write of it inside a try: with site data blocked, storage throws rather
    // than returning null, and the one unguarded pair, in Nav.jsx, blanked the landing page.
    for (const [where, text] of [['website/index.html', index], ['the prerenderer', prerender],
      ['Nav.jsx', nav]]) {
      for (const call of text.matchAll(/localStorage\.(?:get|set)Item\(/gu)) {
        const before = text.slice(0, call.index);
        const opened = Math.max(-1, ...[...before.matchAll(/\btry\s*\{/gu)].map((m) => m.index));
        assert.ok(opened > before.lastIndexOf('}'), `${where} touches localStorage outside a try`);
      }
    }

    // And the toolbar with it: wherever a theme is applied the theme-color tags are pointed at it,
    // or a light page chosen on a dark phone sits under a near-black bar until the next load.
    for (const [where, text] of [['website/index.html', index], ['the prerenderer', prerender],
      ['Nav.jsx', nav]]) {
      const applied = [...text.matchAll(/setAttribute\(\s*'data-theme'/gu)].length;
      const coloured = [...text.matchAll(/meta\[name="theme-color"\]/gu)].length;
      assert.ok(applied > 0, `${where} no longer applies a theme`);
      assert.equal(coloured, applied, `${where} applies a theme ${applied} times and moves the toolbar ${coloured}`);
    }
    // And reads it again when the browser restores a page from its back-forward cache, as it was
    // left: Back from a page where the theme had just been changed showed the old one. And when
    // another tab changes it, which left an open page in the same state.
    for (const [where, text] of [['the prerenderer', prerender], ['Nav.jsx', nav]]) {
      assert.match(text, /addEventListener\('pageshow',/u,
        `${where} keeps the theme a restored page was left in, not the one chosen since`);
      assert.match(text, /addEventListener\('storage',/u,
        `${where} keeps the theme it opened with after another tab has changed it`);
    }
    // The line under the header once a page has scrolled is `data-scrolled`, which Nav.jsx keeps
    // and the prerendered pages wrote "false" and left, so no documentation page ever drew it.
    // Every page that carries the header's toggle carries what moves the line.
    const liner = /const (\w+) = `[^`]*setAttribute\('data-scrolled'/u.exec(prerender);
    assert.ok(liner, 'nothing on the prerendered pages sets data-scrolled, so their header has no line');
    const count = (name) => prerender.split(`<script>\${${name}}</script>`).length - 1;
    assert.equal(count(liner[1]), count('THEME_TOGGLE_SCRIPT'),
      `${count('THEME_TOGGLE_SCRIPT')} page templates carry the header and ${count(liner[1])} draw its line`);
    // And the sidebar, which scrolls itself once it is taller than the window, opens on the entry
    // for the page it is on, not at its top, where on the last pages that entry was out of sight.
    const opener = /const (\w+) = `[^`]*\.docs__nav \[aria-current="page"\][^`]*scrollTop/u.exec(prerender);
    assert.ok(opener, 'the scrolling sidebar opens at its top, wherever the current page is in it');
    assert.equal(count(opener[1]), 1,
      `${opener[1]} is on ${count(opener[1])} page templates, not on the documentation page's`);
    // And "Skip to content" lands past that sidebar, not on a <main> it comes first inside, where
    // the skip led through its eleven links before the page.
    const skip = prerender.indexOf('<a class="skip" href="#main">');
    const docsBody = prerender.slice(skip, prerender.indexOf('</main>', skip));
    const landing = /<[^>]*\bid="main"[^>]*>([\s\S]*)/u.exec(docsBody);
    assert.ok(skip > -1 && landing, 'the documentation page has nothing for its skip link to land on');
    assert.doesNotMatch(landing[1], /docs__nav/u,
      'the documentation page skips to its sidebar, not past it');

    /*
      And how long that inlined script is, which is the reason it exists.

      The comment above it weighs one thing against another: "Twelve lines of inline script
      rather than shipping React to eleven static pages." That is the justification for a
      hand-written control duplicating a React one — small enough to inline, cheap enough to
      prefer over hydrating eleven pages for a button — and the number is the whole of the
      argument. It is thirteen.

      Off by one is not the interesting case. A script that drifted to forty lines would still
      read "twelve" to a reviewer deciding whether the duplication is still worth it, which is
      the one question this comment exists to answer, and the answer changes with the length.

      Counted off the template literal rather than off a line range, so adding a line to the
      script is what fails rather than moving it.
    */
    const COUNTS = { ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15,
      sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20 };
    const inlined = /const THEME_TOGGLE_SCRIPT = `([\s\S]*?)`;/u.exec(prerender);
    assert.ok(inlined, 'the prerenderer no longer inlines a theme script');
    const long = inlined[1].trim().split('\n').length;
    const weighed = /(\w+) lines of inline script/u.exec(prerender);
    assert.ok(weighed, 'the comment weighing that script against React is gone or reworded');
    assert.equal(COUNTS[weighed[1].toLowerCase()], long,
      `the comment calls it ${weighed[1]} lines of inline script and it is ${long}`);

    /*
      And the analytics tag, which `index.html` explains the absence of and nothing checked.

      "The analytics tag is added by scripts/prerender.mjs, which adds it to every other page
      too. It is not here because Vite tries to resolve a root-absolute script src at build
      time, and this one is served by Vercel at request time and exists in no build."

      Two claims, and the interesting one is "every other page". The prerenderer writes three
      kinds of document — the documentation pages, the 404, and the landing page it enriches
      after Vite has built it — and each gets the tag from a different place: two template
      literals and one `replace('</head>', …)`. A fourth kind added without it, or one of the
      three losing it in a refactor, means analytics quietly stops covering part of the site.
      Nothing renders differently and nothing fails.

      Counted rather than matched per site: every head the prerenderer composes has to be
      matched by one use of the tag. That is the claim — every page, not most of them — and it
      survives the three being written three different ways.

      Counting `</head>` is the wrong basis and was the first thing tried: the landing page's
      line is `replace('</head>', ` + '`…</head>`' + `)`, which holds the string twice, as the
      needle and in the replacement. The head *openings* are two, since the landing page's head
      comes from the file Vite built. So a composition site is a `<head>` written here or a
      `</head>` rewritten here, which is three.

      The other half is the absence here, which is load-bearing in the opposite direction: put
      the tag back into index.html and Vite fails the build trying to resolve it.
    */
    const heads = [...prerender.matchAll(/<head>|replace\('<\/head>'/gu)].length;
    assert.ok(heads >= 3, `the prerenderer composes ${heads} document heads, which is too few`);
    const tagged = [...prerender.matchAll(/\$\{ANALYTICS\}|^\s*ANALYTICS,$/gmu)].length;
    assert.equal(tagged, heads,
      `the prerenderer writes ${heads} heads and puts the analytics tag in ${tagged} of them`);

    const analytics = /const ANALYTICS = `([^`]*)`;/u.exec(prerender);
    assert.ok(analytics, 'the prerenderer no longer declares an analytics tag');
    const src = /src="([^"]+)"/u.exec(analytics[1]);
    assert.ok(src, 'the analytics tag no longer loads a script');
    assert.ok(!index.includes(src[1]),
      `index.html carries ${src[1]}, which Vite resolves at build time and no build writes`);
    assert.match(index, /analytics tag is added by scripts\/prerender\.mjs/u,
      'index.html no longer says where the analytics tag comes from');

    const painted = (theme) => {
      const block = theme === 'dark'
        ? styles.slice(0, styles.indexOf("[data-theme='light']"))
        : styles.slice(styles.indexOf("[data-theme='light']"));
      return /--bg:\s*(#[0-9a-f]{6})/iu.exec(block)?.[1];
    };
    for (const theme of ['dark', 'light']) {
      const colour = painted(theme);
      assert.ok(colour, `the stylesheet declares no --bg for ${theme}`);
      const meta = new RegExp(
        `theme-color" media="\\(prefers-color-scheme: ${theme}\\)" content="([^"]+)"`, 'gu');
      const declared = [...index.matchAll(meta), ...prerender.matchAll(meta)].map((m) => m[1]);
      assert.ok(declared.length >= 3, `only ${declared.length} heads declare a ${theme} theme colour`);
      const wrong = [...new Set(declared)].filter((value) => value !== colour);
      assert.deepEqual(wrong, [],
        `the ${theme} page is painted ${colour} and a head tells the browser ${wrong.join(', ')}`);
    }

    /*
      And the control itself, which exists twice and only shared its key.

      The landing page's toggle is React, in `Nav.jsx`. Every documentation page and the 404
      get an inline script instead, because they are prerendered and carry no bundle — so the
      same three-state control is implemented in two languages by two hands. 0.9.89 tied the
      localStorage key they share. What it did not tie is what the control *does*: the order
      it cycles through, which is a map in one and a chain of ternaries in the other.

      Change the cycle in `Nav.jsx` — drop `auto`, reverse the direction — and the same button
      behaves differently depending on which page of one site it is pressed on. Nothing
      throws, nothing looks broken, and the reader who notices assumes they misremembered.

      Read the order out of the prerenderer's map, which spells it out, and hold `Nav.jsx`'s
      ternary chain to the same succession.
    */
    const order = /var order=\{([^}]+)\}/u.exec(prerender);
    assert.ok(order, 'the prerendered toggle no longer declares the order it cycles in');
    const cycle = new Map(
      order[1].split(',').map((pair) => pair.split(':').map((side) => side.replace(/'/gu, '').trim())),
    );
    assert.equal(cycle.size, 3, `the toggle cycles through ${cycle.size} states, not three`);
    for (const [from, to] of cycle) {
      assert.ok(
        new RegExp(`theme === '${from}' \\? '${to}'`, 'u').test(nav)
          || new RegExp(`: '${to}'`, 'u').test(nav) && [...cycle.keys()].at(-1) === from,
        `the prerendered toggle goes ${from} -> ${to} and Nav.jsx does not`,
      );
    }

    /*
      And what it tells a screen reader, which is the same sentence three times over.

      The button's accessible name names the action rather than the state — a decision with a
      comment beside it in `Nav.jsx`: "It read 'Switch theme, currently auto', which tells a
      screen-reader user the state they are already in and leaves the outcome to be discovered
      by pressing." The prerendered copy carries the three resulting labels as a map; `Nav.jsx`
      builds them from a template.

      So the control that behaves the same on both halves of the site can still describe itself
      differently on them, to the readers with the least other way of telling. Each label is
      held to the state the cycle leads to, in both.
    */
    const labels = /var label=\{([^}]+)\}/u.exec(prerender);
    assert.ok(labels, 'the prerendered toggle no longer labels its states');
    const said = new Map(
      [...labels[1].matchAll(/(\w+):'([^']+)'/gu)].map((m) => [m[1], m[2]]),
    );
    assert.equal(said.size, cycle.size, `${said.size} labels for ${cycle.size} states`);
    for (const [state, label] of said) {
      const wanted = state === 'auto' ? 'Match the system theme' : `Switch to the ${state} theme`;
      assert.equal(label, wanted, `the prerendered toggle calls ${state} "${label}"`);
      assert.ok(
        nav.includes(state === 'auto' ? wanted : '`Switch to the ${next} theme`'),
        `Nav.jsx does not produce "${wanted}" for ${state}`,
      );
    }

    const manifest = JSON.parse(await read('website/public/site.webmanifest'));
    for (const field of ['theme_color', 'background_color']) {
      assert.equal(manifest[field], painted('dark'),
        `site.webmanifest's ${field} is not the colour the dark page is painted`);
    }
    const pngSize = async (name) => {
      const bytes = await readFile(path.join(ROOT, 'website/public', name));
      assert.equal(bytes.subarray(1, 4).toString(), 'PNG', `${name} is not a PNG`);
      return `${bytes.readUInt32BE(16)}x${bytes.readUInt32BE(20)}`;
    };
    assert.ok(manifest.icons?.length >= 2, 'the manifest no longer names its icons');
    for (const icon of manifest.icons) {
      const name = icon.src.replace(/^\//u, '');
      assert.ok(statics.has(name), `site.webmanifest names ${icon.src}, which public/ has not`);
      if (!name.endsWith('.png') || icon.sizes === 'any') continue;
      assert.equal(await pngSize(name), icon.sizes,
        `site.webmanifest declares ${name} as ${icon.sizes}`);
    }

    // The social card, declared in the prerenderer and described in website/README.md.
    const card = await pngSize('og.png');
    const [wide, tall] = card.split('x');
    assert.match(prerender, new RegExp(`og:image:width" content="${wide}"`, 'u'),
      `og.png is ${card} and the prerenderer declares another width`);
    assert.match(prerender, new RegExp(`og:image:height" content="${tall}"`, 'u'),
      `og.png is ${card} and the prerenderer declares another height`);
    assert.ok((await read('website/README.md')).includes(card),
      `og.png is ${card} and website/README.md describes it as something else`);

    /*
      And the sentence in it, which is the landing page's lede at a second address. The
      prerenderer refuses to ship a homepage without that lede; nothing tied the manifest's
      copy of it to the one being refused over.
    */
    const lede = /\['the one-sentence lede', \/([^/]+)\/\]/u.exec(prerender);
    assert.ok(lede, 'the prerenderer no longer pins the landing page lede');
    assert.ok(
      manifest.description.startsWith(lede[1].replace(/\\/gu, '')),
      `site.webmanifest opens with "${manifest.description.slice(0, 60)}", not the page's lede`,
    );

    const site = JSON.parse(await read('website/package.json'));
    const outDir = /outDir:\s*'([^']+)'/u.exec(vite)?.[1] ?? 'dist';
    assert.equal(config.outputDirectory, `website/${outDir}`,
      `vercel.json serves ${config.outputDirectory} and vite writes website/${outDir}`);
    const built = /^cd website && npm run ([\w:-]+)$/u.exec(config.buildCommand ?? '');
    assert.ok(built && built[1] in site.scripts,
      `vercel.json builds with "${config.buildCommand}", which is not a script website has`);
    assert.match(config.installCommand ?? '', /npm ci\b/u);
    await stat(path.join(ROOT, 'website/package-lock.json'));

    // And the Node it builds on: vite's own floor, read from the lockfile because CI's core job
    // never installs the site. Vite 8 raised it past the `>=20.0.0` this still said.
    const builder = JSON.parse(await read('website/package-lock.json')).packages['node_modules/vite'];
    assert.equal(site.engines?.node, builder.engines.node,
      `website/package.json needs Node ${site.engines?.node}; vite ${builder.version} needs ${builder.engines.node}`);
  });

  it('tells a crawler what package.json says it is', async () => {
    /*
      The prerenderer publishes this project's identity twice over, in JSON-LD a search engine
      reads and in tags a social card is built from: the repository URL, the registry URL, the
      site's own address, the author, the licence, the Node version it needs, the language it
      is written in. Every one of those is a fact with a source in this repository, and every
      one of them was typed out again here as a literal.

      Nothing compared them. Change the licence and the structured data goes on telling Google
      MIT; move the repository and `codeRepository`, `sameAs` and `installUrl` point at the old
      one — and wrong structured data is worse than none, because it is the version a crawler
      believes over the page.

      Held against `package.json` and the licence file, which are where each of these is
      actually decided.
    */
    const prerender = await read('website/scripts/prerender.mjs');
    const manifest = JSON.parse(await read('package.json'));
    const licence = await read('LICENSE');

    const repo = manifest.repository.url.replace(/^git\+/u, '').replace(/\.git$/u, '');
    for (const [what, wanted] of [
      ['REPO', repo],
      ['NPM', `https://www.npmjs.com/package/${manifest.name}`],
      ['SITE_URL fallback', manifest.homepage],
    ]) {
      assert.ok(
        prerender.includes(`'${wanted}'`),
        `the prerenderer's ${what} is not ${wanted}, which is what package.json says`,
      );
    }
    assert.ok(prerender.includes(`name: '${manifest.author}'`),
      `the structured data's author is not "${manifest.author}"`);

    /*
      And `bugs`, which is the sixth place the repository is named and the one 0.9.90 missed.

      npm renders it as the "Report an issue" link on the package page, and `npm bugs` opens
      it. It is derived from the same repository as everything else and was written out
      separately, so it is the copy that keeps pointing at the old project after a move —
      from the registry page, which is where somebody who installed this goes to complain.

      Held to `repository` rather than to a literal, since the issues URL of a GitHub
      repository is a fact about that repository.
    */
    assert.equal(manifest.bugs?.url, `${repo}/issues`,
      `package.json reports bugs at ${manifest.bugs?.url}, which is not this repository`);

    /*
      And the one on the README, which is a URL a third party renders.

      The downloads badge is two copies of the package's name — once in the shields.io URL that
      generates the image, once in the registry link it wraps. Rename the package and the badge
      draws whatever shields.io says about a name nobody publishes, which is not an error, not
      a broken image, and not a blank: it is a number, in the first thing anybody sees.
    */
    const badge = /\[!\[[^\]]*\]\(https:\/\/img\.shields\.io\/npm\/[a-z]+\/([^?)]+)[^)]*\)\]\(([^)]+)\)/u
      .exec(await read('README.md'));
    assert.ok(badge, 'the README no longer carries a downloads badge');
    assert.equal(badge[1], manifest.name, `the badge counts downloads of "${badge[1]}"`);
    assert.equal(
      badge[2],
      `https://www.npmjs.com/package/${manifest.name}`,
      `the badge links to ${badge[2]}, which is not this package`,
    );

    // The licence, as a URL in the markup and as a word in the file that grants it.
    assert.equal(manifest.license, 'MIT');
    assert.match(licence, /MIT License/u, 'the licence file is no longer the one package.json names');
    // With the condition it grants that under, which the FAQ dropped: "without restriction".
    assert.match(licence.replace(/\s+/gu, ' '), /notice shall be included in all copies/u);
    const granted = /MIT licensed, so it can be[^.]*\./u.exec((await read('website/content/faq.md')).replace(/\s+/gu, ' '));
    assert.match(granted?.[0] ?? '', /notice/u, 'the FAQ grants the licence without the notice it is conditional on');
    /*
      The footer, which is on every page of the site and is written twice.

      `prerender.mjs` builds one from the constants above — `${REPO}`, `${NPM}`,
      `${CHANGELOG}` — and its comment argues the case: "One string rather than two copies: the
      404 had no footer at all, which is how it would drift back out of step the next time the
      footer changes." The landing page is React, so `App.jsx` carries the same footer again
      with all three URLs typed out, which is the two copies that comment is about.

      Every identity check since 0.9.90 walked past it. The prerenderer's copies were tied to
      `package.json`, then CITATION.cff, then the README's badge — each time by reading a list
      of files written by hand, and this one was never on the list. It is the most-rendered
      copy there is.
    */
    const app = await read('website/src/App.jsx');
    const footer = /<footer className="footer">([\s\S]*?)<\/footer>/u.exec(app);
    assert.ok(footer, 'the landing page no longer has a footer');
    for (const [what, url] of [
      ['the repository', repo],
      ['the registry', `https://www.npmjs.com/package/${manifest.name}`],
    ]) {
      assert.ok(footer[1].includes(`"${url}"`),
        `the landing page's footer does not link ${what} at ${url}`);
    }
    // The changelog, which the prerenderer derives from the same constant and this does not.
    const log = /const CHANGELOG = `\$\{REPO\}([^`]+)`/u.exec(prerender);
    assert.ok(log, 'the prerenderer no longer builds a changelog link from the repository');
    assert.ok(footer[1].includes(`"${repo}${log[1]}"`),
      `the landing page's footer links a changelog other than ${repo}${log[1]}`);
    // And the sentence, which is the prerendered footer's word for word.
    const said = /<span>(edf2csv is [^<]+)<\/span>/u.exec(prerender);
    assert.ok(said, 'the prerendered footer no longer says what it says');
    assert.ok(footer[1].replace(/\s+/gu, ' ').includes(said[1].replace(/\s+/gu, ' ')),
      `the two footers do not say the same thing:\n  prerendered: ${said[1]}`);

    /*
      The word itself, wherever the prose uses it. README.md, getting-started.md and llms.txt
      each end a sentence with "MIT licensed", and CITATION.cff and the licence file carry it
      too — five statements of one field, which is the field a reader checks before they are
      allowed to use this at work.
    */
    let licensed = 0;
    for (const where of ['README.md', 'website/content/getting-started.md',
      'website/scripts/prerender.mjs', 'CITATION.cff']) {
      const text = (await read(where)).replace(/\s+/gu, ' ');
      for (const [, named] of text.matchAll(/([A-Z][A-Za-z0-9.-]*) licen[cs]ed/gu)) {
        assert.equal(named, manifest.license,
          `${where} says ${named} licensed and package.json says ${manifest.license}`);
        licensed++;
      }
    }
    assert.ok(licensed >= 3, `only ${licensed} documents name the licence in prose`);

    const licences = [...prerender.matchAll(/license: '([^']+)'/gu)].map((m) => m[1]);
    assert.ok(licences.length >= 2, `expected the licence to be published, found ${licences.length}`);
    const wrong = [...new Set(licences)].filter(
      (url) => url !== `https://opensource.org/licenses/${manifest.license}`,
    );
    assert.deepEqual(wrong, [], `published as ${wrong.join(', ')} while package.json says ${manifest.license}`);

    // And what it says a reader needs, which `engines` decides.
    const major = /^>=\s*(\d+)/u.exec(manifest.engines.node);
    assert.ok(major, `engines.node is "${manifest.engines.node}", which has no floor in it`);
    assert.ok(
      prerender.includes(`softwareRequirements: 'Node.js ${major[1]} or newer'`),
      `the structured data does not require Node ${major[1]}, which engines.node does`,
    );

    /*
      And the headline and the sentence under it, each written out twice.

      `index.html` holds the landing page's `<title>` and its meta description; the
      prerenderer then adds `og:title` and `og:description` to the same document, typed again
      as literals. They are what a link to this site renders as anywhere it is pasted — a
      pull request, a chat, a search result — and the pair that disagrees is the one nobody
      sees, because the page in the browser reads correctly either way.

      The description is the shorter of the two forms, which is also the manifest's and the
      landing lede's: og cards are truncated, so it stops before the clause about pyEDFlib
      that the meta description carries. Held to being the opening of the long one rather
      than equal to it.
    */
    const index = await read('website/index.html');
    const title = /<title>([^<]+)<\/title>/u.exec(index);
    assert.ok(title, 'index.html no longer has a title');
    assert.ok(
      prerender.includes(`og:title" content="${title[1]}"`),
      `og:title is not "${title[1]}", which is what the page is called`,
    );

    const described = /name="description"\s*\n?\s*content="([^"]+)"/u.exec(index);
    assert.ok(described, 'index.html no longer has a meta description');
    // The landing page's, which is a literal; the documentation pages template theirs from
    // each page's own frontmatter and are checked against it elsewhere.
    const social = [...prerender.matchAll(/og:description" content="([^"]+)"/gu)]
      .map((m) => m[1])
      .find((value) => !value.includes('${'));
    assert.ok(social, 'the prerenderer no longer gives the landing page an og:description');
    assert.ok(
      described[1].startsWith(social),
      `og:description is not how the meta description opens:\n  og:   ${social}\n  meta: ${described[1]}`,
    );

    /*
      And the file whose entire job is stating this, which the check above left out.

      `CITATION.cff` is what GitHub's "Cite this repository" button reads and what anyone
      citing this in a paper copies. It carries the repository URL, the site's address, the
      licence and the author — the same four facts the structured data was just held to, in
      the one document where being wrong about them ends up in somebody's bibliography.

      Its version and date are checked elsewhere, and have been since a partial bump shipped.
      Its identity was not: the check went looking for copies in the prerenderer and stopped
      there, which is the third time a guard written from the copies I happened to open missed
      the one I did not.
    */
    const citation = await read('CITATION.cff');
    const field = (name) => {
      const found = new RegExp(`^${name}:\\s*(.+)$`, 'mu').exec(citation);
      assert.ok(found, `CITATION.cff no longer states ${name}`);
      return found[1].trim();
    };
    assert.equal(field('repository-code'), repo,
      'CITATION.cff cites a repository package.json does not name');
    assert.equal(field('url'), manifest.homepage,
      'CITATION.cff cites a homepage package.json does not name');
    assert.equal(field('license'), manifest.license,
      'CITATION.cff cites a licence package.json does not name');
    // The author, which the file splits into the two halves a citation needs.
    const [given, ...family] = manifest.author.split(' ');
    assert.ok(
      new RegExp(`family-names:\\s*${family.join(' ')}\\s*\\n\\s*given-names:\\s*${given}`, 'u')
        .test(citation),
      `CITATION.cff names an author other than "${manifest.author}"`,
    );

    /*
      And the version a reader needs, which six documents state and one decides.

      `engines.node` is the floor. "Node 20 or newer" is then written out in README.md, in
      api.md, in correctness.md, in getting-started.md, in the structured data and in llms.txt
      — and 0.9.90 tied exactly one of the six. Raise the floor and five documents go on
      telling people an older Node is enough, which is the one kind of wrong answer that costs
      a reader an afternoon: the install succeeds and something fails later for a reason the
      page they trusted ruled out.
    */
    const floor = major[1];
    const named = [
      'README.md',
      'website/content/api.md',
      'website/content/correctness.md',
      'website/content/getting-started.md',
      'website/scripts/prerender.mjs',
    ];
    let saying = 0;
    for (const where of named) {
      const text = (await read(where)).replace(/\s+/gu, ' ');
      const versions = [...text.matchAll(/Node(?:\.js)? (\d+) or newer/gu)].map((m) => m[1]);
      if (versions.length === 0) continue;
      const wrong = [...new Set(versions)].filter((stated) => stated !== floor);
      assert.deepEqual(wrong, [],
        `${where} says Node ${wrong.join(', ')} or newer; engines.node says ${floor}`);
      saying += versions.length;
    }
    assert.ok(saying >= 6, `only ${saying} statements of the Node floor were found, not six`);

    /*
      And the version that is actually run, which is the only one of these that could have
      told anybody the floor was wrong.

      CI runs the suite on a matrix of Node versions, and the lowest of them is the oldest
      Node this project has any evidence about. It happens to be the floor `engines` declares.
      Nothing said it had to be: raise `engines` and the matrix goes on spending a third of
      its time on a version the package says it does not support, while the version it now
      claims to need is the one nothing has ever run. Lower `engines` and there is no evidence
      for the range at all.

      The floor has to be in the matrix and has to be the lowest thing in it. What the matrix
      carries above it is a choice this does not touch.
    */
    const matrix = /node-version: \[([^\]]+)\]/u.exec(await read('.github/workflows/ci.yml'));
    assert.ok(matrix, 'the CI matrix no longer lists the Node versions it runs');
    const versions = matrix[1].split(',').map((value) => Number(value.trim()));
    assert.ok(versions.length >= 2, `the matrix runs ${versions.length} Node version`);
    assert.equal(
      Math.min(...versions),
      Number(floor),
      `CI's oldest Node is ${Math.min(...versions)} and package.json needs ${floor}`,
    );

    // And the Node the compiler is told about: on any other major of @types/node, `tsc` accepts
    // an API the floor does not have, and nothing but a test that happens to reach it notices.
    const types = manifest.devDependencies['@types/node'];
    assert.equal(/^\^?(\d+)/u.exec(types)?.[1], floor,
      `@types/node is ${types}; engines.node needs ${floor}`);

    /*
      And the other half of the same sentence, which five pages and SECURITY.md make.

      "No runtime dependencies" is the claim that carries the most weight of anything stated
      about installing this: it is why `npx edf2csv` pulls one package, why the tarball is what
      it is, and it is the first thing SECURITY.md's scope section rests on — "it makes no
      network calls, runs no code from the recordings it reads, and has no runtime
      dependencies, so the surface is the parser and the filesystem work around it." A single
      dependency added in a hurry makes six documents wrong at once, one of them a security
      policy.

      `dependencies` is where that is decided, and it is absent rather than empty today, which
      is the same claim said two ways and worth accepting both of.
    */
    const runtime = Object.keys(manifest.dependencies ?? {});
    assert.deepEqual(runtime, [],
      `package.json declares ${runtime.join(', ')} while six documents say there are none`);
    let claiming = 0;
    for (const where of [...named, 'SECURITY.md', 'website/content/faq.md']) {
      const text = (await read(where)).replace(/\s+/gu, ' ');
      if (/(?:no|zero) (?:runtime )?dependencies|dependencies at all|has no dependencies/iu.test(text)) {
        claiming++;
      }
    }
    assert.ok(claiming >= 5, `only ${claiming} documents claim there are no dependencies`);
    // And what `npx` leaves behind, which three places called nothing: npm's own documentation
    // says the package is "installed to a folder in the npm cache", and it stays there. Nothing
    // installed globally is the true half.
    for (const where of ['README.md', 'website/content/getting-started.md', 'website/scripts/prerender.mjs']) {
      assert.doesNotMatch((await read(where)).replace(/\s+/gu, ' '),
        /leaves nothing installed|nothing is permanently installed|no permanent install/u, `${where} says npx installs nothing`);
    }

    /*
      And the two claims in the same sentence that are about the code rather than the manifest.

      SECURITY.md tells a reporter what the surface is, and derives it: "it makes no network
      calls, runs no code from the recordings it reads, and has no runtime dependencies, so the
      surface is the parser and the filesystem work around it." A document that narrows the
      scope of a security report has to be right about what it is narrowing away.

      "No network calls" is a fact about what `src/` imports — this is ESM with no dynamic
      require, so the import list is the whole story, and none of Node's networking modules is
      on it. And the paragraph below it states the exit codes the fuzzer accepts, which is a
      set written down in `mutate.mjs`: "npm run fuzz asserts every corrupted input exits 0, 1
      or 2 with something to say". Widen that set and the policy is describing a contract the
      check no longer holds to.
    */
    const security = (await read('SECURITY.md')).replace(/\s+/gu, ' ');
    assert.match(security, /makes no network calls/u, 'SECURITY.md no longer claims that');
    const sources = await readdir(path.join(ROOT, 'src'), { recursive: true });
    let imports = 0;
    for (const name of sources) {
      if (!name.endsWith('.ts')) continue;
      const code = await read(path.join('src', name));
      for (const [, module] of code.matchAll(/from '(node:[a-z/]+)'/gu)) {
        assert.ok(
          !/^node:(?:net|tls|http|https|http2|dgram|dns|cluster)$/u.test(module),
          `SECURITY.md says this makes no network calls and src/${name} imports ${module}`,
        );
        imports++;
      }
    }
    assert.ok(imports >= 8, `only ${imports} builtin imports were read across src/`);

    const accepted = /exits ((?:\d+, )*\d+ or \d+) with something to say/u.exec(security);
    assert.ok(accepted, 'SECURITY.md no longer says which exit codes the fuzzer accepts');
    const policy = accepted[1].split(/,\s*|\s+or\s+/u).map(Number).sort();
    const sweep = /const ALLOWED_EXITS = new Set\(\[([^\]]+)\]\)/u
      .exec(await read('test/fuzz/mutate.mjs'));
    assert.ok(sweep, 'mutate.mjs no longer declares which exits it allows');
    assert.deepEqual(
      policy,
      sweep[1].split(',').map((value) => Number(value.trim())).sort(),
      'SECURITY.md and the fuzzer disagree about which exits are acceptable',
    );
  });

  it('runs every example the API reference prints', async () => {
    /*
      api.md is the library's documentation, and its examples are what a reader copies. Eleven
      of them import the package and do something with it — open a recording, scale a sample,
      build a plan, catch each error type, parse a time spec — and between them they touch most
      of the public surface. One of them was run by a test, for a different reason: the timing
      recipe, because the page recommended it for recordings it is wrong for. The other ten
      were prose that happened to be valid JavaScript.

      Run against the recording the website is written about, which carries the channels these
      examples name — `EEG Fpz-Cz`, `Temp rectal` — so the code is the page's own, unedited
      except for two substitutions it cannot be run without: the import, which a reader gets
      from `npm install edf2csv` and here points at the build under test, and the placeholder
      paths, which name directories nobody has.

      Exit 0 is the whole assertion. What these guard against is a rename or a signature change
      leaving the page telling people to call something that is not there — which is what the
      examples are for, and what nothing was checking.
    */
    const page = await read('website/content/api.md');
    const examples = [...page.matchAll(/```js\n([\s\S]*?)```/gu)]
      .map(([, body]) => body)
      .filter((body) => /\bfrom 'edf2csv'|import\('edf2csv'\)/u.test(body));
    assert.ok(examples.length >= 10, `expected the reference to print examples, found ${examples.length}`);

    const work = await mkdtemp(path.join(tmpdir(), 'edf2csv-examples-'));
    try {
      const { writeSleepStudy } = await import(path.join(ROOT, 'test/fixtures/sleep-study.mjs'));
      const recording = path.join(work, 'sleep-study.edf');
      writeSleepStudy(recording);
      const build = JSON.stringify(path.join(ROOT, 'dist/index.js'));

      for (const [index, body] of examples.entries()) {
        const script = path.join(work, `example-${index}.mjs`);
        const runnable = body
          // The recording, under every name the page gives it.
          .replace(/'\/data\/recordings\/sleep-study\.edf'|'sleep-study\.edf'|'recording\.edf'/gu, JSON.stringify(recording))
          // Any other placeholder path is somewhere to write.
          .replace(/'\/data\/[^']*'/gu, () => JSON.stringify(path.join(work, `out-${index}`)))
          .replace(/from 'edf2csv'/gu, `from ${build}`)
          .replace(/import\('edf2csv'\)/gu, `import(${build})`);
        await writeFile(script, runnable);
        const ran = await run(process.execPath, [script]).catch((error) => error);
        assert.ok(
          ran.code === undefined || ran.code === 0,
          `api.md example ${index} does not run:\n${String(ran.stderr ?? ran).slice(0, 600)}`,
        );
      }
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  });

  it('describes each fixture as the recording it generated', async () => {
    /*
      The correctness page lists all fifty fixtures with a sentence each saying what the file
      is: "A single channel at 1024 Hz", "Header declares 10 records, only 4 were written",
      "Three samples in a 1e-15 s record — 3e15 Hz". The names have been diffed against the
      directory since the table once held fifteen of the fifty under a heading promising every
      one. The sentences never were.

      They are the only description of the test corpus anybody reads, and they are written by
      hand next to a generator that can say what it built. A fixture retuned in
      `generate.mjs` — a rate changed to reach a new case, a record added — leaves its row
      describing the recording it used to be, and the row is what a reader checks the claim
      against.

      Rates and record counts are what these sentences state in a form worth holding. Taken
      from `--info --json`, which is the recording as the tool reads it.

      Two things the first version of this got wrong, and the comments are here because both
      are easy to repeat. Scientific notation: `([\d.]+) Hz` matches the exponent of "3e15 Hz"
      and reports 15, so the whole token is taken. And a row may state two record counts on
      purpose — "Header declares 10 records, only 4 were written" is `truncated.edf`'s entire
      subject — so a row naming the declared count as well is held to both.
    */
    const page = await read('website/content/correctness.md');
    const rows = [...page.matchAll(/^\| `([a-z0-9][a-z0-9-]*\.(?:edf|bdf))`[^|]*\| ([^|]*)\|/gmu)];
    assert.ok(rows.length >= 40, `the fixture table has ${rows.length} rows`);

    let claims = 0;
    for (const [, name, description] of rows) {
      const file = path.join(ROOT, 'test/fixtures/generated', name);
      const read1 = await run(process.execPath, [CLI, file, '--info', '--json'])
        .then((ok) => JSON.parse(ok.stdout), () => null);
      // Several fixtures are deliberately unreadable; their rows say so and there is nothing
      // to compare against.
      if (read1 === null) continue;

      const rates = new Set(read1.channels.map((channel) => String(channel.sampling_rate_hz)));
      for (const [, stated] of description.matchAll(/(\d[\d.]*(?:e[-+]?\d+)?)\s*Hz/gu)) {
        claims++;
        assert.ok(
          rates.has(stated) || rates.has(String(Number(stated))),
          `${name}: the table says ${stated} Hz and the file has ${[...rates].join(', ')}`,
        );
      }

      const declared = /[Hh]eader declares (\d+) records?/u.exec(description);
      const written = /only (\d+) (?:were )?written/u.exec(description);
      if (declared && written) {
        claims += 2;
        assert.equal(Number(written[1]), read1.data_records,
          `${name}: the table says ${written[1]} records were written`);
      } else {
        const plain = /\b(\d+) records?\b/u.exec(description);
        if (plain) {
          claims++;
          assert.equal(Number(plain[1]), read1.data_records,
            `${name}: the table says ${plain[1]} records and the file has ${read1.data_records}`);
        }
      }
    }
    assert.ok(claims >= 12, `only ${claims} numeric claims in the table were checkable`);
  });

  it('gives every page the frontmatter the site reads off it', async () => {
    /*
      `readDocs` turns three frontmatter lines into everything the site knows about a page,
      and every one of them has a fallback that hides its own absence:

          title: meta.title ?? slug,
          description: meta.description ?? '',
          order: Number(meta.order ?? 999),

      `website/README.md` tells a contributor that adding a page is "a matter of dropping a new
      `.md` file in `content/` with that frontmatter ... Nothing else needs editing." Drop one
      without the frontmatter and nothing stops you.

      A missing `order` sorts the page last behind a 999 nobody wrote. A duplicate sorts two
      pages by title instead, silently rearranging the sidebar, the card grid, the 404's list
      and the previous/next links at the foot of every page — all four read this one sequence.
      A non-numeric one is `NaN`, and `NaN || …` is falsy, so the comparator quietly falls
      through to the title for that page against every other.

      A missing `description` is worse per line: it is the meta description, the og:description,
      the structured data's description, the visible lede under the heading, the page's entry in
      `llms.txt` and its header in `llms-full.txt` — six surfaces, all of them empty, none of
      them complaining.

      Read straight out of the files rather than through `readDocs`, which needs `marked`:
      `slug.js` exists because this suite cannot afford that dependency, and 0.5.1 to 0.5.12
      failed to publish for forgetting it.
    */
    const names = (await readdir(path.join(ROOT, 'website/content')))
      .filter((name) => name.endsWith('.md'))
      .sort();
    assert.ok(names.length >= 10, `only ${names.length} pages were read`);

    const orders = new Map();
    for (const name of names) {
      const front = /^---\r?\n([\s\S]*?)\r?\n---/u.exec(await read(`website/content/${name}`));
      assert.ok(front, `${name} has no frontmatter, so the site reads nothing off it`);
      const field = (key) => {
        const found = new RegExp(`^${key}:\\s*(.+)$`, 'mu').exec(front[1]);
        return found === null ? null : found[1].trim().replace(/^["'](.*)["']$/u, '$1');
      };

      for (const key of ['title', 'description']) {
        const value = field(key);
        assert.ok(value, `${name} declares no ${key}, and the site substitutes one silently`);
      }

      const order = field('order');
      assert.ok(order, `${name} declares no order, so it sorts last behind a 999 nobody wrote`);
      assert.match(order, /^\d+$/u, `${name}'s order is "${order}", which is not a number`);
      const already = orders.get(Number(order));
      assert.equal(already, undefined,
        `${name} and ${already} both claim order ${order}, so their sequence is their titles`);
      orders.set(Number(order), name);

      // And no table column without a name: axe flags an empty header cell, and a screen reader
      // announces every cell under it as belonging to nothing.
      for (const [header] of (await read(`website/content/${name}`)).matchAll(/^\|.*\|\r?\n(?=\|\s*:?-{3})/gmu)) {
        const empty = header.trim().slice(1, -1).split('|').filter((cell) => !cell.trim()).length;
        assert.equal(empty, 0, `${name} has a table column with no header: ${header.trim()}`);
      }
    }
    assert.equal(orders.size, names.length, 'every page needs an order of its own');
  });

  it('escapes every code block it prints, which is every code block on the site', async () => {
    /*
      One hand-written function renders every fenced block on these eleven pages. Its own
      docstring states the contract — "It takes source text and returns escaped HTML, so the
      caller hands it the unescaped original and there is no double-escaping to get wrong" —
      and nothing tested it, at all.

      What goes through it is not benign-looking text. api.md's type blocks are full of
      `Promise<EdfFile>`, `AsyncGenerator<RecordBatch>`, `(number | null)[]`; the CSV samples
      carry `&` and quotes. If the escaping regressed, a signature would not look wrong — the
      angle-bracketed half would become an unknown element and vanish from the page, which is
      the reference losing its types silently. And a fenced `<script>` would stop being a
      quotation.

      Run over the real corpus rather than invented input: every fenced block on every page,
      through the highlighter with the language the fence declares. Then one specimen with a
      known answer, because what the sweep asserts is an absence and an absence is also what a
      matcher that read nothing reports.
    */
    const { highlight } = await import(path.join(ROOT, 'website/src/lib/highlight.js'));
    const names = (await readdir(path.join(ROOT, 'website/content')))
      .filter((name) => name.endsWith('.md'));

    let blocks = 0;
    let dangerous = 0;
    for (const name of names) {
      const page = await read(`website/content/${name}`);
      for (const [, language, body] of page.matchAll(/```([\w-]*)\n([\s\S]*?)```/gu)) {
        blocks++;
        const out = highlight(body, language || 'text');
        // Nothing the highlighter did not put there: its own spans, and nothing else.
        const bare = out.replace(/<span class="tok-[a-z]+">/gu, '').replaceAll('</span>', '');
        assert.ok(!/[<>]/u.test(bare),
          `a ${language || 'text'} block in ${name} came out with raw markup in it`);
        // Every one of these in the source has to survive as an entity, not as itself.
        for (const [character, entity] of [['&', '&amp;'], ['<', '&lt;'], ['>', '&gt;']]) {
          const had = body.split(character).length - 1;
          if (had === 0) continue;
          dangerous += had;
          assert.equal(out.split(entity).length - 1, had,
            `${name}: a ${language || 'text'} block has ${had} "${character}" and the ` +
              `rendering has a different number of ${entity}`);
        }
      }
    }
    assert.ok(blocks >= 100, `only ${blocks} fenced blocks were read across the pages`);
    assert.ok(dangerous >= 50, `only ${dangerous} characters needing escape were found`);

    // The specimen, in every language the highlighter knows and in one it does not.
    for (const language of ['bash', 'javascript', 'python', 'json', 'text']) {
      const out = highlight('<script>alert("x" & 1)</script>', language);
      assert.ok(!/<script/u.test(out), `a <script> survived as markup in a ${language} block`);
      assert.match(out, /&lt;script&gt;/u, `the ${language} rendering did not escape it`);
      assert.ok(!/&amp;(?:lt|gt|amp|quot);/u.test(out),
        `the ${language} rendering double-escaped it`);
    }
  });

  it('is importable the two ways the API reference says it is', async () => {
    /*
      api.md makes a precise, load-bearing claim about how this package loads, and nothing ran
      any part of it:

        The package is ESM only and needs Node 20 or newer. There's no CommonJS build.
        `require("edf2csv")` nevertheless works on any Node that can require an ESM graph —
        verified on 22.16 and 24.4 — because nothing here has top-level `await`. It fails on
        the older Node 20 releases that predate that, which are inside the supported range, so
        `await import("edf2csv")` is the form that works everywhere.

      Three things there are checkable and all three were prose: that `require` of the build
      resolves and hands back the exports; that `await import` does; and the mechanism the
      first rests on, which is a property of the emitted JavaScript rather than of a Node
      version. A top-level `await` added anywhere in `src/` breaks `require` for every reader
      following that paragraph, and would break it silently — the build succeeds, the tests
      import rather than require, and the page keeps promising it works.

      Run against `dist/`, which is what gets published. The exports asserted are the three
      the tarball check asks a consumer for, so this and that check agree about what the
      package is for.
    */
    const page = (await read('website/content/api.md')).replace(/\s+/gu, ' ');
    assert.match(page, /require\("edf2csv"\)`? nevertheless works on any Node/u,
      'api.md no longer claims require() works');
    assert.match(page, /nothing here has top-level .await./u,
      'api.md no longer states why require() works');

    /*
      And what the page says that rests on, which is now more than it claimed.

      It said "verified on 22.16 and 24.4" — two versions somebody had once tried by hand, and
      the only evidence there was, since nothing ran the claim. 0.10.5 made the suite run it,
      so it is now exercised on every Node in the CI matrix, including the floor the same
      paragraph says `require` fails on older releases of. A claim with more evidence than it
      states is a smaller problem than the other way round, and it is still the page being
      wrong about its own basis.

      Taken from the matrix, so dropping a version from CI moves the sentence.
    */
    /*
      And the dates the sitemap reports, which are a claim about which files a page is made of.

      `<lastmod>` is the one field Google actually reads here, and being wrong in the "nothing
      changed" direction tells a crawler not to re-fetch a page that has been rewritten. The
      renderer writes every part of a documentation page except its prose, so it belongs in
      every page's date — held at the source, since the dates themselves come out of git and
      say nothing about which inputs were consulted.
    */
    const renderer = await read('website/scripts/prerender.mjs');
    const dates = /function sitemap\([\s\S]*?\n\}/u.exec(renderer);
    assert.ok(dates, 'the prerenderer no longer writes a sitemap');
    assert.match(dates[0], /lastModified\('scripts\/prerender\.mjs'\)/u,
      'the sitemap does not count the renderer among the sources of a page');
    const perPage = /loc: `\$\{SITE_URL\}\/docs\/\$\{doc\.slug\}`,\s*\n\s*lastmod: ([^\n]+)/u
      .exec(dates[0]);
    assert.ok(perPage, 'the sitemap no longer dates the documentation pages');
    assert.match(perPage[1], /template/u,
      `a documentation page is dated by ${perPage[1].trim()}, which leaves the renderer out`);
    // And what the renderer imports to write those pages, which was left out the same way: the
    // Markdown renderer's directory, and each script beside it.
    const local = [...renderer.matchAll(/^import [^;]+ from '(\.\.?\/[^']+)';/gmu)]
      .map((m) => path.posix.join('scripts', m[1]));
    assert.ok(local.length > 0, 'the renderer imports nothing of its own, so this checks nothing');
    for (const file of local) {
      const source = file.startsWith('src/') ? path.posix.dirname(file) : file;
      const held = new RegExp(`const (\\w+) = [^\\n]*lastModified\\('${source}'\\)`, 'u').exec(dates[0]);
      assert.ok(held && perPage[1].includes(held[1]),
        `${file} writes part of every documentation page, and their date does not consult ${source}`);
    }

    /*
      And the size of the fixture set, which the correctness page states six times.

      Every sweep but the cross-check reads its inputs out of one directory, and the page
      quotes each of their results with the number of recordings behind it — "601 predictions
      over 50 recordings", "50 recordings crossed with eight option sets", "305 streams over
      50 recordings", and the fixture table calls them "the fifty". One `writeEdf` added to
      `generate.mjs` makes six sentences wrong at once, and the sweeps would go on printing
      the true count into a page that states the old one beside it.

      Counted off the directory the generator writes, which `npm test` has just filled. Three
      other counts of recordings on this page are excluded by value because they come from
      somewhere else: 75 is the cross-check's own generated corpus, 300 is `mutate.DEFAULT_FILES`
      (pinned by its own check), and 49 is how many recordings a seed happened to scatter across
      the batch sweep's folder trees, which is nobody's business to pin.
    */
    const fixtures = (await readdir(path.join(ROOT, 'test/fixtures/generated')))
      .filter((name) => /\.(?:edf|bdf)$/iu.test(name));
    assert.ok(fixtures.length > 20, `only ${fixtures.length} fixtures were generated`);
    const correctness = (await read('website/content/correctness.md')).replace(/\s+/gu, ' ');
    const counts = [...correctness.matchAll(/(\d+) recordings(?! this ships| it)/gu)]
      .map((m) => Number(m[1]))
      .filter((stated) => stated !== 75 && stated !== 300 && stated !== 49);
    assert.ok(counts.length >= 3,
      `only ${counts.length} statements of the fixture count were found on the page`);
    const stale = [...new Set(counts)].filter((stated) => stated !== fixtures.length);
    assert.deepEqual(stale, [],
      `the generator writes ${fixtures.length} fixtures and the page says ${stale.join(', ')}`);

    /*
      And the other half of each of those sentences: what the fixtures are crossed with.

      "Across every fixture crossed with thirteen option sets." "50 recordings crossed with
      eight option sets." Those are the lengths of two arrays — `OPTIONS` in `estimate.mjs`
      and in `layouts.mjs` — and adding a row to either is the ordinary way to widen a sweep.
      Do it and the page understates the work while the prediction count beside it, 601, goes
      quietly wrong in the same sentence.

      The fixture count and the option-set count are the two factors of every figure quoted
      here. 0.10.9 tied the first; this ties the second.
    */
    const WORDS = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten',
      'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen'];
    let crossed = 0;
    for (const sweep of ['estimate', 'layouts']) {
      const source = await read(`test/fuzz/${sweep}.mjs`);
      const block = /const OPTIONS = \[([\s\S]*?)\n\];/u.exec(source);
      assert.ok(block, `${sweep}.mjs no longer declares the option sets it crosses`);
      const sets = [...block[1].matchAll(/^ {2}\[/gmu)].length;
      assert.ok(sets >= 5, `${sweep}.mjs crosses ${sets} option sets, which is too few to be right`);
      assert.ok(
        correctness.includes(`${WORDS[sets - 1]} option sets`),
        `${sweep}.mjs crosses ${sets} option sets and the page says no such thing`,
      );
      crossed++;
    }
    assert.equal(crossed, 2, 'both crossed sweeps have to be accounted for');

    /*
      And the promise the site makes to a reader who cannot take the motion.

      `website/README.md` ends its design note with "Everything collapses to static under
      `prefers-reduced-motion: reduce`", and means it twice over: a global CSS rule that
      flattens every animation and transition, and each animated component asking
      `useReducedMotion()` for the things CSS cannot reach — a canvas that paints frames, a
      spring that animates a transform in JavaScript. The stylesheet's half covers markup it
      has never seen; the components' half has to be written one component at a time.

      Nothing checked either. A new component that imports `motion/react` and forgets to ask
      is the whole claim broken for the readers it was made to, and it breaks silently: it
      looks right to everyone who is not affected, which is everyone reviewing it.

      Held both ways — the rule has to be in the stylesheet, and every component that reaches
      for motion has to reach for the preference too.
    */
    /*
      The layout tree that README opens with, and the base path it spends a paragraph on.

      `website/README.md` draws the directory for a newcomer: `content/` is the documentation,
      `public/` holds the fonts and the four files named under it, `scripts/` is
      "docs-index.mjs and prerender.mjs, which build the static pages". That last one is an
      exhaustive claim about a directory — a third script added there is a build step the page
      says does not exist — and the `public/` entries are files a build step copies verbatim.

      The paragraph below it is load-bearing in a different way: "The base path is absolute
      (`base: '/'` in `vite.config.js`) because the documentation is prerendered into
      `/docs/<slug>/`... Served from a subpath ... every asset reference 404s and the page
      renders blank." That is a setting, quoted, with its failure spelled out, and nothing
      compared it to the file.
    */
    const tree = /```text\n([\s\S]*?)```/u.exec(await read('website/README.md'));
    assert.ok(tree, 'website/README.md no longer draws its layout');
    const named = [...tree[0].matchAll(/([\w.-]+\.(?:png|svg|webmanifest|mjs|js))/gu)]
      .map((m) => m[1]);
    assert.ok(named.length >= 6, `the layout tree names ${named.length} files`);
    const onDisk = new Set([
      ...(await readdir(path.join(ROOT, 'website/public'))),
      ...(await readdir(path.join(ROOT, 'website/scripts'))),
    ]);
    const invented = [...new Set(named)].filter((name) => !onDisk.has(name));
    assert.deepEqual(invented, [], `the layout tree draws files the site has not: ${invented}`);
    // And the other way for `scripts/`, which the tree claims to list in full.
    const scripts = (await readdir(path.join(ROOT, 'website/scripts'))).sort();
    for (const script of scripts) {
      assert.ok(tree[0].includes(script) || (await read('website/README.md')).includes(script),
        `website/scripts holds ${script} and the README does not mention it`);
    }

    const vite = await read('website/vite.config.js');
    const quoted = /\(`base: '([^']*)'` in `([\w.]+)`\)/u.exec(await read('website/README.md'));
    assert.ok(quoted, 'website/README.md no longer quotes the base path it explains');
    assert.ok(
      (await stat(path.join(ROOT, 'website', quoted[2]))).isFile(),
      `the README cites ${quoted[2]}, which the site does not have`,
    );
    assert.match(vite, new RegExp(`base: '${quoted[1]}'`, 'u'),
      `the README says the base is '${quoted[1]}' and the config says otherwise`);
    // And what the bundle holds. The build notes said the documentation was inlined into it, so
    // that moving between pages was instant at the cost of a larger first download, which was a
    // site long gone: App.jsx renders the landing page alone, and no documentation page loads it.
    assert.doesNotMatch(await read('website/src/App.jsx'), /from '[^']*(?:content|docs)[^']*'|import\.meta\.glob/u,
      'App.jsx imports the documentation again, so the build notes below are wrong the other way');
    const buildNotes = /## Notes on the build\n([\s\S]*?)\n## /u.exec(await read('website/README.md'));
    assert.ok(buildNotes, 'website/README.md has no notes on the build to check');
    assert.match(buildNotes[1].replace(/\s+/gu, ' '), /bundle is the landing page and nothing else/u,
      'the build notes describe a bundle that carries the documentation, which it has not for a long time');

    const design = (await read('website/README.md')).replace(/\s+/gu, ' ');
    assert.match(design, /collapses to static under `prefers-reduced-motion: reduce`/u,
      'website/README.md no longer promises the motion collapses');
    assert.match(await read('website/src/styles.css'),
      /@media \(prefers-reduced-motion: reduce\)/u,
      'the stylesheet has no reduced-motion rule, and the README promises one');

    const ignoring = [];
    const frozen = [];
    const serverBlind = [];
    let animated = 0;
    for (const name of await readdir(path.join(ROOT, 'website/src/components'))) {
      if (!name.endsWith('.jsx')) continue;
      const source = await read(path.join('website/src/components', name));
      if (!/from 'motion\/react'|requestAnimationFrame/u.test(source)) continue;
      animated++;
      if (!/useReducedMotion/u.test(source)) ignoring.push(name);
      // And asking the hook that keeps answering. motion's reads the setting once, at mount, so
      // switched on mid-visit it hid the pause button and left everything it pauses moving.
      if (/import \{[^}]*\buseReducedMotion\b[^}]*\} from 'motion\/react'/u.test(source)) {
        frozen.push(name);
      }
      // Nor may the answer decide `initial`, which the server renders without it: on a reduced-motion
      // device the figure's real samples hydrated at the server's hidden style and stayed there.
      if (/\binitial=\{[^}]*\breduced\b/u.test(source)) serverBlind.push(name);
    }
    assert.ok(animated >= 5, `only ${animated} components were read for motion`);
    assert.deepEqual(ignoring, [],
      `these animate and never ask whether the reader wants it: ${ignoring.join(', ')}`);
    assert.deepEqual(frozen, [],
      `these ask motion, which never hears the setting change: ${frozen.join(', ')}`);
    assert.deepEqual(serverBlind, [],
      `these let the setting decide \`initial\`, which the server writes without it: ${serverBlind}`);

    const runs = /node-version: \[([^\]]+)\]/u.exec(await read('.github/workflows/ci.yml'));
    assert.ok(runs, 'the CI matrix no longer lists the Node versions it runs');
    const listed = runs[1].split(',').map((value) => value.trim());
    assert.ok(
      page.includes(`which is ${listed.slice(0, -1).join(', ')} and ${listed.at(-1)}`),
      `api.md does not say require() is verified on ${listed.join(', ')}`,
    );

    const build = path.join(ROOT, 'dist/index.js');
    const wanted = ['convert', 'EdfFile', 'parseHeader'];
    for (const how of [
      `const m = require(${JSON.stringify(build)});`,
      `const m = await import(${JSON.stringify(build)});`,
    ]) {
      const script = `${how}\nfor (const name of ${JSON.stringify(wanted)}) {\n` +
        '  if (typeof m[name] !== "function") { console.error(name); process.exit(1); }\n}\n';
      const ran = await run(process.execPath, ['--input-type=module', '-e',
        how.startsWith('const m = await') ? script : `const { createRequire } = await import('node:module');
const require = createRequire(${JSON.stringify(path.join(ROOT, 'test/'))});
${script}`,
      ]).catch((error) => error);
      assert.ok(
        ran.code === undefined || ran.code === 0,
        `${how.slice(0, 24)}… does not give the package's exports:\n` +
          String(ran.stderr ?? ran).slice(0, 400),
      );
    }

    // And the property the first of those rests on, in the code that ships.
    const offenders = [];
    for (const name of await readdir(path.join(ROOT, 'dist'), { recursive: true })) {
      if (!name.endsWith('.js')) continue;
      const code = await read(path.join('dist', name));
      if (/^await\s|\bfor await\s*\(/mu.test(code.replace(/^ +.*$/gmu, ''))) offenders.push(name);
    }
    assert.deepEqual(offenders, [],
      `api.md says nothing here has top-level await, and these do: ${offenders.join(', ')}`);

    /*
      And the other claim in that paragraph about the published types.

      "TypeScript declarations ship with the package, so `import type` works without installing
      anything else — including `@types/node`, which the declarations deliberately avoid
      needing. Raw bytes are typed as `Uint8Array` rather than `Buffer` for that reason."

      `@types/node` is a devDependency here, so every declaration compiles against it whether
      or not it needs it, and nothing would have said so: a `Buffer` or a `NodeJS.` in an
      emitted `.d.ts` costs a consumer a dependency they were promised they would not need, and
      the error they get names a type rather than a package. The second sentence is the rule
      that keeps the first true, and it is checkable on the files that ship.
    */
    assert.match(page, /which the declarations deliberately avoid needing/u,
      'api.md no longer claims the declarations need no @types/node');
    /*
      Comments out first, which the first version of this did not do and was wrong about.

      `dist/edf/bytes.d.ts` names `Buffer` four times, all of them in the docstring explaining
      why the file does not use it — "written against `Uint8Array` rather than `Buffer`",
      "verified byte-for-byte against `Buffer.toString('latin1')`". A matcher that reads prose
      as a type declaration reports the comment that keeps the claim true as the thing
      breaking it.
    */
    const typed = [];
    for (const name of await readdir(path.join(ROOT, 'dist'), { recursive: true })) {
      if (!name.endsWith('.d.ts')) continue;
      const declarations = (await read(path.join('dist', name)))
        .replace(/\/\*[\s\S]*?\*\//gu, '')
        .replace(/\/\/[^\n]*/gu, '');
      for (const [, type] of declarations.matchAll(/\b(Buffer|NodeJS\.\w+)\b/gu)) {
        typed.push(`${name}: ${type}`);
      }
    }
    assert.deepEqual(typed, [],
      `these declarations need @types/node, which api.md says they avoid: ${typed.join(', ')}`);
  });

  it('runs the dumper it prints, and gets what the checked-in one gets', async () => {
    /*
      The correctness page tells a reader how to reproduce claim 1 themselves: save this
      `dump-doubles.mjs`, run it on a channel, read the same channel with pyEDFlib, compare the
      uint64 views. It is the one recipe on any page whose whole purpose is that somebody else
      can check the project's headline claim without taking it on trust — and nothing ran it.
      `EdfFile.open`, `dataSignals`, `makeScaler`, `readRecords`, `sampleAt`, `batch.recordCount`
      and `signal.samplesPerRecord` all appear in it, and a change to any of them would leave
      the instructions broken with no test to say so.

      The page also claims the printed dumper and `test/crossvalidate/dump-doubles.mjs` are "the
      same code", differing only in that the checked-in one does every channel at once. That is
      checked here by running both and requiring the same bytes.

      One rewrite before running: the recipe imports from `edf2csv`, as a reader who ran
      `npm install edf2csv` would, and here it imports the build under test. Nothing else about
      it is touched — the arithmetic, the traversal and the order the samples are written in are
      exactly what the page prints.
    */
    const page = await read('website/content/correctness.md');
    const block = /Save this as `dump-doubles\.mjs`:\s*\n```js\n([\s\S]*?)```/u.exec(page);
    assert.ok(block, 'the dumper recipe is gone from the correctness page');
    const recipe = block[1];
    assert.match(recipe, /from 'edf2csv'/u, 'the recipe no longer imports the published package');

    const work = await mkdtemp(path.join(tmpdir(), 'edf2csv-dumper-'));
    try {
      const script = path.join(work, 'dump-doubles.mjs');
      await writeFile(
        script,
        recipe.replace("from 'edf2csv'", `from ${JSON.stringify(path.join(ROOT, 'dist/index.js'))}`),
      );
      const recording = path.join(ROOT, 'test/fixtures/generated/magnetometer.edf');
      const printed = path.join(work, 'printed.f64');
      const ran = await run(process.execPath, [script, recording, '0', printed]);
      assert.match(ran.stdout, /samples from ".*" -> /u, ran.stdout);

      const together = path.join(work, 'together');
      await run(process.execPath, [path.join(ROOT, 'test/crossvalidate/dump-doubles.mjs'), recording, together]);
      const channels = JSON.parse(await readFile(path.join(together, 'channels.json'), 'utf8'));
      assert.ok(channels.length > 0, 'the checked-in dumper wrote no channels');

      const mine = await readFile(printed);
      const theirs = await readFile(path.join(together, channels[0].file));
      assert.ok(mine.length > 0, 'the printed dumper wrote nothing');
      assert.deepEqual(
        [...new Float64Array(mine.buffer, mine.byteOffset, mine.length / 8)],
        [...new Float64Array(theirs.buffer, theirs.byteOffset, theirs.length / 8)],
        'the dumper the page prints and the one it says is the same code disagree',
      );
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  });

  it('states what the bit-for-bit claim rests on', async () => {
    /*
      "The physical values edf2csv computes match the values a reference implementation
      computes, to the last bit" is the claim this project leads with, and it is true where the
      two implementations read the same four calibration numbers out of the header. They do not
      always: a physical bound of `-1e-99` fits in the eight characters the format gives it, and
      pyEDFlib reads that four ulps below the correctly rounded double while this tool reads the
      nearest one — so the values computed from it differ in their last bits over a decimal
      string, not over the formula.

      The condition belongs beside the claim, which is the rule 0.7.132 and 0.7.133 set for the
      two claims on this page that were stated without the conditions the source states beside
      the arithmetic.

      Held to the claim's own words rather than to a sentence: the page must say the agreement
      is about the arithmetic only where both read the header alike, and must say what settles
      it when they do not.
    */
    const page = await read('website/content/correctness.md');
    const claim = /\*\*The arithmetic is right\.\*\*[\s\S]*?(?=\n\d\. \*\*)/u.exec(page);
    assert.ok(claim, 'the arithmetic claim is gone from the correctness page');
    assert.match(claim[0], /to the last bit/u, 'the claim no longer states its unit');
    for (const [what, pattern] of [
      ['the condition', /read those fields the same way|read the header alike/u],
      ['the case that breaks it', /1e-99/u],
      ['what settles it', /the file's own text settles it/u],
    ]) {
      assert.match(claim[0], pattern, `the claim does not state ${what}`);
    }
  });

  it('reads a workflow input through the environment, never into the script', async () => {
    /*
      `${{ inputs.seed }}` written into a `run:` line is substituted by the runner before the
      shell is started, so whatever the dispatch carried becomes part of the script rather than
      an argument to it. The fix is the one `publish.yml` already uses for both of its inputs —
      bind it with `env:` and read `"$NAME"` — and `fuzz.yml` was the one workflow that did not,
      interpolating the seed a dispatch may supply straight into the line that exports it.

      Read as text rather than as YAML, because there is no YAML parser here and the thing being
      looked for is lexical: an expression inside a `run:` block. `github.*` contexts a
      contributor can write — a branch name, a pull request title — belong on the same list, and
      none is used today.
    */
    const workflows = (await readdir(path.join(ROOT, '.github/workflows'))).sort();
    assert.ok(workflows.length >= 4, `expected the workflows, found ${workflows.length}`);
    const injected = [];
    let steps = 0;
    for (const file of workflows) {
      const lines = (await read(path.join('.github/workflows', file))).split('\n');
      let inRun = false;
      let indent = 0;
      lines.forEach((line, i) => {
        const opens = /^(\s*)(?:- name:.*\n)?\s*run:\s*(\|)?\s*$/u.exec(line)
          ?? /^(\s*)run:\s*(\|)?/u.exec(line);
        if (opens) {
          inRun = true;
          indent = opens[1].length;
          steps++;
        } else if (inRun && line.trim() !== '' && (line.length - line.trimStart().length) <= indent) {
          inRun = false;
        }
        if (!inRun) return;
        if (/\$\{\{\s*(?:inputs|github\.event|github\.head_ref)/u.test(line)) {
          injected.push(`${file}:${i + 1}: ${line.trim().slice(0, 80)}`);
        }
      });
    }
    assert.ok(steps >= 10, `expected several run: steps to read, found ${steps}`);

    /*
      And the claim ci.yml makes about all four of them.

      "Every job carries a `timeout-minutes`, here and in the other three workflows. GitHub's
      default is 360, so anything that hangs — an `npm ci` waiting on a registry that stopped
      answering, a sweep that loops on an input it cannot finish — holds a runner for six
      hours before anyone is told, and the matrix below is three of them at once."

      That is an exhaustive statement about four files, written in one of them. A job added
      without the line does not fail, does not warn, and is indistinguishable from a job that
      is merely slow until six hours have gone. Every one has it today and nothing said so.

      Read as text, like the injection check above, because there is no YAML parser here: a
      job is a key indented two spaces under `jobs:`, and its `timeout-minutes` is a key
      indented four within it.
    */
    const timeouts = [];
    let jobs = 0;
    for (const file of workflows) {
      const lines = (await read(path.join('.github/workflows', file))).split('\n');
      const start = lines.findIndex((line) => /^jobs:\s*$/u.test(line));
      assert.notEqual(start, -1, `${file} declares no jobs`);
      for (let i = start + 1; i < lines.length; i++) {
        const name = /^ {2}([A-Za-z][\w-]*):\s*$/u.exec(lines[i]);
        if (!name) continue;
        jobs++;
        const body = [];
        for (let j = i + 1; j < lines.length && !/^ {2}[A-Za-z]/u.test(lines[j]); j++) body.push(lines[j]);
        if (!body.some((line) => /^ {4}timeout-minutes:\s*\d+/u.test(line))) {
          timeouts.push(`${file}: job "${name[1]}"`);
        }
      }
    }
    assert.ok(jobs >= 7, `only ${jobs} jobs were found across ${workflows.length} workflows`);
    assert.deepEqual(timeouts, [],
      `these jobs have no timeout, so GitHub gives them six hours:\n  ${timeouts.join('\n  ')}`);

    /*
      And the pinning that `publish.yml` says its provenance rests on.

      "Actions are pinned by commit SHA rather than by tag, and it matters most here. This job
      publishes with npm provenance — an attestation that the tarball was built by this
      workflow, from this repository, at this commit. A tag is a mutable pointer: `@v4` is
      whatever `v4` names on the day it runs, so the workflow being attested to could change
      under the attestation."

      Every `uses:` in every workflow is a forty-character SHA today, with the readable version
      in a trailing comment. One written `@v4` instead would not fail anything: the workflow
      runs, the publish succeeds, the attestation is still produced — and it now attests to a
      build whose steps someone else can change without touching this repository. That is the
      failure the paragraph describes, and it is the one kind this project cannot detect after
      the fact.

      The comment is checked too. `# v4` beside a SHA is the only thing that makes the pin
      readable, and a pin with nothing beside it is a forty-character string nobody will ever
      update on purpose.
    */
    const pins = [];
    const kinds = new Set();
    const usingActions = new Set();
    let actions = 0;
    for (const file of workflows) {
      for (const [, ref, trailing] of (await read(path.join('.github/workflows', file)))
        .matchAll(/uses:\s*([^\s#]+)([^\n]*)/gu)) {
        actions++;
        kinds.add(ref.split('@')[0].split('/').at(-1));
        usingActions.add(file);
        const [, at] = /@(.+)$/u.exec(ref) ?? [];
        if (!/^[0-9a-f]{40}$/u.test(at ?? '')) {
          pins.push(`${file}: ${ref} is pinned by name, not by commit`);
        } else if (!/#\s*\S/u.test(trailing)) {
          pins.push(`${file}: ${ref.split('@')[0]} is pinned by SHA with nothing saying which version`);
        }
      }
    }
    assert.ok(actions >= 5, `only ${actions} actions were found across the workflows`);
    assert.deepEqual(pins, [], pins.join('\n'));

    /*
      And `dependabot.yml`'s inventory of what it is watching, which is the only place the
      coverage is written down and the thing anyone reads to decide whether a new workflow is
      already accounted for.

      It is wrong twice, and it disagrees with itself. Its opening paragraph lists the surface
      and ends "every workflow pins actions by major tag" — they are pinned by commit SHA, as
      the comment forty lines below it says and the check above proves. Its last comment names
      "checkout, setup-node and setup-python, in three workflows"; there are four, and both
      checkout and setup-node are in all of them.

      Neither sentence is load-bearing on its own — the `github-actions` entry watches the
      whole repository whatever the comment says. What they decide is whether the next person
      adding a workflow believes it is already covered, and whether anyone rewriting the pins
      believes a tag is the form this repository uses.

      Held to the workflows rather than to a list: every action actually used has to be named,
      and the count has to be the number of workflows that use one.
    */
    const bot = await read('.github/dependabot.yml');
    const unnamed = [...kinds].filter((kind) => !bot.includes(kind)).sort();
    assert.deepEqual(unnamed, [],
      `dependabot.yml says which actions it watches and does not name ${unnamed.join(', ')}`);
    const spread = /across (\w+) workflows/u.exec(bot);
    assert.equal(spread?.[1], ['', 'one', 'two', 'three', 'four', 'five', 'six'][usingActions.size],
      `dependabot.yml puts those actions across "${spread?.[1]}" workflows, and ` +
        `${usingActions.size} of them use one`);

    /*
      And how often the two scheduled jobs actually run, which four files state and none read.

      `crossvalidate.yml`: "Weekly rather than per-push, because what it guards against is
      drift in the arithmetic or in pyEDFlib itself, neither of which moves at the speed of a
      commit." `fuzz.yml`: "Weekly and on its own." `ci.yml`: "`crossvalidate` is the exception
      and has its own weekly workflow." CONTRIBUTING.md: "A weekly job runs the two that
      generate their own inputs."

      Two cron expressions underneath all four, and one character between weekly and daily.
      Turn `0 7 * * 2` into `0 7 * * *` and a sixty-minute fuzz job runs every morning — the
      failure mode dependabot.yml's own comment is written about, "a pull request every morning
      until it gets turned off" — while every one of those four sentences still reads weekly.
      It fails in the quiet direction too: a schedule narrowed to a day of the month would run
      monthly under four statements promising a week.

      Read off the cron rather than asserted: whatever cadence the expression describes is the
      word the file has to use. `dependabot.yml` is excluded because its schedule is a
      `package-ecosystem` key with its own `interval:`, not a cron, and it says `weekly` there
      in the only words that field accepts.
    */
    const cadenceOf = (expr) => {
      const [, , dayOfMonth, month, dayOfWeek] = expr.trim().split(/\s+/u);
      if (dayOfMonth !== '*' || month !== '*') return null;
      if (/^[0-6]$/u.test(dayOfWeek)) return 'weekly';
      return dayOfWeek === '*' ? 'daily' : null;
    };
    const cadences = new Set();
    for (const file of workflows) {
      const text = await read(path.join('.github/workflows', file));
      const cron = /-\s*cron:\s*'([^']+)'/u.exec(text);
      if (!cron) continue;
      const cadence = cadenceOf(cron[1]);
      assert.ok(cadence,
        `${file} runs on "${cron[1]}", which is neither weekly nor daily, and its comment ` +
          'describes a cadence');
      assert.match(text, new RegExp(cadence, 'iu'),
        `${file} is scheduled ${cadence} and does not say so`);
      cadences.add(cadence);
    }
    assert.equal(cadences.size, 1,
      `the scheduled workflows run at ${cadences.size} different cadences, so the files that ` +
        'describe them in one word cannot all be right');
    const [cadence] = [...cadences];
    for (const [where, text] of [
      ['ci.yml', await read('.github/workflows/ci.yml')],
      ['CONTRIBUTING.md', await read('CONTRIBUTING.md')],
    ]) {
      // `[\s#]+`, not `\s+`: ci.yml wraps this sentence, and a wrapped YAML comment puts a
      // `#` between the two words.
      assert.match(text, new RegExp(`${cadence}[\\s#]+(?:job|workflow)`, 'iu'),
        `${where} describes the scheduled sweeps and does not call them ${cadence}`);
    }
    assert.deepEqual(
      injected,
      [],
      `a workflow input is expanded inside a script:\n${injected.join('\n')}`,
    );
    // And the detector still recognises one, so a reworded matcher fails rather than going
    // quiet — the same rule 0.9.59 to 0.9.61 gave the other checks whose result is an absence.
    const specimen = '        run: echo "SEED=${{ inputs.seed }}" >> "$GITHUB_ENV"';
    assert.match(
      specimen,
      /\$\{\{\s*(?:inputs|github\.event|github\.head_ref)/u,
      'this check no longer recognises an input inside a script',
    );
    assert.match(specimen, /^\s*run:\s/u, 'nor the line that opens one');
  });

  it('names every field of a bug report that can carry a person', async () => {
    /*
      The bug template asks for `--info --json`, because a header is what almost every
      question here turns on and the recording itself usually cannot be shared — EDF keeps
      patient identifiers in the header in plain text. So it tells the reporter what to
      scrub, and then tells them when they are done:

          It also carries `patient_id` and `recording_id`, which often hold a name and a
          date of birth. Replace them before posting; nothing else in the document
          identifies anyone.

      The document carries a third one. `path` is the argument as it was typed, and a
      recording is very often reached by a path that names the person
      — `/data/patients/SMITH_J/night-01.edf` — or, on any laptop, by one that names the
      operator: `C:\Users\jane.doe\...`. A reporter who scrubs the two fields the sentence
      names and posts has been told, by the project, that what is left is safe.

      So this plants a name in the three places a recording can carry one — the file's path,
      `patient_id` and `recording_id` — and requires the template to name every field it
      comes back out of. Driven by a specimen rather than a list: a field added later that
      echoes header text is caught the day it is added, which is the only way a sentence
      ending "nothing else" can stay true.

      Labels are deliberately not planted. A channel label is free text and reaches the CSV
      verbatim, but it is a montage position rather than a person, and demanding the template
      name it would be asking a privacy notice to list every string in the file.
    */
    const { mkdtemp, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { writeEdf } = await import('./fixtures/edf-writer.mjs');
    const PLANTED = 'Wilhelmina-Fairweather';
    const base = await mkdtemp(path.join(tmpdir(), 'edf2csv-report-'));
    let carrying;
    try {
      const recording = path.join(base, `${PLANTED}.edf`);
      writeEdf({
        path: recording,
        patient: PLANTED,
        recording: `Startdate 01-JAN-1985 ${PLANTED} X X`,
        numRecords: 1,
        recordDuration: 1,
        signals: [{
          label: 'ch1', dimension: 'uV',
          physMin: -1, physMax: 1, digMin: -1, digMax: 1,
          samplesPerRecord: 1, gen: () => 0,
        }],
      });
      const doc = JSON.parse(
        (await run(process.execPath, [CLI, recording, '--info', '--json'])).stdout,
      );
      const found = new Set();
      const walk = (node, key) => {
        if (typeof node === 'string') {
          if (node.includes(PLANTED)) found.add(key);
        } else if (Array.isArray(node)) for (const item of node) walk(item, key);
        else if (node && typeof node === 'object') {
          for (const [name, value] of Object.entries(node)) walk(value, name);
        }
      };
      walk(doc);
      carrying = [...found].sort();
    } finally {
      await rm(base, { recursive: true, force: true });
    }

    assert.ok(carrying.includes('patient_id') && carrying.includes('recording_id'),
      `the planted name did not reach the header fields: ${carrying.join(', ')}`);
    const template = await read('.github/ISSUE_TEMPLATE/bug.yml');
    const unnamed = carrying.filter((field) => !template.includes(`\`${field}\``));
    assert.deepEqual(unnamed, [],
      'the bug template tells a reporter what to replace and says nothing else in the ' +
        `document identifies anyone, and these also carry one: ${unnamed.join(', ')}`);
  });

  it('runs every sweep it offers as evidence', async () => {
    /*
      A sweep nobody runs is a claim nobody checks. `npm test` covers the suite and not the
      harnesses, which is why 0.6.58 gave them a CI job of their own — and then 0.7.9 added
      `npm run terminal`, wrote it up on the correctness page as the tenth claim, and did not
      wire it in. It sat unrun for three releases, guarding the one surface that had already
      produced two defects precisely because nothing exercised it.

      The workflow comment counts them too, and said seven while the page named eight. Same
      failure as the claims heading below: a number in prose that the thing it describes has
      outgrown.
    */
    const page = await read('website/content/correctness.md');
    /*
      And what the page says a sweep does when it cannot run, against what it does.

      The terminal sweep borrows a pseudo terminal from python3, and the page described it as
      reporting that it checked nothing "rather than failing a machine without it" — which was
      true until 0.9.57 gave it the exit code this repository uses for "did not run". A page
      that describes the old behaviour of a check is worse than one that describes none: it is
      the page a reader consults to decide whether a green run means anything.
    */
    const sweep = await read('test/fuzz/terminal.mjs');
    const exits = /process\.exit\((\d)\);/u.exec(sweep.slice(sweep.indexOf('havePython()')));
    assert.ok(exits, 'the terminal sweep no longer exits on a missing python3');
    assert.equal(exits[1], '2', 'it exits something other than 2 where python3 is missing');
    assert.match(
      page,
      /pty` module; where that is unavailable it says it checked nothing and exits 2/u,
      'the page describes what the terminal sweep does without python3 differently',
    );

    /*
      And the other sweep that can decline to run, which the same page got backwards.

      The sentence above states the convention: 2 "is the answer every sweep here gives to
      'did not run' — a status meaning that must not be the status meaning 'agreed'". Eleven
      lines below it, about the cross-check: "Without pyEDFlib installed it says so and exits
      0 rather than pretending to have checked anything."

      Zero *is* the status meaning agreed. `compare.py` raises `SystemExit(2)`, and
      `crossvalidate.yml` exists because of it — "a check whose entire value is that it
      compares against an independent implementation must not skip itself when that
      implementation fails to install: a green tick meaning 'pip was unhappy' is worse than no
      tick." The page describing that check told a reader the opposite, on the page they
      consult to decide what a green run means.

      Measured, not read: the import is forced to fail with a stub package ahead of the real
      one on `PYTHONPATH`, so this answers the same on a machine with pyEDFlib installed and
      on one without. Then every statement the page makes about a sweep that could not run has
      to be the number the convention sentence itself names.
    */
    const blocked = await mkdtemp(path.join(tmpdir(), 'edf2csv-nopyedflib-'));
    try {
      await mkdir(path.join(blocked, 'pyedflib'));
      await writeFile(path.join(blocked, 'pyedflib/__init__.py'),
        "raise ImportError('blocked, to check what the cross-check does without it')\n");
      const declined = await run('python3', [path.join(ROOT, 'test/crossvalidate/compare.py')], {
        cwd: blocked,
        env: { ...process.env, PYTHONPATH: blocked },
      }).catch((error) => error);
      assert.match(declined.stdout ?? '', /did not run/u,
        'the cross-check no longer says it did not run when pyEDFlib is missing');

      const convention = /exits (\d), which since [\d.]+ is the answer every sweep here gives/u
        .exec(page);
      assert.ok(convention, 'the page no longer states the convention for "did not run"');
      assert.equal(String(declined.code ?? 0), convention[1],
        `the cross-check exits ${declined.code ?? 0} without pyEDFlib and the page's ` +
          `convention is ${convention[1]}`);

      for (const pattern of [
        /Without pyEDFlib installed it says so and exits (\d)/u,
        /A sweep that cannot run at all exits (\d)/u,
      ]) {
        const says = pattern.exec(page);
        assert.ok(says, `the page no longer says ${pattern.source}`);
        assert.equal(says[1], convention[1],
          `the page says a sweep that did not run exits ${says[1]}, and its own convention ` +
            `is ${convention[1]}`);
      }
    } finally {
      await rm(blocked, { recursive: true, force: true });
    }

    const workflows = await readdir(path.join(ROOT, '.github/workflows'));
    let yaml = '';
    for (const file of workflows) yaml += await read(path.join('.github/workflows', file));

    // Housekeeping, not evidence: these support a sweep rather than being one.
    const support = new Set(['build', 'fixtures', 'clean', 'prepare']);
    const named = [...new Set([...page.matchAll(/npm run ([a-z:]+)/gu)].map((m) => m[1]))]
      .filter((name) => !support.has(name))
      .sort();
    assert.ok(named.length >= 8, `expected the sweeps to still be named, found ${named.length}`);

    const scripts = JSON.parse(await read('package.json')).scripts;
    const unrun = named.filter((name) => {
      if (yaml.includes(`npm run ${name}`)) return false;
      // The job steps invoke the harness directly so a failure names the invariant, not the
      // script, so the script's own command line is what has to be looked for.
      const direct = /node (test\/\S+\.mjs)/u.exec(scripts[name] ?? '');
      return !(direct && yaml.includes(direct[1]));
    });
    assert.deepEqual(unrun, [], `named as evidence but no workflow runs ${unrun.join(', ')}`);

    // And the count the workflow states about itself.
    const words = { two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9,
      ten: 10, eleven: 11, twelve: 12 };
    const stated = /names (\w+) sweeps as how this project knows/u.exec(yaml);
    assert.ok(stated, 'the sweeps comment is gone or reworded');
    assert.equal(
      words[stated[1]],
      named.length,
      `the workflow says ${stated[1]} sweeps and the page names ${named.length}: ${named.join(', ')}`,
    );

    /*
      And the sentence one line under it, which was reading seven of eight while the one above
      was corrected to nine — both halves of its arithmetic stale, in the file this very test
      was written to hold to the page. A number in a comment that nothing reads is the failure
      this test exists for, and it was sitting inside the comment it was checking.
    */
    const runsHere = /(\w+) of the (\w+) run here/u.exec(yaml);
    assert.ok(runsHere, 'the "N of the M run here" sentence is gone or reworded');
    assert.equal(words[runsHere[2].toLowerCase()], named.length, `it says "of the ${runsHere[2]}"`);

    /*
      And CONTRIBUTING.md, which the first version of this test did not look at — so the very
      omission it was written for was still sitting in a third file when it went green. It is
      the list a contributor actually runs before opening a pull request; a sweep missing from
      it is a sweep nobody outside CI ever runs.
    */
    const contributing = await read('CONTRIBUTING.md');
    const listed = [...contributing.matchAll(/^npm run ([a-z:]+)/gmu)].map((m) => m[1]).sort();
    assert.deepEqual(
      named.filter((name) => !listed.includes(name)),
      [],
      `named as evidence but absent from CONTRIBUTING.md: ${named.filter((n) => !listed.includes(n)).join(', ')}`,
    );

    const howMany = /The (\w+) sweeps are separate/u.exec(contributing);
    assert.ok(howMany, 'the sweeps paragraph in CONTRIBUTING.md is gone or reworded');
    assert.equal(words[howMany[1]], named.length, `CONTRIBUTING.md says ${howMany[1]} sweeps`);

    /*
      "CI runs the first N on every push" — a claim about this list's order, so it is checked
      against the workflow rather than against the count. Everything before crossvalidate runs
      on push; crossvalidate needs pyEDFlib and has its own weekly job.
    */
    const onPush = /CI runs the first (\w+) on every push/u.exec(contributing);
    assert.ok(onPush, 'the "CI runs the first N" sentence is gone or reworded');
    const pushJob = yaml.slice(yaml.indexOf('  sweeps:'), yaml.indexOf('  tarball:'));
    const runOnPush = named.filter((name) => {
      const direct = /node (test\/\S+\.mjs)/u.exec(scripts[name] ?? '');
      return pushJob.includes(`npm run ${name}`) || (direct && pushJob.includes(direct[1]));
    });
    assert.equal(
      words[onPush[1]],
      runOnPush.length,
      `CONTRIBUTING.md says CI runs the first ${onPush[1]}; the sweeps job runs ${runOnPush.length}`,
    );
    /*
      And the third count in the same file, at the top of it.

      The concurrency comment explains what a superseded run is wasting — "three Node versions
      of the suite plus seven sweeps" — and it was seven when it was written. 0.7.87 corrected
      the two numbers in the comment above the `sweeps` job and left this one, thirty lines
      up, saying a third thing. Every count of the sweeps in this file is read now.
    */
    const wasting = /plus (\w+) sweeps, all proving things/u.exec(yaml);
    assert.ok(wasting, 'the concurrency comment is gone or reworded');
    assert.equal(
      words[wasting[1].toLowerCase()],
      runOnPush.length,
      `the concurrency comment says ${wasting[1]} sweeps; the job runs ${runOnPush.length}`,
    );

    // The workflow's own half of that same claim; see the comment beside `runsHere` above.
    assert.equal(
      words[runsHere[1].toLowerCase()],
      runOnPush.length,
      `the workflow says ${runsHere[1]} run here; the sweeps job runs ${runOnPush.length}`,
    );

    /*
      And the other number in that sentence, which has been sitting beside a checked one.

      "three Node versions of the suite plus eight sweeps" — the eight has been held to the
      job since 0.7.87, and the comment above this check ends "every count of the sweeps in
      this file is read now". That was true and it was half the sentence. The three is the
      matrix, said again twenty lines down in the timeout comment: "the matrix below is three
      of them at once", which is the whole reason a hung job there is three runners and not
      one.

      Add a Node version — the thing that actually happens to this file, four times so far —
      and both sentences understate what a superseded run is burning and what the timeout is
      reasoning about, in the one file whose numbers this test exists to keep honest.

      The matrix's membership is checked twice elsewhere, against `engines` for its floor and
      against api.md for its contents. Neither reads how many there are.
    */
    const matrix = /node-version: \[([^\]]+)\]/u.exec(yaml);
    assert.ok(matrix, 'ci.yml no longer lists the Node versions it runs');
    const running = matrix[1].split(',').length;
    for (const [what, pattern] of [
      ['the concurrency comment', /(\w+) Node versions of the suite/u],
      ['the timeout comment', /the matrix below is (\w+) of them/u],
    ]) {
      const says = pattern.exec(yaml);
      assert.ok(says, `${what} no longer says how many Node versions the matrix runs`);
      assert.equal(words[says[1].toLowerCase()], running,
        `${what} says ${says[1]} Node versions; the matrix runs ${running}`);
    }

    /*
      And the weekly job, whose entire justification is a number it spells out.

      `fuzz.yml` exists because the sweeps in CI run at a fixed seed: "`npm run fuzz` corrupts
      the same 300 recordings on every push, so once it has passed it can only fail again if
      the code changes under it." Three hundred is `DEFAULT_FILES` in `mutate.mjs`, written
      out again here — and 0.10.11 is the release that went and replaced the *other* literal
      300 in that same sweep with the constant. It did not look in the workflow the constant
      is the premise of.

      Three things, all of which go quiet rather than fail:

      - the corpus size, against the constant the sweep actually defaults to;
      - "at several times the size", against what the steps pass — a job that stopped being
        bigger than the push would be a weekly run that finds nothing new, and would still be
        green every Tuesday;
      - the count in "`npm run fuzz -- <seed> 2000` runs exactly the same files on anybody's
        machine", against the count the step runs. That sentence is the whole reproduction
        path for a failure this job reports, and a reproduction that quietly runs a different
        corpus is worse than none: the bug does not come back and the report is closed.
    */
    const fuzzYaml = await read('.github/workflows/fuzz.yml');
    const corpus = /corrupts the same ([\d,]+) recordings/u.exec(fuzzYaml);
    assert.ok(corpus, 'fuzz.yml no longer says how big the corpus on every push is');
    const defaults = {};
    const bigger = [];
    for (const [, script, count] of fuzzYaml.matchAll(/node (test\/fuzz\/[\w.]+\.mjs) "\$SEED" (\d+)/gu)) {
      const fallback = /export const DEFAULT_\w+ = (\d+);/u.exec(await read(script));
      assert.ok(fallback, `${script} no longer exports the size it defaults to`);
      defaults[script] = Number(fallback[1]);
      if (Number(count) <= defaults[script]) {
        bigger.push(`${script}: the weekly job runs ${count}, which is not more than its ` +
          `default of ${defaults[script]}`);
      }
    }
    assert.equal(Object.keys(defaults).length, 2,
      'the weekly job no longer runs the two sweeps that generate their own inputs');
    assert.deepEqual(bigger, [], bigger.join('\n'));
    assert.equal(Number(corpus[1].replaceAll(',', '')), defaults['test/fuzz/mutate.mjs'],
      `fuzz.yml says a push corrupts ${corpus[1]} recordings`);
    const reproduce = /npm run fuzz -- <seed> (\d+)/u.exec(fuzzYaml);
    assert.ok(reproduce, 'fuzz.yml no longer says how to reproduce a failure it reports');
    const ran = /node test\/fuzz\/mutate\.mjs "\$SEED" (\d+)/u.exec(fuzzYaml);
    assert.equal(reproduce[1], ran[1],
      `fuzz.yml reports ${ran[1]} recordings and tells you to reproduce with ${reproduce[1]}`);
  });

  it('crosses the estimate sweep with every option that changes what is written', async () => {
    /*
      Claim 5 said the byte count is verified "across every fixture crossed with every option
      combination", and the sweep crossed eight sets that did not include `--bom`. That flag
      has its own arm of the byte arithmetic — three bytes per file, added once per table —
      and nothing exercised it, under a sentence saying everything was.

      Three bytes is exactly the size that hides: a one-row conversion is a few dozen bytes,
      so three unaccounted for is the difference between an estimate that holds and one that
      reads under, which is the single direction this claim promises it never goes.

      Checked against the flags rather than against a number, since the point is coverage.

      Read from the CLI's own option table rather than from a list written out here, which is
      the correction this test needed itself. It named six flags and passed while `--channels`
      went uncrossed — the option that decides which signal files exist at all, since removing
      a rate from the conversion removes its file — and `--end`, which resolves its bound by
      different arithmetic from the `--duration` beside it. A hand-kept list of flag names is
      the thing `OPTIONS` in cli.ts already has a comment about: it is a copy, and it will be
      missing the next one. Derived, a new flag fails this until somebody classifies it.
    */
    const sweep = await read('test/fuzz/estimate.mjs');
    const crossed = new Set([...sweep.matchAll(/'(--[a-z-]+)'/gu)].map((m) => m[1]));

    // Every option that cannot change a signal file's bytes, and why it cannot. Anything not
    // here has to be crossed.
    const notAboutSignalBytes = {
      '--info': 'is the estimate itself',
      '--out': 'names the destination, not what goes in it',
      '--annotations-only': 'leaves no signal files, and signal bytes are what this is about',
      '--checksum': 'adds a field to metadata.json, which the estimate does not cover',
      '--jobs': 'converts several recordings at once and changes none of them',
      '--force': 'decides whether an existing directory may be written into',
      '--quiet': 'changes what is printed',
      '--json': 'changes the shape of what is printed',
      '--strict': 'changes the exit code',
      '--stdout': 'writes no directory to measure',
      '--help': 'prints instead of converting',
      '--version': 'prints instead of converting',
    };

    const source = await read('src/cli.ts');
    const table = source.slice(
      source.indexOf('const OPTIONS = {'),
      source.indexOf('} as const;', source.indexOf('const OPTIONS = {')),
    );
    const declared = [...table.matchAll(/^ {2}'?([a-z-]+)'?: \{/gmu)].map((m) => `--${m[1]}`);
    assert.ok(declared.length > 15, `read ${declared.length} options out of cli.ts, expected all`);

    for (const flag of declared) {
      if (flag in notAboutSignalBytes) continue;
      assert.ok(crossed.has(flag), `the estimate sweep never crosses ${flag}`);
    }

    // And the page must not describe that set as more than it is.
    const page = await read('website/content/correctness.md');
    const claim = /5\. \*\*`--info` predicts what a conversion writes\.\*\*(.*)/u.exec(page);
    assert.ok(claim, 'claim 5 is gone or reworded');
    assert.doesNotMatch(
      claim[1],
      /every option combination/u,
      'claim 5 promises every option combination; the sweep crosses a fixed list',
    );
  });

  it('crosses the layout sweep with every option that changes a value', async () => {
    /*
      Claim 7 is that the two layouts hold the same samples, and the sweep behind it crossed
      six option sets: four windows, a precision, and none. `--channels` was not among them,
      and it is the one option that changes the shape of both layouts at once — it decides how
      many rates are in the conversion, which in the wide layout removes a file and in the long
      layout changes what the single shared `time_s` column has to mean. 0.7.17 found that
      second effect by reading; nothing was running it.

      Derived from the CLI's option table, like the estimate sweep's, with its own list of what
      cannot change a value and why. This sweep compares decoded cells per channel, so the
      options that change the bytes on disk without changing a number are excluded here and
      crossed there instead.
    */
    const sweep = await read('test/fuzz/layouts.mjs');
    const crossed = new Set([...sweep.matchAll(/'(--[a-z-]+)'/gu)].map((m) => m[1]));

    const cannotChangeAValue = {
      '--info': 'converts nothing',
      '--out': 'names the destination',
      '--layout': 'is the axis this sweep compares along',
      '--annotations-only': 'leaves no signal values to compare',
      '--gzip': 'changes the bytes on disk, not the numbers in them',
      '--bom': 'puts three bytes in front of them',
      '--checksum': 'adds a field to metadata.json',
      '--jobs': 'converts several recordings at once and changes none of them',
      '--force': 'decides whether an existing directory may be written into',
      '--quiet': 'changes what is printed',
      '--json': 'changes the shape of what is printed',
      '--strict': 'changes the exit code',
      '--stdout': 'writes no directory to read back',
      '--help': 'prints instead of converting',
      '--version': 'prints instead of converting',
    };

    const source = await read('src/cli.ts');
    const table = source.slice(
      source.indexOf('const OPTIONS = {'),
      source.indexOf('} as const;', source.indexOf('const OPTIONS = {')),
    );
    const declared = [...table.matchAll(/^ {2}'?([a-z-]+)'?: \{/gmu)].map((m) => `--${m[1]}`);
    assert.ok(declared.length > 15, `read ${declared.length} options out of cli.ts, expected all`);

    for (const flag of declared) {
      if (flag in cannotChangeAValue) continue;
      assert.ok(crossed.has(flag), `the layout sweep never crosses ${flag}`);
    }
  });

  it('describes every fixture it says it describes', async () => {
    /*
      The section is headed "The fixtures and what each one covers" and its opening sentence
      says each one pins down a thing a straightforward reader gets wrong. It held fifteen
      rows against fifty files on disk — so thirty-five fixtures, several of them written for
      defects this page describes elsewhere, were evidence nobody could look up.

      Checked from the generated directory rather than from a list, because that is what the
      claim is about: a fixture added without a row is exactly the drift this catches.
    */
    const page = await read('website/content/correctness.md');
    const files = (await readdir(path.join(ROOT, 'test/fixtures/generated'))).filter((f) =>
      /\.(edf|bdf)$/u.test(f),
    );
    assert.ok(files.length > 40, `expected the fixture set, found ${files.length}`);

    const section = page.slice(page.indexOf('## The fixtures and what each one covers'));
    const table = section.slice(0, section.indexOf('\n## ', 1));
    const undescribed = files.filter((name) => !table.includes(`\`${name}\``)).sort();
    assert.deepEqual(undescribed, [], `fixtures with no row: ${undescribed.join(', ')}`);

    /*
      And the other direction, which nothing checked.

      A row naming a fixture that has since been renamed or removed is a description of
      evidence nobody can look up — the same failure this test exists for, pointing the other
      way — and the sweep above cannot see it: a stale row only ever makes it easier to pass.
      The exemption list for `--info` was fixed for exactly this at 0.7.92, one page over.

      Every backticked `.edf` / `.bdf` name inside the table, since the table's whole subject
      is which fixture covers what; a recording named in prose lives outside this section.
    */
    const gone = [...table.matchAll(/`([^`]+\.(?:edf|bdf))`/gu)]
      .map((m) => m[1])
      .filter((name, index, all) => all.indexOf(name) === index && !files.includes(name))
      .sort();
    assert.deepEqual(gone, [], `rows for fixtures that are not generated: ${gone.join(', ')}`);
  });

  it('counts its own claims correctly', async () => {
    /*
      "## Eight separate claims" sat over a list of nine, and the paragraph below it says in
      so many words that the heading "did not keep up until 0.4.34" — which was true again
      the next time a claim was added, and stayed true through every release since.

      The same failure as the test counts two tests down: a number on the correctness page
      that the page itself disproves. This one is cheaper to check, since both the claim and
      its evidence are in the same file.
    */
    const page = await read('website/content/correctness.md');
    const words = {
      three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8,
      nine: 9, ten: 10, eleven: 11, twelve: 12,
    };

    const heading = /^## (\w+) separate claims$/mu.exec(page);
    assert.ok(heading, 'the claims heading is gone or reworded');
    const claimed = words[heading[1].toLowerCase()];
    assert.ok(claimed, `"${heading[1]}" is not a number word this test knows`);

    // The numbered list under that heading, which ends at the next `## `.
    const section = page.slice(page.indexOf(heading[0]));
    const list = section.slice(0, section.indexOf('\n## ', 1));
    const items = [...list.matchAll(/^(\d+)\. \*\*/gmu)].map((m) => Number(m[1]));
    assert.deepEqual(
      items,
      Array.from({ length: items.length }, (unused, i) => i + 1),
      'the claims are misnumbered',
    );
    assert.equal(claimed, items.length, `the heading says ${heading[1]} and the list has ${items.length}`);

    // And the sentence under it, which states the same number twice more.
    const sentence = /Correctness here covers (\w+) different things, verified (\w+) different ways/u.exec(page);
    assert.ok(sentence, 'the sentence restating the count is gone');
    assert.equal(words[sentence[1]], items.length, `"covers ${sentence[1]}"`);
    assert.equal(words[sentence[2]], items.length, `"verified ${sentence[2]} different ways"`);
  });

  it('states a test count the suite can produce', async () => {
    /*
      The correctness page prints the runner's summary and a per-file table, and both had
      been wrong for a long stretch of the 0.4 line — 148 against 179, then 179 against 197.
      A number nobody can reproduce is worse than no number, on a page whose subject is what
      has actually been verified.

      Counted from the files rather than by running the suite inside itself. `it(` at the
      start of a line is how every test here is written, and a count that drifts from the
      runner's would be caught by the summary in the same table.
    */
    const table = /\| `test\/([a-z-]+\.test\.js)` \| (\d+) \|/gu;
    const page = await read('website/content/correctness.md');
    const claimed = new Map(
      [...page.matchAll(table)].map((m) => [m[1], Number(m[2])]),
    );
    assert.ok(claimed.size >= 3, `the per-file table is gone: found ${claimed.size} rows`);

    /*
      Every file, not every row — which is what everything below was counting.

      The total, the suite count, the prose and the "six test files" sentence are all derived
      from `claimed`, and `claimed` is the rows the page happens to have. A seventh test file
      runs in `npm test` — the script globs `test/*.test.js` — and, left out of the table, is
      left out of all four: the page states a count lower than the suite produces, and every
      assertion here agrees with it, because each is checking the table against itself.

      The comment above says "a count that drifts from the runner's would be caught by the
      summary in the same table". The summary is compared to the table's own sum.
    */
    const files = (await readdir(path.join(ROOT, 'test')))
      .filter((name) => name.endsWith('.test.js'))
      .sort();
    assert.deepEqual(
      [...claimed.keys()].sort(),
      files,
      'the per-file table and the files `npm test` runs are not the same set',
    );

    let total = 0;
    for (const [file, count] of claimed) {
      const source = await read(path.join('test', file));
      const actual = (source.match(/^\s*it\(/gmu) ?? []).length;
      assert.equal(actual, count, `${file} has ${actual} tests, the page says ${count}`);
      total += actual;
    }

    /*
      The suite count too, which nothing was reading: the page said 39 while the runner
      reported 48. Counted the same way, from `describe(` at the start of a line.
    */
    let suites = 0;
    for (const file of claimed.keys()) {
      suites += ((await read(path.join('test', file))).match(/^\s*describe\(/gmu) ?? []).length;
    }
    const shownSuites = /ℹ suites (\d+)/u.exec(page);
    assert.ok(shownSuites, 'the page no longer shows a suite count');
    assert.equal(
      Number(shownSuites[1]),
      suites,
      `the files hold ${suites} suites, the page says ${shownSuites[1]}`,
    );

    const summary = /ℹ tests (\d+)/u.exec(page);
    assert.ok(summary, 'the runner summary is gone from the page');
    assert.equal(Number(summary[1]), total, `the summary and the table disagree`);
    assert.match(page, new RegExp(`The ${total} tests are split`, 'u'), 'the prose disagrees too');

    /*
      And how many files there are, which drifted the same way the counts did: the page said
      "runs the three test files" long after there were five, then six. Spelled out in words
      because that is how the sentence reads, and a number the reader can count against the
      table directly below it.
    */
    /*
      And the sentence above the table, which says where the time goes.

      It read "about twenty seconds on a laptop, almost all of it in three places" and named
      `cli.test.js`, `large.test.js` and `stdout-audit.test.js`. Measured on this laptop the
      run is 126 to 158 seconds, and the order is `cli` at 103s, **`docs` at 77s**, then
      `stdout-audit` and `large` at 15s each. Both halves had gone stale: the figure by six or
      eight times, and the attribution by missing the second-largest consumer entirely —
      `docs.test.js`, which has spent this whole line of releases learning to convert
      recordings and run the examples these pages print.

      Wall time is not portably checkable and this does not pretend otherwise; the number is
      stated with its basis, the way the eleven machine-dependent numbers below are. What is
      checked is cheap and is the half that rots silently: the files the sentence blames have
      to be files that exist and that the table accounts for, and it has to name as many as it
      says it does.
    */
    const howMany = /almost all of it in (\w+) places:([\s\S]*?)\.\s/u.exec(page);
    assert.ok(howMany, 'the page no longer says where the time goes');
    const blamed = [...howMany[2].matchAll(/`([a-z-]+\.test\.js)`/gu)].map((m) => m[1]);
    const words = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine'];
    assert.equal(blamed.length, words.indexOf(howMany[1]),
      `the page blames ${howMany[1]} places and names ${blamed.length}`);
    for (const file of blamed) {
      assert.ok(claimed.has(file), `the page blames ${file}, which its own table does not list`);
    }

    assert.match(
      page,
      new RegExp(`runs the ${words[claimed.size]} test files`, 'u'),
      `there are ${claimed.size} test files, and the page says otherwise`,
    );
  });

  it('prints the prose and none of the navigation', async () => {
    /*
      The print stylesheet is the one surface on this site nobody ever looks at. No screenshot
      shows it, no browser test opens it, and a reader who finds it broken has already wasted
      the paper.

      Its comment says what it is for: "Reference documentation gets printed and saved beside
      the recordings it describes, and the page as it stands spends its first sheet on a sticky
      header, an eleven-item sidebar and a contents list that cannot be clicked on paper. The
      prose is what is being printed; the navigation is the part that only works on a screen.
      Colours are forced light because a printer asked for near-black backgrounds obliges."

      Both halves are written as lists of names. Seven classes are hidden; rename any one of
      them anywhere else on the site and that element comes back on the page, on paper, in
      silence — the rule still parses, still applies to nothing, and the first sheet goes back
      to being navigation. The colour half is the same shape in reverse: the override has to
      actually name the tokens the page is painted with, or a printer is asked for a near-black
      background again.

      So every class the print block hides has to be one something renders, and the forced
      palette has to cover the tokens the page paints with.
    */
    const sheet = await read('website/src/styles.css');
    const print = sheet.slice(sheet.indexOf('@media print'));
    assert.ok(print.length > 400, 'the print stylesheet is gone');

    const hidden = /\n((?:\s*\.[\w-]+,\n)+\s*\.[\w-]+) \{\s*display: none;/u.exec(print);
    assert.ok(hidden, 'the print stylesheet no longer hides the navigation');
    const classes = [...hidden[1].matchAll(/\.([\w-]+)/gu)].map(([, name]) => name);
    assert.ok(classes.length >= 5,
      `the print stylesheet hides ${classes.length} things, fewer than the navigation it names`);

    let markup = await read('website/scripts/prerender.mjs');
    for (const dir of ['website/src', 'website/src/components', 'website/src/lib']) {
      for (const name of await readdir(path.join(ROOT, dir))) {
        if (/\.(?:jsx|js)$/u.test(name)) markup += await read(path.join(dir, name));
      }
    }
    const unrendered = classes.filter(
      (name) => !new RegExp(`["'\\s]${name}[\\s"']`, 'u').test(markup),
    );
    assert.deepEqual(unrendered, [],
      `the print stylesheet hides these and nothing renders them: ${unrendered.join(', ')}`);

    /* And the forced palette, against the tokens the page is actually painted with. */
    // Under a bare `:root` the palette loses to `:root[data-theme='light']` and to the system
    // light block, so it forced nothing whenever the page was light.
    const forced = /:root\[data-theme\],\s*:root:not\(\[data-theme\]\) \{([^}]*)\}/u.exec(print);
    assert.ok(forced, 'the print palette is not listed under both theme selectors, so a theme outranks it');
    const overridden = new Set([...forced[1].matchAll(/(--[\w-]+):/gu)].map(([, name]) => name));
    for (const needed of ['--bg', '--bg-raised', '--bg-sunken', '--text']) {
      assert.ok(overridden.has(needed),
        `print does not force ${needed}, so a printer is asked for the screen's colour there`);
    }
    const background = /--bg:\s*(#[\da-f]{6});/u.exec(forced[1]);
    assert.equal(background?.[1], '#ffffff',
      `print paints the page ${background?.[1]} rather than leaving the paper alone`);

    // Every token text is painted from, not just the obvious four: code's numbers are mixed from
    // `--accent`, and left alone it printed them in dark's amber at 3.65:1.
    const inks = new Set();
    for (const [, value] of sheet.matchAll(/[;{\s]color:\s*([^;]+);/gu)) {
      for (const [, name] of value.matchAll(/var\((--[\w-]+)\)/gu)) inks.add(name);
    }
    assert.ok(inks.size >= 5, `only ${inks.size} tokens paint text, which is not this stylesheet`);
    const unforced = [...inks].filter((name) => !overridden.has(name));
    assert.deepEqual(unforced, [],
      `text is painted from tokens print leaves at their screen colour: ${unforced.join(', ')}`);

    // Paper does not scroll. A box that keeps its lines whole on screen has to wrap them there:
    // `.prose pre` by the browser's default, and whatever the stylesheet sets to `white-space: pre`.
    const whole = ['.prose pre',
      ...[...sheet.matchAll(/\n(\.[\w-]+) \{[^}]*\swhite-space: pre;/gu)].map(([, s]) => s)];
    assert.ok(whole.length >= 2, `found ${whole.length} boxes that keep their lines whole`);
    const wraps = /\n((?:\s*[.\w -]+,\n)*\s*[.\w -]+) \{\s*white-space: pre-wrap;/u.exec(print);
    assert.ok(wraps, 'print no longer wraps code, so a line wider than the sheet is cut off');
    const cut = whole.filter((s) => !wraps[1].split(',').map((p) => p.trim()).includes(s));
    assert.deepEqual(cut, [], `these keep their lines whole on paper and lose the end: ${cut}`);

    // Whatever motion holds at nothing until it is scrolled to prints as a blank before that, and
    // the sampling-rate figure's dots are fills a print dialog drops besides.
    const unrevealed = new Set();
    for (const name of await readdir(path.join(ROOT, 'website/src/components'))) {
      const source = await read(path.join('website/src/components', name));
      for (const [, held] of source.matchAll(
        /className="([\w-]+)[^"]*"\s+initial=\{[^\n]*opacity: 0[^\n]*\n\s+animate=\{inView\b/gu)) {
        unrevealed.add(held);
      }
    }
    assert.ok(unrevealed.size >= 1, 'nothing waits to be scrolled to, so this checks nothing');
    for (const held of unrevealed) {
      for (const needed of ['opacity: 1 !important', 'print-color-adjust: exact']) {
        assert.match(print, new RegExp(`\\n  \\.${held} \\{[^}]*\\s${needed};`, 'u'),
          `.${held} waits to be scrolled to, and on paper it is missing ${needed}`);
      }
    }

    // A label in `--accent-on` is white on an `--accent` fill, and a print dialog drops fills.
    const labels = [...sheet.matchAll(/\n(\.[\w-]+) \{[^}]*\scolor: var\(--accent-on\)/gu)];
    assert.ok(labels.length >= 2, `found ${labels.length} labels painted on the accent`);
    for (const [, selector] of labels) {
      assert.ok(classes.includes(selector.slice(1)) ||
        new RegExp(`\\${selector} \\{[^}]*\\sprint-color-adjust: exact`, 'u').test(print),
        `${selector} prints its white label without the fill it sits on`);
    }
  });

  it('keeps the contents box scrolling, capped and indented', async () => {
    /*
      The contents box is three mechanisms with a comment each, and none of them was checked.

      "The reference pages have long contents lists; the box scrolls rather than pushing the
      prose down the page. See the narrow-viewport cap below, which lowers this." That is
      `max-height` plus `overflow-y`, and they fail differently: lose the height and the box
      pushes the prose down — the 480-pixel, 59%-of-the-screen problem the phone comment
      describes — while losing the overflow clips the list instead, so the last entries simply
      are not there and nothing scrolls to them.

      "Subheadings are indented under the section they belong to, and set slightly smaller, so
      a list of 57 entries still reads as a structure rather than a wall." That rule is
      `a[data-level='3']`, and the attribute it keys on is written by `prerender.mjs`, in
      another directory. Rename it on either side and every entry sits at the same indent: a
      flat list of fifty-seven, which reads as a styling choice rather than as a break.

      And the cross-reference, which is a claim about two numbers: the narrow cap has to be
      lower than the one it is lowering, or the sentence pointing at it is describing nothing.
    */
    const sheet = await read('website/src/styles.css');
    const box = /\n\.docs__toc \{([^}]*)\}/u.exec(sheet);
    assert.ok(box, 'the contents box has no rule of its own any more');
    const cap = /max-height:\s*min\([^,]+,\s*([\d.]+)rem\)/u.exec(box[1]);
    assert.ok(cap, 'the contents box no longer caps its height, so it pushes the prose down');
    assert.match(box[1], /overflow-y:\s*auto/u,
      'the capped box no longer scrolls, so its last entries are clipped and unreachable');
    // And says that it does: a layer that scrolls with the list covering one that stays put. The
    // cap is where an entry ends on most pages, and a phone showed four with no sign of the rest.
    assert.match(box[1], /background:[^;]*\blocal,[^;]*\bscroll,/u,
      'the contents box no longer shades its foot while more of it is below, so it looks whole');

    const narrow = [...sheet.matchAll(/\.docs__toc \{[^}]*max-height:\s*([\d.]+)rem;[^}]*\}/gu)]
      .map(([, value]) => Number(value));
    assert.ok(narrow.length >= 1,
      'the narrow-viewport cap the comment points at is gone');
    assert.ok(Math.min(...narrow) < Number(cap[1]),
      `the narrow cap is ${Math.min(...narrow)}rem and the one it is said to lower is ` +
        `${cap[1]}rem`);

    /* The indent, and the attribute it is keyed to. */
    const indent = /\.docs__toc a\[([\w-]+)='(\d)'\]/u.exec(sheet);
    assert.ok(indent, 'subheadings are no longer indented under their section');
    const prerender = await read('website/scripts/prerender.mjs');
    assert.ok(prerender.includes(`${indent[1]}="\${heading.level}"`),
      `the stylesheet indents on [${indent[1]}] and the prerenderer does not write it`);
  });

  it('animates only the two visuals that argue something', async () => {
    /*
      `website/README.md` makes a negative claim about motion, which is the kind that rots
      without anyone noticing:

          Motion is used where it explains something: the hero trace animates because the tool
          turns a continuous signal into rows of numbers, and the sampling-rate comparison
          animates because watching 765 values appear out of nowhere makes the point faster
          than a sentence does. The rest of the page does not fade in on scroll — it used to,
          and a page where every heading rises into place is indistinguishable from every
          other page where every heading rises into place.

      Nothing enforced it. Adding a scroll-triggered fade to a section is a pleasant afternoon's
      work, it looks like an improvement, and the sentence saying the page deliberately does not
      do that is in a README nobody rereads. The claim would simply become false.

      So the components that reach for a scroll trigger have to be the ones the paragraph is
      about. One does today — `RateComparison`, the sampling-rate comparison — because the hero
      trace runs continuously rather than on entry. A third fails this until somebody decides
      whether the sentence is still true.

      The hero's entrance is the other half: "CSS rather than JavaScript so the prerendered
      title is visible the instant the HTML paints". That only holds while the title's animation
      is a stylesheet rule — a `motion` component with an `initial` would delay it until the
      bundle arrives, which is the whole thing the prerendering exists to avoid, and would look
      identical on a fast connection.
    */
    const readme = await read('website/README.md');
    assert.match(readme, /does\s+not\s+fade\s+in\s+on\s+scroll/u,
      'the README no longer claims the page is still at rest');

    const scrolled = [];
    for (const dir of ['website/src', 'website/src/components']) {
      for (const name of await readdir(path.join(ROOT, dir))) {
        if (!/\.jsx$/u.test(name)) continue;
        const source = await read(path.join(dir, name));
        if (/useInView|whileInView|viewport=\{/u.test(source)) scrolled.push(name);
      }
    }
    assert.deepEqual(scrolled.sort(), ['RateComparison.jsx'],
      `the README says only the two visuals animate; these enter on scroll: ${scrolled.join(', ')}`);

    // And what runs on its own rather than on entry. The paragraph accounted for the trace and
    // not for the beam behind it, which animates for as long as the hero is on screen.
    const looping = [];
    for (const name of await readdir(path.join(ROOT, 'website/src/components'))) {
      const source = name.endsWith('.jsx') ? await read(path.join('website/src/components', name)) : '';
      if (/requestAnimationFrame|repeat: Infinity/u.test(source)) looping.push(name);
    }
    assert.deepEqual(looping.sort(), ['PhosphorScope.jsx', 'Waveform.jsx'],
      `the README accounts for two loops, the trace and the beam behind it; these run one: ${looping.join(', ')}`);
    assert.match(readme.replace(/\s+/gu, ' '), /the beam behind the hero/u,
      'the README says motion is kept to what argues something and leaves out the beam, which argues nothing');

    /* And the hero entrance, which has to stay in the stylesheet. */
    const landing = await read('website/src/components/Landing.jsx');
    const title = /<h1 className="([^"]*)"/u.exec(landing);
    assert.ok(title, 'the landing page no longer has a title to animate');
    assert.ok(title[1].split(/\s+/u).includes('rise'),
      `the hero title carries "${title[1]}" and not the CSS entrance class`);
    assert.doesNotMatch(landing, /<motion\.h1/u,
      'the hero title is animated in JavaScript, so it waits for the bundle the prerender ' +
        'exists to make unnecessary');
    const entrance = /\n\.rise \{([^}]*)\}/u.exec(await read('website/src/styles.css'));
    assert.ok(entrance, 'the CSS entrance the hero title asks for is gone');
    assert.match(entrance[1], /animation:\s*rise\b[^;]*\bbackwards\b/u,
      'the entrance no longer holds its first frame through the delay, so a delayed line ' +
        'flashes at full opacity before it starts');

    /*
      And every illustration it imports rendered inside `Optional`. React drops the whole root on
      an uncaught error, prerendered words included, and the theme toggle's unguarded storage
      showed what that looks like: a blank landing page. Outside the boundary, one failing
      decoration does that again.
    */
    const pictures = [...landing.matchAll(/^import (\w+) from '\.\/(\w+)\.jsx';$/gmu)]
      .map((m) => m[1]).filter((name) => name !== 'Optional');
    assert.ok(pictures.length >= 3, `only ${pictures.length} illustrations are imported by the landing page`);
    for (const name of pictures) {
      const uses = [...landing.matchAll(new RegExp(`<${name}\\b`, 'gu'))].length;
      const held = [...landing.matchAll(new RegExp(`<Optional>\\s*<${name}\\b`, 'gu'))].length;
      assert.equal(held, uses, `${name} is rendered ${uses} times, ${held} of them inside Optional`);
    }

    /*
      And no code left for a translator: a page run through browser translation had its commands,
      flags and file names translated, which then fail when pasted. Every <pre> and <code> the
      components write says translate="no", and the Markdown renderer marks both for the docs.
    */
    const unmarked = [];
    for (const name of await readdir(path.join(ROOT, 'website/src/components'))) {
      if (!name.endsWith('.jsx')) continue;
      for (const [tag] of (await read(path.join('website/src/components', name))).matchAll(/<(?:pre|code)\b[^>]*>/gu)) {
        if (!/translate="no"/u.test(tag)) unmarked.push(`${name}: ${tag.replace(/\s+/gu, ' ')}`);
      }
    }
    assert.deepEqual(unmarked, [], `a translator would rewrite these: ${unmarked.join('; ')}`);
    const renderer = await read('website/src/lib/markdown.js');
    assert.match(renderer, /<pre translate="no">/u, 'the docs\' code blocks are open to translation');
    assert.match(renderer, /replaceAll\('<code>', '<code translate="no">'\)/u,
      'the docs\' inline code is open to translation');
    // And each flag in that inline code kept to one line: a phone broke 104 of them right after
    // their dashes, `--` ending one line and the name starting the next. Run on the shapes it meets.
    const flagger = /^const FLAG = \/(.+?)\/g;$/mu.exec(renderer);
    assert.ok(flagger, 'inline code no longer holds its flags together, and a phone breaks them after their dashes');
    // In both places a flag is written: inline code, and a heading's plain text ("Time range:
    // --start, --duration, --end"), which broke after its dashes at 320 to 414px.
    assert.match(renderer, /^export const holdFlags = \(html\) => html\.replace\(FLAG, '\$1<span class="flag" translate="no">\$2<\/span>'\);$/mu,
      'nothing wraps a flag in the span that keeps it on one line and away from a translator');
    const prerender = await read('website/scripts/prerender.mjs');
    for (const [where, source, site] of [['inline code', renderer, /`<code translate="no">\$\{holdFlags\(inner\)\}/u],
      ['a heading', renderer, /`<\$\{tag\} id="\$\{id\}">\$\{holdFlags\(inner\)\}/u],
      ['the contents list', prerender, /data-level="\$\{heading\.level\}">\$\{holdFlags\(escape\(heading\.text\)\)\}/u]]) {
      assert.match(source, site, `${where} no longer holds its flags together`);
    }
    const held = (code) => code.replace(new RegExp(flagger[1], 'g'), '$1[$2]');
    assert.deepEqual(
      ['--annotations-only', 'npm run fuzz -- 42 2000', 'ls -l', '--out=out', '(--bom)', 'T8-P8_ch0', '-1e308',
        'parseTimeSpec(&#39;-5s&#39;, &#39;--duration&#39;)', '&quot;--stdout&quot;'].map(held),
      ['[--annotations-only]', 'npm run fuzz [--] 42 2000', 'ls [-l]', '[--out]=out', '([--bom])', 'T8-P8_ch0', '-1e308',
        'parseTimeSpec(&#39;-5s&#39;, &#39;[--duration]&#39;)', '&quot;[--stdout]&quot;']);
    assert.match(await read('website/src/styles.css'), /\.prose \.flag,\s*\.docs__toc \.flag,\s*\.section__lede \.flag \{\s*white-space: nowrap;/u,
      'the flags are marked and nothing keeps them on one line');
    // The landing page writes its code by hand, so none of the above reaches it: its `--info`
    // broke after the dashes with the text at Large, and carried the space before it inside.
    const handwritten = [];
    for (const name of await readdir(path.join(ROOT, 'website/src/components'))) {
      if (!name.endsWith('.jsx')) continue;
      for (const [, attrs, text] of (await read(path.join('website/src/components', name))).matchAll(/<code\b([^>]*)>([^<{]*)<\/code>/gu)) {
        if (/^\s*--?[a-z]/u.test(text) && (!/className="flag"/u.test(attrs) || text !== text.trim())) handwritten.push(`${name}: ${text}`);
      }
    }
    assert.deepEqual(handwritten, [], 'these flags in a component are not held together');
    // Let go on a screen narrower than the longest flag, everywhere one is held: in a heading it
    // made a 360px page wider than the phone with the text at Very Large, in the contents it ran
    // past the box, and in inline code it made a 280px page 23px wider than the screen.
    assert.match(await read('website/src/styles.css'),
      /@media \(max-width: [\d.]+em\) \{\s*\.prose \.flag,\s*\.docs__toc \.flag \{\s*white-space: normal;/u,
      'a flag is held together on any screen, and one too narrow for it overflows');
    // And the comment's arithmetic, which said 15.5em was 360px at Very Large, where it is 372.
    const sheetText = await read('website/src/styles.css');
    const reason = /about\s+([\d.]+) times the browser's text size across, and the column is the\s+screen less ([\d.]+) of them in\s+gutter, so it stops fitting below ([\d.]+) of them; ([\d.]+)em leaves a little room, and is (\d+)px with\s+the text at Very Large/u.exec(sheetText);
    assert.ok(reason, 'the flag fallback no longer explains its breakpoint');
    const [, flag, gutter, fits, query, px] = reason.slice(0).map(Number);
    assert.ok(Math.abs(flag + gutter - fits) < 0.05, `${flag} + ${gutter} is not ${fits}`);
    assert.equal(query * 24, px, `${query}em at Very Large, 24px, is ${query * 24}px, and the comment says ${px}`);
    assert.ok(new RegExp(`@media \\(max-width: ${query}em\\) \\{\\s*\\.prose \\.flag`, 'u').test(sheetText),
      `the comment reasons about ${query}em and the rule below it is at another width`);
    // Running text writes a flag as code, quoted messages included, which is what holds it
    // together there: three quotations wrote theirs bare, "Pass --force to overwrite it" among
    // them, beside a quotation in the same sentence that did not, and broke after the dashes.
    const bare = [];
    for (const name of await readdir(path.join(ROOT, 'website/content'))) {
      const prose = (await read(path.join('website/content', name))).replace(/^---\n[\s\S]*?\n---\n/u, '')
        .replace(/^ *```[\s\S]*?^ *```/gmu, '').split('\n').filter((line) => !/^#{1,6} /u.test(line));
      for (const line of prose) {
        for (const [flag] of line.replace(/`[^`]*`/gu, '').replace(/\]\([^)]*\)/gu, ']').matchAll(/(?<![\w-])--[a-z][\w-]*/gu)) {
          bare.push(`${name}: ${flag}`);
        }
      }
    }
    assert.deepEqual(bare, [], 'these flags are written in running text outside code, and break after their dashes');

    /*
      And every box that scrolls sideways reachable from the keyboard while it overflows. Safari
      does not make a scrolling box focusable on its own, so eighty-five code blocks across the
      docs at 1280px, and the landing page's panels on a phone, could be scrolled only by pointer.
    */
    const docsTemplate = /<script>\$\{THEME_TOGGLE_SCRIPT\}<\/script>\s*<script>\$\{SCROLLERS_SCRIPT\}<\/script>/u;
    const pages = await read('website/scripts/prerender.mjs');
    assert.match(pages, docsTemplate, 'the documentation pages no longer mark their scrolling boxes');
    const scrollers = /const SCROLLERS_SCRIPT = `([\s\S]*?)`;/u.exec(pages)?.[1] ?? '';
    for (const box of ['.prose pre', '.prose table']) {
      assert.ok(scrollers.includes(box), `the scrolling-box script no longer covers ${box}`);
    }
    const raw = [...landing.matchAll(/<pre\b[^>]*>/gu)].filter(([tag]) => !/ref=\{ref\}/u.test(tag));
    assert.deepEqual(raw.map(([tag]) => tag), [],
      'a code panel on the landing page is rendered outside Code, so it never takes focus');
    assert.ok(/useFocusWhileOverflowing\(textRef\)/u.test(landing), 'the command line no longer takes focus when it overflows');
    // And its Copy button's confirmation held for its whole time on a second press: each press
    // started a timer and none was cleared, so the first one took the second's check mark away.
    const copyHandler = /const copy = async \(\) => \{([\s\S]*?)\n {2}\};/u.exec(landing);
    assert.ok(copyHandler && /setTimeout\(/u.test(copyHandler[1]), 'the copy button no longer has a timed handler to check');
    assert.match(copyHandler[1], /clearTimeout\(/u,
      'every press of Copy starts a timer and none is cleared, so an earlier one cuts a later one short');
    // And a box hidden from assistive technology kept out of the tab order when it scrolls, since
    // Chrome makes a scrolling box a tab stop of its own: with Large text, Tab landed on the hero's
    // readout, which a screen reader is told is not there.
    const sheetForScroll = await read('website/src/styles.css');
    const scrolling = new Set([...sheetForScroll.matchAll(/\n\.([\w-]+) \{[^}]*overflow(?:-[xy])?:\s*(?:auto|scroll);/gu)]
      .map((m) => m[1]));
    const hiddenScrollers = [];
    for (const name of await readdir(path.join(ROOT, 'website/src/components'))) {
      const source = await read(`website/src/components/${name}`);
      for (const [tag, cls] of source.matchAll(/<\w+ className="([\w-]+)"[^>]*>/gu)) {
        if (scrolling.has(cls) && /aria-hidden="true"/u.test(tag) && !/tabIndex=\{-1\}/u.test(tag)) {
          hiddenScrollers.push(`${name}: .${cls}`);
        }
      }
    }
    assert.ok(scrolling.has('scope__readout'), 'the readout no longer scrolls, so this checks nothing it was written for');
    assert.deepEqual(hiddenScrollers, [], 'these scroll, are hidden from a screen reader, and take Tab');

    /*
      And the hero's motion stoppable on the page (WCAG 2.2.2): it starts by itself, runs past
      five seconds and sits beside the text. One button pauses both moving pieces, so both take
      the same state, and it is hidden where nothing moves.
    */
    for (const piece of ['Waveform', 'PhosphorScope']) {
      assert.match(landing, new RegExp(`<${piece}\\b[^>]*\\bpaused=\\{paused\\}`, 'u'),
        `${piece} moves on its own and the pause button does not reach it`);
    }
    const scope = await read('website/src/components/Waveform.jsx');
    assert.match(scope, /<button type="button" className="scope__pause" onClick=\{onPause\}>/u,
      'the waveform no longer offers a pause button');
    assert.match(await read('website/src/styles.css'),
      /@media \(prefers-reduced-motion: reduce\) \{\s*\.scope__pause \{\s*display: none;/u,
      'the pause button shows under reduced motion, where nothing moves');
  });

  it('hides the buttons only script drives when scripting is off', async () => {
    /*
      The theme toggle and the copy button do nothing without JavaScript, so `@media (scripting:
      none)` hides them. It lost the first time: `.command__copy`'s own rule came later at the same
      specificity and put `display` back, and the copy button stayed, inert, with every check passing.
    */
    const sheet = await read('website/src/styles.css');
    const block = /@media \(scripting: none\) \{\s*([^{]+)\{\s*display: none;\s*\}\s*\}/u.exec(sheet);
    assert.ok(block, 'nothing hides the script-only buttons when scripting is off');
    const hidden = block[1].split(',').map((selector) => selector.trim()).sort();
    assert.deepEqual(hidden, ['.command__copy', '.nav__toggle', '.scope__pause']);
    const after = sheet.slice(block.index + block[0].length);
    for (const selector of hidden) {
      const later = [...after.matchAll(/([^{}]+)\{([^{}]*)\}/gu)]
        .filter(([, list, body]) => list.split(',').some((one) => one.trim() === selector)
          && /(?:^|[;\s])display\s*:(?!\s*none\b)/u.test(body))
        .map(([, list]) => list.trim().split('\n').at(-1));
      assert.deepEqual(later, [], `${selector} is given a display after the rule that hides it`);
    }

    // And the other way: what the server writes hidden for script to bring in has to show without
    // it. The figure's three real samples did not, and their row was empty.
    const offScript = [...sheet.matchAll(/@media \(scripting: none\) \{([\s\S]*?)\n\}/gu)]
      .map(([, rules]) => rules).join('\n');
    // Every entrance that starts invisible, unless an `<AnimatePresence initial={false}>` round it
    // has the server write where it ends. The file panel had neither and was blank without script.
    const waiting = new Set();
    for (const name of await readdir(path.join(ROOT, 'website/src/components'))) {
      const source = await read(path.join('website/src/components', name));
      for (const { index } of source.matchAll(/initial=\{\{[^}]*opacity: 0\b/gu)) {
        const presence = source.lastIndexOf('<AnimatePresence', index);
        if (presence >= 0 && source.indexOf('</AnimatePresence>', presence) > index
          && source.slice(presence, source.indexOf('>', presence)).includes('initial={false}')) continue;
        const tag = source.slice(source.lastIndexOf('<motion.', index), index);
        const held = /className="([\w-]+)/u.exec(tag)?.[1];
        assert.ok(held, `${name}:${source.slice(0, index).split('\n').length} is written hidden for ` +
          'script to show, and has no class a no-script rule could show it by');
        waiting.add(held);
      }
    }
    assert.ok(waiting.size >= 1, 'nothing waits for script to show it, so this checks nothing');
    for (const held of waiting) {
      assert.match(offScript, new RegExp(`\\.${held} \\{[^}]*\\sopacity: 1 !important;`, 'u'),
        `.${held} is written hidden for script to show, and with scripting off it stays hidden`);
    }
  });

  it('writes each vendor-prefixed declaration before the standard one', async () => {
    /*
      Vite 8 minifies with Lightning CSS, which treats `backdrop-filter` and
      `-webkit-backdrop-filter` as one property and keeps whichever comes last. The nav had the
      standard one first, so the build kept only the prefix, which Chromium does not read, and
      the header lost its blur with every check passing. Prefixed first survives either way.
    */
    const sheet = await read('website/src/styles.css');
    const backwards = [];
    for (const [, selector, body] of sheet.matchAll(/([^{}]+)\{([^{}]*)\}/gu)) {
      const props = [...body.matchAll(/^\s*(-?[a-z-]+)\s*:/gmu)].map((m) => m[1]);
      props.forEach((prop, at) => {
        const plain = /^-(?:webkit|moz|ms)-(.+)$/u.exec(prop)?.[1];
        if (plain && props.indexOf(plain) !== -1 && props.indexOf(plain) < at) {
          backwards.push(`${selector.trim().split('\n').at(-1)} { ${plain} before ${prop} }`);
        }
      });
    }
    assert.deepEqual(backwards, [], `the minifier will drop the standard declaration: ${backwards.join('; ')}`);
    assert.match(sheet, /-webkit-backdrop-filter:[^;]+;\s*backdrop-filter:/u,
      'the nav no longer carries the pair this check exists for');
  });

  it('overrides every colour for the light theme, once', async () => {
    /*
      The light palette is written twice and nothing had ever compared the copies.

      `:root[data-theme='light']` is what a reader gets from the toggle;
      `@media (prefers-color-scheme: light) :root:not([data-theme])` is what a reader gets
      whose system is set to light and who has never touched the toggle. Thirteen tokens in
      each, identical today, with nothing saying they have to be.

      Tune one and the site has two light themes. Both look finished, because nobody opens the
      same page twice with the toggle in different states to compare them, and the theme test
      this repository already has checks the storage key rather than the colours.

      The other half is completeness. The dark root declares twenty tokens and light overrides
      thirteen of them; the seven it inherits are fonts, radii, the shell width, the gutter and
      the easing — nothing with a colour in it. Add a colour to the dark root and forget the
      override and light mode silently paints with a value chosen against a near-black
      background, which is the classic theming bug and is invisible until somebody switches.

      So: every colour in the dark root has an override in both light blocks, nothing that is
      not a colour does, and the two blocks say the same thing.
    */
    const sheet = await read('website/src/styles.css');
    const tokensOf = (pattern) => {
      const block = pattern.exec(sheet);
      assert.ok(block, `the palette block ${pattern.source} is gone`);
      return new Map([...block[1].matchAll(/(--[\w-]+):\s*([^;]+);/gu)]
        .map(([, name, value]) => [name, value.trim()]));
    };
    const dark = tokensOf(/\n:root \{([^}]*)\}/u);
    const chosen = tokensOf(/\n:root\[data-theme='light'\] \{([^}]*)\}/u);
    const systemLight = tokensOf(/:root:not\(\[data-theme\]\) \{([^}]*)\}/u);
    assert.ok(dark.size >= 15, `the dark palette declares ${dark.size} tokens`);

    /* The two light copies, token for token. */
    assert.deepEqual([...chosen.keys()].sort(), [...systemLight.keys()].sort(),
      'the toggle\'s light theme and the system light theme define different tokens');
    const disagree = [...chosen]
      .filter(([name, value]) => systemLight.get(name) !== value)
      .map(([name, value]) => `${name}: toggle says ${value}, system says ${systemLight.get(name)}`);
    assert.deepEqual(disagree, [],
      `the two light palettes disagree:\n  ${disagree.join('\n  ')}`);

    /* And that light overrides exactly the colours. */
    const isColour = (value) => /^#[\da-f]{3,8}$/iu.test(value) || /^rgb/iu.test(value);
    const missing = [...dark]
      .filter(([name, value]) => isColour(value) && !chosen.has(name))
      .map(([name]) => name);
    assert.deepEqual(missing, [],
      `light mode inherits these colours from the dark palette: ${missing.join(', ')}`);
    const structural = [...chosen.keys()].filter((name) => !isColour(dark.get(name) ?? '#000'));
    assert.deepEqual(structural, [],
      `light mode overrides these, which are not colours: ${structural.join(', ')}`);
  });

  it('holds the dim text to the contrast its own comment claims for it', async () => {
    /*
      The palette carries an accessibility argument with two numbers in it, and nothing had
      ever done the arithmetic:

          4.58:1 against the raised surface, its worst background, where it used to be 3.10:1.
          This is not only decorative chrome: the footer, the comments inside every code sample
          and the header row of every table in the documentation are painted with it, all of
          them ordinary reading text, and all of them under the 4.5:1 that WCAG AA asks for.
          It stays clearly dimmer than --text-dim (6.21:1), which is the whole point of having
          a third step.

      Both ratios are a function of three hex values sitting a few lines apart. Nudge any of
      them — to warm the palette, to lift a surface, to make the faint step a little more
      readable — and the comment goes on quoting the ratio the old colour had. The failure is
      the one this paragraph was written about: text that is legible to the person adjusting
      it and under the threshold for everyone else, with a comment saying it is fine.

      Three things, because the sentence makes three claims. The ratio itself. That the raised
      surface really is the worst of the backgrounds, which is what makes one number enough.
      And that the faint step still clears the threshold the comment names, so a change that
      keeps the comment honest by editing the number is caught too.
    */
    const sheet = await read('website/src/styles.css');
    const dark = sheet.slice(0, sheet.indexOf('@media (prefers-color-scheme: light)'));
    const token = (name) => {
      const found = new RegExp(`--${name}:\\s*(#[\\da-f]{6});`, 'u').exec(dark);
      assert.ok(found, `the dark palette no longer defines --${name}`);
      return found[1];
    };
    const luminance = (hex) => {
      const channels = [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16) / 255)
        .map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
      return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
    };
    const contrast = (a, b) => {
      const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
      return (hi + 0.05) / (lo + 0.05);
    };

    const faint = token('text-faint');
    const raised = token('bg-raised');
    const backgrounds = ['bg', 'bg-raised', 'bg-sunken'].map((name) => [name, token(name)]);
    const worst = backgrounds.sort((a, b) => contrast(faint, a[1]) - contrast(faint, b[1]))[0];
    assert.equal(worst[0], 'bg-raised',
      `--text-faint reads worst against --${worst[0]}, and the comment calls --bg-raised its ` +
        'worst background');

    const stated = /([\d.]+):1\s+against\s+the\s+raised\s+surface/u.exec(sheet);
    assert.ok(stated, 'the palette no longer states the faint step\'s contrast');
    assert.equal(contrast(faint, raised).toFixed(2), stated[1],
      `--text-faint is ${contrast(faint, raised).toFixed(2)}:1 on --bg-raised and the comment ` +
        `says ${stated[1]}:1`);

    const threshold = /under\s+the\s+([\d.]+):1\s+that\s+WCAG\s+AA\s+asks\s+for/u.exec(sheet);
    assert.ok(threshold, 'the comment no longer names the threshold it is clearing');
    assert.ok(contrast(faint, raised) >= Number(threshold[1]),
      `--text-faint is ${contrast(faint, raised).toFixed(2)}:1, under the ${threshold[1]}:1 ` +
        'the comment says this text has to reach');

    const dimmer = /dimmer\s+than\s+--text-dim\s+\(([\d.]+):1\)/u.exec(sheet);
    assert.ok(dimmer, 'the comment no longer states --text-dim\'s contrast');
    const dim = contrast(token('text-dim'), raised);
    assert.equal(dim.toFixed(2), dimmer[1],
      `--text-dim is ${dim.toFixed(2)}:1 on --bg-raised and the comment says ${dimmer[1]}:1`);
    assert.ok(contrast(faint, raised) < dim,
      'the faint step is no longer dimmer than --text-dim, which is the point of having it');

    /*
      And the same threshold across every pair in both themes, which is the half the comment
      does not cover.

      That paragraph is in the dark palette and argues about one token. The light palette has
      no comment at all — and it carries the same roles, painted on the same surfaces, for a
      reader who picked light or whose system did. Nobody tuning it has a sentence telling
      them 4.5:1 is the line.

      So every text colour against every background it can sit on, in both themes, has to
      clear the threshold the dark comment names. Light's worst is `--text-faint` on
      `--bg-sunken` at 4.60:1, which is as close to the line as dark's 4.58 and was holding by
      nobody's intention.

      Button text goes in too: `--accent-on` is painted on `--accent` and on nothing else, so
      it is checked against that rather than against the page.
    */
    const palettes = {
      dark: dark,
      light: sheet.slice(sheet.indexOf("\n:root[data-theme='light']")),
    };
    const colour = (where, name) => {
      const found = new RegExp(`--${name}:\\s*(#[\\da-f]{6});`, 'u').exec(where);
      return found?.[1];
    };
    let pairs = 0;
    for (const [theme, block] of Object.entries(palettes)) {
      for (const ink of ['text', 'text-dim', 'text-faint', 'accent-text', 'danger']) {
        for (const paper of ['bg', 'bg-raised', 'bg-sunken']) {
          const [a, b] = [colour(block, ink), colour(block, paper)];
          if (!a || !b) continue;
          pairs++;
          assert.ok(contrast(a, b) >= Number(threshold[1]),
            `${theme}: --${ink} on --${paper} is ${contrast(a, b).toFixed(2)}:1, under the ` +
              `${threshold[1]}:1 the palette says this text has to reach`);
        }
      }
      const [on, accent] = [colour(block, 'accent-on'), colour(block, 'accent')];
      if (on && accent) {
        pairs++;
        assert.ok(contrast(on, accent) >= Number(threshold[1]),
          `${theme}: --accent-on is ${contrast(on, accent).toFixed(2)}:1 on --accent`);
      }
    }
    assert.ok(pairs >= 24, `only ${pairs} colour pairs were checked across the two themes`);

    /*
      And High Contrast, which keeps none of these: it repaints colours and fills in the reader's
      own palette. Whatever a colour or a fill alone was saying has to say it again there — every
      "you are here" mark, every grid whose lines are a gap over its parent's fill, and the
      figure, which is nothing but fills.
    */
    const forced = [...sheet.matchAll(/@media \(forced-colors: active\) \{([\s\S]*?)\n\}/gu)]
      .map(([, block]) => block).join('\n');
    const saidInColour = new Set(['.dot']);
    for (const [, marked] of sheet.matchAll(/\n([^{}\n,]*\[aria-current='[a-z]+'\])[ ,\n{]/gu)) {
      saidInColour.add(marked.trim());
    }
    for (const [, grid, body] of sheet.matchAll(/\n(\.[\w-]+) \{([^{}]*)\}/gu)) {
      if (/\sgap: 1px;/u.test(body) && /background: var\(--line/u.test(body)) saidInColour.add(grid);
    }
    assert.ok(saidInColour.size >= 6, `found ${saidInColour.size} things said in colour alone`);
    const lost = [...saidInColour].filter((selector) => !forced.includes(selector));
    assert.deepEqual(lost, [], `High Contrast repaints what these say in colour alone: ${lost.join(', ')}`);
  });

  it('sizes the longest contents list the way two rules reason about it', async () => {
    /*
      Two rules in `styles.css` justify themselves with the size of the longest page, and both
      had the wrong number.

      The contents box: "The reference pages have long contents lists; the box scrolls rather
      than pushing [...] so a list of 53 entries still reads as a structure rather than a
      wall." The permalink: "The anchor is `tabindex="-1"` and `aria-hidden="true"` —
      deliberately, since announcing fifty-three 'link, permalink' stops on the warnings page
      would cost more than it gives."

      The warnings page has **57** headings — eleven `##` and forty-six `###` — and has had
      for a while. Both figures were four short, in two places and in two spellings, and both
      are the premise of a decision rather than decoration: one says a scrolling box is needed
      instead of a list that pushes the page down, the other says a screen reader should not
      be made to announce every one of them.

      Derived from the Markdown, skipping fenced blocks so a `###` inside a code sample is not
      a heading. And the page is checked for still being the longest, because "on the warnings
      page" is the other half of the claim — if some other page overtook it, both sentences
      would be reasoning about the wrong worst case.

      The permalink's own mechanism goes with it. It is `aria-hidden` and out of the tab order
      on purpose, which is what makes the count an argument at all, and the comment records
      that a `:focus` rule was removed because it could never fire — so there has to not be
      one.
    */
    const headingsIn = (text) => {
      let fenced = false;
      let count = 0;
      for (const line of text.split('\n')) {
        if (line.startsWith('```')) { fenced = !fenced; continue; }
        if (!fenced && /^#{2,3} /u.test(line)) count++;
      }
      return count;
    };
    const counts = new Map();
    for (const name of (await readdir(path.join(ROOT, 'website/content')))
      .filter((page) => page.endsWith('.md'))) {
      counts.set(name, headingsIn(await read(path.join('website/content', name))));
    }
    const [longest, most] = [...counts].sort((a, b) => b[1] - a[1])[0];
    assert.equal(longest, 'warnings-and-errors.md',
      `${longest} has ${most} headings, more than the warnings page the rules name`);

    const sheet = await read('website/src/styles.css');
    const WORDS = { 'fifty-one': 51, 'fifty-two': 52, 'fifty-three': 53, 'fifty-four': 54,
      'fifty-five': 55, 'fifty-six': 56, 'fifty-seven': 57, 'fifty-eight': 58,
      'fifty-nine': 59, sixty: 60 };
    const asDigits = /a\s+list\s+of\s+(\d+)\s+entries/u.exec(sheet);
    assert.ok(asDigits, 'the contents box no longer says how long a list it is sized for');
    assert.equal(Number(asDigits[1]), most,
      `the contents rule is sized for ${asDigits[1]} entries and the longest page has ${most}`);
    const asWords = /announcing\s+([\w-]+)\s+"link, permalink"\s+stops/u.exec(sheet);
    assert.ok(asWords, 'the permalink rule no longer says how many stops it is sparing');
    assert.equal(WORDS[asWords[1]], most,
      `the permalink rule counts ${asWords[1]} stops and the longest page has ${most}`);

    // And the mechanism the count is an argument for.
    // Emitted by the renderer, not the prerenderer: markdown.js builds the heading.
    const renderer = await read('website/src/lib/markdown.js');
    const permalink = /class="prose__anchor"[^>]*>/u.exec(renderer);
    assert.ok(permalink, 'the renderer no longer puts a permalink in the markup');
    for (const attribute of ['tabindex="-1"', 'aria-hidden="true"']) {
      assert.ok(permalink[0].includes(attribute),
        `the permalink is missing ${attribute}, which is what keeps it out of the tab order`);
    }
    assert.doesNotMatch(sheet, /\.prose__anchor:focus\b/u,
      'a :focus rule is back on the permalink, which is out of the tab order and cannot fire');
    // And out of the heading's text, which a reader selects to copy: it came along as a trailing #.
    assert.match(/\n\.prose__anchor \{([^}]*)\}/u.exec(sheet)[1], /user-select:\s*none;/u,
      'copying a heading takes its permalink\'s # along again');
  });

  it('shows without a pointer what the pointer brings in', async () => {
    /*
      Two things on the site appear only under the mouse: a heading's permalink and a doc card's
      arrow. The permalink had a rule for a touch screen, which has no hover to bring it in with;
      the arrow had none, so a phone never showed it, and nothing for the keyboard either, so a
      card reached with Tab kept it hidden behind its focus ring. A heading takes no focus, which
      is why its permalink answers to the touch rule alone.
    */
    const sheet = await read('website/src/styles.css');
    const touch = [...sheet.matchAll(/@media \(hover: none\) \{([\s\S]*?)\n\}/gu)].map((m) => m[1]).join('\n');
    const brought = [...sheet.matchAll(/^([^\n{}]*?):hover (\.[\w-]+)/gmu)];
    assert.ok(brought.length >= 2, `only ${brought.length} rules bring something in on hover`);
    for (const [, host, target] of brought) {
      assert.ok(touch.includes(`${target} {`), `${target} appears under the mouse and never on a touch screen`);
      if (/^\.prose h[23]$/u.test(host)) continue;
      assert.ok(sheet.includes(`${host}:focus-visible ${target}`),
        `${target} appears under the mouse and not when ${host} is reached from the keyboard`);
    }
  });

  it('keeps the skip link worth having, and counts what it skips', async () => {
    /*
      The skip link's rule opens with the reason it is written the way it is:

          Off-screen until focused, rather than display:none, which would take it out of the
          tab order and defeat the point. A documentation page opens with the header and an
          eleven-item sidebar, so reaching the prose by keyboard meant fifteen tab stops on
          every page.

      Both halves were unchecked, and the first is a trap laid out in the comment itself.
      `display: none` is the obvious way to hide something, it looks correct in every
      screenshot, and it removes the element from the tab order — so the one control that
      exists to be reached by keyboard becomes unreachable by keyboard. Nothing about the page
      changes for anyone who is not tabbing through it.

      The second is a count. Measured in a browser at 375x812 it is exactly fifteen: the brand,
      Docs, GitHub and the theme toggle — `CLI` and `Correctness` carry `nav__hide-sm` and are
      gone at that width — followed by the eleven sidebar links. So it is the header's
      surviving controls plus one link per documentation page, and it moves whenever either
      does. Derived from both here rather than written down.
    */
    const sheet = await read('website/src/styles.css');
    const rule = /\n\.skip \{([^}]*)\}/u.exec(sheet);
    assert.ok(rule, 'the skip link has no rule of its own any more');
    assert.doesNotMatch(rule[1], /display:\s*none/u,
      'the skip link is display:none, which takes it out of the tab order it exists to serve');
    assert.match(rule[1], /position:\s*absolute/u,
      'the skip link is no longer positioned off-screen');
    const parked = /top:\s*(-[\d.]+)rem;/u.exec(rule[1]);
    assert.ok(parked, 'the skip link no longer sits above the viewport until it is focused');
    const focused = /\n\.skip:focus \{([^}]*)\}/u.exec(sheet);
    assert.ok(focused, 'nothing brings the skip link back on screen when it is focused');
    const shown = /top:\s*([\d.]+)rem;/u.exec(focused[1]);
    assert.ok(shown && Number(shown[1]) >= 0,
      `focusing the skip link moves it to ${shown?.[1]}rem, which is still off-screen`);

    /* And the count, from the nav it is skipping and the pages it is skipping past. */
    const nav = /<nav class="nav"[\s\S]*?<\/nav>`;/u.exec(await read('website/scripts/prerender.mjs'));
    assert.ok(nav, 'the prerendered header is gone or reshaped');
    /*
      Three kinds of control in that template: the `headerLink()` calls, the plain anchors
      (the brand and GitHub), and the interpolated toggle. Counting `<a href=` alone misses
      the brand, which carries a class first.
    */
    const controls = [...nav[0].matchAll(/headerLink\(|<a |\$\{THEME_TOGGLE\}/gu)].length;
    const hiddenOnPhones = [...nav[0].matchAll(/nav__hide-sm/gu)].length;
    const pages = (await readdir(path.join(ROOT, 'website/content')))
      .filter((name) => name.endsWith('.md')).length;
    const stops = controls - hiddenOnPhones + pages;
    const words = { thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17,
      eighteen: 18 };
    const claimed = /meant\s+([\w-]+)\s+tab\s+stops/u.exec(sheet);
    assert.ok(claimed, 'the comment no longer says how many tab stops the link saves');
    assert.equal(words[claimed[1]], stops,
      `the header keeps ${controls - hiddenOnPhones} controls on a phone and there are ` +
        `${pages} pages, which is ${stops} tab stops, not ${claimed[1]}`);
  });

  it('puts the page before the list of the other pages on a phone', async () => {
    /*
      `styles.css` makes a promise about the phone layout and implements it in one
      declaration:

          On a phone the page you asked for comes first, and the list of the other ten comes
          after it. [...] eleven sidebar links [...] filling the whole first screen of a
          375x812 phone. On the CLI reference the title landed at y=624, at the very bottom
          edge, and the first sentence of the page at y=1333 — a screen and a half of
          navigation before the thing a search result had just promised.

      The fix is `order: 2` on the collapsed sidebar inside the max-width block. Measured in a
      browser at 375x812 it works: the article sits at y=68 and the nav below the whole of it.

      Two things hold it up and nothing checked either.

      The first is the declaration. Drop it and a reader arriving from a search result gets the
      navigation first again, which is invisible to anyone looking at a laptop — the two-column
      layout above the breakpoint is unaffected, so the page looks right to whoever changed it.

      The second is quieter: **`order` does nothing outside a flex or grid container.** `.docs`
      is `display: grid` today. Change it to `display: block` for any reason and the
      declaration stays in the file, reads as though it is doing its job, and does nothing at
      all. The comment two blocks down already describes this shape of failure on the 404 —
      "`order` did nothing there, the border did" — so it is the known way for this rule to
      stop working.

      Held statically, because `npm test` has no browser: the breakpoint the comment names, the
      order being behind the article's default of 0, and the container still being one of the
      two display types that make `order` mean anything.
    */
    const sheet = await read('website/src/styles.css');
    const promise = sheet.slice(sheet.indexOf('On a phone the page you asked for comes first'));
    assert.ok(promise.length > 200, 'the phone-layout promise is gone from the stylesheet');
    const breakpoint = /collapses to one at (\d+)px/u.exec(promise);
    assert.ok(breakpoint, 'the comment no longer says where the two columns collapse');

    const container = /\n\.docs \{([^}]*)\}/u.exec(sheet);
    assert.ok(container, 'the documentation layout no longer has a container rule');
    const display = /display:\s*(\w+);/u.exec(container[1]);
    assert.ok(display && ['grid', 'flex'].includes(display[1]),
      `.docs is display:${display?.[1]}, and \`order\` does nothing outside grid or flex`);

    const collapsed = new RegExp(
      `@media \\(max-width: ${breakpoint[1]}px\\) \\{\\s*\\.docs__nav:not\\(\\.docs__nav--static\\) \\{([^}]*)\\}`,
      'u',
    ).exec(sheet);
    assert.ok(collapsed,
      `nothing restyles the collapsed sidebar at ${breakpoint[1]}px, which is where the ` +
        'comment says the columns become one');
    const order = /order:\s*(\d+);/u.exec(collapsed[1]);
    assert.ok(order, 'the collapsed sidebar no longer declares an order, so it comes first again');
    assert.ok(Number(order[1]) > 0,
      `the sidebar's order is ${order[1]}, which does not put it after an article at the ` +
        'default of 0');

    // Room for text a reader has enlarged. At 375px with the browser's text set to Large the
    // header's row put the theme button off the edge, and the readout's ten-digit time ran into
    // the next column, each from a size fixed in pixels around text that grows. And the docs
    // sidebar, stuck under the header, held its last entry below a 650px window's edge.
    const sidebar = /\n\.docs__nav \{([^}]*)\}/u.exec(sheet)[1];
    assert.match(sidebar, /max-height:[^;]*100vh[^;]*;[\s\S]*overflow-y:\s*auto;/u,
      'the sticky sidebar no longer scrolls itself, so a window shorter than it hides its foot');
    assert.match(collapsed[1], /max-height:\s*none;/u,
      'the collapsed sidebar keeps the sticky one\'s cap, and scrolls inside a box on a phone');
    const header = /\n\.nav \{([^}]*)\}/u.exec(sheet)[1];
    assert.doesNotMatch(header, /\n\s*height:/u,
      'the header has a fixed height again, which a second line of links would spill out of');
    assert.match(/\n\.nav__inner \{([^}]*)\}/u.exec(sheet)[1], /flex-wrap:\s*wrap;/u,
      'the header row no longer wraps, so with Large text its theme button sits off the edge');
    const readout = /\n\.scope__readout-row \{([^}]*)\}/u.exec(sheet)[1];
    assert.doesNotMatch(readout, /\d+px/u,
      'the readout is sized in pixels again, and enlarged text overruns its columns');
    // And a word longer than the line: a diagnostic code as a heading, a bare URL, the landing
    // page's "Documentation", each made a page wider than the phone with the text at Large.
    assert.match(/\nbody \{([^}]*)\}/u.exec(sheet)[1], /overflow-wrap:\s*break-word;/u,
      'a word longer than the screen is wide pushes the page sideways again');
    assert.match(/\n\.footer__links \{([^}]*)\}/u.exec(sheet)[1], /flex-wrap:\s*wrap;/u,
      'the footer\'s links no longer wrap, so with Very Large text "Changelog" is off a 320px screen');
    assert.match(/\n\.doc-footer \{([^}]*)\}/u.exec(sheet)[1], /flex-wrap:\s*wrap;/u,
      'a page\'s previous and next links no longer wrap, and two long titles outgrow a phone');
    // And the contents box's one column, which sized itself to the longest word in the list and
    // with the text at Large scrolled the warnings page's entries sideways out of the box.
    assert.match(/\n\.docs__toc \{([^}]*)\}/u.exec(sheet)[1], /grid-template-columns:\s*minmax\(0, 1fr\);/u,
      'the contents box sizes its column to its longest word again, and scrolls sideways with the text enlarged');
    // And the landing page's one command, which held to a line scrolled its end out of sight
    // instead: "npx edf2csv recor" on a 375px phone with the text at Large.
    assert.doesNotMatch(/\n\.command__text \{([^}]*)\}/u.exec(sheet)[1], /white-space:\s*nowrap/u,
      'the install command is held to one line again, and a phone shows only the start of it');
    // Which wrapped, it needs its prompt on the first line: centred in the bar, the $ sat between
    // the command's two lines, belonging to neither.
    assert.match(/\n\.command \{([^}]*)\}/u.exec(sheet)[1], /align-items:\s*baseline;/u,
      'the prompt is centred in the command bar again, between the lines of a command that wraps');
    // And the docs cards inside the grid that clips them: a 250px floor in a 240px grid cut 12px
    // off every card on a 280px screen, and a title row that could not wrap put the arrow over
    // the edge at 320px with the text at Very Large.
    assert.match(/\n\.doc-cards \{([^}]*)\}/u.exec(sheet)[1], /minmax\(min\([\d.]+px, 100%\), 1fr\)/u,
      'the docs cards have a floor wider than a narrow screen\'s grid again, and it cuts them off');
    assert.match(/\n\.doc-card__title \{([^}]*)\}/u.exec(sheet)[1], /flex-wrap:\s*wrap;/u,
      'a card\'s arrow can no longer take a line of its own, and runs past the card');
    // And the sampling-rate comparison's one column, which sized itself to the widest thing in it
    // that could not break and made the landing page 305px wide on a 280px screen.
    assert.match(/\n\.rates \{([^}]*)\}/u.exec(sheet)[1], /grid-template-columns:\s*minmax\(0, 1fr\);/u,
      'the sampling-rate comparison sizes its column to its content again, wider than a narrow screen');
  });

  it('offsets an in-page jump once, as the stylesheet says it must', async () => {
    /*
      `styles.css` carries an instruction not to do something again, and nothing enforced it.

      "`scroll-padding-top` here and `scroll-margin-top` on the headings were both 6rem, and
      the two add: a contents entry left its heading 192px down the viewport instead of 96,
      which is 124px clear of a 68px header. `scroll-padding-top` is the one kept because it
      belongs to the scroller and so covers every target, including the skip link's `#main` and
      any anchor added later; the pair on h2 and h3 covered exactly those two elements."

      Re-adding `scroll-margin-top` to a heading is a one-line edit that looks like a fix. It
      brings the bug straight back, and the symptom is a jump that lands a bit low — not broken,
      just wrong, on every contents entry on every page, with the paragraph explaining why it
      must not exist sitting ten lines above it.

      So the absence is asserted, not just the value. Then the three figures, which are the
      whole of the argument: the offset the scroller keeps, the header it is clearing, and the
      arithmetic between them.

      The arithmetic rests on `1rem` being 16px, which holds only while nothing sets a root
      font-size. That is asserted too, because the comment would otherwise be quietly wrong
      about a number it never states.
    */
    const sheet = await read('website/src/styles.css');
    const comment = sheet.slice(sheet.indexOf('One offset for an in-page jump'));
    const explanation = comment.slice(0, comment.indexOf('*/'));
    assert.ok(explanation.length > 300, 'the one-offset explanation is gone from the stylesheet');

    assert.doesNotMatch(sheet, /^\s*scroll-margin-top\s*:/mu,
      'scroll-margin-top is back in the stylesheet, and it adds to scroll-padding-top — the ' +
        'bug the comment above it is about');

    const declared = /\n\s*scroll-padding-top:\s*([\d.]+)rem;/u.exec(sheet);
    assert.ok(declared, 'the scroller no longer pads for the header at all');
    const said = /were both ([\d.]+)rem/u.exec(explanation);
    assert.ok(said, 'the explanation no longer says what the two offsets were');
    assert.equal(said[1], declared[1],
      `the scroller pads ${declared[1]}rem and the comment calls it ${said[1]}rem`);

    // No root font-size, so a rem is the browser's 16px and the pixel figures below mean
    // what they say.
    assert.doesNotMatch(sheet, /\bhtml\s*\{[^}]*font-size\s*:/u,
      'a root font-size makes every pixel figure in that comment something else');
    const rem = 16;
    const offset = Number(declared[1]) * rem;

    const header = /\n\s*min-height:\s*(\d+)px;/u.exec(sheet.slice(sheet.indexOf('.nav {')));
    assert.ok(header, 'the header no longer declares a height');
    // `\s+` between every word: the comment wraps mid-figure, between "124px" and "clear".
    const doubled = /(\d+)px\s+down\s+the\s+viewport/u.exec(explanation);
    assert.ok(doubled, 'the comment no longer says how far down the doubled offset put a heading');
    assert.equal(Number(doubled[1]), offset * 2,
      `two ${declared[1]}rem offsets add to ${offset * 2}px and the comment says ${doubled[1]}`);

    const clear = /(\d+)px\s+clear\s+of\s+a\s+(\d+)px\s+header/u.exec(explanation);
    assert.ok(clear, 'the comment no longer says what that left clear of the header');
    assert.equal(Number(clear[2]), Number(header[1]),
      `the header is ${header[1]}px and the comment calls it ${clear[2]}px`);
    assert.equal(Number(clear[1]), offset * 2 - Number(header[1]),
      `${offset * 2}px above a ${header[1]}px header leaves ` +
        `${offset * 2 - Number(header[1])}px clear, and the comment says ${clear[1]}`);
    assert.ok(explanation.includes(` instead of ${offset}`),
      `the comment no longer says a single offset puts a heading ${offset}px down`);
  });

  it('links to pages the site actually serves', async () => {
    /*
      The site serves its pages under /docs/, and a link written without that prefix is a 404
      that nothing notices — the markdown renders, the text reads sensibly, and only a click
      finds out. One had been sitting in warnings-and-errors.md pointing at
      /cli-reference#synopsis while every other internal link on the site used /docs/.

      Anchors are checked too, since a heading can be renamed without the links to it moving.
    */
    /*
      The site's own slug function, not a copy of it.

      This test carried its own rule — lowercase, then every run of non-alphanumerics to a
      hyphen — and the site's keeps hyphens as themselves. So `## --layout` is `--layout` on
      the page and was `layout` here: this would have called a working link broken, and,
      worse, passed a link to `#layout` that resolves to nothing. A link checker with its own
      idea of where links point is not a link checker.

      From slug.js rather than markdown.js, which imports `marked`. The package has no
      dependencies and `npm test` runs with none installed, so importing the renderer here
      broke every publish from 0.5.1 to 0.5.12 on `Cannot find package 'marked'` — while the
      suite passed on a machine where the website's node_modules happened to be there.
    */
    const { slugify } = await import(path.join(ROOT, 'website/src/lib/slug.js'));
    const { readdir } = await import('node:fs/promises');

    const names = (await readdir(path.join(ROOT, 'website/content'))).filter((n) => n.endsWith('.md'));
    const anchors = new Map();
    for (const name of names) {
      const text = await read(path.join('website/content', name));
      anchors.set(
        name.slice(0, -3),
        new Set([...text.matchAll(/^#{2,6} (.+)$/gmu)].map((m) => slugify(m[1]))),
      );
    }

    // A heading ending in ` #` loses the # to Markdown's closing sequence. The page read "Labels
    // that literally start with" while its contents entry, which reads the line, kept the #.
    const closed = [];
    for (const name of names) {
      let fenced = false;
      for (const line of (await read(path.join('website/content', name))).split('\n')) {
        if (/^ {0,3}(```|~~~)/u.test(line)) fenced = !fenced;
        else if (!fenced && /^#{1,6} .*[ \t]#+[ \t]*$/u.test(line)) closed.push(`${name}: ${line}`);
      }
    }
    assert.deepEqual(closed, [], `the page drops the trailing # of these headings:\n${closed.join('\n')}`);

    /*
      Same-page links are matched too, which the pattern here did not do.

      It required an href beginning with `/`, so `[described above](#some-heading)` — a link
      to a heading in the file being edited — was not examined at all. That is the form most
      exposed to the rename this check exists to catch: the heading and the link to it sit in
      one file, and renaming the heading is the edit that breaks the link, with nothing
      between them to notice. Eleven of them were going unread while the comment above said
      anchors were checked.
    */
    const broken = [];
    let sameFile = 0;
    for (const name of names) {
      const text = await read(path.join('website/content', name));
      for (const [, label, href] of text.matchAll(/\[([^\]]+)\]\(([/#][^)]*)\)/gu)) {
        if (href.startsWith('#')) {
          sameFile++;
          if (!anchors.get(name.slice(0, -3)).has(href.slice(1))) {
            broken.push(`${name}: [${label}](${href}) names no heading on its own page`);
          }
          continue;
        }
        const [route, fragment] = href.split('#');
        const slug = route.replace(/^\/docs\//u, '').replace(/\/$/u, '');
        if (!route.startsWith('/docs/')) {
          broken.push(`${name}: [${label}](${href}) is not under /docs/`);
        } else if (!anchors.has(slug)) {
          broken.push(`${name}: [${label}](${href}) names no page`);
        } else if (fragment && !anchors.get(slug).has(fragment)) {
          broken.push(`${name}: [${label}](${href}) names no heading on that page`);
        }
      }
    }
    assert.deepEqual(broken, [], broken.join('\n'));
    assert.ok(sameFile >= 8, `expected the pages to link within themselves, found ${sameFile}`);

    /*
      And the links the site writes in its own source, which are not Markdown and so were not
      in the walk above.

      The header is three of them — Docs, CLI, Correctness — and it is on every page the site
      serves. They are spelled out as literals twice over, once in `prerender.mjs` for the
      HTML that ships and once in `Nav.jsx` for the app that takes over, which is the same
      doubling 0.10.21 found in the footer. The landing page has a fourth.

      Rename a page and every one of those 404s on every page at once, while the walk above
      stays green: it reads `[label](/docs/...)` out of `website/content`, and a header is not
      written in Markdown and does not live there. The most-rendered link on the site was the
      one nothing resolved — which is the lesson of 0.10.21 and 0.10.23 in a third place.

      Only literal slugs. `/docs/${doc.slug}` is the renderer iterating the pages it just read
      and cannot name one that is not there.
    */
    const typed = [];
    let literal = 0;
    const sources = ['website/scripts/prerender.mjs', 'website/scripts/docs-index.mjs',
      'website/src/App.jsx'];
    for (const dir of ['website/src/components', 'website/src/lib']) {
      for (const name of await readdir(path.join(ROOT, dir))) {
        if (/\.(?:jsx|js)$/u.test(name)) sources.push(`${dir}/${name}`);
      }
    }
    for (const where of sources) {
      for (const [, , slug] of (await read(where)).matchAll(/(["'`])\/docs\/([a-z][a-z0-9-]*)/gu)) {
        literal++;
        if (!anchors.has(slug)) typed.push(`${where}: links /docs/${slug}, which is not a page`);
      }
    }
    assert.ok(literal >= 6, `only ${literal} spelled-out docs links were found in the site's source`);
    assert.deepEqual(typed, [], typed.join('\n'));

    /*
      And how many pages the site's own source believes there are, which is written out in
      words eight times and read by nothing.

      `prerender.mjs`: "shipping React to eleven static pages", "eleven near-identical title
      cards would say less than one good one", "a list of eleven section titles, none of which
      is the thing they came to look up", "the sidebar lists eleven titles". `styles.css`: an
      "eleven-item sidebar" twice — once justifying the skip link, once the print stylesheet —
      and "eleven sidebar links, 448px of them" for the phone layout.

      Every one of those is a design decision with the count as its premise: whether a skip
      link is needed, whether cards beat a list, what a print sheet is spent on, whether a
      collapsed sidebar swamps a phone screen. Add a twelfth documentation page — the ordinary
      thing that happens to a documentation site — and all eight understate the problem they
      exist to describe, with nothing failing.

      The phone comment also had it slightly wrong in the other direction: "eleven links to
      other pages" when one of the eleven is the page being read. It says so now, and the
      sentence above it, "the list of the other ten", is checked as the complement.

      The noun list is the weak part of this and the floor is what protects it: a rewording
      that escaped every phrasing below would leave fewer than seven matches and fail, rather
      than passing with nothing checked.
    */
    const COUNTS = { nine: 9, ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14,
      fifteen: 15, sixteen: 16 };
    const NOUN = '(?:static\\s+pages?|title\\s+cards?|section\\s+titles?|titles?' +
      '|item\\s+sidebar|sidebar\\s+links?)';
    const counted = new RegExp(
      `\\b(${Object.keys(COUNTS).join('|')})\\b[\\s-]+(?:[a-z]+[\\s-]+){0,2}?${NOUN}`, 'giu');
    const believed = [];
    for (const where of ['website/scripts/prerender.mjs', 'website/src/styles.css']) {
      const text = await read(where);
      for (const [phrase, word] of text.matchAll(counted)) {
        believed.push({ where, phrase: phrase.replace(/\s+/gu, ' '), n: COUNTS[word.toLowerCase()] });
      }
    }
    assert.ok(believed.length >= 7,
      `the site's source states how many pages it has ${believed.length} times, which is ` +
        'fewer than the places that say it');
    for (const { where, phrase, n } of believed) {
      assert.equal(n, anchors.size, `${where} says "${phrase}" and the site has ${anchors.size}`);
    }
    // And the README, whose instructions for adding a page said nothing else needed editing,
    // while each of these files states the count and fails here the moment a page is added.
    const adding = /Adding a page is([\s\S]*?)\n\n/u.exec(await read('website/README.md'));
    assert.ok(adding, 'website/README.md no longer says how to add a page');
    for (const where of new Set(believed.map((one) => one.where))) {
      assert.ok(adding[1].includes(where.replace(/^website\//u, '')),
        `adding a page means editing ${where}, and the README's instructions for it do not say so`);
    }
    // CONTRIBUTING.md repeats the instruction in a sentence, and said the same.
    const contributing = /adding one is a matter of (.*?)\.(?:\s|$)/u.exec((await read('CONTRIBUTING.md')).replace(/\s+/gu, ' '));
    assert.ok(contributing, 'CONTRIBUTING.md no longer says how to add a documentation page');
    assert.match(contributing[1], /count the pages[^)]*website\/README\.md/u,
      `CONTRIBUTING.md says adding a page is "${contributing[1]}", which leaves out the comments that count them`);

    const complement = /the list of the other (\w+)/u.exec(await read('website/src/styles.css'));
    assert.ok(complement, 'the phone-layout comment no longer counts the pages beside this one');
    assert.equal(COUNTS[complement[1].toLowerCase()], anchors.size - 1,
      `the stylesheet calls them "the other ${complement[1]}" of ${anchors.size} pages`);

    /*
      And the links out of the repository's own documents, which point at the same pages by
      absolute URL and were resolved by nothing.

      The walk above reads `website/content` and follows relative hrefs. README.md, SECURITY.md
      and CONTRIBUTING.md are not part of the site, so they link into it the only way they can —
      `https://edf2csv.vercel.app/docs/...` — and those are the links a reader follows from
      GitHub, before they have seen the site at all. SECURITY.md has two, one of them carrying
      the anchor of a heading: it tells somebody deciding whether they have found a
      vulnerability to go and read `#formula_label`. Rename that heading and the security
      policy sends a reporter to the top of a page and no further.

      Resolved against the same page and anchor sets the walk above built, with the site's own
      slugify, so the two halves of this check agree about what a heading is called.
    */
    /*
      And the links that go the other way, back into the repository by branch and by path.

      0.10.14 resolved the absolute links into the *site*. These are the other kind: four
      places link a file in this repository through GitHub, and every one of them spells out
      a branch and a path —

          https://github.com/tayal-sarthak/edf2csv/blob/main/SECURITY.md
          https://github.com/tayal-sarthak/edf2csv/blob/main/docs/CHANGELOG.md

      — in README.md, in warnings-and-errors.md, in the landing page's footer and in the
      prerenderer's changelog constant. 0.10.21 made the two footers agree with each other;
      agreeing with each other is not the same as being right.

      Rename the default branch and all four 404. Move either file and the link that names it
      does, including the one in the warnings page that sends a reader to the security policy
      for what to do about a field a spreadsheet will execute.

      Both halves are answerable here: the branch against the one CI watches, which is this
      repository's own statement of which branch is the branch, and the path against the files
      git is actually tracking.
    */
    const watched = /branches: \[([^\]]+)\]/u.exec(await read('.github/workflows/ci.yml'));
    assert.ok(watched, 'ci.yml no longer says which branch it watches');
    const branch = watched[1].split(',')[0].trim();
    /*
      Walked rather than listed, which the release that added this got wrong.

      0.10.22 scanned six files named by hand — the six that happened to carry such a link
      when I went looking. One release earlier, 0.10.21's own entry had ended: "a guard written
      from the copies you happened to open is a guard against the drift you already found." Ten
      of the eleven documentation pages were off the list, as was every other component.

      So: every Markdown file at the root, every documentation page, and every source file of
      the site. A `blob/main/...` added to any of them is covered the day it is written.
    */
    const places = ['README.md', 'SECURITY.md', 'CONTRIBUTING.md'];
    for (const [dir, suffix] of [
      ['website/content', '.md'],
      ['website/scripts', '.mjs'],
      ['website/src', '.jsx'],
      ['website/src/components', '.jsx'],
      ['website/src/lib', '.js'],
    ]) {
      for (const name of await readdir(path.join(ROOT, dir))) {
        if (name.endsWith(suffix)) places.push(`${dir}/${name}`);
      }
    }
    places.push('website/README.md');
    assert.ok(places.length >= 25, `only ${places.length} files were walked for repository links`);

    const inRepo = [];
    let linked = 0;
    for (const where of places) {
      const text = await read(where);
      for (const [, named, file] of [...text.matchAll(
        /github\.com\/[\w-]+\/[\w-]+\/(?:blob|tree|raw)\/([\w.-]+)\/([^)"'`\s]+)/gu,
      )]) {
        linked++;
        if (named !== branch) inRepo.push(`${where}: links branch "${named}", not "${branch}"`);
        const here = await stat(path.join(ROOT, file)).then(() => true, () => false);
        if (!here) inRepo.push(`${where}: links ${file}, which this repository does not have`);
      }
    }
    assert.deepEqual(inRepo, [], inRepo.join('\n'));
    assert.ok(linked >= 4, `only ${linked} links back into this repository were found`);

    const outward = [];
    let absolute = 0;
    for (const where of ['README.md', 'SECURITY.md', 'CONTRIBUTING.md']) {
      const text = await read(where);
      for (const [, href] of text.matchAll(/\(https:\/\/edf2csv\.vercel\.app([^)]*)\)/gu)) {
        absolute++;
        if (href === '' || href === '/') continue;
        const [route, fragment] = href.split('#');
        const slug = route.replace(/^\/docs\//u, '').replace(/\/$/u, '');
        if (!route.startsWith('/docs/')) {
          outward.push(`${where}: ${href} is not under /docs/`);
        } else if (!anchors.has(slug)) {
          outward.push(`${where}: ${href} names no page`);
        } else if (fragment && !anchors.get(slug).has(fragment)) {
          outward.push(`${where}: ${href} names no heading on that page`);
        }
      }
    }
    assert.deepEqual(outward, [], outward.join('\n'));
    assert.ok(absolute >= 3, `only ${absolute} links into the site were found outside it`);
  });

  it('cites the version being released', async () => {
    /*
      CITATION.cff said 0.4.19 while package.json said 0.5.26 — 107 releases behind. It is the
      file a citation is generated from, so it is the one number that ends up in somebody
      else's bibliography rather than only on this page.
    */
    const manifest = JSON.parse(await read('package.json'));
    const citation = await read('CITATION.cff');
    const declared = /^version:\s*(.+)$/mu.exec(citation);
    assert.ok(declared, 'CITATION.cff declares no version');
    assert.equal(declared[1].trim(), manifest.version);

    /*
      The lockfile records it in two places, and had drifted further than CITATION.cff ever
      did: 0.5.51 against a package at 0.6.8, fifty-eight releases. Nothing breaks — `npm ci`
      does not read the field and `npm install` rewrites it — but it is the same version
      claimed by the same tree, and a reader checking out a tag finds it disagreeing with the
      tag. The guard above exists because that file drifted 107 releases; this one costs two
      more lines.
    */
    const lock = JSON.parse(await read('package-lock.json'));
    assert.equal(lock.version, manifest.version, 'package-lock.json is at a different version');
    assert.equal(lock.packages['']?.version, manifest.version, 'the lockfile root entry differs');

    /*
      And the date it was released, which the file did not carry at all.

      `date-released` is where every citation format gets its year. Without it GitHub's "Cite
      this repository" produced an APA line with no year in it and a BibTeX entry with no
      `year` field — from the one file in this repository whose entire purpose is being
      correct in somebody else's bibliography.

      Shape, not freshness: a real calendar date, in the format CFF 1.2.0 asks for, and not in
      the future. A stale date is a smaller problem than an absent one, and no check here can
      tell "the release was yesterday" from "the field was forgotten".
    */
    const released = /^date-released:\s*(.+)$/mu.exec(citation);
    assert.ok(released, 'CITATION.cff declares no date-released');
    const day = released[1].trim();
    assert.match(day, /^\d{4}-\d{2}-\d{2}$/u, `date-released is not YYYY-MM-DD: ${day}`);
    const parsed = new Date(`${day}T00:00:00Z`);
    assert.ok(!Number.isNaN(parsed.getTime()), `date-released is not a real date: ${day}`);
    assert.ok(parsed.getTime() <= Date.now(), `date-released is in the future: ${day}`);
    // So the release steps have to say it, since nothing here will: they listed the version's
    // four homes, and a release cut by them left the date at the release before.
    const steps = /## Releases\n([\s\S]*)/u.exec(await read('CONTRIBUTING.md'));
    assert.ok(steps && /`date-released`/u.test(steps[1]),
      'CONTRIBUTING.md\'s release steps leave out date-released, which no check here can catch going stale');
    // And the page that answers "How do I cite edf2csv" names this file, which it did not: it
    // gave a methods sentence and left the reader to write the reference by hand.
    const cite = /## How do I cite edf2csv[^\n]*\n([\s\S]*?)(?:\n## |$)/u.exec(await read('website/content/faq.md'));
    assert.ok(cite, 'the FAQ no longer answers how to cite the tool');
    assert.match(cite[1], /`CITATION\.cff`/u, 'the FAQ says how to cite edf2csv without the file that exists for it');
  });

  it('has a changelog entry for the version being released', async () => {
    /*
      The file records what each version changed, and it stopped: its newest entry was 0.4.19
      while the package was at 0.4.64. Forty-five releases had notes on GitHub and nothing in
      the one place the repository presents as the record.

      Checked against package.json rather than against git tags, and for equality rather than
      for "no further behind": the entry and the bump belong to one commit, which is what
      `release.sh` does and what CONTRIBUTING describes — "the version appears in
      `package.json`, `package-lock.json` and `CITATION.cff`, and `docs/CHANGELOG.md` needs an
      entry headed with it. The suite checks all four agree, so a partial bump fails before it
      can be published."

      This comment used to say the file "may be one entry ahead — the release being prepared
      writes its entry before the version is published", which the assertion below has never
      allowed. Anyone who took it at its word and wrote the entry first was failed by a check
      whose own explanation said they were fine, and told the changelog was behind while it was
      ahead. Half a release is exactly what this is for; the tolerance was the part that was
      wrong.
    */
    const changelog = await read('docs/CHANGELOG.md');
    const newest = /^## (\d+\.\d+\.\d+)$/mu.exec(changelog);
    assert.ok(newest, 'the changelog has no version headings');

    const { version } = JSON.parse(await read('package.json'));
    assert.equal(
      newest[1],
      version,
      `package.json is at ${version} and the newest changelog entry is ${newest[1]}; ` +
        'a release bumps both in one commit',
    );

    /*
      And the rule this document opens by stating, which nothing enforced.

      "The patch number rolls into the minor at 100." It is the only policy this repository has
      about its own version numbers, and it is there because the answer was once different: 0.6
      ran to 149 and 0.7 to 260, and the paragraph explains why that stopped — "two digits is a
      number people can compare; three is a serial". 0.8 ended at exactly 99 and rolled, so the
      rule has been kept once by hand.

      Nothing would have stopped 0.9.100. The check is one comparison and it belongs here,
      against the prose rather than against a number restated in a test, since the paragraph is
      what a reader is told.
    */
    const ceiling = /patch number rolls into the minor at (\d+)/u.exec(changelog);
    assert.ok(ceiling, 'the changelog no longer states where the patch number rolls');
    const [major, minor, patch] = version.split('.').map(Number);
    assert.ok(
      patch < Number(ceiling[1]),
      `${version} is past the roll this changelog states at ${ceiling[1]}; ` +
        `the successor to ${major}.${minor}.${Number(ceiling[1]) - 1} is ${major}.${minor + 1}.0`,
    );
  });

  it('shows the landing page the output that recording really produces', async () => {
    /*
      The page's terminal block is captured output, and the recording it came from lived in
      a comment as a recipe — which made "this is real output" a claim nobody could check
      without rebuilding an 19 MB file by hand from prose. It drifted twice: a row figure in
      0.4.67, a `UTC` suffix the format cannot support in 0.4.68, on the page arguing the
      tool is careful about exactly that.

      So the recipe is a module now, and this rebuilds the recording and compares.
    */
    const jsx = await read('website/src/components/Landing.jsx');
    const block = /const INFO_OUTPUT = `([\s\S]*?)`;/u.exec(jsx);
    assert.ok(block, 'the landing page no longer shows an --info block');
    // The first line is the prompt and command, which no run of the tool prints.
    const shown = block[1].split('\n').slice(2).join('\n').trim();

    const work = await mkdtemp(path.join(tmpdir(), 'edf2csv-landing-'));
    try {
      const { writeSleepStudy } = await import(path.join(ROOT, 'test/fixtures/sleep-study.mjs'));
      const recording = writeSleepStudy(path.join(work, 'sleep-study.edf'));
      const { stdout, stderr } = await run(process.execPath, [CLI, recording, '--info']);
      // The tool prints the path it was given; the page shows the bare name it was run with.
      const actual = `${stdout}${stderr}`.replace(recording, 'sleep-study.edf').trim();
      assert.equal(actual, shown);
      // Coloured as what it is, the command as shell and its output as plain text, as the docs
      // show it: as shell, the table's header row was a comment and -250's minus sat apart.
      assert.match(jsx, /highlight\(INFO_OUTPUT\.slice\(INFO_OUTPUT\.indexOf\('\\n'\)\), 'text'\)/u,
        'the landing page colours what --info prints as if it were shell');
      assert.doesNotMatch(jsx, /highlight\(INFO_OUTPUT, /u, 'the landing page colours the whole --info block as shell');

      /*
        Every page that shows this recording shows the same recording.

        `sleep-study.edf` was four different files across the site: 28800 records here, 3
        records of plain EDF in getting-started, 29550 records at other rates in
        cli-reference, and 3 records with a real patient identifier in edf-format. A reader
        following the pages in order was told the same name meant a different thing each
        time — and getting-started showed a 3-second file and then ran --start 30m on it.
      */
      /*
        Every page, and any path spelling.

        This named three pages and matched `File       sleep-study.edf` exactly, so it never
        looked at recipes.md — which wrote `./sleep-study.edf` and showed a fifth recording
        again: 4 channels, 42.2 MB, plain EDF. A guard against drift that has a hard-coded
        list of where drift can happen is a guard against the drift you already found.
      */
      const pages = (await readdir(path.join(ROOT, 'website/content'))).filter((name) =>
        name.endsWith('.md'),
      );
      let blocks = 0;
      for (const page of pages) {
        const text = await read(`website/content/${page}`);
        for (const [, prefix, shown] of text.matchAll(
          /```(?:text)?\n(File {7}(?:\.\/)?)sleep-study\.edf\n([\s\S]*?)```/gu,
        )) {
          blocks++;
          const want = stdout
            .replace(recording, `${prefix.endsWith('./') ? './' : ''}sleep-study.edf`)
            .split('\n')
            .slice(1)
            .join('\n');
          assert.equal(shown.trim(), want.trim(), page);
        }
      }
      assert.ok(blocks >= 3, `expected the pages to still show this recording, found ${blocks}`);

      /*
        And the CSV samples beside it. Two seconds is enough for every sample shown; the
        page's own figures for the whole recording are the --info block's business, checked
        above. A sample containing an ellipsis is illustrative — channels.csv's columns are
        elided to fit — and only the literal ones are held to being prefixes.
      */
      const out = path.join(work, 'converted');
      await run(process.execPath, [CLI, recording, '--out', out, '--duration', '2', '--quiet']);
      const samples = [
        .../const FILES = \[([\s\S]*?)\n\];/u
          .exec(jsx)[1]
          .matchAll(/name: '([^']+)',[\s\S]*?sample: `([\s\S]*?)`,/gu),
      ];
      assert.ok(samples.length >= 3, `expected the file samples, found ${samples.length}`);

      let checked = 0;
      for (const [, name, sample] of samples) {
        if (sample.includes('...')) continue;
        const written = await readFile(path.join(out, name), 'utf8');
        assert.ok(
          written.startsWith(`${sample}\n`),
          `${name} on the page is not how the conversion starts:\n` +
            `  page: ${JSON.stringify(sample)}\n  file: ${JSON.stringify(written.slice(0, 120))}`,
        );
        checked++;
      }
      assert.ok(checked >= 3, `only ${checked} samples were literal enough to check`);

      /*
        And the ones that elide, which were skipped whole.

        An ellipsis marks where a sample stops, not that what precedes it was made up. The
        rule above read "contains ..." as "unverifiable" and dropped `channels.csv` — the one
        place on this site that names that file's first eight columns and the order they come
        in — along with the two rows under it, which carry a channel's index, unit, rate and
        both calibration points. All of it is output and none of it was compared.

        Line by line and in order, since the sample shows the header, the first channel and
        then a channel at another rate, skipping the two between them. Only the CSV files: the
        `metadata.json` sample is re-wrapped to fit the column it is printed in, so its lines
        are not the file's lines.
      */
      for (const [, name, sample] of samples) {
        if (!sample.includes('...') || !name.endsWith('.csv')) continue;
        const lines = (await readFile(path.join(out, name), 'utf8')).split('\n');
        let at = -1;
        for (const shown of sample.split('\n')) {
          const prefix = shown.replace(/\.\.\.$/u, '');
          assert.ok(prefix.trim() !== '', `${name} shows a line that is only an ellipsis`);
          const found = lines.findIndex((line, i) => i > at && line.startsWith(prefix));
          assert.notEqual(
            found,
            -1,
            `${name} on the page shows a line the conversion does not write:\n  ${prefix}`,
          );
          at = found;
          checked++;
        }
      }
      assert.ok(checked >= 6, `only ${checked} sample lines were checked`);

      /*
        And the JSON one, which is not line-comparable and is not therefore unverifiable.

        `metadata.json`'s sample is re-wrapped to fit the column it is printed in, so the
        rule above rightly leaves it alone — and then nothing else looked at it either. It
        names nine keys under four sections and states seven of their values outright: the
        source's size in bytes, a `sha256` of `null`, the format, the start instant, the
        record count. Rename a key or change what `sha256` holds when nothing asked for one,
        and the page keeps showing the old document.

        Read as claims rather than as text: every key it names has to exist where it says,
        and every value it spells out has to be that value. `...` is the sample saying it
        stopped, and is skipped.

        Against a conversion with no window, since `whole_recording: true` is one of the
        values shown — one channel of it, so the run stays under a second.
      */
      const whole = path.join(work, 'whole');
      await run(process.execPath,
        [CLI, recording, '--out', whole, '--channels', 'Temp rectal', '--quiet']);
      const real = JSON.parse(await readFile(path.join(whole, 'metadata.json'), 'utf8'));
      const shape = samples.find(([, name]) => name === 'metadata.json');
      assert.ok(shape, 'the landing page no longer shows a metadata.json');

      let section = null;
      let claims = 0;
      for (const line of shape[2].split('\n')) {
        for (const [, key, raw] of line.matchAll(
          /"([a-z0-9_]+)":\s*(\{|"[^"]*"|-?[\d.]+|true|false|null)/giu,
        )) {
          if (raw === '{') { section = key; continue; }
          assert.ok(section !== null && section in real,
            `metadata.json on the page has a "${section}" the file does not`);
          assert.ok(key in real[section],
            `metadata.json on the page names ${section}.${key}, which the file does not have`);
          if (raw === '"..."') continue;
          assert.equal(JSON.stringify(real[section][key]), raw,
            `metadata.json on the page shows ${section}.${key} as ${raw}`);
          claims++;
        }
      }
      assert.ok(claims >= 6, `only ${claims} values in the metadata.json sample were checked`);

      /*
        And the prose beside each sample, which states two row counts.

        `signals_1hz.csv`'s description reads "Eight hours of recording gives 28,800 rows here,
        against 2,880,000 in the 100 Hz table. Merging them would mean inventing 99 percent of
        this column." Those are the argument rather than decoration — the page turns on the
        second number being what a resampling reader would invent — and both are the record
        count times one channel's rate, out of the `--info` block this test already rebuilds
        and compares exactly, twenty lines above them.

        Nothing read them. Taken from that block now: the record count, and every rate the
        channel table states, so a stated count that is not a real rate of this recording
        fails rather than reading plausibly.
      */
      const records = /\((\d[\d,]*) records of /u.exec(shown);
      assert.ok(records, 'the --info block no longer says how many records the recording has');
      const count = Number(records[1].replaceAll(',', ''));
      const bodies = [
        ...(/const FILES = \[([\s\S]*?)\n\];/u.exec(jsx)[1].matchAll(/body: '([^']*)'/gu)),
      ].map((m) => m[1]).join(' ');
      assert.ok(bodies.length > 200, 'the landing page no longer describes its output files');

      // Every grouped number in them, not the ones followed by the word "rows": the second
      // figure reads "against 2,880,000 in the 100 Hz table", and it is the one carrying the
      // argument. These descriptions state no other number in thousands.
      let stated = 0;
      for (const [figure] of bodies.matchAll(/\d{1,3}(?:,\d{3})+/gu)) {
        const rows = Number(figure.replaceAll(',', ''));
        assert.equal(rows % count, 0,
          `a file description states ${figure}, which is not ${count} records at a whole rate`);
        const rate = rows / count;
        assert.ok(new RegExp(` {2}${rate} Hz {2}`, 'u').test(shown),
          `a description states ${figure} rows — ${rate} Hz, which this recording has no channel at`);
        stated++;
      }
      assert.ok(stated >= 2, `only ${stated} row counts in the descriptions were checked`);

      /*
        And the one that says "here", against the rate of the file it is under.

        Being a whole multiple of the record count at some rate the recording has is not the
        same as being this file's count: 28,800 cut to 288,000 is 10 Hz, which this recording
        also has, so it passed the check above while saying the 1 Hz table holds ten times
        what it holds. The file's own name carries the rate, so the figure it calls "here" has
        one right answer.
      */
      let anchored = 0;
      for (const [, name, body] of /const FILES = \[([\s\S]*?)\n\];/u
        .exec(jsx)[1]
        .matchAll(/name: '([^']+)',[\s\S]*?body: '([^']*)'/gu)) {
        const rate = /^signals_(\d+)hz\.csv$/u.exec(name);
        const here = /([\d,]+) rows here/u.exec(body);
        if (!rate || !here) continue;
        assert.equal(
          Number(here[1].replaceAll(',', '')),
          count * Number(rate[1]),
          `${name}'s description says ${here[1]} rows, and ${count} records at ${rate[1]} Hz is not that`,
        );
        anchored++;
      }
      assert.ok(anchored >= 1, 'no file description states the row count of its own table');

      /*
        And the hero above all of it, which claims the same thing and declares its own rate.

        `Waveform.jsx` says its readout prints "the values at that line ... as they would appear
        in signals.csv", heads the first column `time_s`, and captions the panel "4 of 23
        channels · 256 Hz". That is enough to check: at 256 Hz a sample interval is
        1/256 = 0.00390625, and `time_s` carries the exact expansion, so the column is eight
        decimals wide. The hero printed five — a width no conversion writes. The sample columns
        beside it were right at three, which is the width this recording's cells really are, so
        the one column with a rate to derive it from was the one that was wrong.

        Taken from a conversion rather than from the arithmetic: the fixture set has a 256 Hz
        group, and what it writes is the answer.
      */
      const hero = await read('website/src/components/Waveform.jsx');
      const declared = /(\d+) Hz<\/span>|· (\d+) Hz/u.exec(hero);
      assert.ok(declared, 'the hero no longer says what rate it is showing');
      const hz = declared[1] ?? declared[2];
      const rates = path.join(work, 'rates');
      await run(process.execPath,
        [CLI, path.join(ROOT, 'test/fixtures/generated/mixed-rates.edf'), '--out', rates, '--quiet']);
      const table = (await readFile(path.join(rates, `signals_${hz}hz.csv`), 'utf8')).split('\n');
      const [when, cell] = table[1].split(',');
      const widthOf = (text) => (text.split('.')[1] ?? '').length;

      assert.ok(
        new RegExp(`\\.toFixed\\(${widthOf(when)}\\)`, 'u').test(hero),
        `signals_${hz}hz.csv writes time_s as "${when}" and the hero formats it another way`,
      );
      assert.ok(
        hero.includes(`>0.${'0'.repeat(widthOf(when))}<`),
        `the hero's time_s starts at a width other than ${widthOf(when)} decimals`,
      );
      assert.ok(
        new RegExp(`value\\.toFixed\\(${widthOf(cell)}\\)`, 'u').test(hero),
        `signals_${hz}hz.csv writes a cell as "${cell}" and the hero formats it another way`,
      );
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  });

  it('keeps the buffer budget the conversion says it keeps', async () => {
    /*
      `run.ts` opens the writer setup with a paragraph of arithmetic and nothing read any of it.

          One buffer's worth of memory for the conversion, not one per table. [...] Split evenly
          with a floor, so the single-rate case, which is nearly every recording, keeps exactly
          the buffer it always had, and forty tables cost one megabyte between them rather than
          forty. The floor is what the sum is bounded by rather than the split: past 128 groups
          every table takes the 8 KiB minimum, so the total grows again from there.

      That is the fix for a real crash — a 6.5 MB recording with 40 sampling rates died with a
      V8 out-of-memory under a cap the site advertises — and every figure in it is a relation
      between two constants: `DEFAULT_FLUSH_THRESHOLD` in csv.ts and the floor declared here.

      128 is the one that matters, because it is nobody's choice. It is the quotient, and it
      moves whenever either constant does: halve the floor and the total stays bounded twice as
      far out, double it and the bound starts growing at 64 while the paragraph still says 128.
      Nothing about that fails. The conversion works, the memory is a little different, and the
      only record of what the bound is supposed to be is a sentence that has stopped describing
      it.

      Recomputed from the constants rather than restated: the split is read out of the source so
      the test is checking the code's arithmetic rather than its own.
    */
    const { DEFAULT_FLUSH_THRESHOLD } = await import(path.join(ROOT, 'dist/format/csv.js'));
    const source = await read('src/convert/run.ts');
    const budget = source.slice(source.indexOf("One buffer's worth of memory"));
    const explanation = budget.slice(0, budget.indexOf('*/'));
    assert.ok(explanation.length > 400, 'the buffer-budget paragraph is gone from run.ts');

    const floor = /const MIN_FLUSH_THRESHOLD = (\d+) \* 1024;/u.exec(budget);
    assert.ok(floor, 'run.ts no longer declares a floor for the split');
    const minimum = Number(floor[1]) * 1024;
    const split = (groups) =>
      Math.max(minimum, Math.floor(DEFAULT_FLUSH_THRESHOLD / Math.max(1, groups)));

    // "the single-rate case ... keeps exactly the buffer it always had".
    assert.equal(split(1), DEFAULT_FLUSH_THRESHOLD,
      'a single-rate conversion no longer gets the whole buffer');

    // "forty tables cost one megabyte between them rather than forty".
    // `\s+` between every word: this paragraph wraps, and it wraps mid-figure.
    const together =
      /([a-z]+)\s+tables\s+cost\s+([a-z]+)\s+megabytes?\s+between\s+them/u.exec(explanation);
    assert.ok(together, 'the paragraph no longer says what a fan-out costs between them');
    const words = { one: 1, two: 2, forty: 40, sixty: 60, eighty: 80 };
    const tables = words[together[1]];
    assert.ok(tables, `"${together[1]} tables" is not a count this check knows`);
    assert.equal(words[together[2]] * 1024 * 1024, DEFAULT_FLUSH_THRESHOLD,
      `the budget is ${DEFAULT_FLUSH_THRESHOLD} bytes and the paragraph calls it ` +
        `${together[2]} megabyte`);
    assert.ok(tables * split(tables) <= DEFAULT_FLUSH_THRESHOLD,
      `${tables} tables take ${tables * split(tables)} bytes between them, over the budget`);

    /*
      And the quotient, which is the figure neither constant states.

      `past N groups every table takes the M KiB minimum` — N has to be the number of floors
      that fit in the budget, the split has to reach the floor exactly at N, and the floor has
      to bind past it. All three or the sentence is describing a different pair of constants.
    */
    const bound =
      /past\s+(\d+)\s+groups\s+every\s+table\s+takes\s+the\s+(\d+)\s+KiB\s+minimum/u
        .exec(explanation);
    assert.ok(bound, 'the paragraph no longer says where the total starts growing again');
    assert.equal(Number(bound[2]) * 1024, minimum,
      `the floor is ${minimum} bytes and the paragraph calls it ${bound[2]} KiB`);
    assert.equal(Number(bound[1]), DEFAULT_FLUSH_THRESHOLD / minimum,
      `${DEFAULT_FLUSH_THRESHOLD} over a ${minimum}-byte floor is ` +
        `${DEFAULT_FLUSH_THRESHOLD / minimum} groups, and the paragraph says ${bound[1]}`);
    assert.equal(split(Number(bound[1])), minimum,
      `at ${bound[1]} groups the even split should land exactly on the floor`);
    assert.equal(split(Number(bound[1]) + 1), minimum,
      `past ${bound[1]} groups the floor should be what every table gets`);
  });

  it('traces the figure its own docstring describes', async () => {
    /*
      `PhosphorScope.jsx` is 304 lines and no test had read one of them. It is decorative and
      aria-hidden, which is why it was left, and also why nothing about it fails loudly: it
      paints a canvas behind the hero, and a canvas that paints the wrong thing looks like a
      different decoration rather than like a bug.

      Its docstring is unusually specific about the mechanism, and one of those sentences is a
      standing instruction:

          Each frame subtracts a little alpha from the whole canvas rather than clearing it, so
          the beam leaves a decaying tail. Subtracting alpha (rather than painting the
          background colour over the top) keeps the canvas transparent, so the page shows
          through and the theme can change underneath it.

      Painting the background colour is the obvious way to fade a trail and it is what someone
      reaching for this would try. It works perfectly in whichever theme they are looking at,
      and leaves an opaque slab over the hero in the other one. So the composite operation that
      makes it a subtraction is asserted, not just the presence of a fade.

      Then the figure itself. "The base ratios (2:5 horizontally, 3:7 vertically) are what give
      the figure its structure", and "detuned by a couple of hundredths, it never closes". Those
      are four frequencies, and the structure is the pair of ratios they round to: nudge one to
      an exact integer ratio and the curve closes into a single thin loop that retraces itself
      forever, which is the one outcome the paragraph exists to prevent.

      And the timing it quotes: "a full precession takes about 2π/0.02 ≈ 314 radians of beam
      travel, which is roughly eight seconds" — true only at the beam rate declared below it.
    */
    const scope = await read('website/src/components/PhosphorScope.jsx');
    // Everything the file says about itself before it declares the oscillators: there are two
    // comment blocks up there, and the ratios are in the second one.
    const docstring = scope.slice(0, scope.indexOf('const OSC'));
    assert.ok(docstring.includes('subtracts a little alpha'),
      'the docstring no longer explains how the trail decays');
    assert.match(scope, /globalCompositeOperation\s*=\s*'destination-out'/u,
      'the trail is no longer faded by subtracting alpha, which is what keeps the canvas ' +
        'transparent and the theme changeable underneath it');

    const block = /const OSC = \[([\s\S]*?)\n\];/u.exec(scope);
    assert.ok(block, 'PhosphorScope no longer declares its oscillators');
    const frequencies = [...block[1].matchAll(/\bf:\s*([\d.]+)/gu)].map(([, f]) => Number(f));
    assert.equal(frequencies.length, 4,
      `the docstring says two oscillators per axis; there are ${frequencies.length} in all`);

    // "2:5 horizontally, 3:7 vertically" — the first pair drives x, the second y.
    const ratios = [...docstring.matchAll(/\((\d):(\d) horizontally, (\d):(\d) vertically\)/gu)];
    assert.equal(ratios.length, 1, 'the docstring no longer states the base ratios');
    const stated = ratios[0].slice(1).map(Number);
    assert.deepEqual(frequencies.map((f) => Math.round(f)), stated,
      `the oscillators run at ${frequencies.join(', ')} and the docstring says ${stated.join(':')}`);

    /*
      And that none of them is exactly on its ratio. An exact one closes the curve, which the
      docstring calls out as the failure: "a single thin loop that never fills".
    */
    const detuned = frequencies.filter((f) => Math.abs(f - Math.round(f)) > 1e-9);
    assert.ok(detuned.length >= 3,
      `${frequencies.length - detuned.length} oscillators sit exactly on their ratio, and the ` +
        'curve closes');
    for (const f of detuned) {
      assert.ok(Math.abs(f - Math.round(f)) <= 0.05,
        `${f} is detuned by more than a couple of hundredths, which the docstring claims`);
    }

    const rate = /const BEAM_RATE = ([\d.]+);/u.exec(scope);
    assert.ok(rate, 'PhosphorScope no longer declares a beam rate');
    const seconds = (2 * Math.PI / 0.02) / (Number(rate[1]) * 60);
    const claimed = /roughly (\w+) seconds/u.exec(docstring);
    assert.ok(claimed, 'the docstring no longer says how long a precession takes');
    const words = { six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12 };
    assert.ok(Math.abs(words[claimed[1]] - seconds) < 1,
      `a precession takes ${seconds.toFixed(1)}s at ${rate[1]} radians a frame, and the ` +
        `docstring calls it roughly ${claimed[1]} seconds`);

    // "it stops painting entirely when the hero scrolls out of view or the tab is hidden".
    for (const [what, pattern] of [
      ['scrolls out of view', /new IntersectionObserver/u],
      ['the tab is hidden', /'visibilitychange'/u],
    ]) {
      assert.match(scope, pattern,
        `the docstring says it stops painting when ${what}, and nothing watches for it`);
    }

    // And the bitmap drawn at the screen's density, which a window moved to another screen
    // changes without resizing anything: the observer never fired, and a Retina screen got the
    // figure at half resolution.
    assert.match(scope, /matchMedia\(`\(resolution: \$\{window\.devicePixelRatio\}dppx\)`\)/u,
      'nothing watches the screen\'s density, so moving the window to another screen leaves the canvas blurred');
    assert.match(scope, /const onDensity = \(\) => \{\s*watchDensity\(\);\s*paint\(\);/u,
      'a change of density no longer repaints the canvas, or no longer watches for the next one');
  });

  it('draws the argument the whole tool exists to make to scale', async () => {
    /*
      `RateComparison.jsx` is the landing page's centrepiece and the project's whole case in
      one picture: three dots for what a 1 Hz sensor recorded over three seconds, then 768
      for what a resampling reader reports, with the 765 it invented animating in one at a
      time so a reader watches them arrive out of nowhere.

      Those are not decoration. They are the argument, and they are the properties of a
      recording in this repository — `mixed-rates.edf`, which correctness.md describes in the
      fixture table with the same figures: "Three seconds gives 768, 384 and 3 rows in three
      files. The slow channel keeps its three genuine readings."

      The component was read by nothing. Retune that fixture — a rate changed to reach a new
      case, a record added — and the page goes on drawing 3 against 768 for a recording that
      is neither, while the sentence under it says edf2csv writes exactly these three rows to
      a file that now has a different number in its name. A wrong count here is not a broken
      link; it is the argument being made with numbers that are no longer true, on the page
      that exists to make it.

      Held to the conversion rather than to the header, since the claim is about rows written:
      the slow channel's file has to have `REAL` rows and the fast channel's `REAL +
      FABRICATED`, and the file named in the prose has to be the one the slow channel goes to.
    */
    const { mkdtemp, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const jsx = await read('website/src/components/RateComparison.jsx');
    const constant = (name) => {
      const found = new RegExp(`const ${name} = (\\d+);`, 'u').exec(jsx);
      assert.ok(found, `RateComparison no longer declares ${name}`);
      return Number(found[1]);
    };
    const real = constant('REAL');
    const fabricated = constant('FABRICATED');

    const base = await mkdtemp(path.join(tmpdir(), 'edf2csv-rates-'));
    try {
      const recording = path.join(ROOT, 'test/fixtures/generated/mixed-rates.edf');
      const out = path.join(base, 'out');
      const info = JSON.parse(
        (await run(process.execPath, [CLI, recording, '--info', '--json'])).stdout,
      );
      const summary = JSON.parse(
        (await run(process.execPath, [CLI, recording, '--out', out, '--json', '--quiet'])).stdout,
      );
      const rows = new Map(summary.files.map((file) => [file.name, file.rows]));
      const rates = info.channels.map((channel) => channel.sampling_rate_hz);
      const slow = info.channels.find((c) => c.sampling_rate_hz === Math.min(...rates));
      const fast = info.channels.find((c) => c.sampling_rate_hz === Math.max(...rates));

      assert.equal(rows.get(slow.output_file), real,
        `the page draws ${real} recorded samples; ${slow.output_file} has ` +
          `${rows.get(slow.output_file)} rows`);
      assert.equal(rows.get(fast.output_file), real + fabricated,
        `the page draws ${real + fabricated} values a resampler reports; the fastest channel ` +
          `is written to ${fast.output_file} with ${rows.get(fast.output_file)} rows`);

      // And the figures printed beside the dots, which are typed out rather than interpolated.
      for (const [shown, want, what] of [
        [/<b>(\d+)<\/b> samples · (\d+) Hz · (\d+) seconds/u,
          [real, slow.sampling_rate_hz, info.duration_seconds], 'the recorded row'],
        [/<b>(\d+)<\/b> values · (\d+) of them interpolated/u,
          [real + fabricated, fabricated], 'the resampled row'],
      ]) {
        const says = shown.exec(jsx);
        assert.ok(says, `${what} of the comparison is gone or reworded`);
        assert.deepEqual(says.slice(1).map(Number), want, `${what} states something else`);
      }

      assert.ok(new RegExp(`<code(?: [^>]*)?>${slow.output_file.replaceAll('.', '\\.')}</code>`, 'u').test(jsx),
        `the note names a file the slow channel is not written to; it goes to ${slow.output_file}`);

      // And drawn at all, which waits for the block to be in view. A share of the block (`amount`)
      // is a wait that never ends on a screen less than the block's height over that share: the
      // dots stayed hidden on a 568x320 phone with the text at Very Large. The block's position is
      // reachable whatever its height.
      const trigger = /useInView\(ref, \{([^}]*)\}\)/u.exec(jsx);
      assert.ok(trigger, 'the comparison no longer waits to be in view, or waits some other way');
      assert.doesNotMatch(trigger[1], /\bamount\b/u,
        'the comparison waits for a share of itself in view, which a screen shorter than it never shows');
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  it('mentions the long layout wherever it says a mixed-rate file needs several files', async () => {
    /*
      0.5.0 added --layout long, which is the answer to the question these passages are
      about, and left every one of them saying the split is the only outcome. cli-reference
      went further and listed "more than one sampling rate" as a flat exit-2 condition for
      --stdout, which --layout long makes false — while the tool's own error message for
      that case already named the flag.

      The rule this holds is narrow on purpose: a page that tells the reader a mixed-rate
      recording becomes several files has to also tell them about the layout that does not.
    */
    /*
      The phrase list is the weak part, and it has now let three of these through: 0.6.26 (the
      warnings table said "several output files", one word off "several signals files"), 0.6.51
      (the --stdout recipe said "produce exactly one") and 0.6.45's neighbours. A guard that
      matches wording rather than meaning only catches the wordings someone thought of, so the
      ones that got past it are added here as they are found rather than left for the next sweep.
    */
    const claims = /one file per rate|per sampling rate|several signals files|several output files|no single `signals\.csv`|more than one table|produce exactly one|needs exactly one table/iu;
    for (const page of [
      'sampling-rates.md',
      'output-files.md',
      'faq.md',
      'getting-started.md',
      'cli-reference.md',
      'warnings-and-errors.md',
      'recipes.md',
    ]) {
      const text = await read(`website/content/${page}`);
      if (!claims.test(text)) continue;
      assert.ok(
        text.includes('--layout long') || text.includes('`--layout`'),
        `${page} says a mixed-rate recording splits, without saying --layout long does not`,
      );
    }
  });

  it('gives a sample-time recipe that agrees with what the tool writes', async () => {
    /*
      api.md's streaming example computes `recordStart` as `index * recordDuration`, and said
      the array from readAnnotations() was needed only for a discontinuous file. A continuous
      one is free not to start at zero: fractional-start.edf is EDF+C with records at 0.5,
      1.5 and 2.5, so the recipe timed its first sample at 0.000 while convert() wrote 0.500
      — and the annotation onsets in the same file keep their true values, putting events half
      a second from the samples they describe.
    */
    const api = await import(path.join(ROOT, 'dist/index.js'));
    const recording = path.join(ROOT, 'test/fixtures/generated/fractional-start.edf');

    const file = await api.EdfFile.open(recording);
    const origin = (await file.readOrigin()) ?? 0;
    const signal = file.dataSignals[0];
    const times = [];
    for await (const batch of file.readRecords()) {
      for (let r = 0; r < batch.recordCount; r++) {
        const recordStart = origin + (batch.firstRecordIndex + r) * file.header.recordDuration;
        for (let i = 0; i < signal.samplesPerRecord; i++) {
          times.push(recordStart + i / signal.samplingRate);
        }
      }
    }
    await file.close();

    // The same recording through convert(), whose time_s is the answer to agree with.
    const work = await mkdtemp(path.join(tmpdir(), 'edf2csv-recipe-'));
    try {
      await api.convert(recording, { outputDir: path.join(work, 'out'), quiet: true });
      const rows = (await readFile(path.join(work, 'out', 'signals.csv'), 'utf8'))
        .trimEnd()
        .split('\n')
        .slice(1);
      assert.equal(rows.length, times.length, 'the recipe and the conversion see the same samples');
      rows.forEach((row, index) => {
        assert.equal(Number(row.split(',')[0]), times[index], `row ${index}`);
      });
      assert.notEqual(times[0], 0, 'this fixture exists because it does not start at zero');
    } finally {
      await rm(work, { recursive: true, force: true });
    }

    // And the page tells the reader to do that, rather than naming EDF+D as the only case.
    const page = await read('website/content/api.md');
    assert.match(page, /readOrigin\(\)/u, 'the page no longer shows how to recover the offset');
    assert.ok(
      !/Read `recordStarts` from `readAnnotations\(\)` and use that array instead\.$/mu.test(page),
      'the page still names discontinuity as the only reason to read record starts',
    );
  });

    it('gives a buildPlan recipe that predicts what convert actually writes', async () => {
    /*
      api.md told the reader to fill a missing record start with `index * recordDuration`,
      which silently assumes the recording begins at zero. convert places it at
      `origin + index * recordDuration`, where origin comes from the first record that does
      state one. On lost-timekeeping-d.edf — first TAL unreadable, the rest saying 1.5 and
      2.5 — the recipe put record 0 at 0 instead of 0.5, and planning a window of
      { start: 0.5, duration: 1 } against it estimated 2 rows for a conversion that writes 4.
    */
    const api = await import(path.join(ROOT, 'dist/index.js'));
    const recording = path.join(ROOT, 'test/fixtures/generated/lost-timekeeping-d.edf');
    const window = { start: 0.5, duration: 1 };

    const file = await api.EdfFile.open(recording);
    const { recordStarts } = await file.readAnnotations();
    const origin = (await file.readOrigin()) ?? 0;
    const starts = Float64Array.from(
      recordStarts,
      (declared, index) => declared ?? origin + index * file.header.recordDuration,
    );
    const byHand = api.buildPlan(
      {
        signals: file.header.signals,
        recordDuration: file.header.recordDuration,
        recordCount: file.recordCount,
        hasAnnotationChannel: file.annotationSignals.length > 0,
        recordStarts: starts,
      },
      window,
    );
    await file.close();
    assert.ok(recordStarts.includes(null), 'this fixture exists for its unreadable first TAL');

    // And the page shows that construction rather than the one that assumes zero.
    const page = await read('website/content/api.md');
    assert.match(
      page,
      /declared \?\? origin \+ index \* file\.header\.recordDuration/u,
      'the recipe no longer places an unreadable record start from the recording origin',
    );

    const work = await mkdtemp(path.join(tmpdir(), 'edf2csv-plan-'));
    try {
      const result = await api.convert(recording, {
        outputDir: path.join(work, 'out'),
        quiet: true,
        ...window,
      });
      assert.equal(byHand.estimate.rows, result.plan.estimate.rows, 'row estimates disagree');
      assert.equal(
        byHand.range.recordingStartSeconds,
        result.plan.range.recordingStartSeconds,
        'the recordings start in different places',
      );
      const written = result.files.find((entry) => entry.name.startsWith('signals'));
      assert.equal(byHand.estimate.rows, written.rows, 'and neither matches what was written');
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  });

  it('runs every JavaScript example in the API reference', async () => {
    /*
      The examples are the part of the documentation a reader is most likely to paste, and
      the part that goes stale most quietly: a rename, a changed option name, a return shape
      that moved, and the page still looks fine. Nothing here checks that they are good
      examples — only that they are programs, that they run against a real recording, and
      that the values they claim in comments are the values they produce.

      Only paths and the package specifier are rewritten. The code is otherwise exactly what
      the page shows, and the recording each block runs against is the first fixture that
      carries every channel the block names.
    */
    const page = await read('website/content/api.md');
    const blocks = [...page.matchAll(/```js\n([\s\S]*?)```/gu)].map((m) => m[1]);
    assert.ok(blocks.length >= 8, `expected the examples to still be there, found ${blocks.length}`);

    const candidates = ['annotations.edf', 'mixed-rates.edf'];
    const labels = new Map();
    for (const name of candidates) {
      const api = await import(path.join(ROOT, 'dist/index.js'));
      const file = await api.EdfFile.open(path.join(ROOT, 'test/fixtures/generated', name));
      labels.set(name, new Set(file.dataSignals.map((signal) => signal.label)));
      await file.close();
    }

    const work = await mkdtemp(path.join(tmpdir(), 'edf2csv-examples-'));
    try {
      let ran = 0;
      for (const [index, block] of blocks.entries()) {
        /*
          Fragments — the two halves of the buffer-reuse warning, and the record-start
          arithmetic that reads `file`, `batch` and `r` out of the prose around it — are not
          programs. Three blocks, and the filter used to drop four: the `sha256` example was
          a whole program bar its import line, so the one call on this page to the method
          `--checksum` is built on ran nowhere, on a test whose name says every example runs.
        */
        if (!/^import |^const \{/mu.test(block)) continue;

        const named = [...block.matchAll(/'([^']*)'/gu)].map((m) => m[1]);
        const fixture = candidates.find((name) =>
          named.every((text) => !labels.get(name)?.size || !isLabelish(text, labels) || labels.get(name).has(text)),
        );
        assert.ok(fixture, `no fixture carries every channel example ${index} names`);

        const source = block
          .replaceAll("'edf2csv'", JSON.stringify(path.join(ROOT, 'dist/index.js')))
          .replaceAll(
            '/data/recordings/sleep-study.edf',
            path.join(ROOT, 'test/fixtures/generated', fixture),
          )
          .replaceAll('/data/exports/epoch-42', path.join(work, `out-${index}`))
          .replaceAll('/data/exports/run-1', path.join(work, `run-${index}`));
        const file = path.join(work, `example-${index}.mjs`);
        await writeFile(file, source);
        await run(process.execPath, [file]);
        ran++;
      }
      // The count as it stands, not a floor three below it: the point of the number is to
      // notice an example quietly ceasing to be one, and 7 could not see four of them go.
      assert.ok(ran >= 11, `only ${ran} examples were runnable`);
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  });

  it('type-checks against the declarations with no @types/node installed', async () => {
    /*
      "TypeScript declarations ship with the package, so `import type` works without
      installing anything else — including `@types/node`, which the declarations deliberately
      avoid needing. Raw bytes are typed as `Uint8Array` rather than `Buffer` for that
      reason." That is the promise, and the test below it could not see it kept.

      That one compiles a probe with `skipLibCheck: true`, which is the single setting that
      suppresses errors *inside* a `.d.ts`, and with `types` unset, so `@types/node` from this
      repository's own node_modules is ambient throughout. Both halves of the claim are
      exactly what those two settings hide.

      The leak is one re-export away rather than hypothetical: `dist/format/csv.d.ts` imports
      `Writable` from `node:stream` today. Nothing in the public graph reaches it, which is
      why the promise holds — but only until something does, and the check that looked like it
      was watching was not.

      So: lib checking on, no ambient types at all, and the whole reachable declaration graph
      walked from the entry point.
    */
    const work = await mkdtemp(path.join(tmpdir(), 'edf2csv-notypes-'));
    try {
      await writeFile(
        path.join(work, 'tsconfig.json'),
        JSON.stringify({
          compilerOptions: {
            module: 'nodenext',
            moduleResolution: 'nodenext',
            target: 'es2022',
            strict: true,
            noEmit: true,
            skipLibCheck: false,
            types: [],
            paths: { edf2csv: [path.join(ROOT, 'dist/index.d.ts')] },
          },
          files: ['probe.ts'],
        }),
      );
      await writeFile(
        path.join(work, 'probe.ts'),
        [
          "import { EdfFile, convert, parseHeader, selectChannels, buildPlan } from 'edf2csv';",
          'import type {',
          '  EdfHeader, EdfSignal, Annotation, Diagnostic, ConversionPlan, ConvertResult,',
          '  OutputEstimate, ChannelSelection, ResolvedRange, RecordBatch, Scaler,',
          "} from 'edf2csv';",
          'declare const file: EdfFile;',
          'declare const plan: ConversionPlan;',
          'declare const result: ConvertResult;',
          'const header: EdfHeader = file.header;',
          'const signal: EdfSignal | undefined = file.dataSignals[0];',
          'const estimate: OutputEstimate = plan.estimate;',
          'const range: ResolvedRange = plan.range;',
          'const picked: ChannelSelection = selectChannels([], []);',
          '// The bytes the page says are Uint8Array and not Buffer, which is the reason given.',
          'declare const batch: RecordBatch;',
          'const bytes: Uint8Array = batch.data;',
          'declare const event: Annotation;',
          'declare const notes: Diagnostic[];',
          'declare const scaler: Scaler;',
          'declare const parsed: ReturnType<typeof parseHeader>;',
          'declare const made: ReturnType<typeof buildPlan>;',
          'declare const conv: ReturnType<typeof convert>;',
          'export { header, signal, estimate, range, picked, bytes, event, notes, scaler, parsed, made, conv, result };',
        ].join('\n'),
      );

      const tsc = path.join(ROOT, 'node_modules/.bin/tsc');
      const { stdout, stderr } = await run(tsc, ['-p', path.join(work, 'tsconfig.json')]).catch(
        (error) => ({ stdout: error.stdout ?? '', stderr: error.stderr ?? String(error) }),
      );
      assert.equal(
        `${stdout}${stderr}`.trim(),
        '',
        `the declarations need something a bare TypeScript project does not have:\n${stdout}${stderr}`,
      );
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  });

  it('lets a TypeScript caller name every type the API hands them', async () => {
    /*
      Types vanish at runtime, so the import test above — which loads dist/index.js and reads
      properties off it — cannot see a missing `export type` at all. Three were missing:
      `ConversionError.code` is a `ConversionErrorCode`, `ConversionPlan.estimate` is an
      `OutputEstimate`, and `selectChannels()` returns a `ChannelSelection`. All three were
      exported from their own modules and none from the package root, so a caller could hold
      the value, and read it, and not write down what it was — no function taking it, no
      Record keyed by it, no exhaustive switch over it. `EdfErrorCode` and `DiagnosticCode`,
      the two siblings of the first, had been exported since they existed.

      Type-checked rather than asserted against a list, because the failure this catches is a
      consumer's compile error and nothing short of a compiler produces one.
    */
    const work = await mkdtemp(path.join(tmpdir(), 'edf2csv-types-'));
    try {
      await writeFile(
        path.join(work, 'tsconfig.json'),
        JSON.stringify({
          compilerOptions: {
            module: 'nodenext',
            moduleResolution: 'nodenext',
            target: 'es2022',
            strict: true,
            noEmit: true,
            skipLibCheck: true,
            paths: { edf2csv: [path.join(ROOT, 'dist/index.d.ts')] },
          },
          files: ['probe.ts'],
        }),
      );
      await writeFile(
        path.join(work, 'probe.ts'),
        [
          "import { selectChannels, buildPlan, parseHeader, EdfFile } from 'edf2csv';",
          'import type {',
          '  ConversionErrorCode, OutputEstimate, ChannelSelection, ConversionError,',
          '  ConversionPlan, ConvertResult, WrittenFile, Diagnostic, DiagnosticCode,',
          '  EdfErrorCode, EdfSignal, EdfHeader, Annotation, Scaler, ResolvedRange,',
          "} from 'edf2csv';",
          '',
          '// Each binding is the declared type of something the API returns or exposes.',
          'declare const err: ConversionError;',
          'declare const plan: ConversionPlan;',
          'declare const result: ConvertResult;',
          'declare const file: EdfFile;',
          'const code: ConversionErrorCode = err.code;',
          'const estimate: OutputEstimate = plan.estimate;',
          'const picked: ChannelSelection = selectChannels([], []);',
          'const written: WrittenFile[] = result.files;',
          'const signal: EdfSignal | undefined = file.dataSignals[0];',
          'const header: EdfHeader = file.header;',
          'const range: ResolvedRange = plan.range;',
          'const notes: Diagnostic[] = plan.diagnostics;',
          'const kind: DiagnosticCode = notes[0]!.code;',
          'declare const bad: EdfErrorCode;',
          'declare const event: Annotation;',
          'declare const scaler: Scaler;',
          'declare const parsed: ReturnType<typeof parseHeader>;',
          'declare const made: ReturnType<typeof buildPlan>;',
          'export { code, estimate, picked, written, signal, header, range, kind, bad, event, scaler, parsed, made };',
        ].join('\n'),
      );

      const tsc = path.join(ROOT, 'node_modules/.bin/tsc');
      const { stdout, stderr } = await run(tsc, ['-p', path.join(work, 'tsconfig.json')]).catch(
        (error) => ({ stdout: error.stdout ?? '', stderr: error.stderr ?? String(error) }),
      );
      assert.equal(`${stdout}${stderr}`.trim(), '', `a consumer cannot name part of the API:\n${stdout}${stderr}`);
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  });

  it('produces the values the parseTimeSpec example claims in its comments', async () => {
    // The one example whose output is asserted in comments rather than printed, so running
    // it proves nothing on its own.
    const page = await read('website/content/api.md');
    const block = /```js\n(import \{ parseTimeSpec[\s\S]*?)```/u.exec(page);
    assert.ok(block, 'the parseTimeSpec example is gone');
    const { parseTimeSpec } = await import(path.join(ROOT, 'dist/index.js'));

    const claims = [...block[1].matchAll(/parseTimeSpec\('([^']+)', '[^']+'\);\s*\/\/ ([\d.]+)/gu)];
    assert.ok(claims.length >= 4, `expected the claimed values, found ${claims.length}`);
    for (const [, text, claimed] of claims) {
      assert.equal(parseTimeSpec(text, '--start'), Number(claimed), `parseTimeSpec('${text}')`);
    }
  });

  it('gives the decimals every documented sampling rate really gets', async () => {
    /*
      output-files.md prints a table of rate against `time_s` decimals, with a column saying
      whether the expansion is exact. It said the search stops at nine places and listed
      1024 Hz as seven and rounded; the bound has been fifteen since 0.4.55, and 1024 Hz gets
      ten and is exact. Two of three columns wrong on one row, in a table whose whole subject
      is that these numbers are derived rather than chosen.
    */
    const { timeDecimals } = await import(path.join(ROOT, 'dist/format/number.js'));
    const page = await read('website/content/output-files.md');
    const rows = [
      ...page.matchAll(/^\| ([\d.]+) Hz \| [\d.]+ \| (\d+) \| (yes|rounded) \|$/gmu),
    ];
    assert.ok(rows.length >= 8, `the rate table is gone: found ${rows.length} rows`);

    for (const [, rate, decimals, exact] of rows) {
      const actual = timeDecimals(Number(rate));
      assert.equal(actual, Number(decimals), `${rate} Hz gets ${actual}, the page says ${decimals}`);
      // "Exact" means 1/rate terminates at that many places, which is what makes
      // `time_s * rate` land on a whole row number.
      const terminates = Number.isInteger(10 ** actual / Number(rate));
      assert.equal(
        exact === 'yes',
        terminates,
        `${rate} Hz is ${terminates ? 'exact' : 'rounded'}, the page says ${exact}`,
      );
    }

    // And the rule for the rounded kind, which the page gave as "enough places to keep consecutive
    // samples distinct and no more" over a 3 Hz row of four, where three already do that.
    assert.match(page.replace(/\s+/gu, ' '), /three places past the first significant digit of its sample interval/u);
    for (const rate of [0.3, 3, 7, 9.5, 10.5, 30, 123.4, 300]) {
      const first = -Math.floor(Math.log10(1 / rate));
      assert.equal(timeDecimals(rate), Math.max(3, first + 3), `${rate} Hz does not follow the stated rule`);
    }
  });

  it('does not claim --info omits a line it prints', async () => {
    /*
      edf-plus-annotations.md said "--info reports the amount of data, not the span", and
      --info prints a `Time span` line directly under `Duration` for exactly the kind of file
      that section is about. The claim was true before that line existed and outlived it.
    */
    const { stdout } = await run(process.execPath, [
      CLI,
      path.join(ROOT, 'test/fixtures/generated/discontinuous.edf'),
      '--info',
    ]);
    const lines = new Set(
      stdout.split('\n').map((line) => line.split(/\s\s+/u)[0]).filter(Boolean),
    );
    assert.ok(lines.has('Duration') && lines.has('Time span'), stdout);

    const page = await read('website/content/edf-plus-annotations.md');
    assert.ok(
      !/`--info` reports the amount of data, not the span/u.test(page),
      'the page still says --info does not report the span',
    );
  });

  it('does not say --info reads only the header for a continuous EDF+', async () => {
    /*
      cli-reference said "--info reads only the header for plain EDF and continuous EDF+".
      It reads the annotation slot of up to sixteen records on a continuous EDF+ to find the
      offset the recording starts at, which is exactly what 0.5.46 made it report failures
      from — so the claim was false, and false in a way that made a real warning look
      impossible.
    */
    const page = await read('website/content/cli-reference.md');
    assert.ok(
      !/reads only the header for plain EDF and continuous EDF\+/u.test(page),
      'the page still says --info reads only the header for a continuous EDF+',
    );

    // The behaviour the corrected sentence describes: a continuous recording whose
    // timekeeping is unreadable in the first records is reported by --info.
    const { stdout } = await run(process.execPath, [
      CLI,
      path.join(ROOT, 'test/fixtures/generated/lost-timekeeping.edf'),
      '--info',
      '--json',
    ]);
    const info = JSON.parse(stdout);
    assert.equal(info.format, 'EDF+ (continuous)');
    assert.ok(
      info.warnings.some((warning) => warning.code === 'ANNOTATION_DECODE_FAILED'),
      'a header-only read could not have seen this',
    );
  });

  it('names the codes --info can raise, against the codes it raises', async () => {
    /*
      warnings-and-errors.md said --info "reads the header and builds a conversion plan
      without touching the data records or the annotation channel", and could not raise
      ANNOTATION_DECODE_FAILED or the timestamp-derived DISCONTINUOUS variants. It reads the
      annotation channel for every EDF+ file — its own source comment says so — and raises
      both. The DISCONTINUOUS section three hundred lines down said "--info raises
      DISCONTINUOUS too", on the same page.
    */
    const page = await read('website/content/warnings-and-errors.md');
    const section = page.slice(page.indexOf('### What `--info` can and can'), page.indexOf('## Warnings at a glance'));
    assert.ok(section.length > 200, 'the --info section is gone');

    const raised = new Set();
    for (const name of [
      'annotations-bad-timekeeping.edf',
      'records-overlapping.edf',
      'records-backwards.edf',
      'far-origin.edf',
    ]) {
      const { stdout } = await run(process.execPath, [
        CLI,
        path.join(ROOT, 'test/fixtures/generated', name),
        '--info',
        '--json',
      ]);
      for (const warning of JSON.parse(stdout).warnings) raised.add(warning.code);
    }
    assert.ok(raised.has('ANNOTATION_DECODE_FAILED') && raised.has('DISCONTINUOUS'), [...raised].join());

    /*
      Only the paragraph that lists them. The section also carries a note about what it used
      to say, which names the codes in order to say they were named wrongly — reading that as
      a claim would make the check unfixable.
    */
    const from = section.indexOf('What it cannot raise');
    const cannot = section.slice(from, section.indexOf('\n\n', from));
    for (const code of raised) {
      assert.ok(!cannot.includes(code), `the page says --info cannot raise ${code}, and it does`);
    }
  });

  it('states harness sizes that match the harnesses themselves', async () => {
    /*
      The correctness page said the estimate sweep runs "192 predictions over 34 recordings"
      while it was running 216 over 39. It drifted because the sweep's size is the fixture
      count, four fixtures had been added since, and nothing connected the two. The counts
      here are recomputed from the same constants the harnesses use, so a fixture or a sweep
      dimension added tomorrow fails this rather than quietly making the page wrong.
    */
    const page = await read('website/content/correctness.md');

    const fixtures = (await readdir(path.join(ROOT, 'test/fixtures/generated'))).filter((n) =>
      /\.(edf|bdf)$/iu.test(n),
    ).length;
    const estimate = /([\d,]+) predictions over ([\d,]+) recordings/u.exec(page);
    assert.ok(estimate, 'the page no longer states the estimate sweep size');
    assert.equal(
      Number(estimate[2].replaceAll(',', '')),
      fixtures,
      'the estimate sweep runs every fixture, so that count is the fixture count',
    );

    // The layout sweep the same way: its recording count is the fixture count, and its
    // option-set count is a list it exports.
    const layouts = await import(path.join(ROOT, 'test/fuzz/layouts.mjs'));
    const shape = /([\d,]+) recordings crossed with (\w+) option sets/u.exec(page);
    assert.ok(shape, 'the page no longer states the layout sweep shape');
    assert.equal(Number(shape[1].replaceAll(',', '')), fixtures);
    const words = { two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9 };
    assert.equal(words[shape[2]], layouts.OPTIONS.length, `it runs ${layouts.OPTIONS.length}`);

    /*
      And the output block pasted below it, which is where this went wrong: the claim said
      49 recordings and the sample output six lines down said 48, on the one page whose
      subject is that its numbers can be reproduced. The two counts beside it move — how
      many conversions a sweep makes depends on which windows each recording can honour —
      but the recording count is `names.length`, the fixture list itself, so it is the same
      number in both places and in the estimate claim above.

      Only this block. The batch sweep prints a recording count too, and that one is how
      many files a seed happened to scatter across its random trees, which is not the
      fixture count and has no business being pinned to it.
    */
    assert.doesNotMatch(page.replace(/\s+/gu, ' '), /estimate and batch sweeps report/u,
      'the page says the batch sweep reports the fixture count');
    const pasted = /([\d,]+) conversions compared over ([\d,]+) recordings/u.exec(page);
    assert.ok(pasted, 'the page no longer shows the layout sweep output');
    assert.equal(
      Number(pasted[2].replaceAll(',', '')),
      fixtures,
      'the pasted layout output counts the same recordings the claim above does',
    );

    /*
      The fuzz sweep the same way, and it is the one whose second number moves: the claim is
      "1,200 runs over 300 corrupted recordings", which is the file count times how many ways
      each file is run. That list lived inline in the harness, so adding a fifth invocation
      made the page wrong by 300 runs with nothing to say so — and five were added at once.
    */
    const mutate = await import(path.join(ROOT, 'test/fuzz/mutate.mjs'));
    /*
      And the constant is the one the command line uses, which it was not.

      `DEFAULT_FILES` is what the page is held to here and what `fuzz()`'s signature defaults
      to. The branch that runs when somebody types `npm run fuzz` had its own literal — a
      second 300, agreeing by coincidence — so changing either alone left this check passing
      over a sweep of the other size. A number checked against a constant nothing reaches is
      not checked.
    */
    const fallback = /whole\('The number of recordings', process\.argv\[3\], ([^)]+)\)/u
      .exec(await read('test/fuzz/mutate.mjs'));
    assert.ok(fallback, 'mutate.mjs no longer takes a recording count');
    assert.equal(fallback[1].trim(), 'DEFAULT_FILES',
      `a bare \`npm run fuzz\` corrupts ${fallback[1].trim()} recordings, not DEFAULT_FILES`);

    /*
      And the batch sweep, which stated its default on the page with nothing behind it at all.

      "npm run fuzz:batch  # 12 folder trees, the default seed", above the output of a run at
      that default. `mutate.mjs` at least had a constant to be checked against, even if the
      command line reached a different one; here the 12 on the page and the 12 in the harness
      were two unrelated numbers. It is `DEFAULT_TREES` now, on both sides.
    */
    const batch = await import(path.join(ROOT, 'test/fuzz/trees.mjs'));
    assert.equal(typeof batch.DEFAULT_TREES, 'number', 'trees.mjs exports no default');
    const trees = /whole\('The number of folder trees', process\.argv\[3\], ([^)]+)\)/u
      .exec(await read('test/fuzz/trees.mjs'));
    assert.ok(trees, 'trees.mjs no longer takes a tree count');
    assert.equal(trees[1].trim(), 'DEFAULT_TREES',
      `a bare \`npm run fuzz:batch\` builds ${trees[1].trim()} trees, not DEFAULT_TREES`);
    const quoted = [...page.matchAll(/([\d,]+) folder trees/gu)]
      .map((m) => Number(m[1].replaceAll(',', '')));
    assert.ok(quoted.length >= 2, `the page states the batch sweep size ${quoted.length} times`);
    const wrongTrees = [...new Set(quoted)].filter((n) => n !== batch.DEFAULT_TREES);
    assert.deepEqual(wrongTrees, [],
      `the sweep builds ${batch.DEFAULT_TREES} trees and the page says ${wrongTrees.join(', ')}`);

    /*
      And the sentences themselves, which are quoted from the sweeps and compared to nothing.

      The page prints each sweep's output as a block: its count line, then the sentence that
      says the invariant held. "Serial and parallel agreed, and all 49 batched recordings
      matched converting alone." "Both layouts hold the same samples, in the same order, per
      channel." "Every one exited cleanly with something to say." Those are string literals in
      the harnesses, transcribed here by hand.

      0.9.83 changed the first of them and the page had to be edited in the same commit,
      by me, because I happened to remember. That is the whole mechanism keeping these in
      agreement, and it is the mechanism this repository has a hundred releases about not
      relying on.

      Matched on the literal part around the numbers, since the counts are a run's and the
      wording is the harness's.
    */
    const summaries = [
      ['trees', ['Serial and parallel agreed, and all ', 'batched recordings matched converting ']],
      ['layouts', ['Both layouts hold the same samples, in the same order, per channel.']],
      ['mutate', ['Every one exited cleanly with something to say.']],
    ];
    // The page prints an output block for four of the nine; the rest it describes in prose,
    // which has nothing to transcribe and so nothing to go stale.
    for (const [sweep, parts] of [...summaries,
      ['../crossvalidate/compare.py', ['Every value agreed.']]]) {
      const source = await read(`test/fuzz/${sweep}${sweep.endsWith('.py') ? '' : '.mjs'}`);
      for (const part of parts) {
        assert.ok(source.includes(part),
          `${sweep}.mjs no longer prints "${part}", which the page quotes`);
        assert.ok(page.includes(part.trimEnd()),
          `the page does not quote ${sweep}.mjs's "${part.trimEnd()}"`);
      }
    }

    const damaged = /([\d,]+) runs over ([\d,]+) corrupted recordings/gu;
    const fuzzed = [...page.matchAll(damaged)];
    assert.ok(fuzzed.length >= 2, 'the page no longer states the fuzz sweep size');
    for (const [, runs, recordings] of fuzzed) {
      assert.equal(Number(recordings.replaceAll(',', '')), mutate.DEFAULT_FILES);
      assert.equal(
        Number(runs.replaceAll(',', '')),
        mutate.DEFAULT_FILES * mutate.INVOCATIONS.length,
        `the page states ${runs} runs; the sweep makes ${mutate.INVOCATIONS.length} per file`,
      );
    }

    /*
      And the figure the three-times ceiling rests on. "The worst any fixture produces is
      1.73x" was written in a comment and on this page and measured by nothing: the sweep
      summed the ratios for an average and threw the maximum away, so a fixture reading 2.9x
      high would have passed under the ceiling with both statements wrong and the headroom
      they describe gone. The sweep enforces it now, and the two numbers meet here.
    */
    const estimateSweep = await import(path.join(ROOT, 'test/fuzz/estimate.mjs'));
    const worst = /the worst any fixture produces is ([\d.]+)x/u.exec(page);
    assert.ok(worst, 'the page no longer states the worst over-estimate');
    assert.equal(
      Number(worst[1]),
      estimateSweep.WORST_SEEN,
      `the page says ${worst[1]}x and the sweep enforces ${estimateSweep.WORST_SEEN}x`,
    );
    assert.ok(
      estimateSweep.WORST_SEEN < estimateSweep.LOOSEST,
      'the wall has to stand above the worst the sweep has seen',
    );

    /*
      And the average, which sits in the same sentence as the worst and was enforced by
      nothing.

      `LOOSEST`'s docstring: "the worst this sweep produces is 1.73x and the average is
      1.16x". The page: "sizes reading 16% high on average, which is the direction a size
      estimate has to err in". The worst case has been enforced since the release that found
      it unmeasured; the average sat beside it, in two places and in two forms, checked in
      neither.

      It is the figure that says the estimate is useful rather than merely safe — a bound
      three times the truth is honest and worthless — so a drift to 60% breaks nothing,
      passes under the wall, and leaves two documents claiming an accuracy the sweep stopped
      producing. The sweep refuses that now; this holds both renderings to the same constant,
      since the percentage and the multiple are a conversion nobody was checking either.
    */
    const average = estimateSweep.AVERAGE_SEEN;
    assert.ok(typeof average === 'number', 'estimate.mjs no longer exports its average');
    assert.ok(average < estimateSweep.WORST_SEEN,
      'the average cannot be worse than the worst case');
    const asPercent = /sizes reading ([\d.]+)% high on average/u.exec(page);
    assert.ok(asPercent, 'the page no longer says how high the sizes read on average');
    assert.equal(Number(asPercent[1]), Math.round((average - 1) * 100),
      `the page says ${asPercent[1]}% and the sweep holds itself to ${average}x`);
    const asRatio = /the average is ([\d.]+)x/u.exec(await read('test/fuzz/estimate.mjs'));
    assert.ok(asRatio, 'estimate.mjs no longer states its average in prose');
    assert.equal(Number(asRatio[1]), average,
      `the docstring says ${asRatio[1]}x and the constant is ${average}`);

    /*
      And claim 11's figure, which is the last of the sweep sizes the page quotes and the
      sweep did not know about.

      "305 streams over 50 recordings, crossed with the modes that change what reaches one."
      Seven modes over fifty recordings is 350 attempts; forty-five are refused, because a
      mixed-rate recording has more than one table and there is only one stdout. 305 is what
      is left.

      The refusals are the half worth holding. They are counted on purpose rather than being
      failures, so a change that made `--stdout` refuse more would lower the comparisons and
      raise the refusals while the sweep reported success over a smaller corpus and the page
      went on claiming the larger one. Both are fixed in the sweep now, and the sum has to be
      the modes times the recordings — which is what says no attempt went missing entirely.

      Read as text: this sweep is a script whose body runs on import.
    */
    const streamSource = await read('test/fuzz/stream.mjs');
    const streams = /export const EXPECTED_STREAMS = (\d+);/u.exec(streamSource);
    const refusals = /export const EXPECTED_REFUSALS = (\d+);/u.exec(streamSource);
    assert.ok(streams && refusals, 'stream.mjs no longer says what it expects to compare');
    const recordings = (await readdir(path.join(ROOT, 'test/fixtures/generated')))
      .filter((name) => /\.(?:edf|bdf)$/u.test(name)).length;
    assert.ok(recordings > 10, `the fixture set holds ${recordings} recordings`);
    const modes = [...(/export const MODES = \[([\s\S]*?)\n\];/u.exec(streamSource)?.[1] ?? '')
      .matchAll(/^ {2}\[/gmu)].length;
    assert.ok(modes >= 5, `stream.mjs crosses ${modes} modes, which is too few to be right`);
    assert.equal(Number(streams[1]) + Number(refusals[1]), modes * recordings,
      `${modes} modes over ${recordings} recordings is ${modes * recordings} ` +
        `attempts, and the sweep accounts for ${Number(streams[1]) + Number(refusals[1])}`);
    const streamed = /(\d[\d,]*)\s+streams\s+over\s+(\d[\d,]*)\s+recordings/u.exec(page);
    assert.ok(streamed, 'the page no longer says how many streams were compared');
    assert.equal(Number(streamed[1].replaceAll(',', '')), Number(streams[1]),
      `the page says ${streamed[1]} streams and the sweep expects ${streams[1]}`);
    assert.equal(Number(streamed[2].replaceAll(',', '')), recordings,
      `the page says ${streamed[2]} recordings and there are ${recordings}`);

    const sweep = await import(path.join(ROOT, 'test/fuzz/roundtrip.mjs'));
    const digitalPairs = sweep.DIGITAL_MINS.flatMap((min) =>
      sweep.DIGITAL_MAXES.filter((max) => max > min),
    ).length;
    // Every digital pair against every physical pair, once as EDF and once as BDF.
    const calibrations = digitalPairs * sweep.PHYSICAL_PAIRS.length * 2;
    /*
      Everywhere it is stated, rather than on the page this test happened to have open.

      This read `page` — correctness.md — and matched the word "calibrations". The FAQ states
      the same two figures in the section where a reader is actually doing the arithmetic:
      "20,160 cells over 1,260 combinations of digital and physical bounds". Different noun,
      different page, same numbers, and nothing had ever opened it. Widen the sweep's
      parameter space — the ordinary way it grows, and the way it grew when the magnetometer
      pair and the inverted ranges were added — and correctness.md would have been corrected
      while the FAQ went on quoting the old size to somebody mid-recipe.

      That is the failure 0.10.21, 0.10.23 and 0.10.35 were each about: a guard written from
      the copies you happened to open. The crossvalidate figures two tests down already read
      their page, the README and the landing page; this one read one file.

      Walked over the documentation, the README and CONTRIBUTING, so a fourth statement of
      the size is covered the day somebody writes it, and accepting either noun because both
      are in use and both are accurate.
    */
    const sized = [];
    for (const where of ['README.md', 'CONTRIBUTING.md',
      ...(await readdir(path.join(ROOT, 'website/content')))
        .filter((name) => name.endsWith('.md'))
        .map((name) => `website/content/${name}`)]) {
      const text = await read(where);
      for (const [, cells, over] of text.matchAll(
        /([\d,]+)\s+cells\s+over\s+([\d,]+)\s+(?:calibrations|combinations)/gu,
      )) {
        sized.push({ where, cells, over });
      }
    }
    assert.ok(sized.length >= 2,
      `the round-trip sweep's size is stated ${sized.length} times, which is fewer than the ` +
        'pages that quote it');
    for (const { where, cells, over } of sized) {
      assert.equal(Number(over.replaceAll(',', '')), calibrations,
        `${where} says ${over} calibrations; the sweep builds ${calibrations}`);
      assert.equal(Number(cells.replaceAll(',', '')),
        calibrations * sweep.SAMPLES_PER_CALIBRATION,
        `${where} says ${cells} cells; the sweep reads ` +
          `${calibrations * sweep.SAMPLES_PER_CALIBRATION}`);
    }
  });

  it('measures the damage the decimals qualifier describes', async () => {
    /*
      Claim 6 is the only promise on the correctness page that carries a condition in its own
      title — "at the precision edf2csv derives" — and the page says plainly that the
      condition is the claim: "`--decimals` replaces that precision with one you chose, and a
      coarser one stops the codes being recoverable."

      Then it puts a number on how badly: "`--decimals 0` on a 256 Hz EEG channel gets 645 of
      768 samples wrong", repeated in the FAQ beside the recipe a reader is about to run.

      The promise itself is swept over 20,160 cells. The sentence that says when it stops
      holding was measured by nothing, in either place. It is also the half a reader acts on
      — someone reaching for `--decimals` to make a file smaller is deciding whether 645 of
      768 is a price worth paying, and a figure nobody checks is one that quietly becomes a
      different price.

      Measured rather than asserted, and against the file rather than against the other CSV:
      the digital codes come out of the recording through the API, and the cells come out of a
      `--decimals 0` conversion, recovered with the arithmetic the FAQ prints —
      `round(value / gain - offset)`, gain and offset from `channels.csv`. Comparing the two
      conversions instead would lean on claim 6 to check claim 6's own qualifier.

      Floors at both ends, because this figure is only interesting strictly between them: a
      count of zero would mean the qualifier is describing damage that does not happen, and a
      count of everything would mean the sentence could say so and stop quoting a ratio.
    */
    const { mkdtemp, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { EdfFile } = await import(path.join(ROOT, 'dist/index.js'));

    const correctness = await read('website/content/correctness.md');
    const faq = await read('website/content/faq.md');
    // Whitespace-flexible: the FAQ wraps this sentence, so "EEG channel" spans two lines there.
    const sentence =
      /`--decimals 0`\s+on\s+a\s+(\d+)\s+Hz\s+EEG\s+channel\s+gets\s+([\d,]+)\s+of\s+([\d,]+)\s+samples\s+wrong/u;
    const said = sentence.exec(correctness);
    assert.ok(said, 'the correctness page no longer says what a coarser --decimals costs');
    const alsoSaid = sentence.exec(faq);
    assert.ok(alsoSaid, 'the FAQ no longer says it beside the recipe');
    assert.deepEqual(alsoSaid.slice(1), said.slice(1), 'the two pages state different figures');
    const [, hz, claimedWrong, claimedOf] = said;

    const base = await mkdtemp(path.join(tmpdir(), 'edf2csv-decimals-'));
    try {
      const recording = path.join(ROOT, 'test/fixtures/generated/mixed-rates.edf');
      const out = path.join(base, 'out');
      await run(process.execPath, [CLI, recording, '--out', out, '--decimals', '0', '--quiet']);

      // The calibration, read the way the FAQ's recipe reads it.
      const channels = (await readFile(path.join(out, 'channels.csv'), 'utf8')).trimEnd().split('\n');
      const columns = channels[0].split(',');
      const row = channels.slice(1).map((line) => line.split(','))
        .find((values) => values[columns.indexOf('sampling_rate_hz')] === hz);
      assert.ok(row, `no channel of this recording is at ${hz} Hz`);
      const field = (name) => Number(row[columns.indexOf(name)]);
      const gain = (field('physical_max') - field('physical_min'))
        / (field('digital_max') - field('digital_min'));
      const offset = field('physical_max') / gain - field('digital_max');

      const column = row[columns.indexOf('column')];
      const table = (await readFile(path.join(out, row[columns.indexOf('output_file')]), 'utf8'))
        .trimEnd().split('\n');
      const at = table[0].split(',').indexOf(column);
      const cells = table.slice(1).map((line) => line.split(',')[at]);

      const edf = await EdfFile.open(recording);
      const signal = edf.dataSignals.find((s) => s.label === column);
      assert.ok(signal, `the recording has no channel called ${column}`);
      // `sampleAt` takes a record offset within the batch and a sample index within that
      // record, so a batch of three records is three passes rather than one long one.
      const held = [];
      for await (const batch of edf.readRecords()) {
        for (let record = 0; record < batch.recordCount; record++) {
          for (let i = 0; i < signal.samplesPerRecord; i++) {
            held.push(edf.sampleAt(batch, record, signal, i));
          }
        }
      }
      await edf.close();

      assert.equal(cells.length, held.length, 'the table and the recording disagree on how many samples there are');
      const wrong = cells.filter((cell, i) => Math.round(Number(cell) / gain - offset) !== held[i]).length;

      assert.equal(Number(claimedOf.replaceAll(',', '')), cells.length,
        `the pages say ${claimedOf} samples; the ${hz} Hz table has ${cells.length}`);
      assert.equal(Number(claimedWrong.replaceAll(',', '')), wrong,
        `the pages say --decimals 0 gets ${claimedWrong} of them wrong; it gets ${wrong}`);
      assert.ok(wrong > 0 && wrong < cells.length,
        `a qualifier quoting a ratio needs one: ${wrong} of ${cells.length}`);
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  it('states the accuracy figures the cross-check\'s own recordings contain', async () => {
    /*
      "Across the 75 generated recordings, 16,943 sample values were bit-for-bit identical"
      is this tool's headline accuracy claim. It opens the README, it is claim 1 on the
      correctness page, and 16,943 is one of the four figures on the landing page in large
      type. It is also the only claim nobody can re-run without installing pyEDFlib, which
      makes it the one most able to go stale unnoticed — and its recordings are not the
      fixture set, so none of the counts the neighbouring test pins has any bearing on it.

      What pyEDFlib is needed for is whether the values AGREE. How many there are to compare
      is arithmetic on the headers of recordings this repository generates itself:
      `samplesPerRecord * recordCount` summed over the data channels, and the annotations the
      reader finds. Both come out on the nose, so all three figures can be held to the files
      they describe on a machine with no Python at all.

      The generator is deterministic and writes 300 KB in a fifth of a second.
    */
    const { generate, OUT_DIR } = await import(path.join(ROOT, 'test/crossvalidate/generate.mjs'));
    const { EdfFile } = await import(path.join(ROOT, 'dist/index.js'));
    const written = generate();
    assert.ok(written.length > 10, `the cross-check generator wrote ${written.length} recordings`);

    let samples = 0;
    let events = 0;
    for (const name of (await readdir(OUT_DIR)).filter((n) => /\.(edf|bdf)$/iu.test(n))) {
      const file = await EdfFile.open(path.join(OUT_DIR, name));
      try {
        for (const signal of file.dataSignals) {
          samples += signal.samplesPerRecord * file.recordCount;
        }
        if (file.annotationSignals.length > 0) {
          events += (await file.readAnnotations()).annotations.length;
        }
      } finally {
        await file.close();
      }
    }

    const page = (await read('website/content/correctness.md')).replace(/\s+/gu, ' ');
    const readme = (await read('README.md')).replace(/\s+/gu, ' ');
    // And what it is checked against: the README credited pyEDFlib's C library to "the author of
    // the EDF+ specification". EDFlib is EDFbrowser's author's, the specification Kemp and Olivan's.
    // The page itself said so too, under a check that read only the README.
    for (const [where, text] of [['the README', readme], ['the correctness page', page]]) {
      assert.doesNotMatch(text, /author of the EDF\+? specification/u, `${where} credits EDFlib to the specification`);
    }
    assert.match(readme, /binding around EDFlib, the C library behind EDFbrowser/u);
    const jsx = await read('website/src/components/Landing.jsx');
    const numbers = (text, pattern) =>
      [...text.matchAll(pattern)].map((m) => Number((m[1] ?? m[2]).replaceAll(',', '')));

    /*
      Matched on the cross-check's own phrasings rather than on any "N recordings": the
      fixture set and the batch sweep both state counts of their own on the same page, and
      the batch sweep's is how many files a seed happened to scatter, which is nobody's
      business to pin.
    */
    const counts = [
      ...numbers(page, /([\d,]+) generated recordings/gu),
      ...numbers(page, /bit for bit,[^.]*?across ([\d,]+) recordings/gu),
      ...numbers(readme, /([\d,]+) generated recordings/gu),
    ];
    assert.ok(counts.length >= 4, `the pages state the cross-check's size ${counts.length} times`);
    for (const count of counts) {
      assert.equal(count, written.length, `a page says ${count} recordings; it reads ${written.length}`);
    }

    const stated = [
      ...numbers(page, /([\d,]+) sample values|Compared ([\d,]+) sample values/gu),
      ...numbers(readme, /([\d,]+) sample values/gu),
      ...numbers(jsx, /value: '([\d,]+)', label: 'sample values/gu),
    ];
    assert.ok(stated.length >= 4, `the sample count is stated ${stated.length} times`);
    for (const value of stated) {
      assert.equal(value, samples, `a page says ${value} sample values; the recordings hold ${samples}`);
    }

    const annotations = numbers(page, /([\d,]+) annotations/gu);
    assert.ok(annotations.length >= 2, 'the page no longer states the annotation count');
    for (const value of annotations) {
      assert.equal(value, events, `a page says ${value} annotations; the recordings hold ${events}`);
    }
  });

  it('computes the figure the accuracy argument is made of', async () => {
    /*
      The project's central arithmetic claim is a contrast, and only one side of it was ever
      computed.

      `scale.ts` explains why the conversion is arranged EDFlib's way rather than the
      direct way: "a channel spanning +/-800 uV computes a value near 800 and then
      subtracts 800, and the cancellation throws away low-order bits: digital 0 yields
      0.19536019536019467 when the exact value is 0.19536019536019536."

      That `...467` is what makes the argument. It is the number the obvious ordering produces,
      it is why the suite can assert exact equality against pyEDFlib instead of a tolerance,
      and it is written out in five places — scale.ts, api.md, faq.md and twice on the
      correctness page, once in a table and once in a block of printed output. The `...536` is
      asserted against the tool in edf.test.js. The `...467` was asserted nowhere, which means
      the half of the sentence doing the persuading was the half nobody checked.

      A mistyped digit in it would be invisible — seventeen significant figures, five copies,
      and no reader is going to notice that the one they are being shown is not what their own
      tool would print. Worse, the figures are a pair: if the two ever became equal there would
      be no argument left and five pages would still be making it.

      Computed from a recording rather than from numbers in the test. `quirky-labels.edf` is the
      channel the prose describes and the one edf.test.js uses; its calibration is asserted
      first, so the arithmetic below is the arithmetic the pages are about.
    */
    // And whose ordering the other one is. Five pages and scale.ts said the specification writes
    // it; the EDF specification gives the two calibration points, and an offset and a gain per
    // channel in its example, and no formula. It is the line through the points written directly.
    for (const where of ['src/edf/scale.ts',
      ...(await readdir(path.join(ROOT, 'website/content'))).map((name) => `website/content/${name}`)]) {
      assert.doesNotMatch((await read(where)).replace(/\s+/gu, ' '),
        /spec(?:ification)?'s literal|spec-literal|specification writes (?:it|the same|as)|spec formula|specification's own arrangement/u,
        `${where} credits the direct form to the specification`);
    }
    // The direct form adds physicalMin, -800 here; "subtracts `physicalMin`" would give 1600.
    assert.doesNotMatch((await read('website/content/correctness.md')).replace(/\s+/gu, ' '),
      /subtracts `physicalMin`, which is -800/u, 'correctness.md subtracts a negative physicalMin');
    const { EdfFile, makeScaler } = await import(path.join(ROOT, 'dist/index.js'));
    const file = await EdfFile.open(path.join(ROOT, 'test/fixtures/generated/quirky-labels.edf'));
    let naive;
    let scaled;
    let offset;
    try {
      const signal = file.dataSignals[0];
      assert.deepEqual(
        [signal.physicalMin, signal.physicalMax, signal.digitalMin, signal.digitalMax],
        [-800, 800, -2048, 2047],
        'this is no longer the +/-800 uV twelve-bit channel the pages reason about',
      );
      const gain = (signal.physicalMax - signal.physicalMin)
        / (signal.digitalMax - signal.digitalMin);
      // The two orderings, as the pages write them.
      naive = (0 - signal.digitalMin) * gain + signal.physicalMin;
      offset = signal.physicalMax / gain - signal.digitalMax;
      scaled = makeScaler(signal)(0);
    } finally {
      await file.close();
    }

    assert.equal(scaled, 800 / 4095, 'the page calls the exact value 800/4095');
    assert.notEqual(naive, scaled,
      'the two orderings now agree at digital 0, so five pages are arguing about nothing');
    assert.equal(offset, 0.5,
      `scale.ts says the intermediate stays small — "offset + digital = 0.5 here" — and it is ${offset}`);

    const places = ['src/edf/scale.ts', 'README.md',
      ...(await readdir(path.join(ROOT, 'website/content')))
        .filter((name) => name.endsWith('.md'))
        .map((name) => `website/content/${name}`)];
    /*
      Compared as strings, not as numbers, and that is not fussiness.

      At seventeen significant figures the decimal literal is already past what a double can
      distinguish: `0.19536019536019467` and `...468` parse to the same value, so a mistyped
      last digit passes a numeric comparison. What a reader does with these figures is hold
      them against what their own tool printed, so the text has to be the text a runtime
      produces — `String(x)`, the shortest form that round-trips.
    */
    /*
      Two renderings are allowed per value, and both are checked by being allowed.

      The pages print these in the shortest round-tripping form in prose, and the correctness
      page also prints both at twenty decimals, because that is where it says the two orderings
      "part company": "Forcing the maximum `--decimals` accepts, 20, is where the two forms part
      company". Those expansions are four more figures nothing computed, so they go in the same
      set rather than being excused from it.
    */
    const expected = new Map([
      [String(naive), 'losing'],
      [naive.toFixed(20), 'losing'],
      [String(scaled), 'correct'],
      [scaled.toFixed(20), 'correct'],
    ]);
    const ceiling = /maximum `--decimals` accepts,\s*(\d+),/u.exec(
      await read('website/content/correctness.md'),
    );
    assert.ok(ceiling, 'the correctness page no longer says where the two forms part company');
    assert.equal(Number(ceiling[1]), 20,
      `the page expands these to ${ceiling[1]} decimals and this check builds 20`);
    let losing = 0;
    let correct = 0;
    for (const where of places) {
      for (const [, value] of (await read(where)).matchAll(/\b(0\.1953601953601\d+)\b/gu)) {
        const which = expected.get(value);
        assert.ok(which,
          `${where} prints ${value}; the two orderings print ${[...expected.keys()].join(' and ')}`);
        if (which === 'losing') losing++;
        else correct++;
      }
    }
    assert.ok(losing >= 4,
      `the figure the argument rests on is stated ${losing} times, fewer than the places that make it`);
    assert.ok(correct >= 4, `the correctly rounded value is stated ${correct} times`);
  });

  it('writes the same cross-check corpus every time it is asked', async () => {
    /*
      `test/crossvalidate/generate.mjs` ends its docstring with a one-line promise: "The seed
      is fixed, so a mismatch reported on one machine reproduces on another."

      That is the entire reason the cross-check is worth reporting. Claim 1 — "16,943 sample
      values, 120 annotations and 750 header fields, all in agreement" — is the headline this
      project leads with, and it is the one check nobody can re-run without pyEDFlib. If the
      corpus differed between runs, the figure would be about a different set of recordings
      each time, and a disagreement somebody reported could not be reproduced by anybody else.

      Nothing held it. One `Math.random()` for a calibration, one `Date.now()` in a start
      time, one `readdir` ordering a loop, and the promise is false while every sweep goes on
      passing: the recordings are still well-formed, the values still agree with pyEDFlib on
      whatever was written this time, and the only thing lost is the ability to reproduce a
      failure — which is exactly the thing nobody notices until they need it.

      Generated twice and hashed, name and bytes together, so an ordering change counts as a
      difference. And the reason is held alongside the symptom: the generator may not reach
      for a clock or a random number, since those are the two ways this becomes untrue while
      a single run still looks fine.
    */
    const { createHash } = await import('node:crypto');
    const sweep = await import(path.join(ROOT, 'test/crossvalidate/generate.mjs'));
    const fingerprint = async () => {
      const names = (await readdir(sweep.OUT_DIR)).sort();
      const digest = createHash('sha256');
      for (const name of names) {
        digest.update(name);
        digest.update(await readFile(path.join(sweep.OUT_DIR, name)));
      }
      return { count: names.length, hash: digest.digest('hex') };
    };

    sweep.generate();
    const first = await fingerprint();
    assert.ok(first.count > 10, `the generator wrote ${first.count} recordings`);
    sweep.generate();
    const again = await fingerprint();
    assert.equal(again.count, first.count,
      `two runs wrote ${first.count} and ${again.count} recordings`);
    assert.equal(again.hash, first.hash,
      'two runs of the cross-check generator wrote different bytes, so a mismatch reported ' +
        'from one of them cannot be reproduced from the other');

    const source = await read('test/crossvalidate/generate.mjs');
    for (const reached of [/\bMath\.random\b/u, /\bDate\.now\b/u, /new Date\(\)/u]) {
      assert.doesNotMatch(source, reached,
        `the generator reaches for ${reached.source}, and its fixed seed is the reason a ` +
          'reported mismatch is reproducible');
    }
  });

  it('adds the field-major header up to the block it says it is', async () => {
    /*
      The existing byte-layout check holds the *fixed* header to the parser, and says so: it
      filters its rows to the ones inside the first 256 bytes, because the section below that
      "breaks the version field into its own bytes". The per-signal header — the part
      edf-format.md opens by calling "the part people get wrong" — was left out of both halves
      and read by nothing.

      It is printed twice. `edf-format.md` draws it with running offsets:

          offset 256          ns * 16 bytes    label
                 +ns*16       ns * 80 bytes    transducer type
                 +ns*96       ns *  8 bytes    physical dimension (the unit)
                 ...
                 +ns*224      ns * 32 bytes    reserved

      and `header.ts`'s own docstring lists the same ten fields without them.

      Those offsets are a prefix sum of the widths beside them, which makes the table check
      itself: every offset has to be the total of everything above it, and the widths have to
      come to the `ns * 256` the paragraph above promises. Get one width wrong and the rest of
      the column is wrong by the same amount — a reader following it to find a physical
      minimum lands in the middle of a transducer string, which parses as text and looks like
      a label.

      The page then works two of these out in prose — "the label of signal `i` is at
      `256 + i * 16`, and its physical minimum is at `256 + ns * 104 + i * 8`" — and those are
      checked against the table they are derived from.

      And the two copies have to list the same ten fields, since `header.ts` is where someone
      changing the parser reads the layout and the page is where everyone else does.
    */
    const page = await read('website/content/edf-format.md');
    const fence = /```\noffset 256([\s\S]*?)```/u.exec(page);
    assert.ok(fence, 'the field-major table is gone from edf-format.md');
    const rows = [...`offset 256${fence[1]}`.matchAll(
      /(?:offset (256)|\+ns\*(\d+))\s+ns \*\s*(\d+) bytes\s+([^\n]+)/gu,
    )].map(([, first, offset, width, name]) => ({
      at: first ? 0 : Number(offset),
      width: Number(width),
      name: name.trim(),
    }));
    assert.equal(rows.length, 10, `the table has ${rows.length} rows, not the ten fields EDF has`);

    let running = 0;
    for (const row of rows) {
      assert.equal(row.at, running,
        `"${row.name}" is drawn at +ns*${row.at} and everything above it comes to ${running}`);
      running += row.width;
    }
    const block = /comes `ns \* (\d+)` more bytes/u.exec(page);
    assert.ok(block, 'the page no longer says how big the per-signal header is');
    assert.equal(running, Number(block[1]),
      `the widths come to ${running} and the page calls the block ns * ${block[1]}`);

    /* The two worked offsets below the table, against the table. */
    const label = rows.find((row) => row.name === 'label');
    const minimum = rows.find((row) => row.name.startsWith('physical minimum'));
    assert.ok(label && minimum, 'the table no longer names a label and a physical minimum');
    assert.ok(page.includes(`at \`256 + i * ${label.width}\``),
      `the page works the label out at something other than ${label.width} bytes a signal`);
    assert.ok(page.includes(`\`256 + ns * ${minimum.at} + i * ${minimum.width}\``),
      `the page puts the physical minimum somewhere other than ns * ${minimum.at}`);

    /* And the parser's own copy of the list. */
    const docstring = (await read('src/edf/header.ts')).slice(0, 2000);
    const listed = [...docstring.matchAll(/^ \* {5}ns \*\s*(\d+)\s+([^\n]+)/gmu)]
      .map(([, width, name]) => ({ width: Number(width), name: name.trim() }));
    assert.equal(listed.length, rows.length,
      `header.ts lists ${listed.length} per-signal fields and the page draws ${rows.length}`);
    assert.deepEqual(listed.map((row) => row.width), rows.map((row) => row.width),
      'header.ts and edf-format.md give the per-signal fields different widths');
  });

  it('puts each record where the generator says it sits', async () => {
    /*
      Four comments in `test/fixtures/generate.mjs` say where a recording's records sit in
      time, and nothing had read any of them:

          EDF+D: records sit at 0 s, 1 s and 10 s, leaving a nine-second gap.
          Records sit at 0.1, 0.2, 0.3 ... which is exactly where continuity puts them
          The same shape, but the records really do jump: 0.5s, 1.5s, then 10.5s under EDF+C.
          Records sit at 0.5s, 1.5s and 2.5s. Record 0's timekeeping TAL writes its onset with
          a comma, so it cannot be read

      These are the fixtures the timing code is argued about with, and the positions are the
      whole of what makes each one the case it is: a nine-second hole, a tenths sequence that
      is contiguous but does not compare equal, a file that calls itself continuous while
      jumping, an origin that has to be recovered from a later record. Retune one — move a
      record, add a fourth — and the comment describes a recording that no longer exists while
      the test named after it goes on passing against whatever it does hold.

      The correctness page's fixture table was pinned at 0.10.31, but it states rates and
      record counts. Where the records *sit* is only written here.

      Read back out of the files by decoding each record's timekeeping TAL, which is how an
      EDF+D file states its own positions. Three readings, because the comments are three
      shapes: a list ending in `...` has to be a prefix of what the file holds, a plain list
      has to be all of it, and the one whose comment says a TAL "cannot be read" has to come
      back unreadable for exactly that record.
    */
    const { EdfFile, decodeRecordAnnotations } = await import(path.join(ROOT, 'dist/index.js'));
    const generator = await read('test/fixtures/generate.mjs');
    /*
      Line-based, because the four comments are different lengths and the one for
      `lost-timekeeping` runs on for five lines about what the defect was. Take the run of
      `//` lines starting at the claim, then the next fixture the generator opens.
    */
    const lines = generator.split('\n');
    const claims = [];
    lines.forEach((line, at) => {
      if (!/\/\/.*(?:records sit at|really do jump)/iu.test(line)) return;
      let sentence = '';
      for (let i = at; i < lines.length && /^\s*\/\//u.test(lines[i]); i++) {
        sentence += ` ${lines[i].replace(/^\s*\/\/ ?/u, '')}`;
      }
      const named = /at\('([\w.-]+)'\)/u.exec(lines.slice(at, at + 40).join('\n'));
      if (named) claims.push({ sentence, file: named[1] });
    });
    assert.ok(claims.length >= 4,
      `found ${claims.length} comments saying where records sit, fewer than the fixtures that have one`);

    for (const { sentence, file } of claims) {
      /*
        Only the sentence that states the positions. `lost-timekeeping`'s comment runs on for
        five lines about the defect — "1.5 - 1x1 = 0.5", "recordStarts[0]" — and every number
        in that explanation would otherwise read as a record position. Cut at the first full
        stop that is not inside a decimal.
      */
      const first = /^([\s\S]*?[^\d])\.\s/u.exec(sentence);
      const positions = first ? first[1] : sentence;
      // `|$`: the last position sits at the end of the cut, and a lookahead needing a
      // following character backtracked "2.5s" to "2".
      const said = [...positions.matchAll(/(?<![\w.])(\d+(?:\.\d+)?)\s*s?(?=[,.\s]|$)/gu)]
        .map(([, value]) => Number(value));
      const listed = said.slice(0, sentence.includes('...') ? 3 : said.length);
      assert.ok(listed.length >= 3, `${file}: the comment lists ${listed.length} positions`);

      const recording = await EdfFile.open(
        path.join(ROOT, 'test/fixtures/generated', file),
      );
      const starts = [];
      try {
        for await (const batch of recording.readRecords()) {
          for (let record = 0; record < batch.recordCount; record++) {
            const bytes = recording.annotationBytes(
              batch, record, recording.annotationSignals[0],
            );
            starts.push(decodeRecordAnnotations(bytes, record, true).recordStart);
          }
        }
      } finally {
        await recording.close();
      }

      if (/cannot be read/u.test(sentence)) {
        assert.equal(starts[0], null,
          `${file}: the comment says record 0's timekeeping cannot be read, and it reads ` +
            `${starts[0]}`);
        assert.deepEqual(starts.slice(1), listed.slice(1),
          `${file}: the readable records sit at ${starts.slice(1).join(', ')}`);
      } else if (sentence.includes('...')) {
        assert.deepEqual(starts.slice(0, listed.length), listed,
          `${file}: the sequence opens at ${starts.slice(0, listed.length).join(', ')}`);
      } else {
        assert.deepEqual(starts, listed,
          `${file}: the records sit at ${starts.join(', ')}`);
      }
    }
  });

  it('decodes the annotation example its own header comment prints', async () => {
    /*
      The header byte table has been held to the parser since 0.10.x. `annotations.ts` opens
      with the same kind of diagram for the other half of the format, and nothing read it:

          +<onset>[<0x15><duration>]<0x14><text><0x14>...<0x00>

          +1.25<0x15>0.5<0x14>Seizure onset<0x14><0x00>

      Three byte values in a picture, and three constants declared under it. Renumber one and
      the diagram is an instruction to write a TAL that this parser will not read — which is
      what it is for: somebody checking a file by hand, or writing a TAL to reproduce a bug,
      reads the picture rather than the constants.

      Both directions, like the header table: every `<0xNN>` in the diagram has to be a
      separator the parser declares, and every separator it declares has to be in the diagram.

      Then the worked example, assembled from the comment as written and handed to the
      decoder. The fields are split out of the example textually — on the byte markers — and
      the decoder splits the bytes; the two have to agree on the onset, the duration and the
      text. Rewording the example changes what this runs, which is the point of taking it from
      the comment instead of writing 1.25 into the test.
    */
    const { decodeRecordAnnotations } = await import(path.join(ROOT, 'dist/index.js'));
    const source = await read('src/edf/annotations.ts');
    const docstring = source.slice(0, source.indexOf("import "));

    const declared = Object.fromEntries(
      [...source.matchAll(/^const (SEP_TEXT|SEP_DURATION|TAL_END) = (0x[\da-f]{2});/gmu)]
        .map(([, name, value]) => [name, value]),
    );
    assert.equal(Object.keys(declared).length, 3,
      `the parser declares ${Object.keys(declared).length} of the three TAL separators`);

    const drawn = new Set([...docstring.matchAll(/<(0x[\da-f]{2})>/gu)].map(([, b]) => b));
    const invented = [...drawn].filter((b) => !Object.values(declared).includes(b));
    assert.deepEqual(invented, [],
      `the diagram draws ${invented.join(', ')}, which the parser does not treat as a separator`);
    const undrawn = Object.entries(declared).filter(([, b]) => !drawn.has(b));
    assert.deepEqual(undrawn.map(([name]) => name), [],
      `the parser declares these and the diagram never draws them: ${undrawn.map(([n]) => n).join(', ')}`);

    /*
      The example is the line with text in it; the one above is the shape, with `<onset>` and
      `<text>` as placeholders rather than values.
    */
    // The leading `*` goes first: this is a JSDoc block, and its continuation marker sits
    // between the indent and the TAL.
    const example = docstring.split('\n')
      .map((line) => line.trim().replace(/^\*\s*/u, ''))
      .find((line) => /^\+[\d.]+<0x/u.test(line) && !line.includes('<text>'));
    assert.ok(example, 'the worked TAL is gone from the comment');

    const bytes = Uint8Array.from(
      example.split(/(<0x[\da-f]{2}>)/u).flatMap((part) => {
        const marker = /^<(0x[\da-f]{2})>$/u.exec(part);
        return marker ? [Number(marker[1])] : [...Buffer.from(part, 'utf8')];
      }),
    );
    // What the example says, read off it textually rather than by decoding it.
    const [onset, rest] = example.slice(1).split(`<${declared.SEP_DURATION}>`);
    const [duration, text] = rest.split(`<${declared.SEP_TEXT}>`);

    const decoded = decodeRecordAnnotations(bytes, 0, true);
    assert.equal(decoded.annotations.length, 1,
      `the example holds one event and the parser found ${decoded.annotations.length}`);
    assert.equal(decoded.malformed, 0, 'the parser calls its own example malformed');
    assert.equal(decoded.annotations[0].onset, Number(onset),
      `the example says the onset is ${onset}`);
    assert.equal(decoded.annotations[0].duration, Number(duration),
      `the example says the duration is ${duration}`);
    assert.equal(decoded.annotations[0].text, text,
      `the example says the text is "${text}"`);
    assert.equal(decoded.recordStart, Number(onset),
      'the comment says the first TAL of a record carries that record\'s start time');

    // As the format page's does now. It said that TAL holds a start time "and no text", where the
    // specification's own examples put events after its empty text and the parser keeps them.
    const page = await read('website/content/edf-format.md');
    const shown = /`(\+0<0x14><0x14>([^`<]+)<0x14>)`/u.exec(page);
    assert.ok(shown, 'edf-format.md no longer shows a first TAL that carries an event');
    const scored = decodeRecordAnnotations(Buffer.from(`${shown[1].replaceAll('<0x14>', '\x14')}\0`), 0, true);
    assert.deepEqual([scored.recordStart, scored.annotations.map((a) => a.text)], [0, [shown[2]]]);
    assert.doesNotMatch(page, /start time and no text/u, 'edf-format.md says the first TAL holds no text');
  });

  it('shows the two doubles that made one instant into two', async () => {
    /*
      Two comments in the conversion are about floating-point artifacts, and each quotes the
      exact double that caused the defect. Neither had ever been evaluated.

      `run.ts`, on ordering rows that share a time: "a 0.3 s record holding 12 and 4 samples
      makes 40 Hz and 13.333… Hz, and 9/40 is 0.22500000000000000555 while 3/13.333… is
      0.22499999999999997780. Equality missed that, so those two rows fell out in numeric
      order — `slow` before `fast`, once, in the middle of a file that was otherwise right."

      `timing.ts`, on deciding whether records are contiguous: "a recording of 0.1s records
      sitting at 0.1, 0.2, 0.3 ... is contiguous by construction, and 0.1 + 2 * 0.1 is
      0.30000000000000004. Two of its eight records were reported as contradicting continuity,
      on an ordinary file — and under --strict that was a failed run."

      These figures are the evidence. Each is a comment saying "do not compare these for
      equality, here is what they actually are", and a reader deciding whether the tolerance
      below it is still needed has nothing but the number to go on. A digit wrong in either
      makes a true argument unverifiable, and both are the kind of literal nobody retypes
      carefully.

      Evaluated as written: the expressions the comments give are computed and have to print
      the expansions the comments print, and the inequality each rests on has to still hold.
    */
    const run = await read('src/convert/run.ts');
    const timing = await read('src/convert/timing.ts');

    /*
      The 0.3 s record. The comment names the sample counts and the record length, so the two
      rates come from it rather than from here.
    */
    const shared =
      /a\s+([\d.]+)\s+s\s+record\s+holding\s+(\d+)\s+and\s+(\d+)\s+samples\s+makes/u.exec(run);
    assert.ok(shared, 'run.ts no longer explains how two channels can share an instant');
    const [, length, fast, slow] = shared.map(Number);
    const expansions = [...run.matchAll(/\b(0\.2[25]\d{15,})\b/gu)].map(([, v]) => v);
    assert.equal(expansions.length, 2,
      `run.ts prints ${expansions.length} expansions for this instant, not two`);
    const first = (fast - 3) / (fast / length);
    const second = 3 / (slow / length);
    // Printed at twenty decimals, as 0.10.56's figures are: the shortest round-tripping form
    // of the first is just "0.225", which shows none of what the paragraph is about.
    assert.deepEqual(expansions, [first.toFixed(20), second.toFixed(20)],
      `those two channels put the instant at ${first.toFixed(20)} and ${second.toFixed(20)}`);
    assert.notEqual(first, second,
      'the two doubles are equal now, so the paragraph is describing a problem that is gone');

    /*
      And the contiguous-records one, which is the textbook artifact: the comment writes the
      expression out, so it is evaluated rather than matched.
    */
    const drift =
      /([\d.]+)\s+\+\s+(\d+)\s+\*\s+([\d.]+)\s+is\s+(0\.3\d+)/u.exec(timing);
    assert.ok(drift, 'timing.ts no longer shows what stepping by a tenth comes to');
    assert.equal(String(Number(drift[1]) + Number(drift[2]) * Number(drift[3])), drift[4],
      `${drift[1]} + ${drift[2]} * ${drift[3]} is ` +
        `${Number(drift[1]) + Number(drift[2]) * Number(drift[3])}`);
    assert.notEqual(Number(drift[1]) + Number(drift[2]) * Number(drift[3]),
      Number(drift[2] + 1) * Number(drift[3]),
      'the sum is exact now, so the tolerance below this comment has nothing to absorb');
  });

  it('scales the sample its own docstring works through', async () => {
    /*
      `makeScaler`'s argument check is explained with a worked example, and the example is
      the argument:

          const scale = makeScaler(signal);   // +/-250 uV over a 12-bit range
          scale(42)      // 5.1892551892551895
          scale('42')    // 0.06617826617826618   offset 0.5, so 0.5 + '42' is '0.542'

          Every one of them is a physical value this channel could really have recorded: in
          range, in the right unit, printed to the right precision, and wrong by a factor of
          seventy-eight.

      "Wrong by a factor of seventy-eight" is why the check exists — a string argument did not
      throw, it returned a plausible microvolt reading — and the factor is the ratio of those
      two figures. None of the three was computed anywhere.

      The live half is `scale(42)`: the value this calibration really produces, and the one a
      reader checks their own output against. The `scale('42')` line is what it used to do and
      is held only as the arithmetic it describes — `0.5 + '42'` is `'0.542'`, and the scaler
      refuses a string outright since 0.8.99, which is asserted below so the docstring cannot
      quietly become a description of current behaviour again.

      The calibration is taken from a fixture rather than written here: `uv` in the fixture
      generator is this channel, and `tiny.edf`'s neighbour `mixed-rates.edf` carries it.
    */
    const { EdfFile, makeScaler } = await import(path.join(ROOT, 'dist/index.js'));
    const source = await read('src/edf/scale.ts');
    const file = await EdfFile.open(path.join(ROOT, 'test/fixtures/generated/mixed-rates.edf'));
    let scale;
    let offset;
    try {
      const signal = file.dataSignals.find(
        (s) => s.physicalMin === -250 && s.physicalMax === 250
          && s.digitalMin === -2048 && s.digitalMax === 2047,
      );
      assert.ok(signal, 'no fixture channel is the +/-250 uV twelve-bit one the docstring uses');
      const gain = (signal.physicalMax - signal.physicalMin)
        / (signal.digitalMax - signal.digitalMin);
      offset = signal.physicalMax / gain - signal.digitalMax;
      scale = makeScaler(signal);
    } finally {
      await file.close();
    }

    const worked = /scale\((\d+)\)\s+\/\/\s+([\d.]+)/u.exec(source);
    assert.ok(worked, 'the worked example is gone from makeScaler');
    assert.equal(String(scale(Number(worked[1]))), worked[2],
      `scale(${worked[1]}) on this channel is ${scale(Number(worked[1]))}`);

    const stated = /offset ([\d.]+), so \1 \+ '(\d+)' is '([\d.]+)'/u.exec(source);
    assert.ok(stated, 'the docstring no longer shows how a string was pasted onto the offset');
    assert.equal(Number(stated[1]), offset,
      `this channel's offset is ${offset} and the docstring says ${stated[1]}`);
    assert.equal(`${stated[1]}${stated[2]}`, stated[3],
      'the concatenation the docstring prints is not what those two strings make');

    // And the factor, which is the sentence's whole point.
    const broken = /scale\('(\d+)'\)\s+\/\/\s+([\d.]+)/u.exec(source);
    assert.ok(broken, 'the docstring no longer shows what a string argument returned');
    const factor = scale(Number(broken[1])) / Number(broken[2]);
    const words = { seventy: 70, 'seventy-seven': 77, 'seventy-eight': 78, 'seventy-nine': 79,
      eighty: 80 };
    const said = /wrong by a factor of ([\w-]+)/u.exec(source);
    assert.ok(said, 'the docstring no longer says how wrong it was');
    assert.equal(Math.round(factor), words[said[1]],
      `the two figures differ by a factor of ${factor.toFixed(2)} and the docstring says ` +
        `${said[1]}`);

    // And that a string is refused now, so the example stays a description of the past.
    assert.throws(() => scale('42'),
      'a string argument no longer throws, and the docstring describes it as a defect');
  });

  it('reaches every typo its own suggester claims to reach', async () => {
    /*
      `cli.ts` explains why `editDistance` counts a transposition as one edit rather than two,
      and the justification is three figures over the option list:

          "A couple" is the bound for a long name; for the eleven flags shorter than six
          characters `Math.floor(length / 3)` is 1, so those admit a single edit. [...]
          `editDistance` counts a swap of two adjacent characters as one edit for that reason,
          which names all 95 single transpositions of these twenty names and still declines
          `--st`, `--joc`, `--abc` and `--xyzzy`.

      Twenty, eleven and ninety-five are not chosen numbers. They are the length of `OPTIONS`,
      how many of its names are short enough for the tight allowance, and the count of distinct
      adjacent swaps across all of them — ninety-seven swap positions, less the two that change
      nothing because `channels` and `annotations-only` each contain a doubled letter.

      Add an option and all three move. Add a long one and 95 goes up while the sentence still
      says 95; add a short one and so does 11, which is the figure that decides whether a name
      gets one edit of slack or two. Nothing fails either way: the suggester keeps working, and
      the paragraph justifying its shape is describing a different set of flags.

      The behaviour too, which is the half that matters: every one of those transpositions has
      to come back within the allowance of the name it was made from, and the four the sentence
      names as out of reach have to stay out of reach. Done against `editDistance` directly
      rather than through ninety-five subprocesses.
    */
    const { editDistance } = await import(path.join(ROOT, 'dist/format/distance.js'));
    const source = await read('src/cli.ts');
    const block = /const OPTIONS = \{([\s\S]*?)\n\} as const;/u.exec(source);
    assert.ok(block, 'cli.ts no longer declares its option table');
    const names = [...block[1].matchAll(/^ {2}'?([a-z][\w-]*)'?:\s*\{/gmu)].map(([, n]) => n);
    assert.ok(names.length > 10, `found ${names.length} options, which cannot be the whole table`);

    const WORDS = { ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15,
      sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20, 'twenty-one': 21 };
    const claim = /for the ([\w-]+) flags shorter than six characters/u.exec(source);
    assert.ok(claim, 'cli.ts no longer says how many flags take the tight allowance');
    const short = names.filter((name) => name.length < 6);
    assert.equal(WORDS[claim[1]], short.length,
      `${short.length} options are shorter than six characters and cli.ts says ${claim[1]}`);
    for (const name of short) {
      assert.equal(Math.floor(name.length / 3), 1,
        `the paragraph says Math.floor(length / 3) is 1 for these, and ${name} gives ` +
          `${Math.floor(name.length / 3)}`);
    }

    // Every distinct adjacent swap, paired with the name it came from.
    const swaps = new Map();
    for (const name of names) {
      for (let i = 0; i < name.length - 1; i++) {
        const typo = name.slice(0, i) + name[i + 1] + name[i] + name.slice(i + 2);
        if (typo !== name) swaps.set(typo, name);
      }
    }
    const counted =
      /names all (\d+) single transpositions of these ([\w-]+) names/u.exec(source);
    assert.ok(counted, 'cli.ts no longer counts the typos its suggester reaches');
    assert.equal(Number(counted[1]), swaps.size,
      `there are ${swaps.size} distinct single transpositions and cli.ts says ${counted[1]}`);
    assert.equal(WORDS[counted[2]], names.length,
      `the table holds ${names.length} options and cli.ts says ${counted[2]}`);

    // And that each is reachable: one edit, inside the allowance its own name gets.
    const unreachable = [];
    for (const [typo, name] of swaps) {
      const allowance = Math.max(1, Math.floor(name.length / 3));
      if (editDistance(typo, name) > allowance) unreachable.push(`--${typo} -> --${name}`);
    }
    assert.deepEqual(unreachable, [],
      `these transpositions are past the allowance of the name they came from:\n  ${
        unreachable.join('\n  ')}`);

    // And the four the sentence says stay out of reach, against every name.
    for (const typo of ['st', 'joc', 'abc', 'xyzzy']) {
      assert.ok(source.includes(`\`--${typo}\``),
        `cli.ts no longer names --${typo} as one it declines`);
      const reached = names.filter(
        (name) => editDistance(typo, name) <= Math.max(1, Math.floor(name.length / 3)),
      );
      assert.deepEqual(reached, [], `--${typo} now suggests ${reached.join(', ')}`);
    }
  });

  it('lays the header out the way the parser reads it', async () => {
    /*
      `edf-format.md` prints the byte layout twice — a table for the fixed header and a fence
      for the field-major signal headers — and it is the page somebody uses to check a file by
      hand or to write a reader of their own. The parser prints it a third time, in the comment
      at the top of `header.ts`, and reads it a fourth, in the offsets passed to `dec` and
      `readField`. Four copies of one table, and nothing joining any of them.

      That is the failure `OPTIONS` in cli.ts carries a comment about — "a second copy of twenty
      flag names is a copy that will be missing the next one" — with the difference that a wrong
      offset here is not a missing entry but a wrong instruction: a reader following the page
      would take a label where a transducer string is, which is the exact mistake the page's own
      last paragraph warns about.

      Matched as sets of (offset, width) rather than field by field, since the names are prose
      on one side and identifiers on the other. A pair that appears in one and not the other is
      what there is to catch.
    */
    const FIXED_HEADER_BYTES = 256;
    const source = await read('src/edf/header.ts');
    const page = await read('website/content/edf-format.md');

    // What the parser actually reads: `dec(buf, 168, 8)` for the fixed header.
    const reads = new Set(
      [...source.matchAll(/\bdec\(buf, (\d+), (\d+)\)/gu)].map((m) => `${m[1]}:${m[2]}`),
    );
    assert.ok(reads.size >= 9, `found ${reads.size} fixed-header reads, expected the whole table`);

    /*
      Compared by containment rather than by equality, because one row is read twice: the
      version field is eight bytes on the page, and the parser reads bytes 1 to 7 of it again
      on their own, to recognise BDF's `BIOSEMI` magic. So every read has to fall inside a row
      the page documents, and every row has to have a read starting at it — which says both
      of the things worth saying, and lets a field be read in parts.
    */
    const rows = [...page.matchAll(/^\| (\d+) \| (\d+) \| ([^|]+)\|/gmu)]
      .map((m) => ({ at: Number(m[1]), width: Number(m[2]), name: m[3].trim() }))
      // The section below breaks the version field into its own bytes; its rows have the
      // same shape, and every one of them sits inside the version row above.
      .filter((row) => row.at + row.width <= FIXED_HEADER_BYTES);
    assert.ok(rows.length >= 10, `the fixed-header table has ${rows.length} rows`);

    for (const read of reads) {
      const [at, width] = read.split(':').map(Number);
      assert.ok(
        rows.some((row) => row.at <= at && at + width <= row.at + row.width),
        `the parser reads ${width} bytes at ${at}, which the page's table does not cover`,
      );
    }
    for (const row of rows) {
      assert.ok(
        [...reads].some((read) => Number(read.split(':')[0]) === row.at),
        `the page documents "${row.name}" at ${row.at} and nothing reads it`,
      );
    }

    // And the comment at the top of the parser, which prints the same table a third time.
    const comment = source.slice(0, source.indexOf('*/'));
    const commented = [...comment.matchAll(/^ \*\s+(\d+)\s+(\d+)\s{2,}\S/gmu)].map(
      (m) => `${m[1]}:${m[2]}`,
    );
    assert.deepEqual(
      [...new Set(commented)].sort(),
      rows.map((row) => `${row.at}:${row.width}`).sort(),
      "header.ts's own layout comment and the page's table are different layouts",
    );

    /*
      The signal headers, which are the half people get wrong: field-major, so the label of
      signal i is at `256 + i * 16` and its physical minimum at `256 + ns * 104 + i * 8`.
      `readField(104, 8, i)` is that second one.
    */
    const perSignal = new Set(
      [...source.matchAll(/\breadField\((\d+), (\d+), i\)/gu)].map((m) => `${m[1]}:${m[2]}`),
    );
    assert.ok(perSignal.size >= 9, `found ${perSignal.size} signal-header reads`);

    const fence = /```\noffset 256([\s\S]*?)```/u.exec(page);
    assert.ok(fence, 'the signal-header layout is gone from the page');
    const drawn = ['0:16'];
    for (const line of fence[1].split('\n')) {
      const at = /\+ns\*(\d+)\s+ns \*\s*(\d+) bytes/u.exec(line);
      if (at) drawn.push(`${at[1]}:${at[2]}`);
    }
    // The last row closes the record, and the ten of them have to add up to the 256 bytes a
    // signal header takes — which is the arithmetic that makes field-major work at all.
    const last = drawn[drawn.length - 1].split(':').map(Number);
    assert.equal(last[0] + last[1], 256, `the signal header runs to ${last[0] + last[1]} bytes`);
    assert.deepEqual(
      drawn.sort(),
      [...perSignal].sort(),
      'the signal-header layout and the fields the parser reads are different layouts',
    );
  });

  it('describes the base path the site is actually built with', async () => {
    /*
      The README promised a relative base and subpath deploys. The base is absolute and
      deliberately so — prerendered pages live at /docs/<slug>/ and a relative base sends
      them looking for /docs/<slug>/assets/... Serving the build under /edf2csv/ 404s every
      asset and renders blank, which is a bad thing to learn from your own deploy.
    */
    const config = await read('website/vite.config.js');
    const base = /base:\s*'([^']+)'/.exec(config)?.[1];
    assert.ok(base, 'vite.config.js no longer declares a base');
    // Wrapped prose puts line breaks mid-phrase; match on the words, not the layout.
    const page = (await read('website/README.md')).replace(/\s+/g, ' ');
    if (base === '/') {
      assert.ok(page.includes('domain root'), 'README does not say the site needs a domain root');
      assert.ok(!/relative base path/.test(page), 'README still promises a relative base path');
    } else {
      assert.ok(page.includes(base), `README does not mention the base ${base}`);
    }
  });

  it('shows every warning the example command prints, not the first one', async () => {
    /*
      getting-started introduces the block with "Anything the tool noticed is printed after
      the table, on stderr" and then showed one of the two warnings that command prints. The
      missing one is the Excel row limit — which the same page's own FAQ builds a section on,
      so a reader is told about it later and shown a run that apparently did not raise it.

      Checked by running the command the page is describing.

      Three commands, not one. This ran only the first for eleven versions, and the same slip
      was sitting two pages over the whole time, in a stronger form: the MIXED_SAMPLING_RATES
      section demonstrated its "it describes the conversion, not the file" rule with

          edf2csv sleep-study.edf --channels "EEG Fpz-Cz"   # one file, no warning

      which raises the row-limit warning — eight hours at 100 Hz is 2.88 million rows — and
      the line below it, annotated with the rate warning alone, raises it too. A comment in a
      shell block saying what a command prints is the same kind of claim as a pasted output
      block, and this is the check for it.
    */
    // And the limit that warning names. Numbers stops at 1,000,000 rows, Apple's own features page
    // says, so calling 1,048,576 "more than Excel or Numbers can open" was silent between the two.
    for (const file of ['src/convert/plan.ts', 'website/src/components/Landing.jsx',
      ...(await readdir(path.join(ROOT, 'website/content'))).map((name) => `website/content/${name}`)]) {
      assert.doesNotMatch(await read(file), /Excel (?:or|and) (?:Numbers|most spreadsheet tools) (?:can open|stop)|than a spreadsheet can open/u, `${file} gives Numbers Excel's limit`);
    }
    assert.match((await read('website/content/faq.md')).replace(/\s+/gu, ' '), /Numbers sooner, at 1,000,000/u);
    // And what it says the files are. RFC 4180 ends each record with CRLF and these end with LF.
    assert.match(await read('website/content/output-files.md'), /^\| Line ending \| LF /mu);
    assert.doesNotMatch((await read('website/content/faq.md')).replace(/\s+/gu, ' '), /RFC 4180 CSV/u, 'the FAQ calls LF output RFC 4180 CSV');
    const work = await mkdtemp(path.join(tmpdir(), 'edf2csv-warnblock-'));
    const shown = [];
    try {
      const { writeSleepStudy } = await import(path.join(ROOT, 'test/fixtures/sleep-study.mjs'));
      const recording = writeSleepStudy(path.join(work, 'sleep-study.edf'));
      for (const [page, extra] of [
        ['website/content/getting-started.md', []],
        ['website/content/warnings-and-errors.md', ['--channels', 'EEG Fpz-Cz']],
        ['website/content/warnings-and-errors.md', ['--channels', 'EEG Fpz-Cz,Temp rectal']],
      ]) {
        const { stderr } = await run(process.execPath, [CLI, recording, '--info', ...extra]);
        shown.push({
          page,
          extra,
          printed: stderr.split('\n').filter((line) => line.startsWith('warning: ')),
        });
      }
    } finally {
      await rm(work, { recursive: true, force: true });
    }

    /*
      Scoped to the block, not to the page.

      warnings-and-errors has a section per code, so every warning either command raises is
      quoted somewhere on it whatever the example says — page-wide containment passes over a
      block claiming the opposite of what its command does. The block is the claim.
    */
    const blockHolding = (text, needle) => {
      for (const fence of text.matchAll(/```[a-z]*\n([\s\S]*?)```/gu)) {
        if (fence[1].split('\n').some((line) => line.trim().replace(/\s+#\s.*$/u, '') === needle)) {
          return fence[1];
        }
      }
      return null;
    };
    const blockAfter = (text, sentence) => {
      const at = text.indexOf(sentence);
      if (at < 0) return null;
      return /```[a-z]*\n([\s\S]*?)```/u.exec(text.slice(at))?.[1] ?? null;
    };

    for (const { page, extra, printed } of shown) {
      assert.ok(printed.length >= 1, `expected a warning from --info ${extra.join(' ')}`);
      const text = await read(page);
      const quoted = extra.length === 0
        ? blockAfter(text, 'Anything the tool noticed is printed after the table')
        : blockHolding(text, `edf2csv sleep-study.edf --channels "${extra[1]}"`);
      assert.ok(quoted, `${page}: no block shows what --info ${extra.join(' ')} prints`);
      const flat = quoted.replace(/\s+/gu, ' ');
      for (const line of printed) {
        assert.ok(
          flat.includes(line.replace(/\s+/gu, ' ').trim()),
          `${page}: the block for --info ${extra.join(' ')} does not show: ${line}`,
        );
      }
    }

    // And the point that block is making: the rate warning follows the conversion, not the
    // file. One channel of a three-rate recording raises it; two rates of it raise it once.
    const rates = (line) => line.includes('different sampling rates');
    assert.ok(!shown[1].printed.some(rates), 'one channel is one file, and raises no rate warning');
    assert.equal(shown[2].printed.filter(rates).length, 1, 'two rates, one rate warning');
  });

  it('states the precision its recovery promise is about', async () => {
    /*
      "The digital codes can be recovered from the CSV" is the sixth promise, and it read "the
      written decimals are always fine enough to get the original integer back". Always is the
      word the sweep behind it declines to use: its own header says "That is a promise about
      the *derived* precision — the decimals edf2csv chooses per channel from its calibration",
      and the FAQ says the same beside the recipe, ending "leave `--decimals` alone".

      Two ways it stops holding, both of them documented elsewhere on the site: a coarser
      `--decimals` than the channel needs, which rounds distinct codes together — silently,
      since it is a trade the caller made — and the 100-place ceiling on the derived precision
      itself, which `VALUE_RESOLUTION` reports. This is the page that says in its own
      description what is *not* claimed.
    */
    const work = await mkdtemp(path.join(tmpdir(), 'edf2csv-recover-'));
    try {
      const recording = path.join(ROOT, 'test/fixtures/generated/tiny.edf');
      const derived = path.join(work, 'derived');
      const coarse = path.join(work, 'coarse');
      await run(process.execPath, [CLI, recording, '--out', derived, '--quiet']);
      await run(process.execPath, [CLI, recording, '--out', coarse, '--decimals', '0', '--quiet']);
      const cells = async (dir) =>
        (await readFile(path.join(dir, 'signals.csv'), 'utf8'))
          .trimEnd().split('\n').slice(1).map((row) => row.split(',')[1]);
      const fine = await cells(derived);
      const rounded = await cells(coarse);
      assert.equal(fine.length, rounded.length);
      assert.ok(
        new Set(rounded).size < new Set(fine).size,
        'a coarser --decimals has to collapse codes for this promise to need its qualifier',
      );

      const page = (await read('website/content/correctness.md')).replace(/\s+/gu, ' ');
      assert.match(page, /at the precision edf2csv derives/u, 'the promise is stated unqualified');
      assert.match(page, /`--decimals` replaces that precision/u, 'the first exception is missing');
      assert.match(page, /100 places/u, 'the ceiling on the derived precision is missing');
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  });

  it('states the one case its size estimate reads under the truth', async () => {
    /*
      "The row count is exact and the byte count never reads low" is the fifth of the
      correctness page's promises, and the sweep it names asserts exactly that over every
      fixture. A cell is bounded by the channel's declared physical range, which is what its
      two calibration points map its declared digital range onto — and nothing in EDF obliges
      a recording to keep its samples inside that digital range. One that does not maps
      outside the physical range too and is written at its full width.

      `plan.ts` has said so beside the arithmetic since the bound was introduced, and the
      sweep's header called it a theoretical hole. It is not theoretical: a channel bounded at
      +/-100 whose codes run to +/-32000 converts about 8% larger than the estimate, which is
      the one direction the promise says it never goes. Clamping the data to make the figure
      true is not a trade worth making, so the page states the exception.
    */
    const work = await mkdtemp(path.join(tmpdir(), 'edf2csv-outrange-'));
    try {
      const { writeEdf } = await import(path.join(ROOT, 'test/fixtures/edf-writer.mjs'));
      const recording = path.join(work, 'outside-its-range.edf');
      writeEdf({
        path: recording, numRecords: 5, recordDuration: 1,
        signals: [{ label: 'EEG', dimension: 'uV', physMin: -100, physMax: 100, digMin: -100,
          digMax: 100, samplesPerRecord: 20, gen: () => 0 }],
      });
      // The writer clamps to the declared range, which is what an honest one does; these bytes
      // are written past it on purpose.
      const bytes = await readFile(recording);
      for (let at = 256 * 2; at + 1 < bytes.length; at += 2) {
        bytes.writeInt16LE(at % 4 === 0 ? 32000 : -32000, at);
      }
      await writeFile(recording, bytes);

      const survey = await run(process.execPath, [CLI, recording, '--info', '--json']);
      const estimated = JSON.parse(survey.stdout).estimate.bytes;
      const out = path.join(work, 'converted');
      await run(process.execPath, [CLI, recording, '--out', out, '--quiet']);
      const written = (await stat(path.join(out, 'signals.csv'))).size;
      assert.ok(
        estimated < written,
        `this recording is meant to convert larger than its estimate: ${estimated} vs ${written}`,
      );

      const page = (await read('website/content/correctness.md')).replace(/\s+/gu, ' ');
      assert.match(
        page,
        /never reads low for any recording whose samples stay inside the digital range/u,
        'the promise is stated without its condition',
      );
      assert.match(
        page,
        /The one case that reads low is a file whose samples leave the digital range/u,
        'and the exception is not described',
      );
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  });

  it('says what the origin search costs when nothing inside it states a time', async () => {
    /*
      The sixteen-record bound is documented on six pages, and both pages that describe what
      it costs describe a missing warning: an unreadable timekeeping entry after the record
      that answered the question, which the conversion reports and `--info` does not. The
      source says the same, and adds the mitigation — "converting it raises
      ANNOTATION_DECODE_FAILED for every one of them".

      That holds when the records inside the bound are unreadable. It does not hold when they
      simply say nothing: no TAL is not a TAL that failed, so nothing is counted, nothing is
      raised, and the two halves of the tool disagree about the clock in silence. `--info`
      reports the recording as beginning at zero; the conversion reads on, finds an origin,
      and times every row from it — and `--start` and `--end` are read against that same
      clock, so the window `--info` placed is not the window converted.

      Pinned rather than fixed: the bound is what keeps `--info` a header read on a file of
      any size, which is its whole purpose and stated in as many words on five pages. What
      was wrong is the account of what it costs.
    */
    const work = await mkdtemp(path.join(tmpdir(), 'edf2csv-origin-'));
    try {
      const { writeEdf } = await import(path.join(ROOT, 'test/fixtures/edf-writer.mjs'));
      const recording = path.join(work, 'late-origin.edf');
      writeEdf({
        path: recording, reserved: 'EDF+C', numRecords: 20, recordDuration: 1,
        talsForRecord: (r) => (r === 16 ? '+21.5\u0014\u0014\u0000' : '\u0000'),
        signals: [
          { label: 'EEG', dimension: 'uV', physMin: -250, physMax: 250, digMin: -2048,
            digMax: 2047, samplesPerRecord: 2, gen: (r, sample) => r * 2 + sample },
          { label: 'EDF Annotations', dimension: '', physMin: -1, physMax: 1, digMin: -32768,
            digMax: 32767, samplesPerRecord: 30, annotations: true },
        ],
      });

      const survey = await run(process.execPath, [CLI, recording, '--info', '--json']);
      const described = JSON.parse(survey.stdout);
      assert.equal(described.first_sample_seconds, 0, 'the survey finds no origin');
      assert.equal(survey.stderr, '', 'and raises nothing about it');

      const out = path.join(work, 'converted');
      const converted = await run(process.execPath, [CLI, recording, '--out', out, '--quiet']);
      assert.equal(converted.stderr, '', 'and neither does the conversion');
      const rows = (await readFile(path.join(out, 'signals.csv'), 'utf8')).split('\n');
      assert.equal(rows[1]?.split(',')[0], '5.500', 'which times the file from the origin');

      // Both pages that describe the bound have to describe this, not only the warning.
      for (const page of ['warnings-and-errors.md', 'cli-reference.md']) {
        const text = (await read(`website/content/${page}`)).replace(/\s+/gu, ' ');
        assert.match(
          text,
          /none of the (?:first )?sixteen[^.]*(?:states|carries) a (?:timekeeping entry|start time)/u,
          `${page} does not say what happens when nothing inside the bound states a time`,
        );
      }
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  });

  it('lists exactly the warnings --info cannot raise', async () => {
    /*
      The page said `--info` "also raises ANNOTATION_DECODE_FAILED", unqualified, and listed
      what it cannot raise as NO_ANNOTATIONS, STALE_OUTPUT and the EDF+C contradiction. Both
      halves were wrong. It does not raise ANNOTATION_DECODE_FAILED for an unreadable event
      further into a *continuous* file, because it only reads sixteen records of one — so
      `two-annotation-channels.edf` warns when converted and says nothing under `--info`. And
      it does not raise the `NO_SAMPLES` that reports a signal file not written, which the
      list did not mention.

      cli-reference points readers at this section for the answer, so being wrong in both
      directions here is worse than being silent.

      Swept rather than asserted: every fixture is described and converted, and any code the
      conversion raises that `--info` does not has to be one the page names.
    */
    const names = (await readdir(path.join(ROOT, 'test/fixtures/generated'))).filter((n) =>
      /\.(edf|bdf)$/u.test(n),
    );
    assert.ok(names.length > 10, 'fixtures should be generated before this runs');

    const page = await read('website/content/warnings-and-errors.md');
    /*
      Both parts: the list of what needs a conversion to exist, and the paragraph above it
      about what --info does not read far enough to see. A code named in either is accounted
      for; the two are different reasons and the page keeps them apart on purpose.
    */
    const section = page.slice(
      page.indexOf('It raises them for what it read'),
      page.indexOf('`EMPTY_WINDOW` used to be on that list'),
    );
    assert.ok(section.length > 200, 'the page no longer explains what --info cannot raise');
    const documented = new Set([...section.matchAll(/`([A-Z_]+)`/gu)].map((m) => m[1]));
    // The EDF+C contradiction is described in prose rather than by code, and shows up as
    // DISCONTINUOUS; the section names it in the sentence about it.
    documented.add('DISCONTINUOUS');

    const work = await mkdtemp(path.join(tmpdir(), 'edf2csv-inforaise-'));
    try {
      const codes = async (args) => {
        try {
          const { stdout } = await run(process.execPath, [CLI, ...args], { maxBuffer: 1 << 26 });
          return new Set((JSON.parse(stdout).warnings ?? []).map((w) => w.code));
        } catch {
          return null;
        }
      };
      /*
        In both modes, which is what the other direction below has always done.

        This swept the bare conversion only, so the page was never held to `--annotations-only`
        — the mode whose entire output is the events, and the one `--info --strict` is
        recommended for screening a folder before. Five of this project's own fixtures raise
        `NO_ANNOTATIONS` when converted that way and nothing under `--info`, because a
        continuous file's annotation channel is read only as far as its sixteenth record.
      */
      let compared = 0;
      for (const name of names) {
        const recording = path.join(ROOT, 'test/fixtures/generated', name);
        for (const extra of [[], ['--annotations-only']]) {
          const described = await codes([recording, '--info', '--json', ...extra]);
          const out = path.join(work, `${name}${extra.join('')}`);
          const converted = await codes([recording, '--out', out, '--json', '--quiet', ...extra]);
          if (!described || !converted) continue;
          compared++;
          for (const code of converted) {
            if (described.has(code)) continue;
            assert.ok(
              documented.has(code),
              `${name} ${extra.join(' ')}: a conversion raises ${code} and --info does not, ` +
                'and the page does not say so',
            );
          }
        }
      }
      assert.ok(compared > 20, `expected most fixtures to be comparable, got ${compared}`);

      /*
        And the prose's own example, which went stale with 0.9.17 and 0.9.18: it named a corrupt
        TAL in a three-record file's second record, and `two-annotation-channels.edf`, as what
        `--info` misses, and it has raised both since. What it misses is past the sixteenth.
      */
      const { writeEdf, buildTal } = await import(path.join(ROOT, 'test/fixtures/edf-writer.mjs'));
      const late = path.join(work, 'late.edf');
      writeEdf({ path: late, reserved: 'EDF+C', numRecords: 20, recordDuration: 1,
        talsForRecord: (r) => `${buildTal(r, [])}${r === 16 ? 'garbage\x14x\x14\x00' : ''}`,
        signals: [{ label: 'EEG', dimension: 'uV', physMin: -1, physMax: 1, digMin: -10, digMax: 10,
          samplesPerRecord: 2, gen: () => 1 }, { label: 'EDF Annotations', dimension: '', physMin: -1,
          physMax: 1, digMin: -32768, digMax: 32767, samplesPerRecord: 30, annotations: true }] });
      assert.match(section, /seventeenth record of a twenty-record continuous file/u);
      assert.deepEqual([(await codes([late, '--info', '--json'])).has('ANNOTATION_DECODE_FAILED'),
        (await codes([late, '--out', path.join(work, 'late'), '--json'])).has('ANNOTATION_DECODE_FAILED')],
        [false, true], 'the page says --info misses an unreadable event in the seventeenth record');
      // In each spelling it had: "stopping at the first that says", "the search stops there", "stops
      // at the first record that states a start time", "as far as the first record stating one".
      const stale = /stopping at the first that says|the search stops (?:there|at the first)|stops at the first record that states|as far as the first record (?:that states|stating)/u;
      for (const file of [...(await readdir(path.join(ROOT, 'website/content'))).map((n) => `website/content/${n}`),
        'src/cli.ts', 'src/edf/reader.ts', 'src/convert/timing.ts']) {
        // Joined across line breaks and comment markers, since a docstring wraps mid-phrase.
        assert.doesNotMatch((await read(file)).replace(/\s*\n\s*(?:\*|\/\/)?\s*/gu, ' '), stale,
          `${file} says --info stops at the first record stating a time, which it has not since 0.9.17`);
      }

      /*
        And the other direction, which nothing checked.

        This swept for codes the page fails to exempt, and never for an exemption the page no
        longer needs. 0.7.84 made `--info` raise the `NO_SAMPLES` that reports a signal file
        not written — the whole point of that release — and the bullet saying it cannot stayed
        on the page for eight more, because a stale exemption only ever makes the sweep above
        more permissive.

        Only the bulleted list, and only its codes: the prose above it is about
        `ANNOTATION_DECODE_FAILED` and `DISCONTINUOUS`, which `--info` does raise, for records
        it read.
      */
      const bullets = page.slice(
        page.indexOf('What it cannot raise is the handful'),
        page.indexOf('`EMPTY_WINDOW` used to be on that list'),
      );
      const cannotRaise = new Set([...bullets.matchAll(/`([A-Z_]+)`/gu)].map((m) => m[1]));
      assert.ok(cannotRaise.size > 0, 'the page no longer lists what --info cannot raise');
      for (const name of names) {
        const recording = path.join(ROOT, 'test/fixtures/generated', name);
        for (const extra of [[], ['--annotations-only']]) {
          const described = await codes([recording, '--info', '--json', ...extra]);
          if (!described) continue;
          for (const code of described) {
            assert.ok(
              !cannotRaise.has(code),
              `${name} ${extra.join(' ')}: --info raises ${code}, which the page says it cannot`,
            );
          }
        }
      }
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  });

  it('states the screening gap --annotations-only has, and has the one it states', async () => {
    /*
      `--info --strict` is what cli-reference recommends for screening a folder before
      converting it, and under `--annotations-only` it passes files the conversion fails.
      Whether an annotation channel carries events rather than only the timekeeping entries
      that place each record is a question about the whole channel, and on a continuous file
      `--info` reads it only as far as its sixteenth record.

      The sweep above now crosses `--annotations-only`, so a code in this gap has to be named
      on the page. This holds the page's own example to the exit codes it claims.
    */
    const recording = path.join(ROOT, 'test/fixtures/generated/contiguous-fractional.edf');
    const work = await mkdtemp(path.join(tmpdir(), 'edf2csv-aogap-'));
    try {
      const screened = await run(process.execPath, [
        CLI, recording, '--info', '--json', '--annotations-only', '--strict',
      ]);
      assert.deepEqual(JSON.parse(screened.stdout).warnings ?? [], [], screened.stdout);

      const converted = await run(process.execPath, [
        CLI, recording, '--out', path.join(work, 'out'), '--json', '--quiet',
        '--annotations-only', '--strict',
      ]).then(() => assert.fail('the conversion did not fail on the warning'), (error) => error);
      assert.equal(converted.code, 1);
      const codes = JSON.parse(converted.stdout).warnings.map((w) => w.code);
      assert.deepEqual(codes, ['NO_ANNOTATIONS'], converted.stdout);

      const page = (await read('website/content/warnings-and-errors.md')).replace(/\s+/gu, ' ');
      assert.match(
        page,
        /The same bound hides `NO_ANNOTATIONS` under `--annotations-only`/u,
        'the page no longer says that --annotations-only screening cannot see this',
      );
      assert.match(page, /`--info --annotations-only --strict` exits 0 where converting the same file exits 1/u);
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  });

  it('agrees across pages about how much of a file --info reads', async () => {
    /*
      Three pages said `--info` "reads only the header for plain EDF and continuous EDF+".
      Since 0.5.46 it reads up to sixteen records' annotation slots of a continuous EDF+ to
      find where the recording begins — which is why it raises ANNOTATION_DECODE_FAILED on
      `lost-timekeeping.edf`, a continuous file, and prints a `Timed from` line for
      `fractional-start.edf`, another one. warnings-and-errors describes it correctly, and
      cli-reference points readers there for the answer, so three pages contradicted the
      fourth.

      The behaviour is asserted first, so this is measured rather than matched: if `--info`
      ever really did stop reading records, the pages would be right and this test should be
      the thing that fails.
    */
    const { stderr } = await run(process.execPath, [
      CLI, path.join(ROOT, 'test/fixtures/generated/lost-timekeeping.edf'), '--info',
    ]).catch((e) => e);
    assert.match(
      stderr,
      /timekeeping annotation that could not be read/u,
      '--info no longer reads records of a continuous EDF+, so the pages may be right',
    );

    /*
      Asserted of each page rather than of whatever a filter happens to match.

      This looked for sentences containing "continuous EDF+" on these two pages and held those
      to the sixteen-record statement. getting-started.md does not contain that phrase — it
      says "a continuous file" — so the loop covered one of the two pages it was written for,
      and covered it by one sentence that is about the speed of the scan. Both pages carry the
      statement itself, word for word, which is the thing to require: a page that stops making
      it is a page that no longer tells the reader what `--info` costs.
    */
    const READ = 'at most sixteen records of a continuous file to find where it begins';
    for (const page of ['getting-started.md', 'recipes.md']) {
      const text = (await read(`website/content/${page}`)).replace(/\s+/gu, ' ');
      assert.ok(text.includes(READ), `${page} no longer says how much of a file --info reads`);
      assert.ok(
        text.includes('the whole channel for a discontinuous one'),
        `${page} states the continuous read and not the discontinuous one`,
      );
    }

    /*
      And every page, in whatever words. The two filters above look for "continuous EDF+" on
      two named pages, so sampling-rates.md's flat "`--info` reads the header only, converts
      nothing" matched neither and stood until 0.9.45 — the third page stating the rule while
      two others state the exception, which is the shape 0.9.32 fixed in `notes`.
    */
    const CLAIMS = /[^.]*`--info`[^.]*\./gu;
    const HEADER_ONLY = /reads (?:the header only|only the header)|no further than the header/u;
    const pages = (await readdir(path.join(ROOT, 'website/content')))
      .filter((name) => name.endsWith('.md'));
    let sentences = 0;
    // And the landing page, which this never read: it said `--info` "reads only the header" over a
    // transcript of a continuous EDF+ recording, the one kind of file that is not true of.
    pages.push('../src/components/Landing.jsx');
    for (const page of pages) {
      const text = (await read(`website/content/${page}`))
        .replace(/<code[^>]*>(--info)<\/code>/gu, '`$1`').replace(/\{' '\}/gu, ' ').replace(/\s+/gu, ' ');
      for (const [claim] of text.matchAll(CLAIMS)) {
        sentences++;
        if (!HEADER_ONLY.test(claim)) continue;
        assert.match(
          claim,
          /annotation channel|sixteen/u,
          `${page} says --info reads only the header: ${claim.trim()}`,
        );
      }
    }
    /*
      This one is a negative: when the pages are right it matches nothing, so a count of its
      hits cannot be what proves it ran. What can is the matcher itself — the sentence it was
      written to catch, which is the one 0.9.45 took off sampling-rates.md. Reworded filters
      and a renamed flag both go quiet otherwise, which is the whole failure this check exists
      to prevent, arriving in the check.
    */
    assert.ok(sentences > 0, 'no page mentions --info, so nothing was read');
    const specimen = '`--info` reads the header only, converts nothing, and shows which file '
      + 'each channel is destined for.';
    const caught = [...specimen.matchAll(CLAIMS)].filter(([claim]) => HEADER_ONLY.test(claim));
    assert.equal(caught.length, 1, `this check would not catch "${specimen}"`);
  });

  it('scopes the cheap timing recipe to the recordings it is right for', async () => {
    /*
      api.md said to read `recordStarts` for any EDF+ file, then offered `readOrigin()` as
      "the cheap version" with `origin + index * recordDuration`, and closed "That is what the
      conversion itself does". The conversion does that for EDF+C only. On `discontinuous.edf`
      — records at 0, 1 and 10 seconds — the recipe puts the third at 2, nine seconds from
      where the file says it is and from where `convert()` writes it. An analysis built on it
      lines every record after a gap up against the wrong samples.

      Checked by running both, so the page's claim is measured rather than read.
    */
    const api = await import(path.join(ROOT, 'dist/index.js'));
    const recording = path.join(ROOT, 'test/fixtures/generated/discontinuous.edf');
    const file = await api.EdfFile.open(recording);
    let recipe;
    let declared;
    try {
      const origin = (await file.readOrigin()) ?? 0;
      const duration = file.header.recordDuration;
      recipe = Array.from({ length: file.recordCount }, (unused, i) => origin + i * duration);
      declared = [...(await file.readAnnotations()).recordStarts];
    } finally {
      await file.close();
    }
    assert.notDeepEqual(recipe, declared, 'this fixture no longer has a gap, so nothing is proved');

    const page = await read('website/content/api.md');
    const block = /```js\n\/\/ EDF\+C only[\s\S]*?```/u.exec(page);
    assert.ok(block, 'the recipe no longer says which recordings it is for');
    assert.match(page, /Check `header\.continuity` before reaching for it/u, 'and why');
    assert.doesNotMatch(
      page,
      /That is what the conversion itself does, which is why its `time_s`/u,
      'the page still claims the cheap recipe is what the conversion does',
    );
  });

  it('names channels the example recording actually has', async () => {
    /*
      `edf2csv sleep-study.edf --channels "EEG Fpz-Cz,ECG"` appears on four pages, and that
      recording has no ECG — the `--info` table on the same page as the first one lists its
      five channels and none of them is it. Every one of those commands exits 2 with "No
      channel named "ECG"". getting-started's is the worst placed: it is the page's one
      example of combining a window, a filter and a destination.

      api.md's JS examples have been run against a fixture since 0.4.x. The shell examples
      were not checked at all, and this is the part of them that can be checked without a
      shell: a channel named for this recording either exists in it or does not.
    */
    const work = await mkdtemp(path.join(tmpdir(), 'edf2csv-channels-'));
    let labels;
    try {
      const { writeSleepStudy } = await import(path.join(ROOT, 'test/fixtures/sleep-study.mjs'));
      const api = await import(path.join(ROOT, 'dist/index.js'));
      const file = await api.EdfFile.open(writeSleepStudy(path.join(work, 'sleep-study.edf')));
      labels = new Set(file.dataSignals.map((signal) => signal.label.toLowerCase()));
      await file.close();
    } finally {
      await rm(work, { recursive: true, force: true });
    }
    assert.ok(labels.size >= 4, `expected the recording's channels, got ${[...labels]}`);

    const pages = (await readdir(path.join(ROOT, 'website/content'))).filter((n) => n.endsWith('.md'));
    let checked = 0;
    for (const page of [...pages.map((n) => `website/content/${n}`), 'README.md']) {
      // Shell continuations first: getting-started's example wraps with a trailing `\`, and
      // its --channels sits on the second line — which is the one this failed to read at all
      // on the first attempt, so the check passed over the very command that prompted it.
      const text = (await read(page)).replace(/\\\n\s*/gu, ' ');
      for (const [line] of text.matchAll(/^edf2csv [^\n]*sleep-study\.edf[^\n]*$/gmu)) {
        const named = /--channels "([^"]+)"/u.exec(line) ?? /--channels ([^\s]+)/u.exec(line);
        if (!named) continue;
        for (const term of named[1].split(',').map((t) => t.trim())) {
          // `#N` addresses a position rather than a label, and is checked by its own tests.
          if (term.startsWith('#')) continue;
          checked++;
          assert.ok(
            labels.has(term.toLowerCase()),
            `${page}: "${term}" is not a channel of sleep-study.edf (${[...labels].join(', ')})`,
          );
        }
      }
    }
    assert.ok(checked >= 4, `expected several channel examples to check, found ${checked}`);
  });

  it('heads the channel table with the columns --info actually prints', async () => {
    /*
      `--info`'s channel table is the most-quoted block on this site: four pages print its
      heading row, and the test below compares the header *fields* above it — File, Format,
      Duration, Channels — and stops there. The row naming the columns was written out by hand
      in src/cli/report.ts and again on each of those pages, and nothing connected them.

      It matters more than a heading row usually would, because these names are referred to by
      name elsewhere: the CLI reference tells you to "match against the label from the `LABEL`
      column of `--info`, not the `COLUMN` name", advice that is only followable while those
      two words are the ones on screen.

      Compared as a sequence of names rather than as text: the column widths come from the
      recording, so the spacing differs between one page's example and another's.
    */
    const { stdout } = await run(process.execPath, [
      CLI, path.join(ROOT, 'test/fixtures/generated/ascending-rates.edf'), '--info',
    ]);
    const heading = stdout.split('\n').find((line) => line.startsWith('#  '));
    assert.ok(heading, '--info no longer prints a channel table');
    const printed = heading.trim().split(/\s+/u);
    assert.ok(printed.length >= 5, `that does not look like a heading row: ${heading}`);

    let checked = 0;
    for (const name of (await readdir(path.join(ROOT, 'website/content'))).filter((n) =>
      n.endsWith('.md'),
    )) {
      const text = await read(path.join('website/content', name));
      for (const line of text.split('\n')) {
        if (!line.startsWith('#  ') || !line.includes('COLUMN')) continue;
        checked++;
        assert.deepEqual(
          line.trim().split(/\s+/u),
          printed,
          `${name} heads the --info table with columns it does not print`,
        );
      }
    }
    assert.ok(checked >= 3, `expected the table on several pages, found ${checked}`);
  });

  it('prints the example recording the same way on every page that shows --info', async () => {
    /*
      The annotations page ran `edf2csv sleep-study.edf --info` and showed the answer as
      `Channels   1 signal + 1 annotation channel`. Three other pages run the same command on
      the same recording and get `5 signals`, which is what it has — the line was invented to
      illustrate the point the section is making, that the annotation channel is counted apart
      from the signals, and it illustrates it just as well with the real number.

      The test above checks that a channel named in a command exists. This checks the other
      direction: that a header line shown as output is the line that comes out. Only the
      fields a block chooses to show are compared, since most of these blocks are excerpts,
      and `File` is skipped — it is the path as typed, which differs from page to page.
    */
    const work = await mkdtemp(path.join(tmpdir(), 'edf2csv-info-'));
    const field = /^([A-Z][a-z]+) {2,}(.+)$/u;
    let real;
    try {
      const { writeSleepStudy } = await import(path.join(ROOT, 'test/fixtures/sleep-study.mjs'));
      const input = writeSleepStudy(path.join(work, 'sleep-study.edf'));
      const { stdout } = await run(process.execPath, [CLI, input, '--info']);
      real = new Map(
        stdout
          .split('\n')
          .map((line) => field.exec(line))
          .filter(Boolean)
          .map((match) => [match[1], match[2].trim()]),
      );
    } finally {
      await rm(work, { recursive: true, force: true });
    }
    assert.ok(real.get('Channels'), 'the --info header no longer has a Channels line');

    const names = (await readdir(path.join(ROOT, 'website/content'))).filter((n) =>
      n.endsWith('.md'),
    );
    let checked = 0;
    for (const page of [...names.map((n) => `website/content/${n}`), 'README.md']) {
      const text = await read(page);
      const blocks = text.matchAll(
        /^edf2csv sleep-study\.edf --info$\n```\n\s*```[a-z]*\n([\s\S]*?)```/gmu,
      );
      for (const [, block] of blocks) {
        for (const line of block.split('\n')) {
          const shown = field.exec(line);
          if (!shown || shown[1] === 'File' || !real.has(shown[1])) continue;
          checked++;
          assert.equal(
            shown[2].trim(),
            real.get(shown[1]),
            `${page}: the --info "${shown[1]}" line is not what that command prints`,
          );
        }
      }
    }
    assert.ok(checked >= 12, `expected several --info lines to check, found ${checked}`);
  });

  it('names files the example recording actually converts into', async () => {
    /*
      recipes ran `edf2csv sleep-study.edf --out ./sleep_csv`, printed an `ls` of four entries,
      and then read `sleep_csv/signals_256hz.csv` in fourteen snippets — pandas, R, data.table,
      MATLAB, DuckDB, the chunked reader, the merge_asof recipe. That recording has no 256 Hz
      channel and no ECG. It converts into six files, three of them rate tables at 100, 10 and
      1 Hz, and every one of those snippets was a `FileNotFoundError` on the first line.

      The `--info` table on the same page has listed the real channels and the real output file
      names all along, a hundred lines above the snippets that contradict it.

      Checked against a conversion rather than against the other pages. A one-second window is
      enough: which files a run writes is decided by the rates, not by how much was asked for.
    */
    const work = await mkdtemp(path.join(tmpdir(), 'edf2csv-outputs-'));
    let written;
    let places;
    try {
      const { writeSleepStudy } = await import(path.join(ROOT, 'test/fixtures/sleep-study.mjs'));
      const input = writeSleepStudy(path.join(work, 'sleep-study.edf'));
      const out = path.join(work, 'out');
      await run(process.execPath, [CLI, input, '--out', out, '--duration', '1', '--quiet']);
      written = new Set(await readdir(out));
      places = /\n\d+\.(\d+),/u.exec(await readFile(path.join(out, 'signals_100hz.csv'), 'utf8'))?.[1].length;
    } finally {
      await rm(work, { recursive: true, force: true });
    }
    assert.ok(written.size >= 4, `nothing to check against: ${[...written]}`);

    const names = (await readdir(path.join(ROOT, 'website/content'))).filter((n) =>
      n.endsWith('.md'),
    );
    let checked = 0;
    for (const page of [...names.map((n) => `website/content/${n}`), 'README.md']) {
      const text = await read(page);
      // Anything addressed inside this recording's output directory, whichever of the two
      // names the page gave it.
      for (const [, file] of text.matchAll(/(?:sleep_csv|sleep-study_csv)\/([\w.]+)/gu)) {
        checked++;
        assert.ok(
          written.has(file),
          `${page}: sleep-study.edf converts into ${[...written].sort().join(', ')}, not ${file}`,
        );
      }
      // And the listing of that directory, which has to be all of them and nothing else.
      const listing = /--out \.\/sleep_csv\nls \.\/sleep_csv\n```\n\s*```[a-z]*\n([\s\S]*?)```/u.exec(
        text,
      );
      if (!listing) continue;
      checked++;
      assert.deepEqual(
        listing[1].trim().split('\n').map((line) => line.trim()).sort(),
        [...written].sort(),
        `${page}: the ls does not list what the conversion writes`,
      );
    }
    assert.ok(checked >= 10, `expected the pages to name these files, found ${checked}`);
    // The DuckDB snippets' floor: ASOF JOIN shipped in 0.8.0, #6719 in its release notes, not 0.9.
    assert.match(await read('website/content/recipes.md'), /`ASOF JOIN` \(DuckDB 0\.8 or newer\)/u);
    // And the time column the chunked recipe tells float32 to stay off, which had 256 Hz's eight places.
    assert.match((await read('website/content/recipes.md')).replace(/\s+/gu, ' '), new RegExp(`can't hold that to the ${places} decimal places`, 'u'));
  });

  it('quotes the out-of-order and overlap warnings as they are actually printed', async () => {
    /*
      Both of these sentences count, and both agree with what they counted since 0.5.107. The
      documentation quoted them from before that: the reference showed "2 data records start
      earlier than the record before it" and warnings-and-errors "1 data record start earlier
      than the record before it" — one wrong pronoun, one wrong verb, and between them every
      number a reader might grep for.

      The reference also introduced them as "one exception the format allows", and there are
      two. Records stored out of order is the obvious one. The other is records that overlap:
      starts of 0 s and 0.25 s on one-second records are strictly increasing, so nothing fires
      for order, and the column still comes out 0.000, 0.500, 0.250, 0.750 because the first
      record's samples run past where the second begins.

      So the messages are generated here, both of them, singular and plural, and every quoted
      warning in the documentation that counts data records has to be one of them.
    */
    const work = await mkdtemp(path.join(tmpdir(), 'edf2csv-order-'));
    const spoken = new Set();
    // The advice each of the two carries, keyed by the message it belongs under.
    const hints = new Map();
    try {
      const { writeEdf, buildTal } = await import(path.join(ROOT, 'test/fixtures/edf-writer.mjs'));
      // Backwards by one and by two, then overlapping by one and by two. A record lasts a
      // second and holds two samples, so a start 0.25 s after the one before it overlaps it.
      for (const [name, starts] of [
        ['back-1', [0, 10, 5]],
        ['back-2', [0, 10, 5, 20, 15]],
        ['over-1', [0, 0.25, 10]],
        ['over-2', [0, 0.25, 0.5]],
      ]) {
        const input = path.join(work, `${name}.edf`);
        writeEdf({
          path: input,
          reserved: 'EDF+D',
          numRecords: starts.length,
          recordDuration: 1,
          talsForRecord: (r) => buildTal(starts[r]),
          signals: [
            {
              label: 'EEG', dimension: 'uV', physMin: -100, physMax: 100,
              digMin: -1000, digMax: 1000, samplesPerRecord: 2, gen: (r, s) => r * 2 + s,
            },
            {
              label: 'EDF Annotations', dimension: '', physMin: -1, physMax: 1,
              digMin: -32768, digMax: 32767, samplesPerRecord: 60, annotations: true,
            },
          ],
        });
        const { stderr } = await run(process.execPath, [
          CLI, input, '--out', path.join(work, `${name}-out`), '--layout', 'long',
        ]);
        for (const [, line] of stderr.matchAll(/^warning: (\d+ data records? starts? (?:earlier than|before) the record before[^\n]*)$/gmu)) {
          spoken.add(line);
        }
        /*
          And the advice under each, which this checked the message of and not the hint.

          The two warnings have different hints — the out-of-order one says the column "will
          not increase monotonically", the overlap one that "two records describe the same
          stretch of time" and where they overlap by more than a sample interval "the time
          column steps backwards" — and warnings-and-errors quoted the overlap message with
          the out-of-order hint under it until 0.9.53. A warning no run produces, on the page
          that exists to show what the tool says, under the one test written for these two.
        */
        for (const block of stderr.split(/\n(?=warning: )/u)) {
          const lines = block.split('\n');
          const message = /^warning: (\d+ data records? starts? (?:earlier than|before) the record before[^\n]*)$/u.exec(lines[0] ?? '');
          if (!message) continue;
          const hint = lines.slice(1).filter((l) => /^\s+\S/u.test(l)).join(' ')
            .replace(/\s+/gu, ' ').trim();
          if (hint !== '') hints.set(message[1], hint);
        }
      }
    } finally {
      await rm(work, { recursive: true, force: true });
    }
    assert.equal(spoken.size, 4, `two sentences, singular and plural: ${[...spoken].join(' / ')}`);

    const names = (await readdir(path.join(ROOT, 'website/content'))).filter((n) =>
      n.endsWith('.md'),
    );
    let checked = 0;
    let hinted = 0;
    for (const page of [...names.map((n) => `website/content/${n}`), 'README.md']) {
      const text = await read(page);
      for (const [, quoted] of text.matchAll(/^warning: (\d+ data records? starts? (?:earlier than|before) the record before[^\n]*)$/gmu)) {
        checked++;
        assert.ok(
          spoken.has(quoted),
          `${page}: "${quoted}" is not a sentence the tool prints (${[...spoken].join(' / ')})`,
        );
      }
      // And the hint under each quotation, where the page shows one.
      for (const block of text.split(/\n(?=warning: )/u)) {
        const lines = block.split('\n');
        const message = /^warning: (\d+ data records? starts? (?:earlier than|before) the record before[^\n]*)$/u.exec(lines[0] ?? '');
        if (!message) continue;
        const shown = [];
        for (const line of lines.slice(1)) {
          if (!/^\s+\S/u.test(line)) break;
          shown.push(line);
        }
        if (shown.length === 0) continue;
        const quotedHint = shown.join(' ').replace(/\s+/gu, ' ').trim();
        const real = hints.get(message[1]);
        assert.ok(real, `${page}: no hint was generated for "${message[1]}"`);
        assert.ok(
          real.startsWith(quotedHint),
          `${page}: the hint quoted under "${message[1].slice(0, 50)}..." is not its own\n` +
            `  page: ${quotedHint}\n  tool: ${real}`,
        );
        hinted++;
      }
    }
    assert.ok(checked >= 3, `expected the pages to quote these warnings, found ${checked}`);
    assert.ok(hinted >= 2, `expected the pages to quote the advice too, found ${hinted}`);
  });

  it('closes a batch with the count in the number the tool would use', async () => {
    /*
      The batch summary counts recordings, and the noun after the count agrees with it. Every
      quoted example on the pages had a plural count and so read correctly, except the one
      example written to show a *single* recording converted beside a path that could not be
      read, which was quoted as

          Converted 1 of 1 recordings; 1 path could not be read.

      a sentence no run produces. It is the one line on the page a reader would match against
      to recognise this case in a log, and the only place any page quotes the singular.

      Generated rather than listed, like the record-order warnings above: a batch of one and a
      batch of three, and every quoted summary has to open with one of the two phrasings. The
      unreadable-path clause is not reproduced — that needs a directory the process cannot
      open, which is not a fact about this tool and is not true when the suite runs as root —
      so the comparison is of the counted phrase, which is the part that has a plural in it.
    */
    const work = await mkdtemp(path.join(tmpdir(), 'edf2csv-batch-count-'));
    const spoken = new Set();
    try {
      const pool = ['tiny.edf', 'annotations.edf', 'mixed-rates.edf'];
      for (const count of [1, 3]) {
        const folder = path.join(work, `n${count}`);
        for (const name of pool.slice(0, count)) {
          await cp(path.join(ROOT, 'test/fixtures/generated', name), path.join(folder, name));
        }
        const { stderr } = await run(process.execPath, [
          CLI, folder, '--out', path.join(work, `n${count}-out`),
        ]);
        const line = /^Converted \d+ of \d+ recordings?/mu.exec(stderr);
        assert.ok(line, `a batch of ${count} printed no summary: ${stderr}`);
        spoken.add(line[0]);
      }
    } finally {
      await rm(work, { recursive: true, force: true });
    }
    assert.deepEqual(
      [...spoken].sort(),
      ['Converted 1 of 1 recording', 'Converted 3 of 3 recordings'],
      'the summary no longer says what this check compares the pages against',
    );

    const names = (await readdir(path.join(ROOT, 'website/content'))).filter((n) =>
      n.endsWith('.md'),
    );
    let checked = 0;
    for (const page of [...names.map((n) => `website/content/${n}`), 'README.md']) {
      for (const [quoted] of (await read(page)).matchAll(/^Converted \d+ of \d+ recordings?/gmu)) {
        checked++;
        const [, converted, found] = /^Converted (\d+) of (\d+)/u.exec(quoted);
        const plural = found === '1' ? 'recording' : 'recordings';
        assert.equal(
          quoted,
          `Converted ${converted} of ${found} ${plural}`,
          `${page} quotes a summary the tool does not print: "${quoted}"`,
        );
      }
    }
    assert.ok(checked >= 2, `expected the pages to quote batch summaries, found ${checked}`);
  });

  it('reaches the one case the estimate reads low on, which no fixture can', async () => {
    /*
      The correctness page states an exception to "the byte count never reads low": a file
      whose samples leave the digital range its own header declares. It explained the absence
      of that case from the fixtures as an observation — "No fixture does it" — offered as the
      reason the estimate sweep asserts the contract strictly rather than carrying an
      allowlist.

      No fixture *can* do it. `edf-writer.mjs` clamps every sample into the declared range as
      it writes, two lines that make the case unconstructible, so the strictness rests on the
      clamp rather than on the fixtures happening to behave. Relaxing it would start producing
      recordings the sweep refuses, and nothing said so.

      The exception itself had nothing reaching it either — every sweep and every test in the
      repository builds recordings through that writer. This builds one by hand and holds both
      halves: that the writer clamps, and that a recording it could not have written really
      does convert larger than the estimate.
    */
    const writer = await read('test/fixtures/edf-writer.mjs');
    assert.match(
      writer.replace(/\s+/gu, ' '),
      /if \(value > signal\.digMax\) value = signal\.digMax; if \(value < signal\.digMin\) value = signal\.digMin;/u,
      'the fixture writer no longer clamps, so a fixture can now leave the declared range',
    );

    const work = await mkdtemp(path.join(tmpdir(), 'edf2csv-outside-'));
    try {
      const { writeEdf } = await import(path.join(ROOT, 'test/fixtures/edf-writer.mjs'));
      const records = 20;
      const perRecord = 256;
      const input = path.join(work, 'outside.edf');
      writeEdf({
        path: input, numRecords: records, recordDuration: 1,
        signals: [{
          label: 'wide', dimension: 'uV', physMin: -100, physMax: 100,
          digMin: -100, digMax: 100, samplesPerRecord: perRecord, gen: () => 0,
        }],
      });

      // Past the writer, straight into the sample bytes: codes running to ±32000.
      const bytes = await readFile(input);
      for (let i = 0; i < records * perRecord; i++) {
        bytes.writeInt16LE((i % 2 === 0 ? 1 : -1) * (26000 + (i % 6001)), 512 + i * 2);
      }
      await writeFile(input, bytes);

      const { stdout } = await run(process.execPath, [CLI, input, '--info', '--json']);
      const { estimate } = JSON.parse(stdout);
      const out = path.join(work, 'out');
      await run(process.execPath, [CLI, input, '--out', out, '--quiet']);
      const written = (await stat(path.join(out, 'signals.csv'))).size;

      // The row count is exact even here; it is only the byte count the exception is about.
      assert.equal(estimate.rows, records * perRecord);
      assert.ok(
        written > estimate.bytes,
        `the estimate did not read low: ${estimate.bytes} estimated, ${written} written`,
      );
      const page = await read('website/content/correctness.md');
      assert.match(
        page.replace(/\s+/gu, ' '),
        /No fixture does it, and none can/u,
        'the correctness page calls this absence an observation rather than a property of the writer',
      );
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  });

  it('qualifies the whole-sample-index claim wherever a page makes it', async () => {
    /*
      `output-files.md` has this right, with the rule, a table carrying an "Exact?" column and
      a paragraph on the case that falls outside it. Two other pages stated the conclusion flat:

          Multiplying `time_s` by the rate gives back a whole sample index rather than
          something like 8191.99999.

      It comes back whole when `1 / rate` terminates in decimal, and not otherwise. Of the
      integer rates 1 to 40, eleven terminate and twenty-nine do not — 3 Hz and 7 Hz among
      them — and `many-rates.edf`, a fixture this repository ships, writes 29 files whose times
      multiply out to 0.99996 and the like. The three examples the sentence gave were 256, 128
      and 1, all of which terminate, which is how it survived.

      The classes are derived from `timeDecimals` here rather than listed, so the rates this
      calls rounded are the rates the formatter rounds.
    */
    const { timeDecimals } = await import(path.join(ROOT, 'dist/format/number.js'));
    const terminates = (rate) => {
      for (let d = 0; d <= 15; d++) if (Number.isInteger(10 ** d / rate)) return true;
      return false;
    };
    const rounded = [];
    for (let rate = 1; rate <= 40; rate++) {
      if (terminates(rate)) continue;
      rounded.push(rate);
      // And the formatter really does round it: sample 1 does not land on index 1.
      const decimals = timeDecimals(rate);
      const index = Number((1 / rate).toFixed(decimals)) * rate;
      assert.notEqual(index, 1, `${rate} Hz was written exactly after all`);
    }
    assert.ok(rounded.length >= 20, `only ${rounded.length} of 1..40 Hz are rounded`);

    /*
      Any page that states the conclusion has to state the condition near it. Checked over the
      paragraph the claim sits in rather than the whole page, so a qualification three sections
      away does not count as one.
    */
    const names = (await readdir(path.join(ROOT, 'website/content'))).filter((n) => n.endsWith('.md'));
    const claim = /(?:gives back|comes back as|comes back) a whole (?:sample index|number|row number)/gu;
    let stated = 0;
    for (const name of [...names.map((n) => `website/content/${n}`), 'README.md']) {
      const text = (await read(name)).replace(/\s+/gu, ' ');
      for (const match of text.matchAll(claim)) {
        stated++;
        // The qualification has to be near the claim, either side of it, not three sections
        // away — output-files states the rule before drawing the conclusion, the other two after.
        const nearby = text.slice(Math.max(0, match.index - 400), match.index + 400);
        assert.match(
          nearby,
          /terminat|rounded/u,
          `${name} says time_s times the rate is whole and does not say when that holds`,
        );
      }
    }
    assert.ok(stated >= 3, `expected the pages to make this claim, found ${stated}`);
  });

  it('imports nothing that could reach the network', async () => {
    /*
      Six places promise this, and nothing was reading any of them. The FAQ gives it a section
      of its own — "no upload, no download, no update check, no crash reporting, no telemetry,
      no usage counter" — and says why it matters: "clinical and research recordings frequently
      can't leave the machine or the network they're on". SECURITY.md opens its scope with it.
      getting-started, the README twice, and the site's `llms.txt` repeat it.

      It is also the cheapest claim in the project to check. The package has no dependencies,
      so the whole surface is what its own modules import, and every one of those is either a
      relative path or a Node builtin this list names. A `node:https` added tomorrow, or a
      first dependency, fails here rather than at the point someone converts a recording that
      was not allowed to leave the building.

      Read off the built `dist/`, which is what actually runs and what npm ships, rather than
      off `src/` — a claim about what the code does belongs to the code that gets executed.
    */
    const allowed = new Set([
      'node:child_process', 'node:crypto', 'node:fs', 'node:fs/promises', 'node:os',
      'node:path', 'node:process', 'node:stream', 'node:stream/promises', 'node:url',
      'node:util', 'node:zlib',
    ]);

    const files = [];
    const walk = async (dir) => {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) await walk(full);
        else if (entry.name.endsWith('.js')) files.push(full);
      }
    };
    await walk(path.join(ROOT, 'dist'));
    assert.ok(files.length >= 10, `found ${files.length} modules in dist`);

    const foreign = [];
    let specifiers = 0;
    for (const file of files) {
      const source = await readFile(file, 'utf8');
      /*
        Anchored to a statement, not to the word `from`. A bare /\bfrom ['"]…['"]/ reads
        prose: cli.js explains that an exit code "cannot separate 'converted, and raised
        warnings' from 'did not convert'", and that comment came back as an import of a
        module called `did not convert`.
      */
      const found = [
        ...source.matchAll(/^\s*(?:import|export)\b[^;'"]*\bfrom\s*['"]([^'"]+)['"]/gmu),
        ...source.matchAll(/^\s*import\s*['"]([^'"]+)['"]/gmu),
        ...source.matchAll(/\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/gu),
        ...source.matchAll(/\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/gu),
      ].map((m) => m[1]);
      for (const specifier of found) {
        specifiers++;
        if (specifier.startsWith('.')) continue;
        if (allowed.has(specifier)) continue;
        foreign.push(`${path.relative(ROOT, file)}: ${specifier}`);
      }
    }
    assert.ok(specifiers >= 30, `read ${specifiers} import specifiers out of dist`);
    assert.deepEqual(
      foreign,
      [],
      'the shipped code imports something outside the list this claim rests on',
    );

    // And the package really has no dependencies for one of them to hide behind.
    const manifest = JSON.parse(await read('package.json'));
    assert.deepEqual(Object.keys(manifest.dependencies ?? {}), []);
  });

  it('offers a seed only to the sweeps that take one', async () => {
    /*
      "Every one of them takes `<seed> <count>` if you want more: `npm run fuzz -- 42 2000`."
      Two of the nine do. Six ignore extra arguments, and the ninth reads its first argument
      as something else entirely: `estimate` takes a name filter, so following that sentence
      with `npm run estimate -- 42 2000` matches no fixture, checks nothing at all and exits 1
      saying so — the reader having asked for *more* coverage.

      The two that take a seed are the two that generate their own inputs, which is what the
      weekly workflow's own header says it runs: "the byte corrupter and the folder-tree
      builder". The rest convert the fixture set, so there is no seed to give them.

      Derived from the sources: a sweep reading `process.argv[2]` is one that takes an
      argument, and the page may only offer `<seed> <count>` to the ones that read `argv[3]`
      as a count.
    */
    const sweeps = (await readdir(path.join(ROOT, 'test/fuzz'))).filter((n) => n.endsWith('.mjs'));
    assert.ok(sweeps.length >= 8, `found ${sweeps.length} sweeps`);

    const seeded = [];
    for (const name of sweeps) {
      const source = await read(path.join('test/fuzz', name));
      const takesCount = /process\.argv\[3\]/u.test(source);
      if (takesCount) seeded.push(name.replace(/\.mjs$/u, ''));
    }
    assert.deepEqual(seeded.sort(), ['mutate', 'trees'], 'a different set of sweeps takes a count');

    const page = (await read('CONTRIBUTING.md')).replace(/\s+/gu, ' ');
    assert.match(
      page,
      /those same two are the only ones that take `<seed> <count>`/u,
      'CONTRIBUTING offers a seed to sweeps that do not take one',
    );
    // And it has to say what the odd one out really does with its argument.
    assert.match(page, /its single argument is a name filter/u,
      'CONTRIBUTING does not say what estimate takes');
  });

  it('sizes the documentation the way the two build scripts argue from', async () => {
    /*
      Two build scripts open by justifying themselves with the same figure, and it was wrong
      by a factor of two.

      `prerender.mjs`: "a client-rendered app behind hash routes has exactly one URL as far as
      a crawler is concerned, so 37,000 words of documentation would be invisible to search
      engines". `docs-index.mjs`: "the browser bundle has no reason to carry 37,000 words of
      Markdown."

      `website/content` holds about 78,000. The figure was true once and the documentation
      doubled under it — which is the ordinary fate of a number written into a comment beside
      the thing it measures, and the reason both arguments are stronger than they claim.

      Checked to a tenth rather than exactly, and written as "about", because what either
      sentence needs is an order of magnitude: a prerenderer is worth having at 78,000 words
      and at 86,000, and a guard that failed on every paragraph added would be deleted inside
      a month. A tenth still catches the drift that happened here several times over.
    */
    let words = 0;
    const pages = (await readdir(path.join(ROOT, 'website/content')))
      .filter((name) => name.endsWith('.md'));
    for (const name of pages) {
      words += (await read(path.join('website/content', name))).split(/\s+/u).filter(Boolean).length;
    }
    assert.ok(words > 10_000, `the documentation came to ${words} words, which cannot be right`);

    const sized = [];
    for (const where of ['website/scripts/prerender.mjs', 'website/scripts/docs-index.mjs']) {
      for (const [, stated] of (await read(where)).matchAll(/about ([\d,]+) words/gu)) {
        sized.push({ where, stated: Number(stated.replaceAll(',', '')) });
      }
    }
    assert.equal(sized.length, 2,
      `both build scripts argue from the size of the documentation; found ${sized.length}`);
    for (const { where, stated } of sized) {
      assert.ok(Math.abs(stated - words) <= words / 10,
        `${where} argues from ${stated.toLocaleString()} words and the documentation is ` +
          `${words.toLocaleString()}`);
    }
  });

  it('keeps the documentation out of the browser bundle, as the bundle says it does', async () => {
    /*
      `website/src/lib/content.js` is eleven lines and the whole of its comment is a claim
      about the build: "Only the documentation index reaches the browser bundle. The pages
      themselves are prerendered to static HTML at build time."

      What makes that true is four words in `docs-index.mjs`. `readDocs()` returns every page
      with its `body`, because the prerenderer needs the prose; `main()` then maps each entry
      down to `{slug, title, description, order}` before writing the file the bundle imports.
      Write `found` where it writes `docs` — one identifier — and all of the documentation goes
      into the JavaScript every visitor downloads.

      Nothing about that fails. The site builds, every page renders, every link resolves, the
      prerenderer still writes its static HTML, and the only symptom is a bundle grown by the
      size of the documentation. It is the same shape as the 50 kB of ghost dots the landing
      page used to ship in its markup: invisible to everyone who was not measuring.

      Checked by regenerating the index and looking for the pages' own prose in it, rather than
      by naming the keys `main()` is supposed to drop — a renamed field would pass that and
      this does not care what the field is called.

      The other half is the import graph: one module may reach for the index, and nothing under
      `website/src` may reach for the content directory or a Markdown file at all.
    */
    /*
      Before running it: nothing this script reaches may be a package the root install does
      not have.

      This test ran `docs-index.mjs`, which imported `splitFrontmatter` from `markdown.js`,
      which imports `marked` — a dependency of the *website*. CI's `core` job runs `npm ci` at
      the root only, so the script resolved here and failed there with
      `Cannot find package 'marked'`. That is the same failure that stopped 0.5.1 through
      0.5.12 publishing and the reason `slug.js` is its own module; `frontmatter.js` is now the
      second such module, and `markdown.js` re-exports it so nothing else changed.

      Walked rather than assumed, because the import that broke it was two files away and
      added for twelve lines of regex. `prerender.mjs` is deliberately not held to this — it
      drives Vite and renders React, so it belongs to the website job and could never run
      here. The rule is for the scripts this suite executes, and this is the one.
    */
    const manifest = JSON.parse(await read('package.json'));
    const rootHas = new Set([
      ...Object.keys(manifest.dependencies ?? {}),
      ...Object.keys(manifest.devDependencies ?? {}),
    ]);
    const reached = new Set();
    const outside = [];
    const follow = async (file) => {
      if (reached.has(file)) return;
      reached.add(file);
      for (const [, from] of (await read(file))
        .matchAll(/^\s*(?:import|export)[^\n]*?from\s*['"]([^'"\n]+)['"]/gmu)) {
        if (from.startsWith('node:')) continue;
        if (from.startsWith('.')) {
          await follow(path.join(path.dirname(file), from));
        } else if (!rootHas.has(from.split('/')[0])) {
          outside.push(`${file} reaches "${from}", which the root install does not have`);
        }
      }
    };
    await follow('website/scripts/docs-index.mjs');
    assert.ok(reached.size >= 2,
      `followed ${reached.size} files out of the index generator, which cannot be right`);
    assert.deepEqual(outside, [], outside.join('\n'));

    await run(process.execPath, [path.join(ROOT, 'website/scripts/docs-index.mjs')]);
    const index = await read('website/src/generated/docs-index.json');
    const entries = JSON.parse(index);
    assert.ok(entries.length >= 10, `the index carries ${entries.length} pages`);

    let probed = 0;
    for (const name of (await readdir(path.join(ROOT, 'website/content')))
      .filter((page) => page.endsWith('.md'))) {
      const text = await read(path.join('website/content', name));
      const body = text.slice(text.indexOf('\n---\n') + 5);
      // A long line of this page's prose, which the index has no business containing.
      const line = body.split('\n').find((one) => one.length >= 90 && !one.startsWith('|'));
      assert.ok(line, `${name} has no long line of prose to look for`);
      const sentence = line.slice(20, 80);
      assert.ok(!index.includes(sentence),
        `the browser bundle's index carries prose from ${name}: "${sentence}"`);
      probed++;
    }
    assert.ok(probed >= 10, `only ${probed} pages were looked for in the index`);

    const reaching = [];
    for (const dir of ['website/src', 'website/src/lib', 'website/src/components']) {
      for (const name of await readdir(path.join(ROOT, dir))) {
        if (!/\.(?:jsx?|mjs)$/u.test(name)) continue;
        const text = await read(path.join(dir, name));
        // Import specifiers only. A link to `blob/main/docs/CHANGELOG.md` in the footer is a
        // URL, not a module, and matching bare strings reported App.jsx for having one.
        const specifiers = [...text.matchAll(/^\s*import[^\n]*?['"]([^'"\n]+)['"]/gmu)]
          .map(([, from]) => from);
        if (specifiers.some((from) => /docs-index\.json$|\/content\/|\.md$/u.test(from))) {
          reaching.push(`${dir}/${name}`);
        }
      }
    }
    assert.deepEqual(reaching, ['website/src/lib/content.js'],
      `only content.js may reach the documentation from the bundle; these do: ${reaching.join(', ')}`);
  });

  it('lists every failure the site build refuses to ship', async () => {
    /*
      `website/README.md` heads a section "What the build refuses to ship" and explains that
      "each of these exists because the failure it catches is invisible in a browser".
      CONTRIBUTING repeats the list and points at it. Both named four; the build has five.

      The missing one is the one that fits the section's own criterion best. SVG reaches a
      gradient, mask, clip path, filter or marker through `url(#id)` rather than through an
      href, so the anchor check does not see them, and the prerenderer's comment says why it
      was added: "nothing throws, nothing 404s, the property simply resolves to none. The
      hero's edge fade is a `url(#...)` — mistype it and the traces stop looking like they
      continue past the border, which is a thing you have to already know to notice." The
      landing page uses exactly one, `url(#fade)`.

      Derived from the prerenderer, so a sixth refusal added tomorrow fails this until both
      pages account for it.
    */
    /*
      Enumerated from the scripts, which the paragraph above claimed and the code did not do.

      `named` was a list of phrases looked for *in* the script, so a refusal whose wording was
      not already on the list was not reported absent — it was invisible. Four went in between
      0.9.72 and 0.9.73 and this went on passing over the five it knew, which is the drift it
      exists to catch, one level up. The scripts' own refusals are collected instead, and each
      has to be accounted for below or the test names it.
    */
    const script = await read('website/scripts/prerender.mjs');
    const raises = [
      ...(script + (await read('website/scripts/docs-index.mjs'))).matchAll(
        /(?:throw new Error|process\.stderr\.write)\(\s*[`'"]([^`'"\n]*)/gu,
      ),
    ].map(([, message]) => message);
    // The same floor the build's own checks took at 0.9.73: a matcher that stopped matching
    // reports an absence, and an absence here would be every page accounted for.
    assert.ok(raises.length >= 10, `found ${raises.length} refusals in the two scripts`);

    /* Keyed by the refusal's first line, and worth what each is called on the pages. */
    const named = {
      'these pages rendered with almost no text': ['almost no text'],
      'the landing page server-rendered to': ['almost no text'],
      'the server-rendered homepage is missing': ['landing page missing its'],
      'these links point at files the build did not write': ['did not write'],
      // One refusal over three problem kinds, so all three have to be on the pages.
      'broken anchors': ['id used twice', 'href="#..." matching no element',
        'url(#...) matching no element'],
      'no pages to render': ['documentation at all'],
      'no pages found': ['documentation at all'],
      'rendered nothing for': ['rendered to an empty string'],
      'anchor references were looked at': ['looked at too little to have checked anything'],
      'links were checked': ['looked at too little to have checked anything'],
      'README.md no longer says how large': ['size README.md argues from that the build does not write'],
      'README.md describes': ['size README.md argues from that the build does not write'],
      'not one <lastmod> came back': ['sitemap in which every page is undated'],
      // Not a page it would ship: vite has not run, so nothing was emitted to be wrong about.
      'could not find the built stylesheet': [],
    };
    const names = Object.keys(named);
    const unaccounted = raises.filter((message) => !names.some((key) => message.includes(key)));
    assert.deepEqual(unaccounted, [],
      `the build refuses these and nothing here names them:\n  ${unaccounted.join('\n  ')}`);
    const gone = names.filter((key) => !raises.some((message) => message.includes(key)));
    assert.deepEqual(gone, [], `named here and no longer refused: ${gone.join(', ')}`);

    for (const page of ['website/README.md', 'CONTRIBUTING.md']) {
      // Backticks come out, since the pages mark up the phrases and the build does not.
      const text = (await read(page)).replace(/`/gu, '').replace(/\s+/gu, ' ');
      for (const [phrase, wanted] of Object.entries(named)) {
        for (const want of wanted) {
          // CONTRIBUTING keeps the short form and points at the README for the rest.
          if (page === 'CONTRIBUTING.md' && want === 'landing page missing its') continue;
          assert.ok(
            text.includes(want),
            `the build refuses "${phrase}" and ${page} does not mention it (${want})`,
          );
        }
      }
    }
  });

  it('does not call the annotation counts nested when two of them are disjoint', async () => {
    /*
      Three places on the API page described `malformedTimekeeping` as "of those" —
      a subset of `malformed`. It is not one, and three of this repository's own fixtures
      prove it: `annotations-bad-timekeeping.edf`, `lost-timekeeping.edf` and
      `lost-timekeeping-d.edf` each report `malformed: 0` beside `malformedTimekeeping: 1`.

      The two count different losses. `malformed` counts unreadable TALs that cost events;
      `malformedTimekeeping` counts unreadable TALs in first position, which cost a record's
      start time. A bare timekeeping TAL that fails costs no event, so it lands only in the
      second — and `malformed - malformedTimekeeping` comes out at -1 rather than at a count
      of anything.

      What genuinely overlaps is the third: a first-position TAL that carried events after
      the start time loses both, and is counted in both. So the number of TALs that failed is
      `malformed + malformedTimekeeping - malformedTimekeepingWithText`, which is what the
      page says now and what this holds the fixtures to.
    */
    const { EdfFile } = await import(path.join(ROOT, 'dist/index.js'));
    const names = (await readdir(path.join(ROOT, 'test/fixtures/generated')))
      .filter((n) => n.endsWith('.edf') || n.endsWith('.bdf'));

    let disjoint = 0;
    for (const name of names) {
      const file = await EdfFile.open(path.join(ROOT, 'test/fixtures/generated', name));
      try {
        const r = await file.readAnnotations();
        // The one nesting that does hold, in both directions of the pair it belongs to.
        assert.ok(
          r.malformedTimekeepingWithText <= r.malformedTimekeeping,
          `${name}: withText ${r.malformedTimekeepingWithText} exceeds malformedTimekeeping`,
        );
        assert.ok(
          r.malformedTimekeepingWithText <= r.malformed,
          `${name}: withText ${r.malformedTimekeepingWithText} exceeds malformed`,
        );
        if (r.malformedTimekeeping > r.malformed) disjoint++;
      } finally {
        await file.close();
      }
    }
    assert.ok(
      disjoint >= 3,
      `expected fixtures where malformedTimekeeping exceeds malformed, found ${disjoint}`,
    );

    // And no page may go back to calling that pair nested.
    const page = await read('website/content/api.md');
    for (const [, comment] of page.matchAll(/malformedTimekeeping: number;([^\n]*)/gu)) {
      assert.ok(
        !/of those/u.test(comment),
        `the page calls malformedTimekeeping a subset of malformed: "${comment.trim()}"`,
      );
    }
  });

  it('shows what decodeRecordAnnotations really hands back', async () => {
    /*
      The page said it "returns `{ recordStart, annotations, malformed }`". It returns seven
      fields. The four missing ones are the counts the annotation warnings are raised from —
      unreadable TALs in first position, ones that also carried events, durations that are not
      numbers, and durations below zero — so a caller decoding the channel themselves, which is
      the only reason that sentence exists, had no way to know the tool's own tallies come back
      in the same object.

      `DecodedRecordAnnotations` is also offered for import at the foot of the page, and this
      was the closest the page came to showing its shape.
    */
    const { EdfFile, decodeRecordAnnotations } = await import(path.join(ROOT, 'dist/index.js'));
    const file = await EdfFile.open(path.join(ROOT, 'test/fixtures/generated/annotations.edf'));
    let fields;
    try {
      const signal = file.annotationSignals[0];
      assert.ok(signal, 'the fixture has no annotation channel');
      for await (const batch of file.readRecords()) {
        fields = Object.keys(decodeRecordAnnotations(file.annotationBytes(batch, 0, signal), 0));
        break;
      }
    } finally {
      await file.close();
    }
    assert.ok(fields && fields.length >= 7, `decoded ${fields?.length} fields`);

    const page = await read('website/content/api.md');
    const block = /^interface DecodedRecordAnnotations \{\n([\s\S]*?)^\}/mu.exec(page);
    assert.ok(block, 'the page shows no shape for DecodedRecordAnnotations');
    const shown = [...block[1].matchAll(/^ {2}([A-Za-z]+)\s*:/gmu)].map((m) => m[1]);
    assert.deepEqual(
      fields.filter((name) => !shown.includes(name)),
      [],
      'the decoded object carries fields the page does not show',
    );
    assert.deepEqual(
      shown.filter((name) => !fields.includes(name)),
      [],
      'the page shows fields the decoded object does not carry',
    );
  });

  it('lists the whole of EdfFile in the block that lists EdfFile', async () => {
    /*
      The `class EdfFile` block is what a reader consults to know what the class offers, and it
      was missing three members — while the same page used them below it. Its own worked
      example calls `file.sha256()`, and the paragraph under that names `changedSinceOpen()`
      and `modifiedAtOpenMs`, which is the value `metadata.json` records as `source.modified`
      and the one `INPUT_CHANGED` is decided against. A reader working from the signatures had
      no way to know any of the three existed; a reader working from the prose could not tell
      what they returned.

      Read off an instance rather than kept as a list here: every own property and every
      prototype member has to appear in the block, so the next one added fails this until it
      does.
    */
    const { EdfFile } = await import(path.join(ROOT, 'dist/index.js'));
    const file = await EdfFile.open(path.join(ROOT, 'test/fixtures/generated/annotations.edf'));
    let surface;
    try {
      surface = [
        ...Object.keys(file),
        ...Object.getOwnPropertyNames(Object.getPrototypeOf(file)).filter((n) => n !== 'constructor'),
      ];
    } finally {
      await file.close();
    }
    assert.ok(surface.length >= 20, `read ${surface.length} members off EdfFile`);

    const page = await read('website/content/api.md');
    const block = /^class EdfFile \{\n([\s\S]*?)^\}/mu.exec(page);
    assert.ok(block, 'the class EdfFile block is gone from the API page');
    const missing = surface.filter((name) => !new RegExp(`\\b${name}\\b`, 'u').test(block[1]));
    assert.deepEqual(missing, [], `EdfFile has these and the block does not list them: ${missing.join(', ')}`);

    /*
      And nothing invented. `readAnnotations` declares its return type inline, so the members
      of that object are indented past the class's own and are read off separately — they are
      checked against a real call rather than assumed.
    */
    const own = block[1].replace(/readAnnotations\(\): Promise<\{[\s\S]*?\n {2}\}>;/u, '');
    const declared = [...own.matchAll(/^ {2}(?:readonly |get )?([A-Za-z_][A-Za-z0-9_]*)\s*[(:]/gmu)]
      .map((m) => m[1])
      .filter((name) => name !== 'open');
    assert.ok(declared.length >= 15, `read ${declared.length} names out of the block`);
    assert.deepEqual(
      declared.filter((name) => !surface.includes(name)),
      [],
      'the block declares members EdfFile does not have',
    );

    /*
      And the two methods whose return shape is written inline are held to what they return.

      `scanOrigin` was declared as `{ origin, malformedTimekeeping }` and returns four fields:
      the source's own comment calls it "the origin, and what the search saw on the way to
      it", and the two the page dropped are what separate a TAL that failed entirely from one
      that lost events with it — the distinction the warnings themselves make. `--info` on a
      continuous recording takes this route, so it is the API answer to what that mode saw.
    */
    const second = await EdfFile.open(path.join(ROOT, 'test/fixtures/generated/annotations.edf'));
    try {
      for (const [method, returned] of [
        ['scanOrigin', Object.keys(await second.scanOrigin())],
        ['readAnnotations', Object.keys(await second.readAnnotations())],
      ]) {
        const shape = new RegExp(`^ {2}${method}\\(\\): Promise<\\{\\n([\\s\\S]*?)^ {2}\\}>;`, 'mu').exec(block[1]);
        assert.ok(shape, `${method}'s return shape is no longer written out in the block`);
        const shown = [...shape[1].matchAll(/^ {4}([A-Za-z]+)\s*:/gmu)].map((m) => m[1]);
        assert.deepEqual(
          returned.filter((name) => !shown.includes(name)),
          [],
          `${method} returns fields the block does not declare`,
        );
        assert.deepEqual(
          shown.filter((name) => !returned.includes(name)),
          [],
          `the block declares fields ${method} does not return`,
        );
      }
    } finally {
      await second.close();
    }
  });

  it('names every shape of signals file the rate slug can produce', async () => {
    /*
      sampling-rates prints a table of rate to file name and then the rule behind it: "a
      fractional rate has its decimal point replaced by an underscore, so the name is a safe
      filename on every platform". Two shapes a real recording produces are not that rule.

      A rate the formatter writes in exponent notation carries the exponent into the name, so
      `rate-slug-collision.edf` — a fixture this repository ships — is converted into
      `signals_1_000e-7hz.csv`, and four samples in a record of 1e-300 s give
      `signals_4e+300hz.csv`. There is no decimal point in either rate to replace, and the
      names hold a `-` and a `+` that the rule does not mention. A reader building a glob from
      the table would have matched neither.

      Checked against the plan rather than against a list here: every rate below is converted
      and the name it produces has to appear on the page.
    */
    const work = await mkdtemp(path.join(tmpdir(), 'edf2csv-slug-shapes-'));
    const written = new Set();
    try {
      const { writeEdf } = await import(path.join(ROOT, 'test/fixtures/edf-writer.mjs'));
      // Four samples over each duration: 256 Hz, 12.5 Hz, 1e-7 Hz and 4e+300 Hz.
      for (const [name, recordDuration] of [
        ['plain', '0.015625'], ['fractional', '0.32'], ['tiny', '40000000'], ['huge', '1e-300'],
      ]) {
        const input = path.join(work, `${name}.edf`);
        // Two rates, since a recording with one is converted into a plain `signals.csv`
        // and the suffix under test never appears.
        writeEdf({
          path: input, numRecords: 2, recordDuration,
          signals: [4, 2].map((samplesPerRecord, i) => ({
            label: `ch${i}`, dimension: 'uV', physMin: -100, physMax: 100,
            digMin: -100, digMax: 100, samplesPerRecord,
            gen: (r, s) => r * samplesPerRecord + s,
          })),
        });
        const out = path.join(work, `${name}-out`);
        await run(process.execPath, [CLI, input, '--out', out, '--quiet']);
        for (const file of await readdir(out)) {
          if (file.startsWith('signals')) written.add(file);
        }
      }
    } finally {
      await rm(work, { recursive: true, force: true });
    }
    assert.ok(written.size >= 3, `expected several shapes of name, got ${[...written].join(', ')}`);

    /*
      Compared by shape, not by name. The page gives examples rather than an index of every
      rate, so what it owes a reader is one name of each form the slug can take — the four
      being a plain integer, a decimal with the point swapped for an underscore, and the two
      exponent forms, which are the pair the rule as written does not describe.
    */
    const shapeOf = (file) => {
      const rate = /^signals_(.*)hz\./u.exec(file)?.[1] ?? '';
      if (rate.includes('e-')) return 'negative exponent';
      if (rate.includes('e+')) return 'positive exponent';
      return rate.includes('_') ? 'underscored decimal' : 'plain integer';
    };
    const page = await read('website/content/sampling-rates.md');
    const shown = new Set(
      [...page.matchAll(/`(signals_[^`]*\.csv)`/gu)].map((m) => shapeOf(m[1])),
    );
    for (const file of written) {
      assert.ok(
        shown.has(shapeOf(file)),
        `a conversion writes ${file}, and the file-name table shows no name of that shape ` +
          `(${shapeOf(file)}); it shows ${[...shown].join(', ')}`,
      );
    }
    const produced = new Set([...written].map(shapeOf));
    for (const shape of ['negative exponent', 'positive exponent']) {
      assert.ok(produced.has(shape), `this check produced no ${shape}: ${[...written].join(', ')}`);
    }
  });

  it('leaves stderr to one sentence under --json, and names which one', async () => {
    /*
      "warnings travel inside the document and stderr stays empty" is what the page said, and
      it is what happens — until `--strict`, which writes its verdict there:

          --strict: 1 warning raised, so this run is reported as a failure. The output was
          still written.

      Not a warning, so the neighbouring claim on warnings-and-errors ("warnings aren't also
      printed as text in this mode") survives it; but "empty" is an absolute, and this is a
      mode whose whole contract is that stdout is the complete report and stderr is the error
      channel. A wrapper written to that promise reads 97 bytes and calls a run failed that
      exited 1 for the reason it asked for.

      The sentence stays — a run that exits 1 having written every file it meant to needs to
      say why, and `--strict` announcing itself is the flag doing its job. What is checked
      here is that it is the only thing there, `--quiet` included, so "one exception" does not
      quietly become two.
    */
    const work = await mkdtemp(path.join(tmpdir(), 'edf2csv-json-stderr-'));
    try {
      const noisy = path.join(ROOT, 'test/fixtures/generated/mixed-rates.edf');
      for (const extra of [[], ['--quiet']]) {
        const { stderr } = await run(process.execPath, [
          CLI, noisy, '--out', path.join(work, `clean${extra.length}`), '--json', ...extra,
        ]);
        assert.equal(stderr, '', `--json ${extra.join(' ')} put "${stderr.trim()}" on stderr`);
      }
      for (const extra of [[], ['--quiet'], ['--info']]) {
        const failed = await run(process.execPath, [
          CLI, noisy, '--out', path.join(work, `strict${extra.join('')}`), '--json', '--strict', ...extra,
        ]).then(() => assert.fail('--strict did not report the warning as a failure'), (error) => error);
        assert.equal(failed.code, 1);
        JSON.parse(failed.stdout);
        // Trimmed at the end only: trimming the start hid the blank line every such run opened with.
        const lines = failed.stderr.trimEnd().split('\n');
        assert.match(lines[0], /^--strict: \d+ warnings? raised, so this run is reported as a failure\./u);
        assert.ok(lines.length <= 2, `--strict wrote ${lines.length} lines to stderr: ${failed.stderr}`);
        assert.ok(!failed.stderr.includes('warning:'), 'a warning was printed as text under --json');
      }
    } finally {
      await rm(work, { recursive: true, force: true });
    }

    const page = await read('website/content/cli-reference.md');
    const claim = /warnings travel inside the document and stderr stays empty([^.]*)/u.exec(page);
    assert.ok(claim, 'the sentence about stderr under --json is gone');
    assert.match(
      claim[1],
      /--strict/u,
      'the page calls stderr empty under --json, and --strict writes to it',
    );
  });

  it('accounts for every measurement the narrowing sweep reports', async () => {
    /*
      The correctness page is the project's statement of what is checked, and item 8 is its
      account of `npm run narrowing`. The sweep counts five things and prints all five; the
      page named three. The two it left out are not more of the same — they are the other
      half of the question.

      Everything the page did describe asks whether a window is a *slice* of the full
      conversion. A bound that dropped the sample sitting exactly on it, or wrote it into both
      halves, is a slice either way: each half is still consecutive rows in order, and neither
      is asked about the other. `--end t` and `--start t` together is the arrangement that
      catches it, and it runs 174 times on rows and 41 more on events. A reader asking the most
      likely off-by-one in the tool — what happens to the sample on a window bound — would have
      read item 8 and concluded nothing looked.

      Checked by deriving the counter names from the sweep rather than listing them here, so a
      sixth measurement added tomorrow fails this until the page accounts for it too.
    */
    const sweep = await read('test/fuzz/narrowing.mjs');
    const counters = [...sweep.matchAll(/^let (\w+) = 0;$/gmu)].map((m) => m[1]);
    assert.ok(counters.length >= 5, `found ${counters.length} counters in the sweep`);

    const summary = /console\.log\(\n?([\s\S]*?)\n {2}\);/u.exec(
      sweep.slice(sweep.lastIndexOf('} else {')),
    );
    assert.ok(summary, 'the sweep no longer prints a summary this can read');
    const reported = counters.filter((name) => summary[1].includes(`${name}.toLocaleString`));
    assert.ok(reported.length >= 5, `the sweep prints ${reported.length} of its counters`);

    /* What each counted thing is called on the page. Every reported counter needs an entry. */
    const named = {
      columns: 'single-channel selections',
      windows: 'windows',
      longs: 'single-channel selections',
      partitions: 'pairs of windows meeting at a bound',
      annotationCuts: 'compared as annotations',
    };
    const unaccounted = reported.filter((name) => named[name] === undefined);
    assert.deepEqual(unaccounted, [], `the sweep reports ${unaccounted.join(', ')} and this check does not`);

    const page = await read('website/content/correctness.md');
    const item = /^8\. \*\*Asking for part of a recording([\s\S]*?)\n\n/mu.exec(page);
    assert.ok(item, 'the narrowing item is gone from the correctness page');
    for (const name of reported) {
      assert.ok(
        item[1].includes(named[name]),
        `the sweep counts "${name}" and item 8 does not mention it (${named[name]})`,
      );
    }

    /*
      And what each of them came to, which is the half this test never asked.

      Item 8 quotes all five: "106 single-channel selections and 253 windows over 50
      recordings", "54 more single-channel selections" in the long layout, "174 pairs" of
      windows meeting at a bound, "41 more pairs" compared as annotations. They were printed
      by the sweep and copied onto the page by hand, and nothing has ever put the two side by
      side — `npm test` cannot run this sweep, which takes a minute and a half, and the sweep
      had no idea what the page said.

      So the expectation now lives in the sweep, the way `estimate.mjs` keeps `WORST_SEEN`:
      it refuses a run that measures something else, and this holds the page to it. Between
      them the figure is checked at both ends — against the corpus wherever the sweep runs,
      and against the page on every `npm test`.

      Read out of the source rather than imported. This module is a script with its body at
      the top level, so importing it to read a constant runs the whole sweep; `MIN_FLUSH_
      THRESHOLD` is read the same way for the same kind of reason.
    */
    const block = /export const EXPECTED = \{([\s\S]*?)\n\};/u.exec(sweep);
    assert.ok(block, 'narrowing.mjs no longer says what it expects to measure');
    const expected = Object.fromEntries(
      [...block[1].matchAll(/^\s*(\w+):\s*([\d_]+),/gmu)]
        .map(([, name, value]) => [name, Number(value.replaceAll('_', ''))]),
    );
    assert.deepEqual(Object.keys(expected).sort(), [...reported].sort(),
      'the sweep expects a different set of measurements than it reports');

    /* Each figure against the phrasing the page gives it. */
    const quoted = {
      columns: /(\d[\d,]*)\s+single-channel\s+selections\s+and/u,
      windows: /and\s+(\d[\d,]*)\s+windows\s+over/u,
      longs: /(\d[\d,]*)\s+more\s+single-channel\s+selections/u,
      partitions: /(\d[\d,]*)\s+pairs\s+of\s+windows\s+meeting/u,
      annotationCuts: /(\d[\d,]*)\s+more\s+pairs/u,
    };
    for (const [name, pattern] of Object.entries(quoted)) {
      const says = pattern.exec(page);
      assert.ok(says, `the page no longer quotes the sweep's "${name}" count`);
      assert.equal(Number(says[1].replaceAll(',', '')), expected[name],
        `the page says ${says[1]} for ${name} and the sweep expects ${expected[name]}`);
    }
  });

  it('holds the three summary fields metadata.json carries under other names', async () => {
    /*
      The reference names three: the summary's `records` is `recording.data_records`, its
      `annotations` is `conversion.annotations_written`, and its `warnings` is `notes`. Two of
      those hold. The third does not, and warnings-and-errors says so on its own last line —
      `notes` is the same list *minus* `STALE_OUTPUT` — while this page asserted a plain
      equality, on the paragraph a script author reads when choosing which document to consume.

      STALE_OUTPUT is the one that matters for that choice. It says the destination holds files
      from a different recording, which is exactly what someone auditing an archive six months
      later would want, and it is the single warning the archived document never carries.

      Raised by converting a mixed-rate recording and then a single-rate one into the same
      directory: the first writes `signals_256hz.csv` and friends, the second writes
      `signals.csv`, and the older files are left beside it.
    */
    const work = await mkdtemp(path.join(tmpdir(), 'edf2csv-notes-'));
    try {
      const out = path.join(work, 'out');
      const fixture = (n) => path.join(ROOT, 'test/fixtures/generated', n);
      await run(process.execPath, [CLI, fixture('mixed-rates.edf'), '--out', out, '--quiet']);
      const { stdout } = await run(process.execPath, [
        CLI, fixture('tiny.edf'), '--out', out, '--force', '--quiet', '--json',
      ]);
      const summary = JSON.parse(stdout);
      const archived = JSON.parse(await readFile(path.join(out, 'metadata.json'), 'utf8'));

      assert.equal(summary.records, archived.recording.data_records);
      assert.equal(summary.annotations, archived.conversion.annotations_written);

      const reported = summary.warnings.map((w) => w.code);
      const kept = archived.notes.map((w) => w.code);
      assert.ok(reported.includes('STALE_OUTPUT'), `this run raised ${reported.join(', ')}`);
      assert.deepEqual(kept, reported.filter((code) => code !== 'STALE_OUTPUT'));
    } finally {
      await rm(work, { recursive: true, force: true });
    }

    // And the page says which of the three is the one with an exception.
    const page = await read('website/content/cli-reference.md');
    const claim = /the `warnings` both documents here carry is `notes` there\.([^\n]*)/u.exec(page);
    assert.ok(claim, 'the paragraph naming the three fields is gone');
    assert.match(
      claim[1],
      /STALE_OUTPUT/u,
      'the page states the three as plain equalities, and one of them is not',
    );

    /*
      And so does the section describing the field itself, which is the one a reader of
      metadata.json arrives at. It said `notes` "carries every diagnostic the conversion
      raised", that those are "the same warnings printed to standard error during the run",
      and that "an empty array means the recording parsed cleanly" — three statements the
      exception above makes false, on the page that documents the file. A conversion into a
      directory holding another one's output prints a warning, exits, and leaves an empty
      `notes` that this page reads as a clean run.
    */
    const fields = await read('website/content/output-files.md');
    const section = /### notes: [^\n]*\n([\s\S]*?)\n## /u.exec(fields);
    assert.ok(section, 'the notes section of output-files.md is gone');
    assert.match(
      section[1],
      /STALE_OUTPUT/u,
      'the section describing notes states it without the one exception',
    );
  });

  it('says the same thing in both places about --channels under --annotations-only', async () => {
    /*
      The reference answered this twice, and the two answers disagreed.

      Under `--channels`, "Interaction with --annotations-only" says the selection has nothing
      to act on but the names are still checked, and a term matching no channel is a usage
      error in this mode too. That is what the tool does, on purpose — 0.5.x made it so,
      because a mistyped name had been the one form of bad input this mode accepted quietly.

      Under `--annotations-only`, the same page said `--channels` "is ignored, as described
      above", and grouped it with `--decimals` and `--layout` as accepted-and-doing-nothing
      "for the same reason": that a batch passes one set of flags for every recording in it.
      That reason is real and it is exactly where the claim breaks — a folder where only some
      recordings carry the named channel fails on the rest, which is what a reader following
      that paragraph would have written the command believing could not happen.

      Both halves are checked here against a run, so the page cannot go back to promising the
      one behaviour on the page that documents the flag and the other on the page that
      documents the mode.
    */
    const work = await mkdtemp(path.join(tmpdir(), 'edf2csv-annot-channels-'));
    try {
      const input = path.join(ROOT, 'test/fixtures/generated/annotations.edf');
      const typo = await run(process.execPath, [
        CLI, input, '--annotations-only', '--channels', 'NOT A CHANNEL', '--out', path.join(work, 'typo'),
      ]).then(() => ({ code: 0, stderr: '' }), (error) => error);
      assert.equal(typo.code, 2, '--annotations-only no longer checks the names it is given');
      assert.match(typo.stderr, /No channel named "NOT A CHANNEL"/u);

      // And a name that does match changes nothing about what the run writes.
      for (const [dir, extra] of [['plain', []], ['picked', ['--channels', 'EEG Fpz-Cz']]]) {
        await run(process.execPath, [
          CLI, input, '--annotations-only', '--out', path.join(work, dir), '--quiet', ...extra,
        ]);
      }
      const names = (await readdir(path.join(work, 'plain'))).sort();
      assert.deepEqual(names, (await readdir(path.join(work, 'picked'))).sort());
      for (const name of names.filter((n) => n.endsWith('.csv'))) {
        assert.equal(
          await readFile(path.join(work, 'plain', name), 'utf8'),
          await readFile(path.join(work, 'picked', name), 'utf8'),
          `${name} differs, so --channels does select something in this mode after all`,
        );
      }
    } finally {
      await rm(work, { recursive: true, force: true });
    }

    const page = await read('website/content/cli-reference.md');
    const section = /\n## --annotations-only\n([\s\S]*?)\n## /u.exec(page);
    assert.ok(section, 'the --annotations-only section is gone');
    assert.ok(
      !/`--channels` is ignored/u.test(section[1]),
      'the --annotations-only section calls --channels ignored, and a typo in it fails the run',
    );
    assert.match(
      section[1],
      /`--channels`[\s\S]*?names are still checked/u,
      'the --annotations-only section no longer says --channels is checked',
    );
  });

  it('lists every flag whose value the command line refuses on its own', async () => {
    /*
      "**Exit 2** covers anything decided before touching data", says the reference, and then
      lists what that is. The list named `--decimals` and not `--jobs` or `--layout`, which are
      validated the same way and in the same place — `--jobs 0` and `--layout tall` have both
      been usage errors for longer than the paragraph naming only the third of them. The
      `--stdout` combinations were half there too: the one about tables, and not `--json`,
      `--out`, `--checksum`, `--force`, a folder or a second recording, all of which the tool
      refuses before it reads a byte.

      Derived from the usage text rather than from a list kept here, so a flag added tomorrow
      with a value it checks fails this until the reference mentions it: every long option that
      takes a value is given one nothing could mean, and the ones that answer with exit 2 are
      the ones that have to be named.

      Two values, not one, and the second is asserted of every flag rather than only of the
      ones that answer. `!!not-a-value!!` is nonsense to seven of the eight and a perfectly
      good directory name to `--out`, so the one flag that was not checking its value was the
      one this probe could not reach: `--out ""` went through to `mkdir('')` and came back as
      a conversion failure. An empty string is the value a shell hands an option by accident —
      `--out "$DEST"` with `DEST` unset — and there is no option here it could mean anything
      to, so every one of them has to refuse it.
    */
    const reference = await read('website/content/cli-reference.md');
    const section = /\*\*Exit 2\*\* covers([\s\S]*?)\n\*\*Exit 1\*\*/u.exec(reference);
    assert.ok(section, 'the exit 2 list is gone from the reference');

    const usage = (await run(process.execPath, [CLI, '--help'])).stdout;
    // `      --start <time>     Begin at...` — long options that take a value.
    const flags = [...usage.matchAll(/(--[a-z-]+) </gu)].map((m) => m[1]);
    assert.ok(flags.length >= 6, `expected the usage to list options with values: ${flags}`);

    const work = await mkdtemp(path.join(tmpdir(), 'edf2csv-exit2-'));
    const refused = [];
    /** Flags that took an empty value for an answer. See the second value below. */
    const emptyAccepted = [];
    try {
      for (const flag of flags) {
        for (const value of ['!!not-a-value!!', '']) {
          const code = await run(
            process.execPath,
            [CLI, path.join(ROOT, 'test/fixtures/generated/mixed-rates.edf'), '--info', flag, value],
            { cwd: work },
          ).then(() => 0, (error) => error.code);
          if (code === 2 && !refused.includes(flag)) refused.push(flag);
          if (value === '' && code !== 2) emptyAccepted.push(`${flag} "" exited ${code}`);
        }
      }
    } finally {
      await rm(work, { recursive: true, force: true });
    }

    assert.deepEqual(emptyAccepted, [], 'an empty value is not a value any of these can act on');
    assert.ok(refused.length >= 6, `expected several flags to check their value: ${refused}`);
    for (const flag of refused) {
      assert.ok(
        section[1].includes(`\`${flag}\``),
        `${flag} refuses a value it cannot act on, and the exit 2 list does not mention it`,
      );
    }

    // And the combinations --stdout refuses, which are decided from the command line alone.
    for (const [flag, extra] of [
      ['--json', []], ['--out', ['x']], ['--checksum', []], ['--force', []],
    ]) {
      const code = await run(
        process.execPath,
        [CLI, path.join(ROOT, 'test/fixtures/generated/tiny.edf'), '--stdout', flag, ...extra],
      ).then(() => 0, (error) => error.code);
      assert.equal(code, 2, `--stdout ${flag} is no longer a usage error`);
      assert.ok(
        section[1].includes(`\`${flag}\``),
        `--stdout ${flag} is a usage error the exit 2 list does not mention`,
      );
    }
  });

  it('quotes the no-such-channel refusal with the advice where the tool puts it', async () => {
    /*
      "Every refusal takes that shape — `error:` on the first line, the advice indented under
      it — so stderr can be grepped for `^error:` and find all of them", says the reference,
      four hundred lines below its own copy of this one:

          error: No channel named "ECQ". Did you mean "ECG"?
          Run with --info to list the channels in this file.

      Flush left, where the tool indents by seven. The FAQ had it the same way. That indent is
      not decoration: it is what says the second line belongs to the first rather than being a
      second error, and a reader building a `grep '^error:'` from these blocks would count two.

      Run rather than matched, since the message these pages quote is one the tool composes.
    */
    const names = (await readdir(path.join(ROOT, 'website/content'))).filter((n) =>
      n.endsWith('.md'),
    );
    const recording = path.join(ROOT, 'test/fixtures/generated/mixed-rates.edf');
    let checked = 0;
    for (const page of names) {
      const text = await read(`website/content/${page}`);
      for (const [, block, term] of text.matchAll(
        /```(?:text)?\n(error: No channel named "([^"]+)"[\s\S]*?)```/gu,
      )) {
        checked++;
        const spoken = await run(process.execPath, [CLI, recording, '--info', '--channels', term])
          .then(() => '', (error) => String(error.stderr));
        assert.equal(block.trimEnd(), spoken.trimEnd(), page);
      }
    }
    assert.ok(checked >= 2, `expected the pages to quote this refusal, found ${checked}`);
  });

  it('gives a step formula that survives a calibration written the wrong way round', async () => {
    /*
      Three pages state the smallest step a channel can express, because it is what decides the
      decimals. Two of them stated it signed:

          step = |physical_max - physical_min| / (digital_max - digital_min)

      with the magnitude on one difference and not the other. `reversed-bounds.edf` has a
      channel with the digital pair the wrong way round — legal, warned about, and converted —
      and for that one the documented formula is -0.1. A reader following it takes the log of a
      negative number and gets nothing; the code takes the magnitude and gives that channel 3
      decimals, the same as the upright channel beside it, which is the only answer that keeps
      its codes distinguishable.

      Checked by evaluating the formula the page prints, against the function the conversion
      uses, on the fixture built for exactly these three shapes.
    */
    const { EdfFile } = await import(path.join(ROOT, 'dist/index.js'));
    const { quantizationStep, decimalsForSignal } = await import(
      path.join(ROOT, 'dist/edf/scale.js')
    );

    const printed = /```\nstep = ([^\n]+)\n```/u.exec(await read('website/content/output-files.md'));
    assert.ok(printed, 'output-files no longer prints the step formula');
    // `|x|` is the page's notation for a magnitude, which is the whole point of the formula.
    const asCode = printed[1].replaceAll(/\|([^|]+)\|/gu, 'Math.abs($1)');
    const evaluate = new Function(
      'physical_max', 'physical_min', 'digital_max', 'digital_min',
      `return ${asCode};`,
    );

    const file = await EdfFile.open(path.join(ROOT, 'test/fixtures/generated/reversed-bounds.edf'));
    try {
      assert.equal(file.dataSignals.length, 3, 'the reversed-bounds fixture changed shape');
      for (const signal of file.dataSignals) {
        const documented = evaluate(
          signal.physicalMax, signal.physicalMin, signal.digitalMax, signal.digitalMin,
        );
        assert.equal(
          documented,
          quantizationStep(signal),
          `the formula gives ${documented} for "${signal.label}", the code ${quantizationStep(signal)}`,
        );
        assert.ok(documented > 0, `"${signal.label}" has a step of ${documented}`);
        // Every channel in this fixture spans 200 uV over 2000 codes, however it is written.
        assert.equal(decimalsForSignal(signal), 3, `"${signal.label}" decimals`);
      }
    } finally {
      await file.close();
    }

    // And every page that states the step states it the same way.
    const FORM = /\|\s*physical(?:_max|Max) - physical(?:_min|Min)\s*\|\s*\/\s*\|\s*digital(?:_max|Max) - digital(?:_min|Min)\s*\|/u;
    const names = (await readdir(path.join(ROOT, 'website/content'))).filter((n) =>
      n.endsWith('.md'),
    );
    let stated = 0;
    for (const page of names) {
      const text = await read(`website/content/${page}`);
      if (!/smallest physical (?:step|difference)/u.test(text)) continue;
      stated++;
      assert.match(text, FORM, `${page} states the step without taking both magnitudes`);
    }
    assert.ok(stated >= 3, `expected the pages to state the step, found ${stated}`);
  });

  it('converts a folder of recordings without two of them landing in one place', async () => {
    /*
      The batch recipe said that to pick up BDF files and survive spaces in names, use `find`, and
      named each output after the file's basename. `find` walks into sub-folders, where two
      recordings can share a name: `subj1/night1.edf` and `subj2/night1.edf` both went to
      `converted/night1`, and with `--force` the second wrote its metadata.json and signals.csv
      over the first's while the first's per-rate files stayed beside them, two recordings in one
      folder with nothing to say so. Handed the folder, edf2csv does what the loop was for and
      keeps the layout, which is what the recipe says now, so that is checked on a real tree.
    */
    for (const name of await readdir(path.join(ROOT, 'website/content'))) {
      const page = await read(path.join('website/content', name));
      for (const [, block] of page.matchAll(/^ *```(?:bash|sh)\n([\s\S]*?)^ *```/gmu)) {
        assert.ok(!(/\bfind\b/u.test(block) && !/-maxdepth 1\b/u.test(block) && /\bbasename\b/u.test(block)),
          `${name} names outputs after their basename in a walk that reaches into sub-folders`);
        // And none that stops at a failure by ending the shell: the FAQ's `set -e`, pasted into a
        // terminal as its loops are, closed it at the first recording that failed to convert.
        assert.doesNotMatch(block, /^\s*set -[a-z]*e|set -o errexit/mu,
          `${name} has a snippet that ends the terminal it is pasted into at the first failure`);
        // And a check of a saved summary that checks the run too: one that failed outright saves
        // none, so a grep for one warning in it found nothing and the pipeline went on, exit 0.
        for (const [line, saved] of block.matchAll(/^edf2csv [^\n]*--json > (\S+)[^\n]*$/gmu)) {
          if (block.slice(block.indexOf(line) + line.length).includes(saved)) {
            assert.match(line, /\|\| exit\b/u, `${name}: "${line}" is read afterwards without its exit status checked`);
          }
        }
        // Nor one piped straight into `jq -e`: a run that fails prints nothing, jq exits 4 on no
        // input, and the `||` after it said "this recording has gaps" about a file it never read.
        assert.doesNotMatch(block, /--json \|\s*jq -e/u, `${name} tests for a warning without testing the run`);
      }
    }
    const recipe = /^edf2csv \/data\/recordings --out converted --force --quiet/mu.exec(await read('website/content/recipes.md'));
    assert.ok(recipe, 'the recipe no longer hands edf2csv the folder');

    const work = await mkdtemp(path.join(tmpdir(), 'edf2csv-tree-'));
    try {
      const tree = path.join(work, 'recordings');
      const generated = path.join(ROOT, 'test/fixtures/generated');
      for (const [from, to] of [['mixed-rates.edf', 'subj1/night1.edf'], ['tiny.edf', 'subj 2/night1.edf'],
        ['biosemi.bdf', 'subj1/night2.bdf']]) {
        await mkdir(path.dirname(path.join(tree, to)), { recursive: true });
        await cp(path.join(generated, from), path.join(tree, to));
      }
      await run(process.execPath, [CLI, tree, '--out', path.join(work, 'converted'), '--force', '--quiet']);
      for (const [to, from] of [['subj1/night1', 'subj1/night1.edf'], ['subj 2/night1', 'subj 2/night1.edf'],
        ['subj1/night2', 'subj1/night2.bdf']]) {
        const meta = JSON.parse(await readFile(path.join(work, 'converted', to, 'metadata.json'), 'utf8'));
        assert.equal(meta.source.path, path.join(tree, from), `converted/${to} is not ${from}'s conversion`);
      }
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  });

  it('pulls the window around an event only when the recording has the event', async () => {
    /*
      The recipe reads the onset of "Seizure onset" out of annotations.csv and converts 15 s
      either side of it. On a recording without that event `$onset` came back empty, and the next
      line still ran: `max(0.0,  - 15)` is Python for 0.0, so the recording's first 30 seconds were
      written to ./seizure-window, exit 0, as the window around an event it does not have.

      The block is run as the page prints it, with `edf2csv` on the PATH, against a recording that
      has the event and one that does not.
    */
    const page = await read('website/content/recipes.md');
    const section = page.slice(page.indexOf('## Pull a 30 second window around a marked event'));
    const block = /```bash\n([\s\S]*?)```/u.exec(section);
    assert.ok(block, 'the recipe for a window around an event is gone');

    const work = await mkdtemp(path.join(tmpdir(), 'edf2csv-window-'));
    try {
      const bin = path.join(work, 'bin');
      await mkdir(bin);
      await writeFile(path.join(bin, 'edf2csv'), `#!/bin/sh\nexec "${process.execPath}" "${CLI}" "$@"\n`, { mode: 0o755 });
      const env = { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` };
      const generated = path.join(ROOT, 'test/fixtures/generated');
      for (const [fixture, onset] of [['annotations.edf', 2], ['annotations-front-loaded.edf', null]]) {
        const dir = path.join(work, fixture);
        await mkdir(dir);
        await cp(path.join(generated, fixture), path.join(dir, 'overnight-eeg.edf'));
        await run('bash', ['-c', block[1]], { cwd: dir, env });
        const written = await readFile(path.join(dir, 'seizure-window', 'metadata.json'), 'utf8').catch(() => null);
        if (onset === null) {
          assert.equal(written, null, `${fixture} has no Seizure onset, and the recipe wrote a window anyway`);
        } else {
          assert.ok(written, `${fixture} has a Seizure onset at ${onset} s, and the recipe wrote no window`);
          assert.equal(JSON.parse(written).conversion.start_seconds, Math.max(0, onset - 15));
        }
      }
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  });

  it('makes a clock of time_s only when the header has a start to add it to', async () => {
    /*
      The wall-clock recipe added time_s to `start_datetime_local`, and the paragraph under it
      says that field is null when the header's date cannot be read. `pd.Timestamp(None)` is
      NaT, so on such a recording every row's clock came out NaT, 2,880,000 of them, with nothing
      raised. Every snippet that reads the field has to say what it does when it is null.
    */
    const unchecked = [];
    for (const name of await readdir(path.join(ROOT, 'website/content'))) {
      const page = await read(path.join('website/content', name));
      for (const [, block] of page.matchAll(/^ *```python\n([\s\S]*?)^ *```/gmu)) {
        if (!block.includes('start_datetime_local')) continue;
        const read = block.indexOf('start_datetime_local');
        const checked = block.indexOf(' is None');
        const used = block.indexOf('pd.Timestamp(');
        if (checked < read || (used !== -1 && checked > used)) unchecked.push(`${name}: ${block.split('\n')[0]}`);
      }
    }
    assert.deepEqual(unchecked, [], 'these snippets turn a null start into a clock of NaT without a word');
  });

  it('closes every file an example opens, in the finally the API page asks for', async () => {
    /*
      api.md: "It opens a file handle that stays open, so you must call close(), ideally in a
      finally block." Five of its six examples did, and its sha256 one did not, nor the examples on
      three other pages that open a recording, among them the dumper the correctness page prints,
      whose checked-in twin closes in a finally. A read that throws left each one's handle open.
    */
    const open = [];
    for (const name of await readdir(path.join(ROOT, 'website/content'))) {
      const page = await read(path.join('website/content', name));
      for (const [, block] of page.matchAll(/^ *```(?:js|javascript|ts)\n([\s\S]*?)^ *```/gmu)) {
        const opened = /const (\w+) = await EdfFile\.open\(/u.exec(block);
        if (!opened) continue;
        if (!new RegExp(`finally \\{\\s*await ${opened[1]}\\.close\\(\\);`, 'u').test(block)) {
          open.push(`${name}: ${block.split('\n').find((line) => line.includes('EdfFile.open')).trim()}`);
        }
      }
    }
    assert.ok(open.length === 0, `these examples close the file only if nothing throws first:\n  ${open.join('\n  ')}`);
  });

  it('bins a fast channel by the slow channel\'s readings, not by whole seconds', async () => {
    /*
      The sampling-rates page summarises the EEG "into bins the slow channel defines", and its
      snippet binned by `time_s // 1.0`, whole seconds, then joined those to the thermistor's
      `time_s` by equality. Readings need not fall on whole seconds: an EDF+ recording whose first
      record starts at 0.5 s has them at 0.5, 1.5 and 2.5, and there the bins straddled two
      readings each, a complete recording's edge bins held 128 against the 256 the page says to
      expect, and the join matched nothing, leaving an empty frame and no error.
    */
    const floored = [];
    for (const name of await readdir(path.join(ROOT, 'website/content'))) {
      const page = await read(path.join('website/content', name));
      for (const [, block] of page.matchAll(/^ *```python\n([\s\S]*?)^ *```/gmu)) {
        if (/\["time_s"\]\s*\/\/\s*1(?:\.0)?\b/u.test(block) && /right_on="time_s"/u.test(block)) floored.push(name);
      }
    }
    assert.deepEqual(floored, [], 'these join whole seconds to a slow channel\'s readings by equality');
    const page = await read('website/content/sampling-rates.md');
    assert.match(page, /pd\.merge_asof\(eeg, temp\[\["time_s"\]\]\.assign\(reading=temp\["time_s"\]\), on="time_s"\)/u,
      'the summary no longer bins each sample under the reading at or before it');
  });

  it('claims the row count and peak that column really has', async () => {
    /*
      The chunked-reader recipe reads `sleep_csv/signals_100hz.csv` and prints what it found:

          print(rows, peak)   # 7372800 122.161

      Neither number is that file's. 7,372,800 rows is eight hours at 256 Hz, and this
      recording's 100 Hz table has 2,880,000 — a figure the same page states eighteen lines
      further down, while explaining what `merge_asof` would do to it. The peak is a number
      from nowhere at all: the column reaches 250, its declared physical maximum.

      The recipe is a claim about a file, so it is checked against the file: the column is
      converted on its own and read down, which is what the snippet does.
    */
    const page = await read('website/content/recipes.md');
    const claim = /print\(rows, peak\)\s*# ([\d,]+) ([\d.]+)/u.exec(page);
    assert.ok(claim, 'the chunked-reader recipe no longer prints what it found');

    const work = await mkdtemp(path.join(tmpdir(), 'edf2csv-chunked-'));
    try {
      const { writeSleepStudy } = await import(path.join(ROOT, 'test/fixtures/sleep-study.mjs'));
      const recording = writeSleepStudy(path.join(work, 'sleep-study.edf'));
      const out = path.join(work, 'sleep_csv');
      await run(process.execPath, [
        CLI, recording, '--out', out, '--channels', 'EEG Fpz-Cz', '--quiet',
      ]);

      const { createReadStream } = await import('node:fs');
      const { createInterface } = await import('node:readline');
      let rows = 0;
      let peak = 0;
      let header = true;
      for await (const line of createInterface({
        input: createReadStream(path.join(out, 'signals.csv')),
        crlfDelay: Infinity,
      })) {
        if (header) {
          header = false;
          continue;
        }
        if (line === '') continue;
        rows++;
        const value = Math.abs(Number(line.slice(line.indexOf(',') + 1)));
        if (value > peak) peak = value;
      }

      assert.equal(Number(claim[1].replaceAll(',', '')), rows, 'the row count the recipe prints');
      assert.equal(Number(claim[2]), peak, 'the peak the recipe prints');
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  });

  it('prints the column names the way R prints them', async () => {
    /*
      The R recipe shows what `names(signals)` gives for the 100 Hz table, and the spacing was not
      R's. print() pads each quoted name to the widest of them and puts one space between, so
      "time_s" stands nine spaces in front of "EEG Fpz-Cz"; the page had eight, and four and five
      where R prints five and six: an output no R session produces, in the one R snippet that
      shows its output.

      Held to the file it describes: the 100 Hz table's columns, read from the sleep recording's
      header, laid out the way print() lays out a character vector that fits on one line.
    */
    const page = await read('website/content/recipes.md');
    const shown = /^#> \[1\] .*$/mu.exec(page);
    assert.ok(shown, 'the R recipe no longer shows what names() prints');
    const work = await mkdtemp(path.join(tmpdir(), 'edf2csv-rnames-'));
    try {
      const { writeSleepStudy } = await import(path.join(ROOT, 'test/fixtures/sleep-study.mjs'));
      const recording = writeSleepStudy(path.join(work, 'sleep-study.edf'));
      const { stdout } = await run(process.execPath, [CLI, recording, '--info', '--json']);
      const names = ['time_s', ...JSON.parse(stdout).channels
        .filter((channel) => channel.output_file === 'signals_100hz.csv').map((channel) => channel.column)];
      const width = Math.max(...names.map((name) => name.length + 2));
      const printed = `#> [1] ${names.map((name) => `"${name}"`.padEnd(width)).join(' ').trimEnd()}`;
      assert.ok(printed.length <= 80, 'R would wrap this vector, which the check does not lay out');
      assert.equal(shown[0], printed, 'R prints names(signals) differently');
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  });

  it('shows the --json summary that recording really produces', async () => {
    /*
      The FAQ's scripting answer runs `--json` on sleep-study.edf and showed one signals.csv of
      921,600 rows, three annotations, one channel, an hour of recording and `"warnings": []`.

      Every one of those is another recording's. That file is eight hours of five channels at
      three rates, so it writes three signals files, seven events and five channel rows — and
      it raises two warnings, which the next paragraph promises will be in that array and which
      the same page shows one of, five answers earlier, for this same file. A reader comparing
      their own output against it would conclude their conversion had gone wrong.

      `elapsed_ms` and `output_dir` are of the run rather than of the recording, so they stay
      illustrative and are not compared.
    */
    const work = await mkdtemp(path.join(tmpdir(), 'edf2csv-json-'));
    try {
      const { writeSleepStudy } = await import(path.join(ROOT, 'test/fixtures/sleep-study.mjs'));
      const recording = writeSleepStudy(path.join(work, 'sleep-study.edf'));
      const { stdout } = await run(
        process.execPath,
        [CLI, recording, '--out', path.join(work, 'out'), '--json'],
        { maxBuffer: 1 << 20 },
      );
      const actual = JSON.parse(stdout);

      const names = (await readdir(path.join(ROOT, 'website/content'))).filter((n) =>
        n.endsWith('.md'),
      );
      let checked = 0;
      for (const page of names) {
        // Fences in order, so a json block can be read against the command last shown above
        // it. Matching the two together in one pattern cannot work: the prose between them
        // holds backticks of its own.
        const blocks = [...(await read(`website/content/${page}`)).matchAll(
          /```(\w*)\n([\s\S]*?)```/gu,
        )];
        let command = '';
        for (const [, language, body] of blocks) {
          if (language === 'bash') {
            command = body;
            continue;
          }
          if (language !== 'json') continue;
          if (!/sleep-study\.edf/u.test(command) || !command.includes('--json')) continue;
          const shown = JSON.parse(body);
          // `--info --json` describes the recording rather than a run, and has its own shape.
          if (shown.path !== undefined) continue;
          checked++;
          for (const key of ['files', 'annotations', 'duration_seconds', 'records', 'warnings']) {
            assert.deepEqual(shown[key], actual[key], `${page}: ${key} is not what that run writes`);
          }
        }
      }
      assert.ok(checked >= 1, `expected the pages to show this summary, found ${checked}`);
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  });

  it('shows the long layout of the recording the command beside it names', async () => {
    /*
      cli-reference and faq both run `--layout long` on sleep-study.edf and both show what came
      out. They showed two different recordings. The reference had the real one — five channels
      at the first instant, `time_s` at the three places 100 Hz needs. faq had three channels
      called EEG Fpz-Cz, ECG and Temp rectal, at eight decimal places, which is `mixed-rates.edf`
      converted and captioned with someone else's command.

      Eight lines above it that same answer lists the file's rates as 100, 10 and 1 Hz and names
      all five channels, so the page contradicted itself inside one section — and the block a
      reader would check their own output against was the wrong one.

      A prefix is enough, and one second of the recording produces it, so this stays cheap.
    */
    const work = await mkdtemp(path.join(tmpdir(), 'edf2csv-long-'));
    try {
      const { writeSleepStudy } = await import(path.join(ROOT, 'test/fixtures/sleep-study.mjs'));
      const recording = writeSleepStudy(path.join(work, 'sleep-study.edf'));
      const { stdout } = await run(process.execPath, [
        CLI, recording, '--stdout', '--layout', 'long', '--duration', '1',
      ]);

      const names = (await readdir(path.join(ROOT, 'website/content'))).filter((n) =>
        n.endsWith('.md'),
      );
      let checked = 0;
      for (const page of names) {
        const text = await read(`website/content/${page}`);
        // A command naming this recording and that layout, then the block under it.
        for (const [, block] of text.matchAll(
          /```bash\n[^`]*sleep-study\.edf[^`]*--layout long[^`]*```\s*\n+```(?:text)?\n(time_s,channel,value\n[\s\S]*?)```/gu,
        )) {
          checked++;
          assert.ok(
            stdout.startsWith(block),
            `${page}: the long layout of this recording does not start that way:\n` +
              `  page: ${JSON.stringify(block.slice(0, 160))}\n` +
              `  file: ${JSON.stringify(stdout.slice(0, 160))}`,
          );
        }
      }
      assert.ok(checked >= 2, `expected the pages to show this conversion, found ${checked}`);
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  });

  it('counts rows in a quoted summary the way the summary counts them', async () => {
    /*
      `formatSummary` writes "row" at one and "rows" otherwise — the same agreement 0.5.74 put
      through the estimate line and 0.5.98 through the summary. The pages had not followed:
      getting-started's first conversion, which is the first output a reader ever sees, ended

          channels.csv       1  rows

      and the seizure-window recipe did it twice. A file with one channel is the ordinary case
      for the recordings both of those show.

      Checked as arithmetic rather than against a run, because the recordings these summaries
      describe are examples that no fixture has to match. What the pages cannot do is disagree
      with the rule the writer applies.
    */
    const names = (await readdir(path.join(ROOT, 'website/content'))).filter((n) =>
      n.endsWith('.md'),
    );
    const wrong = [];
    let lines = 0;
    for (const page of [...names.map((n) => `website/content/${n}`), 'README.md']) {
      const text = await read(page);
      for (const [, count, unit] of text.matchAll(
        /^ {2}[\w.-]+\.csv(?:\.gz)? +([\d,]+) {2}(rows?)$/gmu,
      )) {
        lines++;
        const want = Number(count.replaceAll(',', '')) === 1 ? 'row' : 'rows';
        if (unit !== want) wrong.push(`${page}: "${count}  ${unit}" should be "${count}  ${want}"`);
      }
    }
    assert.deepEqual(wrong, [], wrong.join('\n'));
    assert.ok(lines >= 15, `expected the pages to show conversion summaries, found ${lines}`);
  });

  it('keeps every quoted hint attached to the diagnostic it belongs to', async () => {
    /*
      A hint is printed indented under the message it explains, and that indent is the only
      thing joining the two — there is no blank line, no prefix, nothing else to read them as
      one. So an indented line inside a fenced block is a continuation of whatever is directly
      above it, and if that is not a diagnostic, the block is showing something no run produces.

      Which is what warnings-and-errors.md was showing for CONTINUOUS_LIAR: a paragraph about
      the BDF+ spelling of the marker had been written into the middle of the block, between
      the message and its hint. The page rendered a warning cut in half around an English
      sentence with its backticks intact, and the two lines of advice hung off the paragraph
      instead of off the warning.

      A blank line inside a block is fine and common — the mixed-rate example shows a warning,
      a blank line and then the closing summary, exactly as the run prints it. What cannot
      happen is an indented continuation with prose above it.
    */
    const names = (await readdir(path.join(ROOT, 'website/content'))).filter((n) =>
      n.endsWith('.md'),
    );
    // What the tool puts in front of a message that can carry a hint under it.
    const SPOKEN = /^(?:warning|error|note): \S|^interrupted \(/u;
    // Seven spaces is what `error: ` occupies, so a hint lines up under the first word of the
    // message. formatDiagnostics writes nine; both read as attached.
    const CONTINUATION = /^ {7,}\S/u;

    const broken = [];
    let blocks = 0;
    for (const page of [...names.map((n) => `website/content/${n}`), 'README.md']) {
      const lines = (await read(page)).split('\n');
      let body = null;
      let opened = 0;
      lines.forEach((line, index) => {
        if (/^```/u.test(line)) {
          if (body === null) {
            body = [];
            opened = index;
            return;
          }
          // Only blocks that are a transcript of diagnostics. A Python snippet is indented
          // for its own reasons, and a JSON document more so.
          if (SPOKEN.test(body[0] ?? '')) {
            blocks++;
            body.forEach((text, offset) => {
              if (!CONTINUATION.test(text)) return;
              const previous = body[offset - 1] ?? '';
              if (SPOKEN.test(previous) || CONTINUATION.test(previous)) return;
              broken.push(
                `${page}:${opened + offset + 2}: "${text.trim().slice(0, 60)}" continues ` +
                  `"${previous.trim().slice(0, 60)}"`,
              );
            });
          }
          body = null;
          return;
        }
        if (body !== null) body.push(line);
      });
    }
    assert.deepEqual(broken, [], broken.join('\n'));
    assert.ok(blocks > 30, `expected the pages to quote diagnostics, found ${blocks}`);
  });

  it('states the inversion rule the way the code decides it, on every page that states it', async () => {
    /*
      A negative gain is what inverts a channel, and the gain is
      (physicalMax - physicalMin) / (digitalMax - digitalMin) — so reversing exactly one of the
      two pairs inverts the polarity and reversing both does not. The code was corrected to that
      rule, and reversed-bounds.edf was written to hold it: three channels, two warned about and
      one not.

      One page was corrected with it. Three were not, and went on describing the trigger as the
      physical pair alone: correctness listed `physicalMin` above `physicalMax` as a header
      condition that raises the warning, edf-format said that comparison "inverts the polarity of
      the channel", and output-files — the page a reader reaches from the channels.csv columns —
      called such a channel "an inverted channel" outright. The fixture's third channel is that
      exact shape and is not inverted.

      So this checks the claim against the file rather than against the other pages: the channel
      exists, its physical pair is reversed, and nothing warns about it. Then no page may equate
      the two.
    */
    const api = await import(path.join(ROOT, 'dist/index.js'));
    const file = await api.EdfFile.open(
      path.join(ROOT, 'test/fixtures/generated/reversed-bounds.edf'),
    );
    const both = file.dataSignals.find((signal) => signal.label === 'both');
    const inverted = file.diagnostics.filter((d) => d.code === 'INVERTED_PHYSICAL_RANGE');
    await file.close();

    assert.ok(both, 'the fixture no longer has a channel with both pairs reversed');
    assert.ok(
      both.physicalMin > both.physicalMax && both.digitalMin > both.digitalMax,
      'and that channel no longer reverses both of them',
    );
    assert.ok(
      !inverted.some((d) => d.message.includes('"both"')),
      'a positive gain is not an inverted channel',
    );

    // The two spellings the pages use: the column names of channels.csv and the header field
    // names of the format. The backtick is what distinguishes them from the warning's own text,
    // which is a third spelling and deliberately not matched — "physical minimum 100 above
    // physical maximum -100, which inverts its polarity" is true of the channel it names, whose
    // digital pair is the right way round. The cell separator is not excluded: correctness put
    // the condition in one column of a table and the consequence in the next, and that is still
    // one claim.
    const claim =
      /`physical_?[Mm]?(?:in|inimum)`?\s+(?:above|greater than|>)\s+`?physical_?[Mm]?(?:ax|aximum)`?[^.\n]{0,60}inver/u;
    const names = (await readdir(path.join(ROOT, 'website/content'))).filter((n) =>
      n.endsWith('.md'),
    );
    for (const page of [...names.map((n) => `website/content/${n}`), 'README.md']) {
      assert.doesNotMatch(
        await read(page),
        claim,
        `${page}: a reversed physical pair is not on its own what inverts a channel`,
      );
    }
  });

  it('shows the line --info --annotations-only actually prints', async () => {
    /*
      The reference said, of the estimate, "With `--annotations-only` ... the estimate is 0
      rows, because that run would write no signal data" — and two hundred lines later, in the
      `--annotations-only` section, that `Would write 0 rows, roughly 0 B.` was the wording
      0.4.51 removed for being "true of the signal tables and false of the run". One page,
      describing the behaviour and its own fix of that behaviour, in disagreement.

      Pinned by running it: the sample output the page quotes has to be what the tool prints.
    */
    const page = await read('website/content/cli-reference.md');
    const section = page.slice(page.indexOf('## --annotations-only'));
    const quoted = /```\n(Would write[\s\S]*?)\n```/u.exec(section);
    assert.ok(quoted, 'the page no longer quotes what --info --annotations-only prints');

    const { stdout } = await run(process.execPath, [
      CLI, path.join(ROOT, 'test/fixtures/generated/annotations.edf'), '--info', '--annotations-only',
    ]);
    // The page wraps the sentence to its own width; compare the words, not the layout.
    const flat = (text) => text.replace(/\s+/gu, ' ').trim();
    assert.ok(
      flat(stdout).includes(flat(quoted[1])),
      `the page quotes:\n  ${flat(quoted[1])}\nthe tool prints:\n  ${flat(stdout).slice(-200)}`,
    );

    // And nowhere may the page still promise a row estimate for that mode.
    assert.doesNotMatch(
      flat(page),
      /annotations-only[^.]{0,120}estimate is 0 rows/u,
      'the reference still says --annotations-only estimates 0 rows',
    );
  });

  it('states the fallback record placement the same way on every page', async () => {
    /*
      A record whose timekeeping TAL is unreadable is placed at `origin + index *
      recordDuration`, where the origin comes from the first record that does state a time.
      api.md said exactly that, and spelled out why: "not at `index * recordDuration`, which
      silently assumes the recording begins at zero". edf-plus-annotations.md then said
      `index * record_duration` — the very form api.md warns against — which puts the record
      at the wrong instant on every recording whose first record says anything but `+0`.

      Anchored on the claim rather than on every appearance of the arithmetic. Both pages also
      name the bare form in order to reject it, and a check that flagged those would need a
      phrase blacklist that grows with the prose, which is the kind of test people delete.
    */
    const pages = ['website/content/edf-plus-annotations.md', 'website/content/api.md'];
    for (const page of pages) {
      const text = (await read(page)).replace(/\s+/gu, ' ');
      // The origin-aware form has to be on the page at all.
      assert.match(
        text,
        /origin \+ (?:record_)?index \* record[_ ]?[Dd]uration/u,
        `${page} no longer gives the origin-aware placement formula`,
      );
    }

    /*
      And the sentence that states the fallback has to be the origin-aware one. This is the
      sentence that was wrong: "The affected record is timed as if it were contiguous with
      the start of the recording, at `index * record_duration`".
    */
    const annotations = (await read(pages[0])).replace(/\s+/gu, ' ');
    const fallback = /timed as if it were contiguous[^.]*\./u.exec(annotations);
    assert.ok(fallback, `${pages[0]} no longer describes the fallback placement`);
    assert.match(
      fallback[0],
      /origin/u,
      `the fallback sentence gives a formula with no origin: ${fallback[0]}`,
    );
  });

  it('lists no parser error among the usage errors', async () => {
    /*
      The usage-errors table opens "They exit **2** rather than 1, so a script can tell 'you
      asked for something impossible' apart from 'this recording is broken'" — and then listed
      "the recording changed size while it was being read", which exits 1. That message comes
      from `changedWhileReading` in the parser, as an EdfError with code UNREADABLE, and the
      same page's UNREADABLE section describes it with the right code. One page, two answers,
      about the one thing a script branches on.

      Checked structurally rather than by running each row: a usage error is raised by the CLI
      or the planner, never by the parser, so no example message in that table may be a string
      the parser produces. That is the property the wrong row broke, and it needs no repro for
      a table that will keep growing.
    */
    const page = await read('website/content/warnings-and-errors.md');
    const table = /## Usage errors\n([\s\S]*?)\n## /u.exec(page);
    assert.ok(table, 'the usage errors section is gone');
    const examples = [...table[1].matchAll(/^\| [^|]+\| `([^`]+)` \|$/gmu)].map((m) => m[1]);
    assert.ok(examples.length > 5, `expected the table's messages, found ${examples.length}`);

    const parser = (
      await Promise.all(
        (await readdir(path.join(ROOT, 'src/edf'))).map((name) => read(path.join('src/edf', name))),
      )
    ).join('\n');

    for (const example of examples) {
      /*
        Match on the longest run of plain words in the example, since every message carries
        interpolated values — byte counts, record numbers, the user's own text — that no
        source string contains. Four words is long enough that a coincidence is not credible
        and short enough that every row has one.
      */
      const phrases = (example.match(/[a-z][a-z ]{15,}[a-z]/gu) ?? [])
        .map((phrase) => phrase.trim())
        .filter((phrase) => phrase.split(' ').length >= 4);
      for (const phrase of phrases) {
        assert.ok(
          !parser.includes(phrase),
          `a usage error quotes the parser, which exits 1, not 2: "${phrase}"`,
        );
      }
    }
  });

  it('counts the fields it says a function returns', async () => {
    /*
      api.md: "returns every event in the file, the start time each record declares, and three
      counts of what could not be decoded" — and then names four. 0.5.58 added the fourth to
      the list and left the number, which is the mistake 0.5.62 fixed one page over, on a
      sentence a reader checks against the list in the same breath.

      Counted from the source's own return type, so the page has to agree with the function
      rather than with itself.
    */
    const source = await read('src/edf/reader.ts');
    const block = /readAnnotations\(\): Promise<\{([\s\S]*?)\n  \}> \{/u.exec(source);
    assert.ok(block, 'readAnnotations no longer declares its return type inline');
    const counts = [...block[1].matchAll(/^\s*(\w+): number;/gmu)].map((m) => m[1]);
    assert.ok(counts.length >= 3, `expected the counts, found ${counts.join(', ')}`);

    const words = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight'];
    const page = (await read('website/content/api.md')).replace(/\s+/gu, ' ');
    const claim = /and (\w+) counts of what could not be decoded/u.exec(page);
    assert.ok(claim, 'api.md no longer says how many counts readAnnotations returns');
    assert.equal(
      claim[1],
      words[counts.length],
      `readAnnotations returns ${counts.length} counts (${counts.join(', ')}), the page says ${claim[1]}`,
    );
    // And every one of them is named, since the number is only useful with the list.
    for (const name of counts) {
      assert.ok(page.includes(name), `api.md does not name ${name}`);
    }
  });

  it('counts the conditions it says a diagnostic covers', async () => {
    /*
      The warnings page opens ANNOTATION_DECODE_FAILED with "This code covers three
      conditions" and then lists them in bold. 0.5.55 added a fourth and 0.5.58 a fifth, and
      the sentence still said three — a number a reader can check against the list directly
      below it, which is exactly the kind of claim this file exists to hold.

      Counted from the page's own headings rather than from the source: what the sentence
      promises is that the list under it is complete, and the list is the thing on the page.
    */
    const page = await read('website/content/warnings-and-errors.md');
    const words = { two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9 };
    // Split into sections first: a claim belongs to the heading above it, and a regex
    // spanning `###` boundaries reads one section's sentence against another's list.
    const sections = page.split(/^### /mu).slice(1);
    let checked = 0;
    for (const section of sections) {
      const code = section.slice(0, section.indexOf('\n')).trim();
      // And one piece of advice each: EMPTY_RATE_WINDOW once carried EMPTY_WINDOW's as a second.
      assert.ok((section.match(/^\*\*What to do\.\*\*/gmu) ?? []).length <= 1,
        `${code} has more than one "What to do"`);
      const claim = /This code covers (\w+) conditions/u.exec(section);
      if (!claim) continue;
      checked++;
      // Each condition is a bold lead-in of its own. The page's standard headings —
      // cause, behaviour, advice — are not conditions and do not count.
      const conditions = [...section.matchAll(/^\*\*(?!What to do|Cause|What edf2csv does)/gmu)];
      assert.equal(
        conditions.length,
        words[claim[1]],
        `${code} says it covers ${claim[1]} conditions and lists ${conditions.length}`,
      );
    }
    assert.ok(checked > 0, 'no section states how many conditions it covers');
  });

  it('documents the fields readAnnotations actually returns', async () => {
    /*
      The names it exports are checked below; the shape of what they return was not, and the
      signature on the page had been missing `malformedTimekeeping` since 0.4.42 added it.
      0.5.55 added a third count and would have left the same gap. Someone destructuring
      from the documented signature gets `undefined` for a count that exists, which reads as
      "nothing was wrong with this file".

      Called for real rather than matched against the source, because what a caller can
      destructure is what the object has at runtime.
    */
    const api = await import(path.join(ROOT, 'dist/index.js'));
    const file = await api.EdfFile.open(path.join(ROOT, 'test/fixtures/generated/annotations.edf'));
    let returned;
    let event;
    try {
      const result = await file.readAnnotations();
      returned = Object.keys(result).sort();
      event = Object.keys(result.annotations[0]).sort();
    } finally {
      await file.close();
    }

    const page = await read('website/content/api.md');
    const block = /readAnnotations\(\): Promise<\{([^}]*)\}>/u.exec(page);
    assert.ok(block, 'api.md no longer shows the readAnnotations signature');
    const documented = [...block[1].matchAll(/^\s*(\w+):/gmu)].map((m) => m[1]).sort();
    assert.deepEqual(documented, returned, 'api.md lists different fields than it returns');

    const shape = /interface Annotation \{([^}]*)\}/u.exec(page);
    assert.ok(shape, 'api.md no longer shows the Annotation interface');
    const fields = [...shape[1].matchAll(/^\s*(\w+):/gmu)].map((m) => m[1]).sort();
    assert.deepEqual(fields, event, 'api.md lists different fields than an Annotation has');
  });

  it('documents every name the package exports', async () => {
    /*
      `formatWallClock` was exported and undocumented, which mattered more than a missing
      line: it is the function that writes a recording's start time without a timezone, and
      the trap it exists to avoid — `toISOString()` appending a Z and asserting UTC on digits
      the format never assigned a zone to — is one a caller falls into precisely because they
      did not know there was an alternative.
    */
    const api = await import(path.join(ROOT, 'dist/index.js'));
    const page = await read('website/content/api.md');
    const missing = Object.keys(api).filter((name) => !page.includes(name));
    assert.deepEqual(missing, [], `api.md does not mention: ${missing.join(', ')}`);

    /*
      And the members of the classes, not only the class names.

      `EdfFile` is one entry in that list, so satisfying the check above says nothing about its
      twenty-two members — which is how `sha256()` and `modifiedAtOpenMs` stayed undocumented
      until 0.6.35 and 0.6.36. Both are public, both carry a rule a caller cannot guess, and
      neither appeared on the page in any form.

      Read off the prototype rather than the `.d.ts`, so it follows the shipped object.
    */
    for (const [name, value] of Object.entries(api)) {
      if (typeof value !== 'function' || !/^[A-Z]/u.test(name)) continue;
      const members = [
        ...Object.getOwnPropertyNames(value.prototype),
        ...Object.getOwnPropertyNames(value),
      ].filter((m) => !['constructor', 'prototype', 'length', 'name'].includes(m) && !m.startsWith('#'));
      const undocumented = members.filter((m) => !page.includes(m));
      assert.deepEqual(undocumented, [], `api.md never mentions ${name}.${undocumented.join(`, ${name}.`)}`);
    }
  });

  it('packs a tarball that holds the code it says it does', async () => {
    /*
      `npm pack` on a clean checkout produced a four-file tarball with no `dist/` in it — no
      bin, nothing importable — and reported success. `prepublishOnly` builds, but it runs
      only for `npm publish`; `npm pack` and an install from a git URL both went round it.
      Published versions were fine, which is exactly why it could sit there.

      Checked from the file list rather than by packing, which would mean running a build
      inside the test suite: `files` says what ships and `bin`/`exports`/`types` say what has
      to be in it, and `prepare` is what guarantees the second exists when the first is read.
    */
    const manifest = JSON.parse(await read('package.json'));
    /*
      `prepare`, not `prepack`.

      `prepack` builds for `npm pack` and `npm publish` and for nothing else. npm runs
      `prepare` for those too, and also when the package is installed from a git URL or from
      a checkout — the two cases `prepack` left with no build at all, so `npm i
      github:tayal-sarthak/edf2csv` installed a package whose `bin` pointed at a dist/cli.js
      that was never written. `prepare` covers every case `prepack` did and those as well.
    */
    assert.ok(
      /(^|&&\s*)npm run build/u.test(manifest.scripts.prepare ?? ''),
      'prepare must build, or a git install ships a bin pointing at nothing',
    );

    // Everything the manifest points at has to be under something `files` includes.
    const shipped = manifest.files ?? [];
    const targets = [
      manifest.types,
      ...Object.values(manifest.bin ?? {}),
      ...Object.values(manifest.exports ?? {}).flatMap((entry) =>
        typeof entry === 'string' ? [entry] : Object.values(entry),
      ),
      // package.json is in every tarball whatever `files` says, so exporting it is not a
      // claim about `files`.
    ].filter((target) => typeof target === 'string' && !target.endsWith('package.json'));
    assert.ok(targets.length >= 2, `nothing to check: ${JSON.stringify(targets)}`);
    for (const target of targets) {
      const relative = target.replace(/^\.\//u, '');
      assert.ok(
        shipped.some((entry) => relative === entry || relative.startsWith(`${entry}/`)),
        `${target} is not under any entry of "files": ${JSON.stringify(shipped)}`,
      );
      await assert.doesNotReject(
        () => readFile(path.join(ROOT, relative)),
        `${target} does not exist`,
      );
    }
  });

  it('tracks nothing at the top level that nobody put there on purpose', async (t) => {
    /*
      0.5.30's own commit — the one that fixed `npm pack` shipping no code — also committed a
      directory called `undefined`: ten files of conversion output from a command whose `--out`
      had been built from a shell variable that wasn't set. It sat in the repository for eighty
      versions. `files` keeps it out of the tarball, so nobody installing from npm ever saw it;
      anyone cloning the repository or installing from a git URL got it.

      `git add -A` is how a batch of edits gets committed here, and it is exactly what sweeps up
      a directory like that. So the list of top-level things this repository tracks is written
      down, and a new one has to be added here deliberately.

      Skipped rather than failed where git isn't available or this isn't a checkout — an
      extracted tarball is a legitimate place to run the suite from. Skipped through `t.skip`
      and not through a bare `return`, which the runner counts as a pass: this is a guard
      written as `catch { return; }` rather than as `if (…) return;`, and both end a test the
      same way.
    */
    let tracked;
    try {
      const { stdout } = await run('git', ['ls-files', '-z'], { cwd: ROOT });
      tracked = stdout.split('\0').filter(Boolean);
    } catch {
      t.skip('git said nothing, so this is not a checkout');
      return;
    }
    assert.ok(tracked.length > 20, `not a checkout, or git said nothing: ${tracked.length} files`);

    /*
      And the file that decides what a checkout looks like, which names its own failure.

      `.gitattributes` normalises everything to LF — `* text=auto eol=lf` — and says why: this
      project claims Windows support, Git for Windows turns `core.autocrlf` on by default, and
      the suite is largely a comparison between text it generates (always LF) and text read
      back out of committed files. Its second rule exists for the consequence: "Binary, so git
      neither normalises them nor tries to diff them as text ... a checked-in sample would be
      silently corrupted by the rule above."

      Silently is the word. A `.png` or a `.woff2` committed without a `binary` attribute is
      rewritten on checkout by whoever clones it, and the first sign is an image that will not
      decode on somebody else's machine. Four binaries are committed today and all four are
      covered; nothing checked that, and nothing checked the next one.

      The same paragraph cites tsconfig as agreeing with it — "which is also what tsconfig's
      `"newLine": "lf"` already asks of the compiler's output" — so that is read too.
    */
    const binaries = tracked.filter((file) => /\.(?:png|jpe?g|gif|ico|woff2?|ttf|otf|pdf|zip|gz|edf|bdf)$/iu.test(file));
    assert.ok(binaries.length >= 3, `only ${binaries.length} committed binaries were found`);
    const unguarded = [];
    for (const file of binaries) {
      const { stdout: attr } = await run('git', ['check-attr', 'binary', '--', file], { cwd: ROOT });
      if (!attr.trim().endsWith(': set')) unguarded.push(file);
    }
    assert.deepEqual(unguarded, [],
      `committed and not marked binary, so a checkout rewrites them: ${unguarded.join(', ')}`);

    const attributes = await read('.gitattributes');
    assert.match(attributes, /\* text=auto eol=lf/u, '.gitattributes no longer normalises to LF');
    const cited = /tsconfig's `"newLine": "([a-z]+)"`/u.exec(attributes);
    assert.ok(cited, '.gitattributes no longer cites tsconfig for the same rule');
    assert.match(await read('tsconfig.json'), new RegExp(`"newLine":\\s*"${cited[1]}"`, 'u'),
      `.gitattributes says tsconfig asks for ${cited[1]} output and it does not`);

    const expected = new Set([
      '.gitattributes', '.github', '.gitignore', 'CITATION.cff', 'CONTRIBUTING.md', 'LICENSE',
      'README.md', 'SECURITY.md', 'docs', 'package-lock.json', 'package.json', 'src', 'test',
      'tsconfig.json', 'vercel.json', 'website',
    ]);
    const top = [...new Set(tracked.map((file) => file.split('/')[0]))].sort();
    const strays = top.filter((entry) => !expected.has(entry));
    assert.deepEqual(strays, [], `committed by accident, or new and not listed here: ${strays}`);

    /*
      And the ones that are about to be, which is the state this check could never see.

      `git ls-files` lists what is tracked, so a stray is invisible here until something stages
      it — and the thing that stages it is `git add -A` in the release script, one line before
      the commit. The suite has already run by then. That is not a hypothetical ordering: a
      malformed `sed` in a probe wrote an 88-byte fragment of SECURITY.md into a file called
      `arnings-and-errors#formula-label#` at the top of this repository, the local suite passed
      over it because nothing had staged it, the release swept it in, and CI was the first thing
      to say so — after the tag was cut and pushed. 0.5.30 committed a directory called
      `undefined` the same way and it sat here for eighty versions.

      So the same list is held against what is untracked and not ignored. `--others
      --exclude-standard` is what a `git add -A` is about to add, which makes this the check
      running before the commit rather than after it. The agent scratch directory used to be
      kept out of that set by a pathspec in the release script; it is in `.gitignore` now, so
      `--exclude-standard` covers it and the two halves cannot disagree about which files a
      release includes.
    */
    const { stdout: loose } = await run(
      'git',
      ['ls-files', '-z', '--others', '--exclude-standard'],
      { cwd: ROOT },
    );
    const arriving = [...new Set(loose.split('\0').filter(Boolean).map((f) => f.split('/')[0]))]
      .filter((entry) => !expected.has(entry))
      .sort();
    assert.deepEqual(arriving, [],
      `not ignored and not listed here, so the next \`git add -A\` commits it: ${arriving}`);
  });

  it('ships source maps that resolve to something', async () => {
    /*
      Every .js.map names `../src/*.ts` as its source, and `src` is not in package.json's
      `files` — so once installed, a stack frame inside edf2csv followed a map to a file that
      is not there. The maps were shipped and useless.

      `inlineSources` puts the TypeScript into the map itself, which a debugger prefers over
      fetching the path, so the frame lands on the line that produced it without shipping a
      second copy of the tree as separate files. It costs about 90 kB packed.
    */
    const { readdir } = await import('node:fs/promises');

    const { files } = JSON.parse(await read('package.json'));
    assert.ok(!files.includes('src'), 'if src ships, the maps can point at it instead');

    const emitted = (await readdir(path.join(ROOT, 'dist'))).filter((n) => n.endsWith('.js.map'));
    assert.ok(emitted.length > 0, 'no source maps were built');

    for (const name of emitted) {
      const map = JSON.parse(await read(path.join('dist', name)));
      assert.ok(
        Array.isArray(map.sourcesContent) && map.sourcesContent.every((c) => typeof c === 'string' && c.length > 0),
        `${name} names ${map.sources?.join(', ')} but carries no sources, and the package ships neither`,
      );
    }

    /*
      And no declaration maps at all, for the same reason and one difference: TypeScript has
      no `inlineSources` for them. Every `.d.ts.map` shipped said `"sources":
      ["../src/index.ts"]` with no `sourcesContent`, so "Go to Definition" in a consumer's
      editor followed it to a path the package does not contain. Without the map the same
      jump lands in the `.d.ts`, which is accurate and present.
    */
    const declarations = await readdir(path.join(ROOT, 'dist'), { recursive: true });
    assert.deepEqual(
      declarations.filter((name) => String(name).endsWith('.d.ts.map')),
      [],
      'a declaration map can only point at source this package does not ship',
    );
    assert.ok(
      declarations.some((name) => String(name).endsWith('.d.ts')),
      'the declarations themselves must still be there',
    );
  });

  it('shows a metadata.json with the keys a conversion actually writes', async () => {
    /*
      output-files.md prints a whole metadata.json as its explanation of the format, and that
      transcript is what someone reads before writing code against it. A key added to the
      record and not to the page reads as a key that does not exist; one removed reads as a
      key they can rely on. api.md had exactly that happen to its `window` object, which lost
      two fields for several versions before anyone noticed.

      The shape is checked here, against a discontinuous fixture chosen because it fills every
      part of the record. The values are checked by the test below, against the recording the
      sample actually names — which this comment said was "not in this repository" for as long
      as it has been, and while it said so the sample drifted into a description of a different
      file altogether.
    */
    /*
      And no page states a version inside one of those samples.

      output-files.md's transcript said `"version": "0.2.0"` while the package was at 0.6.127 —
      125 releases, on the document the comment above calls "what someone reads before writing
      code against it". The keys were guarded and the values in them were not, so it sat there.
      A sample cannot state a release without going stale on the next one, and there is nothing
      here for it to say: `"..."` is what the landing page's copy of the same object has always
      shown, and it is honest at every version.
    */
    for (const page of await readdir(path.join(ROOT, 'website/content'))) {
      if (!page.endsWith('.md')) continue;
      const text = await read(path.join('website/content', page));
      const stated = [...text.matchAll(/"name":\s*"edf2csv",?\s*"?\n?\s*"version":\s*"([^"]*)"/gu)];
      for (const [, version] of stated) {
        assert.equal(version, '...', `${page} states a version inside a tool object: ${version}`);
      }
      // Nor in a command or a sentence that names one. The FAQ's pinning example was
      // `npx edf2csv@0.2.0`, so pasting it pinned a release from months before, and its methods
      // sentence had a paper cite that release too.
      const pinned = text.match(/\bedf2csv(?:@| )\d+\.\d+\.\d+\b/gu);
      assert.equal(pinned, null, `${page} states a release where any version is meant: ${pinned}`);
    }

    const { mkdtemp, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');

    const base = await mkdtemp(path.join(tmpdir(), 'edf2csv-metadata-'));
    let real;
    try {
      const out = path.join(base, 'out');
      // Chosen to populate every part of the record the page shows: a discontinuous
      // recording raises a diagnostic, so `notes` is not empty, and carries annotations, so
      // `annotations_written` and the annotations file are both real. An empty array cannot
      // say what its entries look like, and that is the half of the shape worth checking.
      await run(process.execPath, [
        CLI, path.join(ROOT, 'test/fixtures/generated/discontinuous.edf'),
        '--out', out, '--checksum', '--quiet',
      ]);
      // readFile directly: `read` is relative to the repository root, and this is not.
      real = JSON.parse(await readFile(path.join(out, 'metadata.json'), 'utf8'));
    } finally {
      await rm(base, { recursive: true, force: true });
    }

    const page = await read('website/content/output-files.md');
    const block = /```json\n(\{[\s\S]*?\n\})\n```/u.exec(page);
    assert.ok(block, 'the metadata.json sample is gone from output-files.md');
    const documented = JSON.parse(block[1]);

    assert.deepEqual(
      shapeOf(documented),
      shapeOf(real),
      'the metadata.json in output-files.md no longer has the keys a conversion writes',
    );
  });

  it('reads fields that exist in the shell recipes it prints', async () => {
    /*
      Nine `jq` programs across cli-reference and recipes pull values out of this tool's own
      JSON by name: `.output_dir`, `.files[].rows`, `.estimate.rows`, `.source.sha256`,
      `[.warnings[].code]`. They are the documented way to use `--json` for anything — count
      the rows written, turn a folder into a table, fail a build on a particular warning.

      Nothing read any of them, and the way jq fails is the reason that matters. A path that
      does not exist is not an error: jq emits `null` and carries on. Rename a field and the
      survey recipe keeps printing one line per recording with a column of nulls in it, and
      the two guard recipes — `index("RECORD_COUNT_MISMATCH")`, `index("DISCONTINUOUS") | not`
      — stop matching anything and start passing every recording, which is the direction a
      CI gate must never fail in.

      Each program is resolved against the document it is actually piped from, decided by the
      command it sits in rather than the block: one block in cli-reference writes `--info` to
      a file and then feeds `--json` to jq, so reading the block would check the second
      program against the wrong document.

      Names rather than whole paths. jq rebinds `.` inside `map`, `select` and `\(...)`, so
      `.sampling_rate_hz` in `map(.sampling_rate_hz)` is a channel's field and not the root's;
      following that properly means interpreting jq. A field that exists nowhere in the
      document is the drift worth catching, and it is caught either way.

      `mixed-rates.edf` because all three documents have to be populated: it raises
      MIXED_SAMPLING_RATES under `--info` and under conversion, and leaves a note in
      `metadata.json`, so `.warnings[].code` and `.notes[].code` have an element to be a
      field of. An empty array cannot say what its entries look like.
    */
    const { mkdtemp, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const base = await mkdtemp(path.join(tmpdir(), 'edf2csv-jq-'));
    let docs;
    try {
      const recording = path.join(ROOT, 'test/fixtures/generated/mixed-rates.edf');
      const out = path.join(base, 'out');
      const info = JSON.parse(
        (await run(process.execPath, [CLI, recording, '--info', '--json'])).stdout,
      );
      const summary = JSON.parse(
        (await run(process.execPath, [CLI, recording, '--out', out, '--json', '--quiet'])).stdout,
      );
      const metadata = JSON.parse(await readFile(path.join(out, 'metadata.json'), 'utf8'));
      assert.ok(info.warnings.length && summary.warnings.length && metadata.notes.length,
        'the recording these are read from no longer populates every list the recipes index');
      const keysOf = (node, into = new Set()) => {
        if (Array.isArray(node)) for (const item of node) keysOf(item, into);
        else if (node && typeof node === 'object') {
          for (const [key, value] of Object.entries(node)) {
            into.add(key);
            keysOf(value, into);
          }
        }
        return into;
      };
      docs = { info: keysOf(info), summary: keysOf(summary), metadata: keysOf(metadata) };
    } finally {
      await rm(base, { recursive: true, force: true });
    }

    const invented = [];
    let programs = 0;
    let fields = 0;
    for (const page of ['cli-reference.md', 'recipes.md']) {
      const text = await read(path.join('website/content', page));
      for (const [, block] of text.matchAll(/```bash\n([\s\S]*?)```/gu)) {
        for (const hit of block.matchAll(/\bjq\b[^'\n]*'([\s\S]*?)'/gu)) {
          const before = block.lastIndexOf('\n\n', hit.index);
          const after = block.indexOf('\n\n', hit.index);
          const command = block.slice(before + 1, after === -1 ? block.length : after);
          const kind = /metadata\.json/u.test(command) ? 'metadata'
            : /--info/u.test(command) ? 'info' : 'summary';
          programs++;
          for (const [, name] of hit[1].matchAll(/\.([a-z_][a-z0-9_]*)/gu)) {
            fields++;
            if (docs[kind].has(name)) continue;
            invented.push(`${page}: a jq recipe reads .${name} out of the ${kind} document, ` +
              'which has no field by that name');
          }
        }
      }
    }
    assert.ok(programs >= 8, `only ${programs} jq recipes were found to check`);
    assert.ok(fields >= 35, `only ${fields} field reads were resolved`);
    assert.deepEqual(invented, [], invented.join('\n'));
  });

  it('batches the recording it describes the way it says it does', async () => {
    /*
      "The final batch is usually short — the 18.7 MB recording this page reads gives two 8 MB
      batches and a 2.7 MB one" is the sentence that explains why a stale view ends up a seam
      between two batches rather than simply the last one. It is the whole reason the section
      exists, and three numbers about a specific recording at the default read budget.

      Nothing produced any of them. The test that pins the reused-buffer contract uses a
      different recording at `chunkBytes: 5000`, on purpose — it wants a short tail and does not
      care where — so raising `DEFAULT_CHUNK_BYTES` to 16 MB would give this recording two
      batches, leave the page describing three, and pass.
    */
    const page = await read('website/content/api.md');
    const stated = /the ([\d.]+) MB recording this page reads gives (\w+) ([\d.]+) MB batches and a ([\d.]+) MB one/u.exec(page);
    assert.ok(stated, 'the page no longer describes how that recording batches');
    const words = { two: 2, three: 3, four: 4 };
    const [, statedSize, fullCount, fullSize, tailSize] = stated;

    const work = await mkdtemp(path.join(tmpdir(), 'edf2csv-batches-'));
    try {
      const { writeSleepStudy } = await import(path.join(ROOT, 'test/fixtures/sleep-study.mjs'));
      const recording = writeSleepStudy(path.join(work, 'sleep-study.edf'));
      const { EdfFile } = await import(path.join(ROOT, 'dist/index.js'));

      const bytes = (await stat(recording)).size;
      assert.equal(
        (bytes / 1024 ** 2).toFixed(1),
        Number(statedSize).toFixed(1),
        `the page calls it a ${statedSize} MB recording`,
      );

      const file = await EdfFile.open(recording);
      const sizes = [];
      // The default budget, which is the thing the sentence is about.
      for await (const batch of file.readRecords()) sizes.push(batch.data.length);
      await file.close();

      const full = words[fullCount];
      assert.ok(full, `"${fullCount}" is not a count this test can read`);
      assert.equal(sizes.length, full + 1, `the page says ${fullCount} full batches and a tail`);
      for (const size of sizes.slice(0, full)) {
        assert.equal(
          (size / 1024 ** 2).toFixed(2),
          Number(fullSize).toFixed(2),
          `the page says the full batches are ${fullSize} MB`,
        );
      }
      assert.equal(
        (sizes[sizes.length - 1] / 1024 ** 2).toFixed(1),
        Number(tailSize).toFixed(1),
        `the page says the tail is ${tailSize} MB`,
      );
      assert.ok(sizes[sizes.length - 1] < sizes[0], 'and that the tail is the short one');
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  });

  it('reads the dates its own table says it reads', async () => {
    /*
      "85 to 99 mean 1985 to 1999, and 00 to 84 mean 2000 to 2084" is the most-quoted rule about
      this format, and edf-format prints a table of three worked examples under it. Nothing ran
      them.

      Half the rule was exercised by nothing at all. Every assertion on a parsed year was on a
      date below 85 — `05.06.09` is 2009 — so moving the pivot to 86, or the base to 1901,
      leaves the whole suite green while `01.01.85` reads as 1986-01-01 against a page that says
      1985. The 1900s branch is the one that only fires on the oldest recordings there are,
      which are exactly the files nobody has to hand to notice.

      Read out of the page rather than written here, so a worked example added to it is run.
    */
    const { parseHeader } = await import(path.join(ROOT, 'dist/index.js'));
    const { writeEdf } = await import(path.join(ROOT, 'test/fixtures/edf-writer.mjs'));
    const work = await mkdtemp(path.join(tmpdir(), 'edf2csv-century-'));

    // A plain EDF, so the rule alone decides: an EDF+ Startdate would settle it instead.
    const parsed = async (raw) => {
      const at = path.join(work, `${raw.replaceAll('.', '')}.edf`);
      writeEdf({
        path: at, startDate: raw, startTime: '00.00.00', numRecords: 1, recordDuration: 1,
        signals: [
          { label: 'ch', dimension: 'uV', physMin: -1, physMax: 1, digMin: -1, digMax: 1,
            samplesPerRecord: 2, gen: () => 0 },
        ],
      });
      const { header } = parseHeader(await readFile(at), 1024);
      return header.startDateTime;
    };

    try {
      const page = await read('website/content/edf-format.md');
      const worked = [...page.matchAll(/^(\d{2}\.\d{2}\.\d{2}) {2}-> {2}(\d{4}-\d{2}-\d{2})$/gmu)];
      assert.ok(worked.length >= 3, `expected the worked dates, found ${worked.length}`);
      for (const [, raw, expected] of worked) {
        const read1 = await parsed(raw);
        assert.equal(read1?.toISOString().slice(0, 10), expected, `the page says ${raw} is ${expected}`);
      }

      // And the pivot itself, from the sentence above the table.
      const rule = /\*\*(\d+) to (\d+) mean (\d{4}) to (\d{4}), and (\d+) to (\d+) mean (\d{4}) to (\d{4})\*\*/u.exec(page);
      assert.ok(rule, 'the page no longer states the century rule');
      const [, lowFrom, , lowYear, , , highTo, , highYear] = rule;
      assert.equal(
        (await parsed(`01.01.${lowFrom}`))?.getUTCFullYear(),
        Number(lowYear),
        `the page says ${lowFrom} is ${lowYear}`,
      );
      assert.equal(
        (await parsed(`01.01.${highTo}`))?.getUTCFullYear(),
        Number(highYear),
        `the page says ${highTo} is ${highYear}`,
      );
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  });

  it('accepts exactly the time units it says it accepts, each worth what it is called', async () => {
    /*
      Sixteen spellings of four units, and the reference lists all sixteen. The tool's own
      message named four of them — "Use h, m, s, or ms" — and nothing checked any of the
      values. `hrs: 3600` is a number in a table: set it to 360 and `--start 2hrs` converts
      from twelve minutes in, the reference is wrong, and the whole suite is green. A window
      that is quietly the wrong length is the mistake this option may not make.

      Both directions on the list, and the value derived from the name rather than read out of
      the table, so the table is checked against what its own keys mean.
    */
    const { UNIT_SECONDS } = await import(path.join(ROOT, 'dist/convert/time-range.js'));
    const { parseTimeSpec } = await import(path.join(ROOT, 'dist/index.js'));

    const page = await read('website/content/cli-reference.md');
    const sentence = /Recognised units are ([^\n]*?)\. Note that/u.exec(page);
    assert.ok(sentence, 'the reference no longer lists the units');
    const listed = [...sentence[1].matchAll(/`([a-z]+)`/gu)].map((m) => m[1]);
    assert.deepEqual(
      listed.filter((unit) => !(unit in UNIT_SECONDS)),
      [],
      'the reference lists a unit the parser does not take',
    );
    assert.deepEqual(
      Object.keys(UNIT_SECONDS).filter((unit) => !listed.includes(unit)),
      [],
      'the parser takes a unit the reference does not list',
    );

    // What one of each is worth, from the spelling: ms before m, since it starts with one.
    const worth = (unit) => {
      if (unit === 'ms') return 0.001;
      if (unit.startsWith('h')) return 3600;
      if (unit.startsWith('m')) return 60;
      if (unit.startsWith('s')) return 1;
      return null;
    };
    for (const unit of Object.keys(UNIT_SECONDS)) {
      const expected = worth(unit);
      assert.ok(expected !== null, `"${unit}" is not a spelling of any unit this checks`);
      assert.equal(UNIT_SECONDS[unit], expected, `"${unit}" is worth ${UNIT_SECONDS[unit]}s`);
      assert.equal(parseTimeSpec(`2${unit}`, '--start'), 2 * expected, `--start 2${unit}`);
    }

    // And the message a mistyped unit gets, which named four of the sixteen.
    assert.throws(
      () => parseTimeSpec('5x', '--start'),
      (error) => /Use h, m, s or ms, or their long forms/u.test(error.message),
      'the unknown-unit message no longer points at the long forms',
    );
  });

  it('gives every fatal parser error something to do about it', async () => {
    /*
      `EdfError` takes a hint and `formatDiagnostics` prints it on the indented line under the
      message. Six of the twenty-one raisings did not pass one, and they were not the obscure
      six: an empty numeric header field is what a truncated download leaves behind, and a
      fractional one is what a byte-shifted read finds — both said what the field was and
      stopped, while the third raising of the same code, one branch away, said what that
      usually means.

      Fixed by hand twice before this: `#UNREADABLE_HINT` in 0.7.x, when `Cannot read
      "rec.edf": no such file` was "the only member of its family with nothing indented under
      it" — a claim that was not true, since two more members of that same family had nothing
      either — and `BAD_FIELD_HINT` in 0.7.259 for three of the four raisings of
      `BAD_HEADER_FIELD`. This asks it of the whole tree instead.

      Quotes are skipped whole rather than parsed, so an apostrophe in a message and a comma
      inside a `${...}` are both invisible to the count. That holds while no template literal
      here nests another backtick string, which is asserted below rather than assumed.

      A trailing comma separates nothing, and a comment is not an argument. Counting the
      trailing comma gave every raising written across several lines — which is every one
      whose message is long enough to need them — one argument it does not have; a prose
      comma inside a block comment between two arguments gave another. Together they passed this on
      six of the twenty-one while reporting none: both file-too-small raisings, a signal
      count of zero, a record duration of zero, and a file whose every channel declares no
      samples. Those are the first errors anyone meets pointing this at something that is not
      an EDF recording, and the check written to find exactly that shape agreed each of them
      had a hint.
    */
    const files = [];
    const walk = async (dir) => {
      for (const entry of await readdir(path.join(ROOT, dir), { withFileTypes: true })) {
        const relative = `${dir}/${entry.name}`;
        if (entry.isDirectory()) await walk(relative);
        else if (entry.name.endsWith('.ts')) files.push(relative);
      }
    };
    await walk('src');

    /** Top-level arguments of the call whose opening parenthesis is at `open`. */
    const countArguments = (text, open) => {
      let depth = 1;
      let commas = 0;
      let nested = false;
      let lastComma = -1;
      let close = text.length;
      for (let i = open + 1; depth > 0 && i < text.length; i++) {
        const c = text[i];
        if (c === "'" || c === '"' || c === '`') {
          const quote = c;
          i++;
          while (i < text.length && text[i] !== quote) {
            if (text[i] === '\\') i++;
            else if (quote === '`' && text[i] === '$' && text[i + 1] === '{') {
              if (text.slice(i, text.indexOf('}', i)).includes('`')) nested = true;
            }
            i++;
          }
          continue;
        }
        if (c === '/' && text[i + 1] === '*') {
          i = text.indexOf('*/', i + 2) + 1;
          continue;
        }
        if (c === '/' && text[i + 1] === '/') {
          i = text.indexOf('\n', i);
          continue;
        }
        if (c === '(' || c === '[' || c === '{') depth++;
        else if (c === ')' || c === ']' || c === '}') {
          depth--;
          if (depth === 0) close = i;
        } else if (c === ',' && depth === 1) {
          commas++;
          lastComma = i;
        }
      }
      // The one before the closing parenthesis is punctuation, not a separator.
      const trailing = lastComma !== -1 && text.slice(lastComma + 1, close).trim() === '';
      return { args: commas + 1 - (trailing ? 1 : 0), nested };
    };

    const hintless = [];
    let raisings = 0;
    for (const where of files) {
      const text = await read(where);
      for (let at = text.indexOf('new EdfError('); at !== -1; at = text.indexOf('new EdfError(', at + 1)) {
        raisings++;
        const { args, nested } = countArguments(text, at + 'new EdfError('.length - 1);
        assert.ok(!nested, `${where} nests a backtick inside a template; the scan cannot count it`);
        if (args < 3) hintless.push(`${where}:${text.slice(0, at).split('\n').length}`);
      }
    }
    /*
      Nineteen since 0.8.28, when the two `readRecords` argument checks became `OptionError`s:
      they were about the caller's value rather than the file, and an `EdfError` code says the
      recording is at fault. The floor is here so the scan cannot silently stop finding
      raisings at all, not to pin the number.
    */
    assert.ok(raisings >= 19, `expected the parser's raisings, found ${raisings}`);
    assert.deepEqual(hintless, [], `a fatal error with nothing to do about it: ${hintless.join(', ')}`);
  });

  it('carries none of the bytes it refuses to print, in its own files', async () => {
    /*
      `unprintable.ts` defines the class of characters this tool escapes before anything
      reaches a terminal: control bytes, which drive it, and the bidi overrides, which make it
      display a run right to left until the run closes. Its own docstring carried one — a
      U+202E, written in to demonstrate the reordering — so every line after it in the file
      that defines the class rendered backwards under `cat`, and `less` and `git diff` and a
      code-review page with it. The hazard, in the source that exists to keep it off a screen.

      The changelog had the same byte taken out of it twice, in 0.7.257 and 0.8.0, on the rule
      those entries set: write the name, not the character. `terminal.mjs` had a bare ESC
      inside a regular expression, where `\x1b` reads the same to the engine and does not
      reorder a terminal.

      Tab, newline and carriage return are in the class and are how a text file is written, so
      they come out here. Nothing else does — including in the fixtures directory, since the
      recordings there are generated rather than committed.
    */
    const { unprintableIn } = await import('../dist/format/unprintable.js');
    const skip = new Set(['node_modules', 'dist', 'generated', '.git', 'deleted', '.next']);
    const readable = /\.(ts|tsx|js|jsx|mjs|cjs|md|json|yml|yaml|cff|html|css|txt|sh)$/u;
    const offenders = [];
    /*
      Counted, because an empty list of offenders is also what a walk that visited nothing
      reports. The skip set and the extension list are both easy to widen by accident — `dist`
      and `generated` are in one, and a new source extension is not in the other — and either
      would leave this passing over no files at all, on the check that exists because the file
      defining this class of bytes once carried one.
    */
    let scanned = 0;
    const walk = async (dir) => {
      for (const entry of await readdir(path.join(ROOT, dir), { withFileTypes: true })) {
        if (skip.has(entry.name)) continue;
        const relative = `${dir}/${entry.name}`;
        if (entry.isDirectory()) {
          await walk(relative);
          continue;
        }
        if (!readable.test(entry.name)) continue;
        scanned++;
        const text = await read(relative);
        // Written as text files are; every other member of the class is what this is about.
        const found = unprintableIn(text).filter((c) => !'\t\n\r'.includes(c));
        for (const character of found) {
          const at = text.indexOf(character);
          const line = text.slice(0, at).split('\n').length;
          offenders.push(`${relative}:${line} U+${character.codePointAt(0).toString(16).padStart(4, '0').toUpperCase()}`);
        }
      }
    };
    for (const top of ['src', 'test', 'docs', 'website/content', 'website/src', '.github']) {
      await walk(top);
    }
    for (const file of ['README.md', 'SECURITY.md', 'CONTRIBUTING.md', 'CITATION.cff', 'package.json']) {
      scanned++;
      const text = await read(file);
      const found = unprintableIn(text).filter((c) => !'\t\n\r'.includes(c));
      for (const character of found) {
        offenders.push(`${file} U+${character.codePointAt(0).toString(16).padStart(4, '0').toUpperCase()}`);
      }
    }
    assert.deepEqual(offenders, [], `a byte this tool escapes, written into its own source: ${offenders.join(', ')}`);
    assert.ok(scanned > 40, `this walk reads more than ${scanned} files`);
    // And that the detector still reacts to the byte it is about: the override written into
    // unprintable.ts's own docstring, which is what this check was written for.
    assert.deepEqual(
      unprintableIn(`a docstring with \u202e in it`).filter((c) => !'\t\n\r'.includes(c)),
      ['\u202e'],
      'this check no longer recognises a bidirectional override',
    );
  });

  it('gives every warning something to say about the output too', async () => {
    /*
      The twin of the check above, one severity down. A `Diagnostic` takes a hint and
      `formatDiagnostics` prints it on the indented line under the message; 0.8.4 held every
      `EdfError` to having one, and nothing asked it of the forty-six warnings — of which
      five did not, all of them in the header parser and so all of them raised before a
      sample has been read, which is to say on the `--info` most people run first.

      What each of them was missing is the same half of the answer: what it means for the
      output. `TRAILING_BYTES` said bytes were ignored and not that every complete record was
      converted; `RECORD_COUNT_UNKNOWN` said the header does not know and not where the count
      it used came from; `EMPTY_LABEL` named the column and not that the name is positional.

      Object literals, so the scan finds `code:` and reads out the braces around it, skipping
      strings and comments for the reason the error scan gives.
    */
    const files = [];
    const walk = async (dir) => {
      for (const entry of await readdir(path.join(ROOT, dir), { withFileTypes: true })) {
        const relative = `${dir}/${entry.name}`;
        if (entry.isDirectory()) await walk(relative);
        else if (entry.name.endsWith('.ts')) files.push(relative);
      }
    };
    await walk('src');

    const hintless = [];
    const placeholders = [];
    let raised = 0;
    for (const where of files) {
      const text = await read(where);
      for (let at = text.indexOf("code: '"); at !== -1; at = text.indexOf("code: '", at + 1)) {
        raised++;
        let depth = 0;
        let open = -1;
        for (let i = at; i >= 0; i--) {
          if (text[i] === '}') depth++;
          else if (text[i] === '{') {
            if (depth === 0) {
              open = i;
              break;
            }
            depth--;
          }
        }
        let d = 1;
        let i = open + 1;
        for (; d > 0 && i < text.length; i++) {
          const c = text[i];
          if (c === '/' && text[i + 1] === '*') {
            i = text.indexOf('*/', i + 2) + 1;
            continue;
          }
          if (c === '/' && text[i + 1] === '/') {
            i = text.indexOf('\n', i);
            continue;
          }
          if (c === "'" || c === '"' || c === '`') {
            const quote = c;
            i++;
            while (i < text.length && text[i] !== quote) {
              if (text[i] === '\\') i++;
              i++;
            }
            continue;
          }
          if (c === '{' || c === '(' || c === '[') d++;
          else if (c === '}' || c === ')' || c === ']') d--;
        }
        const body = text.slice(open, i);
        const code = /code: '([A-Z_]+)'/u.exec(body)?.[1] ?? '?';
        if (!/(^|[\s,{])hint:/mu.test(body)) {
          hintless.push(`${code} at ${where}:${text.slice(0, at).split('\n').length}`);
        }
        // The same body, asked the other question; see the placeholder check below.
        const said = body.replace(/\/\*[\s\S]*?\*\//gu, '').replace(/\/\/[^\n]*/gu, '');
        const placeholder = /<[a-z][a-z ]*>/u.exec(said);
        if (placeholder) placeholders.push(`${code}: ${placeholder[0]}`);
      }
    }
    assert.ok(raised >= 46, `expected the tool's diagnostics, found ${raised}`);
    assert.deepEqual(hintless, [], `a warning with nothing to say about the output: ${hintless.join(', ')}`);

    /*
      And no hint names a placeholder where it could name the value.

      A hint that offers a command has to offer one that can be typed: 0.7.18 and 0.7.19 went
      through them making sure each could be pasted, and 0.7.x refused `<recording>` outright
      because "pasted, `<recording>` is a redirect". `EMPTY_LABEL` said `--channels
      "#<position>"` under a sentence opening "Signal 0", so the reader was asked to carry the
      number across and put it in themselves — while `NONPRINTABLE_LABEL`, two hundred lines
      away in the same file, writes the position into the same flag.

      Only hints. The usage builder prints `It takes one: --out <dir>.`, which describes what
      the flag wants rather than offering a command, and is the same `<dir>` `--help` uses.
    */
    assert.deepEqual(
      placeholders,
      [],
      `a hint offering a placeholder instead of a value: ${placeholders.join(', ')}`,
    );
  });

  it('never says the same sentence twice in a row', async () => {
    /*
      `edf-plus-annotations.md` carried this paragraph:

          The gap is the difference between them, and is reported again by the EDF+D warning.
          A span *shorter* than the duration is the other way the two can disagree — records
          that overlap, which is what a device does when it re-sends a buffer — and the line
          says `(records overlap in time)` instead, since a recording covering less time than
          its own records account for has no gaps in it at all. A span *shorter* than the
          duration is the other way the two can disagree — records that overlap, which is what
          a device does when it re-sends a buffer — and the line says `(records overlap in
          time)` instead, since a recording covering less time than its own records account
          for has no gaps in it at all.

      Forty-one words, twice, in one paragraph of a published page. Nothing here reads these
      pages as prose, so an edit that pastes a sentence beside itself is invisible to every
      other check: the quotations still matched the tool, the enumerations still matched the
      source, and the counts were still right.

      Within four sentences of each other, which is what a paste looks like. The same sentence
      on two different pages is ordinary — recurring claims are stated where they are needed —
      and the changelog repeats a message deliberately, once before a fix and once after.
    */
    const pages = (await readdir(path.join(ROOT, 'website/content')))
      .filter((f) => f.endsWith('.md'))
      .map((f) => `website/content/${f}`);
    // Nor one that lands between a reason and its "That's why": 0.7.54 put three sentences on encoding
    // there, and the page said the annotations channel stays out of the channel table because
    // "nothing is invented either way" rather than because its bytes are text.
    assert.match((await read('website/content/edf-plus-annotations.md')).replace(/\s+/gu, ' '),
      /text rather than samples, the annotations channel never appears in the channel table/u);
    /*
      Lifted out so the detector can be pointed at something with a known answer.

      What this asserts is an absence, and an absence is what a check that read nothing also
      reports: if the fence-stripping swallowed a page, or the sentence split stopped splitting,
      `repeated` comes back empty and this passes. Which is the failure it exists to prevent —
      "nothing here reads these pages as prose" — arriving in the reader.
    */
    const repeats = (prose) => {
      const sentences = prose
        .split(/(?<=[.!?])\s+/u)
        .map((sentence) => sentence.replace(/\s+/gu, ' ').trim())
        .filter((sentence) => sentence.length >= 45);
      const found = [];
      const seen = new Map();
      for (const [at, sentence] of sentences.entries()) {
        const previous = seen.get(sentence);
        if (previous !== undefined && at - previous <= 4) found.push(sentence);
        seen.set(sentence, at);
      }
      return { found, read: sentences.length };
    };

    const repeated = [];
    let sentencesRead = 0;
    for (const where of [...pages, 'README.md', 'CONTRIBUTING.md', 'SECURITY.md']) {
      // Fenced blocks are output, and output really does repeat a line.
      const prose = (await read(where)).split(/```[\s\S]*?```/gu).join('\n');
      const { found, read: counted } = repeats(prose);
      sentencesRead += counted;
      for (const sentence of found) repeated.push(`${where}: ${sentence.slice(0, 120)}`);
    }
    assert.deepEqual(repeated, [], `a sentence is repeated beside itself:\n${repeated.join('\n')}`);
    /*
      And that there were sentences to read, and that a pasted one is still caught. The
      specimen is the paragraph this check was written for, cut down: forty-one words, twice,
      four sentences apart at most.
    */
    assert.ok(
      sentencesRead > 2000,
      `these pages hold more prose than ${sentencesRead} sentences`,
    );
    const pasted = 'A span shorter than the duration is the other way the two can disagree, '
      + 'and the line says records overlap in time instead. A span shorter than the duration '
      + 'is the other way the two can disagree, and the line says records overlap in time '
      + 'instead.';
    assert.equal(repeats(pasted).found.length, 1, 'this check no longer catches a pasted sentence');
  });

  it('describes every rejected value through the one function that formats them', async () => {
    /*
      `describeValue` is "how a rejected value reads in the refusal: numbers bare, everything
      else quoted so its type is visible", and it was pulled into one place in 0.7.247 because
      there were two copies of it. Two refusals never used it at all — the record bounds and
      the chunk size in `readRecords` — so a message refusing a value *for not being a number*
      showed it as one:

          readRecords({ startRecord: '1' })
          startRecord must be a whole record index, got 1.

      An array came back `got .`, a hole where the value should be; an object came back
      `got [object Object]`, which is the string `assertInputPath`'s docstring names as the
      reason that function exists.

      The command line has its own rule and its own helper: an argv value is always text, so
      `quotedValue` shows its edges with explicit quotation marks — and `--decimals` was the
      one flag spelling that rule out a second time, under a docstring saying it is spelled
      once.

      So: every "got …" goes through one of the two.
    */
    const files = [];
    const walk = async (dir) => {
      for (const entry of await readdir(path.join(ROOT, dir), { withFileTypes: true })) {
        const relative = `${dir}/${entry.name}`;
        if (entry.isDirectory()) await walk(relative);
        else if (entry.name.endsWith('.ts')) files.push(relative);
      }
    };
    await walk('src');

    const raw = [];
    let described = 0;
    for (const where of files) {
      const text = await read(where);
      for (const match of text.matchAll(/got "?\$\{([^{}]*)\}"?/gu)) {
        const expression = (match[1] ?? '').trim();
        described++;
        if (!/^(describeValue|quotedValue)\(/u.test(expression)) {
          raw.push(`${where}: ${match[0]}`);
        }
      }
    }
    assert.ok(described >= 12, `expected the refusals that quote a value, found ${described}`);
    assert.deepEqual(raw, [], `a rejected value formatted by hand: ${raw.join(', ')}`);
  });

  it('lists every filesystem failure it says it translates', async () => {
    /*
      "Filesystem failures are translated into plain language rather than passed through as
      system codes", says the OUTPUT_UNWRITABLE section, and then names them. `describeFsError`
      knew six codes and fell through to Node's own text for everything else — so the sentence
      was a claim about a list nobody was comparing, and the code it missed was ENOENT, which a
      destination under a dangling symbolic link produces. The page also reworded one of the
      six ("a file rather than a directory" for "a file, not a directory"), which is how a list
      copied by hand drifts from the thing it copies.

      Both directions, since either is a way of being wrong: a phrase the tool can print that
      the page does not name, and a phrase the page names that nothing prints.
    */
    const source = await read('src/convert/run.ts');
    const body = /function describeFsError[\s\S]*?\n\}/u.exec(source);
    assert.ok(body, 'describeFsError is gone or renamed');
    const spoken = [...body[0].matchAll(/return '([^']+)'/gu)].map((m) => m[1]);
    assert.ok(spoken.length >= 6, `expected the translations, found ${spoken.length}`);

    const page = await read('website/content/warnings-and-errors.md');
    const sentence = /in the words the message uses: ([^\n]*?)\.\n/u.exec(page);
    assert.ok(sentence, 'the translated-failures list is gone from the page');
    const listed = sentence[1].split('; ');

    assert.deepEqual(
      listed.filter((phrase) => !spoken.includes(phrase)),
      [],
      'the page names a translation nothing produces',
    );
    assert.deepEqual(
      spoken.filter((phrase) => !listed.includes(phrase)),
      [],
      'the tool prints a translation the page does not list',
    );
  });

  it('documents the columns channels.csv and annotations.csv actually have', async () => {
    /*
      The same argument the metadata.json guard above is written on, applied to the two output
      files it does not cover. output-files.md gives each of them a row-per-column table, and
      that table is what somebody reads before writing code against the file — a column added
      to the writer and not to the page reads as a column that does not exist, and one removed
      reads as a column they can rely on.

      metadata.json got a guard because its shape had drifted once. These two never had one at
      all, and channels.csv has fourteen columns written out by hand in two places.
    */
    const { mkdtemp, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');

    const base = await mkdtemp(path.join(tmpdir(), 'edf2csv-columns-'));
    let headers;
    try {
      const out = path.join(base, 'out');
      // A recording with annotations and more than one rate, so both files are written and
      // `output_file` has something to say.
      await run(process.execPath, [
        CLI, path.join(ROOT, 'test/fixtures/generated/discontinuous.edf'),
        '--out', out, '--quiet',
      ]);
      headers = Object.fromEntries(
        await Promise.all(
          ['channels.csv', 'annotations.csv'].map(async (name) => [
            name,
            (await readFile(path.join(out, name), 'utf8')).split('\n')[0].split(','),
          ]),
        ),
      );

      // Written whenever there is an annotation channel, events or none, where the README's tree
      // said "(only if the file has them)" of the events, and a file with none gets its header.
      const quiet = path.join(base, 'quiet');
      await run(process.execPath, [CLI, path.join(ROOT, 'test/fixtures/generated/contiguous-fractional.edf'),
        '--out', quiet, '--quiet']);
      assert.equal(await readFile(path.join(quiet, 'annotations.csv'), 'utf8'), `${headers['annotations.csv'].join(',')}\n`);
      assert.match(/^.*annotations\.csv.*$/mu.exec(await read('README.md'))[0], /annotation channel/u,
        "the README's tree does not say annotations.csv comes with the annotation channel");
      // And --help, which said "when the recording carries EDF+ annotations" of a file it writes
      // for a channel carrying none.
      const help = (await run(process.execPath, [CLI, '--help'])).stdout.replace(/\s+/gu, ' ');
      assert.match(/annotations\.csv [^.]*\./u.exec(help)[0], /annotation channel/u, 'edf2csv --help says when annotations.csv is written by its events');
      // As every page that says when it appears has to: recipes said "for EDF+ and BDF+ recordings",
      // which --info's own Format line says an EDF+ file with no annotation channel is, and gets none.
      for (const name of await readdir(path.join(ROOT, 'website/content'))) {
        const text = (await read(`website/content/${name}`)).replace(/\s+/gu, ' ');
        for (const [when] of text.matchAll(/`annotations\.csv` (?:appears|is written only)[^.]*\./gu)) {
          assert.match(when, /annotation channel/u, `${name}: ${when}`);
        }
      }
    } finally {
      await rm(base, { recursive: true, force: true });
    }

    const page = await read('website/content/output-files.md');
    for (const [name, columns] of Object.entries(headers)) {
      // The table under the file's own heading, up to the next one.
      const from = page.indexOf(`## ${name}`);
      assert.ok(from > 0, `${name} has no section in output-files.md`);
      const section = page.slice(from, page.indexOf('\n## ', from + 1));
      /*
        Two columns sharing one row is how the page writes a pair whose explanation is the
        same sentence — `| \`physical_min\`, \`physical_max\` | ... |` — so a row is read as
        the set of names in its first cell rather than as one name.
      */
      const documented = [...section.matchAll(/^\| ((?:`[a-z_]+`(?:, )?)+) \|/gmu)]
        .flatMap((m) => m[1].split(', '))
        .map((cell) => cell.replaceAll('`', ''));
      assert.deepEqual(
        documented,
        columns,
        `${name}'s documented columns are not the ones it writes`,
      );
    }
  });

  it('shows the metadata.json of the recording that sample names', async () => {
    /*
      The sample's `source.path` ends in `sleep-study.edf`, which on this site is one specific
      recording: eight hours of five channels at 100, 10 and 1 Hz with an annotation channel,
      built by test/fixtures/sleep-study.mjs and shown by every --info block on the site.

      What the sample described was three channels at 256, 128 and 1 Hz, 39 MB of them, 412
      events, five channel rows short, started in March 2026 — and one warning where that
      conversion raises two. Someone reading the page to learn what a field holds was reading
      a field's value from a file that does not exist.

      Everything that is a property of the recording or of the conversion is compared. `tool`,
      the parts of `source` that describe where the file happened to sit, and `converted_at`
      belong to the run and stay illustrative.
    */
    const work = await mkdtemp(path.join(tmpdir(), 'edf2csv-metavalues-'));
    let real;
    try {
      const { writeSleepStudy } = await import(path.join(ROOT, 'test/fixtures/sleep-study.mjs'));
      const recording = writeSleepStudy(path.join(work, 'sleep-study.edf'));
      const out = path.join(work, 'out');
      await run(process.execPath, [CLI, recording, '--out', out, '--checksum', '--quiet']);
      real = JSON.parse(await readFile(path.join(out, 'metadata.json'), 'utf8'));
    } finally {
      await rm(work, { recursive: true, force: true });
    }

    const names = (await readdir(path.join(ROOT, 'website/content'))).filter((n) =>
      n.endsWith('.md'),
    );
    let checked = 0;
    for (const page of names) {
      const text = await read(`website/content/${page}`);
      for (const [, body] of text.matchAll(/```json\n(\{[\s\S]*?\n\})\n```/gu)) {
        let shown;
        try {
          shown = JSON.parse(body);
        } catch {
          continue;
        }
        if (typeof shown.source?.path !== 'string') continue;
        if (!shown.source.path.endsWith('sleep-study.edf')) continue;
        checked++;
        assert.equal(shown.source.bytes, real.source.bytes, `${page}: source.bytes`);
        assert.deepEqual(shown.recording, real.recording, `${page}: recording`);
        const { converted_at: shownAt, ...conversion } = shown.conversion;
        const { converted_at: realAt, ...realConversion } = real.conversion;
        assert.ok(shownAt && realAt, 'converted_at is gone from one of them');
        assert.deepEqual(conversion, realConversion, `${page}: conversion`);
        assert.deepEqual(shown.notes, real.notes, `${page}: notes`);
      }
    }
    assert.ok(checked >= 1, `expected a metadata.json for this recording, found ${checked}`);
  });

  it('says which of its numeric fields JSON cannot hold', async () => {
    /*
      `JSON.stringify(Infinity)` is `null`, and a recording's length is
      `data_records * record_duration_seconds` — a product of two header fields, each of which
      can state a number a double can hold while the product cannot. The text form has always
      said `Duration unknown` for such a file; the three JSON documents said `null` and the
      pages describing them called each field a number.

      Only reachable at all since 0.7.130, which stopped refusing such a recording the window
      nobody asked for. A survey summing `duration_seconds` over a folder now has a value it
      was not told about: nought in JavaScript, a TypeError in Python.
    */
    const work = await mkdtemp(path.join(tmpdir(), 'edf2csv-overflow-json-'));
    try {
      const { writeEdf } = await import(path.join(ROOT, 'test/fixtures/edf-writer.mjs'));
      const recording = path.join(work, 'overflowing.edf');
      const starts = ['+0', '+1e308', '+2e308'];
      writeEdf({
        path: recording, reserved: 'EDF+D', numRecords: 3, recordDuration: 1e308,
        talsForRecord: (r) => `${starts[r]}\u0014\u0014\u0000`,
        signals: [
          { label: 'EEG', dimension: 'uV', physMin: -250, physMax: 250, digMin: -2048,
            digMax: 2047, samplesPerRecord: 4, gen: (r, sample) => r * 4 + sample },
          { label: 'EDF Annotations', dimension: '', physMin: -1, physMax: 1, digMin: -32768,
            digMax: 32767, samplesPerRecord: 30, annotations: true },
        ],
      });

      const survey = JSON.parse(
        (await run(process.execPath, [CLI, recording, '--info', '--json'])).stdout,
      );
      assert.equal(survey.duration_seconds, null, 'the survey holds a number after all');
      assert.equal(survey.time_span_seconds, null);
      // The text form says it in words on the same file, which is what the pages point at.
      const text = (await run(process.execPath, [CLI, recording, '--info'])).stdout;
      assert.match(text, /^Duration {3}unknown/mu, text.split('\n').slice(0, 5).join('\n'));

      const out = path.join(work, 'converted');
      const summary = JSON.parse(
        (await run(process.execPath, [CLI, recording, '--out', out, '--json'])).stdout,
      );
      assert.equal(summary.duration_seconds, null, 'the summary holds a number after all');
      const meta = JSON.parse(await readFile(path.join(out, 'metadata.json'), 'utf8'));
      assert.equal(meta.recording.duration_seconds, null);
      assert.equal(meta.conversion.end_seconds, null);

      /*
        And the fifth, which is not a length but a rate: `samples_per_record /
        record_duration_seconds` over a record duration too small to divide into. The text
        table prints `Infinity Hz` and `channels.csv` writes `Infinity`; only the two JSON
        documents have to say `null`, and they did so with the pages calling it a number.
      */
      const tiny = path.join(work, 'infinite-rate.edf');
      writeEdf({
        path: tiny, numRecords: 2, recordDuration: 1e-320,
        signals: [
          { label: 'ch1', dimension: 'uV', physMin: -100, physMax: 100, digMin: -1000,
            digMax: 1000, samplesPerRecord: 10, gen: (r, i) => r * 10 + i },
        ],
      });
      const rates = JSON.parse(
        (await run(process.execPath, [CLI, tiny, '--info', '--json'])).stdout,
      );
      assert.equal(rates.channels[0].sampling_rate_hz, null, 'the rate survived JSON after all');
      const rateOut = path.join(work, 'rates');
      await run(process.execPath, [CLI, tiny, '--out', rateOut]);
      const rateMeta = JSON.parse(await readFile(path.join(rateOut, 'metadata.json'), 'utf8'));
      assert.equal(rateMeta.conversion.rate_groups[0].sampling_rate_hz, null);
      // The other two documents of the three can hold it, and do.
      const table = (await run(process.execPath, [CLI, tiny, '--info'])).stdout;
      assert.match(table, /Infinity Hz/u, table);
      assert.match(await readFile(path.join(rateOut, 'channels.csv'), 'utf8'), /,Infinity,/u);

      for (const [page, needle] of [
        ['cli-reference.md', /`duration_seconds` \| Duration of the whole recording[^|]*`null`/u],
        ['cli-reference.md', /`time_span_seconds` \|[^|]*`null` on the same overflow/u],
        ['output-files.md', /`end_seconds` is `null` when the recording's end is not a number JSON can/u],
        ['cli-reference.md', /`sampling_rate_hz` is `samples_per_record \/ record_duration_seconds`, and is `null`/u],
        ['output-files.md', /Its `sampling_rate_hz` is `null` when the rate is not a number JSON can hold/u],
      ]) {
        assert.match((await read(`website/content/${page}`)).replace(/\s+/gu, ' '), needle, page);
      }
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  });

  it('says which of the tests it counts do not run where CI runs', async () => {
    /*
      `stdout-audit.test.js` builds a filesystem of a known small size to fill up, and builds it
      with `hdiutil` — which only macOS has. Its own header says it "skips rather than pretends"
      anywhere else, which is the right answer, and CI is `ubuntu-latest` on every job: those
      nine tests have never run on a push. The page counted them among the 435 and described
      what they check without saying where.

      A skip is reported as a skip, so nothing here claims to have passed — what was missing is
      the reader's ability to tell which nine of the numbers in front of them their own machine
      will produce.

      Held from the sources rather than from a list here: the harness names the tool it needs,
      the workflow names the runner it gets, and the page has to name both.
    */
    const harness = await read('test/stdout-audit.test.js');
    assert.match(harness, /hdiutil/u, 'the audit no longer builds its filesystem with hdiutil');
    const ci = await read('.github/workflows/ci.yml');
    assert.match(ci, /runs-on: ubuntu-latest/u, 'CI no longer runs on Linux');

    const page = (await read('website/content/correctness.md')).replace(/\s+/gu, ' ');
    assert.match(page, /`hdiutil`, which only macOS has/u, 'the page does not say what it needs');
    assert.match(page, /skipped everywhere else, including in CI/u,
      'the page does not say those tests are skipped where CI runs');

    /*
      And the ones conditional on the machine rather than on the platform.

      The paragraph accounted for eleven — nine for `hdiutil` and two for a filesystem that
      folds — and its whole argument is the reader's ability to tell which of the numbers in
      front of them their own machine will produce. `large.test.js` guards three of its six on
      `totalmem() < 8 GiB`, which no page mentioned: on a small machine three more of the
      numbers are not that reader's either, for a reason nothing told them.

      Counted from the harness, so a fourth added tomorrow has to be accounted for too.
    */
    const large = await read('test/large.test.js');
    const gated = [...large.matchAll(/if \(totalmem\(\) < (\d+) \* 1024 \*\* 3\)/gu)];
    assert.ok(gated.length > 0, 'large.test.js no longer guards on memory');
    assert.ok(
      gated.every((m) => m[1] === gated[0][1]),
      'the memory guards no longer agree on a floor',
    );
    assert.match(
      page,
      new RegExp(`skip below ${gated[0][1]} GiB of RAM`, 'u'),
      'the page does not give the memory floor those tests skip below',
    );
    const words = ['one', 'two', 'three', 'four', 'five', 'six'][gated.length - 1];
    assert.match(
      page,
      new RegExp(`${words.charAt(0).toUpperCase()}${words.slice(1)} of \`large.test.js\`'s six`, 'u'),
      `${gated.length} of large.test.js's tests are gated on memory and the page says otherwise`,
    );

    /*
      And a platform guard has to skip, not return. `refuses two recordings whose names differ
      only in case, where that matters` opened with

          if (process.platform !== 'darwin' && process.platform !== 'win32') return;

      which the runner reports as a pass. On every machine CI has, that test counted itself
      among the ones that ran while asserting nothing — the one thing the sentence above
      promises the numbers never do. Its neighbour, macOS-only for a different reason, had
      always used `t.skip`.
    */
    /*
      Any condition, not only the platform. The same shape sat in edf.test.js over a permission
      failure — "Root reads a mode-000 file regardless, so there would be nothing to assert",
      followed by `if (readable) return;` — which is true of the assertion and false of the
      report: a suite run as root counted that test among the ones that held.

      Statement level in the test body, four spaces in, which is where a test ends itself; the
      deeper ones are inside `onProgress` and comparison callbacks, where a return is a value.
    */
    const silent = [];
    /*
      This file too, which was left out because its own source holds the pattern below as a
      string — a reason about how the scan is written and not about the guards in the file.
      One was there: `does not pass its cross-check by not running it` answered a missing
      python3 with `assert.ok(true)` and a bare return, so on a machine without it that test
      reported a pass, in the file that fails everyone else for doing so.

      The matcher's own text is excluded by where it sits rather than by which file it is in:
      a line holding the literal below is the definition, not a guard.
    */
    for (const file of ['cli.test.js', 'convert.test.js', 'docs.test.js', 'edf.test.js',
      'large.test.js', 'stdout-audit.test.js']) {
      const source = (await read(path.join('test', file)))
        .split('\n')
        .filter((line) => !line.includes('{0,6}'))
        .join('\n');
      /*
        A `catch` ends a test as surely as an `if` does, and this only knew the `if`.

        `tracks nothing at the top level that nobody put there on purpose` guarded itself with
        `catch { return; }` around `git ls-files`, so anywhere git is absent — an extracted
        tarball, which its own comment names as a legitimate place to run from — it reported
        a pass. Widened the release after this file joined the scan, which is the order these
        keep arriving in: find the shape, then find the spelling of it nobody matched.
      */
      const guards = [
        ...source.matchAll(/\n {4}if \([^\n]*\)([^\n]*(?:\n[^\n]*){0,6})/gu),
        ...source.matchAll(/\n {4}\} catch[^\n]*\{([^\n]*(?:\n[^\n]*){0,6})/gu),
      ];
      for (const [, guard] of guards) {
        // `return <value>` hands the answer to a caller that decides; a bare `return` ends the
        // test where it stands, and that is the one the runner counts as a pass.
        if (/\breturn;/u.test(guard) && !/t\.skip\(/u.test(guard)) {
          silent.push(`${file}: ${guard.trim().split('\n')[0].slice(0, 60)}`);
        }
      }
    }
    assert.deepEqual(silent, [], `a platform guard that returns is reported as a pass:\n  ${silent.join('\n  ')}`);

    /*
      And how many there are. `hdiutil` is one reason a case is macOS-only; a filesystem that
      folds case is another, and one that folds Unicode normalisation a third — both in
      cli.test.js, neither counted. The page said nine while CI's summary said more. Counted
      from the guards, so a new macOS-only case moves the number rather than quietly joining it.
    */
    let macOnly = 0;
    for (const file of ['cli.test.js', 'convert.test.js', 'edf.test.js', 'large.test.js',
      'stdout-audit.test.js']) {
      const source = await read(path.join('test', file));
      macOnly += (source.match(/needs hdiutil, which only macOS has/gu) ?? []).length;
      for (const [, guard] of source.matchAll(/if \(process\.platform[^)]*\)([^\n]*(?:\n[^\n]*){0,6})/gu)) {
        if (/t\.skip\(/u.test(guard)) macOnly += 1;
      }
    }
    assert.equal(macOnly, 11, `the guards say ${macOnly} macOS-only cases, not eleven`);
    assert.match(page, /Eleven of the numbers below are a laptop's/u,
      'the page does not say how many of its numbers CI does not produce');
  });

  it('names every flag the estimate honours, and no others', async () => {
    /*
      The list read `--channels`, `--start`, `--duration`, `--end`, `--decimals` and
      `--annotations-only` — six of the eight that move it. `--layout long` has its own row
      and byte arithmetic and `--bom` is three bytes a file, and both were missing from a
      sentence whose point is that "the figures describe the command you actually typed".

      Measured rather than read: every flag is run against a fixture and the estimate compared
      with a plain one, so the list has to match what the tool does in both directions.
    */
    const recording = path.join(ROOT, 'test/fixtures/generated/mixed-rates.edf');
    const estimate = async (extra) => {
      const { stdout } = await run(process.execPath, [CLI, recording, '--info', '--json', ...extra]);
      return JSON.stringify(JSON.parse(stdout).estimate);
    };
    const plain = await estimate([]);
    const moves = [];
    for (const extra of [['--channels', 'ECG'], ['--start', '0.5'], ['--duration', '1'],
      ['--end', '2'], ['--decimals', '0'], ['--annotations-only'], ['--layout', 'long'],
      ['--bom'], ['--gzip'], ['--checksum'], ['--quiet'], ['--jobs', '2'], ['--force']]) {
      if ((await estimate(extra)) !== plain) moves.push(extra[0]);
    }
    assert.ok(moves.length > 4, `nothing moved the estimate: ${moves.join(', ')}`);

    const page = (await read('website/content/cli-reference.md')).replace(/\s+/gu, ' ');
    const sentence = /The row and byte estimates honour ([^.]*)\./u.exec(page);
    assert.ok(sentence, 'the page no longer lists what the estimate honours');
    const listed = new Set([...sentence[1].matchAll(/`(--[a-z-]+)`/gu)].map((m) => m[1]));
    assert.deepEqual([...listed].sort(), [...moves].sort(),
      `the page lists ${[...listed].sort()}; these move the estimate: ${[...moves].sort()}`);
  });

  it('names the other signal wherever it names one', async () => {
    /*
      The FAQ section headed "How do I check whether a conversion had problems from a script?"
      listed 0, 1, 2 and 130 and stopped. 143 is the one a script is likelier to meet — it is
      what `timeout`, systemd, a CI runner and a container stop all send — so the page that
      set out to enumerate the codes a pipeline handles left out the one an automated pipeline
      actually produces. getting-started's summary line did the same.

      Both codes come from the CLI, so both are read from it: a page naming either has to name
      both.
    */
    const cli = await read('src/cli.ts');
    for (const code of ['130', '143']) {
      assert.match(cli, new RegExp(`\\b${code}\\b`, 'u'), `the CLI no longer exits ${code}`);
    }
    const wrong = [];
    for (const page of ['website/content/faq.md', 'website/content/getting-started.md',
      'website/content/cli-reference.md', 'website/content/warnings-and-errors.md', 'README.md']) {
      const text = await read(page);
      const has130 = /\b130\b/u.test(text);
      const has143 = /\b143\b/u.test(text);
      if (has130 !== has143) wrong.push(`${page}: 130 ${has130}, 143 ${has143}`);
    }
    assert.deepEqual(wrong, [], `a page names one interrupt code and not the other:\n  ${wrong.join('\n  ')}`);
  });

  it('says which flags --info ignores, where --stdout refuses them', async () => {
    /*
      Both modes write no files. `--stdout` refuses `--checksum`, `--force` and `--out` for
      exactly that reason, quoting it — "`--stdout` writes no files, and `--checksum` has
      nothing to act on" — and `--info` accepted all three and did nothing, along with
      `--jobs` and `--quiet`. Two answers to one question, with neither page saying there
      were two.

      The difference is worth keeping: `--info` is the same command with a word added, so
      refusing a flag would mean editing the command line before you could preview it.
    */
    const recording = path.join(ROOT, 'test/fixtures/generated/mixed-rates.edf');
    const survey = async (extra) =>
      (await run(process.execPath, [CLI, recording, '--info', '--json', ...extra])).stdout;
    const plain = await survey([]);
    const work = await mkdtemp(path.join(tmpdir(), 'edf2csv-infoignores-'));
    try {
      const ignored = ['--checksum', '--force', ['--out', path.join(work, 'never')], ['--jobs', '2'], '--quiet'];
      for (const flag of ignored) {
        const extra = Array.isArray(flag) ? flag : [flag];
        assert.equal(await survey(extra), plain, `--info ${extra.join(' ')} changed the survey`);
      }
      // Not even the directory --out names.
      await assert.rejects(readdir(path.join(work, 'never')), '--info created a destination');

      // And the same three, refused by the mode that does say so.
      for (const flag of ['--checksum', '--force']) {
        const refused = await run(process.execPath, [CLI, recording, '--stdout', flag])
          .then(() => ({ code: 0, stderr: '' }), (error) => ({ code: error.code, stderr: String(error.stderr ?? '') }));
        assert.equal(refused.code, 2, `--stdout ${flag} was not refused`);
        assert.match(refused.stderr, /has nothing to act on/u, refused.stderr);
      }

      const page = (await read('website/content/cli-reference.md')).replace(/\s+/gu, ' ');
      assert.match(page, /Five flags are accepted and ignored: `--checksum`, `--force`, `--out`, `--jobs` and `--quiet`/u,
        'the page does not say which flags --info ignores');
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  });

  it('says which flags do nothing under --annotations-only', async () => {
    /*
      The page named `--start`, `--duration`, `--end` and `--channels` and stopped. Six flags
      were left for a reader to guess at, and two of them — `--decimals` and `--layout` — are
      accepted and do nothing, silently: both describe the signal table, and that mode writes
      none. Nothing in a run reports a flag that had nothing to act on, which is what makes it
      the page's job. Checked by running them rather than by reading the sentence.
    */
    const work = await mkdtemp(path.join(tmpdir(), 'edf2csv-annonly-'));
    try {
      const recording = path.join(ROOT, 'test/fixtures/generated/annotations.edf');
      const run4 = async (extra) => {
        const dir = path.join(work, `out-${extra.join('-').replace(/\W/gu, '') || 'plain'}`);
        await run(process.execPath, [CLI, recording, '--annotations-only', '--out', dir, ...extra]);
        return (await readdir(dir)).sort();
      };
      // The two that act, and the shape they leave behind.
      assert.deepEqual(await run4(['--gzip']),
        ['annotations.csv.gz', 'channels.csv.gz', 'metadata.json']);
      const bom = path.join(work, 'bom');
      await run(process.execPath, [CLI, recording, '--annotations-only', '--bom', '--out', bom]);
      assert.equal((await readFile(path.join(bom, 'annotations.csv'), 'utf8'))[0], '\ufeff');
      // And the two that do not, which have to leave exactly what a plain run leaves.
      const plain = await run4([]);
      assert.deepEqual(await run4(['--decimals', '0']), plain);
      assert.deepEqual(await run4(['--layout', 'long']), plain);

      const page = (await read('website/content/cli-reference.md')).replace(/\s+/gu, ' ');
      assert.match(page, /`--decimals` and `--layout` have nothing to act on/u,
        'the page does not say which flags this mode ignores');
      assert.match(page, /`--gzip` and `--bom` act on the two files that are written/u,
        'the page does not say which flags this mode honours');
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  });

  it('has no sweep that passes by comparing nothing', async () => {
    /*
      `npm run estimate -- typo` — the name filter that harness documents two lines into its own
      usage — printed "0 predictions over 0 recordings." and then "Every row count exact, and
      every byte count between the truth and 3x it (sizes read 0% high on average, worst 0.00x
      at )", and exited 0. Six of the sweeps ended the same way: a count, then the sentence that
      says the invariant held, with nothing between them asking whether anything was measured.

      A filter is the reachable route; an empty fixture set is the one that matters, and it is a
      rename away — CI generates the fixtures in the step before it runs these, and every sweep
      reads them out of one directory by one pattern.

      Held at the source rather than by running each: a sweep that reports its own size has to
      refuse the size zero.
    */
    /*
      Seven now. "Six of the sweeps" above was the six this list was built from, and `mutate` —
      the one behind the correctness page's fourth claim, "a damaged file is reported, never a
      crash" — was not asked the question: `npm run fuzz -- 42 0` printed "0 runs over 0
      corrupted recordings" and then "Every one exited cleanly with something to say", exit 0.
      `terminal` stays out on purpose: its five runs are fixed rather than counted from a
      directory, and it already reports what it could not check.
    */
    const sweeps = ['estimate', 'layouts', 'roundtrip', 'narrowing', 'stream', 'trees', 'mutate'];
    const missing = [];
    for (const name of sweeps) {
      const source = await read(`test/fuzz/${name}.mjs`);
      const tail = source.slice(source.length - 2500);
      if (!/=== 0\)|\+ \w+ === 0\)/u.test(tail)) missing.push(name);
    }
    assert.deepEqual(missing, [], `sweeps that still pass on nothing: ${missing.join(', ')}`);

    /*
      And what each of them does when a conversion inside it fails.

      The rule above is about a sweep that measured nothing. This is the other half, and it is
      the one that keeps coming back: a sweep that ran the tool, the run failed, and the catch
      around it threw the failure away. `stream.mjs` at 0.9.51, `layouts`, `narrowing` and
      `estimate` at 0.9.55, `roundtrip` at 0.9.56, and `trees` — the last of the eight — at
      0.9.83, where the comparison the sweep exists for dropped a recording per failure and
      the summary still said every batch matched converting it alone.

      Five releases fixing instances of one rule, and nothing held the rule. It is held here:
      a `catch` around a block that runs the CLI has to look at the failure — its `status`, or
      the error it was handed — rather than decide what happened without asking. A sweep that
      wants to skip a refusal still may; what it may not do is skip without knowing.
    */
    const untyped = [];
    for (const name of [...sweeps, 'terminal']) {
      const source = await read(`test/fuzz/${name}.mjs`);
      for (const [, body, bound, handler] of source.matchAll(
        /try \{([\s\S]{0,900}?)\} catch(?: \((\w+)\))? \{([\s\S]{0,300}?)\n *\}/gu,
      )) {
        if (!/\bCLI\b/u.test(body)) continue;
        const looks = /status|\.code\b/u.test(handler)
          || (bound !== undefined && new RegExp(`\\b${bound}\\b`, 'u').test(handler));
        if (!looks) untyped.push(`${name}.mjs: ${handler.trim().split('\n')[0].slice(0, 70)}`);
      }
    }
    assert.deepEqual(untyped, [],
      `a sweep decides a conversion failed without looking at how:\n  ${untyped.join('\n  ')}`);

    // And the one whose zero case a documented flag reaches, run for real.
    const outcome = await run(process.execPath, [path.join(ROOT, 'test/fuzz/estimate.mjs'), 'no-such-fixture'], {
      cwd: ROOT,
    }).then((ok) => ({ code: 0, stdout: ok.stdout }), (error) => ({ code: error.code, stdout: String(error.stdout ?? '') }));
    assert.notEqual(outcome.code, 0, `a sweep that predicted nothing exited 0:\n${outcome.stdout}`);
    assert.match(outcome.stdout, /0 predictions over 0 recordings/u, outcome.stdout);
    // And the filter CONTRIBUTING shows, which held three recordings to the whole set's average
    // size margin and so failed every time, telling its reader to rewrite the constant to match.
    const narrowed = await run(process.execPath, [path.join(ROOT, 'test/fuzz/estimate.mjs'), 'biosemi'], {
      cwd: ROOT,
    }).then((ok) => ({ code: 0, stdout: ok.stdout }), (error) => ({ code: error.code, stdout: String(error.stdout ?? '') }));
    assert.equal(narrowed.code, 0, `npm run estimate -- biosemi, as CONTRIBUTING shows it, fails:\n${narrowed.stdout}`);
    assert.match(narrowed.stdout, /over 3 recordings/u, narrowed.stdout);
  });

  it('does not pass its cross-check by not running it', async (t) => {
    /*
      `compare.py` is the only check here that compares against an implementation nobody in
      this repository wrote, which is what makes it the first claim on the correctness page —
      and it exited 0 when pyEDFlib was absent. Its own docstring said so on purpose; the
      workflow that runs it weekly says the opposite, in as many words: "a check whose entire
      value is that it compares against an independent implementation must not skip itself
      when that implementation fails to install: a green tick meaning `pip was unhappy` is
      worse than no tick."

      The workflow's `pip install pyedflib` step was the only thing standing between those two
      sentences, and it is a different step on a different interpreter than the one that does
      the import — so a `pip` that installs into a python `setup-python` did not select leaves
      the check reporting success over nothing. And a contributor running it from CONTRIBUTING,
      where the whole point is to reproduce the claim, got the same.

      Exercised rather than read: `python3 -S` skips `site`, so `import pyedflib` fails whether
      or not it is installed, which is the branch under test on any machine.
    */
    /*
      And the other way it can pass without running: pyEDFlib present, recordings absent. The
      directory's existence was checked and its contents were not, so an empty one printed
      "Compared 0 sample values bit for bit, and 0 annotations, across 0 recordings" and then
      "Every value agreed", exit 0 — the page's first claim, held over nothing. Read at the
      source, since reaching that branch means having pyEDFlib and no recordings at once.
    */
    const compare = await read('test/crossvalidate/compare.py');
    assert.match(compare, /if compared == 0:/u, 'compare.py can still agree over nothing');
    // And the steps for installing what it needs. A system Python marked externally managed
    // (PEP 668), which is most of them now, refuses `pip install` outright, so the two lines the
    // README gave failed at the first. Every block that installs pyEDFlib makes a venv first.
    let installs = 0;
    for (const where of ['README.md', 'CONTRIBUTING.md', 'website/content/correctness.md']) {
      for (const [block] of (await read(where)).matchAll(/```[\s\S]*?```/gu)) {
        if (!/pip install/u.test(block)) continue;
        installs++;
        assert.match(block, /python3 -m venv[\s\S]*pip install/u,
          `${where} installs pyEDFlib with pip into the system Python, which refuses it`);
      }
    }
    assert.ok(installs >= 2, `${installs} blocks install pyEDFlib, so this checks less than the pages do`);

    /*
      Reported as a skip below, not asserted true and returned from.

      `assert.ok(true, 'python3 is not available')` followed by a bare `return` is a pass, so
      on a machine without python3 this test counted itself among the ones that held while
      checking nothing — the exact shape `says which of the tests it counts do not run where
      CI runs` fails every other test file here for, in the test whose own subject is a check
      that must not pass by not running. That guard's list left this file out for a reason
      about how the scan is written, not about the guards in it.

      Kept short inside the branch on purpose: that guard reads the six lines after an `if`,
      so a skip pushed past them by a comment is a skip it cannot see.
    */
    const python = await run('python3', ['-c', 'print(1)']).then(() => true, () => false);
    if (!python) {
      t.skip('python3 is not available, so the cross-check could not be exercised');
      return;
    }
    const outcome = await run('python3', ['-S', path.join(ROOT, 'test/crossvalidate/compare.py')], {
      cwd: ROOT,
    }).then(
      (ok) => ({ code: 0, stdout: ok.stdout }),
      (error) => ({ code: error.code, stdout: String(error.stdout ?? '') }),
    );
    assert.match(outcome.stdout, /pyEDFlib is not installed/u, outcome.stdout);
    // With the steps that install it, a venv first: the hint gave the bare `pip install` the
    // system Python refuses, as the README had.
    assert.match(outcome.stdout, /python3 -m venv[\s\S]*pip install pyedflib/u,
      `compare.py's hint installs into the system Python, which refuses it:\n${outcome.stdout}`);
    assert.notEqual(outcome.code, 0, 'a cross-check that did not run must not exit 0');
    assert.equal(outcome.code, 2, 'and must be tellable apart from values that disagreed');

    /*
      And while python3 is here, the Python on the pages, which nothing else reads: the suite has
      no pandas to run it with. Every name a section's snippets read is one they define, import or
      Python provides; the units recipe called `ax.set_ylabel` on an `ax` the page never made.
    */
    const sections = new Map();
    for (const name of (await readdir(path.join(ROOT, 'website/content'))).filter((f) => f.endsWith('.md'))) {
      let heading = '';
      for (const [, title, lang, body] of (await read(`website/content/${name}`))
        .matchAll(/^## (.*)$|```(\w*)\n([\s\S]*?)```/gmu)) {
        if (title !== undefined) heading = title;
        else if (lang === 'python') {
          const key = `${name} > ${heading}`;
          sections.set(key, `${sections.get(key) ?? ''}${body}\n`);
        }
      }
    }
    assert.ok(sections.size >= 10, `${sections.size} sections of Python found, fewer than the pages hold`);
    const UNDEFINED = [
      'import ast, builtins, json, sys',
      'out = {}',
      'for title, src in json.loads(sys.argv[1]):',
      '    tree = ast.parse(src)',
      '    known = set(dir(builtins))',
      '    for n in ast.walk(tree):',
      '        if isinstance(n, ast.Name) and not isinstance(n.ctx, ast.Load): known.add(n.id)',
      '        elif isinstance(n, (ast.Import, ast.ImportFrom)):',
      '            known.update((a.asname or a.name).split(".")[0] for a in n.names)',
      '        elif isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)): known.add(n.name)',
      '        elif isinstance(n, ast.arg): known.add(n.arg)',
      '    used = {n.id for n in ast.walk(tree) if isinstance(n, ast.Name) and isinstance(n.ctx, ast.Load)}',
      '    if used - known: out[title] = sorted(used - known)',
      'print(json.dumps(out))',
    ].join('\n');
    const names = await run('python3', ['-c', UNDEFINED, JSON.stringify([...sections])]);
    assert.deepEqual(JSON.parse(names.stdout), {}, 'these snippets read a name nothing on their page defines');
  });

  it('ends every diagnostic it prints as a sentence', async () => {
    /*
      `Cannot read "rec.edf": no such file` was the one that did not — 68 of the 69 distinct
      lines this tool prints end in a full stop or a question mark, and the family it belongs
      to answers the destination side with `Cannot create "out": part of the path does not
      exist.` and a line of advice under it. A refusal that trails off reads as truncated,
      which is the wrong thing for it to read as.

      The set is swept rather than listed: every fixture converted, plus every refusal the
      command line has, which is where the ones nobody thinks of live.
    */
    const work = await mkdtemp(path.join(tmpdir(), 'edf2csv-sentence-'));
    try {
      await cp(path.join(ROOT, 'test/fixtures/generated'), work, { recursive: true });
      const recordings = (await readdir(work)).filter((f) => /\.(edf|bdf)$/u.test(f));
      const refusals = [
        ['--chanels'], ['--decimals', '21'], ['--decimals', 'abc'], ['--decimals', ''],
        ['--layout', 'tall'], ['--jobs', '0'], ['--jobs', 'abc'], ['--channels', 'nope'],
        ['--channels', '#x'], ['--channels', '#99'], ['--channels', ''],
        ['--channels', 'signal_0'], ['--stdout', '--checksum'], ['--stdout', '--force'],
        ['--start', 'abc'], ['--start', '1h1h'], ['--start', '99999'], ['--start', '5x'],
        ['--start', '+5s'], ['--start', '5 min'], ['--duration', '0'], ['--end', '00:99:00'],
        ['--info', '--stdout'], ['--json', '--stdout'],
      ];

      /*
        Two refusals end in a value instead, and must: "Write them together: 5min" and "Write
        the number on its own: 5s" hand back a corrected value to type, and a full stop glued
        to one makes it `5min.`, which the parser then refuses. Same reason the unknown-option
        hint's `edf2csv -- "--chanels"` is exempt from wrapping — a token to copy is not
        prose. This tool introduces such a token with a colon, so that is the exemption:
        anything else has to be a sentence.
      */
      const trailing = [];
      let heads = 0;
      const measure = (text, what) => {
        for (const line of text.split('\n')) {
          if (!/^(?:error|warning|note): /u.test(line)) continue;
          heads++;
          if (!/[.?]$/u.test(line) && !/: \S+$/u.test(line)) trailing.push(`${what}: ${line}`);
        }
      };

      const printed = async (args) => {
        const result = await run(process.execPath, [CLI, ...args, '--out', 'o'], {
          cwd: work,
          maxBuffer: 64 << 20,
        }).catch((error) => error);
        await rm(path.join(work, 'o'), { recursive: true, force: true });
        return String(result.stderr ?? '');
      };
      for (const name of recordings) measure(await printed([name]), name);
      for (const args of refusals) measure(await printed(['tiny.edf', ...args]), args.join(' '));
      // The one a missing path reaches, which is the form this was found in.
      measure(await printed(['no-such-recording.edf']), 'missing input');

      assert.deepEqual(trailing, [], trailing.join('\n'));
      assert.ok(heads > 50, `only ${heads} diagnostics were measured`);
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  });

  it('wraps every line it wraps at all to eighty columns', async () => {
    /*
      Eighty is what a terminal is unless someone has changed it, and `--help` had six lines
      of 81 to 86. What those lines cost is not aesthetic: the option list is three aligned
      columns, and a wrapped line puts its tail under the flag names, so the alignment that
      makes the table readable is exactly what breaks first. The longest line the tool printed
      was worse and newer — the unknown-option hint added in 0.6.115 ran to 95.

      What this checks is narrower than what it used to say it checked, and wider than what it
      actually did. It was titled "prints nothing that needs a terminal wider than eighty
      columns" and ran six refusals against one fixture. The tool prints thirty-six distinct
      lines longer than that, and every one of them is a first line — the one following
      `error: ` or `warning: `, which `printableLines` leaves whole on purpose, because it is
      the line a log gets grepped for and a break in the middle of it costs more than the
      overrun. So the old title described a promise the design deliberately does not make, and
      passed only because the six messages it sampled happened to begin short.

      The promise that is real is about the lines that are wrapped: `--help`, and every
      continuation under a diagnostic or an error. Those go through `wrap`, nothing enforces
      the width but reading the output back, and six samples of it was not reading much. Every
      fixture converted, plus every refusal the command line has, is a few hundred of them.
    */
    const WIDTH = 80;
    const work = await mkdtemp(path.join(tmpdir(), 'edf2csv-width-'));
    try {
      await cp(path.join(ROOT, 'test/fixtures/generated'), work, { recursive: true });
      const recordings = (await readdir(work)).filter((f) => /\.(edf|bdf)$/u.test(f));
      assert.ok(recordings.length > 40, 'fixtures should be generated before this runs');

      const refusals = [
        ['--chanels'], ['--decimals', '21'], ['--decimals', 'abc'], ['--layout', 'tall'],
        ['--jobs', '0'], ['--jobs', 'abc'], ['--channels', 'nope'], ['--channels', '#x'],
        ['--channels', '#99'], ['--channels', ''], ['--channels', 'signal_0'],
        ['--stdout', '--checksum'], ['--stdout', '--annotations-only'], ['--start', 'abc'],
        ['--start', '1h1h'], ['--start', '99999'], ['--start', '5x'], ['--duration', '-5'],
        ['--start', '1', '--end', '0'], ['--end', '00:99:00'], ['--info', '--stdout'],
      ];

      const problems = [];
      let continuations = 0;
      const measure = (text, what) => {
        for (const line of text.split('\n')) {
          // A first line is exempt by design; see printableLines. Everything else was wrapped.
          if (line === '' || /^(?:error|warning|note): /u.test(line)) continue;
          continuations++;
          // A word wider than the column is left to overrun rather than broken, and the long
          // words here are paths — the point of printing one is that it can be copied back
          // out. The recordings are named bare from `work` so only a destination reaches this.
          if (line.length > WIDTH && !line.includes(work)) {
            problems.push(`${what}: ${line.length} columns: ${line}`);
          }
        }
      };

      const { stdout: help } = await run(process.execPath, [CLI, '--help']);
      measure(help, '--help');

      const printed = async (args) => {
        const result = await run(process.execPath, [CLI, ...args, '--out', 'o'], {
          cwd: work,
          maxBuffer: 64 << 20,
        }).catch((error) => error);
        await rm(path.join(work, 'o'), { recursive: true, force: true });
        return String(result.stderr ?? '');
      };

      // Every fixture, for the diagnostics: the hints are where the prose is.
      for (const name of recordings) measure(await printed([name]), name);
      // Every refusal the command line has, for the advice under each one.
      for (const args of refusals) measure(await printed(['tiny.edf', ...args]), args.join(' '));

      assert.deepEqual(problems, [], problems.join('\n'));
      assert.ok(continuations > 200, `only ${continuations} wrapped lines were measured`);
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  });

  it('names every field the JSON calls something metadata.json calls something else', async () => {
    /*
      "Field names match `metadata.json` wherever the two describe the same thing, so a survey
      and a conversion can be read by the same code." Three of them do not:

          --json summary        metadata.json
          records               recording.data_records
          annotations           conversion.annotations_written
          warnings              notes

      The first two carry the same value, and the third carries it minus `STALE_OUTPUT` — both
      checked below rather than asserted — so somebody who took the sentence at its word and
      reached for `doc["notes"]` after reading a summary, or for `data_records` after reading
      one, gets a KeyError from a document that has the number under another name. The sentence
      is what was wrong, since the field names are published in tables on this page and moving
      one would break every reader that has them.

      The guard is in two halves. The values of the three pairs have to stay in the
      relationship the page prints, because the mapping is only useful while they do. And a
      field appearing in the JSON that `metadata.json` has no name for at all must be one of
      the handful that genuinely has no counterpart — so a new field cannot slip in and quietly
      become a fourth mismatch.
    */
    // And so does every place that lists what metadata.json holds, five of which said it keeps
    // "every warning raised" or "the full list of warnings", over a notes array without it.
    for (const file of [...(await readdir(path.join(ROOT, 'website/content'))).map((n) => `website/content/${n}`),
      'README.md', 'website/src/components/Landing.jsx']) {
      const text = (await read(file)).replace(/\s+/gu, ' ');
      for (const claim of text.matchAll(/every warning(?: raised)?|full list of warnings/gu)) {
        const around = text.slice(Math.max(0, claim.index - 300), claim.index + 120);
        if (!/metadata\.json/u.test(around.slice(0, 300 + claim[0].length))) continue;
        assert.match(around.slice(300), /STALE_OUTPUT|left over/u, `${file} says metadata.json keeps ${claim[0]}`);
      }
    }
    const work = await mkdtemp(path.join(tmpdir(), 'edf2csv-fields-'));
    try {
      const recordings = ['truncated.edf', 'annotations.edf', 'discontinuous.edf', 'records-backwards.edf'];
      const surveyOnly = new Set();
      const summaryOnly = new Set();

      const leaves = (value, into) => {
        if (Array.isArray(value)) for (const item of value) leaves(item, into);
        else if (value && typeof value === 'object') {
          for (const [key, item] of Object.entries(value)) {
            into.add(key);
            leaves(item, into);
          }
        }
        return into;
      };

      for (const name of recordings) {
        const source = path.join(ROOT, 'test/fixtures/generated', name);
        const out = path.join(work, name);
        const survey = JSON.parse((await run(process.execPath, [CLI, source, '--info', '--json'])).stdout);
        const summary = JSON.parse(
          (await run(process.execPath, [CLI, source, '--out', out, '--json'], { maxBuffer: 64 << 20 })).stdout,
        );
        const metadata = JSON.parse(await readFile(path.join(out, 'metadata.json'), 'utf8'));

        // The pairs the page now prints as a mapping, and the reason it can.
        assert.equal(summary.records, metadata.recording.data_records, `${name}: records`);
        assert.equal(
          summary.annotations,
          metadata.conversion.annotations_written,
          `${name}: annotations`,
        );
        /*
          The survey carries the same count under the same name from 0.8.3, so it joins that
          pair rather than becoming a fourth mismatch. It is a prediction, so it is only
          equal to what was written while the whole recording is converted — which is what
          these four runs do — and it is null on a continuous file, where `--info` reads only
          as far as the origin and has not counted anything.
        */
        if (survey.annotations !== null) {
          assert.equal(survey.annotations, summary.annotations, `${name}: survey annotations`);
        }
        /*
          Minus `STALE_OUTPUT`, which is the relationship rather than plain equality.

          This asserted the two lists were equal, and passed because each recording here is
          converted once into a directory of its own, where nothing is ever stale. 0.7.173
          corrected the page to say `notes` is the same list without that one code — a fact
          about the destination at the moment of the run, not about the conversion — and left
          this assertion behind still claiming the two always match. Two checks in one suite
          disagreeing about one pair, with the older one passing only because it never reaches
          the case.
        */
        assert.deepEqual(
          metadata.notes.map((n) => n.code),
          summary.warnings.map((w) => w.code).filter((code) => code !== 'STALE_OUTPUT'),
          `${name}: notes against warnings`,
        );

        const named = leaves(metadata, new Set());
        for (const key of leaves(survey, new Set())) if (!named.has(key)) surveyOnly.add(key);
        for (const key of leaves(summary, new Set())) if (!named.has(key)) summaryOnly.add(key);
      }

      // What metadata.json genuinely has no name for: the channel table, which belongs to
      // channels.csv and uses its column names; the estimate, which describes a conversion
      // that has not happened; and the three facts about a run that has.
      assert.deepEqual(
        [...surveyOnly].sort(),
        ['annotations', 'column', 'digital_max', 'digital_min', 'estimate',
          'exceeds_spreadsheet_limit', 'first_sample_seconds', 'label', 'output_file',
          'physical_max', 'physical_min', 'prefiltering', 'samples_per_record', 'signal_index',
          'time_span_seconds', 'transducer', 'unit', 'warnings'].sort(),
        'a survey field has appeared that metadata.json has no name for',
      );
      assert.deepEqual(
        [...summaryOnly].sort(),
        ['annotations', 'elapsed_ms', 'output_dir', 'records', 'warnings'].sort(),
        'a summary field has appeared that metadata.json has no name for',
      );

      // And the page has to print the mapping, not a promise that there is none to print.
      const page = await read('website/content/cli-reference.md');
      assert.ok(
        !/Field names match `metadata\.json` wherever the two describe the same thing/u.test(page),
        'the page is back to claiming the names always match',
      );
      for (const phrase of ['recording.data_records', 'conversion.annotations_written', '`notes`']) {
        assert.ok(page.includes(phrase), `the JSON section does not map ${phrase}`);
      }
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  });

  it('names what the long layout does to the value column, which it did not', async () => {
    /*
      The page enumerates the long layout's costs and stopped at two: the file size, and
      `time_s` taking one precision for every rate "because a single column cannot mean three
      things". The third is the column that argument applies to most directly. `value` holds
      every channel's numbers, each in its own unit and at its own precision — so a recording
      of µV, mV and °C writes all three down one column, and `long["value"].mean()` returns a
      number that is the average of microvolts and degrees.

      The page's own example two paragraphs up is `groupby("channel")["value"].describe()`,
      which is the form that is safe, with nothing saying why the bare one is not.

      Checked against a conversion rather than asserted, so the sentence stays true of the
      tool: the units have to really differ and the precisions have to really differ.
    */
    const work = await mkdtemp(path.join(tmpdir(), 'edf2csv-long-'));
    try {
      const out = path.join(work, 'long');
      const source = path.join(ROOT, 'test/fixtures/generated', 'mixed-rates.edf');
      await run(process.execPath, [CLI, source, '--out', out, '--layout', 'long', '--quiet']);

      const channels = (await readFile(path.join(out, 'channels.csv'), 'utf8')).trim().split('\n');
      const columns = channels[0].split(',');
      const units = new Map(
        channels.slice(1).map((row) => {
          const cells = row.split(',');
          return [cells[columns.indexOf('column')], cells[columns.indexOf('unit')]];
        }),
      );
      assert.ok(new Set(units.values()).size > 1, 'the fixture no longer mixes units');

      const rows = (await readFile(path.join(out, 'signals.csv'), 'utf8')).trim().split('\n');
      const places = new Map();
      for (const row of rows.slice(1)) {
        const [, channel, value] = row.split(',');
        places.set(channel, (value.split('.')[1] ?? '').length);
      }
      assert.equal(places.size, units.size, 'every channel should appear in the one column');
      assert.ok(new Set(places.values()).size > 1, 'the value column no longer mixes precisions');

      const page = (await read('website/content/sampling-rates.md')).replace(/\s+/gu, ' ');
      assert.ok(!/Two costs\./u.test(page), 'the page still counts two of the three');
      assert.match(page, /Three costs\./u);
      for (const phrase of ['each in its own unit and at its own precision', 'channels.csv']) {
        assert.ok(page.includes(phrase), `the long-layout section does not say "${phrase}"`);
      }
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  });

  it('says where the time slice it recommends does not work', async () => {
    /*
      The same question as the pivot below, asked of the default layout.

          signals = pd.read_csv("sleep_csv/signals_100hz.csv", index_col="time_s")
          signals.loc[3600:3630]     # the 30 seconds starting one hour in

      A label slice needs the index to increase and to name one row, and the page said
      `time_s` "is an ordinary float index in seconds, which makes `.loc[start:stop]` a plain
      numeric slice" with nothing after it. Records stored out of chronological order make the
      column decrease — `KeyError: Cannot get right slice bound for non-monotonic index` — and
      records that overlap put one instant on two rows — `Cannot get left slice bound for
      non-unique label`. Both are recordings the conversion warns about, and the same page
      already spells this out for the `merge_asof` three sections down, for the sorting half
      of it only. The two slices above and below it said nothing.

      Checked in the wide layout, which is what those recipes read, and on the properties
      pandas actually requires rather than through pandas, which the suite does not have.
    */
    const work = await mkdtemp(path.join(tmpdir(), 'edf2csv-slice-'));
    try {
      const names = (await readdir(path.join(ROOT, 'test/fixtures/generated'))).filter((f) =>
        /\.(edf|bdf)$/u.test(f),
      );
      assert.ok(names.length > 40, 'fixtures should be generated before this runs');

      const unsliceable = new Set();
      let tables = 0;
      for (const name of names) {
        const out = path.join(work, name);
        const result = await run(
          process.execPath,
          [CLI, path.join(ROOT, 'test/fixtures/generated', name), '--out', out],
          { maxBuffer: 64 << 20 },
        ).catch((error) => error);

        let written;
        try {
          written = (await readdir(out)).filter((f) => /^signals.*\.csv$/u.test(f));
        } catch {
          continue;
        }
        for (const file of written) {
          const rows = (await readFile(path.join(out, file), 'utf8')).trimEnd().split('\n');
          if (rows.length < 3) continue;
          tables++;

          /*
            Monotonicity, and deliberately not uniqueness. pandas slices a repeated label
            happily as long as the index is sorted — a channel sampling faster than the column
            can separate writes several rows at one instant and the slice returns all of them,
            which is right. It is the decrease that leaves pandas unable to find a bound, and
            an overlap raises the non-unique message only because it is out of order too.
          */
          const times = rows.slice(1).map((row) => Number(row.slice(0, row.indexOf(','))));
          if (!times.some((t, i) => i > 0 && t < times[i - 1])) continue;

          unsliceable.add(name);
          assert.match(
            String(result.stderr ?? ''),
            /^warning: /mu,
            `${name}/${file} cannot be sliced on time_s and the conversion said nothing`,
          );
        }
      }

      assert.ok(tables > 40, `only ${tables} signal tables were examined`);
      assert.deepEqual(
        [...unsliceable].sort(),
        ['records-backwards.edf', 'records-overlapping.edf'],
        'the set of recordings that cannot be sliced on time_s has changed',
      );

      // And the page that slices has to say when the slice raises, for both halves of it.
      const recipes = await read('website/content/recipes.md');
      assert.ok(recipes.includes('.loc[start:stop]'), 'the slice recipe is gone or reworded');
      for (const phrase of ['non-monotonic index', 'non-unique label']) {
        assert.ok(
          new RegExp(phrase.replace(/ /gu, '\\s+'), 'u').test(recipes),
          `recipes.md slices on time_s and does not say it can raise on a ${phrase}`,
        );
      }
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  });

  it('says where the pivot it recommends does not work', async () => {
    /*
      Three pages hand the same call back for turning the long layout into a wide frame:

          wide = long.pivot(index='time_s', columns='channel', values='value')

      `pivot` needs the pair to name one sample, and two recordings do not manage it. A
      channel sampling faster than the time column can separate writes consecutive rows with
      the same `time_s`, and a recording whose data records overlap writes a later record over
      an earlier one's span. Both then have two rows sharing a time and a channel, and pandas
      answers with `ValueError: Index contains duplicate entries, cannot reshape` — not a wrong
      frame, an exception, on a one-line recipe offered as "one call away".

      The conversion already warns about both shapes, and the faster-than-the-column warning
      even gives the answer: tell those rows apart by position rather than by time. What was
      missing was any connection between the warning and the recipe, on any of the three pages
      that print it.

      The duplicate pairs are counted here rather than in pandas, which the suite does not
      have: the check is whether `time_s` and `channel` identify a row, which is the same
      question `pivot` asks.
    */
    const work = await mkdtemp(path.join(tmpdir(), 'edf2csv-pivot-'));
    try {
      const names = (await readdir(path.join(ROOT, 'test/fixtures/generated'))).filter((f) =>
        /\.(edf|bdf)$/u.test(f),
      );
      assert.ok(names.length > 40, 'fixtures should be generated before this runs');

      const breaks = [];
      let tables = 0;
      for (const name of names) {
        const out = path.join(work, name);
        const result = await run(
          process.execPath,
          [CLI, path.join(ROOT, 'test/fixtures/generated', name), '--out', out, '--layout', 'long'],
          { maxBuffer: 64 << 20 },
        ).catch((error) => error);
        let table;
        try {
          table = await readFile(path.join(out, 'signals.csv'), 'utf8');
        } catch {
          continue; // no signal table to reshape
        }
        tables++;

        const seen = new Set();
        let duplicated = false;
        for (const row of table.trimEnd().split('\n').slice(1)) {
          const first = row.indexOf(',');
          const last = row.lastIndexOf(',');
          const key = `${row.slice(0, first)} ${row.slice(first + 1, last)}`;
          if (seen.has(key)) {
            duplicated = true;
            break;
          }
          seen.add(key);
        }
        if (!duplicated) continue;

        breaks.push(name);
        // A reader who cannot pivot has to be able to find out why from the run itself.
        assert.match(
          String(result.stderr ?? ''),
          /^warning: /mu,
          `${name} has two rows sharing a time and a channel and the conversion said nothing`,
        );
      }

      assert.ok(tables > 40, `only ${tables} long tables were reshaped`);
      assert.deepEqual(
        breaks.sort(),
        ['records-overlapping.edf', 'repeating-fast.edf'],
        'the set of recordings that cannot be pivoted has changed',
      );

      // Every page that prints the recipe has to print the exception with it.
      const pages = ['cli-reference.md', 'faq.md', 'sampling-rates.md', 'output-files.md',
        'getting-started.md', 'recipes.md', 'edf-plus-annotations.md', 'correctness.md'];
      let offered = 0;
      for (const name of pages) {
        const page = await read(`website/content/${name}`);
        if (!page.includes('pivot(index=')) continue;
        offered++;
        // Whitespace-tolerant: the sentence is wrapped, and on one page the phrase spans
        // the break.
        assert.ok(
          /Index\s+contains\s+duplicate\s+entries/u.test(page),
          `${name} recommends pivot and does not say when it raises`,
        );
      }
      assert.equal(offered, 3, `expected three pages to show the pivot recipe, found ${offered}`);
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  });

  it('agrees with the CLI about what the exit codes are', async () => {
    // The reference states three codes and what each means. The meanings are prose, but the
    // set is not: a fourth code appearing with nothing said about it is the drift to catch.
    const source = await read('src/cli.ts');
    const declared = [...source.matchAll(/^const EXIT_[A-Z]+ = (\d+);$/gmu)].map((m) => Number(m[1]));
    assert.deepEqual(declared.sort(), [0, 1, 2], `the CLI now has exit codes ${declared}`);

    const reference = await read('website/content/cli-reference.md');
    const table = /## Exit codes([\s\S]*?)\n## /u.exec(reference);
    assert.ok(table, 'the exit code table is gone from the reference');
    for (const code of declared) {
      assert.match(table[1], new RegExp(`\`${code}\``, 'u'), `exit ${code} is not documented`);
    }

    /*
      And the README, which is the page npm shows and the one most readers see first. It
      stated the three and then "An interrupted run exits 130" — 143, which a scheduler's
      SIGTERM produces and 0.7.75 exists to make correct, was named only in the reference. A
      script reading the README's list has no name for the code it gets when systemd stops it.

      Read out of the reference rather than listed here, so the two pages cannot drift apart
      in either direction.
    */
    const documented = [...table[1].matchAll(/`(\d+)`/gu)].map((m) => m[1]);
    assert.ok(documented.length >= 4, `the reference now names ${documented}`);
    const readme = await read('README.md');
    const paragraph = /Exit codes:[\s\S]*?\n\n/u.exec(readme);
    assert.ok(paragraph, 'the README no longer states the exit codes');
    const absent = documented.filter((code) => !paragraph[0].includes(code));
    assert.deepEqual(absent, [], `the README does not name exit ${absent.join(', ')}`);
  });
});

/**
 * An object's key structure, ignoring values and array length.
 *
 * Arrays are described by the shape of their first element, since what matters is which keys
 * an entry has rather than how many entries a particular recording produced.
 */
function shapeOf(value) {
  if (Array.isArray(value)) return value.length > 0 ? [shapeOf(value[0])] : [];
  if (value === null || typeof value !== 'object') return typeof value;
  const shape = {};
  for (const key of Object.keys(value).sort()) shape[key] = shapeOf(value[key]);
  return shape;
}

/**
 * The codes a page enumerates, from the one construct on it that is a list of them.
 *
 * Each page lists them differently: a table of one code per row, a sentence of backticked
 * names, and a fenced block of bare names. Reading the construct rather than the page is
 * what keeps this from tripping over ordinary prose.
 */
function enumeratedCodes(page, text) {
  if (page.endsWith('warnings-and-errors.md')) {
    return [...text.matchAll(/^\| `([A-Z][A-Z_]+)` \|/gmu)].map((m) => m[1]);
  }
  if (page.endsWith('cli-reference.md')) {
    const sentence = /The `code` values are stable identifiers[^\n]*/u.exec(text);
    assert.ok(sentence, 'the code list sentence is gone from the reference');
    return [...sentence[0].matchAll(/`([A-Z][A-Z_]+)`/gu)].map((m) => m[1]);
  }
  const block = /```text\n((?:[A-Z][A-Z_ \n]+))```/u.exec(text);
  assert.ok(block, 'the diagnostic code block is gone from the API reference');
  return block[1].split(/\s+/u).filter(Boolean);
}

/**
 * Upper-case names in the documentation that are not diagnostic codes.
 *
 * Error codes, errno names and the format's own vocabulary all look the same in backticks.
 * Listing them is what lets the check above be strict about everything else.
 */
const ALSO_REAL = new Set([
  // Fatal reader errors: their own union, documented on the same page.
  'FILE_TOO_SMALL', 'BAD_HEADER_FIELD', 'NO_DATA_RECORDS', 'INVALID_SIGNAL_COUNT',
  'INVALID_RECORD_DURATION', 'UNREADABLE', 'NO_SAMPLES',
  // Conversion errors, checked against their own union above.
  'OUTPUT_EXISTS', 'OUTPUT_UNWRITABLE', 'INPUT_OUTPUT_COLLISION', 'INPUT_UNREADABLE',
  'UNSUPPORTED_REQUEST', 'CALLBACK_FAILED', 'WRITE_FAILED',
  // Errno names quoted in the write-failure hints.
  'ENOSPC', 'EDQUOT', 'EACCES', 'EPERM', 'EROFS', 'EISDIR', 'ENOENT', 'ENAMETOOLONG',
  'EMFILE', 'ENFILE', 'EPIPE', 'EFBIG',
  // The format's own names and other prose.
  'BIOSEMI', 'SPREADSHEET_ROW_LIMIT', 'DEFAULT_CHUNK_BYTES', 'TOOL_VERSION',
]);
