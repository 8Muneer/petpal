#!/usr/bin/env node
// Runs a command with a Java 21+ runtime, for the Firebase emulators (firebase-tools refuses older Java).
//
//   node scripts/with-java21.cjs firebase emulators:exec --project demo-petpal ... "node functions/test/x.mjs"
//
// Only the child process is affected: JAVA_HOME and PATH are set for it alone. Nothing on the machine changes.
// Search order (first runtime whose major version is >= 21 wins):
//   1. PETPAL_JAVA_HOME (explicit override)
//   2. the `java` already on PATH (CI installs 21 with actions/setup-java, so this is a no-op there)
//   3. JAVA_HOME
//   4. the JetBrains Runtime bundled with Android Studio (standard install locations)
// If none qualifies, it exits with instructions instead of starting the emulators.
'use strict';
const { spawnSync, spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const MIN = 21;
const isWin = process.platform === 'win32';
const javaExe = (home) => path.join(home, 'bin', isWin ? 'java.exe' : 'java');

function majorOf(javaCmd) {
  const r = spawnSync(javaCmd, ['-version'], { encoding: 'utf8' });
  if (r.error || r.status !== 0) return null;
  const m = /version "(\d+)(?:\.(\d+))?/.exec(`${r.stderr}${r.stdout}`);
  if (!m) return null;
  return m[1] === '1' ? Number(m[2]) : Number(m[1]); // "1.8.0_265" → 8
}

function candidates() {
  const out = [];
  if (process.env.PETPAL_JAVA_HOME) out.push({ label: 'PETPAL_JAVA_HOME', home: process.env.PETPAL_JAVA_HOME });
  out.push({ label: 'PATH', home: null });
  if (process.env.JAVA_HOME) out.push({ label: 'JAVA_HOME', home: process.env.JAVA_HOME });
  const studio = isWin
    ? [path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Android', 'Android Studio', 'jbr'),
       path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Android Studio', 'jbr')]
    : process.platform === 'darwin'
      ? ['/Applications/Android Studio.app/Contents/jbr/Contents/Home']
      : ['/opt/android-studio/jbr', path.join(process.env.HOME || '', 'android-studio', 'jbr')];
  for (const home of studio) out.push({ label: 'Android Studio JBR', home });
  return out;
}

function pick() {
  const tried = [];
  for (const c of candidates()) {
    if (c.home !== null && !fs.existsSync(javaExe(c.home))) continue;
    const major = majorOf(c.home === null ? 'java' : javaExe(c.home));
    tried.push(`${c.label}${c.home ? ` (${c.home})` : ''}: ${major === null ? 'not usable' : `Java ${major}`}`);
    if (major !== null && major >= MIN) return { ...c, major, tried };
  }
  return { tried };
}

const args = process.argv.slice(2);
if (!args.length) {
  console.error('usage: node scripts/with-java21.cjs <command> [args...]');
  process.exit(2);
}
const found = pick();
if (!found.major) {
  console.error(`The Firebase emulators need Java ${MIN} or newer. Checked:\n  ${found.tried.join('\n  ')}\n` +
    `Install a JDK ${MIN}+ (e.g. Eclipse Temurin 21) or set PETPAL_JAVA_HOME to one; this script never changes system settings.`);
  process.exit(1);
}
const env = { ...process.env };
if (found.home) {
  env.JAVA_HOME = found.home;
  const key = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') || 'PATH';
  env[key] = `${path.join(found.home, 'bin')}${path.delimiter}${env[key] || ''}`;
}
if (process.env.PETPAL_JAVA_VERBOSE) console.error(`[with-java21] Java ${found.major} from ${found.label}`);

// firebase is a .cmd shim on Windows, so run through the shell; re-quote arguments that contain spaces.
const quote = (a) => (/[\s"]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a);
const child = spawn(args.map(quote).join(' '), { stdio: 'inherit', shell: true, env });
child.on('exit', (code, signal) => process.exit(signal ? 1 : code));
