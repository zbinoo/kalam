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
    aiCancel: false,
    theme: 'glass',
    wave: { play: 'rgba(167,139,250,.95)', rest: 'rgba(255,255,255,.15)' }
  };

  var THEMES = [
    { id: 'glass', name: 'زجاج', dot: '#3a3d44', meta: '#e9ebf0',
      preview: 'linear-gradient(150deg,#f6f7f9 0%,#dfe2e9 55%,#eceef2 100%)' },
    { id: 'dune', name: 'كثبان', dot: '#b06a3b', meta: '#eef1f4',
      preview: 'linear-gradient(170deg,#cfe6f5 0%,#eaf3f8 42%,#f2e6d2 58%,#e2c8a4 100%)' },
    { id: 'night', name: 'نجوم', dot: '#7dd3fc', meta: '#04060f',
      preview: 'radial-gradient(60% 40% at 70% 15%,rgba(64,102,214,.55),transparent 70%),linear-gradient(160deg,#04060f 0%,#0b1730 60%,#1a2340 100%)' },
    { id: 'grey', name: 'رمادي', dot: '#3a3c40', meta: '#f7f7f8',
      preview: 'linear-gradient(160deg,#ffffff 0%,#f0f1f3 60%,#f7f7f9 100%)' },
    { id: 'vivid', name: 'صاخب', dot: '#fde047', meta: '#170a2e',
      preview: 'linear-gradient(150deg,#ff2d95 0%,#7c3aed 55%,#00d4ff 100%)' },
    { id: 'midnight', name: 'ليل', dot: '#8b5cf6', meta: '#07080d',
      preview: 'linear-gradient(150deg,#07080d 0%,#2a1f57 52%,#0a3b4a 100%)' },
    { id: 'day', name: 'نهار', dot: '#6d28d9', meta: '#f4f5fa',
      preview: 'linear-gradient(150deg,#ffffff 0%,#e7e3f7 55%,#dcecef 100%)' },
    { id: 'ocean', name: 'بحر', dot: '#22d3ee', meta: '#03101a',
      preview: 'linear-gradient(150deg,#03101a 0%,#0b4d67 55%,#06202c 100%)' },
    { id: 'rose', name: 'ورد', dot: '#f472b6', meta: '#0f0510',
      preview: 'linear-gradient(150deg,#12060f 0%,#5c2045 55%,#2c1335 100%)' },
    { id: 'forest', name: 'غابة', dot: '#34d399', meta: '#04120b',
      preview: 'linear-gradient(150deg,#04120b 0%,#14553d 55%,#0a2a1b 100%)' },
    { id: 'sand', name: 'رملة', dot: '#b45309', meta: '#f7f1e6',
      preview: 'linear-gradient(150deg,#faf4e9 0%,#e9d3ad 55%,#f2e8d6 100%)' }
  ];
  var AUTO_THEME = { id: 'auto', name: 'تلقائي', dot: '#8b5cf6', meta: '#07080d',
    preview: 'linear-gradient(150deg,#0b0d16 0%,#3d2f72 42%,#cfcade 58%,#f4f5fa 100%)' };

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
      g.fillStyle = (i / n) <= prog ? state.wave.play : state.wave.rest;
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

  /* ---------------- custom wallpaper (photo from the phone) ---------------- */
  var WALL_DB = 'kalam-media', WALL_STORE = 'media', WALL_KEY = 'wallpaper';
  var wallUrl = null;

  function idbOpen() {
    return new Promise(function (res, rej) {
      if (!window.indexedDB) { rej(new Error('no idb')); return; }
      var r = indexedDB.open(WALL_DB, 1);
      r.onupgradeneeded = function () {
        var db = r.result;
        if (!db.objectStoreNames.contains(WALL_STORE)) db.createObjectStore(WALL_STORE);
      };
      r.onsuccess = function () { res(r.result); };
      r.onerror = function () { rej(r.error); };
    });
  }
  function idbPut(blob) {
    return idbOpen().then(function (db) {
      return new Promise(function (res, rej) {
        var tx = db.transaction(WALL_STORE, 'readwrite');
        tx.objectStore(WALL_STORE).put(blob, WALL_KEY);
        tx.oncomplete = function () { res(true); };
        tx.onerror = function () { rej(tx.error); };
      });
    });
  }
  function idbGet() {
    return idbOpen().then(function (db) {
      return new Promise(function (res, rej) {
        var tx = db.transaction(WALL_STORE, 'readonly');
        var q = tx.objectStore(WALL_STORE).get(WALL_KEY);
        q.onsuccess = function () { res(q.result || null); };
        q.onerror = function () { rej(q.error); };
      });
    });
  }
  function idbDel() {
    return idbOpen().then(function (db) {
      return new Promise(function (res, rej) {
        var tx = db.transaction(WALL_STORE, 'readwrite');
        tx.objectStore(WALL_STORE).delete(WALL_KEY);
        tx.oncomplete = function () { res(true); };
        tx.onerror = function () { rej(tx.error); };
      });
    });
  }

  /* downscale on a canvas: full image for the wall, 72px preview for the first paint */
  async function fileToWall(file) {
    var bmp = null;
    try { bmp = await createImageBitmap(file, { imageOrientation: 'from-image' }); } catch (e) { bmp = null; }
    if (!bmp) {
      bmp = await new Promise(function (res, rej) {
        var u = URL.createObjectURL(file);
        var im = new Image();
        im.onload = function () { URL.revokeObjectURL(u); res(im); };
        im.onerror = function () { URL.revokeObjectURL(u); rej(new Error('bad image')); };
        im.src = u;
      });
    }
    var w0 = bmp.width || bmp.naturalWidth, h0 = bmp.height || bmp.naturalHeight;
    if (!w0 || !h0) throw new Error('empty image');
    var k = Math.min(1, 1200 / w0, 2200 / h0);
    var w = Math.max(1, Math.round(w0 * k)), h = Math.max(1, Math.round(h0 * k));
    var c = document.createElement('canvas');
    c.width = w; c.height = h;
    var g = c.getContext('2d');
    g.drawImage(bmp, 0, 0, w, h);
    var blob = await new Promise(function (res) { c.toBlob(res, 'image/jpeg', 0.86); });
    if (!blob) throw new Error('encode failed');
    var tw = 72, th = Math.max(1, Math.round(tw * h / w));
    var tc = document.createElement('canvas');
    tc.width = tw; tc.height = th;
    tc.getContext('2d').drawImage(bmp, 0, 0, tw, th);
    return { blob: blob, tiny: tc.toDataURL('image/jpeg', 0.6) };
  }

  function paintWallUI(tiny) {
    var on = document.documentElement.getAttribute('data-wall') === 'custom';
    var thumb = $('#wallThumb'), label = $('#wallLabel'), reset = $('#wallResetBtn');
    if (!thumb) return;
    reset.hidden = !on;
    if (on) {
      var src = tiny || wallUrl;
      if (src) { thumb.style.backgroundImage = 'url("' + src + '")'; thumb.innerHTML = ''; }
      label.textContent = 'بدّل الخلفية';
    } else {
      thumb.style.backgroundImage = 'none';
      thumb.innerHTML = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><rect x="3" y="5" width="18" height="14" rx="2.5"/><circle cx="8.4" cy="10" r="1.5"/><path d="M4 17.2l5-4.6 4 3.4 3-2.4 4 3.6"/></svg>';
      label.textContent = 'خلفية من التيليفون';
    }
  }

  function applyWall(blob, tiny) {
    if (wallUrl) { try { URL.revokeObjectURL(wallUrl); } catch (e) {} }
    wallUrl = URL.createObjectURL(blob);
    document.documentElement.style.setProperty('--wall-custom', 'url("' + wallUrl + '")');
    document.documentElement.setAttribute('data-wall', 'custom');
    if (tiny) { try { localStorage.setItem('kalam.wall', tiny); } catch (e) {} }
    paintWallUI(tiny);
  }

  function clearWall(silent) {
    document.documentElement.removeAttribute('data-wall');
    document.documentElement.style.removeProperty('--wall-custom');
    if (wallUrl) { try { URL.revokeObjectURL(wallUrl); } catch (e) {} wallUrl = null; }
    try { localStorage.removeItem('kalam.wall'); } catch (e) {}
    idbDel().catch(function () {});
    paintWallUI(null);
    if (!silent) toast('رجعت خلفية الثيم.');
  }

  async function restoreWall() {
    var tiny = null;
    try { tiny = localStorage.getItem('kalam.wall'); } catch (e) {}
    paintWallUI(tiny);
    if (!tiny) return;
    try {
      var blob = await idbGet();
      if (blob && blob.size) applyWall(blob, tiny);   // full-res replaces the placeholder
    } catch (e) {}
  }

  async function pickWall(file) {
    if (!file) return;
    setBusy('كنوجد الخلفية…');
    await nextFrame();
    try {
      var out = await fileToWall(file);
      try { await idbPut(out.blob); } catch (e) { toast('ما قدرناش نخزنو الخلفية، غادي تبقى غير دابا.', true); }
      applyWall(out.blob, out.tiny);
      setBusy(null);
      toast('الخلفية تبدلت.');
    } catch (err) {
      setBusy(null);
      toast('ما قدرتش نقرا هاد الصورة.', true);
      if (window.console) console.error(err);
    }
  }

  /* ---------------- themes ---------------- */
  function systemLight() {
    return !!(window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches);
  }
  function resolveTheme(choice) {
    if (choice === 'auto') return systemLight() ? 'day' : 'midnight';
    for (var i = 0; i < THEMES.length; i++) if (THEMES[i].id === choice) return choice;
    return 'midnight';
  }
  function themeMeta(id) {
    for (var i = 0; i < THEMES.length; i++) if (THEMES[i].id === id) return THEMES[i].meta;
    return '#08090d';
  }
  function readWaveColors() {
    var cs = getComputedStyle(document.documentElement);
    var play = (cs.getPropertyValue('--wave-play') || '').trim();
    var rest = (cs.getPropertyValue('--wave-rest') || '').trim();
    state.wave = { play: play || 'rgba(167,139,250,.95)', rest: rest || 'rgba(255,255,255,.15)' };
  }
  function applyTheme(choice, save) {
    state.theme = choice;
    var id = resolveTheme(choice);
    document.documentElement.setAttribute('data-theme', id);
    var m = document.querySelector('meta[name="theme-color"]');
    if (m) m.setAttribute('content', themeMeta(id));
    if (save !== false) { try { localStorage.setItem('kalam.theme', choice); } catch (e) {} }
    readWaveColors();
    $$('.th-chip').forEach(function (c) {
      c.setAttribute('aria-pressed', c.getAttribute('data-theme-choice') === choice ? 'true' : 'false');
    });
    if (state.peaks) drawWave();
  }
  function buildThemePicker() {
    var grid = $('#themeGrid');
    if (!grid) return;
    grid.innerHTML = '';
    THEMES.concat([AUTO_THEME]).forEach(function (t) {
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'th-chip';
      b.setAttribute('data-theme-choice', t.id);
      b.setAttribute('aria-pressed', t.id === state.theme ? 'true' : 'false');
      var prev = document.createElement('span');
      prev.className = 'th-prev';
      prev.style.backgroundImage = t.preview;
      var cardMini = document.createElement('span');
      cardMini.className = 'th-prev-card';
      var dotMini = document.createElement('span');
      dotMini.className = 'th-prev-dot';
      dotMini.style.background = t.dot;
      prev.appendChild(cardMini);
      prev.appendChild(dotMini);
      var nm = document.createElement('span');
      nm.className = 'th-name';
      nm.textContent = t.name;
      b.appendChild(prev);
      b.appendChild(nm);
      b.addEventListener('click', function () {
        applyTheme(t.id, true);
        closeSheet();
        toast('الثيم: ' + t.name);
      });
      grid.appendChild(b);
    });
  }
  function openSheet() {
    $('#themeSheet').hidden = false;
    $('#themeBtn').setAttribute('aria-expanded', 'true');
  }
  function closeSheet() {
    $('#themeSheet').hidden = true;
    $('#themeBtn').setAttribute('aria-expanded', 'false');
  }
  function watchSystemTheme() {
    if (!window.matchMedia) return;
    var mq = window.matchMedia('(prefers-color-scheme: light)');
    var handler = function () { if (state.theme === 'auto') applyTheme('auto', false); };
    if (mq.addEventListener) mq.addEventListener('change', handler);
    else if (mq.addListener) mq.addListener(handler);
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

    $('#wallPickBtn').addEventListener('click', function () { $('#wallInput').click(); });
    $('#wallInput').addEventListener('change', function (e) {
      var f = e.target.files && e.target.files[0];
      e.target.value = '';
      if (f) pickWall(f);
    });
    $('#wallResetBtn').addEventListener('click', function () { clearWall(false); });

    $('#themeBtn').addEventListener('click', function (e) {
      e.stopPropagation();
      if ($('#themeSheet').hidden) openSheet(); else closeSheet();
    });
    document.addEventListener('click', function (e) {
      if ($('#themeSheet').hidden) return;
      if ($('#themeSheet').contains(e.target) || $('#themeBtn').contains(e.target)) return;
      closeSheet();
    });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && !$('#themeSheet').hidden) closeSheet();
    });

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

    var savedTheme = 'glass';
    try { savedTheme = localStorage.getItem('kalam.theme') || 'glass'; } catch (e) {}
    buildThemePicker();
    applyTheme(savedTheme, false);
    watchSystemTheme();
    restoreWall();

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
    aiDownload: aiDownload, aiRun: aiRun, position: position,
    setTheme: applyTheme, themes: THEMES, resolvedTheme: function () { return resolveTheme(state.theme); },
    pickWall: pickWall, clearWall: clearWall, hasWall: function () { return document.documentElement.getAttribute('data-wall') === 'custom'; }
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
