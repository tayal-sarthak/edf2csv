---
title: Programmatic API
description: Read EDF headers, stream raw samples and run conversions from JavaScript or TypeScript, with the published type signatures
order: 9
---

## What the package gives you

edf2csv is a command-line tool, and it exports its parser and converter so you can use them directly. Two entry points cover almost everything:

- `EdfFile.open(path)` opens a recording, gives you its header and diagnostics, and lets you stream raw samples without writing a CSV.
- `convert(path, options)` runs the same conversion as the CLI into a directory you choose, and returns what was written along with every warning raised.

The rest of the API consists of the parts those two are built from: the scaling function that turns digital codes into physical units, the annotation decoder, and the planner that decides which channels go into which file.

The package is ESM only and needs Node 20 or newer. There's no CommonJS build. `require("edf2csv")` nevertheless works on any Node that can require an ESM graph, because nothing here has top-level `await`. This is verified on every Node version CI runs, which is 20, 22, 24 and 26. It fails on older Node 20 releases that cannot require ESM, and those are inside the supported range, so `await import("edf2csv")` is the form that works everywhere. TypeScript declarations ship with the package, so `import type` works without installing anything else, including `@types/node`, which the declarations deliberately avoid needing. For that reason raw bytes are typed as `Uint8Array`, not `Buffer`. At runtime you still receive a `Buffer`, since `Buffer` extends `Uint8Array`. The package has no dependencies.

```bash
npm install edf2csv
```

```js
import { EdfFile, convert, makeScaler } from 'edf2csv';
```

If your project is CommonJS, a dynamic import works from an async function:

```js
const { EdfFile } = await import('edf2csv');
```

## EdfFile.open: inspect a recording

```ts
class EdfFile {
  static open(path: string): Promise<EdfFile>;

  readonly path: string;
  readonly fileSize: number;
  /** Last-modified time when the file was opened, in ms; `metadata.json`'s `source.modified`. */
  readonly modifiedAtOpenMs: number;
  readonly header: EdfHeader;
  /** Records actually present in the file, which may differ from the header's claim. */
  readonly recordCount: number;
  readonly trailingBytes: number;
  readonly diagnostics: Diagnostic[];

  get dataSignals(): EdfSignal[];      // signals, excluding annotation channels
  get annotationSignals(): EdfSignal[];
  get timekeepingSignal(): EdfSignal | undefined;   // the first with room to hold a TAL
  readOrigin(): Promise<number | null>;
  scanOrigin(): Promise<{
    origin: number | null;
    malformed: number;                     // unreadable TALs that cost events
    malformedTimekeeping: number;          // unreadable TALs in first position, costing a record's time
    malformedTimekeepingWithText: number;  // counted in both of the above, never only one
    recordStarts: (number | null)[];       // what each record it read said, null where it said nothing
  }>;
  get durationSeconds(): number;       // recordCount * header.recordDuration

  readRecords(options?: ReadRecordsOptions): AsyncGenerator<RecordBatch>;
  sampleAt(batch: RecordBatch, recordOffset: number, signal: EdfSignal, sampleIndex: number): number;
  offsetOf(batch: RecordBatch, recordOffset: number, signal: EdfSignal): number;
  annotationBytes(batch: RecordBatch, recordOffset: number, signal: EdfSignal): Uint8Array;
  sha256(): Promise<string>;           // hex digest over fileSize bytes; see below
  changedSinceOpen(): Promise<boolean>;  // against fileSize and modifiedAtOpenMs
  readAnnotations(): Promise<{
    annotations: Annotation[];
    recordStarts: (number | null)[];
    malformed: number;             // unreadable TALs that cost events
    malformedTimekeeping: number;  // unreadable TALs in first position, costing a record's time
    malformedTimekeepingWithText: number;  // counted in both of the above, never only one
    unreadableDurations: number;   // events kept whose stated duration is not a number
    negativeDurations: number;     // events kept whose stated duration is below zero
  }>;
  close(): Promise<void>;
}
```

`open` reads the header only. It doesn't touch the data records, so it returns immediately, whatever the file's size. It opens a file handle that stays open, so you must call `close()`, ideally in a `finally` block. Calling `readRecords` or `readAnnotations` after `close()` throws an `EdfError` with code `UNREADABLE`.

Two properties need care. `recordCount` is derived from the file's size, not from the count the header declares, so a truncated recording reports the records it holds and raises a `RECORD_COUNT_MISMATCH` diagnostic. `trailingBytes` counts the bytes after the last complete record, which are ignored.

### Printing a channel table

