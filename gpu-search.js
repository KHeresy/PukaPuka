(() => {
  const stride = 8;
  const types = ['leader', 'whale', 'dolphin', 'turtle', 'gold'];
  const labels = ['"-"', ...['left', 'right'].flatMap(side => types.map(type => JSON.stringify(`${side}:${type}`)))];

  function positionKey(words, offset = 0) {
    const state = words[offset + 2];
    const rows = [];
    for (let row = 0; row < 3 + ((state >>> 15) & 1); row++) {
      const cells = [];
      for (let col = 0; col < 4; col++) {
        const cell = row * 4 + col;
        cells.push(labels[(words[offset + (cell >>> 3)] >>> ((cell & 7) * 4)) & 15]);
      }
      rows.push(`[${cells.join(',')}]`);
    }
    const reserves = [0, 1].map(side => {
      const pieces = [];
      for (const type of [1, 2, 0]) {
        const count = (state >>> ((side * 3 + type) * 2)) & 3;
        for (let i = 0; i < count; i++) pieces.push(JSON.stringify(types[type + 1]));
      }
      return `[${pieces.join(',')}]`;
    });
    const pending = (state >>> 13) & 3;
    return `[[${rows.join(',')}],${reserves[0]},${reserves[1]},"${state & 4096 ? 'right' : 'left'}",${pending ? JSON.stringify(pending === 1 ? 'left' : 'right') : 'null'}]`;
  }

  function prepareHistory(history) {
    const packed = new Map();
    for (const [key, count] of Object.entries(history)) {
      const data = JSON.parse(key);
      if (!Array.isArray(data) || data.length !== 5 || !Array.isArray(data[0]) ||
          !Array.isArray(data[1]) || !Array.isArray(data[2]) || !Number.isSafeInteger(count) || count < 1) {
        throw new Error('重複局面歷史資料不正確。');
      }
      const game = {
        rows: data[0].length,
        board: data[0].map(row => {
          if (!Array.isArray(row)) throw new Error('重複局面歷史棋盤不正確。');
          return row.map(cell => {
            if (cell === '-') return null;
            if (typeof cell !== 'string') throw new Error('重複局面歷史棋子不正確。');
            const [side, type, extra] = cell.split(':');
            if (extra !== undefined) throw new Error('重複局面歷史棋子不正確。');
            return { side, type };
          });
        }),
        reserves: { left: data[1], right: data[2] }, turn: data[3], pending: data[4], result: null
      };
      const words = PukaPosition.encodePosition(game);
      if (positionKey(words) !== key) throw new Error('重複局面歷史鍵不是標準格式。');
      let first = packed.get(words[0]);
      if (!first) packed.set(words[0], first = new Map());
      let second = first.get(words[1]);
      if (!second) first.set(words[1], second = new Map());
      second.set(words[2], count);
    }
    return packed;
  }

  function actionCode(action) {
    const target = action.row * 4 + action.col;
    return action.kind === 'move'
      ? action.fromRow * 4 + action.fromCol + (target << 4)
      : 4096 + (types.indexOf(action.piece) << 8) + (target << 4);
  }

  function markRepetitions(words, layers, history) {
    const draws = [];
    for (let offset = 0; offset < words.length; offset += stride) {
      if (!words[offset + 7]) continue;
      let count = (history.get(words[offset])?.get(words[offset + 1])?.get(words[offset + 2]) || 0) + 1;
      let parent = words[offset + 4];
      // Turns alternate; the root occurrence is already in the real game's history.
      for (let level = layers.length - 1; level > 1 && count < 3; level -= 2) {
        parent = layers[level].words[parent * stride + 4];
        const ancestors = layers[level - 1].words;
        const index = parent * stride;
        if (ancestors[index] === words[offset] && ancestors[index + 1] === words[offset + 1] &&
            ancestors[index + 2] === words[offset + 2]) count++;
        parent = ancestors[index + 4];
      }
      if (count >= 3) {
        words[offset + 3] = 1 | (3 << 9) | (4 << 11);
        words[offset + 6] = 0;
        draws.push(offset / stride);
      }
      words[offset + 7] = 0;
    }
    return Uint32Array.from(draws);
  }

  async function* search(source, depth, maxNodes, gpu) {
    if (!Number.isInteger(depth) || depth < 1 || depth > 50) throw new RangeError('模擬步數必須為 1 至 50。');
    if (!Number.isSafeInteger(maxNodes) || maxNodes < 1) throw new RangeError('搜尋節點上限必須是安全的正整數。');
    let nodes = 0, completed = { depth: 0, scores: [] };
    if (source.result) return { status: 'finished', nodes, ...completed };
    const actions = PukaSearch.actions(source);
    if (!actions.length) return { status: 'no-moves', nodes, ...completed };
    const history = prepareHistory(source.history);
    const root = new Uint32Array(stride);
    root.set(PukaPosition.encodePosition(source));
    const layers = [await gpu.upload(root)];
    const memory = () => ({ memoryBudgetBytes: gpu.memoryBudgetBytes, gpuBytes: gpu.allocatedBytes,
      peakGpuBytes: gpu.peakGpuBytes, layerCapacity: gpu.layerCapacity });
    try {
      for (let ply = 1; ply <= depth; ply++) {
        const parent = layers.at(-1);
        const planningBytes = gpu.requiredBytes(parent);
        if (planningBytes > gpu.memoryBudgetBytes) return { status: 'memory', nodes, ...completed, ...memory(),
          nextDepth: ply, phase: 'plan', requiredGpuBytes: planningBytes };
        const plan = await gpu.plan(parent);
        if (plan.blocked) return { status: 'no-moves', nodes, ...completed, ...memory() };
        if (!plan.total) return { status: 'complete', nodes, ...completed, ...memory(), depth };
        const next = { nextDepth: ply, nextLayerNodes: plan.total, requiredNodes: nodes + plan.total,
          requiredGpuBytes: gpu.requiredBytes(parent, plan.total), overflow: plan.overflow === true };
        if (plan.total > maxNodes - nodes) return { status: 'limit', nodes, ...completed, ...memory(), ...next };
        if (plan.total > gpu.layerCapacity) return { status: 'capacity', nodes, ...completed, ...memory(), ...next };
        if (next.requiredGpuBytes > gpu.memoryBudgetBytes) return { status: 'memory', nodes, ...completed, ...memory(), ...next, phase: 'expand' };
        const child = await gpu.expand(parent, plan, ply, source.turn);
        layers.push(child);
        nodes += plan.total;
        const draws = markRepetitions(child.words, layers.slice(0, -1), history);
        await gpu.update(child, draws);
        const values = await gpu.reduce(layers, source.turn);
        const byAction = new Map();
        for (let i = 0; i < values.length; i++) byAction.set(layers[1].words[i * stride + 5], values[i]);
        const scores = actions.map(action => {
          const score = byAction.get(actionCode(action));
          if (!Number.isInteger(score)) throw new Error('GPU BFS 未回傳完整的根走法分數。');
          return { action, score };
        });
        scores.sort((a, b) => b.score - a.score);
        completed = { depth: ply, scores };
        yield { status: 'progress', nodes, ...completed, ...memory() };
      }
      return { status: 'complete', nodes, ...completed, ...memory() };
    } finally {
      for (const layer of layers) gpu.release(layer);
    }
  }

  globalThis.PukaGpuSearch = { search, positionKey, actionCode, prepareHistory, markRepetitions };
})();