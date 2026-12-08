const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');

const context = vm.createContext({ Uint32Array, PukaGpuEvaluator: { scoringShader: '' } });
for (const file of ['game-engine.js', 'position-codec.js', 'simulation-search.js', 'gpu-bfs.js', 'gpu-search.js']) {
  vm.runInContext(readFileSync(join(__dirname, '..', file), 'utf8'), context);
}
const { PukaGame: engine, PukaSearch: cpu, PukaPosition: codec, PukaGpuSearch: bfs } = context;

function driver(layerCapacity = 4194240, memoryBudgetBytes = 256 * 1024 * 1024) {
  const active = new Set();
  let expansions = 0, stagingBytes = 0, peakGpuBytes = 0;
  const allocatedBytes = () => 52 + stagingBytes + Array.from(active).reduce((sum, value) =>
    sum + value.words.byteLength + (value.counts?.length || 0) * 4, 0);
  function layer(words) { const result = { words }; active.add(result); return result; }
  return {
    layerCapacity, memoryBudgetBytes, active,
    get allocatedBytes() { return allocatedBytes(); },
    get peakGpuBytes() { return peakGpuBytes; },
    requiredBytes(parent, nextNodes) {
      return context.PukaGpuBfs.estimatePeakBytes(allocatedBytes(), stagingBytes, parent.words.length / 8, nextNodes);
    },
    get expansions() { return expansions; },
    async upload(words) { peakGpuBytes = allocatedBytes(); return layer(words); },
    async plan(parent) {
      peakGpuBytes = Math.max(peakGpuBytes, this.requiredBytes(parent));
      const games = [], actions = [];
      let total = 0, blocked = false;
      for (let i = 0; i < parent.words.length; i += 8) {
        const game = codec.decodePosition(parent.words.slice(i, i + 4)).game;
        const next = cpu.actions(game);
        if (!game.result && !next.length) blocked = true;
        games.push(game); actions.push(next); total += next.length;
      }
      parent.counts = actions.map(list => list.length);
      stagingBytes = Math.max(stagingBytes, parent.counts.length * 4);
      return { total, blocked, games, actions };
    },
    async expand(parent, plan, ply, side) {
      peakGpuBytes = Math.max(peakGpuBytes, this.requiredBytes(parent, plan.total));
      stagingBytes = Math.max(stagingBytes, plan.total * 32);
      expansions++;
      const words = new Uint32Array(plan.total * 8);
      let index = 0;
      plan.actions.forEach((actions, parentIndex) => actions.forEach(action => {
        const game = plan.games[parentIndex];
        const valid = action.kind === 'move'
          ? engine.move(game, action.fromRow, action.fromCol, action.row, action.col)
          : engine.drop(game, action.index, action.row, action.col);
        assert.equal(valid, true);
        const offset = index++ * 8;
        words.set(codec.encodePosition(game), offset);
        words[offset + 4] = parentIndex;
        words[offset + 5] = bfs.actionCode(action);
        const score = game.result ? (game.result.winner === side ? 1 : -1) * (100000 - ply) : cpu.evaluate(game, side);
        words[offset + 6] = score;
        words[offset + 7] = Number(!game.result || game.result.reason === 'charge-safe');
        engine.undo(game);
      }));
      return layer(words);
    },
    async update() {},
    async reduce(layers, side) {
      let scores = Array.from(layers.at(-1).words, (word, index) => index % 8 === 6 ? word | 0 : null).filter(value => value !== null);
      for (let level = layers.length - 2; level > 0; level--) {
        const parent = layers[level];
        let cursor = 0;
        scores = parent.counts.map((count, index) => {
          const children = scores.slice(cursor, cursor + count);
          cursor += count;
          if (!count) return parent.words[index * 8 + 6] | 0;
          return ((parent.words[index * 8 + 2] >>> 12) & 1) === Number(side === 'right') ? Math.max(...children) : Math.min(...children);
        });
      }
      return Int32Array.from(scores);
    },
    release(value) { assert.ok(active.delete(value)); }
  };
}

async function finish(game, depth, maxNodes = 30000, gpu = driver()) {
  const before = JSON.stringify(game);
  const search = bfs.search(game, depth, maxNodes, gpu);
  let result;
  do { result = await search.next(); } while (!result.done);
  assert.equal(JSON.stringify(game), before);
  assert.equal(gpu.active.size, 0);
  return result.value;
}