```js
import { EdfFile, describeFormat, formatRate, formatWallClock } from 'edf2csv';

const file = await EdfFile.open('/data/recordings/sleep-study.edf');
try {
  console.log(describeFormat(file.header));
  console.log(`${file.recordCount} records of ${file.header.recordDuration}s`);
  console.log(`duration ${file.durationSeconds}s`);
  // formatWallClock, not toISOString: see EdfHeader below for why the Z would be a lie.
  console.log(`start ${formatWallClock(file.header.startDateTime) ?? 'unknown'}`);

  for (const signal of file.dataSignals) {
    console.log(
      `#${signal.index}`.padEnd(4) +
        signal.label.padEnd(14) +
        `${formatRate(signal.samplingRate)} Hz`.padEnd(10) +
        `${signal.physicalMin} to ${signal.physicalMax} ${signal.physicalDimension}`,
    );
  }

  for (const note of file.diagnostics) {
    console.log(`${note.severity}: [${note.code}] ${note.message}`);
  }
} finally {
  await file.close();
}
```

For a three second recording carrying EEG at 256 Hz, ECG at 128 Hz and a rectal thermistor at 1 Hz:

```text
EDF
3 records of 1s
duration 3s
start 1985-01-01T00:00:00.000Z
#0  EEG Fpz-Cz    256 Hz    -250 to 250 uV
#1  ECG           128 Hz    -5 to 5 mV
#2  Temp rectal   1 Hz      34 to 40 degC
warning: [MIXED_SAMPLING_RATES] Channels use 3 different sampling rates (256 Hz, 128 Hz, 1 Hz).
```

`describeFormat(header)` returns `"EDF"`, `"BDF"`, or one of `"EDF+ (continuous)"`, `"EDF+ (discontinuous)"`, `"BDF+ (continuous)"` and `"BDF+ (discontinuous)"`. A BDF+ file reports its own spelling here, even though `continuity` normalises to the `EDF+` form. `formatRate(hz)` renders a rate without floating point noise: `256`, `0.5`, `12.5`.

`formatRates(rates)` renders several rates at once and guarantees that different rates render differently. `formatRate` rounds to six decimals. That keeps 30 samples in a 0.1-second record on screen as `300` instead of `299.99999999999994`, but it also renders `1e-6` and `1.25e-6` as the same string. When that happens, `formatRates` switches every rate in the group to its shortest exact form. Use it wherever more than one rate is shown together, as `--info` and the output filenames do. `rateSlug` renders one rate on its own, with no other rates to set it apart from, so it also renders that pair the same way and returns `0_000001hz` for both. A recording carrying both rates is converted into `signals_0_000001hz.csv` and `signals_0_00000125hz.csv`. `rateSlug` gives the spelling rule, not a filename: to name the files a conversion writes, run the group's rates through `formatRates` first, as `buildPlan` does. Both functions use the same formatting code, so a rate is spelled the same way by either.

### EdfHeader

Every field is read from the 256-byte fixed header and the per-signal block. Nothing is normalised except where noted.

```ts
interface EdfHeader {
  version: string;             // '0' for EDF, 'BIOSEMI' for BDF
  patientId: string;
  recordingId: string;
  startDateRaw: string;        // raw 'dd.mm.yy' as written in the file
  startTimeRaw: string;        // raw 'hh.mm.ss' as written in the file
  startDateTime: Date | null;  // null when the date/time fields are unusable
  headerBytes: number;          // computed from signalCount, not read from the field
  declaredHeaderBytes: number;  // what the field says, which need not match
  reserved: string;
  isEdfPlus: boolean;
  isBdf: boolean;              // BioSemi BDF/BDF+, 3 bytes per sample instead of 2
  continuity: 'EDF+C' | 'EDF+D' | null;
  declaredRecordCount: number; // as declared; -1 means the header does not say
  recordDuration: number;      // seconds, may be fractional
  signalCount: number;
  signals: EdfSignal[];        // includes annotation channels
  bytesPerSample: number;      // 2 for EDF, 3 for BDF
  recordBytes: number;         // size of one data record
}
```

`startDateTime` is a `Date` built with `Date.UTC`. EDF records no timezone, so this `Date` carries the file's wall-clock digits and does not identify a moment in time. Do not serialise it with `toISOString()`: the `Z` asserts UTC, and a reader who converts to local time then shifts the recording by their own offset. Use [`formatWallClock`](#smaller-exports), which writes the digits without a zone. EDF stores a two-digit year, and the spec fixes the century: 85 to 99 mean 1985 to 1999, and 00 to 84 mean 2000 to 2084. The exception is an EDF+ file whose recording identification field begins `Startdate dd-MMM-yyyy` and agrees with the date field. There the four-digit year is used, so a 1984 recording reads as 1984. Dates that can't be parsed, or that roll over (31.02, say), give `null`, not a wrong instant, and `startDateRaw` and `startTimeRaw` still hold whatever the file wrote.

`continuity` normalises the BDF+ spelling: a file reserving `BDF+D` reports `'EDF+D'`, because the two mean the same thing.

`headerBytes` is the only field that is computed, not read: 256 for the fixed header plus 256 per signal. Every data record offset is derived from it, so it has to be the size the layout uses. Writers that fill in the length field carelessly are common enough to have their own warning, `HEADER_BYTES_MISMATCH`, and trusting the field over the arithmetic would put every sample at the wrong offset. `declaredHeaderBytes` holds what the field said, as `declaredRecordCount` does for the record count, so a caller auditing how a recording was written can see both.

### EdfSignal

```ts
interface EdfSignal {
  index: number;              // position in the file, 0-based, stable when labels collide
  label: string;
  transducer: string;
  physicalDimension: string;  // the unit, e.g. 'uV'
  physicalMin: number;
  physicalMax: number;
  digitalMin: number;
  digitalMax: number;
  prefiltering: string;
  samplesPerRecord: number;
  reserved: string;
  isAnnotations: boolean;     // true for 'EDF Annotations' / 'BDF Annotations'
  samplingRate: number;       // samplesPerRecord / recordDuration, in Hz
  byteOffsetInRecord: number; // where this signal's samples start inside one record
}
```

`header.signals` holds every signal, including annotation channels. `file.dataSignals` and `file.annotationSignals` split it in two on `isAnnotations`. `file.timekeepingSignal` is the channel a record's start time is read from. EDF+ puts that TAL first in the first annotation channel, but a channel declared with zero samples per record has a zero-byte slot and can hold nothing, so it is the first channel with room, which is not always the first declared. Match on `index`, not on `label`, when you need to be certain which channel you have: labels are free text and aren't guaranteed unique.

### Diagnostic

Diagnostics are the non-fatal observations edf2csv makes about a file. They are the same objects the CLI prints as `warning:` lines and writes into `metadata.json`.

```ts
interface Diagnostic {
  code: DiagnosticCode;
  severity: 'warning';
  message: string;
  /** What the user can do about it. Omitted when there is nothing useful to say. */
  hint?: string;
}
```

`DiagnosticCode` is a closed union, so a `switch` over it type-checks:

```text
MIXED_SAMPLING_RATES       DISCONTINUOUS              RECORD_COUNT_UNKNOWN
RECORD_COUNT_MISMATCH      TRAILING_BYTES             DEGENERATE_DIGITAL_RANGE
DEGENERATE_PHYSICAL_RANGE  UNUSABLE_PHYSICAL_RANGE    INVERTED_PHYSICAL_RANGE
DUPLICATE_LABEL            EMPTY_LABEL                NO_ANNOTATIONS
ANNOTATION_DECODE_FAILED   COMMA_DECIMAL              LARGE_OUTPUT
NO_SIGNAL_CHANNELS         NO_SAMPLES                 STALE_OUTPUT
INPUT_CHANGED              EMPTY_WINDOW               TIME_RESOLUTION
VALUE_RESOLUTION           HEADER_BYTES_MISMATCH      NONPRINTABLE_LABEL
FORMULA_LABEL              START_TIME_UNREADABLE      LEAP_SECOND_START
START_DATE_MISMATCH        MISSING_EDF_PLUS_MARKER    STDOUT_UNSUPPORTED
EMPTY_RATE_WINDOW
```

`file.diagnostics` holds only the ones the header parser can raise. Conversion adds more, so `convert()` returns its own combined list.

A problem serious enough that no trustworthy output is possible throws an `EdfError` instead:

```ts
class EdfError extends Error {
  readonly code: EdfErrorCode;
  readonly hint: string | undefined;
}

type EdfErrorCode =
  | 'FILE_TOO_SMALL'
  | 'BAD_HEADER_FIELD'
  | 'NO_DATA_RECORDS'
  | 'INVALID_SIGNAL_COUNT'
  | 'INVALID_RECORD_DURATION'
  | 'NO_SAMPLES'
  | 'UNREADABLE';
```

`UNREADABLE` covers a missing file, a directory passed where a file was expected, a path that runs through a regular file (`rec.edf/inner`), something that is not a regular file, such as a socket or a fifo, a permission failure, and a file that changed size while being read. It is also what a method throws on a file that has already been closed. Branch on `code`, never on the message text.

## Streaming samples

`readRecords` walks the data records in batches sized by a byte budget, without loading the whole file. Peak memory stays flat: a 4 GB recording and a 4 MB one use the same working set.

```ts
interface ReadRecordsOptions {
  startRecord?: number;  // inclusive, defaults to 0
  endRecord?: number;    // exclusive, defaults to the file's record count
  chunkBytes?: number;   // read budget per batch, defaults to DEFAULT_CHUNK_BYTES (8 MiB)
}

