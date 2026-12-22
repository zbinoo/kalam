/* Kalam — audio engine.
 * Two ways to get stems:
 *   fast  : mid/side phase cancellation (no download, instant)
 *   ai    : real Spleeter stems computed in ai-separator.js (buffers passed in)
 * Everything else (EQ, reverb, speed, volume, export) is shared.
 */
(function (global) {
  'use strict';

  function clamp(v, a, b) { return Math.min(b, Math.max(a, v)); }

  function makeImpulse(ctx, seconds, decay) {
    var rate = ctx.sampleRate;
    var len = Math.max(1, Math.floor(rate * seconds));
    var buf = ctx.createBuffer(2, len, rate);
    for (var ch = 0; ch < 2; ch++) {
      var d = buf.getChannelData(ch);
      var last = 0;
      for (var i = 0; i < len; i++) {
        var t = i / len;
        var n = Math.random() * 2 - 1;
        last = last * 0.6 + n * 0.4;
        d[i] = last * Math.pow(1 - t, decay);
      }
    }
    return buf;
  }

  /* shared effects chain: input -> EQ -> dry/wet reverb -> master -> out */
  function buildFx(ctx, params, dest) {
    var input = ctx.createGain();
    var eqLow = ctx.createBiquadFilter();
    eqLow.type = 'lowshelf'; eqLow.frequency.value = 180;
    var eqMid = ctx.createBiquadFilter();
    eqMid.type = 'peaking'; eqMid.frequency.value = 1400; eqMid.Q.value = 0.9;
    var eqHigh = ctx.createBiquadFilter();
    eqHigh.type = 'highshelf'; eqHigh.frequency.value = 5200;
    var dry = ctx.createGain();
    var wet = ctx.createGain();
    var conv = ctx.createConvolver();
    conv.buffer = makeImpulse(ctx, 2.4, 3.0);
    var master = ctx.createGain();

    input.connect(eqLow); eqLow.connect(eqMid); eqMid.connect(eqHigh);
    eqHigh.connect(dry); eqHigh.connect(conv); conv.connect(wet);
    dry.connect(master); wet.connect(master);
    master.connect(dest || ctx.destination);

    return { input: input, eqLow: eqLow, eqMid: eqMid, eqHigh: eqHigh,
             dry: dry, wet: wet, conv: conv, master: master };
  }

  function applyFx(fx, p, immediate, now) {
    var set = function (param, v) {
      if (immediate) { try { param.value = v; } catch (e) {} return; }
      try { param.setTargetAtTime(v, now, 0.02); } catch (e2) { try { param.value = v; } catch (e3) {} }
    };
    set(fx.eqLow.gain, p.eqLow || 0);
    set(fx.eqMid.gain, p.eqMid || 0);
    set(fx.eqHigh.gain, p.eqHigh || 0);
    var rv = clamp(typeof p.reverb === 'number' ? p.reverb : 0, 0, 1);
    set(fx.dry.gain, Math.cos(rv * Math.PI / 2));
    set(fx.wet.gain, Math.sin(rv * Math.PI / 2) * 0.9);
    set(fx.master.gain, typeof p.master === 'number' ? p.master : 0.9);
  }

  /* ---------- fast mode: phase cancellation ---------- */
  function buildFastGraph(ctx, opts) {
    var p = opts.params || {};
    var src = ctx.createBufferSource();
    src.buffer = opts.buffer;
    src.playbackRate.value = p.speed || 1;

    var splitter = ctx.createChannelSplitter(2);
    var L = ctx.createGain();
    var R = ctx.createGain();
    src.connect(splitter);
    splitter.connect(L, 0);
    splitter.connect(R, 1);

    var nLR = ctx.createGain();
    var nRL = ctx.createGain();
    var sumL = ctx.createGain();
    var sumR = ctx.createGain();
    L.connect(sumL);
    R.connect(nLR); nLR.connect(sumL);
    R.connect(sumR);
    L.connect(nRL); nRL.connect(sumR);

    var merge = ctx.createChannelMerger(2);
    sumL.connect(merge, 0, 0);
    sumR.connect(merge, 0, 1);
    var instGain = ctx.createGain();
    merge.connect(instGain);

    var voxSum = ctx.createGain();
    voxSum.gain.value = 0.5;
    L.connect(voxSum);
    R.connect(voxSum);
    var voxHP = ctx.createBiquadFilter();
    voxHP.type = 'highpass';
    voxHP.frequency.value = p.voxHP || 150;
    voxHP.Q.value = 0.6;
    var voxGain = ctx.createGain();
    voxSum.connect(voxHP);
    voxHP.connect(voxGain);

    var origGain = ctx.createGain();
    src.connect(origGain);

    var fx = buildFx(ctx, p, opts.destination);
    instGain.connect(fx.input);
    voxGain.connect(fx.input);
    origGain.connect(fx.input);

    var g = {
      kind: 'fast',
      sources: [src],
      stemGains: { original: origGain, music: instGain, vocals: voxGain },
      fx: fx,
      centerNodes: { nLR: nLR, nRL: nRL, sumL: sumL, sumR: sumR },
      voxHP: voxHP,
      params: p
    };
    applyParams(g, p, ctx, true);
    return g;
  }

  /* ---------- stem mode: real buffers (AI) ---------- */
  function buildStemGraph(ctx, opts) {
    var p = opts.params || {};
    var fx = buildFx(ctx, p, opts.destination);
    var sources = [];
    var stemGains = {};
    var keys = ['original', 'music', 'vocals'];
    for (var i = 0; i < keys.length; i++) {
      var k = keys[i];
      var buf = opts.stems[k];
      var gain = ctx.createGain();
      gain.gain.value = 0;
      stemGains[k] = gain;
      if (!buf) continue;
      var s = ctx.createBufferSource();
      s.buffer = buf;
      s.playbackRate.value = p.speed || 1;
      s.connect(gain);
      gain.connect(fx.input);
      sources.push(s);
    }
    var g = { kind: 'stems', sources: sources, stemGains: stemGains, fx: fx, params: p };
    applyParams(g, p, ctx, true);
    return g;
  }

  function applyParams(g, p, ctx, immediate) {
    var now = (ctx && ctx.currentTime) || 0;
    var set = function (param, v) {
      if (immediate) { try { param.value = v; } catch (e) {} return; }
      try { param.setTargetAtTime(v, now, 0.02); } catch (e) { try { param.value = v; } catch (e2) {} }
    };
    var mode = p.mode || 'original';
    var musicOn = (mode === 'music' || mode === 'both') ? 1 : 0;
    var voxOn = (mode === 'vocals' || mode === 'both') ? 1 : 0;
    var origOn = (mode === 'original') ? 1 : 0;

    set(g.stemGains.music.gain, (typeof p.musicVol === 'number' ? p.musicVol : 1) * musicOn);
    set(g.stemGains.vocals.gain, (typeof p.voxVol === 'number' ? p.voxVol : 1) * voxOn);
    set(g.stemGains.original.gain, origOn);

    if (g.centerNodes) {
      var a = clamp(typeof p.center === 'number' ? p.center : 1, 0, 1);
      var scale = 1 / (1 + a);
      set(g.centerNodes.nLR.gain, -a);
      set(g.centerNodes.nRL.gain, -a);
      set(g.centerNodes.sumL.gain, scale);
      set(g.centerNodes.sumR.gain, scale);
    }
    if (g.voxHP) set(g.voxHP.frequency, p.voxHP || 150);
    applyFx(g.fx, p, immediate, now);
  }

  /* ---------- WAV export ---------- */
  function encodeWav(buffer) {
    var numCh = buffer.numberOfChannels;
    var len = buffer.length;
    var sr = buffer.sampleRate;
    var bytes = 44 + len * numCh * 2;
    var ab = new ArrayBuffer(bytes);
    var v = new DataView(ab);
    var ws = function (o, s) { for (var i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
    ws(0, 'RIFF'); v.setUint32(4, bytes - 8, true); ws(8, 'WAVE');
    ws(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, numCh, true);
    v.setUint32(24, sr, true); v.setUint32(28, sr * numCh * 2, true);
    v.setUint16(32, numCh * 2, true); v.setUint16(34, 16, true);
    ws(36, 'data'); v.setUint32(40, len * numCh * 2, true);
    var chans = [];
    for (var c = 0; c < numCh; c++) chans.push(buffer.getChannelData(c));
    var o = 44;
    for (var i = 0; i < len; i++) {
      for (var c2 = 0; c2 < numCh; c2++) {
        var s = chans[c2][i];
        s = s < -1 ? -1 : (s > 1 ? 1 : s);
        v.setInt16(o, s < 0 ? s * 0x8000 : s * 0x7fff, true);
        o += 2;
      }
    }
    return new Blob([ab], { type: 'audio/wav' });
  }

  function renderOffline(buffer, params) {
    var speed = params.speed || 1;
    var tail = (params.reverb || 0) > 0.01 ? 2.0 : 0.15;
    var frames = Math.max(1, Math.ceil((buffer.duration / speed + tail) * buffer.sampleRate));
    var OAC = global.OfflineAudioContext || global.webkitOfflineAudioContext;
    var off = new OAC(2, frames, buffer.sampleRate);
    var g = buildFastGraph(off, { buffer: buffer, params: params, destination: off.destination });
    g.sources[0].start(0);
    return off.startRendering();
  }

  function renderStemsOffline(stems, params) {
    var any = stems.vocals || stems.music || stems.original;
    if (!any) throw new Error('no stems');
    var speed = params.speed || 1;
    var tail = (params.reverb || 0) > 0.01 ? 2.0 : 0.15;
    var frames = Math.max(1, Math.ceil((any.duration / speed + tail) * any.sampleRate));
    var OAC = global.OfflineAudioContext || global.webkitOfflineAudioContext;
    var off = new OAC(2, frames, any.sampleRate);
    var g = buildStemGraph(off, { stems: stems, params: params, destination: off.destination });
    for (var i = 0; i < g.sources.length; i++) g.sources[i].start(0);
    return off.startRendering();
  }

  global.Engine = {
    buildFastGraph: buildFastGraph,
    buildStemGraph: buildStemGraph,
    applyParams: applyParams,
    encodeWav: encodeWav,
    renderOffline: renderOffline,
    renderStemsOffline: renderStemsOffline,
    makeImpulse: makeImpulse
  };
})(typeof window !== 'undefined' ? window : globalThis);
