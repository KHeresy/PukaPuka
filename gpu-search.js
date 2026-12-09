(() => {
  const types = ['leader', 'whale', 'dolphin', 'turtle', 'gold'];

  function historyHash(words, offset = 0) {
    let hash = 2166136261;
    for (let i = 0; i < 3; i++) hash = Math.imul(hash ^ words[offset + i], 16777619) >>> 0;
    return hash;
  }

  function historyTable(history, maxBytes = Number.MAX_SAFE_INTEGER) {
    if (!history || typeof history !== 'object' || Array.isArray(history)) throw new Error('重複局面歷史格式不正確。');
    const entries = Object.entries(history);
    let capacity = 2;
    while (capacity < entries.length * 2) capacity *= 2;
    const byteLength = capacity * 16;
    if (byteLength > maxBytes) return { byteLength, words: null };
    const words = new Uint32Array(capacity * 4);
    for (const [key, count] of entries) {
      if (!Number.isSafeInteger(count) || count < 0) throw new Error('重複局面歷史次數必須為非負安全整數。');
      const data = JSON.parse(key);
      if (!Array.isArray(data) || data.length !== 5 || !Array.isArray(data[0])) throw new Error('重複局面歷史鍵格式不正確。');
      const [board, left, right, turn, pending] = data;
      const game = { rows: board.length, board: board.map(row => {
        if (!Array.isArray(row)) throw new Error('重複局面歷史棋盤格式不正確。');
        return row.map(cell => {
          if (cell === '-') return null;
          if (typeof cell !== 'string' || cell.split(':').length !== 2) throw new Error('重複局面歷史棋子格式不正確。');
          const [side, type] = cell.split(':');
          return { side, type };
        });
      }), reserves: { left, right }, turn, pending, result: null };
      const position = PukaPosition.encodePosition(game);
      if (PukaGame.positionKey(game) !== key) throw new Error('重複局面歷史鍵不是標準格式。');
      if (!count) continue;
      let slot = historyHash(position) % capacity;
      let probes = 0;
      while (words[slot * 4 + 3] && probes < capacity) { slot = (slot + 1) % capacity; probes++; }
      if (probes === capacity) throw new Error('重複局面歷史表沒有空位。');
      words.set(position.subarray(0, 3), slot * 4);
      words[slot * 4 + 3] = Math.min(count, 3);
    }
    return { byteLength, words };
  }

  function actionCode(action) {
    const target = action.row * 4 + action.col;
    return action.kind === 'move'
      ? action.fromRow * 4 + action.fromCol + (target << 4)
      : 4096 + (types.indexOf(action.piece) << 8) + (target << 4);
  }

  async function* search(source, depth, maxNodes, gpu) {
    if (!Number.isInteger(depth) || depth < 1 || depth > 50) throw new RangeError('模擬步數必須為 1 至 50。');
    if (!Number.isSafeInteger(maxNodes) || maxNodes < 1) throw new RangeError('搜尋節點上限必須是安全的正整數。');
    let nodes = 0, completed = { depth: 0, scores: [] };
    if (source.result) return { status: 'finished', nodes, ...completed };
    const actions = PukaSearch.actions(source);
    if (!actions.length) return { status: 'no-moves', nodes, ...completed };
    const root = new Uint32Array(8);
    root.set(PukaPosition.encodePosition(source));
    const layers = [];
    const memory = () => ({ memoryBudgetBytes: gpu.memoryBudgetBytes, gpuBytes: gpu.allocatedBytes,
      peakGpuBytes: gpu.peakGpuBytes, layerCapacity: gpu.layerCapacity, ...gpu.transfers });
    try {
      const history = historyTable(source.history, gpu.memoryBudgetBytes);
      const setupBytes = gpu.setupBytes(history.byteLength, actions.length);
      if (setupBytes > gpu.memoryBudgetBytes) return { status: 'memory', nodes, ...completed, ...memory(),
        phase: 'setup', requiredGpuBytes: setupBytes };
      await gpu.prepare(history.words, actions.length);
      layers.push(await gpu.upload(root));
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
        await gpu.markRepetitions(layers);
        const values = await gpu.reduce(layers, source.turn);
        const byAction = new Map();
        if (values.length !== actions.length * 2) throw new Error('GPU BFS 根走法數量不一致。');
        for (let i = 0; i < values.length; i += 2) {
          if (byAction.has(values[i])) throw new Error('GPU BFS 回傳重複的根走法。');
          byAction.set(values[i], values[i + 1] | 0);
        }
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
      gpu.releaseSearch();
    }
  }

  globalThis.PukaGpuSearch = { search, historyHash, historyTable, actionCode };
})();