interface RecordBatch {
  firstRecordIndex: number;  // index of this batch's first record within the file
  recordCount: number;
  data: Uint8Array;          // recordCount * header.recordBytes bytes
}
```

A record bound that is not a whole number, and a `chunkBytes` that is not a positive one, are refused as `OptionError`s that name the option. A fractional `startRecord` would decode samples from the middle of a record, and `chunkBytes: NaN` used to come back as a `RangeError` from inside Node's allocator. The refusal quotes the value the same way as every other refusal in this package: numbers bare, everything else in quotes so its type shows. So `startRecord: '1'` reads `got "1"`, not `got 1`, in a sentence about not being a number. Bounds outside the file are clamped, not refused: `startRecord: -1` starts at 0, and an `endRecord` past the last record stops at it.

Samples aren't decoded for you. `sampleAt(batch, recordOffset, signal, sampleIndex)` returns the raw digital integer and handles the two byte layouts EDF and BDF use (BDF's 24-bit little-endian values are sign-extended correctly). `recordOffset` is the record's position within the batch, from 0 to `batch.recordCount - 1`, not its index in the file. Add `batch.firstRecordIndex` when you need the absolute index.

`sampleAt` checks both bounds since 0.8.62: the record's position in the batch and the sample's position in the record. Before that, a read past the batch returned a plausible `0` for every sample, and a read past the channel's own samples returned the *next* channel's data: a 256-sample channel asked for sample 261 answered 243, a value from the recording that belongs to another column. Since 0.8.72 the channel is checked too. It has to belong to this recording: an element of `header.signals`, or of the `annotationSignals`, `dataSignals` and `selectChannels` subsets taken from it. A channel from a *different* open file names a position in that file's records, and reading it here returned whatever this file holds at that position. A `.bdf` channel handed to a `.edf` file returned `0 74 147 219 290`, the first EDF channel's samples. `offsetOf` and `annotationBytes` take the same channel and check it the same way, and since 0.8.73 they also check `recordOffset`. Before that, `offsetOf(batch, -5, signal)` returned `-1300`, and `offsetOf(batch, 1.5, signal)` returned a position half a record in, which pairs the back half of one record with the front of the next (the reason `readRecords` refuses a fractional `startRecord`). `annotationBytes` returned an empty slice, which looks like a record carrying no annotations, not a record the batch does not hold. Since 0.8.97 all three check the batch's bytes as well as its record count, because all three read `batch.data`. Before that, a batch-shaped object carrying something else got an answer instead of an error. `sampleAt` returned `513` for a plain array of four numbers, a digital code this recording could have held, and `0` for a `Float64Array`, the commonest sample in any recording. `annotationBytes` returned twenty numbers, which were not bytes of anything, as if they were the annotation channel's contents.

To get physical units, build a scaler once per signal and apply it per sample.

```ts
type Scaler = (digital: number) => number;
function makeScaler(signal: EdfSignal): Scaler;
```

```js
import { EdfFile, makeScaler } from 'edf2csv';

const file = await EdfFile.open('/data/recordings/sleep-study.edf');
try {
  const signal = file.dataSignals.find((s) => s.label === 'EEG Fpz-Cz');
  if (!signal) throw new Error('channel not found');

  const scale = makeScaler(signal);
  const { recordDuration } = file.header;

  let count = 0;
  let sum = 0;
  let peak = 0;

  for await (const batch of file.readRecords()) {
    for (let r = 0; r < batch.recordCount; r++) {
      const recordStart = (batch.firstRecordIndex + r) * recordDuration;

      for (let i = 0; i < signal.samplesPerRecord; i++) {
        const digital = file.sampleAt(batch, r, signal, i);
        const microvolts = scale(digital);
        const timeSeconds = recordStart + i / signal.samplingRate;

        if (count < 3) console.log(timeSeconds.toFixed(8), digital, microvolts);
        count++;
        sum += microvolts;
        if (Math.abs(microvolts) > Math.abs(peak)) peak = microvolts;
      }
    }
  }

  console.log(`${count} samples, mean ${(sum / count).toFixed(3)}, peak ${peak.toFixed(3)}`);
} finally {
  await file.close();
}
```

```text
0.00000000 0 0.06105006105006105
0.00390625 74 9.096459096459096
0.00781250 147 18.00976800976801
768 samples, mean 0.061, peak 122.161
```

The `recordStart` arithmetic above makes two assumptions, and EDF+ guarantees neither.

The first is that the records are contiguous. An EDF+D file need not be: only the per-record timekeeping annotation says where each record sits.

The second is that the first record starts at zero, which a *continuous* file need not do either. `fractional-start.edf` is EDF+C with records at 0.5, 1.5 and 2.5 seconds: contiguous, and half a second later than `index * recordDuration` puts them. The recipe above times its first sample at 0.000. `convert()` writes 0.500 for the same sample, and the annotation onsets in the file keep their correct values, so an analysis built on the recipe puts events half a second away from the samples they describe.

For any EDF+ file, continuous or discontinuous, read `recordStarts` from `readAnnotations()` and use that array. The conversion does the same, which is why its `time_s` and its `annotations.csv` agree.

`EdfFile.readOrigin()` is the cheaper option. It reads at most sixteen records instead of the whole annotation channel, and it is enough only for a continuous recording, where the records are contiguous and one offset places all of them:

```js
// EDF+C only. On an EDF+D file this is wrong for every record after a gap.
const origin = (await file.readOrigin()) ?? 0;
const recordStart = origin + (batch.firstRecordIndex + r) * recordDuration;
```

Check `header.continuity` before reaching for it. On `discontinuous.edf`, whose records sit at 0, 1 and 10 seconds, that arithmetic puts the third record at 2, nine seconds from where the file says it is and from where `convert()` writes it. The conversion takes this shortcut for `EDF+C` and reads every record's own start time for `EDF+D`.

`makeScaler` evaluates `gain * (offset + digital)`, EDFlib's arrangement of the line through the two calibration points. The direct ordering, `(digital - digitalMin) * gain + physicalMin`, loses low bits to cancellation on a channel spanning plus or minus 800 uV: digital 0 comes out as 0.19536019536019467 when the exact value is 0.19536019536019536. The arrangement used here keeps the intermediate value small and returns the correctly rounded result, which is also bit-for-bit what pyEDFlib and EDFbrowser produce.

When `digitalMax === digitalMin` there is no mapping, so the scaler returns `NaN` for every sample and the CSV writer leaves those cells empty. A gain of zero has two different causes. A flat physical range, with minimum equal to maximum, is a defined mapping, so `physicalMin` is returned and written normally. A range that is not flat but whose gain *underflows* to zero, such as -1e-320 to 1e-320 over the full 16-bit range, has no mapping: 3e-325 is smaller than the smallest double, so `NaN` is returned and those cells are left empty, as for an overflowed span. In each case the header parser has raised `DEGENERATE_DIGITAL_RANGE`, `DEGENERATE_PHYSICAL_RANGE` or `UNUSABLE_PHYSICAL_RANGE`. Check `Number.isNaN` if you use `makeScaler` directly.

The scaler takes one digital sample and, since 0.8.99, refuses anything that is not a number. `+` on a string concatenates, so `scale('42')` pasted the text onto the offset (`0.5 + '42'` is `'0.542'`) and returned `0.066` uV, where digital 42 is `5.189`. That value is in range, in the right unit and at the right precision, and wrong by a factor of seventy-eight. `null` and `true` read as digital 0 and 1. The direct arrangement above subtracts, which converts its argument to a number, so it answered those correctly, and the two orderings disagreed about the same argument.

Two related helpers, used to pick CSV precision:

```ts
function quantizationStep(signal: EdfSignal): number;
function decimalsForSignal(signal: EdfSignal, max?: number): number;  // max defaults to 100
```

`quantizationStep` is the smallest physical change one digital unit can express. `decimalsForSignal` is two places past that step, capped at `max`. At that precision no two adjacent digital codes round to the same text. A typical EEG channel gets 3. The cap defaults to 100 because that is the most `toFixed` will print. It was 20 until 0.4.74, which cost a magnetometer channel most of its digital codes.

### The batch buffer is reused

This is the only contract in the API that fails silently if you get it wrong.

`readRecords` allocates a single buffer and refills it on every iteration. `batch.data` is a view into that same buffer, not a fresh copy. Once the loop turns over, anything you kept a reference to now shows the *next* batch's bytes.

```js
// WRONG. Every entry is a view of one buffer that keeps being overwritten.
const kept = [];
for await (const batch of file.readRecords()) {
  kept.push(batch.data);
}
// kept[0] no longer holds what it held when it was pushed.
```

The views are distinct objects over shared memory, and the obvious test for sharing gives the wrong answer. `kept[0] === kept[1]` is false, because each iteration hands you a new `Uint8Array`. What they share is the buffer: `kept[0].buffer === kept[1].buffer`, all at offset 0, so you are holding three views of the same bytes.

They do not all end up equal either. The final batch is usually short: the 18.7 MB recording this page reads gives two 8 MB batches and a 2.7 MB one. So after the loop, `kept[0]` shows the last batch's bytes as far as they go, and the *previous* batch's bytes beyond that. It ends up holding parts of two batches, which produces plausible-looking numbers and no error.

```js
// CORRECT. Copy what you intend to keep.
const kept = [];
for await (const batch of file.readRecords()) {
  kept.push(new Uint8Array(batch.data));
}
```

Copy with `new Uint8Array(batch.data)`, not `batch.data.slice()`. `batch.data` is typed as a `Uint8Array`, and on a plain `Uint8Array` the two do the same thing. But at runtime you receive a Node `Buffer`, whose `slice()` is an alias for `subarray()` and returns another view of the same memory. `new Uint8Array(...)` copies whichever of the two you are handed.

The same applies to anything derived from the buffer without copying, including `annotationBytes()`, which returns a `subarray` of it. Decoded values are safe: the numbers `sampleAt` returns are copies, and so are strings decoded from the bytes. The rule applies only to buffers and buffer views.

A small `chunkBytes` changes how often the buffer is refilled, not the results. The minimum batch is one record, so `chunkBytes: 1` still reads a whole record at a time. A value that is not a positive number (`0`, a negative, `NaN`, `Infinity`) is an `OptionError` naming the option, not a `RangeError` from inside `Buffer.alloc`.

## Reading annotations

```ts
interface Annotation {
  onset: number;             // seconds from the start of the recording
  duration: number | null;   // null when the TAL stated no duration that could be read
  text: string;
  recordIndex: number;       // the data record this annotation was stored in
  durationUnreadable?: true; // the file stated a duration and it is not a number
}
```

`readAnnotations()` returns every event in the file, the start time each record declares, and five counts of what could not be decoded. The counts are kept apart because each records a different loss.

`malformed` counts unreadable TALs that cost events. `malformedTimekeeping` counts unreadable TALs in first position, where a record's start time is stored, so what they cost is a record's position. The two are not nested; neither contains the other. A bare timekeeping TAL that fails is counted only in the second, so `malformed` can be 0 while `malformedTimekeeping` is 1. Three of this repository's own fixtures do that, and it makes `malformed - malformedTimekeeping` a negative number, not a count of anything. The overlap is `malformedTimekeepingWithText`: TALs in first position that also carried events after the start time, which the format allows and writers do. Those lost both, so they are counted in *both* of the other two, never in only one, and `malformed + malformedTimekeeping - malformedTimekeepingWithText` is the number of TALs that failed.

`unreadableDurations` counts events that were kept whole except for a duration the file stated and the decoder could not read. `negativeDurations` counts events whose duration read as a number below zero, which is not a length of time. That value is written out as the file gave it, so nothing about the row looks wrong.

A `duration` of `null` can mean the file gave no duration, or gave one that could not be read. An event written with a duration of `abc` comes back with `duration: null`, the same value as an event that never had a duration. `unreadableDurations` tells you it happened, and the conversion raises `ANNOTATION_DECODE_FAILED` for it.

```js
import { EdfFile } from 'edf2csv';

