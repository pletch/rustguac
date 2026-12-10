// WebGPU external-texture probe for AVC444 combining without copyTo().
//
// Question 1 (calibration): when a decoded VideoFrame is imported with
// importExternalTexture() and read with textureLoad(), is the result an
// unclamped, unquantized affine function of the frame's exact Y/U/V codes,
// with nearest-neighbor chroma? If so the codes can be recovered exactly by
// inverting that function in a shader. Ground truth is the same frame read
// back with copyTo().
//
// Question 2 (cost): what does import + a combine-shaped pass cost compared
// with copyTo() of the same frame, on the main thread and on the GPU?

const log = (s) => { document.getElementById('log').textContent += s + '\n'; console.log('[probe] ' + s); };
const b64ToBytes = (b64) => { const s = atob(b64); const u = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i); return u; };
const median = (a) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return s[s.length >> 1]; };
const r3 = (x) => x == null ? null : Math.round(x * 1000) / 1000;

// ---- Annex B -> access units ------------------------------------------------
function annexbAccessUnits(bytes) {
  const starts = [];
  for (let i = 0; i + 3 < bytes.length; i++) {
    if (bytes[i] === 0 && bytes[i + 1] === 0 && (bytes[i + 2] === 1 || (bytes[i + 2] === 0 && bytes[i + 3] === 1))) {
      const sc = bytes[i + 2] === 1 ? 3 : 4;
      starts.push({ at: i, payload: i + sc });
      i += sc - 1;
    }
  }
  const nals = starts.map((s, k) => ({ start: s.at, end: k + 1 < starts.length ? starts[k + 1].at : bytes.length, type: bytes[s.payload] & 0x1f, payload: s.payload }));
  const aus = []; let cur = null; let sps = null;
  for (const n of nals) {
    if (!cur) cur = { start: n.start, key: false };
    if (n.type === 7 && !sps) sps = bytes.subarray(n.payload, n.end);
    if (n.type === 5) cur.key = true;
    if (n.type === 1 || n.type === 5) { cur.end = n.end; aus.push(cur); cur = null; }
  }
  const hex = (b) => b.toString(16).padStart(2, '0');
  const codec = 'avc1.' + hex(sps[1]) + hex(sps[2]) + hex(sps[3]);
  return { codec, aus: aus.map((a) => ({ key: a.key, data: bytes.subarray(a.start, a.end) })) };
}

// ---- decode helper: calls onFrame(frame) sequentially, awaiting each ---------
async function decodeAll(stream, config, onFrame, maxFrames) {
  const queue = []; let wake = null; let error = null; let done = false;
  const dec = new VideoDecoder({
    output: (f) => { queue.push(f); if (wake) { wake(); wake = null; } },
    error: (e) => { error = e; if (wake) { wake(); wake = null; } },
  });
  dec.configure(config);
  let ts = 0;
  for (const au of stream.aus) dec.decode(new EncodedVideoChunk({ type: au.key ? 'key' : 'delta', timestamp: ts++ * 33333, data: au.data }));
  const flushed = dec.flush().then(() => { done = true; }, (e) => { error = error || e; done = true; }).finally(() => { if (wake) { wake(); wake = null; } });
  let n = 0;
  while (true) {
    if (queue.length) {
      const f = queue.shift();
      if (n < maxFrames) { try { await onFrame(f, n); } catch (e) { f.close(); throw e; } } else f.close();
      n++;
      continue;
    }
    if (error) throw error;
    if (done) break;
    await new Promise((r) => { wake = r; });
  }
  await flushed;
  if (dec.state !== 'closed') dec.close();
  return n;
}

// ---- ground truth planes via copyTo --------------------------------------------
async function truthPlanes(frame) {
  const w = frame.visibleRect.width, h = frame.visibleRect.height;
  const buf = new Uint8Array(frame.allocationSize());
  const layout = await frame.copyTo(buf);
  const Y = (x, y) => buf[layout[0].offset + y * layout[0].stride + x];
  let U, V;
  if (frame.format === 'NV12') {
    U = (x, y) => buf[layout[1].offset + (y >> 1) * layout[1].stride + (x >> 1) * 2];
    V = (x, y) => buf[layout[1].offset + (y >> 1) * layout[1].stride + (x >> 1) * 2 + 1];
  } else if (frame.format === 'I420') {
    U = (x, y) => buf[layout[1].offset + (y >> 1) * layout[1].stride + (x >> 1)];
    V = (x, y) => buf[layout[2].offset + (y >> 1) * layout[2].stride + (x >> 1)];
  } else throw new Error('unhandled pixel format ' + frame.format);
  return { w, h, Y, U, V };
}

