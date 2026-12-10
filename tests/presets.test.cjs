const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');

const root = join(__dirname, '..');
const context = vm.createContext({});
for (const file of ['game-engine.js', 'position-codec.js']) {
  vm.runInContext(readFileSync(join(root, file), 'utf8'), context, { filename: file });
}

test('preset JSON contains valid, unique starting positions', () => {
  for (const category of ['normal', 'challenge']) {
    const data = JSON.parse(readFileSync(join(root, 'presets', `${category}.json`), 'utf8'));
    assert.equal(data.category, category);
    assert.ok(Array.isArray(data.positions));
    const expectedIds = category === 'normal'
      ? Array.from({ length: 10 }, (_, index) => `normal-${index + 1}`)
      : ['standard-4x3', 'standard-4x4'];
    assert.deepEqual(data.positions.map(preset => preset.id), expectedIds);
    const ids = new Set();
    const names = new Set();
    for (const preset of data.positions) {
      assert.equal(typeof preset.id, 'string');
      assert.ok(preset.id.trim());
      assert.equal(typeof preset.name, 'string');
      assert.ok(preset.name.trim());
      assert.ok(!ids.has(preset.id), `Duplicate id: ${preset.id}`);
      assert.ok(!names.has(preset.name), `Duplicate name: ${preset.name}`);
      ids.add(preset.id);
      names.add(preset.name);
      const decoded = context.PukaPosition.fromText(preset.position);
      assert.equal(decoded.editing, false, `${preset.id} is in setup mode`);
      assert.equal(decoded.game.result, null, `${preset.id} is already finished`);
      assert.equal(context.PukaPosition.toText(decoded.game), preset.position);
      if (preset.id === 'standard-4x3') assert.equal(decoded.game.rows, 3);
      if (preset.id === 'standard-4x4') assert.equal(decoded.game.rows, 4);
    }
  }
});