const file = await EdfFile.open('/data/recordings/sleep-study.edf');
try {
  if (file.annotationSignals.length === 0) {
    console.log('no annotation channel: this is plain EDF, not EDF+');
  } else {
    const { annotations, recordStarts, malformed } = await file.readAnnotations();
    console.log(`${annotations.length} annotations, ${malformed} unreadable`);

    for (const event of annotations) {
      console.log(event.onset, event.duration ?? '-', JSON.stringify(event.text), event.recordIndex);
    }
    console.log('record starts', [...recordStarts]);
  }
} finally {
  await file.close();
}
```

```text
3 annotations, 0 unreadable
0.5 1 "Sleep stage W" 0
1.25 - "Lights off" 1
2 0.5 "Seizure onset" 2
record starts [ 0, 1, 2 ]
```

Three things to know about this method.

It reads only the annotation channel, seeking to it inside each record instead of pulling whole records through memory. On a multi-gigabyte recording that's a few kilobytes of I/O.

It always scans the entire file, even when you only care about a window. Writers aren't required to store an annotation in the record its onset falls in, and some put every annotation in the first record, so reading only a window's records would drop events that belong in it.

The returned annotations are sorted by `onset`, then by `recordIndex`. `recordStarts` has one entry per data record, `null` where the record carried no readable timekeeping annotation. The timekeeping entry itself is never returned as an annotation, because it has an onset and no text.

To decode annotation bytes yourself, use `decodeRecordAnnotations(bytes, recordIndex)`, which handles one record's worth of the channel. If you're already streaming records, pair it with `file.annotationBytes(batch, recordOffset, signal)` to avoid a second pass. It returns a `DecodedRecordAnnotations`:

```ts
interface DecodedRecordAnnotations {
  recordStart: number | null;   // from the leading timekeeping TAL, null when unreadable
  annotations: Annotation[];
  malformed: number;                     // unreadable TALs that cost events
  malformedTimekeeping: number;          // unreadable TALs in first position, costing a record's time
  malformedTimekeepingWithText: number;  // counted in both of the above, never only one
  unreadableDurations: number;           // events kept whose duration is not a number
  negativeDurations: number;             // events kept whose duration is below zero
}
```

The warnings are raised from these five counts. Here they are per record: summed across the records you decode, they give what `readAnnotations` reports for the whole file.

## convert: run a full conversion

```ts
function convert(inputPath: string, options?: ConvertOptions): Promise<ConvertResult>;
```

The CLI calls this function. It opens the file, reads the annotation channel, builds a plan, creates the output directory, streams every rate group in a single pass over the data records, and writes `channels.csv`, `annotations.csv` when there's an annotation channel, and `metadata.json`.

### ConvertOptions

```ts
interface ConvertOptions {
  // channel and window selection
  channels?: readonly string[];   // labels, case-insensitive, or '#N' by position
  start?: number;                 // seconds on the recording's clock; may be negative
  duration?: number;              // seconds; mutually exclusive with `end`
  end?: number;                   // seconds; mutually exclusive with `duration`
  annotationsOnly?: boolean;      // skip the signal files entirely
  decimals?: number;              // fixed precision instead of per-channel

  // shape and encoding
  layout?: 'wide' | 'long';       // 'wide' (default), or one table of time_s/channel/value
                                  // any other value is an OptionError, as on the CLI
  gzip?: boolean;                 // compress every CSV, giving each a .csv.gz name
  bom?: boolean;                  // start each CSV with a UTF-8 byte order mark

  // output
  outputDir?: string;             // defaults to defaultOutputDir(inputPath)
  force?: boolean;                // write into an existing output directory
  checksum?: boolean;             // record a SHA-256 of the input in metadata.json
  toStdout?: boolean;             // stream the single table to stdout, write no files
  onProgress?: (progress: ConversionProgress) => void;

  // Quoted back in time-range errors so they name the value the caller gave, not its
  // parsed form. Optional; the parsed seconds are used when absent. Text, and checked to
  // be since 0.8.91: an object reached the sentence as "[object Object]".
  startText?: string;
  durationText?: string;
  endText?: string;
}