// ---- linear algebra --------------------------------------------------------------
function solve(A, b) { // Gaussian elimination, A n x n (array of arrays), b n
  const n = b.length; const M = A.map((r, i) => [...r, b[i]]);
  for (let c = 0; c < n; c++) {
    let p = c; for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    [M[c], M[p]] = [M[p], M[c]];
    for (let r = 0; r < n; r++) if (r !== c) { const k = M[r][c] / M[c][c]; for (let j = c; j <= n; j++) M[r][j] -= k * M[c][j]; }
  }
  return M.map((r, i) => r[n] / r[i]);
}
function inv3(m) {
  const [a, b, c] = m[0], [d, e, f] = m[1], [g, h, i] = m[2];
  const A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g;
  const det = a * A + b * B + c * C;
  return [[A / det, -(b * i - c * h) / det, (b * f - c * e) / det],
          [B / det, (a * i - c * g) / det, -(a * f - c * d) / det],
          [C / det, -(a * h - b * g) / det, (a * e - b * d) / det]];
}

// ---- WebGPU setup ----------------------------------------------------------------
let device, adapterInfo, hasTimestamps;
async function initGpu() {
  if (!navigator.gpu) throw new Error('navigator.gpu missing (WebGPU unavailable)');
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('no WebGPU adapter');
  adapterInfo = adapter.info ? { vendor: adapter.info.vendor, architecture: adapter.info.architecture, device: adapter.info.device, description: adapter.info.description } : null;
  hasTimestamps = adapter.features.has('timestamp-query');
  device = await adapter.requestDevice({ requiredFeatures: hasTimestamps ? ['timestamp-query'] : [], requiredLimits: { maxStorageBufferBindingSize: adapter.limits.maxStorageBufferBindingSize, maxBufferSize: adapter.limits.maxBufferSize } });
  device.lost.then((i) => log('DEVICE LOST: ' + i.message));
}

const LOAD_WGSL = `
@group(0) @binding(0) var t: texture_external;
@group(0) @binding(1) var<storage, read_write> outp: array<vec4f>;
@group(0) @binding(2) var<uniform> dims: vec2u;
@compute @workgroup_size(8, 8) fn main(@builtin(global_invocation_id) g: vec3u) {
  if (g.x >= dims.x || g.y >= dims.y) { return; }
  outp[g.y * dims.x + g.x] = textureLoad(t, g.xy);
}`;

// Combine-shaped pass: load both views, invert the matrix, recover codes,
// write a result. Not a correct AVC444 unpack -- it costs what one would.
const COMBINE_WGSL = `
@group(0) @binding(0) var mainTex: texture_external;
@group(0) @binding(1) var auxTex: texture_external;
@group(0) @binding(2) var dst: texture_storage_2d<rgba8unorm, write>;
@group(0) @binding(3) var<uniform> inv: mat4x4f;
fn codes(t: texture_external, p: vec2u) -> vec3f {
  let rgb = textureLoad(t, p).rgb;
  return round((inv * vec4f(rgb, 1.0)).xyz * 255.0) / 255.0;
}
@compute @workgroup_size(8, 8) fn main(@builtin(global_invocation_id) g: vec3u) {
  let d = textureDimensions(dst);
  if (g.x >= d.x || g.y >= d.y) { return; }
  let m = codes(mainTex, g.xy);
  let a = codes(auxTex, (g.xy >> vec2u(1u)) * vec2u(2u));
  let y = m.x; let u = 0.5 * (m.y + a.y); let v = 0.5 * (m.z + a.x);
  textureStore(dst, g.xy, vec4f(y + 1.5748 * (v - 0.5), y - 0.1873 * (u - 0.5) - 0.4681 * (v - 0.5), y + 1.8556 * (u - 0.5), 1.0));
}`;

