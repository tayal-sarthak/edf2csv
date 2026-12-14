---
title: CLI reference
description: Every edf2csv flag, its default and its behaviour, plus exit codes and the stdout versus stderr contract
order: 2
---

`edf2csv` converts EDF, EDF+, BDF and BDF+ recordings into directories of CSV files. One invocation can take one recording, several, or a folder of them. There is no configuration file and there are no environment variables: everything is on the command line.

## Synopsis

```bash
edf2csv <recording.edf | folder> [more ...] [options]
```

At least one input is required, except with `--help` and `--version`. It can be a recording or a folder of them, and several can be given at once, so a glob replaces a shell loop:

```bash
edf2csv /data/recordings/*.edf --out /data/csv
```

```
[1/3] night-01.edf
Wrote /data/csv/night-01
  signals.csv  8,640,000  rows
  ...
[2/3] night-02.edf
...

Converted 3 of 3 recordings.
```

With `--out` the named directory becomes the parent and each recording gets its own inside it, named after the file. Without `--out` each recording converts into `<name>_csv` beside itself, as it would if converted alone.

What `--out` means depends on what you named, not on what was found. If you name one recording, `--out` is the output directory itself. If you name a folder or several recordings, it is a parent. So `edf2csv study --out csv` writes `csv/night-01/rec/` whether the study holds one night or fifty, and adding a second night never moves the first one's output.

A recording that cannot be read is reported, and the rest still convert. One unreadable file in a folder of five hundred is named, and the work already done is kept. The closing line says how many succeeded, and the exit code is non-zero if any failed.

The same goes for anything the walk cannot look at, such as a sub-directory it may not list, or a link whose target is missing (a night linked to a drive that is not mounted, for example). It is named on stderr and counts against the run, because the walk cannot know what was behind it, and converting less than you asked for is not a success. Like a recording, it is reported once, however many ways it was reached:

```
error: study/night-02: could not be read, so whether it holds recordings is unknown. It was skipped.
```

A recording named more than once is converted once, whether it was named twice on the command line or once directly and once inside a folder that was also given. A shell produces that by accident easily enough (`edf2csv *.edf recording.edf`), and it is not ambiguous.

The name its output takes is decided by the names themselves, not by the order they arrived in. The recording's own name beats a symbolic link pointing at it, and between two links the one that sorts first wins. So `edf2csv data/one.edf data/alias.edf` and the same two swapped both write `out/one`, and a study copied to a machine whose filesystem lists the folder in a different order still produces the same directory names.

How a path is spelled makes no difference. `study/night-01/rec.edf`, `./study/night-01/rec.edf` and the absolute form are one name, so adding a `./` or switching a script to absolute paths cannot move the output or turn a run that worked into a refusal.

The same holds for a folder reached two ways. A study containing `aaa-real/` and `zzz-alias -> aaa-real` is walked through `aaa-real`, so the output keeps that name. Where several names lead to one folder, the shallowest wins, then the one that is not a link, then the first in sort order.

Two different recordings that would land in the same directory are refused before anything is written. This happens with the common layout of one folder per night, where `n1/rec.edf` and `n2/rec.edf` would both resolve to `<out>/rec`:

```
error: "n2/rec.edf" and "n1/rec.edf" would both be converted into "out/rec", so one would overwrite the other.
       Convert them separately, or rename one of them.
```

A folder is expanded to every `.edf` and `.bdf` inside it, at any depth, which is usually easier than getting a shell to do it. The extension is matched without regard to case, so `.EDF` and `.Bdf` are found too. Clinical exports write both cases, and a shell glob does not ignore case:

```bash
edf2csv /data/study --out ./converted --jobs auto
```

The layout is kept: a recording at `study/night-1/rec.edf` comes out at `converted/night-1/rec`. This is also what keeps recordings apart. One folder per night with the file always called `rec.edf` is a normal way to organise a study, and flattening those onto their file names would have every one of them claim `converted/rec`.

Symbolic links are followed, both to recordings and to folders, since linking data into a working directory is a normal way to arrange it. A recording reachable two ways is converted once, and a cycle of links terminates instead of running forever. A recording named both directly and through a folder keeps the position the folder gives it, because that name does not collide with a sibling.

Anything in the folder that is not a recording is skipped, and a folder that holds none is reported as an error:

```
error: No EDF or BDF recordings found in "/data/empty".
```

`--stdout` still takes a single recording, since one stream holds one recording's table.

## Flags at a glance

| Long | Short | Argument | Default | Effect |
| --- | --- | --- | --- | --- |
| `--info` | `-i` | none | off | Describe the recording and estimate the output, convert nothing |
| `--out` | `-o` | directory | `<recording>_csv` beside the input | Where the CSV files are written |
| `--channels` | `-c` | comma-separated list | all signal channels | Convert only these channels |
| `--start` | | time | start of the recording | First sample to include |
| `--duration` | | time | to the end | How much to convert, measured from `--start` |
| `--end` | | time | end of the recording | Offset to stop at, instead of `--duration` |
| `--annotations-only` | | none | off | Write only the EDF+ event list, no signal data |
| `--decimals` | | integer 0 to 20 | derived per channel | Force a fixed number of decimal places |
| `--checksum` | | none | off | Record a SHA-256 of the input in `metadata.json` |
| `--layout` | | `wide`, `long` | `wide` | `long` writes one file of `time_s,channel,value` |
| `--gzip` | | none | off | Compress every CSV, writing `.csv.gz` files |
| `--bom` | | none | off | Start each CSV with a UTF-8 byte order mark |
| `--jobs` | `-j` | integer or `auto` | 1 | Convert this many recordings at once |
| `--force` | `-f` | none | off | Write into an output directory that already exists |
| `--quiet` | `-q` | none | off | Suppress the closing summary and the progress meter |
| `--json` | | none | off | Print machine-readable JSON to stdout, for a conversion or for `--info` |
| `--strict` | | none | off | Exit 1 if the recording raised any warning |
| `--stdout` | | none | off | Write the signal CSV to stdout instead of a directory |
| `--help` | `-h` | none | | Print usage to stdout and exit 0 |
| `--version` | `-V` | none | | Print the version to stdout and exit 0 |

Short options are single letters and the version flag is a capital `V`. Unknown flags are rejected; there's no pass-through.

A short option's value follows the letter directly or comes as the next argument (`-o out`, `-oout`). It is never joined with an `=`, which POSIX reads as part of the value. So `-o=out` is refused and does not create a directory called `=out`, and `-q=1` is refused and is not reported as an unknown option `-=`:

```
error: -o takes its value directly or as the next argument, so "-o=out" asks for a value of "=out".
       Write it as -o out, or as --out=out.
error: -q is a switch and takes no value, but was written "-q=1".
       Write it on its own: -q
```

The long forms take an `=` as usual: `--out=out` is the same as `--out out`.

A value that begins with a dash has to be written as one argument, or it reads as another flag. This comes up with a destination named `-nightly`, or a negative `--start` on a recording timed from before zero. The refusal says which form to use, and the two forms differ: a long option joins with `=`, a short one joins directly.

```
error: --out was given "-nightly", which begins with a dash and so reads as another flag rather than as its value.
       Write it as one argument instead: --out=-nightly
```

So `--out=-nightly` and `-o-nightly` both work. `-o=-nightly` does not: it makes the destination `=-nightly`.

What `--info` prints is checked the same way as a conversion's `--stdout`. Redirected into a filesystem with no room, it exits 1 with an error; it does not leave a short file behind and report success. A description is usually small, but a 900-channel recording's is 58 KB. Piping into `head` is unaffected, because the check applies only to a regular file.

## Input, output directory and overwriting

An input can be a recording or a folder of them, and several can be given at once. A recording that cannot be read is a file error (exit 1); a folder holding none is a usage error (exit 2), since the command as written asked for nothing:

```
error: No EDF or BDF recordings found in "/data/empty".
```

A folder the process cannot open gets a different answer. The run cannot say the folder holds no recordings, because it could not look inside. It reports that it could not look, and exits 1, not 2. The command was fine; the filesystem refused:

```
error: /data/locked: could not be read, so whether it holds recordings is unknown. It was skipped.
error: Nothing could be converted.
       That path could not be read, so whether it holds recordings is unknown.
```

When some recordings were found alongside it, the closing line counts the unreadable paths separately from the conversions, since nobody knows how many recordings they held:

```
Converted 1 of 1 recording; 1 path could not be read.
```

Anything that is not a directory is passed to the reader as given, so a missing path or a special file gets its own error and is not skipped.

`-o, --out <dir>` sets the destination. Without it, the output directory is the input file's name with its extension replaced by `_csv`, created next to the input: `/data/recordings/sleep-study.edf` becomes `/data/recordings/sleep-study_csv`. The directory is created if it doesn't exist, including missing parents.

If the destination already exists, the conversion stops before writing anything:

```
error: "/data/csv/sleep-study" already exists.
       Pass --force to write into it, leaving whatever else it holds, or --out
       to choose a different directory.
```

`-f, --force` allows writing into an existing directory. It overwrites files of the same name and does not empty the directory first. Until 0.8.83 the refusal that offers it said "Pass `--force` to overwrite it", and the hint for a dangling link said "`--force` replaces a previous output directory", which is not what the flag does. Because the directory is not emptied, two runs that produce different file names leave both sets behind. Converting a mixed-rate recording writes `signals_256hz.csv` and `signals_1hz.csv`. Converting a single-rate recording into the same directory afterwards writes `signals.csv` and leaves the two older files beside it, both looking current. Nothing is deleted automatically, but you are told:

