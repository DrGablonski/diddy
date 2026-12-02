// Builds the Windows audio and shortcut helpers into native/bin.
// Runs cargo inside the crate folder so its .cargo/config.toml (static C runtime) applies.
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const crate = path.join(__dirname, 'windows-audio');
const target = process.env.CARGO_TARGET_DIR ? path.resolve(process.env.CARGO_TARGET_DIR) : path.join(crate, 'target');
const built = spawnSync('cargo', ['build', '--release', '--locked'], { cwd: crate, stdio: 'inherit', shell: process.platform === 'win32' });
if (built.status !== 0) process.exit(built.status ?? 1);
const helpers = ['diddy-system-audio.exe', 'diddy-global-shortcut.exe'];
const dest = path.join(__dirname, 'bin');
fs.mkdirSync(dest, { recursive: true });
for (const name of helpers) {
  const builtFile = path.join(target, 'release', name);
  if (!fs.existsSync(builtFile)) {
    console.error(`missing ${builtFile} (this helper is built on Windows)`);
    process.exit(1);
  }
  fs.copyFileSync(builtFile, path.join(dest, name));
  console.log(`built native/bin/${name}`);
}
