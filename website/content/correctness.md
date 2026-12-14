---
title: How correctness is verified
description: What edf2csv checks, how it is compared against pyEDFlib, why the conversion formula is arranged the way it is, and what is not claimed
order: 7
---

## Eleven separate claims

Correctness here covers eleven different things, verified eleven different ways.

1. **The arithmetic is right.** The physical values edf2csv computes match the values a reference implementation computes, to the last bit. Checked against [pyEDFlib](https://github.com/holgern/pyedflib) by `npm run crossvalidate`, which dumps the doubles from 75 generated recordings and compares the 64 bits of each against pyEDFlib's: 16,943 values, 120 annotations and 750 header fields, all in agreement. The header fields were added in 0.9.66. Claim 2 below is checked against files this repository writes, which makes its expected answer independent of the reader but not of the writer. So the numbers a conversion is built from (the record count, the record duration, the four calibration points and the samples per channel) are also compared against pyEDFlib, which has the file open anyway.

    Both sides compute from the same four calibration numbers, which each reads out of the same eight-character text fields, so the agreement is about the arithmetic only where the two read those fields the same way. They do not always. A physical bound of `-1e-99` fits in eight characters, and pyEDFlib reads it four ulps below the correctly rounded double, where edf2csv reads the nearest one. The values computed from it then differ in their last bits. That is a disagreement about parsing a decimal string, not about the conversion formula. No recording the sweep generates reaches this case, and since 0.9.67 the calibration points are compared bit for bit, so a file that did reach it would be reported. The annotation onsets and durations have been compared the same way since 0.9.69: an onset is decimal text in the TAL and decimal text in the CSV, so both sides read the same digits and a tolerance has nothing to absorb. Where the two implementations parse a field differently, the file's own text settles it, not whichever implementation is being compared against.
2. **The parser reads the format correctly, including the parts real files get wrong.** Checked against generated EDF and BDF files whose byte layout and expected contents are written out in code, so the expected answer is known independently of the code under test.
3. **A batch converts each recording exactly as converting it alone would.** Random folder trees are converted serially and in parallel, and both must produce the same directories with the same bytes. The exception is `metadata.json`, which records when the conversion ran and so differs between two runs. Checked by `npm run fuzz:batch`.
4. **A damaged file is reported, never a crash.** Real recordings are corrupted byte by byte and converted. Every run must exit 0, 1 or 2 with a message, and never with a stack trace. Checked by `npm run fuzz`: 2,700 runs over 300 corrupted recordings at the default seed, all reported cleanly, and more on request (`npm run fuzz -- 42 2000`).
5. **`--info` predicts what a conversion writes.** The row count is exact, and the byte count never reads low for any recording whose samples stay inside the digital range its header declares. That holds across every fixture crossed with thirteen option sets: the precisions, both ways of naming a window, the channel selection, both layouts, `--gzip` and `--bom`, which together are every option that changes what lands on disk. Checked by `npm run estimate`: 601 predictions over 50 recordings. Row counts are checked on all of them and sizes on the runs that write CSV, since `--gzip` output is smaller than the CSV and says nothing about a bound taken from the header. The sweep finds sizes reading 16% high on average, which is the direction a size estimate has to err in, and never more than three times the truth. That upper limit is the other half of the contract: an estimate that reads far too high also answers "do I have room" wrongly, and a check that only asks whether a number is large enough is satisfied by any number. Against that limit, the worst any fixture produces is 1.73x, from a three-byte-per-sample BDF at `--decimals 0`, where every cell is as narrow as a cell gets and the bound taken from the header is as wide as it gets. The sweep prints the largest ratio it sees and the run that produced it, and fails on any run that exceeds the recorded figure, so a recording that reads worse raises the number here instead of going unnoticed.

    The one case that reads low is a file whose samples leave the digital range its own header declares. A cell is bounded by the channel's declared physical range, which is what the two calibration points map that digital range onto. A sample outside the digital range maps outside the physical range too and is written at its full width. Nothing in EDF forbids that, and edf2csv does not clamp such samples to make the estimate hold, because that would change the data. A header bounded at ±100 whose codes run to ±32000 converts several percent larger than the estimate. How much larger depends on how far outside the declared range the codes run, since that decides how many characters a cell takes. No fixture does it, and none can: `test/fixtures/edf-writer.mjs` clamps every sample into the declared digital range as it writes, so the sweep asserts the contract strictly, with no allowlist. That strictness depends on the writer's clamp, and relaxing the clamp would start producing recordings the estimate sweep fails. One test reaches the exception by writing the sample bytes by hand: codes spread over ±26000 to ±32000 under a header bounded at ±100 come out about 5% over.
6. **The digital codes can be recovered from the CSV, at the precision edf2csv derives.** The documentation says the derived decimals are fine enough to get the original integer back, and gives the arithmetic for doing it. Checked by `npm run roundtrip`: 20,160 cells over 1,260 calibrations, EDF and BDF, upright and inverted, every one recovering the code the file holds. The promise covers only the derived precision. `--decimals` replaces that precision with one you chose, and a coarser one stops the codes being recoverable: `--decimals 0` on a 256 Hz EEG channel gets 645 of 768 samples wrong. The derived precision itself stops at 100 places, the most `toFixed` will print, so a channel stepping by less than 1e-98 is past it too. That case raises `VALUE_RESOLUTION`.
7. **The two layouts hold the same samples.** `--layout long` changes the shape of the output and not the data, which is what makes it a faithful answer to a mixed-rate recording. Checked by `npm run layouts`: 50 recordings crossed with eight option sets (the windows, the precision and the channel selection) are converted both ways and compared per channel as ordered sequences of value cells, and every sequence is identical. The channel selection is among them because it decides how many rates are in the conversion, and so what the long layout's one shared time column has to mean.
8. **Asking for part of a recording returns that part unchanged.** `--channels` selects columns and `--start`/`--end` selects rows, and both are documented as selections, not transformations. Checked by `npm run narrowing`. Each fixture's full conversion is taken as the reference. Then each channel is converted alone and three windows are converted from the fixture, and the narrowed output must be the corresponding slice of the full one, byte for byte: 106 single-channel selections and 253 windows over 50 recordings. Window bounds are placed halfway between two sample times. A bound read back off the CSV is a rounded number, and a conversion filters on the exact one, so for a bound sitting exactly on a sample neither answer would be wrong. The long layout is crossed too, with 54 more single-channel selections and a weaker assertion: its one shared `time_s` column takes the precision the finest rate *in the conversion* needs, so narrowing can round the column to a different width while the instants stay the same. That check requires the same channel, value and order, and compares the time at the coarser of the two precisions, since both are roundings of one instant. The same sweep also checks what a slice cannot show: that `--end t` and `--start t` together, the only arrangement where the half-open rule has to be read both ways at once, hold the whole recording between them. It runs 174 pairs of windows meeting at a bound, and 41 more pairs cut on or beside an event and compared as annotations.

   The 174 pairs are cut on a sample and halfway between two. Every other check in the sweep asks whether a window is a *slice* of the full conversion. A bound that drops the sample sitting exactly on it, or writes it into both halves, still passes those checks: each half is a run of consecutive rows in the right order, and neither half is compared with the other. Flipping the boundary rule to exclude that sample is caught by these pairs and by nothing else in the sweep. Each pair is compared as a multiset, because an EDF+D recording can store its data records out of time order and its rows are written in file order, so cutting it by time and putting the halves back together reorders them, correctly. The slices establish order; the pairs establish that nothing falls between two windows or lands in both.

   The 41 annotation pairs compare `annotations.csv` the same way, cut on an event's onset and halfway between two. Every other comparison in the sweep reads `signals*.csv`, so no other check narrows the events. Events are filtered by the same window under the same half-open rule. Flipping that rule to drop the event sitting exactly on `--start` leaves the whole suite green, and the rest of this sweep reports that all 253 windows returned the part they name; only these pairs catch it.
9. **The executable behaves as documented.** This covers exit codes, what goes to stdout and what to stderr, refusing to overwrite, and failing on a mistyped channel name. Checked by running the built CLI as a subprocess.
10. **Every `error:`, `warning:` and `interrupted (`, on a terminal too, begins a line.** This is what makes a batch's stderr greppable, and `npm test` cannot check it: the progress meter exists only when stderr is a TTY, and a captured stderr is a pipe. Checked by `npm run terminal`, which allocates a pseudo terminal and runs conversions under it, 6 in all. It asserts that the meter is taken down before anything is printed over it, including the interrupt message, which always meets the meter because Ctrl-C is pressed while the meter is on screen. It also asserts that the numbers in the meter are whole percentages between 0 and 100 that never go backwards within a run, that nothing but text reaches the screen, and that the command offered when compressed output is refused on a terminal can be pasted into a shell and produces a gzip stream. This sweep found the defect fixed in 0.7.9, where a failed conversion printed `converting… 96%error: Expected 317440 bytes …` and `grep '^error:'` came back empty. `npm test` has met the same standard since 0.8.35. Before then, one test converted a fixture to stdout thirty times to check that no listener was left behind on it, and stdout there is the runner's own report, so `npm test` put thirty CSVs and, under `--gzip`, thirty deflate streams into it: 675 control bytes and 45 ESCs into the terminal of whoever ran it. That conversion now runs in a child process, and `npm test` writes nothing but text. The terminal sweep needs a conversion that fails part way. It cuts the recording out from under the reader when the meter first puts bytes on the screen, not after a timer, and uses a recording large enough that this happens at 32%; on a two-batch file it happened at 96%, which left almost no room. A machine that finishes first anyway gets a note saying that run proved nothing, as a machine with no pty module does, and not a failed build.
11. **The stream holds the bytes the directory holds.** `--stdout` is documented as writing the signal CSV "instead of a directory", and every recipe that pipes a conversion into `duckdb`, `gunzip` or a script depends on the two being the same bytes. They are not the same code. `--out` opens a file stream per rate group and closes it. `--stdout` writes one stream it does not own, through an audit wrapper that counts bytes so a short write can be reported, because no later file follows it whose failed write would expose the problem. No other sweep compares the two: the estimate sweep measures files on disk, the layout, narrowing and round-trip sweeps read directories, the batch sweep is about batches, and the terminal sweep checks only the case `--stdout` refuses. Checked by `npm run stream`: 305 streams over 50 recordings, crossed with the modes that change what reaches a stream, each compared against the single signal file the same command writes to a directory. Compressed streams are decompressed first, since gzip need not choose the same block boundaries twice.

The second and ninth are what `npm test` runs; the third through eighth and the eleventh are the batch, fuzz, estimate, round-trip, layout, narrowing and stream commands. The tenth needs a pseudo terminal, which Node cannot allocate, so it borrows python3's `pty` module; where that is unavailable it says it checked nothing and exits 2, which since 0.9.57 is the answer every sweep here gives to "did not run". A check that did not run must not report the status that means "agreed". The first needs pyEDFlib, so it is a separate command: the package itself has no dependencies, and `npm test` keeps it that way. Most systems' own Python refuses packages installed into it (PEP 668), so the first line creates a private environment:

```bash
python3 -m venv .venv && . .venv/bin/activate
pip install pyedflib
npm run crossvalidate
```

```
Compared 16,943 sample values bit for bit, 120 annotations and 750 header fields, across 75 recordings.
Every value agreed.
```

Without pyEDFlib installed it says so and exits 2, the status for a check that did not run.

A quarter of the recordings are BDF, where a sample is three bytes instead of two. The 24-bit path is where a reader is most likely to be wrong without anyone noticing: the sign has to be extended by hand, and a value that comes out unsigned does not look wrong. It is a large positive number where a large negative one belongs. Half of them carry EDF+ or BDF+ events, so the annotation reader is compared too, including an event with no duration and one whose duration is zero. Half of those put the annotation channel before the signal instead of after it. EDF+ leaves the order open and real files use both, and a comparison that addresses a channel by its position in the file is right only while nothing sits in front of that channel. The two implementations differ on one point: pyEDFlib reports a missing duration as `-1.0` and edf2csv leaves the cell empty, because a duration nobody recorded is not a duration of minus one second.

The cross-check's recordings are not the test fixtures. The fixtures target what real files get wrong, and pyEDFlib refuses several of them outright, such as a truncated file or a header whose digital range is a single point. The cross-check needs the opposite: ordinary well-formed recordings across a wide spread of calibrations, with digital spans from `-1..1` to `-32768..32767` and physical spans from `0.0001` to `99999`, giving gains from about 1e-9 to about 1e5. Both endpoints of the digital range appear in every recording, since `digitalMin` and `digitalMax` are the two points the header calibrates, and a mapping derived slightly differently disagrees most there.

The comparison does not go through the CSV at all. Both sides dump their doubles and the 64 bits are compared, so the check compares two computations of a value, not one computation against its printed form. Reading a printed cell back cannot be exact at any precision: a cell is a rounded rendering, so parsing it gives the nearest double to those digits, which need not be the double that was computed. Until 0.4.32 the check ran at `--decimals 20` and parsed cells back, as described below.

To confirm the check can fail, put a one-part-in-a-million error into the gain and rerun it:

```
x018.edf signals.csv "sig18" sample 0: pyEDFlib -249.99999999999997, edf2csv -250.000251
```

Shifting every annotation onset by a millisecond does the same for the event half:

```
x010.edf annotation 0: onset 0.25 vs 0.251
```

Either exits 1.

## Batches

```bash
npm run fuzz:batch              # 12 folder trees, the default seed
npm run fuzz:batch -- 42 40     # a different seed, more trees
```

```
12 folder trees, 49 recordings, 49 conversions (seed 1).
Serial and parallel agreed, and all 49 batched recordings matched converting alone.
```

Converting a folder is the hardest part of this tool to reason about: the tree is walked, links are followed, destinations are derived from file names, and the conversions may run in any order across several processes. The sweep builds random arrangements of nesting, names with spaces and non-ASCII characters, mixed-case extensions, symlinks and files that are not recordings, and checks five things that must hold for every one of them:

1. Serial and parallel runs produce the same directories, holding the same bytes. A difference between them is what a race looks like from outside. `metadata.json` is compared by name only: it carries `converted_at`, so two runs of the same conversion differ there, and asserting otherwise would mean freezing the clock or dropping the field. The bytes are a separate question from the names. `--jobs 1` converts in this process, and anything more forks a child whose command line is rebuilt by hand, so the two are different code, and a flag lost in that rebuild leaves the directories right and the numbers in them wrong. For that reason each tree is converted under a different option set.
2. Each recording's output equals the output of converting it alone. A batch may reorder the work but may not change a byte of it.
3. The closing count matches the directories produced, so "Converted 5 of 5" is accurate.
4. A non-zero exit comes with a message, never as a silent half-conversion.
5. Nothing is written outside the directory that was named. A destination is the input's path relative to the folder given on the command line, joined onto `--out`. Whether that path can begin with `..` depends on the walk (a symlink leading out of the tree, or a name that normalises oddly), and if it can, files land outside `--out`. The other checks read only the output roots, so they cannot see a conversion that lands beside them: joining `..` into the destination would leave them reporting that serial and parallel agreed, over a run whose every file went elsewhere.

The first check is how the collision fixed in 0.4.14 was found: one run produced `<out>/rec`, another `<out>/rec/inner`, from the same command over the same files. Reintroducing that bug makes the sweep fail in two independent rounds and exit 1.

## The two layouts

```bash
npm run layouts
```

```
370 conversions compared over 50 recordings (690 channel sequences, 30 refused by both).
Both layouts hold the same samples, in the same order, per channel.
```

The conversion and channel-sequence counts change with the fixture set and with which windows each recording can honour, so claim 7 above gives the sweep's shape, not a total. The recording count between them is the fixture set itself: the same number claim 7 states and the estimate sweep reports, and a test holds all three to it. The last line is the result that must not change.

`--layout long` writes one table of `time_s,channel,value`, where the default writes a column per channel and a file per rate. The documentation describes it as a different shape of the same data. Nothing tested that until 0.5.16, and in that time the long layout shipped four defects, three of them found by reading the code, not by running it.

Each fixture is converted both ways, crossed with option sets that move the window, the precision and the channel selection, and compared per channel: the column read down its rows in the wide table against the rows for that channel in the long one, as an ordered sequence of value cells.

The selection is included because it decides how many rates are in the conversion, and the long layout's one shared `time_s` column takes its precision from those rates, not from the file's. It changes the wide layout too, where dropping a rate removes a file, so it is the only option that changes the shape of both layouts at once. 0.7.17 found by reading that nothing checked this: the sweep's six option sets moved only the window and the precision.

The comparison is not joined on time. The two layouts write `time_s` at different precisions: the long layout uses the finest precision any rate needs, since one column cannot carry three. A comparison keyed on time would compare the formatting instead of the data, and at nine decimal places it collapses distinct sub-nanosecond samples into one key. The first version of this harness did that and reported 42 disagreements, all of them its own.

The check can fail: making the long layout skip one sample per record is caught on the first recording, as a channel with 8 values in one layout and 6 in the other.

## Damaged files

```bash
npm run fuzz              # 300 recordings, the default seed
npm run fuzz -- 99 800    # a different seed, more of them
```

```
2700 runs over 300 corrupted recordings (seed 1).
Every one exited cleanly with something to say.
```

A header is thirty-odd fields parsed out of bytes, and nobody can write down every way one can be wrong. A test asserts the cases its author thought of, which are the cases the code already handles. Mutating real recordings asks whether *any* arrangement of bytes gets past the checks, and it does not share the author's assumptions.

Damage is weighted toward the first kilobyte, where the fixed header and the start of the signal headers live, because there one byte changes the meaning of everything after it. A corrupted sample is only a different number, but a corrupted sample count describes a file shape the file no longer has. Each file is run nine ways. Four of them survey and convert it: `--info`, `--info --json`, a conversion, and a conversion with `--gzip`, which puts a compressor between the writer and the file and has its own failure paths. The other five reach code the first four never do. `--layout long` has its own row writer. `--stdout` has no directory behind it for a failure to name. `--annotations-only` skips the signal writing altogether. A window is record arithmetic on a header the damage may have made nonsense of. And `--channels` rebuilds the plan from a selection, which is how a rate group lands in a differently-named file.

Runs are deterministic, so a crash found on one machine reproduces on another.

The sweep can fail: with the tool made to return an exit code outside 0, 1 and 2, it names the recording, the arguments and the message, and exits 1.

## The cross-check against pyEDFlib

pyEDFlib is the Python binding around EDFlib, the C library written by EDFbrowser's author. EDFbrowser uses the same library. It's the closest thing this format has to a reference implementation.

On the 75 generated recordings this ships with, edf2csv and pyEDFlib produce bit-for-bit identical results for 16,943 sample values and 120 annotations. Run `npm run crossvalidate` to reproduce it.

### What bit-for-bit means

Both tools produce IEEE 754 double-precision floats. Bit-for-bit identical means all 64 bits match, in every sample compared. Agreement within a tolerance, as `numpy.allclose` tests it, or agreement to twelve decimal places would be a weaker claim.

A tolerance-based check has to pick a tolerance, and any tolerance loose enough to pass hides every bug smaller than itself. If a future change to the reading path swaps two bytes, sign-extends a 24-bit sample incorrectly, or reorders the arithmetic, an exact comparison fails immediately.

Before 0.4.32, `npm run crossvalidate` did not compare bits. The checker converted with `--decimals 20` and parsed the cells back, which cannot be exact at any tolerance, because a cell is a rounded decimal rendering. It then accepted anything within `abs(reference) * 1e-9` and skipped empty cells without counting them. The checker now runs the dumper below and compares the 64 bits. The check can fail: flipping the lowest mantissa bit of every scaled value is caught on the first sample of every recording, including cases the decimal rendering cannot show, such as `-1.0` against `-1.0000000000000002`, which the old tolerance passed without comment.

Exact agreement is possible only because edf2csv performs the calibration in the same order as EDFlib, described in the next section.

### Running the comparison yourself

The comparison has to be on doubles, not on CSV text, because CSV is rounded on the way out. Dump the doubles from edf2csv with the programmatic API, then read the same channel with pyEDFlib and compare bit patterns.

Save this as `dump-doubles.mjs`:

```js
// Dump one channel's physical values as raw float64, for comparison with pyEDFlib.
import { writeFileSync } from 'node:fs';
import { EdfFile, makeScaler } from 'edf2csv';

const [input, channelIndex, output] = process.argv.slice(2);
const file = await EdfFile.open(input);
const signal = file.dataSignals[Number(channelIndex)];
const scale = makeScaler(signal);

const values = [];
try {
  for await (const batch of file.readRecords()) {
    for (let r = 0; r < batch.recordCount; r++) {
      for (let i = 0; i < signal.samplesPerRecord; i++) {
        values.push(scale(file.sampleAt(batch, r, signal, i)));
      }
    }
  }
} finally {
  await file.close();
}

writeFileSync(output, Buffer.from(Float64Array.from(values).buffer));
console.log(`${values.length} samples from "${signal.label}" -> ${output}`);
```

Run it on channel 0:

```bash
npm install edf2csv
node dump-doubles.mjs recording.edf 0 channel0.f64
```

Then compare in Python:

```python
import numpy as np
import pyedflib

f = pyedflib.EdfReader("recording.edf")
try:
    reference = f.readSignal(0)   # float64, physical units
finally:
    f.close()

ours = np.fromfile("channel0.f64", dtype=np.float64)

assert ours.shape == reference.shape, (ours.shape, reference.shape)
same = ours.view(np.uint64) == reference.view(np.uint64)
print(f"{same.sum()} of {same.size} values bit-for-bit identical")
print("first difference:", None if same.all() else int(np.argmax(~same)))
```

The script compares the `uint64` views instead of the floats, so approximate agreement cannot pass.

The checked-in version of this dumper is `test/crossvalidate/dump-doubles.mjs`. It does every channel at once and is what `npm run crossvalidate` runs, so the method printed here and the one that executes are the same code. Since 0.9.70 `npm test` checks that: it runs the recipe above on a fixture, with only the import rewritten to the build under test, and requires the doubles it writes to match the ones the checked-in dumper writes. The recipe uses seven parts of the public API, so a change to any of them that breaks these instructions fails the suite.

This comparison isn't part of `npm test`, because it needs a Python environment. pyEDFlib also refuses EDF+D files outright, so a discontinuous recording can't be cross-checked this way at all. Those files are checked against the generated fixtures, whose expected sample values are known by construction.

## The conversion formula and its arrangement

EDF stores samples as integers. Each channel's header gives two calibration points, digital minimum to physical minimum and digital maximum to physical maximum, and the physical value is the straight line through them. The specification gives the two points and no formula. Written directly, the line is:

```
gain     = (physicalMax - physicalMin) / (digitalMax - digitalMin)
physical = (digital - digitalMin) * gain + physicalMin
```

edf2csv evaluates the algebraically identical rearrangement EDFlib uses:

```
offset   = physicalMax / gain - digitalMax
physical = gain * (offset + digital)
```

The two forms are algebraically identical but not numerically identical. Floating-point addition and multiplication aren't associative, so the two forms take different paths to the same real number.

### What the two forms do differently

Take a channel calibrated at plus or minus 800 uV stored over the digital range -2048 to 2047, the ordinary 12-bit case that appears in many public EEG datasets. The digital span is 4095, so the gain is 1600/4095 and the exact physical value for digital 0 is 800/4095.

The direct form computes `(0 - (-2048)) * gain` first. That intermediate is `800.1953601953602`, a number near 800. It then adds `physicalMin`, which is -800, leaving a result near 0.195. Subtracting two numbers of similar magnitude to get a small one is catastrophic cancellation: the absolute error carried by the large intermediate, invisible at a magnitude of 800, ends up in the low digits of a result whose magnitude is 0.195.

EDFlib's ordering computes `offset` once at setup. Here it works out to exactly `0.5`, and `0.5 + digital` is a small number a double represents exactly. Then there is a single multiplication, one inexact operation in the whole computation instead of three, and no cancellation.

| Computed as | Value at digital 0 |
| --- | --- |
| Exact value, 800/4095 | `0.19536019536019536` |
| `gain * (offset + digital)` | `0.19536019536019536` |
| `(digital - digitalMin) * gain + physicalMin` | `0.19536019536019467` |

EDFlib's arrangement returns the correctly rounded value, and the direct form doesn't.

### Across the whole digital range

Digital 0 isn't a cherry-picked worst case. Save this as `rounding.mjs` and run it with `node rounding.mjs`:

```js
// A +/-800 uV channel stored over the digital range -2048..2047.
const physMin = -800, physMax = 800, digMin = -2048, digMax = 2047;

const gain = (physMax - physMin) / (digMax - digMin);
const offset = physMax / gain - digMax;

const direct = (d) => (d - digMin) * gain + physMin;
const edf2csvForm = (d) => gain * (offset + d);

// The exact value for digital d is (2d + 1) * 800 / 4095, computed here in
// arbitrary precision and then rounded once to the nearest double.
const exact = (d) => {
  const bits = 300n;
  const n = BigInt(2 * d + 1) * 800n;
  const sign = n < 0n ? -1 : 1;
  const scaled = ((n < 0n ? -n : n) << bits) / 4095n;
  return sign * (Number(scaled) / 2 ** Number(bits));
};

let directWrong = 0, oursWrong = 0;
for (let d = digMin; d <= digMax; d++) {
  if (direct(d) !== exact(d)) directWrong++;
  if (edf2csvForm(d) !== exact(d)) oursWrong++;
}

console.log('digital 0, exact      ', exact(0));
console.log('digital 0, edf2csv    ', edf2csvForm(0));
console.log('digital 0, direct form', direct(0));
console.log('intermediate, edf2csv    ', offset + 0);
console.log('intermediate, direct form', (0 - digMin) * gain);
console.log(`codes not correctly rounded: direct form ${directWrong}, edf2csv ${oursWrong}, of 4096`);
```

```
digital 0, exact       0.19536019536019536
digital 0, edf2csv     0.19536019536019536
digital 0, direct form 0.19536019536019467
intermediate, edf2csv     0.5
intermediate, direct form 800.1953601953602
codes not correctly rounded: direct form 2077, edf2csv 20, of 4096
```

Of the 4096 possible digital codes on this channel, the direct form returns something other than the correctly rounded value for 2077 of them, and at worst it's 32 units in the last place away. The arrangement edf2csv uses is exact for 4076 codes and never more than one unit in the last place away.

The remaining 20 come from the gain itself. `gain` is the result of a division and is already rounded to a double before any sample is converted, so the computed result is the correctly rounded product of an already-rounded gain, which allows a final error of one unit in the last place and no more. Removing that error would mean carrying the gain in higher precision. No reader of this format does that, and it would break exact agreement with every other tool.

### Where this does and doesn't show up

On an ordinary microvolt channel you won't see the difference in a CSV.

edf2csv chooses each channel's decimal precision from its quantization step, so no two adjacent digital codes can round to the same text. For a plus or minus 800 uV channel the step is 0.39 uV and the precision works out to three decimals, which prints `0.195` either way. Forcing the maximum `--decimals` accepts, 20, shows the difference: edf2csv prints `0.19536019536019536003` and the direct form prints `0.19536019536019466614`, first differing at the fifteenth decimal. Three decimals is why an ordinary conversion never shows it.

The arrangement still makes a difference, for four reasons:

- It makes exact comparison possible. Bit-identity with pyEDFlib is a property you either have or don't. Accepting a 32-unit error would turn the strongest available check into a tolerance check, and a tolerance check can't tell a rounding difference from a bug.
- The doubles are visible through the API. `makeScaler` returns the value, not a formatted string, so anything built on the programmatic API gets the full double.
- Not every channel is in microvolts. A channel calibrated in volts has a quantization step near 1e-7 and gets many more decimal places, and a magnetometer in tesla more again, which is why the derived precision runs to 100, the most `toFixed` will print. The further right the printed digits go, the closer the discrepancy gets to visible.
- It costs nothing. The better arrangement is one line, evaluated once per channel.

### The cases where the formula doesn't apply

Real headers are sometimes self-contradictory. In each case below the code does something defined and never lets a `NaN` or `Infinity` reach the CSV.

| Header condition | Behaviour |
| --- | --- |
| `digitalMin` equals `digitalMax` | The mapping is undefined, so the scaler yields `NaN` and those cells are written empty, not filled with a stand-in number. A `DEGENERATE_DIGITAL_RANGE` warning is raised. |
| Gain is zero | Every sample legitimately converts to the same value, so that value is written. |
| Gain is not finite | The physical span overflowed a double, so there is no mapping at all: the cells are left empty and `UNUSABLE_PHYSICAL_RANGE` is raised. |
| The derived offset overflows to non-finite | Only possible for an absurd calibration. The code falls back to the direct form, which is less accurate but finite. |
| Gain is negative (exactly one of the two bounds pairs reversed) | The channel's polarity is inverted. Converted as the header specifies, inversion included, with an `INVERTED_PHYSICAL_RANGE` warning. Correcting the header would mean guessing about the recording. Reversing both pairs leaves the gain positive, which is an ordinary channel and raises no warning. |

The first and last of these have fixtures and tests of their own, listed below.

## Streaming doesn't change the numbers

Conversion is streamed: data records are read in batches sized by a byte budget, so a 4 GB file and a 4 MB file use the same working set. A 40 MB EDF producing a 159 MB CSV converts in about 1.4 seconds with the Node heap capped at 48 MB.

Buffered reading is a common source of silent corruption, because a sample can straddle a chunk boundary. The suite tests this by reading the same file twice, once with a one-byte read budget and once with a one-megabyte budget, and asserting the two sample sequences are deeply equal. A one-byte budget puts a boundary between almost every pair of bytes in the file, so if record boundary handling depended on buffering at all, that test couldn't pass.

## The fixtures and what each one covers

The fixtures are EDF and BDF files built by `test/fixtures/generate.mjs`, using a small purpose-built writer in `test/fixtures/edf-writer.mjs`. Each one pins down one thing that real recordings do and that a straightforward reader gets wrong. All of them are listed below.

Most fixtures use a generator where the digital value equals the sample's global index, so the expected output can be stated by hand, independently of the code being tested.

| Fixture | What it contains | What it pins down |
| --- | --- | --- |
| `tiny.edf` | 2 channels at 10 Hz, 2 records, one in uV and one in mV | The baseline. Every value is checkable by hand. Its start date of `05.06.09` also pins the two-digit year rule: 2009, not 1909. |
| `mixed-rates.edf` | EEG at 256 Hz, ECG at 128 Hz, temperature at 1 Hz, 3 records | Rate grouping. Three seconds gives 768, 384 and 3 rows in three files. The slow channel keeps its three readings and gains none. |
| `annotations.edf` | EDF+C with three events: one with a duration, one without, one starting mid-record | TAL decoding, and that a missing duration stays empty, not zero. |
| `discontinuous.edf` | EDF+D whose records sit at 0 s, 1 s and 10 s | The nine-second gap survives as a jump in `time_s`, record start times are recovered from the annotation channel, and the timekeeping TAL isn't mistaken for an event. |
| `annotations-front-loaded.edf` | 10 records, but every event crammed into record 0 with onsets at 0.5 s, 5.5 s and 8.5 s | Nothing in the specification obliges a writer to store an event in the record its onset falls in. A time window has to find the event by onset, not by which record holds its bytes. |
| `annotations-only.edf` | EDF+C with an annotations channel and no signal channels at all | A file that converts to events and nothing else, raising `NO_SIGNAL_CHANNELS`. |
| `truncated.edf` | Header declares 10 records, only 4 were written | The file is trusted over its own header. Four records are converted and `RECORD_COUNT_MISMATCH` is raised. |
| `unknown-records.edf` | Declared record count of -1, 4 records present | The specification permits -1 for a recording still in progress. `RECORD_COUNT_UNKNOWN` is raised and the real count is used. |
| `fractional-recdur.edf` | 25 samples per 0.1 s record | A rate of 250 Hz derived from a fractional record duration, without assuming one-second records. |
| `quirky-labels.edf` | Two channels sharing the label `T8-P8`, a channel labelled `-`, and a channel with physical minimum above maximum | Duplicate labels get suffixed with the signal number, an odd but unique label is left alone, and an inverted range is kept as declared, not corrected. Its plus or minus 800 uV calibration is the one used in the rounding test above. |
| `rate-slug-collision.edf` | Two channels whose sampling rates both round to `0hz` in a filename, over an eleven-day record duration | Distinct rates get distinct files. Sharing a name meant two write streams on one path, interleaving both channels' rows under a header naming one of them. |
| `reversed-bounds.edf` | Three channels: one with only its physical pair reversed, one with only its digital pair, one with both | Which of them is inverted is decided by the sign of the gain, not by the physical pair alone. The first two are warned about, each message naming the pair that is the wrong way round; the third has a positive gain and raises no warning. |
| `degenerate-range.edf` | Three channels: one with digital minimum equal to digital maximum, one with physical minimum equal to physical maximum, and one ordinary | The two degenerate cases must not be treated alike. The undefined mapping writes empty cells and a warning, never `NaN` as text or a stand-in number; the flat-but-defined mapping still writes its constant value; the ordinary channel is untouched by either. |
| `biosemi.bdf` | 24-bit BDF, including sample values no 16-bit field could hold | Three-byte samples, record sizing at three bytes per sample, and correct sign extension of negative 24-bit values. |
| `biosemi-plus.bdf` | BDF+D, whose markers are spelled `BDF+D` and `BDF Annotations` | BioSemi's spelling of the EDF+ markers is recognised and normalised, and gaps and events are recovered from a discontinuous BDF file. |
| `single-rate-empty-channel.edf` | One channel at 4 Hz beside a channel declaring zero samples per record | A channel with no samples has a nominal rate of 0 Hz and no file of its own. Counting it as a rate made this single-rate file warn that it used "2 different sampling rates (4 Hz, 0 Hz)". |
| `annotations-at-edges.edf` | Three events in the last record: one inside the span, one exactly at `duration`, one past it | EDF+ does not oblige an onset to fall inside the data: an end-of-recording marker sits exactly at `duration`. A whole-file window of [0, duration) dropped those events with no option given and no way to ask for them back. |
| `annotations-bad-timekeeping.edf` | EDF+D whose second record opens with a TAL lacking the mandatory signed onset, followed by a real event | The timekeeping TAL is the one in first position, not the first one that happens to parse. Taking the latter made the record start at 1.5 s, an ordinary event's onset, which shifted every sample in it by half a second. |
| `fractional-start.edf` / `fractional-start-d.edf` | EDF+C and EDF+D twins whose first record starts 0.5 s after the header time, with an event at +0.75 | The origin comes from the first record's timekeeping TAL. Timing samples from zero instead put signals and events half a second apart, landing the event on sample 3 when it belongs on sample 1. The pair differ only in the reserved field, so they must agree. |
| `negative-origin.edf` | EDF+D whose timekeeping places the recording at -100 s | A negative onset is legal and means an event before the nominal start, so every `time_s` carries a minus sign. The byte estimate measured the column unsigned and read low, which it promises never to do, and no other fixture began before zero. |
| `biosemi-rate.edf` | A single channel at 1024 Hz | The rate a BioSemi ActiveTwo records at, and the first power of two needing more than nine decimals: 1/1024 is 0.0009765625. The search for an exact expansion stopped at nine, so `time_s * rate` came back 8191.999… instead of a whole number. |
| `repeating-fast.edf` | Three samples in a 1e-15 s record (3e15 Hz) | 1/3e15 repeats forever, so no exact expansion exists and fifteen places still cannot separate consecutive samples. Every sample is written, but `time_s` no longer identifies a row. `TIME_RESOLUTION` is the warning for this case. |
| `sub-nanosecond.edf` | Two records of 1e-9 s holding ten samples each | An interval of 1e-10 s, against a window boundary slack that was a flat nanosecond, larger than the interval itself, so `time < end - 1e-9` excluded the whole second record and ten of twenty rows vanished silently. |
| `contiguous-fractional.edf` | An ordinary EDF+C with 0.1 s records sitting at 0.1, 0.2, 0.3 … | The records sit where continuity puts them, but 0.1 + 2 × 0.1 is 0.30000000000000004. A continuity check written as equality reported two of eight records as contradicting it, failing a `--strict` run on a file with nothing wrong. |
| `continuous-liar.edf` | EDF+C whose records jump: 0.5 s, 1.5 s, 10.5 s | A file marked continuous whose own records disagree. Nothing looked past the first record, so the gap was silently closed. |
| `continuous-liar-from-zero.edf` | The same contradiction with records at 0 s, 5 s, 10 s | The origin works out to exactly 0, which was treated as "no origin" and returned on before the contradiction check ran. Where record 0 sits decides nothing about records 1 and 2. |
| `lost-timekeeping.edf` / `lost-timekeeping-d.edf` | EDF+C and EDF+D twins whose first timekeeping TAL writes its onset with a comma | Records 1 and 2 still say where they are, and continuity fixes the origin from either: 1.5 − 1×1 = 0.5. Reading only `recordStarts[0]` threw that away and timed the file 0.5 s early against annotation onsets that kept their true values. |
| `two-annotation-channels.edf` | Two annotation channels, the second holding events whose onsets cannot be parsed | Only the first annotation channel carries timekeeping. Flagging the first TAL of every channel as timekeeping counted three dropped events as lost timekeeping, reported as "No event was lost" beside a claim that the records did not say where they sit. |
| `zero-first-annotation.edf` | Two annotation channels, the first declaring zero samples per record | EDF+ puts timekeeping in the first annotation channel, and the reader took `annotationSignals[0]` literally. A zero-byte slot meant the timekeeping in the channel after it went unread: "3 of 3 data records carry no readable timekeeping annotation" about three that are readable. |
| `far-origin.edf` / `far-origin-collapsed.edf` | EDF+C recordings whose timekeeping sits at 1e16 s and 1e17 s | A double spaces its values 2 s apart at 1e16, so `t + 1` is `t`. At 1e16 eight of twelve rows vanished silently; at 1e17 every record lands on one instant and the window resolver blamed a flag nobody passed. |
| `far-origin-negative.edf` | The same distance out at -1e16, with the sign written into the TAL by hand | The guard took the signed maximum seeded with 0, so an all-negative recording never got past the seed. The collapse happens anyway, because double spacing grows with magnitude, not with value, and twelve rows became four in silence. |
| `late-start.edf` | EDF+D whose first record sits at 30 s, with an event at 30.5 s | `--duration` is measured from where the conversion starts; the annotation filter anchored it at 0. Signals came from [30, 35) while events were filtered against (−∞, 5), so annotations.csv held only its header. |
| `records-overlapping.edf` | EDF+D with records at 0 s, 0.5 s and 1 s, one second long | The starts are strictly increasing, so a check for "starts before the one before it" sees nothing. Yet record 0 runs to 0.75 while record 1 begins at 0.5, so the column steps backwards anyway. A device re-sending a buffer produces this. |
| `records-backwards.edf` | EDF+D storing records timestamped 10 s, 5 s, 0 s in that order | Nothing obliges a writer to store records in time order. It is the only recording that breaks the long layout's claim that rows come out sorted by `time_s`; every sample is still written, in file order. |
| `ascending-rates.edf` | Three channels declared slowest first, at 1, 2 and 4 samples per record | Rate groups are ordered fastest first because that is how the wide layout names files, and that leaked into long-layout row order: the file declared `slow, medium, fast` and the rows came out `fast, medium, slow`, contradicting channels.csv. |
| `fractional-tie.edf` | A 0.3 s record holding 12 and 4 samples (40 Hz and 13.333… Hz) | Sample 9 of the fast channel and sample 3 of the slow one are the same instant one ULP apart. A tie test written as equality does not see it, so those two rows come out in numeric order instead of channel order, once, mid-file. |
| `many-rates.edf` | Forty channels, every one at a different rate | The header decides how many channels a file has, so any message enumerating them is as long as the file says. At 40 rates the mixed-rate warning ran past 300 characters on one line. |
| `rate-decimal-collision.edf` | 4 and 5 samples in a 4,000,000 s record (1e-6 Hz and 1.25e-6 Hz) | Both are shown in exponent form and both round to "0.000001", so the warning read "2 different sampling rates (0.000001 Hz, 0.000001 Hz)". |
| `rounding-bound.edf` | An unsigned channel bounded at 999.9999, written to two decimals, over five records | The top code renders as "1000.00", seven characters where flooring the bound suggests six, so the estimate came out under the real file. It uses five records, not ten, because with ten a spare character per row cancelled the shortfall exactly and hid it. |
| `exponent-time.edf` | Records one 1e21 s long | EDF's record-duration field is eight characters and exponent form fits, so `1e21` is a legal thing for a header to say, and three records reach the point where `String(n)` switches to exponent notation mid-column. |
| `long-stream.edf` | 400 records at 256 Hz, converting to about 2 MB | Output larger than a pipe buffer. The small fixtures all fit, so every write lands, and a reader hanging up mid-stream (the EPIPE case) was unreachable. |
| `control-labels.edf` | An ESC in a label and a unit, a bell character, a tab, and one plain channel | `--info` escapes these because an ANSI escape in a header can drive the terminal. The CSV passes them through, which is correct, and nothing said so: `cat signals.csv` on a channel labelled `ESC[2J` clears the screen. |
| `label-suffix-collision.edf` | Two channels labelled `T8` and a third labelled `T8_ch0` | All three are legal, and the disambiguating suffix landed on a label another channel already had: `time_s,T8_ch0,T8_ch1,T8_ch0`, two columns with one name, under a warning promising the suffix kept them distinct. |
| `latin1-labels.edf` | A `µV` unit and an accented label, written as Latin-1 bytes | The spec says printable ASCII and exporters write `µV` anyway, because that is what the amplifier measures in. Two characters become three bytes of UTF-8, which a spreadsheet reading the system code page renders as mojibake unless the file says otherwise. |
| `magnetometer.edf` | ±1e-16 T over a 16-bit converter, a step of 3.05e-21 | Needs 23 decimals and got 20, so three digital codes shared each printed value and the arithmetic for recovering the code stopped working. |
| `unprintable-step.bdf` | ±1e-99 m over a 24-bit converter | A step below 1e-98, past what `toFixed` will print at any precision. It exists to be warned about, not recovered: `VALUE_RESOLUTION` is what is left when no number of decimals would separate consecutive codes. |
| `comma-decimal.edf` | `tiny.edf` with its signal-count and record-duration fields patched to `2,0` and `1,0` | A comma decimal separator, which the spec forbids and writers emit. The signal-count field at offset 252 was read with its own `Number()`, which tolerated NUL padding but not the comma every other field here accepts, so the file died on a message contradicting itself. |

The suite also opens files that aren't EDF at all, and a path that doesn't exist, and asserts that both fail with a typed error and a readable message, not a raw errno or a stack trace.

## Why the fixtures are generated rather than committed

`test/fixtures/generated/` is in `.gitignore`. The files are built fresh by `npm run fixtures`, which `npm test` runs for you. There are four reasons.

Every edge case is legible. What makes `truncated.edf` truncated is a line reading `truncateRecords: 4` next to a header that declares 10. With a committed binary you'd have to reverse-engineer the file to learn what it was testing.

The fixtures can be changed. Adjusting an edge case means editing a number and rerunning. With committed binaries, the test suite ends up shaped by whichever files someone happened to have, not by which cases matter.

Real recordings carry patient identification in the header. EDF's header has dedicated fields for patient identification and recording identification. A fixture taken from a real study puts whatever those fields contain into a public git history permanently. Generated fixtures have synthetic headers, and the one file that needs a realistically formatted EDF+ patient line uses the example from the specification document.

The repository stays small and text-only. The whole fixture set regenerates in well under a second, and the generator is deterministic: the sample generators are a ramp and a sine, with no randomness and no timestamps, so regenerating produces byte-identical files. You can verify that:

```bash
npm run fixtures
shasum -a 256 test/fixtures/generated/* > before.txt
npm run fixtures
shasum -a 256 test/fixtures/generated/* > after.txt
diff before.txt after.txt && echo "byte identical"
```

The same `.gitignore` also reserves `test/fixtures/downloaded/` for large real recordings pulled on demand for the cross-check work. Those are never committed either.

## Running the suite yourself

You need Node 20 or newer, and nothing else. The package has no dependencies, and the only development dependencies are TypeScript and the Node type definitions.

```bash
git clone https://github.com/tayal-sarthak/edf2csv.git
cd edf2csv
npm install
npm test
```

`npm test` compiles the TypeScript, regenerates the fixtures, and runs the six test files with Node's built-in test runner. There's no test framework to install and no configuration file to read. It takes about two minutes on a laptop, almost all of it in four places: `cli.test.js` spawns the built binary as a subprocess for every case and interrupts a thirty-file batch to watch it stop, `docs.test.js` converts recordings and runs the examples and recipes this documentation prints, `large.test.js` builds and reads multi-gigabyte recordings, and `stdout-audit.test.js` creates and mounts a small disk image to fill it up. That needs `hdiutil`, so those nine run on macOS and are skipped on Linux, CI included. Two more in `cli.test.js` are skipped on Linux too, for filesystem behaviour instead of a missing tool: one needs a filesystem that folds case, the other one that folds Unicode normalisation, and Linux does neither. Eleven of the numbers below are a laptop's; CI's own summary says which. Three of `large.test.js`'s six depend on the machine instead of the platform. They skip below 8 GiB of RAM, since one builds a 32 MB recording into a 283 MB CSV and two more hold a single record of over two gigabytes, so a small machine runs fourteen fewer than a large one and reports each skip. Every one of these is a `t.skip`, reported as a skip and never as a pass. The rest (the parser, the conversion planning, the CSV contents and the documentation checks) runs in about a second between them:

```
ℹ tests 583
ℹ suites 59
ℹ pass 583
ℹ fail 0
```

The 583 tests are split across six files by what they exercise:

| File | Tests | What it covers |
| --- | --- | --- |
| `test/edf.test.js` | 71 | Header parsing, diagnostics, digital-to-physical conversion, chunked reading, BDF, EDF+ annotation decoding |
| `test/convert.test.js` | 146 | Time specifications, option checking, column naming, channel selection, rate grouping, and the contents of the written CSV files |
| `test/cli.test.js` | 194 | The built executable: exit codes, stdout versus stderr, overwrite refusal, unwritable destinations, invocation through a symlink as `npx` does. Two cases need a filesystem that folds case or Unicode normalisation and skip where there is none, which is everywhere CI runs |
| `test/docs.test.js` | 157 | That this documentation and the source agree on their lists of codes, flags and exit codes |
| `test/stdout-audit.test.js` | 9 | A destination that fills up, for `--stdout` and for `--out`, which needs a filesystem of a known small size and so is kept apart. It builds one with `hdiutil`, which only macOS has, and is skipped everywhere else, including in CI, which runs on Linux. These nine are counted here and exercised on a laptop; a skip is reported as a skip and never as a pass |
| `test/large.test.js` | 6 | Recordings of a few gigabytes, built sparse, kept apart for the same reason |

To run one file, build and generate first, then point the runner at it:

```bash
npm run build && npm run fixtures
node --test test/edf.test.js
```

To run a single group of tests, filter by name:

```bash
node --test --test-name-pattern="conversion" test/edf.test.js
```

The CLI tests run the built binary as a subprocess and inspect its exit code and streams, so they check the contract a script depends on, not an internal function. One easily broken case is `npx`, which invokes the tool through a symlink: an entry-point check that compares the symlink path against the module's own resolved path would make the command exit 0 without doing anything. A test creates a symlink and asserts that the tool runs.

## What is not verified

edf2csv does no signal processing: no filtering, notch removal, detrending, re-referencing, artifact rejection, downsampling, unit conversion or interpolation. If your analysis needs a 0.5 Hz high pass, edf2csv won't apply one, and no test here says anything about how such a filter should behave.

The correctness claim is about the conversion, not about the recording. If a channel's header declares a calibration that doesn't match the amplifier that produced it, edf2csv converts it faithfully with the wrong calibration. It reports when the header contradicts itself, and it prints the declared ranges in `--info` and `channels.csv` so you can check them, but it has no way to know what the hardware did.

No claim is made about clinical fitness. edf2csv isn't a medical device, has no regulatory clearance of any kind, and isn't validated for diagnosis, patient management or any clinical decision. It's MIT licensed, which means it's provided as is and without warranty. Read the license before relying on it for anything important.

The cross-check covers only the recordings it was run on. EDF is an old and loosely followed format, and writers do surprising things. Bit identity was established on the recordings used for testing plus the generated fixtures. A file from a writer nobody in this project has seen may still be read in a way you disagree with. That's why the tool raises warnings, and why `--info` reads the header without converting anything.

Timing is taken from the file. Sample times are derived from the record duration in the header and, for EDF+D recordings, from the timestamps in the annotation channel. There's no correction for amplifier clock drift, and no attempt to reconcile the header's start time with any external clock.

Each of these sweeps refuses to report an invariant it held over nothing. Since 0.9.50 that
applies to every count a sweep prints, not only the first: `npm run narrowing` reports five,
and a guard on two of them had let it print "plus 0 single-channel selections in the long
layout" and pass. Each sweep that skips cases also tells a refusal from a failure before it
skips one, which since 0.9.51, 0.9.55 and 0.9.56 is true of all five that skip. Before then
they counted any non-zero exit as a deliberate refusal, so a crash or a conversion that
stopped part way through read as "nothing here to compare", and the sweep still reported its
invariant over what was left. A sweep that cannot run at all exits 2, not 0, for the reason
`compare.py` gives: a status meaning "did not run" must not be the status meaning "agreed".
Since 0.9.57 that includes the terminal sweep, which needs a pseudo terminal borrowed from
python3, and since 0.9.72 the two scripts that build this site, which each reported how many
pages they had written and would have accepted none. For the same reason, the link and anchor
checks at the end of that build report how much they examined (since 0.9.73): both find what
they check with a regular expression over rendered HTML, and a template that quoted its
attributes differently would have left them reporting nothing broken. The pyEDFlib
cross-check compares two things and reports both, and since 0.9.64 it guards both: before
then it refused to claim agreement over no *samples* but would have claimed it over no
*annotations*.

Nothing here verifies your pipeline, only the conversion that feeds it. `metadata.json` records the tool version, the source file, the time window converted and, with `--checksum`, a SHA-256 of the input, so a result can be traced back to the bytes it came from.
