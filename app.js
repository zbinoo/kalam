/* Kalam — UI, playback state, AI flow. All local: no upload, no server. */
(function () {
  'use strict';

  var $ = function (s) { return document.querySelector(s); };
  var $$ = function (s) { return Array.prototype.slice.call(document.querySelectorAll(s)); };

  var DEFAULTS = {
    mode: 'music', center: 1, musicVol: 1, voxVol: 1,
    eqLow: 0, eqMid: 0, eqHigh: 0, reverb: 0.12, speed: 1, master: 0.9
  };

  var state = {
    ctx: null,
    buffer: null,
    fileName: '',
    graph: null,
    playing: false,
    startCtxTime: 0,
    startOffset: 0,
    offset: 0,
    params: Object.assign({}, DEFAULTS),
    peaks: null,
    busy: false,
    engine: 'fast',
    stems: null,
    ai: { status: 'idle', bar: 0 },
    aiCancel: false
  };

  function clamp(v, a, b) { return Math.min(b, Math.max(a, v)); }
  function fmtTime(s) {
    if (!isFinite(s) || s < 0) s = 0;
    var m = Math.floor(s / 60), ss = Math.floor(s % 60);
    return m + ':' + (ss < 10 ? '0' + ss : ss);
  }
  function mb(bytes) { return (bytes / 1048576).toFixed(0); }

  function ensureCtx() {
    if (!state.ctx) {
      var AC = window.AudioContext || window.webkitAudioContext;
      state.ctx = new AC({ latencyHint: 'playback' });
    }
    if (state.ctx.state === 'suspended') state.ctx.resume().catch(function () {});
    return state.ctx;
  }

  var toastTimer = null;
  function toast(msg, isErr) {
    var el = $('#toast');
    el.textContent = msg;
    el.className = 'toast' + (isErr ? ' err' : '');
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.hidden = true; }, 4600);
  }
  function setBusy(msg) {
    var el = $('#busy');
    if (!msg) { el.hidden = true; state.busy = false; return; }
    $('#busyTxt').textContent = msg;
    el.hidden = false;
    state.busy = true;
  }
  function nextFrame() {
    return new Promise(function (r) { requestAnimationFrame(function () { requestAnimationFrame(r); }); });
  }

  /* ---------------- waveform ---------------- */
  function computePeaks(buf, n) {
    var chs = [];
    for (var c = 0; c < Math.min(2, buf.numberOfChannels); c++) chs.push(buf.getChannelData(c));
    var len = buf.length;
    var block = Math.max(1, Math.floor(len / n));
    var out = new Float32Array(n);
    var peak = 0;
    for (var i = 0; i < n; i++) {
      var start = i * block, end = Math.min(len, start + block), mx = 0;
      for (var k = 0; k < chs.length; k++) {
        var d = chs[k];
        for (var j = start; j < end; j += 2) {
          var v = d[j] < 0 ? -d[j] : d[j];
          if (v > mx) mx = v;
        }
      }
      out[i] = mx;
      if (mx > peak) peak = mx;
    }
    if (peak > 0) for (var z = 0; z < n; z++) out[z] = out[z] / peak;
    return out;
  }

  function position() {
    if (!state.buffer) return 0;
    if (!state.playing) return state.offset;
    var el = (state.ctx.currentTime - state.startCtxTime) * state.params.speed;
    return clamp(state.startOffset + el, 0, state.buffer.duration);
  }

  function drawWave() {
    var cv = $('#wave');
    if (!cv || !state.peaks) return;
    var dpr = Math.min(2, window.devicePixelRatio || 1);
    var w = cv.clientWidth || 320, h = cv.clientHeight || 76;
    if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) {
      cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr);
    }
    var g = cv.getContext('2d');
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, h);
    var peaks = state.peaks, n = peaks.length, bw = w / n;
    var prog = state.buffer ? position() / state.buffer.duration : 0;
    for (var i = 0; i < n; i++) {
      var amp = Math.max(0.018, peaks[i]) * (h * 0.46);
      g.fillStyle = (i / n) <= prog ? 'rgba(167,139,250,0.95)' : 'rgba(255,255,255,0.15)';
      g.fillRect(i * bw, h / 2 - amp, Math.max(1, bw * 0.66), amp * 2);
    }
  }

  var rafId = 0;
  function loop() {
    rafId = 0;
    if (!state.playing) { drawWave(); return; }
    var pos = position();
    if (state.buffer && pos >= state.buffer.duration - 0.02) {
      state.playing = false; state.offset = 0; stopSource(); updateTransport(); drawWave(); return;
    }
    $('#tPos').textContent = fmtTime(pos);
    drawWave();
    rafId = requestAnimationFrame(loop);
  }
  function kickLoop() { if (!rafId) rafId = requestAnimationFrame(loop); }

  /* ---------------- transport ---------------- */
  function stopSource() {
    var g = state.graph;
    state.graph = null;
    if (!g) return;
    g.sources.forEach(function (s) {
      try { s.onended = null; } catch (e) {}
      try { s.stop(); } catch (e) {}
      try { s.disconnect(); } catch (e) {}
    });
  }

  function onSourceEnded() {
    if (!state.playing) return;
    state.playing = false;
    state.offset = 0;
    state.graph = null;
    updateTransport();
    drawWave();
  }

  function buildAndStart(offset) {
    var ctx = ensureCtx();
    stopSource();
    var useAI = state.engine === 'ai' && !!state.stems;
    var g = useAI
      ? window.Engine.buildStemGraph(ctx, {
          stems: { original: state.buffer, music: state.stems.music, vocals: state.stems.vocals },
          params: state.params, destination: ctx.destination
        })
      : window.Engine.buildFastGraph(ctx, { buffer: state.buffer, params: state.params, destination: ctx.destination });

    var off = clamp(offset, 0, Math.max(0, state.buffer.duration - 0.03));
    g.sources.forEach(function (s) { s.onended = onSourceEnded; s.start(0, off); });
    state.graph = g;
    state.startCtxTime = ctx.currentTime;
    state.startOffset = off;
    state.playing = true;
  }

  function play() {
    if (!state.buffer || state.busy) return;
    ensureCtx();
    var p = position();
    if (p >= state.buffer.duration - 0.05) p = 0;
    buildAndStart(p);
    updateTransport();
    kickLoop();
  }
  function pause() {
    if (!state.buffer) return;
    state.offset = position();
    state.playing = false;
    stopSource();
    updateTransport();
    drawWave();
  }
  function toggle() { state.playing ? pause() : play(); }

  function seekFrac(f) {
    if (!state.buffer) return;
    var target = clamp(f, 0, 1) * state.buffer.duration;
    state.offset = target;
    if (state.playing) { buildAndStart(target); kickLoop(); }
    else { $('#tPos').textContent = fmtTime(target); drawWave(); }
  }

  function updateTransport() {
    var btn = $('#playBtn');
    btn.classList.toggle('on', state.playing);
    btn.setAttribute('aria-label', state.playing ? 'إيقاف' : 'تشغيل');
    $('#tPos').textContent = fmtTime(position());
    $('#rateChip').textContent = '×' + state.params.speed.toFixed(2);
  }

  /* ---------------- params ---------------- */
  function pushParams(immediate) {
    if (state.graph) window.Engine.applyParams(state.graph, state.params, state.ctx, !!immediate);
  }
  function setParam(key, value) {
    state.params[key] = value;
    if (key === 'speed') {
      $('#rateChip').textContent = '×' + value.toFixed(2);
      if (state.playing) { var pos = position(); buildAndStart(pos); kickLoop(); }
      return;
    }
    pushParams(false);
  }

  var SLIDERS = [
    { id: 'center', fmt: function (v) { return Math.round(v * 100) + '%'; } },
    { id: 'musicVol', fmt: function (v) { return Math.round(v * 100) + '%'; } },
    { id: 'voxVol', fmt: function (v) { return Math.round(v * 100) + '%'; } },
    { id: 'eqLow', fmt: function (v) { return (v > 0 ? '+' : '') + v + ' dB'; } },
    { id: 'eqMid', fmt: function (v) { return (v > 0 ? '+' : '') + v + ' dB'; } },
    { id: 'eqHigh', fmt: function (v) { return (v > 0 ? '+' : '') + v + ' dB'; } },
    { id: 'reverb', fmt: function (v) { return Math.round(v * 100) + '%'; } },
    { id: 'speed', fmt: function (v) { return '×' + v.toFixed(2); } },
    { id: 'master', fmt: function (v) { return Math.round(v * 100) + '%'; } }
  ];

  function paintSlider(el) {
    var min = parseFloat(el.min), max = parseFloat(el.max), v = parseFloat(el.value);
    el.style.setProperty('--p', (((v - min) / (max - min)) * 100).toFixed(1) + '%');
  }
  function syncSlider(s) {
    var el = document.getElementById(s.id);
    if (!el) return;
    el.value = state.params[s.id];
    paintSlider(el);
    var out = document.getElementById(s.id + 'Val');
    if (out) out.textContent = s.fmt(parseFloat(el.value));
  }
  function bindSliders() {
    SLIDERS.forEach(function (s) {
      var el = document.getElementById(s.id);
      if (!el) return;
      var out = document.getElementById(s.id + 'Val');
      paintSlider(el);
      el.addEventListener('input', function () {
        var v = parseFloat(el.value);
        paintSlider(el);
        if (out) out.textContent = s.fmt(v);
        setParam(s.id, v);
      });
    });
  }

  function setMode(mode) {
    state.params.mode = mode;
    $$('.mode').forEach(function (b) {
      b.classList.toggle('active', b.getAttribute('data-mode') === mode);
    });
    pushParams(false);
  }

  /* ---------------- engine ---------------- */
  function paintEngine() {
    var ai = state.engine === 'ai';
    $$('.engine').forEach(function (b) {
      b.classList.toggle('active', b.getAttribute('data-engine') === state.engine);
    });
    $('#aiPanel').hidden = !ai;
    var note = $('#engineNote');
    if (ai) {
      note.textContent = state.stems
        ? 'AI واجد: كتسمع دابا الصوت والموسيقى المفصولين بـ Spleeter.'
        : 'وضع AI: حمّل الموديل مرة وحدة، من بعد فصل الأغنية. حتى يسالي، باقي كتسمع بالوضع السريع.';
    } else {
      note.textContent = state.stems
        ? 'السريع كيخدم فورا. عندك AI واجد — بدّل بيناتهم باش تسمع الفرق.'
        : 'السريع كيخدم فورا بلا أنترنت، ولكن كيحيّد غير اللي فالوسط.';
    }
    var c = $('#center');
    var disable = ai && !!state.stems;
    c.disabled = disable;
    if (c.parentNode) c.parentNode.classList.toggle('off', disable);
  }

  function setEngine(e) {
    if (state.engine === e) return;
    state.engine = e;
    paintEngine();
    if (!state.buffer) return;
    var pos = position(), was = state.playing;
    if (was) pause();
    state.offset = pos;
    if (was) play(); else { updateTransport(); drawWave(); }
  }

  /* ---------------- AI panel ---------------- */
  function aiSet(status, text, bar) {
    state.ai.status = status;
    if (typeof bar === 'number') state.ai.bar = bar;
    $('#aiIdle').hidden = !(status === 'idle' || status === 'error');
    $('#aiBusy').hidden = !(status === 'downloading' || status === 'working');
    $('#aiReady').hidden = status !== 'ready';
    $('#aiDone').hidden = status !== 'done';
    $('#aiErr').hidden = status !== 'error';
    if (status === 'error') $('#aiErr').textContent = text || '';
    if (status === 'done') $('#aiDoneTxt').textContent = text || 'AI واجد';
    if (status === 'downloading' || status === 'working') $('#aiBusyTxt').textContent = text || '';
    $('#aiCancelBtn').hidden = status !== 'working';
    $('#aiBar').style.width = clamp(state.ai.bar, 0, 100) + '%';
  }

  async function aiDownload() {
    if (state.ai.status === 'downloading') return;
    aiSet('downloading', 'كنحمل الموديل…', 0);
    await nextFrame();
    try {
      await window.AI.loadModels(function (p) {
        if (p.phase === 'download') {
          var pct = p.total ? Math.round(100 * p.loaded / p.total) : 0;
          aiSet('downloading', 'كنحمل الموديل… ' + mb(p.loaded) + ' / ' + mb(p.total || 0) + ' ميغا', pct);
        } else {
          aiSet('downloading', 'كنحضر المحرك…', 99);
        }
      });
      aiSet('ready', '', 100);
      toast('الموديل واجد. دابا تقدر تفصل الأغنية.');
    } catch (e) {
      aiSet('error', 'ما قدرناش نحملو الموديل: ' + (e && e.message ? e.message : e));
    }
  }

  async function aiRun() {
    if (!state.buffer || state.busy) return;
    if (state.buffer.duration > 600) {
      toast('الأغنية طويلة بزاف على وضع AI (كثر من 10 دقايق).', true);
      return;
    }
    state.aiCancel = false;
    var wasPlaying = state.playing;
    var pos = position();
    var startedAt = Date.now();
    if (state.playing) pause();
    aiSet('working', 'كنفصل…', 0);
    await nextFrame();
    try {
      var res = await window.AI.separate(state.ctx, state.buffer, {
        onModelProgress: function (p) {
          if (p.phase === 'download') aiSet('working', 'كنحمل الموديل… ' + mb(p.loaded) + ' ميغا', 0);
        },
        onProgress: function (p) {
          if (p.phase === 'resample') aiSet('working', 'كنوجد الصوت…', 1);
          else if (p.phase === 'separate') {
            var eta = p.eta > 1.5 ? ' · باقي شي ' + Math.round(p.eta) + ' ثانية' : '';
            aiSet('working', 'كنفصل… ' + p.done + ' / ' + p.total + eta, Math.round(100 * p.done / p.total));
          }
        },
        stopped: function () { return state.aiCancel; }
      });
      state.stems = { vocals: res.vocals, music: res.music };
      state.engine = 'ai';
      paintEngine();
      aiSet('done', 'AI واجد · فصل فـ ' + Math.round((Date.now() - startedAt) / 1000) + ' ثانية');
      state.offset = pos;
      if (wasPlaying) play(); else { updateTransport(); drawWave(); }
      toast('AI سالا ✓ دابا كتسمع الصوت والموسيقى مفصولين.');
    } catch (e) {
      var msg = String(e && e.message || e);
      if (msg === 'cancelled') {
        aiSet(state.stems ? 'done' : 'ready', '');
        toast('توقفنا.');
      } else {
        aiSet('ready', '');
        toast('الفصل طاح: ' + msg, true);
      }
    }
  }

  /* ---------------- loading ---------------- */
  async function loadFile(file) {
    if (!file) return;
    var ctx = ensureCtx();
    setBusy('كنقرا الملف…');
    await nextFrame();
    try {
      var ab = await file.arrayBuffer();
      var buf = await new Promise(function (res, rej) {
        var p = ctx.decodeAudioData(ab, res, rej);
        if (p && p.then) p.then(res).catch(rej);
      });

      if (state.playing) pause();
      state.buffer = buf;
      state.fileName = file.name || 'audio';
      state.offset = 0;
      state.stems = null;
      state.peaks = computePeaks(buf, 420);
      if (state.ai.status === 'done') aiSet(window.AI.isReady() ? 'ready' : 'idle', '');

      $('#dropZone').hidden = true;
      ['#trackCard', '#modeCard', '#engineCard', '#mixCard', '#toolsCard', '#exportCard'].forEach(function (s) {
        $(s).hidden = false;
      });

      $('#trackName').textContent = state.fileName;
      $('#trackDur').textContent = fmtTime(buf.duration);
      $('#tDur').textContent = fmtTime(buf.duration);
      $('#trackInfo').textContent = buf.numberOfChannels > 1
        ? Math.round(buf.sampleRate / 100) / 10 + ' kHz · ستيريو'
        : 'مونو (الفصل ما غاديش يخدم)';

      setBusy(null);
      updateTransport();
      drawWave();
      paintEngine();

      if (buf.numberOfChannels < 2) {
        toast('هاد الملف مونو: ما فيهش قناتين، الفصل ما يقدرش يخدم.', true);
      } else if (buf.duration > 60 * 20) {
        toast('الملف طويل بزاف (>20 دقيقة). ممكن يبقى ثقيل فالتيليفون.', true);
      }
    } catch (err) {
      setBusy(null);
      toast('ما قدرتش نقرا هاد الملف. جرب MP3 ولا WAV ولا M4A.', true);
      if (window.console) console.error(err);
    }
  }

  /* ---------------- export ---------------- */
  function safeBase(name) {
    return (name || 'track').replace(/\.[^.]+$/, '').replace(/[\\/:*?"<>|]+/g, '-').slice(0, 60) || 'track';
  }

  async function exportWav() {
    if (!state.buffer || state.busy) return;
    var useAI = state.engine === 'ai' && !!state.stems;
    var suffix = { original: 'original', music: 'music', vocals: 'vocals', both: 'mix' }[state.params.mode] || 'mix';
    setBusy('كنصاوب الـ WAV… (شحال من ثانية)');
    $('#exportBtn').disabled = true;
    await nextFrame();
    try {
      var rendered = useAI
        ? await window.Engine.renderStemsOffline({ original: state.buffer, music: state.stems.music, vocals: state.stems.vocals }, state.params)
        : await window.Engine.renderOffline(state.buffer, state.params);
      var blob = window.Engine.encodeWav(rendered);
      var url = URL.createObjectURL(blob);
      var a = document.createElement('a');
      a.href = url;
      a.download = safeBase(state.fileName) + (useAI ? '-ai-' : '-') + suffix + '.wav';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(function () { URL.revokeObjectURL(url); }, 30000);
      $('#exportNote').textContent = 'تصاوب: ' + a.download + ' · ' + (blob.size / 1048576).toFixed(1) + ' MB';
      toast('سالا التصدير: ' + a.download);
    } catch (err) {
      toast('ما قدرتش نصدّر. جرب ملف أقصر ولا سد التطبيقات لخرين.', true);
      if (window.console) console.error(err);
    } finally {
      setBusy(null);
      $('#exportBtn').disabled = false;
    }
  }

  /* ---------------- wiring ---------------- */
  function init() {
    bindSliders();

    $('#pickBtn').addEventListener('click', function () { $('#fileInput').click(); });
    $('#changeBtn').addEventListener('click', function () { $('#fileInput').click(); });
    $('#fileInput').addEventListener('change', function (e) {
      var f = e.target.files && e.target.files[0];
      if (f) loadFile(f);
      e.target.value = '';
    });

    var dz = $('#dropZone');
    ['dragenter', 'dragover'].forEach(function (ev) {
      dz.addEventListener(ev, function (e) { e.preventDefault(); dz.classList.add('drag'); });
    });
    ['dragleave', 'drop'].forEach(function (ev) {
      dz.addEventListener(ev, function (e) { e.preventDefault(); dz.classList.remove('drag'); });
    });
    dz.addEventListener('drop', function (e) {
      var f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (f) loadFile(f);
    });

    $('#playBtn').addEventListener('click', toggle);

    var cv = $('#wave');
    cv.addEventListener('pointerdown', function (e) {
      var r = cv.getBoundingClientRect();
      seekFrac((e.clientX - r.left) / r.width);
    });

    $$('.mode').forEach(function (btn) {
      btn.addEventListener('click', function () { setMode(btn.getAttribute('data-mode')); });
    });
    $$('.engine').forEach(function (btn) {
      btn.addEventListener('click', function () { setEngine(btn.getAttribute('data-engine')); });
    });

    $('#aiDownloadBtn').addEventListener('click', aiDownload);
    $('#aiRunBtn').addEventListener('click', aiRun);
    $('#aiAgainBtn').addEventListener('click', aiRun);
    $('#aiCancelBtn').addEventListener('click', function () {
      state.aiCancel = true;
      aiSet('working', 'كنوقف…', state.ai.bar);
    });

    $('#resetBtn').addEventListener('click', function () {
      state.params = Object.assign({}, DEFAULTS);
      SLIDERS.forEach(syncSlider);
      setMode(DEFAULTS.mode);
      pushParams(false);
      toast('رجعت الإعدادات الأصلية.');
    });

    $('#exportBtn').addEventListener('click', exportWav);

    document.addEventListener('keydown', function (e) {
      if (e.target && /input|textarea/i.test(e.target.tagName)) return;
      if (e.code === 'Space') { e.preventDefault(); toggle(); }
    });

    window.addEventListener('resize', function () { drawWave(); });

    SLIDERS.forEach(syncSlider);
    setMode(state.params.mode);
    paintEngine();

    if (window.AI && window.AI.hasCache) {
      window.AI.hasCache().then(function (has) { if (has && state.ai.status === 'idle') aiSet('ready', ''); });
    }

    if ('serviceWorker' in navigator && location.protocol.indexOf('http') === 0) {
      navigator.serviceWorker.register('sw.js').catch(function () {});
    }
  }

  window.Kalam = {
    state: state, loadFile: loadFile, play: play, pause: pause, seekFrac: seekFrac,
    setMode: setMode, setParam: setParam, setEngine: setEngine, exportWav: exportWav,
    aiDownload: aiDownload, aiRun: aiRun, position: position
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
