/**
 * Runs rustfmt and Clippy over the Rust directories that are already clean, and
 * fails on any unformatted file or any warning found there.
 *
 * The same ratchet as check-lint-clean.mjs: a directory is cleaned once, listed
 * in scripts/rust-lint-clean-dirs.json, and from then on CI keeps it clean.
 *
 * Use this rather than `cargo fmt` and `cargo clippy --fix`, which follow
 * `mod` and `#[path]` into the plugin submodules. Here rustfmt takes one tracked
 * file at a time on stdin, and Clippy findings outside the listed directories
 * are ignored.
 *
 * Clippy lints the code the features select, so a crate the app builds with some
 * names them under "features" in the list, by crate directory.
 *
 * Usage:
 *   node scripts/check-rust-lint.mjs                  # check every listed directory
 *   node scripts/check-rust-lint.mjs <dir>…           # check specific directories
 *   node scripts/check-rust-lint.mjs --fix [<dir>…]   # format first, then check
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

const projectRoot = process.cwd();
const LIST_FILE = 'scripts/rust-lint-clean-dirs.json';
const onGitHub = Boolean(process.env.GITHUB_ACTIONS);

function fail(message) {
      console.error(`[rust-lint] ${message}`);
      process.exit(1);
}

function run(command, args, options = {}) {
      const result = spawnSync(command, args, {
            cwd: projectRoot,
            encoding: 'utf8',
            maxBuffer: 256 * 1024 * 1024,
            ...options,
      });
      if (result.error) fail(`Could not run ${command}: ${result.error.message}`);
      return result;
}

function readList() {
      const parsed = JSON.parse(fs.readFileSync(path.join(projectRoot, LIST_FILE), 'utf8'));
      if (!Array.isArray(parsed.directories)) fail(`${LIST_FILE} has no "directories" array.`);
      const features = parsed.features ?? {};
      for (const crate of Object.keys(features)) {
            if (!fs.existsSync(path.join(projectRoot, crate, 'Cargo.toml'))) {
                  fail(`${LIST_FILE} names features for ${crate}, which has no Cargo.toml. Follow the rename there.`);
            }
      }
      return { directories: parsed.directories, features };
}

/** The directory of the crate a path belongs to: the nearest one with a Cargo.toml. */
function crateOf(relativePath) {
      for (let dir = relativePath; dir !== '.'; dir = path.posix.dirname(dir)) {
            if (fs.existsSync(path.join(projectRoot, dir, 'Cargo.toml'))) return dir;
      }
      return null;
}

/**
 * Groups the tracked sources of the listed directories by crate. A directory
 * that is gone, belongs to no crate or holds no source fails here: silently
 * losing coverage is what this check exists to prevent.
 */
function coveredCrates(directories) {
      const crates = new Map();
      for (const entry of directories) {
            const directory = path.posix.normalize(entry).replace(/\/+$/, '');
            const absolute = path.join(projectRoot, directory);
            if (!fs.existsSync(absolute) || !fs.statSync(absolute).isDirectory()) {
                  fail(`${directory} is not a directory. If it was renamed, follow the rename in ${LIST_FILE}.`);
            }
            const crate = crateOf(directory);
            if (!crate) fail(`${directory} has no Cargo.toml at or above it.`);

            const listed = run('git', ['ls-files', '-z', '--', `${directory}/*.rs`]);
            const files = listed.stdout
                  .split('\0')
                  .filter((file) => file && crateOf(path.posix.dirname(file)) === crate);
            if (files.length === 0) fail(`${directory} holds no tracked Rust source.`);

            if (!crates.has(crate)) crates.set(crate, new Set());
            for (const file of files) crates.get(crate).add(file);
      }
      return crates;
}

function editionOf(crate) {
      const manifest = fs.readFileSync(path.join(projectRoot, crate, 'Cargo.toml'), 'utf8');
      return /^edition *= *"(\d+)"/m.exec(manifest)?.[1] ?? '2021';
}

