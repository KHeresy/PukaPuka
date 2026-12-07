(() => {
  const names = { leader: '隊長', whale: '鯨魚', dolphin: '海豚', turtle: '烏龜', gold: '金烏龜' };
  const scoreClass = score => score < -999 ? 'score-negative' : score > 999 ? 'score-positive' : '';

  function create(getState, onScoresChange) {
    const live = document.getElementById('simulation-live');
    const depth = document.getElementById('simulation-depth');
    const run = document.getElementById('simulation-run');
    const status = document.getElementById('simulation-status');
    const results = document.getElementById('simulation-results');
    let key = null, revision = 0, worker = null, scores = [];

    function setScores(next) {
      scores = next;
      onScoresChange(scores);
    }

    function cancel() {
      revision++;
      if (worker) { worker.terminate(); worker = null; }
    }

    function coordinate(row, col) { return `第 ${row + 1} 列第 ${col + 1} 欄`; }

    function show(result, fallback) {
      if (result.status === 'error') {
        status.textContent = `模擬失敗：${result.message}`;
        return;
      }
      const prefix = fallback ? '背景執行緒無法使用，改以主執行緒分段執行。' : '';
      const summary = result.depth ? `已完成 ${result.depth} 步，搜尋 ${result.nodes} 個節點。` : '';
      const suffix = {
        progress: '繼續模擬中…', complete: '模擬完成。',
        limit: '已達 30000 個節點上限，僅顯示完整深度的結果。',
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

    async function runFallback(snapshot, requestedDepth, id) {
      try {
        const iterator = PukaSearch.search(snapshot, requestedDepth);
        while (id === revision) {
          const until = performance.now() + 8;
          let step;
          do {
            step = iterator.next();
            if (step.value) show(step.value, true);
            if (step.done) return;
          } while (performance.now() < until);
          if (globalThis.scheduler?.yield) await globalThis.scheduler.yield();
          else await new Promise(resolve => setTimeout(resolve, 0));
        }
      } catch (error) {
        if (id === revision) show({ status: 'error', message: error.message }, true);
      }
    }

    function start() {
      cancel();
      results.replaceChildren();
      setScores([]);
      const { game, editing } = getState();
      if (editing) { status.textContent = '開局設定期間無法模擬。'; return; }
      if (game.result) { status.textContent = '對局已結束，無法模擬。'; return; }
      const snapshot = structuredClone({ ...game, undoStack: [] });
      const requestedDepth = Number(depth.value), id = revision;
      status.textContent = '模擬中…';
      function fallback() {
        if (id !== revision) return;
        if (worker) { worker.terminate(); worker = null; }
        status.textContent = '背景執行緒無法使用，改以主執行緒分段執行。模擬中…';
        void runFallback(snapshot, requestedDepth, id);
      }
      try {
        worker = new Worker('simulation-worker.js');
        worker.onmessage = event => {
          if (id !== revision) return;
          show(event.data, false);
          if (event.data.status !== 'progress') { worker.terminate(); worker = null; }
        };
        worker.onerror = event => { event.preventDefault(); fallback(); };
        worker.postMessage({ game: snapshot, depth: requestedDepth });
      } catch (error) {
        fallback();
      }
    }

    function refresh() {
      const { game, editing } = getState();
      const nextKey = JSON.stringify([game.rows, game.board, game.reserves, game.turn, game.pending, game.result, game.history, editing, depth.value]);
      if (nextKey === key) return;
      key = nextKey;
      cancel();
      results.replaceChildren();
      setScores([]);
      status.textContent = editing ? '開局設定期間無法模擬。' : game.result ? '對局已結束，無法模擬。' : '按「模擬目前局面」開始，或開啟即時模擬。';
      if (live.checked && !editing && !game.result) start();
    }

    live.addEventListener('change', () => {
      if (live.checked) start();
      else { cancel(); results.replaceChildren(); setScores([]); status.textContent = '已關閉即時模擬；可手動模擬目前局面。'; }
    });
    depth.addEventListener('change', refresh);
    run.addEventListener('click', start);
    return { refresh, getScores: () => scores };
  }

  globalThis.PukaSimulation = { create, scoreClass };
})();