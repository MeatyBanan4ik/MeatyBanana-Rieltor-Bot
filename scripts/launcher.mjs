import { spawn, spawnSync } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { loadConfig } from '../src/config.js';
import { acquireLock } from '../src/lock.js';

const normalize = value => process.platform === 'win32' ? String(value).replaceAll('\\', '/').toLocaleLowerCase() : String(value);
const validPid = value => Number.isSafeInteger(value) && value > 0;

export function processIdentity(pid) {
  if (!validPid(pid)) throw new Error('Invalid process ID.');
  try { process.kill(pid, 0); } catch (error) { if (error.code === 'ESRCH') return null; throw error; }
  if (process.platform === 'win32') {
    // Numeric PID only; no user text, token, or configuration enters PowerShell code.
    const result = spawnSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
      `$p=Get-Process -Id ${pid} -ErrorAction SilentlyContinue; if($p){@{created=$p.StartTime.ToUniversalTime().ToString('o');executable=$p.Path}|ConvertTo-Json -Compress}`],
    { encoding: 'utf8', windowsHide: true, timeout: 10000 });
    if (result.error || result.status !== 0) throw new Error('Cannot verify the Windows process identity; no process was stopped.');
    return result.stdout.trim() ? JSON.parse(result.stdout) : null;
  }
  const ps = field => spawnSync('ps', ['-p', String(pid), '-o', `${field}=`], { encoding: 'utf8', timeout: 5000 });
  const state = ps('stat');
  if (state.status === 1 || state.stdout.trim().startsWith('Z')) return null;
  const created = ps('lstart'), command = ps('args');
  if (created.error || command.error || created.status !== 0 || command.status !== 0) {
    throw new Error('Cannot verify the process identity with ps; no process was stopped.');
  }
  return { created: created.stdout.trim(), command: command.stdout.trim() };
}

