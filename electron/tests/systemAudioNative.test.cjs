// Builds and runs the Linux helper's self-test (native/system-audio-test.c): jitter buffer, mixer
// clock and the rules that keep Diddy's own sound out of a share. Needs only a C compiler, no
// libpulse; skipped where there is none (Windows) or outside Linux.
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const source = path.join(__dirname, '../native/system-audio-test.c');
const compiler = process.env.CC || 'cc';
const hasCompiler = process.platform === 'linux' && spawnSync(compiler, ['--version']).status === 0;

test('Linux helper mixer and ownership self-test', { skip: !hasCompiler && 'no C compiler' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'diddy-audio-test-'));
  try {
    const binary = path.join(dir, 'system-audio-test');
    const build = spawnSync(compiler, ['-std=c11', '-O2', '-Wall', '-Wextra', '-Werror', source, '-o', binary, '-lm'], { encoding: 'utf8' });
    assert.equal(build.status, 0, build.stderr);
    const run = spawnSync(binary, [], { encoding: 'utf8', timeout: 10000 });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /^ok \d+/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
