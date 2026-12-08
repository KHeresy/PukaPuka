(() => {
  const defaultMemoryMiB = 256;
  function memoryBytes(memoryMiB = defaultMemoryMiB) {
    if (!Number.isInteger(memoryMiB) || memoryMiB < 1 || memoryMiB > 16384) {
      throw new RangeError('GPU 記憶體預算必須為 1 至 16384 MiB 的整數。');
    }
    return memoryMiB * 1024 * 1024;
  }
  function estimatePeakBytes(allocatedBytes, stagingBytes, parentNodes, nextNodes) {
    return nextNodes === undefined
      ? allocatedBytes + parentNodes * 8 + Math.ceil(Math.log2(parentNodes)) * 16 + Math.max(0, parentNodes * 4 - stagingBytes)
      : allocatedBytes + nextNodes * 32 + 16 + Math.max(0, nextNodes * 32 - stagingBytes);
  }
  function workgroupCounts(count, limit) {
    const groups = Math.ceil(count / 64);
    const x = Math.min(groups, limit);
    return [x, Math.ceil(groups / x)];
  }
  const shader = `${PukaGpuEvaluator.scoringShader}
    struct Node { position: vec4u, parent: u32, action: u32, score: i32, repetition: u32 }
    struct Params { stride: u32, ply: u32, perspective: u32, unused: u32 }
    @group(0) @binding(0) var<storage, read> input: array<Node>;
    @group(0) @binding(1) var<storage, read_write> output: array<Node>;
    @group(0) @binding(2) var<storage, read_write> counts: array<u32>;
    @group(0) @binding(3) var<storage, read> prefix: array<u32>;
    @group(0) @binding(4) var<uniform> params: Params;

    fn piece(position: vec4u, cell: u32) -> u32 {
      return (position[cell / 8u] >> ((cell % 8u) * 4u)) & 15u;
    }
    fn setPiece(position: vec4u, cell: u32, code: u32) -> vec4u {
      var next = position;
      let shift = (cell % 8u) * 4u;
      next[cell / 8u] = (next[cell / 8u] & ~(15u << shift)) | (code << shift);
      return next;
    }
    fn allowed(code: u32, dr: i32, dc: i32) -> bool {
      let kind = (code - 1u) % 5u;
      let forward = select(-1i, 1i, code <= 5u);
      switch kind {
        case 0u: { return true; }
        case 1u: { return dr != 0i && dc != 0i; }
        case 2u: { return abs(dr) + abs(dc) == 1i; }
        case 3u: { return dr == 0i && dc == forward; }
        case 4u: { return !(dr != 0i && dc == -forward); }
        default: { return false; }
      }
    }
    fn result(position: vec4u, winner: u32, reason: u32) -> vec4u {
      return vec4u(position.xyz, 1u | (winner << 9u) | (reason << 11u));
    }
    fn threatened(position: vec4u, destination: u32, enemy: u32) -> bool {
      let cells = (3u + ((position.z >> 15u) & 1u)) * 4u;
      for (var cell = 0u; cell < cells; cell++) {
        let code = piece(position, cell);
        if (code == 0u || (code - 1u) / 5u != enemy) { continue; }
        let dr = i32(destination / 4u) - i32(cell / 4u);
        let dc = i32(destination % 4u) - i32(cell % 4u);
        if (abs(dr) <= 1i && abs(dc) <= 1i && (dr != 0i || dc != 0i) && allowed(code, dr, dc)) { return true; }
      }
      return false;
    }
    fn child(position: vec4u, action: u32, parent: u32) -> Node {
      var next = position;
      let actor = (position.z >> 12u) & 1u;
      let destination = (action >> 4u) & 15u;
      let dropping = (action & 4096u) != 0u;
      var code = 0u;
      if (dropping) {
        let kind = (action >> 8u) & 3u;
        code = kind + 1u + actor * 5u;
        next.z -= 1u << ((actor * 3u + kind - 1u) * 2u);
      } else {
        let source = action & 15u;
        code = piece(position, source);
        let captured = piece(position, destination);
        if (captured != 0u) {
          let kind = (captured - 1u) % 5u;
          if (kind == 0u) { next = result(next, actor + 1u, 1u); }
          else {
            let reserveKind = select(kind - 1u, 2u, kind == 4u);
            next.z += 1u << ((actor * 3u + reserveKind) * 2u);
          }
        }
        next = setPiece(next, source, 0u);
        if ((code - 1u) % 5u == 3u && destination % 4u == select(0u, 3u, actor == 0u)) { code += 1u; }
      }
      next = setPiece(next, destination, code);
      let pending = (position.z >> 13u) & 3u;
      if (((next.w >> 9u) & 3u) == 0u && pending != 0u && pending != actor + 1u) {
        next = result(next, pending, 2u);
      }
      let reached = ((next.w >> 9u) & 3u) == 0u && !dropping && (code - 1u) % 5u == 0u &&
        destination % 4u == select(0u, 3u, actor == 0u);
      if (reached) { next.z = (next.z & ~(3u << 13u)) | ((actor + 1u) << 13u); }
      next.z ^= 4096u;
      var repetition = 0u;
      if (((next.w >> 9u) & 3u) == 0u) {
        repetition = 1u;
        if (reached && !threatened(next, destination, 1u - actor)) { next = result(next, actor + 1u, 3u); }
      }
      var score = evaluatePosition(next, params.perspective);
      let winner = (next.w >> 9u) & 3u;
      if (winner != 0u) { score = select(-1i, 1i, winner == params.perspective + 1u) * (100000i - i32(params.ply)); }
      return Node(next, parent, action, score, repetition);
    }
    fn enumerate(index: u32, emit: bool) -> u32 {
      let position = input[index].position;
      if (((position.w >> 9u) & 3u) != 0u) { return 0u; }
      let side = (position.z >> 12u) & 1u;
      let rows = 3u + ((position.z >> 15u) & 1u);
      var start = 0u;
      if (emit && index > 0u) { start = prefix[index - 1u]; }
      var count = 0u;
      for (var cell = 0u; cell < rows * 4u; cell++) {
        let code = piece(position, cell);
        if (code == 0u || (code - 1u) / 5u != side) { continue; }
        for (var dr = -1i; dr <= 1i; dr++) {
          for (var dc = -1i; dc <= 1i; dc++) {
            if ((dr == 0i && dc == 0i) || !allowed(code, dr, dc)) { continue; }
            let row = i32(cell / 4u) + dr;
            let col = i32(cell % 4u) + dc;
            if (row < 0i || row >= i32(rows) || col < 0i || col >= 4i) { continue; }
            let destination = u32(row * 4i + col);
            let occupied = piece(position, destination);
            if (occupied != 0u && (occupied - 1u) / 5u == side) { continue; }
            if (emit) { output[start + count] = child(position, cell | (destination << 4u), index); }
            count++;
          }
        }
      }
      for (var kind = 1u; kind <= 3u; kind++) {
        if (((position.z >> ((side * 3u + kind - 1u) * 2u)) & 3u) == 0u) { continue; }
        for (var destination = 0u; destination < rows * 4u; destination++) {
          if (piece(position, destination) != 0u) { continue; }
          if (emit) { output[start + count] = child(position, 4096u | (kind << 8u) | (destination << 4u), index); }
          count++;
        }
      }
      return count;
    }
    @compute @workgroup_size(64)
    fn countMoves(@builtin(global_invocation_id) id: vec3u, @builtin(num_workgroups) groups: vec3u) {
      let index = id.x + id.y * groups.x * 64u;
      if (index < arrayLength(&input)) { counts[index] = enumerate(index, false); }
    }
    @compute @workgroup_size(64)
    fn scan(@builtin(global_invocation_id) id: vec3u, @builtin(num_workgroups) groups: vec3u) {
      let index = id.x + id.y * groups.x * 64u;
      if (index >= arrayLength(&prefix)) { return; }
      var value = prefix[index];
      if (index >= params.stride) { value += min(prefix[index - params.stride], 0xffffffffu - value); }
      counts[index] = value;
    }
    @compute @workgroup_size(64)
    fn expand(@builtin(global_invocation_id) id: vec3u, @builtin(num_workgroups) groups: vec3u) {
      let index = id.x + id.y * groups.x * 64u;
      if (index < arrayLength(&input)) { let unused = enumerate(index, true); }
    }
    @compute @workgroup_size(64)
    fn markDraws(@builtin(global_invocation_id) id: vec3u, @builtin(num_workgroups) groups: vec3u) {
      let index = id.x + id.y * groups.x * 64u;
      if (index >= arrayLength(&prefix)) { return; }
      let node = prefix[index];
      output[node].position.w = 1u | (3u << 9u) | (4u << 11u);
      output[node].score = 0i;
    }
    @compute @workgroup_size(64)
    fn reduce(@builtin(global_invocation_id) id: vec3u, @builtin(num_workgroups) groups: vec3u) {
      let index = id.x + id.y * groups.x * 64u;
      if (index >= arrayLength(&output)) { return; }
      if (((output[index].position.w >> 9u) & 3u) != 0u) { return; }
      var start = 0u;
      if (index > 0u) { start = prefix[index - 1u]; }
      let end = prefix[index];
      if (start == end) { return; }
      let maximizing = ((output[index].position.z >> 12u) & 1u) == params.perspective;
      var best = select(2147483647i, -2147483647i, maximizing);
      for (var i = start; i < end; i++) {
        if (maximizing) { best = max(best, input[i].score); }
        else { best = min(best, input[i].score); }
      }
      output[index].score = best;
    }
  `;

  async function create(memoryMiB = defaultMemoryMiB) {
    const memoryBudgetBytes = memoryBytes(memoryMiB);
    if (!navigator.gpu) throw new Error('此瀏覽器或環境不支援 WebGPU。');
    const adapter = await navigator.gpu.requestAdapter();
    if (!adapter) throw new Error('找不到可用的 WebGPU 裝置。');
    const device = await adapter.requestDevice({ requiredLimits: {
      maxBufferSize: Math.min(memoryBudgetBytes, adapter.limits.maxBufferSize),
      maxStorageBufferBindingSize: Math.min(memoryBudgetBytes, adapter.limits.maxStorageBufferBindingSize)
    } });
    const { scoped } = PukaGpuEvaluator;
    const buffers = new Set();
    let allocatedBytes = 0, peakGpuBytes = 0;
    let failure = null;
    device.addEventListener('uncapturederror', event => { failure = event.error.message; event.preventDefault(); });
    device.lost.then(info => { if (info.reason !== 'destroyed') failure = `GPU 裝置中斷：${info.message}`; });
    const layerCapacity = Math.min(Math.floor(device.limits.maxStorageBufferBindingSize / 32),
      Math.floor(device.limits.maxBufferSize / 32), device.limits.maxComputeWorkgroupsPerDimension ** 2 * 64, 0xfffffffe);
    function check() { if (failure) throw new Error(failure); }
    function buffer(size, usage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC) {
      if (size > device.limits.maxBufferSize || allocatedBytes + size > memoryBudgetBytes) {
        throw new RangeError('GPU buffer 超過裝置限制或記憶體預算。');
      }
      const value = device.createBuffer({ size, usage });
      buffers.add(value);
      allocatedBytes += size;
      peakGpuBytes = Math.max(peakGpuBytes, allocatedBytes);
      return value;
    }
    function destroyBuffer(value) {
      if (buffers.delete(value)) { allocatedBytes -= value.size; value.destroy(); }
    }
    let staging = null, stagingSize = 0;
    async function read(value, size) {
      await scoped(device, () => {
        check();
        if (size > stagingSize) {
          if (staging) destroyBuffer(staging);
          staging = buffer(size, GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ);
          stagingSize = size;
        }
        const encoder = device.createCommandEncoder();
        encoder.copyBufferToBuffer(value, 0, staging, 0, size);
        device.queue.submit([encoder.finish()]);
      });
      await staging.mapAsync(GPUMapMode.READ);
      try { check(); return new Uint32Array(staging.getMappedRange(0, size).slice(0)); }
      finally { staging.unmap(); }
    }
    try {
      const module = device.createShaderModule({ code: shader });
      const compilation = await module.getCompilationInfo();
      const errors = compilation.messages.filter(message => message.type === 'error');
      if (errors.length) throw new Error(errors.map(message => `WGSL 第 ${message.lineNum} 行：${message.message}`).join('\n'));
      const pipelines = {};
      for (const entryPoint of ['countMoves', 'scan', 'expand', 'markDraws', 'reduce']) {
        pipelines[entryPoint] = await device.createComputePipelineAsync({ layout: 'auto', compute: { module, entryPoint } });
      }
      const dummy = await scoped(device, () => buffer(32));
      const dummyPrefix = await scoped(device, () => buffer(4));
      const dummyParams = await scoped(device, () => buffer(16, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST));
      function dispatch(encoder, entry, length, resources) {
        const pipeline = pipelines[entry];
        const bind = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries:
          resources.map(([binding, value]) => ({ binding, resource: { buffer: value } })) });
        const pass = encoder.beginComputePass();
        pass.setPipeline(pipeline);
        pass.setBindGroup(0, bind);
        pass.dispatchWorkgroups(...workgroupCounts(length, device.limits.maxComputeWorkgroupsPerDimension));
        pass.end();
      }
      async function submit(operation) {
        await scoped(device, () => {
          check();
          const encoder = device.createCommandEncoder();
          operation(encoder);
          device.queue.submit([encoder.finish()]);
        });
        check();
      }
      return {
        layerCapacity, memoryBudgetBytes,
        get allocatedBytes() { return allocatedBytes; },
        get peakGpuBytes() { return peakGpuBytes; },
        requiredBytes(layer, nextNodes) {
          return estimatePeakBytes(allocatedBytes, stagingSize, layer.words.length / 8, nextNodes);
        },
        async upload(words) {
          peakGpuBytes = allocatedBytes;
          const value = await scoped(device, () => buffer(words.byteLength));
          await scoped(device, () => device.queue.writeBuffer(value, 0, words));
          return { words, buffer: value, prefix: null };
        },
        async plan(layer) {
          const count = layer.words.length / 8;
          const first = await scoped(device, () => buffer(count * 4));
          const second = await scoped(device, () => buffer(count * 4));
          const params = [];
          let current = first, next = second;
          try {
            await submit(encoder => {
              dispatch(encoder, 'countMoves', count, [[0, layer.buffer], [1, dummy], [2, first], [3, dummyPrefix],
                [4, dummyParams]]);
              // Separate dispatches provide the global synchronization required by the inclusive scan.
              for (let stride = 1; stride < count; stride *= 2) {
                const uniform = buffer(16, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
                params.push(uniform);
                device.queue.writeBuffer(uniform, 0, new Uint32Array([stride, 0, 0, 0]));
                dispatch(encoder, 'scan', count, [[2, next], [3, current], [4, uniform]]);
                [current, next] = [next, current];
              }
            });
            const prefix = await read(current, count * 4);
            let previous = 0, blocked = false;
            for (let i = 0; i < count; i++) {
              if (prefix[i] === previous && ((layer.words[i * 8 + 3] >>> 9) & 3) === 0) blocked = true;
              previous = prefix[i];
            }
            const total = prefix.at(-1);
            const overflow = total === 0xffffffff;
            layer.prefix = current;
            destroyBuffer(next);
            return { total, blocked: blocked && !overflow, overflow, prefix };
          } catch (error) {
            destroyBuffer(first); destroyBuffer(second);
            throw error;
          } finally { for (const uniform of params) destroyBuffer(uniform); }
        },
        async expand(layer, plan, ply, side) {
          const value = await scoped(device, () => buffer(plan.total * 32));
          const params = await scoped(device, () => buffer(16, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST));
          try {
            await scoped(device, () => device.queue.writeBuffer(params, 0, new Uint32Array([0, ply, side === 'left' ? 0 : 1, 0])));
            await submit(encoder => dispatch(encoder, 'expand', layer.words.length / 8,
              [[0, layer.buffer], [1, value], [3, layer.prefix], [4, params]]));
            return { words: await read(value, plan.total * 32), buffer: value, prefix: null };
          } catch (error) { destroyBuffer(value); throw error; }
          finally { destroyBuffer(params); }
        },
        async update(layer, draws) {
          if (!draws.length) return;
          if (allocatedBytes + draws.byteLength > memoryBudgetBytes ||
              draws.byteLength > device.limits.maxBufferSize ||
              draws.byteLength > device.limits.maxStorageBufferBindingSize) {
            await scoped(device, () => { check(); device.queue.writeBuffer(layer.buffer, 0, layer.words); });
            return;
          }
          const indices = await scoped(device, () => buffer(draws.byteLength));
          try {
            await scoped(device, () => device.queue.writeBuffer(indices, 0, draws));
            await submit(encoder => dispatch(encoder, 'markDraws', draws.length,
              [[1, layer.buffer], [3, indices]]));
          } finally { destroyBuffer(indices); }
        },
        async reduce(layers, side) {
          const params = await scoped(device, () => buffer(16, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST));
          try {
            await scoped(device, () => device.queue.writeBuffer(params, 0, new Uint32Array([0, 0, side === 'left' ? 0 : 1, 0])));
            await submit(encoder => {
              for (let i = layers.length - 2; i > 0; i--) {
                dispatch(encoder, 'reduce', layers[i].words.length / 8,
                  [[0, layers[i + 1].buffer], [1, layers[i].buffer], [3, layers[i].prefix], [4, params]]);
              }
            });
            const words = await read(layers[1].buffer, layers[1].words.byteLength);
            const values = new Int32Array(words.length / 8);
            for (let i = 0; i < values.length; i++) values[i] = words[i * 8 + 6];
            return values;
          } finally { destroyBuffer(params); }
        },
        release(layer) {
          destroyBuffer(layer.buffer);
          if (layer.prefix) destroyBuffer(layer.prefix);
        },
        destroy() { for (const value of Array.from(buffers)) destroyBuffer(value); device.destroy(); }
      };
    } catch (error) {
      for (const value of buffers) value.destroy();
      device.destroy();
      throw error;
    }
  }

  globalThis.PukaGpuBfs = { create, shader, memoryBytes, estimatePeakBytes, workgroupCounts, defaultMemoryMiB };
})();