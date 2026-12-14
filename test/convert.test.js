/** Conversion tests: planning, channel selection, time ranges, and written output. */

import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, copyFile, mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
// A real shell, because the property under test is what a shell does with the text.
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  ChannelSelectionError,
  ConversionError,
  EdfFile,
  TimeRangeError,
  buildColumnNames,
  buildPlan,
  convert,
  parseTimeSpec,
  selectChannels,
} from '../dist/index.js';

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'generated');
const fixture = (name) => path.join(FIXTURES, name);

const temporaries = [];
async function outDir() {
  const dir = await mkdtemp(path.join(tmpdir(), 'edf2csv-test-'));
  temporaries.push(dir);
  return path.join(dir, 'out');
}
after(async () => {
  for (const dir of temporaries) await rm(dir, { recursive: true, force: true });
});

const readCsv = async (dir, name) =>
  (await readFile(path.join(dir, name), 'utf8')).trimEnd().split('\n');

async function planFor(name, options = {}) {
  const file = await EdfFile.open(fixture(name));
  try {
    return buildPlan(
      {
        signals: file.header.signals,
        recordDuration: file.header.recordDuration,
        recordCount: file.recordCount,
        hasAnnotationChannel: file.annotationSignals.length > 0,
      },
      options,
    );
  } finally {
    await file.close();
  }
}

describe('time specifications', () => {
  it('accepts the forms a researcher would actually type', () => {
    assert.equal(parseTimeSpec('90', '--start'), 90);
    assert.equal(parseTimeSpec('90s', '--start'), 90);
    assert.equal(parseTimeSpec('5m', '--start'), 300);
    assert.equal(parseTimeSpec('1h', '--start'), 3600);
    assert.equal(parseTimeSpec('1h30m', '--start'), 5400);
    assert.equal(parseTimeSpec('1h 30m 15s', '--start'), 5415);
    assert.equal(parseTimeSpec('00:30:00', '--start'), 1800);
    assert.equal(parseTimeSpec('30:00', '--start'), 1800);
    assert.equal(parseTimeSpec('250ms', '--start'), 0.25);
  });

  it('names the value even when the caller did not name it', () => {
    /*
      Every refusal in `parseTimeSpec` opens with the option's name, and the CLI passes the
      flag. This is also the function the api page sends other people's users to — "Use
      `parseTimeSpec` if you want to accept those forms from your own users" — and a caller
      who writes the one-argument call its neighbours take got

          TimeRangeError: undefined is empty. Try a value like 30s, 5m, or 00:30:00.

      on every one of the eleven messages in there. 0.7.x hardened the first argument for
      exactly that caller and left the one beside it able to put `undefined` at the front of
      the sentence.
    */
    for (const [value, name] of [['', undefined], ['1,5', undefined], [30, undefined],
      ['+1s', ''], ['1x', '   ']]) {
      assert.throws(() => parseTimeSpec(value, name), (error) => {
        assert.match(error.message, /^The value\b/u, error.message);
        assert.doesNotMatch(error.message, /undefined/u, error.message);
        return true;
      });
    }
    // A name that was given still opens the sentence, which is what the CLI relies on.
    assert.throws(() => parseTimeSpec('1,5', '--start'), (error) => {
      assert.match(error.message, /^--start "1,5" is not a time/u, error.message);
      return true;
    });
    assert.equal(parseTimeSpec('1h'), 3600, 'a valid value still parses without a name');
  });

  it('rejects input it only partly understands instead of guessing', () => {
    for (const bad of ['5x', '1h banana', '', 'abc', '00:99:00']) {
      assert.throws(() => parseTimeSpec(bad, '--start'), TimeRangeError, `should reject ${bad}`);
    }

    /*
      And input that is not text at all. The API page points other people's users at this
      function — "use `parseTimeSpec` if you want to accept those forms from your own users" —
      and a value out of a JSON config or a form field is a number as often as a string.
      `{ "start": 30 }` came back as `TypeError: input.trim is not a function`, a variable name
      from inside the parser thrown past a caller doing what the page said.
    */
    for (const bad of [30, null, undefined, {}, ['30s'], true]) {
      assert.throws(
        () => parseTimeSpec(bad, '--start'),
        (error) => {
          assert.ok(error instanceof TimeRangeError, `${JSON.stringify(bad)} threw ${error}`);
          assert.match(error.message, /^--start must be given as text, not /u);
          return true;
        },
      );
    }

    /*
      A space between a number and its unit is refused on purpose, and it is not input this
      only partly understands: the number parsed and the unit was found in the table. It came
      back as "is not a time I understand. Try 30s, 5m, 1h30m ..." — the message for something
      unreadable — with `5m` in the suggestions, one invisible character from what was typed.
    */
    for (const [typed, seconds] of [['5 min', 300], ['1 h 30 m', 5400], ['250 ms', 0.25]]) {
      assert.throws(
        () => parseTimeSpec(typed, '--start'),
        (error) => {
          assert.ok(error instanceof TimeRangeError, error);
          assert.match(error.message, /puts a space between a number and its unit/u, error.message);
          // The form it advises has to be one this parser takes, and to mean what was typed.
          const advised = /Write them together: (.+)$/u.exec(error.message);
          assert.ok(advised, error.message);
          assert.equal(parseTimeSpec(advised[1], '--start'), seconds, advised[1]);
          return true;
        },
        typed,
      );
    }

    /*
      And the other character that reaches that message with everything else about the value
      readable. A leading `+` is refused on purpose — `--decimals +5` and `--jobs +2` reject
      one flag over, and both quote the value back and say what is wrong with it — but this
      answered `+5s` with "is not a time I understand", which is not true of it, while the
      list of suggestions it sent the reader to check held `5m`.
    */
    for (const [typed, seconds] of [['+5s', 5], ['+90', 90], ['+1h30m', 5400], ['-+5s', -5]]) {
      assert.throws(
        () => parseTimeSpec(typed, '--start', true),
        (error) => {
          assert.ok(error instanceof TimeRangeError, error);
          assert.match(error.message, /begins with a plus/u, error.message);
          const advised = /Write the number on its own: (.+)$/u.exec(error.message);
          assert.ok(advised, error.message);
          assert.equal(parseTimeSpec(advised[1], '--start', true), seconds, advised[1]);
          return true;
        },
        typed,
      );
    }
  });

  it('takes an offset below zero, in every form, for the options that name a position', () => {
    /*
      A recording is timed from its first record's timekeeping annotation, which the format
      lets sit before zero — negative-origin.edf runs from -100 s to -97 s, and --info says
      "Timed from -100.000s (first sample; --start and --end use this clock)".

      Every offset on that clock was refused as "not a time I understand", so the line told
      the reader to type a number the parser would not take, and no window of such a file
      could be converted at all.

      The sign applies to the whole value rather than to its first term, which is the only
      reading that makes a compound form mean anything: -1h30m is ninety minutes before the
      origin, not sixty before and thirty after.
    */
    assert.equal(parseTimeSpec('-100', '--start', true), -100);
    assert.equal(parseTimeSpec('-100s', '--start', true), -100);
    assert.equal(parseTimeSpec('-1h30m', '--start', true), -5400);
    assert.equal(parseTimeSpec('-00:01:40', '--end', true), -100);
    assert.equal(parseTimeSpec('-250ms', '--end', true), -0.25);
    // The default is still the old rule, so nothing that does not ask for it changes.
    assert.throws(() => parseTimeSpec('-100', '--duration'), TimeRangeError);
    assert.throws(() => parseTimeSpec('-100', '--duration', false), TimeRangeError);
    /*
      And asked for as `=== true`, which is how every flag in this package is read. A
      truthiness test takes a value that is not a boolean as the opposite of what it says,
      and this function is the one the api page tells other people to point their own users
      at — so its third argument arrives from a config file, a query string, or a wrapper
      that did not coerce, exactly as `assertOptions` describes for the six flags:

          parseTimeSpec('-5s', '--duration', 'false')   // -5
          parseTimeSpec('-5s', '--duration', 'no')      // -5
          parseTimeSpec('-5s', '--duration', {})        // -5

      What each of them let through is a negative length of time, which is the one thing this
      argument exists to decide.
    */
    for (const asked of ['false', 'no', 'yes', 1, {}, [], 'true']) {
      assert.throws(
        () => parseTimeSpec('-100', '--duration', asked),
        TimeRangeError,
        `allowNegative: ${JSON.stringify(asked)} was taken for true`,
      );
    }

    // A sign on its own, a space after it, and the `+` no other numeric option here takes.
    for (const bad of ['-', '- 5', '+5', '-abc']) {
      assert.throws(
        () => parseTimeSpec(bad, '--start', true),
        TimeRangeError,
        `should reject ${bad}`,
      );
    }
  });

  it('refuses a value that overflows for overflowing, not for having a sign', async () => {
    /*
      One branch covered two rejections and had one sentence for them: `!Number.isFinite(value)
      || (!allowNegative && value < 0)` answered `is not a valid non-negative time`.

      A four-hundred-digit number is a positive value that `Number` returns as `Infinity`, so
      that sentence named the one thing about it that was not the problem. On `--start` and
      `--end` it was not a rule at all — both are parsed with the sign allowed, because a
      recording timed from before zero has no other way to be addressed, so overflow is the
      only way either of them reaches this check. `--start` answered a run of nines by calling
      it negative.

      All three forms overflow, so all three are checked: the bare number, the clock form's
      unbounded hours field, and a unit token.
    */
    const nines = '9'.repeat(400);
    for (const [option, allowNegative] of [['--start', true], ['--end', true], ['--duration', false]]) {
      for (const text of [nines, `${nines}:00:00`, `${nines}h`]) {
        assert.throws(
          () => parseTimeSpec(text, option, allowNegative),
          (error) => {
            assert.ok(error instanceof TimeRangeError, `${option} ${text.slice(0, 8)} threw ${error}`);
            assert.match(error.message, /is further from zero than a number of seconds can hold\./u);
            return true;
          },
        );
      }
    }
    // Negative and overflowing is still the overflow, on an option that takes a sign.
    assert.match(
      refusalOf(() => parseTimeSpec(`-${nines}`, '--start', true)),
      /is further from zero than a number of seconds can hold\./u,
    );
    // And a length below zero keeps the sentence that is about signs.
    assert.match(
      refusalOf(() => parseTimeSpec('-5', '--duration')),
      /--duration "-5" is not a valid non-negative time\./u,
    );
  });
});

/** The message a call refuses with, for comparing two refusals side by side. */
function refusalOf(call) {
  try {
    call();
  } catch (error) {
    return error.message;
  }
  return assert.fail('expected a refusal, and the call returned');
}

