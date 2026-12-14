/** Parser-level tests: headers, scaling, annotations, and the diagnostics each raises. */

import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, copyFile, mkdtemp, readFile, rm, truncate } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  EdfError,
  EdfFile,
  decimalsForSignal,
  makeScaler,
} from '../dist/index.js';

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'generated');
const fixture = (name) => path.join(FIXTURES, name);

const open = [];
const temporaries = [];
async function load(name) {
  const file = await EdfFile.open(fixture(name));
  open.push(file);
  return file;
}
after(async () => {
  for (const file of open) await file.close();
  for (const dir of temporaries) await rm(dir, { recursive: true, force: true });
});

const codes = (file) => file.diagnostics.map((d) => d.code);

describe('header parsing', () => {
  it('reads the fixed header of a plain EDF file', async () => {
    const file = await load('tiny.edf');
    assert.equal(file.header.version, '0');
    assert.equal(file.header.signalCount, 2);
    assert.equal(file.header.recordDuration, 1);
    assert.equal(file.recordCount, 2);
    assert.equal(file.header.isEdfPlus, false);
    assert.equal(file.header.continuity, null);
    assert.equal(file.durationSeconds, 2);
  });

  it('pins the two-digit year to 1985-2084 as the spec requires', async () => {
    const file = await load('tiny.edf');
    // "05.06.09" is 2009, not 1909 — anything below 85 belongs to the 2000s.
    assert.equal(file.header.startDateTime.toISOString(), '2009-06-05T12:34:56.000Z');
  });

  it('says when a header states two different start dates', async () => {
    /*
      EDF+ requires the recording identification field's `Startdate` to be the header's start
      date, and where it is, its four digits settle the century. Where it is not, one of the two
      is wrong, there is no way to tell which, and the file's one statement of when the
      recording happened has lost its corroboration.

      Nothing said so. `--info` printed `Recorded 2002-03-02` two lines above
      `Recording Startdate 05-MAR-2002`, and `--strict` exited 0 — on a header that contradicts
      itself in a way the specification forbids, and which every other self-contradicting header
      field in this parser reports.
    */
    const { parseHeader } = await import('../dist/index.js');
    const { writeEdf } = await import('./fixtures/edf-writer.mjs');
    const scratch = await mkdtemp(path.join(tmpdir(), 'edf2csv-twodates-'));
    temporaries.push(scratch);
    const written = (name, startDate, recording) => {
      const at = path.join(scratch, `${name}.edf`);
      writeEdf({
        path: at, reserved: 'EDF+C', startDate, startTime: '22.15.00', recording,
        numRecords: 1, recordDuration: 1,
        signals: [
          { label: 'ch1', dimension: 'uV', physMin: -100, physMax: 100, digMin: -1000,
            digMax: 1000, samplesPerRecord: 2, gen: () => 1 },
        ],
      });
      return at;
    };
    const raised = async (file) =>
      parseHeader(await readFile(file), 1024).diagnostics.filter(
        (d) => d.code === 'START_DATE_MISMATCH',
      );

    const wrongDay = await raised(written('day', '02.03.02', 'Startdate 05-MAR-2002 X X X'));
    assert.equal(wrongDay.length, 1, JSON.stringify(wrongDay));
    assert.match(wrongDay[0].message, /"02\.03\.02"/u, wrongDay[0].message);
    assert.match(wrongDay[0].message, /"05-MAR-2002"/u, wrongDay[0].message);

    // A different month and a different year, each on their own.
    assert.equal((await raised(written('month', '02.03.02', 'Startdate 02-APR-2002 X X X'))).length, 1);
    assert.equal((await raised(written('year', '02.03.02', 'Startdate 02-MAR-1998 X X X'))).length, 1);

    // And the dates that agree, in either century, say nothing — nor does a file with no
    // Startdate to compare against, nor one whose month is not a month.
    for (const [name, date, recording] of [
      ['same', '02.03.02', 'Startdate 02-MAR-2002 X X X'],
      ['old', '02.03.84', 'Startdate 02-MAR-1984 X X X'],
      ['ahead', '02.03.85', 'Startdate 02-MAR-2085 X X X'],
      ['none', '02.03.02', 'X X X X'],
      ['junk', '02.03.02', 'Startdate 02-XXX-2002 X X X'],
    ]) {
      assert.deepEqual(await raised(written(name, date, recording)), [], name);
    }
  });

  it('takes the century from the year an EDF+ file writes in full', async () => {
    /*
      The date field is `dd.mm.yy`, so the rule above is the only thing that can decide the
      century — on a plain EDF file. An EDF+ one writes the year again, in four digits, in the
      recording identification field, which the specification requires to agree with the date
      field. Nothing here read it.

      So a 1984 sleep study digitised into EDF+ was reported as recorded in 2084, and a
      recording made in 2085 as 1985, each on a file that states the year plainly four fields
      earlier. A century is not a rounding: `start_datetime_local` is what output-files points
      at for turning `time_s` into an absolute instant, and it is what every citation of when
      the data was taken comes from.
    */
    const { parseHeader } = await import('../dist/index.js');
    const { writeEdf } = await import('./fixtures/edf-writer.mjs');
    const scratch = await mkdtemp(path.join(tmpdir(), 'edf2csv-century-'));
    temporaries.push(scratch);
    const dated = (name, startDate, recording) => {
      const at = path.join(scratch, `${name}.edf`);
      writeEdf({
        path: at,
        reserved: 'EDF+C',
        startDate,
        startTime: '10.20.30',
        recording,
        numRecords: 1,
        recordDuration: 1,
        signals: [
          { label: 'ch1', dimension: 'uV', physMin: -100, physMax: 100, digMin: -1000,
            digMax: 1000, samplesPerRecord: 2, gen: () => 1 },
        ],
      });
      return at;
    };
    const year = async (file) =>
      parseHeader(await readFile(file), 1024).header.startDateTime?.getUTCFullYear() ?? null;

    // Both centuries the rule gets wrong, and both are stated in full by the file.
    assert.equal(await year(dated('old', '02.03.84', 'Startdate 02-MAR-1984 X X X')), 1984);
    assert.equal(await year(dated('new', '02.03.85', 'Startdate 02-MAR-2085 X X X')), 2085);
    // Which past 2084 is how the specification has it written: `yy`, and the Startdate alone.
    assert.equal(await year(dated('past', '02.03.yy', 'Startdate 02-MAR-2085 X X X')), 2085);
    assert.equal(await year(dated('past-bare', '02.03.yy', 'X X X X')), null);

    // The rule still decides everything else: no Startdate, a Startdate that contradicts the
    // date field, and one whose year does not end in the digits the header wrote.
    assert.equal(await year(dated('bare', '02.03.84', 'X X X X')), 2084);
    assert.equal(await year(dated('other-day', '02.03.84', 'Startdate 05-MAR-1984 X X X')), 2084);
    assert.equal(await year(dated('other-year', '02.03.84', 'Startdate 02-MAR-1998 X X X')), 2084);
    assert.equal(await year(dated('junk', '02.03.84', 'Startdate 02-XXX-1984 X X X')), 2084);

    // And an agreeing Startdate on a date the rule already gets right changes nothing.
    assert.equal(await year(dated('agree', '02.03.02', 'Startdate 02-MAR-2002 X X X')), 2002);
  });

  it('derives per-channel sampling rates, including from fractional record durations', async () => {
    const file = await load('fractional-recdur.edf');
    assert.equal(file.header.recordDuration, 0.1);
    assert.equal(file.dataSignals[0].samplingRate, 250);
  });

  it('keeps a rate free of float noise at both ends of the range it can take', async () => {
    /*
      `formatRate` rounds to six decimals so an ordinary rate reads as the number it means:
      30 samples in a 0.1s record is 299.99999999999994 as a double and belongs on screen as
      300. Every double past 2^53 is an integer, though, so the integer fast path took every
      large rate and handed back `String(hz)` — which switches to exponent notation at 1e21
      and carries all seventeen digits with it. Four samples in a record of 1e-300s printed as
      `3.9999999999999996e+300 Hz`, in a column of otherwise plain numbers, and `rateSlug` put
      it in a filename.
    */
    const { formatRate, rateSlug } = await import('../dist/index.js');
    assert.equal(formatRate(299.99999999999994), '300');
    assert.equal(formatRate(4 / 1e-300), '4e+300');
    assert.equal(rateSlug(4 / 1e-300), '4e+300hz');
    // Below 1e21 `String` is exact, so an integer rate a file can really state is left alone.
    assert.equal(formatRate(2 ** 53), '9007199254740992');
    assert.equal(formatRate(256), '256');
    // And the small end still takes the exponent form it was given for.
    assert.equal(formatRate(1e-7), '1.000e-7');
  });

  it('spells a rendered rate the same way in the slug and in the file a conversion writes', async () => {
    /*
      Two copies of one rule. `rateSlug` built its name with `formatRate(rate).replace('.',
      '_') + 'hz'` and `buildPlan` built the file names with the same expression written out
      again over `formatRates`, so a change to the spelling moved one and not the other — the
      failure the flag list in cli.ts carries a comment about, on the strings that become
      filenames.

      They differ in the rendering on purpose, and that is worth holding too. A conversion
      names files from the whole set of rates at once, which widens the precision until rates
      that differ read as differing; `rateSlug` is handed one rate and has no set to separate
      it from. So `1e-6` and `1.25e-6` are one slug alone and two files together, and a caller
      reaching for the exported function to predict a filename gets a name the tool does not
      write on exactly the pair the reference warns `formatRate` collapses.
    */
    const { rateSlug, formatRates, buildPlan, EdfFile } = await import('../dist/index.js');

    // The spelling: one rate's slug is its rendering with the dot swapped and `hz` appended.
    for (const rate of [256, 12.5, 1e-6, 1.25e-6, 1e-7, 4 / 1e-300]) {
      assert.equal(rateSlug(rate), `${formatRates([rate])[0].replace('.', '_')}hz`);
    }
    // Alone, the pair the reference names collapses; that is this function's whole scope.
    assert.equal(rateSlug(1e-6), rateSlug(1.25e-6));

    // And a conversion carrying both separates them, through the same spelling rule.
    const file = await load('rate-decimal-collision.edf');
    const plan = buildPlan({
      signals: file.header.signals,
      recordDuration: file.header.recordDuration,
      recordCount: file.recordCount,
      hasAnnotationChannel: file.header.signals.some((s) => s.isAnnotations),
    });
    const names = plan.groups.map((g) => g.fileName).sort();
    assert.deepEqual(names, ['signals_0_00000125hz.csv', 'signals_0_000001hz.csv']);
    assert.equal(new Set(names).size, names.length, 'two rates shared one file name');
    assert.ok(file instanceof EdfFile);
    await file.close();
  });

  it('reads labels, units and calibration for every signal', async () => {
    const file = await load('mixed-rates.edf');
    assert.deepEqual(
      file.dataSignals.map((s) => [s.label, s.physicalDimension, s.samplingRate]),
      [
        ['EEG Fpz-Cz', 'uV', 256],
        ['ECG', 'mV', 128],
        ['Temp rectal', 'degC', 1],
      ],
    );
  });

  it('separates annotation channels from signal channels', async () => {
    const file = await load('annotations.edf');
    assert.equal(file.header.continuity, 'EDF+C');
    assert.equal(file.dataSignals.length, 1);
    assert.equal(file.annotationSignals.length, 1);
    assert.equal(file.annotationSignals[0].label, 'EDF Annotations');
  });
});