function expected(game, depth) {
  const search = cpu.search(game, depth, 1000000);
  let result;
  do { result = search.next(); } while (!result.done);
  return result.value;
}

test('packed repetition keys match the engine for both sizes, reserves and pending charges', () => {
  for (const rows of [3, 4]) {
    const game = engine.createGame(rows);
    for (let turn = 0; turn < 50 && !game.result; turn++) {
      assert.equal(bfs.positionKey(codec.encodePosition(game)), engine.positionKey(game));
      const actions = cpu.actions(game);
      const action = actions[(turn * 17 + 3) % actions.length];
      if (!action) break;
      if (action.kind === 'move') engine.move(game, action.fromRow, action.fromCol, action.row, action.col);
      else engine.drop(game, action.index, action.row, action.col);
    }
  }
});

test('BFS orchestration matches CPU minimax through four plies without mutation', async () => {
  for (const rows of [3, 4]) for (const depth of [1, 2, 3, 4]) {
    const game = engine.createGame(rows);
    const actual = await finish(game, depth);
    assert.equal(actual.status, 'complete');
    assert.equal(JSON.stringify(actual.scores), JSON.stringify(expected(game, depth).scores));
  }
});

test('node and retained-memory limits discard the whole incomplete layer', async () => {
  const game = engine.createGame(3);
  const count = cpu.actions(game).length;
  const gpu = driver();
  const stopped = await finish(game, 50, count + 1, gpu);
  assert.equal(stopped.status, 'limit');
  assert.equal(stopped.depth, 1);
  assert.equal(stopped.nodes, count);
  assert.equal(stopped.requiredNodes, stopped.nodes + stopped.nextLayerNodes);
  assert.equal(stopped.nextDepth, 2);
  assert.ok(stopped.requiredGpuBytes > stopped.gpuBytes);
  assert.equal(gpu.expansions, 1);
  assert.equal(JSON.stringify(stopped.scores), JSON.stringify(expected(game, 1).scores));
  const capacity = await finish(game, 50, Number.MAX_SAFE_INTEGER, driver(count + 2));
  assert.equal(capacity.status, 'capacity');
  assert.equal(capacity.depth, 1);
  assert.equal(capacity.layerCapacity, count + 2);
  const empty = await finish(game, 2, 1);
  assert.equal(empty.depth, 0);
  assert.equal(empty.nodes, 0);
  assert.equal(empty.scores.length, 0);
});

test('GPU memory budgets include retained layers, scan temporaries and staging growth', async () => {
  const gpu = context.PukaGpuBfs;
  assert.equal(gpu.memoryBytes(), 256 * 1024 * 1024);
  assert.equal(gpu.memoryBytes(16384), 16 * 1024 ** 3);
  for (const value of [0, -1, 16385, 1.5, NaN, '256']) assert.throws(() => gpu.memoryBytes(value), /1 至 16384/);
  assert.equal(gpu.estimatePeakBytes(1000, 128, 8), 1112);
  assert.equal(gpu.estimatePeakBytes(1000, 128, 8, 100), 7288);
  assert.deepEqual(Array.from(gpu.workgroupCounts(65, 1)), [1, 2]);
  assert.deepEqual(Array.from(gpu.workgroupCounts(4194241, 65535)), [65535, 2]);
  const game = engine.createGame(3);
  const planStop = await finish(game, 2, 1000, driver(1000, 87));
  assert.equal(planStop.status, 'memory');
  assert.equal(planStop.phase, 'plan');
  assert.equal(planStop.requiredGpuBytes, 96);
  assert.equal(planStop.depth, 0);
  const expandStop = await finish(game, 2, 1000, driver(1000, 200));
  assert.equal(expandStop.status, 'memory');
  assert.equal(expandStop.phase, 'expand');
  assert.equal(expandStop.nextLayerNodes, 4);
  const first = await finish(game, 1, 1000);
  const exact = await finish(game, 1, 1000, driver(1000, first.peakGpuBytes));
  assert.equal(exact.status, 'complete');
  assert.equal(exact.peakGpuBytes, exact.memoryBudgetBytes);
  const secondPlan = await finish(game, 2, 1000, driver(1000, first.peakGpuBytes));
  assert.equal(secondPlan.status, 'memory');
  assert.equal(secondPlan.depth, 1);
});