describe('column naming', () => {
  it('keeps EDF labels verbatim, spaces included', async () => {
    const file = await EdfFile.open(fixture('mixed-rates.edf'));
    const names = buildColumnNames(file.header.signals);
    assert.equal(names.get(0), 'EEG Fpz-Cz');
    await file.close();
  });

  it('disambiguates duplicate labels by signal position', async () => {
    const file = await EdfFile.open(fixture('quirky-labels.edf'));
    const names = buildColumnNames(file.header.signals);
    assert.equal(names.get(0), 'T8-P8_ch0');
    assert.equal(names.get(1), 'T8-P8_ch1');
    assert.equal(names.get(2), '-', 'a unique label is left alone even if it is odd');
    await file.close();
  });

  it('reads a comma decimal separator in every numeric field, the signal count included', async () => {
    // EdfFile.open worked out how much header to read with its own Number(), which tolerated
    // the NUL padding sloppy writers emit but not the comma decimal separator that
    // COMMA_DECIMAL exists to accept — and which the documentation lists this field among.
    // The signal headers were therefore never read, and the file died on a message that
    // refuted itself: "needs a 768-byte header, but the file is only 848 bytes".
    const file = await EdfFile.open(fixture('comma-decimal.edf'));
    assert.equal(file.header.signals.length, 2, 'the signal headers were read');
    assert.equal(file.header.recordDuration, 1);
    assert.ok(
      file.diagnostics.some((d) => d.code === 'COMMA_DECIMAL'),
      'the unusual separator is still reported',
    );
    await file.close();

    // And it converts to exactly what the same file with dots converts to.
    const commas = await outDir();
    const dots = await outDir();
    await convert(fixture('comma-decimal.edf'), { outputDir: commas, quiet: true });
    await convert(fixture('tiny.edf'), { outputDir: dots, quiet: true });
    assert.deepEqual(await readCsv(commas, 'signals.csv'), await readCsv(dots, 'signals.csv'));
  });

  it('names a channel whose label carries control characters', async () => {
    // --info has escaped these since it was written, because an ANSI escape in a header can
    // drive the reader's terminal. The CSV passes them through, which is right — losing what
    // the header says is not an improvement — but nothing said so, and `cat signals.csv` on
    // a channel labelled ESC[2J clears the terminal, while a script referencing that column
    // by name carries an invisible control character in it. NONPRINTABLE_LABEL has been
    // declared and documented as reserved since 0.1; this is it doing its job.
    const dir = await outDir();
    const result = await convert(fixture('control-labels.edf'), { outputDir: dir });

    const raised = result.diagnostics.filter((d) => d.code === 'NONPRINTABLE_LABEL');
    assert.equal(raised.length, 3, `expected one per affected signal: ${raised.length}`);
    assert.match(raised[0].message, /Signal 0's label and unit contain 2 control characters/u);
    assert.match(raised[0].message, /\\x1b/u, 'the bytes are named, escaped');
    assert.match(raised[1].message, /\\x07/u);
    // A tab is harmless to a terminal but makes a column name nobody can type reliably.
    assert.match(raised[2].message, /\\x09/u);
    assert.match(raised[0].hint, /--channels "#0"/u, 'the way to address it is given');

    // The label still reaches the CSV exactly as the header has it: this warns, it does not
    // rewrite. The fourth channel has nothing wrong with it and raises nothing.
    const header = (await readCsv(dir, 'signals.csv'))[0];
    assert.ok(header.includes(String.fromCharCode(27)), 'the escape is still in the column');
    assert.ok(header.includes('plain'));

    /*
      One of those bytes ends a row rather than sitting inside one.

      A carriage return is as legal in an 8-bit header field as an ESC, and CSV readers apply
      universal newlines outside quotes: unquoted, `EEG\rFpz` makes Python's `csv.reader` see
      six rows where the file has five and a header of `['time_s', 'EEG']` followed by a row
      `['Fpz']`. `NEEDS_QUOTING` has always covered it and nothing here asked — drop the `\r`
      from that class and every test in this suite still passed, on a file whose every row had
      moved.
    */
    const { escapeCsvField } = await import('../dist/format/csv.js');
    assert.equal(escapeCsvField('EEG\rFpz'), '"EEG\rFpz"');

    const scratch = await mkdtemp(path.join(tmpdir(), 'edf2csv-cr-'));
    temporaries.push(scratch);
    const { writeEdf } = await import('./fixtures/edf-writer.mjs');
    const returns = path.join(scratch, 'carriage-return.edf');
    writeEdf({
      path: returns,
      numRecords: 2,
      recordDuration: 1,
      signals: [
        { label: 'EEG\rFpz', dimension: 'uV', physMin: -100, physMax: 100, digMin: -2048,
          digMax: 2047, samplesPerRecord: 2, gen: (r, s) => r * 2 + s },
      ],
    });
    const crOut = await outDir();
    await convert(returns, { outputDir: crOut });
    const crHeader = (await readCsv(crOut, 'signals.csv'))[0];
    assert.equal(crHeader, 'time_s,"EEG\rFpz"', JSON.stringify(crHeader));
  });

  it('never advises a --channels command the shell cannot carry', async () => {
    /*
      This hint's whole job is telling you how to reach a channel whose header text you
      cannot type, so a command that fails is worse than no command. Three ways of failing
      were already closed: an empty label produced `--channels ""`, which exits 2; a comma in
      the label produced `--channels "EEG Fpz-Cz, ref"`, which splits into two names and exits
      2 on the first; and a label carrying the control byte itself cannot be typed at all.

      A double quote is the fourth, and it is worse than the others because the advice is not
      even well formed. With the control byte in the unit rather than the label, the hint took
      the "the column name is unaffected" branch and quoted the label back:

          The column name is unaffected, so --channels "EEG "A1"" still selects it.

      A shell collapses that to `--channels "EEG A1"`, and the tool then refuses with
      `No channel named "EEG A1". Did you mean "EEG "A1""?` — pointing back at the label the
      hint had just told the reader to type.

      `$` and a backtick are the fifth and sixth, and they were the ones left. A shell expands
      both inside double quotes, so `--channels "EEG $ref"` arrives as `EEG ` and exits 2 on a
      channel the file does not have, while a backtick opens a command substitution the pasted
      line never closes. This asserted the fix rather than the property — it required the
      position for a quoted label, which is one command that works out of several — so the
      three labels below are checked for what the sentence above actually says: whatever the
      hint prints, a shell has to hand it back unchanged.
    */
    const scratch = await mkdtemp(path.join(tmpdir(), 'edf2csv-quoted-'));
    temporaries.push(scratch);
    const { writeEdf } = await import('./fixtures/edf-writer.mjs');

    for (const [name, label] of [
      ['quoted', 'EEG "A1"'],
      ['dollar', 'EEG $ref'],
      ['backtick', `EEG ${String.fromCharCode(96)}x`],
    ]) {
      const file = path.join(scratch, `${name}-label.edf`);
      writeEdf({
        path: file,
        numRecords: 1,
        recordDuration: 1,
        signals: [
          {
            // The control byte is in the UNIT, so the label itself is typeable — which is what
            // sends this down the branch that quotes the label back.
            label,
            dimension: `u${String.fromCharCode(7)}V`,
            physMin: -100, physMax: 100, digMin: -1000, digMax: 1000,
            samplesPerRecord: 2, gen: () => 100,
          },
        ],
      });

      const { diagnostics } = await convert(file, { outputDir: await outDir(), quiet: true });
      const raised = diagnostics.find((d) => d.code === 'NONPRINTABLE_LABEL');
      assert.ok(raised, `${name}: the control byte in the unit must still be reported`);

      // Up to the words that follow it, so a quoted argument is taken whole.
      const advised = /--channels (.+?) (?:still selects it|rather than by name)/u.exec(raised.hint);
      assert.ok(advised, `${name}: the hint names no --channels argument: ${raised.hint}`);
      // What a shell hands back, checked by running one rather than by reasoning about it.
      const arrives = execFileSync('/bin/sh', ['-c', `printf %s ${advised[1]}`], {
        encoding: 'utf8',
      });
      assert.ok(
        arrives === '#0' || arrives === label,
        `${name}: --channels ${advised[1]} reaches the tool as ${JSON.stringify(arrives)}`,
      );
    }
  });

  it('describes a recording whose end runs past what a double can hold', async () => {
    /*
      Three records of 1e308 seconds. Both halves of that are a header a conforming writer can
      produce — the record-duration field is eight characters and `1e308` is five, and an EDF+D
      timekeeping TAL states an onset in plain digits of any length — and the third record is
      past what a double can hold, so the recording's end is Infinity.

      `sameInstant` compared against it with a relative tolerance, and a relative tolerance has
      nothing to be relative to at infinity: `Math.abs(0 - Infinity)` is Infinity, the
      allowance beside it is Infinity, and `Infinity <= Infinity` made every instant the same
      instant as the end. So the default window — the one nobody asks for — was refused:

          $ edf2csv rec.edf --info
          error: --start 0s is at or past the end of this unknown recording.

      Exit 2 for a file, naming a flag the command did not carry, quoting the word
      `formatDuration` uses for a number it will not print. `--info` is the command that would
      have explained the file, and it was the one that could not run.

      Underneath it, the estimate: a record whose start is itself non-finite reached
      `Infinity - Infinity` and answered `NaN`, so the line read "Would write NaN rows,
      roughly NaN B." for a conversion that goes on to write eight. Eight is right — a record
      with no place on the clock has no sample that passes the range test, which is what the
      conversion already did with it — and the estimate is documented as exact.
    */
    const scratch = await mkdtemp(path.join(tmpdir(), 'edf2csv-overflow-'));
    temporaries.push(scratch);
    const { writeEdf } = await import('./fixtures/edf-writer.mjs');
    const file = path.join(scratch, 'overflowing.edf');
    const starts = ['+0', '+1e308', '+2e308'];
    writeEdf({
      path: file, reserved: 'EDF+D', numRecords: 3, recordDuration: 1e308,
      talsForRecord: (r) => `${starts[r]}\u0014\u0014\u0000`,
      signals: [
        { label: 'EEG', dimension: 'uV', physMin: -250, physMax: 250, digMin: -2048,
          digMax: 2047, samplesPerRecord: 4, gen: (r, s) => r * 4 + s },
        { label: 'EDF Annotations', dimension: '', physMin: -1, physMax: 1, digMin: -32768,
          digMax: 32767, samplesPerRecord: 30, annotations: true },
      ],
    });

    const dir = await outDir();
    const result = await convert(file, { outputDir: dir });
    try {
      assert.equal(result.plan.estimate.rows, 8, 'the two placeable records, four samples each');
      assert.ok(Number.isFinite(result.plan.estimate.bytes), 'and a size, not a NaN');
      const written = (await readFile(path.join(dir, 'signals.csv'), 'utf8')).trimEnd().split('\n');
      assert.equal(written.length - 1, result.plan.estimate.rows, 'which is what it writes');
    } finally {
      await result.file.close();
    }
  });

  it('reports records stored out of chronological order, in the singular too', async () => {
    /*
      An EDF+D recording may store its records in any order, and the rows are written in file
      order — so `time_s` comes out 0, 0.5, 10, 10.5, 5, 5.5 and does not increase. recipes.md
      told readers `merge_asof` was safe because "Both frames must be sorted on the join key,
      which they already are", which is true of an ordinary recording and false of this one;
      pandas raises `ValueError: left keys must be sorted` on it.

      The warning that says so counted with a hard-coded verb: "1 data record start earlier
      than the record before it".
    */
    const scratch = await mkdtemp(path.join(tmpdir(), 'edf2csv-order-'));
    temporaries.push(scratch);
    const { writeEdf, buildTal } = await import('./fixtures/edf-writer.mjs');
    const build = (name, starts) => {
      const file = path.join(scratch, `${name}.edf`);
      writeEdf({
        path: file, reserved: 'EDF+D', numRecords: starts.length, recordDuration: 1,
        talsForRecord: (r) => buildTal(starts[r]),
        signals: [
          { label: 'EEG', dimension: 'uV', physMin: -100, physMax: 100, digMin: -1000,
            digMax: 1000, samplesPerRecord: 2, gen: (r, s) => r * 2 + s },
          { label: 'EDF Annotations', dimension: '', physMin: -1, physMax: 1, digMin: -32768,
            digMax: 32767, samplesPerRecord: 60, annotations: true },
        ],
      });
      return file;
    };

    const dir = await outDir();
    const one = await convert(build('one', [0, 10, 5]), { outputDir: dir });
    const said = one.diagnostics.find((d) => /earlier than the record before/u.test(d.message));
    assert.ok(said, JSON.stringify(one.diagnostics));
    assert.match(said.message, /1 data record starts earlier than the record before it\./u, said.message);

    // The column really is out of order, which is what the warning is for.
    const times = (await readCsv(dir, 'signals.csv')).slice(1).map((r) => Number(r.split(',')[0]));
    assert.deepEqual(times, [0, 0.5, 10, 10.5, 5, 5.5]);
    assert.ok(times.some((t, i) => i > 0 && t < times[i - 1]), 'the column is sorted after all');

    // Two of them read as two.
    const many = await convert(build('many', [0, 10, 5, 2]), { outputDir: await outDir() });
    const plural = many.diagnostics.find((d) => /earlier than the record before/u.test(d.message));
    assert.ok(plural, JSON.stringify(many.diagnostics));
    assert.match(plural.message, /2 data records start earlier than the record before them\./u, plural.message);
  });

  it('withdraws the timing promise on a file that cannot keep it', async () => {
    /*
      The header parser raises DISCONTINUOUS with "Each row carries its true recording time,
      so gaps stay visible instead of being closed" — true of an EDF+D conversion when the
      record times can be read. On a file marked EDF+D with no annotation channel they cannot,
      and the very next warning in the same run said the opposite: "Times are written as if
      the records were contiguous. Any gaps are lost." Two warnings printed together, the
      second denying the first, over a time column that runs contiguously from zero.

      The parser cannot know — whether the starts can be derived is settled after the
      annotation channel has been read.
    */
    const scratch = await mkdtemp(path.join(tmpdir(), 'edf2csv-promise-'));
    temporaries.push(scratch);
    const { writeEdf } = await import('./fixtures/edf-writer.mjs');
    const untimed = path.join(scratch, 'untimed.edf');
    writeEdf({
      path: untimed, reserved: 'EDF+D', numRecords: 3, recordDuration: 1,
      signals: [{ label: 'EEG', dimension: 'uV', physMin: -100, physMax: 100, digMin: -1000,
        digMax: 1000, samplesPerRecord: 4, gen: (r, s) => r * 4 + s }],
    });

    const dir = await outDir();
    const result = await convert(untimed, { outputDir: dir });
    const marked = result.diagnostics.find((d) => d.code === 'DISCONTINUOUS' && /need not be contiguous in time/u.test(d.message));
    assert.ok(marked, JSON.stringify(result.diagnostics));
    assert.doesNotMatch(marked.hint, /gaps stay visible/u, marked.hint);
    // The format page said EDF+D records "aren't contiguous"; like the warning, they need not be.
    const format = await readFile(new URL('../website/content/edf-format.md', import.meta.url), 'utf8');
    assert.doesNotMatch(format.replace(/\s+/gu, ' '), /aren't contiguous in time/u,
      'edf-format.md says EDF+D records are never contiguous');

    // The claim it withdrew really is false here: the column runs straight from zero.
    const rows = (await readCsv(dir, 'signals.csv')).slice(1, 3).map((r) => r.split(',')[0]);
    assert.deepEqual(rows, ['0.000', '0.250']);

    // And the two warnings no longer contradict each other.
    const lost = result.diagnostics.find((d) => /no annotation channel/u.test(d.message));
    assert.ok(lost, JSON.stringify(result.diagnostics));

    /*
      And the sentence above the hint, which made a claim of its own from the same field.

      "its data records are not contiguous in time" is a fact about the records, asserted by a
      function that has read none of them — and an EDF+D file whose records sit end to end is
      unusual and perfectly legal. The rest of the report already knows: `--info` prints the
      `Time span` line only when the span and the duration differ, so on such a file it stays
      silent while this warning three lines below it said the opposite.
    */
    const contiguous = path.join(scratch, 'contiguous-d.edf');
    const { buildTal } = await import('./fixtures/edf-writer.mjs');
    writeEdf({
      path: contiguous, reserved: 'EDF+D', numRecords: 2, recordDuration: 1,
      talsForRecord: (r) => buildTal(r),
      signals: [
        { label: 'EEG', dimension: 'uV', physMin: -100, physMax: 100, digMin: -1000,
          digMax: 1000, samplesPerRecord: 2, gen: (r, s) => r * 2 + s },
        { label: 'EDF Annotations', annotations: true, samplesPerRecord: 30, dimension: '',
          physMin: -1, physMax: 1, digMin: -32768, digMax: 32767 },
      ],
    });
    const endToEnd = await convert(contiguous, { outputDir: await outDir(), quiet: true });
    const said = endToEnd.diagnostics.find((d) => d.code === 'DISCONTINUOUS');
    assert.ok(said, JSON.stringify(endToEnd.diagnostics));
    assert.match(said.message, /marked discontinuous \(EDF\+D\): its data records need not be/u, said.message);
    // The records of this one really are contiguous, which is why the old sentence was wrong.
    assert.equal(endToEnd.plan.range.recordingEndSeconds - endToEnd.plan.range.recordingStartSeconds, 2);

    /*
      A file that can keep the promise keeps it. `discontinuous.edf` has the timekeeping, and
      its rows really do carry the gap.
    */
    const good = await outDir();
    const proper = await convert(fixture('discontinuous.edf'), { outputDir: good });
    const kept = proper.diagnostics.find((d) => d.code === 'DISCONTINUOUS');
    assert.ok(kept, JSON.stringify(proper.diagnostics));
    assert.match(kept.hint, /gaps stay visible/u, kept.hint);
    const times = (await readCsv(good, 'signals.csv')).slice(1).map((r) => Number(r.split(',')[0]));
    assert.ok(Math.max(...times) > 9, `the gap is not in the column: ${times.slice(-3)}`);
  });

  it('spells the continuity markers the way the file spells them', async () => {
    /*
      `continuity` normalises `BDF+C` to the internal `EDF+C` tag, and that tag reached the
      message: a BDF+ recording was told it is "marked continuous (EDF+C)" — a string the file
      does not contain — and advised it "should have been marked EDF+D", which is not a value
      BDF+ defines. A reader grepping the header for either finds nothing.

      The sibling discontinuous warning has substituted the BDF spelling since 0.3.x. Same
      code, same header field, and the continuous branch never got it.
    */
    const scratch = await mkdtemp(path.join(tmpdir(), 'edf2csv-bdfc-'));
    temporaries.push(scratch);
    const { writeEdf, buildTal } = await import('./fixtures/edf-writer.mjs');
    const recording = path.join(scratch, 'contradicts.bdf');
    writeEdf({
      path: recording, bdf: true, reserved: 'BDF+C', numRecords: 3, recordDuration: 1,
      talsForRecord: (r) => buildTal([1, 6, 11][r]),
      signals: [
        { label: 'A1', dimension: 'uV', physMin: -262144, physMax: 262144, digMin: -8388608,
          digMax: 8388607, samplesPerRecord: 4, gen: (r, s) => r * 4 + s },
        { label: 'BDF Annotations', dimension: '', physMin: -1, physMax: 1, digMin: -8388608,
          digMax: 8388607, samplesPerRecord: 16, annotations: true },
      ],
    });

    const bdf = await convert(recording, { outputDir: await outDir() });
    const said = bdf.diagnostics.find((d) => /marked continuous/u.test(d.message));
    assert.ok(said, JSON.stringify(bdf.diagnostics));
    assert.match(said.message, /marked continuous \(BDF\+C\)/u, said.message);
    assert.match(said.hint, /should have been marked BDF\+D/u, said.hint);
    // Neither EDF marker may appear, since neither is in the file.
    assert.doesNotMatch(`${said.message} ${said.hint}`, /EDF\+[CD]/u, said.message);

    // An EDF file keeps the EDF spelling, and the count agrees with its verb.
    const edf = await convert(fixture('continuous-liar.edf'), { outputDir: await outDir() });
    const other = edf.diagnostics.find((d) => /marked continuous/u.test(d.message));
    assert.ok(other, JSON.stringify(edf.diagnostics));
    assert.match(other.message, /marked continuous \(EDF\+C\)/u, other.message);
    assert.match(other.message, /1 of its 3 data records says it starts/u, other.message);
  });

  it('says when the annotations and the samples are on different clocks', async () => {
    /*
      The reserved field decides whether the origin is applied; the annotation channel is
      found by its label. So a file carrying an annotation channel whose timekeeping says the
      records begin at 1000s, with no EDF+C or EDF+D marker, had its samples timed from zero
      and its events exported at their stated onsets — signals.csv opening at 0.000 and
      annotations.csv putting the event at 1000.5, from one conversion, with nothing said.

      output-files promises the opposite: "`onset_s` is on the same clock as `time_s` in the
      signal files."
    */
    const scratch = await mkdtemp(path.join(tmpdir(), 'edf2csv-nomarker-'));
    temporaries.push(scratch);
    const { writeEdf, buildTal } = await import('./fixtures/edf-writer.mjs');
    const signals = [
      { label: 'EEG', dimension: 'uV', physMin: -100, physMax: 100, digMin: -2048, digMax: 2047,
        samplesPerRecord: 4, gen: (r, s) => r * 4 + s },
      { label: 'EDF Annotations', dimension: '', physMin: -1, physMax: 1, digMin: -32768,
        digMax: 32767, samplesPerRecord: 60, annotations: true },
    ];
    const build = (name, reserved, origin) => {
      const file = path.join(scratch, `${name}.edf`);
      writeEdf({
        path: file, reserved, numRecords: 3, recordDuration: 1, signals,
        talsForRecord: (r) =>
          buildTal(origin + r, r === 1 ? [{ onset: origin + 1.5, duration: null, text: 'event' }] : []),
      });
      return file;
    };

    const dir = await outDir();
    const unmarked = await convert(build('unmarked', '', 1000), { outputDir: dir });
    const raised = unmarked.diagnostics.filter((d) => d.code === 'MISSING_EDF_PLUS_MARKER');
    assert.equal(raised.length, 1, JSON.stringify(unmarked.diagnostics));
    assert.match(raised[0].message, /begin at 1000s/u, raised[0].message);

    // The disagreement the warning is about is really there.
    const firstSample = (await readCsv(dir, 'signals.csv'))[1].split(',')[0];
    const firstOnset = (await readCsv(dir, 'annotations.csv'))[1].split(',')[0];
    assert.equal(firstSample, '0.000');
    assert.equal(firstOnset, '1001.5');

    // Marked EDF+C, the origin is applied and there is nothing to warn about.
    const marked = await outDir();
    const proper = await convert(build('marked', 'EDF+C', 1000), { outputDir: marked });
    assert.ok(
      !proper.diagnostics.some((d) => d.code === 'MISSING_EDF_PLUS_MARKER'),
      JSON.stringify(proper.diagnostics),
    );
    assert.equal((await readCsv(marked, 'signals.csv'))[1].split(',')[0], '1000.000');

    // And an unmarked file whose records begin at zero has no disagreement to report.
    const zero = await convert(build('zero', '', 0), { outputDir: await outDir() });
    assert.ok(
      !zero.diagnostics.some((d) => d.code === 'MISSING_EDF_PLUS_MARKER'),
      JSON.stringify(zero.diagnostics),
    );
  });

  it('calls a conversion whole when it wrote the whole recording', async () => {
    /*
      `whole_recording` is `clampedEnd >= latest`, and `latest` is
      `recordCount * recordDuration` — which for 6003 records of 0.1s is 600.3000000000001,
      not the 600.3 the file's length prints as. So `--end 600.3` wrote every sample the
      recording has, byte-identical to a bare conversion, and metadata.json called it partial
      while the bare run called it whole. One conversion, two answers, on the field a pipeline
      reads to decide whether it has the lot.
    */
    const scratch = await mkdtemp(path.join(tmpdir(), 'edf2csv-whole-'));
    temporaries.push(scratch);
    const { writeEdf } = await import('./fixtures/edf-writer.mjs');
    const recording = path.join(scratch, 'tenmin.edf');
    writeEdf({
      path: recording, numRecords: 6003, recordDuration: 0.1,
      signals: [{ label: 'EEG', dimension: 'uV', physMin: -250, physMax: 250, digMin: -2048,
        digMax: 2047, samplesPerRecord: 10, gen: (r, s) => ((r * 10 + s) % 400) - 200 }],
    });
    assert.ok(6003 * 0.1 > 600.3, 'the product no longer overshoots, so this proves nothing');

    const bare = await outDir();
    const ended = await outDir();
    await convert(recording, { outputDir: bare });
    await convert(recording, { outputDir: ended, end: 600.3 });

    // Same bytes out, so the two runs must describe themselves the same way.
    assert.equal(
      await readFile(path.join(bare, 'signals.csv'), 'utf8'),
      await readFile(path.join(ended, 'signals.csv'), 'utf8'),
      'the two runs did not write the same file, so this is testing the wrong thing',
    );
    for (const dir of [bare, ended]) {
      const metadata = JSON.parse(await readFile(path.join(dir, 'metadata.json'), 'utf8'));
      assert.equal(metadata.conversion.whole_recording, true, `${dir} called itself partial`);
    }

    // A window that really is partial still says so.
    const half = await outDir();
    await convert(recording, { outputDir: half, end: 300 });
    const partial = JSON.parse(await readFile(path.join(half, 'metadata.json'), 'utf8'));
    assert.equal(partial.conversion.whole_recording, false);

    /*
      And both ends of that window are clamped to the recording, not just the far one.

      output-files calls the pair "the resolved time window". The end has always been
      resolved — `--end 999h` is documented as converting to the end, silently — and the start
      was recorded as typed, so `--start=-500` on this recording wrote every sample and
      described itself as running from -500s. `end_seconds - start_seconds` then gives a span
      no conversion took.

      Clamped to where the recording begins rather than to zero: a recording is timed from its
      first record and need not start there.
    */
    const early = await outDir();
    await convert(recording, { outputDir: early, start: -500 });
    const before = JSON.parse(await readFile(path.join(early, 'metadata.json'), 'utf8'));
    assert.equal(before.conversion.start_seconds, 0, 'a start before the recording is clamped');
    assert.equal(before.conversion.whole_recording, true);
    assert.equal(
      await readFile(path.join(early, 'signals.csv'), 'utf8'),
      await readFile(path.join(bare, 'signals.csv'), 'utf8'),
      'clamping the bound must not change a byte of the output',
    );

    // On a recording timed from before zero, that bound is where it begins.
    const shifted = await outDir();
    await convert(fixture('negative-origin.edf'), { outputDir: shifted, start: -500 });
    const timed = JSON.parse(await readFile(path.join(shifted, 'metadata.json'), 'utf8'));
    assert.equal(timed.conversion.start_seconds, -100);
    assert.equal(timed.conversion.end_seconds, -97);

    /*
      And a window that lies entirely before the recording keeps the bounds as asked for.

      There is no overlap to clamp to, so raising the start to where the recording begins puts
      it past the end and describes the request backwards. EMPTY_WINDOW quotes both bounds and
      its hint is about the window sitting before the data, which needs the window it was
      given: "(30.000s to 0.001s)" is not a window anyone asked for.
    */
    const missed = await outDir();
    const away = await convert(fixture('late-start.edf'), {
      outputDir: missed, start: 0, duration: 0.001,
    });
    const empty = away.diagnostics.find((d) => d.code === 'EMPTY_WINDOW');
    assert.ok(empty, JSON.stringify(away.diagnostics));
    assert.match(empty.message, /\(0\.000s to 0\.001s\)/u, empty.message);
    const missedMeta = JSON.parse(await readFile(path.join(missed, 'metadata.json'), 'utf8'));
    assert.ok(
      missedMeta.conversion.start_seconds < missedMeta.conversion.end_seconds,
      JSON.stringify(missedMeta.conversion),
    );
  });

  it('never predicts fewer bytes than it writes, sign included', async () => {
    /*
      Both estimates measured the time column against the window's far end, unsigned, while
      the value column beside them already allowed for a sign. A recording timed from before
      zero prints `-100.000` where that budgeted for `100.000`, so every row came out a byte
      short: 203 predicted against 216 written.

      An estimate reading low is the one direction the correctness page says it never goes,
      and the sweep that asserts it over every fixture could not see this, because every
      fixture began at zero or later. `negative-origin.edf` is why there is one now.
    */
    for (const layout of ['wide', 'long']) {
      const dir = await outDir();
      const result = await convert(fixture('negative-origin.edf'), { outputDir: dir, layout });
      const name = result.files.find((f) => f.name.startsWith('signals')).name;
      const actual = Buffer.byteLength(await readFile(path.join(dir, name)));
      assert.ok(
        result.plan.estimate.bytes >= actual,
        `${layout}: predicted ${result.plan.estimate.bytes} for a file of ${actual} bytes`,
      );
    }

    // Not vacuous: the file really is timed from before zero, and its cells carry the sign.
    const dir = await outDir();
    await convert(fixture('negative-origin.edf'), { outputDir: dir });
    const first = (await readCsv(dir, 'signals.csv'))[1];
    assert.match(first, /^-100\.000,/u, first);
  });

  it('says when a record duration is too small to give a sampling rate at all', async () => {
    /*
      `samplesPerRecord / recordDuration` is a double. Four samples in a 1e-308 second record
      is Infinity, and `1 / Infinity` is 0 — so the resolution check's `step > 0` guard was
      false and it said nothing, while every sample was dropped and the run exited 0. The one
      warning printed was EMPTY_WINDOW's "This recording's 2 data records carry no samples in
      range", untrue twice over: the records carry eight samples, and no range was asked for.

      One power of ten away, at 1e-300, the same file converts all eight rows with the
      resolution warning. The same guard `decimalsAreClamped` had before 0.5.83, one column
      over: a step of exactly zero is no resolution at all, not nothing to report.
    */
    const scratch = await mkdtemp(path.join(tmpdir(), 'edf2csv-rate-'));
    temporaries.push(scratch);
    const { writeEdf } = await import('./fixtures/edf-writer.mjs');
    const build = (duration) => {
      const file = path.join(scratch, `d${duration}.edf`);
      writeEdf({
        path: file, numRecords: 2, recordDuration: duration,
        signals: [{
          label: 'CH1', dimension: 'uV', physMin: -100, physMax: 100, digMin: -32768,
          digMax: 32767, samplesPerRecord: 4, gen: (r, s) => (r * 4 + s) * 1000,
        }],
      });
      return file;
    };

    const over = await convert(build('1e-308'), { outputDir: await outDir() });
    const rate = over.diagnostics.filter((d) => d.code === 'TIME_RESOLUTION');
    assert.equal(rate.length, 1, JSON.stringify(over.diagnostics));
    assert.match(rate[0].message, /sampling rate of Infinity Hz/u, rate[0].message);
    assert.match(rate[0].message, /no rows are written/u, rate[0].message);

    // And the account that was false is gone, since this one explains the same zero.
    assert.ok(
      !over.diagnostics.some((d) => d.code === 'EMPTY_WINDOW'),
      `EMPTY_WINDOW still claims a range nobody asked for: ${JSON.stringify(over.diagnostics)}`,
    );

    /*
      The neighbour a power of ten away is untouched: a finite rate, every row written, and
      the warning that says so. Its hint promises "Every sample is written, in order", which
      is why the overflow case needed a branch of its own rather than this message.
    */
    const dir = await outDir();
    const under = await convert(build('1e-300'), { outputDir: dir });
    const finite = under.diagnostics.filter((d) => d.code === 'TIME_RESOLUTION');
    assert.equal(finite.length, 1, JSON.stringify(under.diagnostics));
    assert.match(finite[0].hint, /Every sample is written, in order/u, finite[0].hint);
    assert.equal((await readCsv(dir, 'signals.csv')).length - 1, 8, 'all eight rows');

    // An ordinary recording says nothing about resolution at all.
    const ordinary = await convert(fixture('tiny.edf'), { outputDir: await outDir() });
    assert.ok(
      !ordinary.diagnostics.some((d) => d.code === 'TIME_RESOLUTION'),
      JSON.stringify(ordinary.diagnostics),
    );
  });

  it('does not turn a span it cannot scale into a flat channel', async () => {
    /*
      The gain is the physical span over the digital range. A span of 2e-320 across 65,536
      codes is 3e-325 — below the smallest subnormal double, so it underflows to +0, and the
      scaler's flat-range branch handed every code the same physical value. Eight samples
      spanning digital -16,000 to +12,000 came out as one repeated number, with no diagnostic
      anywhere and `--strict` exiting 0.

      One power of ten away the same file raises VALUE_RESOLUTION, and a genuinely flat range
      raises DEGENERATE_PHYSICAL_RANGE, so this was the one gap in a row of neighbours that
      all report themselves. It is the same fact as the overflow case the scaler already
      handled — the span cannot be turned into a mapping — and gets the same answer.
    */
    const scratch = await mkdtemp(path.join(tmpdir(), 'edf2csv-underflow-'));
    temporaries.push(scratch);
    const { writeEdf } = await import('./fixtures/edf-writer.mjs');
    const build = (name, physMin, physMax) => {
      const file = path.join(scratch, `${name}.edf`);
      writeEdf({
        path: file, numRecords: 2, recordDuration: 1,
        signals: [{
          label: 'MAG', dimension: 'T', physMin, physMax, digMin: -32768, digMax: 32767,
          samplesPerRecord: 4, gen: (r, s) => (r * 4 + s) * 4000 - 16000,
        }],
      });
      return file;
    };

    // The span underflows: reported, and the cells left empty rather than filled with a
    // constant the header does not justify.
    const tiny = await convert(build('tiny', '-1e-320', '1e-320'), { outputDir: await outDir() });
    const raised = tiny.diagnostics.filter((d) => d.code === 'UNUSABLE_PHYSICAL_RANGE');
    assert.equal(raised.length, 1, JSON.stringify(tiny.diagnostics));
    assert.match(raised[0].message, /too small to represent/u, raised[0].message);

    const dir = await outDir();
    await convert(build('tiny2', '-1e-320', '1e-320'), { outputDir: dir });
    const cells = (await readCsv(dir, 'signals.csv')).slice(1).map((row) => row.split(',')[1]);
    assert.deepEqual([...new Set(cells)], [''], `expected empty cells, got ${[...new Set(cells)]}`);

    /*
      A genuinely flat range keeps its constant. That mapping is defined — every sample really
      is that value — and it has its own diagnostic, so folding it in here would replace a
      true column with empty cells.
    */
    const flatDir = await outDir();
    const flat = await convert(build('flat', '5', '5'), { outputDir: flatDir });
    assert.ok(
      flat.diagnostics.some((d) => d.code === 'DEGENERATE_PHYSICAL_RANGE'),
      JSON.stringify(flat.diagnostics),
    );
    const flatCells = (await readCsv(flatDir, 'signals.csv')).slice(1).map((row) => row.split(',')[1]);
    assert.deepEqual([...new Set(flatCells)], ['5.000'], 'a flat range still writes its value');

    /*
      And the overflow this comment calls "the same fact ... the scaler already handled", which
      nothing reached. The two failures are one range apart: a span below the smallest
      subnormal underflows to a gain of +0, and a span above the largest double overflows to a
      gain of Infinity. Both mean there is no mapping, and both are written as empty cells.

      `-1e308` to `1e308` fits EDF's eight-character physical bounds with three to spare, so
      this is a header a writer can produce. Give the overflow branch a number instead of NaN —
      `physicalMin`, which is what it returned before 0.5.x, or a zero — and every one of these
      tests still passes while that channel prints a column of one repeated 309-digit constant
      for samples that are genuinely different.
    */
    const hugeDir = await outDir();
    const huge = await convert(build('huge', '-1e308', '1e308'), { outputDir: hugeDir });
    const overflowed = huge.diagnostics.filter((d) => d.code === 'UNUSABLE_PHYSICAL_RANGE');
    assert.equal(overflowed.length, 1, JSON.stringify(huge.diagnostics));
    assert.match(overflowed[0].message, /too large to represent/u, overflowed[0].message);
    const hugeCells = (await readCsv(hugeDir, 'signals.csv')).slice(1).map((row) => row.split(',')[1]);
    assert.deepEqual([...new Set(hugeCells)], [''], `expected empty cells, got ${[...new Set(hugeCells)]}`);

    // One power of ten in, the span is a double and the channel converts normally.
    const okDir = await outDir();
    const inRange = await convert(build('inrange', '-1e307', '1e307'), { outputDir: okDir });
    assert.deepEqual(
      inRange.diagnostics.filter((d) => d.code === 'UNUSABLE_PHYSICAL_RANGE'),
      [],
      JSON.stringify(inRange.diagnostics),
    );
    const okCells = (await readCsv(okDir, 'signals.csv')).slice(1).map((row) => row.split(',')[1]);
    assert.ok(new Set(okCells).size > 1, `distinct samples must stay distinct: ${okCells.join(' ')}`);

    // And an ordinary calibration is untouched.
    const ordinary = await convert(fixture('tiny.edf'), { outputDir: await outDir() });
    assert.ok(
      !ordinary.diagnostics.some((d) => d.code === 'UNUSABLE_PHYSICAL_RANGE'),
      JSON.stringify(ordinary.diagnostics),
    );

    /*
      And a run with no cells to leave empty, which is what its three neighbours say there.
      `--annotations-only` converts no samples at all, and `--channels` converts none for the
      channels it leaves out — the same branch, reached with a different reason in the
      sentence. "Its cells are left empty" describes a signal table neither run writes for
      this channel.
    */
    const unwritten = await convert(build('nocells', '-1e-320', '1e-320'), {
      outputDir: await outDir(),
      annotationsOnly: true,
    });
    const said = unwritten.diagnostics.find((d) => d.code === 'UNUSABLE_PHYSICAL_RANGE');
    assert.ok(said, JSON.stringify(unwritten.diagnostics));
    assert.match(said.hint, /no cells to leave empty/u, said.hint);
    assert.match(said.hint, /channels\.csv still records the physical range/u, said.hint);
  });

  it('names the column an unlabelled channel really gets', async () => {
    /*
      EMPTY_LABEL promised `signal_<index>`, which is right only while nothing else claims that
      name — and EDF labels are free text, so a channel may literally be labelled `signal_0`.
      Then both collide and both are suffixed, and the one sentence the run printed named a
      column that exists in neither signals.csv nor channels.csv:

          warning: Signal 0 has no label. It will appear as "signal_0".
          time_s,signal_0_ch0,signal_0_ch1

      The other half was silent: the channel that genuinely carries `signal_0` lost its own
      column to the collision, and DUPLICATE_LABEL did not fire because the two labels are not
      the same label.

      The message was raised inside the header loop, where the later channels do not exist yet,
      so it could not have known. It is raised after the loop now.
    */
    const scratch = await mkdtemp(path.join(tmpdir(), 'edf2csv-blank-'));
    temporaries.push(scratch);
    const { writeEdf } = await import('./fixtures/edf-writer.mjs');
    const base = {
      dimension: 'uV', physMin: -100, physMax: 100, digMin: -1000, digMax: 1000,
      samplesPerRecord: 4, gen: (r, i) => r * 4 + i,
    };

    const cases = [
      ['collides', [{ label: '', ...base }, { label: 'signal_0', ...base }]],
      ['plain', [{ label: '', ...base }, { label: 'ok', ...base }]],
    ];
    for (const [name, signals] of cases) {
      const recording = path.join(scratch, `${name}.edf`);
      writeEdf({ path: recording, numRecords: 2, recordDuration: 1, signals });
      const dir = await outDir();
      const result = await convert(recording, { outputDir: dir });

      const empty = result.diagnostics.filter((d) => d.code === 'EMPTY_LABEL');
      assert.equal(empty.length, 1, `${name}: ${JSON.stringify(result.diagnostics)}`);

      /*
        The claim checked against the file rather than against the wording: every column name
        the message quotes has to be one signals.csv actually has. That is the property that
        broke, and it holds whatever the sentence is rewritten to say.
      */
      const columns = (await readCsv(dir, 'signals.csv'))[0].split(',').slice(1);
      const quoted = [...empty[0].message.matchAll(/"([^"]+)"/gu)].map((m) => m[1]);
      const named = quoted.filter((text) => /^signal_\d/u.test(text));
      assert.ok(named.length > 0, `${name}: the message quotes no column-like name`);
      for (const claim of named) {
        if (name === 'plain') {
          assert.ok(columns.includes(claim), `${name}: message says ${claim}, file has ${columns}`);
        } else {
          // Under a collision the message quotes the name that was *taken*, and says both are
          // suffixed instead — so that exact name must NOT be a column.
          assert.ok(!columns.includes(claim), `${name}: ${claim} should have been suffixed away`);
          assert.ok(
            columns.every((c) => c.startsWith(`${claim}_ch`)),
            `${name}: expected both columns suffixed, got ${columns}`,
          );
        }
      }

      // And the collision case explains the other channel too, which nothing did before.
      if (name === 'collides') assert.match(empty[0].message, /signal 1 already carries/u);

      /*
        And a run with no column to put it in. `--annotations-only` writes no signal table at
        all, and `--channels` writes none for a channel it leaves out — "It will appear as
        `signal_0`" names a column neither run has, which is the rewrite its two neighbouring
        label warnings have had since 0.9.19.
      */
      for (const options of [{ annotationsOnly: true }, { channels: ['#1'] }]) {
        const unwritten = await convert(recording, { outputDir: await outDir(), ...options });
        const said = unwritten.diagnostics.find((d) => d.code === 'EMPTY_LABEL');
        assert.ok(said, `${name}: ${JSON.stringify(unwritten.diagnostics)}`);
        assert.doesNotMatch(said.message, /It will appear as|both columns are suffixed/u, said.message);
        assert.match(said.message, /channels\.csv's column cells?/u, said.message);
      }
    }
  });

  it('says which field carries the control byte, and what that costs', async () => {
    /*
      The message said "label or unit" and then made two claims that are only true of a label:
      that the bytes "will appear in the CSV column name", and that "the name cannot be typed".
      A channel labelled plainly `ECG` in a unit of `u\x07V` got both. Its column is `ECG`,
      `--channels ECG` selects it and exits 0, and the byte is in channels.csv's `unit` cell —
      which the warning never mentioned. Three sentences, none true of the file that raised it,
      on a warning whose whole job is to say where an invisible byte went.
    */
    const scratch = await mkdtemp(path.join(tmpdir(), 'edf2csv-ctrl-'));
    temporaries.push(scratch);
    const { writeEdf } = await import('./fixtures/edf-writer.mjs');
    const recording = path.join(scratch, 'ctrl-unit.edf');
    writeEdf({
      path: recording,
      numRecords: 2,
      recordDuration: 1,
      signals: [
        { label: 'ECG', dimension: `u${String.fromCharCode(7)}V`, physMin: -100, physMax: 100,
          digMin: -1000, digMax: 1000, samplesPerRecord: 4, gen: (r, i) => r * 4 + i },
      ],
    });

    const dir = await outDir();
    const result = await convert(recording, { outputDir: dir });
    const raised = result.diagnostics.filter((d) => d.code === 'NONPRINTABLE_LABEL');
    assert.equal(raised.length, 1, JSON.stringify(result.diagnostics));
    assert.match(raised[0].message, /Signal 0's unit contains 1 control character/u, raised[0].message);

    /*
      And the other two free-text fields, which were not checked at all. `transducer` and
      `prefiltering` are header text exactly as the label and the unit are, and they land in
      channels.csv exactly as the unit does — so an ESC byte in a transducer reached the CSV
      raw with nothing said, and `cat channels.csv` would drive the terminal. That is the
      hazard this warning exists for, two columns over.
    */
    const withTransducer = path.join(scratch, 'transducer.edf');
    writeEdf({
      path: withTransducer, numRecords: 2, recordDuration: 1,
      signals: [{
        label: 'EEG', dimension: 'uV', physMin: -100, physMax: 100, digMin: -1000,
        digMax: 1000, samplesPerRecord: 4, transducer: `AgAgCl${String.fromCharCode(27)}[2J`,
        gen: () => 0,
      }],
    });
    const other = await outDir();
    const transducer = await convert(withTransducer, { outputDir: other });
    const flagged = transducer.diagnostics.filter((d) => d.code === 'NONPRINTABLE_LABEL');
    assert.equal(flagged.length, 1, JSON.stringify(transducer.diagnostics));
    assert.match(flagged[0].message, /Signal 0's transducer contains/u, flagged[0].message);
    assert.doesNotMatch(flagged[0].hint, /cannot be typed/u, flagged[0].hint);
    // The byte really is in the file it names.
    const row = (await readCsv(other, 'channels.csv'))[1];
    assert.ok(row.includes(String.fromCharCode(27)), row);
    assert.match(raised[0].message, /channels\.csv's unit cell/u, raised[0].message);
    assert.doesNotMatch(raised[0].hint, /cannot be typed/u, raised[0].hint);

    // Both claims the old message made, checked against the file rather than against a regex.
    assert.equal((await readCsv(dir, 'signals.csv'))[0], 'time_s,ECG', 'the column is unaffected');
    const byName = await convert(recording, { outputDir: await outDir(), channels: ['ECG'] });
    assert.equal(byName.files.length > 0, true, 'and the name is perfectly typeable');
    // The byte really is in the unit cell, which is what the message now points at.
    const unit = (await readCsv(dir, 'channels.csv'))[1].split(',')[3];
    assert.ok(unit.includes(String.fromCharCode(7)), unit);
  });

  it('keeps the list of bytes it names to a readable length', async () => {
    /*
      The header decides how many distinct control codes it carries, and it decided how long
      this warning got. Four free-text fields of 16, 8, 80 and 80 bytes hold 63 of them
      comfortably, and the message joined all 63:

          warning: Signal 0's label, unit and transducer contain 63 control characters
          (\x01, \x02, ... \x9e), which will appear in the CSV column name and in
          the channels.csv of any conversion that writes one, exactly as the header has them.

      549 characters on one line. `listed` is the helper this codebase wrote for that exact
      problem, and every other file-sized enumeration in a diagnostic already goes through it.
    */
    const scratch = await mkdtemp(path.join(tmpdir(), 'edf2csv-manyctrl-'));
    temporaries.push(scratch);
    const { writeEdf } = await import('./fixtures/edf-writer.mjs');
    const many = path.join(scratch, 'many-control.edf');
    const range = (start, count) =>
      Array.from({ length: count }, (_, i) => String.fromCharCode(start + i)).join('');
    writeEdf({
      path: many, numRecords: 1, recordDuration: 1,
      signals: [{
        label: range(1, 15), dimension: range(16, 8), transducer: range(24, 8) + range(127, 32),
        physMin: -100, physMax: 100, digMin: -1000, digMax: 1000, samplesPerRecord: 2,
        gen: () => 1,
      }],
    });
    const file = await EdfFile.open(many);
    const raised = file.diagnostics.filter((d) => d.code === 'NONPRINTABLE_LABEL');
    await file.close();
    assert.equal(raised.length, 1, JSON.stringify(file.diagnostics));
    const { message } = raised[0];
    // The count is still exact; it is the naming of every one of them that is cut.
    assert.match(message, /contain 63 control characters/u, message);
    assert.match(message, /\(\\x01, \\x02, \\x03, \\x04, \\x05, \\x06, \\x07, \\x08 and 55 more\)/u, message);
    // 549 characters before, 222 after, on a header that is free to ask for more of them.
    // 0.8.52 added a clause about the file the cell fields reach, which is fixed text.
    assert.ok(message.length < 300, `${message.length} characters: ${message}`);
  });

  it('leaves an ordinary label alone', async () => {
    for (const name of ['tiny.edf', 'mixed-rates.edf', 'quirky-labels.edf', 'annotations.edf']) {
      const file = await EdfFile.open(fixture(name));
      const noisy = file.diagnostics.filter((d) => d.code === 'NONPRINTABLE_LABEL');
      await file.close();
      assert.deepEqual(noisy, [], `${name} should not raise NONPRINTABLE_LABEL`);
    }
  });

  it('names the format the file is in when it says annotations are not in it', async () => {
    /*
      "Plain EDF files carry no annotations" was the hint for every recording that reaches
      `--annotations-only` without an annotation channel, and two kinds of file reach it that
      are not plain EDF. A BioSemi `.bdf` was told about a format it is not in — while the page
      beside this warning names both: "Plain EDF and plain BDF carry no annotations at all."

      And a header saying `EDF+C` with no annotation channel is not a file for which having no
      events is ordinary. EDF+ keeps its events in that channel and is required to have one, so
      the sentence read as reassurance about a file that is malformed.
    */
    const scratch = await mkdtemp(path.join(tmpdir(), 'edf2csv-noann-'));
    temporaries.push(scratch);
    const { writeEdf } = await import('./fixtures/edf-writer.mjs');
    const marked = path.join(scratch, 'plus-without-channel.edf');
    writeEdf({
      path: marked, reserved: 'EDF+C', numRecords: 2, recordDuration: 1,
      signals: [{ label: 'ch1', dimension: 'uV', physMin: -100, physMax: 100, digMin: -1000,
        digMax: 1000, samplesPerRecord: 4, gen: (r, s) => r * 4 + s }],
    });

    const cases = [
      [fixture('tiny.edf'), /^Plain EDF files carry no annotations\./u],
      [fixture('biosemi.bdf'), /^Plain BDF files carry no annotations\./u],
      [marked, /^The header marks this EDF\+ \(continuous\), and that format keeps its events/u],
    ];
    for (const [recording, expected] of cases) {
      const result = await convert(recording, { outputDir: await outDir(), annotationsOnly: true });
      const raised = result.diagnostics.filter((d) => d.code === 'NO_ANNOTATIONS');
      assert.equal(raised.length, 1, `${recording}: ${JSON.stringify(result.diagnostics)}`);
      assert.match(raised[0].hint, expected, `${recording}: ${raised[0].hint}`);
      // Whatever it says about the format, the way out is the same and still there.
      assert.match(raised[0].hint, /Convert without --annotations-only to get the signals\./u);
    }
  });

  it('names the third place a renamed channel can land, when it is the only one', async () => {
    /*
      0.8.24 gave this sentence a long-layout branch, because a long signals.csv names a
      channel in its `channel` column rather than in a column of its own. `--annotations-only`
      writes neither table, and was told its column had been renamed:

          warning: Signal 2 is labelled "T8_ch0", which is also the column name another
                   channel's "_ch" suffix produces, so its column is "T8_ch0_ch2".
                   Column names are unique; look this channel up in channels.csv by its
                   signal_index.

      The rename still happens — the names have to agree with channels.csv and across runs —
      and it shows up in exactly one place: that file's `column` cell.
    */
    const modes = [
      [{}, /so its column is "T8_ch0_ch2"\./u],
      [{ layout: 'long' }, /so it is named "T8_ch0_ch2" in the channel column\./u],
      [{ annotationsOnly: true }, /so it is named "T8_ch0_ch2" in channels\.csv's column cell\./u],
    ];
    for (const [options, expected] of modes) {
      const dir = await outDir();
      const result = await convert(fixture('label-suffix-collision.edf'), { outputDir: dir, ...options });
      const renamed = result.diagnostics.find(
        (d) => d.code === 'DUPLICATE_LABEL' && /is labelled/u.test(d.message),
      );
      assert.ok(renamed, JSON.stringify(result.diagnostics));
      assert.match(renamed.message, expected, renamed.message);
      // The cell it names is the one the run writes the name into.
      const columns = (await readCsv(dir, 'channels.csv')).slice(1).map((r) => r.split(',')[0]);
      assert.ok(columns.includes('T8_ch0_ch2'), columns.join(', '));
    }

    // And the hint calls it a column only where there is one.
    const events = await convert(fixture('label-suffix-collision.edf'), {
      outputDir: await outDir(), annotationsOnly: true,
    });
    const hint = events.diagnostics.find(
      (d) => d.code === 'DUPLICATE_LABEL' && /is labelled/u.test(d.message),
    ).hint;
    assert.match(hint, /^Channel names are unique/u, hint);
  });

  it('does not promise a column per channel in the layout that has none', async () => {
    /*
      One run raised DUPLICATE_LABEL twice, from two places, disagreeing about the layout it
      was writing:

          warning: 2 signals share the label "T8" (positions #0, #1).
                   Their columns are suffixed with the signal number so they stay
                   distinguishable.
          warning: Signal 2 is labelled "T8_ch0", ... so it is named "T8_ch0_ch2" in the
                   channel column.

      A long signals.csv has three columns — time_s, channel, value — and none of them comes
      from a label. The plan raises the second warning and knows the layout; the header raises
      the first and is parsed before any layout is chosen, so its sentence names both.
    */
    const long = await outDir();
    const result = await convert(fixture('label-suffix-collision.edf'), {
      outputDir: long, layout: 'long',
    });
    const duplicates = result.diagnostics.filter((d) => d.code === 'DUPLICATE_LABEL');
    assert.ok(duplicates.length >= 2, JSON.stringify(result.diagnostics));
    // Checked against the file rather than against a phrase: these are the only columns.
    assert.equal((await readCsv(long, 'signals.csv'))[0], 'time_s,channel,value');
    for (const diagnostic of duplicates) {
      assert.doesNotMatch(diagnostic.hint, /\bcolumns are suffixed\b/u, diagnostic.hint);
      assert.match(diagnostic.hint, /channel column|Channel names are unique/u, diagnostic.hint);
    }

    // And the wide layout, where a column per channel is exactly what it gets.
    const wide = await outDir();
    const columns = await convert(fixture('label-suffix-collision.edf'), { outputDir: wide });
    const fromHeader = columns.diagnostics.find(
      (d) => d.code === 'DUPLICATE_LABEL' && /share the label/u.test(d.message),
    );
    assert.match(fromHeader.hint, /a column name each in the wide layout/u, fromHeader.hint);
    assert.equal((await readCsv(wide, 'signals.csv'))[0], 'time_s,T8_ch0_ch0,T8_ch1,T8_ch0_ch2');
  });

  it('checks the suffix against the file, not only against the label it disambiguates', async () => {
    // `_ch<index>` is unique among the channels sharing a label, and nothing stopped it from
    // landing on a label some other channel already had. T8, T8, T8_ch0 — all three legal —
    // produced `time_s,T8_ch0,T8_ch1,T8_ch0`: two columns with one name, while the warning
    // beside it promised the suffix kept them distinguishable. channels.csv listed the same
    // name against two signal indices, so the join it exists for could not resolve it
    // either, and df["T8_ch0"] returns one of the two with nothing to say which.
    const file = await EdfFile.open(fixture('label-suffix-collision.edf'));
    const names = buildColumnNames(file.header.signals);
    await file.close();

    assert.equal(new Set(names.values()).size, names.size, `not unique: ${[...names.values()]}`);
    assert.equal(names.get(1), 'T8_ch1', 'a name nothing contests is left where it was');

    // The channel that lost its own label to another's suffix is named in a warning, since
    // its column is the one thing in the output that no longer matches the file.
    const dir = await outDir();
    const result = await convert(fixture('label-suffix-collision.edf'), { outputDir: dir });
    const notice = result.diagnostics.find((d) => /also the column name/u.test(d.message));
    assert.ok(notice, `the renamed channel must be reported: ${JSON.stringify(result.diagnostics)}`);
    assert.match(notice.message, /Signal 2 is labelled "T8_ch0"/u);

    // Every column resolves to exactly one channel, in signals.csv and in channels.csv both.
    const header = (await readCsv(dir, 'signals.csv'))[0].split(',');
    assert.equal(new Set(header).size, header.length, `duplicate columns: ${header}`);
    const columns = (await readCsv(dir, 'channels.csv')).slice(1).map((row) => row.split(',')[0]);
    assert.deepEqual(columns, header.slice(1), 'channels.csv describes the columns written');
    assert.equal(new Set(columns).size, columns.length);
  });

  it('counts the time column as a name a channel cannot have', async () => {
    /*
      The check above holds the channel columns unique among themselves. `time_s` is not one of
      them — no file supplies it, the writer puts it in front — so a channel labelled `time_s`
      collided with it and nothing noticed: the header came out `time_s,time_s,ECG`, exit 0,
      no warning, and channels.csv gave the channel's column as `time_s`.

      Every read-back the documentation offers resolves that to one of the two columns without
      saying which, and the two readers it names disagree: pandas `index_col="time_s"` takes
      the time column and Python's own `csv.DictReader` keeps the last, which is the channel.
      A label of `time_s` is legal — EDF labels are free text — and this is what a montage
      exported from a tool that already had a time column looks like.
    */
    const scratch = await mkdtemp(path.join(tmpdir(), 'edf2csv-timecol-'));
    temporaries.push(scratch);
    const { writeEdf } = await import('./fixtures/edf-writer.mjs');
    const input = path.join(scratch, 'time-s-label.edf');
    const base = { dimension: 'uV', physMin: -100, physMax: 100, digMin: -1000, digMax: 1000 };
    writeEdf({
      path: input,
      numRecords: 1,
      recordDuration: 1,
      signals: [
        { label: 'time_s', ...base, samplesPerRecord: 2, gen: () => 500 },
        { label: 'ECG', ...base, samplesPerRecord: 2, gen: (r, s) => s },
      ],
    });

    const dir = await outDir();
    const result = await convert(input, { outputDir: dir });

    const header = (await readCsv(dir, 'signals.csv'))[0].split(',');
    assert.equal(header[0], 'time_s', 'the time column keeps the name');
    assert.equal(new Set(header).size, header.length, `duplicate columns: ${header}`);

    const notice = result.diagnostics.find((d) => /time column/u.test(d.message));
    assert.ok(notice, `the renamed channel must be reported: ${JSON.stringify(result.diagnostics)}`);
    assert.match(notice.message, /Signal 0 is labelled "time_s".*"time_s_ch0"/u);

    // channels.csv describes the columns actually written, so the join it exists for resolves.
    const columns = (await readCsv(dir, 'channels.csv')).slice(1).map((row) => row.split(',')[0]);
    assert.deepEqual(columns, header.slice(1), 'channels.csv describes the columns written');

    // And the label itself still selects the channel: what moved is the column, not the name
    // the file gives it, which is what --channels matches on.
    const picked = await outDir();
    await convert(input, { outputDir: picked, channels: ['time_s'], quiet: true });
    assert.deepEqual((await readCsv(picked, 'signals.csv'))[0].split(','), [
      'time_s',
      'time_s_ch0',
    ]);
  });

  it('does not offer a selection that leaves the time column exactly as it was', async () => {
    /*
      TIME_RESOLUTION ended on "or convert one rate at a time with --channels". Following it
      parses, runs, exits 0 and prints the same warning back, so the only thing it changes is
      whether the reader believes the column is fixed.

      It cannot work in either layout. `timeDecimals` is a function of the rate alone, and in
      the wide layout each rate already has its own file and its own precision — a narrowed
      conversion writes the same column. In the long layout the shared column takes the finest
      precision in the conversion, so dropping rates can only coarsen it.

      Checked by taking the advice: the same recording narrowed to the rate that raised the
      warning, in both layouts, and the warning has to come back with the same rate in it every
      time. If some future selection did fix the column, this is what would notice.
    */
    const scratch = await mkdtemp(path.join(tmpdir(), 'edf2csv-timeres-'));
    temporaries.push(scratch);
    const { writeEdf } = await import('./fixtures/edf-writer.mjs');
    const input = path.join(scratch, 'two-fast.edf');
    const base = { dimension: 'uV', physMin: -100, physMax: 100, digMin: -1000, digMax: 1000 };
    // 1e-15 s records: three samples in one is 3e15 Hz, whose reciprocal never terminates and
    // whose interval is finer than the fifteen places that are the ceiling. One sample in the
    // same record is 1e15 Hz, which lands exactly on the ceiling and does not raise.
    writeEdf({
      path: input,
      numRecords: 2,
      recordDuration: 1e-15,
      signals: [
        { label: 'fast', ...base, samplesPerRecord: 3, gen: (r, s) => r * 3 + s },
        { label: 'slower', ...base, samplesPerRecord: 1, gen: (r) => r },
      ],
    });

    const raised = async (options) => {
      const result = await convert(input, { outputDir: await outDir(), quiet: true, ...options });
      return result.diagnostics.filter((d) => d.code === 'TIME_RESOLUTION');
    };

    for (const options of [
      {},
      { channels: ['fast'] },
      { layout: 'long' },
      { layout: 'long', channels: ['fast'] },
    ]) {
      const found = await raised(options);
      assert.equal(found.length, 1, `${JSON.stringify(options)}: ${JSON.stringify(found)}`);
      assert.match(found[0].message, /3000000000000000 Hz sample faster/u);
      assert.doesNotMatch(
        found[0].hint,
        /--channels/u,
        'the hint offers a selection that leaves the column exactly as it was',
      );
    }
  });

  it('does not tell a long-layout run that a column was renamed', async () => {
    /*
      The warning above was written for the wide layout and printed in both:

          warning: Signal 0 is labelled "time_s", which is the name of the time column every
                   signals.csv starts with, so its column is "time_s_ch0".
                   Column names are unique; look this channel up in channels.csv by its
                   signal_index.

      A long signals.csv has three columns — `time_s`, `channel`, `value` — and none of them
      comes from a label: a channel appears there as a value in the `channel` column. So the
      sentence named a column the file does not have, to avoid a collision it cannot have, and
      the hint promised uniqueness about three fixed strings.

      The rename is right either way, so only the noun moves. Asserted against the header the
      run actually wrote, since "there is no such column" is the whole of the claim.
    */
    const scratch = await mkdtemp(path.join(tmpdir(), 'edf2csv-longname-'));
    temporaries.push(scratch);
    const { writeEdf } = await import('./fixtures/edf-writer.mjs');
    const input = path.join(scratch, 'time-s-label.edf');
    const base = { dimension: 'uV', physMin: -100, physMax: 100, digMin: -1000, digMax: 1000 };
    writeEdf({
      path: input,
      numRecords: 1,
      recordDuration: 1,
      signals: [
        { label: 'time_s', ...base, samplesPerRecord: 2, gen: () => 500 },
        { label: 'ECG', ...base, samplesPerRecord: 2, gen: (r, s) => s },
      ],
    });

    const dir = await outDir();
    const result = await convert(input, { outputDir: dir, layout: 'long' });
    const rows = await readCsv(dir, 'signals.csv');
    assert.deepEqual(rows[0].split(','), ['time_s', 'channel', 'value']);
    assert.ok(
      rows.slice(1).some((row) => row.split(',')[1] === 'time_s_ch0'),
      'the renamed channel still appears under its new name, as a value',
    );

    const notice = result.diagnostics.find((d) => /time column/u.test(d.message));
    assert.ok(notice, `the renamed channel must be reported: ${JSON.stringify(result.diagnostics)}`);
    assert.match(notice.message, /so it is named "time_s_ch0" in the channel column\.$/u);
    assert.doesNotMatch(notice.message, /its column is/u);
    assert.match(notice.hint, /^Channel names are unique/u);

    // And the wide layout keeps the sentence that is true of it, unchanged.
    const wide = await outDir();
    const asWide = await convert(input, { outputDir: wide });
    const wideNotice = asWide.diagnostics.find((d) => /time column/u.test(d.message));
    assert.match(wideNotice.message, /so its column is "time_s_ch0"\.$/u);
    assert.match(wideNotice.hint, /^Column names are unique/u);
  });
});

describe('an empty result', () => {
  it('says so when the window lands where there is no data', async () => {
    // A window can select nothing without being past the end of the recording: between the
    // last sample and the nominal end of the last record, or inside a gap. What came out was
    // a signals.csv holding its header and nothing else, exit 0, no warning, --strict
    // passing — which is exactly what a successful extraction of an empty range looks like.
    // Everywhere else a request that produces nothing says so.
    const continuous = await outDir();
    const past = await convert(fixture('tiny.edf'), { outputDir: continuous, start: 1.95 });
    assert.deepEqual(await readCsv(continuous, 'signals.csv'), ['time_s,ch1,ch2']);
    const first = past.diagnostics.find((d) => d.code === 'EMPTY_WINDOW');
    assert.ok(first, `no warning: ${JSON.stringify(past.diagnostics)}`);
    assert.match(first.message, /1\.950s to 2\.000s/u, 'the window is quoted back');

    // The same thing on a discontinuous file, where the window falls inside the gap between
    // the records at 1s and 10s.
    const gap = await outDir();
    const inside = await convert(fixture('discontinuous.edf'), {
      outputDir: gap, start: 2, end: 10,
    });
    assert.ok(inside.diagnostics.some((d) => d.code === 'EMPTY_WINDOW'));

    // And an ordinary conversion is left alone.
    const ordinary = await outDir();
    const whole = await convert(fixture('tiny.edf'), { outputDir: ordinary });
    assert.ok(!whole.diagnostics.some((d) => d.code === 'EMPTY_WINDOW'));

    /*
      And one rate's file empty while the run has rows, which the check above cannot see: it
      asks whether the conversion wrote any rows, and a rate group is what gets a file.
      mixed-rates.edf runs at 256, 128 and 1 Hz, so a window of a hundredth of a second holds
      samples of the first two and none of the third — and what came out was a summary line
      reading `signals_1hz.csv 0 rows`, exit 0, no warning and --strict passing, where the
      same empty file arrived at through a window that empties every rate raises EMPTY_WINDOW
      and fails it.

      Its own code, because EMPTY_WINDOW means the run produced nothing — what a script
      watching for a useless conversion matches on — and this run produced 5 rows.
    */
    const partial = await outDir();
    const some = await convert(fixture('mixed-rates.edf'), {
      outputDir: partial, start: 0.01, end: 0.02,
    });
    const rate = some.diagnostics.find((d) => d.code === 'EMPTY_RATE_WINDOW');
    assert.ok(rate, `no warning: ${JSON.stringify(some.diagnostics.map((d) => d.code))}`);
    assert.match(rate.message, /at 1 Hz, so signals_1hz\.csv holds its header and no data/u, rate.message);
    assert.match(rate.hint, /does hold samples at 256 Hz, 128 Hz/u, rate.hint);
    assert.ok(
      !some.diagnostics.some((d) => d.code === 'EMPTY_WINDOW'),
      'the run wrote rows, so it is not an empty result',
    );
    assert.deepEqual(await readCsv(partial, 'signals_1hz.csv'), ['time_s,Temp rectal']);
    assert.ok((await readCsv(partial, 'signals_256hz.csv')).length > 1, 'and the fast rate has rows');

    /*
      The long layout puts every rate in one table, so a rate with no samples in the window
      costs it rows rather than a file, and there is no empty file to report.
    */
    const asLong = await outDir();
    const together = await convert(fixture('mixed-rates.edf'), {
      outputDir: asLong, start: 0.01, end: 0.02, layout: 'long',
    });
    assert.ok(!together.diagnostics.some((d) => d.code === 'EMPTY_RATE_WINDOW'));
  });

  it('does not describe cells of a channel whose rate the window emptied', async () => {
    /*
      The third way a channel ends up with no cells, after --annotations-only and the channels
      --channels leaves out. A rate group is what gets a file, so a window a hundredth of a
      second wide leaves a 1 Hz channel's file holding its header while a 256 Hz channel in
      the same recording keeps rows — and "Its cells carry that value" was as untrue of the
      first as it is of a channel nothing converts at all. The run-level sentences are not
      touched, because the run does write rows.
    */
    const { writeEdf } = await import('./fixtures/edf-writer.mjs');
    const dir = await mkdtemp(path.join(tmpdir(), 'edf2csv-rate-cells-'));
    temporaries.push(dir);
    const base = { dimension: 'uV', physMin: -100, physMax: 100, digMin: -2048, digMax: 2047,
      gen: (r, s) => r + s };
    const input = path.join(dir, 'part.edf');
    writeEdf({
      path: input, numRecords: 2, recordDuration: 1,
      signals: [
        { ...base, label: 'fast', samplesPerRecord: 4 },
        { ...base, label: 'slowflat', samplesPerRecord: 1, physMin: 0, physMax: 0 },
      ],
    });

    const narrow = await outDir();
    const some = await convert(input, { outputDir: narrow, start: 0.1, end: 0.4 });
    const cells = some.diagnostics.find((d) => d.code === 'DEGENERATE_PHYSICAL_RANGE');
    assert.ok(cells, JSON.stringify(some.diagnostics.map((d) => d.code)));
    assert.match(cells.message, /would convert to the same value/u, cells.message);
    assert.match(
      cells.hint,
      /^No samples are converted for a window holding none of this channel's samples\./u,
      cells.hint,
    );
    assert.deepEqual(await readCsv(narrow, 'signals_1hz.csv'), ['time_s,slowflat']);

    // And a window that holds its samples keeps the sentence that is true of it.
    const whole = await outDir();
    const all = await convert(input, { outputDir: whole });
    const kept = all.diagnostics.find((d) => d.code === 'DEGENERATE_PHYSICAL_RANGE');
    assert.match(kept.message, /so every sample converts to the same value/u, kept.message);
    assert.match(kept.hint, /^Its cells carry that value/u, kept.hint);
  });

  it('leaves the paths that write no signal files alone', async () => {
    // --annotations-only writes no signal table by design, and a file with no signal
    // channels has none to write; neither is an empty window and neither should say so.
    for (const [name, options] of [
      ['annotations.edf', { annotationsOnly: true }],
      ['annotations-only.edf', {}],
    ]) {
      const dir = await outDir();
      const result = await convert(fixture(name), { outputDir: dir, ...options });
      assert.ok(
        !result.diagnostics.some((d) => d.code === 'EMPTY_WINDOW'),
        `${name} raised EMPTY_WINDOW`,
      );
    }
  });
});

describe('what the library says about itself', () => {
  it('keeps the answer about the input changing after the file is closed', async () => {
    // convert() closes the file before it returns, and changedSinceOpen() returned false on
    // a closed handle — so result.file.changedSinceOpen() denied the very change the
    // INPUT_CHANGED diagnostic in the same result object had just reported. One object, two
    // answers. False is not something a closed descriptor can know.
    const { writeEdf } = await import('./fixtures/edf-writer.mjs');
    const { copyFileSync } = await import('node:fs');

    const scratch = await mkdtemp(path.join(tmpdir(), 'edf2csv-closed-'));
    temporaries.push(scratch);
    const signals = [{
      label: 'ch1', dimension: 'uV', physMin: -100, physMax: 100,
      digMin: -1000, digMax: 1000, samplesPerRecord: 256, gen: (r, s) => (r + s) % 1000,
    }];
    const small = path.join(scratch, 'small.edf');
    const large = path.join(scratch, 'large.edf');
    const live = path.join(scratch, 'live.edf');
    writeEdf({ path: small, numRecords: 2000, recordDuration: 1, signals });
    writeEdf({ path: large, numRecords: 3000, recordDuration: 1, signals });
    copyFileSync(small, live);

    let swapped = false;
    const changed = await convert(live, {
      outputDir: await outDir(),
      quiet: true,
      onProgress: () => {
        if (swapped) return;
        swapped = true;
        copyFileSync(large, live);
      },
    });
    assert.ok(changed.diagnostics.some((d) => d.code === 'INPUT_CHANGED'));
    assert.equal(await changed.file.changedSinceOpen(), true, 'the result must agree with itself');

    const still = await convert(fixture('tiny.edf'), { outputDir: await outDir(), quiet: true });
    assert.equal(await still.file.changedSinceOpen(), false);
  });

  it('blames the caller when the caller\'s callback is what failed', async () => {
    // onProgress ran inside the same try that turns a stream failure into WRITE_FAILED, so a
    // callback that threw came back as `Writing to "out" failed: caller bug`, advising the
    // reader to check a destination that was working perfectly. The same misattribution the
    // write hints carried until 0.4.36, one layer up.
    const { ConversionError } = await import('../dist/index.js');
    const thrown = new Error('caller bug');

    await assert.rejects(
      convert(fixture('long-stream.edf'), {
        outputDir: await outDir(),
        quiet: true,
        onProgress: () => {
          throw thrown;
        },
      }),
      (error) => {
        assert.ok(error instanceof ConversionError, `got ${error}`);
        assert.equal(error.code, 'CALLBACK_FAILED', 'not a write failure');
        assert.match(error.message, /The onProgress callback threw: caller bug/u);
        assert.ok(!/Writing to/u.test(error.message), 'the destination is not the problem');
        assert.match(error.hint, /not the recording or the destination/u);
        // The stack that matters is the caller's, so it is kept rather than flattened.
        assert.equal(error.cause, thrown);
        return true;
      },
    );
  });
});

describe('option checking', () => {
  it('rejects a value the command line would reject, and writes nothing', async () => {
    // The CLI has always validated these; the library did not, so the same value behaved
    // differently depending on how it arrived. `decimals: NaN` resolved successfully having
    // written whole numbers into a column the caller asked for decimals in — no error, no
    // warning, output that looks deliberate. `decimals: -1` came back as a bare RangeError
    // from inside toFixed, naming nothing the caller had written. `start: NaN` created the
    // directory, wrote signals.csv, then failed with a message about the input being
    // unreadable: a partial conversion, blamed on the file.
    const { OptionError } = await import('../dist/index.js');
    const { existsSync } = await import('node:fs');

    const cases = [
      [{ decimals: NaN }, /decimals must be a whole number between 0 and 20, got NaN/u],
      [{ decimals: -1 }, /got -1/u],
      [{ decimals: 1.5 }, /got 1.5/u],
      [{ decimals: 21 }, /got 21/u],
      [{ start: NaN }, /start must be a number of seconds, got NaN/u],
      /*
        A length below zero is not a length. A *position* below zero is an ordinary thing —
        a recording timed from its first record's timekeeping annotation may sit before zero,
        and negative-origin.edf's first sample is at -100 — so `start` and `end` take one,
        as of 0.5.120, and only `duration` still refuses.

        And it refuses it for being a negative length rather than for not being a number,
        which was the sentence it used to give: "duration must be a number of seconds, got
        -5" states the one thing about -5 that is not the problem, in a call that accepts the
        same value for the two options beside it.
      */
      [{ duration: -5 }, /duration is a length of time, so it cannot be -5\./u],
      [{ duration: Infinity }, /duration must be a number of seconds/u],
      [{ end: NaN }, /end must be a number of seconds/u],
      /*
        The command line has always rejected `--layout tall`. The library took it, wrote the
        wide layout, and handed back a plan whose `layout` said "tall" — so a caller with a
        typo got a conversion that was not the one they asked for, described by a plan that
        agreed with the typo.
      */
      [{ layout: 'tall' }, /layout must be "wide" or "long", got "tall"/u],
      [{ layout: '' }, /layout must be "wide" or "long", got ""/u],
      [{ layout: 'LONG' }, /got "LONG"/u],
      /*
        And a selection that names nothing, which is not the absence of a selection.

        `buildPlan` asks `channels.length > 0` before selecting, so an empty array fell through
        to the branch meaning "no channels option was given": every channel in the recording was
        written, the call resolved, and nothing was said. The command line has refused exactly
        this since it existed — "Returning undefined here would mean 'no --channels given' and
        convert everything, which is the opposite of what someone passing an empty list is
        asking for". A list of blanks is the same request written differently, and it is what
        `''.split(',')` produces.
      */
      [{ channels: [] }, /channels was given but lists no channel names/u],
      [{ channels: [''] }, /channels was given but lists no channel names/u],
      [{ channels: ['  ', ''] }, /channels was given but lists no channel names/u],
      /*
        And the wrong shape, which the selector took apart rather than refused. `'ECG'` was
        iterated character by character and answered `No channel named "E"`; `[1]` — a
        position, reasonably enough — came back as `TypeError: rawTerm.trim is not a function`
        from inside the selector, naming nothing the caller had written.
      */
      [{ channels: 'ECG' }, /channels must be a list of channel names, got "ECG"/u],
      [{ channels: [1] }, /channels must be a list of channel names, got \[1\]/u],
      /*
        And an empty destination, which went the whole way to `mkdir('')` and came back a
        ConversionError about a path that does not exist and a permission that is not the
        problem — a failure class meaning the conversion went wrong, for a value that was
        wrong before it started. `--out "$DEST"` with DEST unset is how the command line gets
        it by accident; building the path in code is how the library does.
      */
      [{ outputDir: '' }, /outputDir is empty\. Give a directory/u],
      /*
        And its shape, which the empty string was the only check on. A value of the wrong type
        reached `path.join` and came back as `TypeError: The "path" argument must be of type
        string`, naming an argument this caller never passed.

        `null` was not an error at all. It is not `undefined`, so it never meant "use the
        default" — but every read of it is `?? default` or a truthiness test, so that is what
        it did: the rows went to `<recording>_csv` beside the input, a directory the caller
        had not named, and the call resolved reporting success. It is also the value
        `JSON.parse` of a config file gives for a field left unset, which is the door the
        flags above come through.
      */
      [{ outputDir: 42 }, /outputDir must be a path, got 42\./u],
      [{ outputDir: null }, /outputDir must be a path, got null\./u],
      [{ outputDir: ['out'] }, /outputDir must be a path, got \["out"\]/u],
      /*
        And the six flags, every one read as `=== true` where it is read — so a value that is
        not a boolean was taken as the opposite of what it says. `annotationsOnly: 'true'`
        wrote every signal the caller had asked to leave out, and `gzip: 1` wrote plain CSVs
        under plain names, so a caller who then opened `signals.csv.gz` found nothing. Both
        resolved, and said nothing. `1` and `'true'` are how a flag arrives out of a parsed
        config file or a wrapper that did not coerce, which is exactly the caller not using
        the types.
      */
      [{ annotationsOnly: 'true' }, /annotationsOnly must be true or false, got "true"/u],
      [{ gzip: 1 }, /gzip must be true or false, got 1/u],
      [{ bom: 'yes' }, /bom must be true or false, got "yes"/u],
      [{ force: 'no' }, /force must be true or false, got "no"/u],
      [{ checksum: 0 }, /checksum must be true or false, got 0/u],
      [{ toStdout: null }, /toStdout must be true or false, got null/u],
      /*
        And the one option that is called rather than read, which no check here covered.

        `convert` invokes it as `options.onProgress?.(...)` after a record is written, so a
        value that is not a function passed every check above, claimed the destination, wrote
        rows into it and then failed from inside the loop with `ConversionError: The
        onProgress callback threw: options.onProgress is not a function` — a sentence
        reporting a callback that threw, over a call that supplied none, ending in the name
        of an expression inside this package. The directory it names is left on disk with a
        half-written signals.csv in it, which is the case the assertion below this loop is
        about and the one the top of options.ts describes.
      */
      [{ onProgress: 'every record' }, /onProgress must be a function, got "every record"/u],
      [{ onProgress: true }, /onProgress must be a function, got true/u],
    ];

    for (const [options, expected] of cases) {
      const dir = await outDir();
      await assert.rejects(
        // `...options` last, so a case naming outputDir is the one that reaches convert.
        convert(fixture('tiny.edf'), { outputDir: dir, quiet: true, ...options }),
        (error) => {
          assert.ok(error instanceof OptionError, `${JSON.stringify(options)} threw ${error}`);
          assert.match(error.message, expected);
          return true;
        },
      );
      // Checked before a directory is created, so a rejected option leaves nothing behind.
      assert.equal(existsSync(dir), false, `${JSON.stringify(options)} left ${dir} behind`);
    }

    /*
      And the bag they arrive in. Both functions declare it with a default of `{}`, which
      covers `undefined` and nothing else, so a value that is not an object had its properties
      read off it, came back undefined, and meant what undefined means here:

          convert('rec.edf', 'out')   // converts to rec_csv, and reports success
          buildPlan(input, 42)        // the whole recording, wide, three decimals
          convert('rec.edf', null)    // TypeError: Cannot read properties of null

      The string is the one that costs something: the second parameter is an option bag and
      `'out'` looks like a destination, so the rows went to `<recording>_csv` beside the input
      — a directory the caller had not named — with the call reporting success.
    */
    const { buildPlan } = await import('../dist/index.js');
    const planned = await EdfFile.open(fixture('tiny.edf'));
    try {
      const input = {
        signals: planned.header.signals,
        recordDuration: planned.header.recordDuration,
        recordCount: planned.recordCount,
        hasAnnotationChannel: false,
      };
      for (const bag of ['out', 42, null, true, [], () => {}]) {
        await assert.rejects(
          convert(fixture('tiny.edf'), bag),
          (error) => {
            assert.ok(error instanceof OptionError, `${String(bag)} threw ${error}`);
            assert.match(error.message, /^options must be an object of options, got /u);
            return true;
          },
          `convert with ${String(bag)}`,
        );
        assert.throws(() => buildPlan(input, bag), (error) => {
          assert.ok(error instanceof OptionError, `${String(bag)} threw ${error}`);
          assert.match(error.message, /^options must be an object of options, got /u);
          return true;
        }, `buildPlan with ${String(bag)}`);
      }
      // Nothing was written for any of them, and no bag at all still plans.
      assert.equal(existsSync(fixture('tiny_csv')), false, 'a refused bag left a directory behind');
      assert.equal(buildPlan(input).estimate.rows, 20);
    } finally {
      await planned.close();
    }
  });

  it('rejects an input that is not a path, before it reaches the filesystem', async () => {
    /*
      Everything above is the second argument. The first was unchecked, so `fs` refused it and
      the refusal came back as an EdfError coded UNREADABLE — a problem with the recording,
      hinting that the path might be misspelled or unreadable, over a value that is not a path.
      `convert({ input: 'a.edf' })`, written in the option-bag shape the second argument has,
      answered `Cannot read "[object Object]"`, and an array answered `Cannot read
      "a.edf,b.edf"` — a path printed back that nobody wrote, because String joins an array.
    */
    /*
      Asked of `EdfFile.open` as well, which is the function that docstring is *about* — and
      which is exported from the package root, and is what the api page recommends for
      reading a header without converting. The check went into `convert` and left it behind,
      so the sentence describing the defect stayed true of the code it described.
    */
    const { OptionError, EdfFile, defaultOutputDir } = await import('../dist/index.js');
    const notPaths = [{ input: 'a.edf' }, 123, null, undefined, ['a.edf', 'b.edf']];
    for (const input of notPaths) {
      /*
        `defaultOutputDir` too, which is what the api page tells you to call to find out where
        the other two would write — the same caller, one function over. It handed the value to
        `path.basename`, which refuses it with Node's own text naming a parameter of `path`.
      */
      for (const call of [
        () => convert(input, { quiet: true }),
        () => EdfFile.open(input),
        async () => defaultOutputDir(input),
      ]) {
        await assert.rejects(call(), (error) => {
          assert.ok(error instanceof OptionError, `${JSON.stringify(input)} threw ${error}`);
          assert.match(error.message, /^input must be a path to a recording, got /u);
          return true;
        });
      }
    }
    // The empty string is a path the filesystem can answer for, and it does — both ways in.
    for (const call of [() => convert('', { quiet: true }), () => EdfFile.open('')]) {
      await assert.rejects(call(), (error) => {
        assert.equal(error.code, 'UNREADABLE');
        return true;
      });
    }
  });

  it('checks the three options whose only job is to be quoted back', async () => {
    /*
      `startText`, `durationText` and `endText` carry the value exactly as the caller's user
      typed it, so a window error names that rather than its parsed form — `--start "4h"`
      rather than `--start 14400s`. Nothing asked whether they were text, and they reached the
      sentence as they were:

          convert(file, { start: 99, startText: {} })
          TimeRangeError: --start "[object Object]" is at or past the end of this 3s recording.

          convert(file, { start: 1, end: 0.5, endText: [] })
          TimeRangeError: The requested window ends at "", which is not after its start at 1s.

      `[object Object]` is the string `assertInputPath`'s own docstring names as the reason
      that function exists, and the empty quotation is the hole `describeValue` was written to
      stop — both in the one place whose entire purpose is to show the reader what they typed.
    */
    const { convert, OptionError } = await import('../dist/index.js');
    const dir = await outDir();
    for (const [name, value] of [
      ['startText', {}], ['startText', 42], ['endText', []], ['durationText', null],
      ['durationText', true],
    ]) {
      await assert.rejects(
        () => convert(fixture('mixed-rates.edf'), { outputDir: path.join(dir, 'x'), start: 99, end: 0.5, duration: undefined, [name]: value }),
        (error) => {
          assert.ok(error instanceof OptionError, `${name}=${String(value)} threw ${error}`);
          assert.match(error.message, new RegExp(`^${name} must be the value as it was typed, got `, 'u'));
          return true;
        },
        `${name}=${String(value)} was accepted`,
      );
    }
    // The text they are for still reaches the sentence it is for.
    await assert.rejects(
      () => convert(fixture('mixed-rates.edf'), { outputDir: path.join(dir, 'y'), start: 14400, startText: '4h' }),
      /--start "4h" is at or past the end of this 3s recording/u,
    );
    // And leaving them out still quotes the parsed seconds, as it always has.
    await assert.rejects(
      () => convert(fixture('mixed-rates.edf'), { outputDir: path.join(dir, 'z'), start: 99 }),
      /--start 99s is at or past the end of this 3s recording/u,
    );
  });

  it('makes the same check in the functions underneath, which are exported too', async () => {
    /*
      `assertOptions` runs at the top of `buildPlan`, so `convert` was covered and
      `resolveRange` — which has its own signature block on the API page — was not.
      `{ start: NaN }` resolved: no error, no warning, and a range reading back
      `startSeconds: null, startRecord: null`, which is the "takes the whole recording without
      saying so" the checker exists to stop. `{ end: '2' }` was coerced by the arithmetic and
      accepted, and `{ start: '30' }` reached the past-the-end error with the value missing
      from the sentence: `--start s is at or past the end of this 3s recording`.
    */
    const { OptionError, resolveRange } = await import('../dist/index.js');
    for (const [options, expected] of [
      [{ start: NaN }, /start must be a number of seconds, got NaN/u],
      [{ start: '30' }, /start must be a number of seconds, got "30"/u],
      [{ end: '2' }, /end must be a number of seconds, got "2"/u],
      [{ duration: Infinity }, /duration must be a number of seconds/u],
    ]) {
      assert.throws(
        () => resolveRange({ recordDuration: 1, recordCount: 3, ...options }),
        (error) => {
          assert.ok(error instanceof OptionError, `${JSON.stringify(options)} threw ${error}`);
          assert.match(error.message, expected);
          return true;
        },
      );
    }
    /*
      And the two numbers the window is measured *against*, which that check does not cover:
      it covers what was asked for. Neither was looked at, so

          resolveRange({ start: 1, recordDuration: 1 })   // no recordCount
          // { startSeconds: 0, endSeconds: null, startRecord: 0, endRecord: 0 }

      came back as a window over no records, handed to the caller as a fact about a recording.
      `buildPlan` has refused both since 0.8.64 and calls this function, so the gap was only
      ever reachable from the door the API page documents.
    */
    for (const [options, expected] of [
      [{ recordDuration: 1 }, /recordCount must be a whole number of data records, got undefined/u],
      [{ recordDuration: 1, recordCount: -5 }, /recordCount must be a whole number of data records, got -5/u],
      [{ recordDuration: 1, recordCount: 2.5 }, /recordCount must be a whole number of data records, got 2\.5/u],
      [{ recordCount: 3 }, /recordDuration must be a positive number of seconds, got undefined/u],
      [{ recordDuration: '1', recordCount: 3 }, /recordDuration must be a positive number of seconds, got "1"/u],
      [{ recordDuration: 0, recordCount: 3 }, /recordDuration must be a positive number of seconds, got 0/u],
      /*
        And where the records really sit, which is what makes a discontinuous recording span
        more time than it holds. Nothing asked what it was, and the two ways of getting it
        wrong failed differently:

            resolveRange({ recordDuration: 1, recordCount: 3, recordStarts: 'x' })
            { startSeconds: 0, endSeconds: 3, startRecord: 0, endRecord: 0,
              isWholeRecording: true }

        A string is iterable, so it spread to its characters and the span came out over no
        records at all — a range that says it is the whole recording and covers none of it.
        A number came back as `TypeError: recordStarts is not iterable`, which names this
        function's own parameter at a caller holding the wrong thing.
      */
      [{ recordDuration: 1, recordCount: 3, recordStarts: 'x' },
        /recordStarts must be a list of record start times, or null, got "x"/u],
      [{ recordDuration: 1, recordCount: 3, recordStarts: 42 },
        /recordStarts must be a list of record start times, or null, got 42/u],
      [{ recordDuration: 1, recordCount: 3, recordStarts: {} },
        /recordStarts must be a list of record start times, or null, got \{\}/u],
      /*
        And what is in the list, which is where that failure actually lands. The check asked
        whether the argument was a list and stopped, so the contradiction its own paragraph
        describes for a string came straight back from a list of them:

            resolveRange({ recordDuration: 1, recordCount: 3, recordStarts: ['a', 'b', 'c'] })
            { startSeconds: 0, endSeconds: 3, startRecord: 0, endRecord: 0,
              isWholeRecording: true }

        `span` compares each start to find the earliest and latest, every comparison against a
        string is false, and it falls back to the contiguous span — which is why endSeconds
        looks right. `selectRecords` then matches no record at all. NaN takes the same route,
        and NaN is what a list built by parsing text arrives as.
      */
      [{ recordDuration: 1, recordCount: 3, recordStarts: ['a', 'b', 'c'] },
        /recordStarts\[0\] must be the second that record starts at, or null where it is not known, got "a"/u],
      [{ recordDuration: 1, recordCount: 3, recordStarts: [NaN, NaN, NaN] },
        /recordStarts\[0\] must be .*got NaN/u],
      [{ recordDuration: 1, recordCount: 3, recordStarts: [0, 1, 'x'] },
        /recordStarts\[2\] must be .*got "x"/u],
      [{ recordDuration: 1, recordCount: 3, recordStarts: [0, Infinity, 2] },
        /recordStarts\[1\] must be .*got Infinity/u],
      /*
        And one for every record, which is what the field is documented to be: "True start
        time of each data record". A shorter list is not a partial answer, it is a shorter
        recording:

            resolveRange({ recordDuration: 1, recordCount: 3, recordStarts: [0] })
            { startSeconds: 0, endSeconds: 1, startRecord: 0, endRecord: 1,
              isWholeRecording: true }

        One record of the three, called the whole recording — the same contradiction the
        entries check removes, reached by leaving entries out rather than filling them wrongly.
      */
      [{ recordDuration: 1, recordCount: 3, recordStarts: [0] },
        /recordStarts has 1 of the 3 record start times this recording needs/u],
      [{ recordDuration: 1, recordCount: 3, recordStarts: [0, 1] },
        /recordStarts has 2 of the 3 record start times/u],
      [{ recordDuration: 1, recordCount: 3, recordStarts: [0, 1, 2, 3] },
        /recordStarts has 4 of the 3 record start times/u],
      [{ recordDuration: 1, recordCount: 3, recordStarts: new Float64Array([0]) },
        /recordStarts has 1 of the 3 record start times/u],
    ]) {
      assert.throws(() => resolveRange(options), (error) => {
        assert.ok(error instanceof OptionError, `${JSON.stringify(options)} threw ${error}`);
        assert.match(error.message, expected);
        return true;
      });
    }
    /*
      A record whose position is not known is null, which `readAnnotations` really hands back
      and which the caller already places from its neighbours. That is the one non-number a
      list may hold, and a Float64Array is what the reader builds.
    */
    // `[]` is the exception, and it is not a short list: it is how "no record times are known"
    // arrives, which both functions already answer with contiguous positions.
    for (const starts of [null, undefined, [], [0, 1, 2], [0, null, 2], new Float64Array([0, 1, 2])]) {
      const range = resolveRange({ recordDuration: 1, recordCount: 3, recordStarts: starts });
      assert.equal(range.endRecord, 3, `${String(starts)} lost a record`);
      assert.equal(range.isWholeRecording, true, String(starts));
    }

    // And the bag itself: `.start` off a number is undefined rather than a throw, so 42
    // resolved; null and undefined came back naming a property of this function's parameter.
    for (const bad of [42, 'x', null, undefined, true]) {
      assert.throws(() => resolveRange(bad), (error) => {
        assert.ok(error instanceof OptionError, `${String(bad)} threw ${error}`);
        assert.match(error.message, /^resolveRange takes one object/u);
        return true;
      });
    }

    /*
      Every list it really takes still resolves: the `Float64Array` the reader builds, an
      ordinary array, and the `(number | null)[]` `readAnnotations` hands back, where a null
      start is a record whose position is not known.
    */
    for (const starts of [null, undefined, new Float64Array([0, 5, 10]), [0, 5, 10], [0, null, 10]]) {
      const spanned = resolveRange({ recordDuration: 1, recordCount: 3, recordStarts: starts });
      assert.equal(spanned.endRecord, 3, String(starts));
    }
    assert.equal(resolveRange({ recordDuration: 1, recordCount: 3, recordStarts: [0, 5, 10] }).endSeconds, 11);

    // And the ordinary window still resolves.
    const range = resolveRange({ start: 1, end: 2, recordDuration: 1, recordCount: 3 });
    assert.equal(range.startSeconds, 1);
    assert.equal(range.endSeconds, 2);

    /*
      `selectChannels` is the other one. `'ECG'` was iterated character by character and
      answered `No channel named "E". Did you mean "ECG"?`, which reads like a real answer
      about the file rather than about the call; `[1]`, a position written the way a position
      is written, came back as `TypeError: rawTerm.trim is not a function`.
    */
    const file = await EdfFile.open(fixture('mixed-rates.edf'));
    try {
      for (const [terms, expected] of [
        ['ECG', /channels must be a list of channel names, got "ECG"/u],
        [[1], /channels must be a list of channel names, got \[1\]/u],
        [[], /channels was given but lists no channel names/u],
      ]) {
        assert.throws(
          () => selectChannels(file.header.signals, terms),
          (error) => {
            assert.ok(error instanceof OptionError, `${JSON.stringify(terms)} threw ${error}`);
            assert.match(error.message, expected);
            return true;
          },
        );
      }
      /*
        And the argument in front of it, which that check never covered. A signal where the
        list goes, or a header where its `signals` goes, came back as `TypeError:
        signals.filter is not a function` — a local of this package, over a value the caller
        did write.

        `buildColumnNames` takes the same list and is worse off, because a string is iterable:
        `buildColumnNames('ECG')` returned `Map { null => 'undefined_chundefined' }` and no
        error — a column name for a channel that does not exist, keyed by a position that is
        not one.
      */
      const { buildColumnNames } = await import('../dist/index.js');
      for (const [signals, expected] of [
        ['ECG', /signals must be the channel list from a header, got "ECG"/u],
        [null, /signals must be the channel list from a header, got null/u],
        [file.header, /signals must be the channel list from a header, got \{/u],
        [[file.header.signals[0], 1], /signals\[1\] is not a channel from a header, got 1/u],
        /*
          And the fields the callers go on to read, which that check did not ask about: it
          asked for `index` and stopped, while `selectChannels` reads `label` and
          `isAnnotations` off the same objects one line further in.

              selectChannels([{ index: 0 }], ['ECG'])
              TypeError: Cannot read properties of undefined (reading 'toLowerCase')

              buildColumnNames([{ index: 0 }])
              Map { 0 => null }

          The first is the failure this check exists to remove, one level down. The second is
          worse: a channel with no label at all is named `signal_0`, so `null` is not a column
          name this tool ever writes.
        */
        [[{}], /signals\[0\]\.index must be a number, got undefined/u],
        [[{ index: 0 }], /signals\[0\]\.label must be a string, got undefined/u],
        [[{ index: 0, label: 42 }], /signals\[0\]\.label must be a string, got 42/u],
        [[{ index: 0, label: 'ECG' }], /signals\[0\]\.isAnnotations must be a boolean, got undefined/u],
        [[file.header.signals[0], { index: 1, label: 'x' }],
          /signals\[1\]\.isAnnotations must be a boolean/u],
      ]) {
        for (const call of [
          () => selectChannels(signals, ['ECG']),
          () => buildColumnNames(signals),
        ]) {
          assert.throws(call, (error) => {
            assert.ok(error instanceof OptionError, `${String(signals)} threw ${error}`);
            assert.match(error.message, expected);
            return true;
          });
        }
      }

      // And a real selection still selects, off a list this names the columns of.
      const picked = selectChannels(file.header.signals, ['#0', 'ECG']);
      assert.deepEqual(picked.signals.map((s) => s.label), ['EEG Fpz-Cz', 'ECG']);
      assert.deepEqual(
        [...buildColumnNames(file.header.signals).values()],
        ['EEG Fpz-Cz', 'ECG', 'Temp rectal'],
      );
    } finally {
      await file.close();
    }
  });

  it('checks what buildPlan is told about the recording, not only what it is asked for', async () => {
    /*
      `assertOptions` runs at the top of `buildPlan` and covers the second argument. The first
      carries the numbers every figure in the plan is derived from, and was not looked at.

      Two of them missing produced a plan rather than an error — three rate groups, `rows: 0`,
      `range.endSeconds: null` — a plan saying the conversion writes nothing, handed back as an
      answer. A record count below zero was worse:

          TimeRangeError: --start 0s is at or past the end of this -5s recording.

      a flag the caller never passed, about a recording that cannot exist, blaming the request
      for the input. And `recordDuration: '1'` was coerced by the arithmetic and accepted,
      where the same string is refused for `end` two functions down.
    */
    const { OptionError, buildPlan } = await import('../dist/index.js');
    const file = await EdfFile.open(fixture('mixed-rates.edf'));
    try {
      const input = {
        signals: file.header.signals,
        recordDuration: file.header.recordDuration,
        recordCount: file.recordCount,
        hasAnnotationChannel: false,
        recordStarts: null,
      };
      // The plan it does make is unchanged.
      assert.equal(buildPlan(input, {}).estimate.rows, 1155);

      // And the values a header can really state are still taken: a channel with no samples
      // at all is what NO_SAMPLES reports, and a rate overflows to Infinity when the record
      // duration is small enough — five characters in an eight-character field.
      for (const odd of [{ samplesPerRecord: 0, samplingRate: 0 }, { samplingRate: Infinity }]) {
        const signals = file.header.signals.map((s) => ({ ...s, ...odd }));
        assert.ok(buildPlan({ ...input, signals }, {}).groups.length >= 0);
      }

      for (const [changed, expected] of [
        [{ recordCount: undefined }, /recordCount must be a whole number of data records, got undefined/u],
        [{ recordCount: -5 }, /recordCount must be a whole number of data records, got -5/u],
        [{ recordCount: 2.5 }, /got 2\.5/u],
        [{ recordDuration: undefined }, /recordDuration must be a positive number of seconds, got undefined/u],
        [{ recordDuration: 0 }, /got 0\./u],
        [{ recordDuration: '1' }, /got "1"/u],
        [{ signals: file.header }, /signals must be the channel list from a header/u],
        /*
          And the two fields on a channel that this function reads and `assertSignals` does
          not ask about. That checker asks for `index`, `label` and `isAnnotations`, which is
          what its other two callers read; `buildPlan` groups by `samplingRate` and counts
          rows from `samplesPerRecord`:

              buildPlan({ signals: [{ index: 0, label: 'ECG', isAnnotations: false }], … }, {})
              OptionError: hz must be a sampling rate in hertz, got undefined.

          naming a parameter of a function three calls down at a caller who passed `signals`.
          A fractional or negative sample count went through as arithmetic instead — 2.5
          samples a record came back as `rows: 394.5`, half a row.
        */
        [{ signals: file.header.signals.map((s) => ({ index: s.index, label: s.label, isAnnotations: s.isAnnotations })) },
          /signals\[0\]\.samplingRate must be a sampling rate in hertz, got undefined/u],
        [{ signals: file.header.signals.map((s) => ({ ...s, samplingRate: 'x' })) },
          /signals\[0\]\.samplingRate must be a sampling rate in hertz, got "x"/u],
        [{ signals: file.header.signals.map((s) => ({ ...s, samplingRate: -1 })) },
          /signals\[0\]\.samplingRate must be .*got -1/u],
        [{ signals: file.header.signals.map((s) => ({ ...s, samplesPerRecord: 2.5 })) },
          /signals\[0\]\.samplesPerRecord must be a whole number of samples, got 2\.5/u],
        [{ signals: file.header.signals.map((s) => ({ ...s, samplesPerRecord: -4 })) },
          /signals\[0\]\.samplesPerRecord must be .*got -4/u],
        [{ signals: file.header.signals.map((s) => ({ ...s, samplesPerRecord: String(s.samplesPerRecord) })) },
          /signals\[0\]\.samplesPerRecord must be .*got "256"/u],
      ]) {
        assert.throws(() => buildPlan({ ...input, ...changed }, {}), (error) => {
          assert.ok(error instanceof OptionError, `${JSON.stringify(changed)} threw ${error}`);
          assert.match(error.message, expected);
          return true;
        });
      }
    } finally {
      await file.close();
    }
  });

  it('tells a wrong argument from a header that contradicts itself', async () => {
    /*
      Every branch of `makeScaler` reads four numbers off the signal, and the first — the one
      that catches a header contradicting itself — is `digitalMax === digitalMin`. On an
      object with neither, that is `undefined === undefined`, which is true. So
      `makeScaler({})` came back as a working function returning NaN for every sample, which
      is exactly what a real channel with a zero digital span returns.

      The api page recommends this function for reading physical units out of a file, and the
      empty column it produces is documented as meaning "the header contradicts itself" — a
      sentence about the recording, over a call that passed the wrong object. The diagnostic
      that normally accompanies it comes from the header parser and is not raised here.
    */
    const { OptionError, makeScaler, quantizationStep, decimalsForSignal, EdfFile } =
      await import('../dist/index.js');
    /*
      And the two functions beside it, which read the same four fields off the same argument
      and asked nothing of it — so both answered rather than refused:

          quantizationStep({})    // 0, the step of a channel whose header contradicts itself
          decimalsForSignal(42)   // 3, the precision an ordinary EEG channel gets

      `undefined - undefined` is NaN, the division that follows is NaN, and a step that is not
      a positive number reads to `decimalsForSignal` as "no step to derive from", which is the
      branch that returns three. Both are answers real channels get, so a caller holding the
      wrong object has nothing to doubt.
    */
    for (const under of [makeScaler, quantizationStep, decimalsForSignal]) {
      for (const [signal, expected] of [
        [null, /signal must be a channel from a header, got null/u],
        [42, /signal must be a channel from a header, got 42/u],
        [undefined, /signal must be a channel from a header, got undefined/u],
        [{}, /signal\.digitalMin must be a number, got undefined/u],
        [{ digitalMin: 0, digitalMax: 10, physicalMin: 0 }, /signal\.physicalMax must be a number/u],
        [{ digitalMin: '0', digitalMax: 10, physicalMin: 0, physicalMax: 1 },
          /signal\.digitalMin must be a number, got "0"/u],
      ]) {
        assert.throws(() => under(signal), (error) => {
          assert.ok(error instanceof OptionError,
            `${under.name}(${JSON.stringify(signal)}) threw ${error}`);
          assert.match(error.message, expected);
          return true;
        }, `${under.name} accepted ${JSON.stringify(signal)}`);
      }
    }

    // The degenerate channel still gets its NaN, which is the answer that sentence is about.
    const flat = await EdfFile.open(fixture('degenerate-range.edf'));
    try {
      const degenerate = flat.dataSignals.find((s) => s.digitalMin === s.digitalMax);
      assert.ok(degenerate, 'the fixture no longer carries a zero digital span');
      assert.ok(Number.isNaN(makeScaler(degenerate)(0)));
      // And an ordinary one still scales, and still reports the step and precision it has.
      const ordinary = flat.dataSignals.find((s) => s.digitalMin !== s.digitalMax);
      assert.equal(Number.isFinite(makeScaler(ordinary)(0)), true);
      // (this fixture's other channel is the one whose *physical* bounds are equal, so its
      // step is legitimately 0 as well; what matters is that both answer rather than throw)
      assert.ok(Number.isFinite(quantizationStep(ordinary)));
      assert.ok(Number.isInteger(decimalsForSignal(ordinary)));

      /*
        And `decimalsForSignal`'s second argument, the ceiling, which 0.8.76 left as whatever
        was passed — `Math.min` carries it straight out:

            decimalsForSignal(signal, -5)    // -5
            decimalsForSignal(signal, 2.5)   // 2.5
            decimalsForSignal(signal, 'x')   // NaN

        A negative number of decimal places, a fractional one, and not a number, from the
        function whose whole answer is how many places a column needs. Each is a RangeError
        out of `toFixed` one call later and somewhere else. 100 is the ceiling because
        `toFixed(101)` is where that RangeError comes from.
      */
      for (const max of [-5, 2.5, 'x', NaN, Infinity, null]) {
        assert.throws(() => decimalsForSignal(ordinary, max), (error) => {
          assert.ok(error instanceof OptionError, `${String(max)} threw ${error}`);
          assert.match(error.message, /^max must be a whole number of decimal places, zero or more/u);
          return true;
        }, `max ${String(max)} was accepted`);
      }
      // The ceilings it does take still cap the answer — including one nothing can reach,
      // which is how a caller asks what a channel would need without a ceiling at all.
      assert.equal(decimalsForSignal(ordinary, 0), 0);
      assert.equal(decimalsForSignal(ordinary, 100), decimalsForSignal(ordinary));
      assert.ok(decimalsForSignal(ordinary, Number.MAX_SAFE_INTEGER) >= decimalsForSignal(ordinary));
      // The degenerate channel's own step is still 0, which is what that channel's step is.
      assert.equal(quantizationStep(degenerate), 0);
    } finally {
      await flat.close();
    }
  });

  it('reports progress bytes that lag the file, and says so', async () => {
    /*
      `bytesWritten` is counted as the writers flush, so it is zero until the first flush —
      which the page said — and short by whatever is still buffered when the last batch ends,
      which it did not. A caller driving a bar from `bytesWritten / estimate.bytes` stops at
      84% on a six-megabyte conversion and never reaches the end.
    */
    const { writeEdf } = await import(path.join(FIXTURES, '..', 'edf-writer.mjs'));
    const work = await mkdtemp(path.join(tmpdir(), 'edf2csv-progress-'));
    temporaries.push(work);
    const recording = path.join(work, 'big.edf');
    writeEdf({
      path: recording, numRecords: 400, recordDuration: 1,
      signals: Array.from({ length: 6 }, (unused, i) => ({
        label: `ch${i}`, dimension: 'uV', physMin: -250, physMax: 250, digMin: -2048,
        digMax: 2047, samplesPerRecord: 256, gen: (r, sample) => ((r * 256 + sample + i * 7) % 4000) - 2000,
      })),
    });
    const dir = path.join(work, 'out');
    const seen = [];
    await convert(recording, { outputDir: dir, quiet: true, onProgress: (p) => seen.push({ ...p }) });
    assert.ok(seen.length > 0, 'onProgress never fired');
    const last = seen[seen.length - 1];
    const size = (await stat(path.join(dir, 'signals.csv'))).size;
    assert.ok(last.bytesWritten < size, `it reached the end after all: ${last.bytesWritten} of ${size}`);
    // Short by less than one flush per file, which is what bounds the lag.
    assert.ok(size - last.bytesWritten < 1024 * 1024 + 4096, `${size - last.bytesWritten} is more than a flush`);
    assert.equal(last.recordsDone, last.recordsTotal, 'the record count does reach the end');

    const page = (await readFile(path.join(FIXTURES, '..', '..', '..', 'website/content/api.md'), 'utf8'))
      .replace(/\s+/gu, ' ');
    assert.match(page, /the last value it reports is short of the finished file/u,
      'the API page does not say that the byte count lags');
  });

  it('says nothing through onProgress on the runs that read no records for signals', async () => {
    /*
      "fires once per batch of records read, not once per record, so on a small file it may
      fire only once" reads as a floor of one, and it is not one. Four ordinary runs never
      fire it at all: `annotationsOnly`, a recording with no signal channels, a window landing
      where the recording has no data, and a `channels` selection whose channels carry none.

      The behaviour is right — there is no work in flight to report — but a caller told the
      callback fires at least once has no completion event for any of those four, and cannot
      tell "finished immediately" from "never started". What ends them is the promise
      resolving, which is what the page now says.
    */
    const fired = async (input, options) => {
      const seen = [];
      await convert(fixture(input), {
        outputDir: await outDir(), quiet: true, onProgress: () => seen.push(1), ...options,
      });
      return seen.length;
    };

    assert.ok(await fired('mixed-rates.edf', {}) > 0, 'an ordinary conversion reports nothing');
    for (const [why, input, options] of [
      ['annotationsOnly', 'annotations.edf', { annotationsOnly: true }],
      ['no signal channels', 'annotations-only.edf', {}],
      ['a window with no data in it', 'discontinuous.edf', { start: 3.5, end: 3.6 }],
      ['channels carrying no samples', 'single-rate-empty-channel.edf', { channels: ['unused'] }],
    ]) {
      assert.equal(await fired(input, options), 0, `${why} reported progress after all`);
    }

    const page = (await readFile(path.join(FIXTURES, '..', '..', '..', 'website/content/api.md'), 'utf8'))
      .replace(/\s+/gu, ' ');
    assert.match(page, /it never fires at all/u, 'the API page still promises it always fires');
  });

  it('says so when the only table it was asked for comes out empty', async () => {
    /*
      `emptyWindow`'s docstring states the rule: "everywhere else that a request produces
      nothing this tool says so: a --channels term matching nothing is an error, and
      --annotations-only on a file with no events raises NO_ANNOTATIONS." The second half
      held only for a file with no annotation *channel*. A channel carrying nothing but
      timekeeping, or a window its events fall outside, wrote an annotations.csv of one
      header line, printed "0 rows", exited 0 and passed --strict.

      Both causes, because the two get different advice, and the ordinary window — one that
      selects no events from a run that is also writing signals — stays silent, since
      warning there would fire on most windows of most annotated recordings.
    */
    const codes = async (input, options) => {
      const result = await convert(fixture(input), {
        outputDir: await outDir(), quiet: true, ...options,
      });
      return result.diagnostics.filter((d) => d.code === 'NO_ANNOTATIONS');
    };

    const windowed = await codes('annotations.edf', { annotationsOnly: true, start: 2.9 });
    assert.equal(windowed.length, 1, 'a window that excluded every event said nothing');
    assert.match(windowed[0].message, /None of this recording's 3 events/u);
    assert.match(windowed[0].hint, /Timed from/u);

    const timekeepingOnly = await codes('discontinuous.edf', { annotationsOnly: true });
    assert.equal(timekeepingOnly.length, 1, 'a channel with no events said nothing');
    assert.match(timekeepingOnly[0].message, /carries no events/u);

    assert.equal((await codes('annotations.edf', { annotationsOnly: true })).length, 0);
    assert.equal((await codes('annotations.edf', { start: 2.9 })).length, 0, 'signals were written');
  });

  it('describes a toStdout result the way the api page now says it does', async () => {
    /*
      Two sentences on that page were false in this one mode. `outputDir` was documented as
      "The directory that was written, exactly as it will be found on disk" and is `-`, since
      no directory is made; `files` was documented as listing "only the files that were
      written" and holds one entry naming a `signals.csv` that exists nowhere.

      The values are right — `-` is the conventional name for the stream, and the entry's
      `rows` is the count the command line reports — and the page said neither.

      Run in a child, because the stream really does go to this process's stdout, which here
      is the test runner's own report. Stubbing `process.stdout.write` around the call swallows
      whatever the runner writes during it.
    */
    const probe = [
      `import { convert } from ${JSON.stringify(pathToFileURL(path.join(FIXTURES, '..', '..', '..', 'dist/index.js')).href)};`,
      "const shape = async (options) => {",
      "  const r = await convert(process.argv[2], { toStdout: true, quiet: true, ...options });",
      "  return { outputDir: r.outputDir, files: r.files, annotationCount: r.annotationCount, readerHungUp: r.readerHungUp };",
      "};",
      "const plain = await shape({});",
      "const gzip = await shape({ gzip: true });",
      "await (await import('node:fs/promises')).writeFile(process.argv[3], JSON.stringify({ plain, gzip }));",
    ].join('\n');
    const dir = await outDir();
    await mkdir(dir, { recursive: true });
    const script = path.join(dir, 'probe.mjs');
    await writeFile(script, probe);

    const report = path.join(dir, 'shape.json');
    execFileSync(process.execPath, [script, fixture('annotations.edf'), report], {
      stdio: ['ignore', 'ignore', 'inherit'],
    });
    const { plain, gzip } = JSON.parse(await readFile(report, 'utf8'));

    assert.equal(plain.outputDir, '-');
    assert.equal(plain.files.length, 1, JSON.stringify(plain.files));
    assert.equal(plain.files[0].name, 'signals.csv');
    assert.equal(plain.files[0].rows, 300);
    // A recording with three events, streamed: the stream carries one table and it is not
    // annotations.csv.
    assert.equal(plain.annotationCount, 0);
    assert.equal(plain.readerHungUp, false);
    assert.equal(gzip.files[0].name, 'signals.csv.gz');

    const page = (await readFile(path.join(FIXTURES, '..', '..', '..', 'website/content/api.md'), 'utf8'))
      .replace(/\s+/gu, ' ');
    for (const phrase of ['`outputDir` is `-`', 'names the table rather than a file']) {
      assert.ok(page.includes(phrase), `the api page does not say "${phrase}"`);
    }
  });

  it('names the sample interval when the window is thinner than one', async () => {
    /*
      A window inside the recording that selects nothing was answered with "past the last
      sample, or inside a gap in a discontinuous file". Neither is true of the commonest way
      to get there: `--start 0.31 --end 0.39` on a 10 Hz recording is 0.08s of a 0.1s grid.

      Sample times sit on a grid of `1 / rate`, so a half-open window at least one interval
      wide always contains one — which makes the converse exact, and makes the branch a
      statement rather than a guess.
    */
    const narrow = await convert(fixture('tiny.edf'), {
      outputDir: await outDir(), start: 0.31, end: 0.39,
    });
    const thin = narrow.diagnostics.find((d) => d.code === 'EMPTY_WINDOW');
    assert.ok(thin, JSON.stringify(narrow.diagnostics.map((d) => d.code)));
    assert.match(thin.hint, /0\.080s wide and the fastest channel here samples every 0\.1s/u, thin.hint);
    assert.doesNotMatch(thin.hint, /gap in a discontinuous file/u, thin.hint);

    // A gap really is a gap, and keeps the other answer: 0.1s of a 10 Hz grid is one whole
    // interval, so an empty window that wide is about where the records sit.
    const gap = await convert(fixture('discontinuous.edf'), {
      outputDir: await outDir(), start: 3.5, end: 3.6,
    });
    const inGap = gap.diagnostics.find((d) => d.code === 'EMPTY_WINDOW');
    assert.ok(inGap, JSON.stringify(gap.diagnostics.map((d) => d.code)));
    assert.match(inGap.hint, /gap in a discontinuous file/u, inGap.hint);

    // And a window before the recording keeps its own answer, which is neither of those.
    const before = await convert(fixture('late-start.edf'), {
      outputDir: await outDir(), start: 0, end: 1,
    });
    const early = before.diagnostics.find((d) => d.code === 'EMPTY_WINDOW');
    assert.match(early.hint, /starts at 30\.000s, so the whole window sits before it/u, early.hint);
  });

  it('leaves the values it should accept alone', async () => {
    for (const options of [{ decimals: 0 }, { decimals: 20 }, { start: 0 }, { duration: 1 },
      // A blank beside a real name is a list that names something, and still selects it.
      { channels: ['', 'ch1'] }]) {
      const dir = await outDir();
      await convert(fixture('tiny.edf'), { outputDir: dir, quiet: true, ...options });
      assert.ok((await readdir(dir)).includes('signals.csv'), JSON.stringify(options));
    }
  });
});

describe('channel selection', () => {
  it('matches labels case-insensitively', async () => {
    const file = await EdfFile.open(fixture('mixed-rates.edf'));
    const { signals } = selectChannels(file.header.signals, ['ecg']);
    assert.deepEqual(signals.map((s) => s.label), ['ECG']);
    await file.close();
  });

  it('selects a specific channel by position when labels collide', async () => {
    const file = await EdfFile.open(fixture('quirky-labels.edf'));
    const { signals } = selectChannels(file.header.signals, ['#1']);
    assert.deepEqual(signals.map((s) => s.index), [1]);
    await file.close();
  });

  it('selects every channel sharing a requested label, and says so', async () => {
    const file = await EdfFile.open(fixture('quirky-labels.edf'));
    const { signals, ambiguous } = selectChannels(file.header.signals, ['T8-P8']);
    assert.deepEqual(signals.map((s) => s.index), [0, 1]);
    assert.equal(ambiguous.length, 1);
    await file.close();
  });

  it('prefers a real label over positional syntax when a channel is named "#1"', async () => {
    // A label may literally start with '#'. Treating it only as a position would
    // make that channel impossible to select by name.
    const file = await EdfFile.open(fixture('quirky-labels.edf'));
    const renamed = file.header.signals.map((s, i) => (i === 2 ? { ...s, label: '#1' } : s));
    const { signals } = selectChannels(renamed, ['#1']);
    assert.deepEqual(signals.map((s) => s.index), [2], 'the labelled channel wins, not position 1');
    await file.close();
  });

  it('escapes the label it quotes back, as it already escaped the term beside it', async () => {
    /*
      0.8.92 took the `--channels` term through `printable` because a newline in one cut the
      refusal's first line in half. The label in the same sentence stayed raw, and a header
      field carries a control byte as easily as a shell argument does — NONPRINTABLE_LABEL
      exists to say so — so this one message printed the escaped form and the raw one side by
      side, and the first line ended mid-word.
    */
    const file = await EdfFile.open(fixture('quirky-labels.edf'));
    // T8-P8 is this file's duplicated label, so both channels take a `_ch<index>` column and
    // asking for one of those columns reaches the branch that quotes the label back.
    const split = file.header.signals.map((s) =>
      s.label === 'T8-P8' ? { ...s, label: 'ECG\nX' } : s,
    );
    assert.throws(
      () => selectChannels(split, ['ECG\nX_ch1']),
      (error) => {
        const first = error.message.split('\n')[0];
        assert.match(first, /is a column name, not a channel name/u, first);
        assert.ok(first.endsWith('.'), `the first line stops mid-sentence: ${JSON.stringify(first)}`);
        assert.ok(first.includes('ECG\\x0aX"'), first);
        return true;
      },
    );
    await file.close();
  });

  it('suggests each candidate label only once', async () => {
    const file = await EdfFile.open(fixture('quirky-labels.edf'));
    try {
      selectChannels(file.header.signals, ['T8-P9']);
      assert.fail('should have thrown');
    } catch (error) {
      const hits = error.message.match(/"T8-P8"/g) ?? [];
      assert.equal(hits.length, 1, 'the duplicated label must not be suggested twice');
    }
    await file.close();
  });

  it('fails loudly on a typo rather than quietly dropping the channel', async () => {
    const file = await EdfFile.open(fixture('mixed-rates.edf'));
    assert.throws(
      () => selectChannels(file.header.signals, ['ECQ']),
      (error) => {
        assert.ok(error instanceof ChannelSelectionError);
        assert.match(error.message, /Did you mean "ECG"/);
        return true;
      },
    );
    await file.close();
  });

  it('offers the label an abbreviation is part of, ahead of a near-miss on another channel', async () => {
    /*
      Edit distance charges one edit per character the label has and the term does not, so the
      commonest way to get a channel name wrong — writing part of it — scores worse the more of
      the label it leaves out. `mixed-rates.edf` holds `EEG Fpz-Cz` and `ECG`, and `--channels
      EEG` is seven edits from the one it names and one from the other. The answer was

          error: No channel named "EEG". Did you mean "ECG"?

      which is retypeable, close, and about the wrong signal: taking it converts a heart trace
      believing it to be an EEG, with a zero exit code and nothing in the output saying so. A
      term the file has no answer for is the case the bare error exists for; this was not it.
    */
    const file = await EdfFile.open(fixture('mixed-rates.edf'));
    const refusal = (term) => {
      try {
        selectChannels(file.header.signals, [term]);
        return null;
      } catch (error) {
        assert.ok(error instanceof ChannelSelectionError, `${term} threw ${error}`);
        return error.message;
      }
    };

    // The channel it is part of comes first; the near-miss is still offered, second.
    assert.match(refusal('EEG'), /Did you mean "EEG Fpz-Cz", "ECG"\?/u);
    // Case folds, and a term from the middle of a label counts as much as one from the front.
    assert.match(refusal('fpz'), /Did you mean "EEG Fpz-Cz"\?/u);
    assert.match(refusal('rectal'), /Did you mean "Temp rectal"\?/u);
    // A term nothing contains and nothing is close to still gets the bare error.
    assert.ok(!refusal('XYZZY').includes('Did you mean'), refusal('XYZZY'));

    await file.close();
  });

  it('counts the channels it did not name rather than stopping at three', async () => {
    /*
      `.slice(0, 3)` said nothing about what it left. On a recording with ECG1 through ECG5,
      `--channels ECG` is one edit from all five and the answer was

          error: No channel named "ECG". Did you mean "ECG1", "ECG2", "ECG3"?

      three of five equally good answers, with nothing to say the list had been cut. A reader
      has no way to tell ECG4 from a channel that is not there, and this sentence is the only
      place the tool offers to tell them what is.

      Every other list in a sentence goes through `listed`, which counts what it leaves and
      shows a fourth item rather than hiding it behind a phrase longer than the item.
    */
    const { writeEdf } = await import('./fixtures/edf-writer.mjs');
    const scratch = await mkdtemp(path.join(tmpdir(), 'edf2csv-suggest-'));
    temporaries.push(scratch);
    const withChannels = (count) => {
      const at = path.join(scratch, `ecg-${count}.edf`);
      writeEdf({
        path: at,
        numRecords: 1,
        recordDuration: 1,
        signals: Array.from({ length: count }, (unused, i) => ({
          label: `ECG${i + 1}`, dimension: 'uV', physMin: -100, physMax: 100,
          digMin: -1000, digMax: 1000, samplesPerRecord: 4, gen: () => 1,
        })),
      });
      return at;
    };
    const refusal = async (count, term) => {
      const file = await EdfFile.open(withChannels(count));
      try {
        selectChannels(file.header.signals, [term]);
      } catch (error) {
        return error.message;
      } finally {
        await file.close();
      }
      throw new Error(`"${term}" was not refused`);
    };

    // Five candidates, three named, and the other two counted.
    const five = await refusal(5, 'ECG');
    assert.match(five, /Did you mean "ECG1", "ECG2", "ECG3" and 2 more\?/u, five);

    // Four is one over the cap, so all four are named — counting one costs more than naming it.
    assert.match(await refusal(4, 'ECG'), /Did you mean "ECG1", "ECG2", "ECG3", "ECG4"\?/u);

    // Three and one are unchanged, and neither says anything about a remainder.
    const three = await refusal(3, 'ECG');
    assert.match(three, /Did you mean "ECG1", "ECG2", "ECG3"\?/u, three);
    assert.ok(!/more/u.test(three), three);
    const one = await refusal(1, 'ECG');
    assert.match(one, /Did you mean "ECG1"\?/u, one);
  });
});


describe('planning', () => {
  it('puts every channel in one file when they share a sampling rate', async () => {
    const plan = await planFor('tiny.edf');
    assert.equal(plan.groups.length, 1);
    assert.equal(plan.groups[0].fileName, 'signals.csv');
  });

  it('splits channels by sampling rate rather than resampling them', async () => {
    const plan = await planFor('mixed-rates.edf');
    assert.deepEqual(
      plan.groups.map((g) => [g.fileName, g.rate, g.channels.length]),
      [
        ['signals_256hz.csv', 256, 1],
        ['signals_128hz.csv', 128, 1],
        ['signals_1hz.csv', 1, 1],
      ],
    );
  });

  it('warns when a file would be too large for a spreadsheet', async () => {
    /*
      This asserted `exceedsSpreadsheetLimit === false` on a twenty-row recording, under a
      title saying it warns when a file is too large. It never was. Nothing in the suite or
      in any sweep put a `true` in that field or produced a LARGE_OUTPUT warning — every
      fixture is small on purpose, and the branch that decides it, header row included, was
      reached from one side only.

      It decides something people meet: "Can I open the output in Excel?" is a section of the
      FAQ, and 1,048,576 is a real cliff rather than a round number. The row that decides it
      is the header, which is a row of the file and not a row of the data:

          if (groupRows + 1 > SPREADSHEET_ROW_LIMIT) exceeds = true;

      So 1,048,575 data rows fit exactly and 1,048,576 do not, and an estimate off by one
      either way tells somebody to split a conversion that would have opened, or lets them
      open one that will not.

      Planned from a header rather than written, since the point is arithmetic on a record
      count. `Temp rectal` carries one sample per record, so the row count is the record
      count and the boundary can be named exactly.
    */
    const { SPREADSHEET_ROW_LIMIT } = await import('../dist/index.js');
    assert.equal(SPREADSHEET_ROW_LIMIT, 1_048_576, 'the limit this test is about has moved');

    const file = await EdfFile.open(fixture('mixed-rates.edf'));
    const planWith = (recordCount, options) =>
      buildPlan(
        {
          signals: file.header.signals,
          recordDuration: file.header.recordDuration,
          recordCount,
          hasAnnotationChannel: file.annotationSignals.length > 0,
        },
        options,
      );

    try {
      const slowest = { channels: ['Temp rectal'] };
      const fits = planWith(SPREADSHEET_ROW_LIMIT - 1, slowest);
      assert.equal(fits.estimate.rows, SPREADSHEET_ROW_LIMIT - 1);
      assert.equal(
        fits.estimate.exceedsSpreadsheetLimit,
        false,
        'a file whose header row lands on the last line a spreadsheet holds still opens',
      );
      assert.ok(
        !fits.diagnostics.some((d) => d.code === 'LARGE_OUTPUT'),
        'and is not warned about',
      );

      const overflows = planWith(SPREADSHEET_ROW_LIMIT, slowest);
      assert.equal(overflows.estimate.rows, SPREADSHEET_ROW_LIMIT);
      assert.equal(
        overflows.estimate.exceedsSpreadsheetLimit,
        true,
        'one row more than that does not',
      );
      const warned = overflows.diagnostics.find((d) => d.code === 'LARGE_OUTPUT');
      assert.ok(warned, `the run has to say so: ${JSON.stringify(overflows.diagnostics)}`);
      assert.match(warned.message, /1,048,576 rows/u, warned.message);
      assert.match(warned.hint, /--start and --duration|pandas or R/u, warned.hint);

      /*
        The long layout counts differently: every rate lands in one table, so the file that
        overflows is the sum rather than the largest group. Three channels at 256, 128 and 1
        sample per record are 385 rows a record, so it crosses far sooner — and the wide
        layout of the same recording does not cross at all, which is the distinction the
        estimate has to keep.
      */
      // Its own arithmetic, so its own boundary: one channel of one sample a record puts
      // the long layout on the same edge as the wide one, through the other branch.
      const alone = { layout: 'long', channels: ['Temp rectal'] };
      assert.equal(planWith(SPREADSHEET_ROW_LIMIT - 1, alone).estimate.exceedsSpreadsheetLimit, false);
      assert.equal(planWith(SPREADSHEET_ROW_LIMIT, alone).estimate.exceedsSpreadsheetLimit, true);

      const perRecord = 256 + 128 + 1;
      const records = Math.ceil(SPREADSHEET_ROW_LIMIT / perRecord);
      const long = planWith(records, { layout: 'long' });
      assert.equal(long.estimate.exceedsSpreadsheetLimit, true, 'the one shared table overflows');
      const wide = planWith(records, {});
      assert.equal(
        wide.estimate.exceedsSpreadsheetLimit,
        false,
        'while the largest of its three files holds a quarter of that',
      );
    } finally {
      await file.close();
    }
  });
});

describe('formatting a byte size', () => {
  it('carries a rounded-up size into the next unit', async () => {
    /*
      The unit is chosen before the number is rounded, and rounding can cross it: 1,048,575
      bytes is 1023.999 KB, which `Math.round` makes 1024, and 1024 KB is a size no reader
      should be shown when the word for it is 1 MB. The carry that fixes it has been in
      `formatBytes` since the defect was found and nothing in the suite ever called the
      function — deleting the branch outright left all 414 tests green, so the one line
      standing between `--info` and "1024 KB" was held up by nothing.

      `formatBytes` feeds the `Size` line of `--info` and the "roughly N" estimate beside it,
      which are two of the four numbers that report reads first.
    */
    const { formatBytes } = await import('../dist/format/number.js');

    const KB = 1024;
    assert.equal(formatBytes(KB * KB - 1), '1 MB', 'the KB->MB carry');
    assert.equal(formatBytes(KB ** 3 - 1), '1 GB', 'and the MB->GB one');
    assert.equal(formatBytes(KB ** 4 - 1), '1 TB', 'and the GB->TB one');

    // Nothing else moves: the units either side of each carry read as they always have.
    assert.equal(formatBytes(0), '0 B');
    assert.equal(formatBytes(1), '1 B');
    assert.equal(formatBytes(KB - 1), '1023 B');
    assert.equal(formatBytes(KB), '1 KB');
    assert.equal(formatBytes(KB * 1.5), '1.5 KB');
    assert.equal(formatBytes(KB * KB), '1 MB');
    assert.equal(formatBytes(KB * KB * 1.5), '1.5 MB');

    /*
      The base is 1024 and the names are the decimal ones, which is what `ls -lh` does and not
      what `ls -l` reports — so `--info` calls a 42,399,744-byte recording 40.4 MB and a
      gigabyte of CSV 954 MB. Worth pinning because the project writes both conventions: the
      API page calls `DEFAULT_CHUNK_BYTES` 8 MiB, and this prints the same number as 8 MB.
      A reader comparing the `Size` line against a file listing needs the page to say which.
    */
    assert.equal(formatBytes(1e9), '954 MB', 'the base is not 1000');
    assert.equal(formatBytes(42_399_744), '40.4 MB');
    const { DEFAULT_CHUNK_BYTES } = await import('../dist/index.js');
    assert.equal(formatBytes(DEFAULT_CHUNK_BYTES), '8 MB');
    const reference = await readFile(
      path.join(FIXTURES, '..', '..', '..', 'website/content/cli-reference.md'), 'utf8',
    );
    assert.match(
      reference.replace(/\s+/gu, ' '),
      /counts in powers of 1024 while writing `KB`, `MB`, `GB` and `TB`/u,
      'the reference does not say which convention the printed sizes use',
    );
    // Finder and GNOME Files count in powers of 1000; "most file managers" was not true of either.
    assert.doesNotMatch(reference, /most file managers/u, 'the reference gives file managers the base this uses');

    /*
      And no size at all prints a figure that belongs to the unit above it, except at the top
      of the table, where there is no unit above to carry into.
    */
    for (let unit = 0; unit < 5; unit++) {
      for (const bytes of [KB ** unit - 1, KB ** unit, KB ** unit + 1, KB ** (unit + 1) - 1]) {
        if (bytes < 0) continue;
        const text = formatBytes(bytes);
        const [figure, name] = text.split(' ');
        if (name === 'TB') continue;
        assert.ok(
          Number(figure) < 1024,
          `${bytes} bytes printed as ${text}, which belongs to the next unit up`,
        );
      }
    }
  });
});

describe('formatting a duration', () => {
  it('never prints a component that cannot exist', async () => {
    const { formatDuration } = await import('../dist/format/number.js');
    // Past 2^53 the decomposition stops being arithmetic: `total - h*3600 - m*60` cannot be
    // exact, and the error lands in the seconds field. A record duration of 1e300 printed
    // "8.333333333333333e+296h 48m -2880s" — minus forty-eight seconds.
    for (const seconds of [0, 1, 59.5, 3599.9996, 3600, 86400, 1e6, 1e9, 1e15, 9e15, 1e20, 3e300]) {
      const text = formatDuration(seconds);
      assert.ok(!/-\d/u.test(text), `${seconds} produced a negative component: ${text}`);
      const minutes = /(\d+)m /u.exec(text);
      if (minutes) assert.ok(Number(minutes[1]) < 60, `${seconds} -> ${text}`);
      const secondsField = /(\d+(?:\.\d+)?)s$/u.exec(text);
      if (secondsField && /[hm] /u.test(text)) {
        assert.ok(Number(secondsField[1]) < 60, `${seconds} -> ${text}`);
      }
    }
  });

  it('writes a length the time parser would accept back', async () => {
    /*
      Past 2^53 the decomposition into hours and minutes stops being arithmetic, so the
      fallback prints the figure in seconds — and printed it by interpolation, which switches
      to exponent notation at 1e21 exactly as `toFixed` does. `--info` then read

          Duration   3e+21s

      and, more to the point, the window error built from the same function read

          --start "4000000000000000000000" is at or past the end of this 3e+21s recording.

      a sentence whose whole job is to say what window there is to ask for, ending in a token
      `--start` and `--duration` refuse: "uses an unknown unit \"e\"". `formatSeconds` in
      time-range.ts was fixed for this in the other half of that same message.
    */
    const { formatDuration } = await import('../dist/format/number.js');
    for (const seconds of [3e21, 1e22, -3e21, 1e30]) {
      const text = formatDuration(seconds);
      assert.doesNotMatch(text, /e[+-]/u, `${seconds} came back in exponent form: ${text}`);
      assert.match(text, /^-?\d+s$/u, `${seconds} -> ${text}`);
    }

    // And the digits are the number, not an approximation of it.
    assert.equal(formatDuration(3e21), '3000000000000000000000s');
    // Below the cliff nothing moves: these already printed in full.
    assert.equal(formatDuration(9e15), '2500000000000h 00m 0s');
    assert.equal(formatDuration(1e20), '100000000000000000000s');
  });

  it('names a length the window error can hand back', async () => {
    // The message the fallback above feeds, since that is where a token nobody can type
    // actually reached a reader: this sentence exists to say what window there is to ask for.
    await assert.rejects(
      convert(fixture('exponent-time.edf'), {
        outputDir: await outDir(),
        start: 4e21,
        quiet: true,
      }),
      (error) => {
        assert.match(error.message, /is at or past the end of this 3000000000000000000000s/u);
        assert.doesNotMatch(error.message, /e\+21/u, error.message);
        return true;
      },
    );
  });

  it('says so rather than inventing a number it does not have', async () => {
    const { formatDuration } = await import('../dist/format/number.js');
    // These rendered as "NaNs" and "Infinitys".
    for (const seconds of [Number.NaN, Infinity, -Infinity]) {
      assert.equal(formatDuration(seconds), 'unknown');
    }
  });

  it('is unchanged for durations a recording actually has', async () => {
    const { formatDuration } = await import('../dist/format/number.js');
    assert.equal(formatDuration(0), '0s');
    assert.equal(formatDuration(59.5), '59.5s');
    assert.equal(formatDuration(3600), '1h 00m 0s');
    assert.equal(formatDuration(86400), '24h 00m 0s');
    // Rounded before splitting, so this never becomes "59m 60s".
    assert.equal(formatDuration(3599.9996), '1h 00m 0s');

    // Shorter than the rounding is not zero. `repeating-fast.edf` is 2e-15s long and six
    // samples, and --info called it "Duration 0s" while naming its record duration two
    // columns over. Plain decimal, because the sentence this feeds says what --start takes.
    assert.equal(formatDuration(2e-15), '0.000000000000002s');
    assert.equal(formatDuration(0.0004), '0.0004s');
    assert.doesNotMatch(formatDuration(2e-15), /e/u);
  });
});

describe('the sample cache', () => {
  it('formats a channel the same whether or not it got a cache', async () => {
    /*
      Every distinct digital code on a channel maps to one string, so the text is computed once
      and reused — which is the hottest loop in a conversion. The cache is bounded twice: to
      65,536 slots for one channel, and to a budget for the whole conversion, because a bound
      on one channel is not a bound when a file may declare as many channels as it likes. A
      256-channel montage each claiming the full 16-bit range reserved 134 MB of pointers
      before writing a row, and a 7.9 MB recording died with a V8 out-of-memory fatal error
      under anything smaller than a 192 MB heap.

      What makes that bound safe to have is the promise beside it: "The ones that miss out fall
      back to formatting directly, which produces identical text — the output is byte-for-byte
      what it was." Nothing checked either half. Remove the budget test and all 421 tests pass,
      on a montage that no longer converts.
    */
    const { makeSampleFormatter, newSampleCacheBudget } = await import('../dist/format/number.js');
    const signal = {
      digitalMin: -2048, digitalMax: 2047, physicalMin: -250, physicalMax: 250,
    };

    // The budget is spent, one slot per code the channel declares.
    const budget = newSampleCacheBudget();
    const before = budget.remaining;
    makeSampleFormatter(signal, 3, budget);
    assert.equal(before - budget.remaining, 4096, 'a 12-bit channel claims its whole range');

    // A channel that arrives after the budget is gone formats without one, and the text it
    // produces has to be the same text — including for codes outside the declared range,
    // which miss the cache even when there is one.
    const cached = makeSampleFormatter(signal, 3, newSampleCacheBudget());
    const direct = makeSampleFormatter(signal, 3, { remaining: 0 });
    let compared = 0;
    for (let code = -3000; code <= 3000; code++) {
      assert.equal(direct(code), cached(code), `digital ${code}`);
      compared++;
    }
    assert.ok(compared > 6000, compared);

    // And the same across a run: one budget, the fastest group first, the rest formatting
    // directly and writing the same bytes.
    const shared = newSampleCacheBudget();
    shared.remaining = 4096;
    const first = makeSampleFormatter(signal, 3, shared);
    const second = makeSampleFormatter(signal, 3, shared);
    assert.equal(shared.remaining, 0, 'the first channel took what there was');
    for (let code = -2048; code <= 2047; code += 7) {
      assert.equal(second(code), first(code), `digital ${code} after the budget ran out`);
    }
  });
});

describe('the buffered writer', () => {
  it('drops what it is holding when the reader hangs up', async () => {
    /*
      Bounded memory is the invariant this class exists to hold: rows accumulate and are
      flushed in blocks, so a conversion of any size costs a threshold's worth of characters
      plus whatever the stream has not drained.

      A hung-up reader — `edf2csv big.edf --stdout | head -1`, which is an ordinary shell
      idiom and not a failure — is the one case where a flush has nowhere to go. Returning
      without clearing the buffer let `push()` keep appending for the rest of the conversion
      with nothing ever draining it, so a 165 MB conversion grew to a 1.3 GB working set and
      died with a heap out-of-memory under a 256 MB limit: worse than the error that was
      being avoided, and the opposite of what the class is for.

      Checked through `full`, which is the buffer's own account of how much it is holding, so
      this is the invariant itself rather than a measurement of the heap.
    */
    const { BufferedLineWriter } = await import('../dist/format/csv.js');
    const { Writable } = await import('node:stream');

    const landed = [];
    const stream = new Writable({
      write(chunk, encoding, done) {
        landed.push(String(chunk));
        done();
      },
    });
    const writer = new BufferedLineWriter(stream, 1024);

    // What the shell does: the consumer closes the pipe while the conversion is still going.
    stream.emit('error', Object.assign(new Error('broken pipe'), { code: 'EPIPE' }));
    assert.equal(writer.hungUp, true, 'EPIPE is the reader leaving, not a write failure');

    for (let round = 0; round < 5; round++) {
      writer.push('x'.repeat(4096));
      assert.equal(writer.full, true, `round ${round}: the writer should be holding a block`);
      await writer.flush();
      assert.equal(writer.full, false, `round ${round}: the block was kept rather than dropped`);
    }
    assert.deepEqual(landed, [], 'nothing can reach a reader that is gone');

    // And ending is still clean: there is nothing to close and nothing to report.
    await writer.end();
    assert.equal(writer.hungUp, true);
  });
});

describe('the time column', () => {
  // Value cells are cached — a channel has only so many distinct readings — but the time
  // column rises monotonically, so no two rows share a string and toFixed ran once per row.
  // It was a third of the time on a ten-million-row conversion. What repeats is the offset
  // within a record, and reusing that only works if it produces the identical string.
  it('formats exactly as formatting the sum would', async () => {
    const { fixed, makeTimeFormatter, timeDecimals } = await import('../dist/format/number.js');
    const rates = [1, 2, 3, 4, 5, 7, 10, 25, 30, 50, 64, 100, 125, 128, 250, 256, 500, 512,
      1000, 1024, 2048, 0.5, 0.1, 12.5, 2.5, 1 / 3, 1e-6, 3.7, 999];

    let compared = 0;
    for (const rate of rates) {
      const decimals = timeDecimals(rate);
      const perRecord = Math.max(1, Math.min(600, Math.round(rate) || 1));
      const format = makeTimeFormatter(perRecord, rate, decimals);
      // Up to 1e8 seconds — three years of continuous recording, past anything real.
      for (const start of [0, 1, 2, 59, 60, 3599, 3600, 86400, 1e6, 1e7, 1e8]) {
        for (let sample = 0; sample < perRecord; sample++) {
          compared++;
          assert.equal(
            format(start, sample),
            fixed(start + sample / rate, decimals),
            `rate ${rate}, start ${start}, sample ${sample}`,
          );
        }
      }
    }
    assert.ok(compared > 40_000, `expected a broad sweep, only compared ${compared}`);
  });

  it('is the more accurate of the two once a double runs out of digits', async () => {
    // Past roughly 1e9 seconds the two answers separate, because `start + sample / rate`
    // no longer fits the fraction into a double. 317 years into a recording, sample 2 of a
    // 999 Hz record sits at 2/999 = 0.002002002..., which is 0.002002 at six places:
    //
    //   formatting the sum   10000000000.002003   the sum lost the digit
    //   this formatter       10000000000.002002   correct
    //
    // Nothing real reaches that magnitude, and where the two differ this one is right, so
    // there is no case in which the change costs accuracy.
    const { fixed, makeTimeFormatter } = await import('../dist/format/number.js');
    const format = makeTimeFormatter(999, 999, 6);
    assert.equal(format(1e10, 2), '10000000000.002002');
    assert.equal(fixed(1e10 + 2 / 999, 6), '10000000000.002003');
  });

  it('declines the cases its decomposition cannot express', async () => {
    const { fixed, makeTimeFormatter } = await import('../dist/format/number.js');
    const format = makeTimeFormatter(4, 4, 3);

    // A negative record start: appending a fraction to a negative whole part moves the time
    // the wrong way. -5 s plus half a second is -4.5, but "-5" and ".500" concatenate to
    // -5.500. An EDF+ timekeeping TAL may carry a negative onset, so this has to fall back.
    assert.equal(format(-5, 2), fixed(-5 + 0.5, 3));
    assert.equal(format(-5, 2), '-4.500');

    // A record that does not start on a whole second mixes the two fractions.
    assert.equal(format(0.25, 2), fixed(0.75, 3));
    assert.equal(format(0.25, 2), '0.750');

    // A sample beyond the record's declared length has no cached offset.
    assert.equal(format(1, 99), fixed(1 + 99 / 4, 3));

    // Past 1e21 `${n}` writes exponent notation, and the cached fraction was glued onto the
    // end of it: "1e+21.000". `fixed` has guarded values against that cliff since 0.3.x; the
    // time column lost the guard when 0.4.1 stopped calling it once per row.
    for (const start of [1e21, 2.5e21, 1e30]) {
      assert.equal(format(start, 1), fixed(start + 1 / 4, 3));
      assert.ok(!/e/iu.test(format(start, 1)), `exponent notation in ${format(start, 1)}`);
    }
    // Not NaN: pandas keeps "1e+21.000" as text, and the column it sits in stops being numeric.
    const why = (await readFile(new URL('../src/format/number.ts', import.meta.url), 'utf8')).replace(/\s+/gu, ' ');
    assert.doesNotMatch(why, /pandas[^.:]{0,40} as NaN/u, 'number.ts says pandas reads "1e+21.000" as NaN');
  });

  it('shares one offset cache across every table in a conversion', async () => {
    // The cap was per rate group, and a file may hold as many rate groups as it has
    // channels, so nothing bounded the total: twelve channels at twelve rates just under
    // the cap — a 25 MB file — took 1.66 GB and 36 s, where a 92 MB file at one rate takes
    // 283 MB; twenty-four of them never finished. Groups ask fastest-first, so the tables
    // with the most rows to write get the cache and the ones that miss out are the ones
    // that would have gained least.
    const { makeTimeFormatter, newOffsetBudget, fixed } = await import('../dist/format/number.js');

    assert.equal(newOffsetBudget().remaining, 1 << 20, 'one conversion, one budget');

    const budget = { remaining: 100 };
    const cached = makeTimeFormatter(80, 8, 3, budget);
    assert.equal(budget.remaining, 20, 'a group that caches spends what it cached');
    const uncached = makeTimeFormatter(80, 4, 3, budget);
    assert.equal(budget.remaining, 20, 'a group that cannot fit spends nothing');

    /*
      Whether a group got the cache may not change a single cell — compared against each
      other, which is what that sentence says, rather than each against `fixed(sum)`.

      That is what this used to do, at a start of 42 seconds and three decimals, where every
      way of computing the instant agrees to the last digit. The two do part company: the
      test two above this one is about exactly where, and calls the cached one "the more
      accurate of the two". So a group that missed the cache got the less accurate one, and
      which group that was depended on how many samples per record the faster groups ahead
      of it had claimed.

      Reachable from an ordinary command line, because `--channels` changes who is in the
      queue. A recording whose fast channel takes the table leaves its slow channel adding
      doubles; the same channel asked for on its own gets the table:

          edf2csv far.edf --out whole                 ->  1000000000.00003338
          edf2csv far.edf --out one --channels slow   ->  1000000000.00003333

      Two files from one recording disagreeing about when a sample was taken, under a
      documented promise that `--channels` selects columns and changes nothing else. The
      narrowing sweep asserts that promise and cannot see this: a fixture small enough to run
      in a sweep never exhausts the budget, so both of its conversions take the table.
    */
    for (const [rate, decimals] of [[4, 3], [8, 3], [999, 6], [30_000, 8], [1 / 3, 4]]) {
      const withTable = makeTimeFormatter(80, rate, decimals);
      const without = makeTimeFormatter(80, rate, decimals, { remaining: 0 });
      for (const start of [0, 1, 42, 3600, 86_400, 1e6, 1e8, 1e9, 1e12, 1e15]) {
        for (const sample of [0, 1, 37, 79]) {
          assert.equal(
            without(start, sample),
            withTable(start, sample),
            `${rate} Hz at ${start} s, sample ${sample}: the cache changed the cell`,
          );
        }
      }
    }

    // And the cases the decomposition declines are declined the same way either side of it.
    for (const start of [-5, 0.25, 1e21]) {
      assert.equal(uncached(start, 2), fixed(start + 2 / 4, 3), `start ${start}`);
      assert.equal(cached(start, 2), fixed(start + 2 / 8, 3), `start ${start}`);
    }
  });

  it('writes a time column no parser has to guess at, however late the record', async () => {
    // EDF's record-duration field is 8 characters and accepts exponent form, so a header
    // saying 1e21 is legal and three records reach the cliff. Every cell in the column has
    // to be a number, not just the ones a well-behaved recording produces.
    const { convert } = await import('../dist/index.js');
    const out = await outDir();
    await convert(fixture('exponent-time.edf'), { outputDir: out, quiet: true });

    const rows = (await readFile(path.join(out, 'signals.csv'), 'utf8')).trim().split('\n');
    assert.equal(rows[0], 'time_s,ch1');
    for (const row of rows.slice(1)) {
      const time = row.split(',')[0];
      assert.ok(!/e/iu.test(time), `exponent notation in the time column: ${time}`);
      assert.ok(Number.isFinite(Number(time)), `unparseable time cell: ${time}`);
    }
    // The column still rises, and the last record starts two record durations in.
    assert.match(rows[rows.length - 1], /^2750000000000000000000\.000,/u);
  });
});

describe('converting', () => {
  it('writes the expected files and exact values', async () => {
    const dir = await outDir();
    const result = await convert(fixture('tiny.edf'), { outputDir: dir });

    assert.deepEqual(result.files.map((f) => f.name).sort(), ['channels.csv', 'signals.csv']);

    const rows = await readCsv(dir, 'signals.csv');
    assert.equal(rows[0], 'time_s,ch1,ch2');
    assert.equal(rows[1], '0.000,0.000,0.00000');
    assert.equal(rows[2], '0.100,0.100,-0.00100');
    assert.equal(rows.length, 21, '20 samples plus a header');
  });

  it('empties an undefined mapping but keeps a defined-but-flat one', async () => {
    // The distinction this pins is the whole risk of writing empty cells at all.
    //
    //   flat      digitalMin === digitalMax, so no mapping exists and no physical value
    //             can be computed -> empty. Writing the physical minimum here would
    //             produce a column indistinguishable from a real flat recording.
    //   flatphys  physicalMin === physicalMax over a valid digital range. The mapping is
    //             defined and merely flat, so 5 uV is a genuine reading -> still written.
    //   ok        an ordinary channel, which must be untouched by either neighbour.
    const dir = await outDir();
    await convert(fixture('degenerate-range.edf'), { outputDir: dir });

    const rows = await readCsv(dir, 'signals.csv');
    assert.equal(rows[0], 'time_s,flat,flatphys,ok');

    const body = rows.slice(1);
    assert.ok(body.length > 0, 'rows were written');
    for (const row of body) {
      const cells = row.split(',');
      assert.equal(cells.length, 4, 'an empty cell is still a cell');
      const [, flat, flatphys, ok] = cells;
      assert.equal(flat, '', `undefined mapping must be empty, got "${flat}"`);
      assert.equal(flatphys, '5.000', 'a flat but defined mapping keeps its value');
      assert.match(ok, /^-?\d+\.\d+$/u, 'an ordinary channel is unaffected');
    }
  });

  it('gives distinct rates distinct files even when their slugs collide', async () => {
    // Both rates render as "0hz". Sharing the filename meant two write streams on one
    // path: the rows interleaved and the header named only one of the two channels.
    const dir = await outDir();
    const result = await convert(fixture('rate-slug-collision.edf'), { outputDir: dir });

    const signalFiles = result.files.map((f) => f.name).filter((n) => n.startsWith('signals'));
    assert.equal(new Set(signalFiles).size, 2, `each rate needs its own file, got ${signalFiles}`);

    // Every channel must appear in exactly one file, with only its own samples.
    const seen = new Map();
    for (const name of signalFiles) {
      const rows = await readCsv(dir, name);
      const columns = rows[0].split(',').slice(1);
      assert.equal(columns.length, 1, `${name} should hold one channel, got ${columns}`);
      seen.set(columns[0], rows.length - 1);
      for (const row of rows.slice(1)) {
        assert.equal(row.split(',').length, 2, `${name} has a row with the wrong column count`);
      }
    }

    // slowA is 1 sample per record over 2 records; slowB is 2 per record over 2.
    assert.deepEqual([...seen.entries()].sort(), [['slowA', 2], ['slowB', 4]]);
  });

  it('reports the rates it converted, not the ones in the file', async () => {
    // The header parser sees every channel and knows nothing about --channels, so its
    // mixed-rate warning described the recording rather than the run: selecting one channel
    // out of a three-rate file announced "3 different sampling rates ... written to one file
    // per rate" over a conversion that wrote one file.
    const dir = await outDir();
    const one = await convert(fixture('mixed-rates.edf'), { outputDir: dir, channels: ['ECG'] });
    assert.equal(one.files.filter((f) => f.name.startsWith('signals')).length, 1);
    assert.ok(
      !one.diagnostics.some((d) => d.code === 'MIXED_SAMPLING_RATES'),
      'nothing was split, so nothing should say it was',
    );

    const two = await convert(fixture('mixed-rates.edf'), {
      outputDir: await outDir(),
      channels: ['EEG Fpz-Cz', 'ECG'],
    });
    const warning = two.diagnostics.find((d) => d.code === 'MIXED_SAMPLING_RATES');
    assert.ok(warning, 'two rates were written, so the split is worth reporting');
    assert.match(warning.message, /2 different sampling rates \(256 Hz, 128 Hz\)/u);

    const all = await convert(fixture('mixed-rates.edf'), { outputDir: await outDir() });
    const unfiltered = all.diagnostics.find((d) => d.code === 'MIXED_SAMPLING_RATES');
    assert.match(unfiltered.message, /3 different sampling rates/u, 'unchanged with no selection');
  });

  it('names each rate file for the rate it actually holds', async () => {
    // 1e-6 Hz and 1.25e-6 Hz both round to "0.000001" at six decimals, so both wanted the
    // name signals_0_000001hz.csv. The numbered fallback kept them apart, but it did it by
    // calling one of them signals_0_000001hz_2.csv — leaving the plain name on the file
    // holding 1.25e-6 Hz, which is the one rate that name rules out.
    const dir = await outDir();
    const result = await convert(fixture('rate-decimal-collision.edf'), { outputDir: dir });

    const named = new Map();
    for (const file of result.files.filter((f) => f.name.startsWith('signals'))) {
      const rows = await readCsv(dir, file.name);
      named.set(rows[0].split(',')[1], file.name);
    }
    assert.deepEqual(
      [...named.entries()].sort(),
      [['slow', 'signals_0_000001hz.csv'], ['slower', 'signals_0_00000125hz.csv']],
      'no numbered suffix, and each name states its own rate',
    );
  });

  it('blames the input when it is the input that failed', async () => {
    // Reading and writing both fail through one catch, and both were reported as writing.
    // A recording that shrinks mid-conversion — still being written by the acquisition
    // software, say — raised the reader's own precise error, which was then filed under
    // `Writing to "<dir>" failed` and given the hint about freeing disk space, sending the
    // reader to look at the one part of the system that was working.
    const { writeEdf } = await import('./fixtures/edf-writer.mjs');
    const { truncateSync } = await import('node:fs');

    const scratch = await mkdtemp(path.join(tmpdir(), 'edf2csv-shrink-'));
    temporaries.push(scratch);
    const source = path.join(scratch, 'shrinking.edf');

    // Records are read in batches sized by a byte budget, so the file has to be big enough
    // to need more than one — otherwise it is all read before anything can change under it.
    // Ten channels make the input large while converting only one keeps the CSV small.
    writeEdf({
      path: source,
      numRecords: 1700,
      recordDuration: 1,
      signals: Array.from({ length: 10 }, (unused, channel) => ({
        label: `ch${channel}`,
        dimension: 'uV',
        physMin: -100,
        physMax: 100,
        digMin: -1000,
        digMax: 1000,
        samplesPerRecord: 256,
        gen: (record, sample) => (record + sample) % 1000,
      })),
    });

    // Cut the file at a known point rather than racing a timer: onProgress fires after each
    // batch, so truncating in the first callback is reliably before the next read.
    let cut = false;
    const converting = convert(source, {
      outputDir: await outDir(),
      channels: ['ch0'],
      onProgress: () => {
        if (cut) return;
        cut = true;
        truncateSync(source, 4096);
      },
    });

    await assert.rejects(converting, (error) => {
      assert.ok(error instanceof ConversionError, `expected a ConversionError, got ${error}`);
      assert.equal(error.code, 'INPUT_UNREADABLE', 'a read failure is not a write failure');
      assert.match(error.message, /changed size while it was being read/u);
      assert.match(error.hint, /not still being written to/u, "the reader's own advice is kept");
      assert.ok(!/Free up space/u.test(error.hint), 'disk space is not the problem here');
      assert.match(error.hint, /incomplete and should not be used/u);
      return true;
    });
  });

  it('times a continuous recording from its first record, not from zero', async () => {
    // EDF+ says the first record's timekeeping TAL states the fraction of a second by which
    // it follows the header's start time, and annotation onsets share that origin. Timing
    // the samples from zero put the two half a second apart: the event at +0.75 landed on
    // sample 3 of a 4 Hz record rather than sample 1. The pair of fixtures differ only in
    // the reserved field, so whatever the answer is, it must be the same for both.
    const rowsFor = async (name) => {
      const dir = await outDir();
      await convert(fixture(name), { outputDir: dir });
      return {
        signals: await readCsv(dir, 'signals.csv'),
        annotations: await readCsv(dir, 'annotations.csv'),
      };
    };

    const continuous = await rowsFor('fractional-start.edf');
    const discontinuous = await rowsFor('fractional-start-d.edf');

    assert.deepEqual(
      continuous.signals,
      discontinuous.signals,
      'a continuous and a discontinuous copy of the same recording must agree on time',
    );
    assert.deepEqual(continuous.annotations, discontinuous.annotations);

    // The first sample sits where the TAL says, and the event lands on the row it belongs to.
    assert.equal(continuous.signals[1], '0.500,0.000');
    assert.equal(continuous.annotations[1], '0.75,,event,0');
    assert.ok(
      continuous.signals.includes('0.750,0.100'),
      'the event onset must coincide with a real sample row',
    );
  });

  it('calls a channel inverted when its gain is negative, not when one pair looks odd', async () => {
    // The gain is (physMax - physMin) / (digMax - digMin), so the sign of that fraction is
    // what inverts a channel. Reversing exactly one pair does it; reversing both leaves a
    // positive gain and a channel that is not inverted at all. The documentation described
    // the trigger as the physical pair on its own, which is neither what the code does nor
    // what the format means — and the code is the one that is right.
    const file = await EdfFile.open(fixture('reversed-bounds.edf'));
    const raised = file.diagnostics.filter((d) => d.code === 'INVERTED_PHYSICAL_RANGE');
    await file.close();

    assert.equal(raised.length, 2, `one per genuinely inverted channel: ${raised.length}`);
    assert.match(raised[0].message, /Signal 0 \("phys-only"\).*physical minimum 100 above/u);
    // The message names whichever pair is actually reversed.
    assert.match(raised[1].message, /Signal 1 \("dig-only"\).*digital minimum 1000 above/u);
    assert.ok(!raised.some((d) => /"both"/u.test(d.message)), 'both reversed is a positive gain');

    // And the values follow the gain. Only the channel whose digital bounds are the right
    // way round can be checked this way: the fixture writer clamps generated samples to the
    // declared digital range, and a reversed range clamps every one of them to the same
    // value — so those two columns are constant by construction of the fixture rather than
    // by anything the converter did.
    const dir = await outDir();
    await convert(fixture('reversed-bounds.edf'), { outputDir: dir, quiet: true });
    const rows = (await readCsv(dir, 'signals.csv')).slice(1).map((r) => r.split(',').map(Number));
    assert.equal(rows[0][1], 0, 'phys-only starts at its physical maximum');
    assert.ok(rows[rows.length - 1][1] < rows[0][1], 'and falls, because its gain is negative');
  });

  it('writes an exact time column at the rates a BioSemi records', async () => {
    // The search for a terminating decimal expansion stopped at nine places, and the comment
    // beside it claimed "every rate in common use clears this — 256 Hz needs 8 places, 512 Hz
    // needs 9". The next two powers of two do not: 1/1024 needs ten and 1/2048 needs eleven,
    // and those are what an ActiveTwo records at by default. Both fell through to the
    // rounding fallback, so `time_s * rate` came back at 8191.999... rather than a whole
    // number — exactly what this column exists to avoid.
    const { timeDecimals } = await import('../dist/format/number.js');
    for (const rate of [1024, 2048, 4096, 8192]) {
      const decimals = timeDecimals(rate);
      assert.equal(
        Number((1 / rate).toFixed(decimals)),
        1 / rate,
        `${rate} Hz rounds its sample interval at ${decimals} places`,
      );
    }

    // A rate whose expansion repeats still gets the capped fallback, rather than asking for
    // seventeen decimals of a number that never terminates.
    assert.ok(timeDecimals(3) <= 9, '3 Hz must not claim an exact expansion');
    assert.ok(timeDecimals(7) <= 9);

    // And end to end: every time_s in a 1024 Hz conversion lands on a whole sample.
    const dir = await outDir();
    await convert(fixture('biosemi-rate.edf'), { outputDir: dir, quiet: true });
    const rows = (await readCsv(dir, 'signals.csv')).slice(1);
    assert.equal(rows.length, 2048);
    for (const row of rows) {
      const time = Number(row.split(',')[0]);
      assert.equal(time * 1024, Math.round(time * 1024), `${time} is not a whole sample`);
    }
  });

  it('keeps the boundary slack under one sample interval', async () => {
    // The slack for deciding which samples fall inside the requested window was a flat
    // nanosecond, applied whatever the rate — and the format does not oblige the sample
    // interval to be larger than that. Two records of 1e-9 s holding ten samples each wrote
    // ten of their twenty rows: the window ends at 2e-9, the comparison asked for
    // `time < 2e-9 - 1e-9`, and the entire second record failed it. Exit 0, no warning.
    const dir = await outDir();
    const result = await convert(fixture('sub-nanosecond.edf'), { outputDir: dir });
    const rows = await readCsv(dir, 'signals.csv');
    assert.equal(rows.length - 1, 20, 'every sample must be written');

    // 1e10 Hz has a terminating expansion at ten places, which the search now reaches, so
    // this recording gets a column that separates every sample and needs no warning at all.
    const times = new Set(rows.slice(1).map((row) => row.split(',')[0]));
    assert.equal(times.size, 20, 'and each one is distinguishable');
    assert.ok(!result.diagnostics.some((d) => d.code === 'TIME_RESOLUTION'));
  });

  it('says so when the rate has no exact expansion to fall back on', async () => {
    // Three samples in 1e-15 s is 3e15 Hz, and 1/3e15 repeats forever, so there is no exact
    // expansion to find and even the fallback's fifteen places cannot separate consecutive
    // samples. Every sample is still written and in order; what stops being true is that
    // time_s identifies a row, and joining or plotting on it silently collapses them.
    const dir = await outDir();
    const result = await convert(fixture('repeating-fast.edf'), { outputDir: dir });
    const rows = await readCsv(dir, 'signals.csv');
    assert.equal(rows.length - 1, 6, 'every sample is written');

    const notice = result.diagnostics.find((d) => d.code === 'TIME_RESOLUTION');
    assert.ok(notice, `expected the warning: ${JSON.stringify(result.diagnostics)}`);
    assert.match(notice.hint, /Every sample is written, in order/u);
    const times = new Set(rows.slice(1).map((row) => row.split(',')[0]));
    assert.ok(times.size < 6, 'and the column really does repeat, which is why it is said');
  });

  it('reaches far enough to separate samples before giving up on them', async () => {
    // The fallback for a rate with no exact expansion is meant to use "enough places to keep
    // consecutive samples distinct", and stopped at nine — which at 3e10 Hz, where the
    // interval is 3.3e-11, rounded every sample in a record to one timestamp. A column that
    // cannot tell two samples apart is not keeping them distinct.
    const { timeDecimals } = await import('../dist/format/number.js');
    for (const rate of [333, 3e6, 3e10]) {
      const decimals = timeDecimals(rate);
      const interval = 1 / rate;
      assert.ok(
        interval >= 10 ** -decimals,
        `${rate} Hz gets ${decimals} places for an interval of ${interval}`,
      );
    }
    // And it stops at fifteen rather than growing without bound.
    assert.ok(timeDecimals(3e15) <= 15);
  });

  it('leaves rows on disk when the recording shrinks mid-conversion, and says so', async () => {
    /*
      warnings-and-errors.md filed this under "These stop the conversion. Nothing is written.
      All of them exit 1." Every other error in that section is raised while the header is
      read, before the output directory exists. This one is raised during the signal pass, so
      a signals.csv is already on disk holding every row up to that point — ending on a row
      boundary, opening exactly like a finished one.

      Truncating before the run proves nothing: the header read notices, warns, and converts
      the records that are there. The file has to shrink while it is being read, so this cuts
      it from inside onProgress, which fires once per batch.
    */
    const { truncate, stat } = await import('node:fs/promises');
    const { truncateSync } = await import('node:fs');
    const dir = await outDir();
    const recording = path.join(path.dirname(dir), 'shrinking.edf');
    const { writeEdf } = await import('./fixtures/edf-writer.mjs');
    writeEdf({
      path: recording,
      // Big enough that the default 8 MB read chunk gives several batches, so onProgress
      // fires while there is still file left to read. At 2 MB it is one batch and one
      // callback, after everything has already been read, and nothing can be cut in time.
      numRecords: 40_000,
      recordDuration: 1,
      signals: [
        {
          label: 'sig',
          dimension: 'uV',
          physMin: -100,
          physMax: 100,
          digMin: -2048,
          digMax: 2047,
          samplesPerRecord: 256,
          gen: (record, sample) => ((record * 7 + sample) % 4000) - 2000,
        },
      ],
    });
    const whole = (await stat(recording)).size;

    let cut = false;
    await assert.rejects(
      () =>
        convert(recording, {
          outputDir: dir,
          onProgress: () => {
            if (cut) return;
            cut = true;
            // Synchronous, so the next read is already looking at a shorter file.
            truncateSync(recording, Math.floor(whole / 3));
          },
        }),
      (error) => {
        assert.match(error.message, /appears to have changed size while it was being read/u);
        assert.match(error.hint, /before it failed is incomplete and should not be used/u);
        return true;
      },
    );
    assert.ok(cut, 'the file was never truncated, so this tested nothing');

    // And the rows written before it failed really are on disk.
    const written = await readFile(path.join(dir, 'signals.csv'), 'utf8');
    const rows = written.trimEnd().split('\n').length - 1;
    assert.ok(rows > 0, 'no partial file, so there is nothing to warn anyone about');
    assert.ok(rows < 40_000 * 256, `${rows} rows is the whole recording`);
    assert.ok(written.endsWith('\n'), 'it ends on a row boundary, which is why it misleads');

    await truncate(recording, whole).catch(() => {});
  });

  it('writes enough decimals for a magnetometer to keep its codes apart', async () => {
    /*
      ±1e-16 T over a 16-bit converter steps by 3.05e-21 and needs 23 decimals. The clamp
      was 20, on the stated grounds that 20 was the most `toFixed` accepts — it accepts 100.
      So every value landed on a 1e-20 grid, roughly three digital codes to a printed value,
      69% of them unrecoverable, exit 0 and no warning. The channel type the comment named
      as the reason for the ceiling was the one the ceiling broke.
    */
    const dir = await outDir();
    const result = await convert(fixture('magnetometer.edf'), { outputDir: dir });
    const rows = await readCsv(dir, 'signals.csv');
    const cells = rows.slice(1).map((row) => row.split(',')[1]);
    assert.equal(new Set(cells).size, cells.length, 'every code must print as its own text');
    assert.ok(!result.diagnostics.some((d) => d.code === 'VALUE_RESOLUTION'));

    // And the FAQ's arithmetic gets the codes back, which is the claim being kept.
    const [signal] = result.plan.groups[0].channels;
    const gain =
      (signal.signal.physicalMax - signal.signal.physicalMin) /
      (signal.signal.digitalMax - signal.signal.digitalMin);
    const offset = signal.signal.physicalMax / gain - signal.signal.digitalMax;
    cells.forEach((cell, index) => {
      assert.equal(Math.round(Number(cell) / gain - offset), -32768 + index);
    });
  });

  it('writes the calibration in the notation signals.csv uses, not the exponent one', async () => {
    /*
      `plain` exists because `String` switches to exponent notation below 1e-6 and above 1e21,
      and annotations.csv's `onset_s` was written through it: "a file saying `+0.0000001` came
      back as `1e-7` in a column whose every other cell is a plain decimal". `fixed` refuses
      the same form in signals.csv, saying "a reader parsing the column as decimal text has no
      reason to expect it". channels.csv was the third CSV and used `String`.

      The magnetometer is the file that shows it: ±1e-16 T. Its `physical_min` read `-1e-16`
      in the pair of columns output-files.md points at for recovering the digital codes, over
      a signals.csv writing all 23 decimals of every value.
    */
    const dir = await outDir();
    await convert(fixture('magnetometer.edf'), { outputDir: dir });
    const [header, row] = await readCsv(dir, 'channels.csv');
    const columns = header.split(',');
    const cells = row.split(',');
    for (const name of ['physical_min', 'physical_max', 'digital_min', 'digital_max']) {
      const cell = cells[columns.indexOf(name)];
      assert.doesNotMatch(cell, /e/iu, `${name} is exponent text: ${cell}`);
      assert.equal(Number(cell) === 0 || Number.isFinite(Number(cell)), true, `${name}: ${cell}`);
    }
    assert.match(cells[columns.indexOf('physical_min')], /^-0\.0+1$/u);
  });

  it('writes the rate in the notation the file name beside it uses', async () => {
    /*
      `sampling_rate_hz` and `output_file` are two cells of one row about one rate, written
      from two renderings of it: the cell from `String`, the name from `formatRates` over the
      whole set. They agree wherever `String` prints a rate plainly, and part company where it
      does not — 100 samples in a record of 1e21 seconds is 1e-19 Hz:

          a,0,a,uV,1e-19,100,...,signals_1_000e-19hz.csv,yes

      `--info` prints `1.000e-19 Hz` against the same file, so channels.csv was the one
      surface rendering the rate for itself.
    */
    const scratch = await mkdtemp(path.join(tmpdir(), 'edf2csv-ratecell-'));
    temporaries.push(scratch);
    const { writeEdf } = await import('./fixtures/edf-writer.mjs');
    const { existsSync } = await import('node:fs');
    const tiny = path.join(scratch, 'tiny-rates.edf');
    writeEdf({
      path: tiny, numRecords: 1, recordDuration: 1e21,
      signals: [100, 200].map((samplesPerRecord, i) => ({
        label: `s${i}`, dimension: 'uV', physMin: -100, physMax: 100, digMin: -2048,
        digMax: 2047, samplesPerRecord, gen: () => 1,
      })),
    });
    const dir = await outDir();
    await convert(tiny, { outputDir: dir });
    const [header, ...rows] = await readCsv(dir, 'channels.csv');
    const columns = header.split(',');
    assert.equal(rows.length, 2, rows.join('\n'));
    for (const row of rows) {
      const cells = row.split(',');
      const rate = cells[columns.indexOf('sampling_rate_hz')];
      const file = cells[columns.indexOf('output_file')];
      // The slug is the rendered rate with its point turned into an underscore, so the two
      // cells are held against each other rather than against two hard-coded strings.
      assert.equal(file, `signals_${rate.replace('.', '_')}hz.csv`, row);
      assert.equal(existsSync(path.join(dir, file)), true, `${file} was named but not written`);
    }
    assert.equal(rows[0].split(',')[columns.indexOf('sampling_rate_hz')], '1.000e-19', rows[0]);
  });

  it('states a long run the way it states a long recording', async () => {
    /*
      The summary's last line was the one place in this tool that states a length of time
      without `formatDuration`, and it is printed under a report whose `Duration` field uses
      it. An overnight conversion read:

          Duration   8h 00m 0s  (28800 records of 1s)
          ...
          Done in 412.7s.

      Two lengths of time on one screen, one decomposed and one not, from the same program —
      and 412 seconds is a number the reader has to divide by sixty to hold.
    */
    const { elapsed } = await import('../dist/cli/report.js');
    const { formatDuration } = await import('../dist/format/number.js');
    for (const [milliseconds, expected] of [
      [0, 'under 1ms'],
      [3, '3ms'],
      [49, '49ms'],
      [50, '0.1s'],
      [900, '0.9s'],
      // Below a minute the seconds are the readable form, so nothing changes there.
      [59_949, '59.9s'],
      /*
        And the rounding happens before the form is chosen, which it did not.

        The branch was taken at sixty thousand milliseconds and the seconds were rounded to
        one decimal after it, so the last fifty below the handover rounded up through it:
        59,999 printed `60.0s`, a minute stated in seconds, one millisecond under the line
        that exists so a minute is stated as a minute. It is the carry `formatBytes` fixed —
        "the unit was chosen before it: 1,048,575 bytes is 1023.999 KB, which printed as
        1024 KB" — and this function's own comment cites that as the rule it follows.
      */
      [59_950, '1m 0s'],
      [59_999, '1m 0s'],
      [60_000, '1m 0s'],
      [62_500, '1m 2.5s'],
      [412_734, '6m 52.7s'],
      [3_725_400, '1h 02m 5.4s'],
    ]) {
      assert.equal(elapsed(milliseconds), expected, `${milliseconds}ms`);
    }

    // The same function the Duration line uses, so the two agree on one screen.
    assert.equal(elapsed(28_800_000), formatDuration(28_800));
    // And to the tenth it already printed: two Date.now() readings do not carry three.
    assert.equal(elapsed(412_734), '6m 52.7s');
  });

  it('does not report a precision the caller chose as a loss of precision', async () => {
    /*
      `--decimals` exists to set a coarser precision, so raising VALUE_RESOLUTION for it is
      reporting the flag back at the person who typed it. It fired on every channel of an
      ordinary EEG at `--decimals 2` — and since --strict turns any diagnostic into exit 1,
      `--decimals 2 --strict` could not succeed on any recording at all.
    */
    for (const decimals of [0, 2, 4]) {
      const result = await convert(fixture('mixed-rates.edf'), { outputDir: await outDir(), decimals });
      assert.ok(
        !result.diagnostics.some((d) => d.code === 'VALUE_RESOLUTION'),
        `--decimals ${decimals} raised it`,
      );
    }

    /*
      The ceiling case is a different thing and says so whatever --decimals says — including
      at 20, where 0.5.10's version went quiet and printed every one of that channel's codes
      as `0.00000000000000000000`. The question is not who chose the precision; it is whether
      any precision the tool can print would separate consecutive codes.
    */
    for (const options of [{}, { decimals: 20 }, { decimals: 2 }]) {
      const clamped = await convert(fixture('unprintable-step.bdf'), {
        outputDir: await outDir(),
        ...options,
      });
      assert.ok(
        clamped.diagnostics.some((d) => d.code === 'VALUE_RESOLUTION'),
        `silent at ${JSON.stringify(options)}`,
      );
    }
  });

  it('says so when the step is finer than any printable decimal', async () => {
    // A step below 1e-98 is past what `toFixed` will print, and an 8-character physical
    // bound can still express one: `1e-99` is five characters. Nothing that measures
    // anything produces this, which is the reason to warn rather than the reason not to.
    const result = await convert(fixture('unprintable-step.bdf'), { outputDir: await outDir() });
    const notice = result.diagnostics.find((d) => d.code === 'VALUE_RESOLUTION');
    assert.ok(notice, `expected the warning: ${JSON.stringify(result.diagnostics)}`);
    assert.match(notice.message, /gravimeter steps by less than any number of decimals/u);
    assert.match(notice.hint, /computed at full/u);
  });

  it('leaves an ordinary channel at the decimals it always had', async () => {
    const { decimalsForSignal } = await import('../dist/edf/scale.js');
    const signal = (physicalMin, physicalMax, digitalMin, digitalMax) => ({
      physicalMin,
      physicalMax,
      digitalMin,
      digitalMax,
    });
    // Raising the ceiling must not move a channel that never reached it.
    assert.equal(decimalsForSignal(signal(-250, 250, -2048, 2047)), 3);
    assert.equal(decimalsForSignal(signal(-5, 5, -2048, 2047)), 5);
    assert.equal(decimalsForSignal(signal(34, 40, -2048, 2047)), 5);
    assert.equal(decimalsForSignal(signal(-262144, 262144, -8388608, 8388607)), 4);
  });

  it('leaves an ordinary sampling rate alone', async () => {
    for (const name of ['tiny.edf', 'mixed-rates.edf', 'long-stream.edf', 'many-rates.edf']) {
      const result = await convert(fixture(name), { outputDir: await outDir(), quiet: true });
      assert.ok(
        !result.diagnostics.some((d) => d.code === 'TIME_RESOLUTION'),
        `${name} raised TIME_RESOLUTION`,
      );
    }
  });

  it('measures a record against what the file can express, not against equality', async () => {
    // 0.4.41 asked whether the declared start and the contiguous one were the same double.
    // They are not: a recording of 0.1s records sitting at 0.1, 0.2, 0.3 ... is contiguous
    // by construction, and 0.1 + 2 * 0.1 is 0.30000000000000004. Two of its eight records
    // were reported as contradicting continuity on a file with nothing wrong with it — and
    // under --strict that was a failed run.
    const fine = await convert(fixture('contiguous-fractional.edf'), { outputDir: await outDir() });
    assert.deepEqual(
      fine.diagnostics.filter((d) => /marked continuous/u.test(d.message)),
      [],
      'an ordinary contiguous recording must raise nothing',
    );

    // A record that really is somewhere else is still caught: 0.5s, 1.5s, then 10.5s.
    const lying = await convert(fixture('continuous-liar.edf'), { outputDir: await outDir() });
    const notice = lying.diagnostics.find((d) => /marked continuous/u.test(d.message));
    assert.ok(notice, `a nine-second jump must be reported: ${JSON.stringify(lying.diagnostics)}`);
    assert.match(notice.message, /1 of its 3 data records/u);
  });

  it('takes the origin from whichever record first states one', async () => {
    // Reading only recordStarts[0] meant a single unreadable timekeeping TAL threw the
    // origin away and timed the whole file from zero — while records 1 and 2, saying plainly
    // that they start at 1.5s and 2.5s, went unread. Every sample came out 0.5s earlier than
    // the file states, against annotation onsets that kept their true values: precisely the
    // mismatch 0.4.9 fixed, through the one hole left in it. Continuity is what makes it
    // recoverable — record i sits at origin + i * duration, so any readable record fixes it.
    const rowsFor = async (name) => {
      const dir = await outDir();
      const result = await convert(fixture(name), { outputDir: dir });
      return {
        signals: await readCsv(dir, 'signals.csv'),
        annotations: await readCsv(dir, 'annotations.csv'),
        diagnostics: result.diagnostics,
      };
    };

    const continuous = await rowsFor('lost-timekeeping.edf');
    const discontinuous = await rowsFor('lost-timekeeping-d.edf');

    assert.equal(continuous.signals[1], '0.500,0.000', 'the recording starts where it says');
    assert.deepEqual(
      continuous.signals,
      discontinuous.signals,
      'the two differ only in the reserved field, so they must agree on time',
    );

    // The events land on rows that exist, which is the point of sharing an origin.
    const times = new Set(continuous.signals.slice(1).map((row) => row.split(',')[0]));
    for (const onset of ['0.750', '1.750', '2.750']) {
      assert.ok(times.has(onset), `no sample row at ${onset}`);
    }
  });

  it('calls a lost timekeeping annotation what it is', async () => {
    // Timekeeping TALs were counted among the annotations, so a file with one unreadable
    // timekeeping TAL and three good events announced "1 annotation entry was unreadable and
    // could not be exported" — while exporting all three. Nothing was missing from
    // annotations.csv; what went missing was a record's position in time.
    const dir = await outDir();
    const result = await convert(fixture('lost-timekeeping.edf'), { outputDir: dir });

    assert.equal((await readCsv(dir, 'annotations.csv')).length - 1, 3, 'every event exported');
    assert.ok(
      !result.diagnostics.some((d) => /could not be exported/u.test(d.message)),
      `nothing failed to export: ${JSON.stringify(result.diagnostics)}`,
    );
    const notice = result.diagnostics.find((d) => /timekeeping annotation/u.test(d.message));
    assert.ok(notice, 'the lost timing must be reported');
    assert.match(notice.message, /1 data record carries a timekeeping annotation/u);
    assert.match(notice.hint, /No event was lost/u);

    // On the discontinuous twin the existing per-record warning is more specific, and
    // saying both would report one problem twice.
    const other = await convert(fixture('lost-timekeeping-d.edf'), { outputDir: await outDir() });
    const timekeeping = other.diagnostics.filter((d) => /timekeeping/u.test(d.message));
    assert.equal(timekeeping.length, 1, `one message, got ${timekeeping.length}`);
    assert.match(timekeeping[0].message, /carries no readable timekeeping annotation \(record 0\)/u);
  });

  it('does not make an event out of the padding at the end of a slot', async () => {
    /*
      The chunk loop refuses to call a run of spaces a lost annotation, but it only sees the
      chunks between NULs. A writer that leaves its last TAL unterminated puts the fill inside
      the chunk, after the final 0x14 — and split on that separator it is a text segment like
      any other, because " " is not "".

      A file holding two events exported four rows:

        0.5,,Lights off,0
        0.5,,          ,0

      The invented row carries the real event's onset, so anything keyed on `onset_s` saw each
      event twice, and `annotations_written` and the run summary agreed with the larger number.
    */
    const scratch = await mkdtemp(path.join(tmpdir(), 'edf2csv-pad-'));
    temporaries.push(scratch);
    const { writeEdf } = await import('./fixtures/edf-writer.mjs');
    const TEXT = String.fromCharCode(20);
    const END = String.fromCharCode(0);
    const input = path.join(scratch, 'space-padded.edf');
    writeEdf({
      path: input, reserved: 'EDF+C', numRecords: 2, recordDuration: 1,
      // The last TAL of each record ends in fill rather than a NUL, which is what a
      // non-conforming writer produces and what the chunk-level check cannot see.
      talsForRecord: (r) =>
        `+${r}${TEXT}${TEXT}${END}+${r}.5${TEXT}Lights off${TEXT}${' '.repeat(10)}`,
      signals: [
        { label: 'EEG', dimension: 'uV', physMin: -100, physMax: 100, digMin: -1000,
          digMax: 1000, samplesPerRecord: 4, gen: (r, s) => r * 4 + s },
        { label: 'EDF Annotations', dimension: '', physMin: -1, physMax: 1, digMin: -32768,
          digMax: 32767, samplesPerRecord: 30, annotations: true },
      ],
    });

    const dir = await outDir();
    const result = await convert(input, { outputDir: dir });
    const rows = (await readCsv(dir, 'annotations.csv')).slice(1);
    assert.deepEqual(rows, ['0.5,,Lights off,0', '1.5,,Lights off,1'], 'one row per event');

    // The count the run reports and the file writes agree with the rows, and nothing was
    // called unreadable: fill is neither an event nor a lost one.
    const metadata = JSON.parse(await readFile(path.join(dir, 'metadata.json'), 'utf8'));
    assert.equal(metadata.conversion.annotations_written, 2);
    assert.ok(
      !result.diagnostics.some((d) => /unreadable|could not be exported/u.test(d.message)),
      `padding is not a loss: ${JSON.stringify(result.diagnostics)}`,
    );
  });

  it('does not say no event was lost over a conversion that lost four', async () => {
    /*
      A TAL in first position states the record's start time and may carry events after it —
      the specification allows both in the one entry, and writers use it. An unreadable one
      was counted only as lost timekeeping, whatever it held, so a file whose first TAL read
      `+1,5` (a decimal comma) instead of `+1.5` lost four of its six events and said:

        warning: 2 data records carry a timekeeping annotation that could not be read...
                 No event was lost — a timekeeping annotation states a record's start time...

      The two files here differ in that one character and nothing else, which is what makes
      the four missing rows attributable.
    */
    const scratch = await mkdtemp(path.join(tmpdir(), 'edf2csv-tk-'));
    temporaries.push(scratch);
    const { writeEdf } = await import('./fixtures/edf-writer.mjs');
    const TEXT = String.fromCharCode(20);
    const END = String.fromCharCode(0);
    const build = (name, tals) => {
      const file = path.join(scratch, `${name}.edf`);
      writeEdf({
        path: file, reserved: 'EDF+C', numRecords: 2, recordDuration: 1, talsForRecord: tals,
        signals: [
          { label: 'EEG', dimension: 'uV', physMin: -100, physMax: 100, digMin: -1000,
            digMax: 1000, samplesPerRecord: 4, gen: (r, s) => r * 4 + s },
          { label: 'EDF Annotations', dimension: '', physMin: -1, physMax: 1, digMin: -32768,
            digMax: 32767, samplesPerRecord: 30, annotations: true },
        ],
      });
      return file;
    };
    const events = (onset) => (r) =>
      `${onset}${TEXT}Seizure onset${TEXT}Arousal${TEXT}${END}+${r}.7${TEXT}Good${TEXT}${END}`;

    const readable = await outDir();
    await convert(build('readable', events('+1.5')), { outputDir: readable, quiet: true });
    const kept = (await readCsv(readable, 'annotations.csv')).length - 1;
    assert.equal(kept, 6, 'the readable twin exports every event');

    const dir = await outDir();
    const result = await convert(build('unreadable', events('+1,5')), { outputDir: dir });
    const exported = (await readCsv(dir, 'annotations.csv')).length - 1;
    assert.equal(exported, 2, 'four events go with the two entries that could not be read');

    // The loss is reported as one, in the message that exists for it.
    const lost = result.diagnostics.find((d) => /could not be exported/u.test(d.message));
    assert.ok(lost, `the lost events must be reported: ${JSON.stringify(result.diagnostics)}`);
    assert.match(lost.message, /2 annotation entries were unreadable/u);

    // And the sentence beside it no longer denies what just happened.
    const notice = result.diagnostics.find((d) => /timekeeping annotation/u.test(d.message));
    assert.ok(notice, 'the lost timing is still reported too');
    assert.ok(!/No event was lost/u.test(notice.hint ?? ''), notice.hint);
    assert.match(notice.hint, /2 of them also carried event text, which went with them/u);

    // The ordinary case is untouched: a first-position TAL with no text loses no event, and
    // that is nearly all of them.
    const bare = await outDir();
    const plain = await convert(
      build('bare', () => `+1,5${TEXT}${END}+0.7${TEXT}Good${TEXT}${END}`),
      { outputDir: bare },
    );
    // One per record, from the second TAL, which is the one the failure does not touch.
    assert.equal((await readCsv(bare, 'annotations.csv')).length - 1, 2, 'the events survive');
    const bareNotice = plain.diagnostics.find((d) => /timekeeping annotation/u.test(d.message));
    assert.match(bareNotice.hint, /No event was lost/u);
    assert.ok(
      !plain.diagnostics.some((d) => /could not be exported/u.test(d.message)),
      `nothing failed to export: ${JSON.stringify(plain.diagnostics)}`,
    );
  });

  it('says so when a recording claims an origin its own arithmetic cannot hold', async () => {
    // A double spaces its values further apart the larger they get: at 1e16 the gap is two
    // seconds, so `t + 1` is `t`. Honouring the first timekeeping TAL without checking that
    // gave two silent failures.
    //
    // At 1e16 the collapse is partial. "Does this record overlap the window" asks whether
    // `start + recordDuration > windowStart`, and that is false for every record that
    // rounded onto its neighbour: eight of twelve rows vanished, exit 0, no warning, and
    // the file looked exactly like one that had never held them.
    const partial = await outDir();
    const first = await convert(fixture('far-origin.edf'), { outputDir: partial });
    const rows = await readCsv(partial, 'signals.csv');
    assert.equal(rows.length - 1, 12, 'every row is written');

    // At 1e17 every record lands on one instant, so the recording measures zero seconds
    // long, and the window resolver blamed a flag nobody had passed:
    //   error: --start 100000000000000000s is at or past the end of this 1e17s recording.
    const collapsed = await outDir();
    const second = await convert(fixture('far-origin-collapsed.edf'), { outputDir: collapsed });
    assert.equal((await readCsv(collapsed, 'signals.csv')).length - 1, 12);

    /*
      And an origin that is not a number at all. `plain` expands exponent notation and hands
      anything else back, so a record duration near the top of a double — three of them, past
      what one holds — put the word itself in the sentence: "place it Infinitys from its own
      start date". That is the form `formatDuration` was written to keep off the screen.
    */
    const { writeEdf } = await import(path.join(FIXTURES, '..', 'edf-writer.mjs'));
    const work = await mkdtemp(path.join(tmpdir(), 'edf2csv-far-overflow-'));
    temporaries.push(work);
    const overflowing = path.join(work, 'overflowing.edf');
    const sep = String.fromCharCode(0x14);
    const starts = ['+0', '+1e308', '+2e308'];
    writeEdf({
      path: overflowing, reserved: 'EDF+D', numRecords: 3, recordDuration: 1e308,
      talsForRecord: (r) => `${starts[r]}${sep}${sep}${String.fromCharCode(0)}`,
      signals: [
        { label: 'EEG', dimension: 'uV', physMin: -250, physMax: 250, digMin: -2048,
          digMax: 2047, samplesPerRecord: 4, gen: (r, sample) => r * 4 + sample },
        { label: 'EDF Annotations', dimension: '', physMin: -1, physMax: 1, digMin: -32768,
          digMax: 32767, samplesPerRecord: 30, annotations: true },
      ],
    });
    const third = await convert(overflowing, { outputDir: await outDir() });

    for (const result of [first, second, third]) {
      const warning = result.diagnostics.find((d) => /too far out/u.test(d.message));
      assert.ok(warning, `the lost origin must be reported: ${JSON.stringify(result.diagnostics)}`);
      assert.equal(warning.severity, 'warning');
      assert.match(warning.hint, /written from zero instead/u);
      assert.doesNotMatch(warning.message, /Infinity|NaN/u, warning.message);
      /*
        And the advice says whose onsets recover the clock. "Add the onsets in annotations.csv
        to recover absolute times" was the whole of it, and an onset belongs to an event — while
        every recording that reaches this warning has an annotation channel carrying nothing but
        the timekeeping entries that place its records, which is how the origin was read and
        which are never exported. So the file it named holds one header line, and nothing else
        in the output records the origin either: time_s counts from zero and
        first_sample_seconds is 0.
      */
      assert.match(warning.hint, /for a recording that carries events/u, warning.hint);
      assert.match(warning.hint, /timekeeping entries that place the records/u, warning.hint);
      assert.equal(result.annotationCount, 0, 'and these recordings carry no events');
    }

    // Timed from zero, so the column is usable and increases.
    const times = rows.slice(1).map((row) => Number(row.split(',')[0]));
    assert.deepEqual(times.slice(0, 3), [0, 0.25, 0.5]);
    for (let i = 1; i < times.length; i++) assert.ok(times[i] > times[i - 1], 'time increases');
  });

  it('leaves no listener behind on a stream it does not own', async () => {
    /*
      The writer attaches an 'error' listener so a stream failure surfaces as a message
      rather than an async throw, and never took it off. One of these streams outlives the
      writer: process.stdout. A caller converting twelve recordings with toStdout left twelve
      listeners on it and got Node's MaxListenersExceededWarning on the eleventh — a leak
      warning that was, for once, describing a real leak.
    */
    /*
      Both ways of writing to stdout, because the leak came back through the other one.

      This test passed for forty versions while `{ toStdout: true, gzip: true }` leaked a
      listener per call on the same stream, warning on the eleventh exactly as the sentence
      above describes. The fix it guards is `BufferedLineWriter`'s `#release()`, and under
      gzip the writer's stream is the compressor — `process.stdout` is only ever the
      compressor's destination, so the release could not reach the listener that mattered.
      One flag away from what was covered, on the identical failure.
    */
    /*
      Converted in a child, because `toStdout` writes to this process's stdout — which, in a
      test, is the runner's own report. Thirty conversions of a fixture put thirty CSVs into
      it and, under `--gzip`, thirty deflate streams: 675 control bytes and 45 ESCs reaching
      the terminal of anyone running `npm test`, from a tool that refuses to write compressed
      bytes to a terminal itself and keeps a pty sweep to prove nothing else does either.

      The counts have to be taken where the converting happens, so the child takes them and
      writes them out; its own stdout is discarded.
    */
    const probe = [
      `import { convert } from ${JSON.stringify(pathToFileURL(path.join(FIXTURES, '..', '..', '..', 'dist/index.js')).href)};`,
      "import { writeFile } from 'node:fs/promises';",
      "const gzip = process.argv[3] === 'true';",
      "const warnings = [];",
      "process.on('warning', (w) => warnings.push(w.name));",
      "const before = process.stdout.listenerCount('error');",
      'for (let i = 0; i < 15; i++) {',
      '  await convert(process.argv[2], { toStdout: true, quiet: true, gzip });',
      '}',
      'await new Promise((resolve) => setTimeout(resolve, 50));',
      "await writeFile(process.argv[4], JSON.stringify({ before, after: process.stdout.listenerCount('error'), warnings }));",
    ].join('\n');
    const dir = await outDir();
    await mkdir(dir, { recursive: true });
    const script = path.join(dir, 'leak.mjs');
    await writeFile(script, probe);

    for (const gzip of [false, true]) {
      const report = path.join(dir, `leak-${gzip}.json`);
      execFileSync(
        process.execPath,
        [script, fixture('tiny.edf'), String(gzip), report],
        { stdio: ['ignore', 'ignore', 'inherit'] },
      );
      const { before, after, warnings } = JSON.parse(await readFile(report, 'utf8'));
      assert.equal(after, before, `listeners were left behind with gzip: ${gzip}`);
      assert.ok(
        !warnings.includes('MaxListenersExceededWarning'),
        `Node warned with gzip: ${gzip}: ${warnings.join(', ')}`,
      );
    }
  });

  it('charges an unreadable event to events, even in a second annotation channel', async () => {
    /*
      Only the first annotation channel carries a record's timekeeping TAL. The decoder
      flagged the first TAL of every annotation channel as timekeeping, so three dropped
      events were counted as lost timekeeping entries — and reported with "3 data records
      carry a timekeeping annotation that could not be read ... No event was lost". Three
      events had been lost, and that file's timekeeping is perfectly readable. Both sentences
      false, about the same three records.
    */
    const dir = await outDir();
    const result = await convert(fixture('two-annotation-channels.edf'), { outputDir: dir });

    /*
      Read from every diagnostic, not from the first one with this code.

      `find` returned the entry warning, which is correct and stays correct however the
      timekeeping is counted — so both sentences this test exists to exclude were checked
      against a message that could never contain them. Restore the bug the comment above
      describes and a second ANNOTATION_DECODE_FAILED appears alongside it, saying the two
      false things; the test passed anyway.
    */
    const raised = result.diagnostics.filter((d) => d.code === 'ANNOTATION_DECODE_FAILED');
    assert.equal(raised.length, 1, raised.map((d) => d.message).join(' | '));
    const notice = raised[0];
    assert.match(notice.message, /3 annotation entries were unreadable and could not be exported/u);
    const said = result.diagnostics.map((d) => `${d.message} ${d.hint ?? ''}`).join('\n');
    assert.doesNotMatch(said, /No event was lost/u, said);
    assert.doesNotMatch(said, /timekeeping annotation that could not be read/u,
      'the timekeeping in this file is readable');

    // The readable events from both channels are still exported, in onset order.
    const events = (await readCsv(dir, 'annotations.csv')).slice(1).map((row) => row.split(',')[2]);
    assert.deepEqual(events, ['A0', 'B0', 'A1', 'B1', 'A2', 'B2']);
    // Six of them, and the hint's assurance holds whether or not any survived.
    assert.match(notice.hint, /Every entry that could be read is exported/u, notice.hint);
  });

  it('does not promise a rest that was exported when there is none', async () => {
    /*
      The hint under the unreadable-entry count said "The rest were exported normally"
      whether or not there was a rest. A writer that cannot state an onset tends not to
      manage it anywhere, so a file whose every event entry is unreadable is the ordinary
      way to get here — and it was answered with the count of what was lost and a sentence
      saying the remainder came through, over an annotations.csv holding its header and no
      rows:

          warning: 2 annotation entries were unreadable and could not be exported.
                   The rest were exported normally. ...

          Wrote scoring_csv
            annotations.csv  0  rows

      Same shape as the "No event was lost" sentence beside it, which was corrected for the
      same reason: a hint true of most files is not true of the one it is printed over.

      Said without counting. What was wrong is the assertion that a remainder exists; what
      the sentence is for is the assurance that nothing readable was dropped, and that holds
      however many were readable — where counting would have split `--info` from a
      conversion, since the scan behind `--info` never counts the events at all.
    */
    const scratch = await mkdtemp(path.join(tmpdir(), 'edf2csv-norest-'));
    temporaries.push(scratch);
    const { writeEdf } = await import('./fixtures/edf-writer.mjs');
    const T = String.fromCharCode(0x14);
    const Z = String.fromCharCode(0x00);
    const channel = { label: 'EDF Annotations', dimension: '', physMin: -1, physMax: 1,
      digMin: -32768, digMax: 32767, samplesPerRecord: 60, annotations: true };
    const signal = { label: 'ch', dimension: 'uV', physMin: -100, physMax: 100, digMin: -2048,
      digMax: 2047, samplesPerRecord: 4, gen: () => 0 };

    // Every event entry unreadable; the timekeeping in first position is fine.
    const none = path.join(scratch, 'no-events.edf');
    writeEdf({ path: none, reserved: 'EDF+C', numRecords: 2, recordDuration: 1,
      talsForRecord: (r) => `+${r}${T}${T}${Z}??${T}lost${r}${T}${Z}`,
      signals: [signal, channel] });
    const lost = await convert(none, { outputDir: await outDir(), quiet: true });
    const emptied = lost.diagnostics.find((d) => /unreadable and could not be exported/u.test(d.message));
    assert.ok(emptied, JSON.stringify(lost.diagnostics));
    assert.equal(lost.annotationCount, 0, 'this file exists because nothing survives');
    assert.doesNotMatch(emptied.hint, /The rest were exported/u, emptied.hint);
    assert.match(emptied.hint, /Every entry that could be read is exported/u, emptied.hint);

    // And a file where something does survive says the same thing, which is true of it too.
    const some = path.join(scratch, 'some-events.edf');
    writeEdf({ path: some, reserved: 'EDF+C', numRecords: 2, recordDuration: 1,
      talsForRecord: (r) => `+${r}${T}${T}${Z}??${T}lost${r}${T}${Z}+${r}.5${T}kept${r}${T}${Z}`,
      signals: [signal, channel] });
    const partial = await convert(some, { outputDir: await outDir(), quiet: true });
    const rest = partial.diagnostics.find((d) => /unreadable and could not be exported/u.test(d.message));
    assert.ok(rest, JSON.stringify(partial.diagnostics));
    assert.equal(partial.annotationCount, 2);
    assert.match(rest.hint, /Every entry that could be read is exported/u, rest.hint);
  });

  it('says when a duration_s is empty because it could not be read', async () => {
    /*
      An empty duration_s is documented as meaning the file stated no duration. A duration
      the file did state and the decoder could not read produced the same empty cell and no
      warning, so the two rows below were byte-identical in annotations.csv and the run said
      nothing about the field it had dropped.
    */
    const scratch = await mkdtemp(path.join(tmpdir(), 'edf2csv-duration-'));
    temporaries.push(scratch);
    const { writeEdf } = await import('./fixtures/edf-writer.mjs');
    const T = String.fromCharCode(0x14);
    const D = String.fromCharCode(0x15);
    const Z = String.fromCharCode(0x00);
    const recording = path.join(scratch, 'bad-duration.edf');
    writeEdf({
      path: recording,
      reserved: 'EDF+C',
      numRecords: 1,
      recordDuration: 1,
      talsForRecord: () =>
        `+0${T}${T}${Z}+0.25${D}abc${T}stated${T}${Z}+0.5${T}absent${T}${Z}`,
      signals: [
        { label: 'ch', dimension: 'uV', physMin: -100, physMax: 100, digMin: -2048, digMax: 2047,
          samplesPerRecord: 4, gen: () => 0 },
        { label: 'EDF Annotations', dimension: '', physMin: -1, physMax: 1, digMin: -32768,
          digMax: 32767, samplesPerRecord: 60, annotations: true },
      ],
    });

    const dir = await outDir();
    const result = await convert(recording, { outputDir: dir });
    const notice = result.diagnostics.find(
      (d) => d.code === 'ANNOTATION_DECODE_FAILED' && /duration/u.test(d.message),
    );
    assert.ok(notice, JSON.stringify(result.diagnostics));
    assert.match(notice.message, /1 annotation states a duration that is not a number/u);

    // Both events survive; only the field was lost, which is what the warning says.
    const rows = (await readCsv(dir, 'annotations.csv')).slice(1);
    assert.deepEqual(
      rows.map((row) => row.split(',').slice(0, 3)),
      [['0.25', '', 'stated'], ['0.5', '', 'absent']],
    );

    // And a file whose durations are all readable or all absent stays quiet, or the warning
    // would fire on every ordinary recording that has events.
    const ordinary = await convert(fixture('annotations.edf'), { outputDir: await outDir() });
    assert.ok(
      !ordinary.diagnostics.some((d) => /duration that is not a number/u.test(d.message)),
      JSON.stringify(ordinary.diagnostics),
    );
  });

  it('counts the durations in the rows it writes, not in the whole file', async () => {
    /*
      Both duration warnings came from the file-wide counts the decoder accumulates, while
      annotations.csv is filtered to the requested window. Converting one second of a
      recording therefore warned that "1 annotation states a duration that is not a number,
      so its duration_s cell is empty" about an event two seconds outside the window — naming
      a cell not in the output — and `--strict` failed the run for it. The one row written had
      a populated, positive duration.

      The unreadable case is carried on the event now, because `duration: null` cannot say
      whether the file gave one; a negative duration needs no flag, since the value is there.
    */
    const scratch = await mkdtemp(path.join(tmpdir(), 'edf2csv-windur-'));
    temporaries.push(scratch);
    const { writeEdf } = await import('./fixtures/edf-writer.mjs');
    const T = String.fromCharCode(0x14);
    const D = String.fromCharCode(0x15);
    const Z = String.fromCharCode(0x00);
    const recording = path.join(scratch, 'durations.edf');
    writeEdf({
      path: recording, reserved: 'EDF+C', numRecords: 3, recordDuration: 1,
      talsForRecord: (r) => {
        const head = `+${r}${T}${T}${Z}`;
        if (r === 0) return `${head}+0.5${D}-3${T}negative${T}${Z}`;
        if (r === 1) return `${head}+1.5${D}abc${T}unreadable${T}${Z}`;
        return `${head}+2.5${D}0.25${T}clean${T}${Z}`;
      },
      signals: [
        { label: 'ch', dimension: 'uV', physMin: -100, physMax: 100, digMin: -2048, digMax: 2047,
          samplesPerRecord: 4, gen: () => 0 },
        { label: 'EDF Annotations', dimension: '', physMin: -1, physMax: 1, digMin: -32768,
          digMax: 32767, samplesPerRecord: 60, annotations: true },
      ],
    });

    // A window holding only the clean event: nothing to warn about, and the row proves it.
    const dir = await outDir();
    const windowed = await convert(recording, { outputDir: dir, start: 2, end: 3 });
    const rows = (await readCsv(dir, 'annotations.csv')).slice(1);
    assert.deepEqual(rows.map((r) => r.split(',').slice(0, 3)), [['2.5', '0.25', 'clean']]);
    assert.deepEqual(
      windowed.diagnostics.filter((d) => /duration/u.test(d.message)).map((d) => d.message),
      [],
      'warned about rows that are not in the file it wrote',
    );

    // The whole recording still reports both, because both rows are then in the output.
    const whole = await convert(recording, { outputDir: await outDir() });
    const said = whole.diagnostics.filter((d) => /duration/u.test(d.message)).map((d) => d.message);
    assert.equal(said.length, 2, JSON.stringify(said));
    assert.ok(said.some((m) => /below zero/u.test(m)), said.join(' | '));
    assert.ok(said.some((m) => /not a number/u.test(m)), said.join(' | '));
  });

  it('says when a duration is a number but not a length of time', async () => {
    /*
      A duration below zero parses perfectly and is written to annotations.csv as the file
      gave it, so nothing about the row looks wrong — while the recipe this documentation
      gives for the samples an event covers, `onset_s + duration_s`, ends the window before
      the event starts and selects nothing.
    */
    const scratch = await mkdtemp(path.join(tmpdir(), 'edf2csv-negdur-'));
    temporaries.push(scratch);
    const { writeEdf } = await import('./fixtures/edf-writer.mjs');
    const T = String.fromCharCode(0x14);
    const D = String.fromCharCode(0x15);
    const Z = String.fromCharCode(0x00);
    const recording = path.join(scratch, 'negative-duration.edf');
    writeEdf({
      path: recording,
      reserved: 'EDF+C',
      numRecords: 1,
      recordDuration: 1,
      talsForRecord: () => `+0${T}${T}${Z}+0.1${D}-3${T}backwards${T}${Z}`,
      signals: [
        { label: 'ch', dimension: 'uV', physMin: -100, physMax: 100, digMin: -2048, digMax: 2047,
          samplesPerRecord: 4, gen: () => 0 },
        { label: 'EDF Annotations', dimension: '', physMin: -1, physMax: 1, digMin: -32768,
          digMax: 32767, samplesPerRecord: 60, annotations: true },
      ],
    });

    const dir = await outDir();
    const result = await convert(recording, { outputDir: dir });
    const notice = result.diagnostics.find((d) => /duration below zero/u.test(d.message));
    assert.ok(notice, JSON.stringify(result.diagnostics));
    assert.equal(notice.code, 'ANNOTATION_DECODE_FAILED');

    // Written as the file gave it: a zero invented here would be a number no writer wrote.
    const rows = (await readCsv(dir, 'annotations.csv')).slice(1);
    assert.deepEqual(rows.map((row) => row.split(',').slice(0, 3)), [['0.1', '-3', 'backwards']]);
  });

  it('writes an onset as a decimal whatever its magnitude', async () => {
    /*
      An EDF+ onset is decimal text, and `String()` is not: it switches to exponent notation
      below 1e-6 and above 1e21, so a TAL written `+0.0000001` came back as `1e-7` in a
      column documented as joining directly with `time_s`. pandas reads it as a number all
      the same, but `sort -n` reads it as 1 and sorts it after an onset of 0.5.
    */
    const scratch = await mkdtemp(path.join(tmpdir(), 'edf2csv-onset-'));
    temporaries.push(scratch);
    const { writeEdf } = await import('./fixtures/edf-writer.mjs');
    const T = String.fromCharCode(0x14);
    const D = String.fromCharCode(0x15);
    const Z = String.fromCharCode(0x00);
    const recording = path.join(scratch, 'extreme-onsets.edf');
    writeEdf({
      path: recording,
      reserved: 'EDF+C',
      numRecords: 1,
      recordDuration: 1,
      talsForRecord: () =>
        `+0${T}${T}${Z}` +
        `+0.0000001${T}tiny${T}${Z}` +
        `+0.0000005${D}0.0000002${T}both${T}${Z}` +
        `+1000000000000000000000${T}far${T}${Z}`,
      signals: [
        { label: 'ch', dimension: 'uV', physMin: -100, physMax: 100, digMin: -2048, digMax: 2047,
          samplesPerRecord: 4, gen: () => 0 },
        { label: 'EDF Annotations', dimension: '', physMin: -1, physMax: 1, digMin: -32768,
          digMax: 32767, samplesPerRecord: 120, annotations: true },
      ],
    });

    const dir = await outDir();
    await convert(recording, { outputDir: dir });
    const rows = (await readCsv(dir, 'annotations.csv')).slice(1);
    const cells = rows.flatMap((row) => row.split(',').slice(0, 2)).filter((cell) => cell !== '');
    assert.ok(cells.length >= 4, rows.join(' | '));
    for (const cell of cells) {
      assert.doesNotMatch(cell, /e/iu, `${cell} is not a plain decimal`);
      // Still the number the file stated, not a rounded stand-in for it.
      assert.ok(Number.isFinite(Number(cell)), cell);
    }
    assert.deepEqual(
      rows.map((row) => row.split(',')[0]),
      ['0.0000001', '0.0000005', '1000000000000000000000'],
    );
    // pandas reads exponent text as float64, so the reason given for this cannot be pandas.
    for (const file of ['../src/format/number.ts', './convert.test.js']) {
      const reason = (await readFile(new URL(file, import.meta.url), 'utf8')).replace(/\s+/gu, ' ');
      assert.doesNotMatch(reason, /pandas reads? the (?:whole )?column as objec[t]/u, `${file} says pandas reads 1e-7 as text`);
    }
  });

  it('reads timekeeping from an annotation channel that has room for it', async () => {
    /*
      EDF+ puts the timekeeping TAL first in the first annotation channel, and that was read
      as `annotationSignals[0]` — the first one declared, whether or not it can hold a byte.
      A channel with zero samples per record leaves a zero-byte slot, so the timekeeping in
      the channel after it went unread: "3 of 3 data records carry no readable timekeeping
      annotation" about three that are perfectly readable, and the file timed from zero.
    */
    const dir = await outDir();
    const result = await convert(fixture('zero-first-annotation.edf'), { outputDir: dir });
    assert.ok(
      !result.diagnostics.some((d) => /no readable timekeeping/u.test(d.message)),
      `they are readable: ${JSON.stringify(result.diagnostics)}`,
    );

    // Records start at 0, 2 and 4, so the times are the file's rather than continuity's.
    const times = (await readCsv(dir, 'signals.csv')).slice(1).map((row) => Number(row.split(',')[0]));
    assert.deepEqual(times.slice(0, 3), [0, 0.25, 0.5]);
    assert.equal(times[4], 2, 'record 1 starts where its timekeeping TAL says, not at 1');

    // And the event in the second channel is still exported.
    const events = await readCsv(dir, 'annotations.csv');
    assert.equal(events.length - 1, 1);
    assert.match(events[1], /^2\.5,,Lights off,1$/u);
  });

  it('checks continuity from a first record at zero, like any other first record', async () => {
    /*
      The EDF+C branch derives an origin from the first record that states one, then compares
      every record against where continuity puts it. It returned early when that origin came
      out as exactly 0 — right about the times, since contiguous starts from zero are what
      timing from zero already produces, and wrong to skip the comparison on the way past.

      So records saying 0, 5, 10 on one-second records went unreported, while the same file
      shifted by a second, saying 1, 6, 11, was reported. The contradiction is in records 1
      and 2 either way.
    */
    // 0, 5, 10 contradicts in records 1 and 2; 0.5, 1.5, 10.5 is contiguous until record 2.
    const cases = [
      ['continuous-liar-from-zero.edf', 2],
      ['continuous-liar.edf', 1],
    ];
    for (const [name, contradicting] of cases) {
      const result = await convert(fixture(name), { outputDir: await outDir() });
      const notice = result.diagnostics.find((d) => /marked continuous \(EDF\+C\)/u.test(d.message));
      assert.ok(notice, `${name}: ${JSON.stringify(result.diagnostics)}`);
      assert.match(
        notice.message,
        new RegExp(`${contradicting} of its 3 data records`, 'u'),
        `${name}: ${notice.message}`,
      );
    }

    // A recording that really is contiguous stays quiet, whatever its records say they are.
    for (const name of ['tiny.edf', 'annotations.edf', 'contiguous-fractional.edf']) {
      const quiet = await convert(fixture(name), { outputDir: await outDir(), quiet: true });
      assert.ok(
        !quiet.diagnostics.some((d) => /marked continuous \(EDF\+C\)/u.test(d.message)),
        `${name} was called a liar`,
      );
    }
  });

  it('reports records that overlap, not only records that reverse', async () => {
    /*
      The check asked whether a record starts before the one before it. Starts of 0, 0.5 and
      1.0 on one-second records are strictly increasing, so it saw nothing — while record 0's
      samples run to 0.75 and record 1 begins at 0.5, so the column steps backwards anyway.
      What makes the time column non-monotonic is a record starting before the previous one
      *ends*, which is a different question and now the one that is asked.
    */
    const dir = await outDir();
    const result = await convert(fixture('records-overlapping.edf'), { outputDir: dir });
    const overlap = result.diagnostics.find((d) => /overlap in time/u.test(d.message));
    assert.ok(overlap, `expected the warning: ${JSON.stringify(result.diagnostics)}`);
    assert.match(overlap.message, /2 data records start before the record before them ends/u);
    assert.match(overlap.hint, /two records describe the same stretch of time/u);

    // The times really do step backwards, which is why it is said.
    const times = (await readCsv(dir, 'signals.csv')).slice(1).map((row) => Number(row.split(',')[0]));
    assert.ok(
      times.some((time, index) => index > 0 && time < times[index - 1]),
      'this fixture exists because the column steps backwards; if it does not it tests nothing',
    );

    /*
      And an overlap shorter than a sample interval, where it does not. The hint said "the
      time column will not increase monotonically" of both counts, and only the reversed one
      earns it: what decides is whether a record begins after the previous record's last
      sample, and the last sample is one interval short of the record's end.

      Three tenths of a second of overlap on a one-second record sampled twice a second writes
      0.000, 0.500, 0.700, 1.200 — every step forwards, under a warning saying otherwise.
      Both records do describe 0.700 to 1.000, which is true either way.
    */
    const { writeEdf, buildTal } = await import('./fixtures/edf-writer.mjs');
    const overlapDir = await mkdtemp(path.join(tmpdir(), 'edf2csv-overlap-'));
    temporaries.push(overlapDir);
    const gentle = path.join(overlapDir, 'gentle.edf');
    const starts = [0, 0.7];
    writeEdf({
      path: gentle, numRecords: 2, recordDuration: 1, reserved: 'EDF+D',
      talsForRecord: (r) => buildTal(starts[r]),
      signals: [
        { label: 'A', dimension: 'uV', physMin: -100, physMax: 100, digMin: -32768,
          digMax: 32767, samplesPerRecord: 2, gen: (r, i) => r * 100 + i },
        { label: 'EDF Annotations', annotations: true, samplesPerRecord: 30, dimension: '',
          physMin: -1, physMax: 1, digMin: -32768, digMax: 32767 },
      ],
    });
    const out = await outDir();
    const gentleResult = await convert(gentle, { outputDir: out, quiet: true });
    const warned = gentleResult.diagnostics.find((d) => /overlap in time/u.test(d.message));
    assert.ok(warned, 'the overlap is still reported');
    const gentleTimes = (await readCsv(out, 'signals.csv')).slice(1)
      .map((row) => Number(row.split(',')[0]));
    assert.deepEqual(gentleTimes, [0, 0.5, 0.7, 1.2]);
    assert.ok(
      gentleTimes.every((time, index) => index === 0 || time > gentleTimes[index - 1]),
      `the column increases here: ${gentleTimes.join(' ')}`,
    );
    assert.doesNotMatch(warned.hint, /will not increase/u, warned.hint);

    // A contiguous recording is not an overlapping one, however its record duration divides.
    for (const name of ['tiny.edf', 'contiguous-fractional.edf', 'discontinuous.edf']) {
      const quiet = await convert(fixture(name), { outputDir: await outDir(), quiet: true });
      assert.ok(
        !quiet.diagnostics.some((d) => /overlap in time/u.test(d.message)),
        `${name} was called overlapping`,
      );
    }
  });

  it('asks the same of an origin the same distance out on the other side of zero', async () => {
    /*
      The guard above took the signed maximum of the record starts and seeded it with 0, so
      an all-negative recording never got past the seed: the check ran on an origin of zero,
      which any interval can carry, and passed. The collapse happened regardless — the
      spacing of doubles grows with magnitude, not with value, so -1e16 defeats a 1-second
      interval exactly as +1e16 does.

      Twelve rows became four, exit 0, nothing said, while the byte-for-byte positive mirror
      wrote all twelve and explained itself. The silent one was the one losing data.
    */
    const dir = await outDir();
    const result = await convert(fixture('far-origin-negative.edf'), { outputDir: dir });
    const rows = await readCsv(dir, 'signals.csv');
    assert.equal(rows.length - 1, 12, 'every row is written');

    const warning = result.diagnostics.find((d) => /too far out/u.test(d.message));
    assert.ok(warning, `the lost origin must be reported: ${JSON.stringify(result.diagnostics)}`);
    assert.match(warning.message, /-100000000000000\d+s from its own start date/u);
    assert.match(warning.hint, /written from zero instead/u);

    const times = rows.slice(1).map((row) => Number(row.split(',')[0]));
    assert.deepEqual(times.slice(0, 3), [0, 0.25, 0.5]);
    for (let i = 1; i < times.length; i++) assert.ok(times[i] > times[i - 1], 'time increases');
  });

  it('keeps an origin large enough to be represented', async () => {
    // The guard is on what the arithmetic can express, not on the number being big. At 1e15
    // the gap between doubles is an eighth of a second, so a 4 Hz recording's quarter-second
    // steps survive and the true origin is kept.
    const { deriveRecordStarts } = await import('../dist/convert/timing.js');
    const file = {
      header: { continuity: 'EDF+C', recordDuration: 1, signals: [{ isAnnotations: false, samplesPerRecord: 4 }] },
      recordCount: 3,
      annotationSignals: [{}],
    };
    const kept = deriveRecordStarts(file, { recordStarts: [1e15], malformed: 0 });
    assert.deepEqual([...kept.starts], [1e15, 1e15 + 1, 1e15 + 2]);
    assert.deepEqual(kept.diagnostics, []);

    const dropped = deriveRecordStarts(file, { recordStarts: [1e16], malformed: 0 });
    assert.equal(dropped.starts, null);
    assert.match(dropped.diagnostics[0].message, /too far out/u);
  });

  it('measures --duration from where the recording starts, not from zero', async () => {
    // The signal window and the annotation window read the same absent --start two ways:
    // resolveRange took the earliest record, the annotation filter took 0. On a recording
    // whose first record sits at 30 s the two do not overlap at all, so every event inside
    // the converted span was dropped and annotations.csv came back with only its header.
    const dir = await outDir();
    await convert(fixture('late-start.edf'), { outputDir: dir, duration: 5 });

    const signals = await readCsv(dir, 'signals.csv');
    assert.match(signals[1], /^30\.000,/u, 'the samples start where the recording does');

    const rows = await readCsv(dir, 'annotations.csv');
    assert.equal(rows.length, 2, `expected the event inside the window, got ${rows}`);
    assert.match(rows[1], /^30\.5,,inside the window/u);
  });

  it('keeps annotations on and past the end of the data when no window was asked for', async () => {
    // Filtering to [0, duration) on a whole-file conversion dropped the events at 3.0 and
    // 3.5 of a three-second recording, and no flag could bring them back.
    const dir = await outDir();
    await convert(fixture('annotations-at-edges.edf'), { outputDir: dir });

    const rows = await readCsv(dir, 'annotations.csv');
    assert.deepEqual(
      rows.slice(1).map((r) => r.split(',')[0]),
      ['2.5', '3', '3.5'],
    );
  });

  it('keeps edge annotations when the request is unbounded, however it is spelled', async () => {
    // Filtering by the *resolved* window meant an unbounded request still lost events:
    // --end 999h clamps to the recording, and --start 0 takes its end from it, so both
    // filtered to [0, 3) and dropped the markers at 3.0 and 3.5 that a bare run keeps.
    // Asking for more of a recording returned less of it.
    for (const options of [{}, { end: 999 * 3600 }, { start: 0 }]) {
      const dir = await outDir();
      await convert(fixture('annotations-at-edges.edf'), { outputDir: dir, ...options });
      assert.deepEqual(
        (await readCsv(dir, 'annotations.csv')).slice(1).map((r) => r.split(',')[0]),
        ['2.5', '3', '3.5'],
        `unbounded request ${JSON.stringify(options)} should keep every event`,
      );
    }
  });

  it('still filters annotations when a window is requested', async () => {
    const dir = await outDir();
    await convert(fixture('annotations-at-edges.edf'), { outputDir: dir, start: 0, end: 3 });

    const rows = await readCsv(dir, 'annotations.csv');
    assert.deepEqual(rows.slice(1).map((r) => r.split(',')[0]), ['2.5'], 'half-open window');
  });

  it('does not let an ordinary annotation become a record start time', async () => {
    // Record 1's timekeeping TAL is undecodable. The next TAL is a genuine event at 1.5s;
    // treating it as the record start shifted every sample in that record by half a second.
    const dir = await outDir();
    await convert(fixture('annotations-bad-timekeeping.edf'), { outputDir: dir });

    const times = (await readCsv(dir, 'signals.csv')).slice(1).map((r) => r.split(',')[0]);
    assert.equal(times[4], '1.000', `record 1 must fall back to contiguous timing, got ${times[4]}`);

    // The event is still exported as an event rather than consumed as timing.
    const events = await readCsv(dir, 'annotations.csv');
    assert.deepEqual(events.slice(1).map((r) => r.split(',')[0]), ['1.5']);
  });

  it('does not call a single-rate file mixed because of an empty channel', async () => {
    const dir = await outDir();
    const result = await convert(fixture('single-rate-empty-channel.edf'), { outputDir: dir });

    const codes = result.diagnostics.map((d) => d.code);
    assert.ok(!codes.includes('MIXED_SAMPLING_RATES'), `unexpected mixed-rate warning: ${codes}`);
    assert.ok(codes.includes('NO_SAMPLES'), 'the empty channel is still reported');
    assert.deepEqual(
      result.files.map((f) => f.name).filter((n) => n.startsWith('signals')),
      ['signals.csv'],
      'one rate means one unsuffixed file',
    );
  });

  it('reports exactly what it wrote, for every fixture and mode', async () => {
    /*
      One invariant covering a whole class of bug: what the run says it produced must match
      what is on disk. Individual pieces of this have gone wrong before — two rate groups
      claiming one filename, annotations counted but not written — and each was found only
      because someone looked at that specific file. Checking the agreement directly means
      the next such disagreement fails here instead.
    */
    const fixtures = (await readdir(FIXTURES)).filter((n) => /\.(edf|bdf)$/u.test(n));
    assert.ok(fixtures.length > 10, 'fixtures should be generated before this runs');

    /*
      Counted, because the loop below steps past a fixture that refuses a mode and there was
      nothing to say how often that happened. The count above is of files on disk, not of runs
      compared — so a change that made `convert` throw for every fixture in every mode left
      this test, the one holding the broadest invariant here, passing over nothing at all.
    */
    let compared = 0;

    for (const name of fixtures) {
      for (const [mode, options] of [
        ['plain', {}],
        ['window', { start: 0, end: 1 }],
        ['annotationsOnly', { annotationsOnly: true }],
        // The long layout was never swept, which is how metadata.json came to describe it
        // with the wide layout's contract. See the rate_groups check below.
        ['long', { layout: 'long' }],
      ]) {
        const dir = await outDir();
        let result;
        try {
          result = await convert(path.join(FIXTURES, name), { outputDir: dir, ...options });
        } catch {
          continue; // a fixture that legitimately refuses this mode
        }
        compared += 1;
        const where = `${name} [${mode}]`;
        const metadata = JSON.parse(await readFile(path.join(dir, 'metadata.json'), 'utf8'));

        for (const written of result.files) {
          const rows = await readCsv(dir, written.name);
          assert.equal(rows.length - 1, written.rows, `${where}: ${written.name} row count`);
        }

        /*
          What `rate_groups` means depends on the layout, and until 0.5.69 metadata.json did
          not record which layout it was — so a pipeline reading the archive could not tell.

          Wide: one entry per file, and its `channels` are that file's columns after `time_s`.
          Long: every entry names the one shared table, whose columns are `channel,value`, and
          its `channels` are values in that table's `channel` column. Three entries all naming
          `signals.csv` is the grouping, not a list of three files.
        */
        assert.equal(metadata.conversion.layout, options.layout ?? 'wide', `${where}: layout`);
        const groups = metadata.conversion.rate_groups ?? [];
        for (const group of groups) {
          const header = (await readCsv(dir, group.file))[0].split(',').slice(1);
          if (metadata.conversion.layout === 'long') {
            assert.deepEqual(header, ['channel', 'value'], `${where}: ${group.file} columns`);
          } else {
            assert.deepEqual(header, group.channels, `${where}: ${group.file} columns vs rate_groups`);
          }
          assert.equal(group.decimals.length, group.channels.length, `${where}: decimals length`);
        }
        if (metadata.conversion.layout === 'long' && groups.length > 0) {
          assert.equal(
            new Set(groups.map((g) => g.file)).size,
            1,
            `${where}: the long layout writes one table, whatever the grouping says`,
          );
        }

        const annotations = result.files.find((f) => f.name === 'annotations.csv');
        if (annotations) {
          assert.equal(
            metadata.conversion.annotations_written,
            annotations.rows,
            `${where}: annotations_written vs annotations.csv`,
          );
        }
      }
    }

    // A fixture refusing a mode is ordinary; every fixture refusing every mode is not, and
    // that is the shape this test could not tell from a clean run. Fifty recordings over four
    // modes, less the ones that legitimately refuse one.
    assert.ok(compared > 150, `only ${compared} runs were compared against what they wrote`);
  });

  it('records whether the CSVs carry a byte order mark, which nothing else shows', async () => {
    /*
      `layout` is in metadata.json on the stated grounds that "the two have different columns
      and nothing else in the archive distinguishes them". `--gzip` distinguishes itself, in
      the `.csv.gz` names under `files`. `--bom` puts three bytes at the front of every CSV
      and leaves no other trace — and it is the option that decides whether reading the table
      back works, since Python's own `csv.reader` and `readFileSync(path, 'utf8')` both hand
      back `\ufefftime_s` as the first column name and a lookup of `time_s` misses.

      Asserted against the bytes rather than against the flag, so the field cannot drift from
      what was written.
    */
    for (const bom of [true, false]) {
      const dir = await outDir();
      const result = await convert(fixture('annotations.edf'), { outputDir: dir, bom });
      const metadata = JSON.parse(await readFile(path.join(dir, 'metadata.json'), 'utf8'));
      assert.equal(metadata.conversion.bom, bom, `bom: ${bom}`);
      for (const written of result.files) {
        const text = await readFile(path.join(dir, written.name), 'utf8');
        assert.equal(text.startsWith('\ufeff'), bom, `${written.name} with bom: ${bom}`);
      }
      // And metadata.json never carries one, since JSON.parse rejects it.
      const raw = await readFile(path.join(dir, 'metadata.json'), 'utf8');
      assert.ok(!raw.startsWith('\ufeff'), 'metadata.json must stay parseable');
    }
  });

  it('records provenance in metadata.json', async () => {
    const dir = await outDir();
    await convert(fixture('tiny.edf'), { outputDir: dir });
    const metadata = JSON.parse(await readFile(path.join(dir, 'metadata.json'), 'utf8'));
    assert.equal(metadata.tool.name, 'edf2csv');
    assert.equal(metadata.recording.data_records, 2);
    assert.equal(metadata.recording.start_datetime_local, '2009-06-05T12:34:56');
    assert.equal(metadata.conversion.whole_recording, true);
  });

  it('gives each sampling rate its own file with only its real samples', async () => {
    const dir = await outDir();
    const result = await convert(fixture('mixed-rates.edf'), { outputDir: dir });
    const rows = Object.fromEntries(result.files.map((f) => [f.name, f.rows]));

    // Three seconds of recording: 768 samples at 256 Hz, 384 at 128 Hz, and 3 at 1 Hz.
    // The slow channel keeps its three genuine readings instead of being stretched.
    assert.equal(rows['signals_256hz.csv'], 768);
    assert.equal(rows['signals_128hz.csv'], 384);
    assert.equal(rows['signals_1hz.csv'], 3);

    const slow = await readCsv(dir, 'signals_1hz.csv');
    assert.equal(slow[0], 'time_s,Temp rectal');
    assert.equal(slow.length, 4);
  });

  it('keeps the gap visible in a discontinuous recording', async () => {
    const dir = await outDir();
    const result = await convert(fixture('discontinuous.edf'), { outputDir: dir });
    const rows = await readCsv(dir, 'signals.csv');

    assert.equal(rows.length, 31, 'all three records are converted, none dropped');
    assert.equal(result.plan.estimate.rows, 30, 'timing gaps must not be counted as samples');
    const times = rows.slice(1).map((r) => Number(r.split(',')[0]));
    assert.equal(times[19], 1.9);
    assert.equal(times[20], 10, 'the nine-second gap survives as a jump in time_s');
  });

  it('honours a time window measured against a discontinuous file"s real span', async () => {
    // discontinuous.edf holds 3 records positioned at 0s, 1s and 10s. Its span is
    // 11 seconds even though it contains only 3 seconds of data, so a window that
    // reaches past 3s must still pick up the record sitting at 10s.
    const dir = await outDir();
    await convert(fixture('discontinuous.edf'), { outputDir: dir, start: 1, end: 200 });
    const rows = await readCsv(dir, 'signals.csv');
    const times = rows.slice(1).map((r) => Number(r.split(',')[0]));

    assert.equal(rows.length, 21, 'records at 1s and 10s, 10 samples each');
    assert.equal(times.at(-1), 10.9, 'the record at 10s must not be clipped away');
  });

  it('can start a window inside a gap, past where the data would end if contiguous', async () => {
    const dir = await outDir();
    // Naively the file is "3 seconds long", so --start 5 would look out of range.
    await convert(fixture('discontinuous.edf'), { outputDir: dir, start: 5 });
    const rows = await readCsv(dir, 'signals.csv');
    assert.equal(rows.length, 11, 'just the record at 10s');
    assert.equal(Number(rows[1].split(',')[0]), 10);
  });

  it('exports annotations with onset, duration and text', async () => {
    const dir = await outDir();
    await convert(fixture('annotations.edf'), { outputDir: dir });
    const rows = await readCsv(dir, 'annotations.csv');
    assert.equal(rows[0], 'onset_s,duration_s,description,record_index');
    assert.equal(rows[1], '0.5,1,Sleep stage W,0');
    assert.equal(rows[2], '1.25,,Lights off,1', 'a missing duration stays empty, not zero');
  });

  it('finds annotations inside the window even when stored in a record outside it', async () => {
    // All three annotations live in record 0, but their onsets are 0.5s, 5.5s and 8.5s.
    // Reading only the window's own records would miss the one that belongs in it.
    const dir = await outDir();
    const result = await convert(fixture('annotations-front-loaded.edf'), {
      outputDir: dir,
      start: 5,
      duration: 2,
    });

    const rows = await readCsv(dir, 'annotations.csv');
    assert.equal(rows.length, 2, 'header plus the one annotation inside 5s-7s');
    assert.match(rows[1], /middle/);
    assert.equal(result.annotationCount, 1, 'the count must match what was written');
  });

  it('reports the number of annotations it actually wrote', async () => {
    const dir = await outDir();
    const result = await convert(fixture('annotations-front-loaded.edf'), { outputDir: dir });
    const metadata = JSON.parse(await readFile(path.join(dir, 'metadata.json'), 'utf8'));
    assert.equal(metadata.conversion.annotations_written, 3);
    assert.equal(result.annotationCount, 3);
  });

  it('converts only the requested channels', async () => {
    const dir = await outDir();
    await convert(fixture('mixed-rates.edf'), { outputDir: dir, channels: ['ECG'] });
    const rows = await readCsv(dir, 'signals.csv');
    assert.equal(rows[0], 'time_s,ECG');

    const channels = await readCsv(dir, 'channels.csv');
    const converted = channels.slice(1).map((r) => r.split(',').at(-1));
    assert.deepEqual(converted, ['no', 'yes', 'no'], 'unselected channels are still described');
  });

  it('converts only the requested time window', async () => {
    const dir = await outDir();
    await convert(fixture('tiny.edf'), { outputDir: dir, start: 0.5, duration: 0.5 });
    const rows = await readCsv(dir, 'signals.csv');
    assert.equal(rows.length, 6, 'five samples between 0.5s and 1.0s');
    assert.equal(rows[1].split(',')[0], '0.500');
    assert.equal(rows.at(-1).split(',')[0], '0.900');
  });

  it('writes annotations alone when asked', async () => {
    const dir = await outDir();
    const result = await convert(fixture('annotations.edf'), { outputDir: dir, annotationsOnly: true });
    const names = result.files.map((f) => f.name);
    assert.ok(!names.includes('signals.csv'));
    assert.equal(result.annotationCount, 3);
  });

  it('refuses to overwrite an existing directory unless told to', async () => {
    const dir = await outDir();
    await convert(fixture('tiny.edf'), { outputDir: dir });
    await assert.rejects(
      () => convert(fixture('tiny.edf'), { outputDir: dir }),
      (error) => {
        assert.ok(error instanceof ConversionError);
        assert.equal(error.code, 'OUTPUT_EXISTS');
        return true;
      },
    );
    await convert(fixture('tiny.edf'), { outputDir: dir, force: true });
  });

  it('answers a destination it cannot create with advice about what went wrong', async () => {
    /*
      Both raisings carried one sentence whatever the cause — "Check the path exists and that
      you have permission to write there" — which is the shape `writeHint` was written to
      replace one function over, in the words of its own docstring: "Wrong advice is worse
      than none: it sends someone to check `df` on a disk that is fine, and the thing that is
      actually wrong stays unexamined." A path past the filesystem's length limit was told to
      check that it exists, two lines under a message saying the path is too long.

      ENAMETOOLONG because it needs no permissions and no special filesystem: every platform
      this runs on caps a path component at 255 bytes.
    */
    const { ConversionError } = await import('../dist/index.js');
    const dir = path.join(await outDir(), 'a'.repeat(300));
    await assert.rejects(() => convert(fixture('tiny.edf'), { outputDir: dir }), (error) => {
      assert.ok(error instanceof ConversionError);
      assert.equal(error.code, 'OUTPUT_UNWRITABLE');
      assert.match(error.message, /the path is too long/u);
      assert.match(error.hint, /longer than the filesystem allows; choose a shorter destination/u);
      assert.doesNotMatch(error.hint, /Check the path exists/u, 'the path is not what is wrong');
      // And no preamble about files: this fails before anything has been written.
      assert.doesNotMatch(error.hint, /files written so far/u);
      return true;
    });
  });

  it('never overwrites the input when its name collides with a generated file', async () => {
    const dir = await outDir();
    await mkdir(dir, { recursive: true });
    const input = path.join(dir, 'metadata.json');
    await copyFile(fixture('tiny.edf'), input);
    const before = await readFile(input);

    await assert.rejects(
      () => convert(input, { outputDir: dir, force: true }),
      (error) => {
        assert.ok(error instanceof ConversionError);
        assert.equal(error.code, 'INPUT_OUTPUT_COLLISION');
        return true;
      },
    );

    assert.deepEqual(await readFile(input), before, 'the source recording must remain untouched');
  });

  it('points out leftovers from a previous conversion into the same directory', async () => {
    const dir = await outDir();
    // A mixed-rate run leaves signals_*hz.csv; a single-rate run writes signals.csv and
    // would otherwise leave the old files sitting there looking equally current.
    await convert(fixture('mixed-rates.edf'), { outputDir: dir });
    const second = await convert(fixture('tiny.edf'), { outputDir: dir, force: true });

    const stale = second.diagnostics.find((d) => d.code === 'STALE_OUTPUT');
    assert.ok(stale, 'the leftover rate-group files must be reported');
    assert.match(stale.message, /signals_256hz\.csv/);
    assert.ok(!stale.message.includes('metadata.json'), 'metadata.json is rewritten every run');

    /*
      And the refusal that offers `--force` says what it does, which is this.

      "Pass --force to overwrite it" reads as a claim about the directory, and the hint beside
      it said so outright — "--force replaces a previous output directory". It does neither: it
      writes into the directory, replacing files of the same name and leaving everything else,
      which is the whole reason the warning above exists. The flag list has been accurate since
      it was written — "write into the output directory if it already exists" — and the
      reference says it in as many words, so the one sentence a reader meets at the moment they
      decide whether to pass the flag was the one contradicting the other two.
    */
    const refused = await assert.rejects(
      () => convert(fixture('tiny.edf'), { outputDir: dir }),
      (error) => {
        assert.equal(error.code, 'OUTPUT_EXISTS');
        assert.match(error.hint, /^Pass --force to write into it, leaving whatever else it holds/u);
        assert.doesNotMatch(error.hint, /overwrite it/u);
        return true;
      },
    );
    void refused;

    // The same claim in the sentence about a link to nowhere, which told the reader --force
    // "replaces a previous output directory" — of a path where there is no directory at all.
    const dead = path.join(dir, 'nowhere');
    const { symlink } = await import('node:fs/promises');
    await symlink(path.join(dir, 'missing'), dead);
    await assert.rejects(
      () => convert(fixture('tiny.edf'), { outputDir: dead }),
      (error) => {
        assert.equal(error.code, 'OUTPUT_UNWRITABLE');
        assert.match(error.hint, /--force writes into a directory that is already there/u);
        assert.doesNotMatch(error.hint, /replaces a previous output directory/u);
        return true;
      },
    );

    // And everywhere else the option is described: on hover, on the API page and in the guides.
    for (const file of ['src/convert/run.ts', 'api.md', 'getting-started.md', 'output-files.md',
      'faq.md', 'cli-reference.md']) {
      const text = await readFile(path.join(FIXTURES, '../../..', file.endsWith('.md') ? `website/content/${file}` : file), 'utf8');
      assert.doesNotMatch(text, /overwrite (?:an existing output directory|the previous output)|(?<!")Pass `--force` to overwrite|force: true to replace|replace my previous output/iu, file);
    }
  });

  it('recognises every rate-group name it can write as its own output', async () => {
    /*
      The pattern that decides what counts as this tool's own output has been wrong twice, in
      the same direction: a name the writer produces that the reader does not recognise, so
      the leftover goes unreported — which is the one situation the warning exists for. First
      the exponent and collision forms, then `signals_Infinityhz.csv`.

      That last one comes from a record duration too small to divide into: the rate overflows,
      `rateSlug` says `Infinityhz`, and the file is opened with the TIME_RESOLUTION warning
      beside it saying no rows will go in it. A mixed-rate file of that shape leaves two
      `signals_*` files behind and only one of them was named.

      Asked of the names rather than of the regular expression, and of every rate a header can
      reach: a duration is held above zero, so a rate is a positive count over a positive
      duration and cannot be NaN — 0 and Infinity are its ends.
    */
    const { rateSlug } = await import('../dist/index.js');
    const dir = await outDir();
    await convert(fixture('tiny.edf'), { outputDir: dir });

    const names = [256, 12.5, 1, 0.5, 1e-7, 1e308, Infinity].map((r) => `signals_${rateSlug(r)}.csv`);
    for (const name of names) await writeFile(path.join(dir, name), '');
    // A file of the user's own, which the digit rule after the underscore is there to keep out.
    await writeFile(path.join(dir, 'signals_notes.csv'), '');

    const second = await convert(fixture('tiny.edf'), { outputDir: dir, force: true });
    const stale = second.diagnostics.find((d) => d.code === 'STALE_OUTPUT');
    assert.ok(stale, 'seven leftover rate-group files were not reported at all');
    for (const name of names) assert.ok(stale.message.includes(name), `${name} was not named`);
    assert.ok(!stale.message.includes('signals_notes.csv'), 'a file of the user own was claimed');
  });

  it('says nothing about leftovers when a rerun replaces everything', async () => {
    const dir = await outDir();
    await convert(fixture('tiny.edf'), { outputDir: dir });
    const second = await convert(fixture('tiny.edf'), { outputDir: dir, force: true });
    assert.ok(!second.diagnostics.some((d) => d.code === 'STALE_OUTPUT'));
  });

  it('converts a truncated recording and reports what it found', async () => {
    const dir = await outDir();
    const result = await convert(fixture('truncated.edf'), { outputDir: dir });
    assert.equal(result.files.find((f) => f.name === 'signals.csv').rows, 20);
    assert.ok(result.diagnostics.some((d) => d.code === 'RECORD_COUNT_MISMATCH'));
  });

  it('records a checksum only when asked for one', async () => {
    const plain = await outDir();
    await convert(fixture('tiny.edf'), { outputDir: plain });
    const withoutSum = JSON.parse(await readFile(path.join(plain, 'metadata.json'), 'utf8'));
    assert.equal(withoutSum.source.sha256, null);

    const hashed = await outDir();
    await convert(fixture('tiny.edf'), { outputDir: hashed, checksum: true });
    const withSum = JSON.parse(await readFile(path.join(hashed, 'metadata.json'), 'utf8'));
    assert.match(withSum.source.sha256, /^[0-9a-f]{64}$/);

    // And it is the hash of the file, not of something that resembles it.
    const { createHash } = await import('node:crypto');
    const expected = createHash('sha256').update(await readFile(fixture('tiny.edf'))).digest('hex');
    assert.equal(withSum.source.sha256, expected);
    assert.equal(withSum.source.bytes, (await stat(fixture('tiny.edf'))).size);
  });

  it('describes the bytes it converted, not whatever is at that path afterwards', async () => {
    // The size, timestamp and checksum came from re-opening the path once the CSVs were
    // written, which describes whatever answers to that name by then. A recording still
    // being written grew from 2,000 records to 3,000 mid-conversion and metadata.json
    // recorded `data_records: 2000` — correct, that is what the CSV holds — beside the byte
    // count and SHA-256 of the 3,000-record file. Two halves of one provenance record
    // describing two different files, with nothing to say so.
    const { writeEdf } = await import('./fixtures/edf-writer.mjs');
    const { copyFileSync } = await import('node:fs');

    const scratch = await mkdtemp(path.join(tmpdir(), 'edf2csv-grow-'));
    temporaries.push(scratch);
    const signals = [{
      label: 'ch1', dimension: 'uV', physMin: -100, physMax: 100,
      digMin: -1000, digMax: 1000, samplesPerRecord: 256, gen: (r, s) => (r + s) % 1000,
    }];
    const small = path.join(scratch, 'small.edf');
    const large = path.join(scratch, 'large.edf');
    const live = path.join(scratch, 'live.edf');
    // Big enough to need more than one read batch, so the swap lands mid-conversion.
    writeEdf({ path: small, numRecords: 2000, recordDuration: 1, signals });
    writeEdf({ path: large, numRecords: 3000, recordDuration: 1, signals });
    copyFileSync(small, live);

    let swapped = false;
    const out = await outDir();
    const result = await convert(live, {
      outputDir: out,
      quiet: true,
      checksum: true,
      onProgress: () => {
        if (swapped) return;
        swapped = true;
        copyFileSync(large, live);
      },
    });

    assert.ok(swapped, 'the input was never replaced, so this proves nothing');
    const written = JSON.parse(await readFile(path.join(out, 'metadata.json'), 'utf8'));
    assert.equal(result.file.recordCount, 2000, 'the conversion saw the smaller file');
    assert.equal(written.recording.data_records, 2000);
    assert.equal(
      written.source.bytes,
      (await stat(small)).size,
      'the byte count must describe the file that was converted',
    );

    // An in-place overwrite keeps the inode, so the bytes that were converted are gone —
    // there is nowhere left to hash them from. A plausible hash of the wrong bytes is worse
    // than none, so none is recorded and the run says why.
    assert.equal(written.source.sha256, null);
    const notice = result.diagnostics.find((d) => d.code === 'INPUT_CHANGED');
    assert.ok(notice, `the change must be reported: ${JSON.stringify(result.diagnostics)}`);
    assert.match(notice.hint, /No checksum was recorded/u);
  });

  it('counts the records it leaves out of the list rather than trailing off', async () => {
    /*
      Every list this tool puts inside a sentence goes through `listed`, which shows eight items
      and counts the rest — "and 32 more" on the rate warning, "and 112 more" on the leftover
      files. The count is the honest half: it says the list was cut without pretending the tail
      is not there, and 0.7.58 taught it not to hide a single item behind a phrase longer than
      the item.

      This message rolled its own: `missing.slice(0, 5)` and a bare `…`. Ten records with
      unreadable timekeeping read

          (records 2, 3, 4, 5, 6, …)

      a different limit from every other list and a tail that says nothing about itself. One
      job, two implementations.
    */
    const scratch = await mkdtemp(path.join(tmpdir(), 'edf2csv-lostmany-'));
    temporaries.push(scratch);
    const { writeEdf } = await import('./fixtures/edf-writer.mjs');
    const T = String.fromCharCode(0x14);
    const Z = String.fromCharCode(0);
    const withMissing = (name, records, readable) => {
      const at = path.join(scratch, `${name}.edf`);
      writeEdf({
        path: at,
        reserved: 'EDF+D',
        numRecords: records,
        recordDuration: 1,
        talsForRecord: (record) => (record < readable ? `+${record}${T}${T}${Z}` : `??${T}${T}${Z}`),
        signals: [
          { label: 'ch', dimension: 'uV', physMin: -100, physMax: 100, digMin: -1000,
            digMax: 1000, samplesPerRecord: 4, gen: (r, s) => r * 4 + s },
          { label: 'EDF Annotations', dimension: '', physMin: -1, physMax: 1, digMin: -32768,
            digMax: 32767, samplesPerRecord: 30, annotations: true },
        ],
      });
      return at;
    };
    const said = async (file) => {
      const result = await convert(file, { outputDir: await outDir(), quiet: true });
      const note = result.diagnostics.find((d) => /no readable timekeeping/u.test(d.message));
      assert.ok(note, JSON.stringify(result.diagnostics.map((d) => d.message)));
      return note.message;
    };

    // Ten missing out of twelve: eight named, the other two counted.
    const many = await said(withMissing('many', 12, 2));
    assert.match(many, /records 2, 3, 4, 5, 6, 7, 8, 9 and 2 more\)/u, many);
    assert.ok(!many.includes('…'), many);

    // Eight is the cap and nine is one over it, which is named rather than counted.
    const nine = await said(withMissing('nine', 10, 1));
    assert.match(nine, /records 1, 2, 3, 4, 5, 6, 7, 8, 9\)/u, nine);

    // And the shape the pages quote, where there is nothing to cut.
    const one = await said(withMissing('one', 2, 1));
    assert.match(one, /1 of 2 data records carries no readable timekeeping annotation \(record 1\)/u, one);
  });

  it('never puts a minus sign in front of a zero', async () => {
    /*
      `fixed` normalises negative zero, and the comment above it says why: "a sample that
      scales to a very small negative value prints as -0.000, which looks like a distinct
      measurement but is not". Nothing checked it. Change the character it compares against —
      `45` for `-`, one digit either way — and every such sample prints `-0.000`, with the
      whole suite green.

      Not a curiosity of the arithmetic. Any value between zero and minus half a unit in the
      last place rounds there, so `--decimals 0` sends every negative sample under half a unit
      to it, and an ordinary channel reaches it whenever a code lands just below the zero
      crossing. A reader sorting or grouping that column then has two zeroes in it, and a
      `-0.000` beside a `0.000` reads as a measurement that is somehow more negative.
    */
    const { fixed } = await import('../dist/format/number.js');

    // Every shape of it: an actual negative zero, values that round to one, and every width.
    for (const [value, decimals, expected] of [
      [-0, 3, '0.000'],
      [-0, 0, '0'],
      [-1e-9, 3, '0.000'],
      [-0.0004, 3, '0.000'],
      [-0.4, 0, '0'],
      [-0.00000001, 6, '0.000000'],
      [-0.5, 3, '-0.500'],
      [-0.5, 0, '-1'],
      [0.0004, 3, '0.000'],
    ]) {
      assert.equal(fixed(value, decimals), expected, `fixed(${value}, ${decimals})`);
    }

    /*
      And through a conversion, which is where a reader meets it. Every sample of the negative
      half of this channel is between zero and minus half a unit at `--decimals 0`.
    */
    const scratch = await mkdtemp(path.join(tmpdir(), 'edf2csv-negzero-'));
    temporaries.push(scratch);
    const { writeEdf } = await import('./fixtures/edf-writer.mjs');
    const source = path.join(scratch, 'near-zero.edf');
    writeEdf({
      path: source,
      numRecords: 1,
      recordDuration: 1,
      signals: [
        { label: 'ch', dimension: 'uV', physMin: -0.4, physMax: 0.4, digMin: -1000,
          digMax: 1000, samplesPerRecord: 5, gen: (r, s) => [-1000, -500, -1, 500, 1000][s] },
      ],
    });

    const out = await outDir();
    await convert(source, { outputDir: out, quiet: true, decimals: 0 });
    const rows = (await readFile(path.join(out, 'signals.csv'), 'utf8')).trimEnd().split('\n');
    const values = rows.slice(1).map((row) => row.split(',')[1]);
    assert.deepEqual(values, ['0', '0', '0', '0', '0'], rows.join('\n'));
  });

  it('writes the description bytes the annotation holds, not a stand-in for them', async () => {
    /*
      0.7.54 stopped the decoder turning a latin1 annotation into U+FFFD, and checked it at
      `decodeRecordAnnotations` — one function in from the file. Between there and the cell lie
      the window filter, the sort, the CSV escaper and the stream's own encoding, and
      output-files documents the column as "copied verbatim". This asks the question where the
      reader asks it: of annotations.csv.

      The bytes are laid into the record by hand. The fixture writer encodes a TAL as UTF-8,
      so a string with an é in it produces `c3 a9` and exercises the path that was never
      broken — the first version of this test did exactly that and passed against a decoder
      that had no fallback at all. The assertion below that the file holds `0xE9` is there so
      it cannot quietly become a UTF-8 test again.
    */
    const scratch = await mkdtemp(path.join(tmpdir(), 'edf2csv-desc-'));
    temporaries.push(scratch);
    const { writeEdf } = await import('./fixtures/edf-writer.mjs');
    const T = String.fromCharCode(0x14);
    const Z = String.fromCharCode(0);
    const source = path.join(scratch, 'latin1-events.edf');
    const PER_RECORD = 30;
    writeEdf({
      path: source,
      reserved: 'EDF+C',
      numRecords: 2,
      recordDuration: 1,
      talsForRecord: (record) => `+${record}${T}${T}${Z}`,
      signals: [
        { label: 'ch', dimension: 'uV', physMin: -100, physMax: 100, digMin: -1000,
          digMax: 1000, samplesPerRecord: 4, gen: (r, s) => r * 4 + s },
        { label: 'EDF Annotations', dimension: '', physMin: -1, physMax: 1, digMin: -32768,
          digMax: 32767, samplesPerRecord: PER_RECORD, annotations: true },
      ],
    });

    // One byte per character, which is what an older recorder writes: é is 0xE9, ö is 0xF6.
    const bytes = await readFile(source);
    const headerBytes = 256 * (1 + 2);
    const recordBytes = (4 + PER_RECORD) * 2;
    const slot = Buffer.alloc(PER_RECORD * 2, 0);
    Buffer.from(`+0${T}${T}${Z}+0.5${T}café Sövn${T}${Z}`, 'latin1').copy(slot);
    slot.copy(bytes, headerBytes + 4 * 2);
    await writeFile(source, bytes);
    assert.ok(
      (await readFile(source)).includes(0xe9),
      'the recording must hold the latin1 byte, or this tests the path that was never broken',
    );

    const out = await outDir();
    await convert(source, { outputDir: out, quiet: true });
    const written = await readFile(path.join(out, 'annotations.csv'), 'utf8');
    const row = written.trimEnd().split('\n')[1];
    assert.ok(row, `no event was written:\n${written}`);
    assert.equal(row, '0.5,,café Sövn,0');
    assert.ok(!written.includes('\uFFFD'), `a replacement character reached the file: ${row}`);
  });

  it('notices a change of either kind, not only of both at once', async () => {
    /*
      "Whether the file has changed since it was opened, by size or by modification time" —
      and both tests of it replaced a 2,000-record file with a 3,000-record one, which moves
      the two together. Turn the `||` into `&&` and the whole suite stays green.

      The case that matters most is the one neither covered: an overwrite in place. A recorder
      patching a header field or rewriting the last record leaves the length exactly as it was
      and moves only the timestamp — and it is the case where a recorded checksum is at its
      most misleading, because the bytes it describes are gone and the file still looks the
      same size. Under `&&`, that conversion recorded a `sha256` matching neither the file on
      disk nor the bytes the samples came from, with no INPUT_CHANGED beside it and exit 0.

      The mtime is pinned to a fixed instant so both halves are exact rather than nearly:
      `utimes` cannot restore a sub-millisecond mtime it did not set, and a test that passes
      because two timestamps happen to differ is not testing what it says.
    */
    const { EdfFile } = await import('../dist/index.js');
    const { closeSync, openSync, writeSync } = await import('node:fs');
    const scratch = await mkdtemp(path.join(tmpdir(), 'edf2csv-moved-'));
    temporaries.push(scratch);
    const { writeEdf } = await import('./fixtures/edf-writer.mjs');
    const signals = [{
      label: 'ch1', dimension: 'uV', physMin: -100, physMax: 100,
      digMin: -1000, digMax: 1000, samplesPerRecord: 64, gen: (r, s) => (r + s) % 1000,
    }];
    const PINNED = new Date(1_600_000_000_000);
    const LATER = new Date(1_600_000_060_000);
    const build = async (name) => {
      const at = path.join(scratch, name);
      writeEdf({ path: at, numRecords: 40, recordDuration: 1, signals });
      await utimes(at, PINNED, PINNED);
      return at;
    };

    // The modification time alone: same length, different instant.
    const touched = await build('touched.edf');
    let file = await EdfFile.open(touched);
    const lengthBefore = (await stat(touched)).size;
    await utimes(touched, LATER, LATER);
    assert.equal((await stat(touched)).size, lengthBefore, 'the length must not have moved');
    assert.equal(await file.changedSinceOpen(), true, 'a new modification time is a change');
    await file.close();

    // The length alone: different size, the same instant to the millisecond.
    const grown = await build('grown.edf');
    file = await EdfFile.open(grown);
    const openedAt = (await stat(grown)).mtimeMs;
    await appendFile(grown, '\0');
    await utimes(grown, PINNED, PINNED);
    assert.equal((await stat(grown)).mtimeMs, openedAt, 'the instant must not have moved');
    assert.equal(await file.changedSinceOpen(), true, 'a new length is a change');
    await file.close();

    // And neither: a file nothing touched is still the file that was opened.
    const still = await build('still.edf');
    file = await EdfFile.open(still);
    assert.equal(await file.changedSinceOpen(), false);
    await file.close();

    /*
      End to end, on the overwrite that keeps the length: no checksum, and the change
      reported. A hash of bytes that are gone, presented beside samples read from the bytes
      that replaced them, is provenance for a file that never existed.
    */
    const live = await build('live.edf');
    const size = (await stat(live)).size;
    let overwritten = false;
    const out = await outDir();
    const result = await convert(live, {
      outputDir: out,
      quiet: true,
      checksum: true,
      onProgress: () => {
        if (overwritten) return;
        overwritten = true;
        const handle = openSync(live, 'r+');
        try {
          writeSync(handle, Buffer.alloc(128, 7), 0, 128, size - 128);
        } finally {
          closeSync(handle);
        }
      },
    });
    assert.ok(overwritten, 'the input was never overwritten, so this proves nothing');
    assert.equal((await stat(live)).size, size, 'the overwrite must keep the length');
    const written = JSON.parse(await readFile(path.join(out, 'metadata.json'), 'utf8'));
    assert.equal(written.source.sha256, null, 'no hash for bytes that are gone');
    assert.ok(
      result.diagnostics.some((d) => d.code === 'INPUT_CHANGED'),
      `the change must be reported: ${result.diagnostics.map((d) => d.code).join(', ')}`,
    );
  });
});

describe('what an annotation description carries into the CSV', () => {
  const ESCAPE = String.fromCharCode(27);
  const OVERRIDE = String.fromCharCode(0x202e);

  const withDescriptions = async (name, texts) => {
    const { writeEdf, buildTal } = await import('./fixtures/edf-writer.mjs');
    const dir = await mkdtemp(path.join(tmpdir(), 'edf2csv-desc-'));
    temporaries.push(dir);
    const at = path.join(dir, `${name}.edf`);
    writeEdf({
      path: at,
      reserved: 'EDF+C',
      numRecords: texts.length,
      recordDuration: 1,
      signals: [
        { label: 'ch1', dimension: 'uV', physMin: -100, physMax: 100, digMin: -2048,
          digMax: 2047, samplesPerRecord: 2, gen: () => 1 },
        { label: 'EDF Annotations', dimension: '', physMin: -1, physMax: 1, digMin: -32768,
          digMax: 32767, samplesPerRecord: 60, annotations: true },
      ],
      talsForRecord: (r) => buildTal(r, [{ onset: r + 0.5, duration: null, text: texts[r] }]),
    });
    return { at, out: path.join(dir, 'out') };
  };

  it('says where a description a spreadsheet will run ends up', async () => {
    /*
      The four free-text header fields have raised FORMULA_LABEL since it existed: a channel
      labelled `=HYPERLINK(...)` becomes a column heading that is a link nobody wrote, and the
      warning says so rather than rewriting the cell, because rewriting it would mean the CSV
      no longer says what the recording says.

      `annotations.csv`'s `description` is the same text out of the same file into the same
      spreadsheet, and nothing was said about it at all. It is the likelier of the two: a
      description is typed by a person at a scoring station, and a label is written once by
      the recorder.
    */
    const { at, out } = await withDescriptions('formula', [
      '=HYPERLINK("http://example.invalid","Sleep stage W")',
      '+1+1',
    ]);
    const result = await convert(at, { outputDir: out });
    const raised = result.diagnostics.filter((d) => d.code === 'FORMULA_LABEL');
    assert.equal(raised.length, 1, JSON.stringify(result.diagnostics));
    assert.match(raised[0].message, /2 annotations have descriptions starting with =, \+/u);

    // Written exactly as the file has it, which is the half the warning promises.
    const csv = await readFile(path.join(out, 'annotations.csv'), 'utf8');
    assert.ok(csv.includes('=HYPERLINK'), csv);

    // And the two exceptions the header fields take, taken here too: a lone `-` is how a
    // file writes "no value", and a field that is entirely a number opens as that number.
    const plain = await withDescriptions('plain', ['-', '-100']);
    const quiet = await convert(plain.at, { outputDir: plain.out });
    assert.deepEqual(quiet.diagnostics.filter((d) => d.code === 'FORMULA_LABEL'), []);
  });

  it('says where a description the terminal will not print as itself ends up', async () => {
    /*
      The other half of the same argument, and the one place in the output that can carry a
      character above U+00FF: header text is decoded latin1, so an override cannot reach a
      label, and an annotation description is UTF-8.
    */
    const { at, out } = await withDescriptions('unprintable', [
      `${ESCAPE}[31mSeizure`,
      `stage-${OVERRIDE}fdp`,
    ]);
    const result = await convert(at, { outputDir: out });
    const raised = result.diagnostics.filter((d) => d.code === 'NONPRINTABLE_LABEL');
    assert.equal(raised.length, 1, JSON.stringify(result.diagnostics));
    assert.match(raised[0].message, /\\x1b/u, raised[0].message);
    assert.match(raised[0].message, /\\u202e/u, raised[0].message);

    const csv = await readFile(path.join(out, 'annotations.csv'), 'utf8');
    assert.ok(csv.includes(ESCAPE), 'the description was rewritten rather than reported');

    // A bidi mark is not an override and is how a right-to-left description is written.
    const marked = await withDescriptions('mark', [`stage-${String.fromCharCode(0x200f)}W`]);
    const quiet = await convert(marked.at, { outputDir: marked.out });
    assert.deepEqual(quiet.diagnostics.filter((d) => d.code === 'NONPRINTABLE_LABEL'), []);
  });

  it('counts the descriptions that reach the file, not the ones in it', async () => {
    /*
      The same window discipline the duration warnings were given: `annotations.csv` is
      filtered to the requested window, so a count taken over the whole file names rows that
      are not in the output and fails --strict for them.
    */
    const { at, out } = await withDescriptions('windowed', ['=1+1', 'ordinary', '=2+2']);
    const result = await convert(at, { outputDir: out, start: 1, end: 2 });
    const raised = result.diagnostics.filter((d) => d.code === 'FORMULA_LABEL');
    assert.deepEqual(raised, [], JSON.stringify(raised));
  });
});
