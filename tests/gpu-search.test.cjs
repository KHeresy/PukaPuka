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
  const records = new WeakMap();
  let expansions = 0, stagingBytes = 0, peakGpuBytes = 0, historyWords = null, rootBytes = 0, cursorBytes = 0;
  let readbackBytes = 0, uploadBytes = 0;
  const allocatedBytes = () => 64 + stagingBytes + (historyWords?.byteLength || 0) + rootBytes + cursorBytes +
    Array.from(active).reduce((sum, value) => sum + records.get(value).words.byteLength + (records.get(value).counts?.length || 0) * 4, 0);
  function layer(words) {
    const result = { count: words.length / 8 };
    records.set(result, { words }); active.add(result); return result;
  }
  return {
    layerCapacity, memoryBudgetBytes, active,
    get allocatedBytes() { return allocatedBytes(); },
    get peakGpuBytes() { return peakGpuBytes; },
    get transfers() { return { readbackBytes, uploadBytes }; },
    setupBytes(historyBytes, rootActions) {
      return allocatedBytes() + 32 + historyBytes + rootActions * 8 + Math.max(0, Math.max(12, rootActions * 8) - stagingBytes);
    },
    async prepare(words, rootActions) {
      historyWords = words; rootBytes = rootActions * 8;
      stagingBytes = Math.max(stagingBytes, 12, rootBytes);
      peakGpuBytes = allocatedBytes(); readbackBytes = 0; uploadBytes = words.byteLength;
    },
    requiredBytes(parent, nextNodes) {
      return context.PukaGpuBfs.estimatePeakBytes(allocatedBytes(), cursorBytes, parent.count, nextNodes);
    },
    get expansions() { return expansions; },
    async upload(words) {
      uploadBytes += words.byteLength;
      const value = layer(words); peakGpuBytes = Math.max(peakGpuBytes, allocatedBytes()); return value;
    },
    async plan(parent) {
      peakGpuBytes = Math.max(peakGpuBytes, this.requiredBytes(parent));
      parent = records.get(parent);
      const games = [], actions = [];
      let total = 0, blocked = false;
      for (let i = 0; i < parent.words.length; i += 8) {
        const game = codec.decodePosition(parent.words.slice(i, i + 4)).game;
        const next = cpu.actions(game);
        if (!game.result && !next.length) blocked = true;
        games.push(game); actions.push(next); total += next.length;
      }
      parent.counts = actions.map(list => list.length);
      readbackBytes += 12; uploadBytes += Math.ceil(Math.log2(parent.counts.length)) * 16;
      return { total, blocked, games, actions };
    },
    async expand(parent, plan, ply, side) {
      peakGpuBytes = Math.max(peakGpuBytes, this.requiredBytes(parent, plan.total));
      cursorBytes = Math.max(cursorBytes, plan.total * 4); uploadBytes += 16;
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
    async markRepetitions(layers) {
      const words = records.get(layers.at(-1)).words;
      const ancestors = layers.slice(0, -1).map(value => records.get(value).words);
      for (let offset = 0; offset < words.length; offset += 8) {
        if (!words[offset + 7]) continue;
        const matches = (other, index) => [0, 1, 2].every(word => other[index + word] === words[offset + word]);
        let count = 1;
        for (let index = 0; index < historyWords.length; index += 4) {
          if (historyWords[index + 3] && matches(historyWords, index)) count += historyWords[index + 3];
        }
        let parent = words[offset + 4];
        for (let level = ancestors.length - 1; level > 0 && count < 3; level--) {
          if (matches(ancestors[level], parent * 8)) count++;
          parent = ancestors[level][parent * 8 + 4];
        }
        if (count >= 3) { words[offset + 3] = 1 | (3 << 9) | (4 << 11); words[offset + 6] = 0; }
        words[offset + 7] = 0;
      }
    },
    async reduce(layers, side) {
      let scores = Array.from(records.get(layers.at(-1)).words, (word, index) => index % 8 === 6 ? word | 0 : null).filter(value => value !== null);
      for (let level = layers.length - 2; level > 0; level--) {
        const parent = records.get(layers[level]);
        let cursor = 0;
        scores = parent.counts.map((count, index) => {
          const children = scores.slice(cursor, cursor + count);
          cursor += count;
          if (!count) return parent.words[index * 8 + 6] | 0;
          return ((parent.words[index * 8 + 2] >>> 12) & 1) === Number(side === 'right') ? Math.max(...children) : Math.min(...children);
        });
      }
      readbackBytes += scores.length * 8; uploadBytes += 16;
      return Uint32Array.from(scores.flatMap((score, index) => [records.get(layers[1]).words[index * 8 + 5], score]));
    },
    async inspect(value) { return records.get(value).words.slice(); },
    releaseSearch() { historyWords = null; rootBytes = 0; cursorBytes = 0; },
    release(value) { assert.ok(active.delete(value)); }
  };
}

