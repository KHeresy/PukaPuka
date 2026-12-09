(() => {
  const names = { leader: '隊長', whale: '鯨魚', dolphin: '海豚', turtle: '烏龜', gold: '金烏龜' };
  const scoreClass = score => score < -999 ? 'score-negative' : score > 999 ? 'score-positive' : '';

  function create(getState, onScoresChange) {
    const live = document.getElementById('simulation-live');
    const backend = document.getElementById('simulation-backend');
    const depth = document.getElementById('simulation-depth');
    const maxNodes = document.getElementById('simulation-nodes');
    const gpuMemory = document.getElementById('simulation-gpu-memory');
    const run = document.getElementById('simulation-run');
    const status = document.getElementById('simulation-status');
    const time = document.getElementById('simulation-time');
    const memoryInfo = document.getElementById('simulation-memory');
    const results = document.getElementById('simulation-results');
    const boardSimulation = document.getElementById('board-simulation');
    const boardProgress = document.getElementById('board-simulation-progress');
    const boardText = document.getElementById('board-simulation-text');
    const storageWarning = document.getElementById('simulation-storage-warning');
    const storageKey = 'pukapuka.simulation-settings.v1';
    const saved = { live: live.checked, backend: backend.value, depth: depth.value, maxNodes: maxNodes.valueAsNumber, gpuMemory: gpuMemory.valueAsNumber };
    let key = null, revision = 0, worker = null, scores = [];
    let startedAt = 0, timer = null;

    function warnStorage(message, error) {
      console.warn(message, error);
      storageWarning.textContent = message;
      storageWarning.hidden = false;
    }

    function restoreSettings() {
      let text;
      try {
        text = localStorage.getItem(storageKey);
      } catch (error) {
        warnStorage('無法讀取瀏覽器的模擬設定；本次使用預設值。', error);
        return;
      }
      if (text === null) return;
      let data;
      try {
        data = JSON.parse(text);
      } catch (error) {
        warnStorage('儲存的模擬設定格式不正確；本次使用預設值。', error);
        return;
      }
      if (!data || typeof data !== 'object' || Array.isArray(data)) {
        warnStorage('儲存的模擬設定格式不正確；本次使用預設值。', data);
        return;
      }
      const valid = {
        live: value => typeof value === 'boolean',
        backend: value => typeof value === 'string' && Array.from(backend.options).some(option => option.value === value),
        depth: value => typeof value === 'string' && Array.from(depth.options).some(option => option.value === value),
        maxNodes: value => Number.isSafeInteger(value) && value >= 1,
        gpuMemory: value => Number.isInteger(value) && value >= 1 && value <= 16384
      };
      for (const name of Object.keys(saved)) {
        if (!(name in data)) continue;
        if (valid[name](data[name])) saved[name] = data[name];
        else warnStorage('儲存的部分模擬設定無效；已使用該項的預設值。', name);
      }
      live.checked = saved.live;
      backend.value = saved.backend;
      depth.value = saved.depth;
      maxNodes.value = String(saved.maxNodes);
      gpuMemory.value = String(saved.gpuMemory);
    }

    function saveSetting(name, value) {
      saved[name] = value;
      try {
        localStorage.setItem(storageKey, JSON.stringify(saved));
        storageWarning.hidden = true;
      } catch (error) {
        warnStorage('無法儲存模擬設定；重新載入後可能不會保留變更。', error);
      }
    }

    restoreSettings();

    function setScores(next) {
      scores = next;
      onScoresChange(scores);
    }

    function cancel() {
      revision++;
      if (worker) { worker.terminate(); worker = null; }
      clearInterval(timer);
      timer = null;
      time.hidden = true;
      memoryInfo.hidden = true;
      boardSimulation.hidden = true;
    }

    function updateTime() {
      time.textContent = `搜尋時間：${((performance.now() - startedAt) / 1000).toFixed(2)} 秒`;
    }

    function validateNodes() {
      const valid = maxNodes.validity.valid && Number.isSafeInteger(maxNodes.valueAsNumber) && maxNodes.valueAsNumber >= 1;
      maxNodes.setAttribute('aria-invalid', String(!valid));
      maxNodes.setAttribute('aria-describedby', valid ? 'simulation-node-help' : 'simulation-node-help simulation-status');
      if (!valid) status.textContent = '節點上限必須為 1 至 9007199254740991 的整數。';
      return valid;
    }

    function coordinate(row, col) { return `第 ${row + 1} 列第 ${col + 1} 欄`; }

    function validateGpuMemory() {
      gpuMemory.disabled = backend.value !== 'gpu';
      const valid = gpuMemory.disabled || (gpuMemory.validity.valid && Number.isInteger(gpuMemory.valueAsNumber));
      gpuMemory.setAttribute('aria-invalid', String(!valid));
      gpuMemory.setAttribute('aria-describedby', valid ? 'simulation-gpu-memory-help' : 'simulation-gpu-memory-help simulation-status');
      if (!valid) status.textContent = 'GPU 記憶體預算必須為 1 至 16384 MiB 的整數。';
      return valid;
    }

    const mib = bytes => (bytes / 1024 / 1024).toFixed(2);

    function show(result, notice, requestedNodes, requestedDepth) {
      if (result.status !== 'progress') {
        updateTime();
        clearInterval(timer);
        timer = null;
      }
      if (result.status === 'error') {
        status.textContent = `${notice}模擬失敗：${result.message}`;
        boardProgress.hidden = true;
        boardText.textContent = '模擬失敗';
        return;
      }
      boardProgress.hidden = result.status !== 'progress';
      if (result.status === 'progress') {
        boardText.textContent = `已完成 ${result.depth}/${requestedDepth} 步`;
      } else {
        const best = result.scores.length ? ` · 最佳 ${result.scores[0].score > 0 ? '+' : ''}${result.scores[0].score} 分` : ' · 無完整結果';
        boardText.textContent = `${result.status === 'complete' ? '完成' : '停止'} ${result.depth} 步${best}`;
      }
      const summary = `${result.depth ? `已完成 ${result.depth} 步，` : ''}搜尋 ${result.nodes} 個節點。`;
      const requirement = result.nextLayerNodes === undefined ? ''
        : `第 ${result.nextDepth} 層需新增${result.overflow ? '至少' : ''} ${result.nextLayerNodes} 個節點，搜尋累計需 ${result.requiredNodes} 個節點，GPU buffer 峰值需 ${mib(result.requiredGpuBytes)} MiB。`;
      const suffix = {
        progress: '繼續模擬中…', complete: '模擬完成。',
        limit: result.nextLayerNodes === undefined ? `已達 ${requestedNodes} 個節點上限，僅顯示完整深度的結果。`
          : `${requirement}下一完整層將超過 ${requestedNodes} 個節點預算，僅顯示完整深度的結果。`,
        capacity: `${requirement}下一完整層將超過裝置單層 ${result.layerCapacity} 個節點的 buffer／dispatch 限制，僅顯示完整深度的結果。`,
        memory: `${result.phase === 'setup' ? `準備歷史與根走法需 GPU buffer 峰值 ${mib(result.requiredGpuBytes)} MiB。` : result.phase === 'plan' ? `第 ${result.nextDepth} 層統計走法需 GPU buffer 峰值 ${mib(result.requiredGpuBytes)} MiB。` : requirement}超過 ${mib(result.memoryBudgetBytes)} MiB 記憶體預算，僅顯示完整深度的結果。`,
        'no-moves': '搜尋中遇到無合法行動的局面；此情況的規則尚未定義，僅顯示先前完整深度的結果。',
        finished: '對局已結束，無法模擬。'
      }[result.status];
      status.textContent = `${notice}${summary}${suffix}`;
      if (Number.isFinite(result.memoryBudgetBytes)) {
        memoryInfo.hidden = false;
        memoryInfo.textContent = `GPU buffer：${result.status === 'progress' ? '目前' : '停止前'} ${mib(result.gpuBytes)} MiB，峰值 ${mib(result.peakGpuBytes)} MiB，預算 ${mib(result.memoryBudgetBytes)} MiB；裝置單層最多 ${result.layerCapacity} 個節點。搜尋結束後釋放。`;
      }
      results.replaceChildren(...result.scores.map(({ action, score }, index) => {
        const item = document.createElement('li');
        const target = coordinate(action.row, action.col);
        const label = action.kind === 'move'
          ? `${names[action.piece]}：${coordinate(action.fromRow, action.fromCol)} → ${target}`
          : `配置${names[action.piece]} → ${target}`;
        if (index === 0) {
          const star = document.createElement('span');
          star.className = 'best-move-star';
          star.setAttribute('aria-hidden', 'true');
          star.textContent = '★';
          item.append(star);
        }
        const value = document.createElement('span');
        value.className = `simulation-result-score ${scoreClass(score)}`;
        value.textContent = `${score > 0 ? '+' : ''}${score}`;
        item.append(`${label}：`, value, ' 分');
        return item;
      }));
      setScores(result.scores);
    }

    async function runFallback(snapshot, requestedDepth, requestedNodes, id, notice) {
      try {
        const iterator = PukaSearch.search(snapshot, requestedDepth, requestedNodes);
        while (id === revision) {
          const until = performance.now() + 8;
          let step;
          do {
            step = iterator.next();
            if (step.value) show(step.value, notice, requestedNodes, requestedDepth);
            if (step.done) return;
          } while (performance.now() < until);
          if (globalThis.scheduler?.yield) await globalThis.scheduler.yield();
          else await new Promise(resolve => setTimeout(resolve, 0));
        }
      } catch (error) {
        if (id === revision) show({ status: 'error', message: error.message }, notice, requestedNodes, requestedDepth);
      }
    }

    function start() {
      cancel();
      results.replaceChildren();
      setScores([]);
      const { game, editing } = getState();
      if (editing) { status.textContent = '開局設定期間無法模擬。'; return; }
      if (game.result) { status.textContent = '對局已結束，無法模擬。'; return; }
      if (!validateNodes()) { maxNodes.focus(); return; }
      if (!validateGpuMemory()) { gpuMemory.focus(); return; }
      const snapshot = structuredClone({ ...game, undoStack: [] });
      const requestedDepth = Number(depth.value), requestedNodes = maxNodes.valueAsNumber, id = revision;
      const requestedBackend = backend.value;
      let notice = requestedBackend === 'gpu' ? '正在準備 GPU BFS。' : '';
      startedAt = performance.now();
      time.hidden = false;
      updateTime();
      timer = setInterval(updateTime, 250);
      status.textContent = `${notice}模擬中…`;
      boardSimulation.hidden = false;
      boardProgress.hidden = false;
      boardText.textContent = `已完成 0/${requestedDepth} 步`;
      function fallback() {
        if (id !== revision) return;
        if (worker) { worker.terminate(); worker = null; }
        memoryInfo.hidden = true;
        results.replaceChildren();
        setScores([]);
        boardText.textContent = `已完成 0/${requestedDepth} 步`;
        notice = requestedBackend === 'gpu' ? 'GPU 背景執行緒無法使用，改以主執行緒使用 CPU 分段執行。' : '背景執行緒無法使用，改以主執行緒分段執行。';
        status.textContent = `${notice}模擬中…`;
        void runFallback(snapshot, requestedDepth, requestedNodes, id, notice);
      }
      try {
        worker = new Worker('simulation-worker.js');
        worker.onmessage = event => {
          if (id !== revision) return;
          if (event.data.status === 'backend') {
            if (event.data.reset) { results.replaceChildren(); setScores([]); memoryInfo.hidden = true; boardText.textContent = `已完成 0/${requestedDepth} 步`; }
            notice = event.data.message;
            status.textContent = `${notice}模擬中…`;
            return;
          }
          show(event.data, notice, requestedNodes, requestedDepth);
          if (event.data.status !== 'progress') { worker.terminate(); worker = null; }
        };
        worker.onerror = event => { event.preventDefault(); fallback(); };
        worker.postMessage({ game: snapshot, depth: requestedDepth, maxNodes: requestedNodes, backend: requestedBackend,
          gpuMemoryMiB: gpuMemory.valueAsNumber });
      } catch (error) {
        fallback();
      }
    }

    function refresh() {
      const { game, editing } = getState();
      const nextKey = JSON.stringify([game.rows, game.board, game.reserves, game.turn, game.pending, game.result, game.history, editing, depth.value, maxNodes.value, backend.value, gpuMemory.value]);
      if (nextKey === key) return;
      key = nextKey;
      cancel();
      results.replaceChildren();
      setScores([]);
      status.textContent = editing ? '開局設定期間無法模擬。' : game.result ? '對局已結束，無法模擬。' : '按「模擬目前局面」開始，或開啟即時模擬。';
      if (!validateGpuMemory()) return;
      if (!validateNodes()) return;
      if (live.checked && !editing && !game.result) start();
    }

    live.addEventListener('change', () => {
      saveSetting('live', live.checked);
      if (live.checked) start();
      else { cancel(); results.replaceChildren(); setScores([]); status.textContent = '已關閉即時模擬；可手動模擬目前局面。'; }
    });
    depth.addEventListener('change', () => { saveSetting('depth', depth.value); refresh(); });
    backend.addEventListener('change', () => { saveSetting('backend', backend.value); refresh(); });
    maxNodes.addEventListener('change', () => {
      if (maxNodes.validity.valid && Number.isSafeInteger(maxNodes.valueAsNumber) && maxNodes.valueAsNumber >= 1) saveSetting('maxNodes', maxNodes.valueAsNumber);
      refresh();
    });
    gpuMemory.addEventListener('change', () => {
      if (Number.isInteger(gpuMemory.valueAsNumber) && gpuMemory.valueAsNumber >= 1 && gpuMemory.valueAsNumber <= 16384) saveSetting('gpuMemory', gpuMemory.valueAsNumber);
      refresh();
    });
    gpuMemory.addEventListener('input', () => {
      if (Number.isInteger(gpuMemory.valueAsNumber) && gpuMemory.valueAsNumber >= 1 && gpuMemory.valueAsNumber <= 16384) {
        saveSetting('gpuMemory', gpuMemory.valueAsNumber);
      }
      if (gpuMemory.getAttribute('aria-invalid') === 'true' && validateGpuMemory()) {
        status.textContent = '按「模擬目前局面」開始，或開啟即時模擬。';
      }
    });
    maxNodes.addEventListener('input', () => {
      if (maxNodes.validity.valid && Number.isSafeInteger(maxNodes.valueAsNumber) && maxNodes.valueAsNumber >= 1) {
        saveSetting('maxNodes', maxNodes.valueAsNumber);
      }
      if (maxNodes.getAttribute('aria-invalid') === 'true' && maxNodes.validity.valid && Number.isSafeInteger(maxNodes.valueAsNumber)) {
        maxNodes.setAttribute('aria-invalid', 'false');
        maxNodes.setAttribute('aria-describedby', 'simulation-node-help');
        status.textContent = '按「模擬目前局面」開始，或開啟即時模擬。';
      }
    });
    run.addEventListener('click', start);
    return { refresh, getScores: () => scores };
  }

  globalThis.PukaSimulation = { create, scoreClass };
})();