/** Returns the number of files that are not formatted (after fixing, if asked to). */
function checkFormat(crate, files, fix) {
      const edition = editionOf(crate);
      let problems = 0;
      for (const file of files) {
            const source = fs.readFileSync(path.join(projectRoot, file), 'utf8');
            const result = run('rustfmt', ['--edition', edition, '--emit', 'stdout'], { input: source });
            if (result.status !== 0) {
                  process.stderr.write(result.stderr);
                  report(file, 1, 'rustfmt failed');
                  problems += 1;
            } else if (result.stdout !== source) {
                  if (fix) {
                        fs.writeFileSync(path.join(projectRoot, file), result.stdout);
                        console.log(`[rust-lint] formatted ${file}`);
                  } else {
                        report(file, 1, 'Not formatted. Run: npm run check:rust-lint:fix');
                        problems += 1;
                  }
            }
      }
      return problems;
}

function report(file, line, message) {
      if (onGitHub) console.log(`::error file=${file},line=${line}::${message.replaceAll('\n', ' ')}`);
      else console.error(`${file}:${line}: ${message}`);
}

/** Returns the number of Clippy and compiler warnings in the crate's covered files. */
function checkClippy(crate, files, features) {
      const manifest = path.join(projectRoot, crate, 'Cargo.toml');
      const selected = features.length > 0 ? ['--features', features.join(',')] : [];
      // Capping lints at "warn" keeps a deny-by-default lint in a file that is not
      // covered from failing the build; covered files are judged below.
      const result = run(
            'cargo',
            [
                  'clippy', '--locked', '--all-targets', '--message-format=json', '--manifest-path', manifest,
                  ...selected, '--', '--cap-lints=warn',
            ],
            { stdio: ['ignore', 'pipe', 'inherit'] },
      );
      const findings = new Map();
      const errors = [];
      for (const line of result.stdout.split('\n')) {
            if (!line.startsWith('{')) continue;
            const item = JSON.parse(line);
            if (item.reason !== 'compiler-message') continue;
            const { message } = item;
            if (message.level === 'error') errors.push(message.rendered);
            if (message.level !== 'warning' || path.resolve(item.manifest_path) !== manifest) continue;
            const span = message.spans.find((candidate) => candidate.is_primary);
            if (!span) continue;
            // Paths are relative to the crate, and `#[path]` ones climb out of it.
            const absolute = path.resolve(projectRoot, crate, span.file_name);
            const file = path.relative(projectRoot, absolute).split(path.sep).join('/');
            if (!files.has(file)) continue;
            // The same finding comes once per target that compiles the file.
            findings.set(`${file}:${span.line_start}:${span.column_start}:${message.message}`, {
                  file,
                  line: span.line_start,
                  message,
            });
      }
      if (result.status !== 0) {
            for (const rendered of errors) process.stderr.write(rendered);
            fail(`cargo clippy failed in ${crate}.`);
      }
      for (const { file, line, message } of findings.values()) {
            process.stderr.write(message.rendered);
            if (onGitHub) report(file, line, message.message);
      }
      return findings.size;
}

function main() {
      const args = process.argv.slice(2);
      const fix = args.includes('--fix');
      const unknown = args.find((arg) => arg.startsWith('-') && arg !== '--fix');
      if (unknown) fail(`Unknown option: ${unknown}`);
      const requested = args.filter((arg) => arg !== '--fix');
      const list = readList();
      const directories = requested.length > 0 ? requested : list.directories;
      if (directories.length === 0) {
            console.log('[rust-lint] No directories under lint control yet.');
            return;
      }

      const crates = coveredCrates(directories);
      let unformatted = 0;
      for (const [crate, files] of crates) unformatted += checkFormat(crate, files, fix);
      let warnings = 0;
      for (const [crate, files] of crates) warnings += checkClippy(crate, files, list.features[crate] ?? []);

      if (unformatted > 0 || warnings > 0) {
            console.error('');
            fail(
                  `${unformatted} unformatted file(s) and ${warnings} warning(s) in directories that are supposed to be clean.\n` +
                        `Fix them; removing the directory from ${LIST_FILE} is not the fix.`,
            );
      }
      console.log(`[rust-lint] OK: ${directories.length} directories clean (rustfmt and Clippy).`);
}

main();
