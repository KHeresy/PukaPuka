(() => {
  const scoringShader = `
    fn evaluatePosition(position: vec4u, perspective: u32) -> i32 {
      let state = position.z;
      var score = 0i;
      for (var cell = 0u; cell < 16u; cell++) {
        let code = (position[cell / 8u] >> ((cell % 8u) * 4u)) & 15u;
        if (code == 0u) { continue; }
        let side = (code - 1u) / 5u;
        let piece = (code - 1u) % 5u;
        let col = cell % 4u;
        var value = 0i;
        switch piece {
          case 0u: { value = i32(select(3u - col, col, side == 0u)) * 10i; }
          case 1u: { value = 100i; }
          case 2u: { value = 110i; }
          case 3u: { value = 70i; }
          case 4u: { value = 140i; }
          default: {}
        }
        score += select(-value, value, side == perspective);
      }
      for (var side = 0u; side < 2u; side++) {
        for (var piece = 0u; piece < 3u; piece++) {
          let count = i32((state >> ((side * 3u + piece) * 2u)) & 3u);
          var value = 100i;
          if (piece == 1u) { value = 110i; }
          if (piece == 2u) { value = 70i; }
          score += select(-count * value, count * value, side == perspective);
        }
      }
      return score;
    }
  `;
  const shader = `${scoringShader}
    @group(0) @binding(0) var<storage, read> positions: array<u32>;
    @group(0) @binding(1) var<storage, read_write> scores: array<i32>;
    @group(0) @binding(2) var<uniform> perspective: u32;
    @compute @workgroup_size(64)
    fn main(@builtin(global_invocation_id) id: vec3u) {
      let index = id.x;
      if (index >= arrayLength(&scores)) { return; }
      let offset = index * 4u;
      scores[index] = evaluatePosition(vec4u(positions[offset], positions[offset + 1u], positions[offset + 2u], positions[offset + 3u]), perspective);
    }
  `;

  async function scoped(device, operation) {
    device.pushErrorScope('out-of-memory');
    device.pushErrorScope('validation');
    try { return await operation(); }
    finally {
      const validation = await device.popErrorScope();
      const memory = await device.popErrorScope();
      if (validation || memory) throw new Error(`WebGPU 失敗：${(validation || memory).message}`);
    }
  }

  async function create() {
    if (!navigator.gpu) throw new Error('此瀏覽器或環境不支援 WebGPU。');
    const adapter = await navigator.gpu.requestAdapter();
    if (!adapter) throw new Error('找不到可用的 WebGPU 裝置。');
    const device = await adapter.requestDevice();
    let failure = null;
    device.addEventListener('uncapturederror', event => { failure = event.error.message; event.preventDefault(); });
    device.lost.then(info => { if (info.reason !== 'destroyed') failure = `GPU 裝置中斷：${info.message}`; });
    const buffers = [];
    try {
      const module = device.createShaderModule({ code: shader });
      const pipeline = await device.createComputePipelineAsync({ layout: 'auto', compute: { module, entryPoint: 'main' } });
      const { input, output, staging, params, bind } = await scoped(device, () => {
        const buffer = (size, usage) => {
          const result = device.createBuffer({ size, usage });
          buffers.push(result);
          return result;
        };
        const input = buffer(16, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST);
        const output = buffer(4, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC);
        const staging = buffer(4, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST);
        const params = buffer(4, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
        const bind = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [
          { binding: 0, resource: { buffer: input } }, { binding: 1, resource: { buffer: output } },
          { binding: 2, resource: { buffer: params } }
        ] });
        return { input, output, staging, params, bind };
      });
      if (failure) throw new Error(failure);
      return {
        async evaluate(game, perspective) {
          if (failure) throw new Error(failure);
          const packed = PukaPosition.encodePosition(game);
          await scoped(device, () => {
            device.queue.writeBuffer(input, 0, packed);
            device.queue.writeBuffer(params, 0, new Uint32Array([perspective === 'left' ? 0 : 1]));
            const encoder = device.createCommandEncoder();
            const pass = encoder.beginComputePass();
            pass.setPipeline(pipeline);
            pass.setBindGroup(0, bind);
            pass.dispatchWorkgroups(1);
            pass.end();
            encoder.copyBufferToBuffer(output, 0, staging, 0, 4);
            device.queue.submit([encoder.finish()]);
          });
          await staging.mapAsync(GPUMapMode.READ);
          try {
            if (failure) throw new Error(failure);
            return new Int32Array(staging.getMappedRange())[0];
          } finally { staging.unmap(); }
        },
        destroy() { for (const buffer of buffers) buffer.destroy(); device.destroy(); }
      };
    } catch (error) {
      for (const buffer of buffers) buffer.destroy();
      device.destroy();
      throw error;
    }
  }

  globalThis.PukaGpuEvaluator = { shader, scoringShader, scoped, create };
})();