// ---- calibration -----------------------------------------------------------------
async function readExternal(frame) {
  const w = frame.displayWidth, h = frame.displayHeight;
  const pipe = device.createComputePipeline({ layout: 'auto', compute: { module: device.createShaderModule({ code: LOAD_WGSL }), entryPoint: 'main' } });
  const size = w * h * 16;
  const out = device.createBuffer({ size, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
  const rd = device.createBuffer({ size, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
  const dims = device.createBuffer({ size: 8, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  device.queue.writeBuffer(dims, 0, new Uint32Array([w, h]));
  device.pushErrorScope('validation');
  const ext = device.importExternalTexture({ source: frame });
  const bg = device.createBindGroup({ layout: pipe.getBindGroupLayout(0), entries: [{ binding: 0, resource: ext }, { binding: 1, resource: { buffer: out } }, { binding: 2, resource: { buffer: dims } }] });
  const enc = device.createCommandEncoder();
  const pass = enc.beginComputePass(); pass.setPipeline(pipe); pass.setBindGroup(0, bg); pass.dispatchWorkgroups(Math.ceil(w / 8), Math.ceil(h / 8)); pass.end();
  enc.copyBufferToBuffer(out, 0, rd, 0, size);
  device.queue.submit([enc.finish()]);
  const err = await device.popErrorScope();
  if (err) throw new Error('WebGPU validation: ' + err.message);
  await rd.mapAsync(GPUMapMode.READ);
  const data = new Float32Array(rd.getMappedRange().slice(0));
  rd.unmap(); out.destroy(); rd.destroy(); dims.destroy();
  return { w, h, data };
}

function analyse(truth, obs) {
  const { w, h } = truth; const N = w * h; const d = obs.data;
  if (obs.w !== w || obs.h !== h) return { error: `size mismatch truth ${w}x${h} vs external ${obs.w}x${obs.h}` };
  // Out-of-range and on-grid (RGBA8-quantized) counts.
  let below = 0, above = 0, onGrid = 0, minV = Infinity, maxV = -Infinity;
  for (let i = 0; i < N; i++) for (let c = 0; c < 3; c++) {
    const v = d[i * 4 + c];
    if (v < -1e-6) below++; if (v > 1 + 1e-6) above++;
    if (v < minV) minV = v; if (v > maxV) maxV = v;
    if (Math.abs(v * 255 - Math.round(v * 255)) < 1e-4) onGrid++;
  }
  // Least-squares affine fit rgb = M * [Y U V 1]/255, chroma nearest at (x>>1, y>>1).
  const XtX = [[0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0]]; const Xtr = [[0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0]];
  const yuv = new Float64Array(N * 3);
  for (let y = 0, i = 0; y < h; y++) for (let x = 0; x < w; x++, i++) {
    const r = [truth.Y(x, y) / 255, truth.U(x, y) / 255, truth.V(x, y) / 255, 1];
    yuv[i * 3] = r[0]; yuv[i * 3 + 1] = r[1]; yuv[i * 3 + 2] = r[2];
    for (let a = 0; a < 4; a++) { for (let b = 0; b < 4; b++) XtX[a][b] += r[a] * r[b]; for (let c = 0; c < 3; c++) Xtr[c][a] += r[a] * d[i * 4 + c]; }
  }
  const M = [0, 1, 2].map((c) => solve(XtX, Xtr[c]));
  let maxRes = 0, sumSq = 0, bigRes = 0;
  for (let i = 0; i < N; i++) for (let c = 0; c < 3; c++) {
    const p = M[c][0] * yuv[i * 3] + M[c][1] * yuv[i * 3 + 1] + M[c][2] * yuv[i * 3 + 2] + M[c][3];
    const e = Math.abs(p - d[i * 4 + c]); sumSq += e * e; if (e > maxRes) maxRes = e; if (e > 0.5 / 255) bigRes++;
  }
  // Invert the fit and recover codes.
  const Mi = inv3(M.map((r) => r.slice(0, 3))); const off = M.map((r) => r[3]);
  let exact = 0, maxErr = 0; const errByPlane = [0, 0, 0];
  for (let i = 0; i < N; i++) {
    const rr = [d[i * 4] - off[0], d[i * 4 + 1] - off[1], d[i * 4 + 2] - off[2]];
    let ok = true;
    for (let k = 0; k < 3; k++) {
      const code = Math.round((Mi[k][0] * rr[0] + Mi[k][1] * rr[1] + Mi[k][2] * rr[2]) * 255);
      const e = Math.abs(code - Math.round(yuv[i * 3 + k] * 255));
      if (e) { ok = false; errByPlane[k]++; } if (e > maxErr) maxErr = e;
    }
    if (ok) exact++;
  }
  return {
    rgbRange: [r3(minV), r3(maxV)], outOfRange: { below, above }, onRgba8GridPct: r3(100 * onGrid / (N * 3)),
    fit: M.map((r) => r.map((v) => Math.round(v * 1e5) / 1e5)), fitMaxResidual255: r3(maxRes * 255), fitRms255: r3(Math.sqrt(sumSq / (N * 3)) * 255), residualsOverHalfCode: bigRes,
    recoveredExactPct: Math.round(1e4 * exact / N) / 100, recoverMaxCodeError: maxErr, wrongCodesYUV: errByPlane,
  };
}

const COLOR_VARIANTS = {
  'stream': undefined,
  'bt709-srgb-full': { matrix: 'bt709', primaries: 'bt709', transfer: 'iec61966-2-1', fullRange: true },
  'rgb-identity': { matrix: 'rgb', primaries: 'bt709', transfer: 'iec61966-2-1', fullRange: true },
};

async function calibrate(stream, report) {
  for (const hw of ['prefer-hardware', 'no-preference', 'prefer-software']) {
    for (const [name, cs] of Object.entries(COLOR_VARIANTS)) {
      const key = `${hw} / ${name}`;
      const config = { codec: stream.codec, hardwareAcceleration: hw, optimizeForLatency: true };
      if (cs) config.colorSpace = cs;
      const res = { config: { hw, colorSpace: name } };
      try {
        const sup = await VideoDecoder.isConfigSupported(config);
        res.supported = sup.supported;
        if (!sup.supported) { report.calibration[key] = res; log(`${key}: not supported`); continue; }
        res.frames = [];
        await decodeAll(stream, config, async (f, n) => {
          try {
            const info = { n, format: f.format, coded: `${f.codedWidth}x${f.codedHeight}`, colorSpace: f.colorSpace.toJSON() };
            const obs = await readExternal(f);
            const truth = await truthPlanes(f);
            Object.assign(info, analyse(truth, obs));
            res.frames.push(info);
            log(`${key} frame ${n}: fmt=${info.format} range=${JSON.stringify(info.rgbRange)} oob=${info.outOfRange.below}/${info.outOfRange.above} grid=${info.onRgba8GridPct}% fitRes=${info.fitMaxResidual255} exact=${info.recoveredExactPct}%`);
          } finally { f.close(); }
        }, 2);
      } catch (e) { res.error = String(e && e.message || e); log(`${key}: ERROR ${res.error}`); }
      report.calibration[key] = res;
    }
  }
}

// ---- cost ------------------------------------------------------------------------
async function measureCost(stream, report) {
  const config = { codec: stream.codec, hardwareAcceleration: 'prefer-hardware', optimizeForLatency: true };
  const sup = await VideoDecoder.isConfigSupported(config);
  if (!sup.supported) { report.cost = { error: 'prefer-hardware not supported at perf size' }; log('cost: prefer-hardware not supported'); return; }
  const pipe = device.createComputePipeline({ layout: 'auto', compute: { module: device.createShaderModule({ code: COMBINE_WGSL }), entryPoint: 'main' } });
  const invBuf = device.createBuffer({ size: 64, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  // BT.709 full-range inverse (column-major mat4x4), RGB -> YUV codes/255.
  device.queue.writeBuffer(invBuf, 0, new Float32Array([0.2126, -0.1146, 0.5, 0, 0.7152, -0.3854, -0.4542, 0, 0.0722, 0.5, -0.0458, 0, 0, 0.5, 0.5, 1]));
  let dst = null, qs = null, qbuf = null, qrd = null;
  if (hasTimestamps) {
    qs = device.createQuerySet({ type: 'timestamp', count: 2 });
    qbuf = device.createBuffer({ size: 16, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC });
    qrd = device.createBuffer({ size: 16, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
  }
  const t = { importSubmitMs: [], gpuDoneMs: [], gpuExecMs: [], copySyncMs: [], copyTotalMs: [] };
  let prev = null; let info = null; let copyBuf = null;
  await decodeAll(stream, config, async (f, n) => {
    if (!info) info = { format: f.format, size: `${f.displayWidth}x${f.displayHeight}`, colorSpace: f.colorSpace.toJSON() };
    if (!dst) dst = device.createTexture({ size: [f.displayWidth, f.displayHeight], format: 'rgba8unorm', usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING });
    const aux = prev || f;
    const doImport = async () => {
      const t0 = performance.now();
      const em = device.importExternalTexture({ source: f });
      const ea = aux === f ? em : device.importExternalTexture({ source: aux });
      const bg = device.createBindGroup({ layout: pipe.getBindGroupLayout(0), entries: [{ binding: 0, resource: em }, { binding: 1, resource: ea }, { binding: 2, resource: dst.createView() }, { binding: 3, resource: { buffer: invBuf } }] });
      const enc = device.createCommandEncoder();
      const pass = enc.beginComputePass(qs ? { timestampWrites: { querySet: qs, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 } } : undefined);
      pass.setPipeline(pipe); pass.setBindGroup(0, bg); pass.dispatchWorkgroups(Math.ceil(f.displayWidth / 8), Math.ceil(f.displayHeight / 8)); pass.end();
      if (qs) { enc.resolveQuerySet(qs, 0, 2, qbuf, 0); enc.copyBufferToBuffer(qbuf, 0, qrd, 0, 16); }
      device.queue.submit([enc.finish()]);
      const t1 = performance.now();
      await device.queue.onSubmittedWorkDone();
      const t2 = performance.now();
      if (n > 2) { t.importSubmitMs.push(t1 - t0); t.gpuDoneMs.push(t2 - t0); }
      if (qs) { await qrd.mapAsync(GPUMapMode.READ); const ts = new BigUint64Array(qrd.getMappedRange()); const ns = Number(ts[1] - ts[0]); qrd.unmap(); if (n > 2) t.gpuExecMs.push(ns / 1e6); }
    };
    const doCopy = async () => {
      if (!copyBuf) copyBuf = new Uint8Array(f.allocationSize());
      const t0 = performance.now(); const p = f.copyTo(copyBuf); const t1 = performance.now(); await p; const t2 = performance.now();
      if (n > 2) { t.copySyncMs.push(t1 - t0); t.copyTotalMs.push(t2 - t0); }
    };
    if (n & 1) { await doImport(); await doCopy(); } else { await doCopy(); await doImport(); }
    if (prev) prev.close();
    prev = f;
  }, 1000);
  if (prev) prev.close();
  const s = {}; for (const [k, v] of Object.entries(t)) s[k] = { median: r3(median(v)), max: r3(v.length ? Math.max(...v) : null), n: v.length };
  report.cost = { frame: info, timestampQuery: hasTimestamps, ...s };
  log('cost: ' + JSON.stringify(report.cost));
}

// ---- main ------------------------------------------------------------------------
async function run() {
  const btn = document.getElementById('go'); btn.disabled = true;
  document.getElementById('log').textContent = '';
  const report = { ua: navigator.userAgent, when: new Date().toISOString(), calibration: {} };
  try {
    await initGpu();
    report.adapter = adapterInfo; report.timestampQuery = hasTimestamps;
    log('adapter: ' + JSON.stringify(adapterInfo));
    const calib = annexbAccessUnits(b64ToBytes(CALIB_B64));
    log(`calibration stream ${calib.codec}, ${calib.aus.length} access units`);
    await calibrate(calib, report);
    const perf = annexbAccessUnits(b64ToBytes(PERF_B64));
    log(`cost stream ${perf.codec}, ${perf.aus.length} access units`);
    await measureCost(perf, report);
  } catch (e) { report.fatal = String(e && e.stack || e); log('FATAL ' + report.fatal); }
  report.verdict = verdict(report);
  log('\nVERDICT: ' + report.verdict);
  document.getElementById('out').value = JSON.stringify(report, null, 1);
  btn.disabled = false;
}

function verdict(r) {
  const hw = Object.entries(r.calibration).filter(([k]) => k.startsWith('prefer-hardware'));
  const lines = [];
  for (const [k, v] of hw) {
    if (!v.frames || !v.frames.length) { lines.push(`${k}: ${v.error || (v.supported === false ? 'unsupported' : 'no frames')}`); continue; }
    const f = v.frames[v.frames.length - 1];
    const path = f.onRgba8GridPct > 99 ? 'RGBA8 copy path (quantized)' : (f.outOfRange.below + f.outOfRange.above > 0 ? 'multi-plane, unclamped' : 'not quantized, but nothing out of range');
    lines.push(`${k}: ${path}; exact recovery ${f.recoveredExactPct}%`);
  }
  return lines.join(' | ');
}