test('history validation, saturation and exact collision resolution', () => {
  const game = engine.createGame(3), key = engine.positionKey(game);
  for (const count of [0, 1, 2, 3, 100]) {
    const table = bfs.historyTable({ [key]: count }).words;
    assert.equal(Array.from(table).filter((value, index) => index % 4 === 3).reduce((a, b) => a + b, 0), Math.min(count, 3));
  }
  for (const count of [-1, 0.5, NaN, '2', Number.MAX_SAFE_INTEGER + 1]) assert.throws(() => bfs.historyTable({ [key]: count }));
  for (const history of [null, [], { bad: 1 }, { '[[],[],[],"left",null]': 1 }]) assert.throws(() => bfs.historyTable(history));
  assert.equal(bfs.historyTable({ [key]: 1 }, 31).words, null);
  const positions = [];
  for (const rows of [3, 4]) {
    const base = engine.createGame(rows);
    positions.push(base);
    for (const action of cpu.actions(base)) {
      const next = structuredClone(base);
      engine.move(next, action.fromRow, action.fromCol, action.row, action.col);
      positions.push(next);
    }
  }
  let pair;
  for (let i = 0; i < positions.length && !pair; i++) for (let j = i + 1; j < positions.length; j++) {
    if (bfs.historyHash(codec.encodePosition(positions[i])) % 4 === bfs.historyHash(codec.encodePosition(positions[j])) % 4) {
      pair = [positions[i], positions[j]]; break;
    }
  }
  assert.ok(pair, 'fixture must contain an actual hash collision');
  const table = bfs.historyTable(Object.fromEntries(pair.map((position, i) => [engine.positionKey(position), i + 1]))).words;
  for (let i = 0; i < pair.length; i++) {
    const position = codec.encodePosition(pair[i]);
    const index = Array.from({ length: table.length / 4 }, (_, slot) => slot * 4)
      .find(index => [0, 1, 2].every(word => table[index + word] === position[word]));
    assert.equal(table[index + 3], i + 1);
  }
});

test('compact results reject missing, duplicate and unexpected root actions and release on failure/cancellation', async () => {
  const game = engine.createGame(3);
  for (const mutate of [words => words.slice(2), words => { words[2] = words[0]; return words; },
    words => { words[0] = 0xffffffff; return words; }]) {
    const gpu = driver(), reduce = gpu.reduce.bind(gpu);
    gpu.reduce = async (...args) => mutate(await reduce(...args));
    await assert.rejects(finish(game, 1, 30000, gpu), /GPU BFS/);
    assert.equal(gpu.active.size, 0);
    assert.equal(gpu.allocatedBytes, 96);
  }
  for (const method of ['prepare', 'upload', 'plan', 'expand', 'markRepetitions', 'reduce']) {
    const gpu = driver(), original = gpu[method].bind(gpu);
    gpu[method] = async (...args) => {
      if (method === 'prepare') await original(...args);
      throw new Error('injected failure');
    };
    await assert.rejects(finish(game, 1, 30000, gpu), /injected failure/);
    assert.equal(gpu.active.size, 0);
    assert.ok(gpu.allocatedBytes <= 96);
  }
  const gpu = driver(), iterator = bfs.search(game, 4, 30000, gpu);
  await iterator.next(); await iterator.return();
  assert.equal(gpu.active.size, 0);
  assert.equal(gpu.allocatedBytes, 96);
});

