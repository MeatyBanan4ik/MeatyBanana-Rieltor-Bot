import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Launcher, processIdentity } from '../scripts/launcher.mjs';

test('background launcher manages only its own isolated worker and rejects mismatched identities and locks', async t => {
  const tempRoot = join(process.cwd(), '.tmp');
  mkdirSync(tempRoot, { recursive: true });
  const root = mkdtempSync(join(tempRoot, 'launcher fixture '));
  mkdirSync(join(root, 'src'));
  mkdirSync(join(root, 'data'));
  writeFileSync(join(root, 'package.json'), '{"type":"module"}');
  writeFileSync(join(root, 'config.json'), JSON.stringify({
    telegram: { chatIds: ['123'] },
    sources: [{ kind: 'olx', searchUrls: ['https://www.olx.ua/rent'] }],
  }));
  writeFileSync(join(root, 'src', 'main.js'), `
    import {writeFileSync, unlinkSync} from 'node:fs';
    writeFileSync('data/bot.sqlite.lock', String(process.pid));
    console.log('Isolated launcher test worker; no network is used.');
    const timer = setInterval(() => {}, 1000);
    process.on('SIGTERM', () => { clearInterval(timer); unlinkSync('data/bot.sqlite.lock'); process.exit(0); });
  `);
  const previousToken = process.env.TELEGRAM_BOT_TOKEN;
  process.env.TELEGRAM_BOT_TOKEN = 'isolated-launcher-test';
  const output = [];
  const launcher = new Launcher(root, { output: text => output.push(text) });
  let original;
  t.after(async () => {
    if (original && processIdentity(original.pid)) {
      writeFileSync(launcher.statePath, JSON.stringify(original));
      writeFileSync(original.lockPath, String(original.pid));
      await launcher.stop();
    }
    if (previousToken === undefined) delete process.env.TELEGRAM_BOT_TOKEN;
    else process.env.TELEGRAM_BOT_TOKEN = previousToken;
  });
  assert.equal(await launcher.status(), false);
  original = await launcher.start();
  assert.ok(original.pid > 0);
  assert.notEqual(original.pid, process.pid);
  assert.equal(await launcher.status(), true);
  assert.equal((await launcher.start()).pid, original.pid);
  writeFileSync(launcher.statePath, JSON.stringify({ ...original, created: 'different-process-creation-time' }));
  await assert.rejects(launcher.stop(), /different process/);
  assert.ok(processIdentity(original.pid));
  writeFileSync(launcher.statePath, JSON.stringify(original));
  writeFileSync(original.lockPath, '999999999');
  await assert.rejects(launcher.stop(), /does not own/);
  assert.ok(processIdentity(original.pid));
  writeFileSync(original.lockPath, String(original.pid));
  await launcher.stop();
  assert.equal(await launcher.status(), false);
  assert.match(readFileSync(launcher.logPath, 'utf8'), /Isolated launcher test worker/);
});

test('one-shot modes cannot accidentally start a background process', async () => {
  const launcher = new Launcher(join(process.cwd(), '.tmp', 'launcher-no-background'), { output() {} });
  await assert.rejects(launcher.start(['--check']), /one-shot flags/);
  await assert.rejects(launcher.start(['--dry-run']), /one-shot flags/);
});

test('startup verification failure rolls back its newly spawned worker without leaving an orphan', async t => {
  const tempRoot = join(process.cwd(), '.tmp');
  mkdirSync(tempRoot, { recursive: true });
  const root = mkdtempSync(join(tempRoot, 'launcher failed startup '));
  mkdirSync(join(root, 'src'));
  mkdirSync(join(root, 'data'));
  writeFileSync(join(root, 'package.json'), '{"type":"module"}');
  writeFileSync(join(root, 'config.json'), JSON.stringify({
    telegram: { chatIds: ['123'] }, sources: [{ kind: 'olx', searchUrls: ['https://www.olx.ua/rent'] }],
  }));
  writeFileSync(join(root, 'src', 'main.js'), `
    import {writeFileSync} from 'node:fs';
    writeFileSync('data/test-worker.pid', String(process.pid));
    setInterval(() => {}, 1000);
    process.on('SIGTERM', () => {});
  `);
  const previousToken = process.env.TELEGRAM_BOT_TOKEN;
  process.env.TELEGRAM_BOT_TOKEN = 'isolated-launcher-test';
  t.after(() => {
    if (previousToken === undefined) delete process.env.TELEGRAM_BOT_TOKEN;
    else process.env.TELEGRAM_BOT_TOKEN = previousToken;
  });
  const launcher = new Launcher(root, { output() {} });
  await assert.rejects(launcher.start(), /has not acquired its database lock/);
  const workerPid = Number(readFileSync(join(root, 'data', 'test-worker.pid'), 'utf8'));
  assert.equal(processIdentity(workerPid), null);
  assert.equal(launcher.state(), null);
});