interface ConversionProgress {
  recordsDone: number;
  recordsTotal: number;   // endRecord - startRecord
  bytesWritten: number;
}
```

`start`, `duration` and `end` are plain numbers of seconds here, not the `5m` or `00:30:00` strings the CLI accepts. `start` and `end` may be negative, because they name a position on the recording's own clock, and that clock can begin before zero. `duration` is a length and may not be negative. Use `parseTimeSpec` if you want to accept those forms from your own users. Passing both `duration` and `end` throws a `TimeRangeError`, as does a window that starts at or past the end of the recording.

`onProgress` fires once per batch of records read, not once per record, so on a small file it may fire only once. On a run that reads no data records for signals, it never fires at all. Four ordinary cases do that: `annotationsOnly`, a recording with no signal channels, a window landing where the recording has no data, and a `channels` selection whose channels carry none. A caller driving a progress display should treat the promise returned by `convert` as the completion signal and `ConvertResult` as the record of what happened. `onProgress` reports work in flight, and those four runs have none. `bytesWritten` counts characters as the signal writers flush them, so it's zero until the first flush. For the same reason, the last value it reports is short of the finished file by whatever was still in the buffers when the final batch ended: up to one flush threshold per signal file, which is a megabyte each. A 400-record recording that writes 6,251,463 bytes reports 5,243,023. Use it as a progress signal, not a byte count: `ConvertResult.files` has the rows written, and the files on disk have the bytes.

`defaultOutputDir(inputPath)` gives the directory `convert` would choose on its own: the input filename with its extension replaced by `_csv`, next to the input. `defaultOutputDir('/data/recordings/sleep-study.edf')` is `/data/recordings/sleep-study_csv`.

### ConvertResult

```ts
interface ConvertResult {
  outputDir: string;         // "-" under toStdout, where no directory is made
  files: WrittenFile[];      // { name: string; rows: number }
  readerHungUp: boolean;     // a toStdout reader closed the pipe before the end
  annotationCount: number;   // rows written to annotations.csv
  diagnostics: Diagnostic[]; // header, plan and stale-output diagnostics combined
  plan: ConversionPlan;
  file: EdfFile;             // already closed; header and diagnostics still readable
  elapsedMs: number;
}
```

`files` lists only the files that were written, in the order they were written: the signal CSVs first, then `annotations.csv` if the recording has an annotation channel, then `channels.csv`. `metadata.json` is always written but is not in the list.

`toStdout` is the exception to both descriptions above. No directory is made, so `outputDir` is `-`, the conventional name for the stream and not a path to join anything onto. No file is written either, so the single `files` entry names the table rather than a file: `signals.csv`, or `signals.csv.gz` under `gzip`. Its `rows` is the count the command line reports. The entry has a `name` only so that it has one, and there is nothing on disk to open by it. `annotationCount` is `0` whatever the recording holds, because a stream carries one table and `annotations.csv` is not it. `--info` reports the same thing: since 0.8.31 its `OUTPUT` column reads `(stdout)` and the JSON's `output_file` is `-`.

`result.file` is closed before `convert` returns. Its `header`, `recordCount` and `diagnostics` are plain data and stay readable, but `readRecords` and `readAnnotations` on it throw `UNREADABLE`. Open the file yourself with `EdfFile.open` if you want to keep reading after converting.

`changedSinceOpen()` is the exception. It keeps working on a closed file, because `convert` calls it before it returns and caches the answer, so `await result.file.changedSinceOpen()` agrees with whether the result carries an `INPUT_CHANGED` diagnostic. Until 0.4.38 it returned `false` on a closed file, which let the result contradict itself. On a file you closed yourself without calling it first, it throws `UNREADABLE`, since a closed descriptor cannot answer.

`sha256()` is what `--checksum` uses. It hashes the `fileSize` bytes that were there when the file was opened,
through the descriptor already open on them, and returns the digest as hex. Reading the path again later would hash
whatever has that name by then, and for a recording still being written, that is a different file. It needs the file
open, so call it before `close()`.

```js
import { EdfFile } from 'edf2csv';

const file = await EdfFile.open('/data/recordings/sleep-study.edf');
let digest;
try {
  digest = await file.sha256();              // hex, over file.fileSize bytes
} finally {
  await file.close();
}
```

`modifiedAtOpenMs` is the file's modification time when it was opened, in milliseconds, and the value
`changedSinceOpen()` compares against. It is a raw number, not a `Date`, because `new Date(ms).getTime()`
truncates to whole milliseconds. Comparing that against a later `fstat`, which carries the filesystem's
sub-millisecond precision, reported every undisturbed conversion as one whose input had changed during the run.

### A conversion with options

```js
import { convert } from 'edf2csv';

const result = await convert('/data/recordings/sleep-study.edf', {
  outputDir: '/data/exports/epoch-42',
  force: true,
  channels: ['EEG Fpz-Cz', 'Temp rectal'],
  start: 1,
  duration: 1,
  checksum: true,
  onProgress: (p) => console.log(`records ${p.recordsDone}/${p.recordsTotal}`),
});

console.log(result.outputDir, `in ${result.elapsedMs}ms`);
for (const written of result.files) console.log(`  ${written.name} ${written.rows} rows`);
console.log('window', result.plan.range);
console.log('estimate', result.plan.estimate);

for (const note of result.diagnostics) {
  console.log(`${note.severity}: [${note.code}] ${note.message}`);
  if (note.hint) console.log(`         ${note.hint}`);
}
```

```text
/data/exports/epoch-42 in 14ms
  signals_256hz.csv 256 rows
  signals_1hz.csv 1 rows
  channels.csv 3 rows
window {
  startSeconds: 1,
  endSeconds: 2,
  startRecord: 1,
  endRecord: 2,
  isWholeRecording: false,
  recordingStartSeconds: 0,
  recordingEndSeconds: 3
}
estimate { rows: 257, bytes: 5172, exceedsSpreadsheetLimit: false }
warning: [MIXED_SAMPLING_RATES] Channels use 2 different sampling rates (256 Hz, 1 Hz).
         They are written to one file per rate so no channel is resampled.
```

Two channels were requested at two different rates, so two signal files came back. `channels.csv` still has a row for all three channels in the recording, with `converted` set to `no` for the one that was filtered out.

The warning names two rates, not the file's three, because it describes the conversion, not the recording. The header parser raises its own warning, which counts every channel and knows nothing about `channels`, and `convert` replaces that one with this one (see `withoutFileRateWarning`).

### Errors from convert

`convert` throws five distinct error types. All of them are exported, so `instanceof` works.

| Type | When |
| --- | --- |
| `EdfError` | The recording can't be read or its header is unusable. Has `code` and `hint`. |
| `ConversionError` | The output can't be written, the recording stopped being readable part way through, the request can't be carried out, or your own callback threw. `code` is `OUTPUT_EXISTS`, `OUTPUT_UNWRITABLE`, `INPUT_OUTPUT_COLLISION`, `INPUT_UNREADABLE`, `UNSUPPORTED_REQUEST`, `CALLBACK_FAILED` or `WRITE_FAILED`. |
| `OptionError` | An option is not a value this can act on: `decimals` outside 0 to 20 or not a whole number, a `start` or `end` that is not a finite number of seconds, a `duration` that is not a non-negative one, a `layout` that is neither `"wide"` nor `"long"`, a `channels` value that is not a list of channel names or is a list that names nothing, an `outputDir` that is not a path, any of `annotationsOnly`, `gzip`, `bom`, `force`, `checksum` and `toStdout` given something other than a boolean, or an `onProgress` that is not a function. Other functions raise it for a bad argument too, as described below. |
| `ChannelSelectionError` | A `channels` term matched nothing, or `#N` named a position the file doesn't have. |
| `TimeRangeError` | The requested window is empty, inverted, past the end, or over-specified. |