```
warning: signals_128hz.csv, signals_1hz.csv, signals_256hz.csv are left over from an
         earlier conversion into this directory and were not rewritten.
         Delete them, or convert into a fresh directory, so the two runs do not
         get mixed up.
```

If the destination path exists and is a regular file, that is an error with its own message. `--force` only means "write into a directory that already exists".

## -i, --info

Prints a description of the recording to stdout and exits without writing anything. Because it writes nothing, the rules about where output would land do not stop it: two recordings whose names would collide, or one whose output directory would sit inside another's, are both described. Those are usage errors for a conversion, and `--info --out` is the natural way to find them before converting, so it reports them as a warning on stderr:

```
warning: "n2/rec.edf" and "n1/rec.edf" would both be converted into "out/rec", so one would overwrite the other.
         Convert them separately, or rename one of them.
```

How much it reads depends on the file. For a plain EDF it reads the header and nothing else. For a continuous EDF+ it reads the header plus the annotation slot of at most the first sixteen records, which is where it finds the offset the recording starts at. Since 0.4.9 samples are timed from that offset, so a window placed against zero would land somewhere else. It reads all sixteen records and does not stop at the first that states a time. Until 0.9.17 it stopped there, so a recording contradicting its own `EDF+C` marker was reported by a conversion but not by `--info`, and `--info --strict`, the recommended way to screen a folder, exited 0 where converting exited 1. The bound of sixteen is unchanged; only the early exit was removed. For a discontinuous EDF+ it reads the header plus every record's annotation slot, because that is the only place its record times are stored, and the span and the row estimate are wrong without them. All three take milliseconds on any ordinary recording; only the last scales with record count.

