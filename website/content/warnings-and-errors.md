---
title: Warnings and errors
description: Every diagnostic and error code edf2csv can raise, what causes it in a real recording, and what to do about it
order: 6
---

edf2csv reports two kinds of problem. A warning means the conversion succeeded, but there is something about the recording you should know before you analyse the numbers. A fatal error means the file can't be read into trustworthy output, so nothing is converted.

Warnings never change the exit code. A recording can produce six warnings and still exit 0, because the CSV it produced is correct. The warnings describe the recording, not a failure of the tool.

## How edf2csv reports problems

Every diagnostic has a stable machine-readable code (`MIXED_SAMPLING_RATES`, `TRAILING_BYTES`, and so on), a severity, a message, and often a hint on the line below telling you what you can do.

Warnings and errors go to stderr. Requested data (`--info`'s channel table, `--json`'s summary) goes to stdout. The separation lets you pipe a conversion summary into another program without warning text mixed into it.

```
warning: Channels use 3 different sampling rates (256 Hz, 128 Hz, 1 Hz).
         They are written to one file per rate so no channel is resampled.
```

The severity field is `warning`, and only `warning`. Its type was once declared `warning | info`, but nothing has ever raised an `info`, so a `--json` consumer branching on `severity` was told to handle a second value that cannot arrive. The type now allows one value. The field stays because `metadata.json`, both JSON streams and the `Diagnostic` interface all carry it, and removing it from documents people have archived would be a worse change than narrowing what it can say. A diagnostic prints that field as its prefix, so every diagnostic line starts with `warning:`.

Four places show you the same diagnostics in different forms.

| Where | Behaviour |
| --- | --- |
| Terminal, default | Printed to stderr before the conversion summary, hint included |
| `--quiet` | Suppresses the summary only. Warnings and errors still print |
| `--json` | Diagnostics aren't printed as text. They appear in the `warnings` array on stdout, each with `code`, `severity` and `message`. Hints aren't included |
| `metadata.json` | The `notes` array records `code`, `severity` and `message` for every diagnostic the run raised before the file is written: the header's, the plan's and the conversion's own. `INPUT_CHANGED` is decided after every CSV is on disk and is included |

There's one exception. `STALE_OUTPUT` is detected after `metadata.json` has already been written, so it appears on the terminal and in `--json` output but never in `metadata.json`.

### What `--info` can and can't tell you

`--info` reads the header and builds a conversion plan, so it surfaces every structural, calibration and output-shape warning without converting anything.

For an EDF+ recording it also reads the annotation channel. It reads the whole channel of a discontinuous file, whose record times are stored, not derived by arithmetic. For a continuous file, or a file that has an annotation channel and no marker at all, it reads the first sixteen records to find where the recording begins. Since 0.9.18 it reads every annotation channel in those sixteen records. Only the first channel carries a record's start time, which is what the scan was written to find, so before 0.9.18 it read that channel and stopped. An unreadable entry in a second channel loses an event from `annotations.csv` in the same way as one in the first, and before then only a conversion reported it. So `--info` also raises `ANNOTATION_DECODE_FAILED`, and the `DISCONTINUOUS` variants that come from inspecting record timestamps: records out of order, records overlapping, an origin too far from zero and, since 0.9.17, a continuous file whose records contradict its marker within those sixteen.

It raises them for what it read. On a continuous file that is the first sixteen records, all of them since 0.9.17. Before then the search ended at the first record stating a start time, and a corrupt entry in the second record of a three-record file went unseen. Anything past the sixteenth record is still unseen: give the seventeenth record of a twenty-record continuous file an unreadable event, and the conversion raises `ANNOTATION_DECODE_FAILED` while `--info` says nothing. A discontinuous file raises it either way, because its whole channel is read.

The same bound hides `NO_ANNOTATIONS` under `--annotations-only`. Whether an annotation channel carries *events*, and not only the timekeeping entries that place each record, depends on the whole channel, and on a continuous file `--info` has not read all of it. `contiguous-fractional.edf` converts with "This recording's annotation channel carries no events, so annotations.csv holds its header and no rows", but `--info` describes it as if it had some, so `--info --annotations-only --strict` exits 0 where converting the same file exits 1. A discontinuous file is read end to end, so `--info` gets it right. So does a recording with no annotation channel at all: that is a header fact, and `--info` has raised it since 0.7.101.

The bound costs more than a warning when nothing inside it states a time at all. A continuous
recording is timed from its first record's start, and any one record fixes that. If none of the
first sixteen carries a timekeeping entry, `--info` finds no origin and reports the recording as
beginning at zero, while a conversion reads every record, finds one further in and times every row
from it. Twenty one-second records whose only timekeeping entry is in record 16, saying `+21.5`,
convert with `time_s` running from 5.500; `--info` on the same file prints no `Timed from` line
and puts `first_sample_seconds` at `0`. Neither side raises a warning, and neither should: the
records before it are not unreadable. They say nothing, so there is no `ANNOTATION_DECODE_FAILED`
to raise. `--start` and `--end` are read against that clock, so a window `--info` places against
zero lands elsewhere in the conversion.

What it cannot raise is the handful that need a conversion to exist:

- `STALE_OUTPUT`, which is noticed after `metadata.json` has been written, and needs an existing output directory.
- `INPUT_CHANGED`, which asks whether the recording moved while it was being converted. `--info` opens the file, reads a header and closes it, so there is no window in which it could move, and no output whose description of the file could stop being true.