`CALLBACK_FAILED` means your `onProgress` threw. It carries the original error as `cause`, so your callback's stack trace survives, and the conversion stops instead of writing on into a directory whose owner has just failed. Until 0.4.38 this came back as `WRITE_FAILED` reading `Writing to "out" failed: <your message>`, which told you to check a destination that was working.

`OptionError` is raised before the output directory is created, so a rejected option leaves nothing on disk. The command line has always rejected these values. The library did not until 0.4.33: `decimals: NaN` wrote whole numbers into a column you had asked for decimals in, with no warning.

For `channels`, a list that names nothing is an empty array, or one holding only blanks, which is what an empty string split on commas produces. An `outputDir` that is not a path is `""`, or, until 0.8.50, anything that was not a string: `42` reached `path.join` and failed with `TypeError: The "path" argument must be of type string`, and `null` was not refused anywhere, so the rows went to `<recording>_csv` beside the input and the call reported success. Each boolean option is read as `=== true` where it is used, which is why other values are refused: `gzip: 1` wrote plain CSVs under plain names, and `annotationsOnly: 'true'` wrote every signal the caller asked to leave out. `onProgress` is the only option that is called instead of read. Until 0.8.36, a value that was not a function passed every other option check, claimed the destination, wrote rows into it, and then failed inside the writing loop as a `ConversionError` reporting a callback that threw, for a call that supplied none.

Since 0.9.3, `convert` and `buildPlan` also check the option bag itself. Each declares it with a default of `{}`, which covers `undefined` and nothing else. Before that, `convert('rec.edf', 'out')`, where a string in the option bag's place looks like a destination, read its properties off the string, got `undefined` for every one, and converted to `rec_csv` beside the input, reporting success. `convert('rec.edf', null)` was a `TypeError` naming a property of this package's own parameter.

The first argument is checked the same way. An `inputPath` that is not a string, such as an option bag passed by mistake or an array of paths, is refused instead of being handed to `fs`, which answered `Cannot read "[object Object]"` as though the recording were the problem. `EdfFile.open` and `defaultOutputDir` make the same check on their own argument, so reading a header without converting, or asking where a conversion would write, gives the same answer to the same mistake.

`readRecords` checks `startRecord`, `endRecord` and `chunkBytes` the same way. Until 0.8.28 they came back as `EdfError`s coded `BAD_HEADER_FIELD` and `UNREADABLE`, codes that blame the recording for a value the caller passed. Since 0.9.2 it also checks the option bag those three arrive in. The default `= {}` covers `undefined` and nothing else, so before that `readRecords(42)` and `readRecords('x')` read `undefined` for every property and read every record as though no options were given, while `readRecords(null)` was a `TypeError` naming a property of this package's own parameter.

`buildPlan` checks the recording it is told about as well as the options. Until 0.8.64, a missing `recordCount` or `recordDuration` produced a plan with `estimate.rows: 0` and no error, and a negative one came back as `TimeRangeError: --start 0s is at or past the end of this -5s recording`, naming a flag the caller never passed. Since 0.9.0 it also checks the channels for the two fields it reads that `assertSignals` does not. That checker asks for `index`, `label` and `isAnnotations`, which is what its other two callers read, but `buildPlan` groups by `samplingRate` and counts rows from `samplesPerRecord`. A list carrying only the three came back as `hz must be a sampling rate in hertz, got undefined`, naming a parameter three calls down to a caller who passed `signals`, and `samplesPerRecord: 2.5` came back as `estimate.rows: 394.5`, half a row. Zero samples and a rate of zero or `Infinity` are still accepted, since a header can state all three.

`resolveRange` checks `recordCount` and `recordDuration` since 0.8.75, and `recordStarts` since 0.8.89. A string is iterable, so `recordStarts: 'x'` was spread into its characters and came back as a range that covered no records and called itself the whole recording, while a number came back as `TypeError: recordStarts is not iterable`. Since 0.9.1 it also checks what the list holds, which is where that failure lands: `recordStarts: ['a', 'b', 'c']` came back with `endRecord: 0` and `isWholeRecording: true` over the same three records, because every comparison against a string is false and the span falls back to the contiguous one. `NaN` took the same route. Since 0.9.15 it checks the list's length against what the field is documented to be, the "true start time of each data record": `recordStarts: [0]` on a three-record recording came back with `endRecord: 1` and `isWholeRecording: true`, calling one record of the three the whole recording. An empty list is allowed, since that is how "no record times are known" arrives, and `null` is still accepted for a record whose position is not known. `resolveRange` also checks the option bag. It is the function `buildPlan` calls, exported with its own signature block, and called directly it answered `resolveRange({ start: 1, recordDuration: 1 })` with a window over no records, while `resolveRange(42)` resolved too, since reading `.start` off a number gives `undefined` and does not throw.

`describeFormat`, `formatRate`, `formatRates`, `rateSlug` and `formatWallClock` check their arguments too, and did not until 0.8.63. Before that, `describeFormat(file)`, given the `EdfFile` instead of its `header`, answered `"EDF"` for a discontinuous BDF+ recording, and `rateSlug(NaN)` answered `"NaNhz"`, a file name this tool cannot write. Until 0.8.87 the `describeFormat` check asked about two of the three fields it reads: an object carrying `isBdf` and `isEdfPlus` and no `continuity` answered `"EDF+ (continuous)"`, since the parenthetical treats anything but `EDF+D` as continuous. `rateSlug(-1)` answered `"-1hz"` until 0.8.78. Zero and `Infinity` are still accepted, since a header can state both. `formatWallClock` takes a `Date` or `null` and refused everything else except the falsy values, which an `if (!date) return null` above the check returned as `null`. So `formatWallClock(0)`, the epoch and the obvious thing to hold beside a `Date`, answered with this tool's word for a recording that has no start instant. That was fixed in 0.8.86.

`makeScaler` checks the signal it is handed. Until 0.8.61, `makeScaler({})` returned a working function that gave `NaN` for every sample, since `digitalMax === digitalMin` is true of an object with neither field. That is the same answer a channel whose header contradicts itself gets, with no way to tell the two apart. `quantizationStep` and `decimalsForSignal` read the same four fields and share that check since 0.8.76. Before that, `quantizationStep({})` answered `0`, the step of a channel whose header contradicts itself, and `decimalsForSignal(42)` answered `3`, the precision an ordinary EEG channel gets. `decimalsForSignal`'s second argument, the ceiling, which defaults to 100 because `toFixed(101)` throws, is checked since 0.8.90. `Math.min` passed it straight through, so `decimalsForSignal(signal, -5)` answered `-5` and `decimalsForSignal(signal, 'x')` answered `NaN`, each a `RangeError` from `toFixed` one call later. It has no upper bound, because a ceiling nothing can reach is how you ask what a channel would need without one, and it now also applies to the three-place fallback, which used to ignore it.

`selectChannels` and `buildColumnNames` check the channel list as well as the terms. Until 0.8.60 a bad first argument came back as `TypeError: signals.filter is not a function`, and `buildColumnNames('ECG')` returned `Map { null => 'undefined_chundefined' }` with no error, because a string is iterable. Since 0.8.88 the check asks for the fields their callers read, not only `index`. Before that, `selectChannels([{ index: 0 }], ['ECG'])` reached `TypeError: Cannot read properties of undefined (reading 'toLowerCase')`, the same failure one level down, and `buildColumnNames([{ index: 0 }])` returned `Map { 0 => null }`. A channel with no label is named `signal_0`, so `null` is not a column name this tool writes.