describe('diagnostics', () => {
  it('warns about differing sampling rates', async () => {
    const file = await load('mixed-rates.edf');
    // The file-level diagnostic describes the recording, and is what a caller reading a
    // header without planning a conversion gets. A conversion reports its own; see convert.test.js.
    assert.ok(codes(file).includes('MIXED_SAMPLING_RATES'));
  });

  it('warns that an EDF+D recording is discontinuous', async () => {
    const file = await load('discontinuous.edf');
    assert.equal(file.header.continuity, 'EDF+D');
    assert.ok(codes(file).includes('DISCONTINUOUS'));
  });

  it('trusts the file over the header when the record count disagrees', async () => {
    const file = await load('truncated.edf');
    assert.equal(file.header.declaredRecordCount, 10);
    assert.equal(file.recordCount, 4, 'only four records were actually written');
    assert.ok(codes(file).includes('RECORD_COUNT_MISMATCH'));
  });

  it('accounts for every byte after the header, as records or as a remainder', async () => {
    /*
      `TRAILING_BYTES` is one of the eight warnings the reference page gives a section to, and
      nothing under test/ had ever raised it: the only occurrences of the name were the docs
      cross-check, which reads the pages and confirms a code documented somewhere is documented
      everywhere. That is a check on prose.

      What it and `RECORD_COUNT_MISMATCH` divide between them is the file: `recordCount` is
      `floor(dataBytes / recordBytes)` and the remainder is what this reports, so a byte is
      either inside a record that gets converted or named as ignored, and never both or
      neither. The boundary is a whole record — one byte short of it is a remainder, one byte
      into it is a record the header did not declare — and it is the boundary a reader has to
      trust when a recording was cut short mid-write.
    */
    const dir = await mkdtemp(path.join(tmpdir(), 'edf2csv-trailing-'));
    temporaries.push(dir);
    const { appendFileSync, copyFileSync } = await import('node:fs');
    const base = fixture('tiny.edf');
    // Two channels of ten samples per record, two bytes each: 40 bytes to a record.
    const RECORD = (await load('tiny.edf')).header.recordBytes;
    assert.equal(RECORD, 40, 'the fixture changed shape, so the sizes below mean something else');
    const grown = async (extra) => {
      const at = path.join(dir, `plus${extra}.edf`);
      copyFileSync(base, at);
      if (extra > 0) appendFileSync(at, Buffer.alloc(extra));
      const file = await EdfFile.open(at);
      open.push(file);
      return { file, trailing: file.diagnostics.find((d) => d.code === 'TRAILING_BYTES') };
    };

    for (const [extra, records, remainder] of [
      [0, 2, 0], [1, 2, 1], [RECORD - 1, 2, RECORD - 1],
      [RECORD, 3, 0], [RECORD + 1, 3, 1], [2 * RECORD, 4, 0],
    ]) {
      const { file, trailing } = await grown(extra);
      assert.equal(file.recordCount, records, `+${extra} bytes should be ${records} records`);
      if (remainder === 0) {
        assert.equal(trailing, undefined, `+${extra} bytes must raise nothing`);
      } else {
        assert.ok(trailing, `+${extra} bytes must be reported`);
        assert.match(
          trailing.message,
          new RegExp(`^${remainder} byte${remainder === 1 ? '' : 's'} after the last complete`, 'u'),
          trailing.message,
        );
      }
      // Nothing is lost and nothing is counted twice: the records converted plus the bytes
      // reported as ignored are exactly what follows the header.
      assert.equal(
        file.recordCount * RECORD + remainder,
        file.fileSize - file.header.headerBytes,
        `+${extra} bytes: the file is not fully accounted for`,
      );
    }
  });

  it('accepts a record count of -1, which the spec permits', async () => {
    const file = await load('unknown-records.edf');
    assert.equal(file.header.declaredRecordCount, -1);
    assert.equal(file.recordCount, 4);
    assert.ok(codes(file).includes('RECORD_COUNT_UNKNOWN'));
  });

  it('flags duplicate labels and inverted physical ranges', async () => {
    const file = await load('quirky-labels.edf');
    assert.ok(codes(file).includes('DUPLICATE_LABEL'));
    assert.ok(codes(file).includes('INVERTED_PHYSICAL_RANGE'));
  });

  it('counts the duplicate positions it does not name', async () => {
    /*
      Nothing bounds how many channels share a label — EDF labels are free text and a montage
      may repeat one across every channel it has — and this message named all of them with a
      plain `join`, so twenty positions came out as a 110-character parenthetical and two
      hundred as an 1,100-character one, with the sentence that matters at the front of it.

      Every other list of something the file controls goes through `listed`, which shows eight
      and counts the rest: the rate warning, the leftover-file warning, the record indices in
      the timekeeping warning, and `EMPTY_LABEL` in this same parser. This was the last one
      still rolling its own.

      The ordinary duplicate is two channels, and `listed` renders those unchanged, so both
      ends are checked here.
    */
    const scratch = await mkdtemp(path.join(tmpdir(), 'edf2csv-dup-'));
    temporaries.push(scratch);
    const { writeEdf } = await import('./fixtures/edf-writer.mjs');

    const shared = (count) => {
      const at = path.join(scratch, `dup-${count}.edf`);
      writeEdf({
        path: at,
        numRecords: 1,
        recordDuration: 1,
        signals: Array.from({ length: count }, () => ({
          label: 'T8-P8', dimension: 'uV', physMin: -100, physMax: 100,
          digMin: -1000, digMax: 1000, samplesPerRecord: 2, gen: () => 100,
        })),
      });
      return at;
    };

    const two = await EdfFile.open(shared(2));
    const twenty = await EdfFile.open(shared(20));
    try {
      const of = (file) =>
        file.diagnostics.find((d) => d.code === 'DUPLICATE_LABEL').message;
      // `#N`, the form a position has to be written in to be typed back — the same warning
      // raised from channel selection says "(positions #0, #1)" and this one said "0, 1".
      assert.match(of(two), /\(positions #0, #1\)/u, of(two));
      assert.match(
        of(twenty),
        /\(positions #0, #1, #2, #3, #4, #5, #6, #7 and 12 more\)/u,
        of(twenty),
      );
      assert.ok(of(twenty).length < 130, `the message runs to ${of(twenty).length} characters`);
    } finally {
      await two.close();
      await twenty.close();
    }
  });

  it('says when it moved the start instant off the second the header names', async () => {
    /*
      `23.59.60` is how UTC writes a leap second, and the parser admits it on purpose: refusing
      would throw away a date that is otherwise perfectly good over one second. What it does
      with it is `Math.min(ss, 59)`, because `Date.UTC(..., 60)` rolls into the next minute and
      would move the instant fifty-nine seconds further.

      Keeping the nearest instant is right. Keeping it in silence was not — `--info` printed
      `Recorded 2020-01-01 23:59:59` and metadata.json recorded the same for a header saying
      something else, with `--strict` exiting 0. Every other header field this tool cannot
      represent exactly reports itself, and this is the one `time_s` is documented as being
      added to.

      Every other out-of-range field in these two is refused outright and raises
      START_TIME_UNREADABLE: hour 24, minute 60, day 0, month 13, the twenty-ninth of a
      February that has twenty-eight days. The sixtieth second was the only one that was both
      accepted and changed.
    */
    const { parseHeader } = await import('../dist/index.js');
    const { writeEdf } = await import('./fixtures/edf-writer.mjs');
    const scratch = await mkdtemp(path.join(tmpdir(), 'edf2csv-leap-'));
    temporaries.push(scratch);
    const at = (time) => {
      const file = path.join(scratch, `t${time.replaceAll('.', '')}.edf`);
      writeEdf({
        path: file,
        startDate: '01.01.20',
        startTime: time,
        numRecords: 1,
        recordDuration: 1,
        signals: [
          { label: 'ch1', dimension: 'uV', physMin: -100, physMax: 100, digMin: -1000,
            digMax: 1000, samplesPerRecord: 2, gen: () => 1 },
        ],
      });
      return file;
    };

    const leap = parseHeader(await readFile(at('23.59.60')), 1024);
    assert.ok(
      leap.diagnostics.some((d) => d.code === 'LEAP_SECOND_START'),
      `a sixtieth second raised ${leap.diagnostics.map((d) => d.code).join(', ') || 'nothing'}`,
    );
    assert.equal(leap.header.startDateTime?.toISOString(), '2020-01-01T23:59:59.000Z');
    assert.equal(leap.header.startTimeRaw, '23.59.60', 'the field itself is echoed as written');
    const said = leap.diagnostics.find((d) => d.code === 'LEAP_SECOND_START');
    assert.match(said.message, /"23\.59\.60"/u, 'the message quotes what the header says');

    // The second before it is an ordinary time and says nothing.
    const ordinary = parseHeader(await readFile(at('23.59.59')), 1024);
    assert.deepEqual(
      ordinary.diagnostics.filter((d) => d.code === 'LEAP_SECOND_START'),
      [],
    );
    assert.equal(ordinary.header.startDateTime?.toISOString(), '2020-01-01T23:59:59.000Z');

    /*
      And the fields that are refused rather than moved keep being refused — at an hour where
      the refusal is the only thing refusing them.

      The parser bounds every field and then builds the date and checks it did not roll over,
      which is a second guard for anything that changes the day: hour 24, month 13, the
      thirty-second of a month. Minutes and seconds do not change the day. `10.60.00` rolls to
      11:00 on the same date and passes the round-trip check completely, so the bound is the
      only thing between the file and a start time an hour later than it says — and the bound
      was tested at `23.60.00`, which rolls midnight and would have been caught either way.
      Widen `mi > 59` to `mi > 60` and every test still passes while a header saying 10:60
      reports 11:00.
    */
    for (const time of ['24.00.00', '23.60.00', '10.60.00', '10.59.61', '10.60.61']) {
      const refused = parseHeader(await readFile(at(time)), 1024);
      assert.equal(refused.header.startDateTime, null, `${time} is not a time`);
      assert.ok(refused.diagnostics.some((d) => d.code === 'START_TIME_UNREADABLE'), time);
      assert.ok(!refused.diagnostics.some((d) => d.code === 'LEAP_SECOND_START'), time);
    }

    /*
      And the round-trip check itself, which the paragraph above names and nothing exercised.

      Every date below passes the bounds — the day is 1 to 31 and the month 1 to 12 — and is
      still not a date. `Date.UTC` does not refuse them; it rolls them forward, so the guard
      that compares the month and day back is the only thing between the header and a day it
      does not name. Take it out and all 419 tests pass while `31.02.85` reports
      `1985-03-03`, `31.04.85` reports `1985-05-01` and `29.02.23` reports `2023-03-01` —
      each with no warning at all, in the field the documented recipe for an absolute instant
      depends on.
    */
    const on = (date) => {
      const file = path.join(scratch, `d${date.replaceAll('.', '')}.edf`);
      writeEdf({
        path: file,
        startDate: date,
        startTime: '12.00.00',
        numRecords: 1,
        recordDuration: 1,
        signals: [
          { label: 'ch1', dimension: 'uV', physMin: -100, physMax: 100, digMin: -1000,
            digMax: 1000, samplesPerRecord: 2, gen: () => 1 },
        ],
      });
      return file;
    };
    for (const date of ['31.02.85', '31.04.85', '29.02.23', '30.02.24', '31.06.85', '31.09.85']) {
      const refused = parseHeader(await readFile(on(date)), 1024);
      assert.equal(refused.header.startDateTime, null, `${date} is not a date`);
      assert.ok(refused.diagnostics.some((d) => d.code === 'START_TIME_UNREADABLE'), date);
    }
    // The days beside them are dates, including the one leap day that exists.
    for (const [date, instant] of [
      ['28.02.85', '1985-02-28T12:00:00.000Z'],
      ['29.02.24', '2024-02-29T12:00:00.000Z'],
      ['30.04.85', '1985-04-30T12:00:00.000Z'],
      ['31.03.85', '1985-03-31T12:00:00.000Z'],
    ]) {
      const read = parseHeader(await readFile(on(date)), 1024);
      assert.equal(read.header.startDateTime?.toISOString(), instant, date);
      assert.ok(!read.diagnostics.some((d) => d.code === 'START_TIME_UNREADABLE'), date);
    }

    // The neighbours of both, which are times and stay times.
    for (const [time, instant] of [
      ['10.59.59', '2020-01-01T10:59:59.000Z'],
      ['23.59.59', '2020-01-01T23:59:59.000Z'],
      ['00.00.00', '2020-01-01T00:00:00.000Z'],
    ]) {
      const read = parseHeader(await readFile(at(time)), 1024);
      assert.equal(read.header.startDateTime?.toISOString(), instant, time);
    }
  });

  it('flags a digital range that cannot be scaled', async () => {
    const file = await load('degenerate-range.edf');
    assert.ok(codes(file).includes('DEGENERATE_DIGITAL_RANGE'));
  });
});

describe('errors', () => {
  it('reports a missing file without leaking a raw errno', async () => {
    await assert.rejects(() => EdfFile.open(fixture('does-not-exist.edf')), (error) => {
      assert.ok(error instanceof EdfError);
      assert.equal(error.code, 'UNREADABLE');
      assert.match(error.message, /no such file/);
      return true;
    });
  });

  it('refuses annotation bytes that are not bytes, rather than reporting its own local', async () => {
    /*
      The api page offers `decodeRecordAnnotations(bytes, recordIndex)` on its own, for a
      caller holding a slice they cut themselves. Anything but a typed array reached the loop
      inside and came back as `TypeError: bytes.subarray is not a function` — the name of a
      local in this function and a method the caller never called.
    */
    const { decodeRecordAnnotations, OptionError } = await import('../dist/index.js');
    for (const bytes of ['+0\u0014\u0014\0', null, undefined, [1, 2, 3], 5]) {
      assert.throws(() => decodeRecordAnnotations(bytes, 0), (error) => {
        assert.ok(error instanceof OptionError, `${String(bytes)} threw ${error}`);
        assert.match(error.message, /^bytes must be one record's annotation channel, got /u);
        return true;
      });
    }
    // A real slice still decodes, including the Buffer subclass the reader hands it.
    assert.equal(decodeRecordAnnotations(new Uint8Array(4), 0).malformed, 0);
    assert.equal(decodeRecordAnnotations(Buffer.alloc(4), 0).malformed, 0);
    assert.equal(decodeRecordAnnotations(new Int8Array(4), 0).malformed, 0);

    /*
      And the views `ArrayBuffer.isView` is true of that are not views of bytes. A typed array
      of wider elements has both the index accessor and the `subarray` the loop uses, so it
      does not fail — it decodes the wrong thing and says nothing is wrong with it:

          decodeRecordAnnotations(new Float64Array(2), 0)
          { recordStart: null, annotations: [], malformed: 0, ... }

      Sixteen bytes of annotation channel read as two doubles, reported as a record that
      carries nothing — which is what this says about a record that really is empty.
    */
    for (const view of [new DataView(new ArrayBuffer(8)), new Float64Array(2), new Uint16Array(4)]) {
      assert.throws(() => decodeRecordAnnotations(view, 0), (error) => {
        assert.ok(error instanceof OptionError, `${view.constructor.name} threw ${error}`);
        assert.match(error.message, /^bytes is a \w+, which is a view of an ArrayBuffer but not of bytes\./u);
        return true;
      }, `${view.constructor.name} was accepted`);
    }

    /*
      And the second argument, which this function does not read — it writes it. `recordIndex`
      is copied onto every `Annotation` produced, and `Annotation` declares it a number, so
      whatever was passed came back out in the event list:

          decodeRecordAnnotations(bytes, 'x').annotations[0].recordIndex   // 'x'
          decodeRecordAnnotations(bytes).annotations[0].recordIndex        // absent

      The second is the ordinary mistake: the page shows this beside `annotationBytes(batch,
      recordOffset, signal)` and the two take their record different ways. It produced events
      with the field missing, which is what `record_index` in annotations.csv is written from.
    */
    const tal = Buffer.from('+0\u0014\u0014\0+1.5\u0014\u0014Spindle\u0014\0', 'binary');
    assert.equal(decodeRecordAnnotations(tal, 3).annotations[0].recordIndex, 3);
    // The largest position a double can tell from its neighbour is still a position.
    assert.equal(decodeRecordAnnotations(tal, 2 ** 53 - 1).annotations[0].recordIndex, 2 ** 53 - 1);
    /*
      And past that it is not one. `Number.isInteger` is true of 1e300 and of 2^53 + 2, and
      neither names a record even in principle: past 2^53 a double cannot tell one whole
      number from the next. The value was written onto every event and into `record_index`,
      where a join reads it, as `1e+300` — not even the shape the rest of that column holds.
    */
    for (const index of ['x', -5, 1.5, null, undefined, NaN, 2 ** 53, 2 ** 53 + 2, 1e300, Infinity]) {
      assert.throws(() => decodeRecordAnnotations(tal, index), (error) => {
        assert.ok(error instanceof OptionError, `${String(index)} threw ${error}`);
        assert.match(error.message, /^recordIndex must be the record's whole-number position/u);
        return true;
      }, `accepted ${String(index)}`);
    }
  });

  it('refuses header bytes that are not bytes, without blaming the recording', async () => {
    /*
      The api page offers `parseHeader` on its own, so it is reached by a caller holding bytes
      they read themselves — and it took whatever it was handed. A number or a plain object
      came back as Node's `TypeError: bytes.subarray is not a function`, naming a method the
      caller never called, which is the failure `decodeRecordAnnotations` was given a check
      for three tests up.

      A string was worse, because a string has a `length`. It reached the short-header branch
      and came back as a verdict on the file:

          parseHeader(headerAsText, 4_000_000)
          EdfError FILE_TOO_SMALL: An EDF header alone needs 256 bytes, but only 11 of this
          4,000,000-byte file reached the parser.

      `FILE_TOO_SMALL` is the code a script matches to quarantine a truncated recording, and
      here it was raised about one nobody had read. "It is the call that is wrong, not the
      recording", as `readRecords` puts it.
    */
    const { parseHeader, OptionError } = await import('../dist/index.js');
    /*
      And the two views `ArrayBuffer.isView` is true of that are not views of bytes, which
      0.8.74 read it as meaning. A `DataView` — what a caller reading a header by hand with
      `getUint8` holds — has neither `subarray` nor `length`, so it reached the same
      `TypeError: bytes.subarray is not a function` this check exists to remove; and a
      `Float64Array` has a `length` in *elements*, so a hundred-element view of 800 bytes came
      back as `FILE_TOO_SMALL: only 100 of this 4,000,000-byte file reached the parser`.
    */
    const ab = new ArrayBuffer(800);
    for (const view of [new DataView(ab), new Float64Array(ab), new Uint16Array(ab), new Int32Array(ab)]) {
      assert.throws(() => parseHeader(view, 4_000_000), (error) => {
        assert.ok(error instanceof OptionError, `${view.constructor.name} threw ${error}`);
        assert.match(error.message, /^buf is a \w+, which is a view of an ArrayBuffer but not of bytes\./u);
        // Named, not dumped: a hundred doubles handed back is the caller's own data.
        assert.ok(error.message.length < 260, error.message);
        return true;
      }, `${view.constructor.name} was accepted`);
    }
    // Every view that really is one byte an element still parses.
    const real = await readFile(fixture('tiny.edf'));
    for (const view of [real, new Uint8Array(real), new Int8Array(new Uint8Array(real).buffer)]) {
      assert.equal(parseHeader(view, real.length).recordCount, 2, view.constructor.name);
    }

    for (const buf of [undefined, null, 42, 'a string of header text', {}, [1, 2, 3]]) {
      assert.throws(() => parseHeader(buf, 4_000_000), (error) => {
        assert.ok(error instanceof OptionError, `${String(buf)} threw ${error}`);
        assert.match(error.message, /^buf must be the header block as bytes, got /u);
        return true;
      });
    }
    // Bytes that really are short still get the verdict on the file, which is about the file.
    assert.throws(() => parseHeader(new Uint8Array(100), 4_000_000), (error) => {
      assert.equal(error.code, 'FILE_TOO_SMALL');
      return true;
    });
    // And a real header block still parses, through both of the views a caller might hold.
    const bytes = await readFile(fixture('tiny.edf'));
    assert.equal(parseHeader(bytes, bytes.length).recordCount, 2);
    assert.equal(parseHeader(new Uint8Array(bytes), bytes.length).recordCount, 2);
  });

  it('refuses a file size that is not one, rather than deriving NaN from it', async () => {
    /*
      Every count `parseHeader` reports about the data comes out of its second argument, and
      nothing asked what it was. Omitted — which is how a JavaScript caller writes a call
      whose neighbours take one argument — the arithmetic ran on `undefined`:

          parseHeader(bytes).recordCount   // NaN
          "The header declares 2 data records but the file contains NaN. Only the NaN
           records that are present can be converted."

      A header object claiming NaN records and a warning saying NaN out loud, with no error;
      and `recordCount * recordDuration` is NaN from there on. `null` became a TypeError from
      inside the number formatter at 0.8.5, when these counts started being grouped.
    */
    const { parseHeader, OptionError } = await import('../dist/index.js');
    const bytes = await readFile(fixture('tiny.edf'));
    /*
      A whole number of them, too, which that check did not ask for. A file has an integer
      number of bytes and every count here divides by a record length in bytes, so a fraction
      survived the division and came out in the warnings as a fact about the recording:

          parseHeader(bytes, 848.5)   "0.5 bytes after the last complete data record were
                                       ignored."
          parseHeader(bytes, 900.25)  "The header declares 2 data records but the file
                                       contains 3." and "12.25 bytes ... were ignored."

      Three quarters of a byte, under TRAILING_BYTES — the code a script matches to decide a
      recording was truncated.
    */
    for (const size of [undefined, null, NaN, Infinity, -5, '848', {}, 848.5, 900.25, 1.5]) {
      assert.throws(() => parseHeader(bytes, size), (error) => {
        assert.ok(error instanceof OptionError, `${String(size)} threw ${error}`);
        assert.match(error.message, /^fileSize must be the number of bytes in the file, got /u);
        return true;
      });
    }
    // And the real size still parses, which is the only thing EdfFile.open ever passes.
    assert.equal(parseHeader(bytes, bytes.length).recordCount, 2);
  });

  it('says which of the two is short when a header will not fit', async () => {
    /*
      `parseHeader` takes the header block and the size of the file it came out of, and the
      two do not have to agree — `EdfFile.open` reads 256 bytes before anything else, so they
      agree there, and a library caller holding both is where they part. Quoting the file size
      either way produced a sentence that refutes itself:

          parseHeader(new Uint8Array(100), 5000)
          File is 5,000 bytes; an EDF header alone needs at least 256.

      5,000 is not less than 256, and the number the reader is handed to check against the
      file is the one that is fine. The FILE_TOO_SMALL raised fifty lines further down was
      fixed for exactly this and its comment describes this one; this is that fix arriving.
    */
    const { parseHeader } = await import('../dist/index.js');

    assert.throws(() => parseHeader(new Uint8Array(100), 100), (error) => {
      assert.equal(error.code, 'FILE_TOO_SMALL');
      assert.match(error.message, /^File is 100 bytes; an EDF header alone needs at least 256\.$/u);
      assert.match(error.hint, /truncated, or is not an EDF or BDF recording/u);
      return true;
    });

    assert.throws(() => parseHeader(new Uint8Array(100), 5000), (error) => {
      assert.equal(error.code, 'FILE_TOO_SMALL');
      assert.match(error.message, /only 100 of this 5,000-byte file reached the parser/u);
      assert.doesNotMatch(error.message, /File is 5,000 bytes/u, 'the file is not the short one');
      assert.match(error.hint, /fewer bytes than the header it was asked to read/u);
      return true;
    });
  });

  it('refuses a file that is not EDF at all', async () => {
    await assert.rejects(
      () => EdfFile.open(fileURLToPath(import.meta.url)),
      (error) => error instanceof EdfError,
    );
  });

  it('reports a recording it is not allowed to read as one it cannot read', async (t) => {
    /*
      `stat` needs the parent directory searchable and says nothing about the file's own mode,
      so a recording with no read permission passed it and failed at the open two lines later,
      which was not wrapped. It escaped as Node's own error: the CLI printed
      `error: EACCES: permission denied, open '...'` where a missing file prints `Cannot read
      "...": no such file`, and the library threw a plain Error whose `code` was `EACCES`.

      api.md says `UNREADABLE` covers "a permission failure" and to branch on `code`, never on
      the message — which for the commonest permission failure there is fell through to the
      consumer's generic handler.
    */
    const dir = await mkdtemp(path.join(tmpdir(), 'edf2csv-noread-'));
    temporaries.push(dir);
    const denied = path.join(dir, 'denied.edf');
    await copyFile(fixture('annotations.edf'), denied);
    await chmod(denied, 0o000);

    // Root reads a mode-000 file regardless, so there would be nothing to assert — and a
    // return is reported as a pass, which is the one thing a check that did not run must not
    // do. Skipped instead, so a suite run as root says so rather than counting this among
    // the tests that held.
    const readable = await EdfFile.open(denied).then(
      (file) => file.close().then(() => true),
      () => false,
    );
    if (readable) {
      t.skip('this user reads a mode-000 file, so there is no permission failure to report');
      await chmod(denied, 0o644);
      return;
    }

    await assert.rejects(() => EdfFile.open(denied), (error) => {
      assert.ok(error instanceof EdfError, `${error.name}: not an EdfError`);
      assert.equal(error.code, 'UNREADABLE');
      assert.match(error.message, /Cannot read .*: permission denied/u);
      return true;
    });

    // Restored so the temporary directory can be removed on the way out.
    await chmod(denied, 0o644);
  });

  it('refuses the two headers whose refusals nothing had ever asked for', async () => {
    /*
      `INVALID_SIGNAL_COUNT` and `INVALID_RECORD_DURATION` are two of the eight fatal errors.
      Both are named in the exported union, both have a section in warnings-and-errors.md
      quoting the exact line they print, and neither had ever been raised by anything in this
      suite — the only occurrence of either name under test/ was the docs cross-check, which
      reads the pages and confirms a code documented somewhere is documented everywhere. That
      is a check on prose. Nothing had ever handed the parser a header that produces one.

      Which is measurable rather than a worry: weaken both guards — `signalCount < 0` and
      `!(recordDuration >= 0)`, the off-by-one either would be written as — and all 384 tests
      still pass. What gets through then is not caught further down so much as mislabelled. A
      record duration of zero makes every rate in the file `samples / 0`, and the run ends on

          error: --start 0s is at or past the end of this 0s recording.

      naming an option the command line never carried, about a recording whose real problem is
      four bytes in its header.
    */
    const { parseHeader } = await import('../dist/index.js');
    const { writeEdf, buildTal } = await import('./fixtures/edf-writer.mjs');
    const scratch = await mkdtemp(path.join(tmpdir(), 'edf2csv-refusals-'));
    temporaries.push(scratch);
    const source = path.join(scratch, 'one.edf');
    writeEdf({
      path: source,
      numRecords: 1,
      recordDuration: 1,
      signals: [
        { label: 'ch1', dimension: 'uV', physMin: -100, physMax: 100, digMin: -1000,
          digMax: 1000, samplesPerRecord: 2, gen: () => 500 },
      ],
    });
    const original = await readFile(source);

    // The last twelve bytes of the fixed header: duration of a data record, then the
    // number of signals. Same layout the parser reads them from.
    const RECORD_DURATION = [244, 8];
    const SIGNAL_COUNT = [252, 4];
    const patched = ([at, width], field) => {
      const bytes = Buffer.from(original);
      bytes.write(field.padEnd(width).slice(0, width), at, 'latin1');
      return bytes;
    };

    for (const [at, field, code, message] of [
      [SIGNAL_COUNT, '0', 'INVALID_SIGNAL_COUNT', 'Header declares 0 signals; expected at least 1.'],
      [SIGNAL_COUNT, '-1', 'INVALID_SIGNAL_COUNT', 'Header declares -1 signals; expected at least 1.'],
      [RECORD_DURATION, '0', 'INVALID_RECORD_DURATION',
        'Header declares a data record duration of 0s; expected a positive number.'],
      [RECORD_DURATION, '-1', 'INVALID_RECORD_DURATION',
        'Header declares a data record duration of -1s; expected a positive number.'],
      [RECORD_DURATION, '-0.001', 'INVALID_RECORD_DURATION',
        'Header declares a data record duration of -0.001s; expected a positive number.'],
    ]) {
      assert.throws(
        () => parseHeader(patched(at, field), original.length),
        (error) => error.code === code && error.message === message,
        `"${field}" at ${at[0]} was accepted, or refused in other words`,
      );
    }

    // But not called damage where EDF+ asks for the zero itself, in a file of annotations alone.
    const scoring = path.join(scratch, 'scoring.edf');
    writeEdf({ path: scoring, numRecords: 1, recordDuration: 0, talsForRecord: () => buildTal(0, []),
      signals: [{ label: 'EDF Annotations', dimension: '', physMin: -1, physMax: 1, digMin: -32768,
        digMax: 32767, samplesPerRecord: 30, annotations: true }] });
    for (const [bytes, sound] of [[await readFile(scoring), true], [patched(RECORD_DURATION, '0'), false]]) {
      assert.throws(() => parseHeader(bytes, bytes.length), (error) => /nothing is wrong/u.test(error.hint) === sound);
    }

    // And the smallest header either guard permits is still read: one signal, one second.
    const { header } = parseHeader(original, original.length);
    assert.equal(header.signals.length, 1);
    assert.equal(header.recordDuration, 1);
  });
});

describe('digital to physical conversion', () => {
  it('maps the calibration points exactly', async () => {
    const file = await load('tiny.edf');
    const signal = file.dataSignals[0]; // -100..100 uV over -1000..1000
    const scale = makeScaler(signal);
    assert.equal(scale(-1000), -100);
    assert.equal(scale(1000), 100);
    assert.equal(scale(0), 0);
    assert.equal(scale(1), 0.1);
  });

  it('refuses a sample that is not a number, rather than adding it to the offset', async () => {
    /*
      The arithmetic is `gain * (offset + digital)`, and `+` on a string concatenates. A sample
      arriving as text — from `JSON.parse` of a stored record, a CSV read back, a form field —
      was pasted onto the offset instead of added to it:

          scale(42)     // 5.1892551892551895
          scale('42')   // 0.06617826617826618   offset 0.5, so 0.5 + '42' is '0.542'
          scale(null)   // the value for digital 0
          scale(true)   // the value for digital 1

      Each is a physical value this channel could really have recorded: in range, in the right
      unit, to the right precision, and wrong by a factor of seventy-eight.

      The two arrangements disagreed about it as well. `(digital - digitalMin) * gain +
      physicalMin` — the fallback for a header whose offset overflows — coerces where this
      concatenates, so the same string came back correct there.
    */
    const file = await load('annotations.edf');
    const signal = file.dataSignals[0];
    const wrong = ['42', '0', '1e3', true, null, undefined, [42], {}];
    // The second shape is a calibration whose offset overflows, which is what sends the other
    // arrangement down the fallback: both take the same argument and both now ask the same of it.
    const overflowing = {
      ...signal, digitalMin: 0, digitalMax: 1e300, physicalMin: 1e308 - 1.6e292, physicalMax: 1e308,
    };
    for (const shape of [signal, overflowing]) {
      const scale = makeScaler(shape);
      assert.ok(Number.isFinite(scale(42)), 'an ordinary sample still scales');
      for (const value of wrong) {
        assert.throws(
          () => scale(value),
          (error) => {
            assert.equal(error.name, 'OptionError', `${String(value)}: ${error}`);
            assert.match(error.message, /^A scaler takes one digital sample, got /u);
            return true;
          },
          `accepted ${JSON.stringify(value) ?? String(value)}`,
        );
      }
    }
  });

  it('is correctly rounded where the naive formula loses bits', async () => {
    // A +/-800 uV channel over a 12-bit range: the exact value for digital 0 is
    // 800/4095. Computing it as (d - digMin) * gain + physMin cancels away the low
    // bits and yields ...467 instead.
    const file = await load('quirky-labels.edf');
    const scale = makeScaler(file.dataSignals[0]);
    assert.equal(scale(0), 0.19536019536019536);
  });

  it('yields NaN when the digital range is degenerate, rather than inventing a value', async () => {
    // The header gives one calibration point twice, so there is no mapping and no
    // physical value to report. Returning the physical minimum would fill the column
    // with numbers that look like a flat recording to whoever opens the CSV next.
    const file = await load('degenerate-range.edf');
    const scale = makeScaler(file.dataSignals[0]);
    assert.ok(Number.isNaN(scale(0)));
    assert.ok(Number.isNaN(scale(123)));
  });

  it('still scales the channel beside a degenerate one', async () => {
    const file = await load('degenerate-range.edf');
    const ok = file.dataSignals.find((s) => s.label === 'ok');
    const scale = makeScaler(ok);
    assert.ok(Number.isFinite(scale(0)), 'a valid channel must be unaffected');
  });

  it('honours an inverted physical range rather than silently correcting it', async () => {
    const file = await load('quirky-labels.edf');
    const inverted = file.dataSignals.find((s) => s.label === 'inverted');
    const scale = makeScaler(inverted);
    assert.equal(scale(-1000), 100);
    assert.equal(scale(1000), -100);
  });

  it('chooses enough decimals to keep adjacent digital codes distinct', async () => {
    const file = await load('tiny.edf');
    const [uv, mv] = file.dataSignals;
    assert.equal(decimalsForSignal(uv), 3); // step 0.1
    assert.equal(decimalsForSignal(mv), 5); // step 0.001
  });

  it('agrees with itself about whether a channel hit the ceiling', async () => {
    /*
      Two functions and one formula. `decimalsForSignal` works out how many places a step needs
      and clamps it; `decimalsAreClamped` answers whether that clamp happened, and it worked the
      number out again with its own copy of `Math.ceil(-Math.log10(step)) + 2`.

      Their only job is to give the same answer, and nothing compared them. Change either `+ 2`
      and they part at the boundary — a channel whose precision really was capped is reported as
      not capped, VALUE_RESOLUTION goes unraised, and its codes print indistinguishable in
      silence, which is the exact thing that warning exists to say. Reachable, too: the ceiling
      is a hundred places, and an eight-character physical bound reaches it at `1e-99`.

      Asked without knowing the formula: `decimalsForSignal` takes the ceiling as an argument, so
      handing it one nothing can reach gives the unclamped answer, and "was it clamped" is
      whether the two differ.
    */
    const { decimalsAreClamped } = await import('../dist/edf/scale.js');
    const signal = (physicalMax) => ({
      index: 0, label: 'x', digitalMin: -1, digitalMax: 0, physicalMin: 0, physicalMax,
    });
    const cappedByTheCeiling = (s) =>
      decimalsForSignal(s, Number.MAX_SAFE_INTEGER) > decimalsForSignal(s);

    // Across the whole range a step can take, including both sides of the boundary.
    for (const exponent of [1, 0, -1, -3, -20, -96, -97, -98, -99, -100, -200, -300]) {
      const s = signal(10 ** exponent);
      assert.equal(
        decimalsAreClamped(s),
        cappedByTheCeiling(s),
        `a step of 1e${exponent} needs ${decimalsForSignal(s, Number.MAX_SAFE_INTEGER)} places`,
      );
    }

    // The boundary itself, named: a hundred places is the ceiling, so needing exactly a
    // hundred is not clamped and needing one more is.
    assert.equal(decimalsForSignal(signal(1e-98)), 100);
    assert.equal(decimalsAreClamped(signal(1e-98)), false);
    assert.equal(decimalsForSignal(signal(1e-99)), 100);
    assert.equal(decimalsAreClamped(signal(1e-99)), true);

    // And a channel with no step at all is neither: both decline it the same way.
    const flat = { index: 0, label: 'x', digitalMin: 5, digitalMax: 5, physicalMin: 0, physicalMax: 1 };
    assert.equal(decimalsForSignal(flat), 3);
    assert.equal(decimalsAreClamped(flat), false);
  });
});

describe('reading samples', () => {
  it('returns the digital values that were written', async () => {
    const file = await load('tiny.edf');
    const signal = file.dataSignals[0];
    const batches = [];
    for await (const batch of file.readRecords()) {
      for (let r = 0; r < batch.recordCount; r++) {
        for (let i = 0; i < signal.samplesPerRecord; i++) {
          batches.push(file.sampleAt(batch, r, signal, i));
        }
      }
    }
    // The fixture writes digital value === global sample index.
    assert.deepEqual(batches, Array.from({ length: 20 }, (_, i) => i));
  });

  it('produces the same samples no matter how small the read chunks are', async () => {
    const file = await load('mixed-rates.edf');
    const signal = file.dataSignals[0];
    const readAll = async (chunkBytes) => {
      const out = [];
      for await (const batch of file.readRecords({ chunkBytes })) {
        for (let r = 0; r < batch.recordCount; r++) {
          for (let i = 0; i < signal.samplesPerRecord; i++) out.push(file.sampleAt(batch, r, signal, i));
        }
      }
      return out;
    };
    assert.deepEqual(await readAll(1), await readAll(1 << 20));
  });

  it('names the option when chunkBytes is not a number of bytes', async () => {
    /*
      `chunkBytes: NaN` came back as `RangeError: The value of "size" is out of range` from
      inside Node's Buffer.alloc, with no mention of the option that caused it — while a
      fractional startRecord gets a typed error naming the field. Every other option here
      is checked; this one reached the allocator.

      An `OptionError` since 0.8.28, not an `EdfError`. Both of these are the caller's
      argument rather than the file's header, and they were coded `UNREADABLE` and
      `BAD_HEADER_FIELD` — "the file could not be read" and "a field that should contain a
      number doesn't" — so a script branching on either blamed the recording for its own bug.
    */
    const file = await load('tiny.edf');
    for (const value of [Number.NaN, 0, -5, Number.POSITIVE_INFINITY]) {
      await assert.rejects(
        async () => {
          for await (const unused of file.readRecords({ chunkBytes: value })) break;
        },
        (error) => {
          assert.equal(error.constructor.name, 'OptionError');
          assert.equal(error.code, undefined, 'a recording code would blame the recording');
          assert.match(error.message, /chunkBytes must be a positive number of bytes/u);
          return true;
        },
        `chunkBytes: ${value}`,
      );
    }
    // And the API reference, which went on calling it an `EdfError` after 0.8.28.
    const api = (await readFile(new URL('../website/content/api.md', import.meta.url), 'utf8')).replace(/\s+/gu, ' ');
    assert.doesNotMatch(api, /is an `EdfError` naming the option/u, 'api.md says a bad chunkBytes is an EdfError');

    /*
      And the bag the three arrive in, which nothing looked at. The default `= {}` covers
      `undefined` and nothing else, and every read is `options.startRecord` — so a value that
      is not an object had its properties read off it and came back undefined, which is how a
      caller says they are not passing one:

          file.readRecords(42)     // every record, as though no options were given
          file.readRecords(null)   // TypeError: Cannot read properties of null

      Reading the whole file is a plausible answer, and the first two got it in silence.
      `resolveRange` was given this same check on its own bag in 0.8.75.
    */
    for (const bag of [42, 'x', null, true]) {
      await assert.rejects(
        async () => {
          for await (const unused of file.readRecords(bag)) break;
        },
        (error) => {
          assert.equal(error.constructor.name, 'OptionError', `${String(bag)} threw ${error}`);
          assert.match(error.message, /^readRecords: options must be an object, got /u);
          return true;
        },
        `options: ${String(bag)}`,
      );
    }

    // A budget below one record still reads one record, which is what the docs promise.
    let records = 0;
    for await (const batch of file.readRecords({ chunkBytes: 1 })) records += batch.recordCount;
    assert.equal(records, 2);
    // And no bag at all still reads them all.
    let every = 0;
    for await (const batch of file.readRecords()) every += batch.recordCount;
    assert.equal(every, 2);
    await file.close();
  });

  it('hands out views of one reused buffer, which is what the API reference says', async () => {
    /*
      api.md calls this the one contract that fails silently if you get it wrong, so the
      shape of it is worth pinning rather than describing. It also used to describe it
      loosely — "kept[0], kept[1] and kept[2] are all identical" — and the obvious test for
      that, object identity, returns false, which would talk a reader out of believing a
      warning that is true.
    */
    const file = await load('long-stream.edf');
    const kept = [];
    const copies = [];
    // 400 records of 512 bytes in 4608-byte batches: 44 full ones and a 2048-byte tail,
    // which is the arrangement the reference describes and the one that misleads.
    for await (const batch of file.readRecords({ chunkBytes: 5000 })) {
      kept.push(batch.data);
      copies.push(new Uint8Array(batch.data));
    }
    assert.ok(kept.length >= 3, `expected several batches, got ${kept.length}`);

    // Distinct objects, one buffer. Both halves of that matter to a caller.
    assert.notEqual(kept[0], kept[1], 'each iteration hands out its own view');
    assert.ok(
      kept.every((view) => view.buffer === kept[0].buffer && view.byteOffset === 0),
      'and every one of them looks at the same memory from the same place',
    );

    // The last batch is short, so what an early view shows afterwards is a seam: the last
    // batch's bytes for as far as they go, the previous batch's beyond that.
    const last = kept.at(-1);
    assert.ok(last.length < kept[0].length, 'the final batch is a partial one');
    assert.deepEqual(
      [...kept[0].subarray(0, last.length)],
      [...copies.at(-1)],
      'the head of a stale view is the last batch',
    );
    assert.deepEqual(
      [...kept[0].subarray(last.length)],
      [...copies.at(-2).subarray(last.length)],
      'and its tail is still the one before',
    );

    // Which is exactly what copying avoids, and why the reference tells you to copy.
    assert.notDeepEqual([...kept[0]], [...copies[0]]);
    await file.close();
  });
});

describe('BDF (BioSemi 24-bit)', () => {
  it('recognises the format from its version bytes', async () => {
    const file = await load('biosemi.bdf');
    assert.equal(file.header.isBdf, true);
    assert.equal(file.header.bytesPerSample, 3);
    assert.equal(file.header.signalCount, 2);
  });

  it('sizes data records by three bytes per sample', async () => {
    const file = await load('biosemi.bdf');
    // 2 signals * 8 samples * 3 bytes
    assert.equal(file.header.recordBytes, 48);
    assert.equal(file.recordCount, 2);
  });

  it('decodes 24-bit samples, including values no 16-bit field could hold', async () => {
    const file = await load('biosemi.bdf');
    const signal = file.dataSignals[1];
    const batch = (await file.readRecords().next()).value;
    const digital = [0, 1, 2, 3].map((i) => file.sampleAt(batch, 0, signal, i));
    assert.deepEqual(digital, [0, -1000000, -2000000, -3000000]);
    assert.ok(digital[3] < -32768, 'a 16-bit reader could not represent this sample');
  });

  it('understands BDF+ markers, which are spelled differently from EDF+', async () => {
    const file = await load('biosemi-plus.bdf');
    // The reserved field says "BDF+D" and the channel is "BDF Annotations".
    assert.equal(file.header.isBdf, true);
    assert.equal(file.header.isEdfPlus, true);
    assert.equal(file.header.continuity, 'EDF+D', 'normalised to a single continuity marker');
    assert.equal(file.annotationSignals.length, 1);
    assert.equal(file.dataSignals.length, 1);
  });

  it('recovers gaps and annotations from a discontinuous BDF+ file', async () => {
    const file = await load('biosemi-plus.bdf');
    const { annotations, recordStarts } = await file.readAnnotations();
    assert.deepEqual([...recordStarts], [0, 1, 20]);
    assert.deepEqual(annotations.map((a) => [a.onset, a.duration, a.text]), [[1.5, 0.25, 'Blink']]);
  });

  it('sign-extends negative 24-bit samples correctly', async () => {
    const file = await load('biosemi.bdf');
    const scale = makeScaler(file.dataSignals[1]);
    // -1000000 digital over a -8388608..8388607 range mapped to -262144..262144 uV
    assert.ok(scale(-1000000) < 0, 'must stay negative, not wrap to a huge positive');
    assert.ok(Math.abs(scale(-1000000) - -31249.9862) < 1e-3);
  });
});

describe('record bounds', () => {
  // A fractional index went straight into `headerBytes + record * recordBytes`, so
  // reading from 1.5 began half a record in and decoded every sample from the wrong
  // offset — returning channel 2's values under channel 1's signal, with no error.
  it('rejects a fractional record index rather than reading from mid-record', async () => {
    /*
      As an `OptionError` since 0.8.28. It was an `EdfError` coded `BAD_HEADER_FIELD` — which
      the reference defines as "a field that should contain a number doesn't", about the
      file's header — for a number the caller passed, so a script branching on that code to
      report a corrupt recording blamed the recording for its own bug.
    */
    const { OptionError } = await import('../dist/index.js');
    const file = await load('tiny.edf');
    for (const options of [{ startRecord: 1.5 }, { endRecord: 0.5 }, { startRecord: '1' }]) {
      await assert.rejects(
        async () => {
          for await (const _ of file.readRecords(options)) break;
        },
        (error) => {
          assert.ok(error instanceof OptionError, `${JSON.stringify(options)} threw ${error}`);
          assert.equal(error.code, undefined, 'a recording code would blame the recording');
          assert.match(error.message, /whole record index/u);
          return true;
        },
        `should reject ${JSON.stringify(options)}`,
      );
    }
  });

  it('still clamps whole-number bounds that fall outside the file', async () => {
    const file = await load('tiny.edf');
    const read = async (options) => {
      let n = 0;
      for await (const batch of file.readRecords(options)) n += batch.recordCount;
      return n;
    };
    assert.equal(await read({ startRecord: -5 }), file.recordCount);
    assert.equal(await read({ endRecord: 99999 }), file.recordCount);
    assert.equal(await read({ startRecord: 1, endRecord: 1 }), 0);
  });
});

describe('EDF+ annotations', () => {
  it('decodes onset, duration and text', async () => {
    const file = await load('annotations.edf');
    const { annotations } = await file.readAnnotations();
    assert.deepEqual(
      annotations.map((a) => [a.onset, a.duration, a.text]),
      [
        [0.5, 1, 'Sleep stage W'],
        [1.25, null, 'Lights off'],
        [2, 0.5, 'Seizure onset'],
      ],
    );
  });

  it('keeps the bytes an annotation holds, whichever encoding wrote them', async () => {
    /*
      EDF+ says the annotation channel holds UTF-8, and this decoded it as UTF-8 and took what
      came back. What comes back for bytes that are not UTF-8 is U+FFFD, one per malformed
      sequence — so an event a recorder described `café` in latin1, which most of the older
      ones write, was exported as `caf\uFFFD`: a character the file does not contain, in a text
      column of a tool whose whole claim is that it does not invent one. Exit 0, no warning.

      The same byte in a channel label comes out `é`, because header text goes through
      `decodeLatin1`, whose point is that every byte becomes the code point of the same value.
      Two encodings for free text out of one file, differing only on the side that can invent.

      Decided rather than guessed: bytes that decode as UTF-8 are UTF-8 — including a genuine
      U+FFFD, which is `EF BF BD` and valid — and bytes that do not are read the way the rest
      of the parser reads bytes.
    */
    const { decodeRecordAnnotations } = await import('../dist/index.js');
    const T = String.fromCharCode(20);
    const Z = String.fromCharCode(0);
    const tal = (textBytes) =>
      Buffer.concat([
        Buffer.from(`+0${T}${T}${Z}+1${T}`, 'latin1'),
        Buffer.from(textBytes),
        Buffer.from(`${T}${Z}`, 'latin1'),
      ]);
    const only = (bytes) => decodeRecordAnnotations(tal(bytes), 0).annotations[0];

    // latin1: one byte per character, and 0xE9 is é.
    assert.equal(only(Buffer.from('café', 'latin1')).text, 'café');
    assert.equal(only(Buffer.from([0x53, 0xf6, 0x76, 0x6e])).text, 'Sövn');

    // utf-8 still decodes as utf-8, which is what the specification asks for.
    assert.equal(only(Buffer.from('café', 'utf8')).text, 'café');
    assert.equal(only(Buffer.from('δείγμα', 'utf8')).text, 'δείγμα');
    assert.equal(only(Buffer.from('スリープ', 'utf8')).text, 'スリープ');

    // And a replacement character the file really holds is left where it is.
    assert.equal(only(Buffer.from('a\uFFFDb', 'utf8')).text, 'a\uFFFDb');

    // Nothing anywhere comes back as a replacement character the file did not write.
    for (const bytes of [
      Buffer.from([0xe9]), Buffer.from([0x80]), Buffer.from([0xff, 0xfe]),
      Buffer.from([0x41, 0xc3]), Buffer.from([0xed, 0xa0, 0x80]),
    ]) {
      const text = only(bytes).text;
      assert.ok(!text.includes('\uFFFD'), `${[...bytes].join(' ')} decoded to ${JSON.stringify(text)}`);
      assert.equal(text.length, bytes.length, 'latin1 is one character per byte');
    }
  });

  it('decodes every byte as latin1 the way Buffer does, all 256 of them', async () => {
    /*
      `decodeLatin1` says of itself: "Verified byte-for-byte against `Buffer.toString('latin1')`
      across all 256 values." Nothing verified it. The nearest test took five hand-picked byte
      strings through the annotation decoder and asked that no U+FFFD appeared and that the
      character count matched the byte count — which a decoder mapping 0x80-0x9F the
      windows-1252 way would pass, since those are one character each too.

      That is the exact mapping the function's own comment names as the risk: the WHATWG
      Encoding Standard lists `latin1` as a label for windows-1252, which is not an identity
      map over 0x80-0x9F, and the loop here exists so the identity holds by construction rather
      than by whichever behaviour a runtime happens to give the label. A claim that the property
      was checked, over a property nothing checked.
    */
    const { decodeLatin1 } = await import('../dist/edf/bytes.js');
    const all = Uint8Array.from({ length: 256 }, (_, i) => i);
    assert.equal(decodeLatin1(all), Buffer.from(all).toString('latin1'));
    for (let byte = 0; byte < 256; byte++) {
      assert.equal(
        decodeLatin1(Uint8Array.of(byte)).codePointAt(0),
        byte,
        `byte ${byte} is not the code point of the same value`,
      );
    }

    // Past the 4096-byte chunk the loop spreads in, so a boundary cannot drop or reorder one.
    const long = Uint8Array.from({ length: 10_000 }, (_, i) => (i * 7) % 256);
    assert.equal(decodeLatin1(long), Buffer.from(long).toString('latin1'));
  });

  it('leaves duration null when the annotation did not specify one', async () => {
    const file = await load('annotations.edf');
    const { annotations } = await file.readAnnotations();
    const lightsOff = annotations.find((a) => a.text === 'Lights off');
    assert.equal(lightsOff.duration, null, 'a missing duration is not the same as zero');
  });

  it('counts a duration it could not read rather than passing it off as absent', async () => {
    /*
      Both came out as `duration: null` and so as the same empty `duration_s` cell, which the
      documentation defines as meaning the file gave no duration. An event written with a
      duration of `abc` was therefore exported as an event that never had one, sitting beside
      a genuine one and indistinguishable from it, with nothing anywhere saying a field had
      been dropped.

      The event is still kept — the onset and the text are perfectly readable, and losing all
      three over one bad field is the wrong trade — but it is counted, and the conversion
      raises ANNOTATION_DECODE_FAILED for the count.
    */
    const { decodeRecordAnnotations } = await import('../dist/index.js');
    const T = String.fromCharCode(0x14);
    const D = String.fromCharCode(0x15);
    const Z = String.fromCharCode(0x00);
    const bytes = (text) => new TextEncoder().encode(text);

    const stated = decodeRecordAnnotations(
      bytes(`+0${T}${T}${Z}+0.25${D}abc${T}bad${T}${Z}+0.5${T}absent${T}${Z}`),
      0,
    );
    assert.equal(stated.unreadableDurations, 1, 'the unreadable one is counted');
    assert.deepEqual(
      stated.annotations.map((a) => [a.text, a.duration]),
      [['bad', null], ['absent', null]],
      'and both are still exported, since only the duration was unreadable',
    );

    // A TAL carrying several texts becomes several rows with the same empty cell, so the
    // count is of rows rather than of TALs.
    const many = decodeRecordAnnotations(bytes(`+1${D}x${T}one${T}two${T}three${T}${Z}`), 0);
    assert.equal(many.annotations.length, 3);
    assert.equal(many.unreadableDurations, 3);

    // Nothing is counted when the file simply said nothing, which is the common case and
    // must stay quiet.
    const quiet = decodeRecordAnnotations(bytes(`+2${T}plain${T}${Z}+3${D}1.5${T}timed${T}${Z}`), 0);
    assert.equal(quiet.unreadableDurations, 0);
    assert.equal(quiet.negativeDurations, 0);
    assert.deepEqual(quiet.annotations.map((a) => a.duration), [null, 1.5]);
  });

  it('reads a duration only where the file wrote a decimal number', async () => {
    /*
      `Number()` reads `0x10` as sixteen, and this took it. An event written
      `+1<0x15>0x10<0x14>Seizure` was exported with a duration_s of 16 — sixteen seconds no
      writer wrote, in the column the documentation defines as the length the file stated,
      exit 0 and nothing said. `0b11` is three the same way, and `0o20` sixteen again.

      The header parser answered this for its own fields in 0.6.104 and its comment lists the
      four other places the same `Number()` had already been narrowed: `--channels #0x2`,
      `--decimals 0o5`, `--jobs 0x10`, and the physical bounds every sample is scaled by. The
      annotation duration is the one it did not reach.

      Unreadable rather than refused: the onset and the text are fine, and the parser already
      has a way to say a duration was stated and could not be read.
    */
    const { decodeRecordAnnotations } = await import('../dist/index.js');
    const T = String.fromCharCode(0x14);
    const D = String.fromCharCode(0x15);
    const Z = String.fromCharCode(0x00);
    const bytes = (text) => new TextEncoder().encode(text);

    for (const written of ['0x10', '0b11', '0o20', 'Infinity', '1_0']) {
      const parsed = decodeRecordAnnotations(bytes(`+1${D}${written}${T}event${T}${Z}`), 0);
      assert.deepEqual(
        parsed.annotations.map((a) => a.duration),
        [null],
        `a duration written "${written}" is not a number of seconds`,
      );
      assert.equal(parsed.unreadableDurations, 1, `"${written}" is counted rather than read`);
    }

    // The decimal forms EDF+ does write, including the exponent one the physical bounds use.
    const good = decodeRecordAnnotations(
      bytes(`+1${D}2.5${T}a${T}${Z}+2${D}.5${T}b${T}${Z}+3${D}1e2${T}c${T}${Z}+4${D}-3${T}d${T}${Z}`),
      0,
    );
    assert.deepEqual(good.annotations.map((a) => a.duration), [2.5, 0.5, 100, -3]);
    assert.equal(good.unreadableDurations, 0);
  });

  it('reads a header number only where the header wrote one', async () => {
    /*
      `Number()` accepts a great deal more than EDF writes, and every one of those forms was a
      field this read as a number nobody had put there. A physical maximum of `0x64` came out
      as 100 — printed as `-100 to 100` in the channel table, written to channels.csv as
      `physical_max,100`, and used as the gain every sample on that channel was scaled by. A
      whole calibration invented out of four bytes that are not a decimal number, exit 0, no
      diagnostic anywhere. `0x02` in the signal-count field is a two-channel recording.

      The same mistake as `#0x2` reaching channel 2 through `--channels`, `--decimals 0o5`
      writing five places, and `--jobs 0x10` running sixteen, each of which has its own fix.
      Those were values somebody typed. These are the fields every number in the output is
      computed from.

      What the grammar has to keep is the exponent form: EDF gives a physical bound eight
      characters, and a magnetometer's range does not fit any other way. `1e30` is a header
      this tool has always read and a fixture depends on.
    */
    const { parseHeader } = await import('../dist/index.js');
    const scratch = await mkdtemp(path.join(tmpdir(), 'edf2csv-grammar-'));
    temporaries.push(scratch);
    const { writeEdf } = await import('./fixtures/edf-writer.mjs');
    const source = path.join(scratch, 'plain.edf');
    writeEdf({
      path: source,
      numRecords: 1,
      recordDuration: 1,
      signals: [
        { label: 'ch1', dimension: 'uV', physMin: -100, physMax: 100, digMin: -1000,
          digMax: 1000, samplesPerRecord: 2, gen: () => 500 },
      ],
    });
    const original = await readFile(source);

    // Offsets from the layout at the top of header.ts: one signal, so its physical maximum is
    // 256 + 1 * 112, and the signal count is the last four bytes of the fixed header.
    const patched = (at, field) => {
      const bytes = Buffer.from(original);
      bytes.write(field.padEnd(8).slice(0, at === 252 ? 4 : 8), at, 'latin1');
      return bytes;
    };
    const PHYSICAL_MAX = 256 + 112;
    const SIGNAL_COUNT = 252;

    for (const [at, field, named] of [
      [PHYSICAL_MAX, '0x64', 'physical maximum (signal 0)'],
      [PHYSICAL_MAX, '0b1100100', 'physical maximum (signal 0)'],
      [PHYSICAL_MAX, '0o144', 'physical maximum (signal 0)'],
      [SIGNAL_COUNT, '0x02', 'number of signals'],
      [SIGNAL_COUNT, '0b10', 'number of signals'],
    ]) {
      assert.throws(
        () => parseHeader(patched(at, field), original.length),
        (error) =>
          error.code === 'BAD_HEADER_FIELD' &&
          error.message.includes(named) &&
          error.message.includes('is not a number'),
        `"${field}" at ${at} was read as a number`,
      );
    }

    /*
      The page lists four ways a header field is not a number, and one of them was under test.

      warnings-and-errors gives `BAD_HEADER_FIELD` a section, and it says the code is "raised
      when a numeric field is empty, when its contents don't parse as a finite number, when a
      field that must be a whole number is fractional, or when a signal declares a negative
      sample count". Everything above is the second of those. The other three each have their
      own sentence in the parser, each names the field, and none had ever been produced by
      anything here.
    */
    const RECORD_COUNT = 236;
    const SAMPLES_PER_RECORD = 256 + 216;
    for (const [at, field, expected] of [
      // Blank. Eight spaces is what a writer leaves when it has nothing to put there, and
      // `Number('')` is 0 — a physical maximum of zero, invented from an empty field.
      [PHYSICAL_MAX, '', /Header field "physical maximum \(signal 0\)" is empty\./u],
      // Fractional where the format says whole. Half a data record is not a count of them.
      [RECORD_COUNT, '1.5', /Header field "number of data records" must be a whole number \(found "1\.5"\)/u],
      // A negative sample count, which has its own sentence naming the signal and its label.
      [SAMPLES_PER_RECORD, '-1', /Signal 0 \("ch1"\) declares -1 samples per record\./u],
    ]) {
      assert.throws(
        () => parseHeader(patched(at, field), original.length),
        (error) => {
          assert.equal(error.code, 'BAD_HEADER_FIELD', `${JSON.stringify(field)}: ${error.message}`);
          assert.match(error.message, expected);
          return true;
        },
        `${JSON.stringify(field)} at ${at} was accepted`,
      );
    }

    // And the forms EDF does write are still read, exponent included.
    for (const field of ['100', '+100', '-100', '100.0', '1e30', '1E30', '.5']) {
      const { header } = parseHeader(patched(PHYSICAL_MAX, field), original.length);
      assert.equal(
        header.signals[0].physicalMax,
        Number(field),
        `"${field}" is a physical maximum EDF permits`,
      );
    }
  });

  it('never reads a padded duration field as a zero', async () => {
    /*
      `Number('   ')` is 0, the same rule that makes `Number('')` zero, one step along. So a
      TAL whose duration field held nothing but the writer's padding was exported as an event
      lasting exactly no time — `0.5,0,Spaces for a duration,0` — byte-identical in that
      column to the event below it whose file really did say `0`. An instantaneous event is a
      claim about the recording and no writer made it. Exit 0, no warning, nothing to read
      back that would show the difference.

      The empty field beside it has always been read as "the file stated no duration", and
      padding is that field with fill in it, so it takes the same answer. The genuine zero is
      asserted here too: an empty cell for every duration would satisfy the first half of this
      and lose the events that really are instantaneous.
    */
    const { decodeRecordAnnotations } = await import('../dist/index.js');
    const T = String.fromCharCode(0x14);
    const D = String.fromCharCode(0x15);
    const Z = String.fromCharCode(0x00);
    const bytes = (text) => new TextEncoder().encode(text);

    const padded = decodeRecordAnnotations(
      bytes(
        `+0${T}${T}${Z}` +
          `+0.5${D}   ${T}spaces${T}${Z}` +
          `+0.6${D}\t${T}tab${T}${Z}` +
          `+0.7${D}${T}nothing${T}${Z}` +
          `+0.8${D}0${T}a real zero${T}${Z}` +
          `+0.9${D}  2.5  ${T}padded but readable${T}${Z}`,
      ),
      0,
    );
    assert.deepEqual(
      padded.annotations.map((a) => [a.text, a.duration]),
      [
        ['spaces', null],
        ['tab', null],
        ['nothing', null],
        ['a real zero', 0],
        ['padded but readable', 2.5],
      ],
    );

    // Fill is an absent field, not an unreadable one: `abc` is a value this could not read
    // and is counted, whitespace is the writer filling a field it left empty and is not.
    assert.equal(padded.unreadableDurations, 0);
  });

  it('says when the header has no readable start instant', async () => {
    /*
      EDF gives the start date and time eight characters each and nothing enforces what goes
      in them. `--info` has always echoed the raw fields with "(unparseable)" beside them, but
      nothing was raised: the conversion exited 0, `--strict` passed, and metadata.json
      recorded `start_datetime_local: null` with no note against it — on the field
      output-files points at for turning `time_s` into a wall-clock instant.

      Every other unusable header field reports itself. This was the one that did not.
    */
    const dir = await mkdtemp(path.join(tmpdir(), 'edf2csv-startdate-'));
    temporaries.push(dir);
    const { writeEdf } = await import('./fixtures/edf-writer.mjs');
    const channel = {
      label: 'ch', dimension: 'uV', physMin: -1, physMax: 1, digMin: -1, digMax: 1,
      samplesPerRecord: 2, gen: () => 0,
    };
    const bad = path.join(dir, 'bad.edf');
    writeEdf({
      path: bad, startDate: '32.13.99', startTime: '25.61.61', numRecords: 1,
      recordDuration: 1, signals: [channel],
    });

    const file = await EdfFile.open(bad);
    open.push(file);
    const raised = file.diagnostics.filter((d) => d.code === 'START_TIME_UNREADABLE');
    assert.equal(raised.length, 1, JSON.stringify(codes(file)));
    // The fields come back as the header has them, so the warning can be checked against it.
    assert.match(raised[0].message, /"32\.13\.99"/u, raised[0].message);
    assert.match(raised[0].message, /"25\.61\.61"/u, raised[0].message);
    assert.equal(file.header.startDateTime, null, 'and there really is no instant');

    // A readable header says nothing, or every recording would carry this.
    const fine = await load('tiny.edf');
    assert.ok(!codes(fine).includes('START_TIME_UNREADABLE'), codes(fine).join(', '));
    assert.ok(fine.header.startDateTime instanceof Date);
  });

  it('says when header text will be run by a spreadsheet rather than read', async () => {
    /*
      `=`, `+` and `@` start a formula in Excel and Sheets whatever file the cell came from,
      and all four free-text header fields are written through verbatim into a CSV
      header row and into channels.csv. A channel labelled `=1+1` opens as a column headed 2.

      And `-`, which this left out with the reason written on the warnings page: "a lone `-` is
      a real convention for no unit ... and neither is evaluated unless what follows it parses
      as a formula". That is a condition, and nothing applied it — no field with a leading minus
      was flagged at all, so `-2+3` opened as a column headed 1 and `-A1` as the #NAME? a
      spreadsheet gives an unknown name, both in silence.

      The exception is the case it names, not the character: a lone `-` is left as text by every
      spreadsheet, and a field that is entirely a number reads as that number, which is what the
      header says. Anything else after the minus is arithmetic or a name.
    */
    const dir = await mkdtemp(path.join(tmpdir(), 'edf2csv-formula-'));
    temporaries.push(dir);
    const { writeEdf } = await import('./fixtures/edf-writer.mjs');
    const channel = (label, dimension) => ({
      label, dimension, physMin: -1, physMax: 1, digMin: -1, digMax: 1,
      samplesPerRecord: 2, gen: () => 0,
    });
    const target = path.join(dir, 'formula.edf');
    writeEdf({
      path: target, numRecords: 1, recordDuration: 1,
      signals: [
        channel('=1+1', 'uV'),
        channel('plain', '@lookup'),
        channel('-2+3', 'uV'),
        channel('-A1', 'uV'),
        channel('-100', '-'),
        /*
          The same exception, one sign over, which it did not take. `+100` reads as 100 in
          every spreadsheet — Lotus compatibility converts a leading `+` or `-` to a formula
          only when what follows one parses as a formula — so it says what the header says,
          exactly as `-100` above does. It was warned about anyway, and under --strict that
          difference was an exit code.
        */
        channel('+100', '+1e3'),
        channel('+1+1', 'uV'),
      ],
    });

    const file = await EdfFile.open(target);
    open.push(file);
    const raised = file.diagnostics.filter((d) => d.code === 'FORMULA_LABEL');
    const named = (n) => raised.find((d) => d.message.startsWith(`Signal ${n}'s`));
    assert.match(named(0)?.message ?? '', /label starts with =/u, JSON.stringify(raised));
    assert.match(named(1)?.message ?? '', /unit starts with @/u, JSON.stringify(raised));
    assert.match(named(2)?.message ?? '', /label starts with -/u, JSON.stringify(raised));
    assert.match(named(3)?.message ?? '', /label starts with -/u, JSON.stringify(raised));
    // Signal 4 is `-100` with a unit of `-`: a number reads as that number and a lone dash is
    // text, so neither is a formula and neither is named. Signal 5 is the same pair written
    // with a plus, and takes the same answer.
    assert.equal(named(4), undefined, JSON.stringify(raised));
    assert.equal(named(5), undefined, JSON.stringify(raised));
    // Signal 6 is arithmetic behind the plus, which is what the exception is not for.
    assert.match(named(6)?.message ?? '', /label starts with \+/u, JSON.stringify(raised));
    assert.equal(raised.length, 5, JSON.stringify(codes(file)));
    assert.equal(file.header.signals[0]?.label, '=1+1', 'the field is written through unchanged');
    assert.equal(file.header.signals[4]?.label, '-100', 'and so is the one nothing was said about');
    // The code's published comment names every sign this flags, `-` included, which it left out.
    const doc = /\/\*\*((?:(?!\*\/)[\s\S])*)\*\/\s*\| 'FORMULA_LABEL'/u
      .exec(await readFile(new URL('../src/edf/errors.ts', import.meta.url), 'utf8'));
    for (const sign of ['=', '@', '+', '-']) {
      assert.ok(doc?.[1].includes(`\`${sign}\``), `FORMULA_LABEL's comment omits ${sign}`);
    }
    // So do its copies, which named `=`, `+` and `@` alone, and getting-started the label and unit alone.
    for (const file of ['../src/edf/header.ts', '../website/content/getting-started.md', '../website/content/output-files.md']) {
      const text = (await readFile(new URL(file, import.meta.url), 'utf8')).replace(/\s+/gu, ' ');
      assert.doesNotMatch(text, /`=`, `\+`,? (?:or|and) `@`|label or unit starts with/u, `${file} misstates what FORMULA_LABEL flags`);
    }
    // LibreOffice opens a CSV with "Evaluate formulas" off, since 7.3 (tdf#114878), so it is not one that runs them.
    for (const file of ['../src/edf/header.ts', '../src/convert/run.ts', '../src/edf/errors.ts', './edf.test.js', '../website/content/warnings-and-errors.md']) {
      const text = (await readFile(new URL(file, import.meta.url), 'utf8')).replace(/\s+/gu, ' ');
      assert.doesNotMatch(text, /Excel, LibreOffice and (?:Google )?Sheets/u, `${file} says LibreOffice runs a CSV's formulas`);
    }

    // An ordinary recording never raises it.
    const fine = await load('tiny.edf');
    assert.ok(!codes(fine).includes('FORMULA_LABEL'), codes(fine).join(', '));
  });

  it('does not tell a file holding data that none was written', async () => {
    /*
      "The recording was probably interrupted before any data was written" is right about an
      empty file and wrong about the other way to reach this error: a header declaring records
      larger than the data present. A 606 KB file holding 589 KB of samples — more than half a
      million readings — was told no data was written, and the message carried no figures at
      all, so nothing in it could be checked against the file.
    */
    const dir = await mkdtemp(path.join(tmpdir(), 'edf2csv-partial-'));
    temporaries.push(dir);
    const { writeEdf } = await import('./fixtures/edf-writer.mjs');
    const { truncateSync } = await import('node:fs');
    const channels = 8;
    const perRecord = 4096;
    const partial = path.join(dir, 'partial.edf');
    writeEdf({
      path: partial, numRecords: 2, recordDuration: 30,
      signals: Array.from({ length: channels }, (unused, i) => ({
        label: `C${i}`, dimension: 'uV', physMin: -100, physMax: 100, digMin: -32768,
        digMax: 32767, samplesPerRecord: perRecord, gen: (n) => n % 1000,
      })),
    });
    const recordBytes = channels * perRecord * 2;
    const kept = Math.floor(recordBytes * 0.6);
    truncateSync(partial, 256 + channels * 256 + kept);

    await assert.rejects(() => EdfFile.open(partial), (error) => {
      assert.equal(error.code, 'NO_DATA_RECORDS');
      // Both numbers, because the interesting comparison is between them — and separated,
      // since 0.8.5 these are six-figure byte counts printed for a person to compare.
      const grouped = (n) => n.toLocaleString('en-US');
      assert.ok(error.message.includes(grouped(kept)), error.message);
      assert.ok(error.message.includes(grouped(recordBytes)), error.message);
      assert.doesNotMatch(error.hint, /before any data was written/u, error.hint);
      return true;
    });

    // A file that really does hold nothing keeps the sentence that is true of it.
    const empty = path.join(dir, 'empty.edf');
    writeEdf({
      path: empty, numRecords: 1, recordDuration: 1, truncateRecords: 0,
      signals: [{ label: 'a', dimension: 'uV', physMin: -1, physMax: 1, digMin: -1, digMax: 1,
        samplesPerRecord: 4, gen: () => 0 }],
    });
    await assert.rejects(() => EdfFile.open(empty), (error) => {
      assert.equal(error.code, 'NO_DATA_RECORDS');
      assert.match(error.hint, /before any data was written/u, error.hint);
      return true;
    });
  });

  it('does not count the padding after a TAL as a lost annotation', async () => {
    /*
      The spec pads the annotation slot with NUL, which the decoder skips because NUL is also
      what separates one TAL from the next. Writers pad with spaces instead, and a run of
      spaces after the last TAL is a non-empty chunk — so a file holding one perfectly
      readable event, exported in full, was told "2 annotation entries were unreadable and
      could not be exported", one per record. Nothing was lost, and under --strict that is a
      failed run over the whitespace at the end of a slot.
    */
    const { decodeRecordAnnotations } = await import('../dist/index.js');
    const T = String.fromCharCode(0x14);
    const Z = String.fromCharCode(0x00);
    const bytes = (text, width) => new TextEncoder().encode(text.padEnd(width, ' '));

    const padded = decodeRecordAnnotations(bytes(`+0${T}${T}${Z}+0.5${T}Lights off${T}${Z}`, 80), 0);
    assert.equal(padded.malformed, 0, 'trailing spaces are padding, not a lost entry');
    assert.deepEqual(padded.annotations.map((a) => a.text), ['Lights off']);

    // NUL padding, which always worked, still works.
    const nulPadded = decodeRecordAnnotations(
      new TextEncoder().encode(`+0${T}${T}${Z}+0.5${T}Lights off${T}${Z}`.padEnd(80, Z)),
      0,
    );
    assert.equal(nulPadded.malformed, 0);
    assert.deepEqual(nulPadded.annotations.map((a) => a.text), ['Lights off']);

    // A chunk of anything else that does not parse is a real loss, and is still counted —
    // that is the case the warning exists for.
    const junk = decodeRecordAnnotations(bytes(`+0${T}${T}${Z}zzz junk${Z}`, 80), 0);
    assert.equal(junk.malformed, 1, 'garbage is still reported');
  });

  it('counts a duration below zero without rewriting it', async () => {
    /*
      A length of time below zero is not one, and every use of it goes quietly wrong: the
      recipe the documentation gives for the samples an event covers is `onset_s +
      duration_s`, which for -3 ends the window three seconds before the event begins and
      selects nothing. It was exported with no comment of any kind.

      Kept as the file gave it — a zero invented here would be a number no writer wrote —
      and counted, which is what the warning is for. Counted separately from a duration that
      could not be read: this one parsed perfectly, and what is wrong with it is arithmetic.
    */
    const { decodeRecordAnnotations } = await import('../dist/index.js');
    const T = String.fromCharCode(0x14);
    const D = String.fromCharCode(0x15);
    const Z = String.fromCharCode(0x00);
    const bytes = (text) => new TextEncoder().encode(text);

    const decoded = decodeRecordAnnotations(
      bytes(`+0${T}${T}${Z}+0.1${D}-3${T}backwards${T}${Z}+0.2${D}0${T}instant${T}${Z}`),
      0,
    );
    assert.equal(decoded.negativeDurations, 1, 'only the negative one is counted');
    assert.equal(decoded.unreadableDurations, 0, 'it read fine; it is the value that is wrong');
    assert.deepEqual(
      decoded.annotations.map((a) => [a.text, a.duration]),
      [['backwards', -3], ['instant', 0]],
      'the value is preserved, and a duration of exactly zero is not negative',
    );
  });

  it('recovers the true start time of every record in a discontinuous file', async () => {
    const file = await load('discontinuous.edf');
    const { recordStarts } = await file.readAnnotations();
    // The nine-second gap between the second and third record must survive.
    assert.deepEqual([...recordStarts], [0, 1, 10]);
  });

  it('does not mistake a timekeeping TAL for an annotation', async () => {
    const file = await load('discontinuous.edf');
    const { annotations } = await file.readAnnotations();
    assert.equal(annotations.length, 0);
  });

  it('reads a file whose only content is annotations', async () => {
    const file = await load('annotations-only.edf');
    assert.equal(file.dataSignals.length, 0);
    const { annotations } = await file.readAnnotations();
    assert.deepEqual(annotations.map((a) => a.text), ['Start']);
    assert.ok(codes(file).includes('NO_SIGNAL_CHANNELS'));
  });

  it('fails instead of returning partial annotations after a short read', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'edf2csv-short-read-'));
    temporaries.push(dir);
    const copy = path.join(dir, 'annotations.edf');
    await copyFile(fixture('annotations.edf'), copy);
    const file = await EdfFile.open(copy);
    open.push(file);

    await truncate(copy, file.fileSize - 1);
    await assert.rejects(
      () => file.readAnnotations(),
      (error) => error instanceof EdfError && /changed size/.test(error.message),
    );
  });
});
describe('the read budget', () => {
  it('sizes the buffer from the data rather than from the budget', async () => {
    // The budget is a ceiling on how much to read at once, and the buffer was however many
    // records would fit in it — whether or not the file had that many. An 848-byte fixture
    // read with a 512 MB budget allocated 536,870,880 bytes for its two records, and every
    // ordinary read of a small file reserved the full 8 MB default. Nothing was wrong with
    // the data; the memory just had nothing to do with it.
    const file = await EdfFile.open(fixture('tiny.edf'));
    try {
      for await (const batch of file.readRecords({ chunkBytes: 512 * 1024 * 1024 })) {
        assert.equal(
          batch.data.buffer.byteLength,
          file.recordCount * file.header.recordBytes,
          'the buffer is the size of what is being read',
        );
      }
    } finally {
      await file.close();
    }
  });

  it('checks the argument of every exported helper that reads a field off one', async () => {
    /*
      `describeFormat` reads two booleans off its argument, both as truthiness tests, so
      anything without them answers "EDF". That includes the `EdfFile` whose `.header` it
      wants, which is one property away and is how the api page writes every other call:

          describeFormat(file)          // "EDF", on a discontinuous BDF+ recording
          describeFormat(file.header)   // "BDF+ (discontinuous)"

      Not an error, not a fallback — a confident wrong answer about the file in hand.

      `formatRate(NaN)` came back as the string "NaN" and `rateSlug(NaN)` as "NaNhz", a file
      name this tool cannot write, handed to the caller its own doc comment describes as
      "reaching for the exported slug function to predict a filename". `formatWallClock` threw
      a RangeError from inside `toISOString` on a Date that cannot be stated, where `null` is
      what it returns for a recording with no start instant.
    */
    const { OptionError, describeFormat, formatRate, formatRates, rateSlug, formatWallClock } =
      await import('../dist/index.js');
    const file = await EdfFile.open(fixture('biosemi-plus.bdf'));
    try {
      assert.equal(describeFormat(file.header), 'BDF+ (discontinuous)');
      // Plain EDF and BDF never reach the parenthetical, so they need no continuity.
      assert.equal(describeFormat({ isBdf: false, isEdfPlus: false }), 'EDF');
      assert.equal(describeFormat({ isBdf: true, isEdfPlus: false }), 'BDF');
      assert.equal(describeFormat({ isBdf: false, isEdfPlus: true, continuity: 'EDF+C' }), 'EDF+ (continuous)');
      for (const [call, expected] of [
        [() => describeFormat(file), /header must be a parsed EDF header/u],
        [() => describeFormat({}), /header must be a parsed EDF header, got \{\}/u],
        [() => describeFormat(null), /header must be a parsed EDF header, got null/u],
        /*
          And the third field it reads, which that check did not ask about. The line that
          builds the parenthetical treats anything but `'EDF+D'` as continuous — missing
          included — so an object carrying the two booleans and nothing else came back
          `"EDF+ (continuous)"`: the confident wrong answer this check exists to stop, for the
          one field it left out. A parsed header cannot be in that state, since `isEdfPlus`
          *is* `continuity !== null`.
        */
        [() => describeFormat({ isBdf: false, isEdfPlus: true }),
          /header\.continuity must be "EDF\+C" or "EDF\+D" on an EDF\+ header, got undefined/u],
        [() => describeFormat({ isBdf: true, isEdfPlus: true, continuity: 42 }),
          /header\.continuity must be "EDF\+C" or "EDF\+D" on an EDF\+ header, got 42/u],
        [() => describeFormat({ isBdf: false, isEdfPlus: true, continuity: null }),
          /header\.continuity must be "EDF\+C" or "EDF\+D" on an EDF\+ header, got null/u],
        [() => formatRate(NaN), /hz must be a sampling rate in hertz, got NaN/u],
        [() => formatRate('256'), /hz must be a sampling rate in hertz, got "256"/u],
        [() => rateSlug(NaN), /hz must be a sampling rate in hertz, got NaN/u],
        /*
          And a negative one, which that fix left in for the reason it took NaN out:
          `rateSlug(-1)` answered `-1hz`, so `signals_-1hz.csv`, another name this tool
          cannot write. Nor can a recording ask for it — a rate is samples per record over
          the record duration, and the parser refuses a record duration that is not positive
          and a negative sample count outright.
        */
        [() => formatRate(-1), /hz must be a sampling rate in hertz, got -1/u],
        [() => rateSlug(-1), /hz must be a sampling rate in hertz, got -1/u],
        [() => rateSlug(-0.5), /hz must be a sampling rate in hertz, got -0\.5/u],
        [() => formatRate(-Infinity), /hz must be a sampling rate in hertz, got -Infinity/u],
        [() => formatRates(3), /rates must be a list of sampling rates, got 3/u],
        [() => formatWallClock('2020-01-01'), /date must be a Date or null, got "2020-01-01"/u],
        /*
          And the falsy ones, which never reached that check: the line above it read
          `if (!date) return null`, so `0` — a millisecond timestamp, the obvious thing to
          hold beside a Date and to pass by mistake, and the epoch, a real instant — came back
          as `null`, this tool's word for a recording whose header has no readable date.
        */
        [() => formatWallClock(0), /date must be a Date or null, got 0/u],
        [() => formatWallClock(''), /date must be a Date or null, got ""/u],
        [() => formatWallClock(false), /date must be a Date or null, got false/u],
        [() => formatWallClock(NaN), /date must be a Date or null, got NaN/u],
        [() => formatWallClock(undefined), /date must be a Date or null, got undefined/u],
      ]) {
        assert.throws(call, (error) => {
          assert.ok(error instanceof OptionError, `threw ${error}`);
          assert.match(error.message, expected);
          return true;
        });
      }

      // The answers they do give are unchanged, including the two that are not numbers.
      assert.equal(formatRate(256), '256');
      assert.equal(formatRate(Infinity), 'Infinity');
      assert.equal(rateSlug(12.5), '12_5hz');
      // Zero and Infinity stay, because both are rates a header really can state: a record
      // duration too small to divide into overflows to Infinity, and the writer opens that
      // file.
      assert.equal(rateSlug(0), '0hz');
      assert.equal(rateSlug(Infinity), 'Infinityhz');
      assert.deepEqual(formatRates([100, 1]), ['100', '1']);
      assert.equal(formatWallClock(new Date(0)), '1970-01-01T00:00:00');
      // A Date that cannot be stated is a recording with no start instant, which is null.
      assert.equal(formatWallClock(new Date(NaN)), null);
      assert.equal(formatWallClock(null), null);
    } finally {
      await file.close();
    }
  });

  it('refuses a sample position outside the one it names', async () => {
    /*
      `sampleAt` turns four values into a byte position and reads there, and nothing stopped
      that position from landing outside the sample it names.

      Past the end of the buffer, `bytes[position]` is `undefined`, which `| 0` and `<< 8`
      both turn into 0 — so the read came back as a plausible sample of zero. Inside the
      buffer but past the channel's own samples, it came back as the next channel's data: a
      256-sample channel asked for sample 261 returned 243, a real number from the recording
      belonging to another column.

      Both are reachable from the mistake the api page warns about in the sentence describing
      this method — "`recordOffset` is the record's position within the batch ... not its
      index in the file". A caller who passes the absolute index reads past the batch and
      gets zeros for the whole of it.
    */
    const { OptionError } = await import('../dist/index.js');
    const file = await EdfFile.open(fixture('mixed-rates.edf'));
    try {
      const signal = file.dataSignals[0];
      let batch;
      for await (const chunk of file.readRecords({})) { batch = chunk; break; }
      // The samples it does name are unchanged.
      assert.deepEqual(
        [0, 1, 2, 3].map((i) => file.sampleAt(batch, 0, signal, i)),
        [0, 74, 147, 219],
      );

      for (const [recordOffset, sampleIndex, expected] of [
        [0, signal.samplesPerRecord, /sampleIndex must be 0 to 255 for this channel, got 256/u],
        [0, -4, /sampleIndex must be 0 to 255 for this channel, got -4/u],
        [batch.recordCount, 0, /recordOffset must be a record's position within this batch, 0 to 2, got 3/u],
        [0.5, 0, /got 0\.5/u],
      ]) {
        assert.throws(
          () => file.sampleAt(batch, recordOffset, signal, sampleIndex),
          (error) => {
            assert.ok(error instanceof OptionError, `${recordOffset},${sampleIndex}: ${error}`);
            assert.match(error.message, expected);
            return true;
          },
        );
      }

      // The documented mistake, named in the message it now gets.
      const absolute = batch.firstRecordIndex + batch.recordCount;
      assert.throws(
        () => file.sampleAt(batch, absolute, signal, 0),
        /Absolute record indexes are batch\.firstRecordIndex higher/u,
      );
    } finally {
      await file.close();
    }
  });

  it('refuses a channel that came out of a different file, in all three methods', async () => {
    /*
      The three methods that take an `EdfSignal` turn its `byteOffsetInRecord` and
      `samplesPerRecord` into a position in a batch of this file's bytes, and nothing said the
      channel had to come from this file. A `.bdf` channel — three bytes a sample, its own
      offset — handed to a `.edf` file's `sampleAt` answered with the first EDF channel's
      samples:

          0 74 147 219 290

      every one a real number from the recording and none of them the caller's. Two open files
      is how it arrives, and it is the same defect 0.8.62 closed for the two numbers on either
      side of this argument.

      `offsetOf` and `annotationBytes` take the same channel and did the same thing;
      `annotationBytes` handed back a signal channel's bytes as a record's annotations.
    */
    const { OptionError } = await import('../dist/index.js');
    const mine = await EdfFile.open(fixture('mixed-rates.edf'));
    const theirs = await EdfFile.open(fixture('biosemi.bdf'));
    try {
      const signal = mine.dataSignals[0];
      const foreign = theirs.dataSignals[0];
      let batch;
      for await (const chunk of mine.readRecords({})) { batch = chunk; break; }
      // Its own channels answer exactly as before.
      assert.deepEqual(
        [0, 1, 2, 3].map((i) => mine.sampleAt(batch, 0, signal, i)),
        [0, 74, 147, 219],
      );
      assert.equal(mine.offsetOf(batch, 0, signal), 0);

      for (const [method, call] of [
        ['sampleAt', (s) => mine.sampleAt(batch, 0, s, 0)],
        ['offsetOf', (s) => mine.offsetOf(batch, 0, s)],
        ['annotationBytes', (s) => mine.annotationBytes(batch, 0, s)],
      ]) {
        // A channel from the other file, a copy of one of this file's, and something that is
        // not a channel at all: all three used to answer with a number or a slice.
        for (const bad of [foreign, { ...signal }, 42, null]) {
          assert.throws(
            () => call(bad),
            (error) => {
              assert.ok(error instanceof OptionError, `${method}: ${error}`);
              // Named for the method the caller called, whichever of the two sentences it
              // earns: a channel object is placed by its index, anything else is quoted.
              assert.match(error.message, new RegExp(`^${method}: signal `, 'u'));
              assert.match(error.message, /not one of this recording's|must be one of this recording's/u);
              // Described by its shape: dumping a fourteen-field channel back at the caller
              // made this 458 characters, most of it their own data.
              assert.ok(error.message.length < 260, error.message);
              return true;
            },
          );
        }
      }

      /*
        And a channel of this file that is the wrong kind for the method it was handed to. An
        annotation channel keeps EDF+ text in the same 16-bit slots a signal channel keeps
        samples in, so `sampleAt` read the two bytes of `+0` as the digital code 12331 and
        handed it back as a measurement — from the one channel every other part of this tool
        refuses by name.
      */
      const plus = await EdfFile.open(fixture('annotations.edf'));
      try {
        let record;
        for await (const chunk of plus.readRecords({})) { record = chunk; break; }
        assert.throws(
          () => plus.sampleAt(record, 0, plus.annotationSignals[0], 0),
          (error) => {
            assert.ok(error instanceof OptionError, String(error));
            assert.match(error.message, /^sampleAt: signal is this recording's annotation channel/u);
            return true;
          },
          'an annotation channel is not a column of samples',
        );
        // And its own channels still answer, which is what the guard has to leave alone.
        assert.equal(typeof plus.sampleAt(record, 0, plus.dataSignals[0], 0), 'number');

        /*
          The same question from the other side. A signal channel's bytes are samples, and
          `decodeRecordAnnotations` read them as nine malformed entries and a malformed
          timekeeping annotation — a report about a channel carrying no annotations at all,
          in the counters ANNOTATION_DECODE_FAILED is raised from.
        */
        assert.throws(
          () => plus.annotationBytes(record, 0, plus.dataSignals[0]),
          (error) => {
            assert.ok(error instanceof OptionError, String(error));
            assert.match(error.message, /^annotationBytes: signal is "EEG Fpz-Cz", a signal channel/u);
            return true;
          },
          'a signal channel carries samples, not event text',
        );
        assert.ok(plus.annotationBytes(record, 0, plus.annotationSignals[0]).length > 0);
      } finally {
        await plus.close();
      }
    } finally {
      await mine.close();
      await theirs.close();
    }
  });

  it('refuses a record position the other two methods that take one also cannot use', async () => {
    /*
      `sampleAt` has checked this since 0.8.62. `offsetOf` does the same arithmetic and hands
      the position back rather than reading at it, and `annotationBytes` slices there — and
      neither asked anything of the number:

          file.offsetOf(batch, -5, signal)     // -1300
          file.offsetOf(batch, 1.5, signal)    // 390, half a record in
          file.annotationBytes(batch, 99, s)   // Uint8Array(0)

      A negative byte position; a position that pairs the back half of one record with the
      front half of the next, which is what `readRecords` refuses a fractional `startRecord`
      for; and an empty slice, which reads as "this record carries no annotations" about a
      record the batch does not hold.
    */
    const { OptionError } = await import('../dist/index.js');
    const file = await EdfFile.open(fixture('annotations.edf'));
    try {
      const signal = file.dataSignals[0];
      const annotations = file.annotationSignals[0];
      let batch;
      for await (const chunk of file.readRecords({})) { batch = chunk; break; }
      // The positions they can use are unchanged.
      assert.equal(file.offsetOf(batch, 0, signal), 0);
      assert.equal(file.offsetOf(batch, 1, signal), file.header.recordBytes);
      assert.ok(file.annotationBytes(batch, 1, annotations).length > 0);

      for (const [method, call] of [
        ['offsetOf', (n) => file.offsetOf(batch, n, signal)],
        ['annotationBytes', (n) => file.annotationBytes(batch, n, annotations)],
      ]) {
        for (const bad of [-5, 1.5, batch.recordCount, '0', undefined]) {
          assert.throws(
            () => call(bad),
            (error) => {
              assert.ok(error instanceof OptionError, `${method} ${bad}: ${error}`);
              assert.match(error.message, new RegExp(`^${method}: recordOffset must be`, 'u'));
              return true;
            },
            `${method} accepted ${String(bad)}`,
          );
        }
        // The bound is read off the batch, which these two never touched before.
        assert.throws(() => (method === 'offsetOf'
          ? file.offsetOf(42, 0, signal)
          : file.annotationBytes(42, 0, annotations)),
          new RegExp(`${method}: batch must be one of the batches readRecords yields`, 'u'));
      }

      /*
        And the bytes, which the count above was standing in for. All three read `batch.data`,
        and a batch-shaped object without any of it answered rather than failing:

            file.sampleAt({ recordCount: 2, data: [1, 2, 3, 4] }, 0, signal, 0)      // 513
            file.sampleAt({ recordCount: 2, data: new Float64Array(64) }, ...)       // 0
            file.annotationBytes({ recordCount: 2, data: new Float64Array(8) }, ...) // 20 values

        A digital code this recording could have held, the commonest sample in any recording,
        and a run of numbers that are not the bytes of anything handed back as the annotation
        channel's own. `ArrayBuffer.isView` is true of every one of them.
      */
      for (const wrong of [undefined, 'xxxxxxxx', [1, 2, 3, 4], new Float64Array(64), new DataView(batch.data.buffer)]) {
        const shaped = { firstRecordIndex: 0, recordCount: batch.recordCount, data: wrong };
        for (const [method, call] of [
          ['sampleAt', () => file.sampleAt(shaped, 0, signal, 0)],
          ['offsetOf', () => file.offsetOf(shaped, 0, signal)],
          ['annotationBytes', () => file.annotationBytes(shaped, 0, annotations)],
        ]) {
          assert.throws(
            call,
            (error) => {
              assert.ok(error instanceof OptionError, `${method}: ${error}`);
              assert.match(error.message, new RegExp(`^${method}: batch.data `, 'u'));
              return true;
            },
            `${method} accepted data of ${wrong?.constructor?.name ?? String(wrong)}`,
          );
        }
      }

      /*
        And how many bytes, which is the same claim from the other side. A batch of the right
        kind and the wrong length passed all of the above — every check asks about one field
        on its own — and then read past the end of its own array, where an absent byte becomes
        `undefined` and the arithmetic makes 0 of it:

            file.sampleAt({ firstRecordIndex: 0, recordCount: 3, data: new Uint8Array(0) }, 0, signal, 0)  // 0
      */
      for (const short of [new Uint8Array(0), batch.data.slice(0, 10), batch.data.slice(0, -1)]) {
        const sliced = { firstRecordIndex: 0, recordCount: batch.recordCount, data: short };
        for (const [method, call] of [
          ['sampleAt', () => file.sampleAt(sliced, 0, signal, 0)],
          ['offsetOf', () => file.offsetOf(sliced, 0, signal)],
          ['annotationBytes', () => file.annotationBytes(sliced, 0, annotations)],
        ]) {
          assert.throws(
            call,
            (error) => {
              assert.ok(error instanceof OptionError, `${method}: ${error}`);
              assert.match(error.message, new RegExp(`^${method}: batch.data holds `, 'u'));
              return true;
            },
            `${method} accepted ${short.length} bytes for ${batch.recordCount} records`,
          );
        }
      }
    } finally {
      await file.close();
    }
  });

  it('reads a window without reserving room for the whole recording', async () => {
    const file = await EdfFile.open(fixture('long-stream.edf'));
    try {
      for await (const batch of file.readRecords({ startRecord: 10, endRecord: 12 })) {
        assert.equal(batch.data.buffer.byteLength, 2 * file.header.recordBytes);
        assert.equal(batch.recordCount, 2);
      }
    } finally {
      await file.close();
    }
  });
});
describe('what the header says against what it means', () => {
  it('keeps the declared header length beside the computed one', async () => {
    // api.md said "Every field is read straight from the 256-byte fixed header ... Nothing is
    // normalised except where noted", and headerBytes carried no note — while being the one
    // field that is computed rather than read. The computation is right: every record offset
    // comes from it, and believing a carelessly written length field would put every sample
    // at the wrong offset. What was missing is the field's own value, which is a fact about
    // the file and is what HEADER_BYTES_MISMATCH is comparing against.
    const { mkdtemp, writeFile, readFile, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');

    const dir = await mkdtemp(path.join(tmpdir(), 'edf2csv-hb-'));
    try {
      const bytes = Buffer.from(await readFile(fixture('tiny.edf')));
      Buffer.from('99      ', 'latin1').copy(bytes, 184);
      const patched = path.join(dir, 'short-header.edf');
      await writeFile(patched, bytes);

      const file = await EdfFile.open(patched);
      try {
        assert.equal(file.header.headerBytes, 768, 'two signals need 256 + 2 * 256');
        assert.equal(file.header.declaredHeaderBytes, 99, 'and the file says otherwise');
        assert.ok(file.diagnostics.some((d) => d.code === 'HEADER_BYTES_MISMATCH'));
      } finally {
        await file.close();
      }

      // A well-formed file has them equal, which is what makes the pair worth exposing.
      const ordinary = await EdfFile.open(fixture('tiny.edf'));
      assert.equal(ordinary.header.declaredHeaderBytes, ordinary.header.headerBytes);
      await ordinary.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('a BDF+ recording is never told about EDF+', () => {
  it('names the marker its own header would carry, in every message that names one', async () => {
    /*
      BDF+ spells the things EDF+ spells: `BDF Annotations` for the channel, `BDF+C` and
      `BDF+D` for the reserved field. This parser reads all three and has since it read
      annotations at all — and four separate messages named the EDF+ spellings anyway,
      telling a BDF recording it holds a channel it does not carry and advising it to be
      marked with a value BDF+ does not define.

      Two were fixed one at a time: the DISCONTINUOUS warning in 0.3.x, and its continuous
      twin later, whose comment says "Same code, same header field, and the continuous branch
      never got it". Fixing them one at a time is what left the other two. This asks the
      question of every message a BDF file can raise at once, so a fifth cannot be written.

      `EDF` on its own, not `EDF+`: "read as plain EDF" was one of the two, and it is the
      sentence that says which format the file is being treated as.
    */
    const { buildPlan, parseHeader } = await import('../dist/index.js');
    const { stdoutRefusal, noSignalFile } = await import('../dist/convert/run.js');
    const { deriveRecordStarts } = await import('../dist/convert/timing.js');
    const { writeEdf, buildTal } = await import('./fixtures/edf-writer.mjs');
    const scratch = await mkdtemp(path.join(tmpdir(), 'edf2csv-bdfplus-'));
    temporaries.push(scratch);

    const annotationChannel = {
      label: 'BDF Annotations', dimension: '', physMin: -1, physMax: 1,
      digMin: -8388608, digMax: 8388607, samplesPerRecord: 30, annotations: true,
    };
    const signalChannel = {
      label: 'ch1', dimension: 'uV', physMin: -100, physMax: 100,
      digMin: -8388608, digMax: 8388607, samplesPerRecord: 2, gen: () => 1,
    };
    const written = (name, reserved, signals, talsForRecord) => {
      const at = path.join(scratch, `${name}.bdf`);
      writeEdf({ path: at, bdf: true, reserved, numRecords: 2, recordDuration: 1, signals, talsForRecord });
      return at;
    };

    const cases = [
      // Only annotations: NO_SIGNAL_CHANNELS, and the --stdout refusal for the same shape.
      ['only-annotations', 'BDF+C', [annotationChannel], (r) => buildTal(r, [])],
      // An annotation channel and no marker: MISSING_BDF_PLUS_MARKER's wording.
      ['no-marker', '', [signalChannel, annotationChannel],
        (r) => buildTal(1000 + r, r === 0 ? [{ onset: 1000.5, duration: null, text: 'E' }] : [])],
      // Marked continuous, with records that say otherwise.
      ['contradicting', 'BDF+C', [signalChannel, annotationChannel],
        (r) => buildTal(r === 0 ? 0 : 5, [])],
      // And marked discontinuous.
      ['discontinuous', 'BDF+D', [signalChannel, annotationChannel],
        (r) => buildTal(r === 0 ? 0 : 5, [])],
    ];

    for (const [name, reserved, signals, talsForRecord] of cases) {
      const at = written(name, reserved, signals, talsForRecord);
      const file = await EdfFile.open(at);
      open.push(file);
      const parsed = parseHeader(await readFile(at), (await readFile(at)).length);
      const annotations = await file.readAnnotations();
      const timing = deriveRecordStarts(file, annotations);
      const plan = buildPlan(
        {
          signals: file.header.signals,
          recordDuration: file.header.recordDuration,
          recordCount: file.recordCount,
          hasAnnotationChannel: file.annotationSignals.length > 0,
          recordStarts: timing.starts,
        },
        {},
      );
      const refusal = stdoutRefusal(file, plan);
      const missing = noSignalFile(file, plan);
      const said = [
        ...parsed.diagnostics,
        ...timing.diagnostics,
        ...plan.diagnostics,
        ...(missing ? [missing] : []),
        ...(refusal ? [{ message: refusal.message, hint: refusal.hint }] : []),
      ].flatMap((d) => [d.message, d.hint ?? '']);
      assert.ok(said.length > 0, `${name} raised nothing to check`);
      for (const text of said) {
        assert.ok(!/\bEDF\b/u.test(text), `${name} said "${text}" to a BDF file`);
      }
    }
  });
});
