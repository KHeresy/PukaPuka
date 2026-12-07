(() => {
  const workgroupSize = 64;
  const sizes = [129, 4096, 65536, 262144];
  const samples = 5;
  function fixtures() {
    let seed = 0x12345678;
    const random = () => { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; return seed >>> 0; };
    const bySize = [];
    for (const rows of [3, 4]) {
      const games = [];
      for (const swap of [false, true]) {
        const game = PukaGame.createGame(rows);
        game.board = Array.from({ length: rows }, () => Array(4).fill(null));
        const left = swap ? 'right' : 'left', right = swap ? 'left' : 'right';
        game.board[0][0] = { side: 'left', type: 'leader' };
        game.board[rows - 1][3] = { side: 'right', type: 'leader' };
        ['whale', 'dolphin', 'gold'].forEach((type, col) => { game.board[0][col + 1] = { side: left, type }; });
        ['whale', 'dolphin', 'turtle'].forEach((type, col) => { game.board[1][col] = { side: right, type }; });
        games.push(PukaPosition.decodePosition(PukaPosition.encodePosition(game)).game);
      }
      for (const side of ['left', 'right']) {
        const game = PukaGame.createGame(rows);
        game.board = Array.from({ length: rows }, () => Array(4).fill(null));
        game.board[0][0] = { side: 'left', type: 'leader' };
        game.board[rows - 1][3] = { side: 'right', type: 'leader' };
        game.reserves[side] = ['whale', 'whale', 'dolphin', 'dolphin', 'turtle', 'turtle'];
        games.push(PukaPosition.decodePosition(PukaPosition.encodePosition(game)).game);
      }
      let game = PukaGame.createGame(rows);
      while (games.length < 256) {
        if (!game.result) games.push(PukaPosition.decodePosition(PukaPosition.encodePosition(game)).game);
        const actions = PukaSearch.actions(game);
        if (!actions.length || game.result) { game = PukaGame.createGame(rows); continue; }
        const action = actions[random() % actions.length];
        const moved = action.kind === 'move'
          ? PukaGame.move(game, action.fromRow, action.fromCol, action.row, action.col)
          : PukaGame.drop(game, action.index, action.row, action.col);
        if (!moved) throw new Error('測試棋步不合法。');
      }
      bySize.push(games);
    }
    const games = bySize[0].flatMap((game, index) => [game, bySize[1][index]]);
    if (!games.some(game => game.reserves.left.length || game.reserves.right.length) ||
        !games.some(game => game.board.some(row => row.some(piece => piece?.type === 'gold')))) {
      throw new Error('測試局面缺少夥伴或金烏龜。');
    }
    return games;
  }

  function median(values) {
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)];
  }

  async function runBenchmark(onProgress = () => {}) {
    if (!navigator.gpu) throw new Error('此瀏覽器或環境不支援 WebGPU。');
    const startSetup = performance.now();
    const adapter = await navigator.gpu.requestAdapter();
    if (!adapter) throw new Error('找不到可用的 WebGPU adapter。');
    const device = await adapter.requestDevice();
    const { shader, scoped } = PukaGpuEvaluator;
    let failure = null;
    device.addEventListener('uncapturederror', event => { failure = event.error.message; event.preventDefault(); });
    device.lost.then(info => { if (info.reason !== 'destroyed') failure = `GPU 裝置中斷：${info.message}`; });
    try {
      const module = device.createShaderModule({ code: shader });
      const pipeline = await device.createComputePipelineAsync({ layout: 'auto', compute: { module, entryPoint: 'main' } });
      const setupMs = performance.now() - startSetup;
      const games = fixtures();
      const results = [];
      for (const count of sizes) {
        onProgress(`正在測試 ${count} 個局面…`);
        await new Promise(resolve => setTimeout(resolve, 0));
        const inputBytes = count * 16, outputBytes = count * 4;
        if (inputBytes > device.limits.maxStorageBufferBindingSize || inputBytes > device.limits.maxBufferSize ||
            Math.ceil(count / workgroupSize) > device.limits.maxComputeWorkgroupsPerDimension) {
          throw new Error(`GPU 限制不足以測試 ${count} 個局面。`);
        }
        const buffers = [];
        try {
          const { input, output, staging, params, bind } = await scoped(device, () => {
            const input = device.createBuffer({ size: inputBytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
            buffers.push(input);
            const output = device.createBuffer({ size: outputBytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
            buffers.push(output);
            const staging = device.createBuffer({ size: outputBytes, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
            buffers.push(staging);
            const params = device.createBuffer({ size: 4, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
            buffers.push(params);
            const bind = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [
              { binding: 0, resource: { buffer: input } }, { binding: 1, resource: { buffer: output } },
              { binding: 2, resource: { buffer: params } }
            ] });
            return { input, output, staging, params, bind };
          });
          const cpuTimes = [], encodeTimes = [], gpuTimes = [], totalTimes = [];
          for (let sample = -1; sample < samples; sample++) {
            let start = performance.now();
            const expected = new Int32Array(count);
            const side = sample % 2 === 0 ? 'left' : 'right';
            const cpuRuns = Math.max(1, Math.ceil(65536 / count));
            for (let run = 0; run < cpuRuns; run++) {
              for (let i = 0; i < count; i++) expected[i] = PukaSearch.evaluate(games[i % games.length], side);
            }
            const cpuMs = (performance.now() - start) / cpuRuns;
            start = performance.now();
            const packed = new Uint32Array(count * 4);
            for (let i = 0; i < count; i++) packed.set(PukaPosition.encodePosition(games[i % games.length]), i * 4);
            const encodeMs = performance.now() - start;
            const gpuStart = performance.now();
            await scoped(device, () => {
              device.queue.writeBuffer(input, 0, packed);
              device.queue.writeBuffer(params, 0, new Uint32Array([side === 'left' ? 0 : 1]));
              const encoder = device.createCommandEncoder();
              const pass = encoder.beginComputePass();
              pass.setPipeline(pipeline);
              pass.setBindGroup(0, bind);
              pass.dispatchWorkgroups(Math.ceil(count / workgroupSize));
              pass.end();
              encoder.copyBufferToBuffer(output, 0, staging, 0, outputBytes);
              device.queue.submit([encoder.finish()]);
            });
            await staging.mapAsync(GPUMapMode.READ);
            const actual = new Int32Array(staging.getMappedRange().slice(0));
            staging.unmap();
            const end = performance.now();
            if (failure) throw new Error(failure);
            for (let i = 0; i < count; i++) {
              if (actual[i] !== expected[i]) throw new Error(`第 ${i} 個局面評分不一致：CPU ${expected[i]}、GPU ${actual[i]}。`);
            }
            if (sample >= 0) {
              cpuTimes.push(cpuMs); encodeTimes.push(encodeMs);
              gpuTimes.push(end - gpuStart); totalTimes.push(end - start);
            }
          }
          results.push({ count, cpuMs: median(cpuTimes), encodeMs: median(encodeTimes), gpuMs: median(gpuTimes), totalMs: median(totalTimes) });
        } finally { for (const buffer of buffers) buffer.destroy(); }
      }
      return {
        adapter: { vendor: adapter.info.vendor, architecture: adapter.info.architecture, device: adapter.info.device, description: adapter.info.description, isFallbackAdapter: adapter.info.isFallbackAdapter },
        fixtureCount: games.length, samples, setupMs, results
      };
    } finally { device.destroy(); }
  }

  if (typeof document === 'undefined') {
    globalThis.runWebGPUBenchmark = runBenchmark;
    return;
  }
  globalThis.runWebGPUBenchmark = onProgress => new Promise((resolve, reject) => {
    const worker = new Worker('webgpu-benchmark-worker.js');
    worker.onmessage = ({ data }) => {
      if (data.progress) { onProgress?.(data.progress); return; }
      worker.terminate();
      if (data.error) reject(new Error(data.error));
      else resolve(data.report);
    };
    worker.onerror = event => {
      worker.terminate();
      reject(new Error(`測試執行緒失敗：${event.message}；請透過 localhost 開啟測試頁面。`));
    };
    worker.postMessage('run');
  });
  const button = document.getElementById('run');
  const status = document.getElementById('status');
  const output = document.getElementById('results');
  button.addEventListener('click', async () => {
    button.disabled = true;
    output.textContent = '';
    status.textContent = '準備測試…';
    try {
      const report = await globalThis.runWebGPUBenchmark(message => { status.textContent = message; });
      output.textContent = JSON.stringify(report, null, 2);
      status.textContent = '測試完成，所有 GPU 分數與 CPU 一致。時間單位為毫秒。';
    } catch (error) { status.textContent = `測試失敗：${error.message}`; }
    finally { button.disabled = false; }
  });
})();