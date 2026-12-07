importScripts('../game-engine.js', '../position-codec.js', '../simulation-search.js', '../gpu-evaluator.js', 'webgpu-benchmark.js');

self.onmessage = async () => {
  try {
    const report = await runWebGPUBenchmark(progress => self.postMessage({ progress }));
    self.postMessage({ report });
  } catch (error) { self.postMessage({ error: error.message }); }
};