`EMPTY_WINDOW` used to be on that list by mistake: it is a fact about the plan, which `--info` builds. `NO_ANNOTATIONS` was on it until 0.7.101. Whether a recording has an annotation channel is a header fact, and `--info --annotations-only` had always printed it in prose. The `NO_SAMPLES` that reports a signal file *not written* was on it until 0.7.84 made `--info` raise it, since the header and the plan settle whether a conversion writes one, and `--info` has both. The per-channel `NO_SAMPLES`, about a channel carrying no samples, has always come from the header and been raised. A [continuous file whose own records disagree with it](#discontinuous) was on the list until 0.9.17, which made `--info` read all sixteen records instead of stopping at the first one stating a start time. `edf2csv liar.edf --info --strict` exited 0 on that file, and now exits 1, as converting it does.

```bash
edf2csv sleep-study.edf --info
```

To check a file before converting it, `--info` is the cheapest way to see most of what edf2csv would say.

## Warnings at a glance

| Code | One line |
| --- | --- |
| `HEADER_BYTES_MISMATCH` | The header's own declared size disagrees with the signal count |
| `RECORD_COUNT_UNKNOWN` | The header says `-1` records instead of a number |
| `RECORD_COUNT_MISMATCH` | The file holds a different number of records than the header claims |
| `TRAILING_BYTES` | Bytes after the last complete data record were ignored |
| `COMMA_DECIMAL` | A header number used a comma as its decimal separator |
| `DEGENERATE_DIGITAL_RANGE` | A channel's digital minimum equals its digital maximum |
| `DEGENERATE_PHYSICAL_RANGE` | A channel's physical minimum equals its physical maximum |
| `UNUSABLE_PHYSICAL_RANGE` | A channel's physical span is too wide or too small to represent, which leaves it with no mapping |
| `INVERTED_PHYSICAL_RANGE` | A channel's calibration inverts its polarity: exactly one of its two bounds pairs is reversed |
| `NO_SAMPLES` | A channel declares zero samples per data record, or no signal file was written because every channel selected carries none or the recording has no signal channels at all |
| `EMPTY_LABEL` | A channel has a blank label |
| `DUPLICATE_LABEL` | Two or more channels share a label, a channel's own label was taken by another's `_ch` suffix or by `time_s`, or a `--channels` term matched several |
| `DISCONTINUOUS` | The recording is marked EDF+D, or its records are out of order, overlap in time, contradict an EDF+C marking, sit too far from zero to tell apart, or have nowhere to record where they are |
| `ANNOTATION_DECODE_FAILED` | An annotation entry, a record's timestamp or an event's duration couldn't be read, or a duration was read and states a length below zero |
| `NO_ANNOTATIONS` | `--annotations-only` found no events to export: no annotation channel, a channel holding only timekeeping, or a window that excluded every event |
| `MIXED_SAMPLING_RATES` | The channels being converted run at different rates, so one output file is written per rate (or one file for all of them under `--layout long`) |
| `NO_SIGNAL_CHANNELS` | The file contains annotations and nothing else |
| `LARGE_OUTPUT` | An output file will be too big for a spreadsheet application |
| `STALE_OUTPUT` | Files from an earlier conversion are still sitting in the output directory |
| `NONPRINTABLE_LABEL` | A channel's label, unit, transducer or prefiltering contains control characters, or an annotation's description carries text a terminal does not print as itself; the warning says which |
| `FORMULA_LABEL` | A channel's label, unit, transducer or prefiltering, or an annotation's description, starts with a character a spreadsheet reads as the start of a formula |
| `EMPTY_WINDOW` | The requested window lands where the recording has no data, so the signal files hold only their headers |
| `EMPTY_RATE_WINDOW` | The requested window holds samples of some of the recording's sampling rates and none of others, so those rates' files hold only their headers |
| `INPUT_CHANGED` | The input changed while it was being converted |
| `TIME_RESOLUTION` | Samples arrive faster than the time column can distinguish, so consecutive rows share a `time_s`; or the rate overflowed to `Infinity` and no rows are written at all |
| `VALUE_RESOLUTION` | A channel steps by less than the decimals written can express, so consecutive samples share a value |
| `MISSING_EDF_PLUS_MARKER` | An annotation channel puts the records somewhere the missing EDF+ marker cannot honour |
| `START_TIME_UNREADABLE` | The header's start date or time is not a date or a time |
| `LEAP_SECOND_START` | The header's start time names the sixtieth second, which no calendar date has |
| `START_DATE_MISMATCH` | An EDF+ recording identification field states a different start date from the header's own |
| `STDOUT_UNSUPPORTED` | `--info --stdout` on a recording `--stdout` would refuse |

## File structure and integrity

These come from parsing the header and comparing it with the size of the file. They tell you whether the file on disk matches what it says about itself.

### HEADER_BYTES_MISMATCH

The header contains a field stating its own length in bytes. This warning fires when that number disagrees with the length implied by the signal count, which is always 256 bytes for the fixed header plus 256 bytes per signal.

**Cause.** Almost always a writer that filled in the field carelessly, or a file that was edited by hand or by a script that changed the signal list without updating the length.

**What edf2csv does.** Ignores the declared value and uses the computed one. Every data record offset is derived from the computed length, so the samples land where they should.

```
warning: Header says it is 99 bytes, but 2 signals require 768 bytes. Using the value computed from the signal count.
         Where the data starts is worked out from the signal count, not from
         this field, so nothing is read from the wrong offset. A writer that got
         this one wrong may have got others wrong too.
```

**What to do.** Nothing, if the rest of the conversion looks right. Check the `--info` channel table: if the labels and units are readable text and the sampling rates are plausible, the header was parsed correctly and only the length field was wrong. Garbled labels alongside this warning point to a damaged file.

### RECORD_COUNT_UNKNOWN

The header gives the number of data records as `-1`.

**Cause.** The EDF specification permits `-1` for a recording still in progress: the writer doesn't know the final count until it stops. Some acquisition software leaves the placeholder in place even after the recording ends.

**What edf2csv does.** Derives the count from the file size and converts every complete record present.

```
warning: The header does not say how many data records the file has (-1), which the spec allows for recordings still in progress. Using the 4 records the file actually contains.
         That count comes from the size of the file, so a recording still being
         written converts as much of it as was on disk when this run read it.
```

**What to do.** Confirm the recording is finished and not still being written to. Converting a file that's actively growing risks a mid-read failure (see `UNREADABLE` below). If the file is closed, the derived count is the right one.

### RECORD_COUNT_MISMATCH

The header declares a specific number of data records and the file contains a different number.

**Cause.** When the file is shorter than declared, the usual causes are an interrupted recording, a copy that didn't finish, or a transfer that was cut off. When the file is longer than declared, the writer under-reported, or something was appended.

**What edf2csv does.** Trusts the file over the header and converts every complete record that is present. The hint changes depending on the direction: a short file gets a note that the recording may have been cut short, and a long file gets a note that the file exceeds its own claim.

```
warning: The header declares 10 data records but the file contains 4. Only the 4 records that are present can be converted.
```

**What to do.** If the file is short, decide whether the missing tail matters for your analysis, and check whether a complete copy exists elsewhere. The duration reported by `--info` reflects the records present, not the declared ones, so it's safe to reason from. `metadata.json` records both numbers as `data_records` and `data_records_declared`.

### TRAILING_BYTES

Some bytes sit after the last complete data record, too few to form another record.

**Cause.** A recording stopped part way through writing its final record, or a file transfer was truncated mid-record.

**What edf2csv does.** Ignores them. A partial record can't be decoded into a full set of samples across every channel, and guessing at it would invent data.

```
warning: 7 bytes after the last complete data record were ignored.
         A record is the unit this format is addressed in, and a partial one
         says nothing about which samples it holds or when they were taken.
         Every complete record is converted.
```

**What to do.** Usually nothing. A handful of ignored bytes at the end of a long recording is a fraction of a second. If the count is large relative to one record's size, that points to a more serious problem; investigate it alongside `RECORD_COUNT_MISMATCH`.

### COMMA_DECIMAL

At least one numeric field in the header used a comma as its decimal separator, which the EDF specification doesn't allow.

**Cause.** Software written in a locale where the comma is the decimal separator, formatting numbers without forcing a neutral locale. It shows up in physical minimum and maximum fields most often, and in the record duration.

**What edf2csv does.** Reads a comma as a decimal point, but only when the field contains no dot at all, and raises this warning once for the whole file no matter how many fields were affected. The fields covered are the header length, record count, record duration, signal count, and each signal's physical minimum, physical maximum, digital minimum, digital maximum and samples per record.

```
warning: Some header numbers use a comma decimal separator, which the EDF spec does not allow.
         They were read as decimal points. Check the values in the channel
         table.
```

**What to do.** Look at the channel table in `--info` or at `channels.csv` and confirm the physical ranges are what you expect for those channels. A range of `-250 to 250` for an EEG channel in microvolts is plausible; `-250000 to 250000` would suggest the separator was interpreted differently than the writer intended.

### INPUT_CHANGED

The recording's size or modification time moved between the moment it was opened and the moment the conversion finished.

**Cause.** Almost always a file still being written: acquisition software appending records, or a copy still in flight. Replacing the file at that path while the conversion runs also causes it.

**What edf2csv does.** Finishes, and warns. The CSVs are correct for the records that were read, and `metadata.json` describes the file as it was opened, so the metadata and the output agree with each other. Neither describes the file as it now stands.

```
warning: The input changed while it was being converted, so this output covers the file as it was when the conversion started, not as it is now.
         Convert again once the recording is finished to pick up the rest.
```

Under `--checksum` no hash is recorded, and the hint says so instead. The bytes that were converted are no longer there to hash, so `source.sha256` in `metadata.json` is `null`. A checksum that is present therefore shows that the file did not change while it was read.

**What to do.** Wait for the recording to finish and convert again. If you need the checksum, only that second run can produce it.

## Channel calibration and labelling

These describe individual channels. They are raised per signal, and never for the EDF+ annotations channel, which carries text, not samples, and has no meaningful calibration.

Only one of the three calibration warnings is raised per channel. The checks run in order: a degenerate digital range is reported first and suppresses the other two, then a degenerate physical range, then an inverted physical range.

### DEGENERATE_DIGITAL_RANGE

A channel declares the same value for its digital minimum and digital maximum.

**Cause.** A header field filled in with a placeholder, or a channel that was configured but never properly calibrated. It's common on unused or dummy channels that acquisition software adds to fill out a montage.

**What edf2csv does.** The digital-to-physical mapping is defined by two calibration points. With both points at the same digital value the mapping doesn't exist, so there's no physical value to compute for any sample. Those cells are written empty.

```
warning: Signal 0 ("flat") has digital minimum equal to digital maximum (0), so its values cannot be scaled.
         Its cells are left empty rather than filled with a value the header
         cannot justify.
```

An empty field is the convention `annotations.csv` uses for an absent duration, and it reads back as `NaN` in pandas and `NA` in R. Earlier versions wrote the channel's physical minimum instead. Once the CSV is opened somewhere else, a column of repeated numbers cannot be told apart from a flat recording, so that value was invented data, which edf2csv does not write. Channels either side of the degenerate one are unaffected.

**What to do.** Don't analyse that channel. If it matters to you, go back to the acquisition system for a correctly calibrated export. Otherwise exclude it with `--channels` and convert the rest:

```bash
edf2csv recording.edf --channels "EEG Fpz-Cz,ECG"
```

### DEGENERATE_PHYSICAL_RANGE

A channel declares the same value for its physical minimum and physical maximum, while its digital range is valid.

**Cause.** Same family of causes as above: an uncalibrated or placeholder channel, or a writer that left both physical fields at zero.

**What edf2csv does.** The mapping is well defined but flat, so every digital code converts to the same physical number. The channel is converted normally and produces a constant column.

```
warning: Signal 1 ("flatphys") has physical minimum equal to physical maximum (5), so every sample converts to the same value.
         Its cells carry that value rather than being left empty, since the
         mapping is defined — it just has one point in it. The distinct digital
         codes behind them are not recoverable from the CSV.
```

Compare `DEGENERATE_DIGITAL_RANGE` above. There the mapping doesn't exist and the cells are left empty. Here it exists and has no slope, so the value it gives is a valid reading, and it is written.

**What to do.** Treat the column as carrying no information. Distinct digital codes were recorded, but the header says they all mean the same physical value, so the distinction can't be recovered from the CSV. If you need the raw codes, the header calibration in `channels.csv` gives you `digital_min`, `digital_max`, `physical_min` and `physical_max` to work from.

### UNUSABLE_PHYSICAL_RANGE

The distance between a channel's physical minimum and maximum overflows a double, so no gain can be
computed from it.

**Cause.** EDF's physical range fields are eight ASCII characters and accept exponent form, so a
valid header can say `-1e308` to `1e308`. Real hardware does not, but generated or corrupted
headers do.

**What edf2csv does.** Treats it as an undefined mapping and leaves those cells empty, the same as
`DEGENERATE_DIGITAL_RANGE`. Earlier versions wrote the physical minimum instead, which filled the
column with one enormous constant (every distinct sample rendered as the same 300-digit number)
and raised no diagnostic.

```
warning: Signal 0 ("huge") declares a physical range from -1e+308 to 1e+308, whose span is too large to represent, so its values cannot be scaled.
         Its cells are left empty rather than filled with a value the header
         cannot justify.
```

A span can also be too *small*. The gain is the span divided by the digital range, so 2e-320
across 65,536 codes is 3e-325. That is below the smallest number a double can hold, so it
underflows to zero and there is no mapping, as when it overflows. Until 0.5.83 that case took the
flat-range path: every one of the channel's 65,536 distinct readings was written as the same
number, with no diagnostic and `--strict` exiting 0.

```
warning: Signal 0 ("MAG") declares a physical range from -1e-320 to 1e-320, whose span is too small to represent, so its values cannot be scaled.
         Its cells are left empty rather than filled with a value the header
         cannot justify.
```

A flat range, with minimum equal to maximum, is a different case and keeps its constant, because
that mapping is defined and every sample is that value. It has its own warning,
[`DEGENERATE_PHYSICAL_RANGE`](#degenerate_physical_range).

**What to do.** Treat the channel as unreadable and check where the header came from. Channels
either side of it are unaffected.

### INVERTED_PHYSICAL_RANGE

A channel's calibration inverts its polarity.

The gain is `(physical_max - physical_min) / (digital_max - digital_min)`, so the sign of that fraction decides whether a channel is inverted, not the physical pair on its own. Reversing exactly one of the two pairs makes it negative. Reversing both leaves it positive, and that channel is not inverted:

| physical bounds | digital bounds | gain | raised |
| --- | --- | --- | --- |
| reversed | normal | negative | yes |
| normal | reversed | negative | yes |
| reversed | reversed | positive | no |

**Cause.** Sometimes a mistake, sometimes intended. Some hardware records a channel with inverted polarity and expresses that by swapping one pair of bounds, which is a valid reading of the specification. Other writers put the fields in the wrong order.

**What edf2csv does.** Converts the values as the header specifies, inversion included. Overriding the header would flip the sign of real data without telling you.

```
warning: Signal 3 ("inverted") declares physical minimum 100 above physical maximum -100, which inverts its polarity.
         The values are converted exactly as the header specifies, inversion
         included.
```

The message names whichever pair is reversed, so a file with its digital bounds the wrong way round reports the digital pair.

**What to do.** Check the sign of a feature you can recognise, for example the direction of the R wave on an ECG channel or the polarity of a known artefact. If the polarity is wrong for your purposes, negate the column in your analysis. Don't assume edf2csv corrected it.

### NO_SAMPLES

A channel declares zero samples per data record, so it carries no data anywhere in the file.

**Cause.** A channel that was defined in the montage but never recorded, or one that was disabled after the header was laid out.

**What edf2csv does.** Describes the channel in `channels.csv` with `converted` set to `no`, and leaves it out of the signal files. There's no empty column and no zero-hertz output file.

```
warning: Signal 0 ("ch1") carries no samples at all (0 per data record).
         It is described in channels.csv but left out of the converted data.
```

**What to do.** Nothing, unless you expected data on that channel. A zero-sample channel is left out of the sampling-rate comparison, so it can't make a single-rate recording look mixed. Up to 0.2.4 its nominal 0 Hz was counted as a rate, and a file with one real rate warned that it used "2 different sampling rates (4 Hz, 0 Hz)".

The same code also reports a signal file that was *not* written, when the conversion has no signal table to make. The warning says which of two causes applies, because the advice differs. Either every channel selected carries no samples:

```
warning: No signal file is written: every channel selected carries zero samples per data
         record, so there is nothing to put in one.
         channels.csv still describes them. Run with --info to see which
         channels do carry samples.
```

Or the recording has no signal channels at all and holds only EDF+ annotations. Then nothing was selected, and `channels.csv` has no rows:

```
warning: No signal file is written: there is no signal data in this recording to put in one.
         annotations.csv holds whatever events it carries. channels.csv lists
         signal channels, so it has none to list.
```

Until 0.5.54 the second case got the first case's wording, which described the channels of a file that has none.

`NO_SAMPLES` is also a fatal error code. As a warning it means one channel is empty, or that no signal file was written; as an error it means every channel is empty, which leaves nothing to convert. See the fatal errors section below.

### EMPTY_LABEL

A channel's label field is blank.

**Cause.** A writer that didn't fill the field in, or a channel that was never named in the acquisition setup.

**What edf2csv does.** Names the column `signal_<index>` using the channel's position in the file, which is stable and unambiguous.

```
warning: Signal 0 has no label. It will appear as "signal_0".
         The name is built from the position rather than read from the header,
         so it moves if the file's channels do. Select the channel as --channels
         "#0" to say which one you mean without depending on it.
```

That changes if another channel is labelled `signal_0`, which EDF permits: labels are free text and nothing constrains them. The synthesised name and the real one then collide, both columns are suffixed with their position, and the warning says so instead of naming a column that will not exist:

```
warning: Signal 0 has no label, so it takes the name "signal_0" — which signal 1 already
         carries as a label, so both columns are suffixed with their position instead.
```

That also covers the second channel, which loses its own column name to the collision. `DUPLICATE_LABEL` does not fire for it, because the two labels differ.

**What to do.** Consult your recording notes to work out what the channel is. `channels.csv` gives you the transducer type, prefiltering string, unit and physical range for that signal, which together are often enough to identify it.

### DUPLICATE_LABEL

This code is raised in two situations.

**From the header.** Two or more channels in the file share the same label. This is common in real data: some standard EEG montages ship recordings with two channels both labelled `T8-P8`. Labels in EDF are free text and the format doesn't require them to be unique.

edf2csv preserves labels verbatim in output and only disambiguates when the file itself is ambiguous. When a label is duplicated, every channel carrying it gets a `_ch<index>` suffix on its column name, where the index is the channel's position in the file. One warning is raised per duplicated label, naming all of the positions involved.

```
warning: 2 signals share the label "T8-P8" (positions #0, #1).
         Their names are suffixed with the signal number so they stay
         distinguishable: a column name each in the wide layout, and a distinct
         value in the channel column under --layout long.
```

**From channel selection.** A `--channels` term matched more than one channel. Matching is case-insensitive on the whole label, so a term that names a duplicated label selects all of them.

```
warning: "T8-P8" matches 2 channels (positions #0, #1); all of them were selected.
         Use --channels "#0" to pick just one.
```

**What to do.** If you only want one of the duplicates, address it by position with `#N`:

```bash
edf2csv recording.edf --channels "#0,ECG"
```

Column names are derived from the whole file, not from your selection, so a given channel always produces the same column name whether you convert one channel or all of them. This makes `T8-P8_ch0` stable across runs and safe to reference in downstream scripts.

The suffix is checked against every other label in the file, not only the one it disambiguates. Without that check, a file carrying `T8`, `T8` and a third channel labelled `T8_ch0` would produce two columns called `T8_ch0`. The two that collide take their own positions as well, and the warning names the channel that lost its own label:

```
warning: Signal 2 is labelled "T8_ch0", which is also the column name another channel's
         "_ch" suffix produces, so its column is "T8_ch0_ch2".
         Column names are unique; look this channel up in channels.csv by its
         signal_index.
```

`time_s` is checked the same way. It is the only name on that list that no file supplies, because the writer puts it in front of the channels. A channel labelled `time_s` is suffixed:

```
warning: Signal 0 is labelled "time_s", which is the name of the time column every
         signals.csv starts with, so its column is "time_s_ch0".
         Column names are unique; look this channel up in channels.csv by its
         signal_index.
```

Until 0.5.113 `time_s` was not checked, and the header came out `time_s,time_s,ECG` with no warning. Every read-back in these pages (`index_col="time_s"`, `pop("time_s")`, `pivot(index="time_s")`) resolves a repeated name to one of the two columns without saying which, and pandas and Python's own `csv.DictReader` pick opposite ones.

No two columns in `signals.csv` ever share a name, so the `channels.csv` join always resolves.

### TIME_RESOLUTION

Sample times are written to at most fifteen decimal places, which is enough to separate the samples of any rate whose interval terminates: every power of two through 32768 Hz, and far beyond. Only a rate whose reciprocal never terminates, and whose interval is finer than fifteen places, makes the column repeat.

**Cause.** A sample interval finer than fifteen decimal places can express, with no terminating expansion: 3e15 Hz, for example, where 1/3e15 repeats forever. A rate that terminates gets as many places as it needs, up to fifteen, so every power of two through 32768 Hz is written exactly. One that repeats gets as many as it takes to keep consecutive samples apart, to the same limit. EDF's record-duration field is 8 characters and accepts `1e-15`, so the format permits these rates. Nothing that records biosignals comes within nine orders of magnitude of them.

```
warning: Channels at 3000000000000000 Hz sample faster than the time column can distinguish, so
         consecutive rows in signals.csv carry the same time_s value.
         Every sample is written, in order. Use the row number rather than
         time_s to tell them apart: the column already carries the fifteen
         places a double can hold exactly, so no option or selection separates
         them.
```

The same code covers the extreme case, where the rate is not finite. A sampling rate is samples per record divided by the record duration, and the record-duration field accepts values small enough that the quotient overflows a double: four samples in a 1e-308 second record is `Infinity`. Those samples cannot be placed in time, so none is written, and the warning says which of the two cases it is:

```
warning: Channels in signals.csv work out to a sampling rate of Infinity Hz — their samples per
         record over a record duration too small to divide into — so their samples cannot be
         placed in time and no rows are written for them.
         Check the record duration in the header. One power of ten larger and
         the same file converts, with consecutive rows carrying the same time_s.
```

Until 0.5.84 nothing was raised for it. `1 / Infinity` is zero, the check tests for a step greater than zero, and every sample was dropped. The only warning was an `EMPTY_WINDOW` saying the records "carry no samples in range", on a run that asked for no range.

Before 0.4.55 the limit was nine places, which separated rates up to a gigahertz.

**What edf2csv does.** Writes every sample, in file order. Nothing is dropped, but `time_s` no longer identifies a row, so joining or plotting on it collapses samples that are distinct.

**What to do.** Use the row number. Before 0.4.55 the cost was more than a repeated column. The boundary slack used to decide which samples fall inside the requested window was a flat nanosecond, larger than the sample interval, so a recording of two 1 ns records holding ten samples each wrote ten of its twenty rows with no warning.

### VALUE_RESOLUTION

The same failure as `TIME_RESOLUTION`, in the value columns.

**Cause.** A channel whose quantization step, `|physical_max - physical_min| / (digital_max - digital_min)`, is below 1e-98. Decimals are derived per channel as `ceil(-log10(step)) + 2`, capped at 100, because 100 is the most `toFixed` will print. EDF's physical bound fields are 8 characters and `1e-99` is five of them, so the format permits such a calibration. No instrument produces one.

```
warning: gravimeter steps by less than any number of decimals this can print, so some
         consecutive samples round to the same value in signals.csv.
         Every sample is written, in order, and the physical values are computed
         at full precision either way. What is lost is only in the printed text.
```

The check is made against the 100-place ceiling, not the precision in use. So it holds whatever `--decimals` says, and stays quiet for an ordinary channel however coarse a precision you ask for: `--decimals 2` on a channel needing 3 is a trade you chose. Up to 0.5.10 it raised this on every channel of an ordinary EEG, which also made `--decimals 2 --strict` impossible, since `--strict` turns any diagnostic into a non-zero exit. 0.5.10 fixed that by skipping the check whenever `--decimals` was given, which also silenced the case the check exists for: at `--decimals 20` a channel stepping by 1e-106 printed every code it had as `0.00000000000000000000` with no warning. Since 0.5.21 the check asks whether any precision edf2csv can print would separate consecutive codes.

**What edf2csv does.** Writes every sample, at the finest precision `toFixed` supports. The physical values are computed at full double precision either way. Only the printed text loses anything, so `--json` metadata, row counts and ordering are unaffected.

**What to do.** Nothing, for any real recording. If you are generating such a file on purpose, the digital codes are still in the EDF and reading them directly is exact.

Until 0.4.74 this warning did not exist, and the clamp was 20, not 100, on the mistaken belief that 20 was `toFixed`'s limit. A magnetometer channel spanning ±1e-16 T over a 16-bit converter steps by 3.05e-21 and needs 23 places. At 20 its values landed on a 1e-20 grid, about three digital codes to a printed value, and 69% of them could not be recovered from the CSV. The run exited 0 with no warning.

## Timing, continuity and annotations

These come from reading the EDF+ annotation channel and working out where each data record sits in time. `--info` raises `DISCONTINUOUS` too, because it reads those record times to report the span and the row estimate correctly. The other two need a conversion, the only thing that reads every annotation.

### DISCONTINUOUS

This code covers six related conditions, and a single file can raise more than one of them.

**The recording is marked discontinuous.** The header's reserved field says `EDF+D` (or `BDF+D`), meaning the data records need not be contiguous in time. Sleep studies with paused acquisition and long-term monitoring with interrupted telemetry both produce these.

```
warning: This recording is marked discontinuous (EDF+D): its data records need not be contiguous in time.
         Each row carries its true recording time, so gaps stay visible instead
         of being closed.
```

The warning is about the marker, not the records. The header parser raises it before any record is read, and a file marked `EDF+D` whose records happen to sit end to end is unusual but legal. Until 0.9.6 the warning said "its data records are not contiguous in time". On such a file `--info` omits the `Time span` line, because the span and the duration agree, and the old warning, three lines further down, said they did not. When records do contradict their marker, that is reported where the evidence is found, by the `EDF+C` condition below.

The hint changes on a file where it does not hold. A recording marked `EDF+D` whose record times are not recorded anywhere (no annotation channel, or none that can be read) is written as if contiguous, and the warning says so and points to the condition below. Until 0.5.106 both warnings printed unchanged, and the second contradicted the first.

edf2csv reads each record's start time from its timekeeping annotation and writes that time into the `time_s` column, so a gap in the recording becomes a jump in `time_s`. The common alternatives differ here: `mne.io.read_raw_edf` closes these gaps without a warning, and pyEDFlib refuses `EDF+D` files.

**Marked discontinuous, but there's no annotation channel.** The record start times are stored in the annotation channel, so a file with no annotation channel has no record of where its records sit.

edf2csv falls back to timing the records as if they were contiguous and says so. Any gaps are lost, because the file doesn't contain the information needed to reconstruct them.

**Records start earlier than the record before them.** The timekeeping annotations aren't monotonically increasing.

```
warning: 1 data record starts earlier than the record before it.
         Rows are written in file order, so the time column will not increase
         monotonically.
```

Rows are written in file order, not sorted by time, so `time_s` will step backwards at those points.

**The file is marked continuous, and its own records disagree.** `EDF+C` means the records sit end to end, and each record's timekeeping annotation says where it is. When the two disagree by more than the recording can express, the file contradicts itself.

```
warning: This file is marked continuous (EDF+C), but 2 of its 3 data records say they start
         somewhere other than where continuity puts them.
         Times are written as if the records were contiguous, which is what
         EDF+C means. If the recording really has gaps, the file should have
         been marked EDF+D.
```

A BDF+ file gets its own spelling, `BDF+C` and `BDF+D`, as in the discontinuous entry above. Until 0.5.105 this condition printed the EDF markers whatever the format, so a BDF+ recording was told about a string it does not contain and pointed to a marker BDF+ does not define.

The comparison allows for what the file can express and does not test for equality, because a recording of 0.1 s records sitting at 0.1, 0.2, 0.3 is contiguous by construction and `0.1 + 2 * 0.1` is `0.30000000000000004`. Anything below half of one sample of the fastest channel is rounding, not a gap.

**Records start before the record before them ends.** The timekeeping annotations increase, but not by as much as a record lasts, so consecutive records cover overlapping spans of time. A device re-sending a buffer produces this.

```
warning: 2 data records start before the record before them ends, so their samples overlap in time.
         Rows are written in file order, and two records describe the same
         stretch of time. Where they overlap by more than one sample interval
         the time column steps backwards.
```

Until 0.5.25 only the strictly backwards case above was checked, so this went unreported. Starts of 0, 0.5 and 1.0 on one-second records are increasing, and the column still steps backwards, because the first record's samples run to 0.75 while the second begins at 0.5.

**The stated origin is too far from zero for the file's own sample interval.** A double spaces its values further apart the larger they get: near 1e16 seconds the gap between representable numbers is two seconds, so adding a one-second sample interval leaves the number unchanged and every sample in a record lands on one instant.

```
warning: This recording's timekeeping annotations place it -10000000000000002s from its own
         start date, which is too far out for its 1s records to be told apart: at that
         magnitude adding a sample interval leaves the number unchanged.
         Sample times are written from zero instead, so every row is present and
         the column increases. An event's own onset is on the original clock, so
         the onsets in annotations.csv recover it for a recording that carries
         events — the timekeeping entries that place the records are never
         exported.
```

Until 0.9.52 the hint read "Add the onsets in annotations.csv to recover absolute times if you need them". That advice could send a reader to an empty file. An onset belongs to an *event*, and a recording that reaches this warning can have an annotation channel holding only the timekeeping entries that place its records. Those entries are how the origin was read, and they are never exported. Nothing else in the output records the origin: `time_s` counts from zero, `first_sample_seconds` is `0`, and `time_span_seconds` is the nominal length. On a recording with no events, this warning is the only trace of the origin.

The check uses the magnitude, not the sign: a negative origin the same distance out fails the same way. Until 0.5.17 the check looked only in the positive direction, seeded from zero, so an all-negative recording never reached it. Twelve rows became four and the run exited 0 with no warning, while the byte-for-byte positive mirror of the same file wrote all twelve and raised this warning.

**What to do.** For a recording marked discontinuous, nothing: gaps in `time_s` are real and your analysis should respect them. Don't assume a fixed sample interval when converting a discontinuous file. Without an annotation channel, treat all timestamps as nominal offsets, not recording times. When an `EDF+C` file's records disagree with its marker, the file contradicts itself; treat its timestamps as suspect until you know which half is wrong. For records out of order or overlapping, either sort by `time_s` in your analysis or investigate the file, since these usually mean the annotations were written incorrectly. For an origin too far from zero, nothing needs doing: every row is written, and `time_s` is measured from the start of the recording, not from an origin the arithmetic cannot hold. Treat the absolute timestamps in that file's annotation channel as unreliable, though, since the file claims a position no double can express at that resolution.

### ANNOTATION_DECODE_FAILED

This code covers five conditions, which are counted separately because they lose different things.

**Annotation entries couldn't be decoded.** The annotation channel stores text as a run of Time-stamped Annotation Lists, each beginning with an explicitly signed onset. A chunk that doesn't begin with `+` or `-`, or whose onset isn't a finite number, can't be decoded.

```
warning: 1 annotation entry was unreadable and could not be exported.
         Every entry that could be read is exported. The file may have been
         written by a non-conforming tool.
```

edf2csv skips the bad entry and keeps going. A single malformed annotation shouldn't cost you a whole conversion, and the warning tells you that an event is missing from `annotations.csv`.

Until 0.9.16 the hint read "The rest were exported normally", which assumes some were. A writer that cannot state one onset usually cannot state any, so a file whose every entry is unreadable is the common way to reach this warning, and that hint appeared four lines above a summary reading `annotations.csv  0  rows`. The current hint holds however many entries were readable: nothing that could be read was dropped. A count would have made `--info` and a conversion disagree, because the bounded scan behind `--info` never counts the events.

**A record's timekeeping entry couldn't be decoded, in a continuous file.** The first entry of every record states where that record sits in time and describes no event, so it is never exported. Until 0.4.41 these were counted with the events above, which got the loss wrong both ways: a file with one unreadable timekeeping entry and three good events announced that one entry "could not be exported" while exporting all three, and said nothing about the timing that was lost.

```
warning: 1 data record carries a timekeeping annotation that could not be read, so it does
         not say where in time it sits.
         No event was lost — a timekeeping annotation states a record's start
         time and is never exported. Times are derived from the records that
         could be read.
```

In a continuous recording the records sit end to end, so any record that *can* be read fixes the origin for all of them: a record stating 1.5 s in a file of one-second records puts the recording's start at 0.5 s. Only if no record at all states a time does the file fall back to being timed from zero.

A first entry may also carry events after the start time. The format allows both in one entry, and writers use it. When such an entry cannot be decoded, its events are lost too, so it is also counted with the entries above, and the hint says so:

```
warning: 2 annotation entries were unreadable and could not be exported.
         Every entry that could be read is exported. The file may have been
         written by a non-conforming tool.
warning: 2 data records carry a timekeeping annotation that could not be read, so they do
         not say where in time they sit.
         2 of them also carried event text, which went with them and is counted
         above. A timekeeping annotation itself states a record's start time and
         is never exported. Times are derived from the records that could be
         read.
```

Until 0.5.114 such an entry was counted only as lost timekeeping, so a file whose first entry read `+1,5` where it meant `+1.5` exported two of its six events under a warning saying that none had been lost.

**Records carry no readable timekeeping annotation.** In a discontinuous file, the first annotation entry of each record must carry that record's start time. When it's missing or unreadable, that record's true position in time is unknown.

```
warning: 1 of 3 data records carries no readable timekeeping annotation (record 2), so its true position in time is unknown.
         That record is timed as if it were contiguous; treat its timestamp as
         unreliable.
```

Up to eight record indices are listed by number, and the rest are counted, as in `... 8, 9 and 2 more`. Every list in these messages is cut the same way. The affected records are timed arithmetically as a fallback, and this warning exists because that fallback produces a timestamp that looks like a recorded one.

**An event's duration couldn't be read.** A TAL may state a duration after its onset, separated by `0x15`. When that text isn't a number (`abc`; `1e400`, which overflows to infinity; or `0x10`, which JavaScript reads as sixteen and EDF+ never writes), the event is kept except for that one field, and `duration_s` is written empty.

```
warning: 1 annotation states a duration that is not a number, so its duration_s cell is empty.
         The onset and the description were read normally. An empty duration_s
         otherwise means the file stated no duration, so these rows cannot be
         told apart from those.
```

This is counted because an empty `duration_s` is documented as meaning the file gave no duration. Without the count, these rows could not be told apart from the ones that had none. Before 0.5.55 nothing was raised.

**An event's duration is below zero.** A duration is a length of time, and a negative one is not. The value is written to `annotations.csv` as the file gave it, because a zero substituted here would be a number no writer wrote. So nothing about the row looks wrong on its own.

```
warning: 1 annotation states a duration below zero, which is not a length of time.
         The value is written to annotations.csv as the file gave it. Adding it
         to onset_s ends the event before it starts, so check these rows before
         using the durations.
```

It is counted separately from the condition above. That one failed to parse and lost its value; this one parsed and kept it, and the problem is in its arithmetic. A duration of zero is not negative and raises nothing. Before 0.5.58 nothing was raised.

**What to do.** Compare the number of rows in `annotations.csv` against the number of events you expect. If entries are missing that you need, the recording may have to be re-exported by the acquisition software. For the timekeeping case, treat the timestamps of the named records as unreliable and, if the exact timing matters, exclude those records from analysis.

### STDOUT_UNSUPPORTED

Raised only by `--info --stdout`, on a recording the conversion would refuse.

**Cause.** `--stdout` writes one table, and the wide layout gives a mixed-rate recording one per rate. It also has nothing to stream for `--annotations-only`, or for a recording with no signal channels.

**What edf2csv does.** Reports the refusal in the words the conversion would use, and goes on describing the recording:

```
warning: --stdout would refuse this run: needs exactly one table, but this recording produces 3, one for each sampling rate its channels use (256 Hz, 128 Hz, 1 Hz).
         Narrow it to one rate with --channels, write --layout long to get them
         all in one table, or convert to a directory instead.
```

It is a warning, not a refusal, for the same reason the destination guards are: `--info` writes nothing, so a rule about the output should not stop it describing the recording, and learning that the command will not work is what you ran `--info` to find out. Until 0.5.87 `--info` ignored `--stdout` and predicted rows and named files for a command that writes neither.

The report body says it too. Until 0.9.34 the estimate under the channel table read `Would write 1,155 rows, roughly 22.2 KB.`, for a run that exits 1 having written nothing, on the line below the paragraph explaining that `--stdout` cannot write it. The figures are still useful, so the line stays with its subject corrected: `That conversion would write 1,155 rows, roughly 22.2 KB; --stdout writes none of them.`

Since 0.9.46 the fourth refusal is previewed too, and since 0.9.54 in the refusal's own words and counted by `--strict` like the other three. `--stdout` writes one CSV and so takes one recording. `edf2csv ./study --info --stdout` used to answer "error: `--stdout` writes a single CSV, so it cannot take 40 recordings" and describe none of the forty, in the mode meant for surveying a folder before converting it. The number of recordings is a fact about the input, like the rate count, so it now warns once and describes every recording. Under `--json` it stays a refusal: that mode keeps every warning inside the document and writes one document per recording, so a sentence about how many there are has nowhere to go. The flag contradictions (`--stdout` with `--out`, `--force` or `--checksum`) stay refusals under `--info` as well, because they are errors in the command line, not facts about the input.

**What to do.** Take the advice in the hint, or drop `--stdout`. Nothing is wrong with the recording.

### MISSING_EDF_PLUS_MARKER

The file has an annotation channel whose timekeeping says the records begin at a non-zero instant, and a reserved field with neither `EDF+C` nor `EDF+D` in it.

**Cause.** A writer that produced EDF+ content and left the marker off, or a file whose reserved field was overwritten. The marker is what makes a file EDF+; the annotation channel is found by its label.

**What edf2csv does.** Reads it as plain EDF, as the reserved field says: `time_s` counts from zero. The annotation channel is still found and its events still exported, with the onsets the file gives them, so the two files come out on clocks that differ by the origin:

```
warning: This file has an annotation channel stating that its records begin at 1000s, but its reserved field carries no EDF+C or EDF+D marker — so it is read as plain EDF, time_s counts from zero, and the two disagree by 1000s.
         annotations.csv keeps the onsets the file gives, so its events and
         signals.csv are on different clocks. Mark the file EDF+C, or subtract
         the offset from the onsets, before joining them.
```

`--info` raises it too. Until 0.7.53 it did not, because it read the annotation channel only for a file that claimed to be EDF+, which excludes every file this warning is about. A conversion said the two CSVs would be a thousand seconds apart, and `--info`, the command you run first to see what a conversion would say, said nothing.

Until 0.5.104 nothing was raised. `signals.csv` opened at `0.000` and `annotations.csv` put the event at `1000.5`, although these pages state that "`onset_s` is on the same clock as `time_s` in the signal files".

edf2csv reports this and does not repair it, because the file cannot tell you which clock is right. The marker says plain EDF and the annotation channel says otherwise. Applying the origin would move every sample, and ignoring the onsets would move every event, each based on a guess about which field was written wrongly.

**What to do.** Fix the reserved field if the recording is EDF+, which is likely, since a plain EDF writer does not produce an annotation channel. Otherwise subtract the offset from the onsets before joining the two files.

### START_TIME_UNREADABLE

The header's start date and time fields do not parse as a date and a time.

**Cause.** EDF gives each of them eight characters and nothing enforces what goes in. A writer that leaves them blank, fills them with placeholders, or writes them in another order produces this.

**What edf2csv does.** Warns and carries on. The fields are echoed raw, and `metadata.json` records `start_datetime_local` as `null`:

```
warning: The header's start date and time ("32.13.99" and "25.61.61") are not a date and a time, so the recording has no start instant.
         time_s is unaffected — it counts from the start of the recording either
         way. What cannot be done is turning it into a wall-clock instant, and
         metadata.json records start_datetime_local as null.
```

Until 0.5.101 nothing was raised. `--info` echoed the fields with "(unparseable)" beside them and a conversion raised no warning, so a recording with no usable timestamp passed `--strict` and left an unexplained `null` in the archive. Every other unusable header field is reported.

**What to do.** Nothing, unless you need wall-clock times. `time_s`, the sample values and the annotation onsets are all unaffected, because they are relative to the recording's own start, whatever the header says about when that was. If you do need the instant, it has to come from outside the file.

### START_DATE_MISMATCH

The recording identification field states a start date that is not the header's start date.

**Cause.** EDF+ requires the recording identification field to begin `Startdate dd-MMM-yyyy` and requires that date to be the one in the header's own start date field. A writer that filled the two independently, or a file whose date field was edited afterwards, produces a header that contradicts itself.

**What edf2csv does.** Uses the start date field, which is the one the format defines, and warns. When the two *do* agree, the four-digit year in the recording identification settles the century (see [the two-digit year](/docs/edf-format#start-date-and-time-and-the-two-digit-year)), so when they disagree that confirmation is missing.

```
warning: The header's start date ("02.03.02") and the date its recording identification states ("05-MAR-2002") are different dates, which EDF+ does not permit.
         The start date field is used, since that is the one the format
         defines. Which of the two is right is not knowable from the file, so
         start_datetime_local may name the wrong day.
```

**What to do.** Treat the recording's date as uncertain. Nothing else is affected: `time_s`, the sample values and the annotation onsets are all relative to the recording's own start, whatever day that was.

### LEAP_SECOND_START

The header's start time names the sixtieth second of a minute.

**Cause.** UTC writes a leap second as `23.59.60`, and a recorder synchronised through one puts that in the header. It is a real instant, but no calendar date has it and JavaScript's `Date` cannot hold it: asking for the sixtieth second rolls the value into the next minute.

**What edf2csv does.** Keeps the nearest instant a date can hold, the fifty-ninth second, which is one second earlier than the header says, and warns. Rolling forward would move it fifty-nine seconds the other way, and refusing the whole field would discard an otherwise valid date.

```
warning: The header's start time ("23.59.60") names the sixtieth second of a minute, which no calendar date has.
         It is recorded as the fifty-ninth second, one second earlier, since that
         is the nearest instant a date can hold. time_s is unaffected — it counts
         from the start of the recording either way.
```

Until 0.7.52 the second was dropped with no warning: `--info` printed `Recorded 2020-01-01 23:59:59` and `metadata.json` recorded the same for a header that says otherwise, and `--strict` exited 0.

**What to do.** Nothing, unless a second matters to you at that instant. `time_s`, the sample values and the annotation onsets are all relative to the recording's own start and are unaffected; only `start_datetime_local` moves, and only by that second.

### NO_ANNOTATIONS

There are no events to export. Raised in three situations: the recording has no annotation channel at all, it has one that carries no events, or a requested window excluded every event it does carry.

**Cause.** Plain EDF and plain BDF carry no annotations at all. Only EDF+ and BDF+ files have an `EDF Annotations` or `BDF Annotations` channel. A file that has one may still hold nothing but the timekeeping entries that say where each data record sits, which are never exported. And `--start`, `--end` and `--duration` filter events by onset, so a window can select none of them.

**What edf2csv does.** Writes `channels.csv` and `metadata.json` but no `annotations.csv` and no signal files, because you asked for annotations and there are none. The command still exits 0. `--info --annotations-only` raises the same warning without converting anything, so `--strict` catches it either way.

```
warning: --annotations-only was requested but this recording has no annotation channel, so there are no events to export.
         Plain EDF files carry no annotations. Convert without
         --annotations-only to get the signals.
```

The other two are raised when the run has no signal table either, so the empty `annotations.csv` is all it produced. A window that selects no events from a conversion that also writes signals is ordinary and raises nothing; a warning there would fire on most windows of most annotated recordings.

```
warning: None of this recording's 3 events fall inside the requested window, so annotations.csv holds its header and no rows.
         --start and --end are read on the recording's own clock, which starts
         at 0s unless --info shows a "Timed from" line, and an event is kept
         when its onset falls inside the window.
warning: This recording's annotation channel carries no events, so annotations.csv holds its header and no rows.
         The channel holds only the timekeeping entries that say where each data
         record sits, and those are never exported.
```

`--info` predicts these two only for a discontinuous recording, whose whole annotation channel it reads to find the record start times. A continuous one is read only as far as its origin, so `--info` does not have the count and does not guess it. For the same reason its `annotations` field is `null` there.

**What to do.** Run `--info` and look at the `Format` line. If it says `EDF`, not `EDF+`, the file has no events to extract. Convert without `--annotations-only` to get the signal data:

```bash
edf2csv recording.edf
```

If the warning is about a window, check `--info`'s `Timed from` line: a recording whose first record sits at 1000 s is asked for with `--start 1000`, not with `--start 0`.

## Output shape

These describe what the conversion is about to produce, not a problem with the recording.

### MIXED_SAMPLING_RATES

The recording's channels don't all run at the same sampling rate.

**Cause.** Normal and very common. A sleep study typically records EEG at 256 Hz, ECG at 128 Hz and a rectal temperature probe at 1 Hz, all in one file.

**What edf2csv does.** Writes one file per rate: `signals_256hz.csv`, `signals_128hz.csv`, `signals_1hz.csv`. A fractional rate becomes something like `signals_12_5hz.csv`. No channel is resampled. Under `--layout long` they share one file, still without resampling, and the hint below reads "They share one table, each row carrying its own time, so no channel is resampled." Since 0.9.42, when the window selects no samples, that part of the long-layout hint becomes "which the requested window leaves holding its header and no rows", since there are no rows to carry anything. The wide-layout hint is unchanged, because a window holding nothing still writes one file per rate.

```
warning: Channels use 3 different sampling rates (256 Hz, 128 Hz, 1 Hz).
         They are written to one file per rate so no channel is resampled.
```

**What to do.** Load the files you need. Each has its own `time_s` column, so joining them means aligning on time. When every channel shares a rate, a single `signals.csv` is written and this warning doesn't appear.

The warning describes the conversion, not the file. `--channels` is taken into account, because the warning explains why the output was split. Narrowing a three-rate recording to one channel writes one file and raises nothing; narrowing it to two rates reports two, not three.

```bash
edf2csv sleep-study.edf --channels "EEG Fpz-Cz"
#   one channel, one file, so no rate warning — but this recording is eight hours
#   at 100 Hz, and the other warning it raises does not go away with it:
#   warning: At least one output file will have more than 1,048,576 rows, which is more than Excel can open.

edf2csv sleep-study.edf --channels "EEG Fpz-Cz,Temp rectal"
#   warning: Channels use 2 different sampling rates (100 Hz, 1 Hz).
#   warning: At least one output file will have more than 1,048,576 rows, which is more than Excel can open.
```

`parseHeader` is the exception: it reports what the header says, because it has no conversion to describe.

### NO_SIGNAL_CHANNELS

The file has no signal channels: it contains only an EDF+ annotations channel.

**Cause.** Some systems export events into a separate companion file alongside the recording proper.

**What edf2csv does.** Writes `annotations.csv`, `metadata.json`, and a `channels.csv` containing only its header row. No signal files are written, because there are no signals. A file of this shape that states a record duration of 0, as EDF+ asks it to, is refused instead: see [`INVALID_RECORD_DURATION`](#invalid_record_duration).

```
warning: This file has no signal channels; it contains only EDF+ annotations.
         An EDF+ file of events and no signal is an ordinary thing: a scoring
         file distributed beside the recording it annotates has exactly this
         shape.
warning: No signal file is written: there is no signal data in this recording to put in one.
         annotations.csv holds whatever events it carries. channels.csv lists
         signal channels, so it has none to list.
```

The second is `NO_SAMPLES`, raised by the conversion, not the header. The first says what the file is, and the second what the run did as a result. A BDF+ recording says `BDF+ annotations`, since `BDF Annotations` is the label its channel carries.

**What to do.** Nothing, if you were after the events. If you expected signal data, you're converting the wrong file of the pair.

### LARGE_OUTPUT

At least one output file will have more than 1,048,576 rows, which is the limit for Excel and most other spreadsheet applications.

**Cause.** Recording length. A single channel at 256 Hz crosses the limit after about 68 minutes.

**What edf2csv does.** Nothing differently. The file is written in full and is a valid CSV. The warning exists so you aren't surprised when a spreadsheet opens it and shows only the first million rows.

```
warning: At least one output file will have more than 1,048,576 rows, which is more than Excel can open.
         Use --start and --duration to convert a section, or read the file with
         pandas or R.
```

`--info` reports the estimate before you convert anything:

```
Would write 1,075,200 rows, roughly 24.6 MB.
```

**What to do.** Either read the file with a tool that has no row limit (pandas, R, DuckDB, awk), or convert only the section you need:

```bash
edf2csv sleep-study.edf --start 2h --duration 30m
```

### STALE_OUTPUT

The output directory contains files that edf2csv produced on an earlier run and didn't rewrite on this one.

**Cause.** `--force` overwrites files but doesn't empty the directory. Converting a mixed-rate recording and then a single-rate one into the same place leaves `signals_256hz.csv` sitting next to a fresh `signals.csv`, and both look current.

**What edf2csv does.** Names the leftover files and deletes nothing. Only files matching the names edf2csv itself produces are considered: `signals.csv`, `signals_<rate>hz.csv`, `annotations.csv`, `channels.csv` and `metadata.json`. Your own files in that directory are never reported and never touched.

```
warning: signals_128hz.csv, signals_1hz.csv, signals_256hz.csv are left over from an earlier conversion into this directory and were not rewritten.
         Delete them, or convert into a fresh directory, so the two runs do not
         get mixed up.
```

A directory that has been converted into several times can hold many of these, since a mixed-rate recording writes one file per rate. The first eight are named and the rest counted, as in every other message here that lists something the run does not control. A single leftover is described in the singular, in the advice as well as in the sentence above it.

**What to do.** Delete the named files yourself once you've confirmed you don't need them, or convert into a fresh directory with `--out`. `metadata.json` always describes the run that wrote it, so its `conversion.files` list is the authoritative record of which files belong to the current conversion.

### EMPTY_WINDOW

The conversion had signal tables to fill and put no data rows in any of them, so `signals.csv` holds its header and nothing else.

A window can select nothing without being past the end of the recording. A `--start` at or past the end is a usage error and stops the run before this point. This warning covers a window that lies inside the recording but lands where there is no data.

The commonest reason is that the window is narrower than the gap between two samples. Sample times sit on a grid of `1 / rate`, so a window at least one interval wide always contains a sample, and a narrower window may not. On a 10 Hz recording, whose samples are 0.1 s apart:

```
warning: No samples fall inside the requested window (1.950s to 2.000s), so the signal
         file holds its header and no data.
         It is 0.050s wide and the fastest channel here samples every 0.1s, so no
         sample time falls inside it. Widen it to at least one sample interval, or
         convert more of the recording and take the row nearest the moment you want.
```

The fastest channel is the one named, since its grid is the finest: if none of its samples fits, none of a slower channel's does either.

The other reason needs a discontinuous recording. On one whose records sit at 0s, 1s and 10s, anywhere in the eight-second gap:

```bash
edf2csv study.edf --start 2 --end 10    # asks for a span that holds no records at all
```

```
warning: No samples fall inside the requested window (2.000s to 10.000s), so the signal
         file holds its header and no data.
         The window is inside the recording but lands where there is no data —
         inside a gap in a discontinuous file, or past the last sample. Convert
         without --start and --end and read time_s to see where the records
         actually sit.
```

**What to do.** Convert the whole recording and read `time_s`, which carries the recorded time of each row. `--info` gives the count, the duration and a time span that "includes discontinuities", but not where the records sit. On an EDF+D file the gaps are the point: the row times are recording times, so a window chosen by wall-clock arithmetic can miss the data entirely.

It is a warning, not an error, so that a batch of five hundred recordings does not stop for the one whose gap lines up with the window. Pass `--strict` to make it a failure.

### EMPTY_RATE_WINDOW

One rate's file holds its header and no rows while the rest of the conversion has data.

**Cause.** Each rate group gets its own file, and the same window can hold samples of one rate and none of another. A channel sampled once a second has a sample every 1s, so `--start 0.1 --end 0.4` falls between two of them, while a 4 Hz channel in the same recording keeps one. Until 0.9.43 nothing was raised: the summary listed a file with `0 rows`, and the run exited 0 and passed `--strict`. The same empty file produced by a window that empties *every* rate raises `EMPTY_WINDOW` and fails it.

```
warning: No samples fall inside the requested window at 1 Hz, so signals_1hz.csv holds
         its header and no data.
         The window does hold samples at 4 Hz. A window narrower than a channel's
         sample interval can fall between two of its samples, and the slower the
         channel the wider that gap is.
```

This code is separate from `EMPTY_WINDOW`. That one means the run produced nothing, which is what a script watching for a useless conversion matches on. This one means the run produced something and one of its files came out empty. Sharing a code would make that script quarantine a conversion that worked.

**What edf2csv does.** Writes the file, header and all, so the set of files a mixed-rate conversion produces does not depend on the window. The warning names files as they will be written, so under `--gzip` it names the compressed file and under `--stdout` the stream.

**What to do.** Widen the window to at least one sample interval of the slowest rate named, or convert with `--layout long`, where every rate shares one table, so a rate with no samples in the window adds no rows and no empty file. Using `--channels` to narrow the run to the rates you want also removes it, since the warning is about the files this run writes.

Only the wide layout raises it.

### NONPRINTABLE_LABEL

One of a channel's four free-text header fields (label, unit, transducer or prefiltering) contains control characters. The warning names which field, because the effect differs. A label becomes the channel's name in `signals.csv`: a column name in the wide layout, and a value in the `channel` column of every row under [`--layout long`](/docs/cli-reference#--layout). The other three are cells of `channels.csv` and appear nowhere else. Under `--stdout`, which writes no `channels.csv`, they appear nowhere at all, which is why the message refers to a conversion that writes one.

**Cause.** A writer that copied a field out of another system without sanitising it, a header edited by a script, or a corrupt file whose label bytes are not text at all. EDF fields are free text and nothing enforces that they are printable.

```
warning: Signal 0's label and unit contain 2 control characters (\x1b), which will appear
         as the channel's name in signals.csv and in channels.csv's unit cell in any
         conversion that writes one, exactly as the header has them.
         Address the channel by position with --channels "#0" rather than by
         name, since the name cannot be typed. Printing the CSV to a terminal
         may do more than print it.
```

When only a cell field carries them, the column name is untouched and the channel can still be selected by name. The exceptions are a channel with no label and one whose label contains a comma, which [`--channels`](/docs/cli-reference#-c---channels) would read as two names. For those the position is the only way to select the channel, and the hint says that instead. Either way, the command the hint prints is one that runs. The cell is named too, since `channels.csv` has fourteen columns:

```
warning: Signal 0's unit contains 1 control character (\x07), which will appear in
         channels.csv's unit cell in any conversion that writes one, exactly as the
         header has it.
         The column name is unaffected, so --channels "ECG" still selects it.
         Printing the CSV to a terminal may do more than print it.
```

**What edf2csv does.** Passes the label through as the header has it. Changing it would lose what the file says, and CSV quoting keeps the row parseable whatever the bytes are. The warning is there to inform you; nothing is rewritten. `--info` is the exception: it escapes these characters for display, since an ANSI escape in a header could otherwise drive your terminal. The same applies to paths, which come from the filesystem and are not validated. A directory named with an ESC byte, or a file name holding a newline, is escaped everywhere edf2csv prints it, so a summary line stays one line and has no effect on the terminal. Until 0.8.92 refusals were not fully escaped. They are assembled from lines, and the printer split a message on its own line breaks before escaping each line, so every control byte in a quoted value was escaped except a line break. `edf2csv "re<newline>cording.edf"` answered with `error: Cannot read "re` and the rest of the sentence on the line below. The same byte in a `--channels` term or in `--out` had the same effect.

Until 0.5.102 only the label and the unit were checked. `transducer` and `prefiltering` are the same kind of header text and land in `channels.csv` the same way the unit does, so an ESC byte in a transducer reached the CSV with no warning, and `cat channels.csv` would drive the terminal.

**What to do.** When the label is affected, address the channel by position (`--channels "#0"`). Take care when printing the CSV to a terminal: `\x1b[2J` clears the screen, so `cat signals.csv` can hide the rest of your session's output. `head`, `less -R` off, or opening the file in an editor are all safe. A tab (`\x09`) is harmless to a terminal but makes a column name that is hard to match reliably in a script.

Raised for every affected channel, so a file with three of them gets three warnings.

Since 0.8.0 an annotation's `description` is checked too, with one warning counting all affected events. It is the only free text in the output that can hold a character above U+00FF. Header text is decoded as latin1, so every byte of it becomes a code point below U+0100, while a description is UTF-8. So it is also the only one that can carry a bidirectional override (U+202A to U+202E, U+2066 to U+2069). An override does not drive the terminal, but it makes the terminal display everything after it right to left, so `stage-\u202efdp` appears on screen as `stage-pdf`. The marks U+200E and U+200F are not flagged: they reorder only the neutral characters beside them, not a run, and they are the normal way to write a right-to-left description.

```
warning: 2 annotations have descriptions carrying text a terminal does not print as itself
         (\x1b, \u202e), written to annotations.csv exactly as the file has them.
         A control byte can drive the terminal and a bidirectional override
         reverses what follows it, so read the file with pandas or R rather than
         with cat. The cell is what the recording says either way.
```

### FORMULA_LABEL

One of a channel's four free-text header fields starts with `=`, `+`, `@` or `-`. Excel and Google Sheets read a cell beginning with any of those as a formula, whatever file it arrived in. (Since 7.3, LibreOffice opens a CSV with formulas left as text unless its import dialog's "Evaluate formulas" is ticked.) So a channel labelled `=1+1` opens as a column headed `2`, one labelled `-2+3` as a column headed `1`, and one labelled `=HYPERLINK("http://...","EEG")` as a link nobody in the reading chain wrote.

**Cause.** EDF's label, unit, transducer and prefiltering fields are free text, and nothing in the format says they may not look like a formula. Usually the cause is a script that pasted a computed name into the header. It is also how a hostile recording would look, which is why the [security policy](https://github.com/tayal-sarthak/edf2csv/blob/main/SECURITY.md) treats these four fields as attacker-controlled.

```
warning: Signal 0's label starts with =, which Excel and Google Sheets read as the start of a
         formula rather than as text.
         The text is written exactly as the header has it, so the cell is what
         the recording says. Open the CSV with pandas or R, or import it into
         the spreadsheet as text, if you do not want it evaluated.
```

**What edf2csv does.** Writes the field as the header has it, and warns. The usual mitigation is to prefix the cell with an apostrophe, which would mean writing something the recording does not contain, and edf2csv does not do that. `NONPRINTABLE_LABEL` handles control bytes the same way, for the same reason.

The plus and minus signs have two exceptions each. Until 0.7.62 the minus was exempt entirely: nothing with a leading `-` was flagged, because a lone `-` is an established convention for "no unit" and appears in the test recordings. That reasoning holds for a lone `-`, which every spreadsheet leaves as text, and for a field that is entirely a number, which reads as that number and so says what the header says. It does not hold for anything else after the minus: `-2+3` is arithmetic and `-A1` is a name, and both are evaluated. Those are flagged now; the two cases the exemption was written for still are not.

A leading `+` has taken the same two exceptions since 0.7.106. Spreadsheets apply one rule to both signs: Lotus compatibility converts a leading `+` or `-` to a formula when what follows parses as a formula, and leaves it as text when it does not. So the sign alone cannot decide it. Before 0.7.106, `+100` opened as 100 and was warned about while `-100` beside it was not, and under `--strict` that difference changed the exit code. `+1+1` is arithmetic and is still flagged.

**What to do.** Read the CSV with pandas, R or any CSV library, none of which evaluate anything. If it has to go into a spreadsheet, use the spreadsheet's text import instead of opening the file directly. In Excel that is Data → From Text/CSV with the column set to Text, and in LibreOffice the import dialog with "Evaluate formulas" off. `--channels` still selects the channel by its literal name.

Raised for every affected channel, so a file with three of them gets three warnings.

Since 0.8.0 it is raised for `annotations.csv`'s `description` column too, as one warning counting all affected events. A night's scoring is thousands of events, and a warning for each would be unreadable:

```
warning: 2 annotations have descriptions starting with =, +, which Excel and Google Sheets
         read as the start of a formula rather than as text.
         The text is written to annotations.csv exactly as the file has it, so
         the cell is what the recording says. Open the CSV with pandas or R, or
         import it into the spreadsheet as text, if you do not want it
         evaluated.
```

A description is more likely than a label to start this way. A channel label is written once by the recorder, while a description is typed by a person at a scoring station or generated by a tool that pasted a computed name in. The same two exceptions apply: a lone `-`, and a description that is entirely a number. The count covers only the rows that reach the file, after the same `--start` / `--end` filter the writer applies, so a warning never counts a row that is not in the output.

## Fatal errors: the recording can't be read

These stop the conversion and exit 1.

For all but one of them nothing is written, because they are raised while the header is being read, before the output directory exists. The exception is a recording that changes size *during* the conversion, described at the end of this section. By then rows have been written, and the message says so.

### FILE_TOO_SMALL

The file isn't large enough to hold what it declares. Raised in three situations: the file is under 256 bytes and so can't hold even the fixed header; the file is too short to hold the 256 bytes per signal that its declared signal count requires; or the file is smaller than the header size computed from that count. Each message says which of its two figures is the short one, so a library caller who hands `parseHeader` a header block and a file size that disagree is told which.

```
error: File is 100 bytes; an EDF header alone needs at least 256.
       A file this small is truncated, or is not an EDF or BDF recording at all:
       every one of them opens with a fixed 256-byte header.
```

The cause is a truncated download, an incomplete copy, or a file that isn't EDF at all. Check the file size against the original. All three cases print a second line saying so. Until 0.8.4 none of them did, because the check that requires a second line on every fatal parser error counted its own trailing comma as an argument.

### BAD_HEADER_FIELD

A field that should contain a number doesn't. Raised when a numeric field is empty, when its contents don't parse as a finite number, when a field that must be a whole number is fractional, or when a signal declares a negative sample count.

```
error: Header field "number of header bytes" is not a number (found "adding p").
       The file may be truncated, byte-shifted, or not an EDF file at all.
```

This is the error you get when pointing edf2csv at something that isn't an EDF file. It also appears when a file is byte-shifted, so that fields are read from the wrong offsets. All four cases print that second line. Until 0.7.259 only the middle one did, and an empty field, the most common result of both a truncated download and a byte-shifted read, mentioned neither.

### INVALID_SIGNAL_COUNT

The header declares zero or fewer signals.

```
error: Header declares 0 signals; expected at least 1.
       The file may be truncated, byte-shifted, or not an EDF file at all.
```

A recording with no channels can't be converted. This usually means a corrupt header, not an empty recording.

### INVALID_RECORD_DURATION

The header declares a data record duration that isn't a positive number.

```
error: Header declares a data record duration of 0s; expected a positive number.
       The file may be truncated, byte-shifted, or not an EDF file at all.
```

Record duration is the divisor that turns samples per record into a sampling rate, so a zero or negative value makes every rate in the file undefined.

One kind of file states a zero on purpose: EDF+ asks for it in a file holding only annotations, such as a sleep scoring. edf2csv does not read records of no length, and for that file the second line says so instead of calling the file damaged.

### NO_SAMPLES

Every channel in the file declares zero samples per data record, so the file has no data to convert.

```
error: No signal in this file carries any samples (every channel declares 0 samples per record).
       The header describes the channels and nothing has data behind them, so
       there is no record to read. A header written before recording began, or
       copied from another file, produces this.
```

The same code appears as a warning when a single channel is empty. As an error it means all of them are.

### NO_DATA_RECORDS

The file contains a complete header but not one complete data record. There are two ways to get there and the message says which.

Nothing after the header at all:

```
error: The file contains a header and no data at all.
       The recording was probably interrupted before any data was written.
```

An acquisition that was started and stopped immediately produces this. So does a transfer that copied the header and then failed.

Or there is data, but less than one record of it. Up to 0.5.86 this case got the message above, so a 606 KB file holding 589 KB of samples was told no data was written:

```
error: The file contains 589,824 bytes of data, which is less than the 983,040 its header says one data record takes.
       Either the recording was cut short part way through its first record, or
       the header describes records larger than the ones actually written. Check
       the samples-per-record fields against the file size.
```

The message gives both numbers because comparing them tells the two causes apart. A header declaring records far larger than what was written also lands here, and that is a header problem, not a truncation.

### UNREADABLE

The file can't be opened or read. Raised when the path doesn't exist, when permission is denied, when it isn't a regular file, and when a read during conversion returns fewer bytes than expected. It is not raised for a bad argument to `readRecords`. That was coded `UNREADABLE` until 0.8.28 and is an `OptionError` now, since the file was fine and the call was not.

```
error: Cannot read "recording.edf": no such file.
       Check the path is spelled the way it is on disk and that you have
       permission to read it.
```

There is one more form of this error that the command line no longer reaches:

```
error: "/data/recordings" is a directory, not an EDF file.
```

`EdfFile.open` still raises it, since the library takes one recording and a directory is not one. The CLI expands a directory into the recordings inside it, so from the command line a folder is a valid input (see [the CLI reference](/docs/cli-reference)).

The mid-conversion case is different: it is the only error in this section raised after the conversion has written something. If the file shrinks or is being rewritten while edf2csv is reading it, the read comes up short and the conversion stops with an error, instead of finishing with a CSV that is missing its tail:

```
error: Expected 2,864,400 bytes of data at record 24600 but only 0 bytes were available; the file appears to have changed size while it was being read.
       Make sure the recording is not still being written to, then try again.
       What was written to "out" before it failed is incomplete and should not
       be used.
```

Act on the last sentence. The rows written before the read failed are on disk, in a `signals.csv` that ends on a row boundary and opens like a finished one: two and a half million of them in the run above, out of 2.88 million. Nothing in the file shows that it is incomplete. Delete the directory, or convert into a fresh one.

Wait for the recording to finish, or copy it somewhere stable first, then convert.

### INPUT_UNREADABLE

The reader failed *after* the conversion had started writing, so the run stopped part way through with output already on disk.

**Cause.** The same conditions as [`UNREADABLE`](#unreadable), such as a recording that shrinks or a descriptor that stops returning bytes, but reached during the streaming pass, after the file was opened.

**What edf2csv does.** Keeps the reader's own message and its advice, which name the record and the byte counts, and adds that some of the output exists and is incomplete. The two used to be reported the same way: a read failure was filed under `Writing to "<dir>" failed` with a hint about freeing disk space, which sent you to inspect the part of the system that was working.

```
error: Expected 524,288 bytes of data at record 1024 but only 131,072 bytes were available; the file
       appears to have changed size while it was being read.
       Make sure the recording is not still being written to, then try again.
       What was written to "converted" before it failed is incomplete and should
       not be used.
```

**What to do.** Treat the directory as unusable and convert again once the recording has stopped moving. Under `--stdout` the same failure names stdout, since that path writes no files.

## Fatal errors: the output can't be written

These also exit 1.

### OUTPUT_EXISTS

The output directory already exists and `--force` wasn't given.

```
error: "recording_csv" already exists.
       Pass --force to write into it, leaving whatever else it holds, or --out
       to choose a different directory.
```

This is a guard, not a failure. Refusing by default means a second run can't overwrite the first one's results without your knowing.

```bash
edf2csv recording.edf --force
edf2csv recording.edf --out ./converted-v2
```

### OUTPUT_UNWRITABLE

The destination can't be used. Raised when the path given to `--out` is an existing regular file, not a directory, when it is a symbolic link whose target is gone, and when creating the directory fails.

```
error: "notes.txt" is a file, but the converted data needs a directory.
       Choose a directory with --out.
error: "nightly-out" is a symbolic link to something that does not exist, so nothing
       can be written there.
       Remove the link, or choose a directory with --out. --force writes into a
       directory that is already there, and a link to nowhere is not one.
error: Cannot create "/mnt/archive/out": the filesystem is read-only.
       That filesystem is mounted read-only; choose another with --out.
```

Until 0.8.65 the link case read `"nightly-out" already exists`, because `stat` follows symbolic links and so the check did not see a dangling one. `--force`, which that message recommended, then failed from inside the writer with "The files written so far are incomplete and should not be used", about files that were never written.

The hint is chosen from what failed, as [`WRITE_FAILED`](#write_failed)'s is, from the same list of sentences. Until 0.8.12 both cases here printed one line whatever the cause: "Check the path exists and that you have permission to write there". A full disk, a read-only volume and a path past the filesystem's length limit all got advice about the path and permissions, two lines under a message that had already named the cause.

Filesystem failures are described in plain language, not as system codes. That applies here and, since 0.7.258, in `WRITE_FAILED` below, the last place where Node's own text still reached the screen. The whole list, in the words the message uses: permission denied; the disk is full; you are over your disk quota on this filesystem; part of the path is a file, not a directory; the filesystem is read-only; the path is too long; a directory is sitting there already; too many files are open; part of the path does not exist.

### WRITE_FAILED

Writing one of the output files failed part way through, most often because the disk filled up.

```
error: Writing to "recording_csv" failed: the disk is full.
       The files written so far are incomplete and should not be used. The
       destination is out of space; free some up or choose another with --out.
```

The hint is chosen from what failed. Until 0.4.36 every write failure carried the disk-space advice, which fits only one errno: a directory sitting where `signals.csv` belongs, a read-only volume, a permission denial and a path too long for the filesystem all came back telling you to free up space. That advice sent you to check `df` on a disk that was fine, while the cause went unexamined.

| Cause | What the hint says |
| --- | --- |
| `ENOSPC` | The destination is out of space |
| `EDQUOT` | You are over your disk quota on this filesystem |
| `EACCES`, `EPERM` | You do not have permission to write there |
| `EROFS` | That filesystem is mounted read-only |
| `EISDIR` | A directory is sitting where that file belongs |
| `ENOENT` | Part of that path no longer exists; something is removing it while the conversion runs |
| `ENAMETOOLONG` | That path is longer than the filesystem allows |
| `EMFILE`, `ENFILE` | Too many files are open; a recording with many sampling rates opens one output file per rate, so `--channels` narrows it |
| `EPIPE` | Whatever was reading the output closed it before the conversion finished |
| anything else | Check the destination and run the conversion again |

The partly written files are left on disk either way. They are truncated at an arbitrary point and must not be analysed: fix what the hint names and run the conversion again from the start.

Under `--stdout` the message changes, because that path writes no files and takes no `--out`:

```
error: Writing to stdout failed: the disk is full.
       What reached stdout before it failed is incomplete and should not be
       used. The destination is out of space; free some up or redirect it
       somewhere else.
```

### INPUT_OUTPUT_COLLISION

One of the files this run would write is the recording it is reading.

**Cause.** An `--out` that resolves onto the input, most easily by pointing it at the directory the recording sits in, where `channels.csv` or a `signals_<rate>hz.csv` can land on a file of that name. A hard link or a second path to the same inode does it too, which is why the check compares device and inode numbers, not only the resolved paths.

**What edf2csv does.** Refuses before creating anything. `--force` does not override it: overwriting your own input is not what `--force` means, and the recording is unrecoverable once a CSV is written over it.

```
error: Output file "recordings/channels.csv" is the same file as the input recording.
       Choose a separate directory with --out. The input was not modified.
```

**What to do.** Convert into a directory of its own. The check covers every name the run would write, compressed forms included, so a `--gzip` run is refused on the same grounds.

### CALLBACK_FAILED

The `onProgress` callback a library caller passed to `convert` threw.

**Cause.** A bug in the caller's own code. The command line never raises this, because its progress meter is internal, so it appears only through the [programmatic API](/docs/api).

**What edf2csv does.** Stops the conversion and reports the callback as the cause, keeping the original error as `cause` so the caller's stack trace survives. It is not filed as a write failure. When the callback ran inside the same guard that turns a stream error into `WRITE_FAILED`, a caller's bug came back as `Writing to "out" failed: <their message>`, advising them to check a destination that was working.

```
error: The onProgress callback threw: Cannot read properties of undefined (reading 'total')
       This is the caller's callback, not the recording or the destination.
       Whatever was written before it threw is incomplete and should not be
       used.
```

**What to do.** Fix the callback. The conversion stops either way, and whatever it had written is incomplete. Writing on after the caller's own code has failed would not help.

### UNSUPPORTED_REQUEST

The command cannot be carried out as written, decided after reading the header.

**Cause.** Each of these is a `--stdout` refusal: `--stdout` with `--annotations-only`, which leaves no signal data to stream; `--stdout` on a recording whose channels use more than one sampling rate in the default wide layout, which would be more than one table; and `--stdout` on a recording with no signal channels at all.

**What edf2csv does.** Refuses and exits 2, not 1. It is the only `ConversionErrorCode` in `USAGE_ERROR_CODES`, because the fix is to change the flags, not the file. The hints say so, and exiting 1 sent scripts to look at the disk.

```
error: --stdout needs exactly one table, but this recording produces 3, one for each sampling
       rate its channels use (256 Hz, 128 Hz, 1 Hz).
       Narrow it to one rate with --channels, write --layout long to get them
       all in one table, or convert to a directory instead.
```

**What to do.** Take one of the three routes the hint names. `--info --stdout` reports the same refusal ahead of time as a [`STDOUT_UNSUPPORTED`](#stdout_unsupported) warning, not an error, since `--info` writes nothing.

## Usage errors

These mean the command was invoked in a way that can't be carried out. They exit 2, not 1, so a script can tell "you asked for something impossible" apart from "this recording is broken".

| Situation | Example message |
| --- | --- |
| Unknown flag | `There is no --chanels option. Did you mean --channels?`, then how to pass it as a filename instead, then a pointer to `--help` |
| A flag given no value | `--channels needs a value and was given none.`, then `It takes one: --channels <list>.` The placeholder is the one `--help` writes for that flag |
| A switch given a value | `--gzip is a switch and takes no value, but was given "yes".`, then `Write it on its own: --gzip` |
| No input file | Usage text is printed |
| Two recordings that would convert into the same directory | `"n2/rec.edf" and "n1/rec.edf" would both be converted into "out/rec", so one would overwrite the other.` |
| Several recordings with `--stdout` | `--stdout writes a single CSV, so it cannot take 3 recordings.` |
| `--channels` given with no names | `--channels was given but lists no channel names.` |
| `--decimals` missing or out of range | `--decimals must be a whole number between 0 and 20` |
| A channel name that matches nothing | `No channel named "ECQ". Did you mean "ECG"?` |
| `--channels` naming the annotation channel, coming close to it, or giving its position | `"EDF Annotations" is this recording's annotation channel, not a signal`; a near miss names the spelling the file carries, and `#1` names the channel that sits there |
| `--jobs` or `--layout` given a value it cannot act on | `--layout must be "wide" or "long", got "tall"` |
| A position that doesn't exist | `No channel at position #9.` |
| An unparseable time value | `--start "banana" is not a time I understand.` |
| `--duration` and `--end` together | `Use either --duration or --end, not both.` |
| `--start` at or past the end of the recording | `--start "600s" is at or past the end of this 2s recording.` |
| A window that ends before it starts | `The requested window ends at "1s", which is not after its start at "5s".` |
| `--duration` of zero | `--duration "0s" is not a length of time, so the window ends where it starts, at "5s".` The flag is named, since it is the only value that can be wrong here |
| One recording's output inside another's | `"study/rec/inner.edf" would be converted into "out/rec/inner", which is inside "out/rec"` |
| `--stdout` given a folder | `--stdout writes a single CSV, and a folder is converted as a batch even when it holds one recording.` |
| `--stdout` with nothing to stream | `--stdout has no signal data to write because --annotations-only was given.` |
| `--stdout` on a mixed-rate recording | `--stdout needs exactly one table, but this recording produces 3` (see [`UNSUPPORTED_REQUEST`](#unsupported_request)) |
| `--stdout` with `--json`, `--out`, `--checksum` or `--force` | `--stdout and --json both write to stdout, so they cannot be combined.` |
| A folder holding no recordings | `No EDF or BDF recordings found in "study".` A folder that could not be *read* is exit 1 instead, with `Nothing could be converted.` |
| No input at all | `No input file given.` It printed flush left with all 68 lines of `--help` under it until 0.8.38; `edf2csv $FILE` with `FILE` unset arrives this way |

A term that matches no channel is an error, and the message suggests the closest labels in the file. Dropping a channel you asked for without telling you would give you a CSV missing data you believe is in it.

The entries for a `--start` at or past the end of the recording and for a window that ends before it starts concern the recording's length, but they are still usage errors, because the fix is to change the command, not the file.

None of these comes from the parser. A recording that changes size while it is being read is a file error, not a usage error: the parser reports that the file moved under it, and the run exits 1. [`UNREADABLE`](#unreadable) above describes it.

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | The command succeeded. Warnings may still have been printed |
| `1` | The recording couldn't be read or the output couldn't be written; or `--strict` was given and the recording raised a warning, in which case the output was written in full |
| `2` | The command was invoked incorrectly, or asked for something the recording can't provide |
| `130` | Interrupted with Ctrl-C (SIGINT). Whatever had been written is incomplete |
| `143` | Terminated by SIGTERM. Same as above |

So `1` does not mean "nothing was written". Under `--strict` it means the opposite: every file the run intended to
write is there, and a warning is reported as a failure because you asked for that. A pipeline that branches on the
exit code alone cannot tell the two apart. If you need to, read `warnings` from `--json`, or drop `--strict`.

Piping into a consumer that exits early, such as `head`, closes stdout and would normally raise a broken pipe error. That case is treated as success, so `edf2csv recording.edf --info | head -5` exits 0.

Over a batch the codes combine. Any recording that failed makes the run exit 1, and it exits 2 only when nothing worse happened, because a usage error is the narrower claim and has to hold for every recording. A `--jobs` worker killed from outside, by the out-of-memory killer or a scheduler's time limit, counts as a failure like any other. Up to 0.5.88 it made the run exit 2, because a signalled child exits 130 or 143 and the mapping only knew about 1 and 2, although the command itself was fine.

## Checking warnings from a script

`--json` puts the whole summary, warnings included, on stdout as JSON. Warnings aren't also printed as text in this mode, so stderr stays clean.

```bash
edf2csv recording.edf --out ./converted --json > summary.json
```

The `warnings` array holds one entry per diagnostic:

```json
{
  "tool": { "name": "edf2csv", "version": "..." },
  "output_dir": "./converted",
  "files": [
    { "name": "signals_256hz.csv", "rows": 768 },
    { "name": "signals_128hz.csv", "rows": 384 },
    { "name": "signals_1hz.csv", "rows": 3 },
    { "name": "channels.csv", "rows": 3 }
  ],
  "annotations": 0,
  "duration_seconds": 3,
  "records": 3,
  "elapsed_ms": 12,
  "warnings": [
    {
      "code": "MIXED_SAMPLING_RATES",
      "severity": "warning",
      "message": "Channels use 3 different sampling rates (256 Hz, 128 Hz, 1 Hz)."
    }
  ]
}
```

To fail a pipeline on a specific code, test for it, and check the run's exit code first. A conversion that fails outright writes no summary, so the `grep` alone finds nothing and the pipeline carries on as if the recording were fine:

```bash
edf2csv recording.edf --out ./converted --json > summary.json || exit 1
if grep -q '"RECORD_COUNT_MISMATCH"' summary.json; then
  echo "recording is incomplete" >&2
  exit 1
fi
```

The same list, minus `STALE_OUTPUT`, is stored in the `notes` array of `metadata.json` in the output directory, so the warnings stay with the conversion. Six months later you can still see what the tool said about the recording without rerunning it.