So in a continuous file `--info` sees an unreadable entry only within those sixteen records, because it never looks further. If the seventeenth record of a twenty-record file holds an unreadable event, the conversion reports it and `--info` says nothing. If those records are readable but none of the sixteen states a start time, `--info` reports the recording as beginning at zero, while the conversion finds an origin further in and times every row from it. Neither raises a warning. [Warnings and errors](/docs/warnings-and-errors#what---info-can-and-cant-tell-you) lists what that means code by code.

```bash
edf2csv sleep-study.edf --info
```

```
File       sleep-study.edf
Format     EDF+ (continuous)
Recorded   2002-03-02 23:10:00
Duration   8h 00m 0s  (28,800 records of 1s)
Size       18.7 MB
Patient    X X X X
Recording  Startdate 02-MAR-2002 X X X

Channels   5 signals + 1 annotation channel

#  COLUMN          LABEL           UNIT  RATE    RANGE        OUTPUT
0  EEG Fpz-Cz      EEG Fpz-Cz      uV    100 Hz  -250 to 250  signals_100hz.csv
1  EEG Pz-Oz       EEG Pz-Oz       uV    100 Hz  -250 to 250  signals_100hz.csv
2  EOG horizontal  EOG horizontal  uV    100 Hz  -250 to 250  signals_100hz.csv
3  Resp oro-nasal  Resp oro-nasal  V     10 Hz   -1 to 1      signals_10hz.csv
4  Temp rectal     Temp rectal     degC  1 Hz    34 to 40     signals_1hz.csv

Sampling rates differ, so channels are written to 3 files, one per rate. No
channel is resampled.
Would write 3,196,800 rows, roughly 108 MB, and annotations.csv.
```

A recording with no signal channels at all, holding only EDF+ events, has no table, and none is printed. The `Channels` line says `0 signals`, and the text below it says what would be written. A table would have had only its column heads.

Reading the table:

- The `#` column is the channel's position in the file, counted over every channel including the annotation channel. That is why the data channels above stop at `#4` in a file with six channels: `#5` is `EDF Annotations`. In a recording that stores its annotation channel in the middle, the numbering skips a position instead. The `#N` form of `--channels` uses these `#` values.
- `COLUMN` is the CSV column header the channel will get, and `LABEL` is the raw label from the header. They differ only when a label is duplicated or empty (see below).
- A `Window` line appears under `Duration` when `--start`, `--end` or `--duration` narrows the run. It gives the window on the recording's own clock and how many of its data records the window touches. Under `--annotations-only` it says instead that events outside the window are not exported, since that mode converts no data records at all; 0.8.93 removed the record count there. Until 0.8.82 the report did not mention the window at all: the Duration line described the whole file above a row estimate for part of it, and a windowed `--info` run differed from a plain one in that single number. Every other flag that changes what gets written already shows here: `--channels` as `(not selected)`, `--gzip` in the file names, `--layout long` in the sentence under the table, and `--annotations-only` in place of the estimate.
- `OUTPUT` names the file the channel would land in. It reads `(stdout)` when `--stdout` streams the channel and no file is written, `(not selected)` when `--channels` excludes it, `(no samples)` when the channel declares zero samples per data record and so has nothing to put in a file, and `(no signal data)` when the run writes no signal table at all, which is what `--annotations-only` asks for. The four are kept distinct. A channel named on `--channels` that carries no samples reads `(no samples)`, because it was chosen and the file gives it nothing, and the `NO_SAMPLES` warning below the table says so. Every channel of an `--annotations-only` run reads `(no signal data)`, because in that run it makes no difference which channels were named. Until 0.8.31 the column read `signals.csv` under `--stdout` (or `signals.csv.gz` with `--gzip`, a name that exists nowhere), for a run that creates no directory. The names in this column are the names a script may open, so a run that writes no file has to say so. Since 0.9.9 the two warnings the plan raises say so too: an empty window reads "so the CSV on stdout carries its header and no data" instead of naming a signal file, and the row-count warning names the stream and advises reading it, not redirecting it into a spreadsheet.
- Under `--json` the estimate is an object of three fields: `rows`, `bytes`, and `exceeds_spreadsheet_limit`. The last is a boolean that is `true` when any single output file would carry more rows than Excel can open. It is the condition the `LARGE_OUTPUT` warning reports, in a form a script can branch on without matching the message. It is `false` when no signal table is written, since there is then no file to exceed the limit.
- The row and byte estimates honour `--channels`, `--start`, `--duration`, `--end`, `--decimals`, `--layout`, `--bom` and `--annotations-only`, so the figures describe the command you typed. No other flag moves either figure. `--layout long` has its own row and byte arithmetic, and `--bom` adds three bytes per file, which on a one-row conversion decides whether the estimate holds or reads under. `--gzip` changes what lands on disk but does not move these numbers; [`--gzip`](#--gzip) explains why.
- Five flags are accepted and ignored: `--checksum`, `--force`, `--out`, `--jobs` and `--quiet`. Each is about writing files, and `--info` writes none, not even the directory `--out` names. `--stdout` refuses the first three ("`--stdout` writes no files, and `--checksum` has nothing to act on"), and `--info` accepts them. `--stdout` replaces the destination, so a flag about files contradicts the request. `--info` is the same command with one word added to preview it, and refusing these flags would mean editing the command line before you could ask what it would do. With `--annotations-only` the signal channels read `(no signal data)` and no row estimate is printed at all, because the estimate describes the signal tables and that run writes none. Under `--json`, `estimate.rows` and `estimate.bytes` are `null` there, not `0`, the same as for a recording holding only annotations. See [`--info --annotations-only`](#--annotations-only). Up to 0.4.51 it printed `Would write 0 rows, roughly 0 B.`, which was true of the signal tables and false of the run.
- The record length in the `Duration` line is written in plain decimal, so it is a value `--start` and `--duration` accept. They refuse an exponent with `uses an unknown unit "e"`, which is why `repeating-fast.edf` reads `0.000000000000001s` and not `1e-15s`. Past forty characters the line switches to the shortest exact form. A record duration is eight characters of header, so `1e308` fits in one, and its plain expansion is 309 digits, on a line whose other half has just said the total cannot be stated. Neither form can be typed as a value at that magnitude. Until 0.8.95 the line printed all 309 digits. Until 0.8.98 three other places did the same: the `Duration` value beside it, which expanded a recording of 3e-308 seconds to 310 characters; the refusal naming a record duration that is not positive; and the hint saying how wide a window has to be to hold a sample. Every message that states a length of seconds from a header now follows the same rule. Since 0.9.7 that includes the two that reach it through a different renderer. One is the `Duration` value for a long recording, which is broken into hours and minutes until 2^53 and then printed as seconds, so one data record of 1e308 seconds read as 309 digits. The other is the bounds in the window refusals, where the same recording made the sentence 1,302 characters.
- Every size printed here (the `Size` line and the `roughly N MB` on the estimate) counts in powers of 1024 while writing `KB`, `MB`, `GB` and `TB`. That is the convention `ls -lh` uses. `ls -l` reports plain bytes, and macOS Finder counts in powers of 1000. A recording `ls -l` gives as 42,399,744 bytes reads `Size 40.4 MB` where Finder says 42.4 MB, and one gigabyte of CSV reads `954 MB`. `--json` gives `bytes` and `estimate.bytes` as exact byte counts with no rounding, so a script should read those and not parse the text. 8,388,608 bytes, which the API page calls 8 MiB, prints as `8 MB` here.
- If the recording has a `Patient` or `Recording` identification field, it's echoed above the table. EDF headers commonly carry patient identifiers, so treat `--info` output as sensitive before pasting it into a ticket.
- Header text is free text from the file, so control bytes in it are printed as escapes (`\x1b`, `\x0d`) and not sent to the terminal. Otherwise a header carrying ANSI sequences could clear your screen or repaint the output. `channels.csv` and `metadata.json` still record the field verbatim.

Warnings raised while parsing the header, such as mixed rates, a truncated file or a degenerate calibration, go to stderr and never into the table.

## -c, --channels

Restricts the conversion to a subset of channels. Channels that are left out still appear in `channels.csv` with `converted` set to `no`, so the output documents the whole recording.

The flag can be repeated, and each occurrence can hold a comma-separated list. These three invocations are identical:

```bash
edf2csv recording.edf --channels "EEG Fpz-Cz,ECG"
edf2csv recording.edf -c "EEG Fpz-Cz" -c ECG
edf2csv recording.edf -c "EEG Fpz-Cz, ECG"
```

Terms are trimmed, so spaces after the commas are fine, and empty terms are dropped. Passing the flag with nothing usable in it is a usage error, so it cannot silently mean "convert everything":

```
error: --channels was given but lists no channel names.
```

### Matching rules

A term matches a channel when it equals that channel's label, compared case-insensitively, with no partial or prefix matching and no wildcards. `ecg` matches `ECG`; `EEG Fpz` matches nothing. Labels often contain spaces and punctuation, so quote them in the shell.

Match against the label from the `LABEL` column of `--info`, not the `COLUMN` name. Where the two differ, only the label works. In a file with two channels labelled `T8-P8`, the columns are named `T8-P8_ch0` and `T8-P8_ch1`, and passing one of those gets an error that explains the difference instead of a typo suggestion:

```
error: "T8-P8_ch1" is a column name, not a channel name: --channels matches the label, which for this channel is "T8-P8".
       Use "#1" to select just this one, or "T8-P8" for every channel sharing
       that label.
```

A label that only looks like a column name is still a label, and it takes precedence. If a third channel is called `T8_ch0`, `--channels "T8_ch0"` selects that channel and not the one whose column happens to be spelled the same way. The suffix rule cannot make a channel unreachable by its own name. A channel with no label at all has nothing to match, so `#<index>` is the only way to ask for it, and the error says that too. The same applies to a channel whose label contains a comma. The comma separates terms and is split on wherever it appears, so `--channels "EEG Fpz-Cz, ref"` asks for two channels and exits 2 on the first of them. Such a label reads normally but cannot be typed as a term. `channels.csv` and the CSV header both carry it in full, quoted; select it with `#<index>`.

The EDF+ annotation channel can't be selected. It isn't a signal, it's never a column in `signals.csv`, and asking for `EDF Annotations` by name is an unknown-channel error. Annotations are exported through `annotations.csv` instead, automatically.

Selection order doesn't affect column order. Channels always appear in file order within their rate group, so `-c "ECG,EEG Fpz-Cz"` and `-c "EEG Fpz-Cz,ECG"` produce byte-identical output.

### Selecting by position with #N

`#N` selects the channel at position `N`, using the same numbering as the `#` column of `--info`:

```bash
edf2csv recording.edf --channels "#0,#3"
```

Use this to reach one specific channel when two share a label. If no channel sits at that position, the error lists the positions that do exist:

```
error: No channel at position #9.
       This file has signal channels at #0, #1, #2.
```

The listed positions are signal channels only, so an annotation channel's index isn't offered even though it consumes a number.

`N` has to be written in plain digits. `#2` is a position. `#0x2`, `#2.0`, `#1e0`, `# 2` and a bare `#` are not, and each is refused:

```
error: "#0x2" is not a channel position: a position is #0, #1, #2 and so on.
       This file has signal channels at #0, #1, #2.
```

Earlier versions accepted these. Anything that `Number()` could read became a position, so `#0x2` reached channel 2 through hexadecimal and a bare `#` became channel 0. A mistyped term converted a different channel and exited 0 without a message.

### Duplicated labels

EDF doesn't require labels to be unique, and recordings do repeat them. Published scalp EEG collections often contain files with two separate channels both labelled `T8-P8`, and some carry a channel whose label is only `-`. edf2csv handles this in two places.

In the output, duplicated labels are disambiguated by appending the channel's position: `T8-P8_ch0` and `T8-P8_ch1`. The suffix is derived from the whole file, not from your selection, so a channel gets the same column name whether you converted all channels or only that one. A channel with an empty label becomes `signal_<index>`.

In `--channels`, a term matching several channels selects all of them and warns:

```
warning: "T8-P8" matches 2 channels (positions #0, #1); all of them were selected.
         Use --channels "#0" to pick just one.
```

Taking the first silently would drop data you asked for, and refusing outright would make the file unconvertible by label. To get one channel, use `#N`.

### Typos

A term that matches nothing is an error. Dropping a requested channel without a word would produce a CSV missing data you asked for, with nothing in the file to record that it happened. Close labels are offered as suggestions, ranked by edit distance. Three are named and the rest counted (`Did you mean "ECG1", "ECG2", "ECG3" and 2 more?`), except when there are four, which are all named, since "and 1 more" is longer than the item it would stand in for:

```bash
edf2csv recording.edf --channels ECQ
```

```
error: No channel named "ECQ". Did you mean "ECG"?
       Run with --info and no --channels to list the channels in this file.
```

Suggestions appear only when a label is close enough: within an edit distance of 2, or one third of the term's length for longer terms. A label that contains the term counts as close whatever its length, so `--channels EEG` on a recording holding `EEG Fpz-Cz` offers that channel. Edit distance alone charges one edit per character the term leaves out, which would rank an abbreviation below an unrelated label of the same length as the term. A term with nothing similar in the file gets the bare error and the pointer to `--info`.

### The annotation channel

`EDF Annotations` (`BDF Annotations` in BDF+) is a label the file carries, and the first channel name a reader of the EDF+ specification meets. It holds event text and no samples, so it has no column to select, and asking for it is refused. The refusal says that this is the file's annotation channel:

```
error: "EDF Annotations" is this recording's annotation channel, not a signal: it holds event text rather than samples, so it has no column to select.
       Its events are already written to annotations.csv by any conversion of
       this file — pass --annotations-only for those and no signal data.
```

A term that is only near the label gets the same answer, with the spelling the file carries. `EDF Annotation`, `annotations`, and `EDF Annotations` on a BDF+ recording are how somebody who has read about EDF+ tends to type it:

```
error: There is no channel named "annotations"; the nearest thing to it is this recording's annotation channel "EDF Annotations", which holds event text rather than samples, so it has no column to select.
```

This happens only when no signal label is close, so a "Did you mean" about a real column always takes precedence. Closeness is judged by the same distance rule that suggestion uses.

Since 0.8.79 its position gets the same answer. The annotation channel keeps its index in the file. That index is what `signal_index` in `channels.csv` records ("counting the annotation channel if present") and what `#N` addresses, so on a one-signal EDF+ recording the annotation channel is `#1`. Before 0.8.79, asking for it was refused with `No channel at position #1. This file has one signal channel, at #0.` The first sentence of that message is false, and it was the answer a reader got after looking the position up in `channels.csv` instead of typing the label:

```
error: #1 is this recording's annotation channel ("EDF Annotations"), not a signal: it holds event text rather than samples, so it has no column to select.
       Its events are already written to annotations.csv by any conversion of
       this file — pass --annotations-only for those and no signal data.
```

A position no channel occupies still gets `No channel at position #N`, with the list of signal positions under it. A recording with no signal channels at all still gets `This file has no signal channels; it contains only annotations`, since there every position is the annotation channel and that sentence answers all of them.

Up to 0.5.122 asking for the label got `No channel named "EDF Annotations". Run with --info to list the channels in this file`. That was untrue of the file, and it pointed at a table that does not list the channel either, so following it led back to the same message. The near spellings kept getting it until 0.8.20. A recording that has no annotation channel still gets that message, because for that file it is true.

### Labels that literally start with `#`

A channel whose label is `#5` is reachable. When a term begins with `#`, edf2csv first checks whether any channel carries that exact label. If one does, that channel is selected and the term is not read as a position. The positional form is a fallback, so no channel can be made unreachable by an unusual label.

### Interaction with --annotations-only

`--annotations-only` skips signal output entirely, so the selection has nothing to act on, but the names are still checked. A term matching no channel is a usage error in this mode too, so a typo is reported.

## Time range: --start, --duration, --end

`--start` sets the first offset to include, `--duration` says how much to take from there, and `--end` gives an absolute offset to stop at. All three are measured in seconds from the start of the recording, not wall-clock times of day.

`--duration` and `--end` are mutually exclusive. Passing both is a usage error:

```
error: Use either --duration or --end, not both.
```

Every other combination is legal. `--start` alone runs from that offset to the end. `--duration` alone takes that much from the beginning. `--end` alone runs from the beginning to that offset.

### Accepted formats

The same parser handles all three flags. Values are case-insensitive.

| Form | Examples | Meaning |
| --- | --- | --- |
| Plain number | `90`, `90.5`, `0` | Seconds |
| Negative | `-100`, `-1h30m`, `-00:01:40` | `--start` and `--end` only; before the origin |
| Clock, with hours | `00:30:00`, `1:02:03.5` | `hh:mm:ss`, fractional seconds allowed |
| Clock, without hours | `30:00` | `mm:ss` |
| Units | `30s`, `5m`, `1h`, `250ms` | A number followed immediately by its unit |
| Compound units | `1h30m`, `1h30m 15s` | Terms are summed |

Recognised units are `h`, `hr`, `hrs`, `hour`, `hours`; `m`, `min`, `mins`, `minute`, `minutes`; `s`, `sec`, `secs`, `second`, `seconds`; and `ms` for milliseconds. Note that `m` is minutes and `ms` is milliseconds.

Each unit may appear once. `1h30m20s` is fine and so is `1h30min`, but `1h1h` is rejected, not summed to two hours. A repeated unit is far more often a typo than a request, and adding it up would produce a window of the wrong length with no warning. Aliases count as the same unit, so `30m20min` is caught too.

The unit form has two more rules. A number must sit directly against its unit, with no space between them: `5min` is accepted and `5 min` isn't, and the refusal names the space as the problem. Space between separate terms is fine, so `1h30m 15s` works. A number must also begin with a digit: `1.5h` is accepted, `.5` isn't.

`--start` and `--end` also take a leading `-`, for recordings whose clock begins before zero. The sign applies to the whole value, so `-1h30m` is ninety minutes before the origin (not sixty before and thirty after), and nothing may sit between the sign and the number. A leading `+` is refused, as it is for `--decimals` and `--jobs`. `--duration` is a length, so it takes no sign at all: `--duration=-5` is refused with `--duration "-5" is not a valid non-negative time`. Because a value beginning with a dash reads as another flag, these are written as one argument: `--start=-100`, not `--start -100`. The tool says so if you try the second form.

In the clock form, the minutes and seconds fields must be below 60, so `60:00` is rejected, not read as an hour. The hours field is unbounded, which lets `100:00:00` express a long offset.

Rejections say what went wrong:

```
error: --start "5x" uses an unknown unit "x". Use h, m, s or ms, or their long forms:
       hours, minutes, seconds.
error: --start "1h banana" is not a time I understand. Try 30s, 5m, 1h30m, 00:30:00, or a plain number of seconds.
error: --start "5 min" puts a space between a number and its unit. Write them together: 5min
error: --start "+5s" begins with a plus. Write the number on its own: 5s
error: --duration is empty. Try a value like 30s, 5m, or 00:30:00.
error: --duration "-5" is not a valid non-negative time.
error: --start "999…" is further from zero than a number of seconds can hold.
```

The last two are separate problems with separate messages. A value that overflows to infinity is refused whichever option it was given to, whatever its sign. A value below zero is refused only for `--duration`, which is a length. Until 0.7.171 both got the message about signs, so `--start`, which accepts a sign, described a four-hundred-digit number as negative.

### How the window is resolved

The window is half-open: a sample at exactly the start offset is included, a sample at exactly the end offset isn't. A requested end past the end of the recording is clamped silently, so `--end 999h` on a two-hour file converts to the end. A start at or past the end of the recording is an error, because the result would be an empty file that looks like a successful conversion:

```
error: --start "4h" is at or past the end of this 2h 12m 30s recording.
```

An end that isn't after the start is also an error. A start at the recording's exact length counts as past the end, including when the length is a product that does not land on the number it prints as. 6003 records of 0.1s is 600.3000000000001, and `--start 600.3` on it is refused; otherwise it would convert nothing.

Sample times in the output are absolute offsets into the recording, not relative to `--start`. Converting from `30m` produces a `time_s` column beginning at `1800`, so a windowed export lines up with the full one.

`annotations.csv` is filtered by the same window: events whose onset falls inside it are kept, events outside it are dropped. The annotation channel is still read in full regardless of the window, because an event that occurs inside the window can be stored in a data record outside it.

For discontinuous (EDF+D) recordings the window is resolved against the recording's timeline, not against the amount of data present. A ten-second recording with a ninety-five-second gap in the middle ends at 105 seconds, and `--end 100s` means 100 seconds on that timeline. Every data record whose own span overlaps the window is read.

A recording does not always begin at zero. `time_s` is counted from the first data record's timekeeping annotation, so a file whose first record says `+1000` writes its samples from `1000.000`, and `--start` and `--end` are read on that clock too. On such a file `--start 0 --end 1` converts nothing and says why. A start past the end names both the recording's length and the span it covers on that clock:

```
warning: No samples fall inside the requested window (0.000s to 1.000s), so the signal file holds its header and no data.
         This recording starts at 1000.000s, so the whole window sits before it.
         --start and --end are read on the recording's own clock, which --info
         prints as "Timed from".

error: --start "5000" is at or past the end of this 3s recording, which runs from 1000s to 1003s.
```

`--info` says where the recording begins whenever that is not zero, in seconds, so the number can be typed back in. That includes a start below zero. Up to 0.5.120 a negative start could not be typed back in: every negative offset was refused as a time the parser did not understand, so the whole clock of such a file was unreachable:

```
Duration   3s  (3 records of 1s)
Timed from 1000.000s  (first sample; --start and --end use this clock)
```

Under `--json` the same number is `first_sample_seconds`. `duration_seconds` and `time_span_seconds` are both lengths and neither says where that length sits.

```bash
# Five minutes starting half an hour in.
edf2csv sleep-study.edf --start 30m --duration 5m

# The same window, written the other way.
edf2csv sleep-study.edf --start 00:30:00 --end 00:35:00
```

## --annotations-only

Writes the EDF+ event list and nothing else. The output directory gets `annotations.csv`, `channels.csv` and `metadata.json`, with no signal files. It's fast, since no data records are converted, and it's what you want when you need a scoring or event file out of a large recording without the samples.

`--start`, `--duration` and `--end` still filter the events. `--channels` selects nothing here,
since no signal table is written, but its names are still checked, as
[described above](#interaction-with---annotations-only): a term matching no channel is a usage
error in this mode too. It is the only flag that does nothing and can still stop the run. In a
batch, a term naming a channel that only some of the recordings carry fails on the rest.

The other flags also either act in this mode or do nothing, and a run does not report a flag that
did nothing. `--gzip` and `--bom` act on the two files that are written, so you get
`annotations.csv.gz`, or a byte order mark on `annotations.csv`. The warnings this mode rewrites,
which send you to whichever of the two files holds the answer, name that file as this run writes
it. Until 0.8.71 six of them said `channels.csv` and `annotations.csv` to a run writing neither,
so a `--gzip --annotations-only` conversion could print both spellings of one file in the same
warning list. Four warnings about the events themselves (a duration below zero, a duration that is
not a number, and the two about what a description carries into a spreadsheet or a terminal) named
`annotations.csv` under `--gzip` until 0.9.10, while the warning beside them about that same file
being empty had named `annotations.csv.gz` since 0.8.48.

Since 0.9.19 the same rewrites apply one channel at a time, for the channels `--channels` leaves out. A selection writes no cells for them either, so "its cells are left empty" and "every sample converts to the same value" were as untrue of an excluded channel as they are of a whole `--annotations-only` run. They were printed three lines under an OUTPUT column reading `(not selected)`, and were enough to fail `--strict` over a channel the run does not touch. What the header says about the channel stays; only the clause about what the conversion makes of it changes, and `channels.csv` still records the calibration with `converted: no`.

Since 0.9.39 the rewrites also apply to the third way a run writes no cells and no rows: a window that selects no samples. That conversion writes the signal file with nothing in it, and the sentences above the warning that says so had described its cells and its time column. In the wide layout the warnings naming a channel's column are the exception, because an empty window still writes the header row and so still names every column. A long `signals.csv` is `time_s,channel,value`, where a channel appears only as a value in the channel column, so a long-layout run with no rows names no channel anywhere. Since 0.9.40 those three warnings take the rewrite too, and point at the `channels.csv` such a run does write.

Since 0.9.44 the rewrites apply one channel at a time again, for the last way a channel ends up with no cells. Each rate group gets its own file, so a window narrower than a slow channel's sample interval leaves that channel's file holding only a header while a faster channel in the same recording keeps rows. The reason then reads "for a window holding none of this channel's samples". The run-level sentences are unchanged there, since the run does write rows.

At 0.9.8 the set of warnings this mode rewrites grew again. Four hints about record timing (the two that answer a file whose record positions are not recorded or are contradicted by its own `EDF+C` marker, and the one naming a record whose timekeeping could not be read) all said the times are written as if the records were contiguous, over a run that writes no times at all. The messages stay, because what the header says about itself is still useful; only the clause about what a conversion makes of it was false. An event's onset is read from the event, not from the record it sits in, so `annotations.csv` is unaffected by any of them.

`--checksum` records the input's SHA-256 in `metadata.json` as usual. `--decimals` and `--layout`
have nothing to act on, since both describe the signal table and there is none. They are accepted
and do nothing: a batch converting a folder passes one set of flags for every recording in it, and
neither flag can be wrong about a particular one. `--stdout` is the exception and is refused
outright, because it writes no files at all and this mode writes only files.

`--info --annotations-only` names the files and estimates no rows, since the estimate describes the signal tables and there are none:

```
Would write annotations.csv and channels.csv, and no signal data. How many events there
are cannot be told from the header, and finding out means reading the annotation channel
record by record.
```

That is true of a continuous recording, which `--info` reads only as far as its sixteenth record. For a discontinuous one, `--info` has already read every record start out of the annotation channel, because that is where its record times are stored, so it counts the events and the line gives the count:

```
Would write annotations.csv with 3 events and channels.csv, and no signal data.
```

The count honours `--start`, `--duration` and `--end`, since those filter the events too. Until 0.4.51 this line read `Would write 0 rows, roughly 0 B.`, which was true of the signal tables and false of the run. Until 0.7.61 it did not count the events of a file whose events it had just read.

On a recording with no annotation channel, the conversion still succeeds and still writes `channels.csv` and `metadata.json`, with a warning:

```
warning: --annotations-only was requested but this recording has no annotation channel,
         so there are no events to export.
         Plain EDF files carry no annotations. Convert without
         --annotations-only to get the signals.
```

## --decimals

Takes a whole number from 0 to 20 and applies it to every signal column, replacing the per-channel precision edf2csv would otherwise derive.

By default the precision is chosen per channel from its calibration. A channel's smallest expressible step is its physical range divided by its digital range, and the default is two places beyond that step. Two adjacent digital codes therefore never round to the same text, and no digits are written that carry no information. An ordinary microvolt EEG channel gets 3 or 4 decimals. A channel calibrated in volts needs more, and a magnetometer in tesla more again, which is why the derived precision goes up to 100, the most `toFixed` will print. `--decimals` itself stops at 20, a limit on a number you pick by hand and not on what the format can express.

Use `--decimals` when you want a uniform column width across channels, or when you're willing to trade precision for file size. Rounding loses information: `--decimals 2` on a channel whose step is 0.0076 uV maps several different digital codes onto the same printed value.

`--decimals` doesn't affect the `time_s` column, whose precision is derived from the sampling rate so that sample times are exact. It doesn't change `channels.csv` or `annotations.csv` either: those carry the header's calibration figures and the file's onsets, written as the file states them. `metadata.json` does record it. `conversion.rate_groups[].decimals` is the precision each channel was written at, so an archived conversion shows whether its values were rounded by hand or derived.

Out-of-range and non-integer values are usage errors, and so is anything not written in plain digits. `0x3`, `0b11`, `0o5`, `3e0` and `+3` are all numbers to JavaScript, but nobody types a count of decimals that way, and accepting them would mean converting at a precision the command does not state. `--jobs` and `--channels "#N"` follow the same rule. An empty value is rejected explicitly and not read as zero, since `--decimals ""` would otherwise round every physical value to a whole number:

```
error: --decimals must be a whole number between 0 and 20, got "21".
error: --decimals needs a number, for example --decimals 3.
```

## --jobs

Converts several recordings at once. It only affects a batch: one recording is one conversion however many jobs are asked for. The value is a plain decimal integer of 1 or more, or `auto`. `0x10`, `1e3` and `+4` are refused, where `Number()` would read them as 16, 1000 and 4. Space around the value is trimmed, as it is for `--start`, `--decimals` and `--layout`, and a refusal quotes the value as typed, before trimming. Up to 0.5.124 `--jobs " "` came back as `got ""`, which reads as no value at all when the value is the reason it failed.

```bash
edf2csv /data/recordings/*.edf --out /data/csv --jobs 4
```

Eight recordings of 19 MB, each converting to 168 MB of CSV, on an eight-core machine:

| Option | Wall clock |
| --- | --- |
| `--jobs 1` | 9.7 s |
| `--jobs 2` | 5.6 s |
| `--jobs 4` | 3.3 s |
| `--jobs auto` | 3.8 s |

`auto` is one job per core less one, so a long batch leaves the machine usable. The cores counted are the ones this process may use, which differ from the machine's total inside a container, under `taskset`, or anywhere a scheduler has pinned the job. It is not always the fastest setting: past a point the conversions compete for the disk and not the CPU, which is why `auto` lands slightly behind `4` above. Start with `auto` and try a smaller number if the disk is the limit.

Each conversion runs in its own process, because converting is almost entirely arithmetic and string building (1.17 s of CPU for 1.24 s of wall clock), and Node runs that on a single thread. Concurrent promises inside one process were tried and gained 6%, which is only the overlap in the file reads.

Output is held until a recording finishes and then released in one piece, so two conversions ending together cannot interleave one's summary with the other's warnings. Recordings therefore appear in the order they finish, not the order given, and each is announced by the `[n/m]` line naming it. The converted files are byte-identical to a serial run.

Interrupting a parallel batch stops every conversion in flight and names the directories left half-written:

```
interrupted (SIGINT): 3 conversions stopped part way through.
       Incomplete, and should not be used: out/r5, out/r6, out/r7
```

A single conversion killed on its own, whether by the out-of-memory killer, a scheduler's time limit or `kill`, is reported the same way, since it also leaves a `signals.csv` that ends mid-row and opens like a complete one:

```
error: study/night-02.edf: stopped by SIGKILL before it finished.
       Incomplete, and should not be used: out/night-02
```

The rest of the batch carries on, and the closing count and exit code report it as a failure.

`--stdout` ignores it, since that path takes a single recording anyway.

Interrupting a single conversion with Ctrl-C exits 130 and says which of three things happened, because each calls for a different response. A conversion writes nothing for the first part of its run. Under `--checksum` it hashes the input first, and an EDF+ file has its whole annotation channel scanned for record start times before the output directory is claimed, which on a long recording takes seconds. An interruption in that window leaves nothing to distrust and nothing to delete:

```
interrupted (SIGINT): the conversion stopped part way through.
       Nothing was written: "night-02_csv" was never created.
```

After the directory is claimed, an interruption leaves files that stop mid-recording but still parse as complete CSVs, which is the case the warning is for:

```
interrupted (SIGINT): the conversion stopped part way through.
       Files already written to "night-02_csv" are incomplete and should not
       be used.
```

With `--force` over a directory that was already there, what is in it may be the previous run's output or this one's, and the message says it could be either. Under `--stdout` there is no directory to name, so it warns about the stream instead.

## --layout

How the samples are arranged in the CSV: `wide`, the default, or `long`. Anything else is a usage error. Space around the word is trimmed first; up to 0.5.124 it was not, so a value assembled with a trailing newline was refused for a character nobody typed.

`wide` is a column per channel and a file per sampling rate, which is what every earlier version wrote and what most analysis expects.

`long` is one file, three columns, one row per sample:

```bash
edf2csv sleep-study.edf --out ./converted --layout long
```

```
time_s,channel,value
0.000,EEG Fpz-Cz,0.061
0.000,EEG Pz-Oz,0.061
0.000,EOG horizontal,0.061
0.000,Resp oro-nasal,0.000244
0.000,Temp rectal,37.00073
0.010,EEG Fpz-Cz,1.648
```

The long layout exists for mixed-rate recordings. A 100 Hz channel and a 1 Hz channel share no rows, so a wide table holding both would need either ninety-nine empty cells in every hundred or invented samples to fill them. That is why `wide` splits them across files. In the long layout each sample carries its own time and nothing has to line up, so every rate goes in one table with nothing invented. Rows come out sorted by `time_s`, and within one time in the order the file declares its channels. Records are written in file order, and each record's samples all fall inside that record's span, which is what keeps the whole file sorted. A discontinuous recording is allowed to do two things that break that order, and edf2csv warns about both.

Its records may be stored in a different order than they are timed:

```
warning: 2 data records start earlier than the record before them.
         Rows are written in file order, so the time column will not increase
         monotonically.
```

Or they may overlap: each record starts after the one before it, but before that one ends, so a record's samples run past the start of the next record. The starts increase, and the column still steps backwards. Records of one second at 0 s and 0.25 s, two samples each, write 0.000, 0.500, 0.250, 0.750.

```
warning: 1 data record starts before the record before it ends, so its samples overlap in time.
         Rows are written in file order, and two records describe the same
         stretch of time. Where they overlap by more than one sample interval
         the time column steps backwards.
```

Not every overlap steps the column back, which is why that hint says "where" and the one above it does not. What decides it is whether a record begins after the previous record's last sample, and the last sample is one interval short of the record's end. So the same two records at 0 s and 0.7 s write 0.000, 0.500, 0.700, 1.200, every step forwards, while still describing 0.700 to 1.000 twice. Until 0.9.5 both counts used the out-of-order warning's sentence.

Every sample is still written once, in file order. If you need sorted rows and either warning appeared, sort on `time_s` yourself.

Because the long layout is always one table, it is also the only layout `--stdout` can stream for a mixed-rate recording:

```bash
edf2csv sleep-study.edf --stdout --layout long | head -20
```

Most plotting and grouping libraries take this shape directly:

```python
import pandas as pd
long = pd.read_csv('converted/signals.csv')
long.groupby('channel')['value'].describe()
```

It converts back to the wide form in one call, for the rates that share a time base:

```python
wide = long.pivot(index='time_s', columns='channel', values='value')
```

The pivot needs `time_s` and `channel` together to identify one sample, and two kinds of recording do not provide that: one sampling faster than the time column can separate, and one whose data records overlap in time. Both raise `ValueError: Index contains duplicate entries`, so no sample is dropped without notice, and converting either prints a warning about it.

The cost is size. A wide row carries one time for every channel. A long row repeats the time and the channel name on every sample, so the same recording is roughly two to three times larger. `--info` reports the long figure when `--layout long` is given, so the estimate describes the command you typed. `--gzip` recovers most of the difference, since compression handles a repeated channel name well.

In the long layout the `time_s` precision is shared across rates, at the finest any of them needs, because one column has one precision. A recording mixing 256 Hz and 1 Hz writes both at eight decimal places.

The precision follows the finest rate in the conversion, not in the file, so `--channels` can change the width of the column. Converting a mixed-rate recording with `--layout long` and then converting one of its channels again gives the same instants at the precision that channel alone needs: `0.3333` where the full table wrote `0.33333`. The values and their order are identical; only the rounding of the shared column changes. This cannot happen in the wide layout, where each rate has its own file and its own precision.

## --bom

Starts each CSV with a UTF-8 byte order mark, the three bytes `EF BB BF`. Off by default.

It exists for one reader. Excel on Windows opens a CSV with no mark in the system code page, not as UTF-8, so anything outside ASCII is displayed wrongly. `µV` is the common case: EDF headers are Latin-1 in practice and exporters write the micro sign as a single byte, which UTF-8 stores as two and Excel shows as `Âµ`. Annotation text in French, German or Japanese is affected the same way. The mark tells Excel the file is UTF-8, and the text comes through as written:

```bash
edf2csv recording.edf --out ./converted --bom
```

It applies to `signals.csv`, `channels.csv` and `annotations.csv`, and to their `.csv.gz` forms, where the mark goes inside the compressed stream so that decompressing gives a marked CSV. It applies to `--stdout` too, ahead of the header row, and inside the compression when `--gzip` is also given. `edf2csv rec.edf --stdout --bom > signals.csv` is one way of producing the file Excel opens, and the mark is the reason for asking. If the other end of the pipe is a script, what it receives begins with `EF BB BF`. `metadata.json` never gets a mark: `JSON.parse` rejects a leading U+FEFF, so a mark there would break every reader of the file to help a program that does not open it.

It is not the default because some readers keep the mark. pandas strips it on the way in, in all three of its engines. Python's own `csv` module over a plain `open()` does not, and neither does Node's `fs.readFileSync(path, 'utf8')`: the first column name comes back as `\ufefftime_s`, and a lookup of `time_s` misses. Readers that want it removed have to ask for that explicitly:

```python
import csv
with open('converted/signals.csv', newline='', encoding='utf-8-sig') as handle:
    header = next(csv.reader(handle))   # ['time_s', 'EEG Fpz-Cz', ...]
```

Use `--bom` if the destination is Excel, and leave it off if the destination is a script.

## --gzip

Compresses every CSV on the way out. Each one gains a `.gz` extension:

```
recording_csv/
  signals.csv.gz
  annotations.csv.gz
  channels.csv.gz
  metadata.json
```

CSV of sampled signal data compresses well, because it has long runs of similar values in a fixed-width decimal format. An hour of 100 Hz EEG that converts to 168 MB of CSV writes 26 MB with `--gzip`, about six times smaller, and the compression adds roughly a second per hundred megabytes.

`metadata.json` is left as plain text. It is small, and it is the file you read to find out what the directory contains, which would be awkward if it had to be decompressed first.

`--info` reports the uncompressed size when `--gzip` is given. How well a recording compresses depends on its samples, and the estimate is taken from the header without reading a data record. So the figure is the size the CSV would be, and the file on disk is several times smaller. Apply the ratio above by eye. For the same reason, the sweep that holds the estimate to within three times the truth measures the runs that write CSV.

The contents are byte-for-byte what an uncompressed run produces, so anything that reads gzip reads the output directly:

```bash
edf2csv recording.edf --out ./converted --gzip
gunzip -c ./converted/signals.csv.gz | head -5
```

pandas reads it with no separate decompression step, inferring the codec from the extension:

```python
import pandas as pd
signals = pd.read_csv('converted/signals.csv.gz')
```

R's `read.csv` and `readr::read_csv` read it too; both detect gzip from the file's first bytes, not its extension. DuckDB reads it with `read_csv('converted/signals.csv.gz')`.

`--gzip` combines with `--stdout` to compress the stream:

```bash
edf2csv recording.edf --stdout --gzip > signals.csv.gz
```

The redirect is required there. Without one, stdout is the terminal, which cannot display a
deflate stream: it is a few hundred bytes, a good fraction of them control codes, some of which
the terminal will act on. So that combination is refused when stdout is a terminal, and only
then. A pipe and a regular file are not terminals, so the command above and `| gunzip` are
unaffected.

```
error: --stdout --gzip would write compressed bytes straight to the terminal.
       Redirect it to a file or a pipe:
       edf2csv sleep-study.edf --stdout --gzip > signals.csv.gz
```

The last line names the recording from the refused command, quoted if the shell needs it, so it
can be pasted back. It used to read `<recording>`, which a shell treats as a redirect.

`--info` reports the estimate as the size before compression, since what compression achieves depends on the data:

```
Would write 10,000,000 rows, roughly 160.1 MB before compression.
```

## --checksum

Computes a SHA-256 of the input file and records it in `metadata.json` under `source.sha256`. Without the flag that field is `null`.

This costs one extra full read of the input. It's useful when the CSV outlives the source and you need to establish later which file it came from. The rest of `source` (resolved path, byte size, modification time) is recorded either way.

## --stdout

Writes the signal CSV to stdout and creates no directory, for feeding a conversion straight into
something else:

```bash
edf2csv recording.edf --stdout | duckdb -c "SELECT count(*) FROM read_csv('/dev/stdin')"
```

Only the samples are written. There is no `channels.csv`, `annotations.csv` or `metadata.json`,
since a stream holds one table. Warnings whose advice points to one of those files say that this
run does not write it. The empty-channel warning ends "`--stdout` writes no channels.csv to
describe it in", and the discontinuity hint sends you to a directory for the onsets. Since 0.8.80
so does the duplicate-label hint, whose advice is to look a renamed column up in `channels.csv` by
its `signal_index`; a `--stdout` run leaves the renamed column in the header row with nothing to
map it back. For the same reason `--stdout` needs the recording to produce exactly one table, and
it refuses a mixed-rate file instead of merging tables that have different row counts:

```
error: --stdout needs exactly one table, but this recording produces 3, one for each sampling rate its channels use (256 Hz, 128 Hz, 1 Hz).
       Narrow it to one rate with --channels, write --layout long to get them
       all in one table, or convert to a directory instead.
```

There are two ways round this, and which one fits depends on what you want from the stream.
`--channels` narrows the selection until one rate is left, and gives you the wide table for that
rate. [`--layout long`](#--layout) keeps every channel and puts them in one table by giving each
sample its own row, the only one-table arrangement of a mixed-rate recording that invents nothing:

```bash
edf2csv sleep-study.edf --stdout --layout long | head -20
```

The row count still goes to stderr either way, so stdout carries only CSV, and the progress meter
is never drawn in this mode.

`--stdout` and `--json` cannot be combined: both write to stdout, and together they would produce a
document that is neither valid CSV nor valid JSON. Passing both is a usage error (exit 2):

```
error: --stdout and --json both write to stdout, so they cannot be combined.
       Use --stdout for the CSV, or --json for the summary.
```

Every refusal has that shape, with `error:` on the first line and the advice indented under it, so
grepping stderr for `^error:` finds all of them. The two `--stdout` refusals printed flush left
with no prefix until 0.5.79.

With `--info` they combine. `--info` writes no CSV for the summary to collide with, and under `--json` the description is the JSON. So `edf2csv rec.edf --info --stdout --json` is how a script asks whether `--stdout` would work on a recording; the answer carries a `STDOUT_UNSUPPORTED` warning when it would not.

`--stdout --out`, `--stdout --checksum` (exit 2 since 0.5.5) and `--stdout --force` (since
0.5.100) are refused too. `--force` means "write into a directory that already exists", and there
is no directory. Before those releases, `--out` and `--checksum` were both accepted and silently
dropped. `--out` named a directory that was never created, so a run that wrote nowhere looked like
it had written somewhere. `--checksum` computed a SHA-256 of the input, a second full pass over
the file before the first record is read, and then discarded it, since the only file it is ever
written to is the `metadata.json` that `--stdout` does not write. `--jobs` is not refused: a job
count is a property of the run, not a request about this file's output, and `--stdout` converts
one recording whatever it is set to.

A folder is refused too, even one holding a single recording, because what a folder holds is not
known until it is walked. The message names the recording inside it so you can run that instead.

A run with no signal table at all, because the recording holds only EDF+ annotations or because a
`--channels` selection leaves nothing carrying samples, is refused instead of streaming an empty
result:

```
error: --stdout has no signal data to write: this recording has no signal channels, only EDF+ annotations.
       Convert to a directory to get its annotations.csv, or drop --stdout.
```

With `--gzip` the hint names `annotations.csv.gz`, which is what the conversion it describes
would write. Until 0.8.70 it named the uncompressed file whatever else was on the command line.

Up to 0.5.14 the wide layout answered that with "`--stdout` needs exactly one table, but this
recording produces 0, one for each sampling rate its channels use ()" and pointed at
`--layout long`, which wrote zero bytes, no header row, and exited 0.

### Redirecting to a file that will not fit

When stdout is redirected to a regular file, `edf2csv` checks at the end that the descriptor grew by as many bytes as it was handed, and fails if it did not:

```
error: Writing to stdout failed: 150,904 of 2,063,736 bytes did not reach the destination,
       which stopped accepting them part way through.
       What is there ends mid-row and should not be used. The destination is
       almost certainly out of space — a short write is how a filesystem reports
       filling up mid-write, and nothing after it raised an error because there
       was nothing after it.
```

A reader that stops reading early is a different case and gets a different line. `edf2csv recording.edf --stdout | head -1` is an ordinary command and not a failure, but the recording is not converted in full, so it does not get a conversion's summary:

```
Stopped: the reader closed the pipe after 52,507 of 102,400 rows had been written. The recording was not converted in full.
```

Up to 0.5.11 that read "Wrote 52,507 rows to stdout". That number was neither the recording's 102,400 nor the one row `head` took, but however many rows had been formatted before the closed pipe was noticed. edf2csv cannot know how many rows reached the reader, only that the reader stopped early.

The check exists because this is the only path with no second file written after the samples. When the filesystem fills partway through a single call, `write` returns a short count and not an error, and only the next write raises `ENOSPC`. `--out` always has a next write, since `channels.csv` and `metadata.json` come after the samples. Until 0.4.39 a `--stdout` conversion that lost its tail this way exited 0 and announced the full row count.

It applies to a regular file only. A pipe, a terminal or a socket has no size to compare, and cannot lose a write this way without reporting it. Appending with `>>` is fine: the starting size is taken before anything is written.

## -q, --quiet

Suppresses the closing summary and the progress meter. It doesn't suppress warnings or errors: a conversion that raises a warning about mixed sampling rates or a truncated file still says so on stderr under `--quiet`, because those describe your data, not the tool's own status. A clean conversion under `--quiet` prints nothing at all and exits 0.

In a batch it also suppresses the `[n/m] <path>` header, which is what pairs each warning with the recording that raised it, so under `--quiet` each warning carries the recording's name itself. Without `--quiet` they do not, because the header above them already gives it. This also holds under `--jobs`, where it is most needed: conversions finish in any order, so a warning's position does not say which recording raised it.

The progress meter is separate from the summary. It's drawn only when `--quiet` is off, `--json` is off, and stderr is a terminal. In a script, in a pipeline, or under `nohup`, it never appears, so log files don't fill with carriage returns. It updates at most ten times a second and erases itself when the conversion finishes.

## --json

Prints a summary object to stdout as JSON and suppresses the human-readable summary. Warnings that would otherwise go to stderr are carried inside the object instead, so with `--json` the whole result of a successful run is on stdout and stderr stays empty.

Naming one recording gives one indented document. Naming a folder, or several recordings, gives [JSON Lines](https://jsonlines.org) instead: one compact object per line, written as each recording finishes, so a batch of five hundred can be consumed while it is still running:

```bash
edf2csv ./study --out ./converted --json | jq -r 'select(.warnings != []) | .output_dir'
```

`jq` reads that stream a record at a time. `json.load` does not: use `json.loads` per line, or `pandas.read_json(path, lines=True)`. Which of the two shapes you get depends on what you named, not on what was found there, so a folder that gains a recording does not change the shape of the output.

A complete run over a three-second, three-channel recording with an annotation channel:

```bash
edf2csv recording.edf --out ./converted --json
```

```json
{
  "tool": { "name": "edf2csv", "version": "..." },
  "output_dir": "./converted",
  "files": [
    { "name": "signals_256hz.csv", "rows": 768 },
    { "name": "signals_128hz.csv", "rows": 384 },
    { "name": "signals_1hz.csv", "rows": 3 },
    { "name": "annotations.csv", "rows": 12 },
    { "name": "channels.csv", "rows": 3 }
  ],
  "annotations": 12,
  "duration_seconds": 3,
  "records": 3,
  "elapsed_ms": 38,
  "warnings": [
    {
      "code": "MIXED_SAMPLING_RATES",
      "severity": "warning",
      "message": "Channels use 3 different sampling rates (256 Hz, 128 Hz, 1 Hz)."
    }
  ]
}
```

Field by field:

| Field | Meaning |
| --- | --- |
| `tool` | The name and version that produced this record. The same object `metadata.json` carries, so a piped or logged result says which release wrote it |
| `output_dir` | The directory that was written, exactly as it will be found on disk |
| `files` | Every CSV written, in the order it was produced, with its data-row count excluding the header line. `metadata.json` isn't listed |
| `annotations` | Number of events written to `annotations.csv`, after time-window filtering. `0` when the recording has no annotation channel |
| `duration_seconds` | Duration of the whole recording, not of the converted window. `null` when it is not a number JSON can hold: `data_records * record_duration_seconds` overflows a double on a header stating both at their extremes, and the text form prints `Duration unknown` for the same reason |
| `records` | Number of data records the file contains, which can differ from the count its header declares |
| `elapsed_ms` | Wall-clock time for the conversion |
| `warnings` | One entry per diagnostic, each with a stable `code`, a `severity` (always `"warning"`, the only severity raised) and a human-readable `message`. Empty array when there's nothing to report |

A warning in the JSON has only those three fields. The hint, which is the indented second line under each warning on the terminal and says what to do about it, is not carried in the JSON, and it is not in `metadata.json`'s `notes` either. It is advice, and it varies with the run: the same code prints a different hint depending on whether `--checksum` was given, whether the layout is `long`, or which of two causes raised it. Match on `code` and look the remedy up in [warnings and errors](/docs/warnings-and-errors), where every code has its own section.

The `code` values are stable identifiers meant for programmatic checks: `MIXED_SAMPLING_RATES`, `DISCONTINUOUS`, `RECORD_COUNT_MISMATCH`, `RECORD_COUNT_UNKNOWN`, `TRAILING_BYTES`, `DUPLICATE_LABEL`, `EMPTY_LABEL`, `LARGE_OUTPUT`, `STALE_OUTPUT`, `ANNOTATION_DECODE_FAILED`, `DEGENERATE_DIGITAL_RANGE`, `DEGENERATE_PHYSICAL_RANGE`, `UNUSABLE_PHYSICAL_RANGE`, `INVERTED_PHYSICAL_RANGE`, `COMMA_DECIMAL`, `NO_ANNOTATIONS`, `NO_SIGNAL_CHANNELS`, `NO_SAMPLES`, `INPUT_CHANGED`, `EMPTY_WINDOW`, `NONPRINTABLE_LABEL`, `FORMULA_LABEL`, `TIME_RESOLUTION`, `VALUE_RESOLUTION`, `EMPTY_RATE_WINDOW`, `STDOUT_UNSUPPORTED`, `START_TIME_UNREADABLE`, `LEAP_SECOND_START`, `START_DATE_MISMATCH`, `MISSING_EDF_PLUS_MARKER` and `HEADER_BYTES_MISMATCH`. Match on `code`, not on `message`.

`--json` works for a conversion and for `--info`. On a conversion it prints the summary object above; with `--info` it prints the recording's description as JSON instead of the table. That is a different document with different fields, since it describes a recording and not a run:

| Field | Meaning |
| --- | --- |
| `tool` | The name and version that produced this record, as in the summary above and in `metadata.json` |
| `path`, `bytes` | The recording as given, and its size on disk |
| `format` | `EDF`, `EDF+ (continuous)`, `BDF+ (discontinuous)` and so on |
| `start_datetime_local` | Zone-less `YYYY-MM-DDTHH:MM:SS`, or `null` when the header's date and time cannot be read |
| `start_date_raw`, `start_time_raw` | Those two header fields exactly as written, readable or not |
| `patient_id`, `recording_id` | The two identification fields. They often carry patient identifiers; treat them as sensitive |
| `data_records` | Records the file holds |
| `data_records_declared` | What the header claims, which can differ; `-1` means the writer didn't know |
| `record_duration_seconds` | Seconds per data record, possibly fractional |
| `duration_seconds` | `data_records * record_duration_seconds`, which is how much signal exists. `null` when that product overflows a double, which JSON has no value for; the text form prints `Duration unknown` |
| `time_span_seconds` | How long the recording covers, which exceeds the above by the length of any gaps. `null` on the same overflow, and for the same reason |
| `first_sample_seconds` | Where `time_s` begins, and the clock `--start` and `--end` are read against. Usually 0 |
| `start_seconds`, `end_seconds` | The window this run would convert, on that same clock. The whole recording when neither `--start` nor `--end` nor `--duration` was given. `end_seconds` is `null` on a recording whose end overflows a double (a header may state a record duration of `1e308` in five characters), for the same reason `duration_seconds` and `time_span_seconds` are, and the text report writes `to the end` there |
| `whole_recording` | `false` when a window was asked for. The same three fields `metadata.json` records under `conversion`, so a survey and an archived conversion read the same way |
| `annotation_channels` | How many `EDF Annotations` channels the file declares |
| `annotations` | How many events a conversion would write, under whatever `--start`, `--end` or `--duration` was given. `0` when the recording has no annotation channel, which the header settles without reading anything; plain EDF and plain BDF always fall in this case. `null` when `--info` has not counted them: a discontinuous file has its whole annotation channel read, because that is where its record times are, and a continuous one is read only as far as its origin. The text form says the same two things in words |
| `channels` | One object per signal channel, with `signal_index`, `column`, `label`, `unit`, the rates and bounds, and `output_file` (`null` when it wouldn't be converted, and `-` under `--stdout`, where it would be converted to a stream and no file is written). `sampling_rate_hz` is `samples_per_record / record_duration_seconds`, and is `null` when that is not a number JSON can hold. A record duration too small to divide into makes it infinite, the same overflow the time fields above take. The text table prints `Infinity Hz` there and `channels.csv` writes `Infinity`; this is the only one of the three documents that cannot represent it |
| `estimate` | `rows`, `bytes` and `exceeds_spreadsheet_limit`, as above. `rows` and `bytes` are `null` when no signal table would be written (under `--annotations-only`, or on a recording that has no signal channels), since there is nothing to count. The text output says the same thing in words on that line. `exceeds_spreadsheet_limit` is then `false`, since there is no file to exceed it. One case reports numbers for a run that writes nothing: a `--stdout` run this recording refuses. The figures are what converting into a directory would write, which the text form has said in words since 0.9.34: "That conversion would write 1,155 rows, roughly 22.2 KB; `--stdout` writes none of them". `STDOUT_UNSUPPORTED` in `warnings` is how a script reading this document knows the stream will not happen. `null` would discard the figures, where the warning qualifies them |
| `warnings` | Same shape as the conversion summary's |

Field names match `metadata.json` for everything describing the recording (`data_records`, `record_duration_seconds`, `patient_id`, `start_datetime_local` and the rest), so a survey and an archived conversion can be read by the same code, and the channel objects use the column names of `channels.csv`. Three fields carry the same value under a different name, and all three are about the run, not the recording: the summary's `records` is `metadata.json`'s `recording.data_records`, its `annotations` is `conversion.annotations_written`, and the `warnings` both documents here carry is `notes` there. The first two are equal. `notes` is the same list [minus `STALE_OUTPUT`](/docs/warnings-and-errors#stale_output), which describes the destination at the moment of the run and not the conversion, so an archived conversion should not keep asserting it. A script reading `metadata.json` never sees that warning, and `--json` reports it. Text that came out of the filesystem or the header is escaped as `\uXXXX` where it would drive or reorder a terminal (the control bytes JSON requires escaping, and the bidirectional overrides it does not), so piping a document into `jq`, or running `cat` over a `metadata.json`, cannot repaint the screen. `JSON.parse` gives back the identical string either way, so no consumer sees a different value. In both cases warnings travel inside the document and stderr stays empty, with one exception: `--strict` announces its verdict there, since the document does not say on its own why a run that wrote every file it meant to exits 1. Nothing else reaches stderr in this mode, and `--quiet` does not change that. A script that needs stderr empty can drop `--strict` and branch on `warnings` instead, which is also how to tell the two kinds of exit 1 apart. On failure, nothing is printed to stdout for that recording, so a parse failure and a non-zero exit code always coincide. Over a folder, both are JSON Lines: one object per recording, and a recording that failed contributes no line.

To fail a batch job on any warning, use `--strict`:

```bash
edf2csv recording.edf --out ./converted --strict
```

To react to one particular warning, use `--json`:

```bash
edf2csv recording.edf --out ./converted --json > result.json || exit 1
if jq -e '[.warnings[].code] | index("RECORD_COUNT_MISMATCH")' result.json >/dev/null; then
  echo "recording is incomplete" >&2
  exit 1
fi
```

## -h, --help and -V, --version

`-h, --help` prints the usage text to stdout and exits 0. `-V, --version` prints the version on its own line and exits 0. Both are handled before the inputs are looked at, so `edf2csv --help` works with no input file and `edf2csv --version` works alongside an invalid one. They are handled after the flags are parsed, though, so `edf2csv --help --bogus` is still exit 2 for the unknown flag.

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Success. The requested output was written, or `--info` or `--help` or `--version` printed |
| `1` | The file or the destination is the problem. Also used when `--strict` was given and the recording raised a warning, though neither is at fault |
| `2` | The command line is the problem |
| `130` / `143` | Interrupted by SIGINT or SIGTERM part way through |

**Exit 2** covers anything decided before touching data:

- An unrecognised flag, a flag missing its argument, or a value where none is expected. The message is followed by `Run edf2csv --help to see the options.`
- No input file at all. (Several are fine: that is a batch.)
- An unparseable `--start`, `--duration` or `--end`, and passing `--duration` together with `--end`.
- A time window that can't apply: a start at or past the end of the recording, or an end at or before the start.
- A `--channels` term that matches no channel, a `#N` position that doesn't exist, `--channels` given with an empty list, or a term naming the annotation channel, which holds text, not samples.
- A value the flag cannot act on: a `--decimals` that's empty, not an integer, or outside 0 to 20; a `--jobs` that is not a plain decimal integer of 1 or more nor `auto`; a `--layout` that is not `wide` or `long`; an `--out` that is empty.
- Two recordings in a batch whose output would land in one place: the same directory, because their names collide once the folder structure is dropped, or one directory sitting inside another. Both are refused before anything is written, since converting them in turn would leave one recording's data under the other's name.
- A folder holding no recordings. A folder the run could not open is exit 1 instead, because the run cannot say what it holds.
- `--stdout` with nothing to write to it: given together with `--annotations-only`, or on a recording whose channels use more than one sampling rate in the default wide layout, which would produce more than one table. `--layout long` produces one table whatever the rates are, so it is accepted.
- `--stdout` combined with something it contradicts: `--json`, which writes to stdout too; `--out`, `--checksum` or `--force`, which act on files it does not write; a folder, or more than one recording, since a stream is one table out of one file. `--jobs` is not refused, since a job count is a property of the run and not a request about this file's output.
- `--stdout --gzip` with no redirect, which would put a deflate stream on the terminal. Refused only when stdout is a terminal; into a file or a pipe it is the documented way to compress the stream.

The last three categories require reading the file's header first, so exit 2 doesn't mean the file was never opened. It means the command as written can't be carried out.

**Exit 1** covers everything else that stops the run:

- The input can't be read: it doesn't exist, permission is denied, or it isn't a regular file. (A directory is not in this list: a directory is expanded to the recordings inside it. A folder holding none is exit 2.)
- The file isn't usable as EDF: smaller than a 256-byte header, a header field that isn't a number, zero or negative signal count, a non-positive record duration, no complete data record, or no channel carrying any samples.
- The file changes size mid-read, which happens when a recording is still being written.
- The output directory already exists and `--force` wasn't given, or the destination path is a regular file, or it can't be created.
- A write fails partway through, for example because the disk fills. The message says explicitly that the files written so far are incomplete and must not be used.

Warnings never change the exit code by default. A conversion that reports a truncated recording, mixed sampling rates or a discontinuous file still exits 0, because the output it produced is correct and complete for the data that was there.

Pass `--strict` to turn any warning into exit 1:

```bash
edf2csv recording.edf --strict || echo "check the warnings before using this"
```

The output is still written. A warning describes the recording, not a failure to convert it, so the work is kept: the exit code is the signal, and the files are there to inspect. The verdict is also printed, so it does not rest on the exit code alone: `--strict: 1 warning raised, so this run is reported as a failure.` `--strict` works with `--info` too, which makes it a cheap way to screen a directory for recordings that need a closer look before anyone converts them. It prints the same line there, since exit 1 from `--info` otherwise means the recording could not be read, and a screening script has to be able to tell the two apart.

Errors are printed as a single `error:` line plus an indented hint saying what to do about it. Every error carries a hint, and a test enforces it. The hint was optional until 0.7.260, and six common errors had none. Node stack traces are never printed for any of the conditions above.

## stdout and stderr

stdout carries the result you asked for; stderr carries everything else.

| Stream | Contents |
| --- | --- |
| stdout | The `--info` table, the `--json` summary, the `--help` usage text, the `--version` string |
| stderr | Warnings, the progress meter, the closing "Wrote ..." summary, all error messages |

So a normal conversion prints nothing to stdout. Its result is a directory of files, so there is nothing to put there. The summary goes to stderr:

```
Wrote /data/csv/sleep-study
  signals_256hz.csv  7,564,800  rows
  signals_128hz.csv  3,782,400  rows
  signals_1hz.csv       29,550  rows
  annotations.csv           12  rows
  channels.csv               3  rows
Done in 2.3s.
```

The split keeps stdout parseable. You can pipe `--info` or `--json` straight into another program without warnings landing in the middle of it, and still see the warnings on your terminal:

```bash
# The channel table goes into the file; the mixed-rate warning still reaches the terminal.
edf2csv sleep-study.edf --info > channels.txt

# Feed the summary to jq while warnings stay visible.
edf2csv sleep-study.edf --json | jq -r '.files[] | "\(.name)\t\(.rows)"'
```

Output is plain text with no colour codes and no terminal escapes, in both streams, so redirecting to a file or a log gives what appeared on screen. The only exception is the progress meter, which uses carriage returns and only draws when stderr is an interactive terminal.

Closing stdout early isn't treated as a failure. `edf2csv recording.edf --info | head -5` exits 0 and does not report a broken pipe, which is what a shell pipeline expects.