test('CPU repetition marking includes real history and ancestors but not sibling paths', () => {
  const game = engine.createGame(3);
  const position = codec.encodePosition(game);
  const root = new Uint32Array(8); root.set(position);
  const ancestor = new Uint32Array(16);
  ancestor.set(position); ancestor.set(position, 8);
  const parent = new Uint32Array(8); parent.set(position); parent[2] ^= 4096;
  const child = new Uint32Array(8); child.set(position);
  child[4] = 0; child[7] = 1;
  const layers = [{ words: root }, { words: ancestor }, { words: parent }];
  assert.deepEqual(Array.from(bfs.markRepetitions(child, layers, bfs.prepareHistory({ [engine.positionKey(game)]: 1 }))), [0]);
  assert.equal((child[3] >>> 9) & 3, 3);
  assert.equal(child[6], 0);
  const sibling = new Uint32Array(8); sibling.set(position); sibling[7] = 1;
  assert.equal(bfs.markRepetitions(sibling, layers, bfs.prepareHistory({})).length, 0);
  assert.equal((sibling[3] >>> 9) & 3, 0, 'only one matching ancestor, not both siblings');
  const safe = new Uint32Array(8); safe.set(position); safe[3] = 1 | (1 << 9) | (3 << 11); safe[6] = 99999; safe[7] = 1;
  bfs.markRepetitions(safe, [{ words: root }], bfs.prepareHistory({ [engine.positionKey(game)]: 2 }));
  assert.equal(safe[3], 1 | (3 << 9) | (4 << 11));
  assert.equal(safe[6], 0);
});

test('alternating ancestor checks follow the selected path and exclude the root', () => {
  const game = engine.createGame(3);
  const position = codec.encodePosition(game);
  const make = (opponent, parent = 0) => {
    const words = new Uint32Array(8);
    words.set(position); words[2] ^= opponent ? 4096 : 0; words[4] = parent;
    return words;
  };
  const root = make(false), first = make(true), second = make(false), third = make(true);
  const fourth = make(false), fifth = make(true), child = make(false);
  const layers = [root, first, second, third, fourth, fifth].map(words => ({ words }));
  child[7] = 1;
  assert.deepEqual(Array.from(bfs.markRepetitions(child, layers, bfs.prepareHistory({}))), [0]);
  assert.equal(child[3], 1 | (3 << 9) | (4 << 11));
  const once = make(false); once[7] = 1;
  assert.equal(bfs.markRepetitions(once, layers.slice(0, 4), bfs.prepareHistory({})).length, 0);
  assert.equal(once[3], 1, 'root is not counted again');
});

test('packed history compares complete positions and matches string-based repetition marking', () => {
  for (const rows of [3, 4]) {
    const game = engine.createGame(rows);
    const positions = [];
    for (let turn = 0; turn < 30 && !game.result; turn++) {
      positions.push({ key: engine.positionKey(game), words: codec.encodePosition(game) });
      const actions = cpu.actions(game);
      if (!actions.length) break;
      const action = actions[(turn * 17 + 3) % actions.length];
      if (action.kind === 'move') engine.move(game, action.fromRow, action.fromCol, action.row, action.col);
      else engine.drop(game, action.index, action.row, action.col);
    }
    const history = {};
    positions.forEach((position, index) => { if (index % 3 !== 0) history[position.key] = index % 3; });
    const packed = bfs.prepareHistory(history);
    const parents = new Uint32Array(positions.length * 8);
    const grandparents = new Uint32Array(positions.length * 8);
    const children = new Uint32Array(positions.length * 8);
    positions.forEach((position, index) => {
      grandparents.set(positions[(index + 1) % positions.length].words, index * 8);
      parents.set(position.words, index * 8);
      parents[index * 8 + 2] ^= 4096;
      parents[index * 8 + 4] = index;
      children.set(position.words, index * 8);
      children[index * 8 + 4] = index;
      children[index * 8 + 6] = 123;
      children[index * 8 + 7] = index % 7 === 0 ? 0 : 1;
    });
    const expectedWords = children.slice();
    for (let offset = 0; offset < expectedWords.length; offset += 8) {
      if (!expectedWords[offset + 7]) continue;
      const parent = expectedWords[offset + 4] * 8;
      const matches = grandparents[parent] === expectedWords[offset] && grandparents[parent + 1] === expectedWords[offset + 1] &&
        grandparents[parent + 2] === expectedWords[offset + 2];
      if ((history[bfs.positionKey(expectedWords, offset)] || 0) + 1 + Number(matches) >= 3) {
        expectedWords[offset + 3] = 1 | (3 << 9) | (4 << 11);
        expectedWords[offset + 6] = 0;
      }
      expectedWords[offset + 7] = 0;
    }
    bfs.markRepetitions(children, [{ words: new Uint32Array(8) }, { words: grandparents }, { words: parents }], packed);
    assert.deepEqual(children, expectedWords);
  }
  assert.throws(() => bfs.prepareHistory({ '[]': 1 }), /歷史資料/);
  assert.throws(() => bfs.prepareHistory({ [engine.positionKey(engine.createGame(3))]: 0 }), /歷史資料/);
});

