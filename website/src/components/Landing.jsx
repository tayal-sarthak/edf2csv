import { useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { useReducedMotion } from '../lib/reduced-motion.js';
import Waveform from './Waveform.jsx';
import RateComparison from './RateComparison.jsx';
import PhosphorScope from './PhosphorScope.jsx';
import Optional from './Optional.jsx';
import { pages } from '../lib/content.js';
import { highlight } from '../lib/highlight.js';

/*
  Every terminal block and CSV sample on this page is real output, captured from the
  tool running against a synthetic eight hour sleep recording. Nothing here is a
  mock-up of a product that does not exist yet.

  The recording is 28,800 records of 1s: EEG Fpz-Cz, EEG Pz-Oz and EOG horizontal at
  100 Hz over -250..250 uV, Resp oro-nasal at 10 Hz over -1..1 V, Temp rectal at 1 Hz
  over 34..40 degC, plus an EDF Annotations channel, started 02.03.02 at 23.10.00.
  test/fixtures/sleep-study.mjs builds it; run `--info` on the result to regenerate the
  block below.

  It said `Recorded 2002-03-02 23:10:00 UTC` until 0.4.68. The tool prints no timezone,
  deliberately: EDF stores local wall-clock digits and no zone at all, which is why the
  metadata key is `start_datetime_local`. A suffix the format cannot support, on the page
  arguing the tool is careful about exactly that, was the worst place for it.
*/

const INFO_OUTPUT = `$ edf2csv sleep-study.edf --info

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

warning: Channels use 3 different sampling rates (100 Hz, 10 Hz, 1 Hz).
         They are written to one file per rate so no channel is resampled.
warning: At least one output file will have more than 1,048,576 rows, which is more than Excel can open.
         Use --start and --duration to convert a section, or read the file with
         pandas or R.`;

/*
  The command is shell and what it prints is not. Coloured as shell, the channel table's header
  row came out as a comment and each negative bound's minus stayed outside its number, `-250`
  showing its digits in the accent and its sign in the body colour. Every docs page shows this
  output as plain text, which is how it is shown here too.
*/
const INFO_HTML =
  highlight(INFO_OUTPUT.slice(0, INFO_OUTPUT.indexOf('\n')), 'bash') +
  highlight(INFO_OUTPUT.slice(INFO_OUTPUT.indexOf('\n')), 'text');

const FILES = [
  {
    name: 'signals_100hz.csv',
    title: 'The 100 Hz channels',
    body: 'The three 100 Hz channels share a time column, so they share a file. Each column is named with the label stored in the recording, spaces included.',
    sample: `time_s,EEG Fpz-Cz,EEG Pz-Oz,EOG horizontal
0.000,0.061,0.061,0.061
0.010,1.648,1.404,0.916`,
    lang: 'text',
  },
  {
    name: 'signals_10hz.csv',
    title: 'The 10 Hz respiration channel',
    body: 'Ten rows per second, one for each recorded sample. The number of decimal places comes from this channel\'s own calibration.',
    sample: `time_s,Resp oro-nasal
0.000,0.000244
0.100,0.000733`,
    lang: 'text',
  },
  {
    name: 'signals_1hz.csv',
    title: 'The 1 Hz temperature channel',
    body: 'Eight hours of recording gives 28,800 rows here and 2,880,000 in the 100 Hz file. Putting this channel in the 100 Hz table would fill 99 percent of its cells with values that were never recorded.',
    sample: `time_s,Temp rectal
0.000,37.00073
1.000,37.00220`,
    lang: 'text',
  },
  {
    name: 'channels.csv',
    title: 'One row per channel',
    body: 'Unit, sampling rate, calibration range, transducer, prefiltering and the output file each channel was written to. Channels you did not select are listed and marked as not converted.',
    sample: `column,signal_index,label,unit,sampling_rate_hz,...
EEG Fpz-Cz,0,EEG Fpz-Cz,uV,100,100,-250,250,...
Resp oro-nasal,3,Resp oro-nasal,V,10,10,-1,1,...`,
    lang: 'text',
  },
  {
    name: 'annotations.csv',
    title: 'EDF+ events',
    body: 'Onset, duration and description for each event. An event recorded without a duration gets an empty cell, not a zero.',
    sample: `onset_s,duration_s,description,record_index
0,1800,Sleep stage W,0`,
    lang: 'text',
  },
  {
    name: 'metadata.json',
    title: 'A record of the conversion',
    body: 'The tool version, the source file and its size, the recording header, the time window converted, and the warnings raised, except the one about files left over from an earlier run. You can reproduce the conversion from it later.',
    sample: `{
  "tool": { "name": "edf2csv", "version": "..." },
  "source": { "path": "...", "bytes": 19643392, "sha256": null },
  "recording": {
    "format": "EDF+ (continuous)",
    "start_datetime_local": "2002-03-02T23:10:00",
    "data_records": 28800,
    ...
  },
  "conversion": { "whole_recording": true, ... }
}`,
    lang: 'json',
  },
];

const FACTS = [
  { value: '16,943', label: 'sample values checked against pyEDFlib and identical bit for bit' },
  { value: '1.4s', label: 'to turn a 40 MB recording into a 159 MB CSV' },
  { value: '48 MB', label: 'heap limit a conversion completes under' },
  { value: '0', label: 'runtime dependencies or network calls' },
];

/*
  A box that scrolls sideways takes focus while it overflows, so the keyboard can scroll it as
  on the docs pages: Chrome does that for itself and Safari does not. Watched for size, since a
  narrower window is what makes a panel overflow, and a new sample is a new panel.
*/
function useFocusWhileOverflowing(ref) {
  useEffect(() => {
    const box = ref.current;
    if (!box || typeof ResizeObserver === 'undefined') return undefined;
    const mark = () => {
      if (box.scrollWidth > box.clientWidth) box.setAttribute('tabindex', '0');
      else box.removeAttribute('tabindex');
    };
    const observer = new ResizeObserver(mark);
    observer.observe(box);
    return () => observer.disconnect();
  }, [ref]);
}

function Code({ html }) {
  const ref = useRef(null);
  useFocusWhileOverflowing(ref);
  return <pre ref={ref} className="code" translate="no" dangerouslySetInnerHTML={{ __html: html }} />;
}

function CommandBar({ command }) {
  const [status, setStatus] = useState('idle');
  const reduced = useReducedMotion();
  const textRef = useRef(null);
  useFocusWhileOverflowing(textRef);

  /*
    A browser is allowed to refuse the clipboard, and two of them do: an insecure origin
    has no `navigator.clipboard` at all, so the call throws before it starts, and Firefox
    can decline the write outright. Both landed in a catch that set the button back to the
    state it was already in — the reader pressed Copy and absolutely nothing happened, on
    the one control the page asks them to use.

    Selecting the command is what the button was for. The reader's own copy shortcut
    finishes the job, and the label says so rather than leaving them to guess why the
    check mark never came.
  */
  // One timer, restarted on every press: a second press within the first's 1.6s had its check
  // mark taken away by that first timer 200ms later.
  const reset = useRef(0);
  const copy = async () => {
    clearTimeout(reset.current);
    try {
      await navigator.clipboard.writeText(command);
      setStatus('copied');
      reset.current = setTimeout(() => setStatus('idle'), 1600);
    } catch {
      if (textRef.current) getSelection()?.selectAllChildren(textRef.current);
      setStatus('selected');
      reset.current = setTimeout(() => setStatus('idle'), 4000);
    }
  };

  const copied = status === 'copied';
  const label =
    status === 'copied'
      ? 'Copied'
      : status === 'selected'
        ? 'This browser refused the clipboard. The command is selected; press your copy shortcut'
        : 'Copy command';

  return (
    <div className="command">
      <span className="command__prompt" aria-hidden="true">
        $
      </span>
      <span className="command__text" ref={textRef} translate="no">
        {command}
      </span>
      {/* Said aloud: a focused button's changing label is not reliably announced, and the
          refusal carries the one instruction the reader needs. */}
      <span className="command__status" role="status">
        {status === 'idle' ? '' : label}
      </span>
      <motion.button
        type="button"
        className="command__copy"
        onClick={copy}
        whileTap={reduced ? undefined : { scale: 0.9 }}
        title={label}
        aria-label={label}
      >
        <AnimatePresence mode="wait" initial={false}>
          {copied ? (
            <motion.svg
              key="done"
              width="14" height="14" viewBox="0 0 24 24" fill="none"
              stroke="var(--accent)" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round"
              initial={{ scale: 0.6, opacity: 0 }}
              animate={{ scale: 1, opacity: 1 }}
              exit={{ scale: 0.6, opacity: 0 }}
              transition={{ duration: 0.15 }}
            >
              <path d="M20 6 9 17l-5-5" />
            </motion.svg>
          ) : (
            <motion.svg
              key="copy"
              width="14" height="14" viewBox="0 0 24 24" fill="none"
              stroke="currentColor" strokeWidth="1.8"
              initial={{ scale: 0.6, opacity: 0 }}
              animate={{ scale: 1, opacity: 1 }}
              exit={{ scale: 0.6, opacity: 0 }}
              transition={{ duration: 0.15 }}
            >
              <rect x="9" y="9" width="11" height="11" rx="2.5" />
              <path d="M5 15V6a2.5 2.5 0 0 1 2.5-2.5H15" strokeLinecap="round" />
            </motion.svg>
          )}
        </AnimatePresence>
      </motion.button>
    </div>
  );
}

export default function Landing() {
  const [selected, setSelected] = useState(FILES[0].name);
  const active = FILES.find((file) => file.name === selected) ?? FILES[0];
  // One pause for the hero's moving pieces, the waveform and the beam behind the headline.
  const [paused, setPaused] = useState(false);

  return (
    <main id="main">
      {/*
        The hero entrance is CSS (`.rise`), not a JavaScript animation. The page is
        prerendered, so the title has to be visible the moment the HTML paints — an
        inline opacity-0 waiting for hydration would blank the largest text on the
        page for exactly as long as the bundle takes.
      */}
      <section className="hero">
        <Optional><PhosphorScope paused={paused} /></Optional>
        <div className="shell hero__grid">
          <div>
            <h1 className="hero__title rise">
              Your recording, <em>as numbers</em>.
            </h1>

            {/*
              One sentence, the same one the repository's About field leads with. The
              lede used to run two: what it converts, then three claims about how. A
              reader who has just landed wants the first of those, and the rest of the
              page is the rest of it.
            */}
            <p className="hero__lede rise rise--2">
              Convert EEG and biosignal files to CSV in one command.
            </p>

            <div className="rise rise--3">
              <CommandBar command="npx edf2csv recording.edf" />

              <div className="hero__actions">
                <motion.a
                  className="btn btn--primary"
                  href="/docs/getting-started"
                  whileHover={{ y: -1 }}
                  whileTap={{ y: 0, scale: 0.985 }}
                  transition={{ type: 'spring', stiffness: 400, damping: 26 }}
                >
                  Read the docs
                </motion.a>
                <motion.a
                  className="btn btn--ghost"
                  href="https://github.com/tayal-sarthak/edf2csv"
                  target="_blank"
                  rel="noreferrer"
                  whileHover={{ y: -1 }}
                  whileTap={{ y: 0, scale: 0.985 }}
                  transition={{ type: 'spring', stiffness: 400, damping: 26 }}
                >
                  View source
                </motion.a>
              </div>
            </div>
          </div>

          <div className="rise rise--2">
            <Optional><Waveform paused={paused} onPause={() => setPaused((was) => !was)} /></Optional>
          </div>
        </div>
      </section>

      <section className="section" id="inspect" aria-labelledby="inspect-title">
        <div className="shell">
          <h2 className="section__title" id="inspect-title">
            See what is in the file before writing 108 MB of it
          </h2>
          <p className="section__lede">
            An eight hour sleep study at 100 Hz becomes three million rows. With{' '}
            <code translate="no" className="flag">--info</code>, edf2csv reads the header and part of the
            annotation channel, prints the channel table and an estimate of the output, and writes no files.
          </p>
          <Code html={INFO_HTML} />
        </div>
      </section>

      <section className="section" id="rates" aria-labelledby="rates-title">
        <div className="shell">
          <h2 className="section__title" id="rates-title">
            Each sampling rate gets its own file
          </h2>
          <p className="section__lede">
            EDF files often mix rates, such as EEG at 100 Hz next to a thermistor at 1 Hz. A
            single table would need values for the slow channel at every 100 Hz timestamp, and
            those values were never recorded. edf2csv writes one file per rate instead.
          </p>
          <Optional><RateComparison /></Optional>
        </div>
      </section>

      <section className="section" id="output" aria-labelledby="output-title">
        <div className="shell">
          <h2 className="section__title" id="output-title">What it writes</h2>
          <p className="section__lede">
            One directory, named after the recording. Select a file to see a sample of it.
          </p>

          <div className="panels">
            <div className="tree" translate="no">
              <div className="tree__root">sleep-study_csv/</div>
              {/*
                `aria-current`, not `aria-selected`.

                `aria-selected` is only defined on a handful of roles — option, tab,
                treeitem, row and the two header cells — and a plain button is none of
                them, so the attribute was ignored outright. The highlight said which
                file was showing to anyone who could see it and to nobody else: a screen
                reader read six identical "button" entries, and the panel beside them
                changed with nothing to say it had. `aria-current` is allowed on any
                element and is what the documentation sidebar already uses for the same
                job, so the two lists now answer the same question the same way.
              */}
              {FILES.map((file) => (
                <button
                  key={file.name}
                  type="button"
                  className="tree__item"
                  aria-current={file.name === selected ? 'true' : undefined}
                  onClick={() => setSelected(file.name)}
                >
                  {file.name}
                </button>
              ))}
            </div>

            <div className="panel-detail">
              {/* `initial={false}`: the first panel is in the server's HTML, which wrote it at the
                  entrance's hidden start, and with scripting off nothing brought it in. */}
              <AnimatePresence mode="wait" initial={false}>
                <motion.div
                  key={active.name}
                  initial={{ opacity: 0, y: 8 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: -6 }}
                  transition={{ duration: 0.22, ease: [0.16, 1, 0.3, 1] }}
                >
                  <h3>{active.title}</h3>
                  <p>{active.body}</p>
                  <Code html={highlight(active.sample, active.lang)} />
                </motion.div>
              </AnimatePresence>
            </div>
          </div>
        </div>
      </section>

      <section className="section" id="correctness" aria-labelledby="correctness-title">
        <div className="shell">
          <h2 className="section__title" id="correctness-title">Checked against the reference reader</h2>
          <p className="section__lede">
            On the test recordings, every value edf2csv computes is compared with what
            pyEDFlib, a widely used Python reader for EDF, reads from the same file. They
            match to the last bit of each 64-bit double.
          </p>
          <div className="facts">
            {FACTS.map((fact) => (
              <div className="fact" key={fact.value}>
                <div className="fact__value">{fact.value}</div>
                <div className="fact__label">{fact.label}</div>
              </div>
            ))}
          </div>
        </div>
      </section>

      <section className="section" id="docs" aria-labelledby="docs-title">
        <div className="shell">
          <h2 className="section__title" id="docs-title">Documentation</h2>
          <div className="doc-cards">
            {pages.map((page) => (
              <a
                key={page.slug}
                className="doc-card"
                href={`/docs/${page.slug}`}
              >
                <div className="doc-card__title">
                  {page.title}
                  <span className="doc-card__arrow" aria-hidden="true">
                    &rarr;
                  </span>
                </div>
                <div className="doc-card__desc">{page.description}</div>
              </a>
            ))}
            {/* Twelfth card, and a real destination: the docs as one plain-text file. */}
            <a className="doc-card" href="/llms-full.txt">
              <div className="doc-card__title">
                For AI assistants
                <span className="doc-card__arrow" aria-hidden="true">
                  &rarr;
                </span>
              </div>
              <div className="doc-card__desc">
                All of the documentation in one plain-text file, llms-full.txt, for pasting
                into a coding agent.
              </div>
            </a>
          </div>
        </div>
      </section>
    </main>
  );
}
