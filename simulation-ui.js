(() => {
  const names = { leader: '隊長', whale: '鯨魚', dolphin: '海豚', turtle: '烏龜', gold: '金烏龜' };
  const scoreClass = score => score < -999 ? 'score-negative' : score > 999 ? 'score-positive' : '';

  function create(getState, onScoresChange) {
    const live = document.getElementById('simulation-live');
    const depth = document.getElementById('simulation-depth');
    const maxNodes = document.getElementById('simulation-nodes');
    const run = document.getElementById('simulation-run');
    const status = document.getElementById('simulation-status');
    const time = document.getElementById('simulation-time');
    const results = document.getElementById('simulation-results');
    let key = null, revision = 0, worker = null, scores = [];
    let startedAt = 0, timer = null;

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

    function show(result, fallback, requestedNodes) {
      if (result.status !== 'progress') {
        updateTime();
        clearInterval(timer);
        timer = null;
      }
      if (result.status === 'error') {
        status.textContent = `模擬失敗：${result.message}`;
        return;
      }
      const prefix = fallback ? '背景執行緒無法使用，改以主執行緒分段執行。' : '';
      const summary = `${result.depth ? `已完成 ${result.depth} 步，` : ''}搜尋 ${result.nodes} 個節點。`;
      const suffix = {
        progress: '繼續模擬中…', complete: '模擬完成。',
        limit: `已達 ${requestedNodes} 個節點上限，僅顯示完整深度的結果。`,
        'no-moves': '搜尋中遇到無合法行動的局面；此情況的規則尚未定義，僅顯示先前完整深度的結果。',
        finished: '對局已結束，無法模擬。'
      }[result.status];
      status.textContent = `${prefix}${summary}${suffix}`;
      results.replaceChildren(...result.scores.map(({ action, score }) => {
        const item = document.createElement('li');
        const target = coordinate(action.row, action.col);
        const label = action.kind === 'move'
          ? `${names[action.piece]}：${coordinate(action.fromRow, action.fromCol)} → ${target}`
          : `配置${names[action.piece]} → ${target}`;
        const value = document.createElement('span');
        value.className = scoreClass(score);
        value.textContent = `${score > 0 ? '+' : ''}${score}`;
        item.append(`${label}：`, value, ' 分');
        return item;
      }));
      setScores(result.scores);
    }

    async function runFallback(snapshot, requestedDepth, requestedNodes, id) {
      try {
        const iterator = PukaSearch.search(snapshot, requestedDepth, requestedNodes);
        while (id === revision) {
          const until = performance.now() + 8;
          let step;
          do {
            step = iterator.next();
            if (step.value) show(step.value, true, requestedNodes);
            if (step.done) return;
          } while (performance.now() < until);
          if (globalThis.scheduler?.yield) await globalThis.scheduler.yield();
          else await new Promise(resolve => setTimeout(resolve, 0));
        }
      } catch (error) {
        if (id === revision) show({ status: 'error', message: error.message }, true, requestedNodes);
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
      const snapshot = structuredClone({ ...game, undoStack: [] });
      const requestedDepth = Number(depth.value), requestedNodes = maxNodes.valueAsNumber, id = revision;
      startedAt = performance.now();
      time.hidden = false;
      updateTime();
      timer = setInterval(updateTime, 250);
      status.textContent = '模擬中…';
      function fallback() {
        if (id !== revision) return;
        if (worker) { worker.terminate(); worker = null; }
        status.textContent = '背景執行緒無法使用，改以主執行緒分段執行。模擬中…';
        void runFallback(snapshot, requestedDepth, requestedNodes, id);
      }
      try {
        worker = new Worker('simulation-worker.js');
        worker.onmessage = event => {
          if (id !== revision) return;
          show(event.data, false, requestedNodes);
          if (event.data.status !== 'progress') { worker.terminate(); worker = null; }
        };
        worker.onerror = event => { event.preventDefault(); fallback(); };
        worker.postMessage({ game: snapshot, depth: requestedDepth, maxNodes: requestedNodes });
      } catch (error) {
        fallback();
      }
    }

    function refresh() {
      const { game, editing } = getState();
      const nextKey = JSON.stringify([game.rows, game.board, game.reserves, game.turn, game.pending, game.result, game.history, editing, depth.value, maxNodes.value]);
      if (nextKey === key) return;
      key = nextKey;
      cancel();
      results.replaceChildren();
      setScores([]);
      status.textContent = editing ? '開局設定期間無法模擬。' : game.result ? '對局已結束，無法模擬。' : '按「模擬目前局面」開始，或開啟即時模擬。';
      if (!validateNodes()) return;
      if (live.checked && !editing && !game.result) start();
    }

    live.addEventListener('change', () => {
      if (live.checked) start();
      else { cancel(); results.replaceChildren(); setScores([]); status.textContent = '已關閉即時模擬；可手動模擬目前局面。'; }
    });
    depth.addEventListener('change', refresh);
    maxNodes.addEventListener('change', refresh);
    maxNodes.addEventListener('input', () => {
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