test('packed history distinguishes all three words and preserves unsigned board bits', () => {
  const game = engine.createGame(4);
  game.board = Array.from({ length: 4 }, () => Array(4).fill(null));
  game.board[0][3] = { side: 'left', type: 'leader' };
  game.board[1][0] = { side: 'left', type: 'gold' };
  game.board[3][2] = { side: 'right', type: 'leader' };
  game.board[3][3] = { side: 'right', type: 'gold' };
  game.reserves.left = ['whale', 'whale'];
  game.reserves.right = ['dolphin', 'dolphin'];
  game.turn = 'right';
  game.pending = 'left';
  const original = codec.encodePosition(game);
  assert.ok(original[1] >= 0x80000000);
  const history = bfs.prepareHistory({ [engine.positionKey(game)]: 2 });
  function marked(position) {
    const child = new Uint32Array(8);
    child.set(codec.encodePosition(position));
    child[7] = 1;
    bfs.markRepetitions(child, [{ words: new Uint32Array(8) }], history);
    return (child[3] >>> 11) & 7;
  }
  assert.equal(marked(game), 4);
  const differentState = structuredClone(game);
  differentState.pending = null;
  assert.equal(marked(differentState), 0);
  const differentSecondWord = structuredClone(game);
  differentSecondWord.board[2][0] = differentSecondWord.board[3][3];
  differentSecondWord.board[3][3] = null;
  assert.equal(marked(differentSecondWord), 0);
  const differentFirstWord = structuredClone(game);
  differentFirstWord.board[1][1] = differentFirstWord.board[1][0];
  differentFirstWord.board[1][0] = null;
  assert.equal(marked(differentFirstWord), 0);
});

test('terminal frontiers complete a 50-ply request without inventing extra nodes', async () => {
  const game = engine.createGame(3);
  game.board = Array.from({ length: 3 }, () => Array(4).fill(null));
  game.board[2][3] = { side: 'left', type: 'leader' };
  game.board[0][0] = { side: 'right', type: 'leader' };
  game.pending = 'right';
  game.history = { [engine.positionKey(game)]: 1 };
  const gpu = driver();
  const count = cpu.actions(game).length;
  const result = await finish(game, 50, count, gpu);
  assert.equal(result.status, 'complete');
  assert.equal(result.depth, 50);
  assert.equal(result.nodes, count);
  assert.equal(gpu.expansions, 1);
  assert.equal(JSON.stringify(result.scores), JSON.stringify(expected(game, 50).scores));
});

test('BFS draws from existing history, stops on undefined no-moves and reports failures', async () => {
  const game = engine.createGame(3);
  const action = cpu.actions(game)[0];
  const child = structuredClone(game);
  engine.move(child, action.fromRow, action.fromCol, action.row, action.col);
  game.history[engine.positionKey(child)] = 2;
  const actual = await finish(game, 3);
  assert.equal(JSON.stringify(actual.scores), JSON.stringify(expected(game, 3).scores));
  const gpu = driver();
  gpu.plan = async () => { throw new Error('GPU 中斷'); };
  await assert.rejects(finish(game, 2, 30000, gpu), /GPU 中斷/);
  assert.equal(gpu.active.size, 0);
  const blocked = driver(); blocked.plan = async () => ({ blocked: true });
  assert.equal((await finish(game, 2, 30000, blocked)).status, 'no-moves');
  for (const depth of [0, 51, 1.5]) await assert.rejects(finish(game, depth), /1 至 50/);
  for (const limit of [0, -1, 1.5, NaN]) await assert.rejects(finish(game, 2, limit), /節點上限/);
});