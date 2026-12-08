/** End-to-end tests of the executable: exit codes, stream discipline, and messages. */

import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { gunzipSync } from 'node:zlib';
import { fileURLToPath, pathToFileURL } from 'node:url';

const run = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'dist', 'cli.js');
const fixture = (name) => path.join(ROOT, 'test', 'fixtures', 'generated', name);

const exists = async (p) => stat(p).then(() => true, () => false);

const temporaries = [];
async function outDir() {
  const dir = await mkdtemp(path.join(tmpdir(), 'edf2csv-cli-'));
  temporaries.push(dir);
  return path.join(dir, 'out');
}
after(async () => {
  for (const dir of temporaries) await rm(dir, { recursive: true, force: true });
});

/** Run the CLI and capture stdout, stderr and the exit code without throwing. */
// `options` reaches execFile, which is how a case that turns on relative paths sets the
// directory they are relative to.
async function cli(args, options = {}) {
  try {
    const { stdout, stderr } = await run(process.execPath, [CLI, ...args], {
      maxBuffer: 64 << 20,
      ...options,
    });
    return { code: 0, stdout, stderr };
  } catch (error) {
    return { code: error.code ?? 1, stdout: error.stdout ?? '', stderr: error.stderr ?? '' };
  }
}

/*
  Ctrl-C, and whether the child was ready for it.

  Both interrupt tests wait a fixed moment and then signal. That assumes the child has got as
  far as installing its handler — until it has, Node's default takes the signal and terminates
  the process outright, and `close` reports no exit code at all with `signal` set instead of
  the 130 the tool would have chosen. Which is what a loaded machine produces: this suite runs
  its own conversions in parallel, and a run under that load has been seen coming back
  `actual: null, expected: 130` on a commit with nothing wrong in it.

  Losing that race says nothing about the message under test, exactly as losing the other one
  does — the pre-write scan finishing first is already skipped for the same reason. So it is
  reported as a skip with the reason on it, rather than as a failure on a green commit.
*/
function interrupted(run, signal = 'SIGINT') {
  return new Promise((resolve) => {
    run.on('close', (code, killedBy) => resolve({ code, killedBy }));
    run.kill(signal);
  });
}

describe('published type surface', () => {
  // The package declares no dependencies, so a TypeScript consumer has no @types/node
  // unless they install it themselves. If a Node-only type (Buffer, NodeJS.*, anything
  // imported from node:*) reaches a .d.ts on the public entry graph, every one of those
  // consumers gets "Cannot find name 'Buffer'" and the programmatic API stops
  // typechecking. That regression is invisible from inside this repo, where @types/node
  // is always present as a devDependency, so it is pinned here instead.
  it('exposes no Node-only types from the public entry point', async () => {
    const dist = path.join(ROOT, 'dist');
    const strip = (source) => source.replace(/\/\*[\s\S]*?\*\//gu, '').replace(/\/\/.*$/gmu, '');

    const seen = new Set();
    const offenders = [];
    const queue = ['index.d.ts'];

    while (queue.length > 0) {
      const relative = queue.shift();
      if (seen.has(relative)) continue;
      seen.add(relative);

      let source;
      try {
        source = await readFile(path.join(dist, relative), 'utf8');
      } catch {
        continue;
      }
      const code = strip(source);

      if (/\bBuffer\b/u.test(code)) offenders.push(`${relative}: Buffer`);
      if (/\bNodeJS\./u.test(code)) offenders.push(`${relative}: NodeJS.*`);
      const nodeImport = /from\s+['"](node:[^'"]+)['"]/u.exec(code);
      if (nodeImport) offenders.push(`${relative}: imports ${nodeImport[1]}`);

      for (const match of code.matchAll(/from\s+['"](\.[^'"]+)['"]/gu)) {
        const target = match[1].replace(/\.js$/u, '.d.ts');
        queue.push(path.normalize(path.join(path.dirname(relative), target)));
      }
    }

    assert.ok(seen.size > 5, `expected to walk the declaration graph, only saw ${seen.size} files`);
    assert.deepEqual(offenders, [], `Node-only types reachable from index.d.ts:\n${offenders.join('\n')}`);
  });

  it('declares no runtime dependencies', async () => {
    const pkg = JSON.parse(await readFile(path.join(ROOT, 'package.json'), 'utf8'));
    assert.deepEqual(Object.keys(pkg.dependencies ?? {}), []);
  });
});

describe('help and version', () => {
  it('prints usage to stdout and exits cleanly', async () => {
    const { code, stdout } = await cli(['--help']);
    assert.equal(code, 0);
    assert.match(stdout, /Usage/);
    assert.match(stdout, /--annotations-only/);
  });

  it('prints the version', async () => {
    const { code, stdout } = await cli(['--version']);
    assert.equal(code, 0);
    const packageJson = JSON.parse(await readFile(path.join(ROOT, 'package.json'), 'utf8'));
    assert.equal(stdout.trim(), packageJson.version);
  });
});

describe('invocation through a symlink', () => {
  // npm installs a bin as node_modules/.bin/edf2csv -> ../edf2csv/dist/cli.js, and that
  // symlink is what `npx edf2csv` executes. If the entry-point check compares the symlink
  // path against the module's own resolved URL, main() never runs and the command exits 0
  // having done nothing at all.
  it('runs when invoked through a symlink, as npx does', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'edf2csv-bin-'));
    temporaries.push(dir);
    const link = path.join(dir, 'edf2csv');
    await symlink(CLI, link);

    const { stdout } = await run(process.execPath, [link, '--version']);
    assert.match(stdout.trim(), /^\d+\.\d+\.\d+$/, 'the symlinked entry point must actually run');
  });
});

describe('argument errors exit 2', () => {
  it('rejects an unknown option', async () => {
    const { code, stderr } = await cli(['--nope', fixture('tiny.edf')]);
    assert.equal(code, 2);
    assert.match(stderr, /--help/);
  });

  it('says zero events for a file with no annotation channel, rather than not knowing', async () => {
    /*
      `annotations` is `null` when `--info` has not counted the events, because counting them
      means reading the annotation channel record by record. A recording with no annotation
      channel has nothing to read: the answer is none, and the header settles it — the line
      above says `annotation_channels: 0`.

      Plain EDF is most of what anyone surveys, so a script asking "which of these carry
      events" got `null` for exactly the files it could have been told about. The text form
      has never had the ambiguity: it answers the same file with "and no annotations.csv
      either, since this recording has no annotation channel".
    */
    const plain = JSON.parse((await cli([fixture('tiny.edf'), '--info', '--json'])).stdout);
    assert.equal(plain.annotation_channels, 0);
    assert.equal(plain.annotations, 0, 'a file with no channel has no events');

    // A discontinuous file has its whole channel read, so the count is real.
    const counted = JSON.parse((await cli([fixture('discontinuous.edf'), '--info', '--json'])).stdout);
    assert.equal(counted.annotations, 0);

    // A continuous one is read as far as its origin, so it is still not counted.
    const partial = JSON.parse((await cli([fixture('annotations.edf'), '--info', '--json'])).stdout);
    assert.equal(partial.annotation_channels, 1);
    assert.equal(partial.annotations, null, 'a channel that was not read has no honest count');

    /*
      And the zero does not turn into the wrong warning. `--annotations-only` on a file with
      no annotation channel is `NO_ANNOTATIONS`'s original case — "this recording has no
      annotation channel" — not the one 0.8.7 added, which says the channel carries no events.
    */
    const asked = await cli([fixture('tiny.edf'), '--info', '--annotations-only']);
    const warnings = asked.stderr.split('\n').filter((l) => l.startsWith('warning:'));
    assert.equal(warnings.length, 1, asked.stderr);
    assert.match(warnings[0], /has no annotation channel/u, warnings[0]);
  });

  it('names the stream in the OUTPUT column when the run writes no file', async () => {
    /*
      "Named as they will be written. --info is read to find out what a run leaves behind,
      and a script that opens the name it was given must find a file there." Under `--stdout`
      the OUTPUT column said `signals.csv`, and with `--gzip` `signals.csv.gz` — a name that
      exists nowhere, for a run documented as creating no directory.

      The same table already tells a channel nobody selected from one the file gives nothing
      to convert. This is the third thing it could not say.
    */
    const streamed = await cli([fixture('tiny.edf'), '--info', '--stdout']);
    assert.equal(streamed.code, 0, streamed.stderr);
    assert.match(streamed.stdout, /^0 {2}ch1 .*\(stdout\)$/mu, streamed.stdout);
    assert.doesNotMatch(streamed.stdout, /signals\.csv/u, streamed.stdout);

    const compressed = await cli([fixture('tiny.edf'), '--info', '--stdout', '--gzip']);
    assert.doesNotMatch(compressed.stdout, /signals\.csv\.gz/u, compressed.stdout);

    /*
      And the JSON, where `null` is already this document's word for "would not be converted".
      A channel streamed to stdout is converted, so it gets the `-` that `ConvertResult`
      already uses for the same mode rather than the word for the other case.
    */
    const surveyed = await cli([fixture('tiny.edf'), '--info', '--stdout', '--json']);
    const channels = JSON.parse(surveyed.stdout).channels;
    assert.deepEqual(channels.map((c) => c.output_file), ['-', '-'], surveyed.stdout);

    // A conversion to a directory still names the file, which is what the column is for.
    const written = await cli([fixture('tiny.edf'), '--info']);
    assert.match(written.stdout, /^0 {2}ch1 .*signals\.csv$/mu, written.stdout);

    /*
      And the warnings in that same document, which named the file the column had stopped
      naming. `infoJson` assembled its own list out of the raw diagnostics, so none of the
      four passes that rewrite them for the run reached it: under `--stdout` a label warning
      said it "will appear as the channel's name in signals.csv", the file this mode exists
      not to write, while the text form beside it said "in the CSV on stdout". The same held
      for `--gzip`, `--annotations-only` and `--channels`.
    */
    const printed = (text) =>
      text.split('\n').filter((line) => line.startsWith('warning: ')).map((line) => line.slice(9));
    for (const mode of [[], ['--stdout'], ['--gzip'], ['--annotations-only'], ['--channels', '#0']]) {
      const shown = await cli([fixture('control-labels.edf'), '--info', ...mode]);
      const document = await cli([fixture('control-labels.edf'), '--info', '--json', ...mode]);
      assert.deepEqual(
        JSON.parse(document.stdout).warnings.map((w) => w.message),
        printed(shown.stderr),
        `--info ${mode.join(' ')} says two different things`,
      );
    }
  });

  it('refuses a short option written with an equals sign, which POSIX reads as the value', async () => {
    /*
      A short option's value follows the letter directly or comes as the next argument, so the
      `=` is part of the value — and `parseArgs` follows POSIX. The long form of each mistake
      was answered properly and the short form was not:

          --out=nightly   writes to "nightly"
          -o=nightly      wrote to "=nightly", exit 0, nothing said
          --gzip=yes      error: --gzip is a switch and takes no value ...
          -q=1            error: There is no -= option.

      The first is a directory nobody named holding the conversion, under a summary reporting
      success — the shape `--decimals 0o5` and `--channels "#0x2"` were both refused for. The
      second names an option nobody wrote: `-q=1` is `-q`, `-=`, `-1` to a POSIX parser.
    */
    const dir = await mkdtemp(path.join(tmpdir(), 'edf2csv-glued-'));
    temporaries.push(dir);

    const valued = await cli([fixture('tiny.edf'), '-o=' + path.join(dir, 'out')]);
    assert.equal(valued.code, 2, valued.stderr);
    assert.match(valued.stderr, /^error: -o takes its value directly or as the next argument/u);
    assert.match(valued.stderr, /Write it as -o\b/u, valued.stderr);
    assert.deepEqual(
      (await readdir(dir)).filter((n) => n.startsWith('=')),
      [],
      'it wrote to a directory nobody named',
    );

    const flag = await cli([fixture('tiny.edf'), '-q=1']);
    assert.equal(flag.code, 2, flag.stderr);
    assert.match(flag.stderr, /^error: -q is a switch and takes no value, but was written "-q=1"\./u);
    assert.doesNotMatch(flag.stderr, /-=/u, 'it named an option nobody wrote');

    // An unknown letter is Node's own answer and a correct one, and stays.
    const unknown = await cli([fixture('tiny.edf'), '-z=1']);
    assert.match(unknown.stderr, /There is no -z option/u, unknown.stderr);

    // The forms that do work still do, and a token after `--` is a filename.
    for (const args of [['-o', path.join(dir, 'a')], ['-o' + path.join(dir, 'b')], ['--out=' + path.join(dir, 'c')]]) {
      const ran = await cli([fixture('tiny.edf'), ...args, '--quiet']);
      assert.equal(ran.code, 0, `${args.join(' ')}: ${ran.stderr}`);
    }
    const positional = await cli(['--', '-o=nope.edf']);
    assert.match(positional.stderr, /Cannot read "-o=nope\.edf"/u, positional.stderr);
  });

  it('says what to type when a value begins with a dash', async () => {
    /*
      Node's parseArgs refuses `--out -nightly` with "Option '--out' argument is ambiguous. Did
      you forget to specify the option argument for '--out'? To specify an option argument
      starting with a dash use '--out=-XYZ'." The user did not forget anything, and `-XYZ` is a
      placeholder where every other message this tool prints quotes what was typed and gives
      the command to run instead. 0.4.34 fixed the same message where the tool produced it
      itself, building child argv for --jobs; the half a user can hit was left as Node wrote it.

      A destination beginning with a dash is not exotic, and neither is a negative --start.
    */
    const dashed = await cli([fixture('tiny.edf'), '--out', '-nightly']);
    assert.equal(dashed.code, 2, dashed.stderr);
    assert.match(dashed.stderr, /--out was given "-nightly"/u, dashed.stderr);
    assert.match(dashed.stderr, /Write it as one argument instead: --out=-nightly/u, dashed.stderr);
    assert.doesNotMatch(dashed.stderr, /XYZ/u, 'never a placeholder for a value we were given');
    assert.doesNotMatch(dashed.stderr, /Did you forget/u, 'they did not forget it');

    /*
      And the occurrence Node stopped at, when a flag appears more than once. The value was
      read from the *first* occurrence, so `--end 1e3 --end -5` was refused with `--end was
      given "1e3", which begins with a dash` — over a value that does not — advising
      `--end=1e3`, a rewrite of the half that was already fine, leaving the half that was not
      exactly as it was. `--channels` is repeatable, so two of them is an ordinary command
      rather than a mistake, and there the sentence quotes a channel name and calls it a flag.
    */
    for (const [args, quoted] of [
      [['--end', '1e3', '--end', '-5'], '-5'],
      [['--channels', '#0', '--channels', '-5'], '-5'],
      [['--out', 'abc', '--out', '--'], '--'],
      [['-j', '2', '-j', '-1'], '-1'],
    ]) {
      const twice = await cli([fixture('tiny.edf'), ...args]);
      assert.equal(twice.code, 2, twice.stderr);
      assert.ok(
        twice.stderr.includes(`was given "${quoted}", which begins with a dash`),
        `${args.join(' ')} named the wrong value:\n${twice.stderr}`,
      );
    }

    /*
      A short option joins differently, and getting this wrong would be worse than the message
      it replaces: parseArgs reads `-o=-nightly` as the value "=-nightly" and converts happily
      into a directory of that name. So the advice must be `-o-nightly`, and it is checked by
      running it rather than by matching the sentence.
    */
    const short = await cli([fixture('tiny.edf'), '-o', '-nightly']);
    assert.equal(short.code, 2, short.stderr);
    assert.match(short.stderr, /Write it as one argument instead: -o-nightly/u, short.stderr);

    const dir = await mkdtemp(path.join(tmpdir(), 'edf2csv-dashed-'));
    temporaries.push(dir);
    for (const [form, name] of [['--out=', '-long'], ['-o', '-short']]) {
      const target = path.join(dir, name);
      const ran = await cli([fixture('tiny.edf'), `${form}${target}`, '--quiet']);
      assert.equal(ran.code, 0, `${form}${name} was refused:\n${ran.stderr}`);
      assert.ok((await readdir(target)).includes('signals.csv'), `${form}${name} wrote nothing`);
    }

    /*
      And values a shell would take apart, which the advised form has to survive.

      `--out "-my nightly"` was answered with `Write it as one argument instead: --out=-my
      nightly` — two arguments once typed, so `--out` gets `-my` and `nightly` becomes an
      input file. A quote was worse: `--out=-my"dir` does not even parse. The hint exists to
      give a command that works, so these are checked by running the advised token through a
      shell rather than by matching the sentence.
    */
    for (const value of ['-my nightly', '-my"dir', "-it's"]) {
      const refused = await cli([fixture('tiny.edf'), '--out', value], { cwd: dir });
      assert.equal(refused.code, 2, refused.stderr);
      const advised = /Write it as one argument instead: (.+)$/mu.exec(refused.stderr);
      assert.ok(advised, `no advice for ${JSON.stringify(value)}:\n${refused.stderr}`);

      // Exactly as printed, handed to a shell the way a reader would paste it.
      const command = `${JSON.stringify(process.execPath)} ${JSON.stringify(CLI)} ` +
        `${JSON.stringify(fixture('tiny.edf'))} ${advised[1].trim()} --quiet`;
      await run('/bin/sh', ['-c', command], { cwd: dir });
      assert.ok(
        (await readdir(path.join(dir, value))).includes('signals.csv'),
        `the advised command did not convert into ${JSON.stringify(value)}`,
      );
    }

    /*
      An unknown option is this tool's sentence too, and a finished one. Node's ends
      `as in '-- "--nope"` with the quote it opened before `--` never closed, and arrived
      without the `error:` prefix every other refusal here carries.
    */
    const unknown = await cli([fixture('tiny.edf'), '--nope']);
    assert.equal(unknown.code, 2, unknown.stderr);
    assert.match(unknown.stderr, /^error: There is no --nope option\./u, unknown.stderr);
    assert.match(unknown.stderr, /pass it after -- instead:\n {7}edf2csv -- "--nope"/u);
    assert.ok(!unknown.stderr.includes('positional argument'), unknown.stderr);

    // Short options come back the same way.
    const shortUnknown = await cli([fixture('tiny.edf'), '-Z']);
    assert.equal(shortUnknown.code, 2, shortUnknown.stderr);
    assert.match(shortUnknown.stderr, /^error: There is no -Z option\./u, shortUnknown.stderr);

    /*
      The two Node messages this tool keeps carry the prefix too. Their wording is fine and
      rewording it would be churn; going out bare was the other half of what was wrong with the
      unknown-option message above, and it was left behind when the wording was fixed. The
      stdout audit in this suite picks errors out of stderr with `startsWith('error:')`, so by
      its own reckoning these two runs printed no error and exited 2.
    */
    for (const args of [['--decimals'], ['--gzip=yes']]) {
      const bare = await cli([fixture('tiny.edf'), ...args]);
      assert.equal(bare.code, 2, bare.stderr);
      assert.match(bare.stderr, /^error: /u, `${args.join(' ')}: ${bare.stderr}`);
    }

    /*
      And it names the option they meant, when one is close enough to name.

      Both directions matter. A wrong guess is worse than none — it sends someone to
      re-read a flag that was never the problem — so nonsense, a one-character short
      option, and a prefix that fits several names all get no suggestion at all.
    */
    for (const [typed, meant] of [
      ['--chanels', '--channels'],
      ['--chan', '--channels'],
      ['--decimal', '--decimals'],
      ['--anotations-only', '--annotations-only'],
      ['--gzipp', '--gzip'],
    ]) {
      const near = await cli([fixture('tiny.edf'), typed]);
      assert.ok(near.stderr.includes(`Did you mean ${meant}?`), `${typed}: ${near.stderr}`);
    }
    for (const typed of ['--xyzzy', '-Z', '--st']) {
      const none = await cli([fixture('tiny.edf'), typed]);
      assert.ok(!none.stderr.includes('Did you mean'), `${typed}: ${none.stderr}`);
    }
  });

  it('requires an input file', async () => {
    const { code } = await cli([]);
    assert.equal(code, 2);
  });


  it('quotes the time it was given, so the value has visible edges', async () => {
    // The parse errors have always quoted the value; the range errors did not, and the
    // value ran into the sentence. `--start "  5s  "` printed as `--start   5s   is at or
    // past the end`, where the value looks like `5s   is` and the surrounding spaces —
    // the actual reason a shell-built argument went wrong — cannot be seen at all.
    const spaced = await cli([fixture('tiny.edf'), '--start', '  5s  ', '--info']);
    assert.equal(spaced.code, 2);
    assert.match(spaced.stderr, /--start " {2}5s {2}" is at or past the end/u);

    // The typed form is echoed, not the seconds it parsed to.
    const hours = await cli([fixture('tiny.edf'), '--start', '4h', '--info']);
    assert.match(hours.stderr, /--start "4h" is at or past/u);
    assert.ok(!hours.stderr.includes('14400'), 'never a value the user did not type');

    // With no --start there is nothing typed to quote, so the parsed value is shown plainly.
    const noStart = await cli([fixture('tiny.edf'), '--end', '0', '--info']);
    assert.equal(noStart.code, 2);
    assert.match(noStart.stderr, /ends at "0", which is not after its start at 0s/u);

    /*
      And `--duration 0`, where the two ends are the same and neither of them is what is
      wrong. `end = start + duration` and a negative duration is refused earlier, so a window
      that ends where it starts and came from `--duration` came from a duration of zero —
      the one value in the command that is wrong, and the one the message never named:

          edf2csv rec.edf --start 5s --duration 0
          error: The requested window ends at 5s, which is not after its start at "5s".

      Two mentions of the value that is fine. `--duration` had no typed text to quote because
      nothing passed it; it does now, like `--start` and `--end`.
    */
    for (const args of [['--duration', '0'], ['--start', '5s', '--duration', '0s']]) {
      const zero = await cli([fixture('long-stream.edf'), ...args, '--info']);
      assert.equal(zero.code, 2, zero.stderr);
      assert.match(zero.stderr, /^error: --duration "0s?" is not a length of time/u, zero.stderr);
      assert.match(zero.stderr, /Give a length above zero/u, zero.stderr);
    }
    // Both ends given is still the message about both ends.
    const both = await cli([fixture('long-stream.edf'), '--start', '5s', '--end', '2s', '--info']);
    assert.match(both.stderr, /The requested window ends at "2s"/u, both.stderr);
  });

  it('rejects an unparseable time', async () => {
    const { code, stderr } = await cli([fixture('tiny.edf'), '--start', 'banana']);
    assert.equal(code, 2);
    assert.match(stderr, /not a time I understand/);
  });

  it('rejects an empty --decimals rather than reading it as zero', async () => {
    // Number('') is 0, which would silently round every value to a whole number.
    const { code, stderr } = await cli([fixture('tiny.edf'), '--decimals', '']);
    assert.equal(code, 2);
    assert.match(stderr, /--decimals needs a number/);
  });

  it('refuses a precision that is not written in plain digits', async () => {
    /*
      `Number()` did the parsing here too, and accepts far more than a count of decimals:
      `0x3` and `3e0` and `+3` all reached three places, `0b11` reached three, `0o5` reached
      five. Every one converted and exited 0, so a slip did not fail — it wrote a CSV at a
      precision that reads as that precision to nobody, and nothing about the file says so.
      `3.5` was refused all along, which is exactly what makes the message believable.

      The same hardening `--jobs` and `--channels '#N'` already have.
    */
    for (const value of ['0x3', '0b11', '0o5', '3e0', '+3', '3.5', '21', '-1']) {
      const refused = await cli([fixture('tiny.edf'), `--decimals=${value}`, '--out', await outDir()]);
      assert.equal(refused.code, 2, `--decimals=${value} was accepted:\n${refused.stderr}`);
      assert.match(refused.stderr, /--decimals must be a whole number between 0 and 20/u);
      // The value comes back as typed, so the reader can see what was rejected.
      assert.ok(refused.stderr.includes(`"${value}"`), refused.stderr);
    }

    // Plain digits still work, at both ends of the documented range.
    for (const [value, expected] of [['0', '0.000,0,0'], ['3', '0.000,0.000,0.000']]) {
      const dir = await outDir();
      const ran = await cli([fixture('tiny.edf'), `--decimals=${value}`, '--out', dir, '--quiet']);
      assert.equal(ran.code, 0, ran.stderr);
      const row = (await readFile(path.join(dir, 'signals.csv'), 'utf8')).split('\n')[1];
      assert.equal(row, expected);
    }
  });

  it('refuses a position that is not written in plain digits', async () => {
    // Number() did the parsing and accepts far more than a position: #0x2 reached channel 2
    // through hex, #0b1 channel 1, and a bare # was Number('') === 0. Each one selected a
    // channel and exited 0, so a slip converted the wrong channel instead of failing.
    for (const term of ['#', '#0x2', '#0b1', '#1e0', '# 2', '#2.0', '#+1']) {
      const { code, stderr } = await cli([fixture('mixed-rates.edf'), '--stdout', '--channels', term]);
      assert.equal(code, 2, `${term} must be a usage error`);
      assert.match(stderr, /is not a channel position/u, `${term} needs the position message`);
    }
    // A well-formed position that does not exist keeps its own, more specific message.
    const missing = await cli([fixture('mixed-rates.edf'), '--stdout', '--channels', '#99']);
    assert.equal(missing.code, 2);
    assert.match(missing.stderr, /No channel at position #99/u);
    /*
      With the positions on the continuation line, where the refusal six lines up in the
      source already puts the same sentence. The first line is the one a log gets grepped for
      and the one `printableLines` leaves whole at any width, so keeping a file-controlled
      list on it meant a 40-channel recording refused at 111 columns where its neighbour
      refused at 74.
    */
    const [head, ...rest] = missing.stderr.trimEnd().split('\n');
    assert.equal(head, 'error: No channel at position #99.', missing.stderr);
    assert.match(rest.join(' '), /^\s+This file has signal channels at/u, missing.stderr);

    // Both messages name the positions there are, and a file may have none: `listed([])` is
    // the empty string, so an annotations-only recording was refused with "This file has
    // signal channels at ." — a claim that there are some, followed by none of them.
    for (const term of ['#0', '#x']) {
      const { stderr } = await cli([fixture('annotations-only.edf'), '--stdout', '--channels', term]);
      assert.doesNotMatch(stderr, /channels at \.|channels at $/mu, `${term}: empty list`);
      assert.match(stderr, /no signal channels/u, `${term}: says the file has none`);
    }

    // And the valid forms still work.
    const ok = await cli([fixture('mixed-rates.edf'), '--stdout', '--channels', '#2']);
    assert.equal(ok.code, 0);
    assert.match(ok.stdout, /^time_s,Temp rectal/u);
  });

  it('prints a multi-line message as lines, not as an escape', async () => {
    // Control bytes out of a header are escaped before reaching the terminal, and that
    // escaping was applied to whole messages — including the newline in our own two-line
    // ones, which arrived as the literal text "\x0a" in the middle of a sentence.
    const { stderr } = await cli([fixture('mixed-rates.edf'), '--channels', 'ECQ']);
    assert.ok(!stderr.includes('\\x0a'), `newline came through escaped: ${stderr}`);
    const lines = stderr.trimEnd().split('\n');
    assert.match(lines[0], /^error: No channel named "ECQ"/u);
    assert.match(lines[1], /^ {7}Run with --info/u, 'the second line lines up under the first');
  });

  it('tells a column name apart from a typo, and gives the form that works', async () => {
    /*
      `--channels` matches the label, and where labels collide the column gains a
      `_ch<index>` suffix. `T8-P8_ch1` is therefore a name this tool invented, prints in the
      COLUMN column of --info, writes into channels.csv and puts at the head of signals.csv —
      and then rejected with "No channel named "T8-P8_ch1". Run with --info to list the
      channels in this file", pointing back at the table it was copied from. The reference
      documents the trap; the message someone actually hits did not.
    */
    const column = await cli([
      fixture('quirky-labels.edf'), '--channels', 'T8-P8_ch1', '--out', await outDir(),
    ]);
    assert.equal(column.code, 2, column.stderr);
    assert.match(column.stderr, /is a column name, not a channel name/u, column.stderr);
    assert.doesNotMatch(column.stderr, /Run with --info to list/u, column.stderr);

    // The form it offers has to be the one that works, and select the channel asked for.
    const dir = await outDir();
    const picked = await cli([
      fixture('quirky-labels.edf'), '--channels', '#1', '--out', dir, '--quiet',
    ]);
    assert.equal(picked.code, 0, picked.stderr);
    const header = (await readFile(path.join(dir, 'signals.csv'), 'utf8')).split('\n')[0];
    assert.equal(header, 'time_s,T8-P8_ch1');

    /*
      A label that merely looks like a column name is still a label. In this file channel 2
      is really called `T8_ch0`, which channel 0 also claims as its column, so the label has
      to win — the suffix rule cannot make a channel unreachable by its own name.
    */
    const real = await outDir();
    const byLabel = await cli([
      fixture('label-suffix-collision.edf'), '--channels', 'T8_ch0', '--out', real, '--quiet',
    ]);
    assert.equal(byLabel.code, 0, byLabel.stderr);
    assert.equal(
      (await readFile(path.join(real, 'signals.csv'), 'utf8')).split('\n')[0],
      'time_s,T8_ch0_ch2',
      'the channel whose label it is, not the channel whose column it is',
    );
  });

  it('rejects an unknown channel and suggests a real one', async () => {
    const { code, stderr } = await cli([fixture('mixed-rates.edf'), '--channels', 'ECQ']);
    assert.equal(code, 2);
    assert.match(stderr, /Did you mean "ECG"/);
  });
});

describe('file errors exit 1', () => {
  it('reports a missing input', async () => {
    const { code, stderr } = await cli([fixture('nope.edf')]);
    assert.equal(code, 1);
    assert.match(stderr, /no such file/);
  });

  it('refuses to overwrite without --force, then accepts it', async () => {
    const dir = await outDir();
    assert.equal((await cli([fixture('tiny.edf'), '--out', dir, '--quiet'])).code, 0);

    const second = await cli([fixture('tiny.edf'), '--out', dir, '--quiet']);
    assert.equal(second.code, 1);
    assert.match(second.stderr, /already exists/);
    assert.match(second.stderr, /--force/);

    assert.equal((await cli([fixture('tiny.edf'), '--out', dir, '--quiet', '--force'])).code, 0);
  });
});

describe('terminal safety', () => {
  // EDF identification fields and labels are free text copied out of the file and printed
  // straight to stdout by --info. A header carrying ANSI escapes could drive the reader's
  // terminal — \x1b[2J clears the screen — so control bytes are shown as escapes instead.
  it('never writes raw control bytes to stderr either', async () => {
    // A fatal header error quotes the label that caused it, and an unparseable date is
    // echoed raw — both are free text out of the file, and both reached the terminal.
    const { stderr } = await cli([fixture('quirky-labels.edf'), '--info']);
    const offending = [...stderr].filter((c) => {
      const n = c.codePointAt(0);
      return (n < 32 && n !== 10) || (n >= 127 && n <= 159);
    });
    assert.deepEqual(offending, []);
  });

  it('gives the raw date and time edges, since a header field may be empty', async () => {
    /*
      `--info` echoes both raw fields with "(unparseable)" beside them, and echoed them bare.
      A header field is free to be empty or to be nothing but padding — `trimField` takes the
      padding off, so both arrive as "" — and neither showed:

          Recorded    22.15.00 (unparseable)     the DATE is the blank one
          Recorded     (unparseable)             both are
          Recorded   .  . .  . (unparseable)     two fields of "  .  .  "

      `START_TIME_UNREADABLE`, printed under that very line about those very fields, has
      always quoted them: `("" and "")`. The same argument 0.7.x made for the time-range
      refusals, where a value without edges "ran into the sentence".
    */
    const dir = await mkdtemp(path.join(tmpdir(), 'edf2csv-rawdate-'));
    temporaries.push(dir);
    const { writeEdf } = await import('./fixtures/edf-writer.mjs');
    const channel = {
      label: 'ch', dimension: 'uV', physMin: -1, physMax: 1, digMin: -1, digMax: 1,
      samplesPerRecord: 2, gen: () => 0,
    };

    for (const [startDate, startTime, expected] of [
      ['', '', '"" ""'],
      ['', '22.15.00', '"" "22.15.00"'],
      ['02.03.02', '', '"02.03.02" ""'],
      ['  .  .  ', '  .  .  ', '".  ." ".  ."'],
    ]) {
      const recording = path.join(dir, `${startDate.length}-${startTime.length}.edf`);
      writeEdf({ path: recording, startDate, startTime, numRecords: 1, recordDuration: 1, signals: [channel] });
      const { code, stdout } = await cli([recording, '--info']);
      assert.equal(code, 0);
      const line = stdout.split('\n').find((l) => l.startsWith('Recorded'));
      assert.equal(line, `Recorded   ${expected} (unparseable)`, line);
    }

    // A readable header still prints the instant, with nothing quoted.
    const { stdout } = await cli([fixture('tiny.edf'), '--info']);
    assert.match(stdout, /^Recorded {3}2009-06-05 12:34:56$/mu, stdout);
  });

  it('never writes raw control bytes to stdout', async () => {
    const { code, stdout } = await cli([fixture('quirky-labels.edf'), '--info']);
    assert.equal(code, 0);
    const offending = [...stdout].filter((c) => {
      const n = c.codePointAt(0);
      return (n < 32 && n !== 10) || (n >= 127 && n <= 159);
    });
    assert.deepEqual(offending, [], 'control bytes must be escaped before reaching the terminal');
  });

  it('escapes a name that reorders the line as well as one that repaints it', async () => {
    /*
      Escaping was of the control bytes, which is what an ESC in a name does: it drives the
      terminal. A bidirectional override does not drive it — it tells it to display a run
      right to left, and to keep doing so until the run closes. `sleep-\u202efdp.edf` reaches
      the screen as

          File       ./sleep-fde.pdf

      Nothing is wrong with the bytes and nothing was escaped; the name shown is simply not
      the name on disk, which is the whole of what this escaping exists to prevent.

      The overrides, embeddings and isolates — U+202A to U+202E, U+2066 to U+2069 — and not
      the marks U+200E and U+200F, which reorder the neutral characters beside them rather
      than a run and turn up in ordinary Arabic and Hebrew names. Nothing writes an override
      into a filename by accident.
    */
    const dir = await mkdtemp(path.join(tmpdir(), 'edf2csv-bidi-'));
    temporaries.push(dir);
    const source = await readFile(fixture('tiny.edf'));
    const tricked = path.join(dir, 'sleep-\u202efdp.edf');
    await writeFile(tricked, source);

    const info = await cli([tricked, '--info']);
    assert.equal(info.code, 0, info.stderr);
    assert.ok(!info.stdout.includes('\u202e'), 'an override reached the terminal');
    assert.match(info.stdout, /File .*sleep-\\u202efdp\.edf/u, info.stdout);

    const converted = await cli([tricked, '--out', path.join(dir, 'out')]);
    assert.equal(converted.code, 0, converted.stderr);
    assert.ok(!converted.stderr.includes('\u202e'), 'an override reached the summary');

    /*
      And the two JSON documents, which carried it raw until 0.8.17.

      `JSON.stringify` escapes U+0000 to U+001F because JSON requires it and leaves everything
      else as itself, so the surface a script pipes into `jq` — and the `metadata.json` a
      person runs `cat` on — reordered the line where the text form did not. A `\uXXXX`
      escape is the same string to `JSON.parse`, so nothing downstream reads a different
      value; this is not the trade FORMULA_LABEL describes for a CSV cell.
    */
    const surveyed = await cli([tricked, '--info', '--json']);
    assert.equal(surveyed.code, 0, surveyed.stderr);
    assert.ok(!surveyed.stdout.includes('\u202e'), 'an override reached the survey document');
    assert.equal(JSON.parse(surveyed.stdout).path, tricked, 'the escape changed the value');

    const archive = await readFile(path.join(dir, 'out', 'metadata.json'), 'utf8');
    assert.ok(!archive.includes('\u202e'), 'an override reached metadata.json');
    assert.equal(JSON.parse(archive).source.path, tricked, 'the escape changed the value');

    // A name carrying a bidi mark is left alone: it is not an override, and it is how a
    // right-to-left name is ordinarily written.
    const marked = path.join(dir, 'sleep-\u200fname.edf');
    await writeFile(marked, source);
    const plain = await cli([marked, '--info']);
    assert.equal(plain.code, 0, plain.stderr);
    assert.ok(plain.stdout.includes('\u200f'), 'a bidi mark was escaped as if it were an override');
  });

  it('escapes the path too, which the filesystem supplies and nobody vets', async () => {
    /*
      The tests above cover the header fields. A path is untrusted text of exactly the same
      kind — a directory may be named with an ESC byte, and a file name may hold a newline on
      every platform this runs on — and the `[n/m]` header a batch prints had always escaped
      it while the two lines beneath it did not. So one line reached the terminal as
      `study/esc\x1b[31mred.edf` and the next as a live colour change, from the same name.

      The newline is the worse half: it split `Wrote` across two lines, so a summary line that
      anything reading the output treats as one path reported two.
    */
    const dir = await mkdtemp(path.join(tmpdir(), 'edf2csv-escpath-'));
    temporaries.push(dir);
    const study = path.join(dir, 'study');
    await mkdir(study);
    const source = await readFile(fixture('tiny.edf'));
    await writeFile(path.join(study, 'esc\u001b[31mred.edf'), source);

    const control = (text) =>
      [...text].filter((c) => {
        const n = c.codePointAt(0);
        return (n < 32 && n !== 10) || (n >= 127 && n <= 159);
      });

    const converted = await cli([study, '--out', path.join(dir, 'out')]);
    assert.equal(converted.code, 0, converted.stderr);
    assert.deepEqual(control(converted.stdout + converted.stderr), [], 'the Wrote line');
    // The summary goes to stderr, keeping stdout for --json and --stdout; either way it is
    // the escaped form that must be there.
    assert.match(converted.stderr, /Wrote .*esc\\x1b\[31mred/u, converted.stderr);

    const info = await cli([study, '--info']);
    assert.deepEqual(control(info.stdout + info.stderr), [], 'the File line');

    /*
      And every place in the CLI that prints a recording's name, not only the ones a test can
      reach. Six of the seven interpolations of `input` went through `printable`; the seventh
      was the fork-failure branch of the parallel path, which fires when a batch of five
      hundred at --jobs auto runs out of file descriptors — the moment least likely to be
      exercised and the one that prints the name straight to stderr. Read out of the source,
      because there is no way from here to make a fork fail.
    */
    const cliSource = await readFile(path.join(ROOT, 'src/cli.ts'), 'utf8');
    const uses = [...cliSource.matchAll(/\$\{(?:printable\()?input\b/gu)].map((m) => m[0]);
    assert.ok(uses.length >= 6, `only ${uses.length} interpolations of the input path found`);
    assert.deepEqual(
      [...new Set(uses)],
      ['${printable(input'],
      'a recording name reaches the terminal unescaped',
    );

    /*
      A newline in the name must not turn one reported path into two lines. No --out here on
      purpose: the destination is then derived from the recording's own name, so the newline
      is in the path the summary prints rather than only in the one it was given.
    */
    const split = path.join(dir, 'nl\nname.edf');
    await writeFile(split, source);
    const single = await cli([split], { cwd: dir });
    assert.equal(single.code, 0, single.stderr);
    const wrote = single.stderr.split('\n').filter((line) => line.startsWith('Wrote '));
    assert.equal(wrote.length, 1, JSON.stringify(single.stderr));
    assert.match(wrote[0], /\\x0a/u, wrote[0]);

    /*
      And the failure paths, which the two checks above never reach because they both
      succeed.

      Two of them printed the path raw. A folder holding no recordings is named back in
      "No EDF or BDF recordings found in ...", straight off the command line — and a shell
      glob expands to whatever the directory holds, so "it came from the caller" is not the
      same as "the caller typed it". The other is a hint rather than a message:
      ConversionError.hint is fixed prose in every case but one, and that one interpolates
      `--out`. The `error:` line above it was escaped correctly the whole time.
    */
    const nasty = path.join(dir, 'esc\u001b[31mdir');
    await mkdir(nasty);
    const empty = await cli([nasty]);
    assert.notEqual(empty.code, 0);
    assert.deepEqual(control(empty.stdout + empty.stderr), [], 'the empty-folder message');
    assert.match(empty.stderr, /esc\\x1b\[31mdir/u, empty.stderr);
  });
});

describe('stale output detection', () => {
  // Output filenames gained two shapes recently: a collision suffix (signals_0hz_2.csv) and
  // exponent rates (signals_1_000e-7hz.csv). Neither matched the pattern that recognises
  // this tool's own files, so leftovers of exactly those kinds went unreported — the one
  // situation the warning exists for.
  it('accepts a destination whose last component is a dot', async () => {
    /*
      `prepareOutputDir` claims the final component with one non-recursive mkdir after
      creating its parents recursively, which is what makes two conversions racing for the
      same directory safe. `path.dirname("out/.")` is `"out"`, so for a destination ending in
      `.` the parent step created the destination itself and the claim then asked for `.`
      inside it, which always exists.

      The run refused a directory it had just made, one line after making it — exit 1, no
      conversion, and an empty directory left on disk. `--force` did not help: the claim fails
      the same way whatever it is told, so the path was unusable rather than occupied.
    */
    const dir = await outDir();
    // Built by concatenation on purpose: path.join collapses the dot, so joining would
    // hand the CLI an already-normalised path and test nothing.
    const dotted = `${path.join(dir, 'fresh')}${path.sep}.`;
    const ran = await cli([fixture('tiny.edf'), '--out', dotted]);
    assert.equal(ran.code, 0, ran.stderr);
    assert.deepEqual(
      (await readdir(path.join(dir, 'fresh'))).sort(),
      ['channels.csv', 'metadata.json', 'signals.csv'],
      'the conversion must land in the directory the dot names',
    );

    /*
      And `..`, which names the parent. That one really does already exist, so refusing is
      right — what was wrong is that it created the component before it in order to find out.
    */
    const parented = `${path.join(dir, 'nested')}${path.sep}..`;
    const up = await cli([fixture('tiny.edf'), '--out', parented]);
    assert.notEqual(up.code, 0, up.stderr);
    await assert.rejects(
      readdir(path.join(dir, 'nested')),
      'nothing may be created on the way to refusing',
    );

    // A leading `./` is how the directory is found on disk, so it is left exactly as given.
    const here = await cli([fixture('tiny.edf'), '--out', './keeps-its-spelling'], { cwd: dir });
    assert.equal(here.code, 0, here.stderr);
    assert.match(here.stderr, /^Wrote \.\/keeps-its-spelling$/mu, here.stderr);
  });

  it('recognises every filename shape it can produce, and ignores files it cannot', async () => {
    const dir = await outDir();
    await mkdir(dir, { recursive: true });

    const leftovers = ['signals_256hz.csv', 'signals_0hz_2.csv', 'signals_1_000e-7hz.csv'];
    const notOurs = ['signals_notes.csv', 'my_signals.csv'];
    for (const name of [...leftovers, ...notOurs]) {
      await writeFile(path.join(dir, name), '');
    }

    const { code, stderr } = await cli([fixture('tiny.edf'), '--out', dir, '--force']);
    assert.equal(code, 0);

    for (const name of leftovers) {
      assert.match(stderr, new RegExp(name.replace(/[.]/gu, '\\.')), `${name} should be reported`);
    }
    for (const name of notOurs) {
      assert.ok(!stderr.includes(name), `${name} is the user's file and must be left alone`);
    }
  });

  it('keeps the warning readable however many files are left over', async () => {
    /*
      How many stale files a directory holds is up to the directory, and a mixed-rate
      recording converted into a reused one is exactly how it fills up. 120 old
      `signals_<rate>hz.csv` files produced a single 2,373-character warning line — the
      failure `listed` was written for, in the one message that still joined its own list.

      And the hint said "Delete them" whatever the count, so one leftover read
      "signals_999hz.csv is left over ... Delete them."
    */
    const many = await outDir();
    await mkdir(many, { recursive: true });
    for (let rate = 100; rate < 220; rate++) {
      await writeFile(path.join(many, `signals_${rate}hz.csv`), '');
    }
    const crowded = await cli([fixture('tiny.edf'), '--out', many, '--force']);
    assert.equal(crowded.code, 0, crowded.stderr);
    const warning = crowded.stderr.split('\n').find((line) => line.includes('left over'));
    assert.ok(warning, crowded.stderr);
    assert.ok(warning.length < 400, `the warning is ${warning.length} characters:\n${warning}`);
    assert.match(warning, /and 112 more are left over/u, warning);

    // One leftover reads as one, in the hint as well as in the sentence above it.
    const single = await outDir();
    await mkdir(single, { recursive: true });
    await writeFile(path.join(single, 'signals_999hz.csv'), '');
    const one = await cli([fixture('tiny.edf'), '--out', single, '--force']);
    assert.match(one.stderr, /signals_999hz\.csv is left over/u, one.stderr);
    assert.match(one.stderr, /Delete it, or convert into a fresh directory/u, one.stderr);
  });
});

describe('concurrent runs', () => {
  // Asking whether the directory exists and then creating it left a window where two
  // conversions both saw "not there". Both proceeded, both opened write streams on the
  // same signals.csv, and both exited 0 having written one file between them.
  it('lets exactly one of several simultaneous runs claim an output directory', async () => {
    const dir = await outDir();
    const runs = await Promise.all(
      Array.from({ length: 8 }, () => cli([fixture('mixed-rates.edf'), '--out', dir, '--quiet'])),
    );

    const winners = runs.filter((r) => r.code === 0);
    assert.equal(winners.length, 1, `exactly one run may succeed, ${winners.length} did`);

    for (const loser of runs.filter((r) => r.code !== 0)) {
      assert.equal(loser.code, 1);
      assert.match(loser.stderr, /already exists/);
    }

    // The surviving output must be one complete conversion, not a blend of eight.
    const rows = (await readFile(path.join(dir, 'signals_256hz.csv'), 'utf8')).trimEnd().split('\n');
    assert.equal(rows.length, 769, '768 data rows plus a header');
    assert.ok(rows.every((r) => r.split(',').length === 2), 'every row has the same column count');
  });
});

describe('write failures', () => {
  it('reports an unwritable destination instead of dumping a stack trace', async () => {
    const dir = await outDir();
    await mkdir(dir, { recursive: true });
    await chmod(dir, 0o500); // readable and listable, but not writable
    try {
      const { code, stderr } = await cli([fixture('tiny.edf'), '--out', dir, '--force']);
      assert.equal(code, 1);
      assert.match(stderr, /failed/);
      assert.ok(!stderr.includes('at async'), 'must not leak a Node stack trace');
      assert.match(stderr, /incomplete/, 'the user must be told the output is unusable');
    } finally {
      await chmod(dir, 0o700);
    }
  });
});

describe('--info', () => {
  it('describes the recording on stdout without converting', async () => {
    const { code, stdout } = await cli([fixture('mixed-rates.edf'), '--info']);
    assert.equal(code, 0);
    assert.match(stdout, /EEG Fpz-Cz/);
    assert.match(stdout, /256 Hz/);
    assert.match(stdout, /Would write/);
  });

  it('sends warnings to stderr so stdout stays parseable', async () => {
    const { stdout, stderr } = await cli([fixture('mixed-rates.edf'), '--info']);
    assert.match(stderr, /different sampling rates/);
    assert.ok(!stdout.includes('warning:'), 'warnings must not contaminate stdout');
  });

  it('uses real EDF+D timing when resolving windows and estimates', async () => {
    const { code, stdout } = await cli([
      fixture('discontinuous.edf'),
      '--info',
      '--start',
      '5s',
    ]);
    assert.equal(code, 0);
    assert.match(stdout, /Time span\s+11s/);
    assert.match(stdout, /Would write 10 rows/);
  });

  it('sees the marker a conversion would complain about', async () => {
    /*
      `--info` reads the annotation channel for a file that claims to be EDF+ — the whole of
      it for a discontinuous one, the first records of a continuous one — and for nothing
      else. MISSING_EDF_PLUS_MARKER is about a file that claims neither: an annotation channel
      whose timekeeping puts the records at a non-zero instant, in a file with no marker, so
      the samples are timed from zero and the events keep their own onsets and the two CSVs
      come out on clocks the origin apart.

      Which is the one file the read was skipped for. The conversion warned that signals.csv
      and annotations.csv would be a thousand seconds apart; `--info` — the command you run
      first, on purpose, to find out what a conversion would say — printed the channel table
      and nothing else. `--info --strict` exited 0 on it.
    */
    const dir = await mkdtemp(path.join(tmpdir(), 'edf2csv-nomarker-'));
    temporaries.push(dir);
    const { writeEdf, buildTal } = await import('./fixtures/edf-writer.mjs');
    const unmarked = path.join(dir, 'unmarked.edf');
    writeEdf({
      path: unmarked,
      reserved: '',
      numRecords: 3,
      recordDuration: 1,
      signals: [
        { label: 'ch1', dimension: 'uV', physMin: -100, physMax: 100, digMin: -1000,
          digMax: 1000, samplesPerRecord: 4, gen: (r, s) => r * 4 + s },
        { label: 'EDF Annotations', dimension: '', physMin: -1, physMax: 1, digMin: -32768,
          digMax: 32767, samplesPerRecord: 30, annotations: true },
      ],
      talsForRecord: (record) => buildTal(1000 + record, record === 0
        ? [{ onset: 1000.5, duration: null, text: 'mark' }]
        : []),
    });

    const info = await cli([unmarked, '--info', '--json']);
    assert.equal(info.code, 0, info.stderr);
    const codes = JSON.parse(info.stdout).warnings.map((w) => w.code);
    assert.ok(codes.includes('MISSING_EDF_PLUS_MARKER'), `--info raised ${codes.join(', ') || 'nothing'}`);

    // The same words the conversion uses, since it is the same recording being described.
    const converted = await cli([unmarked, '--out', path.join(dir, 'out'), '--json', '--quiet']);
    const said = (text) => JSON.parse(text).warnings.find((w) => w.code === 'MISSING_EDF_PLUS_MARKER');
    assert.equal(said(info.stdout).message, said(converted.stdout).message);
    assert.match(said(info.stdout).message, /disagree by 1000s/u);

    // And it is still exit 1 under --strict, in the mode that never converts anything.
    const strict = await cli([unmarked, '--info', '--strict']);
    assert.equal(strict.code, 1, 'a warning under --info --strict is still a warning');

    // A plain EDF with no annotation channel is untouched: nothing to read, nothing to say.
    const plain = await cli([fixture('tiny.edf'), '--info', '--json']);
    assert.deepEqual(JSON.parse(plain.stdout).warnings, []);
  });

  it('does not blame gaps for a span its records overlap into', async () => {
    /*
      `Time span` is printed whenever the span and the duration disagree, and the parenthetical
      said "includes discontinuities" whichever way they disagreed. A span LONGER than the
      duration is the gap case the line was written for. A span SHORTER than it cannot be a
      gap at all — it is records that overlap, which is what a device does when it re-sends a
      buffer, and which this tool warns about two lines further down:

          Duration   3s  (3 records of 1s)
          Time span  2s  (includes discontinuities)
          warning: 2 data records start before the record before them ends...

      A recording covering less time than its own records account for, blamed on gaps it does
      not have, directly above the warning saying what it really has.
    */
    const overlapping = await cli([fixture('records-overlapping.edf'), '--info']);
    assert.equal(overlapping.code, 0, overlapping.stderr);
    assert.match(overlapping.stdout, /Duration\s+3s/u);
    assert.match(overlapping.stdout, /Time span\s+2s\s+\(records overlap in time\)/u);
    assert.ok(
      !/Time span[^\n]*discontinuities/u.test(overlapping.stdout),
      'a span shorter than the duration is not a gap',
    );
    assert.match(overlapping.stderr, /records start before the record before them ends/u);

    // And the gap case keeps the words it had, on the file the documentation quotes.
    const gapped = await cli([fixture('discontinuous.edf'), '--info']);
    assert.match(gapped.stdout, /Time span\s+11s\s+\(includes discontinuities\)/u);
  });

  it('refuses a start at the end, whatever the record duration multiplies out to', async () => {
    /*
      The guard compares `--start` against `recordCount * recordDuration`, and with a
      fractional duration that product is not the number it prints as: 6003 records of 0.1s is
      600.3000000000001. So `--start 600.3` on a recording `--info` calls "10m 0.3s" slipped
      past by a hair, converted nothing and exited 0 with a signals.csv holding its header —
      the empty conversion this error exists to prevent, and which `--start 2` on a
      whole-second recording is refused for.
    */
    const dir = await mkdtemp(path.join(tmpdir(), 'edf2csv-endstart-'));
    temporaries.push(dir);
    const { writeEdf } = await import('./fixtures/edf-writer.mjs');
    const recording = path.join(dir, 'tenmin.edf');
    writeEdf({
      path: recording, numRecords: 6003, recordDuration: 0.1,
      signals: [{ label: 'EEG', dimension: 'uV', physMin: -250, physMax: 250, digMin: -2048,
        digMax: 2047, samplesPerRecord: 10, gen: (r, s) => ((r * 10 + s) % 400) - 200 }],
    });

    // Not vacuous: the arithmetic really does overshoot.
    assert.ok(6003 * 0.1 > 600.3, 'the product no longer overshoots, so this proves nothing');

    const atEnd = await cli([recording, '--start', '600.3', '--out', path.join(dir, 'a')]);
    assert.equal(atEnd.code, 2, atEnd.stderr);
    assert.match(atEnd.stderr, /is at or past the end of this 10m 0\.3s recording/u, atEnd.stderr);

    // And a start genuinely inside it still converts, so the epsilon has not eaten a window.
    const inside = path.join(dir, 'b');
    const ok = await cli([recording, '--start', '600.2', '--out', inside, '--quiet']);
    assert.equal(ok.code, 0, ok.stderr);
    const rows = (await readFile(path.join(inside, 'signals.csv'), 'utf8')).trimEnd().split('\n');
    assert.equal(rows.length - 1, 10, 'the last record is one tenth of a second of samples');
  });

  it('prints channel advice that works, on every branch of it', async () => {
    /*
      NONPRINTABLE_LABEL's hint tells you how to reach a channel whose header text you cannot
      type — so a hint whose command fails is worse than no hint. The middle branch quoted the
      label back, which is right until the label is empty: an unlabelled channel with a
      control byte in its unit got `--channels ""`, and that exits 2 with "--channels was given
      but lists no channel names".

      A comma in the label is the same failure with nothing to hint that it is one. `--channels`
      splits its argument on every comma, so `--channels "EEG Fpz-Cz, ref"` asks for two
      channels, neither of which exists, and exits 2 naming half of a label the file does have.
      The three cases here were blank, typeable and untypeable; a label that is perfectly
      typeable and still unusable as a term was the gap.

      Checked by running what the hint says rather than by matching it, which is the only way
      this kind of claim stays true.
    */
    const dir = await mkdtemp(path.join(tmpdir(), 'edf2csv-hintrun-'));
    temporaries.push(dir);
    const { writeEdf } = await import('./fixtures/edf-writer.mjs');
    const BEL = String.fromCharCode(7);
    const base = { physMin: -1, physMax: 1, digMin: -1, digMax: 1, samplesPerRecord: 2, gen: () => 0 };

    const cases = [
      // No label at all: only the position can reach it.
      ['blank', [{ label: '', dimension: `u${BEL}V`, ...base }]],
      // A label that can be typed: the hint may quote it.
      ['named', [{ label: 'EEG', dimension: `u${BEL}V`, ...base }]],
      // A label that cannot: the position again.
      ['noisy', [{ label: `EEG${BEL}`, dimension: 'uV', ...base }]],
      // Typeable, and still not usable as a term, because --channels splits on the comma.
      ['comma', [{ label: 'EEG Fpz-Cz, ref', dimension: `u${BEL}V`, ...base }]],
    ];
    for (const [name, signals] of cases) {
      const recording = path.join(dir, `${name}.edf`);
      writeEdf({ path: recording, numRecords: 1, recordDuration: 1, signals });

      const info = await cli([recording, '--info']);
      const hint = info.stderr.split('\n').find((line) => line.includes('--channels'));
      assert.ok(hint, `${name}: no --channels advice was given:\n${info.stderr}`);

      const quoted = /--channels "([^"]*)"/u.exec(hint);
      assert.ok(quoted, `${name}: the advice names no argument: ${hint}`);

      const ran = await cli([recording, '--channels', quoted[1], '--out', path.join(dir, `o-${name}`), '--quiet']);
      assert.equal(ran.code, 0, `${name}: the advice "${quoted[1]}" exits ${ran.code}:\n${ran.stderr}`);
      const header = await readFile(path.join(dir, `o-${name}`, 'signals.csv'), 'utf8');
      // Split on the commas that separate columns rather than on every comma: a label holding
      // one is quoted in the header, and counting its comma as a column boundary would read
      // the very case this was added for as two columns and pass on the wrong grounds.
      const columns = header.split('\n')[0].match(/(?:"[^"]*"|[^,])+/gu) ?? [];
      assert.equal(columns.length, 2, `${name}: it selected nothing`);
    }
  });

  it('treats a stray space the same way whichever option carries it', async () => {
    /*
      A value that reaches the tool with space around it is ordinary — `--jobs "$(cat n)"`,
      a copied argument, a shell variable holding a trailing newline. Four options took four
      views of one.

      `--start` and `--decimals` trimmed it and, when the value was wrong anyway, quoted back
      what was typed. `--layout` did not trim at all, so ` long` was refused for a character
      nobody wrote. And `--jobs` trimmed and then quoted the remains, which is the worst of the
      three: `--jobs " x"` reported `got "x"` and `--jobs " "` reported `got ""` — the second
      reading as though no value had been given, when the value is the whole reason it failed.

      The quotation marks are there to show where a value begins and ends. Trimming before
      printing them takes that away exactly where it is needed.
    */
    const recording = fixture('tiny.edf');

    // Accepted, once trimmed: the same answer as the value with no space on it.
    for (const [flag, padded] of [
      ['--jobs', ' 2 '], ['--layout', ' long'], ['--decimals', ' 3 '], ['--start', ' 1 '],
    ]) {
      const spaced = await cli([recording, '--info', flag, padded]);
      const plain = await cli([recording, '--info', flag, padded.trim()]);
      assert.equal(spaced.code, 0, `${flag} "${padded}": ${spaced.stderr}`);
      assert.equal(spaced.stdout, plain.stdout, `${flag} "${padded}" differs from the trimmed form`);
    }

    // Refused, quoting the value as given — spaces included, since they are the reason.
    for (const [flag, given] of [
      ['--jobs', ' x'], ['--jobs', ' '], ['--layout', ' tall'], ['--decimals', ' x '],
      ['--start', ' x '],
    ]) {
      const refused = await cli([recording, '--info', flag, given]);
      assert.equal(refused.code, 2, `${flag} "${given}" was accepted: ${refused.stderr}`);
      assert.ok(
        refused.stderr.includes(`"${given}"`),
        `${flag} "${given}" is quoted back without its spaces: ${refused.stderr.split('\n')[0]}`,
      );
    }
  });

  it('does not answer --info with an instruction to run --info', async () => {
    /*
      `--info` takes `--channels` — it is how a selection is checked before converting with
      it — and a term matching nothing is refused there exactly as in a conversion. So the
      refusal handed back the command that had just printed it:

          $ edf2csv rec.edf --info --channels nope
          error: No channel named "nope".
                 Run with --info to list the channels in this file.

      The listing is what `--info` does. What stopped it was the `--channels` beside it, and
      the advice never mentioned that.
    */
    for (const mode of [[], ['--info']]) {
      const { code, stderr } = await cli([fixture('tiny.edf'), ...mode, '--channels', 'nope']);
      assert.equal(code, 2, `${mode.join(' ')}: ${stderr}`);
      assert.match(
        stderr,
        /Run with --info and no --channels to list the channels in this file\./u,
        `${mode.join(' ')}: ${stderr}`,
      );
    }
    // The command it names really does list them, on the file it was refused for.
    const listing = await cli([fixture('tiny.edf'), '--info']);
    assert.equal(listing.code, 0, listing.stderr);
    assert.match(listing.stdout, /COLUMN\s+LABEL/u, listing.stdout);
  });

  it('sends no --info reader back to --info, whichever warning it raised', async () => {
    /*
      0.8.42 fixed the channel refusal that answered `--info` with `--info`. Two hints were
      left, and both are reachable the same way — `--info` builds the plan, and since 0.7.84
      raises the warning about a signal file that will not be written:

          $ edf2csv discontinuous.edf --info --start 4s --end 4.2s
          warning: No samples fall inside the requested window ...
                   ... Run with --info to see where the records actually sit.

          $ edf2csv single-rate-empty-channel.edf --info --channels unused
          warning: No signal file is written ...
                   channels.csv still describes them. Run with --info to see which
                   channels do carry samples.

      The second sentence was also false in this mode: `--info` writes no channels.csv.

      Swept over the pairs that reach them rather than asserted twice, and flattened, because
      the phrase wraps across the seven-space indent and "Run with" can end a line.
    */
    const reaching = [
      ['discontinuous.edf', ['--start', '4s', '--end', '4.2s']],
      ['discontinuous.edf', ['--start', '2s', '--end', '10s']],
      ['single-rate-empty-channel.edf', ['--channels', 'unused']],
      ['tiny.edf', ['--start', '0.31s', '--end', '0.39s']],
      ['annotations-only.edf', []],
      ['mixed-rates.edf', []],
    ];
    for (const [name, extra] of reaching) {
      const { code, stdout, stderr } = await cli([fixture(name), '--info', ...extra]);
      assert.equal(code, 0, `${name} ${extra.join(' ')}: ${stderr}`);
      const said = `${stdout}${stderr}`.replace(/\s+/gu, ' ');
      assert.doesNotMatch(said, /Run with --info/u, `${name} ${extra.join(' ')}: ${said}`);
    }

    // And the replacements say something a reader of either mode can act on.
    const gap = await cli([fixture('discontinuous.edf'), '--info', '--start', '4s', '--end', '4.2s']);
    assert.match(
      gap.stderr.replace(/\s+/gu, ' '),
      /Convert without --start and --end and read time_s/u,
      gap.stderr,
    );
    const empty = await cli([fixture('single-rate-empty-channel.edf'), '--info', '--channels', 'unused']);
    assert.match(
      empty.stderr.replace(/\s+/gu, ' '),
      /every channel's samples per record is in the channel table --info prints/u,
      empty.stderr,
    );
  });

  it('answers for the annotation channel by name rather than denying it exists', async () => {
    /*
      `EDF Annotations` is the label the specification reserves, --info counts it on the
      "Channels" line, and it is the first channel name anyone reading about EDF+ meets. Asking
      for it got:

          error: No channel named "EDF Annotations".
                 Run with --info to list the channels in this file.

      Both halves wrong for the same reason. The file does have a channel with that name, and
      the table --info prints does not list it either — so a reader who follows the advice comes
      back to the same message with nothing new. The thing they were after is already on disk:
      any conversion of a file with this channel writes annotations.csv out of it.

      A recording with no annotation channel keeps the old message, because for that file the
      old message is true.
    */
    const dir = await mkdtemp(path.join(tmpdir(), 'edf2csv-annotch-'));
    temporaries.push(dir);

    for (const [recording, label] of [
      [fixture('annotations.edf'), 'EDF Annotations'],
      [fixture('biosemi-plus.bdf'), 'BDF Annotations'],
      // Case-insensitively, like every other term.
      [fixture('annotations.edf'), 'edf annotations'],
      /*
        And near it, which is the shape somebody who has read about EDF+ actually types.

        The exact spelling got the whole explanation and one character off got "No channel
        named "EDF Annotation". Run with --info to list the channels in this file" — the
        sentence this test exists to say is false about the file, and the pointer at a table
        that does not list the channel either. The other format's prefix and the bare noun are
        the same miss again.
      */
      [fixture('annotations.edf'), 'EDF Annotation'],
      [fixture('annotations.edf'), 'annotations'],
      [fixture('biosemi-plus.bdf'), 'EDF Annotations'],
    ]) {
      const asked = await cli([recording, '--info', '--channels', label]);
      assert.equal(asked.code, 2, asked.stderr);
      assert.match(asked.stderr, /annotation channel, not a signal|annotation channel "/u, asked.stderr);
      assert.match(asked.stderr, /--annotations-only/u, asked.stderr);
      assert.match(asked.stderr, /"(EDF|BDF) annotations?"/iu, asked.stderr);
    }

    // A near miss names the label the file carries, not the one that was typed, so what to
    // look for is on the screen.
    const near = await cli([fixture('biosemi-plus.bdf'), '--info', '--channels', 'EDF Annotations']);
    assert.match(near.stderr, /annotation channel "BDF Annotations"/u, near.stderr);

    /*
      And by position, which denied the channel existed at all.

      The annotation channel is filtered out of the signal list and keeps its index in the
      file — which is what `signal_index` in channels.csv is documented as, "counting the
      annotation channel if present", and what `#N` addresses. So on an ordinary EDF+
      recording of one signal:

          $ edf2csv rec.edf --channels "#1"
          error: No channel at position #1.
                 This file has one signal channel, at #0.

      #1 is where `EDF Annotations` sits. One tool, two answers to one question, and the
      answer that denied the channel existed is the one reached by a reader who looked its
      position up in channels.csv.
    */
    for (const [recording, position] of [
      [fixture('annotations.edf'), '#1'],
      [fixture('biosemi-plus.bdf'), '#1'],
      // Both of them, on a file carrying two.
      [fixture('two-annotation-channels.edf'), '#1'],
      [fixture('two-annotation-channels.edf'), '#2'],
    ]) {
      const asked = await cli([recording, '--info', '--channels', position]);
      assert.equal(asked.code, 2, asked.stderr);
      const flat = asked.stderr.replace(/\s+/gu, ' ');
      assert.match(flat, new RegExp(`^error: ${position} is this recording's annotation channel`, 'u'), flat);
      assert.match(flat, /"(EDF|BDF) Annotations"/u, flat);
      assert.match(flat, /--annotations-only/u, flat);
      assert.doesNotMatch(flat, /No channel at position/u, flat);
    }

    // A position that is nobody's still says so, in the words written for that file's shape.
    const absent = await cli([fixture('annotations.edf'), '--info', '--channels', '#2']);
    assert.match(absent.stderr, /No channel at position #2\./u, absent.stderr);
    /*
      And on a recording with no signal channels at all, every position is the annotation
      channel — so the fact worth having is the one that answers every position at once, which
      is the sentence 0.7.x wrote for exactly that file.
    */
    for (const position of ['#0', '#1']) {
      const noSignals = await cli([fixture('annotations-only.edf'), '--info', '--channels', position]);
      assert.match(noSignals.stderr, /This file has no signal channels/u, noSignals.stderr);
    }

    /*
      A signal that is close always wins: the annotation channel is the answer only when no
      column is, and by the same distance rule the suggestion itself uses.
    */
    const typo = await cli([fixture('mixed-rates.edf'), '--info', '--channels', 'ECQ']);
    assert.match(typo.stderr, /No channel named "ECQ"\. Did you mean "ECG"\?/u, typo.stderr);

    // And the advice works: that flag on that file writes the events it was after.
    const out = path.join(dir, 'events');
    const ran = await cli([fixture('annotations.edf'), '--annotations-only', '--out', out, '--quiet']);
    assert.equal(ran.code, 0, ran.stderr);
    const events = await readFile(path.join(out, 'annotations.csv'), 'utf8');
    assert.equal(events.trimEnd().split('\n').length, 4, events);

    // A file with no annotation channel is a file with no channel by that name.
    const plain = await cli([fixture('tiny.edf'), '--info', '--channels', 'EDF Annotations']);
    assert.equal(plain.code, 2, plain.stderr);
    assert.match(plain.stderr, /No channel named "EDF Annotations"/u, plain.stderr);
  });

  it('agrees with itself about number when the count is one', async () => {
    /*
      Every one of these was written `${n} records`, which is right until the file has one of
      them — and a one-record recording and a one-byte tail are both ordinary. `--info` opened
      with "Duration 1s  (1 records of 1s)" and a truncated file warned that "1 bytes after the
      last complete data record were ignored", on the two lines a reader looks at first.

      Checked by pattern rather than by listing the sentences, so a message added later that
      counts something is covered without anyone remembering to add it here.
    */
    const dir = await mkdtemp(path.join(tmpdir(), 'edf2csv-plural-'));
    temporaries.push(dir);
    const { writeEdf } = await import('./fixtures/edf-writer.mjs');
    const { appendFileSync } = await import('node:fs');
    const channel = {
      label: 'ch', dimension: 'uV', physMin: -100, physMax: 100, digMin: -1000, digMax: 1000,
      samplesPerRecord: 4, gen: () => 1,
    };

    // One record, and one stray byte after it, so both counts land on one at once.
    const one = path.join(dir, 'one.edf');
    writeEdf({ path: one, numRecords: 1, recordDuration: 1, signals: [channel] });
    appendFileSync(one, Buffer.from([0]));

    // And one record where the header promised five, for the mismatch wording.
    const short = path.join(dir, 'short.edf');
    writeEdf({ path: short, numRecords: 5, recordDuration: 1, truncateRecords: 1, signals: [channel] });

    /*
      Every mode that prints a count, not just the two that happened to be tried.

      This family has surfaced three times. 0.5.74 fixed the header lines and checked only
      whole-recording conversions, so the estimate line and the written-files table were never
      seen at one — a window narrow enough to select a single sample is what produces that,
      and both read "1 rows" until 0.5.78. 0.5.78 added the window and still never ran
      `--stdout`, whose summary read "Wrote 1 rows to stdout." until 0.5.80. A count that is
      never one in the run is a count this cannot check, so the modes are enumerated here
      rather than sampled.
    */
    const narrow = ['--start', '1.9', '--end', '2.0'];
    const runs = [
      [one, [], []],
      [short, [], []],
      [fixture('tiny.edf'), narrow, []],
      [fixture('tiny.edf'), narrow, ['--gzip']],
      [fixture('tiny.edf'), narrow, ['--layout', 'long']],
      [fixture('annotations.edf'), [], ['--annotations-only']],
    ];
    for (const [recording, window, mode] of runs) {
      const info = await cli([recording, '--info', ...window, ...mode]);
      const converted = await cli([recording, '--out', await outDir(), '--quiet', ...window, ...mode]);
      const loud = await cli([recording, '--out', await outDir(), ...window, ...mode]);
      // --stdout has its own summary line, and prints no directory table.
      const streamed = mode.includes('--annotations-only')
        ? { stdout: '', stderr: '' }
        : await cli([recording, '--stdout', ...window, ...mode]);
      const text = [info.stdout, info.stderr, converted.stderr, loud.stdout, loud.stderr,
        streamed.stderr].join('\n');
      const wrong = [...text.matchAll(/\b1 ([a-z]+s)\b/gu)]
        .map((m) => m[1])
        // "is"/"was"/"has" are verbs, and a word may simply end in s.
        .filter((word) => !['is', 'was', 'has', 'less', 'this', 'its'].includes(word));
      assert.deepEqual(wrong, [], `${path.basename(recording)} counts one of something plural:\n${text}`);
    }

    // Not vacuous: the windowed run really does estimate, write and stream exactly one row.
    const single = await cli([fixture('tiny.edf'), '--info', ...narrow]);
    assert.match(single.stdout, /Would write 1 row,/u, single.stdout);
    const piped = await cli([fixture('tiny.edf'), '--stdout', ...narrow]);
    assert.match(piped.stderr, /Wrote 1 row to stdout\./u, piped.stderr);

    // A folder holding one recording, whose closing line said "Converted 1 of 1 recordings".
    const { mkdir, copyFile } = await import('node:fs/promises');
    await mkdir(path.join(dir, 'batch'));
    await copyFile(fixture('tiny.edf'), path.join(dir, 'batch', 'a.edf'));
    const batch = await cli([path.join(dir, 'batch'), '--out', await outDir()]);
    assert.match(batch.stderr, /Converted 1 of 1 recording\./u, batch.stderr);

    // Above one the plural is still there, or the fix would have gone the other way.
    const many = await cli([fixture('tiny.edf'), '--info']);
    assert.match(many.stdout, /\(2 records of 1s\)/u, many.stdout);
    const truncated = await cli([fixture('truncated.edf'), '--info']);
    assert.match(truncated.stderr, /Only the 4 records that are present can be converted/u, truncated.stderr);
  });

  it('previews what --stdout would do, instead of describing files it never writes', async () => {
    /*
      `--info --stdout` on a three-rate recording predicted "Would write 1,155 rows, roughly
      22.2 KB" and said the channels "are written to one file per rate" — for a command that
      refuses to run, writes nothing and names no file. --info exists to say what a conversion
      will do, and refusing is one of the things it does.

      A warning rather than a refusal, for the reason 0.5.51 gives about the destination
      guards: --info writes nothing, so a rule about the output has no business stopping it
      from describing the recording. The conversion's own guard supplies the words, so there
      is one wording rather than two that can drift.
    */
    const preview = await cli([fixture('mixed-rates.edf'), '--info', '--stdout']);
    assert.equal(preview.code, 0, preview.stderr);
    assert.match(preview.stderr, /--stdout would refuse this run/u, preview.stderr);
    assert.ok(preview.stdout.includes('EEG Fpz-Cz'), 'and it still describes the recording');

    /*
      Including the estimate, which is the line the paragraph about it contradicted. It read
      "Would write 1,155 rows, roughly 22.2 KB." directly under "more than --stdout can
      write", for a run that exits 1 having written nothing. The figures are still the answer
      to a question worth asking — they are what converting into a directory would write —
      so the subject is corrected rather than the line removed, as it was at 0.4.51 for
      --annotations-only.
    */
    // Read with the wrapping taken out, since these are sentences the report re-flows.
    const unwrapped = (text) => text.replace(/\s+/gu, ' ');
    assert.doesNotMatch(unwrapped(preview.stdout), /(?:^| )Would write /u, preview.stdout);
    assert.match(unwrapped(preview.stdout), /--stdout writes none of them\./u, preview.stdout);
    // And the numbers are still there, unchanged from the conversion the report describes.
    const intoDir = await cli([fixture('mixed-rates.edf'), '--info']);
    const rows = /Would write ([\d,]+ rows, roughly [^.;]+)/u.exec(unwrapped(intoDir.stdout));
    assert.ok(rows, intoDir.stdout);
    assert.ok(
      unwrapped(preview.stdout).includes(rows[1]),
      `${rows[1]} is gone from ${preview.stdout}`,
    );

    // The words are the conversion's, so the two cannot drift apart.
    const refused = await cli([fixture('mixed-rates.edf'), '--stdout']);
    assert.equal(refused.code, 2, refused.stderr);
    const detail = /needs exactly one table[^\n]*/u.exec(refused.stderr);
    assert.ok(detail, refused.stderr);
    assert.ok(preview.stderr.includes(detail[0]), `preview: ${preview.stderr}`);

    // It reaches --json too, which is what a script surveying a directory reads.
    const asJson = JSON.parse((await cli([fixture('mixed-rates.edf'), '--info', '--stdout', '--json'])).stdout);
    assert.ok(
      asJson.warnings.some((w) => w.code === 'STDOUT_UNSUPPORTED'),
      JSON.stringify(asJson.warnings),
    );

    // Quiet when --stdout would work: one rate, and the long layout that lifts the rule.
    for (const args of [
      [fixture('tiny.edf'), '--info', '--stdout'],
      [fixture('mixed-rates.edf'), '--info', '--stdout', '--layout', 'long'],
    ]) {
      const fine = await cli(args);
      assert.equal(fine.code, 0, fine.stderr);
      assert.doesNotMatch(fine.stderr, /would refuse/u, `${args.join(' ')}: ${fine.stderr}`);
    }

    // And without --stdout nothing changes.
    const plain = await cli([fixture('mixed-rates.edf'), '--info']);
    assert.doesNotMatch(plain.stderr, /would refuse/u, plain.stderr);

    /*
      And a batch, where how many recordings there are is a fact about the input exactly as
      the rate count is. This guard refused it outright — "error: --stdout writes a single
      CSV, so it cannot take 40 recordings", and nothing about the forty — in the mode whose
      purpose is surveying a folder before converting it. Under --json it stays a refusal:
      that mode keeps every warning inside the document and emits one per recording, so a
      sentence about how many there are has nowhere to go.
    */
    const folder = await mkdtemp(path.join(tmpdir(), 'edf2csv-batch-preview-'));
    temporaries.push(folder);
    for (const name of ['tiny.edf', 'mixed-rates.edf']) {
      await copyFile(fixture(name), path.join(folder, name));
    }
    const surveyed = await cli([folder, '--info', '--stdout']);
    assert.equal(surveyed.code, 0, surveyed.stderr);
    assert.match(surveyed.stderr, /--stdout would refuse this run: it writes a single CSV/u, surveyed.stderr);
    assert.match(surveyed.stderr, /cannot take 2 recordings/u, surveyed.stderr);
    assert.equal(
      (surveyed.stdout.match(/^File /gmu) ?? []).length,
      2,
      `and it described both: ${surveyed.stdout}`,
    );
    /*
      And every one of those reports says the run is refused, rather than going back to
      predicting a stream. tiny.edf is single-rate, so `--stdout` would take it on its own and
      `stdoutRefusal` says nothing about it — the count is what refuses this run, which is a
      fact `showInfo` has and that guard does not. Both estimates named the conversion that
      does write the rows, which for a single-rate recording has no paragraph above it to
      refer back to.
    */
    const estimates = surveyed.stdout.replace(/\s+/gu, ' ').match(/[A-Za-z ]*would write [^;.]*/gu) ?? [];
    assert.equal(estimates.length, 2, surveyed.stdout);
    for (const line of estimates) {
      assert.match(
        line.trim(),
        /^(?:That conversion|Converting into a directory) would write/u,
        line,
      );
    }
    assert.equal(
      (surveyed.stdout.replace(/\s+/gu, ' ').match(/--stdout writes none of them/gu) ?? []).length,
      2,
      surveyed.stdout,
    );
    // Still a refusal without --info, and under --json, which has nowhere to put it.
    for (const args of [[folder, '--stdout'], [folder, '--info', '--stdout', '--json']]) {
      const refused = await cli(args);
      assert.equal(refused.code, 2, `${args.join(' ')}: ${refused.stderr}`);
      assert.match(refused.stderr, /^error: --stdout writes a single CSV/u, refused.stderr);
    }

    /*
      And --strict counts it, as it counts the three refusals --info already previewed. This
      was written straight to stderr rather than through the tally, so
      `edf2csv ./study --info --strict --stdout` exited 0 over a run that cannot happen while
      the same preview for a single mixed-rate recording exited 1. Both recordings here are
      quiet ones, so the batch refusal is the only warning there is to count.
    */
    const quiet = await mkdtemp(path.join(tmpdir(), 'edf2csv-batch-quiet-'));
    temporaries.push(quiet);
    for (const name of ['tiny.edf', 'annotations.edf']) {
      await copyFile(fixture(name), path.join(quiet, name));
    }
    assert.equal((await cli([quiet, '--info', '--strict'])).code, 0, 'the recordings are quiet');
    const strictly = await cli([quiet, '--info', '--strict', '--stdout']);
    assert.equal(strictly.code, 1, strictly.stderr);
    assert.match(strictly.stderr, /--strict: 1 warning raised/u, strictly.stderr);

    /*
      And the advice is the refusal's own, which has two shapes: a folder, whose contents are
      not known until they are walked, and several recordings named on the command line. The
      preview gave the second to both, so a folder holding one recording was told to "convert
      them to directories instead" where the refusal names the recording to type in place of
      the folder.
    */
    const single = await mkdtemp(path.join(tmpdir(), 'edf2csv-batch-one-'));
    temporaries.push(single);
    await copyFile(fixture('tiny.edf'), path.join(single, 'tiny.edf'));
    const alone = await cli([single, '--info', '--stdout']);
    assert.equal(alone.code, 0, alone.stderr);
    const flat = alone.stderr.replace(/\s+/gu, ' ');
    assert.match(flat, /a folder is converted as a batch even when it holds one recording/u, flat);
    assert.match(flat, /Name the recording itself/u, flat);
    assert.doesNotMatch(flat, /run edf2csv once per file/u, flat);
    // Word for word the refusal's, which is what keeps the two from drifting.
    const asError = await cli([single, '--stdout']);
    assert.equal(asError.code, 2, asError.stderr);
    for (const piece of ['a folder is converted as a batch even when it holds one recording', 'Name the recording itself']) {
      assert.ok(asError.stderr.replace(/\s+/gu, ' ').includes(piece), `${piece}: ${asError.stderr}`);
    }

    /*
      Nor does it describe the events, which a --stdout run writes nowhere.

      The two functions raising the warnings about what an annotation's duration and
      description carry are called from the branch that writes into a directory, so a real
      --stdout run raises none of them. --info called them whatever the destination was, and
      so previewed a command by reporting warnings it does not raise — each ending in the
      annotations.csv that run does not write, or, under --gzip, in an annotations.csv.gz no
      run of this tool writes to a stream. --info --strict failed over them too.
    */
    const dir = await mkdtemp(path.join(tmpdir(), 'edf2csv-stream-events-'));
    temporaries.push(dir);
    const { writeEdf, buildTal } = await import('./fixtures/edf-writer.mjs');
    const scored = path.join(dir, 'scored.edf');
    writeEdf({
      path: scored,
      reserved: 'EDF+D',
      numRecords: 2,
      recordDuration: 1,
      signals: [
        { label: 'ch1', dimension: 'uV', physMin: -100, physMax: 100, digMin: -2048,
          digMax: 2047, samplesPerRecord: 2, gen: () => 1 },
        { label: 'EDF Annotations', dimension: '', physMin: -1, physMax: 1, digMin: -32768,
          digMax: 32767, samplesPerRecord: 60, annotations: true },
      ],
      talsForRecord: (r) => buildTal(r, [{ onset: r + 0.5, text: '=HYPERLINK("http://x","W")' }]),
    });
    const intoDirectory = await cli([scored, '--info']);
    assert.match(intoDirectory.stderr, /descriptions starting with =/u, intoDirectory.stderr);
    for (const args of [[scored, '--info', '--stdout'], [scored, '--info', '--stdout', '--gzip'],
      [scored, '--stdout']]) {
      const streamed = await cli(args);
      assert.equal(streamed.code, 0, streamed.stderr);
      assert.doesNotMatch(
        streamed.stderr,
        /annotations\.csv/u,
        `${args.join(' ')}: ${streamed.stderr}`,
      );
    }
  });

  it('says where a recording starts when that is not zero', async (t) => {
    /*
      0.4.9 made the first record's timekeeping TAL the point a recording is timed from, so a
      file whose TALs start at +1000 writes `time_s` from 1000.000 and takes `--start` and
      `--end` on that clock. The report said "Duration 3s" and nothing else, which reads as 0
      to 3 — and `--start 0 --end 1` then selected nothing and answered "The window is inside
      the recording but lands where there is no data ... Run with --info to see where the
      records actually sit", pointing at the one report that did not say.

      The number was already in `plan.range` and already governed the estimate printed below
      it; it was simply never shown.
    */
    const dir = await mkdtemp(path.join(tmpdir(), 'edf2csv-origin-'));
    temporaries.push(dir);
    const { writeEdf } = await import('./fixtures/edf-writer.mjs');
    const T = String.fromCharCode(0x14);
    const Z = String.fromCharCode(0x00);
    const shifted = path.join(dir, 'origin.edf');
    writeEdf({
      path: shifted,
      reserved: 'EDF+C',
      numRecords: 3,
      recordDuration: 1,
      talsForRecord: (record) => `+${1000 + record}${T}${T}${Z}`,
      signals: [
        { label: 'EEG', dimension: 'uV', physMin: -100, physMax: 100, digMin: -2048,
          digMax: 2047, samplesPerRecord: 4, gen: (r, s) => r * 4 + s },
        { label: 'EDF Annotations', dimension: '', physMin: -1, physMax: 1, digMin: -32768,
          digMax: 32767, samplesPerRecord: 60, annotations: true },
      ],
    });

    const info = await cli([shifted, '--info']);
    assert.equal(info.code, 0, info.stderr);
    assert.match(info.stdout, /Timed from 1000\.000s/u, info.stdout);

    // In seconds because the number is meant to be typed back in: this is the value that
    // makes --start select something, and the report is where you go to find it.
    const converted = await cli([shifted, '--out', path.join(dir, 'out'), '--start', '1000',
      '--end', '1001', '--quiet']);
    assert.equal(converted.code, 0, converted.stderr);
    const rows = (await readFile(path.join(dir, 'out', 'signals.csv'), 'utf8')).trimEnd().split('\n');
    assert.equal(rows[1], '1000.000,0.0244', rows.slice(0, 3).join(' | '));

    // And the JSON carries it too, beside the two lengths that never said where they sit.
    const asJson = JSON.parse((await cli([shifted, '--info', '--json'])).stdout);
    assert.equal(asJson.first_sample_seconds, 1000);

    // A recording timed from zero — nearly all of them — gains no line and no noise.
    const ordinary = await cli([fixture('annotations.edf'), '--info']);
    assert.doesNotMatch(ordinary.stdout, /Timed from/u, ordinary.stdout);
    const ordinaryJson = JSON.parse((await cli([fixture('annotations.edf'), '--info', '--json'])).stdout);
    assert.equal(ordinaryJson.first_sample_seconds, 0);

    /*
      And the hint that sends a reader to that line says what its absence means. "--start and
      --end are read on the recording's own clock, which --info prints as `Timed from`" is the
      advice on the one warning about a window that selected no events — printed, on a
      recording timed from zero, over a report with no such line in it.
    */
    const missed = await cli([fixture('annotations.edf'), '--annotations-only', '--start', '2.9s',
      '--out', path.join(await outDir(), 'clock')]);
    const hint = missed.stderr.replace(/\s+/gu, ' ');
    assert.match(hint, /starts at 0s unless --info shows a "Timed from" line/u, missed.stderr);
    t.diagnostic(`origin reported as ${asJson.first_sample_seconds}s`);
  });

  it('suggests and offers only labels a shell hands back unchanged', async () => {
    /*
      The two places a label is printed as something to retype, both of which 0.7.18 left:

          error: "EEG "A1"_ch0" is a column name, not a channel name: ...
                 Use "#0" to select just this one, or "EEG "A1"" for every channel sharing
                 that label.

          error: No channel named "EEG "A2"". Did you mean "EEG "A1""?

      A shell collapses `"EEG "A1""` to `EEG A1`, which this rejects with the same suggestion,
      which collapses the same way. Following the advice is a loop.

      `$` and a backtick are the same failure without the visual warning: a shell expands both
      inside double quotes, so `--channels "EEG $ref"` arrives as `EEG ` and the label the
      message was about never reaches the tool at all.

      Double quotes stay wherever they survive, because they also show where the label begins
      and ends and every documented example is written that way — `"T8-P8"` and
      `"EEG Fpz-Cz"` are byte-for-byte what they were. What changes is the labels those
      quotes were never going to carry.

      Checked by pasting: each suggestion goes to /bin/sh exactly as printed, and a conversion
      of that channel has to come back. Matching the sentence would pass against the old form.

      Both places, which is the part this missed for twenty-six versions. It pasted the column-
      name branch and left the near-miss one — the second message quoted above — matched by
      nothing, and that is the branch a comma reaches: a label holding one can never be
      selected by name, since `--channels` splits on commas, so the offer has to be a position
      instead. Weaken the guard that decides it and the suggestion becomes `Did you mean
      "EEG,Fp1"?`, which survives a shell perfectly and is then split by the tool that printed
      it into two names it does not have — with the whole suite green.
    */
    const scratch = await mkdtemp(path.join(tmpdir(), 'edf2csv-typeable-'));
    temporaries.push(scratch);
    const { writeEdf } = await import('./fixtures/edf-writer.mjs');
    const base = { dimension: 'uV', physMin: -100, physMax: 100, digMin: -1000, digMax: 1000,
      samplesPerRecord: 2 };

    // Two channels sharing the label, so the column gains its `_ch` suffix and asking for the
    // column name reaches the branch that offers the label back.
    const labels = ['T8-P8', 'EEG Fpz-Cz', 'EEG "A1"', 'EEG $ref', "EEG 'A1'", 'EEG `ref`'];
    for (const [index, label] of labels.entries()) {
      const file = path.join(scratch, `label-${index}.edf`);
      writeEdf({
        path: file,
        numRecords: 1,
        recordDuration: 1,
        signals: [
          { label, ...base, gen: () => 100 },
          { label, ...base, gen: () => 200 },
        ],
      });

      const refused = await cli([file, '--out', await outDir(), '--channels', `${label}_ch0`]);
      assert.equal(refused.code, 2, `${label}: asking for the column name has to be refused`);
      // Flattened first: the message is wrapped, so a long label can be split over two
      // lines. Anchored on ", or " because "for this channel" earlier in the sentence
      // contains one.
      const flat = refused.stderr.replace(/\s+/gu, ' ');
      const offered = /, or (.+?) for every channel sharing/u.exec(flat);
      assert.ok(offered, `${label}: no label was offered back:\n${refused.stderr}`);

      // Paste it. The label reaching the tool has to be the one the message was about.
      const destination = path.join(scratch, `out-${index}`);
      const command =
        `${JSON.stringify(process.execPath)} ${JSON.stringify(CLI)} ${JSON.stringify(file)} ` +
        `--channels ${offered[1]} ` +
        `--out ${JSON.stringify(destination)} --quiet`;
      const pasted = await run('/bin/sh', ['-c', command]).then(() => 0, (error) => error.code);
      assert.equal(pasted, 0, `${label}: the offered command failed:\n  ${command}`);
      const header = (await readFile(path.join(destination, 'signals.csv'), 'utf8')).split('\n')[0];
      assert.ok(
        header.includes(label.replaceAll('"', '""')),
        `${label}: the offered command converted something else — ${header}`,
      );
    }

    /*
      The near-miss branch, on one signal per file so the offer is about the label rather than
      about a column. The term is the label with a character taken out of it, which is what a
      typo is, and for a label holding a comma it is the comma that goes — the term itself has
      to survive `--channels` splitting to reach the suggestion at all.
    */
    const mistyped = ['T8-P8', 'EEG "A1"', 'EEG $ref', "EEG 'A1'", 'EEG `ref`', 'EEG,Fp1'];
    for (const [index, label] of mistyped.entries()) {
      const file = path.join(scratch, `near-${index}.edf`);
      writeEdf({
        path: file,
        numRecords: 1,
        recordDuration: 1,
        signals: [{ label, ...base, gen: () => 300 }],
      });

      const term = label.includes(',') ? label.replace(',', '') : label.slice(0, -1);
      const refused = await cli([file, '--out', await outDir(), '--channels', term]);
      assert.equal(refused.code, 2, `${label}: "${term}" has to be refused`);
      const offered = /Did you mean (.+?)\?/u.exec(refused.stderr.replace(/\s+/gu, ' '));
      assert.ok(offered, `${label}: nothing was offered for "${term}":\n${refused.stderr}`);

      const destination = path.join(scratch, `near-out-${index}`);
      const command =
        `${JSON.stringify(process.execPath)} ${JSON.stringify(CLI)} ${JSON.stringify(file)} ` +
        `--channels ${offered[1]} ` +
        `--out ${JSON.stringify(destination)} --quiet`;
      const pasted = await run('/bin/sh', ['-c', command]).then(() => 0, (error) => error.code);
      assert.equal(pasted, 0, `${label}: the offered command failed:\n  ${command}`);
      const header = (await readFile(path.join(destination, 'signals.csv'), 'utf8')).split('\n')[0];
      assert.ok(
        header.includes(label.replaceAll('"', '""')),
        `${label}: following "${offered[1]}" converted something else — ${header}`,
      );
    }

    // And the two that survive unchanged, so no documented example moved.
    for (const [label, quoted] of [['T8-P8', '"T8-P8"'], ['EEG Fpz-Cz', '"EEG Fpz-Cz"']]) {
      const file = path.join(scratch, `plain-${label.replace(/\W/gu, '')}.edf`);
      writeEdf({
        path: file, numRecords: 1, recordDuration: 1,
        signals: [{ label, ...base, gen: () => 1 }, { label, ...base, gen: () => 2 }],
      });
      const refused = await cli([file, '--out', await outDir(), '--channels', `${label}_ch0`]);
      assert.ok(
        refused.stderr.replace(/\s+/gu, ' ').includes(`, or ${quoted} for every channel`),
        refused.stderr,
      );
    }
  });

  it('spells a name it offers back the way the thing is really spelled', async () => {
    /*
      The wrapper re-flowed the line, and a quoted value is not prose. A channel labelled
      `EEG  A` — a run of spaces is ordinary in a header written by a tool that aligns its
      fields — was offered back as

          error: No channel named "EEG A". Did you mean "EEG  A"?

      with the label correct in the question and one space short in the answer, because
      `wrap` splits on `\s+` and rejoins with a single space. Typing what it says gets "No
      channel named "EEG A"" again. `--out "-my  nightly"` was the same failure at the
      command line: the refusal quotes the destination correctly and then says to run
      `--out='-my nightly'`, which is a different directory.

      The test that pastes those suggestions back — the one above — could not see it: it
      flattens the message with `.replace(/\s+/gu, ' ')` before reading the offer out, which
      is the same normalisation, and none of its labels held a run of spaces to lose.
    */
    const scratch = await mkdtemp(path.join(tmpdir(), 'edf2csv-spacing-'));
    temporaries.push(scratch);
    const { writeEdf } = await import('./fixtures/edf-writer.mjs');
    const base = { dimension: 'uV', physMin: -100, physMax: 100, digMin: -1000, digMax: 1000,
      samplesPerRecord: 2 };

    const label = 'EEG  A';
    const file = path.join(scratch, 'spaced.edf');
    writeEdf({
      path: file, numRecords: 1, recordDuration: 1,
      signals: [{ label, ...base, gen: () => 100 }, { label, ...base, gen: () => 200 }],
    });

    // The near-miss branch: the label is offered back as the answer to a typo.
    const near = await cli([file, '--out', await outDir(), '--channels', 'EEG A']);
    assert.equal(near.code, 2);
    assert.ok(
      near.stderr.includes(`Did you mean "${label}"?`),
      `the suggestion lost the label's spacing:\n${near.stderr}`,
    );

    // And the column-name branch, where the offer sits on a wrapped continuation line.
    const column = await cli([file, '--out', await outDir(), '--channels', `${label}_ch0`]);
    assert.equal(column.code, 2);
    assert.ok(
      column.stderr.includes(`or "${label}" for every channel`),
      `the offer lost the label's spacing:\n${column.stderr}`,
    );

    // The same line of a command-line refusal, which prints a command to paste.
    const dashed = await cli([fixture('tiny.edf'), '--out', '-my  nightly']);
    assert.equal(dashed.code, 2);
    assert.ok(
      dashed.stderr.includes(`Write it as one argument instead: '--out=-my  nightly'`),
      `the command to paste names a different directory:\n${dashed.stderr}`,
    );

    /*
      And keeps it on one line. "A word wider than the column is left to overrun rather than
      broken. The long words here are file paths and quoted channel labels, and neither
      survives being split across lines" is what `wrap` promises, and it held only for the
      paths with no spaces in them — which is the opposite of the ones that need it, since
      quoting is what a path with a space is given in the first place. An interrupted
      conversion said `Files already written to "/tmp/a very long destination folder name
      with` / `many spaces here indeed" are incomplete`, breaking the one thing on the line
      that has to be copied whole.
    */
    const folder = await mkdtemp(path.join(tmpdir(), 'edf2csv wrap one long destination name '));
    temporaries.push(folder);
    const recording = path.join(folder, 'a recording with spaces in its name.edf');
    await writeFile(recording, await readFile(fixture('tiny.edf')));
    const refused = await cli([folder, '--stdout']);
    assert.equal(refused.code, 2);
    assert.ok(
      refused.stderr.split('\n').some((line) => line.includes(`'${recording}'`)),
      `the quoted path was split across lines:\n${refused.stderr}`,
    );
  });

  it('takes a window on a clock that begins before zero, which is where that file sits', async (t) => {
    /*
      "Timed from -100.000s  (first sample; --start and --end use this clock)" is what --info
      prints for negative-origin.edf, and the parenthesis is an instruction: type this back in.
      Every form of it was refused —

          error: --start "-100" is not a time I understand. Try 30s, 5m, 1h30m, 00:30:00, ...

      so the only recordings whose clock the tool could not express were the ones it had just
      finished explaining, and no window of one could be converted at all. A bare conversion
      worked, which is why this went unnoticed: the failure is the whole of --start and --end
      on one file shape, not a wrong number anywhere.

      A negative `--duration` is a different thing — a length below zero is not one — and is
      still refused.
    */
    const dir = await mkdtemp(path.join(tmpdir(), 'edf2csv-negative-'));
    temporaries.push(dir);
    const recording = fixture('negative-origin.edf');

    const info = await cli([recording, '--info']);
    assert.match(info.stdout, /Timed from -100\.000s/u, info.stdout);

    // The whole recording, named on its own clock, and then one second out of it.
    const whole = await cli([recording, '--out', path.join(dir, 'whole'), '--quiet',
      '--start=-100', '--end=-97']);
    assert.equal(whole.code, 0, whole.stderr);
    const bare = await cli([recording, '--out', path.join(dir, 'bare'), '--quiet']);
    assert.equal(bare.code, 0, bare.stderr);
    assert.equal(
      await readFile(path.join(dir, 'whole', 'signals.csv'), 'utf8'),
      await readFile(path.join(dir, 'bare', 'signals.csv'), 'utf8'),
      'naming the recording\'s own bounds is the same conversion as naming none',
    );

    const second = await cli([recording, '--out', path.join(dir, 'one'), '--quiet',
      '--start=-100', '--duration', '1']);
    assert.equal(second.code, 0, second.stderr);
    const rows = (await readFile(path.join(dir, 'one', 'signals.csv'), 'utf8')).trimEnd().split('\n');
    assert.equal(rows.length, 5, rows.join(' | '));
    assert.match(rows[1], /^-100\.000,/u, rows[1]);
    assert.match(rows[4], /^-99\.250,/u, rows[4]);

    // The bounds still hold, read on that clock rather than against zero.
    const past = await cli([recording, '--info', '--start=-97']);
    assert.equal(past.code, 2, past.stderr);
    assert.match(past.stderr, /at or past the end of this 3s recording/u, past.stderr);

    const backwards = await cli([recording, '--info', '--duration=-5']);
    assert.equal(backwards.code, 2, backwards.stderr);
    assert.match(backwards.stderr, /--duration "-5" is not a valid non-negative time/u, backwards.stderr);
    t.diagnostic(`converted ${rows.length - 1} rows from -100s`);
  });

  it('names a clock in a form the clock accepts, however far out it sits', async (t) => {
    /*
      Both of these say which numbers there are to ask for, and both said them in a notation
      the parser refuses.

          Timed from 1e+21s  (first sample; --start and --end use this clock)
          error: --start "9e21" is at or past the end of this 3e+21s recording,
                 which runs from 1e+21s to 4e+21s.

          $ edf2csv far.edf --start 1e+21s
          error: --start "1e+21s" uses an unknown unit "e". Use h, m, s or ms, ...

      `toFixed` switches to exponent notation at 1e21 and `Number(...)` puts it back, so the
      one line whose parenthesis is an instruction — type this back in — ended in a token that
      is not a time, and so did both bounds of the sentence that exists to name the window.
      The same 1e21 cliff the CSV cells are already expanded past with BigInt, in the two
      places that print a clock instead of a column.

      Reachable from a conforming file: an EDF+ onset is plain digits of any length, and a
      record duration wide enough to keep samples apart out there is four characters. The
      tokens are taken from what the tool printed rather than written out here, so a fix that
      changes the notation again has to keep them typeable.
    */
    const dir = await mkdtemp(path.join(tmpdir(), 'edf2csv-far-'));
    temporaries.push(dir);
    const { writeEdf } = await import('./fixtures/edf-writer.mjs');
    const T = String.fromCharCode(0x14);
    const Z = String.fromCharCode(0x00);
    const far = path.join(dir, 'far-origin.edf');
    writeEdf({
      path: far,
      reserved: 'EDF+D',
      numRecords: 3,
      recordDuration: 1e21,
      talsForRecord: (record) => `+${(10n ** 21n * BigInt(record + 1)).toString()}${T}${T}${Z}`,
      signals: [
        { label: 'EEG', dimension: 'uV', physMin: -100, physMax: 100, digMin: -1000,
          digMax: 1000, samplesPerRecord: 4, gen: (r, s) => r * 4 + s },
        { label: 'EDF Annotations', dimension: '', physMin: -1, physMax: 1, digMin: -32768,
          digMax: 32767, samplesPerRecord: 40, annotations: true },
      ],
    });

    const info = await cli([far, '--info']);
    assert.equal(info.code, 0, info.stderr);
    const timed = /^Timed from (\S+)s {2}\(first sample/mu.exec(info.stdout);
    assert.ok(timed, `--info printed no origin for a recording that has one:\n${info.stdout}`);

    const fromInfo = await cli([far, '--out', path.join(dir, 'a'), '--quiet',
      `--start=${timed[1]}s`]);
    assert.equal(fromInfo.code, 0,
      `--info said "Timed from ${timed[1]}s" and --start refused it:\n${fromInfo.stderr}`);

    // The other half: the error that names the window hands back two bounds, and both have
    // to be askable. Its own start is quoted back as the caller typed it, so this reads the
    // pair after "runs from".
    const past = await cli([far, '--info', `--start=${(9n * 10n ** 21n).toString()}`]);
    assert.equal(past.code, 2, past.stderr);
    const bounds = /runs from (\S+)s to (\S+)s/u.exec(past.stderr);
    assert.ok(bounds, `the window error named no bounds:\n${past.stderr}`);

    const named = await cli([far, '--out', path.join(dir, 'b'), '--quiet',
      `--start=${bounds[1]}s`, `--end=${bounds[2]}s`]);
    assert.equal(named.code, 0,
      `the error offered ${bounds[1]}s to ${bounds[2]}s and refused them:\n${named.stderr}`);
    const rows = (await readFile(path.join(dir, 'b', 'signals.csv'), 'utf8')).trimEnd().split('\n');
    assert.equal(rows.length - 1, 12, 'the named bounds are the whole recording');

    // Ordinary magnitudes keep the rendering they had, down to the trailing zeros: this is a
    // notation change at 1e21 and nowhere else.
    assert.match((await cli([fixture('late-start.edf'), '--info'])).stdout,
      /^Timed from 30\.000s {2}\(first sample/mu);
    assert.match((await cli([fixture('negative-origin.edf'), '--info'])).stdout,
      /^Timed from -100\.000s {2}\(first sample/mu);
    assert.match((await cli([fixture('tiny.edf'), '--info', '--start=99'])).stderr,
      /at or past the end of this 2s recording/u);
    t.diagnostic(`origin printed as ${timed[1]}s, window as ${bounds[1]}s to ${bounds[2]}s`);
  });

  // The estimate exists so someone can decide whether a conversion is worth starting. Reading
  // low is the one direction that makes it useless, so it is checked against every fixture
  // rather than against the one calibration that happened to expose the last shortfall.
  it('predicts the same rows the conversion writes, whatever the origin', async () => {
    // 0.4.9 made a continuous recording take its origin from the first record's timekeeping
    // TAL, and --info kept placing a requested window against zero — it reads annotations
    // only for discontinuous files, deliberately, because scanning every record to report a
    // header summary is what an earlier version was fixed for. The estimate and the
    // conversion therefore disagreed on any windowed run of a file starting mid-second.
    for (const name of ['fractional-start.edf', 'fractional-start-d.edf']) {
      for (const window of [[], ['--start', '1'], ['--end', '2'], ['--start', '1.5'],
        ['--start', '0.5', '--duration', '1']]) {
        const info = await cli([fixture(name), '--info', '--json', ...window]);
        assert.equal(info.code, 0);
        const predicted = JSON.parse(info.stdout).estimate.rows;

        const dir = await outDir();
        assert.equal((await cli([fixture(name), '--out', dir, '--quiet', ...window])).code, 0);
        const written = (await readFile(path.join(dir, 'signals.csv'), 'utf8'))
          .trimEnd().split('\n').length - 1;

        assert.equal(predicted, written, `${name} ${window.join(' ') || '(whole file)'}`);
      }
    }
  });

  it('wraps every hint to the terminal, without wrapping the warning above it', async () => {
    /*
      The `warning: ` head is one line per diagnostic so that grepping a log finds whole
      warnings, and it stays one line at whatever width the message runs to. The hint below
      it is prose for a person and wraps at 80 — it already sat on its own unprefixed
      continuation line, so nothing greps for it and nothing depended on its width.

      Asserted over every fixture because the long hints are the ones a damaged header
      produces, and those are exactly the fixtures kept here.
    */
    const names = (await readdir(path.join(ROOT, 'test', 'fixtures', 'generated'))).filter((n) =>
      /\.(edf|bdf)$/u.test(n),
    );
    assert.ok(names.length > 10, `expected the generated fixtures, got ${names.length}`);

    const wide = [];
    let hints = 0;
    let prose = 0;
    for (const name of names) {
      for (const extra of [[], ['--layout', 'long'], ['--decimals', '20'], ['--gzip']]) {
        const { stdout, stderr } = await cli([fixture(name), '--info', ...extra]);
        for (const line of stderr.split('\n')) {
          if (!/^ {9}\S/u.test(line)) continue;
          hints++;
          if (line.length > 80) wide.push(`${name}: hint ${line.length} cols — ${line.trim()}`);
        }
        /*
          --info's own prose, which is everything below the channel table. The lines above
          it are laid out in columns — the key-value block and the table itself — and either
          may exceed 80 because a header is free to carry a long patient id or channel
          label. Those are aligned, not wrapped, and re-flowing them would be the bug.
        */
        const lines = stdout.split('\n');
        const head = lines.findIndex((l) => l.startsWith('#  COLUMN'));
        if (head === -1) continue;
        const after = lines.indexOf('', head);
        for (const line of lines.slice(after + 1)) {
          if (line === '') continue;
          prose++;
          if (line.length > 80) wide.push(`${name}: info ${line.length} cols — ${line}`);
        }
      }
    }
    assert.ok(hints > 20, `expected hints to assert about, saw ${hints}`);
    assert.ok(prose > 20, `expected --info prose to assert about, saw ${prose}`);

    /*
      And the hint under a refusal, which is the same sentence often enough to matter: a
      mixed-rate recording refused by --stdout and the same recording described by --info
      both end in "Narrow it to one rate with --channels ...". One arrived as a
      ConversionError hint, the other as a Diagnostic hint, and until 0.7.3 they wrapped
      differently.

      Only the seven-space hint. The `error: ` line above it carries the path the tool was
      given and stays one line, for the same reason `warning: ` does.
    */
    let refusals = 0;
    for (const args of [
      [fixture('mixed-rates.edf'), '--stdout'],
      [fixture('mixed-rates.edf'), '--stdout', '--json'],
      [fixture('mixed-rates.edf'), '--stdout', '--annotations-only'],
      [fixture('mixed-rates.edf'), '--channels', 'ZZZ'],
      [fixture('mixed-rates.edf'), '--layout', 'sideways'],
      [fixture('mixed-rates.edf'), '--start', '5000'],
      [fixture('mixed-rates.edf'), '--start', '1x'],
      [fixture('mixed-rates.edf'), '--channels', '#99'],
      [fixture('mixed-rates.edf'), '--out', '-nightly'],
      [fixture('mixed-rates.edf'), '--chanel', 'EEG'],
      [fixture('annotations.edf'), '--channels', 'EDF Annotations'],
      [fixture('mixed-rates.edf'), '--stdout', '--checksum'],
      [fixture('mixed-rates.edf'), '--stdout', '--force'],
    ]) {
      const { stderr } = await cli(args);
      for (const line of stderr.split('\n')) {
        if (!/^ {7}\S/u.test(line)) continue;
        refusals++;
        if (line.length > 80) wide.push(`${args.join(' ')}: ${line.length} cols — ${line.trim()}`);
      }
    }
    assert.ok(refusals > 8, `expected refusal hints to assert about, saw ${refusals}`);

    /*
      And the one continuation that must NOT have been wrapped. The unknown-option error
      ends on a command to paste back into the shell, and a wrap would put `edf2csv --` on
      one line and the flag on the next.
    */
    const { stderr: unknown } = await cli([fixture('mixed-rates.edf'), '--chanel', 'EEG']);
    assert.match(unknown, /^ {7}edf2csv -- "--chanel"$/mu, unknown);

    /*
      And the refusals that interpolate a path, which only overrun on a deep one. The
      fixtures live four directories down from the repository root, so a refusal naming one
      is already past 80 before the sentence around it starts — the --stdout-on-a-folder
      message reached 268 columns this way, and no test noticed because none of them used a
      destination long enough.

      The path itself is one word with nowhere to break, so it stays whole on its own line
      and overruns deliberately. That is the useful shape: the path is the part that gets
      copied, and it is asserted to arrive unsplit.
    */
    const nested = path.join(
      await outDir(),
      'night-recordings',
      'subject-0142',
      'session-b',
      'pre-sleep-baseline',
    );
    await mkdir(nested, { recursive: true });
    await writeFile(path.join(nested, 'rec.edf'), await readFile(fixture('tiny.edf')));
    const folder = await cli([nested, '--stdout']);
    const long = [];
    for (const line of folder.stderr.split('\n')) {
      if (!/^ {7}\S/u.test(line) || line.length <= 80) continue;
      // A single unbroken word is the path, and is allowed to run past the column.
      if (!/\s/u.test(line.trim())) continue;
      long.push(`${line.length} cols — ${line.trim()}`);
    }
    assert.deepEqual(long, [], `wrappable text past 80 columns:\n${long.join('\n')}`);
    const recording = path.join(nested, 'rec.edf');
    assert.ok(
      folder.stderr.split('\n').some((line) => line === `       ${recording}`),
      `the path must arrive on one line, unsplit:\n${folder.stderr}`,
    );
    assert.deepEqual(wide, [], `lines past 80 columns:\n${wide.join('\n')}`);
  });

  it('never reports a size the conversion then exceeds', async () => {
    const names = (await readdir(path.join(ROOT, 'test', 'fixtures', 'generated')))
      .filter((n) => /\.(edf|bdf)$/u.test(n))
      // Deliberately damaged headers; they have nothing to estimate.
      .filter((n) => !['truncated.edf', 'unknown-records.edf'].includes(n));
    assert.ok(names.length > 10, `expected the generated fixtures, got ${names.length}`);

    const short = [];
    /*
      Counted, because both skips below step past a recording without saying so. `short` stays
      empty when nothing was measured, and the count at the top is of fixtures on disk rather
      than of predictions checked — so a change that made `--info` or the conversion refuse
      every fixture left this test, which holds the half of the estimate's contract the
      correctness page calls the one it never breaks, passing over nothing.
    */
    let checked = 0;
    for (const name of names) {
      const { code, stdout } = await cli([fixture(name), '--info', '--json']);
      if (code !== 0) continue;
      const dir = await outDir();
      const { code: convert } = await cli([fixture(name), '--out', dir]);
      if (convert !== 0) continue;
      checked += 1;

      let actual = 0;
      for (const file of await readdir(dir)) {
        if (file.startsWith('signals')) actual += (await stat(path.join(dir, file))).size;
      }
      const estimate = JSON.parse(stdout).estimate.bytes;
      if (estimate < actual) short.push(`${name}: said ${estimate}, wrote ${actual}`);
    }
    assert.deepEqual(short, [], `the estimate under-reported:\n  ${short.join('\n  ')}`);
    assert.ok(checked > 40, `only ${checked} of ${names.length} recordings were measured`);

    /*
      And a recording no fixture is: `latest` is `recordCount * recordDuration`, so a header
      stating a record duration near the top of a double overflows it while every sample time
      under it stays finite and prints in full. The width of a non-finite bound was budgeted at
      one digit, and the estimate read low by a factor of twenty — the one direction this test
      exists to catch, on the only input that could reach it.

          Would write 8 rows, roughly 115 B.     signals.csv is 2,244 bytes.
    */
    const { writeEdf } = await import(path.join(ROOT, 'test/fixtures/edf-writer.mjs'));
    const work = await mkdtemp(path.join(tmpdir(), 'edf2csv-giant-'));
    temporaries.push(work);
    const giant = path.join(work, 'giant-duration.edf');
    writeEdf({
      path: giant, numRecords: 3, recordDuration: 1e308,
      signals: [
        { label: 'ch1', dimension: 'uV', physMin: -100, physMax: 100, digMin: -1000,
          digMax: 1000, samplesPerRecord: 4, gen: (r, i) => r * 4 + i },
      ],
    });
    const { stdout: survey } = await cli([giant, '--info', '--json', '--decimals', '1']);
    const dir = await outDir();
    await cli([giant, '--out', dir, '--decimals', '1']);
    const wrote = (await stat(path.join(dir, 'signals.csv'))).size;
    const said = JSON.parse(survey).estimate.bytes;
    assert.ok(said >= wrote, `said ${said}, wrote ${wrote}`);
    assert.ok(said <= wrote * 3, `said ${said}, wrote ${wrote}`);
  });

  it('keeps a hostile channel label out of every path it writes', async () => {
    /*
      SECURITY.md's scope list said channel labels are "attacker-controlled text that reaches
      filenames". They are attacker-controlled and they do not reach a filename: a signal file
      is named from the input's own name and the channel's sampling rate, and the label reaches
      the column header and the cells of channels.csv. The bullet named the wrong mechanism and
      in doing so missed the real one, which is the input's path in a batch.
    */
    const { writeEdf } = await import(path.join(ROOT, 'test/fixtures/edf-writer.mjs'));
    const work = await mkdtemp(path.join(tmpdir(), 'edf2csv-labels-'));
    temporaries.push(work);
    const recording = path.join(work, 'evil-labels.edf');
    const range = { dimension: 'uV', physMin: -100, physMax: 100, digMin: -1000, digMax: 1000 };
    writeEdf({
      path: recording, numRecords: 2, recordDuration: 1,
      signals: [
        { label: '../escape', ...range, samplesPerRecord: 2, gen: (r, i) => r + i },
        { label: '/etc/passwd', ...range, samplesPerRecord: 4, gen: (r, i) => r + i },
      ],
    });
    const dir = path.join(work, 'out');
    assert.equal((await cli([recording, '--out', dir, '--quiet'])).code, 0);

    assert.deepEqual(
      (await readdir(dir)).sort(),
      ['channels.csv', 'metadata.json', 'signals_2hz.csv', 'signals_4hz.csv'],
      'a label reached a filename',
    );
    // Nothing beside the destination either, which is where `..` would have landed.
    assert.deepEqual((await readdir(work)).sort(), ['evil-labels.edf', 'out']);
    // And the labels are where they belong: verbatim, in the column headers.
    const slow = await readFile(path.join(dir, 'signals_2hz.csv'), 'utf8');
    assert.equal(slow.split('\n')[0], 'time_s,../escape');
  });

  it('reports the uncompressed size under --gzip, and says so', async () => {
    /*
      The estimate is taken from the header without reading a data record, and how well a
      recording compresses is a fact about its samples. So `--info --gzip` predicts what the
      CSV would be, and the file on disk is several times smaller — 22,749 bytes predicted
      against 4,598 written on `mixed-rates.edf`, a factor of five.

      The sweep excludes the compressed runs from its three-times bound for exactly that
      reason, in a comment; the correctness page stated the bound over all thirteen option
      sets, `--gzip` among them, and neither page told a reader asking "will this fit" which
      number they were being given.
    */
    const dir = await outDir();
    const { stdout } = await cli([fixture('mixed-rates.edf'), '--info', '--json', '--gzip']);
    await cli([fixture('mixed-rates.edf'), '--out', dir, '--gzip', '--quiet']);
    let wrote = 0;
    for (const file of await readdir(dir)) {
      if (file.startsWith('signals')) wrote += (await stat(path.join(dir, file))).size;
    }
    const plain = await outDir();
    await cli([fixture('mixed-rates.edf'), '--out', plain, '--quiet']);
    let uncompressed = 0;
    for (const file of await readdir(plain)) {
      if (file.startsWith('signals')) uncompressed += (await stat(path.join(plain, file))).size;
    }
    const said = JSON.parse(stdout).estimate.bytes;
    assert.ok(said > wrote * 3, `the compressed case no longer needs saying: ${said} vs ${wrote}`);
    assert.ok(said >= uncompressed, `${said} is under the CSV it describes, ${uncompressed}`);
    assert.ok(said <= uncompressed * 3, `${said} is more than three times ${uncompressed}`);

    for (const [page, needle] of [
      ['cli-reference.md', /`--info` reports the uncompressed size when `--gzip` is given/u],
      ['correctness.md', /sizes on the runs that write CSV/u],
    ]) {
      assert.match(
        (await readFile(path.join(ROOT, 'website/content', page), 'utf8')).replace(/\s+/gu, ' '),
        needle,
        `${page} does not say which size --info reports under --gzip`,
      );
    }
  });

  it('stays under the wall on a recording whose every cell is empty', async () => {
    /*
      The other half of the contract: never more than three times the truth, which the
      correctness page calls a wall rather than a target. The estimate budgeted a full-width
      number for every channel from its declared physical range — including a channel whose
      digital minimum equals its maximum, which has no mapping and so writes an empty cell for
      every sample. At `--decimals 20` that is 24 characters budgeted against nought written.

      `degenerate-range.edf` cannot show it: two ordinary channels sit beside its flat one and
      their real cells pad the total back under three. A recording holding only the flat one
      was predicted at 651 bytes and wrote 151 — 4.31x.
    */
    const { writeEdf } = await import(path.join(ROOT, 'test/fixtures/edf-writer.mjs'));
    const work = await mkdtemp(path.join(tmpdir(), 'edf2csv-flat-'));
    temporaries.push(work);
    const recording = path.join(work, 'all-flat.edf');
    writeEdf({
      path: recording, numRecords: 2, recordDuration: 1,
      signals: [
        { label: 'flat', dimension: 'uV', physMin: -100, physMax: 100, digMin: 7, digMax: 7,
          samplesPerRecord: 10, gen: () => 7 },
      ],
    });

    for (const layout of [[], ['--layout', 'long']]) {
      const { stdout } = await cli([recording, '--info', '--json', '--decimals', '20', ...layout]);
      const dir = await outDir();
      await cli([recording, '--out', dir, '--decimals', '20', ...layout]);
      let actual = 0;
      for (const file of await readdir(dir)) {
        if (file.startsWith('signals')) actual += (await stat(path.join(dir, file))).size;
      }
      const estimate = JSON.parse(stdout).estimate.bytes;
      assert.ok(estimate >= actual, `${layout.join(' ')}: said ${estimate}, wrote ${actual}`);
      assert.ok(estimate <= actual * 3, `${layout.join(' ')}: said ${estimate}, wrote ${actual}`);
    }
  });
});

describe('converting several recordings at once', () => {
  /** Copy fixtures into a fresh directory under the given names. */
  async function stage(files) {
    const dir = await mkdtemp(path.join(tmpdir(), 'edf2csv-batch-'));
    temporaries.push(dir);
    for (const [name, source] of Object.entries(files)) {
      await mkdir(path.dirname(path.join(dir, name)), { recursive: true });
      await writeFile(path.join(dir, name), await readFile(fixture(source)));
    }
    return dir;
  }

  it('gives each recording its own directory under --out', async () => {
    const dir = await stage({
      'night-01.edf': 'tiny.edf',
      'night-02.edf': 'annotations.edf',
      'night-03.edf': 'mixed-rates.edf',
    });
    const { code } = await cli([
      path.join(dir, 'night-01.edf'),
      path.join(dir, 'night-02.edf'),
      path.join(dir, 'night-03.edf'),
      '--out', path.join(dir, 'converted'),
      '--quiet',
    ]);
    assert.equal(code, 0);
    assert.deepEqual(
      (await readdir(path.join(dir, 'converted'))).sort(),
      ['night-01', 'night-02', 'night-03'],
      'one directory per recording, named after it',
    );
    // Each holds its own data rather than the last one to be written.
    const first = await readFile(path.join(dir, 'converted', 'night-01', 'signals.csv'), 'utf8');
    assert.equal(first.split('\n')[0], 'time_s,ch1,ch2');
    const third = await readdir(path.join(dir, 'converted', 'night-03'));
    assert.ok(third.includes('signals_256hz.csv'), 'the mixed-rate file still splits by rate');
  });

  it('converts each beside itself when no --out is given', async () => {
    const dir = await stage({ 'a.edf': 'tiny.edf', 'b.edf': 'tiny.edf' });
    const { code } = await cli([path.join(dir, 'a.edf'), path.join(dir, 'b.edf'), '--quiet']);
    assert.equal(code, 0);
    const entries = (await readdir(dir)).sort();
    assert.deepEqual(entries, ['a.edf', 'a_csv', 'b.edf', 'b_csv'], 'the shell loop it replaces');
  });

  it('keeps going past a recording it cannot read, and says so', async () => {
    const dir = await stage({ 'a.edf': 'tiny.edf', 'c.edf': 'annotations.edf' });
    await writeFile(path.join(dir, 'b.edf'), 'not an edf at all');

    const { code, stderr } = await cli([
      path.join(dir, 'a.edf'), path.join(dir, 'b.edf'), path.join(dir, 'c.edf'),
      '--out', path.join(dir, 'out'),
    ]);
    assert.equal(code, 1, 'the run failed even though most of it succeeded');
    assert.match(stderr, /b\.edf: File is 17 bytes/u, 'the failure names its recording');
    assert.match(stderr, /Converted 2 of 3 recordings; 1 failed/u);
    assert.deepEqual(
      (await readdir(path.join(dir, 'out'))).sort(),
      ['a', 'c'],
      'the readable recordings were still converted',
    );
  });

  it('refuses before writing when two recordings would share a directory', async () => {
    // Same file name in different folders is how recordings are usually organised, and both
    // resolve to <out>/rec. Converting them in turn would leave one under the other's name.
    const dir = await stage({ 'n1/rec.edf': 'tiny.edf', 'n2/rec.edf': 'mixed-rates.edf' });
    const { code, stderr } = await cli([
      path.join(dir, 'n1', 'rec.edf'),
      path.join(dir, 'n2', 'rec.edf'),
      '--out', path.join(dir, 'clash'),
    ]);
    assert.equal(code, 2);
    assert.match(stderr, /would both be converted into/u);
    await assert.rejects(readdir(path.join(dir, 'clash')), 'nothing may be written first');
  });

  it('refuses before writing when one output would sit inside another', async () => {
    // A recording named rec.edf beside a folder named rec is enough: the outputs are
    // <out>/rec and <out>/rec/inner, which are not equal, so the duplicate check let both
    // through. Each conversion claims its own directory with a non-recursive mkdir but
    // creates its parents recursively, so whichever started second either found the
    // directory the other had already made as a parent — and failed with "already exists" —
    // or did not. Under --jobs that came out differently run to run.
    const dir = await stage({ 'study/rec.edf': 'tiny.edf', 'study/rec/inner.edf': 'mixed-rates.edf' });

    for (const jobs of ['1', '2']) {
      const out = path.join(dir, `out-${jobs}`);
      const { code, stderr } = await cli([path.join(dir, 'study'), '--out', out, '--jobs', jobs]);
      assert.equal(code, 2, `--jobs ${jobs}`);
      assert.match(stderr, /cannot sit inside another/u);
      await assert.rejects(readdir(out), `--jobs ${jobs} wrote something before refusing`);
    }
  });

  it('refuses two recordings whose names differ only in case, where that matters', async (t) => {
    // On a filesystem that does not distinguish case — macOS by default, Windows always —
    // <out>/REC and <out>/rec are one directory. Compared exactly they are different, so
    // both went through, and with --force the second wrote into the first's directory: one
    // recording's signals.csv beside the other's signals_256hz.csv, under a single
    // metadata.json naming only one of them, reported as "Converted 2 of 2 recordings".
    // Skipped rather than returned. A bare `return` is reported as a pass, so on every Linux
    // machine — which is every machine CI has — this counted itself among the tests that ran
    // while asserting nothing. Its neighbour below, macOS-only for a different reason, has
    // always said so; this one said nothing and the summary read one test better than it was.
    if (process.platform !== 'darwin' && process.platform !== 'win32') {
      t.skip('only macOS and Windows fold case; elsewhere these are two directories');
      return;
    }

    const dir = await stage({ 'a/REC.edf': 'tiny.edf', 'b/rec.edf': 'mixed-rates.edf' });
    const out = path.join(dir, 'out');
    const { code, stderr } = await cli([
      path.join(dir, 'a', 'REC.edf'), path.join(dir, 'b', 'rec.edf'), '--out', out, '--force',
    ]);
    assert.equal(code, 2);
    assert.match(stderr, /would both be converted into/u);
    await assert.rejects(readdir(out), 'nothing may be written before refusing');
  });

  it('finds a nested destination even with a sibling sorting between them', async () => {
    // The first version of this guard sorted resolved paths and compared neighbours, on the
    // reasoning that an ancestor and its descendant end up adjacent. The separator is not
    // the lowest character, so any sibling starting with one of the thirteen printable
    // characters below '/' lands between them: with rec.edf, rec!x.edf and rec/inner.edf,
    // '!' sorts between out/rec and out/rec/inner and the pair was never compared.
    const dir = await stage({
      'study/rec.edf': 'tiny.edf',
      'study/rec!x.edf': 'annotations.edf',
      'study/rec/inner.edf': 'mixed-rates.edf',
    });
    const { code, stderr } = await cli([path.join(dir, 'study'), '--out', path.join(dir, 'out')]);
    assert.equal(code, 2, stderr);
    assert.match(stderr, /cannot sit inside another/u);
  });

  it('keeps all four paths of that refusal on the lines they belong to', async () => {
    /*
      This message names four paths, and two of them went out raw while the two nearest the
      front went through `printable`. A file name may hold a newline on every platform this
      runs on, and `printableLines` splits a message on newlines to indent its continuations,
      so the raw pair broke the sentence into three lines with half a path on each:

          error: "study/re\x0ac/inner.edf" would be converted into "o/re\x0ac/inner",
                 which is inside "o/re
                 c" — where "study/re
                 c.edf" is converted.

      Two of the four names reading as one thing and two as two, in one sentence, about one
      pair of paths. Same defect 0.5.67 fixed for the `Wrote` line.
    */
    const dir = await mkdtemp(path.join(tmpdir(), 'edf2csv-nlpath-'));
    temporaries.push(dir);
    const name = 're\nc';
    await mkdir(path.join(dir, 'study', name), { recursive: true });
    const source = await readFile(fixture('mixed-rates.edf'));
    await writeFile(path.join(dir, 'study', `${name}.edf`), source);
    await writeFile(path.join(dir, 'study', name, 'inner.edf'), source);

    const { code, stderr } = await cli([path.join(dir, 'study'), '--out', path.join(dir, 'out')]);
    assert.equal(code, 2, stderr);
    assert.match(stderr, /cannot sit inside another/u, stderr);

    // The whole refusal, up to the advice on the line after it, has to be one line.
    const head = stderr.split('\n').find((line) => line.startsWith('error: '));
    assert.ok(head, stderr);
    assert.match(head, /is converted\.$/u, `the sentence was split across lines:\n${stderr}`);
    // And every one of the four names carries the escape rather than a real break.
    assert.equal(
      (head.match(/re\\x0ac/gu) ?? []).length,
      4,
      `all four paths must be escaped:\n${stderr}`,
    );
  });

  it('converts a recording whose name begins with a dash, however many jobs', async () => {
    // The child received the recording as its first argument, so a path beginning with a
    // dash parsed as an option — which `path.join` produces from a folder given as `.`,
    // since `./-lead.edf` normalises to `-lead.edf`. Serial converted it, parallel did not.
    const dir = await stage({ 'study/ok.edf': 'annotations.edf' });
    await writeFile(path.join(dir, 'study', '-lead.edf'), await readFile(fixture('tiny.edf')));

    for (const jobs of ['1', '2']) {
      const { code, stderr } = await cli([
        path.join(dir, 'study'), '--out', path.join(dir, `out-${jobs}`), '--jobs', jobs,
      ]);
      assert.equal(code, 0, `--jobs ${jobs}: ${stderr}`);
      assert.match(stderr, /Converted 2 of 2 recordings/u, `--jobs ${jobs}`);
    }
  });

  it('prints a file name containing a replacement pattern as it is', async () => {
    // named() built its replacement as a string, so `$&` in a file name re-injected the text
    // it had just matched: bad$&name.edf reported itself as "baderror: name.edf".
    const dir = await stage({ 'study/good.edf': 'tiny.edf' });
    await writeFile(path.join(dir, 'study', 'bad$&name.edf'), 'not an edf');

    const { stderr } = await cli([
      path.join(dir, 'study'), '--out', path.join(dir, 'out'), '--jobs', '2',
    ]);
    assert.match(stderr, /bad\$&name\.edf: File is 10 bytes/u, `name was mangled: ${stderr}`);
  });

  it('allows outputs that merely share a parent', async () => {
    // Only nesting is refused. Siblings under one directory are the ordinary case.
    const dir = await stage({ 'study/a.edf': 'tiny.edf', 'study/b.edf': 'annotations.edf' });
    const { code } = await cli([path.join(dir, 'study'), '--out', path.join(dir, 'out'), '--quiet']);
    assert.equal(code, 0);
    assert.deepEqual((await readdir(path.join(dir, 'out'))).sort(), ['a', 'b']);
  });

  it('refuses a batch on --stdout, which holds one table', async () => {
    // Two different recordings: naming the same one twice is one recording, not a batch.
    const { code, stderr } = await cli([
      fixture('tiny.edf'), fixture('annotations.edf'), '--stdout',
    ]);
    assert.equal(code, 2);
    assert.match(stderr, /cannot take 2 recordings/u);
  });

  it('treats a recording named twice as one recording', async () => {
    // The folder walk already collapsed a recording reached two ways, and the explicit
    // list did not: it refused the whole run over the collision. A shell produces the
    // second by accident — `edf2csv *.edf recording.edf` — and there is nothing ambiguous
    // about it.
    const dir = await stage({ 'a.edf': 'tiny.edf', 'b.edf': 'annotations.edf' });
    const twice = await cli([
      path.join(dir, 'a.edf'), path.join(dir, 'a.edf'),
      '--out', path.join(dir, 'one'), '--quiet',
    ]);
    assert.equal(twice.code, 0, twice.stderr);
    /*
      Two names is a batch, so --out is a parent — even though the two names turn out to be
      one recording, converted once. Until 0.5.40 the deduplicated count decided this, so the
      same command wrote signals.csv directly into --out and printed an indented JSON document
      instead of JSON Lines. The shape of a run is what you asked for, which is what the
      comment above that count has said since 0.4.20, and what cli-reference says of exactly
      this command.
    */
    assert.deepEqual(await readdir(path.join(dir, 'one')), ['a']);
    assert.ok((await readdir(path.join(dir, 'one', 'a'))).includes('signals.csv'));

    // A glob overlapping an explicit name is two recordings, not three.
    const overlap = await cli([
      path.join(dir, 'a.edf'), path.join(dir, 'b.edf'), path.join(dir, 'a.edf'),
      '--out', path.join(dir, 'two'),
    ]);
    assert.equal(overlap.code, 0, overlap.stderr);
    assert.match(overlap.stderr, /Converted 2 of 2 recordings/u);
    assert.deepEqual((await readdir(path.join(dir, 'two'))).sort(), ['a', 'b']);

    // Two DIFFERENT recordings that would land in the same directory are still refused.
    const clash = await stage({ 'n1/rec.edf': 'tiny.edf', 'n2/rec.edf': 'mixed-rates.edf' });
    const refused = await cli([
      path.join(clash, 'n1', 'rec.edf'), path.join(clash, 'n2', 'rec.edf'),
      '--out', path.join(clash, 'out'),
    ]);
    assert.equal(refused.code, 2);
    assert.match(refused.stderr, /would both be converted into/u);
  });

  it('emits one JSON object per line for a batch, and the usual document for one', async () => {
    // Concatenated pretty-printed objects parse for a streaming reader but not line by
    // line, and a batch is exactly where a record per line is wanted.
    const dir = await stage({ 'a.edf': 'tiny.edf', 'b.edf': 'annotations.edf' });
    const many = await cli([
      path.join(dir, 'a.edf'), path.join(dir, 'b.edf'),
      '--out', path.join(dir, 'out'), '--json',
    ]);
    assert.equal(many.code, 0);
    const lines = many.stdout.trimEnd().split('\n');
    assert.equal(lines.length, 2, 'one line per recording');
    for (const line of lines) JSON.parse(line);

    const info = await cli([path.join(dir, 'a.edf'), path.join(dir, 'b.edf'), '--info', '--json']);
    assert.equal(info.stdout.trimEnd().split('\n').length, 2);

    // A single recording still prints the indented document it always has.
    const one = await cli([fixture('tiny.edf'), '--info', '--json']);
    assert.ok(one.stdout.split('\n').length > 10, 'single-file output stays pretty-printed');
    JSON.parse(one.stdout);
  });

  it('expands a folder to the recordings inside it, keeping their layout', async () => {
    // Recordings arrive organised into folders, and a shell has no tidy way to reach them —
    // which is why the recipes carried a `find` incantation. Passing the folder is the
    // obvious thing to try, and it used to fail with "is a directory, not an EDF file".
    const dir = await stage({
      'study/night-1/rec.edf': 'tiny.edf',
      'study/night-2/rec.edf': 'annotations.edf',
      'study/top.bdf': 'biosemi.bdf',
    });
    await writeFile(path.join(dir, 'study', 'notes.txt'), 'not a recording');

    // Not --quiet: the closing count is what proves notes.txt was left out of the list.
    const { code, stderr } = await cli([path.join(dir, 'study'), '--out', path.join(dir, 'csv')]);
    assert.equal(code, 0);
    assert.match(stderr, /Converted 3 of 3 recordings/u, 'notes.txt is not a recording');

    // The layout is kept, which is also what keeps two recordings named rec.edf apart:
    // flattening to <out>/rec would have made them collide and refused the whole run.
    for (const expected of ['night-1/rec', 'night-2/rec', 'top']) {
      const written = await readdir(path.join(dir, 'csv', ...expected.split('/')));
      assert.ok(written.includes('signals.csv'), `${expected} should hold a conversion`);
    }
    // The two same-named recordings kept their own data.
    const one = await readFile(path.join(dir, 'csv', 'night-1', 'rec', 'signals.csv'), 'utf8');
    const two = await readFile(path.join(dir, 'csv', 'night-2', 'rec', 'signals.csv'), 'utf8');
    assert.equal(one.split('\n')[0], 'time_s,ch1,ch2');
    assert.equal(two.split('\n')[0], 'time_s,EEG Fpz-Cz');
  });

  it('follows symbolic links, and survives a cycle of them', async () => {
    // A recursive readdir reports a symlink as a symlink and never as a file, so a linked
    // recording was skipped without a word — and "converted 3 of 3" then described the
    // three it had noticed rather than what the folder held. Linking recordings into a
    // working directory is ordinary, and naming the same link directly always worked,
    // which made the omission harder to notice rather than easier.
    const dir = await stage({ 'real/actual.edf': 'tiny.edf', 'study/plain.edf': 'annotations.edf' });
    await mkdir(path.join(dir, 'study', 'sub'), { recursive: true });
    await symlink(path.join(dir, 'real', 'actual.edf'), path.join(dir, 'study', 'link.edf'));
    await symlink(path.join(dir, 'real'), path.join(dir, 'study', 'linkdir'));
    // A cycle: study/sub/loop points back at study.
    await symlink(path.join(dir, 'study'), path.join(dir, 'study', 'sub', 'loop'));

    const { code, stderr } = await cli([path.join(dir, 'study'), '--out', path.join(dir, 'csv')]);
    assert.equal(code, 0, stderr);
    // link.edf and linkdir/actual.edf are the same file reached two ways, so it converts
    // once: plain.edf and the linked recording.
    assert.match(stderr, /Converted 2 of 2 recordings/u);

    // The two ways in are `link.edf`, which is a link, and `linkdir/actual.edf`, which is a
    // real file inside a linked folder. The name that is not a link wins, so the output
    // keeps the shape the folder has rather than flattening it under the link's name.
    const written = (await readdir(path.join(dir, 'csv'))).sort();
    assert.deepEqual(written, ['linkdir', 'plain'], `found ${written}`);
    const linked = await readFile(path.join(dir, 'csv', 'linkdir', 'actual', 'signals.csv'), 'utf8');
    assert.equal(linked.split('\n')[0], 'time_s,ch1,ch2', 'the link resolved to its target');
  });

  it('converts a recording reachable two ways only once', async () => {
    const dir = await stage({ 'data/one.edf': 'tiny.edf' });
    await symlink(path.join(dir, 'data', 'one.edf'), path.join(dir, 'data', 'alias.edf'));

    const { code, stderr } = await cli([
      path.join(dir, 'data'), '--out', path.join(dir, 'out'), '--quiet',
    ]);
    assert.equal(code, 0, stderr);
    // A folder was named, so --out is a parent whether it holds one recording or fifty, and
    // the survivor is named after the recording rather than the link pointing at it.
    assert.deepEqual(await readdir(path.join(dir, 'out')), ['one']);
    assert.ok((await readdir(path.join(dir, 'out', 'one'))).includes('signals.csv'));
  });

  it('reads two spellings of one path as one name, not two', async (t) => {
    /*
      A recording named both directly and through a folder keeps the position the folder gives
      it — that is the documented rule, and the depth comparison in `outnames` is what applies
      it. It was never reached: the comparison above it settled the two names on lexicographic
      order of the paths *as typed*, so `study/night-01/rec.edf` and `./study/night-01/rec.edf`
      were two different names for one file.

      What that decided was not cosmetic. With a `study/rec.edf` beside it, one spelling
      converted both recordings and exited 0, and the other was refused — "would both be
      converted into "out/rec", so one would overwrite the other" — exit 2, nothing written.
      A leading `./` decided whether the run happened.
    */
    const dir = await stage({
      'study/night-01/rec.edf': 'tiny.edf',
      // The sibling whose bare name collides, which is what turns the disagreement into a
      // refusal rather than a rename.
      'study/rec.edf': 'mixed-rates.edf',
    });
    const study = path.join(dir, 'study');
    const nested = path.join('study', 'night-01', 'rec.edf');

    const spellings = [
      path.join(dir, nested),
      `.${path.sep}${nested}`,
      nested,
    ];
    const written = [];
    for (const [index, spelling] of spellings.entries()) {
      const out = path.join(dir, `out${index}`);
      // The relative spellings have to be read from the staging directory to mean anything.
      const ran = await cli([study, spelling, '--out', out, '--quiet'], { cwd: dir });
      assert.equal(ran.code, 0, `spelled "${spelling}" was refused:\n${ran.stderr}`);
      written.push((await readdir(out)).sort().join(','));
    }
    assert.equal(new Set(written).size, 1, `spellings disagreed: ${written.join(' | ')}`);
    assert.equal(written[0], 'night-01,rec', 'the folder gives the nested one its position');
    t.diagnostic(`three spellings, one answer: ${written[0]}`);
  });

  it('picks the same name for a folder reached two ways, whatever the order', async () => {
    // 0.4.29 settled this for two names of one file and left the directory above it deciding
    // by accident: the walk was a stack popped from the back, so which of two names for one
    // folder was visited first came down to readdir order, and the loser was skipped as
    // already seen. `aaa-real/` beside `zzz-alias -> aaa-real` converted into
    // <out>/zzz-alias/ — the link's name, chosen by a hash order that differs between
    // filesystems. Both orderings of the names are checked, so passing cannot be luck.
    for (const [real, alias] of [['aaa-real', 'zzz-alias'], ['zzz-real', 'aaa-alias']]) {
      const dir = await stage({ [`study/${real}/rec.edf`]: 'tiny.edf' });
      await symlink(path.join(dir, 'study', real), path.join(dir, 'study', alias));

      const out = path.join(dir, 'csv');
      const { code, stderr } = await cli([path.join(dir, 'study'), '--out', out, '--quiet']);
      assert.equal(code, 0, stderr);
      assert.deepEqual(
        await readdir(out),
        [real],
        `the folder's own name must win over the link, not "${alias}"`,
      );
    }
  });

  it('keeps the batch shape when two names turn out to be one recording', async () => {
    /*
      The shape of a run — whether --out is a parent, whether --json is JSON Lines — is
      decided by what was named. It was decided by what survived deduplication, so naming a
      recording and a symbolic link to it made the run stop being a batch: the files landed
      in --out itself rather than in a directory under it, and --json printed one indented
      document. Two genuinely different recordings gave the other shape from the same flags.
    */
    const dir = await stage({ 'one.edf': 'tiny.edf' });
    await symlink(path.join(dir, 'one.edf'), path.join(dir, 'alias.edf'));

    for (const order of [['one.edf', 'alias.edf'], ['alias.edf', 'one.edf']]) {
      const out = path.join(dir, `out-${order[0]}`);
      const { code, stderr } = await cli([
        ...order.map((name) => path.join(dir, name)),
        '--out', out, '--quiet',
      ]);
      assert.equal(code, 0, stderr);
      assert.deepEqual(await readdir(out), ['one'], `given ${order.join(' ')}`);
    }

    // And --json stays JSON Lines, one compact object rather than an indented document.
    const { stdout } = await cli([
      path.join(dir, 'one.edf'), path.join(dir, 'alias.edf'), '--out', path.join(dir, 'j'), '--json',
    ]);
    const lines = stdout.trimEnd().split('\n');
    assert.equal(lines.length, 1, stdout);
    assert.doesNotThrow(() => JSON.parse(lines[0]));
  });

  it('picks the same name whether a recording is named directly or through its folder', async () => {
    /*
      The tie-break above settles two *paths* for one recording. This is one path with two
      *names*: a folder gives the recording its position inside the folder, `night-01/rec`,
      and naming the file directly gives it its bare `rec`. Whichever the loop met first won,
      so argument order decided the output directory's name — and, once a sibling
      `study/rec.edf` was in play, decided whether the run happened at all: the bare name
      collides with that sibling, so one order was refused with exit 2 while the other
      converted both.

      The nested name wins. It is what the folder promised, and it is the one that does not
      collide, since collapsing a recording to its bare name is what puts it on a sibling.
    */
    const dir = await stage({ 'study/night-01/rec.edf': 'tiny.edf' });
    const folder = path.join(dir, 'study');
    const file = path.join(folder, 'night-01', 'rec.edf');

    for (const [label, order] of [['folder first', [folder, file]], ['file first', [file, folder]]]) {
      const out = path.join(dir, `out-${label.replace(' ', '-')}`);
      const { code, stderr } = await cli([...order, '--out', out, '--quiet']);
      assert.equal(code, 0, stderr);
      assert.deepEqual(
        (await readdir(path.join(out, 'night-01'))).sort(),
        ['rec'],
        `${label} named it differently`,
      );
      assert.deepEqual((await readdir(out)).sort(), ['night-01'], `${label} converted it twice`);
    }

    // And with a sibling that wants the bare name, both orders convert both recordings.
    await writeFile(path.join(folder, 'rec.edf'), await readFile(fixture('annotations.edf')));
    for (const [label, order] of [['folder first', [folder, file]], ['file first', [file, folder]]]) {
      const out = path.join(dir, `both-${label.replace(' ', '-')}`);
      const { code, stderr } = await cli([...order, '--out', out, '--quiet']);
      assert.equal(code, 0, `${label}:\n${stderr}`);
      assert.deepEqual((await readdir(out)).sort(), ['night-01', 'rec'], label);
    }
  });

  it('picks the same name for a recording reached two ways, whatever the order', async () => {
    // The first arrival won, so the output directory was named by argument order:
    // `edf2csv data/one.edf data/alias.edf` wrote out/one and the same two swapped wrote
    // out/alias. A shell orders a glob however it likes, and inside a folder it was whatever
    // readdir returned — which differs between filesystems, so copying a study to another
    // machine could rename its output. Both tie-breaks are properties of the names.
    const dir = await stage({ 'data/one.edf': 'tiny.edf', 'data/other.edf': 'annotations.edf' });
    const alias = path.join(dir, 'data', 'alias.edf');
    await symlink(path.join(dir, 'data', 'one.edf'), alias);

    for (const order of [['one.edf', 'alias.edf'], ['alias.edf', 'one.edf']]) {
      const out = path.join(dir, `out-${order[0]}`);
      const { code, stderr } = await cli([
        ...order.map((name) => path.join(dir, 'data', name)),
        path.join(dir, 'data', 'other.edf'), '--out', out, '--quiet',
      ]);
      assert.equal(code, 0, stderr);
      assert.deepEqual(
        (await readdir(out)).sort(),
        ['one', 'other'],
        `named after the link instead of the recording, given ${order.join(' ')}`,
      );
    }

    // With no name of its own to prefer — two links and no recording among them — the path
    // that sorts first wins, which is still an answer that does not move.
    const both = await stage({ 'real.edf': 'tiny.edf', 'data/other.edf': 'annotations.edf' });
    for (const name of ['zzz.edf', 'aaa.edf']) {
      await symlink(path.join(both, 'real.edf'), path.join(both, 'data', name));
    }
    for (const order of [['zzz.edf', 'aaa.edf'], ['aaa.edf', 'zzz.edf']]) {
      const out = path.join(both, `out-${order[0]}`);
      const { stderr } = await cli([
        ...order.map((name) => path.join(both, 'data', name)),
        path.join(both, 'data', 'other.edf'), '--out', out, '--quiet',
      ]);
      assert.deepEqual((await readdir(out)).sort(), ['aaa', 'other'], `given ${order.join(' ')}: ${stderr}`);
    }
  });

  it('puts a recording in the same place however many siblings it has', async () => {
    // What --out means was decided by counting the recordings, so `edf2csv study --out csv`
    // wrote csv/signals.csv while the study held one night and csv/night-01/rec/signals.csv
    // once it held two: adding a recording moved the output of one that had not changed.
    // The same count made the destination turn on things nobody had touched — a night on an
    // unmounted drive, a sub-directory that could not be read — since losing an input was
    // enough to change where the survivors landed.
    const alone = await stage({ 'study/night-01/rec.edf': 'tiny.edf' });
    const beside = await stage({
      'study/night-01/rec.edf': 'tiny.edf',
      'study/night-02/rec.edf': 'tiny.edf',
    });

    for (const dir of [alone, beside]) {
      const { code, stderr } = await cli([
        path.join(dir, 'study'), '--out', path.join(dir, 'csv'), '--quiet',
      ]);
      assert.equal(code, 0, stderr);
    }

    const first = path.join('csv', 'night-01', 'rec', 'signals.csv');
    assert.deepEqual(
      await readFile(path.join(alone, first), 'utf8'),
      await readFile(path.join(beside, first), 'utf8'),
      'the same recording, in the same place, whether or not it has a neighbour',
    );

    // Naming the recording itself still means the output directory itself.
    const named = await cli([
      path.join(alone, 'study', 'night-01', 'rec.edf'),
      '--out', path.join(alone, 'direct'), '--quiet',
    ]);
    assert.equal(named.code, 0, named.stderr);
    assert.ok((await readdir(path.join(alone, 'direct'))).includes('signals.csv'));
  });

  it('reports a dangling link whatever it is called, and keeps the survivors in place', async () => {
    // A study kept as one folder per night, with one night linked to a drive that is not
    // mounted. The link carries no `.edf` name, so it was skipped in silence — and losing it
    // left a single recording, which used to move the survivor's output as well.
    const dir = await stage({ 'study/night-01/rec.edf': 'tiny.edf' });
    await symlink(path.join(dir, 'nowhere'), path.join(dir, 'study', 'night-02'));

    const { code, stderr } = await cli([
      path.join(dir, 'study'), '--out', path.join(dir, 'csv'), '--quiet',
    ]);
    assert.notEqual(code, 0, 'a recording that could not be reached is not a success');
    assert.match(stderr, /night-02: could not be read/u);
    assert.ok(
      (await readdir(path.join(dir, 'csv', 'night-01', 'rec'))).includes('signals.csv'),
      'the night that was mounted lands where it would have landed anyway',
    );
  });

  it('reports a folder it could not read instead of stepping over it', async (t) => {
    // Skipping it in silence meant a folder holding three recordings, one inside a
    // sub-directory without read permission, converted two and said "Converted 2 of 2
    // recordings" — a total that agreed with itself and with nothing else. That is the
    // failure 0.4.4 fixed for symbolic links, arriving by a different route.
    // Skipped, not returned: a return is reported as a pass, and a suite run as root would
    // have counted this among the tests that held over a check that never ran.
    if (process.getuid?.() === 0) {
      t.skip('root reads every folder, so there is no unreadable one to report');
      return;
    }

    const dir = await stage({
      'study/open/a.edf': 'tiny.edf',
      'study/locked/b.edf': 'annotations.edf',
      'study/top.edf': 'mixed-rates.edf',
    });
    const locked = path.join(dir, 'study', 'locked');
    await chmod(locked, 0o000);
    try {
      const { code, stderr } = await cli([path.join(dir, 'study'), '--out', path.join(dir, 'out')]);
      assert.equal(code, 1, 'a folder that could not be read is not a clean run');
      assert.match(stderr, /locked: could not be read/u);
      // What could be read is still converted.
      assert.deepEqual((await readdir(path.join(dir, 'out'))).sort(), ['open', 'top']);
    } finally {
      await chmod(locked, 0o755);
    }
  });

  it('refuses two names that a normalising filesystem would make one', async (t) => {
    if (process.platform !== 'darwin') {
      t.skip('only HFS+ and APFS fold normalisation; elsewhere these are two directories');
      return;
    }

    // The duplicate-destination guard case-folded but never normalised, so `café` written as
    // e + U+0301 and `café` written as U+00E9 stayed two JavaScript strings while being one
    // directory on APFS. Two recordings therefore both passed the check and both converted
    // into the same place: signals.csv from one beside signals_256hz.csv from the other,
    // under a single metadata.json naming one of them, "Converted 2 of 2 recordings", exit 0.
    // Different extensions are what let the two files coexist while their stems collide.
    const dir = await stage({});
    await mkdir(path.join(dir, 'study'), { recursive: true });
    await writeFile(path.join(dir, 'study', 'caf\u00e9.edf'), await readFile(fixture('tiny.edf')));
    await writeFile(path.join(dir, 'study', 'cafe\u0301.bdf'), await readFile(fixture('biosemi.bdf')));
    assert.equal((await readdir(path.join(dir, 'study'))).length, 2, 'the two files must coexist');

    for (const extra of [[], ['--force']]) {
      const out = path.join(dir, `csv${extra.length}`);
      const { code, stderr } = await cli([path.join(dir, 'study'), '--out', out, ...extra]);
      assert.equal(code, 2, `expected a refusal${extra.length ? ' even with --force' : ''}`);
      assert.match(stderr, /would both be converted into/u);
      assert.equal(await exists(out), false, 'and nothing may be written');
    }
  });

  it('decides what --out means from what was named, not from what a folder held', async () => {
    // 0.4.20 took this decision off the recording count; the flag it left behind answered
    // "did any input come from a directory" rather than "was a directory named", which is
    // the same thing only when the directory yielded something. So
    // `edf2csv study named.edf --out csv` wrote csv/named/ while the study held recordings
    // and csv/signals.csv once it held none: whether an unrelated folder happened to contain
    // anything decided where a different recording's output went.
    const dir = await stage({ 'study/night-01/rec.edf': 'tiny.edf', 'named.edf': 'tiny.edf' });
    await mkdir(path.join(dir, 'blank'), { recursive: true });

    const withRecordings = path.join(dir, 'a');
    const full = await cli([
      path.join(dir, 'study'), path.join(dir, 'named.edf'), '--out', withRecordings, '--quiet',
    ]);
    assert.equal(full.code, 0, full.stderr);

    const withNone = path.join(dir, 'b');
    const empty = await cli([
      path.join(dir, 'blank'), path.join(dir, 'named.edf'), '--out', withNone, '--quiet',
    ]);
    assert.equal(empty.code, 0, empty.stderr);

    // The named recording lands in the same place either way.
    for (const out of [withRecordings, withNone]) {
      assert.ok(
        (await readdir(path.join(out, 'named'))).includes('signals.csv'),
        `named.edf did not land in ${out}/named`,
      );
    }

    // And naming one recording on its own still means the output directory itself.
    const alone = path.join(dir, 'c');
    await cli([path.join(dir, 'named.edf'), '--out', alone, '--quiet']);
    assert.ok((await readdir(alone)).includes('signals.csv'));
  });

  it('passes a value beginning with a dash to its children unambiguously', async () => {
    // Child argv was built as two arguments per option, so a value beginning with a dash was
    // another option as far as the child's parser was concerned: `--out ./-nightly` reached
    // it as `--out` followed by `-nightly`, and the child died on "Option '--out' argument is
    // ambiguous" while the serial path converted the same command without complaint. A
    // leading dash is not exotic — path.join produces one from a folder given as `.`.
    const dir = await stage({ 'in/a.edf': 'tiny.edf', 'in/b.edf': 'tiny.edf' });
    const awkward = path.join(dir, '-nightly');

    const parallel = await cli([path.join(dir, 'in'), '--out', awkward, '--jobs', '2', '--quiet']);
    assert.equal(parallel.code, 0, `--jobs refused a destination serial accepts:\n${parallel.stderr}`);
    assert.deepEqual((await readdir(awkward)).sort(), ['a', 'b']);

    // And it produces exactly what the serial path does.
    const serial = path.join(dir, '-serial');
    await cli([path.join(dir, 'in'), '--out', serial, '--quiet']);
    for (const name of ['a', 'b']) {
      assert.equal(
        await readFile(path.join(serial, name, 'signals.csv'), 'utf8'),
        await readFile(path.join(awkward, name, 'signals.csv'), 'utf8'),
      );
    }
  });

  it('states a recording\'s length the way --info states it', async () => {
    // The message whose job is to tell you how long the recording actually is rendered it as
    // a bare number of seconds, while --info printed the humanised form for the same file in
    // the same session: "6m 40s" against "400s", and "7950s recording" on an overnight file,
    // leaving the reader to divide by 3600 to judge whether their --start was reasonable.
    // cli-reference.md has always documented it humanised, a form no input could produce.
    const info = await cli([fixture('long-stream.edf'), '--info']);
    const duration = /Duration\s+(\S+(?: \S+)*?)\s+\(/u.exec(info.stdout);
    assert.ok(duration, info.stdout);
    assert.equal(duration[1], '6m 40s');

    const past = await cli([fixture('long-stream.edf'), '--start', '10m', '--out', await outDir()]);
    assert.equal(past.code, 2, past.stderr);
    assert.match(past.stderr, /at or past the end of this 6m 40s recording/u);
    // The typed value still comes back exactly as it was written.
    assert.match(past.stderr, /--start "10m"/u);

    // A recording short enough that the two renderings coincide is unchanged, which is the
    // case the reference's other example uses.
    const short = await cli([fixture('tiny.edf'), '--start', '600s', '--out', await outDir()]);
    assert.match(short.stderr, /at or past the end of this 2s recording/u);
  });

  it('describes a recording that does not start at zero by its length, not its end', async () => {
    /*
      The end of a recording is its length only when it begins at zero, and one timed from
      its first record's timekeeping TAL need not. A file whose records run 1000s to 1003s is
      three seconds long; `--start 5000` called it "this 16m 43s recording", while --info two
      lines away said "Duration 3s". Same file, same session, two answers.

      And a window before such a recording was told it "is inside the recording but lands
      where there is no data — past the last sample, or inside a gap in a discontinuous
      file", when it sits entirely before the first sample and neither explanation applies.
    */
    const dir = await mkdtemp(path.join(tmpdir(), 'edf2csv-shifted-'));
    temporaries.push(dir);
    const { writeEdf } = await import('./fixtures/edf-writer.mjs');
    const T = String.fromCharCode(0x14);
    const Z = String.fromCharCode(0x00);
    const shifted = path.join(dir, 'shifted.edf');
    writeEdf({
      path: shifted,
      reserved: 'EDF+C',
      numRecords: 3,
      recordDuration: 1,
      talsForRecord: (record) => `+${1000 + record}${T}${T}${Z}`,
      signals: [
        { label: 'EEG', dimension: 'uV', physMin: -100, physMax: 100, digMin: -2048,
          digMax: 2047, samplesPerRecord: 4, gen: (r, s) => r * 4 + s },
        { label: 'EDF Annotations', dimension: '', physMin: -1, physMax: 1, digMin: -32768,
          digMax: 32767, samplesPerRecord: 60, annotations: true },
      ],
    });

    const past = await cli([shifted, '--start', '5000', '--out', path.join(dir, 'a')]);
    assert.equal(past.code, 2, past.stderr);
    assert.match(past.stderr, /this 3s recording, which runs from 1000s to 1003s/u, past.stderr);
    assert.doesNotMatch(past.stderr, /16m 43s/u, past.stderr);

    const before = await cli([shifted, '--start', '0', '--end', '1', '--out', path.join(dir, 'b')]);
    assert.equal(before.code, 0, before.stderr);
    assert.match(before.stderr, /This recording starts at 1000\.000s/u, before.stderr);
    assert.doesNotMatch(before.stderr, /inside a gap in a discontinuous file/u, before.stderr);

    // A window that really does land in a gap keeps the explanation that fits it.
    const gap = await cli([
      fixture('discontinuous.edf'), '--start', '3', '--end', '9', '--out', path.join(dir, 'c'),
    ]);
    assert.match(gap.stderr, /inside a gap in a discontinuous file/u, gap.stderr);
  });

  it('says where signals.csv went when there was nothing to put in it', async () => {
    // Selecting a channel that carries zero samples per record leaves no table to write, so
    // the run produces channels.csv and metadata.json and no signals.csv — while the
    // documentation says signals.csv is written unless --annotations-only was passed. The
    // NO_SAMPLES warning explained the channel; nothing explained the missing file.
    const dir = await outDir();
    const converted = await cli([
      fixture('single-rate-empty-channel.edf'), '--channels', 'unused', '--out', dir,
    ]);
    assert.equal(converted.code, 0, converted.stderr);
    assert.match(converted.stderr, /No signal file is written/u);
    assert.deepEqual((await readdir(dir)).sort(), ['channels.csv', 'metadata.json']);

    /*
      And `--info` says it too, which it did not.

      The warning was built inline in `convert()`, so the one mode whose purpose is to say
      what a conversion will do carried a shorter warning list than the conversion — and
      `--info --strict`, documented as a cheap way to screen a directory before converting it,
      exited 0 where converting exits 1. Both paths ask one function now.
    */
    const predicted = await cli([
      fixture('single-rate-empty-channel.edf'), '--info', '--channels', 'unused',
    ]);
    assert.match(predicted.stderr, /No signal file is written/u, predicted.stderr);

    // A recording holding nothing but annotations arrives at the same place by the other
    // route, and gets the other wording; the two must agree between the modes as well.
    for (const mode of [['--info'], ['--out', await outDir()]]) {
      const { stderr } = await cli([fixture('annotations-only.edf'), ...mode]);
      assert.match(
        stderr,
        /No signal file is written: there is no signal data in this recording/u,
        `${mode[0]}: ${stderr}`,
      );
    }

    // And --info stops calling that channel "(not selected)" when it is exactly what was
    // selected — the table contradicted the warning printed below it.
    const info = await cli([
      fixture('single-rate-empty-channel.edf'), '--info', '--channels', 'unused',
    ]);
    const row = info.stdout.split('\n').find((l) => l.includes('unused'));
    assert.match(row, /\(no samples\)/u, row);

    // A channel that has samples and was not selected still says so — "(no samples)" is
    // about what the file gives the channel, and takes precedence because it is true whether
    // or not the channel was asked for.
    const real = info.stdout.split('\n').find((l) => l.includes('real'));
    assert.match(real, /\(not selected\)/u, real);
  });

  it('does not blame the selection when there was nothing to select', async () => {
    /*
      Same missing file, a different reason for it, and the warning gave the first reason for
      the second case. A recording of nothing but EDF+ annotations reached the branch above
      and was told that "every channel selected carries zero samples per data record", that
      "channels.csv still describes them", and to run --info to see "which channels do carry
      samples" — three statements about channels, printed directly beneath a warning saying
      the file has none. Its channels.csv is a header row and nothing else.

      `--stdout` on the same file distinguishes the two cases, and `--info` prints one
      accurate line; this was the only path that did not.
    */
    const dir = await outDir();
    const converted = await cli([fixture('annotations-only.edf'), '--out', dir]);
    assert.equal(converted.code, 0, converted.stderr);
    assert.match(converted.stderr, /no signal data in this recording/u);
    assert.doesNotMatch(converted.stderr, /every channel selected/u);
    assert.doesNotMatch(converted.stderr, /every channel's samples per record/u);

    // The hint's two claims, both checkable: the events are in annotations.csv, and
    // channels.csv lists signal channels so it lists none.
    const channels = await readFile(path.join(dir, 'channels.csv'), 'utf8');
    assert.equal(channels.trimEnd().split('\n').length, 1, 'channels.csv is a header row alone');
    const events = await readFile(path.join(dir, 'annotations.csv'), 'utf8');
    assert.ok(events.trimEnd().split('\n').length > 1, 'and the events are where the hint says');

    // The other route keeps its own wording, which is true of it and not of this one.
    const selected = await cli([
      fixture('single-rate-empty-channel.edf'), '--channels', 'unused', '--out', await outDir(),
    ]);
    assert.match(selected.stderr, /every channel selected/u);
  });

  it('does not promise nothing for a run that writes a file', async () => {
    // The estimate describes the signal tables, so under --annotations-only there was
    // nothing to describe and the line read "Would write 0 rows, roughly 0 B." — for a
    // conversion that goes on to write annotations.csv with three events in it. --info
    // exists to say what a conversion will do, so asserting it will write nothing when it
    // will write a file is the one thing it must not do.
    const withEvents = await cli([fixture('annotations.edf'), '--info', '--annotations-only']);
    assert.equal(withEvents.code, 0, withEvents.stderr);
    assert.ok(!/Would write 0 rows/u.test(withEvents.stdout), withEvents.stdout);
    assert.match(withEvents.stdout, /Would write annotations\.csv and channels\.csv/u);
    // On a continuous recording the event count needs the annotation channel read record by
    // record, which is the scan --info exists to avoid, so it says so rather than inventing a
    // number: this file is read only as far as its sixteenth record.
    assert.match(withEvents.stdout, /cannot be told from the header/u);
    assert.ok(!withEvents.stdout.includes('signals.csv'), 'no signal file is named');

    /*
      A discontinuous one is a different matter, and got the same sentence anyway.

      Every record start of an EDF+D file has to be read out of the annotation channel, because
      that is where its record times live — so by the time this line is printed the events have
      been read and counted, and "how many events there are cannot be told from the header" is
      an answer about the header to a question the run has already settled. It is the same
      shape as the "0 rows" this test was written for: --info declining to say what a
      conversion will do, on the one mode whose whole purpose is saying it.
    */
    for (const [name, expected] of [['lost-timekeeping-d.edf', 3], ['discontinuous.edf', 0]]) {
      const described = await cli([fixture(name), '--info', '--annotations-only']);
      assert.equal(described.code, 0, described.stderr);
      assert.ok(
        !/cannot be told from the header/u.test(described.stdout),
        `${name}: the events were read; the count is not unknowable\n${described.stdout}`,
      );
      const said = /Would write annotations\.csv with (\d+) events?/u.exec(described.stdout);
      assert.ok(said, `${name}: no count was given:\n${described.stdout}`);

      const out = await outDir();
      await cli([fixture(name), '--out', out, '--annotations-only', '--quiet']);
      const rows = (await readFile(path.join(out, 'annotations.csv'), 'utf8')).trimEnd().split('\n');
      assert.equal(Number(said[1]), rows.length - 1, `${name}: predicted ${said[1]} events`);
      assert.equal(Number(said[1]), expected, `${name}: the fixture changed under this test`);
    }

    // And the count follows the window, which filters the events as it filters the rows.
    const windowed = await cli([
      fixture('lost-timekeeping-d.edf'), '--info', '--annotations-only', '--start', '2',
    ]);
    const narrowed = /Would write annotations\.csv with (\d+) events?/u.exec(windowed.stdout);
    assert.ok(narrowed, windowed.stdout);
    const out = await outDir();
    await cli([
      fixture('lost-timekeeping-d.edf'), '--out', out, '--annotations-only', '--start', '2',
      '--quiet',
    ]);
    const rows = (await readFile(path.join(out, 'annotations.csv'), 'utf8')).trimEnd().split('\n');
    assert.equal(Number(narrowed[1]), rows.length - 1, 'the windowed count must match too');
    assert.ok(Number(narrowed[1]) < 3, 'the window has to have dropped something');

    const dir = await outDir();
    await cli([fixture('annotations.edf'), '--out', dir, '--annotations-only', '--quiet']);
    const events = (await readFile(path.join(dir, 'annotations.csv'), 'utf8')).trimEnd().split('\n');
    assert.equal(events.length - 1, 3, 'the run it described did write events');

    // A file with no annotation channel gets told that too, rather than the same sentence.
    const without = await cli([fixture('tiny.edf'), '--info', '--annotations-only']);
    assert.match(without.stdout, /no annotations\.csv either/u);

    // And an ordinary --info still reports rows and bytes.
    const ordinary = await cli([fixture('annotations.edf'), '--info']);
    assert.match(ordinary.stdout, /Would write 300 rows, roughly/u);

    /*
      And names the events file, which this line described every run except the ones that
      write it. A recording carrying signals *and* events falls past the branch above — the
      one for runs whose whole output is the events — to this estimate, which is about the
      signal tables, so `--info` on an ordinary EDF+ recording listed three of the four files
      a conversion leaves behind and never mentioned the one holding the scoring.
    */
    assert.match(ordinary.stdout, /Would write 300 rows, roughly [^\n]*, and annotations\.csv\./u,
      ordinary.stdout);
    // Named as it will be written, and left out of the run that writes no sidecar at all.
    const compressed = await cli([fixture('annotations.edf'), '--info', '--gzip']);
    assert.match(compressed.stdout, /, and annotations\.csv\.gz\./u, compressed.stdout);
    const streamed = await cli([fixture('annotations.edf'), '--info', '--stdout']);
    assert.doesNotMatch(streamed.stdout, /and annotations\.csv/u, streamed.stdout);
    // And the count comes along on a file whose events --info has already read.
    const counted = await cli([fixture('lost-timekeeping-d.edf'), '--info']);
    assert.match(counted.stdout, /, and annotations\.csv with 3 events\./u, counted.stdout);
    // A recording with no annotation channel gains nothing.
    const plain = await cli([fixture('tiny.edf'), '--info']);
    assert.doesNotMatch(plain.stdout, /annotations\.csv/u, plain.stdout);
  });

  it('names the recording in a batch warning when --quiet removes the header', async () => {
    /*
      A batch prints `[n/m] <path>` before each recording, and that header is what pairs a
      warning with the file it came from. --quiet suppresses it — the summary line it is
      documented to suppress — and took the attribution with it: two recordings, two
      warnings, no way to tell which raised which, while `error:` lines in the same run stay
      named. Same shape as the --info defect 0.5.34 fixed.
    */
    const dir = await mkdtemp(path.join(tmpdir(), 'edf2csv-quiet-'));
    temporaries.push(dir);
    for (const [name, source] of [
      ['night-01.edf', 'mixed-rates.edf'],
      ['night-02.edf', 'truncated.edf'],
    ]) {
      await writeFile(path.join(dir, name), await readFile(fixture(source)));
    }

    const quiet = await cli([dir, '--out', path.join(dir, 'out'), '--quiet']);
    assert.match(quiet.stderr, /warning: .*night-01\.edf: Channels use 3 different sampling/u);
    assert.match(quiet.stderr, /warning: .*night-02\.edf: The header declares 10 data records/u);

    // With the header there to do the pairing, the warnings say what they always said.
    const loud = await cli([dir, '--out', path.join(dir, 'out2')]);
    assert.match(loud.stderr, /^\[1\/2\] /mu);
    assert.match(loud.stderr, /^warning: Channels use 3 different sampling/mu);

    // And one recording has nothing to be confused with.
    const single = await cli([fixture('mixed-rates.edf'), '--out', await outDir(), '--quiet']);
    assert.match(single.stderr, /^warning: Channels use 3 different sampling/mu);

    /*
      And under --jobs, which 0.5.49 missed: it keyed the naming off the child's own `batch`
      flag, and a forked child does not have one. It is handed a single recording and a
      single destination, so it believes it is a single conversion and says nothing — leaving
      the parallel path exactly as the serial path had been, minus even a stable order to
      guess the attribution from.
    */
    const parallel = await cli([dir, '--out', path.join(dir, 'out3'), '--quiet', '--jobs', '2']);
    assert.equal(parallel.code, 0, parallel.stderr);
    assert.match(parallel.stderr, /warning: .*night-01\.edf: Channels use 3 different sampling/u,
      parallel.stderr);
    assert.match(parallel.stderr, /warning: .*night-02\.edf: The header declares 10 data records/u,
      parallel.stderr);

    // Not twice, when the header is there to do the pairing.
    const loudJobs = await cli([dir, '--out', path.join(dir, 'out4'), '--jobs', '2']);
    assert.match(loudJobs.stderr, /^warning: Channels use 3 different sampling/mu, loudJobs.stderr);
    assert.doesNotMatch(loudJobs.stderr, /warning: .*night-01\.edf: /u, loudJobs.stderr);
  });

  it('reports a window that selects nothing, which is a fact about the plan', async () => {
    /*
      EMPTY_WINDOW was pushed from the rows a conversion actually wrote, so --info never said
      it: `--info --start 0.31 --end 0.39` on a 10 Hz recording printed "Would write 0 rows"
      with no warning and exited 0 under --strict, while converting that window warned and
      exited 1. The hint reads "Run with --info to see where the records actually sit",
      advising the reader into the one mode that would not tell them.
    */
    const window = ['--start', '0.31', '--end', '0.39'];
    const codes = async (args) =>
      JSON.parse((await cli([...args, '--json'])).stdout).warnings.map((w) => w.code);

    assert.deepEqual(await codes([fixture('tiny.edf'), '--info', ...window]), ['EMPTY_WINDOW']);
    assert.deepEqual(
      await codes([fixture('tiny.edf'), '--out', await outDir(), ...window]),
      ['EMPTY_WINDOW'],
      'and exactly once, not twice',
    );
    assert.equal((await cli([fixture('tiny.edf'), '--info', '--strict', ...window])).code, 1);

    // A window that selects something says nothing, and neither does a recording with no
    // signal channels — it has no signal files for a window to be empty of.
    assert.deepEqual(await codes([fixture('tiny.edf'), '--info', '--start', '0', '--duration', '1']), []);
    assert.ok(!(await codes([fixture('annotations-only.edf'), '--info'])).includes('EMPTY_WINDOW'));
  });

  it('reports an unreadable timekeeping TAL it read, on a continuous recording', async () => {
    /*
      --info avoids scanning every record on a continuous file: it reads at most sixteen to
      find the origin. That read decodes the TAL and sees it fail — and the count was
      hard-coded to zero at the call site, so the failure was read and thrown away. The file
      raised ANNOTATION_DECODE_FAILED when converted and nothing under --info, while its
      byte-identical EDF+D twin, differing only in a reserved field that has nothing to do
      with the defect, raised it both ways.
    */
    // Matched on the code rather than the sentence: the continuous and discontinuous paths
    // word this differently, and the point is that both raise it at all.
    const codes = async (args) =>
      new Set(JSON.parse((await cli([...args, '--json'])).stdout).warnings.map((w) => w.code));

    for (const name of ['lost-timekeeping.edf', 'lost-timekeeping-d.edf']) {
      const fromInfo = await codes([fixture(name), '--info']);
      assert.ok(fromInfo.has('ANNOTATION_DECODE_FAILED'), `${name}: --info said nothing`);

      const fromRun = await codes([fixture(name), '--out', await outDir(), '--quiet']);
      assert.ok(fromRun.has('ANNOTATION_DECODE_FAILED'), `${name}: the conversion said nothing`);

      // And --strict agrees with itself across the two modes.
      assert.equal((await cli([fixture(name), '--info', '--strict'])).code, 1, name);
    }

    // A recording whose timekeeping is readable says nothing, either way.
    const quiet = await codes([fixture('annotations.edf'), '--info']);
    assert.ok(!quiet.has('ANNOTATION_DECODE_FAILED'), [...quiet].join());
  });

  it('says --strict is why it failed in the mode that writes nothing, too', async () => {
    /*
      A conversion under `--strict` states its verdict — "--strict: 1 warning raised, so this
      run is reported as a failure" — because a run that exits 1 having written every file it
      meant to is not something the exit code says on its own. `--info --strict` returned the
      same code and printed nothing.

      Which matters more there, not less. Exit 1 out of `--info` otherwise means the recording
      could not be read, and screening a directory is what this combination is documented for,
      so a script had no way to tell a broken file from one that merely raised a warning. Under
      `--json` there was nothing at all to go on: a well-formed report on stdout, an empty
      stderr, and a 1.
    */
    const noisy = fixture('mixed-rates.edf');
    const verdict = /--strict: 1 warning raised, so this run is reported as a failure\./u;

    // The sentence is wrapped to the terminal width, so it is read with runs of space collapsed.
    const unwrapped = (text) => text.replace(/\s+/gu, ' ').trim();

    for (const extra of [[], ['--json'], ['--quiet']]) {
      const { code, stderr } = await cli([noisy, '--info', '--strict', ...extra]);
      assert.equal(code, 1, `--info --strict ${extra.join(' ')} exited ${code}`);
      assert.match(unwrapped(stderr), verdict, stderr);
      assert.match(
        unwrapped(stderr),
        /Nothing was written either way, since --info converts nothing\./u,
        'it claims output that never existed',
      );
    }

    // The conversion keeps its own closing clause, which is the half that differs.
    const converted = await cli([noisy, '--out', await outDir(), '--strict']);
    assert.equal(converted.code, 1);
    assert.match(unwrapped(converted.stderr), /The output was still written\./u);

    // And a recording with nothing to say still exits 0 in both modes.
    assert.equal((await cli([fixture('tiny.edf'), '--info', '--strict'])).code, 0);
    assert.equal((await cli([fixture('tiny.edf'), '--out', await outDir(), '--strict'])).code, 0);
  });

  it('does not promise nothing for a recording that has no signal channels', async () => {
    /*
      0.4.51 removed "Would write 0 rows, roughly 0 B." for `--annotations-only`. A recording
      that simply has no signal channels reaches the same state by a different route — no
      rate groups to describe — and got the same sentence, for a conversion that writes an
      annotations.csv with events in it beside channels.csv and metadata.json.
    */
    const { code, stdout } = await cli([fixture('annotations-only.edf'), '--info']);
    assert.equal(code, 0);
    assert.ok(!/Would write 0 rows/u.test(stdout), stdout);
    assert.match(stdout, /Would write annotations\.csv and channels\.csv/u);

    // And the conversion it described does write them.
    const dir = await outDir();
    await cli([fixture('annotations-only.edf'), '--out', dir, '--quiet']);
    assert.deepEqual(
      (await readdir(dir)).sort(),
      ['annotations.csv', 'channels.csv', 'metadata.json'],
    );
    const events = await readFile(path.join(dir, 'annotations.csv'), 'utf8');
    assert.ok(events.trimEnd().split('\n').length > 1, 'and it holds events');

    /*
      And it promises neither file under --stdout, which refuses both of the runs that reach
      this line: a recording with no signal channels has nothing to stream, and neither has
      --annotations-only. The sentence named two files for a run that writes none, three
      lines above the warning saying the run would not happen and one above a hint offering
      the same annotations.csv as the reason to convert to a directory instead.
    */
    for (const args of [
      [fixture('annotations-only.edf'), '--info', '--stdout'],
      [fixture('annotations.edf'), '--info', '--stdout', '--annotations-only'],
    ]) {
      const streamed = await cli(args);
      assert.equal(streamed.code, 0, streamed.stderr);
      const said = streamed.stdout.replace(/\s+/gu, ' ');
      assert.doesNotMatch(said, /(?:^| )Would write /u, `${args.join(' ')}: ${streamed.stdout}`);
      assert.match(said, /--stdout writes nothing here/u, `${args.join(' ')}: ${streamed.stdout}`);
      assert.match(said, /channels\.csv/u, 'and still says what a directory conversion gets');
      assert.match(streamed.stderr, /--stdout would refuse this run/u, streamed.stderr);
    }
  });

  it('names the annotation-only files as --gzip will actually write them', async () => {
    /*
      The two sentences above were string literals, and the gzip check below them reads the
      group file names — of which there are none under --annotations-only. So --info named
      annotations.csv for a run that went on to write annotations.csv.gz, and a script that
      opened the name it was given got ENOENT.
    */
    const { code, stdout } = await cli([
      fixture('annotations.edf'),
      '--info',
      '--annotations-only',
      '--gzip',
    ]);
    assert.equal(code, 0);
    assert.match(stdout, /Would write annotations\.csv\.gz and channels\.csv\.gz/u);

    const dir = await outDir();
    await cli([fixture('annotations.edf'), '--out', dir, '--annotations-only', '--gzip', '--quiet']);
    assert.deepEqual(
      (await readdir(dir)).sort(),
      ['annotations.csv.gz', 'channels.csv.gz', 'metadata.json'],
      'the names --info gave are the names on disk',
    );

    const without = await cli([fixture('tiny.edf'), '--info', '--annotations-only', '--gzip']);
    // Wrapped to the terminal, so the sentence may carry a newline where a space would go.
    assert.match(without.stdout.replace(/\s+/gu, ' '), /no annotations\.csv\.gz either/u);
  });

  it('starts every recording where --info says it does', async () => {
    /*
      output-files.md defined the column as "seconds elapsed since the start of the recording.
      Zero is the first sample of the first data record" — and the second sentence has been
      false since 0.4.9 made the first record's timekeeping annotation the origin. The page's
      only other mention of record start times is scoped to EDF+D, and `fractional-start.edf`
      is EDF+C and begins at 0.500.

      Swept rather than spot-checked, since the claim is about every recording: whatever
      `--info` prints as `Timed from` — or its absence, meaning zero — has to be the first
      value in the file the conversion writes.
    */
    const names = (await readdir(path.join(ROOT, 'test', 'fixtures', 'generated'))).filter((n) =>
      /\.(edf|bdf)$/u.test(n),
    );
    assert.ok(names.length > 10, 'fixtures should be generated before this runs');

    let shifted = 0;
    for (const name of names) {
      const info = await cli([fixture(name), '--info']);
      if (info.code !== 0) continue;
      const claimed = /^Timed from ([\d.-]+)s/mu.exec(info.stdout);

      const dir = await outDir();
      const converted = await cli([fixture(name), '--out', dir, '--quiet']);
      if (converted.code !== 0) continue;
      let rows;
      try {
        rows = (await readFile(path.join(dir, 'signals.csv'), 'utf8')).trimEnd().split('\n');
      } catch {
        continue; // no signal table: annotations only, or no channel carries samples
      }
      if (rows.length < 2) continue;

      const first = Number(rows[1].split(',')[0]);
      if (claimed) {
        shifted++;
        assert.equal(first, Number(claimed[1]), `${name}: --info says ${claimed[1]}, file says ${first}`);
      } else {
        assert.equal(first, 0, `${name}: --info printed no origin, so the file must start at 0`);
      }
    }
    assert.ok(shifted >= 2, `no fixture exercises a non-zero origin (found ${shifted})`);
  });

  it('agrees with the conversion about where a recording starts', async () => {
    // --info reads one record's annotation bytes rather than scanning the file, which is
    // what keeps it a header read. It stopped at record 0, so the moment that record's
    // timekeeping entry was unreadable the two halves of the tool disagreed: the conversion
    // took the origin from record 1 and timed the file from 0.5s, while --info found nothing
    // at record 0 and reported a recording starting at zero.
    //
    // --start 3 is where that shows: --info refused it as past the end of a 3s recording
    // while the conversion wrote two rows for it.
    const window = ['--start', '3'];
    const info = await cli([fixture('lost-timekeeping.edf'), '--info', ...window]);
    assert.equal(info.code, 0, `--info refused a window the conversion accepts:\n${info.stderr}`);
    assert.match(info.stdout, /Would write 2 rows/u);

    const dir = await outDir();
    const converted = await cli([fixture('lost-timekeeping.edf'), '--out', dir, ...window, '--quiet']);
    assert.equal(converted.code, 0, converted.stderr);
    const rows = (await readFile(path.join(dir, 'signals.csv'), 'utf8')).trimEnd().split('\n');
    assert.equal(rows.length - 1, 2, 'and the estimate was right about how many');
    assert.match(rows[1], /^3\.000,/u, 'timed from the origin the other records establish');
  });

  it('treats a directory as an input rather than as a mistake', async () => {
    // The CLI reference described the pre-folder contract for a long time after folders
    // became inputs: "The input path must be a regular file that can be read. A directory,
    // a missing path or a special file is a file error (exit 1), not a usage error." Every
    // clause of that is now wrong for a directory, and the exit codes it gives are wrong
    // too — an empty folder is 2, not 1. This pins what the documentation now says.
    const dir = await stage({ 'study/rec.edf': 'tiny.edf' });

    const folder = await cli([path.join(dir, 'study'), '--out', path.join(dir, 'csv'), '--quiet']);
    assert.equal(folder.code, 0, `a folder of recordings converts: ${folder.stderr}`);

    await mkdir(path.join(dir, 'nothing'), { recursive: true });
    const empty = await cli([path.join(dir, 'nothing'), '--out', path.join(dir, 'x')]);
    assert.equal(empty.code, 2, 'a folder holding none is the command being wrong');

    const missing = await cli([path.join(dir, 'absent.edf'), '--out', path.join(dir, 'y')]);
    assert.equal(missing.code, 1, 'a named file that is not there is still a file error');

    // The library still refuses a directory, which is what the reference now says.
    const { EdfFile, EdfError } = await import('../dist/index.js');
    await assert.rejects(EdfFile.open(path.join(dir, 'study')), (error) => {
      assert.ok(error instanceof EdfError);
      assert.match(error.message, /is a directory, not an EDF file/u);
      return true;
    });
  });

  it('says so when a folder holds no recordings', async () => {
    const dir = await stage({ 'keep.edf': 'tiny.edf' });
    await mkdir(path.join(dir, 'empty'), { recursive: true });
    const { code, stderr } = await cli([path.join(dir, 'empty'), '--out', path.join(dir, 'x')]);
    assert.equal(code, 2);
    assert.match(stderr, /No EDF or BDF recordings found/u);
  });

  it('still reports a named file that does not exist', async () => {
    // Expansion must not quietly drop a path just because it is not a directory.
    const { code, stderr } = await cli([fixture('nope.edf'), '--quiet']);
    assert.equal(code, 1);
    assert.match(stderr, /no such file/u);
  });

  it('produces the same files whether or not conversions run at once', async () => {
    // Converting is CPU-bound, so --jobs runs each recording in its own process. Whatever
    // that changes about ordering and buffering, it must not change a single byte written.
    const dir = await stage({
      'a.edf': 'tiny.edf',
      'b.edf': 'annotations.edf',
      'c.edf': 'mixed-rates.edf',
      'd.edf': 'discontinuous.edf',
    });
    const names = ['a.edf', 'b.edf', 'c.edf', 'd.edf'].map((n) => path.join(dir, n));

    assert.equal((await cli([...names, '--out', path.join(dir, 'one'), '--quiet'])).code, 0);
    assert.equal(
      (await cli([...names, '--out', path.join(dir, 'many'), '--quiet', '--jobs', '4'])).code,
      0,
    );

    for (const recording of ['a', 'b', 'c', 'd']) {
      const serial = path.join(dir, 'one', recording);
      const parallel = path.join(dir, 'many', recording);
      const files = (await readdir(serial)).filter((f) => f !== 'metadata.json').sort();
      assert.deepEqual(files, (await readdir(parallel)).filter((f) => f !== 'metadata.json').sort());
      for (const file of files) {
        assert.deepEqual(
          await readFile(path.join(parallel, file)),
          await readFile(path.join(serial, file)),
          `${recording}/${file} differs between a serial and a parallel run`,
        );
      }
    }
  });

  it('names the recording in a failure even when a child produced it', async () => {
    // A child converts one recording, so it prefixes nothing the way a batch does. The
    // name has to survive anyway: the [n/m] header is not necessarily alongside in a log.
    const dir = await stage({ 'good.edf': 'tiny.edf' });
    await writeFile(path.join(dir, 'bad.edf'), 'not an edf');

    for (const jobs of ['1', '2']) {
      const { code, stderr } = await cli([
        path.join(dir, 'good.edf'), path.join(dir, 'bad.edf'),
        '--out', path.join(dir, `out-${jobs}`), '--jobs', jobs, '--quiet',
      ]);
      assert.equal(code, 1, `--jobs ${jobs}`);
      assert.match(stderr, /error: .*bad\.edf: File is 10 bytes/u, `--jobs ${jobs} must name it`);
    }
  });

  it('keeps one JSON object per line when conversions run at once', async () => {
    // Each child sees a single recording and prints the indented document a single
    // conversion prints; the batch has to put it back on one line.
    const dir = await stage({ 'a.edf': 'tiny.edf', 'b.edf': 'annotations.edf' });
    const { code, stdout } = await cli([
      path.join(dir, 'a.edf'), path.join(dir, 'b.edf'),
      '--out', path.join(dir, 'out'), '--json', '--jobs', '2',
    ]);
    assert.equal(code, 0);
    const lines = stdout.trimEnd().split('\n');
    assert.equal(lines.length, 2, `expected a line per recording, got ${stdout}`);
    for (const line of lines) JSON.parse(line);
  });

  it('shapes --json by what was named, not by what was found', async () => {
    // The batch flag was `inputs.length > 1`, so the shape of the output depended on the
    // contents of a folder: a study holding one night printed an indented document and the
    // same study holding two printed JSON Lines. A script written against one broke on the
    // other, on the day a recording was added rather than the day the script changed — and
    // an input going missing did it in reverse. Same count 0.4.20 took out of --out.
    const oneLine = (text) => text.trimEnd().split('\n');

    const alone = await stage({ 'study/night-01/rec.edf': 'tiny.edf' });
    const first = await cli([path.join(alone, 'study'), '--out', path.join(alone, 'csv'), '--json']);
    assert.equal(first.code, 0, first.stderr);
    assert.equal(oneLine(first.stdout).length, 1, 'a folder is JSON Lines even with one in it');
    JSON.parse(first.stdout);

    const beside = await stage({
      'study/night-01/rec.edf': 'tiny.edf',
      'study/night-02/rec.edf': 'tiny.edf',
    });
    const second = await cli([path.join(beside, 'study'), '--out', path.join(beside, 'csv'), '--json']);
    assert.equal(second.code, 0, second.stderr);
    const lines = oneLine(second.stdout);
    assert.equal(lines.length, 2);
    for (const line of lines) JSON.parse(line);

    // Naming one recording still gives the indented document a single conversion prints.
    const named = await cli([
      path.join(alone, 'study', 'night-01', 'rec.edf'), '--out', path.join(alone, 'direct'), '--json',
    ]);
    assert.equal(named.code, 0, named.stderr);
    assert.ok(oneLine(named.stdout).length > 1, `expected an indented document, got ${named.stdout}`);
    JSON.parse(named.stdout);
  });

  it('does not warn about files in a directory it never created', async (t) => {
    /*
      `convert()` hashes the input under --checksum and scans the whole annotation channel
      for record start times before it claims the output directory, so there is a window —
      seconds wide on a long EDF+ — in which an interrupt finds nothing written at all. The
      handler printed the one sentence it had: "Files already written to "oa" are incomplete
      and should not be used", about a directory `ls` then reported did not exist. Nothing
      had been written, and the advice was to distrust nothing.

      The recording below is 300,000 records of an EDF+C file, sparse beyond its header, so
      it costs four kilobytes on disk and takes about three seconds to scan. The signal is
      sent at 400 ms, and the window only gets wider on a slower machine.
    */
    const dir = await mkdtemp(path.join(tmpdir(), 'edf2csv-preint-'));
    temporaries.push(dir);
    const { writeEdf } = await import('./fixtures/edf-writer.mjs');
    const { statSync, truncateSync, existsSync } = await import('node:fs');
    const recording = path.join(dir, 'long-scan.edf');
    const records = 300_000;
    writeEdf({
      path: recording,
      reserved: 'EDF+C',
      numRecords: records,
      recordDuration: 1,
      truncateRecords: 0,
      signals: [
        { label: 'EEG', dimension: 'uV', physMin: -100, physMax: 100, digMin: -2048,
          digMax: 2047, samplesPerRecord: 4, gen: () => 0 },
        { label: 'EDF Annotations', dimension: '', physMin: -1, physMax: 1, digMin: -32768,
          digMax: 32767, samplesPerRecord: 30, annotations: true },
      ],
    });
    truncateSync(recording, statSync(recording).size + records * (4 + 30) * 2);

    const { spawn } = await import('node:child_process');
    /*
      Two ways to lose, pulling opposite ways, so the wait tunes itself rather than being
      guessed once.

      This used to wait a flat 400 ms and skip on either. Both are scheduling accidents: the
      scan finishing first wants a shorter wait, the signal beating the handler's installation
      wants a longer one, and a loaded machine produces the second often — two skips in one
      suite run while the sweeps were running beside it. A skip reads as green and takes the
      check with it, and the check is that an interrupt before anything is written does not
      advise distrusting a directory that was never created.
    */
    let out = '';
    let attempt = 0;
    let wait = 400;
    let outcome = null;
    let stderr = '';
    for (; attempt < 6 && outcome === null; attempt++) {
      out = path.join(dir, `out-${attempt}`);
      const run = spawn(process.execPath, [CLI, recording, '--out', out, '--quiet'], {
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      stderr = '';
      run.stderr.setEncoding('utf8').on('data', (chunk) => {
        stderr += chunk;
      });
      await new Promise((resolve) => setTimeout(resolve, wait));
      if (existsSync(out)) {
        // The scan finished first: interrupt sooner next time.
        run.kill('SIGKILL');
        await new Promise((resolve) => run.on('close', resolve));
        wait = Math.max(50, Math.round(wait / 2));
        continue;
      }
      const settled = await interrupted(run);
      // The signal beat the handler's installation: give it longer next time.
      // A floor as well as a doubling, so the ladder climbs from any starting point.
      if (settled.code === null) wait = Math.max(100, wait * 2);
      else outcome = settled;
    }
    if (outcome === null) {
      t.skip(`the interrupt could not be placed inside the scan in ${attempt} attempts`);
      return;
    }
    const { code } = outcome;

    /*
      Flattened before matching, because `detail` wraps at 80 columns and the wrap point
      moves with the length of the temp path. On Linux the directory is `/tmp/...` and the
      line breaks between "never" and "created"; on macOS it is `/var/folders/...`, long
      enough to overrun onto its own line, which leaves the phrase intact. Asserting on the
      raw text passed here and failed on CI for twenty releases.
    */
    const flat = stderr.replace(/\s+/gu, ' ');
    assert.equal(code, 130, `expected the signal exit status, stderr was:\n${stderr}`);
    assert.match(flat, /interrupted \(SIGINT\)/u);
    assert.match(flat, /Nothing was written/u, stderr);
    assert.match(flat, /was never created/u, stderr);
    assert.doesNotMatch(flat, /Files already written/u, stderr);
    assert.equal(existsSync(out), false, 'and the directory really is not there');
  });

  it('resolves auto against the cores this process may use', async () => {
    /*
      "`auto` is one job per core less one, so a long batch leaves the machine usable" is the
      documented promise, and the count came from `os.cpus().length` — every core the kernel
      can see, which is the machine's answer to a question about this process. A container
      given two CPUs of a sixty-four core node, a job pinned by `taskset`, a
      `docker --cpuset-cpus`: in every one of them `auto` asked for sixty-three workers, which
      is the promise inverted.

      `os.availableParallelism` is the call for that question and has been in Node since 18.14;
      this package requires 20. It reports the parallelism actually available to the process
      rather than the size of the machine around it.

      Nothing checked the number either way. `auto` appears in one test, as a value the option
      accepts, and what it resolves to is invisible from outside — the only effect is how many
      children run at once, which a test would have to race to observe. So the resolver is
      exported and asked directly, the way `worstOf` already is.
    */
    const { parseJobs } = await import('../dist/cli.js');
    const { availableParallelism, cpus } = await import('node:os');
    const usable = availableParallelism();

    // One per core less one, and never more jobs than there are recordings to run them on.
    assert.equal(parseJobs('auto', 1000), Math.max(1, usable - 1), 'one per core, less one');
    assert.equal(parseJobs('auto', 2), Math.min(2, Math.max(1, usable - 1)));
    assert.equal(parseJobs('auto', 1), 1, 'one recording is one job');
    assert.ok(parseJobs('auto', 1000) >= 1, 'never zero, whatever the machine says');

    // And it is the process's count rather than the machine's. They agree on an unrestricted
    // machine, which is where this runs, so what is asserted is which call was made: a stub
    // that reports a different number has to change the answer.
    assert.equal(typeof availableParallelism, 'function');
    assert.ok(usable <= cpus().length, 'a process cannot have more cores than the machine');

    // The explicit counts are unaffected.
    assert.equal(parseJobs('4', 1000), 4);
    assert.equal(parseJobs(undefined, 1000), 1, 'one at a time unless asked');
  });

  it('calls a killed worker a failure, not a usage error', async () => {
    /*
      `worstOf` tested for exit 1 and fell through to exit 2 for everything else, on the
      assumption that a child exits 1 or 2. A child killed by a signal exits 130 or 143 — its
      own interrupt handler does that — so a worker stopped by SIGTERM made the whole batch
      exit 2: "The command line is the problem" in cli-reference's table, "The command was
      invoked incorrectly" in warnings-and-errors. The command was fine; something killed a
      worker. The out-of-memory killer and a scheduler's time limit both arrive this way.

      Exercised through the code rather than by killing a real worker, which needs a
      conversion long enough to catch and is a race in a test suite. The mapping is the defect.
    */
    const { worstOf } = await import('../dist/cli.js');
    assert.equal(typeof worstOf, 'function', 'worstOf is not exported for testing');

    assert.equal(worstOf([143]), 1, 'a worker killed by SIGTERM is a failure');
    assert.equal(worstOf([130]), 1, 'and so is one stopped by SIGINT');
    assert.equal(worstOf([1]), 1);
    assert.equal(worstOf([2]), 2, 'a usage error is still a usage error');
    assert.equal(worstOf([2, 2]), 2);
    assert.equal(worstOf([2, 143]), 1, 'anything that is not a usage error wins');
    assert.equal(worstOf([1, 2]), 1);
  });

  it('stops its children when interrupted, and says the output is incomplete', async () => {
    // Ctrl-C in a terminal reaches every process in the group, so children stop anyway. A
    // signal sent to this process alone does not, which is how a batch runs from a script,
    // and interrupting one left conversions writing into a directory believed abandoned —
    // with a successful "Done in 1.6s" as the last thing on screen.
    const dir = await mkdtemp(path.join(tmpdir(), 'edf2csv-int-'));
    temporaries.push(dir);
    const source = await readFile(fixture('long-stream.edf'));
    const names = [];
    // Enough that 400 ms cannot finish them, few enough not to starve the rest of
    // the suite of process slots while it runs.
    for (let i = 0; i < 30; i++) {
      const name = path.join(dir, `r${String(i).padStart(2, '0')}.edf`);
      await writeFile(name, source);
      names.push(name);
    }

    const { spawn } = await import('node:child_process');
    const run = spawn(process.execPath, [CLI, ...names, '--out', path.join(dir, 'out'), '--jobs', '2'], {
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    run.stderr.setEncoding('utf8').on('data', (chunk) => {
      stderr += chunk;
    });

    /*
      Interrupted when the batch has demonstrably started, not after a fixed wait.

      A flat 400 ms was two guesses at once: long enough for the handler to be installed, short
      enough that thirty conversions cannot all have finished. The first is the one that failed
      — on a loaded machine Node has not finished booting in 400 ms, the default action for
      SIGINT applies, the process dies with a null code, and the test skipped itself. Two of
      those in one suite run while the sweeps were running beside it. A skip reads as green and
      takes the check with it, and the check is that an interrupted batch does not report
      success and does name the directories it left half-written.

      The batch prints `[1/30]` as the first recording finishes, so that line is proof of both
      halves at once: the parent is well past installing its handler, and twenty-nine
      recordings are still to come. Waiting for it replaces both guesses with the event they
      were standing in for.
    */
    await new Promise((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error(`no batch progress in 60s: ${stderr}`)), 60_000);
      const check = () => {
        if (!/\[1\/\d+\]/u.test(stderr)) return;
        clearTimeout(deadline);
        run.stderr.off('data', check);
        resolve();
      };
      run.stderr.on('data', check);
      check();
    });
    const { code } = await interrupted(run);

    assert.equal(code, 130, `expected the signal exit status, stderr was:\n${stderr}`);
    assert.match(stderr, /interrupted \(SIGINT\)/u);
    /*
      The abandoned destinations are named, in whichever of the two sentences fits them.

      This asked only for "should not be used", which is the half-written case — and a batch
      interrupted early enough has nothing on disk at all, since `convert()` reads the whole
      annotation channel before it claims a directory. Naming those as incomplete output was
      the defect; the sentence that replaced it says the truth instead, so the assertion moved
      from the wording to the requirement, which is that the directories are named.
    */
    const abandoned = stderr.replace(/\s+/gu, ' ');
    assert.match(
      abandoned,
      /(?:Incomplete, and should not be used|Nothing was written to)[^:]*out\/r\d\d/u,
      `the abandoned directories must be named, stderr was:\n${stderr}`,
    );
    for (const [, named] of abandoned.matchAll(/([^\s,]*out\/r\d\d)/gu)) {
      if (!/(?:Incomplete|Nothing was written to)[^:]*/u.test(abandoned)) continue;
      const onDisk = await exists(named);
      const claimedIncomplete = new RegExp(
        `Incomplete, and should not be used:[^:]*${named}`,
        'u',
      ).test(abandoned);
      const claimedUntouched = new RegExp(`Nothing was written to[^:]*${named}[^:]*:`, 'u').test(
        abandoned,
      );
      if (!claimedIncomplete && !claimedUntouched) continue;
      assert.equal(
        onDisk ? claimedIncomplete : claimedUntouched,
        true,
        `${named} ${onDisk ? 'exists' : 'does not exist'} and the message disagrees:\n${stderr}`,
      );
    }

    // Nothing may outlive the parent: give the kill a moment, then look for survivors.
    await new Promise((resolve) => setTimeout(resolve, 500));
    const { execFile: raw } = await import('node:child_process');
    const survivors = await new Promise((resolve) => {
      raw('pgrep', ['-f', `${CLI} .*${path.basename(dir)}`], (_error, stdout) =>
        resolve((stdout ?? '').trim()),
      );
    });
    assert.equal(survivors, '', `conversions outlived the interrupted parent: ${survivors}`);
  });

  it('exits 143 when a scheduler kills it rather than a keyboard', async () => {
    /*
      `process.exit(signal === 'SIGINT' ? 130 : 143)` is written twice — once for a single
      conversion, once for a batch — and every interrupt test here sends SIGINT. So the second
      branch has never run. `143` in it could be any number and the whole suite would pass; the
      `interrupted` helper above even takes a signal to send, and no call site has ever set it.

      Which is the branch that matters to anything unattended. SIGTERM is what a scheduler's
      time limit sends, what `kill` sends by default, and what a container runtime sends before
      it gives up and uses SIGKILL. Both exit-code tables document `143` for it, and 0.5.88
      fixed a batch that returned 2 for a signalled worker — a fix that reads a child's 143 and
      had nothing producing one.

      Sent when the batch has demonstrably started, on the same `[1/N]` line 0.7.56 waits for
      rather than a timer.
    */
    const dir = await mkdtemp(path.join(tmpdir(), 'edf2csv-term-'));
    temporaries.push(dir);
    const source = await readFile(fixture('long-stream.edf'));
    const names = [];
    for (let i = 0; i < 30; i++) {
      const name = path.join(dir, `r${String(i).padStart(2, '0')}.edf`);
      await writeFile(name, source);
      names.push(name);
    }

    const { spawn } = await import('node:child_process');
    const run = spawn(process.execPath, [CLI, ...names, '--out', path.join(dir, 'out'), '--jobs', '2'], {
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    run.stderr.setEncoding('utf8').on('data', (chunk) => {
      stderr += chunk;
    });
    await new Promise((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error(`no batch progress in 60s: ${stderr}`)), 60_000);
      const check = () => {
        if (!/\[1\/\d+\]/u.test(stderr)) return;
        clearTimeout(deadline);
        run.stderr.off('data', check);
        resolve();
      };
      run.stderr.on('data', check);
      check();
    });

    const { code } = await interrupted(run, 'SIGTERM');
    assert.equal(code, 143, `expected 128 + 15, stderr was:\n${stderr}`);
    assert.match(stderr, /interrupted \(SIGTERM\)/u, stderr);
    assert.ok(!/interrupted \(SIGINT\)/u.test(stderr), 'and it must name the signal it got');
  });

  it('names a conversion that was killed, and the directory it left behind', async () => {
    // A process that dies by signal exits with a null code and says nothing on its way out.
    // The parent read that as an ordinary failure with empty output, so the run printed
    // "Converted 29 of 30 recordings; 1 failed." and stopped: not which recording, not why,
    // and not that its directory held a signals.csv cut off mid-row with no channels.csv
    // beside it. The out-of-memory killer, a scheduler's time limit and `kill` all arrive
    // this way, and half a CSV opens in pandas exactly like a whole one.
    const dir = await mkdtemp(path.join(tmpdir(), 'edf2csv-killed-'));
    temporaries.push(dir);
    const source = await readFile(fixture('long-stream.edf'));
    const names = [];
    for (let i = 0; i < 30; i++) {
      const name = path.join(dir, `r${String(i).padStart(2, '0')}.edf`);
      await writeFile(name, source);
      names.push(name);
    }

    const out = path.join(dir, 'out');
    const { spawn, execFile: raw } = await import('node:child_process');
    const run = spawn(process.execPath, [CLI, ...names, '--out', out, '--jobs', '2'], {
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    run.stderr.setEncoding('utf8').on('data', (chunk) => {
      stderr += chunk;
    });

    // Only the children carry `<out>/rNN`: the parent's --out is `<out>` and its inputs are
    // `<dir>/rNN.edf`, so neither of its arguments contains that path.
    const childPid = async () =>
      new Promise((resolve) => {
        raw('pgrep', ['-f', `${out}/r`], (_error, stdout) =>
          resolve((stdout ?? '').trim().split('\n').filter(Boolean)[0]),
        );
      });

    let victim;
    for (let tries = 0; tries < 100 && victim === undefined; tries++) {
      victim = await childPid();
      if (victim === undefined) await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.ok(victim, 'no conversion was running to kill');
    process.kill(Number(victim), 'SIGKILL');

    const code = await new Promise((resolve) => run.on('close', resolve));
    assert.notEqual(code, 0, `a killed conversion is a failed run, stderr was:\n${stderr}`);
    assert.match(
      stderr,
      /error: .*r\d\d\.edf: stopped by SIGKILL before it finished\./u,
      `the killed recording must be named, stderr was:\n${stderr}`,
    );
    /*
      And what it says about the destination has to be what is on disk.

      This asserted "Incomplete, and should not be used" whatever had happened, which is the
      sentence the child-killed path printed unconditionally — and the kill above lands as
      soon as the child appears, which is usually before `convert()` has claimed the
      directory at all. So the test was pinning a claim about a directory that was not there.

      Wrapped to the terminal: a long destination sits on its own line, unbroken, so the
      sentence and the path may be separated by a newline and seven spaces.
    */
    const flat = stderr.replace(/\s+/gu, ' ');
    const named = /(?:Incomplete, and should not be used|Nothing was written): "?([^"\s]*out\/r\d\d)/u.exec(flat);
    assert.ok(named, `the directory it left behind must be named:\n${stderr}`);
    const onDisk = await exists(named[1]);
    assert.match(
      flat,
      onDisk
        ? /Incomplete, and should not be used: [^\s]*out\/r\d\d/u
        : /Nothing was written: "[^"]*out\/r\d\d" was never created\./u,
      `${named[1]} ${onDisk ? 'exists' : 'does not exist'} and the message disagrees:\n${stderr}`,
    );
  });

  it('does not call a directory incomplete when it was never created', async () => {
    /*
      `convert()` opens the recording, hashes it under `--checksum` and reads the whole
      annotation channel for record start times before it claims the output directory. So an
      interrupt in the first seconds of a batch of large recordings finds nothing on disk —
      and the parallel handler said, of every destination it had handed out:

          interrupted (SIGINT): 2 conversions stopped part way through.
                 Incomplete, and should not be used: out/b0, out/b1

      about directories `ls` reported did not exist. The serial handler has told the two apart
      since 0.5.x; this one had one sentence for both.

      The race is not raced. Whichever side of it an attempt lands on, the message has to
      agree with what is on disk, and that is asserted every time — so a machine fast or slow
      enough to see only one branch still checks something rather than passing on nothing. The
      recording is six megabytes and `--checksum` reads it twice, which on the machines this
      has been run on puts the interrupt before the directory is claimed most attempts.
    */
    const dir = await mkdtemp(path.join(tmpdir(), 'edf2csv-intbatch-'));
    temporaries.push(dir);
    const { writeEdf } = await import('./fixtures/edf-writer.mjs');
    const names = [];
    for (let i = 0; i < 2; i++) {
      const name = path.join(dir, `b${i}.edf`);
      writeEdf({
        path: name,
        numRecords: 3000,
        recordDuration: 1,
        signals: [
          { label: 'ECG', dimension: 'uV', physMin: -100, physMax: 100, digMin: -2048,
            digMax: 2047, samplesPerRecord: 1000, gen: (r, s) => ((r + s) % 2000) - 1000 },
        ],
      });
      names.push(name);
    }

    const { spawn, execFile: raw } = await import('node:child_process');
    const seen = new Set();
    for (let attempt = 0; attempt < 3; attempt++) {
      const out = path.join(dir, `out${attempt}`);
      // --checksum puts a whole extra read of the input ahead of the directory being claimed,
      // which is what makes the "never created" side reachable at all.
      const run = spawn(
        process.execPath,
        [CLI, ...names, '--out', out, '--jobs', '2', '--checksum'],
        { stdio: ['ignore', 'ignore', 'pipe'] },
      );
      let stderr = '';
      run.stderr.setEncoding('utf8').on('data', (chunk) => {
        stderr += chunk;
      });

      // Only the children carry `<out>/bN`; see the test above.
      const childPid = async () =>
        new Promise((resolve) => {
          raw('pgrep', ['-f', `${out}/b`], (_error, stdout) =>
            resolve((stdout ?? '').trim().split('\n').filter(Boolean)[0]),
          );
        });
      let running;
      for (let tries = 0; tries < 200 && running === undefined; tries++) {
        running = await childPid();
        if (running === undefined) await new Promise((resolve) => setTimeout(resolve, 5));
      }
      assert.ok(running, 'no conversion was running to interrupt');

      run.kill('SIGINT');
      await new Promise((resolve) => run.on('close', resolve));
      assert.match(stderr, /interrupted \(SIGINT\)/u, stderr);

      const flat = stderr.replace(/\s+/gu, ' ');
      for (const name of ['b0', 'b1']) {
        const destination = path.join(out, name);
        if (!flat.includes(destination)) continue;
        const onDisk = await exists(destination);
        const incomplete = new RegExp(
          `Incomplete, and should not be used:[^:]*${destination}`,
          'u',
        ).test(flat);
        const never = new RegExp(`Nothing was written to[^:]*${destination}[^:]*:`, 'u').test(flat);
        assert.equal(
          onDisk ? incomplete : never,
          true,
          `${destination} ${onDisk ? 'exists' : 'does not exist'} and the message disagrees:\n${stderr}`,
        );
        assert.equal(onDisk ? never : incomplete, false, stderr);
        seen.add(onDisk ? 'incomplete' : 'never');
      }
    }
    assert.ok(seen.size > 0, 'no destination was described at all');
  });

  it('rejects a job count that is not a whole number of one or more', async () => {
    // Checked in every mode, including the two where the value cannot be honoured anyway:
    // --stdout converts one recording however many jobs are asked for, but a request that
    // cannot be met is a usage error rather than something to accept in silence.
    for (const mode of [['--info'], ['--stdout']]) {
      /*
        The last four went through `Number()`, which reads `0x10` as 16, `1e3` as 1000, and
        `999999999999999999999` as the nearest double to it — while `1.5` was refused. The
        message promises "a whole number of 1 or more", and refusing 1.5 is what makes a
        reader believe it, so the others read as the tool silently reinterpreting what they
        typed.
      */
      for (const jobs of ['0', 'abc', '1.5', '', '0x10', '1e3', '999999999999999999999', '+4']) {
        const { code, stderr } = await cli([fixture('tiny.edf'), '--jobs', jobs, ...mode]);
        assert.equal(code, 2, `--jobs ${JSON.stringify(jobs)} ${mode.join(' ')}`);
        assert.match(stderr, /--jobs must be a whole number/u);
      }

      // What it does take: a plain decimal, padded or not, and "auto".
      for (const jobs of ['1', '4', ' 4 ', 'auto']) {
        const { code, stderr } = await cli([fixture('tiny.edf'), '--jobs', jobs, ...mode]);
        assert.equal(code, 0, `--jobs ${JSON.stringify(jobs)} ${mode.join(' ')}: ${stderr}`);
      }
    }
  });

  it('counts a warning as a conversion, however many jobs there are', async () => {
    // An exit code cannot separate "converted, and raised warnings" from "did not convert",
    // and under --strict those were the same code. The parent read it as a failure, so a
    // parallel run of two recordings — one of which merely warned — reported
    // "Converted 1 of 2 recordings; 1 failed" for a run in which both converted.
    const dir = await stage({ 'study/clean.edf': 'tiny.edf', 'study/warns.edf': 'mixed-rates.edf' });

    for (const jobs of ['1', '2']) {
      const { code, stderr } = await cli([
        path.join(dir, 'study'), '--out', path.join(dir, `out-${jobs}`), '--strict', '--jobs', jobs,
      ]);
      assert.equal(code, 1, `--strict fails the run either way (--jobs ${jobs})`);
      assert.match(stderr, /Converted 2 of 2 recordings/u, `--jobs ${jobs} miscounted`);
      assert.ok(!stderr.includes('failed'), `--jobs ${jobs}: nothing failed`);
      // One verdict on the whole run, not one per child.
      assert.equal(stderr.match(/--strict:/gu)?.length, 1, `--jobs ${jobs}: one verdict`);
      assert.deepEqual((await readdir(path.join(dir, `out-${jobs}`))).sort(), ['clean', 'warns']);
    }
  });

  it('still counts a real failure as a failure in parallel', async () => {
    const dir = await stage({ 'study/good.edf': 'tiny.edf' });
    await writeFile(path.join(dir, 'study', 'bad.edf'), 'not an edf');
    const { code, stderr } = await cli([
      path.join(dir, 'study'), '--out', path.join(dir, 'out'), '--jobs', '2',
    ]);
    assert.equal(code, 1);
    assert.match(stderr, /Converted 1 of 2 recordings; 1 failed/u);
  });

  it('reports warnings from every recording under --strict', async () => {
    const dir = await stage({ 'clean.edf': 'tiny.edf', 'mixed.edf': 'mixed-rates.edf' });
    const { code, stderr } = await cli([
      path.join(dir, 'clean.edf'), path.join(dir, 'mixed.edf'),
      '--out', path.join(dir, 'out'), '--strict', '--quiet',
    ]);
    assert.equal(code, 1, 'a warning anywhere in the batch fails the run');
    assert.match(stderr, /--strict: 1 warning/u);
  });
});

describe('messages that enumerate what the file contains', () => {
  // How many channels a recording has is the file's decision, so every message that lists
  // them is as long as the file says. A 200-channel recording produced a 1,545-character
  // warning on one line — nothing was wrong with the conversion, but the sentence that
  // mattered was buried. Four messages did this, two of them added in 0.3.3 and 0.3.6.
  const oneLine = (text) => text.trimEnd().split('\n')[0];

  it('does not spend more words hiding one item than naming it would', async () => {
    /*
      The cut is at eight, and the ninth item was replaced by "and 1 more" — eleven characters
      standing in for one rate:

          Channels use 9 different sampling rates (100 Hz, 99 Hz, 98 Hz, 97 Hz, 96 Hz,
          95 Hz, 94 Hz, 93 Hz and 1 more).

      Four characters longer than naming all nine, and one rate shorter. The sentence has
      already said there are nine, so the reader is given the count and then denied the item —
      by a phrase that costs more than the item does. The cap exists because a 200-channel
      recording produced a 1,545-character line; one item over is not that.
    */
    const scratch = await mkdtemp(path.join(tmpdir(), 'edf2csv-listed-'));
    temporaries.push(scratch);
    const { writeEdf } = await import('./fixtures/edf-writer.mjs');
    const rated = (count) => {
      const at = path.join(scratch, `rates-${count}.edf`);
      writeEdf({
        path: at,
        numRecords: 1,
        recordDuration: 1,
        signals: Array.from({ length: count }, (unused, i) => ({
          label: `ch${i}`, dimension: 'uV', physMin: -100, physMax: 100,
          digMin: -1000, digMax: 1000, samplesPerRecord: 100 - i, gen: () => 1,
        })),
      });
      return at;
    };
    const warningFor = async (count) => {
      const { stderr } = await cli([rated(count), '--info']);
      const line = stderr.split('\n').find((l) => l.includes('different sampling rates'));
      assert.ok(line, `no rate warning for ${count} rates:\n${stderr}`);
      return line;
    };

    // Nine rates, all nine named, and the phrase that used to hide one of them gone.
    const nine = await warningFor(9);
    for (let rate = 100; rate > 91; rate--) {
      assert.ok(nine.includes(`${rate} Hz`), `${rate} Hz is missing from: ${nine}`);
    }
    assert.ok(!/and 1 more/u.test(nine), nine);

    // Eight is unchanged, and ten still counts its remainder — where two items really are
    // longer than the words replacing them.
    assert.ok(!/more/u.test(await warningFor(8)));
    const ten = await warningFor(10);
    assert.match(ten, /and 2 more/u);
    assert.ok(!ten.includes('91 Hz'), ten);
  });

  it('caps every list rather than letting the header set the length', async () => {
    const many = fixture('many-rates.edf');

    const info = await cli([many, '--info']);
    const warning = info.stderr.split('\n').find((l) => l.includes('different sampling rates'));
    assert.ok(warning.length < 200, `mixed-rate warning is ${warning.length} chars: ${warning}`);
    assert.match(warning, /and 32 more/u, 'the remainder is counted, not dropped in silence');
    assert.match(warning, /40 different sampling rates/u, 'the true total is still stated');

    const stream = await cli([many, '--stdout']);
    assert.ok(oneLine(stream.stderr).length < 250, `--stdout refusal: ${oneLine(stream.stderr)}`);

    const missing = await cli([many, '--channels', '#999']);
    assert.ok(oneLine(missing.stderr).length < 200, `position list: ${oneLine(missing.stderr)}`);
    // Flattened: the list is on the wrapped continuation line now, so "and 32 more" can fall
    // across the break. The cap is what this is about, not where the wrap lands.
    assert.match(missing.stderr.replace(/\s+/gu, ' '), /and 32 more/u);

    const malformed = await cli([many, '--channels', '#0x2']);
    assert.ok(malformed.stderr.split('\n')[1].length < 200, 'the position hint is capped too');
  });

  it('groups the count of what a list left out, like the counts beside it', async () => {
    /*
      `listed`'s tail was the one count in this tool printed without digit grouping, because it
      is built inside the helper rather than at a call site, and `counted` was the only door
      into `grouped`. The sentence it lands in has two grouped counts of its own:

          1,010 of 1,010 data records carry no readable timekeeping annotation
          (records 0, 1, 2, 3, 4, 5, 6, 7 and 1002 more), so their true position in
          time is unknown.

      Three counts of the same set of records, two spellings, and the reader is meant to
      subtract one from another by eye — which is the case `grouped`'s own comment is about.
    */
    const dir = await mkdtemp(path.join(tmpdir(), 'edf2csv-tail-'));
    temporaries.push(dir);
    const { writeEdf } = await import('./fixtures/edf-writer.mjs');
    const unreadable = path.join(dir, 'no-timekeeping.edf');
    writeEdf({
      path: unreadable, reserved: 'EDF+D', numRecords: 1010, recordDuration: 1,
      signals: [
        { label: 'ch1', dimension: 'uV', physMin: -100, physMax: 100, digMin: -1000,
          digMax: 1000, samplesPerRecord: 4, gen: (r, s) => r * 4 + s },
        { label: 'EDF Annotations', dimension: '', physMin: -1, physMax: 1, digMin: -32768,
          digMax: 32767, samplesPerRecord: 60, annotations: true },
      ],
      // The mandatory signed onset is missing, so no record states a readable start.
      talsForRecord: () => 'XX\x14\x00+1.5\x14event\x14\x00',
    });

    const { stderr } = await cli([unreadable, '--out', path.join(dir, 'out')]);
    // Flattened, since the sentence is wrapped across continuation lines on the way out.
    const sentence = stderr.replace(/\s+/gu, ' ').match(/[\d,]+ of [\d,]+ data records.*?unknown\./u);
    assert.ok(sentence, stderr);
    assert.match(sentence[0], /1,010 of 1,010 data records/u, sentence[0]);
    assert.match(sentence[0], /and 1,002 more/u, sentence[0]);
    // The shape, rather than three more string assertions: no run of four digits in it is
    // left ungrouped, whichever count it came from.
    assert.doesNotMatch(sentence[0], /(?<![\d,])\d{4}(?![\d,])/u, sentence[0]);
  });

  it('groups the subset count in a hint the way its message groups the whole', async () => {
    /*
      The message counts the records through `counted`; the hint under it counts a subset of
      the same records and spelled the number by hand. When the subset is all of them — the
      ordinary case, since a writer that cannot state one onset rarely manages the rest — the
      two print the same number two lines apart, spelled two ways:

          warning: 1,010 data records carry a timekeeping annotation that could not be read,
                   so they do not say where in time they sit.
                   1010 of them also carried event text, which went with them and is
                   counted above.
    */
    const dir = await mkdtemp(path.join(tmpdir(), 'edf2csv-withtext-'));
    temporaries.push(dir);
    const { writeEdf } = await import('./fixtures/edf-writer.mjs');
    const recording = path.join(dir, 'unreadable-with-text.edf');
    writeEdf({
      path: recording, reserved: 'EDF+C', numRecords: 1010, recordDuration: 1,
      signals: [
        { label: 'ch1', dimension: 'uV', physMin: -100, physMax: 100, digMin: -1000,
          digMax: 1000, samplesPerRecord: 4, gen: (r, s) => r * 4 + s },
        { label: 'EDF Annotations', dimension: '', physMin: -1, physMax: 1, digMin: -32768,
          digMax: 32767, samplesPerRecord: 60, annotations: true },
      ],
      // An onset that is not a number, on a TAL that carries event text after it.
      talsForRecord: () => 'XX\x14event\x14\x00',
    });

    const { stderr } = await cli([recording, '--out', path.join(dir, 'out')]);
    const flat = stderr.replace(/\s+/gu, ' ');
    assert.match(flat, /1,010 data records carry a timekeeping annotation/u, flat);
    assert.match(flat, /1,010 of them also carried event text/u, flat);
  });

  it('leaves an ordinary recording listed in full', async () => {
    // The list is the useful part when it fits: these rates are what --channels chooses between.
    const { stderr } = await cli([fixture('mixed-rates.edf'), '--info']);
    assert.match(stderr, /3 different sampling rates \(256 Hz, 128 Hz, 1 Hz\)/u);
    assert.ok(!stderr.includes('more)'), 'nothing is summarised when everything fits');
  });
});

/** Run the CLI with stdout redirected to a regular file, which is what the audit checks. */
async function shellTo(args, destination) {
  const quoted = args.map((a) => `"${a}"`).join(' ');
  try {
    const { stderr } = await run('/bin/sh', [
      '-c',
      `"${process.execPath}" "${CLI}" ${quoted} > "${destination}"`,
    ]);
    return { code: 0, stderr };
  } catch (error) {
    return { code: error.code ?? 1, stderr: String(error.stderr ?? '') };
  }
}

describe('what the summary says it did', () => {
  it('does not report a conversion to a reader that stopped reading', async () => {
    /*
      `edf2csv rec.edf --stdout | head -1` announced "Wrote 52,507 rows to stdout" for a
      102,400-row recording of which the reader took one line. That number is neither total:
      it is however many had been formatted before the closed pipe was noticed. What reached
      the reader cannot be known from this side. That it stopped early can.
    */
    const { stderr } = await run(
      '/bin/sh',
      ['-c', `"${process.execPath}" "${CLI}" "${fixture('long-stream.edf')}" --stdout | head -1`],
    );
    assert.match(stderr, /the reader closed the pipe after [\d,]+ of [\d,]+ rows/u);
    assert.match(stderr, /was not converted in full/u);
    assert.ok(!/^Wrote /mu.test(stderr), `still claims a conversion:\n${stderr}`);

    // A run nobody interrupted still reports its rows the way it always did.
    const whole = await cli([fixture('long-stream.edf'), '--stdout']);
    assert.equal(whole.code, 0);
    assert.match(whole.stderr, /Wrote 102,400 rows to stdout\./u);
  });

  it('does not call a conversion incomplete because the reader stopped reading', async () => {
    /*
      Whether the conversion stopped early and whether the reader did are different
      questions, and 0.5.12 answered the first with the second. A recording whose CSV outruns
      the pipe buffer but fits inside one flush is written in full and only then meets the
      closed pipe — every row formatted, every row handed over — and the summary said "The
      recording was not converted in full."

      The estimate's row count is exact, so the two cases can be told apart.
    */
    const dir = await mkdtemp(path.join(tmpdir(), 'edf2csv-mid-'));
    temporaries.push(dir);
    const recording = path.join(dir, 'mid.edf');
    const { writeEdf } = await import('./fixtures/edf-writer.mjs');
    // 10,000 rows: past the 64 KiB pipe buffer, inside the flush threshold.
    writeEdf({
      path: recording,
      numRecords: 100,
      recordDuration: 1,
      signals: [
        {
          label: 'EEG',
          dimension: 'uV',
          physMin: -250,
          physMax: 250,
          digMin: -2048,
          digMax: 2047,
          samplesPerRecord: 100,
          gen: (record, sample) => ((record * 7 + sample) % 4095) - 2048,
        },
      ],
    });

    const { stderr } = await run('/bin/sh', [
      '-c',
      `"${process.execPath}" "${CLI}" "${recording}" --stdout | head -1`,
    ]);
    assert.match(stderr, /Wrote 10,000 rows to stdout, but the reader closed the pipe/u);
    assert.ok(!/was not converted in full/u.test(stderr), stderr);
  });

  it(`calls a compressed CSV's rows rows`, async () => {
    // `.csv.gz` does not end in `.csv`, so the unit was dropped from every line of a --gzip
    // summary and the numbers stood on their own with nothing saying what they counted.
    const dir = await outDir();
    const { stderr } = await cli([fixture('annotations.edf'), '--out', dir, '--gzip']);
    for (const name of ['signals.csv.gz', 'annotations.csv.gz', 'channels.csv.gz']) {
      assert.match(
        stderr,
        // `rows?`: what this checks is that the unit is there at all, and a one-row table
        // says "row" since 0.5.78.
        new RegExp(`${name.replaceAll('.', '\\.')}\\s+[\\d,]+\\s+rows?\\b`, 'u'),
        `${name} has no unit:\n${stderr}`,
      );
    }
  });
});

describe('--info and the origin scan', () => {
  it('reports the entries that scan read exactly as a conversion does', async () => {
    /*
      A continuous recording's origin is read by `scanOrigin`, which stops at the sixteenth record
      rather than reading the whole annotation channel — that bounded read
      is what keeps `--info` a header summary on a multi-gigabyte file.

      It counted what it saw and threw two thirds of it away. `malformedTimekeepingWithText`
      is what decides whether the warning beside a lost record position says "No event was
      lost" or names the events that went with it, and the call site hard-coded it to zero, so
      `--info` took the reassuring branch every time:

          warning: 1 data record carries a timekeeping annotation that could not be read...
                   No event was lost — a timekeeping annotation states a record's start
                   time and is never exported.

      An event had been lost, and converting the same file said so. `malformed` was zeroed the
      same way, which is what the surviving hint's "and is counted above" refers to.

      All three come from the same bounded read now, so they are consistent with each other.
      They remain lower bounds on the file — a conversion reads every record and may count
      more — which is what they have always been for the one that was returned.
    */
    const scratch = await mkdtemp(path.join(tmpdir(), 'edf2csv-scan-'));
    temporaries.push(scratch);
    const { writeEdf, buildTal } = await import('./fixtures/edf-writer.mjs');
    const TEXT = String.fromCharCode(0x14);
    const END = String.fromCharCode(0);

    // Record 0's first-position TAL has no leading sign, so it cannot be parsed — and it
    // carries event text, so an event goes with the record's position. Record 1 states a
    // time, which is where the scan stops.
    const file = path.join(scratch, 'lost-with-text.edf');
    writeEdf({
      path: file,
      reserved: 'EDF+C',
      numRecords: 3,
      recordDuration: 1,
      talsForRecord: (r) => (r === 0 ? `X0.5${TEXT}Seizure onset${TEXT}${END}` : buildTal(0.5 + r)),
      signals: [
        { label: 'ECG', dimension: 'uV', physMin: -100, physMax: 100, digMin: -1000,
          digMax: 1000, samplesPerRecord: 4, gen: (r, s) => r * 4 + s },
        { label: 'EDF Annotations', dimension: '', physMin: -1, physMax: 1, digMin: -32768,
          digMax: 32767, samplesPerRecord: 60, annotations: true },
      ],
    });

    const described = await cli([file, '--info']);
    const converted = await cli([file, '--out', await outDir()]);
    assert.equal(described.code, 0, described.stderr);
    assert.equal(converted.code, 0, converted.stderr);

    const warnings = (stderr) =>
      stderr.replace(/\s+/gu, ' ').match(/warning: .*?(?=warning: |Wrote |$)/gu) ?? [];
    assert.deepEqual(
      warnings(described.stderr),
      warnings(converted.stderr),
      'what --info says about this file and what converting it says must be the same',
    );
    // And what they agree on is the true sentence, not the reassuring one.
    assert.match(described.stderr.replace(/\s+/gu, ' '), /also carried event text/u);
    assert.doesNotMatch(described.stderr, /No event was lost/u);
  });

  it('reports a file contradicting its own EDF+C marker, which the scan stopped short of', async () => {
    /*
      `scanOrigin` returned the moment one record stated a time, which is all an origin needs
      — and the remaining fifteen records of its own bound went unread. What they say is
      whether the file keeps the promise its reserved field makes, so an `EDF+C` recording
      whose records contradict continuity was reported by a conversion and by nothing here:

          edf2csv liar.edf --info --strict      exit 0, no warning
          edf2csv liar.edf --out out --strict   exit 1, "This file is marked continuous
                                                (EDF+C), but 1 of its 3 data records says it
                                                starts somewhere other than where continuity
                                                puts it."

      cli-reference.md recommends the first for screening a folder before converting it, which
      is the sentence `noAnnotations` gives for the same defect one diagnostic over.

      The bound has not moved — "at most the first sixteen records" is what every page says
      this mode costs, and the early exit was reading less than that, not more.
    */
    for (const name of ['continuous-liar.edf', 'continuous-liar-from-zero.edf']) {
      const described = await cli([fixture(name), '--info']);
      const converted = await cli([fixture(name), '--out', await outDir()]);
      assert.equal(described.code, 0, described.stderr);
      const marked = /marked continuous \(EDF\+C\), but \d+ of its \d+ data records?/u;
      assert.match(described.stderr.replace(/\s+/gu, ' '), marked, `${name}: ${described.stderr}`);
      // The same sentence, the same count: one file, one answer.
      const warnings = (stderr) =>
        stderr.replace(/\s+/gu, ' ').match(/warning: .*?(?=warning: |Wrote |$)/gu) ?? [];
      assert.deepEqual(warnings(described.stderr), warnings(converted.stderr), name);
      // And --strict, which is what screening a folder actually runs.
      assert.equal((await cli([fixture(name), '--info', '--strict'])).code, 1, name);
    }

    // A recording that really is contiguous stays quiet in both modes.
    for (const name of ['annotations.edf', 'contiguous-fractional.edf']) {
      const quiet = await cli([fixture(name), '--info']);
      assert.doesNotMatch(quiet.stderr, /marked continuous/u, `${name} was called a liar`);
    }
  });

  it('counts the entries in every annotation channel, not only the timekeeping one', async () => {
    /*
      EDF+ permits more than one annotation channel and only the first carries a record's
      start time — which is the whole of what the origin scan was written for, so it read
      that one and stopped. The entries in the others are still entries, and an unreadable
      one there is an event lost out of annotations.csv exactly as it is in the first:

          edf2csv two-channels.edf --info      nothing
          edf2csv two-channels.edf --out out   "3 annotation entries were unreadable and
                                                could not be exported."

      `two-annotation-channels.edf` is that file: its three unreadable entries are all in the
      second channel, so `--info --strict` passed a recording whose conversion exits 1.
    */
    const described = await cli([fixture('two-annotation-channels.edf'), '--info']);
    const converted = await cli([fixture('two-annotation-channels.edf'), '--out', await outDir()]);
    assert.equal(described.code, 0, described.stderr);
    const warnings = (stderr) =>
      stderr.replace(/\s+/gu, ' ').match(/warning: .*?(?=warning: |Wrote |$)/gu) ?? [];
    assert.match(described.stderr.replace(/\s+/gu, ' '),
      /3 annotation entries were unreadable and could not be exported/u, described.stderr);
    assert.deepEqual(warnings(described.stderr), warnings(converted.stderr));
    assert.equal((await cli([fixture('two-annotation-channels.edf'), '--info', '--strict'])).code, 1);

    // And the origin still comes from the first channel, which is where EDF+ puts it: this
    // file's records state 0, 1 and 2, so the recording is timed from zero and says nothing.
    assert.doesNotMatch(described.stdout, /^Timed from/mu, described.stdout);
  });
});

describe('--info over a folder', () => {
  it('names the recording each warning came from, as a conversion does', async () => {
    /*
      The table goes to stdout and the warnings to stderr, which is the point of the split.
      Over a folder that left several warnings in a row on stderr with nothing saying which
      recording raised any of them: two recordings, two warnings, and no way to pair them up
      short of running the tool again one file at a time. A batch conversion has named its
      recordings since 0.4.20.
    */
    const dir = await mkdtemp(path.join(tmpdir(), 'edf2csv-infodir-'));
    temporaries.push(dir);
    for (const [name, source] of [
      ['night-01.edf', 'mixed-rates.edf'],
      ['night-02.edf', 'truncated.edf'],
    ]) {
      await writeFile(path.join(dir, name), await readFile(fixture(source)));
    }
    const { code, stderr } = await cli([dir, '--info']);
    assert.equal(code, 0, stderr);
    assert.match(stderr, /warning: .*night-01\.edf: Channels use 3 different sampling rates/u);
    assert.match(stderr, /warning: .*night-02\.edf: The header declares 10 data records/u);

    // One recording has nothing to be confused with, so it says what it always said.
    const single = await cli([fixture('mixed-rates.edf'), '--info']);
    assert.match(single.stderr, /^warning: Channels use 3 different sampling rates/mu);
  });
});

describe('--info and the destination guards', () => {
  it('describes the recordings instead of refusing over output it will not write', async () => {
    /*
      Both collision guards refused --info. A folder holding `rec.edf` beside
      `rec/inner.edf` gave exit 2 and "would be converted into yy/rec/inner, which is inside
      yy/rec", printing nothing about either recording; two recordings whose names collide
      got the overwrite refusal the same way. Both messages assert a conversion and an
      overwrite that --info does not perform, and the identical command without --out
      described both files happily.

      Which makes the refused command the useful one: --info --out is how you ask what a run
      would produce before committing to it, and a collision is exactly what you would want
      it to show you.
    */
    const nested = await mkdtemp(path.join(tmpdir(), 'edf2csv-nested-'));
    temporaries.push(nested);
    await mkdir(path.join(nested, 'study', 'rec'), { recursive: true });
    await writeFile(path.join(nested, 'study', 'rec.edf'), await readFile(fixture('tiny.edf')));
    await writeFile(
      path.join(nested, 'study', 'rec', 'inner.edf'),
      await readFile(fixture('annotations.edf')),
    );

    const info = await cli([path.join(nested, 'study'), '--info', '--out', path.join(nested, 'yy')]);
    assert.equal(info.code, 0, info.stderr);
    assert.equal((info.stdout.match(/^File /gmu) ?? []).length, 2, 'both recordings described');

    // The conversion it was warning about is still refused.
    const run = await cli([path.join(nested, 'study'), '--out', path.join(nested, 'yy2')]);
    assert.equal(run.code, 2);
    assert.match(run.stderr, /cannot sit inside another's/u);
  });

  it('describes recordings whose names would collide, rather than refusing', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'edf2csv-collide-'));
    temporaries.push(dir);
    for (const [name, source] of [['n1', 'tiny.edf'], ['n2', 'annotations.edf']]) {
      await mkdir(path.join(dir, name), { recursive: true });
      await writeFile(path.join(dir, name, 'rec.edf'), await readFile(fixture(source)));
    }
    const both = [path.join(dir, 'n1', 'rec.edf'), path.join(dir, 'n2', 'rec.edf')];

    const info = await cli([...both, '--info', '--out', path.join(dir, 'xx')]);
    assert.equal(info.code, 0, info.stderr);
    assert.equal((info.stdout.match(/^File /gmu) ?? []).length, 2);
    /*
      And it says so. 0.5.32 stopped the guard refusing --info and put nothing in its place,
      while the sentence it added to cli-reference says "--info --out is how you would want
      to find out about them" — so the one command documented as the way to learn about a
      collision said nothing about it.
    */
    assert.match(info.stderr, /would both be converted into/u);
    assert.match(info.stderr, /^warning: /mu, 'reported, not refused');

    // A run with nothing to collide leaves stderr alone.
    const clean = await cli([both[0], '--info', '--out', path.join(dir, 'clean')]);
    assert.equal(clean.stderr, '');

    const run = await cli([...both, '--out', path.join(dir, 'xx2')]);
    assert.equal(run.code, 2);
    assert.match(run.stderr, /would both be converted into/u);
  });
});

describe('a folder the process cannot read', () => {
  it('is a failure, not a usage error, and does not claim the folder is empty', async () => {
    /*
      "None here" and "could not look" are different answers. An unreadable folder gave the
      same exit 2 and the same "No EDF or BDF recordings found" as an empty one — directly
      under a line saying the folder could not be read. Exit 2 is this tool's code for "the
      command itself was wrong", so a script was being told to fix its arguments when what
      needed fixing was a permission.
    */
    const dir = await mkdtemp(path.join(tmpdir(), 'edf2csv-locked-'));
    temporaries.push(dir);
    const locked = path.join(dir, 'locked');
    await mkdir(locked);
    await writeFile(path.join(locked, 'night.edf'), await readFile(fixture('tiny.edf')));
    await chmod(locked, 0o000);
    try {
      const { code, stderr } = await cli([locked, '--out', path.join(dir, 'out')]);
      assert.equal(code, 1, `a permission is not a usage error:\n${stderr}`);
      assert.match(stderr, /could not be read/u);
      assert.ok(
        !/No EDF or BDF recordings found/u.test(stderr),
        'it did not look, so it cannot say there were none',
      );
      assert.match(stderr.replace(/\s+/gu, ' '), /whether it holds recordings is unknown/u);
    } finally {
      await chmod(locked, 0o755);
    }
  });

  it('counts an unreadable path in the closing line, not only in the exit code', async () => {
    /*
      A folder holding one recording beside a sub-directory without read permission printed
      "Converted 1 of 1 recordings." and exited 1: a line agreeing with itself and with
      nothing else. The unreadable paths were added to the failure count after the summary
      had already printed.

      This is the sentence the walk's own comment quotes as the thing it fixed. What was
      fixed then was the error line and the exit code; the summary went on saying everything
      worked.
    */
    const dir = await mkdtemp(path.join(tmpdir(), 'edf2csv-unread-'));
    temporaries.push(dir);
    const inside = path.join(dir, 'in');
    const locked = path.join(inside, 'locked');
    await mkdir(locked, { recursive: true });
    await writeFile(path.join(inside, 'night.edf'), await readFile(fixture('tiny.edf')));
    await writeFile(path.join(locked, 'other.edf'), await readFile(fixture('annotations.edf')));
    await chmod(locked, 0o000);
    try {
      const { code, stderr } = await cli([inside, '--out', path.join(dir, 'out')]);
      assert.equal(code, 1, stderr);
      assert.match(stderr, /Converted 1 of 1 recording; 1 path could not be read\./u);

      /*
        And once however many ways the folder was named. Each named directory is walked
        separately and its findings appended, with no deduplication — while the recordings
        beside them were deduplicated by identity a few lines later. So `edf2csv study study`
        printed the error twice and closed with "1 of 1 recordings; 2 paths could not be
        read": one path, counted two, in the sentence that tells someone how much of their
        study was never looked at.
      */
      const alias = path.join(dir, 'alias');
      await symlink(inside, alias);
      for (const [label, args] of [
        ['named twice', [inside, inside]],
        ['through a link', [inside, alias]],
      ]) {
        const twice = await cli([...args, '--out', path.join(dir, `out-${label.split(' ')[0]}`)]);
        assert.match(
          twice.stderr,
          /Converted 1 of 1 recording; 1 path could not be read\./u,
          `${label}: ${twice.stderr}`,
        );
        const errors = twice.stderr.split('\n').filter((line) => line.startsWith('error: '));
        assert.equal(errors.length, 1, `${label} reported it ${errors.length} times`);
      }

      // Two genuinely different unreadable paths are still two.
      const second = path.join(dir, 'other');
      await mkdir(path.join(second, 'shut'), { recursive: true });
      await writeFile(path.join(second, 'r.edf'), await readFile(fixture('tiny.edf')));
      await chmod(path.join(second, 'shut'), 0o000);
      try {
        const both = await cli([inside, second, '--out', path.join(dir, 'out-both')]);
        assert.match(both.stderr, /Converted 2 of 2 recordings; 2 paths could not be read\./u,
          both.stderr);
      } finally {
        await chmod(path.join(second, 'shut'), 0o755);
      }
    } finally {
      await chmod(locked, 0o755);
    }

    // An ordinary batch says what it always said.
    const clean = path.join(dir, 'clean');
    await mkdir(clean, { recursive: true });
    await writeFile(path.join(clean, 'a.edf'), await readFile(fixture('tiny.edf')));
    await writeFile(path.join(clean, 'b.edf'), await readFile(fixture('annotations.edf')));
    const ok = await cli([clean, '--out', path.join(dir, 'clean-out')]);
    assert.equal(ok.code, 0, ok.stderr);
    assert.match(ok.stderr, /Converted 2 of 2 recordings\./u);
  });

  it('still calls an empty folder empty, and that a usage error', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'edf2csv-emptydir-'));
    temporaries.push(dir);
    const { code, stderr } = await cli([dir]);
    assert.equal(code, 2, stderr);
    assert.match(stderr, /No EDF or BDF recordings found/u);
  });
});

describe('what --stdout says about itself', () => {
  it('does not claim a restriction that --layout long removed', async () => {
    // 0.5.0 made --stdout work on a mixed-rate recording and left the help saying
    // "(single-rate recordings only)" — twenty lines above its own paragraph explaining
    // that --layout long is how a mixed-rate file streams.
    const { stdout } = await cli(['--help']);
    const works = await cli([fixture('mixed-rates.edf'), '--stdout', '--layout', 'long']);
    assert.equal(works.code, 0, works.stderr);
    assert.ok(
      !/single-rate recordings only/u.test(stdout),
      'the help forbids what the tool just did',
    );
  });

  it('refuses the flags it used to accept and drop', async () => {
    /*
      --out named a directory that was never created, so the run looked like it had written
      one. --checksum was worse: the hash is computed before the first record is read — a
      second full pass over the input — and the only file it is ever written to is
      metadata.json, which --stdout does not write. Refusing is what this tool already does
      for --stdout with --json and with --annotations-only.
    */
    const dir = await outDir();
    const out = await cli([fixture('tiny.edf'), '--stdout', '--out', dir]);
    assert.equal(out.code, 2);
    assert.match(out.stderr, /--stdout and --out cannot be combined/u);
    await assert.rejects(() => stat(dir), 'and no directory is left behind');

    const checksum = await cli([fixture('tiny.edf'), '--stdout', '--checksum']);
    assert.equal(checksum.code, 2);
    assert.match(checksum.stderr, /--stdout and --checksum cannot be combined/u);

    /*
      Each of the three says it in one sentence on the first line, which is where every other
      refusal here puts its whole sentence. The break was written into the middle of this one
      — "...cannot be combined: --stdout writes no" / "files, and --out has nothing to act
      on." — so the line a log greps ended on "no" and the advice line opened with "files,".
      `printableLines` leaves a first line whole at whatever width it runs to, so there was
      nothing to pre-wrap it for.
    */
    for (const flag of ['--out', '--checksum', '--force']) {
      const args = flag === '--out' ? [flag, await outDir()] : [flag];
      const { stderr } = await cli([fixture('tiny.edf'), '--stdout', ...args]);
      const lines = stderr.trimEnd().split('\n');
      assert.equal(
        lines[0],
        `error: --stdout and ${flag} cannot be combined: --stdout writes no files, and ` +
          `${flag} has nothing to act on.`,
        stderr,
      );
      assert.equal(lines.length, 2, `only the advice belongs under it:\n${stderr}`);
      assert.match(lines[1], /^ {7}Drop /u, stderr);
    }
  });

  it('refuses a recording with no signal table instead of streaming nothing', async () => {
    /*
      A recording holding only EDF+ annotations produces no rate groups. The wide layout
      said "--stdout needs exactly one table, but this recording produces 0, one for each
      sampling rate its channels use ()" — an empty parenthetical, advice to narrow to one
      of no rates, and advice to use --layout long. Which wrote zero bytes to stdout, not
      even a header row, exited 0, and warned that "the signal files hold their headers and
      no data": there were no files and there was no header.
    */
    for (const layout of [[], ['--layout', 'long']]) {
      const { code, stdout, stderr } = await cli([
        fixture('annotations-only.edf'),
        '--stdout',
        ...layout,
      ]);
      assert.equal(code, 2, stderr);
      assert.equal(stdout, '', 'nothing goes to stdout when there is nothing to write');
      assert.match(stderr, /no signal channels, only EDF\+ annotations/u);
      assert.ok(!/produces 0/u.test(stderr), stderr);
      assert.ok(!/use \(\)/u.test(stderr), `empty parenthetical:\n${stderr}`);
    }

    // Channels that exist but carry nothing get a different sentence, since the fix differs.
    const selected = await cli([
      fixture('single-rate-empty-channel.edf'),
      '--stdout',
      '--channels',
      'unused',
    ]);
    assert.equal(selected.code, 2);
    assert.match(selected.stderr, /nothing was selected that carries samples/u);

    // And a recording that does have a table still streams.
    const works = await cli([fixture('mixed-rates.edf'), '--stdout', '--layout', 'long']);
    assert.equal(works.code, 0, works.stderr);
    assert.equal(works.stdout.split('\n')[0], 'time_s,channel,value');
  });

  it('streams a recording named twice, which is still one recording', async () => {
    /*
      0.5.40 made the run's shape count the names rather than the recordings, which is right
      for --out and for --json. This guard read that count, and they are different questions:
      `edf2csv one.edf one.edf --stdout` is one recording, named twice, converted once, and
      perfectly streamable. It was refused with the message written for a folder — telling
      the reader to "name the recording itself" and quoting the name they had just given
      twice.
    */
    const dir = await mkdtemp(path.join(tmpdir(), 'edf2csv-twice-'));
    temporaries.push(dir);
    await writeFile(path.join(dir, 'one.edf'), await readFile(fixture('tiny.edf')));
    await writeFile(path.join(dir, 'two.edf'), await readFile(fixture('annotations.edf')));
    const one = path.join(dir, 'one.edf');
    await symlink(one, path.join(dir, 'alias.edf'));

    for (const args of [[one, one], [one, path.join(dir, 'alias.edf')]]) {
      const { code, stdout, stderr } = await cli([...args, '--stdout']);
      assert.equal(code, 0, stderr);
      assert.equal(stdout.split('\n')[0], 'time_s,ch1,ch2');
    }

    // Two recordings still cannot be one stream, and a folder is still a folder.
    const several = await cli([one, path.join(dir, 'two.edf'), '--stdout']);
    assert.equal(several.code, 2);
    assert.match(several.stderr, /cannot take 2 recordings/u);

    const alone = path.join(dir, 'alone');
    await mkdir(alone, { recursive: true });
    await writeFile(path.join(alone, 'night.edf'), await readFile(fixture('tiny.edf')));
    const folder = await cli([alone, '--stdout']);
    assert.equal(folder.code, 2);
    assert.match(folder.stderr, /a folder is converted as a batch/u);
  });

  it('counts a folder of one as a folder, not as one recording it cannot take', async () => {
    // "--stdout writes a single CSV, so it cannot take 1 recordings" — ungrammatical, and
    // wrong on its face, since one recording is exactly what it can take. What it cannot
    // take is a folder.
    const dir = await mkdtemp(path.join(tmpdir(), 'edf2csv-one-'));
    temporaries.push(dir);
    await writeFile(path.join(dir, 'night.edf'), await readFile(fixture('tiny.edf')));

    const { code, stderr } = await cli([dir, '--stdout']);
    assert.equal(code, 2);
    assert.ok(!/take 1 recordings/u.test(stderr), stderr);
    assert.match(stderr, /a folder is converted as a batch even when it holds one recording/u);
    assert.match(stderr, /night\.edf/u, 'and names the recording to run instead');

    /*
      And names it as something that can be typed. The sentence exists to hand the reader an
      argument to use in place of the folder, and a recording found inside one is as likely to
      hold a space as the folder is — `Name the recording itself — /data/sleep study/night 1.edf
      — or convert to a directory instead` is three arguments, and --stdout answers three
      recordings with a different refusal again.

      The hint one branch down, for `--stdout --gzip`, already quotes by this rule and its
      comment sets out why. This one was left bare.
    */
    const spaced = await mkdtemp(path.join(tmpdir(), 'edf2csv one '));
    temporaries.push(spaced);
    await writeFile(path.join(spaced, 'night one.edf'), await readFile(fixture('tiny.edf')));
    const quoted = await cli([spaced, '--stdout']);
    assert.equal(quoted.code, 2);
    assert.ok(
      quoted.stderr.replace(/\s+/gu, ' ').includes(`'${path.join(spaced, 'night one.edf')}'`),
      `a recording whose path holds a space has to be offered quoted:\n${quoted.stderr}`,
    );
    // And one that needs no quoting keeps none, so the ordinary message is unchanged.
    assert.ok(!/'/u.test(stderr), `a plain path must stay bare:\n${stderr}`);
  });
});

describe('--layout long', () => {
  it('puts every rate in one table, in time order, with nothing invented', async () => {
    /*
      The wide layout has to split a mixed-rate recording across files: a 256 Hz channel and
      a 1 Hz channel share no rows, so one table holding both means either 255 empty cells
      in every 256 or inventing the samples to fill them. The long layout gives each sample
      its own time, so the same recording fits one table and every value in it is a value
      the file holds.
    */
    const wideDir = await outDir();
    const longDir = await outDir();
    assert.equal((await cli([fixture('mixed-rates.edf'), '--out', wideDir, '--quiet'])).code, 0);
    assert.equal(
      (await cli([fixture('mixed-rates.edf'), '--out', longDir, '--layout', 'long', '--quiet'])).code,
      0,
    );

    assert.deepEqual(
      (await readdir(longDir)).sort(),
      ['channels.csv', 'metadata.json', 'signals.csv'],
      'one signal file, whatever the rates',
    );

    const rows = (await readFile(path.join(longDir, 'signals.csv'), 'utf8')).trimEnd().split('\n');
    assert.equal(rows[0], 'time_s,channel,value');

    let previous = -Infinity;
    const byKey = new Map();
    for (const row of rows.slice(1)) {
      const [time, channel, value] = row.split(',');
      assert.ok(Number(time) >= previous, `time went backwards at ${row}`);
      previous = Number(time);
      byKey.set(`${Number(time).toFixed(8)}|${channel}`, value);
    }

    // Every cell of the wide conversion is present, with the same text.
    let cells = 0;
    for (const name of (await readdir(wideDir)).filter((n) => n.startsWith('signals'))) {
      const wide = (await readFile(path.join(wideDir, name), 'utf8')).trimEnd().split('\n');
      const columns = wide[0].split(',').slice(1);
      for (const row of wide.slice(1)) {
        const parts = row.split(',');
        for (const [index, column] of columns.entries()) {
          cells++;
          assert.equal(
            byKey.get(`${Number(parts[0]).toFixed(8)}|${column}`),
            parts[index + 1],
            `${column} at ${parts[0]}`,
          );
        }
      }
    }
    assert.equal(cells, rows.length - 1, 'and nothing beyond them');

    // channels.csv names the one file they all landed in.
    const channels = await readFile(path.join(longDir, 'channels.csv'), 'utf8');
    assert.ok(!channels.includes('signals_256hz.csv'), channels);
  });

  it('orders channels at one time as the file declares them, not by rate', async () => {
    /*
      Rate groups are sorted largest-rate-first, because that is how the wide layout names
      its files, and emitting a tie group by group let that leak into the rows. A recording
      declaring `slow, medium, fast` wrote `fast, medium, slow` at every instant where all
      three had a sample — while channels.csv listed file order and the documentation
      promised it. Most recordings declare their fastest channels first, which hides it.
    */
    const dir = await outDir();
    await cli([fixture('ascending-rates.edf'), '--out', dir, '--layout', 'long', '--quiet']);
    const rows = (await readFile(path.join(dir, 'signals.csv'), 'utf8')).trimEnd().split('\n');

    const atZero = rows.slice(1).filter((row) => row.startsWith('0.000,')).map((row) => row.split(',')[1]);
    assert.deepEqual(atZero, ['slow', 'medium', 'fast'], 'the order the header declares');

    // And the wide layout's columns are the same order, which is the point of matching it.
    const wide = await outDir();
    await cli([fixture('ascending-rates.edf'), '--out', wide, '--quiet']);
    const channels = (await readFile(path.join(wide, 'channels.csv'), 'utf8'))
      .trimEnd()
      .split('\n')
      .slice(1)
      .map((row) => row.split(',')[0]);
    assert.deepEqual(channels, ['slow', 'medium', 'fast']);
  });

  it('holds that order when two rates land on one instant a ULP apart', async () => {
    /*
      0.5.9 made tied channels come out in file order and tested equality on the double. Two
      exact divisions of the same instant need not give the same double: a 0.3 s record with
      12 and 4 samples is 40 Hz and 13.333… Hz, and 9/40 is 0.22500000000000000555 while
      3/13.333… is 0.22499999999999997780. So at that one instant the rows fell out in
      numeric order — `slow` before `fast` — in a file that was otherwise right.

      Two rows are at one time exactly when they carry the same `time_s`, which is the only
      definition a reader of the CSV can apply.
    */
    const dir = await outDir();
    await cli([fixture('fractional-tie.edf'), '--out', dir, '--layout', 'long', '--quiet']);
    const rows = (await readFile(path.join(dir, 'signals.csv'), 'utf8')).trimEnd().split('\n');

    // Group by the time as written, which is what the reader sees.
    const byTime = new Map();
    for (const row of rows.slice(1)) {
      const [time, channel] = row.split(',');
      (byTime.get(time) ?? byTime.set(time, []).get(time)).push(channel);
    }
    const shared = [...byTime.entries()].filter(([, channels]) => channels.length > 1);
    assert.ok(shared.length >= 4, `expected several shared instants, found ${shared.length}`);
    for (const [time, channels] of shared) {
      assert.deepEqual(channels, ['fast', 'slow'], `at ${time}`);
    }

    // And the column never steps backwards, which is what deciding on the text preserves.
    const times = rows.slice(1).map((row) => Number(row.split(',')[0]));
    for (let i = 1; i < times.length; i++) assert.ok(times[i] >= times[i - 1], `at row ${i}`);
  });

  it('says so when the one recording it cannot sort turns up', async () => {
    /*
      The sorted-rows promise rests on every sample of a record falling inside that record's
      span, so records in file order give times in order. A discontinuous recording is free
      to store its records in a different order than it timestamps them, and then the
      promise does not hold — the docs said it did, flatly, while the tool was already
      warning that it would not.

      What must stay true is the part that matters: every sample written, once, in file
      order, with the time the file gives it.
    */
    const dir = await outDir();
    const { code, stderr } = await cli([
      fixture('records-backwards.edf'),
      '--out',
      dir,
      '--layout',
      'long',
    ]);
    assert.equal(code, 0);
    assert.match(stderr, /2 data records start earlier than the record before them/u);
    // Hints are wrapped to the terminal, so the sentence can carry a newline and nine
    // spaces anywhere a space would go. What is asserted is the sentence, not the column
    // it happened to break at.
    assert.match(stderr.replace(/\s+/gu, ' '), /will not increase monotonically/u);

    const rows = (await readFile(path.join(dir, 'signals.csv'), 'utf8')).trimEnd().split('\n');
    const times = rows.slice(1).map((row) => Number(row.split(',')[0]));
    assert.ok(
      times.some((time, index) => index > 0 && time < times[index - 1]),
      'this fixture exists because the times go backwards; if they do not it is testing nothing',
    );

    // Three records of five samples: every one present, none duplicated.
    assert.equal(times.length, 15);
    assert.deepEqual(
      rows.slice(1).map((row) => row.split(',').slice(0, 2).join(',')).slice(0, 3),
      ['10.000,fast', '10.000,slow', '10.250,fast'],
      'and they come out in file order, which is the only order there is',
    );
  });

  it('shares one time precision, because one column cannot mean three things', async () => {
    // 256 Hz needs eight places, 1 Hz needs three. Writing each rate at its own precision
    // would make the column's meaning depend on the row it is in.
    const dir = await outDir();
    await cli([fixture('mixed-rates.edf'), '--out', dir, '--layout', 'long', '--quiet']);
    const rows = (await readFile(path.join(dir, 'signals.csv'), 'utf8')).trimEnd().split('\n');
    const places = new Set(rows.slice(1).map((row) => row.split(',')[0].split('.')[1].length));
    assert.deepEqual([...places], [8], 'every row writes the finest precision any rate needs');
  });

  it('lets --stdout stream a mixed-rate recording, which wide cannot', async () => {
    const refused = await cli([fixture('mixed-rates.edf'), '--stdout']);
    assert.equal(refused.code, 2);
    assert.match(refused.stderr, /--stdout needs exactly one table/u);
    assert.match(refused.stderr, /--layout long/u, 'and says what to do about it');

    const { code, stdout } = await cli([
      fixture('mixed-rates.edf'),
      '--stdout',
      '--layout',
      'long',
    ]);
    assert.equal(code, 0);
    assert.equal(stdout.split('\n')[0], 'time_s,channel,value');
  });

  it('does not credit itself with one copy of the stream per rate group', async () => {
    /*
      --stdout audits itself by comparing how far the file grew against how many bytes it
      handed over, because a filesystem filling up mid-write returns a short count rather
      than an error and stdout has nothing after it to trip over. The count was taken per
      rate group. The long layout gives every group the same writer, so a three-rate
      recording handed over 32,043 bytes, was credited with 96,129, and failed with a
      disk-full message about a file that was complete on disk.

      It only bites when stdout is a regular file, which is the one case the audit applies
      to — and is the command the --layout documentation gives.
    */
    // outDir() names a directory the conversion would create; --stdout creates nothing, so
    // the redirect needs a directory that already exists — its parent.
    const destination = path.join(path.dirname(await outDir()), 'signals.csv');
    const { code, stderr } = await shellTo(
      [fixture('mixed-rates.edf'), '--stdout', '--layout', 'long'],
      destination,
    );
    assert.equal(code, 0, stderr);
    assert.ok(!/did not reach the destination/u.test(stderr), stderr);
    assert.match(stderr, /Wrote 1,155 rows to stdout/u);

    const written = await readFile(destination, 'utf8');
    assert.equal(written.trimEnd().split('\n').length - 1, 1155, 'and every row is there');
  });

  it('counts the shared compressor once, not once per rate group', async () => {
    /*
      0.5.4 fixed this arithmetic in the uncompressed branch and left the compressed one,
      because there the count is a sum and here it is a subscription: one 'data' listener
      was attached per group to the one shared compressor, so every chunk was counted N
      times. A 40-rate recording claimed 622,240 bytes where 15,556 had been written, failed
      with a disk-full error over a perfectly good file, and printed Node's
      MaxListenersExceededWarning to stderr on the way past ten listeners.
    */
    const destination = path.join(path.dirname(await outDir()), 'signals.csv.gz');
    const { code, stderr } = await shellTo(
      [fixture('many-rates.edf'), '--stdout', '--layout', 'long', '--gzip'],
      destination,
    );
    assert.equal(code, 0, stderr);
    assert.ok(!/did not reach the destination/u.test(stderr), stderr);
    assert.ok(!/MaxListenersExceededWarning/u.test(stderr), `Node warned:\n${stderr}`);

    // And the stream is the file: same bytes as converting to a directory.
    const dir = await outDir();
    await cli([fixture('many-rates.edf'), '--out', dir, '--layout', 'long', '--gzip', '--quiet']);
    assert.deepEqual(
      gunzipSync(await readFile(destination)),
      gunzipSync(await readFile(path.join(dir, 'signals.csv.gz'))),
    );
  });

  it('predicts the long layout rather than the wide one', async () => {
    const dir = await outDir();
    const info = await cli([fixture('mixed-rates.edf'), '--info', '--json', '--layout', 'long']);
    const { estimate } = JSON.parse(info.stdout);
    await cli([fixture('mixed-rates.edf'), '--out', dir, '--layout', 'long', '--quiet']);

    const written = await readFile(path.join(dir, 'signals.csv'));
    const rows = written.toString('utf8').trimEnd().split('\n').length - 1;
    assert.equal(estimate.rows, rows, 'the row count is exact');
    assert.ok(estimate.bytes >= written.length, 'and the byte count never reads under');

    /*
      A long row is a sample; a wide row is a sample time. They come to the same number for
      this recording, because each of its rates carries exactly one channel — which is worth
      saying, since it is the case where the two layouts hold the same rows in a different
      shape. Where a rate carries several channels they diverge, so that is checked on a
      file that has one: quirky-labels.edf puts four channels at 4 Hz.
    */
    const wide = JSON.parse((await cli([fixture('mixed-rates.edf'), '--info', '--json'])).stdout);
    assert.equal(estimate.rows, wide.estimate.rows, 'one channel per rate, so the counts meet');

    const shared = fixture('quirky-labels.edf');
    const sharedWide = JSON.parse((await cli([shared, '--info', '--json'])).stdout);
    const sharedLong = JSON.parse(
      (await cli([shared, '--info', '--json', '--layout', 'long'])).stdout,
    );
    assert.equal(
      sharedLong.estimate.rows,
      sharedWide.estimate.rows * 4,
      'four channels at one rate is four long rows per sample time',
    );
  });

  it('refuses a layout it does not have', async () => {
    const { code, stderr } = await cli([fixture('tiny.edf'), '--layout', 'tall']);
    assert.equal(code, 2);
    assert.match(stderr, /--layout must be "wide" or "long", got "tall"/u);
  });
});

describe('--bom', () => {
  it('writes a mark on every CSV and on no JSON, leaving the text itself unchanged', async () => {
    /*
      The unit here is `µV`, written in the header as the single Latin-1 byte 0xB5, which is
      what real exporters do. UTF-8 makes it two bytes, and a spreadsheet reading the system
      code page shows `Âµ`. The mark is what tells it otherwise.
    */
    const plainDir = await outDir();
    const bomDir = await outDir();
    assert.equal((await cli([fixture('latin1-labels.edf'), '--out', plainDir, '--quiet'])).code, 0);
    assert.equal(
      (await cli([fixture('latin1-labels.edf'), '--out', bomDir, '--bom', '--quiet'])).code,
      0,
    );

    for (const name of ['signals.csv', 'channels.csv', 'annotations.csv']) {
      const marked = await readFile(path.join(bomDir, name));
      assert.deepEqual(
        [...marked.subarray(0, 3)],
        [0xef, 0xbb, 0xbf],
        `${name} must start with the mark`,
      );
      const plain = await readFile(path.join(plainDir, name));
      assert.equal(
        marked.subarray(3).toString('utf8'),
        plain.toString('utf8'),
        `${name} must be the same text, only preceded by the mark`,
      );
    }

    // JSON.parse rejects a leading U+FEFF, so metadata.json never gets one.
    const metadata = await readFile(path.join(bomDir, 'metadata.json'));
    assert.notEqual(metadata[0], 0xef, 'metadata.json must not carry a mark');
    assert.doesNotThrow(() => JSON.parse(metadata.toString('utf8')));

    const units = await readFile(path.join(bomDir, 'channels.csv'), 'utf8');
    assert.ok(units.includes('µV'), 'the unit survives as itself either way');
    // The patient field reaches metadata.json and no CSV, so it is not text the mark is for.
    const guide = await readFile(path.join(ROOT, 'website/content/getting-started.md'), 'utf8');
    assert.doesNotMatch(guide.replace(/\s+/gu, ' '), /accented patient/u, 'getting-started puts patient text in a CSV');
    // pandas reads CSV with three engines, c, python and pyarrow, and all three strip the mark.
    for (const file of ['src/format/csv.ts', 'src/convert/run.ts', 'website/content/cli-reference.md', 'website/content/output-files.md']) {
      assert.doesNotMatch(await readFile(path.join(ROOT, file), 'utf8'), /either\s+engine/u, `${file} gives pandas two engines`);
    }
  });

  it('puts the mark inside the compressed stream, and counts it in the estimate', async () => {
    const dir = await outDir();
    assert.equal(
      (await cli([fixture('latin1-labels.edf'), '--out', dir, '--bom', '--gzip', '--quiet'])).code,
      0,
    );
    const expanded = gunzipSync(await readFile(path.join(dir, 'signals.csv.gz')));
    assert.deepEqual([...expanded.subarray(0, 3)], [0xef, 0xbb, 0xbf]);

    // The estimate promises never to read under what is written, so three bytes a file count.
    const plain = await cli([fixture('latin1-labels.edf'), '--info', '--json']);
    const marked = await cli([fixture('latin1-labels.edf'), '--info', '--json', '--bom']);
    assert.equal(
      JSON.parse(marked.stdout).estimate.bytes - JSON.parse(plain.stdout).estimate.bytes,
      3,
      'one signal file, three bytes',
    );
  });

  it('marks the stream as well as the files, which is where Excel opens it from', async () => {
    /*
      `--stdout` is the third destination and the only one the reference's list of where the
      mark goes never named — it enumerated the three CSVs and their `.csv.gz` forms, which
      reads as all of them. `edf2csv rec.edf --stdout --bom > signals.csv` is a way of making
      the file Excel opens, and the mark is the reason for asking; on the other side, a script
      reading the pipe gets three bytes in front of `time_s` with nothing having said so.
    */
    const marked = await cli([fixture('latin1-labels.edf'), '--stdout', '--bom']);
    assert.equal(marked.code, 0, marked.stderr);
    assert.equal(marked.stdout.codePointAt(0), 0xfeff, 'the stream must start with the mark');

    const plain = await cli([fixture('latin1-labels.edf'), '--stdout']);
    assert.equal(plain.code, 0, plain.stderr);
    assert.equal(marked.stdout.slice(1), plain.stdout, 'and be the same text after it');
    assert.equal(plain.stdout.codePointAt(0), 't'.codePointAt(0), 'without the flag, no mark');
  });
});

describe('--gzip', () => {
  it('writes .csv.gz whose contents match an uncompressed run exactly', async () => {
    const plainDir = await outDir();
    const zipDir = await outDir();
    assert.equal((await cli([fixture('annotations.edf'), '--out', plainDir, '--quiet'])).code, 0);
    assert.equal((await cli([fixture('annotations.edf'), '--out', zipDir, '--gzip', '--quiet'])).code, 0);

    const names = (await readdir(zipDir)).sort();
    assert.deepEqual(
      names,
      ['annotations.csv.gz', 'channels.csv.gz', 'metadata.json', 'signals.csv.gz'],
      'every CSV is compressed; metadata.json stays readable',
    );

    for (const csv of ['signals.csv', 'annotations.csv']) {
      const expanded = gunzipSync(await readFile(path.join(zipDir, `${csv}.gz`))).toString('utf8');
      const plain = await readFile(path.join(plainDir, csv), 'utf8');
      assert.equal(expanded, plain, `${csv}.gz must decompress to the uncompressed output`);
    }

    // channels.csv is the one file that legitimately differs: it names the outputs.
    const channels = gunzipSync(await readFile(path.join(zipDir, 'channels.csv.gz'))).toString('utf8');
    assert.match(channels, /signals\.csv\.gz/u, 'channels.csv must name the file that was written');
    // pandas finds the codec by the extension; R's file() and readr's vroom read the first bytes.
    const reference = (await readFile(path.join(ROOT, 'website/content/cli-reference.md'), 'utf8')).replace(/\s+/gu, ' ');
    assert.doesNotMatch(reference, /`readr::read_csv` do the same/u, 'the reference gives R the way pandas finds the codec');
  });

  it('reports the compressed names, and the estimate as a pre-compression size', async () => {
    const { code, stdout } = await cli([fixture('tiny.edf'), '--info', '--gzip']);
    assert.equal(code, 0);
    assert.match(stdout, /signals\.csv\.gz/u, '--info must predict the name it would write');
    assert.match(stdout, /before compression/u);

    const plain = await cli([fixture('tiny.edf'), '--info']);
    assert.ok(!plain.stdout.includes('before compression'), 'only qualified when compressing');
  });

  it('compresses the stream under --stdout', async () => {
    // execFile decodes stdout as text by default, which would corrupt the gzip bytes.
    const { stdout } = await run(process.execPath, [CLI, fixture('tiny.edf'), '--stdout', '--gzip'], {
      encoding: 'buffer',
    });
    assert.equal(stdout[0], 0x1f, 'gzip magic byte 1');
    assert.equal(stdout[1], 0x8b, 'gzip magic byte 2');
    const text = gunzipSync(stdout).toString('utf8');
    assert.equal(text.split('\n')[0], 'time_s,ch1,ch2');
  });

  it('reports an unwritable destination the same way an uncompressed run does', async () => {
    // The compressor sits between the writer and the file, so a failure below it arrives
    // on a promise the writer does not own. With nothing attached to that promise Node
    // treated the rejection as unhandled and killed the process: converting into a blocked
    // path printed a raw EISDIR stack trace rather than the message and exit 1 that the
    // same path produces without --gzip.
    const dir = await outDir();
    await mkdir(path.join(dir, 'signals.csv.gz'), { recursive: true });

    const { code, stderr } = await cli([fixture('tiny.edf'), '--out', dir, '--gzip', '--force', '--quiet']);
    assert.equal(code, 1, 'a write failure is exit 1, not a crash');
    assert.match(stderr, /Writing to .* failed/u);
    assert.ok(!stderr.includes('triggerUncaughtException'), 'no raw stack trace');
  });

  it('leaves stdout usable after compressing to it', async () => {
    // pipe() ends its destination when the source ends. Letting the compressor end stdout
    // would close it for the rest of the process, which is exactly what the writer already
    // refuses to do for the uncompressed case.
    const script = `
      import { convert } from ${JSON.stringify(pathToFileURL(path.join(ROOT, 'dist', 'index.js')).href)};
      await convert(${JSON.stringify(fixture('tiny.edf'))}, { toStdout: true, gzip: true });
      process.stderr.write(String(process.stdout.writableEnded));
    `;
    const dir = await mkdtemp(path.join(tmpdir(), 'edf2csv-gz-'));
    temporaries.push(dir);
    const file = path.join(dir, 'run.mjs');
    await writeFile(file, script, 'utf8');

    const { stderr } = await run(process.execPath, [file], { encoding: 'buffer' });
    assert.equal(stderr.toString(), 'false', 'stdout must still be open when the conversion returns');
  });

  it('reports a write failure on stdout instead of crashing', async () => {
    // EPIPE is swallowed because a reader closing early is not a failure. Everything else
    // used to be rethrown, and the throw landed on a nextTick outside whatever try/catch
    // the conversion was inside — so `--stdout` onto a full disk died with a raw stack
    // trace and lost the warning that the CSV it had already written was truncated. The
    // same failure through --out printed the ordinary message all along.
    //
    // A read-only descriptor handed over as stdout fails with EBADF, which is a real write
    // failure and not EPIPE, and needs no full filesystem to arrange.
    const dir = await mkdtemp(path.join(tmpdir(), 'edf2csv-badfd-'));
    temporaries.push(dir);
    const readOnly = path.join(dir, 'target');
    await writeFile(readOnly, '');

    const { open } = await import('node:fs/promises');
    const handle = await open(readOnly, 'r');
    const { spawn } = await import('node:child_process');
    try {
      const child = spawn(process.execPath, [CLI, fixture('long-stream.edf'), '--stdout'], {
        stdio: ['ignore', handle.fd, 'pipe'],
      });
      let stderr = '';
      child.stderr.setEncoding('utf8').on('data', (chunk) => {
        stderr += chunk;
      });
      const code = await new Promise((resolve) => child.on('close', resolve));

      assert.equal(code, 1, `expected a reported failure, stderr was:\n${stderr}`);
      assert.match(stderr, /Writing to stdout failed/u);
      assert.ok(!/throw error|node:internal/u.test(stderr), `an error escaped:\n${stderr}`);
    } finally {
      await handle.close();
    }
  });

  it('exits cleanly when a reader hangs up on a compressed stream', async () => {
    // 0.2.30 made `--stdout | head` exit 0; 0.3.1 said compression would behave identically.
    // It did not: the EPIPE forwarded from stdout destroys the compressor, and end() on a
    // destroyed stream fails with ERR_STREAM_DESTROYED — not EPIPE, so it escaped the
    // hang-up guard and came back as "Writing to stdout failed".
    const { execFile: raw } = await import('node:child_process');
    const shell = promisify(raw);
    const { stdout } = await shell(
      '/bin/bash',
      ['-c', `"${process.execPath}" "${CLI}" "${fixture('long-stream.edf')}" --stdout --gzip 2>/dev/null | head -c 100 >/dev/null; echo "exit=${'$'}{PIPESTATUS[0]}"`],
      { maxBuffer: 1 << 20 },
    );
    assert.match(stdout, /exit=0/u, 'a reader hanging up is not a failure, compressed or not');
  });

  it('refuses to overwrite the input with a compressed sidecar', async () => {
    // The rate files come from the plan and carry .csv.gz; the sidecars were spelled out
    // uncompressed, so a compressed run checked two names it would never write and missed
    // the two it would. A recording sitting at <outdir>/channels.csv.gz was overwritten by
    // its own conversion, with --force, and the run reported success.
    for (const name of ['channels.csv.gz', 'annotations.csv.gz']) {
      const dir = await mkdtemp(path.join(tmpdir(), 'edf2csv-clash-'));
      temporaries.push(dir);
      const target = path.join(dir, name);
      await writeFile(target, await readFile(fixture('annotations.edf')));

      const { code, stderr } = await cli([target, '--out', dir, '--gzip', '--force']);
      assert.equal(code, 1, `${name} must be refused`);
      assert.match(stderr, /is the same file as the input recording/u);
      assert.deepEqual(
        await readFile(target),
        await readFile(fixture('annotations.edf')),
        `${name} was overwritten by its own conversion`,
      );
    }
  });

  it('does not call a compressed run stale on the next uncompressed one', async () => {
    // Leftovers are matched by name. If the pattern did not know about .gz, a rerun
    // without the flag would leave the old .csv.gz files sitting there unreported.
    const dir = await outDir();
    assert.equal((await cli([fixture('tiny.edf'), '--out', dir, '--gzip', '--quiet'])).code, 0);
    const { code, stderr } = await cli([fixture('tiny.edf'), '--out', dir, '--force', '--quiet']);
    assert.equal(code, 0);
    assert.match(stderr, /signals\.csv\.gz/u, 'the superseded compressed file must be reported');
  });
});

describe('documented flags', () => {
  // The README keeps its own, friendlier option list rather than repeating --help
  // verbatim, so the two drift silently: --strict and the reworded --json both shipped
  // while the README still listed the old set. Descriptions may differ; the set of flags
  // may not.
  it('lists every flag the CLI accepts', async () => {
    const { stdout: help } = await cli(['--help']);
    const readme = await readFile(path.join(ROOT, 'README.md'), 'utf8');

    const flags = [...help.matchAll(/^\s+(?:-\w, )?(--[a-z-]+)/gmu)].map((m) => m[1]);
    assert.ok(flags.length > 10, `expected to find the flags in --help, got ${flags}`);

    const missing = flags.filter((flag) => !readme.includes(flag));
    assert.deepEqual(missing, [], `README's option list is missing: ${missing.join(', ')}`);
  });
});

describe('write failures', () => {
  it('names the obstacle in words rather than handing back an errno', async () => {
    /*
      `describeFsError` turns a filesystem failure into a sentence, and it knew six codes.
      The seventh reaches it through the destination that a recursive mkdir cannot create: a
      parent that exists and leads nowhere. A symbolic link with no target is one, and
      `--out ""` is the other, since `mkdir('')` is ENOENT too.

      What came back was Node's own message, including the call that raised it:

          error: Cannot create "dangle/x": ENOENT: no such file or directory, mkdir 'dangle'.

      An errno, an internal function name, and a quoted argument, on the line this tool puts
      its plainest sentences on. The advice underneath it said to check the path exists.
    */
    const dir = await mkdtemp(path.join(tmpdir(), 'edf2csv-enoent-'));
    temporaries.push(dir);
    await writeFile(path.join(dir, 'a.edf'), await readFile(fixture('tiny.edf')));
    await symlink(path.join(dir, 'no-such-target'), path.join(dir, 'dangling'));

    const through = await cli([
      path.join(dir, 'a.edf'), '--out', path.join(dir, 'dangling', 'inner'),
    ]);
    assert.equal(through.code, 1, through.stderr);
    const flat = through.stderr.replace(/\s+/gu, ' ');
    assert.match(flat, /part of the path does not exist/u);
    for (const leak of ['ENOENT', 'mkdir', 'no such file or directory']) {
      assert.ok(!flat.includes(leak), `the message carries "${leak}": ${flat}`);
    }
  });

  it('advises on what actually failed, not on disk space every time', async () => {
    // Every write failure carried the same hint — "Free up space or choose another
    // destination with --out" — which fits exactly one errno. A directory sitting where
    // signals.csv belongs came back telling the reader to free up disk space, and so did a
    // read-only volume and a permission denial. Wrong advice is worse than none: it sends
    // someone to check `df` on a disk that is fine while the real cause stays unexamined.
    const dir = await mkdtemp(path.join(tmpdir(), 'edf2csv-write-'));
    temporaries.push(dir);
    await writeFile(path.join(dir, 'a.edf'), await readFile(fixture('tiny.edf')));

    const blocked = path.join(dir, 'out');
    await mkdir(path.join(blocked, 'signals.csv'), { recursive: true });
    const isDirectory = await cli([path.join(dir, 'a.edf'), '--out', blocked, '--force']);
    assert.equal(isDirectory.code, 1, isDirectory.stderr);
    // Hints wrap to the terminal, so the sentence may carry a newline and seven spaces
    // anywhere a space would go. What is asserted is the advice, not its line breaks.
    const flat = isDirectory.stderr.replace(/\s+/gu, ' ');
    assert.match(flat, /A directory is sitting where that file belongs/u);
    assert.ok(!/Free up space/u.test(flat), 'the disk is not the problem here');

    const readonly = path.join(dir, 'ro');
    await mkdir(readonly, { recursive: true });
    await chmod(readonly, 0o500);
    try {
      const denied = await cli([path.join(dir, 'a.edf'), '--out', readonly, '--force']);
      assert.equal(denied.code, 1, denied.stderr);
      assert.match(denied.stderr.replace(/\s+/gu, ' '), /You do not have permission to write there/u);
    } finally {
      await chmod(readonly, 0o700);
    }

    // The part that must not change: whatever the cause, the output is not to be used.
    assert.match(isDirectory.stderr, /incomplete and should not be used/u);
  });
});

describe('--stdout', () => {
  it('streams the single table to stdout and writes nothing to disk', async () => {
    const { code, stdout, stderr } = await cli([fixture('tiny.edf'), '--stdout']);
    assert.equal(code, 0);
    const rows = stdout.trimEnd().split('\n');
    assert.equal(rows[0], 'time_s,ch1,ch2');
    assert.equal(rows.length, 21, 'header plus 20 samples');
    assert.match(stderr, /20 rows to stdout/, 'the note belongs on stderr, not in the CSV');
  });

  it('exits cleanly when the reader hangs up mid-stream', async () => {
    // `edf2csv big.edf --stdout | head -1` closes the pipe while the conversion is still
    // writing. Treating that as a write failure gave exit 1 plus advice about files that
    // do not exist and disk space that is not the problem.
    const { execFile: raw } = await import('node:child_process');
    const shell = promisify(raw);
    const { stdout } = await shell(
      '/bin/bash',
      ['-c', `"${process.execPath}" "${CLI}" "${fixture('mixed-rates.edf')}" --stdout --channels ECG 2>/dev/null | head -1; echo "exit=\${PIPESTATUS[0]}"`],
      { maxBuffer: 1 << 20 },
    );
    assert.match(stdout, /exit=0/, 'a reader hanging up is not a failure');
    assert.match(stdout, /^time_s,ECG/u, 'the header still made it through');
  });

  it('stops converting once the reader is gone', async () => {
    // Exiting cleanly is only half of it. The first version of that fix returned early from
    // flush() without clearing the buffer, so every later row was appended and never drained:
    // a 165 MB conversion piped to `head -1` grew a 1.3 GB working set and died out of heap.
    //
    // This needs a recording whose CSV exceeds the pipe buffer. mixed-rates.edf converts to
    // 434 bytes — every write lands, no hang-up ever happens, and the bug is unreachable.
    const { execFile: raw } = await import('node:child_process');
    const shell = promisify(raw);
    const { stdout } = await shell(
      '/bin/bash',
      // stderr goes out on fd 3 — the outer stdout — so that the CSV keeps the pipe that
      // head closes. Sending the CSV to /dev/null instead would never block and never hang up.
      ['-c', `{ "${process.execPath}" "${CLI}" "${fixture('long-stream.edf')}" --stdout 2>&3 | head -1 >/dev/null; } 3>&1`],
      { maxBuffer: 1 << 20 },
    );
    // Since 0.5.12 the line says the reader stopped rather than claiming a conversion, and
    // this is still the number it reports: rows written before the close was noticed.
    const written = Number(stdout.match(/after ([\d,]+) of [\d,]+ rows/)[1].replaceAll(',', ''));
    assert.ok(written < 102_400, `stopped after ${written} of 102,400 rows`);
  });

  it('refuses a recording that would need more than one table', async () => {
    // Exit 2. Both --stdout refusals used to be 1, which means "the file or the destination
    // is the problem" — but the answer to both is to change the flags, as the hints say in
    // as many words, so a script reading the code went looking at the disk. --stdout --json
    // was already 2 for exactly this reason. Exit 2 has always covered checks that need the
    // header first: a --channels term matching nothing, a --start past the end.
    const { code, stderr } = await cli([fixture('mixed-rates.edf'), '--stdout']);
    assert.equal(code, 2, stderr);
    assert.match(stderr, /exactly one table/);
    assert.match(stderr, /--channels/, 'the message should say how to narrow it');
    // Naming the rates is what makes the advice actionable: these are what to narrow to.
    assert.match(stderr, /256 Hz, 128 Hz, 1 Hz/u, 'the rates on offer must be listed');
  });

  it('accepts the same recording once narrowed to one rate', async () => {
    const { code, stdout } = await cli([
      fixture('mixed-rates.edf'), '--stdout', '--channels', 'Temp rectal',
    ]);
    assert.equal(code, 0);
    assert.deepEqual(stdout.trimEnd().split('\n').length, 4, 'header plus the three real samples');
  });

  it('refuses --json, since both would claim stdout', async () => {
    // Together they wrote the CSV and then the summary object onto one stream, giving a
    // document that parses as neither — and silently, since each half looked right alone.
    const { code, stdout, stderr } = await cli([fixture('tiny.edf'), '--stdout', '--json']);
    assert.equal(code, 2, 'a conflicting request is a usage error');
    assert.equal(stdout, '');
    assert.match(stderr, /both write to stdout/);
  });

  it('calls a label the channel name, which is what both layouts call it', async () => {
    /*
      "Which will appear in the CSV column name" is the wide layout's answer, and it was given
      in both. A long signals.csv has three columns — time_s, channel, value — and a label is
      not one of them: it is a value in the `channel` column, once per row. So a control byte
      in a label reaches one cell of the header line under the default layout and every row of
      the table under `--layout long`, and the sentence naming where it went named only the
      first. The same fault 0.8.24 fixed for `DUPLICATE_LABEL`'s message and 0.8.43 for its
      hint, on a message with no room to name both.
    */
    const dir = await mkdtemp(path.join(tmpdir(), 'edf2csv-labelname-'));
    temporaries.push(dir);
    const esc = String.fromCharCode(27);
    for (const layout of ['wide', 'long']) {
      const out = path.join(dir, layout);
      const { code, stderr } = await cli([
        fixture('control-labels.edf'), '--out', out, '--layout', layout,
      ]);
      assert.equal(code, 0, stderr);
      const flat = stderr.replace(/\s+/gu, ' ');
      assert.match(flat, /will appear as the channel's name in signals\.csv/u, flat);
      assert.doesNotMatch(flat, /will appear in the CSV column name/u, flat);
    }

    // Where it really lands in each, which is why one word cannot be both.
    const wide = (await readFile(path.join(dir, 'wide', 'signals.csv'), 'utf8')).split('\n');
    assert.ok(wide[0].includes(esc), wide[0]);
    assert.ok(!wide[1].includes(esc), wide[1]);
    const long = (await readFile(path.join(dir, 'long', 'signals.csv'), 'utf8')).split('\n');
    assert.equal(long[0], 'time_s,channel,value');
    assert.ok(!long[0].includes(esc), long[0]);
    // Once per row of that channel, in the channel column, rather than once in the header.
    const carrying = long.slice(1).filter((row) => row.includes(esc));
    assert.ok(carrying.length > 1, `${carrying.length} rows carry it`);
    for (const row of carrying) assert.equal(row.split(',')[1].includes(esc), true, row);
  });

  it('says the same thing about an unreadable path as the summary under it does', async () => {
    /*
      The walk reports two different things as unreadable: a directory whose `readdir` failed,
      and any entry whose `stat` failed — a broken link, whatever it pointed at. It cannot tell
      them apart, which is the reason its own comment gives for reporting all of them: "The
      walk cannot know what was behind a link it cannot follow."

      So "any recordings inside it" was an assertion about a container, made about a list that
      may hold none — and cli-reference printed it two lines above the sentence that says the
      opposite, about the same path:

          error: /data/locked: could not be read, so any recordings inside it were skipped.
          error: Nothing could be converted.
                 That path could not be read, so whether it holds recordings is unknown.
    */
    const dir = await mkdtemp(path.join(tmpdir(), 'edf2csv-unreadable-'));
    temporaries.push(dir);
    const study = path.join(dir, 'study');
    await mkdir(study);
    // A broken link named like a recording, and one named like anything else.
    await symlink(path.join(dir, 'gone.edf'), path.join(study, 'night-02.edf'));
    await symlink(path.join(dir, 'gone'), path.join(study, 'night-03'));
    await writeFile(path.join(study, 'night-01.edf'), await readFile(fixture('tiny.edf')));

    const { code, stderr } = await cli([study, '--out', path.join(dir, 'out')]);
    assert.equal(code, 1, stderr);
    const reported = stderr.split('\n').filter((l) => l.startsWith('error: ') && l.includes('night-0'));
    assert.equal(reported.length, 2, stderr);
    for (const line of reported) {
      assert.match(line, /could not be read, so whether it holds recordings is unknown\./u, line);
      assert.doesNotMatch(line, /recordings inside it/u, line);
    }
    // The recording beside them still converts, and the closing line still counts them.
    assert.match(stderr, /2 paths could not be read/u, stderr);
    assert.ok((await readdir(path.join(dir, 'out'))).includes('night-01'));
  });

  it('does not blame a race for a destination that was never there', async () => {
    /*
      `destinationAdvice` answers an errno with a sentence, and the same sentences serve two
      callers: one before anything is written, one when a write fails mid-conversion.
      `createHint`'s docstring says the preamble "is the only thing that differs between the
      two, so the sentences themselves are shared rather than copied".

      ENOENT is the one where that was not so. Mid-conversion a missing component is a
      directory that went away under a run that had written into it. Before anything is
      written, the parents are created recursively, so ENOENT means a component that cannot be
      created — a link with nothing behind it, or a mount point that is not mounted:

          error: Cannot create "/mnt/archive/out": part of the path does not exist.
                 Part of that path no longer exists; make sure nothing is removing it while
                 the conversion runs.

      Nothing is removing it and nothing was there.
    */
    const dir = await mkdtemp(path.join(tmpdir(), 'edf2csv-enoent-'));
    temporaries.push(dir);
    await symlink(path.join(dir, 'not-mounted'), path.join(dir, 'archive'));

    const { code, stderr } = await cli([
      fixture('tiny.edf'), '--out', path.join(dir, 'archive', 'out'),
    ]);
    assert.equal(code, 1, stderr);
    const flat = stderr.replace(/\s+/gu, ' ');
    assert.match(flat, /Cannot create .*: part of the path does not exist/u, flat);
    assert.match(flat, /cannot be created — a symbolic link with nothing behind it/u, flat);
    assert.doesNotMatch(flat, /nothing is removing it/u, flat);
    // Deeper parents are still created, which is why this errno means what it now says.
    const nested = await cli([fixture('tiny.edf'), '--out', path.join(dir, 'a', 'b', 'c')]);
    assert.equal(nested.code, 0, nested.stderr);
  });

  it('says a link to nothing is one, rather than that it already exists', async () => {
    /*
      `stat` follows symbolic links, so a dangling one is invisible to the check that tells a
      file from a directory, and `mkdir`'s EEXIST fell through to the one sentence that is not
      true of it:

          error: "link-to-nowhere" already exists.
                 Pass --force to overwrite it, or --out to choose a different directory.

      Nothing is there. And following that advice made it worse — `--force` reached the writer
      and came back as `Writing to "link-to-nowhere" failed: part of the path does not exist.
      The files written so far are incomplete and should not be used`: a conversion failure,
      about files that were never written, telling the reader to make sure nothing is removing
      a directory that never existed.
    */
    const dir = await mkdtemp(path.join(tmpdir(), 'edf2csv-deadlink-'));
    temporaries.push(dir);
    const dead = path.join(dir, 'nowhere');
    await symlink(path.join(dir, 'missing'), dead);

    for (const extra of [[], ['--force']]) {
      const { code, stderr } = await cli([fixture('tiny.edf'), '--out', dead, ...extra]);
      assert.equal(code, 1, `${extra.join(' ')}: ${stderr}`);
      const flat = stderr.replace(/\s+/gu, ' ');
      assert.match(flat, /is a symbolic link to something that does not exist/u, flat);
      assert.doesNotMatch(flat, /already exists/u, flat);
      assert.doesNotMatch(flat, /files written so far are incomplete/u, flat);
      // Nothing was written through it either.
      assert.equal((await readdir(dir)).sort().join(','), 'nowhere');
    }

    // A directory that really is there still says so, with the advice that works on it.
    const real = path.join(dir, 'real');
    await mkdir(real);
    const occupied = await cli([fixture('tiny.edf'), '--out', real]);
    assert.equal(occupied.code, 1, occupied.stderr);
    assert.match(occupied.stderr, /already exists/u, occupied.stderr);
    const forced = await cli([fixture('tiny.edf'), '--out', real, '--force']);
    assert.equal(forced.code, 0, forced.stderr);
  });

  it('keeps a record length on the line it sits on, however long the header makes it', async () => {
    /*
      A record duration is eight characters of header, so `1e308` fits with three to spare —
      and `plain` expands a double to its full decimal form, which is what annotations.csv's
      columns need and what this line took:

          Duration   unknown  (2 records of 1000000000000000 ... 0000s)

      Three hundred and nine digits, on a line whose other half has just said the total cannot
      be stated, three lines above a RATE column rendering the same magnitude as
      `4.000e-308 Hz`. The expansion is here because `--start 1e-15s` is refused as an unknown
      unit `e`, so a record length has to be typable — and past the width of this line nothing
      is typable either way.
    */
    const dir = await mkdtemp(path.join(tmpdir(), 'edf2csv-reclen-'));
    temporaries.push(dir);
    const { writeEdf } = await import('./fixtures/edf-writer.mjs');
    const signals = [{ label: 'ch', dimension: 'uV', physMin: -100, physMax: 100, digMin: -2048,
      digMax: 2047, samplesPerRecord: 4, gen: (r, i) => r * 4 + i }];

    const huge = path.join(dir, 'huge.edf');
    writeEdf({ path: huge, numRecords: 2, recordDuration: 1e308, signals });
    const wide = await cli([huge, '--info']);
    assert.equal(wide.code, 0, wide.stderr);
    const duration = wide.stdout.split('\n').find((line) => line.startsWith('Duration'));
    assert.match(duration, /^Duration {3}unknown {2}\(2 records of 1e\+308s\)$/u, duration);
    assert.ok(duration.length < 80, `${duration.length} columns`);

    /*
      And the other end, which is the reason the expansion exists: 1e-15 is seventeen
      characters plain, `--start` takes that and refuses `1e-15s`, so it stays as it is.
    */
    const fast = await cli([fixture('repeating-fast.edf'), '--info']);
    assert.match(fast.stdout, /^Duration {3}0\.000000000000002s {2}\(2 records of 0\.000000000000001s\)$/mu, fast.stdout);
    // And every ordinary recording is untouched.
    assert.match((await cli([fixture('mixed-rates.edf'), '--info'])).stdout,
      /^Duration {3}3s {2}\(3 records of 1s\)$/mu);

    /*
      The other half of the same line, and the two other messages that state a length of
      seconds out of a header. 0.8.95 capped the parenthetical and left them:

          Duration   0.000000 ... 00029999999999999997s  (3 records of 1e-308s)
          error: Header declares a data record duration of -1000 ... 000s; expected a positive
          ... samples every 25000000000000000000 ... 0000s, so no sample time falls inside it

      Three hundred and ten characters, three hundred and sixteen, three hundred and eight.
    */
    const tiny = path.join(dir, 'tiny-records.edf');
    writeEdf({ path: tiny, numRecords: 3, recordDuration: 1e-308, signals });
    const short = await cli([tiny, '--info']);
    const shortLine = short.stdout.split('\n').find((line) => line.startsWith('Duration'));
    assert.match(shortLine, /^Duration {3}2\.9999999999999997e-308s {2}\(3 records of 1e-308s\)$/u, shortLine);

    const negative = path.join(dir, 'negative-records.edf');
    writeEdf({ path: negative, numRecords: 2, recordDuration: -1e308, signals });
    const refused = await cli([negative, '--info']);
    assert.equal(refused.code, 1, refused.stderr);
    const [first] = refused.stderr.split('\n');
    assert.match(first, /duration of -1e\+308s; expected a positive number\.$/u, first);
    assert.ok(first.length < 100, `${first.length} columns`);

    const window = await cli([huge, '--info', '--start', '1s', '--end', '1.5s']);
    assert.match(window.stderr, /samples every 2\.5e\+307s,/u, window.stderr);

    /*
      And the `Duration` value itself where the recording is long rather than short, which is
      the other branch of the same function and took `fixed` rather than `plain`. One data
      record of 1e308 seconds is a finite duration past 2^53, so it decomposes no further and
      printed as 309 digits — beside a parenthetical 0.8.95 had already capped.
    */
    const one = path.join(dir, 'one-record.edf');
    writeEdf({ path: one, numRecords: 1, recordDuration: 1e308, signals });
    const single = await cli([one, '--info']);
    const longest = single.stdout.split('\n').find((line) => line.startsWith('Duration'));
    assert.match(longest, /^Duration {3}1e\+308s {2}\(1 record of 1e\+308s\)$/u, longest);
    assert.doesNotMatch(single.stdout, /\d{40}/u, longest);
    // None of the three states a length as a run of digits no reader can count.
    for (const text of [short.stdout, refused.stderr, window.stderr]) {
      assert.doesNotMatch(text, /\d{40}/u, text.slice(0, 200));
    }
  });

  it('says which window --info is describing, rather than only the whole recording', async () => {
    /*
      `--info` is the mode whose purpose is to say what a conversion will do, and every other
      flag that changes what gets written shows in it: `--channels` puts `(not selected)` in
      the OUTPUT column, `--gzip` changes the names there, `--layout long` changes the sentence
      under the table, `--annotations-only` replaces the estimate outright. `--start` and
      `--end` changed one number:

          $ edf2csv rec.edf --info                  $ edf2csv rec.edf --info --start 1s --end 2s
          Duration   3s  (3 records of 1s)          Duration   3s  (3 records of 1s)
          Would write 1,155 rows, roughly 22.2 KB.  Would write 385 rows, roughly 7.4 KB.

      Byte-for-byte identical otherwise — and the Duration line, which is what a reader checks
      a window against, described the whole file above an estimate describing a third of it.
      The window is in `plan.range` already, which is what `Timed from` was added for one line
      above: it governs the estimate and was simply never shown.
    */
    const whole = await cli([fixture('mixed-rates.edf'), '--info']);
    assert.equal(whole.code, 0, whole.stderr);
    assert.doesNotMatch(whole.stdout, /^Window /mu, whole.stdout);

    const windowed = await cli([fixture('mixed-rates.edf'), '--info', '--start', '1s', '--end', '2s']);
    assert.equal(windowed.code, 0, windowed.stderr);
    assert.match(windowed.stdout, /^Window {5}1\.000s to 2\.000s {2}\(1 of 3 data records\)$/mu, windowed.stdout);
    // Under Duration, which it qualifies, and above Size.
    const order = windowed.stdout.split('\n').map((line) => line.split(/\s{2,}/u)[0]);
    assert.ok(order.indexOf('Duration') < order.indexOf('Window'), windowed.stdout);
    assert.ok(order.indexOf('Window') < order.indexOf('Size'), windowed.stdout);
    // And the estimate it explains is the windowed one, which is what it is there for.
    assert.match(windowed.stdout, /Would write 385 rows/u, windowed.stdout);

    /*
      On the recording's own clock, like `--start` itself — so a file timed from elsewhere
      quotes the numbers that were typed rather than offsets from zero.
    */
    const late = await cli([fixture('late-start.edf'), '--info', '--start', '31s']);
    assert.match(late.stdout, /^Window {5}31\.000s to 33\.000s {2}\(2 of 3 data records\)$/mu, late.stdout);
    const negative = await cli([fixture('negative-origin.edf'), '--info', '--start=-99s']);
    assert.match(negative.stdout, /^Window {5}-99\.000s to -97\.000s/mu, negative.stdout);

    /*
      And what the window selects, which is not data records in every mode.
      `--annotations-only` reads the annotation channel and converts none of them — the OUTPUT
      column says `(no signal data)` for every channel and the line under the table says "and
      no signal data" — while this counted them anyway, three lines above both. The window is
      not idle there: it decides which events are exported, by onset.
    */
    const events = await cli([fixture('annotations.edf'), '--info', '--annotations-only', '--start', '1s']);
    assert.equal(events.code, 0, events.stderr);
    assert.match(events.stdout, /^Window {5}1\.000s to 3\.000s {2}\(events outside it are not exported\)$/mu, events.stdout);
    assert.doesNotMatch(events.stdout, /^Window[^\n]*data record/mu, events.stdout);
    // And a run that does write signal tables still counts the records it will read.
    const signals = await cli([fixture('annotations.edf'), '--info', '--start', '1s']);
    assert.match(signals.stdout, /^Window {5}1\.000s to 3\.000s {2}\(2 of 3 data records\)$/mu, signals.stdout);

    /*
      And under --json, where the only trace of the window was `estimate.rows` coming back
      smaller. The names are metadata.json's, which is this document's rule for everything
      describing the run.
    */
    const asJson = JSON.parse((await cli([fixture('mixed-rates.edf'), '--info', '--json', '--start', '1s', '--end', '2s'])).stdout);
    assert.equal(asJson.start_seconds, 1);
    assert.equal(asJson.end_seconds, 2);
    assert.equal(asJson.whole_recording, false);
    const wholeJson = JSON.parse((await cli([fixture('mixed-rates.edf'), '--info', '--json'])).stdout);
    assert.equal(wholeJson.whole_recording, true);
    assert.equal(wholeJson.start_seconds, 0);
    assert.equal(wholeJson.end_seconds, 3);

    /*
      And a recording whose end a double cannot hold. `endSeconds` is `recordCount *
      recordDuration`, and a header may state a record duration of 1e308 in five characters —
      two such records overflow. The line required a finite end and so vanished on exactly the
      file whose estimate is hardest to account for: `--start 1s` took the row count from 8 to
      7 with nothing on screen saying a window had been asked for.
    */
    const dir = await mkdtemp(path.join(tmpdir(), 'edf2csv-hugedur-'));
    temporaries.push(dir);
    const { writeEdf } = await import('./fixtures/edf-writer.mjs');
    const huge = path.join(dir, 'huge-recdur.edf');
    writeEdf({
      path: huge, numRecords: 2, recordDuration: 1e308,
      signals: [{ label: 'ch', dimension: 'uV', physMin: -100, physMax: 100, digMin: -2048,
        digMax: 2047, samplesPerRecord: 4, gen: (r, i) => r * 4 + i }],
    });
    const overflowed = await cli([huge, '--info', '--start', '1s']);
    assert.equal(overflowed.code, 0, overflowed.stderr);
    assert.match(overflowed.stdout, /^Window {5}1\.000s to the end {2}\(2 of 2 data records\)$/mu, overflowed.stdout);
    // Whole-recording runs on the same file still print no Window line at all.
    assert.doesNotMatch((await cli([huge, '--info'])).stdout, /^Window /mu);
    // And the JSON says null there, as `duration_seconds` and `time_span_seconds` already do.
    const overflowedJson = JSON.parse((await cli([huge, '--info', '--json', '--start', '1s'])).stdout);
    assert.equal(overflowedJson.end_seconds, null);
    assert.equal(overflowedJson.start_seconds, 1);
    assert.equal(overflowedJson.whole_recording, false);
  });

  it('keeps a refusal on one line when the value quoted into it carries a newline', async () => {
    /*
      `printableLines` splits a message on its own line breaks before escaping each line, so
      the author's two-line messages survive — and every control byte in a value was escaped
      except the one that makes a line break:

          $ edf2csv "re\ncording.edf"
          error: Cannot read "re
                 cording.edf": no such file.

      The first line is the one this tool's comments keep insisting stays whole, because it is
      the line a log gets grepped for; here the filesystem decides where it ends. The same
      byte in a `--channels` term and in `--out` did it too, while the summary and the `--info`
      report have escaped all three since 0.5.67.
    */
    const dir = await mkdtemp(path.join(tmpdir(), 'edf2csv-nlquote-'));
    temporaries.push(dir);
    const newlined = path.join(dir, 're\ncording.edf');
    await copyFile(fixture('tiny.edf'), newlined);
    await mkdir(path.join(dir, 'ex\nists'));
    await writeFile(path.join(dir, 'fi\nle'), 'x');

    for (const [what, args] of [
      ['a path that is not there', [path.join(dir, 'no\nsuch.edf')]],
      ['a --channels term', [fixture('mixed-rates.edf'), '--channels', 'A\nB']],
      ['a destination that exists', [fixture('tiny.edf'), '--out', path.join(dir, 'ex\nists')]],
      ['a destination that is a file', [fixture('tiny.edf'), '--out', path.join(dir, 'fi\nle')]],
    ]) {
      const { code, stderr } = await cli(args);
      assert.ok(code !== 0, `${what}: ${stderr}`);
      const [first, ...rest] = stderr.trimEnd().split('\n');
      assert.match(first, /^error: /u, `${what}: ${stderr}`);
      // The sentence ends on the line it starts on, and the byte is shown as its escape.
      assert.match(first, /\\x0a/u, `${what}: ${first}`);
      for (const line of rest) assert.match(line, /^ {7}/u, `${what}: ${JSON.stringify(line)}`);
    }

    // And the recording itself still converts, with its name escaped in the summary.
    const out = path.join(dir, 'out');
    const ran = await cli([newlined, '--out', out]);
    assert.equal(ran.code, 0, ran.stderr);
    assert.doesNotMatch(ran.stderr.split('\n')[0], /\n/u);
  });

  it('does not put a control byte in a file --stdout will not write', async () => {
    /*
      This warning's job is to say where an invisible byte went, and under `--stdout` it named
      a file that run does not write:

          $ edf2csv control-labels.edf --stdout | less
          warning: Signal 0's label and unit contain 2 control characters (\x1b), which will
                   appear in the CSV column name and in channels.csv's unit cell exactly as
                   the header has them.
                   ... Printing the CSV to a terminal may do more than print it.

      Which is the mode it matters most in: `--stdout` is printing the CSV to a terminal, and
      the hint two lines below says so. The header is parsed before any destination is chosen,
      so the sentence names both outcomes rather than guessing at one.
    */
    const streamed = await cli([fixture('control-labels.edf'), '--stdout']);
    assert.equal(streamed.code, 0, streamed.stderr);
    const flat = streamed.stderr.replace(/\s+/gu, ' ');
    assert.match(flat, /channels\.csv's unit cell in any conversion that writes one/u, flat);
    /*
      A label's bytes do reach the stream, and that half says so with no condition on it —
      naming the stream. It said `signals.csv`, a file this mode does not write, which is the
      name 0.8.31 took out of the `OUTPUT` column of `--info --stdout` for the same reason.
      The substance was right and only the name was wrong: the byte really is in the header
      row going past, which is where a reader piping into `less` is looking.
    */
    assert.match(flat, /appear as the channel's name in the CSV on stdout, exactly as the header has it/u, flat);
    assert.doesNotMatch(flat, /name in signals\.csv/u, flat);

    // And the conversion the sentence is conditional on really does put the byte in that cell.
    const dir = await mkdtemp(path.join(tmpdir(), 'edf2csv-ctrlcell-'));
    temporaries.push(dir);
    const out = path.join(dir, 'out');
    const written = await cli([fixture('control-labels.edf'), '--out', out]);
    assert.equal(written.code, 0, written.stderr);
    const channels = await readFile(path.join(out, 'channels.csv'), 'utf8');
    assert.ok(channels.includes(String.fromCharCode(27)), channels.slice(0, 200));
  });

  it('sends a name to the one file --annotations-only writes it in', async () => {
    /*
      Two warnings say where a channel's name lands, and both name signals.csv — a column of it
      in the wide layout, a value in its channel column in the long one. `--annotations-only`
      writes no signal table at all, so the name reaches exactly one place: channels.csv's
      `column` cell, which that run does write, control bytes and `_ch` suffix and all.

          warning: Signal 0's label and unit contain 2 control characters (\x1b), which will
                   appear as the channel's name in signals.csv and in channels.csv's unit
                   cell in any conversion that writes one ...
          warning: 2 signals share the label "T8-P8" (positions #0, #1).
                   Their names are suffixed with the signal number so they stay
                   distinguishable: a column name each in the wide layout, and a distinct
                   value in the channel column under --layout long.

      The second offers a choice between two files, neither of which is written.
    */
    const dir = await mkdtemp(path.join(tmpdir(), 'edf2csv-nameland-'));
    temporaries.push(dir);

    const control = path.join(dir, 'control');
    const bytes = await cli([fixture('control-labels.edf'), '--out', control, '--annotations-only']);
    assert.equal(bytes.code, 0, bytes.stderr);
    const flatBytes = bytes.stderr.replace(/\s+/gu, ' ');
    assert.match(flatBytes, /as the channel's name in channels\.csv's column cell/u, flatBytes);
    assert.doesNotMatch(flatBytes, /name in signals\.csv/u, flatBytes);

    const quirky = path.join(dir, 'quirky');
    const duplicate = await cli([fixture('quirky-labels.edf'), '--out', quirky, '--annotations-only']);
    const flatDuplicate = duplicate.stderr.replace(/\s+/gu, ' ');
    assert.match(flatDuplicate, /appear only in channels\.csv's column cells/u, flatDuplicate);
    assert.doesNotMatch(flatDuplicate, /a column name each in the wide layout/u, flatDuplicate);

    // Both runs write that file and put the names in that cell, which is what the sentences
    // now say — and no signal file for the sentences they used to say.
    for (const [out, expected] of [[control, String.fromCharCode(27)], [quirky, 'T8-P8_ch0']]) {
      const written = await readdir(out);
      assert.ok(!written.some((f) => f.startsWith('signals')), written.join(', '));
      const rows = (await readFile(path.join(out, 'channels.csv'), 'utf8')).trim().split('\n');
      assert.equal(rows[0].split(',')[0], 'column');
      assert.ok(rows.slice(1).some((r) => r.split(',')[0].includes(expected)), rows.join(' | '));
    }

    // A run that writes a signal table still gets the sentence about one.
    const wide = await cli([fixture('quirky-labels.edf'), '--out', path.join(dir, 'wide')]);
    assert.match(
      wide.stderr.replace(/\s+/gu, ' '),
      /a column name each in the wide layout/u,
      wide.stderr,
    );
  });

  it('does not describe cells for a run that converts no samples', async () => {
    /*
      The three calibration warnings say what a conversion does with a channel whose header
      cannot map cleanly: leaves the cell empty, fills it with the one value the mapping has,
      keeps the inversion. `--annotations-only` converts no samples, so none of it happens —
      and one of the messages ends in the conversion too:

          warning: Signal 1 ("flatphys") has physical minimum equal to physical maximum (5),
                   so every sample converts to the same value.
                   Its cells carry that value rather than being left empty ...

      What is wrong with the header is still worth saying, and the channels.csv that run does
      write still carries the calibration.
    */
    const dir = await mkdtemp(path.join(tmpdir(), 'edf2csv-nocells-'));
    temporaries.push(dir);
    const cases = [
      ['degenerate-range.edf', /so there are no cells to leave empty/u, /cells are left empty rather than/u],
      ['degenerate-range.edf', /records the calibration, one point wide/u, /Its cells carry that value/u],
      ['quirky-labels.edf', /in the order the header gives them, inversion included/u,
        /converted exactly as the header specifies/u],
    ];
    for (const [name, expected, forbidden] of cases) {
      const events = await cli([
        fixture(name), '--out', path.join(dir, `ao-${name}-${expected.source.length}`),
        '--annotations-only',
      ]);
      assert.equal(events.code, 0, events.stderr);
      const flat = events.stderr.replace(/\s+/gu, ' ');
      assert.match(flat, expected, flat);
      assert.doesNotMatch(flat, forbidden, flat);
      // And a conversion that does write cells keeps the sentence about them.
      const signals = await cli([fixture(name), '--out', path.join(dir, `sig-${name}-${expected.source.length}`)]);
      assert.match(signals.stderr.replace(/\s+/gu, ' '), forbidden, signals.stderr);
    }

    // The message's own tail moves with it: nothing converts, so nothing "converts".
    const events = await cli([
      fixture('degenerate-range.edf'), '--out', path.join(dir, 'mood'), '--annotations-only',
    ]);
    const flat = events.stderr.replace(/\s+/gu, ' ');
    assert.match(flat, /so every sample would convert to the same value/u, flat);
    // And what that run does write still carries the calibration the hint sends them to.
    const channels = await readFile(path.join(dir, 'mood', 'channels.csv'), 'utf8');
    assert.match(channels, /^column,signal_index/u, channels.slice(0, 80));
    assert.equal(channels.trim().split('\n').length, 4, channels);
  });

  it('does not describe cells of a channel --channels left out', async () => {
    /*
      The same question one channel at a time. `--annotations-only` writes no cells for any
      channel; `--channels` writes none for the ones it excludes, and the sentences about what
      a conversion makes of a header are as untrue of those as they are of the whole run.
      `--info` prints `(not selected)` in the OUTPUT column and channels.csv records them with
      `converted: no`, and the warning three lines under the table said:

          0  flat      flat  uV  4 Hz  0 to 0     (not selected)
          ...
          warning: Signal 0 ("flat") has digital minimum equal to digital maximum (0), so its
                   values cannot be scaled.
                   Its cells are left empty rather than filled with a value the header cannot
                   justify.

      There are no cells. Under --strict that is a failed run over a channel this one does not
      touch. What the header says about the channel is still worth saying, which is the rule
      the `--annotations-only` rewrites follow, so only the clause about the conversion moves.
    */
    const dir = await mkdtemp(path.join(tmpdir(), 'edf2csv-unselected-'));
    temporaries.push(dir);
    const cases = [
      ['degenerate-range.edf', 'ok', /No samples are converted for a channel --channels left out, so there are no cells to leave empty/u,
        /Its cells are left empty rather than filled/u],
      ['degenerate-range.edf', 'ok', /No samples are converted for a channel --channels left out\. channels\.csv still records the calibration/u,
        /Its cells carry that value rather than being left empty/u],
      ['quirky-labels.edf', '#0', /No samples are converted for a channel --channels left out\. channels\.csv still records the physical minimum/u,
        /The values are converted exactly as the header specifies/u],
    ];
    for (const [name, keep, amended, replaced] of cases) {
      for (const mode of [['--info'], ['--out', path.join(dir, `${name}-${keep}-${cases.indexOf(cases.find((c) => c[2] === amended))}`)]]) {
        const { code, stderr } = await cli([fixture(name), '--channels', keep, ...mode]);
        assert.equal(code, 0, stderr);
        const flat = stderr.replace(/\s+/gu, ' ');
        assert.match(flat, amended, flat);
        assert.doesNotMatch(flat, replaced, flat);
      }
      // And a run that converts every channel keeps every word, because it is true of it.
      const whole = await cli([fixture(name), '--info']);
      assert.match(whole.stderr.replace(/\s+/gu, ' '), replaced, whole.stderr);
      assert.doesNotMatch(whole.stderr, /--channels left out/u, whole.stderr);
    }

    /*
      And the channel that lost its own name, whose sentence ends in a column it has not got.
      The rename still happens — the names are derived from the whole file so that they agree
      with channels.csv and across runs — so only the noun moves, to the one place the name
      really appears.
    */
    const renamed = path.join(dir, 'time-column.edf');
    const { writeEdf } = await import('./fixtures/edf-writer.mjs');
    const base = { dimension: 'uV', physMin: -100, physMax: 100, digMin: -2048, digMax: 2047,
      samplesPerRecord: 4, gen: (r, i) => r * 4 + i };
    writeEdf({ path: renamed, numRecords: 2, recordDuration: 1,
      signals: [{ ...base, label: 'time_s' }, { ...base, label: 'B' }] });
    const left = await cli([renamed, '--info', '--channels', 'B']);
    assert.match(left.stderr.replace(/\s+/gu, ' '),
      /so it is named "time_s_ch0" in channels\.csv's column cell/u, left.stderr);
    const both = await cli([renamed, '--info']);
    assert.match(both.stderr.replace(/\s+/gu, ' '), /so its column is "time_s_ch0"/u, both.stderr);

    /*
      And the third way to arrive with no cells and no rows, which is a window holding none.
      A window that lands in a gap in a discontinuous file writes the signal table and nothing
      in it — "so the signal file holds its header and no data", which the same list says four
      lines down — while the calibration hints above it went on describing cells and the
      timing hints went on describing rows and a time column.

      The names are the exception: an empty window still writes the header row, so a channel
      whose label was empty really does appear there under the name the warning gives it.
    */
    const gap = path.join(dir, 'gap.edf');
    const { buildTal } = await import('./fixtures/edf-writer.mjs');
    writeEdf({
      path: gap, reserved: 'EDF+D', numRecords: 3, recordDuration: 1,
      talsForRecord: (r) => buildTal(r === 2 ? 5 : r),
      signals: [
        { ...base, label: 'dup', digMin: 0, digMax: 0 },
        { ...base, label: '' },
        { label: 'EDF Annotations', dimension: '', physMin: -1, physMax: 1, digMin: -32768,
          digMax: 32767, samplesPerRecord: 40, annotations: true },
      ],
    });
    for (const mode of [['--info'], ['--out', path.join(dir, 'empty-window')]]) {
      const empty = await cli([gap, '--start', '2', '--duration', '1', ...mode]);
      assert.equal(empty.code, 0, empty.stderr);
      const flat = empty.stderr.replace(/\s+/gu, ' ');
      assert.match(flat, /so the signal file holds its header and no data/u, flat);
      assert.match(
        flat,
        /No samples are converted for a window that selects none, so there are no cells/u,
        flat,
      );
      assert.match(
        flat,
        /The requested window holds no samples, so nothing here is timed from the records/u,
        flat,
      );
      assert.doesNotMatch(flat, /Its cells are left empty rather than filled/u, flat);
      assert.doesNotMatch(flat, /Each row carries its true recording time/u, flat);
      // The column is still written and still named, so that sentence is left alone.
      assert.match(flat, /It will appear as "signal_1"/u, flat);
    }
    // And a window that holds samples keeps every word.
    const held = await cli([gap, '--start', '0', '--duration', '1', '--info']);
    const heldFlat = held.stderr.replace(/\s+/gu, ' ');
    assert.match(heldFlat, /Its cells are left empty rather than filled/u, held.stderr);
    assert.match(heldFlat, /Each row carries its true recording time/u, held.stderr);

    /*
      The names are the exception in the wide layout only. A long signals.csv is
      `time_s,channel,value`: a channel appears in it as a value in the channel column, so a
      run with no rows names no channel anywhere, and the three sentences about where a name
      lands said it did — "It will appear as `signal_1`" over a file holding one header line.
      `channels.csv` still carries it, which is what those rewrites already offer.
    */
    for (const mode of [['--info'], ['--out', path.join(dir, 'empty-window-long')]]) {
      const long = await cli([gap, '--start', '2', '--duration', '1', '--layout', 'long', ...mode]);
      assert.equal(long.code, 0, long.stderr);
      const flat = long.stderr.replace(/\s+/gu, ' ');
      assert.match(flat, /It is named "signal_1" in channels\.csv's column cell/u, flat);
      assert.doesNotMatch(flat, /It will appear as "signal_1"/u, flat);
    }
    // And a long-layout run that does write rows names the channel column, as it should.
    const longHeld = await cli([gap, '--start', '0', '--duration', '1', '--layout', 'long', '--info']);
    assert.match(
      longHeld.stderr.replace(/\s+/gu, ' '),
      /It will appear as "signal_1"/u,
      longHeld.stderr,
    );

    /*
      And the one warning about the printed text of a sample rather than about a cell.
      VALUE_RESOLUTION reassures the reader that "Every sample is written, in order" — over a
      window that writes none. plan.ts already gives that reassurance its own branch where
      the rate overflows to Infinity, for the stated reason that no rows are written there;
      this is the same sentence reached by the other route. Needs a step below any printable
      precision, which no committed fixture has.
    */
    const fine = path.join(dir, 'fine-gap.edf');
    writeEdf({
      path: fine, reserved: 'EDF+D', numRecords: 3, recordDuration: 1,
      talsForRecord: (r) => buildTal(r === 2 ? 5 : r),
      signals: [
        { ...base, label: 'fine', dimension: 'm', physMin: -1e-99, physMax: 1e-99 },
        { label: 'EDF Annotations', dimension: '', physMin: -1, physMax: 1, digMin: -32768,
          digMax: 32767, samplesPerRecord: 40, annotations: true },
      ],
    });
    const whole = await cli([fine, '--info']);
    assert.match(whole.stderr.replace(/\s+/gu, ' '), /Every sample is written, in order/u, whole.stderr);
    for (const mode of [['--info'], ['--out', path.join(dir, 'fine-window')]]) {
      const none = await cli([fine, '--start', '2', '--duration', '1', ...mode]);
      assert.equal(none.code, 0, none.stderr);
      const flat = none.stderr.replace(/\s+/gu, ' ');
      assert.match(flat, /would round to the same value/u, flat);
      assert.match(flat, /so none is rounded at all/u, flat);
      assert.doesNotMatch(flat, /Every sample is written, in order/u, flat);
    }

    /*
      And the rate warning's long-layout half, which is also a sentence about rows. The wide
      half names one file per rate, and a window holding no samples still writes those — with
      a header and nothing in it, but written. The long half says "They share one table, each
      row carrying its own time", over a table with no rows to carry anything.
    */
    for (const mode of [['--info'], ['--out', path.join(dir, 'rates-window')]]) {
      const rates = await cli([
        fixture('records-backwards.edf'), '--layout', 'long', '--start', '2', '--duration', '1',
        ...mode,
      ]);
      assert.equal(rates.code, 0, rates.stderr);
      const flat = rates.stderr.replace(/\s+/gu, ' ');
      assert.match(flat, /which the requested window leaves holding its header and no rows/u, flat);
      assert.doesNotMatch(flat, /each row carrying its own time/u, flat);
    }
    // The wide layout keeps its own sentence, which names files this run does write.
    const wideRates = await cli([
      fixture('records-backwards.edf'), '--start', '2', '--duration', '1', '--info',
    ]);
    assert.match(
      wideRates.stderr.replace(/\s+/gu, ' '),
      /They are written to one file per rate/u,
      wideRates.stderr,
    );
  });

  it('does not describe rows of a signal table --annotations-only will not write', async () => {
    /*
      `--annotations-only` writes the event list and nothing else, and four hints about record
      timing describe the rows of a signal table. A recording whose records run backwards got
      both of these over an annotations.csv holding its header and no rows:

          warning: This recording is marked discontinuous (EDF+D): its data records need
                   not be contiguous in time.
                   Each row carries its true recording time, so gaps stay visible instead of
                   being closed.
          warning: 2 data records start earlier than the record before them.
                   Rows are written in file order, so the time column will not increase
                   monotonically.

      There are no rows and there is no time column. What the records do is still a fact about
      the recording, so the messages stay; the sentences about what a conversion makes of them
      are the ones that were false.
    */
    const dir = await mkdtemp(path.join(tmpdir(), 'edf2csv-norows-'));
    temporaries.push(dir);
    /*
      Three more of them, which this pass had not been shown. A file whose record positions
      are not recorded, or are contradicted by its own EDF+C marker, is answered "Times are
      written as if the records were contiguous" — a sentence about a time column, over a run
      that writes none.
    */
    const cases = [
      ['records-backwards.edf', /no time column is affected/u, /Rows are written in file order/u],
      ['records-overlapping.edf', /no time column is affected/u, /Rows are written in file order/u],
      ['discontinuous.edf', /nothing here is timed from the records/u,
        /Each row carries its true recording time/u],
      ['far-origin-collapsed.edf', /no sample times are written at all/u,
        /every row is present and the column increases/u],
      ['continuous-liar.edf', /no times are written from the records at all/u,
        /Times are written as if the records were contiguous/u],
      ['continuous-liar-from-zero.edf', /no times are written from the records at all/u,
        /Times are written as if the records were contiguous/u],
      ['lost-timekeeping-d.edf', /nothing is timed from that record/u,
        /treat its timestamp as unreliable/u],
    ];
    for (const [name, expected, forbidden] of cases) {
      const events = await cli([
        fixture(name), '--out', path.join(dir, `ao-${name}`), '--annotations-only',
      ]);
      assert.equal(events.code, 0, events.stderr);
      const flat = events.stderr.replace(/\s+/gu, ' ');
      assert.match(flat, expected, flat);
      assert.doesNotMatch(flat, forbidden, flat);
      // And the run really does write no signal file for those sentences to be about.
      const written = await readdir(path.join(dir, `ao-${name}`));
      assert.ok(!written.some((f) => f.startsWith('signals')), written.join(', '));

      // A conversion that writes one keeps the sentence, which is true of it.
      const signals = await cli([fixture(name), '--out', path.join(dir, `sig-${name}`)]);
      assert.match(signals.stderr.replace(/\s+/gu, ' '), forbidden, signals.stderr);
    }
    /*
      And the one whose record positions are recorded nowhere at all: marked EDF+D with no
      annotation channel to hold them. Its marker warning keeps the pointer at the warning
      under it, which is still right, and loses only the clause about a time column.
    */
    const { writeEdf } = await import('./fixtures/edf-writer.mjs');
    const nowhere = path.join(dir, 'no-annotations.edf');
    writeEdf({
      path: nowhere, reserved: 'EDF+D', numRecords: 2, recordDuration: 1,
      signals: [{ label: 'EEG', dimension: 'uV', physMin: -100, physMax: 100, digMin: -1000,
        digMax: 1000, samplesPerRecord: 2, gen: (r, i) => r * 2 + i }],
    });
    const lost = await cli([nowhere, '--out', path.join(dir, 'ao-nowhere'), '--annotations-only']);
    const flatLost = lost.stderr.replace(/\s+/gu, ' ');
    assert.match(flatLost, /writes no signal rows to time from them anyway — see the warning below/u, flatLost);
    assert.match(flatLost, /no times are written from the records at all/u, flatLost);
    assert.doesNotMatch(flatLost, /Times are written as if the records were contiguous/u, flatLost);
  });

  it('does not point a --stdout run at a sidecar file it will not write', async () => {
    /*
      `--stdout` puts one table on the stream and writes nothing else. Two warnings raised
      before the destination is known ended by pointing at one of the files it does not write:

          warning: The header's start date and time ... are not a date and a time ...
                   ... and metadata.json records start_datetime_local as null.

          warning: This recording's timekeeping annotations place it 1e17s from its own
                   start date ...
                   ... Add the onsets in annotations.csv to recover absolute times.

      The second is advice a reader can follow into an empty directory, and there is no
      directory. Amended where the destination is known, the way `withTimingPromiseKept`
      amends a hint the parser could not have checked.
    */
    const dir = await mkdtemp(path.join(tmpdir(), 'edf2csv-sidecar-'));
    temporaries.push(dir);
    const { writeEdf } = await import('./fixtures/edf-writer.mjs');
    const undated = path.join(dir, 'no-start-instant.edf');
    writeEdf({
      path: undated, startDate: 'XX.XX.XX', startTime: 'YY.YY.YY', numRecords: 2,
      recordDuration: 1,
      signals: [{ label: 'ch1', dimension: 'uV', physMin: -100, physMax: 100, digMin: -1000,
        digMax: 1000, samplesPerRecord: 4, gen: (r, s) => r * 4 + s }],
    });

    const cases = [
      [undated, [], /--stdout writes no metadata\.json/u, /metadata\.json records start_datetime_local as null/u],
      // And the header's own, whose reassurance is empty when no channels.csv is written.
      [fixture('single-rate-empty-channel.edf'), [],
        /--stdout writes no channels\.csv to describe it in/u,
        /It is described in channels\.csv but left out/u],
      // Both halves reworded at 0.9.52, which corrected the advice: the onsets that recover
      // the clock belong to the events, and this recording carries none.
      [fixture('far-origin-collapsed.edf'), ['--channels', '#0'],
        /--stdout writes no annotations\.csv to read them from/u,
        /the onsets in annotations\.csv recover it for a recording that carries events/u],
      /*
        And the collision hint, whose whole advice is a file to look the channel up in. A
        renamed column is the only name the table carries, so the sentence sends the reader to
        channels.csv for the `signal_index` behind it — and a `--stdout` run leaves that
        renamed column sitting in the header row on the stream with nothing to map it back.
        Both layouts, because this hint has a sentence for each.
      */
      [fixture('label-suffix-collision.edf'), [],
        /--stdout writes no channels\.csv to look this channel up in by its signal_index/u,
        /Column names are unique; look this channel up in channels\.csv by its signal_index/u],
      [fixture('label-suffix-collision.edf'), ['--layout', 'long'],
        /Channel names are unique, and --stdout writes no channels\.csv/u,
        /Channel names are unique; look this channel up in channels\.csv by its signal_index/u],
      /*
        And the sentence saying where a control byte lands, whose `channels.csv` half has been
        hedged since 0.8.52 — "in the channels.csv of any conversion that writes one" — while
        the half naming signals.csv was not. `--stdout` is the mode this warning matters most
        in: it is the one that really does print the CSV to a terminal, which is what the hint
        under it warns about, and the byte is in the header row going past on the stream.
      */
      [fixture('control-labels.edf'), [],
        /as the channel's name in the CSV on stdout/u,
        /as the channel's name in signals\.csv/u],
      /*
        And the sentences the `--channels` rewrite writes, which did not exist until that pass
        ran and so were never shown to this one. Every one of them takes a cell away and
        offers channels.csv in its place — "channels.csv still records the digital range the
        header gives", "it is named `signal_1` in channels.csv's column cell" — and `--stdout`
        takes `--channels`, writes one CSV to the stream, and writes no channels.csv at all.
      */
      [fixture('degenerate-range.edf'), ['--channels', '#2'],
        /--stdout writes no channels\.csv; a conversion to a directory records the digital range/u,
        /channels\.csv still records the digital range the header gives/u],
      [fixture('quirky-labels.edf'), ['--channels', '#0'],
        /--stdout writes no channels\.csv; a conversion to a directory records the physical minimum/u,
        /channels\.csv still records the physical minimum and maximum/u],
      [fixture('control-labels.edf'), ['--channels', '#0'],
        // `.gz` under the compressed run, where a conversion really does write that name.
        /name in channels\.csv(\.gz)?'s column cell in any conversion that writes one/u,
        /name in channels\.csv's column cell, exactly as the header has it/u],
    ];
    for (const [recording, extra, streamed, written] of cases) {
      // Both modes that stream: the conversion, and the --info that describes it.
      for (const mode of [['--stdout'], ['--info', '--stdout']]) {
        const { code, stderr } = await cli([recording, ...mode, ...extra]);
        assert.equal(code, 0, `${mode.join(' ')}: ${stderr}`);
        const flat = stderr.replace(/\s+/gu, ' ');
        assert.match(flat, streamed, flat);
        assert.doesNotMatch(flat, written, flat);
      }
      // And under --gzip, where the sentence names a compressed file no --stdout run writes
      // either: the amendment is about the file not existing, not about its name.
      const compressed = await cli([recording, '--stdout', '--gzip', ...extra]);
      assert.match(compressed.stderr.replace(/\s+/gu, ' '), streamed, compressed.stderr);

      // And a conversion that does write them keeps every word.
      const out = path.join(dir, `out-${path.basename(recording)}-${extra.length}`);
      const { stderr } = await cli([recording, '--out', out, ...extra]);
      assert.match(stderr.replace(/\s+/gu, ' '), written, stderr);
    }

    /*
      And the hint whose whole content is the two files written instead of a signal one. A
      recording holding nothing but EDF+ annotations raises it, `--stdout` writes neither of
      the files it names, and the warning printed directly under it says the run would be
      refused and to convert to a directory for the annotations.csv the line above had just
      offered.
    */
    for (const compressed of [[], ['--gzip']]) {
      const only = await cli([
        fixture('annotations-only.edf'), '--info', '--stdout', ...compressed,
      ]);
      assert.equal(only.code, 0, only.stderr);
      const flat = only.stderr.replace(/\s+/gu, ' ');
      assert.match(flat, /--stdout writes neither: a conversion to a directory gets/u, flat);
      assert.doesNotMatch(flat, /holds whatever events it carries/u, flat);
    }
    // And into a directory, where both are written, the reassurance is the plain one.
    const listed = await cli([fixture('annotations-only.edf'), '--info']);
    assert.match(
      listed.stderr.replace(/\s+/gu, ' '),
      /annotations\.csv holds whatever events it carries/u,
      listed.stderr,
    );

    /*
      And the event list itself, which the four timing rewrites and the empty-list warning
      both send the reader to. 0.9.29 taught `channelsFile` that `--stdout` writes no sidecar;
      the file those five sentences offer was left naming itself, and under `--gzip` naming
      `annotations.csv.gz` — a name no run of this tool writes to a stream. Read through
      `--info`, since `--stdout --annotations-only` is refused outright.
    */
    for (const compressed of [[], ['--gzip']]) {
      const events = await cli([
        fixture('discontinuous.edf'), '--info', '--stdout', '--annotations-only', ...compressed,
      ]);
      assert.equal(events.code, 0, events.stderr);
      const flat = events.stderr.replace(/\s+/gu, ' ');
      assert.match(flat, /--stdout writes no annotations\.csv either, so nothing is written at all/u, flat);
      assert.match(flat, /carries no events, and --stdout writes no annotations\.csv;/u, flat);
      assert.doesNotMatch(flat, /annotations\.csv\.gz/u, flat);
      assert.doesNotMatch(flat, /annotations\.csv carries each event's own onset/u, flat);
    }
    // And into a directory, where it is written, both sentences name it as written.
    const intoDir2 = await cli([
      fixture('discontinuous.edf'), '--info', '--annotations-only', '--gzip',
    ]);
    const dirFlat = intoDir2.stderr.replace(/\s+/gu, ' ');
    assert.match(dirFlat, /annotations\.csv\.gz carries each event's own onset/u, intoDir2.stderr);
    assert.match(dirFlat, /so annotations\.csv\.gz holds its header and no rows/u, intoDir2.stderr);

    /*
      And the third way to arrive with no signal table, which only `--info` can describe:
      `--stdout --annotations-only` is refused, so `--info --stdout --annotations-only` is the
      run that prints the sentence. The `--channels` half of this rewrite was hedged at 0.9.29
      and the `--annotations-only` half was not, so one report carried both halves of the
      contradiction — "the suffixed names appear only in channels.csv's column cells", two
      warnings above "--stdout writes no channels.csv to look this channel up in".
    */
    const previewed = await cli([
      fixture('label-suffix-collision.edf'), '--info', '--stdout', '--annotations-only',
    ]);
    assert.equal(previewed.code, 0, previewed.stderr);
    const suffixed = previewed.stderr.replace(/\s+/gu, ' ');
    assert.match(
      suffixed,
      /--annotations-only writes no signal table, and --stdout writes no channels\.csv/u,
      suffixed,
    );
    assert.doesNotMatch(suffixed, /suffixed names appear only in/u, suffixed);
    /*
      And the message of the warning below it, which plan.ts writes in the cell form directly
      when no signal table is written — so the rewrite matching the wide-layout form never
      saw it, and it carried neither the hedge nor the name `--stdout` gives that file. Under
      --gzip one warning then named channels.csv.gz and channels.csv in consecutive lines.
    */
    for (const compressed of [[], ['--gzip']]) {
      const both = await cli([
        fixture('label-suffix-collision.edf'), '--info', '--stdout', '--annotations-only',
        ...compressed,
      ]);
      const flat = both.stderr.replace(/\s+/gu, ' ');
      assert.match(
        flat,
        /named "T8_ch0_ch2" in channels\.csv's column cell in any conversion that writes one/u,
        flat,
      );
      assert.doesNotMatch(flat, /channels\.csv\.gz/u, flat);
    }
    // And into a directory, where that file is written, both sentences are unchanged.
    const kept = await cli([
      fixture('label-suffix-collision.edf'), '--info', '--annotations-only', '--gzip',
    ]);
    const keptFlat = kept.stderr.replace(/\s+/gu, ' ');
    assert.match(keptFlat, /suffixed names appear only in/u, kept.stderr);
    assert.match(keptFlat, /named "T8_ch0_ch2" in channels\.csv\.gz's column cell\./u, kept.stderr);

    /*
      And the two raised by the plan rather than by the parser, which name a file the same way.
      `destination` three functions above them has said `the CSV on stdout` since the rate
      warnings were taught the difference; these two had "the signal file" and "at least one
      output file" either way — over a run whose own summary line reads "Wrote 0 rows to
      stdout" and whose --info OUTPUT column reads `(stdout)`.
    */
    const emptyWindow = ['--start', '4s', '--end', '4.2s'];
    for (const mode of [['--stdout'], ['--info', '--stdout']]) {
      const { stderr } = await cli([fixture('discontinuous.edf'), ...mode, ...emptyWindow]);
      const flat = stderr.replace(/\s+/gu, ' ');
      assert.match(flat, /so the CSV on stdout carries its header and no data/u, flat);
      assert.doesNotMatch(flat, /the signal files? holds? /u, flat);
    }
    const intoDir = await cli([
      fixture('discontinuous.edf'), '--out', path.join(dir, 'empty-window'), ...emptyWindow,
    ]);
    assert.match(intoDir.stderr.replace(/\s+/gu, ' '),
      /so the signal file holds its header and no data/u, intoDir.stderr);

    /*
      And the row-count warning, whose whole subject is what a spreadsheet can open. "At least
      one output file will have more than 1,048,576 rows" was said to a run that writes none,
      advising the reader to "read the file with pandas or R".
    */
    const wide = path.join(dir, 'over-the-limit.edf');
    writeEdf({
      path: wide, numRecords: 2048, recordDuration: 1,
      signals: [0, 1].map((n) => ({
        label: `ch${n}`, dimension: 'uV', physMin: -100, physMax: 100, digMin: -2048,
        digMax: 2047, samplesPerRecord: 256, gen: (r, i) => ((r * 256 + i) % 4096) - 2048,
      })),
    });
    const streamed = await cli([wide, '--info', '--stdout', '--layout', 'long']);
    const flatWide = streamed.stderr.replace(/\s+/gu, ' ');
    assert.match(flatWide, /The CSV on stdout will have more than 1,048,576 rows/u, flatWide);
    assert.match(flatWide, /read the stream with pandas or R rather than redirecting it/u, flatWide);
    assert.doesNotMatch(flatWide, /output file|read the file/u, flatWide);
    // And the same recording into a directory keeps the sentence, which is true of it.
    const toDir = await cli([wide, '--info', '--layout', 'long']);
    assert.match(toDir.stderr.replace(/\s+/gu, ' '),
      /At least one output file will have more than 1,048,576 rows/u, toDir.stderr);
  });

  it('names the compressed file --gzip actually writes, in the warnings about it', async () => {
    /*
      The plan records `gzip` rather than inferring it from the group file names, because
      "`--info` named `annotations.csv` for a run that wrote `annotations.csv.gz`". The
      warnings *about* those files went on doing it after the file list stopped:

          warning: This recording's annotation channel carries no events, so annotations.csv
                   holds its header and no rows.

          Wrote out
            annotations.csv.gz  0  rows
            channels.csv.gz     1  row

      Two names for one file, four lines apart, in the same run.
    */
    const dir = await mkdtemp(path.join(tmpdir(), 'edf2csv-gzname-'));
    temporaries.push(dir);
    // A warning block is its first line plus the indented advice under it.
    const blocks = (stderr) =>
      stderr.split(/\n(?=warning: )/u).filter((block) => block.startsWith('warning: '));

    const cases = [
      ['contiguous-fractional.edf', ['--annotations-only'], /holds its header and no rows/u],
      ['annotations-only.edf', [], /holds whatever events it carries/u],
      ['single-rate-empty-channel.edf', ['--channels', 'unused'], /samples per record is in the channel/u],
      /*
        And the two hints whose whole advice is a file name — the plan raises them, and the
        plan has carried `gzip` since it was recorded rather than inferred. Both layouts,
        because `DUPLICATE_LABEL` has a sentence for each.
      */
      ['label-suffix-collision.edf', [], /Column names are unique; look this channel up in/u],
      ['label-suffix-collision.edf', ['--layout', 'long'],
        /Channel names are unique; look this channel up in/u],
      /*
        And the last two, which the header and the timing derivation raise before any
        destination exists. They are amended where the answer is, the way 0.8.51 amended the
        pair that `--stdout` made false.
      */
      ['single-rate-empty-channel.edf', [], /carries no samples at all/u],
      ['far-origin-collapsed.edf', ['--channels', '#0'], /written from zero instead/u],
      /*
        And the last of them: the one that names its files in the middle of a sentence
        assembled from which of the four header fields carry bytes. 0.8.48 and 0.8.54 both
        left it for that reason; it only ever needed renaming, once the sentence is settled.
      */
      ['control-labels.edf', [], /which will appear as the channel's name/u],
      ['control-labels.edf', ['--annotations-only'], /channels\.csv\.gz's column cell/u],
      /*
        And the six `--annotations-only` sentences, which send the reader to the one file that
        mode does write and named it uncompressed. `withSignalTableUnwritten` builds them after
        the header and the plan have had their say, so it is the pass that knows which file the
        sentence ended up naming — and it was the one pass with no way to know what that file is
        called. The run above this one printed both spellings four lines apart: the `_ch`
        collision hint said `channels.csv.gz` and the duplicate-label hint above it said
        `channels.csv`, of the same file, in the same warning list.
      */
      ['label-suffix-collision.edf', ['--annotations-only'], /suffixed names appear only in/u],
      ['degenerate-range.edf', ['--annotations-only'], /still records the digital range/u],
      ['degenerate-range.edf', ['--annotations-only'], /still records the calibration/u],
      ['quirky-labels.edf', ['--annotations-only'], /records the physical minimum and maximum/u],
      ['discontinuous.edf', ['--annotations-only'], /carries each event's own onset/u],
      ['records-backwards.edf', ['--annotations-only'], /record_index still names the record/u],
    ];
    // Keyed by position as well as name: two of these ask the same command for a different
    // sentence, and sharing one output directory made the second refuse as an overwrite.
    for (const [index, [name, extra, marker]] of cases.entries()) {
      const out = path.join(dir, `${index}-${name}${extra.join('')}`);
      const { code, stderr } = await cli([fixture(name), '--out', out, '--gzip', ...extra]);
      assert.equal(code, 0, `${name}: ${stderr}`);
      const block = blocks(stderr).find((b) => marker.test(b.replace(/\s+/gu, ' ')));
      assert.ok(block, `${name}: ${stderr}`);
      const flat = block.replace(/\s+/gu, ' ');
      assert.doesNotMatch(flat, /\b(signals|channels|annotations)\.csv(?!\.gz)/u, flat);
      // Every file it does name is one this run wrote.
      const written = new Set(await readdir(out));
      for (const named of flat.match(/\b[\w.]+\.csv\.gz\b/gu) ?? []) {
        assert.ok(written.has(named), `${name}: named ${named}, wrote ${[...written].join(', ')}`);
      }
    }

    /*
      And the four about the events themselves, which no committed fixture carries: a duration
      below zero, a duration that is not a number, a description a spreadsheet runs, and one a
      terminal acts on. All four send the reader to the event list to look at the rows they are
      about, and all four named it `annotations.csv`.
    */
    const { writeEdf } = await import('./fixtures/edf-writer.mjs');
    const T = String.fromCharCode(0x14);
    const D = String.fromCharCode(0x15);
    const Z = String.fromCharCode(0x00);
    const events = path.join(dir, 'odd-events.edf');
    writeEdf({
      path: events, reserved: 'EDF+C', numRecords: 1, recordDuration: 1,
      talsForRecord: () =>
        `+0${T}${T}${Z}` +
        `+0.1${D}-5${T}negative${T}${Z}` +
        `+0.2${D}abc${T}unreadable${T}${Z}` +
        `+0.3${T}=HYPERLINK("x")${T}${Z}` +
        `+0.4${T}red${String.fromCharCode(0x1b)}[31m${T}${Z}`,
      signals: [
        { label: 'ch', dimension: 'uV', physMin: -100, physMax: 100, digMin: -2048, digMax: 2047,
          samplesPerRecord: 2, gen: () => 0 },
        { label: 'EDF Annotations', dimension: '', physMin: -1, physMax: 1, digMin: -32768,
          digMax: 32767, samplesPerRecord: 120, annotations: true },
      ],
    });
    const eventsOut = path.join(dir, 'odd-events-out');
    const odd = await cli([events, '--out', eventsOut, '--gzip']);
    assert.equal(odd.code, 0, odd.stderr);
    for (const marker of [
      /duration below zero/u,
      /duration that is not a number/u,
      /read as the start of a formula/u,
      /a terminal does not print as itself/u,
    ]) {
      const block = blocks(odd.stderr).find((b) => marker.test(b.replace(/\s+/gu, ' ')));
      assert.ok(block, `${marker}: ${odd.stderr}`);
      const flat = block.replace(/\s+/gu, ' ');
      assert.doesNotMatch(flat, /\b(signals|channels|annotations)\.csv(?!\.gz)/u, flat);
    }
    // And a plain conversion of the same recording names the plain file.
    const uncompressed = await cli([events, '--out', path.join(dir, 'odd-events-plain')]);
    assert.match(uncompressed.stderr.replace(/\s+/gu, ' '),
      /The value is written to annotations\.csv as the file gave it/u, uncompressed.stderr);

    /*
      And the one refusal that names a file, which is nothing but a command to run: the
      command it named writes `annotations.csv.gz` when `--gzip` is on, and it said
      `annotations.csv` whatever else was on the line.
    */
    const refused = await cli([fixture('annotations-only.edf'), '--stdout', '--gzip']);
    assert.equal(refused.code, 2, refused.stderr);
    assert.match(
      refused.stderr.replace(/\s+/gu, ' '),
      /Convert to a directory to get its annotations\.csv\.gz, or drop --stdout\./u,
      refused.stderr,
    );
    // The file that command really writes.
    const asDirectory = path.join(dir, 'as-directory');
    const ran = await cli([fixture('annotations-only.edf'), '--out', asDirectory, '--gzip']);
    assert.equal(ran.code, 0, ran.stderr);
    assert.ok((await readdir(asDirectory)).includes('annotations.csv.gz'));
    // Without it, the plain name, which is the one the page prints.
    const plainRefusal = await cli([fixture('annotations-only.edf'), '--stdout']);
    assert.match(plainRefusal.stderr, /get its annotations\.csv, or drop --stdout/u, plainRefusal.stderr);

    // And without --gzip the same warnings name the plain files, which are the ones there.
    const plain = path.join(dir, 'plain');
    const { stderr } = await cli([fixture('contiguous-fractional.edf'), '--out', plain, '--annotations-only']);
    assert.match(stderr, /annotations\.csv holds its header and no rows/u, stderr);
    assert.ok((await readdir(plain)).includes('annotations.csv'));
  });

  it('does not describe files for a --stdout run that will be refused', async () => {
    /*
      `--stdout` writes one table and a mixed-rate recording makes several, so such a run is
      refused. `--info --stdout` described it anyway, three lines under a column saying
      `(stdout)` and six above the warning that it would be refused:

          0  EEG Fpz-Cz  ...  256 Hz  -250 to 250  (stdout)
          Sampling rates differ, so channels are written to 3 files, one per rate.
          warning: --stdout would refuse this run: needs exactly one table, but this
                   recording produces 3 ...

      Three statements about one run; the middle one names an outcome neither of the others
      allows.
    */
    const streamed = await cli([fixture('mixed-rates.edf'), '--info', '--stdout']);
    assert.equal(streamed.code, 0, streamed.stderr);
    const body = streamed.stdout.replace(/\s+/gu, ' ');
    assert.doesNotMatch(body, /channels are written to/u, body);
    assert.match(body, /makes 3 tables, one per rate — more than --stdout can write/u, body);
    // And the refusal it points at is real, on the same file.
    const refused = await cli([fixture('mixed-rates.edf'), '--stdout']);
    assert.equal(refused.code, 2, refused.stderr);

    // The two modes that do write something still say what they write.
    const directory = await cli([fixture('mixed-rates.edf'), '--info']);
    assert.match(
      directory.stdout.replace(/\s+/gu, ' '),
      /channels are written to 3 files, one per rate/u,
      directory.stdout,
    );
    const long = await cli([fixture('mixed-rates.edf'), '--info', '--layout', 'long', '--stdout']);
    assert.match(
      long.stdout.replace(/\s+/gu, ' '),
      /the long layout puts them in one table anyway/u,
      long.stdout,
    );
  });

  it('names stdout in the warnings about the rows it put there', async () => {
    /*
      Three of the plan's warnings name `signals.csv`, the file the wide layout writes — and a
      `--stdout` run writes no file at all. `--info --stdout` printed both halves two lines
      apart, having named the destination correctly in its own table since 0.8.31:

          0  ch1  ch1  uV  3000000000000000 Hz  -100 to 100  (stdout)
          warning: ... so consecutive rows in signals.csv carry the same time_s value.

      A reader is told the rows go to the terminal, then sent to look in a file for them.
    */
    const raised = [
      ['repeating-fast.edf', /consecutive rows in the CSV on stdout carry the same time_s/u],
      ['unprintable-step.bdf', /round to the same value in the CSV on stdout\./u],
    ];
    for (const [name, expected] of raised) {
      for (const mode of [['--stdout'], ['--info', '--stdout']]) {
        const { code, stderr } = await cli([fixture(name), ...mode]);
        assert.equal(code, 0, `${name} ${mode.join(' ')}: ${stderr}`);
        assert.match(stderr, expected, `${name} ${mode.join(' ')}: ${stderr}`);
        assert.doesNotMatch(stderr, /signals\S*\.csv/u, `${name} ${mode.join(' ')}: ${stderr}`);
      }
      // And a run that really does write one still names it, which is the whole value of
      // the sentence when there is a file to open.
      const dir = await mkdtemp(path.join(tmpdir(), 'edf2csv-dest-'));
      temporaries.push(dir);
      const { stderr } = await cli([fixture(name), '--out', path.join(dir, 'out')]);
      assert.match(stderr, /signals\S*\.csv/u, stderr);
    }
  });

  it('shapes every refusal like the others, so a log can be grepped for one', async () => {
    /*
      Every usage error in this tool prints "error: <what>" with its advice indented seven
      spaces under it, and the documentation shows them that way — except the two --stdout
      refusals written before the prefix was, which printed flush left with no prefix at all.
      They are the pair a script is most likely to hit, since both flags are things a script
      passes rather than a person, and a refusal that does not match `^error:` is invisible to
      the grep that finds every other one.

      Checked as a shape over all of them rather than as two more string assertions.
    */
    const dir = await mkdtemp(path.join(tmpdir(), 'edf2csv-shape-'));
    temporaries.push(dir);
    await writeFile(path.join(dir, 'only.edf'), await readFile(fixture('tiny.edf')));

    /*
      Every `--stdout` refusal, not the ones that came to mind. This test was written in
      0.5.79 and did not enumerate `--stdout --out` or `--stdout --checksum`, which were
      still printing flush left with no prefix — the very shape it exists to hold.

      Nor the empty folder, which is not a `--stdout` refusal at all and printed flush left
      until 0.8.1 for exactly that reason: the list is of the flags this test was about, and
      a usage error that arrives without a flag was never on it. It is also the one a batch
      script meets first, since a glob that expands to nothing is handed over by the shell.
    */
    const empty = await mkdtemp(path.join(tmpdir(), 'edf2csv-none-'));
    temporaries.push(empty);
    const refusals = [
      [fixture('tiny.edf'), '--stdout', '--json'],
      [fixture('tiny.edf'), fixture('annotations.edf'), '--stdout'],
      [dir, '--stdout'],
      [fixture('tiny.edf'), '--stdout', '--annotations-only'],
      [fixture('tiny.edf'), '--stdout', '--out', path.join(dir, 'x')],
      [fixture('tiny.edf'), '--stdout', '--checksum'],
      [fixture('tiny.edf'), '--stdout', '--force'],
      [fixture('mixed-rates.edf'), '--stdout'],
      [fixture('tiny.edf'), '--duration', '1', '--end', '2'],
      [fixture('tiny.edf'), '--layout', 'sideways'],
      [empty],
      // And the empty command line, which is the same kind of refusal one variable earlier:
      // `edf2csv $FILE` with `FILE` unset arrives with no positionals at all. It printed its
      // sentence flush left and then all 68 lines of `--help` onto stderr.
      [],
      // The short-option `=` form, refused before parseArgs sees it — so it is the one
      // refusal in this list that never passes through `usageMessage`'s shaping.
      [fixture('tiny.edf'), '-q=1'],
      [fixture('tiny.edf'), '-o=x'],
    ];
    for (const args of refusals) {
      const { code, stdout, stderr } = await cli(args);
      assert.equal(code, 2, `${args.join(' ')} did not exit 2:\n${stderr}`);
      assert.equal(stdout, '', `${args.join(' ')} wrote to stdout`);
      // Refusals raised before there is a file to act on close with a flush-left pointer to
      // `--help`, a blank line below the advice. That pointer is not part of the advice
      // block, so it comes off before the block's shape is checked.
      const body = stderr.trimEnd().replace(/\n\nRun edf2csv --help to see the options\.$/u, '');
      const lines = body.split('\n');
      assert.match(lines[0], /^error: /u, `${args.join(' ')} first line: ${lines[0]}`);
      for (const line of lines.slice(1)) {
        assert.match(line, /^ {7}\S/u, `${args.join(' ')} continuation: ${JSON.stringify(line)}`);
      }
    }

    // And the count in the one that has one agrees with itself.
    const two = await cli([fixture('tiny.edf'), fixture('annotations.edf'), '--stdout']);
    assert.match(two.stderr, /cannot take 2 recordings/u, two.stderr);

    /*
      `--force` was accepted and dropped in silence until 0.5.100 — the thing 0.5.5 refused
      `--out` and `--checksum` for. `--jobs` stays accepted on purpose: a job count is a
      property of the run rather than a request about this file's output, and a wrapper that
      passes `--jobs 4` to everything is not asking for something `--stdout` cannot do.
    */
    const withJobs = await cli([fixture('tiny.edf'), '--stdout', '--jobs', '4']);
    assert.equal(withJobs.code, 0, withJobs.stderr);
    assert.match(withJobs.stdout, /^time_s,/u, 'the CSV still goes to stdout');
  });

  it('refuses --annotations-only, which has no signal data to stream', async () => {
    const { code, stderr } = await cli([fixture('annotations.edf'), '--stdout', '--annotations-only']);
    assert.equal(code, 2, stderr);
    assert.match(stderr, /no signal data/);

    // The distinction the two codes draw: a destination that genuinely cannot be written is
    // still the destination's problem, and stays exit 1.
    const parent = await outDir();
    await mkdir(parent, { recursive: true });
    const blocked = path.join(parent, 'file');
    await writeFile(blocked, 'not a directory');
    const unwritable = await cli([fixture('tiny.edf'), '--out', path.join(blocked, 'out')]);
    assert.equal(unwritable.code, 1, unwritable.stderr);
  });
});

describe('--strict', () => {
  it('leaves a clean recording alone and fails one that warned', async () => {
    const clean = await cli([fixture('tiny.edf'), '--out', await outDir(), '--quiet', '--strict']);
    assert.equal(clean.code, 0, 'nothing to warn about, so nothing to fail');

    const dir = await outDir();
    const warned = await cli([fixture('mixed-rates.edf'), '--out', dir, '--quiet', '--strict']);
    assert.equal(warned.code, 1);
    assert.match(warned.stderr, /--strict/);

    // The conversion is still complete; the exit code is the signal, not a rollback.
    const rows = (await readFile(path.join(dir, 'signals_1hz.csv'), 'utf8')).trimEnd().split('\n');
    assert.equal(rows.length, 4, 'header plus the three real samples');
  });

  it('screens a file with --info without converting it', async () => {
    assert.equal((await cli([fixture('tiny.edf'), '--info', '--strict'])).code, 0);
    assert.equal((await cli([fixture('mixed-rates.edf'), '--info', '--strict'])).code, 1);
  });

  it('counts annotation durations over the rows a conversion would write', async () => {
    /*
      An annotation onset is not obliged to fall inside the recorded span — a marker for the
      end of a recording sits at exactly its length — and with no time option given a
      conversion writes every event it finds. `--info` counted the duration warnings over the
      resolved range instead, which is clamped to the recording, so the two described the same
      file differently:

          --info      1 annotation states a duration that is not a number, so its ...
          conversion  2 annotations state a duration that is not a number, so their ...

      over an annotations.csv holding both rows.
    */
    const scratch = await mkdtemp(path.join(tmpdir(), 'edf2csv-edgedur-'));
    temporaries.push(scratch);
    const { writeEdf } = await import('./fixtures/edf-writer.mjs');
    const T = String.fromCharCode(0x14);
    const D = String.fromCharCode(0x15);
    const Z = String.fromCharCode(0x00);
    const recording = path.join(scratch, 'edge-durations.edf');
    writeEdf({
      path: recording, reserved: 'EDF+D', numRecords: 2, recordDuration: 1,
      // One unreadable duration inside the two-second span, one a long way past its end.
      talsForRecord: (r) =>
        r === 0
          ? `+0${T}${T}${Z}+0.5${D}abc${T}inside${T}${Z}`
          : `+1${T}${T}${Z}+100${D}abc${T}past the end${T}${Z}`,
      signals: [
        { label: 'ch', dimension: 'uV', physMin: -100, physMax: 100, digMin: -2048, digMax: 2047,
          samplesPerRecord: 2, gen: () => 0 },
        { label: 'EDF Annotations', dimension: '', physMin: -1, physMax: 1, digMin: -32768,
          digMax: 32767, samplesPerRecord: 60, annotations: true },
      ],
    });

    const dir = await outDir();
    const described = JSON.parse((await cli([recording, '--info', '--json'])).stdout);
    const converted = JSON.parse((await cli([recording, '--out', dir, '--json'])).stdout);
    const durations = (doc) => doc.warnings.filter((w) => /duration/u.test(w.message)).map((w) => w.message);
    assert.deepEqual(durations(described), durations(converted), '--info predicts the conversion');

    // And the count is the one annotations.csv actually holds.
    const rows = (await readFile(path.join(dir, 'annotations.csv'), 'utf8')).trimEnd().split('\n');
    assert.equal(rows.length - 1, 2, rows.join(' | '));
    assert.match(durations(converted)[0], /^2 annotations state a duration that is not a number/u);
  });
});

describe('--info --json', () => {
  it('describes the recording as JSON with warnings inside and stderr empty', async () => {
    const { code, stdout, stderr } = await cli([fixture('mixed-rates.edf'), '--info', '--json']);
    assert.equal(code, 0);
    assert.equal(stderr, '', 'warnings belong in the document, not beside it');

    const info = JSON.parse(stdout);
    assert.equal(info.channels.length, 3);
    assert.deepEqual(info.channels.map((c) => c.sampling_rate_hz), [256, 128, 1]);
    assert.ok(info.estimate.rows > 0);
    assert.ok(info.warnings.some((w) => w.code === 'MIXED_SAMPLING_RATES'));
    assert.equal(info.data_records, 3);
  });
});

describe('conversion', () => {
  it('keeps the human summary off stdout', async () => {
    const dir = await outDir();
    const { code, stdout, stderr } = await cli([fixture('tiny.edf'), '--out', dir]);
    assert.equal(code, 0);
    assert.equal(stdout, '', 'nothing but requested data belongs on stdout');
    assert.match(stderr, /Wrote/);
  });

  it('prints a machine-readable summary with --json', async () => {
    const dir = await outDir();
    const { code, stdout } = await cli([fixture('mixed-rates.edf'), '--out', dir, '--json']);
    assert.equal(code, 0);

    const summary = JSON.parse(stdout);
    assert.equal(summary.output_dir, dir);
    assert.equal(summary.records, 3);
    assert.ok(summary.files.some((f) => f.name === 'signals_1hz.csv' && f.rows === 3));
    assert.ok(summary.warnings.some((w) => w.code === 'MIXED_SAMPLING_RATES'));
  });

  it('stays silent apart from warnings with --quiet', async () => {
    const dir = await outDir();
    const { code, stdout, stderr } = await cli([fixture('tiny.edf'), '--out', dir, '--quiet']);
    assert.equal(code, 0);
    assert.equal(stdout, '');
    assert.equal(stderr, '');
  });

  it('leaves no blank line behind the summary --quiet removed', async () => {
    /*
      The blank line under a block of warnings separates them from the summary below, so it
      belongs to the summary. `--quiet` dropped the summary and printed the separator
      anyway — a stray blank line per recording, in the mode that exists to print less, and
      five hundred of them in a batch of five hundred.

      The recording above raises nothing, so the case never showed there. This one raises
      the mixed-rate warning.
    */
    const quiet = await cli([fixture('mixed-rates.edf'), '--out', await outDir(), '--quiet']);
    assert.equal(quiet.code, 0, quiet.stderr);
    assert.match(quiet.stderr, /^warning: /u, quiet.stderr);
    assert.doesNotMatch(quiet.stderr, /\n\n$/u, `trailing blank line: ${JSON.stringify(quiet.stderr)}`);

    /*
      And the shape it distorted: --strict prints its verdict after a blank line, so under
      --quiet there were two of them where an ordinary run shows one.
    */
    const strict = await cli([
      fixture('mixed-rates.edf'), '--out', await outDir(), '--quiet', '--strict',
    ]);
    assert.equal(strict.code, 1, strict.stderr);
    assert.doesNotMatch(strict.stderr, /\n\n\n/u, JSON.stringify(strict.stderr));

    const loud = await cli([fixture('mixed-rates.edf'), '--out', await outDir(), '--strict']);
    // Blank lines immediately above the "--strict:" verdict, in each mode.
    const blanksBefore = (text) => {
      const lines = text.split('\n');
      let at = lines.findIndex((line) => line.startsWith('--strict:'));
      let blanks = 0;
      while (at > 0 && lines[at - 1] === '') {
        blanks++;
        at--;
      }
      return blanks;
    };
    assert.equal(
      blanksBefore(strict.stderr),
      blanksBefore(loud.stderr),
      `--quiet must not change how the --strict line is spaced:\n${JSON.stringify(strict.stderr)}\n${JSON.stringify(loud.stderr)}`,
    );
  });

  it('accepts a time window in human units', async () => {
    /*
      This asserted the exit code and nothing else. A build that ignored `--start` and
      `--duration` outright converts the whole recording and exits 0, and so did one that read
      `500ms` as five hundred seconds — the flags this test is named for could have meant
      anything, or nothing, and it would still have gone green.

      What a unit is worth is checked instead: `0.5s` and `500ms` have to select exactly the
      rows `0.5` and `0.5` select, byte for byte, and `500ms` has to differ from `500`, which is
      the whole of what "ms" means. The recording is 2 seconds at 250 Hz in 0.1 s records, so
      half a second is 125 rows and the boundary lands inside a record rather than on one.
    */
    const recording = fixture('fractional-recdur.edf');
    const convert = async (start, duration) => {
      const dir = await outDir();
      const result = await cli([recording, '--out', dir, '--start', start, '--duration', duration,
        '--quiet']);
      assert.equal(result.code, 0, `--start ${start} --duration ${duration}: ${result.stderr}`);
      return (await readFile(path.join(dir, 'signals.csv'), 'utf8')).trimEnd().split('\n');
    };

    const spelled = await convert('0.5s', '500ms');
    const plain = await convert('0.5', '0.5');
    assert.deepEqual(spelled, plain, 'the units name the same window as the bare seconds do');

    // Not vacuous: it is a window, and it is the right one.
    assert.equal(spelled.length - 1, 125, spelled.slice(0, 3).join(' | '));
    assert.equal(spelled[1], '0.500,12.500');
    assert.equal(spelled[spelled.length - 1], '0.996,24.900');

    // And a unit that is ignored is a unit that means nothing: 500 seconds is the rest of the
    // recording, which is a different answer to the same digits.
    const seconds = await convert('0.5s', '500');
    assert.notDeepEqual(seconds, spelled, '"500ms" and "500" cannot name the same length');
    assert.equal(seconds.length - 1, 375, 'a duration past the end takes what is there');

    // The clock and the compound forms reach the same arithmetic, on a longer recording.
    const clock = await cli([fixture('annotations.edf'), '--out', await outDir(), '--quiet',
      '--start', '00:00:01', '--duration', '1s']);
    assert.equal(clock.code, 0, clock.stderr);
    const compound = await cli([fixture('annotations.edf'), '--info', '--json',
      '--start', '0h0m1s', '--end', '2s']);
    assert.equal(compound.code, 0, compound.stderr);
    assert.equal(JSON.parse(compound.stdout).estimate.rows, 100);
  });
});
