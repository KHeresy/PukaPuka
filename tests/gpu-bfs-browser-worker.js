importScripts('../game-engine.js', '../position-codec.js', '../simulation-search.js', '../gpu-evaluator.js', '../gpu-bfs.js', '../gpu-search.js');

self.onmessage = async () => {
  let gpu;
  const nativeGpu = navigator.gpu;
  let diagnostic = false, copiedBytes = 0, mappedBytes = 0, writes = [];
  Object.defineProperty(navigator, 'gpu', { configurable: true, value: {
    async requestAdapter() {
      const adapter = await nativeGpu.requestAdapter();
      if (!adapter) return null;
      return { limits: adapter.limits, async requestDevice(options) {
        const device = await adapter.requestDevice(options);
        const queue = new Proxy(device.queue, { get(target, property) {
          if (property === 'writeBuffer') return (buffer, offset, data, ...rest) => {
            writes.push({ bytes: data.byteLength, usage: buffer.usage });
            return target.writeBuffer(buffer, offset, data, ...rest);
          };
          const value = Reflect.get(target, property, target);
          return typeof value === 'function' ? value.bind(target) : value;
        } });
        return new Proxy(device, { get(target, property) {
          if (property === 'queue') return queue;
          if (property === 'createBuffer') return options => {
            const buffer = target.createBuffer(options), map = buffer.mapAsync.bind(buffer);
            Object.defineProperty(buffer, 'mapAsync', { value(mode, offset = 0, size = buffer.size - offset) {
              if (!diagnostic) mappedBytes += size;
              return map(mode, offset, size);
            } });
            return buffer;
          };
          if (property === 'createCommandEncoder') return () => {
            const encoder = target.createCommandEncoder();
            return new Proxy(encoder, { get(target, property) {
              if (property === 'copyBufferToBuffer') return (source, from, destination, to, size) => {
                if (!diagnostic && (destination.usage & GPUBufferUsage.MAP_READ)) copiedBytes += size;
                return target.copyBufferToBuffer(source, from, destination, to, size);
              };
              const value = Reflect.get(target, property, target);
              return typeof value === 'function' ? value.bind(target) : value;
            } });
          };
          const value = Reflect.get(target, property, target);
          return typeof value === 'function' ? value.bind(target) : value;
        } });
      } };
    }
  } });
  try {
    const setupStart = performance.now();
    gpu = await PukaGpuBfs.create();
    const setupMs = performance.now() - setupStart;
    const inspect = gpu.inspect.bind(gpu);
    gpu.inspect = async (...args) => {
      diagnostic = true;
      try { return await inspect(...args); }
      finally { diagnostic = false; }
    };
    let checkedChildren = 0, checkedLayers = 0;
    const expand = gpu.expand.bind(gpu);
    gpu.expand = async (parent, plan, ply, side) => {
      const child = await expand(parent, plan, ply, side);
      const parentWords = await gpu.inspect(parent), childWords = await gpu.inspect(child);
      const expected = new Map();
      for (let index = 0; index < parent.count; index++) {
        const game = PukaPosition.decodePosition(parentWords.slice(index * 8, index * 8 + 4)).game;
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
      for (let offset = 0; offset < childWords.length; offset += 8) {
        const key = `${childWords[offset + 4]}:${childWords[offset + 5]}`;
        const reference = expected.get(key);
        const actual = Array.from(childWords.slice(offset, offset + 4));
        if (!reference || JSON.stringify(actual) !== JSON.stringify(reference.position) || (childWords[offset + 6] | 0) !== reference.score) {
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
      copiedBytes = 0; mappedBytes = 0; writes = [];
      const before = JSON.stringify(game);
      const iterator = PukaGpuSearch.search(game, depth, limit, gpu);
      let completedDepths = 0;
      let step; do { step = await iterator.next(); if (!step.done) completedDepths++; } while (!step.done);
      const result = step.value;
      if (result.depth && (copiedBytes !== result.readbackBytes || mappedBytes !== copiedBytes ||
          writes.reduce((sum, write) => sum + write.bytes, 0) !== result.uploadBytes ||
          writes.filter(write => !(write.usage & GPUBufferUsage.UNIFORM)).length !== 2)) {
        throw new Error('Actual GPU transfers differ from compact-readback/root-history-only uploads');
      }
      if (result.depth && result.readbackBytes > 12 * (completedDepths + 1) + 8 * PukaSearch.actions(game).length * completedDepths) {
        throw new Error('GPU readback scales with frontier size');
      }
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
    const openingPosition = PukaPosition.encodePosition(PukaGame.createGame(3));
    const opposite = PukaGame.createGame(3); opposite.turn = 'right'; opposite.history = {};
    const oppositePosition = PukaPosition.encodePosition(opposite);
    if (PukaGpuSearch.historyHash(openingPosition) % 4 !== PukaGpuSearch.historyHash(oppositePosition) % 4) {
      throw new Error('History collision fixture does not collide');
    }
    function node(position, parent = 0, repetition = 1, result = position[3]) {
      const words = new Uint32Array(8); words.set(position);
      words[3] = result; words[4] = parent; words[6] = 123; words[7] = repetition;
      return words;
    }
    async function rawRepetition(history, ancestorWords, children, draws) {
      const layers = [];
      try {
        await gpu.prepare(PukaGpuSearch.historyTable(history).words, 1);
        const root = await gpu.upload(node(openingPosition)); layers.push(root);
        const plan = await gpu.plan(root);
        const scratch = await expand(root, plan, 1, 'left'); gpu.release(scratch);
        if (ancestorWords) layers.push(await gpu.upload(ancestorWords));
        const child = await gpu.upload(Uint32Array.from(children.flatMap(words => Array.from(words)))); layers.push(child);
        await gpu.markRepetitions(layers);
        const actual = await gpu.inspect(child);
        for (let index = 0; index < children.length; index++) {
          const offset = index * 8;
          const expectedResult = draws[index] ? 1 | (3 << 9) | (4 << 11) : children[index][3];
          if (actual[offset + 3] !== expectedResult || actual[offset + 6] !== (draws[index] ? 0 : 123) ||
              actual[offset + 4] !== children[index][4] || actual[offset + 7] !== 0) {
            throw new Error('GPU exact history/path/terminal repetition mismatch');
          }
        }
      } finally { layers.forEach(layer => gpu.release(layer)); gpu.releaseSearch(); }
    }
    const openingKey = PukaGame.positionKey(PukaGame.createGame(3));
    for (const count of [0, 1, 2, 3]) {
      await rawRepetition({ [openingKey]: count }, null,
        [node(openingPosition), node(openingPosition, 0, 1, 1 | (1 << 9) | (3 << 11)),
          node(openingPosition, 0, 0, 1 | (1 << 9) | (1 << 11))], [count >= 2, count >= 2, false]);
    }
    await rawRepetition({ [openingKey]: 2, [PukaGame.positionKey(opposite)]: 1 }, null,
      [node(openingPosition), node(oppositePosition)], [true, false]);
    const ancestors = Uint32Array.from([...node(openingPosition), ...node(oppositePosition)]);
    await rawRepetition({}, ancestors, [node(openingPosition, 0), node(openingPosition, 1)], [false, false]);
    await rawRepetition({ [openingKey]: 1 }, ancestors, [node(openingPosition, 0), node(openingPosition, 1)], [true, false]);
    checks.push({ name: 'exact-history-collision-counts-and-paths', status: 'complete' });
    const scanAdapter = await nativeGpu.requestAdapter(), scanDevice = await scanAdapter.requestDevice();
    const scanBuffers = [];
    try {
      const module = scanDevice.createShaderModule({ code: PukaGpuBfs.shader });
      const scan = await scanDevice.createComputePipelineAsync({ layout: 'auto', compute: { module, entryPoint: 'scan' } });
      const summarize = await scanDevice.createComputePipelineAsync({ layout: 'auto', compute: { module, entryPoint: 'summarize' } });
      function make(words, usage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC) {
        const buffer = scanDevice.createBuffer({ size: words.byteLength, usage }); scanBuffers.push(buffer);
        if (!(usage & GPUBufferUsage.MAP_READ)) scanDevice.queue.writeBuffer(buffer, 0, words);
        return buffer;
      }
      const prefix = make(new Uint32Array([0xfffffffe, 5])), output = make(new Uint32Array(2));
      const uniform = make(new Uint32Array([1, 0, 0, 0]), GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
      const summary = make(new Uint32Array([0, 1, 0]));
      const staging = make(new Uint32Array(3), GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ);
      await PukaGpuEvaluator.scoped(scanDevice, () => {
        const encoder = scanDevice.createCommandEncoder();
        for (const [pipeline, entries] of [[scan, [[2, output], [3, prefix], [4, uniform]]],
          [summarize, [[3, output], [7, summary]]]]) {
          const pass = encoder.beginComputePass(); pass.setPipeline(pipeline);
          pass.setBindGroup(0, scanDevice.createBindGroup({ layout: pipeline.getBindGroupLayout(0),
            entries: entries.map(([binding, buffer]) => ({ binding, resource: { buffer } })) }));
          pass.dispatchWorkgroups(1); pass.end();
        }
        encoder.copyBufferToBuffer(summary, 0, staging, 0, 12); scanDevice.queue.submit([encoder.finish()]);
      });
      await staging.mapAsync(GPUMapMode.READ);
      try {
        const actual = new Uint32Array(staging.getMappedRange());
        if (actual[0] !== 0xffffffff || actual[1] !== 1 || actual[2] !== 1) throw new Error('GPU saturating scan/summary failed');
      } finally { staging.unmap(); }
    } finally { scanBuffers.forEach(buffer => buffer.destroy()); scanDevice.destroy(); }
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
    const depthTenStart = performance.now();
    const depthTen = await run(PukaGame.createGame(3), 10, 10000000, false);
    const depthTenMs = performance.now() - depthTenStart;
    if (depthTen.depth && JSON.stringify(depthTen.scores) !== JSON.stringify(cpuResult(PukaGame.createGame(3), depthTen.depth).scores)) {
      throw new Error('Depth-10 request differs at its completed depth');
    }
    gpu.destroy();
    gpu = await PukaGpuBfs.create(1);
    const memoryStopped = await run(PukaGame.createGame(4), 7, 10000000, false);
    if (memoryStopped.status !== 'memory' || memoryStopped.requiredGpuBytes <= memoryStopped.memoryBudgetBytes ||
        memoryStopped.peakGpuBytes > memoryStopped.memoryBudgetBytes) throw new Error('Real GPU buffer budget was not enforced');
    gpu.destroy();
    const instrumentedGpu = navigator.gpu;
    Object.defineProperty(navigator, 'gpu', { configurable: true, value: {
      async requestAdapter() {
        const adapter = await instrumentedGpu.requestAdapter();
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
    const history = {};
    for (const action of PukaSearch.actions(opening)) {
      const game = structuredClone(opening);
      const valid = action.kind === 'move'
        ? PukaGame.move(game, action.fromRow, action.fromCol, action.row, action.col)
        : PukaGame.drop(game, action.index, action.row, action.col);
      if (!valid) throw new Error('2D repetition reference move failed');
      history[PukaGame.positionKey(game)] = 2;
    }
    await gpu.prepare(PukaGpuSearch.historyTable(history).words, 129);
    const parent = await gpu.upload(repeated);
    const plan = await gpu.plan(parent);
    const prefix = await gpu.inspect(parent, true);
    if (plan.total !== 516 || prefix.some((value, i) => value !== (i + 1) * 4)) throw new Error('2D count/scan indexing failed');
    const child = await gpu.expand(parent, plan, 1, 'left');
    const childWords = await gpu.inspect(child);
    for (let i = 0; i < 516; i++) {
      if (childWords[i * 8 + 4] !== Math.floor(i / 4)) throw new Error('2D expansion indexing failed');
    }
    const reduced = await gpu.reduce([null, parent, child], 'left');
    if (reduced.some((value, i) => i % 2 && (value | 0) !== cpuResult(opening, 1).scores[0].score)) throw new Error('2D reduction indexing failed');
    await gpu.markRepetitions([parent, child]);
    const drawn = await gpu.inspect(child);
    for (let i = 0; i < 516; i++) {
      if (drawn[i * 8 + 3] !== (1 | (3 << 9) | (4 << 11)) || drawn[i * 8 + 6] !== 0 || drawn[i * 8 + 7] !== 0) {
        throw new Error('2D repetition marking failed');
      }
    }
    const drawnReduced = await gpu.reduce([null, parent, child], 'left');
    if (drawnReduced.some((value, i) => i % 2 && value !== 0)) throw new Error('2D repetition reduction failed');
    const drawPlan = await gpu.plan(child);
    if (drawPlan.total !== 0 || drawPlan.blocked) throw new Error('2D repetition results not terminal');
    gpu.release(child); gpu.release(parent);
    gpu.releaseSearch();
    self.postMessage({ report: { setupMs, checkedChildren, checkedLayers, fixtures,
      checks: checks.map(({ name, depth, nodes, status }) => ({ name, depth, nodes, status })), timings, deepTimings,
      depthTen: { requestedDepth: 10, completedDepth: depthTen.depth, status: depthTen.status, nodes: depthTen.nodes,
        setupMs, gpuMs: depthTenMs, peakGpuBytes: depthTen.peakGpuBytes, readbackBytes: depthTen.readbackBytes,
        uploadBytes: depthTen.uploadBytes, memoryBudgetBytes: depthTen.memoryBudgetBytes },
      memoryStop: { depth: memoryStopped.depth, nextDepth: memoryStopped.nextDepth, nodes: memoryStopped.nodes,
        nextLayerNodes: memoryStopped.nextLayerNodes, requiredMiB: memoryStopped.requiredGpuBytes / 1024 / 1024 },
      twoDimensionalDispatch: { parents: 129, children: 516 } } });
  } catch (error) { self.postMessage({ error: error.message }); }
  finally { gpu?.destroy(); delete navigator.gpu; }
};