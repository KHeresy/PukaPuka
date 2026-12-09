importScripts('game-engine.js', 'position-codec.js', 'simulation-search.js', 'gpu-evaluator.js', 'gpu-bfs.js', 'gpu-search.js');

self.onmessage = async ({ data }) => {
  let gpu = null;
  try {
    if (data.backend === 'gpu') {
      PukaGpuBfs.memoryBytes(data.gpuMemoryMiB);
      try {
        gpu = await PukaGpuBfs.create(data.gpuMemoryMiB);
        self.postMessage({ status: 'backend', message: `GPU BFS 搜尋中；記憶體預算 ${gpu.memoryBudgetBytes / 1024 / 1024} MiB，裝置單層最多 ${gpu.layerCapacity} 個節點。GPU 批次展開、三次重複判斷、評分及 minimax 回推；CPU 只讀回摘要與根走法分數。` });
      } catch (error) {
        self.postMessage({ status: 'backend', message: `GPU 無法使用（${error.message}），改用 CPU 評分。` });
      }
    }
    if (gpu) {
      try {
        const search = PukaGpuSearch.search(data.game, data.depth, data.maxNodes, gpu);
        let result;
        do {
          result = await search.next();
          if (result.value) self.postMessage(result.value);
        } while (!result.done);
        return;
      } catch (error) {
        gpu.destroy();
        gpu = null;
        self.postMessage({ status: 'backend', reset: true, message: `GPU BFS 失敗（${error.message}），清除 GPU 結果並改用 CPU 重新搜尋。` });
      }
    }
    const search = PukaSearch.search(data.game, data.depth, data.maxNodes);
    let result;
    do {
      result = search.next();
      if (result.value) self.postMessage(result.value);
    } while (!result.done);
  } catch (error) {
    self.postMessage({ status: 'error', message: error.message });
  } finally { gpu?.destroy(); }
};