export class Launcher {
  constructor(root, { output = console.log } = {}) {
    this.root = resolve(root);
    this.mainPath = join(this.root, 'src', 'main.js');
    this.statePath = join(this.root, 'data', 'run-sh.json');
    this.logPath = join(this.root, 'data', 'run-sh.log');
    this.output = output;
  }
  state() {
    if (!existsSync(this.statePath)) return null;
    const state = JSON.parse(readFileSync(this.statePath, 'utf8'));
    if (!validPid(state.pid) || state.mainPath !== this.mainPath || !state.created || !state.lockPath) {
      throw new Error('Invalid data/run-sh.json; no process was stopped.');
    }
    return state;
  }
  identity(state) {
    const current = processIdentity(state.pid);
    if (!current) return null;
    const sameProgram = current.command ? normalize(current.command).includes(normalize(this.mainPath))
      : current.executable && normalize(current.executable) === normalize(state.executable);
    if (current.created !== state.created || !sameProgram) {
      throw new Error('Saved PID belongs to a different process; no process was stopped.');
    }
    return current;
  }
  ownsLock(state) {
    return existsSync(state.lockPath) && readFileSync(state.lockPath, 'utf8').trim() === String(state.pid)
      && statSync(state.lockPath).mtimeMs >= state.startedAt - 2000;
  }
  async status() {
    const state = this.state();
    if (!state || !this.identity(state)) {
      this.output('No background process started by run.sh is running.');
      if (existsSync(join(this.root, 'data', 'process.pid'))) this.output('A separate Windows launch may exist; its stop.ps1 remains available.');
      return false;
    }
    if (!this.ownsLock(state)) throw new Error('Process exists but does not own the expected database lock. No process was stopped.');
    this.output(`Bot process is running, PID ${state.pid}. Log: ${this.logPath}`);
    return true;
  }
  async start(args = []) {
    const existing = this.state();
    if (existing && this.identity(existing)) {
      if (!this.ownsLock(existing)) throw new Error('Existing process does not own the expected database lock.');
      this.output(`Bot is already running, PID ${existing.pid}.`);
      return existing;
    }
    if (args.some(arg => ['--once', '--check', '--dry-run', '--chat-ids', '--help'].includes(arg))) {
      throw new Error('Use ./run.sh run with one-shot flags, or ./run.sh check / dry-run / once.');
    }
    const index = args.indexOf('--config');
    if (index >= 0 && !args[index + 1]) throw new Error('--config requires a file path.');
    const configPath = resolve(this.root, index >= 0 ? args[index + 1] : 'config.json');
    const config = loadConfig(configPath);
    const lockPath = `${config.databasePath}.lock`;
    if (existsSync(lockPath)) {
      const owner = Number(readFileSync(lockPath, 'utf8').trim());
      if (!validPid(owner) || processIdentity(owner)) throw new Error('Another process owns this database. Stop that instance before starting run.sh.');
    }
    mkdirSync(dirname(this.statePath), { recursive: true, mode: 0o700 });
    const log = openSync(this.logPath, 'a', 0o600);
    const startedAt = Date.now();
    let child;
    try {
      child = spawn(process.execPath, ['--env-file-if-exists=.env', this.mainPath, ...args], {
        cwd: this.root, env: process.env, detached: true, windowsHide: true, stdio: ['ignore', log, log],
      });
      await new Promise((done, fail) => { child.once('spawn', done); child.once('error', fail); });
    } finally { closeSync(log); }
    child.unref();
    // The database lock is created before any Telegram connection. Check that this child owns it.
    await sleep(1500);
    let state;
    try {
      const identity = processIdentity(child.pid);
      if (!identity) throw new Error(`Bot exited during startup. See ${this.logPath}`);
      state = { pid: child.pid, created: identity.created, executable: process.execPath, mainPath: this.mainPath, lockPath, startedAt, args };
      if (!this.ownsLock(state)) throw new Error(`Started process has not acquired its database lock. See ${this.logPath}`);
      writeFileSync(this.statePath, JSON.stringify(state, null, 2), { mode: 0o600 });
    } catch (error) {
      // This is the ChildProcess just spawned by this invocation, never a saved or unrelated PID.
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGTERM');
        await Promise.race([new Promise(done => child.once('exit', done)), sleep(2000)]);
        if (child.exitCode === null && child.signalCode === null) {
          child.kill('SIGKILL');
          await Promise.race([new Promise(done => child.once('exit', done)), sleep(2000)]);
        }
      }
      if (child.exitCode !== null || child.signalCode !== null) {
        if (existsSync(lockPath) && readFileSync(lockPath, 'utf8').trim() === String(child.pid)) unlinkSync(lockPath);
      }
      throw error;
    }
    this.output(`Started background process, PID ${state.pid}. Log: ${this.logPath}`);
    this.output('Use ./run.sh logs to check startup; ./run.sh stop to stop it.');
    return state;
  }
  async stop() {
    const state = this.state();
    if (!state || !this.identity(state)) {
      if (state) unlinkSync(this.statePath);
      this.output('No background process started by run.sh is running.');
      return;
    }
    if (!this.ownsLock(state)) throw new Error('Process does not own the expected database lock; no process was stopped.');
    process.kill(state.pid, 'SIGTERM');
    for (let attempt = 0; attempt < 120; attempt++) {
      await sleep(250);
      if (!processIdentity(state.pid)) {
        // Windows termination does not run Node signal handlers; remove only this stopped process's lock.
        if (this.ownsLock(state)) unlinkSync(state.lockPath);
        unlinkSync(this.statePath);
        this.output('Bot stopped. Database, filters, and delivery history are preserved.');
        return;
      }
    }
    throw new Error('Bot is still finishing its current requests. Check ./run.sh status later; it was not forcibly killed.');
  }
  async logs() {
    if (!existsSync(this.logPath)) throw new Error('No run.sh log yet. Start the bot first.');
    const readPart = (start, length) => {
      const descriptor = openSync(this.logPath, 'r');
      try {
        const buffer = Buffer.alloc(length);
        return buffer.subarray(0, readSync(descriptor, buffer, 0, length, start));
      } finally { closeSync(descriptor); }
    };
    let position = statSync(this.logPath).size;
    const initial = readPart(Math.max(0, position - 262144), Math.min(position, 262144)).toString('utf8');
    process.stdout.write(initial.split('\n').slice(-101).join('\n'));
    const timer = setInterval(() => {
      if (!existsSync(this.logPath)) return;
      const size = statSync(this.logPath).size;
      if (size < position) position = 0;
      while (size > position) {
        const content = readPart(position, Math.min(size - position, 65536));
        if (!content.length) break;
        process.stdout.write(content);
        position += content.length;
      }
    }, 1000);
    process.once('SIGINT', () => { clearInterval(timer); process.exit(0); });
    process.once('SIGTERM', () => { clearInterval(timer); process.exit(0); });
  }
}

async function main() {
  const root = dirname(dirname(fileURLToPath(import.meta.url)));
  const launcher = new Launcher(root);
  const [action = 'start', ...args] = process.argv.slice(2);
  if (action === 'logs') return launcher.logs();
  if (action === 'status') { if (!await launcher.status()) process.exitCode = 1; return; }
  const release = acquireLock(join(root, 'data', 'run-sh-control.lock'));
  try {
    if (action === 'start') return await launcher.start(args);
    if (action === 'stop') return await launcher.stop();
    if (action === 'restart') {
      const previousArgs = launcher.state()?.args ?? [];
      await launcher.stop();
      return await launcher.start(args.length ? args : previousArgs);
    }
    throw new Error('Unknown launcher action. Use ./run.sh help.');
  } finally { release(); }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch(error => { console.error(`Error: ${error.message}`); process.exitCode = 1; });
}
