const { spawn } = require('node:child_process');
const { existsSync, mkdtempSync, readFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { createServer } = require('node:http');

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

async function main() {
  const browserPath = process.env.PUKA_BROWSER_PATH;
  if (!browserPath || !existsSync(browserPath)) throw new Error('Set PUKA_BROWSER_PATH to a Chromium browser.');
  const files = {
    '/index.html': ['index.html'],
    '/styles.css': ['styles.css'],
    '/theme.js': ['theme.js'],
    '/app.js': ['app.js'],
    '/simulation-ui.js': ['simulation-ui.js'],
    '/simulation-worker.js': ['simulation-worker.js'],
    '/tests/webgpu-benchmark.html': ['tests', 'webgpu-benchmark.html'],
    '/tests/webgpu-benchmark.js': ['tests', 'webgpu-benchmark.js'],
    '/tests/webgpu-benchmark-worker.js': ['tests', 'webgpu-benchmark-worker.js'],
    '/tests/gpu-bfs-browser-worker.js': ['tests', 'gpu-bfs-browser-worker.js'],
    '/game-engine.js': ['game-engine.js'],
    '/position-codec.js': ['position-codec.js'],
    '/gpu-evaluator.js': ['gpu-evaluator.js'],
    '/gpu-bfs.js': ['gpu-bfs.js'],
    '/gpu-search.js': ['gpu-search.js'],
    '/simulation-search.js': ['simulation-search.js']
  };
  const server = createServer((request, response) => {
    const file = files[request.url];
    if (!file) { response.writeHead(404).end(); return; }
    try {
      const contents = readFileSync(join(__dirname, '..', ...file));
      const name = file.at(-1);
      const contentType = name.endsWith('.html') ? 'text/html' : name.endsWith('.css') ? 'text/css' : 'text/javascript';
      response.writeHead(200, { 'Content-Type': `${contentType}; charset=utf-8`, 'Cache-Control': 'no-store' });
      response.end(contents);
    } catch (error) {
      response.writeHead(500).end(error.message);
    }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const simulation = process.argv.includes('--simulation');
  const url = `http://127.0.0.1:${server.address().port}${simulation ? '/index.html' : '/tests/webgpu-benchmark.html'}`;
  const profile = mkdtempSync(join(tmpdir(), 'pukapuka-gpu-benchmark-'));
  const browser = spawn(browserPath, [
    '--headless=new', '--no-first-run', '--remote-debugging-port=0',
    `--user-data-dir=${profile}`, url
  ], { stdio: 'ignore' });
  const exited = new Promise(resolve => browser.once('exit', resolve));
  let spawnError;
  browser.once('error', error => { spawnError = error; });
  let socket, executionError;
  try {
    const portFile = join(profile, 'DevToolsActivePort');
    for (let i = 0; i < 100 && !existsSync(portFile); i++) {
      if (spawnError) throw spawnError;
      if (browser.exitCode !== null && browser.exitCode !== 0) throw new Error(`Browser exited: ${browser.exitCode}`);
      await pause(100);
    }
    if (!existsSync(portFile)) throw new Error('Browser debugging port did not become available.');
    const port = readFileSync(portFile, 'utf8').split('\n')[0];
    let page;
    for (let i = 0; i < 100 && !page; i++) {
      const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      page = targets.find(target => target.type === 'page' && target.url === url);
      if (!page) await pause(100);
    }
    if (!page) throw new Error('Benchmark page did not open.');
    socket = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Browser debugging connection timed out.')), 10000);
      socket.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
      socket.addEventListener('error', error => { clearTimeout(timer); reject(error); }, { once: true });
    });
    let id = 0;
    const pending = new Map();
    socket.addEventListener('close', () => {
      for (const request of pending.values()) request.reject(new Error('Browser debugging connection closed.'));
      pending.clear();
    });
    socket.addEventListener('message', event => {
      const message = JSON.parse(event.data);
      const request = pending.get(message.id);
      if (!request) return;
      pending.delete(message.id);
      if (message.error) request.reject(new Error(message.error.message));
      else request.resolve(message.result);
    });
    function send(method, params = {}) {
      return new Promise((resolve, reject) => {
        const requestId = ++id;
        const timer = setTimeout(() => { pending.delete(requestId); reject(new Error(`Browser debugging request timed out: ${method}`)); }, 185000);
        pending.set(requestId, {
          resolve: value => { clearTimeout(timer); resolve(value); },
          reject: error => { clearTimeout(timer); reject(error); }
        });
        try { socket.send(JSON.stringify({ id: requestId, method, params })); }
        catch (error) { pending.get(requestId).reject(error); pending.delete(requestId); }
      });
    }
    for (let i = 0; i < 100; i++) {
      const expression = simulation ? 'document.readyState === "complete" && !!window.PukaSimulation' : 'typeof runWebGPUBenchmark === "function"';
      const ready = await send('Runtime.evaluate', { expression, returnByValue: true });
      if (ready.result.value) break;
      if (i === 99) throw new Error('Benchmark script did not load.');
      await pause(100);
    }
    const simulationCheck = `(async () => {
      const byId = id => document.getElementById(id);
      const gpu = byId('simulation-gpu'), depth = byId('simulation-depth');
      const change = element => element.dispatchEvent(new Event('change'));
      const wait = async (ending = /模擬完成/) => {
        for (let i = 0; i < 3000; i++) {
          const status = byId('simulation-status').textContent;
          if (/GPU 無法使用|GPU BFS 失敗|背景執行緒無法使用|模擬失敗/.test(status)) throw new Error(status);
          if (ending.test(status)) return status;
          await new Promise(resolve => setTimeout(resolve, 20));
        }
        throw new Error('GPU simulation timed out: ' + byId('simulation-status').textContent);
      };
      const compare = async () => {
        const game = PukaPosition.fromText(byId('current-position').value).game;
        const iterator = PukaSearch.search(game, 2);
        let step; do { step = iterator.next(); } while (!step.done);
        byId('simulation-run').click();
        const status = await wait();
        if (!/GPU BFS 搜尋中/.test(status)) throw new Error('GPU was not used: ' + status);
        const actual = Array.from(document.querySelectorAll('#simulation-results li .simulation-result-score'), el => Number(el.textContent));
        const expected = step.value.scores.map(item => item.score);
        if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error('GPU simulation scores differ from CPU');
        return { rows: game.rows, turn: game.turn, nodes: step.value.nodes, scores: actual.length, status };
      };
      window.confirm = () => true;
      const loadPosition = encoded => {
        byId('new-game-open').click();
        byId('position-input').value = encoded;
        byId('load-position').click();
        if (byId('current-position').value !== encoded || byId('new-game-dialog').open) throw new Error('Could not load GPU test position');
      };
      depth.value = '2'; change(depth);
      gpu.checked = true; change(gpu);
      const checks = [await compare()];
      const first = PukaSearch.actions(PukaGame.createGame(3))[0];
      byId('cell-' + first.fromRow + '-' + first.fromCol).click();
      byId('cell-' + first.row + '-' + first.col).click();
      checks.push(await compare());
      loadPosition(PukaPosition.toText(PukaGame.createGame(4)));
      checks.push(await compare());
      const gpuMemory = byId('simulation-gpu-memory'), nodes = byId('simulation-nodes');
      if (gpuMemory.disabled) throw new Error('GPU memory configuration is disabled in GPU mode');
      gpuMemory.value = '0'; change(gpuMemory);
      byId('simulation-run').click();
      if (gpuMemory.getAttribute('aria-invalid') !== 'true' || document.activeElement !== gpuMemory) throw new Error('Invalid GPU budget was not reported');
      gpuMemory.value = '256'; change(gpuMemory);
      byId('simulation-settings-close').click();
      depth.value = '7'; change(depth);
      nodes.value = '10'; change(nodes);
      byId('simulation-run').click();
      const deepStatus = await wait();
      if (!/已完成 7 步/.test(deepStatus)) throw new Error('GPU UI did not complete seven plies');
      if (byId('simulation-memory').hidden || !/峰值.*預算 256.00 MiB/.test(byId('simulation-memory').textContent)) throw new Error('GPU memory metrics were not shown');
      gpuMemory.value = '1'; change(gpuMemory);
      byId('simulation-run').click();
      const memoryStop = await wait(/超過.*MiB 記憶體預算/);
      if (!/需新增.*個節點.*峰值需/.test(memoryStop)) throw new Error('Next-layer memory requirements were not shown');
      gpuMemory.value = '256'; change(gpuMemory);
      nodes.value = '0.03'; change(nodes);
      byId('simulation-run').click();
      const nodeStop = await wait(/下一完整層將超過.*個節點預算/);
      if (!/需新增.*搜尋累計需/.test(nodeStop)) throw new Error('Next-layer node requirements were not shown');
      depth.value = '2'; change(depth);
      const tactical = PukaGame.createGame(3);
      tactical.board = Array.from({ length: 3 }, () => Array(4).fill(null));
      tactical.board[0][0] = { side: 'left', type: 'leader' };
      tactical.board[2][3] = { side: 'right', type: 'leader' };
      tactical.board[1][1] = { side: 'left', type: 'gold' };
      tactical.board[0][2] = { side: 'right', type: 'turtle' };
      tactical.reserves.left = ['whale'];
      tactical.reserves.right = ['dolphin'];
      tactical.turn = 'right';
      const encoded = PukaPosition.toText(tactical);
      loadPosition(encoded);
      checks.push(await compare());
      byId('simulation-live').click();
      await wait();
      gpu.checked = false; change(gpu);
      const cpuStatus = await wait();
      if (/GPU BFS 搜尋中/.test(cpuStatus)) throw new Error('Changing backend did not restart live search');
      if (!gpuMemory.disabled || !byId('simulation-memory').hidden) throw new Error('CPU mode retained GPU memory controls or metrics');
      byId('simulation-live').click();
      return { checks, deepStatus, memoryStop, nodeStop, liveSwitch: cpuStatus };
    })()`;
    const bfsCheck = `new Promise((resolve, reject) => {
      const worker = new Worker('gpu-bfs-browser-worker.js');
      worker.onmessage = ({ data }) => { worker.terminate(); data.error ? reject(new Error(data.error)) : resolve(data.report); };
      worker.onerror = event => { worker.terminate(); reject(new Error(event.message)); };
      worker.postMessage('run');
    })`;
    const expression = process.argv.includes('--bfs') ? bfsCheck : simulation ? simulationCheck : 'runWebGPUBenchmark()';
    const result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, timeout: 180000 });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
    console.log(JSON.stringify(result.result.value, null, 2));
  } catch (error) {
    executionError = error;
    throw error;
  } finally {
    if (socket?.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ id: 99999, method: 'Browser.close' }));
      await Promise.race([exited, pause(5000)]);
      socket.close();
      await pause(1000);
    }
    if (browser.exitCode === null && !spawnError) browser.kill();
    if (!spawnError) await exited;
    await new Promise(resolve => server.close(resolve));
    try { rmSync(profile, { recursive: true, force: true, maxRetries: 20, retryDelay: 500 }); }
    catch (error) {
      if (!executionError) throw error;
      console.error('Browser profile cleanup failed:', error);
    }
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });