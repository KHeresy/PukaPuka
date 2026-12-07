const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');

const script = readFileSync(join(__dirname, 'webgpu-benchmark.js'), 'utf8');

test('benchmark reports missing WebGPU and missing adapters explicitly', async () => {
  for (const [navigator, message] of [
    [{}, /不支援 WebGPU/],
    [{ gpu: { requestAdapter: async () => null } }, /找不到可用的 WebGPU adapter/]
  ]) {
    const context = vm.createContext({ navigator, performance });
    vm.runInContext(script, context);
    await assert.rejects(context.runWebGPUBenchmark(), message);
  }
});

test('benchmark UI reports failure and can run again', async () => {
  const button = { disabled: false, addEventListener: (_event, listener) => { button.click = listener; } };
  const status = { textContent: '' }, output = { textContent: '' };
  const elements = { run: button, status, results: output };
  const workers = [];
  class Worker {
    constructor() { workers.push(this); }
    postMessage() {
      queueMicrotask(() => {
        this.onmessage({ data: { progress: '測試中' } });
        this.onmessage({ data: workers.length === 1 ? { error: 'GPU 不可用' } : { report: { samples: 5 } } });
      });
    }
    terminate() { this.terminated = true; }
  }
  const context = vm.createContext({ document: { getElementById: id => elements[id] }, Worker });
  vm.runInContext(script, context);
  const first = button.click();
  assert.equal(button.disabled, true);
  await first;
  assert.match(status.textContent, /測試失敗：GPU 不可用/);
  assert.equal(button.disabled, false);
  await button.click();
  assert.match(status.textContent, /測試完成/);
  assert.equal(JSON.parse(output.textContent).samples, 5);
  assert.ok(workers.every(worker => worker.terminated));
});