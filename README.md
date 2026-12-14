# edf2csv

[![downloads](https://img.shields.io/npm/dt/edf2csv?label=downloads)](https://www.npmjs.com/package/edf2csv)

Convert an EDF, EDF+ or BDF recording to CSV with one command.

```bash
npx edf2csv recording.edf
```

You get a `recording_csv/` folder you can open in pandas, R, MATLAB or Excel. The
file never leaves your machine and nothing is installed globally. The values are not
resampled or filtered.

Full documentation: **[edf2csv.vercel.app](https://edf2csv.vercel.app)**

## What you get

```text
recording_csv/
├── signals.csv       the data, one row per time point
├── channels.csv      each channel's unit, sampling rate and range
├── annotations.csv   EDF+ events (when the file has an annotation channel)
└── metadata.json     recording details
```

```csv
time_s,FP1-F7,F7-T7,T7-P7
0.00000000,0.061,113.126,99.939
0.00390625,37.546,123.871,84.188
```

`time_s` is seconds from the start of the recording. The other columns are the
channel names as the file stores them.

## Check before you convert

An hour of 23-channel EEG produces a 159 MB CSV with 921,600 rows, which just fits
inside Excel's 1,048,576-row limit. Two hours doesn't. `--info` shows you what you'd
get without writing anything:

```bash
npx edf2csv recording.edf --info
```

To convert part of a recording instead of all of it:

```bash
npx edf2csv recording.edf --start 30m --duration 5m
```

## Options

```text
  -i, --info             Show what's in the file, convert nothing
  -o, --out <dir>        Where to write it
  -c, --channels <list>  Only these channels, e.g. "EEG Fpz-Cz,ECG"
      --start <time>     Start here (30s, 5m, 1h30m, 00:30:00)
      --duration <time>  How much to convert
      --end <time>       Or stop here instead
      --annotations-only Just the EDF+ events
      --decimals <n>     Force a number of decimal places
      --checksum         Put a SHA-256 of the input in metadata.json
      --layout <kind>    wide (default): one column per channel, one file per
                         sampling rate. long: one file of time_s,channel,value,
                         every rate together, one row per sample
      --gzip             Compress every CSV, writing .csv.gz files
      --bom              Start each CSV with a UTF-8 byte order mark, so Excel
                         reads accented text and units like µV correctly
  -j, --jobs <n>         Convert this many recordings at once, or "auto"
  -f, --force            Write into the output folder if it already exists
  -q, --quiet            Less output
      --json             Machine-readable JSON on stdout (works with --info too)
      --strict           Exit 1 if the recording raised any warning
      --stdout           Write the CSV to stdout (one table only: one sampling
                         rate, or --layout long)
  -h, --help             Help
  -V, --version          Version
```

Exit codes: `0` success; `1` the file couldn't be read or written, or `--strict` was given and
the recording raised a warning (the output is still written in that case); `2` the command
was wrong. An interrupted run exits 130 for Ctrl-C and 143 for SIGTERM, the codes a shell
reports for those signals.

## What it doesn't change

**Sampling rates.** Some EDF files mix them: EEG at 256 Hz, temperature at 1 Hz. A
single table can't hold both rates without inventing samples, so each rate gets its
own file (`signals_256hz.csv`, `signals_1hz.csv`). A 1 Hz channel recorded for three
seconds gives you three rows.

For comparison, `mne.io.read_raw_edf` expands those same three readings into 768
interpolated values without a warning. MNE needs one uniform array for its analysis
routines, so that is reasonable there. A converter should keep what was recorded.

**Units.** Microvolts stay microvolts.

**Gaps.** EDF+D recordings can contain breaks in time. Each one shows as a jump in
`time_s`.

**Problems.** Truncated files, headers that contradict the data, duplicate channel
names and calibration that can't be applied are all reported in plain language
before you rely on the output.

## Accuracy

Values are checked against [pyEDFlib](https://github.com/holgern/pyedflib), the Python
binding around EDFlib, the C library behind EDFbrowser. Across the 75
generated recordings, all 16,943 sample values had the same 64 bits as pyEDFlib's.

That check needs Python, so it is a separate command from the test suite. Most systems'
own Python refuses a package installed into it (PEP 668), so the first line makes a private
one:

```bash
python3 -m venv .venv && . .venv/bin/activate
pip install pyedflib
npm run crossvalidate
```

## When to use something else

edf2csv converts. For neighbouring jobs, these tools are a better fit:

- To analyse the signal (filtering, epoching, re-referencing, ICA, spectral work),
  use [MNE-Python](https://mne.tools).
- To read EDF inside Python, [pyEDFlib](https://github.com/holgern/pyedflib) gives
  you arrays directly, with no CSV in between. edf2csv is checked against it.
- To write EDF files, use another tool. edf2csv only reads them.
- To view a recording, use [EDFbrowser](https://www.teuniz.net/edfbrowser/).
- For long recordings you will analyse repeatedly, read the EDF directly or convert
  only a window. CSV is roughly four times the size of the EDF and a poor archival
  format.

edf2csv is for getting a recording into a spreadsheet, to a colleague who doesn't use
Python, or into a pipeline that reads CSV, and for a quick look at part of a recording.

## Reporting a vulnerability

Privately, through GitHub's [security advisory
form](https://github.com/tayal-sarthak/edf2csv/security/advisories/new). What is in scope, what
isn't, and what to include are in
[SECURITY.md](https://github.com/tayal-sarthak/edf2csv/blob/main/SECURITY.md). The attack
surface is the parser and the files around it, since the tool makes no network calls and
runs nothing out of the recordings it reads.

## Notes

Requires Node 20 or newer. No runtime dependencies, and none installed when you install it. MIT licensed.

Every release is described in the [changelog](https://github.com/tayal-sarthak/edf2csv/blob/main/docs/CHANGELOG.md).

Reads EDF, EDF+ and BDF/BDF+ (BioSemi 24-bit). It does not filter the signal, remove
artifacts, use AI models or make network calls.