test('production readback has no frontier-size term and overflow preserves capacity stop', async () => {
  for (const depth of [1, 2, 3, 4]) {
    const game = engine.createGame(3), result = await finish(game, depth);
    assert.equal(result.readbackBytes, 12 * depth + 8 * cpu.actions(game).length * depth);
  }
  const gpu = driver(); gpu.plan = async () => ({ total: 0xffffffff, overflow: true, blocked: false });
  const stopped = await finish(engine.createGame(3), 1, Number.MAX_SAFE_INTEGER, gpu);
  assert.equal(stopped.status, 'capacity'); assert.equal(stopped.overflow, true); assert.equal(stopped.depth, 0);
});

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

test('history table preserves exact packed identity for both sizes, reserves and pending charges', () => {
  for (const rows of [3, 4]) {
    const game = engine.createGame(rows);
    for (let turn = 0; turn < 50 && !game.result; turn++) {
      const position = codec.encodePosition(game);
      const table = bfs.historyTable({ [engine.positionKey(game)]: 2 }).words;
      const offset = (bfs.historyHash(position) % (table.length / 4)) * 4;
      assert.deepEqual(Array.from(table.slice(offset, offset + 4)), [...position.slice(0, 3), 2]);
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
  assert.equal(gpu.estimatePeakBytes(1000, 128, 8, 100), 4472);
  assert.deepEqual(Array.from(gpu.workgroupCounts(65, 1)), [1, 2]);
  assert.deepEqual(Array.from(gpu.workgroupCounts(4194241, 65535)), [65535, 2]);
  const game = engine.createGame(3);
  const setupStop = await finish(game, 2, 1000, driver(1000, 191));
  assert.equal(setupStop.status, 'memory');
  assert.equal(setupStop.phase, 'setup');
  assert.equal(setupStop.requiredGpuBytes, 192);
  const planStop = await finish(game, 2, 1000, driver(1000, 199));
  assert.equal(planStop.status, 'memory');
  assert.equal(planStop.phase, 'plan');
  assert.equal(planStop.requiredGpuBytes, 200);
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

test('resident repetition orchestration includes history and ancestors but not sibling paths', async () => {
  const game = engine.createGame(3);
  const position = codec.encodePosition(game);
  const root = new Uint32Array(8); root.set(position);
  const ancestor = new Uint32Array(16);
  ancestor.set(position); ancestor.set(position, 8);
  const child = new Uint32Array(8); child.set(position);
  child[4] = 0; child[7] = 1;
  async function mark(words, ancestors, history) {
    const gpu = driver();
    await gpu.prepare(bfs.historyTable(history).words, 1);
    const layers = await Promise.all([...ancestors, words].map(value => gpu.upload(value)));
    assert.ok(layers.every(value => !('words' in value)));
    await gpu.markRepetitions(layers);
    const result = await gpu.inspect(layers.at(-1));
    layers.forEach(value => gpu.release(value)); gpu.releaseSearch();
    return result;
  }
  const draw = await mark(child, [root, ancestor], { [engine.positionKey(game)]: 1 });
  assert.equal((draw[3] >>> 9) & 3, 3);
  assert.equal(draw[6], 0);
  const sibling = new Uint32Array(8); sibling.set(position); sibling[7] = 1;
  const unchanged = await mark(sibling, [root, ancestor], {});
  assert.equal((unchanged[3] >>> 9) & 3, 0, 'only one matching ancestor, not both siblings');
  const safe = new Uint32Array(8); safe.set(position); safe[3] = 1 | (1 << 9) | (3 << 11); safe[6] = 99999; safe[7] = 1;
  const safeDraw = await mark(safe, [root], { [engine.positionKey(game)]: 2 });
  assert.equal(safeDraw[3], 1 | (3 << 9) | (4 << 11));
  assert.equal(safeDraw[6], 0);
});

test('resident repetition follows alternating ancestors and excludes the root', async () => {
  const game = engine.createGame(3);
  const position = codec.encodePosition(game);
  const make = opponent => {
    const words = new Uint32Array(8);
    words.set(position); words[2] ^= opponent ? 4096 : 0;
    return words;
  };
  const ancestors = [make(false), make(true), make(false), make(true), make(false), make(true)];
  async function mark(layers) {
    const gpu = driver();
    await gpu.prepare(bfs.historyTable({}).words, 1);
    const child = make(false); child[7] = 1;
    const uploaded = await Promise.all([...layers, child].map(value => gpu.upload(value.slice())));
    await gpu.markRepetitions(uploaded);
    const result = await gpu.inspect(uploaded.at(-1));
    uploaded.forEach(value => gpu.release(value)); gpu.releaseSearch();
    return result;
  }
  assert.equal((await mark(ancestors))[3], 1 | (3 << 9) | (4 << 11));
  assert.equal((await mark(ancestors.slice(0, 4)))[3], 1, 'root is not counted again');
});

test('resident history compares full position words against string history', async () => {
  for (const rows of [3, 4]) {
    const game = engine.createGame(rows), positions = [];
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
    const grandparents = new Uint32Array(positions.length * 8);
    const parents = new Uint32Array(positions.length * 8);
    const children = new Uint32Array(positions.length * 8);
    positions.forEach((position, index) => {
      grandparents.set(positions[(index + 1) % positions.length].words, index * 8);
      parents.set(position.words, index * 8); parents[index * 8 + 2] ^= 4096;
      parents[index * 8 + 4] = index;
      children.set(position.words, index * 8); children[index * 8 + 4] = index;
      children[index * 8 + 6] = 123; children[index * 8 + 7] = index % 7 === 0 ? 0 : 1;
    });
    const gpu = driver();
    await gpu.prepare(bfs.historyTable(history).words, 1);
    const layers = await Promise.all([new Uint32Array(8), grandparents, parents, children].map(words => gpu.upload(words)));
    await gpu.markRepetitions(layers);
    const actual = await gpu.inspect(layers.at(-1));
    positions.forEach((position, index) => {
      const offset = index * 8;
      const matches = positions[(index + 1) % positions.length].key === position.key;
      const draw = index % 7 !== 0 && (history[position.key] || 0) + 1 + Number(matches) >= 3;
      assert.equal(actual[offset + 3], draw ? 1 | (3 << 9) | (4 << 11) : position.words[3]);
      assert.equal(actual[offset + 6], draw ? 0 : 123);
      assert.equal(actual[offset + 7], 0);
    });
    layers.forEach(layer => gpu.release(layer)); gpu.releaseSearch();
  }
});

test('resident history distinguishes all words including unsigned board bits', async () => {
  const game = engine.createGame(4);
  game.board = Array.from({ length: 4 }, () => Array(4).fill(null));
  game.board[0][3] = { side: 'left', type: 'leader' };
  game.board[1][0] = { side: 'left', type: 'gold' };
  game.board[3][2] = { side: 'right', type: 'leader' };
  game.board[3][3] = { side: 'right', type: 'gold' };
  game.reserves.left = ['whale', 'whale']; game.reserves.right = ['dolphin', 'dolphin'];
  game.turn = 'right'; game.pending = 'left';
  assert.ok(codec.encodePosition(game)[1] >= 0x80000000);
  const state = structuredClone(game); state.pending = null;
  const second = structuredClone(game); second.board[2][0] = second.board[3][3]; second.board[3][3] = null;
  const first = structuredClone(game); first.board[1][1] = first.board[1][0]; first.board[1][0] = null;
  const children = new Uint32Array(4 * 8);
  [game, state, second, first].forEach((value, index) => {
    children.set(codec.encodePosition(value), index * 8); children[index * 8 + 7] = 1;
  });
  const gpu = driver();
  await gpu.prepare(bfs.historyTable({ [engine.positionKey(game)]: 2 }).words, 1);
  const root = await gpu.upload(new Uint32Array(8)), child = await gpu.upload(children);
  await gpu.markRepetitions([root, child]);
  const actual = await gpu.inspect(child);
  assert.deepEqual([0, 1, 2, 3].map(index => (actual[index * 8 + 3] >>> 11) & 7), [4, 0, 0, 0]);
  gpu.release(child); gpu.release(root); gpu.releaseSearch();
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