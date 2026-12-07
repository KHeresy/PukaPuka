const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');

async function runWorker(mode) {
  const messages = [];
  let searches = 0, destroyed = 0;
  const context = vm.createContext({ self: { postMessage: message => messages.push(structuredClone(message)) } });
  context.PukaGpuEvaluator = { scoringShader: '' };
  for (const file of ['game-engine.js', 'simulation-search.js', 'gpu-bfs.js']) {
    vm.runInContext(readFileSync(join(__dirname, '..', file), 'utf8'), context);
  }
  const memoryBytes = context.PukaGpuBfs.memoryBytes;
  context.PukaGpuBfs = {
    memoryBytes,
    async create(memoryMiB) {
      assert.equal(memoryMiB, 512);
      if (mode === 'setup-failure') throw new Error('無 GPU');
      return {
        memoryBudgetBytes: memoryBytes(memoryMiB), layerCapacity: 4194240,
        destroy() { destroyed++; }
      };
    }
  };
  context.PukaGpuSearch = {
    async *search(game, depth, maxNodes) {
      searches++;
      if (mode === 'run-failure') {
        yield { status: 'progress', depth: 1, nodes: 4, scores: [] };
        throw new Error('裝置中斷');
      }
      const iterator = context.PukaSearch.search(game, depth, maxNodes);
      let step;
      do { step = iterator.next(); if (step.value && !step.done) yield step.value; } while (!step.done);
      return step.value;
    }
  };
  context.importScripts = () => {};
  vm.runInContext(readFileSync(join(__dirname, '..', 'simulation-worker.js'), 'utf8'), context);
  const game = context.PukaGame.createGame(3);
  const iterator = context.PukaSearch.search(game, 2, 30000);
  let expected;
  do { expected = iterator.next(); } while (!expected.done);
  await context.self.onmessage({ data: { game, depth: 2, maxNodes: 30000, backend: 'gpu', gpuMemoryMiB: 512 } });
  assert.equal(JSON.stringify(messages.at(-1)), JSON.stringify(expected.value));
  return { messages, searches, destroyed };
}

test('worker routes GPU mode through BFS and releases it', async () => {
  const { messages, searches, destroyed } = await runWorker('success');
  assert.equal(searches, 1);
  assert.equal(destroyed, 1);
  assert.match(messages[0].message, /GPU BFS 搜尋中/);
  assert.match(messages[0].message, /512 MiB/);
});

test('worker reports GPU initialization and BFS failures and explicitly restarts on CPU', async () => {
  const setup = await runWorker('setup-failure');
  assert.match(setup.messages[0].message, /GPU 無法使用.*改用 CPU/);
  assert.equal(setup.searches, 0);
  const running = await runWorker('run-failure');
  assert.ok(running.messages.some(message => message.reset && /GPU BFS 失敗.*改用 CPU 重新搜尋/.test(message.message)));
  assert.equal(running.searches, 1);
  assert.equal(running.destroyed, 1);
});