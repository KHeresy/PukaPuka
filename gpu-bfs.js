(() => {
  const defaultMemoryMiB = 256;
  function memoryBytes(memoryMiB = defaultMemoryMiB) {
    if (!Number.isInteger(memoryMiB) || memoryMiB < 1 || memoryMiB > 16384) {
      throw new RangeError('GPU 記憶體預算必須為 1 至 16384 MiB 的整數。');
    }
    return memoryMiB * 1024 * 1024;
  }
  function estimatePeakBytes(allocatedBytes, cursorBytes, parentNodes, nextNodes) {
    return nextNodes === undefined
      ? allocatedBytes + parentNodes * 8 + Math.ceil(Math.log2(parentNodes)) * 16
      : allocatedBytes + nextNodes * 32 + Math.max(0, nextNodes * 4 - cursorBytes);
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
    @group(0) @binding(5) var<storage, read> history: array<vec4u>;
    @group(0) @binding(6) var<storage, read_write> cursors: array<u32>;
    @group(0) @binding(7) var<storage, read_write> summary: array<atomic<u32>>;

    fn historyCount(position: vec4u) -> u32 {
      var hash = 2166136261u;
      for (var i = 0u; i < 3u; i++) { hash = (hash ^ position[i]) * 16777619u; }
      let capacity = arrayLength(&history);
      var slot = hash % capacity;
      for (var probe = 0u; probe < capacity; probe++) {
        let entry = history[slot];
        if (entry.w == 0u) { return 0u; }
        if (all(entry.xyz == position.xyz)) { return entry.w; }
        slot = (slot + 1u) % capacity;
      }
      return 0u;
    }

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
      if (index < arrayLength(&input)) {
        let count = enumerate(index, false);
        counts[index] = count;
        if (count == 0u && ((input[index].position.w >> 9u) & 3u) == 0u) { atomicOr(&summary[1], 1u); }
      }
    }
    @compute @workgroup_size(64)
    fn scan(@builtin(global_invocation_id) id: vec3u, @builtin(num_workgroups) groups: vec3u) {
      let index = id.x + id.y * groups.x * 64u;
      if (index >= arrayLength(&prefix)) { return; }
      var value = prefix[index];
      if (index >= params.stride) { value += min(prefix[index - params.stride], 0xffffffffu - value); }
      counts[index] = value;
    }
    @compute @workgroup_size(1)
    fn summarize() {
      let total = prefix[arrayLength(&prefix) - 1u];
      atomicStore(&summary[0], total);
      atomicStore(&summary[2], select(0u, 1u, total == 0xffffffffu));
    }
    @compute @workgroup_size(64)
    fn expand(@builtin(global_invocation_id) id: vec3u, @builtin(num_workgroups) groups: vec3u) {
      let index = id.x + id.y * groups.x * 64u;
      if (index < arrayLength(&input)) { let unused = enumerate(index, true); }
    }
    @compute @workgroup_size(64)
    fn beginRepetitions(@builtin(global_invocation_id) id: vec3u, @builtin(num_workgroups) groups: vec3u) {
      let index = id.x + id.y * groups.x * 64u;
      if (index >= arrayLength(&output)) { return; }
      cursors[index] = output[index].parent;
      if (output[index].repetition != 0u) {
        output[index].repetition = min(3u, historyCount(output[index].position) + 1u);
      }
    }
    @compute @workgroup_size(64)
    fn ancestorRepetitions(@builtin(global_invocation_id) id: vec3u, @builtin(num_workgroups) groups: vec3u) {
      let index = id.x + id.y * groups.x * 64u;
      if (index >= arrayLength(&output)) { return; }
      if (output[index].repetition == 0u || output[index].repetition >= 3u) { return; }
      let ancestor = input[cursors[index]];
      if (all(ancestor.position.xyz == output[index].position.xyz)) { output[index].repetition++; }
      cursors[index] = ancestor.parent;
    }
    @compute @workgroup_size(64)
    fn finishRepetitions(@builtin(global_invocation_id) id: vec3u, @builtin(num_workgroups) groups: vec3u) {
      let index = id.x + id.y * groups.x * 64u;
      if (index >= arrayLength(&output)) { return; }
      if (output[index].repetition >= 3u) {
        output[index].position = result(output[index].position, 3u, 4u);
        output[index].score = 0i;
      }
      output[index].repetition = 0u;
    }
    @compute @workgroup_size(64)
    fn packRoots(@builtin(global_invocation_id) id: vec3u, @builtin(num_workgroups) groups: vec3u) {
      let index = id.x + id.y * groups.x * 64u;
      if (index >= arrayLength(&input)) { return; }
      counts[index * 2u] = input[index].action;
      counts[index * 2u + 1u] = bitcast<u32>(input[index].score);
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
      if (size > device.limits.maxBufferSize || ((usage & GPUBufferUsage.STORAGE) && size > device.limits.maxStorageBufferBindingSize) ||
          allocatedBytes + size > memoryBudgetBytes) {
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
    let staging = null, stagingSize = 0, cursor = null, historyBuffer = null, rootResults = null;
    let readbackBytes = 0, uploadBytes = 0;
    function write(value, words) {
      check();
      device.queue.writeBuffer(value, 0, words);
      uploadBytes += words.byteLength;
    }
    function ensureStaging(size) {
      if (size > stagingSize) {
        if (staging) destroyBuffer(staging);
        staging = null; stagingSize = 0;
        staging = buffer(size, GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ);
        stagingSize = size;
      }
    }
    async function read(value, size, diagnostic = false) {
      let target;
      try {
        await scoped(device, () => {
          check();
          if (diagnostic) target = buffer(size, GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ);
          else { ensureStaging(size); target = staging; }
          const encoder = device.createCommandEncoder();
          encoder.copyBufferToBuffer(value, 0, target, 0, size);
          device.queue.submit([encoder.finish()]);
        });
        await target.mapAsync(GPUMapMode.READ, 0, size);
        try {
          check();
          if (!diagnostic) readbackBytes += size;
          return new Uint32Array(target.getMappedRange(0, size).slice(0));
        } finally { target.unmap(); }
      } finally { if (diagnostic && target) destroyBuffer(target); }
    }
    try {
      const module = device.createShaderModule({ code: shader });
      const compilation = await module.getCompilationInfo();
      const errors = compilation.messages.filter(message => message.type === 'error');
      if (errors.length) throw new Error(errors.map(message => `WGSL 第 ${message.lineNum} 行：${message.message}`).join('\n'));
      const pipelines = {};
      for (const entryPoint of ['countMoves', 'scan', 'summarize', 'expand', 'beginRepetitions',
        'ancestorRepetitions', 'finishRepetitions', 'reduce', 'packRoots']) {
        pipelines[entryPoint] = await device.createComputePipelineAsync({ layout: 'auto', compute: { module, entryPoint } });
      }
      const dummy = await scoped(device, () => buffer(32));
      const dummyPrefix = await scoped(device, () => buffer(4));
      const dummyParams = await scoped(device, () => buffer(16, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST));
      const summaryBuffer = await scoped(device, () => buffer(12));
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
        get transfers() { return { readbackBytes, uploadBytes }; },
        setupBytes(historyBytes, rootActions) {
          return allocatedBytes + 32 + historyBytes + rootActions * 8 + Math.max(0, Math.max(12, rootActions * 8) - stagingSize);
        },
        async prepare(historyWords, rootActions) {
          if (historyBuffer || rootResults || cursor) throw new Error('GPU 搜尋資源尚未釋放。');
          peakGpuBytes = allocatedBytes;
          readbackBytes = 0; uploadBytes = 0;
          await scoped(device, () => {
            historyBuffer = buffer(historyWords.byteLength);
            rootResults = buffer(rootActions * 8);
            ensureStaging(Math.max(12, rootActions * 8));
            write(historyBuffer, historyWords);
          });
        },
        requiredBytes(layer, nextNodes) {
          return estimatePeakBytes(allocatedBytes, cursor?.size || 0, layer.count, nextNodes);
        },
        async upload(words) {
          let value;
          try {
            await scoped(device, () => { value = buffer(words.byteLength); write(value, words); });
            return { count: words.length / 8, buffer: value, prefix: null };
          } catch (error) { if (value) destroyBuffer(value); throw error; }
        },
        async plan(layer) {
          const count = layer.count;
          let first, second;
          const params = [];
          try {
            await scoped(device, () => { first = buffer(count * 4); second = buffer(count * 4); });
            let current = first, next = second;
            await submit(encoder => {
              encoder.clearBuffer(summaryBuffer);
              dispatch(encoder, 'countMoves', count, [[0, layer.buffer], [1, dummy], [2, first], [3, dummyPrefix],
                [4, dummyParams], [7, summaryBuffer]]);
              // Separate dispatches provide the global synchronization required by the inclusive scan.
              for (let stride = 1; stride < count; stride *= 2) {
                const uniform = buffer(16, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
                params.push(uniform);
                write(uniform, new Uint32Array([stride, 0, 0, 0]));
                dispatch(encoder, 'scan', count, [[2, next], [3, current], [4, uniform]]);
                [current, next] = [next, current];
              }
              dispatch(encoder, 'summarize', 1, [[3, current], [7, summaryBuffer]]);
            });
            const summary = await read(summaryBuffer, 12);
            const total = summary[0], overflow = summary[2] !== 0;
            layer.prefix = current;
            destroyBuffer(next);
            return { total, blocked: summary[1] !== 0 && !overflow, overflow };
          } catch (error) {
            if (first) destroyBuffer(first);
            if (second) destroyBuffer(second);
            throw error;
          } finally { for (const uniform of params) destroyBuffer(uniform); }
        },
        async expand(layer, plan, ply, side) {
          let value;
          try {
            await scoped(device, () => {
              value = buffer(plan.total * 32);
              if (!cursor || cursor.size < plan.total * 4) {
                if (cursor) destroyBuffer(cursor);
                cursor = null;
                cursor = buffer(plan.total * 4);
              }
              write(dummyParams, new Uint32Array([0, ply, side === 'left' ? 0 : 1, 0]));
            });
            await submit(encoder => dispatch(encoder, 'expand', layer.count,
              [[0, layer.buffer], [1, value], [3, layer.prefix], [4, dummyParams]]));
            return { count: plan.total, buffer: value, prefix: null };
          } catch (error) { if (value) destroyBuffer(value); throw error; }
        },
        async markRepetitions(layers) {
          const child = layers.at(-1);
          await submit(encoder => {
            dispatch(encoder, 'beginRepetitions', child.count, [[1, child.buffer], [5, historyBuffer], [6, cursor]]);
            // Each pass binds only one ancestor layer, regardless of search depth.
            for (let level = layers.length - 2; level > 0; level--) {
              dispatch(encoder, 'ancestorRepetitions', child.count, [[0, layers[level].buffer], [1, child.buffer], [6, cursor]]);
            }
            dispatch(encoder, 'finishRepetitions', child.count, [[1, child.buffer]]);
          });
        },
        async reduce(layers, side) {
          if (layers[1].count * 8 !== rootResults.size) throw new Error('GPU BFS 根走法數量不一致。');
          await scoped(device, () => write(dummyParams, new Uint32Array([0, 0, side === 'left' ? 0 : 1, 0])));
          await submit(encoder => {
            for (let i = layers.length - 2; i > 0; i--) {
              dispatch(encoder, 'reduce', layers[i].count,
                [[0, layers[i + 1].buffer], [1, layers[i].buffer], [3, layers[i].prefix], [4, dummyParams]]);
            }
            dispatch(encoder, 'packRoots', layers[1].count, [[0, layers[1].buffer], [2, rootResults]]);
          });
          return read(rootResults, rootResults.size);
        },
        async inspect(layer, prefix = false) {
          const value = prefix ? layer.prefix : layer.buffer;
          return read(value, value.size, true);
        },
        releaseSearch() {
          for (const value of [historyBuffer, rootResults, cursor]) if (value) destroyBuffer(value);
          historyBuffer = null; rootResults = null; cursor = null;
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