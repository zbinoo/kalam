/* Kalam — AI stem separation (Spleeter 2-stem, ONNX Runtime Web, on-device).
 *
 * Model: deezer/spleeter 2stems, exported to ONNX and int8-quantised by the
 * sherpa-onnx project (csukuangfj/sherpa-onnx-spleeter-2stems-int8).
 * Everything runs locally: the audio never leaves the device. The model is
 * downloaded once (~52 MB) and cached by the service worker / Cache Storage.
 *
 * Pipeline (mirrors sherpa-onnx's reference implementation):
 *   resample 44.1k -> STFT (n_fft 4096, hop 1024, hann, 1024 bins)
 *   -> 512-frame chunks -> 2 ONNX models (vocals, accompaniment)
 *   -> soft Wiener mask  m = v^2 / (v^2 + a^2)  applied to the mixture phase
 *   -> inverse STFT, overlap-added with a 4096-sample crossfade per chunk.
 */
(function (global) {
  'use strict';

  var SR = 44100, N_FFT = 4096, HOP = 1024, WIN = 4096, BINS = 1024;
  var FRAMES = 512;                    // frames per model call
  var CHUNK = FRAMES * HOP;            // 524288 samples of audio per chunk
  var XFADE = 4096;                    // crossfade between chunks
  var STEP = CHUNK - XFADE;

  var ORT_URL = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.23.2/dist/ort.wasm.min.js';
  var ORT_BASE = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.23.2/dist/';
  var MODEL_HOST = 'https://huggingface.co/csukuangfj/sherpa-onnx-spleeter-2stems-int8/resolve/main/';
  var CACHE_NAME = 'kalam-models-v1';
  var FILES = { vocals: 'vocals.int8.onnx', music: 'accompaniment.int8.onnx' };

  function modelUrl(name) {
    var override = null;
    try { override = new URLSearchParams(location.search).get('modelBase'); } catch (e) {}
    return (override || MODEL_HOST) + FILES[name];
  }

  /* ---------------- FFT (radix-2, in place) ---------------- */
  function FFT(n) {
    this.n = n;
    this.rev = new Uint32Array(n);
    var bits = Math.round(Math.log2(n));
    for (var i = 0; i < n; i++) {
      var x = i, r = 0;
      for (var b = 0; b < bits; b++) { r = (r << 1) | (x & 1); x >>= 1; }
      this.rev[i] = r;
    }
    this.cos = new Float32Array(n / 2);
    this.sin = new Float32Array(n / 2);
    for (var k = 0; k < n / 2; k++) {
      this.cos[k] = Math.cos(-2 * Math.PI * k / n);
      this.sin[k] = Math.sin(-2 * Math.PI * k / n);
    }
  }
  FFT.prototype.forward = function (re, im) {
    var n = this.n, rev = this.rev, cos = this.cos, sin = this.sin, i, j, t, k;
    for (i = 0; i < n; i++) {
      j = rev[i];
      if (j > i) {
        t = re[i]; re[i] = re[j]; re[j] = t;
        t = im[i]; im[i] = im[j]; im[j] = t;
      }
    }
    for (var size = 2; size <= n; size <<= 1) {
      var half = size >> 1, step = n / size;
      for (i = 0; i < n; i += size) {
        for (j = 0, k = 0; j < half; j++, k += step) {
          var c = cos[k], s = sin[k];
          var a = i + j, b = a + half;
          var br = re[b], bi = im[b];
          var tr = br * c - bi * s;
          var ti = br * s + bi * c;
          re[b] = re[a] - tr; im[b] = im[a] - ti;
          re[a] += tr; im[a] += ti;
        }
      }
    }
  };
  FFT.prototype.inverse = function (re, im) {
    var n = this.n, inv = 1 / n, i;
    for (i = 0; i < n; i++) im[i] = -im[i];
    this.forward(re, im);
    for (i = 0; i < n; i++) { re[i] *= inv; im[i] = -im[i] * inv; }
  };

  var FFT4096 = new FFT(N_FFT);
  var HANN = new Float32Array(WIN);
  for (var _i = 0; _i < WIN; _i++) HANN[_i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * _i / WIN);

  /* ---------------- STFT of one block ---------------- */
  // x: Float32Array of exactly CHUNK samples (zero padded at the end if short)
  // returns {re: Float32Array(FRAMES*BINS), im: ..., frames}
  function stftBlock(x) {
    var pad = N_FFT >> 1;
    var re = new Float32Array(FRAMES * BINS);
    var im = new Float32Array(FRAMES * BINS);
    var fr = new Float32Array(N_FFT);
    var fi = new Float32Array(N_FFT);
    var len = x.length;
    for (var f = 0; f < FRAMES; f++) {
      var start = f * HOP - pad;      // in original block coords
      for (var n = 0; n < WIN; n++) {
        var idx = start + n;
        var v;
        if (idx < 0) {
          var r0 = -idx;                 // reflect
          v = x[r0 < len ? r0 : len - 1];
        } else if (idx >= len) {
          var r1 = 2 * (len - 1) - idx;  // reflect
          v = x[r1 >= 0 ? r1 : 0];
        } else {
          v = x[idx];
        }
        fr[n] = v * HANN[n];
        fi[n] = 0;
      }
      FFT4096.forward(fr, fi);
      var base = f * BINS;
      for (var b = 0; b < BINS; b++) { re[base + b] = fr[b]; im[base + b] = fi[b]; }
    }
    return { re: re, im: im };
  }

  /* inverse STFT of FRAMES frames with a mask, into an accumulator */
  function istftAdd(specRe, specIm, mask, acc, accOff, outLen) {
    var fr = new Float32Array(N_FFT);
    var fi = new Float32Array(N_FFT);
    var norm = new Float32Array(outLen);
    var pad = N_FFT >> 1;
    for (var f = 0; f < FRAMES; f++) {
      var base = f * BINS;
      // Keep bins 0..1023, mirror them into the negative-frequency half so the
      // inverse transform stays real, zero everything above 11 kHz.
      fr.fill(0); fi.fill(0);
      for (var b = 0; b < BINS; b++) {
        var m = mask[base + b];
        fr[b] = specRe[base + b] * m;
        fi[b] = specIm[base + b] * m;
        if (b > 0) {
          fr[N_FFT - b] = fr[b];
          fi[N_FFT - b] = -fi[b];
        }
      }
      FFT4096.inverse(fr, fi);
      var start = f * HOP - pad;
      for (var n = 0; n < WIN; n++) {
        var o = start + n;
        if (o < 0 || o >= outLen) continue;
        var w = HANN[n];
        acc[accOff + o] += fr[n] * w;
        norm[o] += w * w;
      }
    }
    for (var i = 0; i < outLen; i++) {
      if (norm[i] > 1e-6) acc[accOff + i] /= norm[i];
    }
  }

  /* ---------------- models ---------------- */
  var ortPromise = null;
  function loadOrt() {
    if (global.ort) return Promise.resolve(global.ort);
    if (ortPromise) return ortPromise;
    ortPromise = new Promise(function (resolve, reject) {
      var s = document.createElement('script');
      s.src = ORT_URL;
      s.crossOrigin = 'anonymous';
      s.onload = function () {
        if (!global.ort) return reject(new Error('ort missing'));
        global.ort.env.wasm.wasmPaths = ORT_BASE;
        global.ort.env.wasm.numThreads = (global.crossOriginIsolated && navigator.hardwareConcurrency)
          ? Math.min(4, navigator.hardwareConcurrency) : 1;
        global.ort.env.logLevel = 'error';
        resolve(global.ort);
      };
      s.onerror = function () { reject(new Error('ما قدرناش نحملو محرك التشغيل (ORT). تحقق من الكونيكسيون.')); };
      document.head.appendChild(s);
    });
    return ortPromise;
  }

  async function fetchModel(url, onBytes) {
    var cache = null;
    try { cache = await caches.open(CACHE_NAME); } catch (e) { cache = null; }
    if (cache) {
      var hit = await cache.match(url);
      if (hit) {
        var ab = await hit.arrayBuffer();
        onBytes(ab.byteLength, ab.byteLength, true);
        return ab;
      }
    }
    var res = await fetch(url);
    if (!res.ok) throw new Error('تحميل الموديل طاح (HTTP ' + res.status + ')');
    var total = parseInt(res.headers.get('content-length') || '0', 10);
    var reader = res.body.getReader();
    var parts = [];
    var got = 0;
    for (;;) {
      var r = await reader.read();
      if (r.done) break;
      parts.push(r.value);
      got += r.value.length;
      onBytes(got, total, false);
    }
    var blob = new Blob(parts);
    if (cache) { try { await cache.put(url, new Response(blob)); } catch (e) {} }
    return await blob.arrayBuffer();
  }

  var sessions = null;
  async function loadModels(onProgress) {
    if (sessions) return sessions;
    var ort = await loadOrt();
    var urls = { vocals: modelUrl('vocals'), music: modelUrl('music') };
    var sizes = {};
    var done = 0;
    function tick(key) {
      return function (got, total, cached) {
        sizes[key] = total || sizes[key] || got;
        var totalAll = (sizes.vocals || 0) + (sizes.music || 0);
        var loaded = (sizes.vocals && key !== 'vocals' ? sizes.vocals : 0) +
                     (key === 'vocals' ? Math.min(got, sizes.vocals || got) : 0) +
                     (key === 'music' ? Math.min(got, sizes.music || got) : 0);
        onProgress({ phase: 'download', file: key, got: got, total: total || 0, cached: !!cached,
                     loaded: loaded, totalAll: totalAll });
      };
    }
    var vocAb = await fetchModel(urls.vocals, tick('vocals'));
    var musAb = await fetchModel(urls.music, tick('music'));
    onProgress({ phase: 'init', file: 'vocals' });
    var voc = await ort.InferenceSession.create(vocAb, { executionProviders: ['wasm'], graphOptimizationLevel: 'all' });
    onProgress({ phase: 'init', file: 'music' });
    var mus = await ort.InferenceSession.create(musAb, { executionProviders: ['wasm'], graphOptimizationLevel: 'all' });
    sessions = { ort: ort, vocals: voc, music: mus };
    return sessions;
  }

  function isReady() { return !!sessions; }
  function hasCache() {
    return (typeof caches !== 'undefined')
      ? caches.has(CACHE_NAME).then(function (has) { return has; }).catch(function () { return false; })
      : Promise.resolve(false);
  }

  /* ---------------- resample to 44.1k ---------------- */
  async function to44k(ctx, buffer) {
    if (buffer.sampleRate === SR) return buffer;
    var frames = Math.ceil(buffer.duration * SR);
    var off = new OfflineAudioContext(2, frames, SR);
    var src = off.createBufferSource();
    src.buffer = buffer;
    src.connect(off.destination);
    src.start(0);
    return await off.startRendering();
  }

  /* ---------------- main ---------------- */
  async function separate(ctx, buffer, opts) {
    opts = opts || {};
    var onProgress = opts.onProgress || function () {};
    var stopped = opts.stopped || function () { return false; };

    var s = await loadModels(opts.onModelProgress || function () {});
    var ort = s.ort;
    var OUT_V = s.vocals.outputNames[0];
    var OUT_M = s.music.outputNames[0];

    onProgress({ phase: 'resample', done: 0, total: 1 });
    var src44 = await to44k(ctx, buffer);
    if (stopped()) throw new Error('cancelled');

    var total = src44.length;
    var outV = ctx.createBuffer(2, total, SR);
    var outM = ctx.createBuffer(2, total, SR);
    var chans = [];
    for (var c = 0; c < 2; c++) {
      chans.push({
        src: src44.getChannelData(Math.min(c, src44.numberOfChannels - 1)),
        v: outV.getChannelData(c),
        m: outM.getChannelData(c)
      });
    }

    var nChunks = Math.max(1, Math.ceil((total - XFADE) / STEP));
    var x = new Float32Array(CHUNK);
    var t0 = (global.performance || Date).now();
    var prev = [null, null];               // previous chunk's overlap region, per channel
    var PLANE = FRAMES * BINS;
    var mag = new Float32Array(2 * PLANE);

    for (var k = 0; k < nChunks; k++) {
      if (stopped()) throw new Error('cancelled');
      var start = k * STEP;
      var n = Math.min(CHUNK, total - start);
      var outLen = n;

      // --- STFT both channels of this chunk
      var specs = [];
      for (var c1 = 0; c1 < 2; c1++) {
        x.fill(0);
        x.set(chans[c1].src.subarray(start, start + n), 0);
        specs.push(stftBlock(x));
      }

      // --- one inference per model, both channels batched ([2,1,512,1024])
      for (var c2 = 0; c2 < 2; c2++) {
        var sp = specs[c2], off = c2 * PLANE;
        for (var i = 0; i < PLANE; i++) mag[off + i] = Math.hypot(sp.re[i], sp.im[i]);
      }
      var feeds = { x: new ort.Tensor('float32', mag, [2, 1, FRAMES, BINS]) };
      var resV = await s.vocals.run(feeds);
      var resM = await s.music.run(feeds);
      var vMag = resV[OUT_V].data;
      var mMag = resM[OUT_M].data;

      // --- masks + inverse STFT + crossfade into the output buffers
      for (var c3 = 0; c3 < 2; c3++) {
        var spc = specs[c3], o = c3 * PLANE;
        var maskV = new Float32Array(PLANE);
        var maskM = new Float32Array(PLANE);
        for (var j = 0; j < PLANE; j++) {
          var vv = vMag[o + j] * vMag[o + j];
          var mm = mMag[o + j] * mMag[o + j];
          var den = vv + mm + 1e-10;
          maskV[j] = (vv + 5e-11) / den;
          maskM[j] = (mm + 5e-11) / den;
        }
        var accV = new Float32Array(CHUNK);
        var accM = new Float32Array(CHUNK);
        istftAdd(spc.re, spc.im, maskV, accV, 0, CHUNK);
        istftAdd(spc.re, spc.im, maskM, accM, 0, CHUNK);

        var ch = chans[c3], pv = prev[c3];
        for (var p = 0; p < outLen; p++) {
          var v0 = accV[p], m0 = accM[p];
          if (pv && p < XFADE) {
            var gIn = p / XFADE, gOut = 1 - gIn;
            v0 = v0 * gIn + pv.v[p] * gOut;
            m0 = m0 * gIn + pv.m[p] * gOut;
          }
          ch.v[start + p] = v0;
          ch.m[start + p] = m0;
        }
        var tl = Math.min(XFADE, outLen);
        if (!prev[c3]) prev[c3] = { v: new Float32Array(XFADE), m: new Float32Array(XFADE) };
        prev[c3].v.set(accV.subarray(outLen - tl, outLen));
        prev[c3].m.set(accM.subarray(outLen - tl, outLen));
      }

      var dt = ((global.performance || Date).now() - t0) / 1000;
      onProgress({
        phase: 'separate', done: k + 1, total: nChunks, elapsed: dt,
        eta: (dt / (k + 1)) * (nChunks - k - 1)
      });
      await new Promise(function (r) { setTimeout(r, 0); });
    }

    return { vocals: outV, music: outM, sampleRate: SR };
  }

  global.AI = {
    separate: separate,
    loadModels: loadModels,
    isReady: isReady,
    hasCache: hasCache,
    MODEL_MB: 52,
    SR: SR,
    _internals: { FFT4096: FFT4096, stftBlock: stftBlock, istftAdd: istftAdd, HANN: HANN,
                  FRAMES: FRAMES, BINS: BINS, CHUNK: CHUNK, HOP: HOP, N_FFT: N_FFT }
  };
})(window);
