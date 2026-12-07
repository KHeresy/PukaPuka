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

  function actionCode(action) {
    const target = action.row * 4 + action.col;
    return action.kind === 'move'
      ? action.fromRow * 4 + action.fromCol + (target << 4)
      : 4096 + (types.indexOf(action.piece) << 8) + (target << 4);
  }

  function markRepetitions(words, layers, history) {
    for (let offset = 0; offset < words.length; offset += stride) {
      if (!words[offset + 7]) continue;
      let count = (history[positionKey(words, offset)] || 0) + 1;
      let parent = words[offset + 4];
      // The root occurrence is already included in the real game's history.
      for (let level = layers.length - 1; level > 0 && count < 3; level--) {
        const ancestors = layers[level].words;
        const index = parent * stride;
        if (ancestors[index] === words[offset] && ancestors[index + 1] === words[offset + 1] &&
            ancestors[index + 2] === words[offset + 2]) count++;
        parent = ancestors[index + 4];
      }
      if (count >= 3) {
        words[offset + 3] = 1 | (3 << 9) | (4 << 11);
        words[offset + 6] = 0;
      }
      words[offset + 7] = 0;
    }
  }

  async function* search(source, depth, maxNodes, gpu) {
    if (!Number.isInteger(depth) || depth < 1 || depth > 50) throw new RangeError('模擬步數必須為 1 至 50。');
    if (!Number.isSafeInteger(maxNodes) || maxNodes < 1) throw new RangeError('搜尋節點上限必須是安全的正整數。');
    let nodes = 0, completed = { depth: 0, scores: [] };
    if (source.result) return { status: 'finished', nodes, ...completed };
    const actions = PukaSearch.actions(source);
    if (!actions.length) return { status: 'no-moves', nodes, ...completed };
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
        markRepetitions(child.words, layers.slice(0, -1), source.history);
        await gpu.update(child);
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

  globalThis.PukaGpuSearch = { search, positionKey, actionCode, markRepetitions };
})();