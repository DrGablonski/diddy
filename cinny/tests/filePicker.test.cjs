const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

const source = fs.readFileSync(path.join(__dirname, '../src/app/utils/dom.ts'), 'utf8');
const code = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS },
}).outputText;

function setup() {
  const exports = {};
  const input = new EventTarget();
  input.remove = () => { input.isConnected = false; };
  input.click = () => assert.equal(input.isConnected, true);
  const document = {
    createElement: () => input,
    body: { append: () => { input.isConnected = true; } },
  };
  vm.runInNewContext(code, { exports, document, File, require: () => ({}) });
  return { input, selectFile: exports.selectFile };
}

test('the native file picker stays mounted through selection', async () => {
  const { input, selectFile } = setup();
  const result = selectFile('image/png');
  assert.equal(input.hidden, true);
  assert.equal(input.accept, 'image/png');
  const picture = new File(['picture'], 'avatar.png', { type: 'image/png' });
  input.files = [picture];
  input.dispatchEvent(new Event('change'));
  assert.equal(await result, picture);
  assert.equal(input.isConnected, false);
});

test('cancel settles the picker without a file and removes its input', async () => {
  const { input, selectFile } = setup();
  const result = selectFile('', true);
  input.dispatchEvent(new Event('cancel'));
  assert.equal(await result, undefined);
  assert.equal(input.isConnected, false);
});