`decodeRecordAnnotations` checks the bytes it is handed. A bad value used to come back as `TypeError: bytes.subarray is not a function`, which names one of its own local variables. Since 0.8.85 it asks for a view of *bytes*. A typed array with wider elements has both the index accessor and the `subarray` the decoder uses, so `decodeRecordAnnotations(new Float64Array(2), 0)` did not fail: it read sixteen bytes as two doubles and reported a record with nothing malformed in it. Since 0.8.77 it also checks `recordIndex`, the argument it does not read but writes onto every `Annotation` it returns. `decodeRecordAnnotations(bytes, 'x')` produced events whose `recordIndex` was the string, and leaving it out, which is easy to do beside `annotationBytes(batch, recordOffset, signal)`, produced events with the field missing. Since 0.9.14 it has to be a *safe* whole number. `Number.isInteger` is true of `1e300` and of 2^53 + 2, and past 2^53 a double cannot tell one whole number from the next, so neither can name a record. Such a value went onto every event and into `record_index`, where a join reads it, as `1e+300`.

`parseHeader` checks both of its arguments. Every count it reports about the data is derived from the byte count, so a byte count that was not a number produced a header claiming `NaN` records and a warning that said so, with no error. Since 0.9.4 the byte count has to be a whole number, which a file always has and `fs.stat` always reports. Before that, `parseHeader(bytes, 848.5)` came back with "0.5 bytes after the last complete data record were ignored" and `900.25` with "12.25 bytes", under `TRAILING_BYTES`, the code a script matches to decide a recording was truncated. Until 0.8.74 the bytes themselves were unchecked: a number or a plain object came back as `TypeError: bytes.subarray is not a function`, and a *string* of header text, which has a `length`, came back as an `EdfError` coded `FILE_TOO_SMALL`. That is the code a script matches to quarantine a truncated recording, raised for a recording nobody had read. The check added then asked `ArrayBuffer.isView`, which is true of every typed array and of `DataView`. Since 0.8.84 it asks for a view of *bytes*, one byte per element. A `DataView`, which is what a caller reading the header by hand with `getUint8` holds, reached the same `bytes.subarray is not a function`, and a `Float64Array` of 800 bytes reported itself as 100.

`sampleAt`, `offsetOf` and `annotationBytes` apply the same test to `batch.data` since 0.8.97, for the same reason: the record count was all they checked, and all three go on to read the bytes. The `Scaler` that `makeScaler` returns raises an `OptionError` too since 0.8.99, for a sample that is not a number: the sample is added to the offset, and `+` on a string concatenates.

```js
import { convert, EdfError, ConversionError, OptionError, ChannelSelectionError, TimeRangeError } from 'edf2csv';

try {
  await convert('/data/recordings/sleep-study.edf', { outputDir: '/data/exports/run-1' });
} catch (error) {
  if (error instanceof ConversionError && error.code === 'OUTPUT_EXISTS') {
    console.error('already converted; pass force: true to write into it');
  } else if (error instanceof EdfError) {
    console.error(`${error.code}: ${error.message}`);
    if (error.hint) console.error(error.hint);
  } else if (error instanceof ChannelSelectionError || error instanceof TimeRangeError) {
    console.error(error.message);
  } else {
    throw error;
  }
}
```

`ConversionError.code` is one of `OUTPUT_EXISTS`, `OUTPUT_UNWRITABLE`, `INPUT_OUTPUT_COLLISION` (an output file would resolve to the recording being read), `INPUT_UNREADABLE` (the reader failed after writing had begun), `UNSUPPORTED_REQUEST` (the flags cannot be carried out together), `CALLBACK_FAILED` (your `onProgress` threw) or `WRITE_FAILED`.

`ConversionErrorCode` is the type of that field, so you can name it in a handler's type: `function explain(code: ConversionErrorCode)`, a `Record<ConversionErrorCode, string>` of messages, or a `switch` the compiler checks for exhaustiveness. It could not be imported by name until 0.7.6, although `EdfErrorCode` and `DiagnosticCode` had been exported from the start.

`ChannelSelectionError` messages carry a suggestion when the term is close to an existing label, and `EdfError` and `ConversionError` both carry a `hint` describing what to do. Show both to your users instead of discarding them.

`WRITE_FAILED` means files were partially written. They are left on disk, incomplete, and shouldn't be used.

## Planning without converting

`buildPlan` works out what a conversion would produce, with no I/O beyond the header you already read. The `--info` estimate comes from it.

```ts
function buildPlan(input: PlanInput, options?: PlanOptions): ConversionPlan;

interface PlanInput {
  signals: readonly EdfSignal[];
  recordDuration: number;
  recordCount: number;
  hasAnnotationChannel: boolean;
  recordStarts?: Float64Array | null;  // true record start times, for EDF+D files
}

interface ConversionPlan {
  groups: RateGroup[];
  layout: 'wide' | 'long';             // a column per channel, or time_s/channel/value
  gzip: boolean;                       // whether the CSVs will be written compressed
  range: ResolvedRange;
  columnNames: Map<number, string>;    // signal index to CSV column name
  writeSignals: boolean;
  diagnostics: Diagnostic[];
  estimate: { rows: number; bytes: number; exceedsSpreadsheetLimit: boolean };
}

interface RateGroup {
  rate: number;              // Hz, shared by every channel in the group
  samplesPerRecord: number;
  fileName: string;          // 'signals.csv', or 'signals_256hz.csv' when rates differ
  timeDecimals: number;      // decimals used for the time_s column
  channels: PlannedChannel[];
  rows: number;              // rows this group's table gets under the window asked for
}

interface PlannedChannel {
  signal: EdfSignal;
  column: string;
  decimals: number;
}
```

`PlanOptions` holds the part of `ConvertOptions` needed before a byte is written: the selection (`channels`, `start`, `duration`, `end`, `annotationsOnly`, `decimals`) and the shape and encoding (`layout`, `gzip`, `bom`), since those decide the file names, the row count and the estimate.

```js
import { EdfFile, buildPlan, SPREADSHEET_ROW_LIMIT } from 'edf2csv';

const file = await EdfFile.open('/data/recordings/sleep-study.edf');
try {
  const plan = buildPlan(
    {
      signals: file.header.signals,
      recordDuration: file.header.recordDuration,
      recordCount: file.recordCount,
      hasAnnotationChannel: file.annotationSignals.length > 0,
    },
    { start: 0, duration: 10 },
  );

  for (const group of plan.groups) {
    console.log(`${group.fileName}  ${group.rate} Hz  ${group.channels.length} channels`);
  }
  console.log(plan.estimate);

  if (plan.estimate.exceedsSpreadsheetLimit) {
    console.log(`over ${SPREADSHEET_ROW_LIMIT} rows: not openable in Excel`);
  }
} finally {
  await file.close();
}
```

```text
signals_256hz.csv  256 Hz  1 channels
signals_128hz.csv  128 Hz  1 channels
signals_1hz.csv  1 Hz  1 channels
{ rows: 1155, bytes: 22749, exceedsSpreadsheetLimit: false }
```

`estimate.rows` is the total number of data rows across every signal file. `estimate.bytes` approximates their combined size as CSV text. It is good enough to warn on and is not meant to be exact. Under `gzip` it is not their size on disk at all, because it counts the bytes given to the compressor, not the bytes it writes. `exceedsSpreadsheetLimit` is true when any single file would pass 1,048,576 rows including the header.

When planning a window on a discontinuous file, pass `recordStarts`. Without it the planner assumes the records sit end to end, so a recording with a 95 second gap in the middle would have its window clipped to the amount of data, not the span of time it covers. `convert` derives this array itself from the timekeeping annotations.

