importScripts('../game-engine.js', '../position-codec.js', '../simulation-search.js', '../gpu-evaluator.js', '../gpu-bfs.js', '../gpu-search.js');

self.onmessage = async () => {
  let gpu;
  try {
    const setupStart = performance.now();
    gpu = await PukaGpuBfs.create();
    const setupMs = performance.now() - setupStart;
    let checkedChildren = 0, checkedLayers = 0;
    const expand = gpu.expand.bind(gpu);
    gpu.expand = async (parent, plan, ply, side) => {
      const child = await expand(parent, plan, ply, side);
      const expected = new Map();
      for (let index = 0; index < parent.words.length / 8; index++) {
        const game = PukaPosition.decodePosition(parent.words.slice(index * 8, index * 8 + 4)).game;
        for (const action of PukaSearch.actions(game)) {
          const valid = action.kind === 'move'
            ? PukaGame.move(game, action.fromRow, action.fromCol, action.row, action.col)
            : PukaGame.drop(game, action.index, action.row, action.col);
          if (!valid) throw new Error('CPU reference move failed');
          const position = Array.from(PukaPosition.encodePosition(game));
          const score = game.result ? (game.result.winner === side ? 1 : -1) * (100000 - ply) : PukaSearch.evaluate(game, side);
          expected.set(`${index}:${PukaGpuSearch.actionCode(action)}`, { position, score });
          PukaGame.undo(game);
        }
      }
      for (let offset = 0; offset < child.words.length; offset += 8) {
        const key = `${child.words[offset + 4]}:${child.words[offset + 5]}`;
        const reference = expected.get(key);
        const actual = Array.from(child.words.slice(offset, offset + 4));
        if (!reference || JSON.stringify(actual) !== JSON.stringify(reference.position) || (child.words[offset + 6] | 0) !== reference.score) {
          throw new Error(`GPU child mismatch at ply ${ply}, ${key}: ${JSON.stringify({ actual, reference })}`);
        }
        expected.delete(key);
        checkedChildren++;
      }
      if (expected.size) throw new Error(`GPU omitted ${expected.size} legal moves`);
      checkedLayers++;
      return child;
    };
    function cpuResult(game, depth) {
      const iterator = PukaSearch.search(game, depth, 10000000);
      let step; do { step = iterator.next(); } while (!step.done);
      if (step.value.status !== 'complete' || step.value.depth !== depth) throw new Error('CPU reference did not complete the requested depth');
      return step.value;
    }
    async function run(game, depth, limit = 30000, verify = true) {
      const before = JSON.stringify(game);
      const iterator = PukaGpuSearch.search(game, depth, limit, gpu);
      let step; do { step = await iterator.next(); } while (!step.done);
      const result = step.value;
      if (before !== JSON.stringify(game)) throw new Error('GPU mutated the input game');
      if (verify && result.depth) {
        const reference = cpuResult(game, result.depth);
        if (JSON.stringify(result.scores) !== JSON.stringify(reference.scores)) throw new Error(`GPU minimax differs: ${JSON.stringify({ result, reference })}`);
      }
      return result;
    }
    function empty(rows = 3) {
      const game = PukaGame.createGame(rows);
      game.board = Array.from({ length: rows }, () => Array(4).fill(null));
      game.board[0][0] = { side: 'left', type: 'leader' };
      game.board[rows - 1][3] = { side: 'right', type: 'leader' };
      game.history = {};
      return game;
    }
    const checks = [];
    for (const rows of [3, 4]) {
      const result = await run(PukaGame.createGame(rows), 4);
      if (result.status !== 'complete' || result.depth !== 4) throw new Error('Opening did not complete four plies');
      checks.push({ name: `opening-${rows}`, depth: result.depth, nodes: result.nodes });
    }
    const reserves = empty();
    reserves.reserves.left = ['turtle', 'whale', 'dolphin', 'whale', 'dolphin', 'turtle'];
    checks.push({ name: 'all-reserves', ...(await run(reserves, 3)) });
    const tactical = empty(4);
    tactical.board[1][1] = { side: 'left', type: 'gold' };
    tactical.board[1][2] = { side: 'right', type: 'turtle' };
    tactical.board[2][1] = { side: 'left', type: 'dolphin' };
    tactical.board[2][2] = { side: 'right', type: 'whale' };
    tactical.turn = 'right';
    checks.push({ name: 'capture-promotion', ...(await run(tactical, 3)) });
    const charge = empty();
    charge.board[0][0] = null;
    charge.board[0][2] = { side: 'left', type: 'leader' };
    const safe = structuredClone(charge);
    PukaGame.move(safe, 0, 2, 0, 3);
    charge.history[PukaGame.positionKey(safe)] = 2;
    checks.push({ name: 'repetition-before-safe-charge', ...(await run(charge, 3)) });
    const pending = empty();
    pending.board[0][0] = null;
    pending.board[0][3] = { side: 'left', type: 'leader' };
    pending.board[1][3] = { side: 'right', type: 'dolphin' };
    pending.pending = 'left'; pending.turn = 'right';
    pending.reserves.right = ['whale'];
    checks.push({ name: 'pending-charge-capture-drop', ...(await run(pending, 3)) });
    const cycle = empty();
    cycle.history[PukaGame.positionKey(cycle)] = 2;
    checks.push({ name: 'path-repetition', ...(await run(cycle, 5)) });
    let seed = 0x12345678, fixtures = 0;
    const random = () => { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; return seed >>> 0; };
    for (const rows of [3, 4]) {
      let game = PukaGame.createGame(rows);
      for (let i = 0; i < 32; i++) {
        if (game.result) game = PukaGame.createGame(rows);
        const result = await run(game, 2);
        if (result.status !== 'complete') throw new Error('Seeded fixture did not complete');
        fixtures++;
        const actions = PukaSearch.actions(game);
        const action = actions[random() % actions.length];
        if (action.kind === 'move') PukaGame.move(game, action.fromRow, action.fromCol, action.row, action.col);
        else PukaGame.drop(game, action.index, action.row, action.col);
      }
    }
    const limited = await run(PukaGame.createGame(3), 50, 5);
    if (limited.status !== 'limit' || limited.depth !== 1 || limited.nodes !== 4) throw new Error('Node limit retained a partial layer');
    const originalCapacity = gpu.layerCapacity;
    gpu.layerCapacity = 6;
    const capped = await run(PukaGame.createGame(3), 50, Number.MAX_SAFE_INTEGER);
    gpu.layerCapacity = originalCapacity;
    if (capped.status !== 'capacity' || capped.depth !== 1) throw new Error('Memory capacity was not reported');
    const terminal = empty();
    terminal.result = { winner: null, reason: 'repetition' };
    if ((await run(terminal, 4)).status !== 'finished') throw new Error('Terminal game was searched');
    const forced = empty();
    forced.board[0][0] = { side: 'right', type: 'leader' };
    forced.board[2][3] = { side: 'left', type: 'leader' };
    forced.pending = 'right';
    const forcedResult = await run(forced, 50, PukaSearch.actions(forced).length);
    if (forcedResult.status !== 'complete' || forcedResult.depth !== 50) throw new Error('Terminal frontier did not complete 50 plies');
    checks.push({ name: 'terminal-frontier-50', ...forcedResult });
    gpu.expand = expand;
    const timings = [];
    for (const rows of [3, 4]) for (const depth of [3, 4, 5]) {
      const game = PukaGame.createGame(rows);
      let start = performance.now();
      const cpu = cpuResult(game, depth);
      const cpuMs = performance.now() - start;
      start = performance.now();
      const result = await run(game, depth, 30000, false);
      const gpuMs = performance.now() - start;
      if (result.depth === depth && JSON.stringify(result.scores) !== JSON.stringify(cpu.scores)) throw new Error('Timed GPU search differs from CPU');
      timings.push({ rows, requestedDepth: depth, completedDepth: result.depth, status: result.status, cpuMs,
        gpuMs, cpuNodes: cpu.nodes, gpuNodes: result.nodes });
    }
    const deepTimings = [];
    for (const rows of [3, 4]) for (const depth of [6, 7]) {
      const game = PukaGame.createGame(rows);
      let start = performance.now();
      const cpu = cpuResult(game, depth);
      const cpuMs = performance.now() - start;
      start = performance.now();
      const result = await run(game, depth, 10000000, false);
      const gpuMs = performance.now() - start;
      if (result.status !== 'complete' || result.depth !== depth) throw new Error(`Deep GPU search stopped: ${JSON.stringify(result)}`);
      if (JSON.stringify(result.scores) !== JSON.stringify(cpu.scores)) throw new Error('Deep GPU scores differ from CPU');
      if (result.peakGpuBytes > result.memoryBudgetBytes) throw new Error('GPU exceeded its buffer budget');
      deepTimings.push({ rows, depth, cpuMs, gpuMs, cpuNodes: cpu.nodes, gpuNodes: result.nodes,
        peakMiB: result.peakGpuBytes / 1024 / 1024, budgetMiB: result.memoryBudgetBytes / 1024 / 1024,
        layerCapacity: result.layerCapacity });
    }
    if (!deepTimings.some(result => result.gpuNodes > 262144)) throw new Error('Deep tests did not cross the old node cap');
    gpu.destroy();
    gpu = await PukaGpuBfs.create(1);
    const memoryStopped = await run(PukaGame.createGame(4), 7, 10000000, false);
    if (memoryStopped.status !== 'memory' || memoryStopped.requiredGpuBytes <= memoryStopped.memoryBudgetBytes ||
        memoryStopped.peakGpuBytes > memoryStopped.memoryBudgetBytes) throw new Error('Real GPU buffer budget was not enforced');
    gpu.destroy();
    const nativeGpu = navigator.gpu;
    Object.defineProperty(navigator, 'gpu', { configurable: true, value: {
      async requestAdapter() {
        const adapter = await nativeGpu.requestAdapter();
        return { limits: adapter.limits, async requestDevice(options) {
          const device = await adapter.requestDevice(options);
          return new Proxy(device, { get(target, property) {
            if (property === 'limits') return { maxBufferSize: device.limits.maxBufferSize,
              maxStorageBufferBindingSize: device.limits.maxStorageBufferBindingSize, maxComputeWorkgroupsPerDimension: 2 };
            const value = Reflect.get(target, property, target);
            return typeof value === 'function' ? value.bind(target) : value;
          } });
        } };
      }
    } });
    try { gpu = await PukaGpuBfs.create(); }
    finally { delete navigator.gpu; }
    const repeated = new Uint32Array(129 * 8);
    const opening = PukaGame.createGame(3);
    for (let i = 0; i < 129; i++) repeated.set(PukaPosition.encodePosition(opening), i * 8);
    const parent = await gpu.upload(repeated);
    const plan = await gpu.plan(parent);
    if (plan.total !== 516 || plan.prefix.some((value, i) => value !== (i + 1) * 4)) throw new Error('2D count/scan indexing failed');
    const child = await gpu.expand(parent, plan, 1, 'left');
    for (let i = 0; i < 516; i++) {
      if (child.words[i * 8 + 4] !== Math.floor(i / 4)) throw new Error('2D expansion indexing failed');
    }
    const reduced = await gpu.reduce([null, parent, child], 'left');
    if (reduced.some(value => value !== cpuResult(opening, 1).scores[0].score)) throw new Error('2D reduction indexing failed');
    await gpu.update(child, new Uint32Array());
    child.words[3] = 1 | (3 << 9) | (4 << 11);
    child.words[6] = 0;
    await gpu.update(child, new Uint32Array([0]));
    const oneDraw = await gpu.reduce([null, parent, child], 'left');
    const expectedFirst = Math.max(...Array.from({ length: 4 }, (_, index) => child.words[index * 8 + 6] | 0));
    if (oneDraw[0] !== expectedFirst || oneDraw.slice(1).some((value, index) => value !== reduced[index + 1])) {
      throw new Error('Single sparse draw update changed unrelated parents');
    }
    const drawIndices = Uint32Array.from({ length: 516 }, (_, index) => index);
    for (const index of drawIndices) {
      child.words[index * 8 + 3] = 1 | (3 << 9) | (4 << 11);
      child.words[index * 8 + 6] = 0;
    }
    await gpu.update(child, drawIndices);
    const drawn = await gpu.reduce([null, parent, child], 'left');
    if (drawn.some(value => value !== 0)) throw new Error('2D sparse draw update failed');
    const drawPlan = await gpu.plan(child);
    if (drawPlan.total !== 0 || drawPlan.blocked) throw new Error('Sparse draw results not terminal');
    gpu.release(child); gpu.release(parent);
    gpu.destroy();
    gpu = await PukaGpuBfs.create(1);
    const fallbackWords = new Uint32Array(8);
    fallbackWords.set(PukaPosition.encodePosition(opening));
    const fallbackLayer = await gpu.upload(fallbackWords);
    const filler = await gpu.upload(new Uint32Array((gpu.memoryBudgetBytes - gpu.allocatedBytes) / 4));
    fallbackLayer.words[3] = 1 | (3 << 9) | (4 << 11);
    fallbackLayer.words[6] = 0;
    await gpu.update(fallbackLayer, new Uint32Array([0]));
    gpu.release(filler);
    const fallbackPlan = await gpu.plan(fallbackLayer);
    if (fallbackPlan.total !== 0 || fallbackPlan.blocked || gpu.peakGpuBytes > gpu.memoryBudgetBytes) {
      throw new Error('Full-layer fallback failed under memory budget');
    }
    gpu.release(fallbackLayer);
    self.postMessage({ report: { setupMs, checkedChildren, checkedLayers, fixtures,
      checks: checks.map(({ name, depth, nodes, status }) => ({ name, depth, nodes, status })), timings, deepTimings,
      memoryStop: { depth: memoryStopped.depth, nextDepth: memoryStopped.nextDepth, nodes: memoryStopped.nodes,
        nextLayerNodes: memoryStopped.nextLayerNodes, requiredMiB: memoryStopped.requiredGpuBytes / 1024 / 1024 },
      twoDimensionalDispatch: { parents: 129, children: 516 } } });
  } catch (error) { self.postMessage({ error: error.message }); }
  finally { gpu?.destroy(); }
};