If you build the array by hand, match that derivation. The two can differ on a record whose timekeeping TAL is unreadable. `convert` places such a record at `origin + index * recordDuration`, where `origin` comes from the first record that does state a start time. Filling it with `index * recordDuration` alone assumes the recording begins at zero:

```js
import { EdfFile, buildPlan } from 'edf2csv';

const file = await EdfFile.open('/data/recordings/sleep-study.edf');
try {
  const { recordStarts } = await file.readAnnotations();
  const origin = (await file.readOrigin()) ?? 0;
  const starts = Float64Array.from(recordStarts, (declared, index) =>
    declared ?? origin + index * file.header.recordDuration,
  );

  const plan = buildPlan(
    {
      signals: file.header.signals,
      recordDuration: file.header.recordDuration,
      recordCount: file.recordCount,
      hasAnnotationChannel: file.annotationSignals.length > 0,
      recordStarts: starts,
    },
    { start: 0.5, duration: 1 },
  );
  console.log(plan.estimate, plan.range.recordingStartSeconds);
} finally {
  await file.close();
}
```

On `lost-timekeeping-d.edf`, whose first record's TAL is unreadable while the rest say 1.5 and 2.5, filling from zero puts record 0 at 0, where the conversion puts it at 0.5. Planning `{ start: 0.5, duration: 1 }` against that estimates 2 rows, but the conversion writes 4.

`ResolvedRange` describes the window that was chosen:

```ts
interface ResolvedRange {
  startSeconds: number;      // inclusive
  endSeconds: number;        // exclusive, clamped to the end of the recording
  startRecord: number;       // first data record touching the window
  endRecord: number;         // one past the last data record touching the window
  isWholeRecording: boolean;
  recordingStartSeconds: number; // earliest record start, including EDF+D timing
  recordingEndSeconds: number;   // end of the latest record, including EDF+D timing
}
```

## Smaller exports

Column naming and channel selection, if you want the CLI's matching rules without the conversion:

```ts
function buildColumnNames(signals: readonly EdfSignal[]): Map<number, string>;
function selectChannels(
  signals: readonly EdfSignal[],
  terms: readonly string[],
): { signals: EdfSignal[]; ambiguous: { term: string; matched: EdfSignal[] }[] };
```

Column names come from the whole file, not from the current selection, so a channel always gets the same column whatever else was requested. An empty label becomes `signal_<index>`, and a label shared by two channels gets a `_ch<index>` suffix on both. `selectChannels` matches the exact label, ignoring case, accepts `#N` for a position, throws `ChannelSelectionError` on a term that matches nothing, and lists terms that matched several channels in `ambiguous`, so extra matches are never returned without notice.

Time parsing, if you want to accept the CLI's time forms:

```ts
function parseTimeSpec(input: string, optionName?: string, allowNegative?: boolean): number;  // seconds
function resolveRange(options: {
  start?: number;
  duration?: number;
  end?: number;
  recordDuration: number;
  recordCount: number;
  recordStarts?: Float64Array | null;
}): ResolvedRange;
```

`optionName` is used only in the error message, so pass whatever your own interface calls the option. `allowNegative` defaults to false. Pass true for a value that names a position, not a length, since a recording timed from its first record's timekeeping annotation can begin before zero. The CLI passes it for `--start` and `--end` but not for `--duration`. Since 0.9.13 it is read as `=== true`, like every flag in this package. A truthiness test reads some values that are not booleans as the opposite of what they say: `parseTimeSpec('-5s', '--duration', 'false')` returned `-5`, a negative length of time, which is what the argument exists to prevent. `'no'`, `{}` and `[]` went the same way. A value takes that form when it comes from a config file or a query string, which is the kind of input this function is documented for.

```js
import { parseTimeSpec } from 'edf2csv';

parseTimeSpec('1h30m', '--start');    // 5400
parseTimeSpec('00:30:00', '--start'); // 1800
parseTimeSpec('250ms', '--start');    // 0.25
parseTimeSpec('90', '--start');       // 90, a bare number is seconds
parseTimeSpec('-1h30m', '--start', true); // -5400, the sign applies to the whole value
```

Every refusal opens with `optionName`. The CLI passes the flag, so its messages read
`--start "1,5" is not a time I understand`. It is optional: leave it out and the refusals say
`The value`. Until 0.8.19 they said `undefined` there. A value that is not text is refused, not
coerced: `parseTimeSpec(30, '--start')` throws `TimeRangeError: --start must be given as text, not 30`.
A JSON config or a form field can deliver a value in that form. It is not read as 30 for the same
reason `channels: 'ECG'` is refused: a `Number(input)` lenient enough to accept it also accepts
`NaN`. Everything this function refuses is a `TimeRangeError` naming the option and the value.

Header parsing, for bytes you already have in memory:

```ts
function parseHeader(buf: Uint8Array, fileSize: number): EdfHeaderInfo;

interface EdfHeaderInfo {
  header: EdfHeader;
  recordCount: number;   // implied by the real file size
  trailingBytes: number;
  diagnostics: Diagnostic[];
}
```

`buf` must hold at least `256 + signalCount * 256` bytes. `fileSize` is the size of the whole file, which lets the parser derive the record count from the data and compare it with the header's claim.

Constants and small utilities:

```ts
const DEFAULT_CHUNK_BYTES: number;      // 8 * 1024 * 1024
const SPREADSHEET_ROW_LIMIT: number;    // 1_048_576
const TOOL_VERSION: string;             // the version written into metadata.json
const ANNOTATIONS_LABEL: string;        // 'EDF Annotations'
const BDF_ANNOTATIONS_LABEL: string;    // 'BDF Annotations'

function formatRate(hz: number): string;             // 256, 0.5, 12.5
function formatRates(rates: readonly number[]): string[];  // distinct rates render distinctly
function describeFormat(header: EdfHeader): string;  // 'EDF+ (discontinuous)'
function rateSlug(rate: number): string;             // '256hz', '12_5hz' — one rate, alone
function defaultOutputDir(inputPath: string): string;
function formatWallClock(date: Date | null): string | null;  // '2002-03-02T23:10:00'
```

Use `formatWallClock` when writing `startDateTime` out. EDF records a date and a time and no
timezone. `startDateTime` carries those digits as a UTC `Date` so they round-trip unshifted, which
makes it a container for the wall clock, not an instant. Serialising it with `toISOString()`
appends a `Z`, which asserts UTC. A reader who converts that to local time then moves the recording
by their own offset: 13:43:04 in the file becomes 08:43:04 in New York. `formatWallClock` drops the
`Z`, because the file does not say which zone it meant. It produces `start_datetime_local` in
`metadata.json` and the `Recorded` line in `--info`.

## Types exported for annotation

Every one of these is available through `import type { ... } from 'edf2csv'`:

`EdfHeader`, `EdfHeaderInfo`, `EdfSignal`, `RecordBatch`, `ReadRecordsOptions`, `Annotation`, `DecodedRecordAnnotations`, `Scaler`, `Diagnostic`, `DiagnosticCode`, `EdfErrorCode`, `ConversionErrorCode`, `ConvertOptions`, `ConvertResult`, `ConversionProgress`, `WrittenFile`, `ConversionPlan`, `PlanOptions`, `PlanInput`, `RateGroup`, `PlannedChannel`, `OutputEstimate`, `ChannelSelection`, `ResolvedRange`.

The classes `EdfFile`, `EdfError`, `ConversionError`, `ChannelSelectionError` and `TimeRangeError` are values, so they import normally and work with `instanceof`.
