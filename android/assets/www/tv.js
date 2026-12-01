/* ==========================================================================
   咔一下子音乐 · TV 端逻辑
   --------------------------------------------------------------------------
   遥控器是唯一输入源，整套交互就是一个状态机：
     播放页  ← → 切歌 / ↑ 曲库 / ↓ 菜单 / OK 播放暂停
     曲库页  ← → ↑ ↓ 选歌（方向键"解锁"，不再切歌）/ OK 播放 / 返回 回到播放
     设置页  ↑ ↓ 选项目 / ← → 改数值 / OK 确定 / 返回 回到播放
   所有接口都走本机 127.0.0.1 的同源代理（Java 侧签名 + 转发），网页不碰密钥。
   ========================================================================== */
'use strict';

const $ = (s) => document.querySelector(s);
const $$ = (s) => Array.prototype.slice.call(document.querySelectorAll(s));
const stage = $('#stage');
const audio = $('#audio');

/* 页面自己的版本标记。写在 diag 里带上，一眼就能看出电视上跑的是哪一版
   —— 以前这个字段写死成 fntv-1.0.8，装了多少个新版它都不变，白搭。 */
const APP_BUILD = 'fntv-1.3.7';

/* ---------------- 数据源：飞牛 / Docker ----------------
   fnos   = 连飞牛 NAS（走 /api/p，Java 侧签名 + Cookie）
   docker = 连 Docker 曲库（走 /api/d，不签名、不要密码，地址自动搜） */
let SRC = 'fnos';
try { var _src = localStorage.getItem('fn:src'); if (_src === 'fnos' || _src === 'docker') SRC = _src; } catch (e) {}
const P = () => SRC === 'docker' ? '/api/d' : '/api/p';

/* ---------------- 画布缩放：1920×1080 等比铺满 ---------------- */
function fitStage() {
  var w = (document.documentElement && document.documentElement.clientWidth) || window.innerWidth || 0;
  var h = (document.documentElement && document.documentElement.clientHeight) || window.innerHeight || 0;
  if (!w) w = window.innerWidth || 1280;
  if (!h) h = window.innerHeight || 720;
  var s = Math.min(w / 1920, h / 1080);
  // 算出离谱值就干脆不缩放——宁可四边裁掉，也别整页缩成一个看不见的小点
  if (!isFinite(s) || s <= 0.08 || s > 6) s = 1;
  stage.style.transform = 'scale(' + s + ')';
  stage.style.left = Math.round((w - 1920 * s) / 2) + 'px';
  stage.style.top = Math.round((h - 1080 * s) / 2) + 'px';
  window.__fit = { vw: w, vh: h, s: Math.round(s * 1000) / 1000 };
}
window.addEventListener('resize', fitStage);
window.addEventListener('orientationchange', function () { setTimeout(fitStage, 120); });
fitStage();

/* ---------------- 全局状态 ---------------- */
const S = {
  page: 'player',
  session: { connected: false, username: '' },
  tabs: 'tracks',
  lib: { items: [], idx: 0, focus: 'list', cols: 3, drill: null, loading: false },
  menu: { idx: 0 },
  login: { idx: 0 },
  kb: { open: false, shift: false, r: 3, c: 0, field: '', lastKey: '', lastAt: 0 },
  queue: [],
  qi: -1,
  cur: null,
  lines: [],
  lineIdx: -1,
  mode: 'seq',          // seq | random | single
  skin: 'skin-brutal',
  theme: '',
  viz: true,            // 律动条开关（软件渲染下它是最贵的一块，可以关掉）
  lyricScale: 1,
  idleTimer: 0,
  saveTimer: 0
};

const LOOKS = [
  { id: 'skin-brutal', name: '新粗野' },
  { id: 'skin-glass', name: '透明玻璃' },
  { id: 'skin-pixel', name: '8-BIT 像素' },
  { id: 'skin-neumorph', name: '新拟物' },
  { id: 'skin-clay', name: '黏土' },
  { id: 'skin-swiss', name: '瑞士极简' },
  { id: 'skin-lumen', name: '透明灯箱' }
];
const THEMES = [
  { id: '', name: '原配色' },
  { id: 'theme-violet', name: '暗紫' },
  { id: 'theme-emerald', name: '翠绿' }
];
const MODES = [
  { id: 'seq', name: '顺序播放' },
  { id: 'random', name: '随机播放' },
  { id: 'single', name: '单曲循环' }
];

/* ---------------- 小工具 ---------------- */
function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
function fmt(ms) {
  if (!ms || isNaN(ms) || ms < 0) return '0:00';
  const s = Math.floor(ms / 1000);
  const m = s % 60;
  return Math.floor(s / 60) + ':' + (m < 10 ? '0' + m : m);
}
function pad2(n) { return n < 10 ? '0' + n : '' + n; }
function pad(n, len) { var t = '' + n; while (t.length < len) t = '0' + t; return t; }
function native() { return window.FnTV || null; }

/* ---------------- 偏好存取 ----------------
   两条腿走路：localStorage（快，但按 origin 隔离，端口一变就没了）
   + Android SharedPreferences（稳，跨端口跨版本都在）。
   读的时候先问原生，原生没有再看 localStorage；
   写的时候两边都写，少一边都不算完。 */
function prefGet(k) {
  try {
    const n = native();
    if (n && n.getPref) {
      const v = n.getPref(k);
      if (v !== null && v !== undefined && String(v) !== '') return String(v);
    }
  } catch (e) {}
  try { return localStorage.getItem(k) || ''; } catch (e) { return ''; }
}
function prefSet(k, v) {
  try {
    const n = native();
    if (n && n.setPref) n.setPref(k, String(v));
  } catch (e) {}
  try { localStorage.setItem(k, String(v)); } catch (e) {}
}
function setPage(name) {
  S.page = name;
  $$('.page').forEach(function (el) { el.classList.remove('on'); });
  const map = { player: '#p-player', lib: '#p-lib', search: '#p-search', menu: '#p-menu', login: '#p-login' };
  const el = $(map[name] || '#p-player');
  if (el) el.classList.add('on');
  /* 波形只在播放页刷。在曲库翻页时别让它继续吃 CPU */
  try {
    if (name === 'player') { if (audio.paused) paintViz(); else vizStart(); }
    else vizStop();
  } catch (e) {}
  if (native() && native().page) native().page(name);
  try { if (typeof diagPost === 'function') diagPost(); } catch (e) {}
}

let toastTimer = 0;
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('on');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(function () { t.classList.remove('on'); }, 1900);
}

/* ---------------- 接口 ---------------- */
async function api(path, opt) {
  const o = Object.assign({ headers: { Accept: 'application/json' } }, opt || {});
  const r = await fetch(path, o);
  if (r.status === 401 && S.session.connected) {
    S.session = { connected: false, username: '' };
    toast('登录已过期，请重新登录');
    toLogin();
    throw new Error('401');
  }
  const ct = r.headers.get('content-type') || '';
  if (ct.indexOf('json') >= 0) return r.json();
  return r;
}
function dataList(d, keys) {
  keys = keys || ['tracks', 'list', 'items', 'rows', 'albums', 'artists', 'playlists'];
  if (Array.isArray(d)) return d;
  if (!d || typeof d !== 'object') return [];
  for (let i = 0; i < keys.length; i++) if (Array.isArray(d[keys[i]])) return d[keys[i]];
  return [];
}
function normalizeTrack(t) {
  const album = (t.album && typeof t.album === 'object') ? t.album : {};
  const artists = Array.isArray(t.artists) ? t.artists : [];
  const sp = t.audioSpec || {};
  return {
    guid: t.guid || t.id || '',
    title: t.title || t.name || '未知曲目',
    artist: artists.map(function (a) { return a.name; }).filter(Boolean).join(' / ') || t.artist || '未知歌手',
    album: album.name || album.title || (typeof t.album === 'string' ? t.album : '') || '',
    coverId: t.coverId || album.coverId || '',
    duration: sp.duration || t.duration || 0,
    format: sp.extension || sp.format || t.format || '',
    /* 下面四项接口不一定给，取不到就留 0，显示时自动跳过 */
    bitrate: sp.bitRate || sp.bitrate || sp.bit_rate || t.bitRate || t.bitrate || 0,
    sampleRate: sp.sampleRate || sp.sample_rate || sp.sampleRateHz || t.sampleRate || 0,
    channels: sp.channels || sp.channel || t.channels || 0,
    size: sp.size || sp.fileSize || sp.file_size || t.size || t.fileSize || 0
  };
}
function coverUrl(id) { return id ? (P()+'/static/cover?coverId=' + encodeURIComponent(id)) : ''; }

/* 兜底：Java 侧没给 IP 时，猜一个同网段的地址给用户看。
   猜错也没关系，旁边会同时显示「在设置里看准确地址」。 */
function deviceIpGuess() {
  try {
    if (native() && native().ip) return native().ip();
  } catch (e) {}
  return '电视IP';
}

/* ==========================================================================
   日志（1.2.4）
   --------------------------------------------------------------------------
   投影仪的屏幕拍不清楚，出了事只能一句句问"你在电视上看见啥了"。
   现在页面上的关键动作全往 Java 侧那本日志里写，最终从
   http://<电视IP>:8646/log 一整个拉下来，电脑上看，不用拍照。
   攒 500ms 一批发——一块电视上一秒几十条 timeupdate，不攒就是自杀。
   ========================================================================== */
let _logQ = [];
let _logT = 0;
function TLog(s) {
  try {
    _logQ.push(String(s).slice(0, 400));
    if (_logQ.length > 300) _logQ.shift();
    if (!_logT) _logT = setTimeout(flushLog, 500);
  } catch (e) {}
}
function flushLog() {
  _logT = 0;
  if (!_logQ.length) return;
  const lines = _logQ.slice();
  _logQ.length = 0;
  try {
    fetch('/api/log', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ lines: lines })
    }).catch(function () {});
  } catch (e) {}
}

/* ==========================================================================
   外观
   ========================================================================== */
function applyLook() {
  document.body.className = (S.skin + ' ' + S.theme).trim();
  prefSet('tv-look', S.skin);
  prefSet('tv-theme', S.theme);
  prefSet('tv-lyric', String(S.lyricScale));
  prefSet('tv-mode', S.mode);
  prefSet('tv-viz', S.viz == null ? '1' : (S.viz ? '1' : '0'));
  document.documentElement.style.setProperty('--lyrick', String(S.lyricScale));
  try { refreshVizAccent(); } catch (e) {}
  const hint = $('#hint-mode');
  if (hint) hint.textContent = (MODES.find(function (m) { return m.id === S.mode; }) || MODES[0]).name;
}
function loadPrefs() {
  try {
    const lk = prefGet('tv-look');
    if (lk && LOOKS.some(function (x) { return x.id === lk; })) S.skin = lk;
    const th = prefGet('tv-theme');
    if (th !== null) S.theme = th;
    const ly = parseFloat(prefGet('tv-lyric') || '1');
    S.lyricScale = (ly >= 0.8 && ly <= 1.3) ? ly : 1;
    const md = prefGet('tv-mode');
    if (md && MODES.some(function (x) { return x.id === md; })) S.mode = md;
    const vz = prefGet('tv-viz');
    S.viz = (vz === '0') ? false : true;
  } catch (e) {}
}

/* ==========================================================================
   播放
   ========================================================================== */
let actx = null, analyser = null, freq = null, vizRaf = 0;

function initAudioGraph() {
  if (actx) return true;
  try {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return false;
    actx = new AC();
    const src = actx.createMediaElementSource(audio);
    analyser = actx.createAnalyser();
    analyser.fftSize = 256;
    analyser.smoothingTimeConstant = 0.78;
    src.connect(analyser);
    analyser.connect(actx.destination);
    freq = new Uint8Array(analyser.frequencyBinCount);
    return true;
  } catch (e) {
    actx = null;
    return false;
  }
}

/* ==========================================================================
   波形：全页唯一高频刷新的东西
   --------------------------------------------------------------------------
   软件渲染下没有 GPU 合成，一个元素动 = 整页重绘。所以这里做了四件事：
     1. 画布内部像素只 640×96（CSS 拉满全宽），像素量是 1080p 的 1/340
     2. 12fps（原来 18），暂停时彻底不刷，停在最后一帧不空转
     3. 不在播放页 / 页面不可见时连 rAF 都不排队
     4. 画布尺寸只设一次（重设 width 等于清空重建，很贵）
   ========================================================================== */
let vizAccent = '#ffe066';
function refreshVizAccent() {
  try {
    vizAccent = getComputedStyle(document.body).getPropertyValue('--accent').trim() || '#ffe066';
  } catch (e) { vizAccent = '#ffe066'; }
}

const VIZ_W = 1200, VIZ_H = 120, VIZ_BARS = 78, VIZ_GAP = 5, VIZ_FPS = 12;
let vizCv = null, vizCtx = null, vizPrev = null, vizGrad = null, vizGradKey = '';
let vizPhase = 0, vizLastT = 0;

function vizEnsure() {
  const cv = $('#viz');
  if (!cv) return false;
  if (vizCv === cv && vizCtx) return true;
  vizCv = cv;
  cv.width = VIZ_W;
  cv.height = VIZ_H;
  vizCtx = cv.getContext('2d');
  vizPrev = new Float32Array(VIZ_BARS);
  vizGrad = null; vizGradKey = '';
  return true;
}

function paintViz() {
  if (!vizEnsure()) return;
  const ctx = vizCtx, W = VIZ_W, H = VIZ_H;

  if (!vizGrad || vizGradKey !== vizAccent) {
    vizGradKey = vizAccent;
    vizGrad = ctx.createLinearGradient(0, 0, 0, H);
    vizGrad.addColorStop(0, 'rgba(255,255,255,0.08)');
    vizGrad.addColorStop(0.5, vizAccent);
    vizGrad.addColorStop(1, 'rgba(255,255,255,0.08)');
  }

  ctx.clearRect(0, 0, W, H);
  let data = null;
  if (analyser) { analyser.getByteFrequencyData(freq); data = freq; }
  vizPhase += 0.13;
  const mid = H / 2;
  const bw = (W - VIZ_GAP * (VIZ_BARS - 1)) / VIZ_BARS;
  const paused = audio.paused;

  ctx.fillStyle = vizGrad;
  ctx.globalAlpha = paused ? 0.5 : 0.95;
  for (let i = 0; i < VIZ_BARS; i++) {
    let v;
    if (paused) {
      v = 0.42 + 0.46 * Math.abs(Math.sin(i * 1.7 + 0.6));
    } else if (data) {
      const idx = Math.min(data.length - 1, Math.floor(Math.pow(i / VIZ_BARS, 1.9) * data.length * 0.92));
      v = Math.pow(data[idx] / 255, 0.85);
    } else {
      v = 0.22 + 0.2 * Math.sin(vizPhase + i * 0.35);
    }
    vizPrev[i] = Math.max(v, vizPrev[i] * 0.86);
    if (paused) vizPrev[i] = Math.min(vizPrev[i], 0.88);
    const h = Math.max(3, vizPrev[i] * mid * 0.86);
    ctx.fillRect(i * (bw + VIZ_GAP), mid - h, bw, h * 2);
  }
  ctx.globalAlpha = 1;
}

function vizStart() {
  /* 律动条是最贵的一块：电视 WebView 是软件渲染，每画一帧就是整块重绘。
     用户在设置里关掉之后，这里连 requestAnimationFrame 都不排。 */
  if (!S.viz) { vizStop(); return; }
  if (vizRaf) return;
  vizLastT = 0;
  vizRaf = requestAnimationFrame(vizLoop);
}

function vizStop() {
  if (vizRaf) { cancelAnimationFrame(vizRaf); vizRaf = 0; }
}

/* 关掉律动条后把画布擦干净，不然会留着最后一帧的柱子 */
function clearViz() {
  try {
    const c = $('#viz');
    if (!c) return;
    const g = c.getContext('2d');
    if (g) g.clearRect(0, 0, c.width, c.height);
  } catch (e) {}
}

function vizLoop(t) {
  if (!S.viz) { vizStop(); return; }
  if (S.page !== 'player' || document.hidden) { vizStop(); return; }
  vizRaf = requestAnimationFrame(vizLoop);
  if (audio.paused) return;
  /* 歌词搭这个 12fps 的顺风车：syncLyric 内部有「同一行就直接返回」的判断，
     绝大多数帧什么都不写，只有真换行那一下才动 DOM。 */
  syncLyric(audio.currentTime);
  if (t - vizLastT < 1000 / VIZ_FPS) return;
  vizLastT = t;
  paintViz();
}

/* 兼容老调用点：立刻画一帧；正在放就把循环拉起来 */
function drawViz() {
  refreshVizAccent();
  paintViz();
  if (!audio.paused) vizStart();
  else vizStop();
}

function currentIndexInQueue() {
  if (!S.cur) return -1;
  for (let i = 0; i < S.queue.length; i++) if (S.queue[i].guid === S.cur.guid) return i;
  return -1;
}


/* 封面当背景：先缩到 96x54 再缩到 48x27，两次降采样本身就是毛玻璃，
   比 filter:blur(60px) 便宜一个数量级——软件渲染扛不住那个。 */
let backdropKey = '';
function setBackdrop(src) {
  const bd = $('#backdrop');
  if (!bd) return;
  if (!src) {
    if (backdropKey !== '') { bd.style.backgroundImage = 'none'; backdropKey = ''; }
    return;
  }
  if (src === backdropKey) return;
  backdropKey = src;
  const img = new Image();
  img.onload = function () {
    try {
      /* 两次降采样就当毛玻璃用：比 filter:blur(60px) 便宜一个数量级 */
      const small = document.createElement('canvas');
      small.width = 96; small.height = 54;
      small.getContext('2d').drawImage(img, 0, 0, 96, 54);

      const tiny = document.createElement('canvas');
      tiny.width = 32; tiny.height = 18;
      tiny.getContext('2d').drawImage(small, 0, 0, 32, 18);
      bd.style.backgroundImage = 'url(' + tiny.toDataURL('image/jpeg', 0.7) + ')';

      /* 机身舞台要正方形，96×96 直接压成封面底色，放大后自然发糊 */
      const sq = document.createElement('canvas');
      sq.width = 96; sq.height = 96;
      sq.getContext('2d').drawImage(img, 0, 0, 96, 96);
      const stage = $('#pu-stage');
      if (stage) stage.style.backgroundImage = 'url(' + sq.toDataURL('image/jpeg', 0.72) + ')';
    } catch (e) {}
  };
  img.onerror = function () { backdropKey = ''; };
  img.src = src;
}

/* ==========================================================================
   机身屏幕上的技术参数（原来那儿是一排不会动的频谱柱）
   能拿到什么显示什么：格式 / 码率 / 采样率 / 声道 / 文件大小
   接口不给码率和大小的话，用 Range 请求探一次文件总长，反算平均码率
   ========================================================================== */
function fmtBytes(n) {
  if (!n) return '';
  const mb = n / 1048576;
  if (mb >= 1024) return (mb / 1024).toFixed(2) + ' GB';
  if (mb >= 1) return mb.toFixed(1) + ' MB';
  return Math.round(n / 1024) + ' KB';
}
function fmtHz(hz) {
  if (!hz) return '';
  const k = hz / 1000;
  return (Math.abs(k - Math.round(k)) < 0.05 ? Math.round(k) : k.toFixed(1)) + ' kHz';
}
function fmtKbps(v) {
  if (!v) return '';
  return v >= 1000 ? (v / 1000).toFixed(1) + ' Mbps' : Math.round(v) + ' kbps';
}

function paintMeta(t, sizeOverride) {
  const el = $('#pu-meta');
  if (!el) return;
  if (!t) { el.innerHTML = ''; return; }
  const size = sizeOverride || t.size || 0;
  let kbps = t.bitrate || 0;
  /* 没有码率就自己算：总字节 × 8 ÷ 时长 */
  if (!kbps && size && t.duration) {
    kbps = Math.round((size * 8) / (t.duration / 1000) / 1000);
  }
  const bits = [];
  const f = String(t.format || '').toUpperCase();
  if (f) bits.push('<b>' + f + '</b>');
  if (kbps) bits.push('<span>' + fmtKbps(kbps) + '</span>');
  if (t.sampleRate) bits.push('<span>' + fmtHz(t.sampleRate) + '</span>');
  if (size) bits.push('<span>' + fmtBytes(size) + '</span>');
  el.innerHTML = bits.join('<em>·</em>');
}

/* 只取 1 个字节，从 Content-Range 里读总长度。
   万一边上的 NAS 不认 Range、直接回 200 整首，拿到响应头就立刻 abort，
   绝不让它真把几十兆下下来。 */
function probeSize(url) {
  let ac = null;
  try { ac = new AbortController(); } catch (e) {}
  const opt = { headers: { Range: 'bytes=0-0' } };
  if (ac) opt.signal = ac.signal;
  return fetch(url, opt).then(function (r) {
    let n = 0;
    const cr = r.headers.get('Content-Range') || r.headers.get('content-range');
    if (cr) {
      const m = /\/(\d+)\s*$/.exec(cr);
      if (m) n = parseInt(m[1], 10) || 0;
    } else {
      const cl = r.headers.get('Content-Length') || r.headers.get('content-length');
      if (cl) n = parseInt(cl, 10) || 0;
    }
    try { if (ac) ac.abort(); } catch (e) {}
    return n;
  }).catch(function () { return 0; });
}

let metaProbeGuid = '';
function paintMetaLive(t, url) {
  paintMeta(t, 0);
  if (!t || t.size || !url) return;
  if (metaProbeGuid === t.guid) return;
  metaProbeGuid = t.guid;
  probeSize(url).then(function (n) {
    if (n > 0 && S.cur && S.cur.guid === t.guid) {
      t.size = n;
      paintMeta(t, n);
    }
  });
}

function updateUnit(t) {
  if (!t) return;
  $('#pu-title').textContent = t.title || '未知曲目';
  $('#pu-artist').textContent = (t.artist || '未知歌手') + (t.album ? ' · ' + t.album : '');
  const cu = coverUrl(t.coverId);
  const art = $('#cover');
  const unit = $('#punit');
  if (cu) {
    art.src = cu; art.style.visibility = 'visible';
    if (unit) unit.classList.remove('no-art');
  } else {
    art.removeAttribute('src'); art.style.visibility = 'hidden';
    if (unit) unit.classList.add('no-art');
    const stage = $('#pu-stage');
    if (stage) stage.style.backgroundImage = 'none';
  }
  paintMeta(t, 0);
  setBackdrop(cu);
}

async function playTrack(track, queue) {
  if (!track) return;
  if (queue) S.queue = queue.slice();
  S.cur = track;
  S.qi = currentIndexInQueue();
  TLog('点歌 《' + (track.title || '?') + '》/' + (track.artist || '?')
       + ' guid=' + (track.guid || '空!!') + ' 格式=' + (track.format || '?')
       + ' 时长=' + (track.duration || 0) + ' 源=' + SRC);

  $('#t-title').textContent = track.title || '未知曲目';
  $('#t-artist').textContent = (track.artist || '未知歌手') + (track.album ? ' · ' + track.album : '');
  const img = $('#cover');
  const cu = coverUrl(track.coverId);
  if (cu) { img.src = cu; img.style.visibility = 'visible'; } else { img.removeAttribute('src'); img.style.visibility = 'hidden'; }
  updateUnit(track);
  $('#tag-fmt').textContent = track.format ? String(track.format).toUpperCase() : '';
  $('#tag-idx').textContent = (S.qi >= 0 ? (S.qi + 1) : '-') + ' / ' + (S.queue.length || '-');
  $('#state-chip').textContent = '加载中…';
  $('#state-chip').classList.remove('playing');

  try {
    /* 1.2.3：用绝对地址，不再靠相对路径。
       页面在 http://127.0.0.1:<随机端口>/ 下，相对路径理论上也能解析对，
       但 audio 元素在部分 WebView 上对相对地址的处理跟 fetch 不一样，
       出现过 fetch 好好的、audio 就是不发请求的情况。拼死地址最省心。 */
    const streamUrl = location.origin + P() + '/track/stream?guid=' + encodeURIComponent(track.guid);
    TLog('设 audio.src = ' + streamUrl);
    audio.src = streamUrl;
    try { audio.currentTime = 0; } catch (e) {}
    TLog('AudioContext=' + (initAudioGraph() ? (actx ? actx.state : '?') : '不可用'));
    if (initAudioGraph() && actx && actx.state === 'suspended') actx.resume();
    paintMetaLive(track, streamUrl);   /* 顺便探一下文件大小，几毫秒的事 */
    /* 1.2.3：不再 await。Android WebView 里 audio.play() 是有可能
       既不 resolve 也不 reject 的——整条播放流程就停在这行，屏幕上
       「暂无歌词」、没有进度条、什么都不说，正是用户上次看到的样子。
       改成谁也别等谁，后面照常走，另外挂一个看门狗给说法。 */
    const pr = audio.play();
    if (pr && pr.then) {
      pr.then(function () {
        TLog('play() 成功');
      }).catch(function (e) {
        const m = '放不出来：' + (e && e.message ? e.message : '被浏览器拦了');
        TLog('play() 被拒：' + m + ' name=' + (e && e.name ? e.name : '?'));
        alsoState(m);
        toast(m);
      });
    }
    watchStall(track, streamUrl);
  } catch (e) {
    toast('这首歌放不出来：' + (e && e.message ? e.message : '网络错误'));
  }
  loadLyric(track.guid);
  drawViz();
  markPlayingInLib();
}

/* 「点了没反应」的看门狗。
   9 秒还没出声，就自己去问一遍那个地址到底回了什么，
   把 HTTP 状态和 audio 的 readyState / error 一起摆到屏幕上——
   以后一眼就能看出是流打不开、还是浏览器压根没开始解码。 */
function watchStall(track, url) {
  clearTimeout(window.__stallT);
  window.__stallT = setTimeout(async function () {
    if (!S.cur || S.cur.guid !== track.guid) return;
    if (!audio.paused && audio.currentTime > 0) return;
    let extra = '';
    try {
      const r = await fetch(url, { headers: { Range: 'bytes=0-1023' } });
      extra = r.ok ? '（服务端正常 ' + r.status + '）' : '（HTTP ' + r.status + '，接口没给音频）';
    } catch (e) {
      extra = '（请求都发不出去：' + (e.message || e) + '）';
    }
    const ec = audio.error ? ('错误码 ' + audio.error.code) : 'readyState ' + audio.readyState;
    const msg = '放不出来 ' + extra + ' · ' + ec;
    TLog('看门狗：9 秒没出声 · ' + msg + ' · src=' + String(audio.src || '').slice(0, 120));
    // 光靠 toast 不够：上一轮电视上那个浮层被挡过，用户根本没看见。
    // 这里同时写进状态条——它是常驻的，跑不掉。
    alsoState(msg);
    toast('这歌' + msg);
  }, 9000);
}

/** 把一句话钉到播放器状态条上（那个位置不会被任何浮层盖住） */
function alsoState(txt) {
  const chip = $('#state-chip');
  if (!chip) return;
  chip.textContent = txt;
  chip.classList.remove('playing');
}

function togglePlay() {
  if (!S.cur) { openLib(); return; }
  if (audio.paused) {
    audio.play().catch(function () {});
  } else {
    audio.pause();
  }
}

function step(dir) {
  _lastStepAt = Date.now();
  if (!S.queue.length) { openLib(); return; }
  let i = currentIndexInQueue();
  if (i < 0) i = 0;
  if (S.mode === 'random' && S.queue.length > 1) {
    let n = i;
    while (n === i) n = Math.floor(Math.random() * S.queue.length);
    i = n;
  } else {
    i = (i + dir + S.queue.length) % S.queue.length;
  }
  playTrack(S.queue[i], null);
}

audio.addEventListener('play', function () {
  $('#state-chip').textContent = '正在播放';
  $('#state-chip').classList.add('playing');
  const led = $('#pu-led'); if (led) led.classList.add('on');
  const pl = $('#pu-play'); if (pl) pl.textContent = '❚❚';
  if (S.page === 'player') vizStart();
});
audio.addEventListener('pause', function () {
  $('#state-chip').textContent = '已暂停';
  $('#state-chip').classList.remove('playing');
  const led = $('#pu-led'); if (led) led.classList.remove('on');
  const pl = $('#pu-play'); if (pl) pl.textContent = '▶';
  vizStop();          /* 暂停就彻底停刷，只留一帧静态画面 */
  if (S.page === 'player') paintViz();
  saveProgress();
});
function refreshProgress() {
  const d = audio.duration;
  const c = audio.currentTime;
  $('#t-cur').textContent = fmt(c * 1000);
  $('#t-dur').textContent = fmt((d || 0) * 1000);
  const p = d ? (c / d) : 0;
  const pc = $('#pu-cur'), pd = $('#pu-dur'), pf = $('#pu-fill');
  if (pc) pc.textContent = fmt(c * 1000);
  if (pd) pd.textContent = fmt((d || 0) * 1000);
  if (pf) pf.style.width = Math.round(p * 100) + '%';
  $('#pfill').style.width = (p * 100).toFixed(2) + '%';
  syncLyric(c);
}

/* 长按左右键：连续 ±5 秒。原生层每 220ms 发一次（约 22 倍速） */
function seekBy(sec) {
  if (!S.cur) return;
  const d = audio.duration || 0;
  if (!d) return;
  let t = audio.currentTime + sec;
  t = Math.max(0, Math.min(d - 0.35, t));
  audio.currentTime = t;
  refreshProgress();
  seekHud(sec > 0, t, d);
}

function seekHud(fwd, t, d) {
  const hud = $('#hud');
  if (!hud) return;
  const pct = d ? Math.round((t / d) * 100) : 0;
  hud.innerHTML = '<div class="hico">' + (fwd ? '⏩' : '⏪') + '</div>' +
    '<div class="hbar"><i style="width:' + pct + '%"></i></div>' +
    '<div class="hnum">' + fmt(t * 1000) + '</div>';
  hud.classList.add('on');
  clearTimeout(window.__hudT);
  window.__hudT = setTimeout(function () { hud.classList.remove('on'); }, 1200);
}

/* timeupdate 一秒能来 4 次，每来一次就是一次整页重绘。
   进度条/时间本来就是按秒显示的，4Hz 纯属浪费——压到 1Hz。
   歌词更精细的同步交给波形主循环去做（它只在换行时才写 DOM）。 */
let _tickSec = -1;
audio.addEventListener('timeupdate', function () {
  const sec = Math.floor(audio.currentTime);
  if (sec === _tickSec) return;
  _tickSec = sec;
  refreshProgress();
  if (S.menu.idx === 4 && S.page === 'menu') renderMenu();
});
audio.addEventListener('ended', function () {
  if (S.mode === 'single') {
    audio.currentTime = 0;
    audio.play().catch(function () {});
    return;
  }
  step(1);
});
audio.addEventListener('error', function () {
  if (S.cur) {
    // 把媒体错误码也亮出来：1=中止 2=网络 3=解码 4=地址/格式不支持
    alsoState('播放失败' + (audio.error ? ' · 错误码 ' + audio.error.code : ''));
  }
  TLog('audio 出错 code=' + (audio.error ? audio.error.code : '?')
       + ' msg=' + (audio.error && audio.error.message ? audio.error.message : '')
       + ' src=' + String(audio.src || '').slice(0, 120));
});

/* 1.2.4：audio 的每个关键状态都记一笔。
   "点了没反应"这种事，靠这几个事件就能分清到底是
   根本没发请求、发出去了卡在等数据、还是解码不了。 */
['loadstart:开始加载', 'loadedmetadata:拿到时长', 'canplay:够了能播',
 'playing:真出声', 'waiting:卡住等数据', 'stalled:链路断了',
 'abort:被中止', 'emptied:被清空'].forEach(function (pair) {
  const i = pair.indexOf(':');
  const ev = pair.slice(0, i), cn = pair.slice(i + 1);
  audio.addEventListener(ev, function () {
    TLog('audio ' + cn + '(' + ev + ') rs=' + audio.readyState
         + ' t=' + (audio.currentTime || 0).toFixed(1)
         + ' dur=' + (isFinite(audio.duration) ? audio.duration.toFixed(1) : 'NaN'));
  });
});

audio.addEventListener('loadedmetadata', function () {
  if (S._resumeAt && S._resumeAt > 0) {
    try { audio.currentTime = S._resumeAt; } catch (e) {}
    S._resumeAt = 0;
    toast('已恢复上次播放位置');
  }
});

function saveProgress() {
  if (!S.cur || !audio.currentTime) return;
  const body = {
    guid: S.cur.guid, title: S.cur.title, artist: S.cur.artist,
    album: S.cur.album, coverId: S.cur.coverId, time: Math.floor(audio.currentTime)
  };
  try {
    fetch('/api/progress', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  } catch (e) {}
}

/* ==========================================================================
   歌词
   ========================================================================== */
function pickLyric(list) {
  if (!list || !list.length) return '';
  for (let i = 0; i < list.length; i++) {
    const l = list[i] || {};
    const t = l.content || l.lyric || l.lrc || l.text;
    if (t) return t;
  }
  return '';
}
function parseLrc(raw) {
  if (!raw) return [];
  const out = [];
  const re = /\[(\d{1,2}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g;
  const lines = String(raw).split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const ms = [];
    let m;
    re.lastIndex = 0;
    while ((m = re.exec(line)) !== null) {
      const min = +m[1], sec = +m[2];
      const frac = m[3] ? (+m[3]).toString().padEnd(3, '0').slice(0, 3) : '0';
      ms.push(min * 60000 + sec * 1000 + (+frac));
    }
    if (!ms.length) continue;
    const text = line.replace(re, '').trim();
    for (let k = 0; k < ms.length; k++) out.push({ t: ms[k], text: text });
  }
  out.sort(function (a, b) { return a.t - b.t; });
  return out;
}

async function loadLyric(guid) {
  S.lines = [];
  S.lineIdx = -1;
  $('#ly-inner').innerHTML = '<div class="ly-none">歌词加载中…</div>';
  try {
    const r = await api(P()+'/lyric/list?trackGUID=' + encodeURIComponent(guid));
    const list = dataList(r.data);
    S.lines = parseLrc(pickLyric(list));
    renderLyric();
  } catch (e) {
    $('#ly-inner').innerHTML = '<div class="ly-none">歌词加载失败</div>';
  }
}

/* 歌词窗口：只挂 7 行 DOM，当前句固定在第 4 行（index 3）。
   原来把整首歌几十行都塞进 DOM，一层将近 9000px 高，软件渲染下滚动一次就掉帧。 */
const LY_WIN = 7, LY_MID = 3, LY_H = 88;

function renderLyric() {
  const box = $('#ly-inner');
  if (!S.lines.length) {
    box.innerHTML = '<div class="ly-none">暂无歌词</div>';
    box.style.transform = 'translateY(-42px)';
    setUnitLyric('');
    return;
  }
  let html = '';
  for (let k = 0; k < LY_WIN; k++) html += '<div class="ly-line"></div>';
  box.innerHTML = html;
  /* 固定位移：第 4 行（LY_MID）正好落在容器中线上，之后再也不改，省掉整层滚动 */
  box.style.transform = 'translateY(' + (-(LY_MID * LY_H + LY_H / 2)) + 'px)';
  S.lineIdx = -1;
  paintLyricWindow(-1);
  setUnitLyric('');
}

function paintLyricWindow(idx) {
  const box = $('#ly-inner');
  const els = box.children;
  if (!els || els.length !== LY_WIN) return;
  for (let k = 0; k < LY_WIN; k++) {
    const i = idx - LY_MID + k;
    const line = (i >= 0 && i < S.lines.length) ? S.lines[i] : null;
    const txt = line ? (line.text || '♪') : '';
    const el = els[k];
    if (el.textContent !== txt) el.textContent = txt;
    const cls = 'ly-line' + (line && k === LY_MID ? ' active' : '');
    if (el.className !== cls) el.className = cls;
  }
}

function syncLyric(sec) {
  if (!S.lines.length) return;
  const ms = sec * 1000;
  let idx = -1;
  for (let i = 0; i < S.lines.length; i++) {
    if (S.lines[i].t <= ms) idx = i; else break;
  }
  if (idx === S.lineIdx) return;
  S.lineIdx = idx;
  paintLyricWindow(idx);
  setUnitLyric(idx >= 0 && S.lines[idx] ? S.lines[idx].text : '');
}

/* 机身屏幕上的那一行歌词（压在封面上） */
let unitLy = '';
function setUnitLyric(txt) {
  const el = $('#pu-ly');
  if (!el) return;
  const v = (txt || '').trim();
  if (v === unitLy) return;
  unitLy = v;
  el.textContent = v;
  el.style.visibility = v ? 'visible' : 'hidden';
}

/* ==========================================================================
   曲库
   ========================================================================== */
/* 1.2.7 抓到的第二个真凶，也是用户说的「飞牛的音乐目录一直留在这里」：
   ----
   这几行以前写的是 url: P()+'/track/list?...'。
   TAB_CFG 是模块级常量，页面一加载就把 P() 算成了字符串，
   然后这五个地址就永远钉死在启动时那个源上：
     · 启动时是飞牛 → 五个 tab 的地址都是 /api/p/...
     · 之后切到 Docker → 列表还在拉 /api/p/...（拿到的是飞牛的歌）
     · 而点歌用的是运行时求值的 P() → /api/d/track/stream
     · Docker 那边根本没有这些 guid → 一首首都放不出来
   屏幕上的样子正是「能点进去、列表是飞牛的、就是没声」。
   现在只存路径，用到的时候再拼 P()，跟着当前源走。 */
const TAB_CFG = {
  tracks: { name: '歌曲', cols: 3, path: '/track/list?page=1&size=500', kind: 'track' },
  albums: { name: '专辑', cols: 4, path: '/album/list?page=1&size=200', kind: 'album' },
  artists: { name: '歌手', cols: 4, path: '/artist/list-all', kind: 'artist' },
  playlists: { name: '歌单', cols: 4, path: '/playlist/list', kind: 'playlist' },
  favorites: { name: '收藏', cols: 3, path: '/favorite-track/list?page=1&size=300', kind: 'track' }
};

async function openLib() {
  setPage('lib');
  hideHintsSoon();
  if (!S.lib.items.length || S.lib.drill) {
    S.lib.drill = null;
    await loadTab(S.tabs, true);
  } else {
    renderLib();
    /* 进来先站在顶部那排 tab 上：这样左右键能直接换「歌曲/专辑/歌手/歌单/收藏」，
       想选歌再按一下 ↓。以前默认落在列表里，想换 tab 得先按 ↑ 退出来，
       用遥控器的体感就是「怎么按都换不了分类」。 */
    S.lib.focus = 'tabs';
    focusLib();
  }
}

async function loadTab(tab, resetFocus) {
  S.tabs = tab;
  S.lib.drill = null;
  S.lib.loading = true;
  S.lib.items = [];
  S.lib.idx = 0;
  S.lib.focus = resetFocus ? 'tabs' : 'list';
  const cfg = TAB_CFG[tab];
  S.lib.cols = cfg.cols;
  $('#lib-count').textContent = '加载中…';
  $('#lib-grid').className = 'lib-grid ' + (cfg.cols === 4 ? 'cols4' : 'cols3');
  $('#lib-grid').innerHTML = '<div class="card"><div class="meta"><div class="t">加载中…</div></div></div>';
  syncTabs();
  try {
    const r = await api(P() + cfg.path);
    const list = dataList(r.data);
    if (!list.length) {
      $('#lib-grid').innerHTML = '<div class="card"><div class="meta"><div class="t">这里还是空的</div><div class="s">先去飞牛音乐里扫一遍音乐文件夹</div></div></div>';
      $('#lib-count').textContent = '';
      S.lib.loading = false;
      return;
    }
    S.lib.items = list;
    S.lib.loading = false;
    renderLib();
    focusLib();
  } catch (e) {
    $('#lib-grid').innerHTML = '<div class="card"><div class="meta"><div class="t">加载失败</div><div class="s">' + esc(e.message) + '</div></div></div>';
    $('#lib-count').textContent = '';
    S.lib.loading = false;
  }
}

function renderLib() {
  const cfg = TAB_CFG[S.tabs];
  const box = $('#lib-grid');
  box.className = 'lib-grid ' + (cfg.cols === 4 ? 'cols4' : 'cols3');
  const items = S.lib.items;
  if (cfg.kind === 'track') {
    box.innerHTML = items.map(function (raw, i) {
      const t = normalizeTrack(raw);
      const c = coverUrl(t.coverId);
      const playing = S.cur && S.cur.guid === t.guid;
      return '<div class="card' + (playing ? ' playing' : '') + '" data-i="' + i + '">' +
        (c ? '<img class="cov" data-src="' + c + '"/>' : '<div class="cov">♪</div>') +
        '<div class="meta"><div class="t">' + esc(t.title) + '</div>' +
        '<div class="s">' + esc(t.artist) + (t.album ? ' · ' + esc(t.album) : '') + '</div></div>' +
        '<div class="dur">' + fmt(t.duration) + '</div></div>';
    }).join('');
  } else {
    box.innerHTML = items.map(function (raw, i) {
      const name = raw.name || raw.title || '未命名';
      const sub = cfg.kind === 'album'
        ? ((raw.artists || []).map(function (a) { return a.name; }).join('/') || raw.artist || '')
        : (cfg.kind === 'playlist' ? (raw.trackCount ? raw.trackCount + ' 首' : '') : '');
      const cid = raw.coverId || (raw.album && raw.album.coverId) || '';
      const c = coverUrl(cid);
      return '<div class="tile" data-i="' + i + '"><div class="ar">' +
        (c ? '<img data-src="' + c + '"/>' : '♪') +
        '</div><div class="t">' + esc(name) + '</div><div class="s">' + esc(sub) + '</div></div>';
    }).join('');
  }
  $('#lib-count').textContent = items.length + ' 项';
  $('#lib-grid').className = box.className;
  lazyCovers(box);
  paintFocus();
}

/* 1.2.6：Chrome 66 不认 loading="lazy"（那是 Chrome 77 才有的属性），
   曲库一屏 500 首就等于 500 张封面同时开跑。电视里的本地小服务线程被它们
   占着，点歌那条请求就排不上队 —— 屏幕上看着就是「点了没反应」。
   这里自己用 IntersectionObserver，只给看得见的那几张发请求。 */
var _covIO = null;
function lazyCovers(box) {
  var imgs = box.querySelectorAll('img[data-src]');
  if (!imgs.length) return;
  if (!window.IntersectionObserver) {          // 兜底：一次只放前 40 张
    for (var i = 0; i < imgs.length && i < 40; i++) {
      imgs[i].src = imgs[i].getAttribute('data-src');
      imgs[i].removeAttribute('data-src');
    }
    return;
  }
  if (_covIO) _covIO.disconnect();
  _covIO = new IntersectionObserver(function (es) {
    for (var k = 0; k < es.length; k++) {
      if (!es[k].isIntersecting) continue;
      var im = es[k].target;
      var u = im.getAttribute('data-src');
      if (u) { im.src = u; im.removeAttribute('data-src'); }
      _covIO.unobserve(im);
    }
  }, { root: null, rootMargin: '300px 0px' });
  for (var j = 0; j < imgs.length; j++) _covIO.observe(imgs[j]);
}

/* 遥控器把焦点挪到还没加载封面的卡片上，先把这一张要出来 */
function loadCoverAt(i) {
  var el = $('#lib-grid').children[i];
  if (!el) return;
  var im = el.querySelector('img[data-src]');
  if (im) { im.src = im.getAttribute('data-src'); im.removeAttribute('data-src'); }
}

function paintFocus() {
  const kids = $('#lib-grid').children;
  for (let i = 0; i < kids.length; i++) {
    kids[i].classList.toggle('focus', S.lib.focus === 'list' && i === S.lib.idx);
  }
  $$('#lib-tabs .tab').forEach(function (el, i) {
    el.classList.toggle('focus', S.lib.focus === 'tabs' && el.dataset.tab === S.tabs);
    el.classList.toggle('on', el.dataset.tab === S.tabs);
  });
  $('#lib-pos').textContent = S.lib.items.length
    ? ((S.lib.focus === 'list' ? (S.lib.idx + 1) : '–') + ' / ' + S.lib.items.length)
    : '';
}

function focusLib() {
  paintFocus();
  if (S.lib.focus !== 'list') return;
  loadCoverAt(S.lib.idx);
  const el = $('#lib-grid').children[S.lib.idx];
  if (el && el.scrollIntoView) el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

function markPlayingInLib() {
  if (S.page === 'lib' && TAB_CFG[S.tabs].kind === 'track') renderLib();
}

async function openDrill(kind, raw) {
  const guid = raw.guid || raw.albumGUID || raw.artistGUID || raw.playlistGUID || raw.id;
  const name = raw.name || raw.title || '未命名';
  let url = '';
  if (kind === 'album') url = P()+'/track/album-detail/list?albumGUID=' + encodeURIComponent(guid) + '&page=1&size=300';
  else if (kind === 'artist') url = P()+'/track/artist-detail/list?artistGUID=' + encodeURIComponent(guid) + '&page=1&size=300';
  else if (kind === 'playlist') url = P()+'/track/playlist-detail/list?playlistGUID=' + encodeURIComponent(guid) + '&page=1&size=300';
  if (!url) return;
  S.lib.loading = true;
  $('#lib-count').textContent = '加载中…';
  try {
    const r = await api(url);
    const list = dataList(r.data);
    S.lib.drill = { kind: kind, name: name };
    S.lib.items = list;
    S.lib.idx = 0;
    S.lib.focus = 'list';
    S.lib.cols = 3;
    if (!list.length) { toast('这里没有歌'); }
    renderLib();
    $('#lib-count').textContent = name + ' · ' + list.length + ' 首';
    focusLib();
  } catch (e) {
    toast('加载失败');
  }
  S.lib.loading = false;
}

function syncTabs() {
  $$('#lib-tabs .tab').forEach(function (el) {
    el.classList.toggle('on', el.dataset.tab === S.tabs);
  });
  paintFocus();
}

$$('#lib-tabs .tab').forEach(function (el) {
  el.addEventListener('click', function () { loadTab(el.dataset.tab, true); });
});

/* ==========================================================================
   设置页
   ========================================================================== */
const MENU = [
  { key: '搜索', type: 'search' },
  { key: '外观皮肤', type: 'look' },
  { key: '配色', type: 'theme' },
  { key: '歌词字号', type: 'lyric' },
  { key: '播放模式', type: 'mode' },
  { key: '播放进度', type: 'seek' },
  { key: '音量', type: 'vol' },
  { key: '律动条', type: 'viz' },
  { key: '数据源', type: 'src' },
  { key: '曲库节点', type: 'node' },
  { key: '日志地址', type: 'logurl' },
  { key: '重新连接服务器', type: 'reconnect' },
  { key: '退出登录', type: 'logout' },
  { key: '关于', type: 'about' }
];

function openMenu() {
  setPage('menu');
  hideHintsSoon();
  /* 1.2.8：不再强行归零。上次停在哪儿（比如刚切完源的「数据源」行）
     就停在哪儿，只有越界了才回第 0 行。 */
  if (!(S.menu.idx >= 0 && S.menu.idx < MENU.length)) S.menu.idx = 0;
  renderMenu();
  /* 1.2.9：Docker 模式下进设置，节点还空着就顺手扫一遍。
     上一版这里是一句「先去登录页扫一遍」——踢皮球，用户凭什么要为了
     看个节点跑回登录页。扫描是后台的，扫完直接刷菜单。 */
  if (SRC === 'docker' && !dockerList.length && !dockerScanning) {
    scanDocker(true).then(function () { renderMenu(); }).catch(function () {});
  }
}

/* 1.3.1：只重建「内容真变了」的行，其余只挪焦点。
   以前每按一次方向键就 innerHTML 重建 12 行 —— 投影仪是软件渲染
   （MainActivity 里 setLayerType(SOFTWARE)），这一下就是几十毫秒，
   手感就是「按了没反应，过一会儿才看到框子挪过去」。 */
let _menuSig = '';
function renderMenu() {
  const box = $('#menu-list');
  if (!box) return;
  const rows = MENU.map(function (m, i) {
    let v = '';
    if (m.type === 'look' || m.type === 'theme' || m.type === 'mode') {
      const arr = m.type === 'look' ? LOOKS : (m.type === 'theme' ? THEMES : MODES);
      const cur = m.type === 'look' ? S.skin : (m.type === 'theme' ? S.theme : S.mode);
      v = arr.map(function (o) {
        return '<span class="opt' + (o.id === cur ? ' on' : '') + '">' + o.name + '</span>';
      }).join('');
    } else if (m.type === 'lyric') {
      const cur = S.lyricScale;
      v = [['小', 0.86], ['中', 1], ['大', 1.16]].map(function (o) {
        return '<span class="opt' + (Math.abs(o[1] - cur) < 0.01 ? ' on' : '') + '">' + o[0] + '</span>';
      }).join('');
    } else if (m.type === 'seek') {
      v = '<span class="opt on">' + fmt(audio.currentTime * 1000) + ' / ' + fmt((audio.duration || 0) * 1000) + '</span>';
    } else if (m.type === 'search') {
      v = '<span class="opt">按拼音搜歌手 / 歌名</span>'
        + '<span class="opt on">OK 打开</span>';
    } else if (m.type === 'vol') {
      v = '<span class="opt on">' + Math.round(audio.volume * 100) + '%</span>';
    } else if (m.type === 'viz') {
      v = '<span class="opt' + (S.viz ? '' : ' on') + '">关</span>'
        + '<span class="opt' + (S.viz ? ' on' : '') + '">开</span>';
      if (!S.viz) v += '<span class="opt">省电</span>';
    } else if (m.type === 'reconnect') {
      v = '<span class="opt">' + (S.session.connected ? '已连接 ' + esc(S.session.username || '') : '未连接') + '</span>';
    } else if (m.type === 'src') {
      v = '<span class="opt' + (SRC === 'fnos' ? ' on' : '') + '">飞牛</span>'
        + '<span class="opt' + (SRC === 'docker' ? ' on' : '') + '">Docker</span>';
      if (SRC === 'docker' && dockerAddr) {
        v += '<span class="opt">' + esc(dockerAddr.replace(/^https?:\/\//, '')) + '</span>';
      }
    } else if (m.type === 'node') {
      /* 1.2.8：Docker 节点也能在设置里换。
         1.3.0：这一行改成「入口」而不是「开关」——
         按 OK 回登录页重新扫一遍整个网段（新起的服务器才出得来），
         ←→ 仍然只在已知的几台里快换，不用回登录页走一趟。 */
      var ns = dockerList[dockerSel];
      if (!ns) {
        v = '<span class="opt">'
          + (dockerAddr ? esc(dockerAddr.replace(/^https?:\/\//, '')) : '还没扫到节点')
          + '</span>'
          + '<span class="opt">OK 去扫描</span>';
      } else {
        v = '<span class="opt on">' + esc(ns.host + ':' + ns.port) + '</span>'
          + '<span class="opt">' + (ns.libCount || 0) + ' 首</span>'
          + '<span class="opt">OK 重扫·回登录页</span>'
          + (dockerList.length > 1
              ? '<span class="opt">←→ ' + (dockerSel + 1) + '/' + dockerList.length + '</span>'
              : '');
      }
    } else if (m.type === 'logout') {
      v = '<span class="opt">清空本机凭据</span>';
    } else if (m.type === 'logurl') {
      v = '<span class="opt">' + (logUrl ? esc(logUrl.replace(/^https?:\/\//, '')) : '日志口没开') + '</span>';
    } else if (m.type === 'about') {
      v = '<span class="opt">咔一下子音乐 TV · ' + APP_BUILD.replace('fntv-', '') + '</span>';
    }
    return { k: m.key, v: v };
  });

  const sig = MENU.length + '#' + rows.map(function (r) { return r.v; }).join('\u0001');
  if (sig !== _menuSig) {
    _menuSig = sig;
    box.innerHTML = rows.map(function (r, i) {
      return '<div class="mrow" data-i="' + i + '">' +
        '<div class="k">' + r.k + '</div><div class="v">' + r.v + '</div></div>';
    }).join('');
  }
  const kids = box.children;
  for (let i = 0; i < kids.length; i++) kids[i].classList.toggle('focus', i === S.menu.idx);
  /* 1.3.1：菜单 12 行，1080 的高度装不下，`.menu-list` 是能滚的，
     但以前没有任何「跟着滚」的逻辑 —— 光标走到下面的「退出登录 / 关于」时
     整行已经跑到屏幕外，屏幕上什么都看不到，看着就像「框子不跟着箭头」。
     这里只在需要时才滚，`nearest` 保证不做无用功。 */
  const cur = kids[S.menu.idx];
  if (cur && cur.scrollIntoView) cur.scrollIntoView({ block: 'nearest' });
}

function menuAdjust(dir) {
  const m = MENU[S.menu.idx];
  if (!m) return;
  if (m.type === 'look') {
    const i = LOOKS.findIndex(function (x) { return x.id === S.skin; });
    S.skin = LOOKS[(i + dir + LOOKS.length) % LOOKS.length].id;
    applyLook();
  } else if (m.type === 'theme') {
    const i = THEMES.findIndex(function (x) { return x.id === S.theme; });
    S.theme = THEMES[(i + dir + THEMES.length) % THEMES.length].id;
    applyLook();
  } else if (m.type === 'mode') {
    const i = MODES.findIndex(function (x) { return x.id === S.mode; });
    S.mode = MODES[(i + dir + MODES.length) % MODES.length].id;
    applyLook();
  } else if (m.type === 'viz') {
    S.viz = !S.viz;
    applyLook();
    try { if (S.viz) drawViz(); else { vizStop(); clearViz(); } } catch (e) {}
  } else if (m.type === 'lyric') {
    const arr = [0.86, 1, 1.16];
    let i = 1;
    for (let k = 0; k < arr.length; k++) if (Math.abs(arr[k] - S.lyricScale) < 0.01) i = k;
    i = Math.max(0, Math.min(arr.length - 1, i + dir));
    S.lyricScale = arr[i];
    applyLook();
  } else if (m.type === 'seek') {
    if (!S.cur) { toast('先放一首歌'); return; }
    audio.currentTime = Math.max(0, Math.min((audio.duration || 0), audio.currentTime + dir * 10));
  } else if (m.type === 'vol') {
    audio.volume = Math.max(0, Math.min(1, audio.volume + dir * 0.1));
    if (native() && native().volume) native().volume(Math.round(audio.volume * 100));
  } else if (m.type === 'node') {
    /* ←→ 只负责在已扫到的节点里换选中（记住它，回来还用这台）；
       真正「换到这台来」得按 OK —— 但现在 OK 是回登录页重扫，
       所以这里只做选中 + 记忆，连不连由登录页决定。 */
    if (!dockerList.length) {
      if (dockerScanning) { toast('正在扫描，稍等一下'); return; }
      toast('正在扫描局域网…');
      scanDocker(true).then(function () { renderMenu(); }).catch(function () {});
      return;
    }
    dockerSel = (dockerSel + dir + dockerList.length) % dockerList.length;
    applyDockerSel();
    rememberPick(dockerAddr);
    toast('已选 ' + dockerAddr.replace(/^https?:\/\//, '') + ' · ' + dockerCount + ' 首 · 按 OK 回登录页确认');
  } else if (m.type === 'src') {
    switchSource(SRC === 'docker' ? 'fnos' : 'docker');
    return;   // switchSource 里会 toLogin 并重画，这里不用再 renderMenu
  }
  renderMenu();
}

/* 换数据源时曲库缓存必须一起作废。
   不清的话再进曲库会看到上一个源的歌单，而封面已经按新前缀去请求，
   于是整屏「加载失败」—— 上次电视上看到的就是这个。 */
function clearLibraryCache() {
  S.lib.items = [];
  S.lib.idx = 0;
  S.lib.loading = false;
  S.lib.drill = null;
  S.lib.cols = 3;
  var box = $('#lib-grid');
  if (box) box.innerHTML = '';
  var cnt = $('#lib-count');
  if (cnt) cnt.textContent = '';
}

/* 从菜单里换数据源：换完必须回登录页重新连，否则会出现
   「列表还是飞牛的、播放地址已经是 Docker 的」这种错乱 */
function switchSource(next, opt) {
  try {
    switchSourceInner(next, opt);
  } catch (e) {
    /* 再出意外也不许静默：屏幕上有字，日志里有栈，我远程能看见 */
    TLog('切源出错：' + (e && e.stack ? e.stack : e));
    toast('切源出错：' + (e && e.message ? e.message : e));
  }
}

function switchSourceInner(next, opt) {
  opt = opt || {};
  SRC = next === 'docker' ? 'docker' : 'fnos';
  try { localStorage.setItem('fn:src', SRC); } catch (e) {}
  try { audio.pause(); } catch (e) {}
  audio.removeAttribute('src');
  try { audio.load(); } catch (e) {}
  S.queue = []; S.qi = -1; S.cur = null; S.lines = []; S.lineIdx = -1;
  S.session = { connected: false, username: '' };
  /* 1.2.8：光标不许再往上跑
     以前这里是 S.menu.idx = 0，于是每次切完源，回到菜单时光标已经蹲在
     最上面那行「外观皮肤」——用户的原话是「别一下回到皮肤切换那一行」。
     现在钉在「数据源」这一项上，来回切几次位置都不动。 */
  S.menu.idx = srcMenuIdx();
  /* 登录页同样停在「数据源」行（第 0 行就是它），视线不用重新找他 */
  S.login.idx = 0;
  clearLibraryCache();
  var el = $('#login-err'); if (el) el.textContent = '';
  /* 1.3.5：上次「没搜到」的红字别留在飞牛登录页上，
     切走再切回来还挂着那句话，会让人以为这次也搜不到。 */
  fnErr = '';
  /* 1.2.9 真凶：这两行原来取的是 np-title / np-artist 两个 id，
     可页面上压根没有这两个 id（真正的 id 是 pu-title / pu-artist，
     np- 是早几版删掉的旧结构残留）。于是切源时必定在这里抛
     「Cannot set property 'textContent' of null」，
     后面紧跟着的 toLogin() 和 scanDocker() 全被跳过 ——
     表现就是你看到的那样：数据源变色了，页面没跳，节点一台没扫，
     还提示你「先去登录页扫一遍」。
     同一个坑第三次了（前两次是未定义变量和写死的 url），所以下面
     整个切源流程再包一层 try/catch，出错当场进日志、当场提示，
     不许再静默中断。 */
  var pt = $('#pu-title'); if (pt) pt.textContent = '—';
  var pa = $('#pu-artist'); if (pa) pa.textContent = '—';
  toLogin();
  toast(SRC === 'docker' ? '已切到 Docker 曲库' : '已切到飞牛 NAS');
  if (SRC === 'docker') {
    /* 1.2.8：有记住的节点就直接连（少按一次）；没有地址才铺列表等用户手选。
       想换台就在登录页按「↻ 重新扫描」，或者进设置挑「曲库节点」。
       1.3.0：opt.scan = 从设置「曲库节点」进来的 —— 不自动连，
       先重扫一遍让新服务器露头，用户自己按 OK 挑。 */
    if (opt.scan) scanDocker(false, { focusNode: true });
    else if (dockerAddr) doDockerConnect();
    else scanDocker();
  } else {
    /* 1.3.0：切回飞牛把上次存的地址/账号/密码状态补回来。
       syncSavedBase 是异步的，提示必须等它回来再写，否则 hasSavedPass 还是旧值。 */
    syncSavedBase().then(function () {
      if (SRC !== 'fnos') return;
      if (hasSavedPass && form.base && form.user) {
        TLog('飞牛凭据已记住 · 切回来直接按 OK 登录');
        var g0 = $('#v-go');
        if (g0 && !g0.dataset.busy) g0.textContent = '直接进入（密码已记住）';
      }
    });
  }
}

/* 以服务端（SharedPreferences）里那份为准，校准界面上的地址/账号。
   启动、切源、登录成功之后各调一次 —— 界面显示的和硬盘上存着的永远是同一个。 */
function syncSavedBase() {
  return fetch('/api/session').then(function (r) { return r.json(); }).then(function (j) {
    if (!j) return;
    if (j.savedBase) form.base = j.savedBase;
    if (j.savedUser) form.user = j.savedUser;
    /* 1.3.0：本机到底记没记密码。记着的话密码框显示「已记住」，
       按 OK 不必重输，直接发 useSaved 让原生层用硬盘上那份登录。 */
    hasSavedPass = !!j.hasSaved;
    if (j.dockerBase) dockerAddr = j.dockerBase;
    /* 服务端没存过、本机记过上次挑的节点，也认它 */
    else if (!dockerAddr) dockerAddr = savedPick();
    if (S.page === 'login') paintLogin(); else updateSrcChip();
  }).catch(function () {});
}

function menuActivate() {
  const m = MENU[S.menu.idx];
  if (!m) return;
  if (m.type === 'search') { openSearch(); return; }
  if (m.type === 'src') { switchSource(SRC === 'docker' ? 'fnos' : 'docker'); return; }
  if (m.type === 'node') {
    /* 1.3.0 —— 用户的原话：
         「只要我点击 Docker 往下，不是咱们的节点吗？我再点一下，
           按理说它应该回到登录界面，咱们重新扫描或者重新整」
       上一版这里按 OK 是「连上已扫到的那台」，可那份扫描结果是很久以前
       存的，网段里新起的第二台服务器永远出不来 —— 表现就是「只能切到
       原有的，扫不到新的」。现在 OK 一律回登录页，并把整个网段重扫一遍。 */
    openNodePicker();
    return;
  }
  if (m.type === 'logurl') {
    toast(logUrl ? ('日志：' + logUrl) : '日志口没开（可以在电脑上扫一遍 8646~8655）');
    return;
  }
  if (m.type === 'reconnect') {
    toast('正在重连…');
    fetch('/api/session').then(function (r) { return r.json(); }).then(function (j) {
      S.session.connected = !!j.connected;
      toast(j.connected ? '已连接' : '未连接，去登录页重新登录');
      renderMenu();
    });
  } else if (m.type === 'logout') {
    fetch('/api/logout', { method: 'POST' }).then(function () {
      S.session = { connected: false, username: '' };
      toast('已退出登录');
      toLogin();
    });
  } else if (m.type === 'about') {
    toast('咔一下子音乐 TV ' + APP_BUILD.replace('fntv-', '') + ' · 飞牛 / Docker 双源 · 为遥控器重做的一套界面');
  }
}

/* ==========================================================================
   登录
   ========================================================================== */
/* 1.3.0：飞牛这一侧多了「记住密码」一行。
   密码本来就存在原生层的 SharedPreferences 里（remember=true 时写盘），
   可网页以前不知道这件事，切回飞牛照样把密码框当空的，一按进入就报
   「地址、账号、密码都要填」——于是每次来回切源都得重新敲一遍。
   现在：密码框显示「已记住」，直接按 OK 就行，密码根本不经过网页。 */
const LOGIN_FIELDS_FNOS = ['src', 'base', 'scan', 'user', 'pass', 'remember', 'go'];

/* 1.2.3：Docker 这一侧不再是「一行里按 OK 轮着换台」——
   那玩意儿在电视上等于没得选，你根本不知道自己略过了几台、每台是什么。
   现在扫描结果直接铺成一列（d0/d1/d2…），遥控器 ↑↓ 上下挑，
   末尾固定一条「重新扫描」。字段是动态算的，因为扫描出来几台事先不知道。 */
function loginFields() {
  if (SRC !== 'docker') return LOGIN_FIELDS_FNOS;
  var f = ['src'];
  for (var i = 0; i < dockerList.length; i++) f.push('d' + i);
  f.push('rescan');
  f.push('go');
  return f;
}
const form = { base: '', user: '', pass: '' };

let dockerAddr = '';        // 当前绑定的 Docker 曲库地址
let dockerCount = 0;        // 曲库里有几首（只用于显示）
let dockerScanning = false;
/* 同网段可能不止一台（NAS 容器 + 电脑上的桌面版都能应答），
   全存下来，在「Docker 曲库」那一行按 OK 逐个切换，别偷偷替用户拍板。 */
let dockerList = [];
let dockerSel = 0;
let dockerSelf = null;      // 上次自检结果 {ok, msg, at}
let logUrl = '';            // 日志口的完整地址，登录页和设置页都印出来

/* 1.3.5：飞牛那侧的局域网扫描。
   跟 Docker 那套彻底分开存 —— 端口（5666/5667 对 8530/8580）、
   识别方式（看 /music/ 是不是飞牛音乐页面 对 查 /api/health）都不一样，
   混在一份里迟早互相覆盖。 */
let fnList = [];            // 扫到的飞牛：[{host, port, base, scheme}]
let fnSel = 0;              // 当前选中第几台
let fnScanning = false;
let fnErr = '';             // 扫不到 / 扫出错时摆到行上的话

/* 1.3.0：记住密码
   ------------------------------------------------------------------------
   hasSavedPass —— 本机硬盘上有没有存着密码（/api/session 的 hasSaved）。
                   有就够直接登录了，网页不必、也不该拿到明文。
   rememberOn   —— 这次登录要不要把它存下来，默认开，存在浏览器本地。 */
let hasSavedPass = false;
let rememberOn = true;
try { rememberOn = localStorage.getItem('fn:remember') !== '0'; } catch (e) {}
function setRemember(on) {
  rememberOn = !!on;
  try { localStorage.setItem('fn:remember', rememberOn ? '1' : '0'); } catch (e) {}
}

/* 1.2.8：节点排序与默认选择
   ------------------------------------------------------------------------
   用户定的规矩：默认按「地址数值小的」来（两台里末段小的那台优先）。
   但 42 那台只有 6 首的空壳数值比 90 还小，照字面执行就会默认连上空壳，
   所以先分组：曲库 >= 20 首算有效节点，个位数的垫到最后，组内再按 IP 升序。
   「默认」只是初始值 —— 扫完不自动连，得自己按 OK 才算数。 */
function ipNum(host) {
  var m = String(host || '').match(/(\d+)\.(\d+)\.(\d+)\.(\d+)/);
  if (!m) return 1e15;
  return ((+m[1]) * 16777216) + ((+m[2]) * 65536) + ((+m[3]) * 256) + (+m[4]);
}

function sortNodes(list) {
  var good = [], junk = [];
  list.forEach(function (s) { ((s.libCount || 0) >= 20 ? good : junk).push(s); });
  function byIp(a, b) {
    var d = ipNum(a.host) - ipNum(b.host);
    return d !== 0 ? d : (a.port || 0) - (b.port || 0);
  }
  good.sort(byIp);
  junk.sort(byIp);
  return good.concat(junk);
}

function savedPick() {
  try { return localStorage.getItem('fn:dockerPick') || ''; } catch (e) { return ''; }
}
function rememberPick(base) {
  try { localStorage.setItem('fn:dockerPick', base || ''); } catch (e) {}
}

/* 默认选中：上次手动挑过的那台 > 排在第一位的（IP 最小的有效节点）。
   记住选择是为了「装完打开就还是我上回那台」，不用每次重新挑。 */
function defaultNodeIdx() {
  var saved = savedPick();
  if (saved) {
    for (var i = 0; i < dockerList.length; i++) {
      if (dockerList[i].base === saved) return i;
    }
  }
  return 0;
}

/* 设置菜单里「曲库节点」那一行的索引：切源时把光标钉在这儿，不往上跑 */
function srcMenuIdx() {
  for (var i = 0; i < MENU.length; i++) if (MENU[i].type === 'src') return i;
  return 0;
}
function nodeMenuIdx() {
  for (var i = 0; i < MENU.length; i++) if (MENU[i].type === 'node') return i;
  return 0;
}

/* 设置里「曲库节点」按 OK —— 回登录页，把整个网段重扫一遍。
   ------------------------------------------------------------------------
   为什么要重扫：dockerList 只在「进登录页」时刷，用着用着路由器 DHCP 换了
   地址、或者又起了一台服务器，设置页里那份旧名单根本不会更新，
   于是只能在自己认识的两台里打转，新的永远看不见。
   重扫不阻塞界面：先回登录页亮出来，扫描在后台跑，扫完列表原地刷新，
   光标落在 ★ 那台上（或用户刚才 ←→ 选中的那台）。 */
function openNodePicker() {
  S.menu.idx = nodeMenuIdx();   // 回菜单时光标还在这一行
  if (SRC !== 'docker') {
    // 从飞牛那侧点进来的：切到 Docker，切完直接进登录页并重扫
    switchSource('docker', { scan: true });
    S.menu.idx = nodeMenuIdx();   // switchSourceInner 会把光标挪回「数据源」，再挪回来
    return;
  }
  S.login.idx = 0;
  toLogin();
  updateSrcChip();
  scanDocker(false, { focusNode: true });
}

/* 1.2.5 排掉的一颗地雷：
   这里原本还留着一份 1.2.2 之前的老写法 ——
       function loginFields() { return SRC === 'docker' ? LOGIN_FIELDS_DOCKER : LOGIN_FIELDS_FNOS; }
   而 LOGIN_FIELDS_DOCKER 早在 1.2.3 改成动态列表时就删了。
   函数声明会提升，这份旧的盖住了上面那份对的，于是 paintLogin() 每次
   一进来就抛 ReferenceError：
     · 登录页画不出来、按 ←→ 数据源不动  →  看着像「切不了源」
     · 键盘输完地址按「完成」界面没反应  →  看着像「飞牛地址存不上」
   一个未定义变量演了两个 bug。已删除，切换统一走 switchSource()。 */

function toLogin() {
  setPage('login');
  paintLogin();
}

/* 扫描结果铺成一列：每台一行，标出「是不是当前连的那台」和「曲库几首 / 什么模式」。
   节点必须先建出来，下面 paintLogin 统一打 focus 才认得它们。 */
let _dlSig = '';
function renderDockerList() {
  var box = $('#docker-list');
  if (!box) return;
  if (SRC !== 'docker') { box.innerHTML = ''; _dlSig = ''; return; }
  var html = dockerList.map(function (s, i) {
    var on = dockerAddr && s.base === dockerAddr;
    /* 1.2.8：曲库太少的当场标出来。42 那台只有 6 首，
       排在列表里跟真的似的，点进去才发现全是空的。 */
    var n = s.libCount || 0;
    var cnt = n === 0 ? '空曲库' : (n < 20 ? '⚠ 只有 ' + n + ' 首' : n + ' 首');
    var mode = s.mode === 'dl' ? '仅下载' : '完整版';
    var nm = String(s.name || '').replace(/^咔一下子音乐\s*/, '').replace(/^飞牛音乐\s*/, '');
    return '<div class="fld drow' + (on ? ' on' : '') + (s.bad ? ' bad' : '') + '" data-f="d' + i + '">'
      + '<div class="k">' + (on ? '★ ' : (i + 1) + '. ') + esc(s.host + ':' + s.port) + '</div>'
      + '<div class="v">' + (s.bad ? '⚠ ' + esc(s.bad) : cnt + ' · ' + mode + (nm ? ' · ' + esc(nm) : '')) + '</div>'
      + '</div>';
  }).join('');
  // 「重新扫描」永远是最后一条，扫不到东西的时候它就是唯一能按的
  html += '<div class="fld drow rescan" data-f="rescan">'
    + '<div class="k">↻ 重新扫描</div>'
    + '<div class="v">' + (dockerScanning ? '正在搜索…' : '把整个网段再找一遍') + '</div>'
    + '</div>';
  /* 1.3.1：内容没变就别重建。↑↓ 每挪一行都重建这几行 DOM，
     在软件渲染的投影仪上是实打实的掉帧。 */
  if (html === _dlSig) return;
  _dlSig = html;
  box.innerHTML = html;
}

/* 外面套一层：登录页渲染要是再出什么错，至少留下日志、其余界面照常。
   上一版就是这里静悄悄断掉，屏幕上什么都不说，才被当成「切不了源」。 */
function paintLogin() {
  try { paintLoginInner(); }
  catch (e) { TLog('登录页渲染出错：' + (e && e.message ? e.message : e)); }
}

function paintLoginInner() {
  renderDockerList();
  var f = loginFields();
  if (S.login.idx >= f.length) S.login.idx = 0;
  var cur = f[S.login.idx] || 'src';

  $('#v-base').textContent = form.base || '按 OK 输入飞牛地址';

  /* 1.3.5：飞牛「扫描局域网」这一行。扫到就把结果摆在这儿，
     ←→ 换台；扫不到就把原因写出来，别让用户对着空行猜。
     注意：这一行宽度只有 500 多像素（卡片 900 - 标签 210 - padding），
     文案必须短，不然 2/2 这种关键信息会被省略号吃掉。 */
  var sv = $('#v-scan');
  if (sv) {
    var curFn = fnList[fnSel];
    if (fnScanning) {
      sv.textContent = '正在扫描…（约 3 秒）';
      sv.className = 'val';
    } else if (curFn) {
      var sh = String(curFn.base || '').replace(/^https?:\/\//, '');
      sv.textContent = fnList.length > 1
        ? ('★ ' + sh + '　←→ ' + (fnSel + 1) + '/' + fnList.length)
        : ('★ ' + sh);
      sv.className = 'val ok';
    } else if (fnErr) {
      sv.textContent = fnErr;
      sv.className = 'val';
    } else {
      sv.textContent = '按 OK 自动搜索';
      sv.className = 'val';
    }
  }
  $('#v-user').textContent = form.user;
  /* 密码框三态：
     ① 这次手打了  → 圆点
     ② 硬盘上存着  → 「已记住 · 按 OK 直接进入」（1.3.0 新增，切源不必重输）
     ③ 都没有      → 空（.val:empty 会显示「未填写」） */
  $('#v-pass').textContent = form.pass
    ? new Array(form.pass.length + 1).join('•')
    : (hasSavedPass ? '已记住 · 按 OK 直接进入' : '');

  var rm = $('#v-remember');
  if (rm) {
    rm.textContent = rememberOn
      ? (hasSavedPass ? '开 · 已存本机' : '开 · 下次不用再输')
      : '关 · 每次都要输';
    rm.className = 'val' + (rememberOn ? ' ok' : '');
  }

  // 按 data-f 显示/隐藏 + 打焦点（不能再用下标，两个源的字段数不一样）
  $$('#p-login .fld').forEach(function (el) {
    var k = el.dataset.f;
    // 'docker' 那一行只是小标题，不进焦点序列，但在 Docker 模式下得一直露着
    var show = f.indexOf(k) >= 0 || (k === 'docker' && SRC === 'docker');
    el.style.display = show ? '' : 'none';
    el.classList.toggle('focus', show && k === cur);
  });

  $$('#p-login .src-opt').forEach(function (el) {
    el.classList.toggle('on', el.dataset.s === SRC);
  });

  var dv = $('#v-docker');
  if (dv) {
    var pk = dockerAddr ? dockerAddr.replace(/^https?:\/\//, '') : '';
    if (dockerScanning) {
      dv.textContent = '正在搜索局域网…';
      dv.className = 'val';
    } else if (dockerList.length > 1) {
      dv.textContent = '扫到 ' + dockerList.length + ' 台 · ★ ' + pk + ' · ↑↓ 换台，OK 进入';
      dv.className = 'val ok';
    } else if (dockerList.length === 1) {
      dv.textContent = '★ ' + pk + ' · 按 OK 进入';
      dv.className = 'val ok';
    } else if (dockerAddr) {
      dv.textContent = '✓ ' + pk;
      dv.className = 'val ok';
    } else {
      dv.textContent = '一台都没扫到 · 按 OK 搜';
      dv.className = 'val';
    }
  }

  var g = $('#v-go');
  if (g && !g.dataset.busy) {
    g.textContent = SRC === 'docker'
      ? '进入曲库'
      : (hasSavedPass && !form.pass ? '直接进入（密码已记住）' : '连接并登录');
  }
  var tip = $('#login-tip');
  if (tip) {
    tip.textContent = '↑↓ 选行　←→ 切数据源　OK 键确认'
      + (logUrl ? '　·　日志 ' + logUrl : '');
  }
  updateSrcChip();
}

/* 顶栏那枚小标签：现在连的到底是哪一台。
   网段里跑着两台 Docker 的时候，这一条比什么都重要。 */
function updateSrcChip() {
  var el = $('#src-chip');
  if (!el) return;
  if (SRC === 'docker') {
    el.textContent = dockerAddr
      ? 'Docker · ' + dockerAddr.replace(/^https?:\/\//, '')
      : 'Docker · 没连';
  } else {
    el.textContent = form.base
      ? '飞牛 · ' + form.base.replace(/^https?:\/\//, '')
      : '飞牛 · 没登录';
  }
}

function loginKey(name) {
  var f = loginFields();
  if (name === 'up') { S.login.idx = (S.login.idx + f.length - 1) % f.length; paintLogin(); return; }
  if (name === 'down') { S.login.idx = (S.login.idx + 1) % f.length; paintLogin(); return; }

  var cur = f[S.login.idx] || 'src';

  // ← → 只干一件事：在「数据源」行切换 飞牛 / Docker；在「记住密码」行就是开关
  if (name === 'left' || name === 'right') {
    if (cur === 'src') switchSource(SRC === 'docker' ? 'fnos' : 'docker');
    else if (cur === 'remember') { toggleRemember(); }
    else if (cur === 'scan') {
      /* 1.3.5：扫到多台时 ←→ 换一台，换完自动填进上面的「NAS 地址」 */
      if (fnList.length > 1) {
        fnSel = (fnSel + (name === 'right' ? 1 : -1) + fnList.length) % fnList.length;
        var a2 = applyFnSel();
        paintLogin();
        TLog('飞牛扫描：←→ 换到 ' + a2);
      } else if (!fnList.length && !fnScanning) {
        TLog('飞牛扫描：还没扫过，提示按 OK');
      }
    }
    return;
  }

  if (name === 'ok') {
    if (cur === 'src') { switchSource(SRC === 'docker' ? 'fnos' : 'docker'); return; }
    if (cur === 'go') { if (SRC === 'docker') doDockerConnect(); else doConnect(); return; }
    if (cur === 'rescan') { scanDocker(); return; }
    if (cur === 'remember') { toggleRemember(); return; }
    /* 1.3.5：飞牛扫描。已经扫到过的再按就是重扫一遍（地址早就填好了）。 */
    if (cur === 'scan') { scanFnos(); return; }
    // d0 / d1 / d2 …：选中这一台并记住，连上就进曲库
    if (cur.length > 1 && cur.charAt(0) === 'd' && !isNaN(parseInt(cur.slice(1), 10))) {
      dockerSel = parseInt(cur.slice(1), 10) || 0;
      applyDockerSel();
      rememberPick(dockerAddr);
      paintLogin();
      if (dockerAddr) doDockerConnect();
      return;
    }
    openKeyboard(cur);
    return;
  }
  if (name === 'back' && !S.kb.open) {
    if (native() && native().exit) native().exit();
  }
}

/* 「记住密码」开/关。关掉要真删硬盘上那份，别让开关只装个样子。 */
function toggleRemember() {
  setRemember(!rememberOn);
  paintLogin();
  toast(rememberOn ? '记住密码：开 · 下次切回来直接进' : '记住密码：关 · 每次都要重新输');
  fetch('/api/remember', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ on: rememberOn })
  }).then(function (r) { return r.json(); }).then(function (j) {
    if (j && j.code === 0 && !rememberOn) hasSavedPass = false;
    paintLogin();
  }).catch(function () {});
}

async function doConnect() {
  const err = $('#login-err');
  err.textContent = '';
  /* 1.3.0：密码可以留空 —— 只要本机硬盘上存着，就发 useSaved 让原生层用那份登录。
     以前这里一句话卡死「地址、账号、密码都要填」，于是每回从 Docker 切回飞牛，
     都得把密码再敲一遍。 */
  if (!form.base || !form.user) { err.textContent = '地址和账号要填'; return; }
  if (!form.pass && !hasSavedPass) { err.textContent = '密码没填，按 OK 输入'; return; }
  /* 1.3.3：公开版包里不带签名常量，连接时会去这台 NAS 上现取一次（约 1~2 秒）。
     文案先说清楚，别让人以为卡死了。 */
  $('#v-go').textContent = '连接中…（首次要取密码本，稍等）';
  try {
    const r = await fetch('/api/connect', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        base: form.base,
        username: form.user,
        password: form.pass,
        useSaved: !form.pass,      // 空密码 → 用本机存的那份
        remember: rememberOn
      })
    });
    const j = await r.json();
    if (j && j.code === 0) {
      S.session = { connected: true, username: (j.data && j.data.username) || form.user };
      $('#v-go').textContent = '连接并登录';
      // 服务端已经存好了（去掉末尾斜杠、补 http:// 后的规范地址），
      // 拉回来覆盖输入框，下次进来看到的就是硬盘上那份，不会两边不一样。
      try {
        const sj = await (await fetch('/api/session')).json();
        if (sj && sj.savedBase) form.base = sj.savedBase;
        if (sj && sj.savedUser) form.user = sj.savedUser;
        /* 1.3.0：开关是「关」的时候，硬盘上那份刚被删掉，这里要同步，
           否则下次切回来界面还写着「已记住」，一按又报密码没填。 */
        hasSavedPass = !!(sj && sj.hasSaved) && rememberOn;
      } catch (e) {}
      form.pass = '';   // 明文不在网页里多留一秒
      TLog('飞牛登录成功 · 地址=' + form.base + ' · 记住密码=' + (rememberOn ? '开' : '关'));
      /* 换到飞牛了，Docker 那边的歌在这台 NAS 上不存在，队列必须清空 */
      try { audio.pause(); } catch (e) {}
      audio.removeAttribute('src');
      try { audio.load(); } catch (e) {}
      S.queue = []; S.qi = -1; S.cur = null; S.lines = []; S.lineIdx = -1;
      clearLibraryCache();
      goPlayer();
      toast('登录成功');
    } else {
      err.textContent = (j && j.msg) ? j.msg : '登录失败';
      $('#v-go').textContent = '连接并登录';
    }
  } catch (e) {
    err.textContent = '请求出错：' + e.message;
    $('#v-go').textContent = '连接并登录';
  }
}

/* ==========================================================================
   Docker 曲库：自动搜索 + 免密码直连
   --------------------------------------------------------------------------
   协议 v1：GET http://<ip>:8530|8580/api/health
            命中条件 code=0 && app='fnmusic' && libEnabled=true
   搜索交给 Java 侧做（网页不能跨域扫端口），这里只管拿结果。
   ========================================================================== */
/* 把 dockerList[dockerSel] 落实成当前地址，别处只认 dockerAddr / dockerCount */
function applyDockerSel() {
  var s = dockerList[dockerSel];
  if (!s) { dockerAddr = ''; dockerCount = 0; return; }
  dockerAddr = s.base;
  dockerCount = s.libCount || 0;
}

/* ==================== 1.3.5：飞牛 NAS 局域网扫描 ====================
   Docker 那边扫的是我们自己的服务（查 /api/health 自报家门），
   飞牛没有这种接口，只能去敲它音乐前端的门 —— /music/ 回的是不是飞牛音乐那个页面。
   所以两边各写一套，不共用。 */

/** 把当前选中的那台填进「NAS 地址」，返回填进去的完整地址 */
function applyFnSel() {
  var s = fnList[fnSel];
  if (!s) return '';
  var addr = s.base || ((s.scheme || 'http') + '://' + s.host + ':' + s.port);
  form.base = addr;
  return addr;
}

/** IP 数值比大小：42 排在 90 前面，跟用户在 Docker 那边定的「小的优先」一致 */
function ipWeight(host) {
  var p = String(host || '').split('.');
  var n = 0;
  for (var i = 0; i < 4; i++) n = n * 256 + ((+p[i]) || 0);
  return n;
}

/** 扫整个网段找飞牛。扫到就把地址填好、光标落到「账号」，不用再手打 IP。 */
async function scanFnos() {
  if (fnScanning) return;
  fnScanning = true;
  fnErr = '';
  paintLogin();
  TLog('飞牛：开始扫描局域网（先 5666，没结果再补 5667）');
  try {
    var r = await fetch('/api/discover-fn');
    var j = await r.json();
    var list = (j && j.data && j.data.servers) || [];
    fnScanning = false;
    if (!list.length) {
      fnList = [];
      fnSel = 0;
      /* 行上只放一句短的，完整原因进日志 —— 这一行放不下后端那段话，
         硬塞会被省略号吃掉，用户反而什么也看不到。 */
      fnErr = '没搜到 · 也可手动填';
      TLog('飞牛扫描：0 台 · ' + ((j && j.data && j.data.reason) || '没搜到'));
      paintLogin();
      return;
    }
    fnList = list.slice().sort(function (a, b) {
      var d = ipWeight(a.host) - ipWeight(b.host);
      return d !== 0 ? d : (a.port || 0) - (b.port || 0);
    });
    /* 上次连过哪台就还选哪台，别因为扫了一次就把地址换掉 */
    var keep = -1;
    for (var k = 0; k < fnList.length; k++) {
      if (fnList[k].base === form.base) { keep = k; break; }
    }
    fnSel = keep >= 0 ? keep : 0;
    var addr = applyFnSel();
    TLog('飞牛扫描：' + fnList.length + ' 台 → '
      + fnList.map(function (s) { return s.base; }).join('　'));
    /* 地址已经替用户填好，光标直接落到「账号」 */
    var at = loginFields().indexOf('user');
    if (at >= 0) S.login.idx = at;
    paintLogin();
    /* 这里故意不弹提示条：结果已经在「扫描局域网」那行上摆着了，
       再弹一条只会压在「直接进入」按钮上（960×540 下实测正好挡住）。
       ←→ 换台同理，地址那一行跟着变就是反馈。 */
    TLog('飞牛扫描：已选 ' + addr + '（共 ' + fnList.length + ' 台）');
  } catch (e) {
    fnScanning = false;
    fnErr = '扫描出错 · 看日志';
    TLog('飞牛扫描出错：' + (e && e.stack ? e.stack : e));
    paintLogin();
  }
}

/* quiet  —— 不弹提示、不写红字（后台顺手扫）
   opt    —— { focusNode: true }：扫完把光标落到 ★ 那台上。从设置「曲库节点」
             进来的就是这种——人是来挑节点的，光标停在「数据源」行上等于白跳。 */
async function scanDocker(quiet, opt) {
  opt = opt || {};
  if (dockerScanning) { if (opt.focusNode) toast('正在扫描，稍等一下'); return; }
  dockerScanning = true;
  /* 记住扫描前光标在哪一行：扫完要放回原处，不许自己乱跑 */
  var scanFrom = (loginFields()[S.login.idx] || 'src');
  if (!quiet) $('#login-err').textContent = '';
  paintLogin();
  TLog('开始扫描局域网（8530/8580）' + (opt.focusNode ? ' · 来自设置「曲库节点」' : ''));
  try {
    const r = await fetch('/api/discover');
    const j = await r.json();
    const list = (j && j.data && j.data.servers) || [];
    if (!list.length) {
      const why = (j && j.data && j.data.reason) || '没搜到 Docker 曲库';
      TLog('扫描结果：0 台 · ' + why);
      /* 1.3.0：静默扫描扫空了不许把名单清掉。
         从设置里顺手一刷，万一那台正好在重启，名单被清空、地址被抹掉，
         反而比不扫更糟。只有用户明着按「重新扫描」才接受「真的空了」。 */
      if (quiet && dockerList.length) {
        TLog('静默重扫 0 台，保留原名单 ' + dockerList.length + ' 台');
        return;
      }
      dockerAddr = '';
      dockerCount = 0;
      dockerList = [];
      dockerSel = 0;
      if (!quiet) $('#login-err').textContent = why;
      return;
    }
    TLog('扫描结果：' + list.length + ' 台 → ' + list.map(function (s) {
      return s.host + ':' + s.port + '(' + (s.libCount || 0) + '首/' + (s.mode || 'full') + ')';
    }).join('　'));
    /* 1.2.8：排序按「IP 小的在前」，曲库个位数的空壳垫底；
       默认选中上次手动挑过的那台，没挑过就第一台（也就是 IP 最小的有效节点）。 */
    dockerList = sortNodes(list);
    dockerSel = defaultNodeIdx();
    applyDockerSel();
    dockerScanning = false;

    /* 焦点归位：从「数据源」行切过来的，就老实待在「数据源」行；
       从设置「曲库节点」进来的，落到 ★ 那台；
       用户是按「重新扫描」进来的，也落到默认节点上。反正不往别处飘。 */
    var f2 = loginFields();
    var at = opt.focusNode ? f2.indexOf('d' + dockerSel) : f2.indexOf(scanFrom);
    S.login.idx = at >= 0 ? at : Math.min(1 + dockerSel, f2.length - 1);
    paintLogin();

    /* 1.2.8：扫完不再自动连（上一版是自动连最大的那台，用户看不见它连了谁）。
       现在只把默认那台标成 ★ 摆在那儿，按 OK 才连。
       默认值就是「地址数值小的那台」，和用户定的规矩一致。 */
    if (quiet) return;
    var pick = dockerAddr.replace(/^https?:\/\//, '');
    toast(list.length > 1
      ? ('扫到 ' + list.length + ' 台 · 默认 ★' + pick + ' · ↑↓ 换一台，OK 进入')
      : ('扫到 1 台 · ' + pick + ' · 按 OK 进入'));
    return;
  } catch (e) {
    TLog('扫描失败：' + (e && e.message ? e.message : e));
    if (!quiet) $('#login-err').textContent = '搜索失败：' + e.message;
  } finally {
    dockerScanning = false;
    paintLogin();
  }
}

async function doDockerConnect() {
  const err = $('#login-err');
  const g = $('#v-go');
  if (!dockerAddr) { err.textContent = '还没找到 Docker 曲库，选中「Docker 曲库」行按 OK 搜一下'; return; }
  err.textContent = '';
  TLog('连接曲库 → ' + dockerAddr);
  if (g) { g.dataset.busy = '1'; g.textContent = '连接中…'; }
  try {
    const rb = await fetch('/api/docker-base', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dockerBase: dockerAddr })
    });
    /* 1.2.7：服务端存之前会先问那台「你到底有没有曲库」。
       填错地址（比如投影仪自己的 IP）当场被拒，不再显示「已连接」骗人。 */
    let jb = null;
    try { jb = await rb.json(); } catch (e) {}
    if (jb && jb.code !== 0) {
      const msg = jb.msg || '这台不能当曲库';
      err.textContent = msg;
      TLog('选定曲库被拒：' + msg);
      markBad(msg);
      return;
    }
    const r = await fetch(P() + '/track/list?page=1&size=1');
    if (!r.ok) {
      let msg = '连不上曲库（HTTP ' + r.status + '）';
      try { const j = await r.json(); if (j && j.msg) msg = j.msg; } catch (e) {}
      err.textContent = msg;
      TLog('列表失败 HTTP ' + r.status + ' · ' + msg);
      markBad(msg);
      return;
    }

    /* 1.2.3 新增：列表通了 ≠ 能出声。
       之前就是在这儿栽的——列表好好的，点歌一点动静没有，屏幕上什么都不说。
       现在连上先掐 1KB 真音频走一遍，不通就当面说清楚，并把这一台标灰。 */
    let st = null;
    try { st = await (await fetch('/api/selftest')).json(); } catch (e) {}
    dockerSelf = st;
    TLog('自检 ' + JSON.stringify(st));
    if (st && st.code !== 0) {
      err.textContent = '这台能连上，但放不出声：' + (st.msg || '未知原因');
      markBad(st.msg || '音频流不通');
      toast('这台放不出声，换一台试试');
      return;
    }

    S.session = { connected: true, username: 'Docker 曲库' };
    /* 真连上了才记成默认节点：下次扫描直接 ★ 这一台，不用重新挑 */
    rememberPick(dockerAddr);
    /* 1.2.7：进曲库前把队列和旧列表清干净。
       换了一台服务器，旧歌的 guid 在它那儿根本不存在 ——
       不清就会出现「列表是飞牛的、点歌走 Docker、一首首都 404」，
       屏幕上看着像「能点进去但放不了」，其实是拿着上一家的门牌号。 */
    try { audio.pause(); } catch (e) {}
    audio.removeAttribute('src');
    try { audio.load(); } catch (e) {}
    S.queue = []; S.qi = -1; S.cur = null; S.lines = []; S.lineIdx = -1;
    clearLibraryCache();
    TLog('已清空旧队列，队列=0，准备进曲库');
    goPlayer();
    toast(st && st.msg ? st.msg : '已连接 Docker 曲库');
    TLog('已连接曲库 · 地址=' + dockerAddr + ' · ' + (st && st.msg ? st.msg : ''));
  } catch (e) {
    err.textContent = '连接失败：' + e.message;
  } finally {
    if (g) { delete g.dataset.busy; g.textContent = SRC === 'docker' ? '进入曲库' : '连接并登录'; }
    paintLogin();
  }
}

/* 把当前这台标记成「放不了」，列表里直接显示原因，省得一台一台试 */
function markBad(msg) {
  var s = dockerList[dockerSel];
  if (s) { s.bad = msg; }
  paintLogin();
}

/* ==========================================================================
   屏幕键盘
   ========================================================================== */
/* 三层键盘：标点在顶、数字在中、字母在下。
   整块只渲染一次，按键只切 focus 的 class——
   原来每按一下都重建 40 个节点，那才是"按一下卡一下"的真凶。 */
const KB_ROWS = [
  { g: '标点', keys: ['.', '_', '-', '@', ':', '/', '?', '#', ',', ';'] },
  { keys: ["'", '"', '+', '=', '!', '*', '(', ')', '&', '%'] },
  { g: '数字', keys: ['1', '2', '3', '4', '5', '6', '7', '8', '9', '0'] },
  { g: '字母', keys: ['q', 'w', 'e', 'r', 't', 'y', 'u', 'i', 'o', 'p'] },
  { keys: ['a', 's', 'd', 'f', 'g', 'h', 'j', 'k', 'l'] },
  { keys: ['z', 'x', 'c', 'v', 'b', 'n', 'm'] },
  { g: '操作', keys: [{ fn: '空格' }, { fn: '退格' }, { fn: '清空' }, { fn: '小写' }, { fn: '完成' }] }
];
let kbEls = [];
let kbBuilt = false;

function openKeyboard(field) {
  S.kb.open = true;
  S.kb.field = field;
  S.kb.shift = false;
  S.kb.lastKey = '';
  S.kb.lastAt = 0;
  $('#kb').classList.add('on');
  $('#kb-title').textContent = ({ base: '输入 NAS 地址', user: '输入账号', pass: '输入密码' })[field] || '输入';
  buildKeyboard();
  S.kb.r = 3; S.kb.c = 0;   // 默认落在字母第一行
  kbFocus();
  kbPreview();
}

function closeKeyboard() {
  S.kb.open = false;
  $('#kb').classList.remove('on');
  paintLogin();
}

function buildKeyboard() {
  if (kbBuilt) return;
  const grid = $('#kb-grid');
  let html = '';
  KB_ROWS.forEach(function (row, ri) {
    if (row.g) html += '<div class="kb-g">' + row.g + '</div>';
    html += '<div class="kb-row">';
    row.keys.forEach(function (k, ci) {
      const isFn = k && typeof k === 'object' && k.fn;
      const label = isFn ? k.fn : k;
      const cls = 'key' + (isFn ? ' fn' : '') + (isFn && k.fn === '完成' ? ' primary' : '');
      html += '<div class="' + cls + '" data-r="' + ri + '" data-c="' + ci + '">' + esc(label) + '</div>';
    });
    html += '</div>';
  });
  grid.innerHTML = html;
  kbEls = [];
  for (let r = 0; r < KB_ROWS.length; r++) {
    kbEls.push(Array.prototype.slice.call(grid.querySelectorAll('[data-r="' + r + '"]')));
  }
  kbBuilt = true;
}

function kbFocus() {
  for (let r = 0; r < kbEls.length; r++) {
    for (let c = 0; c < kbEls[r].length; c++) {
      const on = (r === S.kb.r && c === S.kb.c);
      if (kbEls[r][c].classList.contains('focus') !== on) {
        kbEls[r][c].classList.toggle('focus', on);
      }
    }
  }
  const sk = kbEls[6] && kbEls[6][3];
  if (sk) sk.textContent = S.kb.shift ? '大写' : '小写';
}

function kbPreview() {
  const v = form[S.kb.field] || '';
  $('#kb-preview').textContent = v + (S.kb.shift ? '_' : '|');
}

function currentKbField() { return S.kb.field; }

function kbInput(name) {
  if (!kbBuilt) buildKeyboard();
  const rows = KB_ROWS;
  let r = S.kb.r, c = S.kb.c;

  if (name === 'left' || name === 'right' || name === 'up' || name === 'down') {
    if (name === 'left') c = Math.max(0, c - 1);
    if (name === 'right') c = Math.min(rows[r].keys.length - 1, c + 1);
    if (name === 'up') r = Math.max(0, r - 1);
    if (name === 'down') r = Math.min(rows.length - 1, r + 1);
    if (r !== S.kb.r) c = Math.min(c, rows[r].keys.length - 1);   // 每行列数不一样
    S.kb.r = r; S.kb.c = c;
    kbFocus();
    return;
  }
  if (name === 'back') { closeKeyboard(); return; }
  if (name !== 'ok') return;

  const k = rows[S.kb.r].keys[S.kb.c];
  const f = currentKbField();
  const cur = form[f] || '';

  if (k && typeof k === 'object' && k.fn) {
    if (k.fn === '空格') form[f] = cur + ' ';
    else if (k.fn === '退格') form[f] = cur.slice(0, -1);
    else if (k.fn === '清空') form[f] = '';
    else if (k.fn === '小写' || k.fn === '大写') S.kb.shift = !S.kb.shift;
    else if (k.fn === '完成') { closeKeyboard(); return; }
    S.kb.lastKey = '';
  } else {
    const ch = String(k);
    if (/^[a-zA-Z]$/.test(ch)) {
      const lower = ch.toLowerCase();
      const now = Date.now();
      if (S.kb.shift) {
        form[f] = cur + lower.toUpperCase();      // 锁了大写：一路大写
        S.kb.lastKey = '';
      } else if (S.kb.lastKey === lower && now - S.kb.lastAt < 700) {
        form[f] = cur.slice(0, -1) + lower.toUpperCase();   // 连按第二下：同一个键变大写
        S.kb.lastKey = '';
      } else {
        form[f] = cur + lower;
        S.kb.lastKey = lower;
      }
      S.kb.lastAt = now;
    } else {
      form[f] = cur + ch;
      S.kb.lastKey = '';
    }
  }
  kbFocus();
  kbPreview();
}

/* ==========================================================================
   遥控器入口
   ========================================================================== */
let _lastStepAt = 0;   // 上一次切歌的时刻，给 UP 键做防抖

function playerKey(name) {
  if (name === 'left') { step(-1); return; }
  if (name === 'right') { step(1); return; }
  if (name === 'seek-back') { seekBy(-5); return; }
  if (name === 'seek-fwd') { seekBy(5); return; }
  if (name === 'prev') { step(-1); return; }
  if (name === 'next') { step(1); return; }
  if (name === 'ok') { togglePlay(); return; }
  if (name === 'up') {
    /* 遥控器方向键偶尔串码：连着按左右切歌的时候，UP 有时会被一并触发，
       表现就是「按左右切歌，结果自己跳进曲库了」。
       刚切过歌的 350ms 内一律不认 UP，正常想进曲库的人不会这么快。 */
    if (Date.now() - _lastStepAt < 350) return;
    openLib(); return;
  }
  if (name === 'down' || name === 'menu') { openMenu(); return; }
}

function libKey(name) {
  const cfg = TAB_CFG[S.tabs];
  const cols = S.lib.cols || cfg.cols;
  const n = S.lib.items.length;

  if (name === 'back') {
    if (S.lib.drill) { S.lib.drill = null; loadTab(S.tabs, false); return; }
    setPage('player');
    return;
  }
  if (name === 'menu') { openMenu(); return; }

  if (S.lib.focus === 'tabs') {
    if (name === 'left' || name === 'right') {
      const ids = Object.keys(TAB_CFG);
      let i = ids.indexOf(S.tabs);
      i = (i + (name === 'left' ? -1 : 1) + ids.length) % ids.length;
      /* 换 tab 之后光标留在 tab 栏上（第二个参数 true），
         可以接着左右继续换；按 ↓ 才进列表。 */
      loadTab(ids[i], true);
      return;
    }
    if (name === 'down' || name === 'ok') {
      if (!n) return;
      S.lib.focus = 'list';
      S.lib.idx = 0;
      focusLib();
      return;
    }
    if (name === 'up') return;
    return;
  }

  // 列表内：方向键"解锁"，只做选择
  if (name === 'left') {
    if (S.lib.idx % cols === 0) return;
    S.lib.idx--;
  } else if (name === 'right') {
    if (S.lib.idx % cols === cols - 1 || S.lib.idx >= n - 1) return;
    S.lib.idx++;
  } else if (name === 'up') {
    if (S.lib.idx < cols) { S.lib.focus = 'tabs'; S.lib.idx = Math.min(S.lib.idx, Math.max(0, n - 1)); paintFocus(); return; }
    S.lib.idx -= cols;
  } else if (name === 'down') {
    if (S.lib.idx + cols >= n) return;
    S.lib.idx += cols;
  } else if (name === 'ok') {
    const raw = S.lib.items[S.lib.idx];
    if (!raw) return;
    if (cfg.kind === 'track') {
      const list = S.lib.items.map(normalizeTrack);
      playTrack(list[S.lib.idx], list);
      setPage('player');
    } else {
      openDrill(cfg.kind, raw);
    }
    return;
  } else if (name === 'next' || name === 'prev') {
    step(name === 'next' ? 1 : -1);
    return;
  }
  focusLib();
}

function menuKey(name) {
  if (name === 'back') { setPage('player'); return; }
  if (name === 'up') { S.menu.idx = (S.menu.idx + MENU.length - 1) % MENU.length; renderMenu(); return; }
  if (name === 'down') { S.menu.idx = (S.menu.idx + 1) % MENU.length; renderMenu(); return; }
  if (name === 'left') { menuAdjust(-1); return; }
  if (name === 'right') { menuAdjust(1); return; }
  if (name === 'ok') { menuActivate(); return; }
  if (name === 'menu') { setPage('player'); return; }
}

function showHints() {
  $$('.hintbar').forEach(function (el) { el.classList.remove('hide'); });
  clearTimeout(S.idleTimer);
  hideHintsSoon();
}
function hideHintsSoon() {
  clearTimeout(S.idleTimer);
  S.idleTimer = setTimeout(function () {
    if (S.page === 'player' || S.page === 'lib') {
      $$('.hintbar').forEach(function (el) { el.classList.add('hide'); });
    }
  }, 7000);
}

/* ==========================================================================
   搜索：拼音实时搜索（左键盘 / 右结果）
   --------------------------------------------------------------------------
   为什么不用登录那个三层小键盘：那是给「输一次地址就不再改」设计的，
   一行只有 10 个字母，选歌时要连按七八下才挪到目标字母。
   搜索是高频动作，所以单独做一屏：26 个大写字母铺满左半屏，
   右半屏永远是结果 —— 按一个字母就刷一次，不用按确认。

   匹配两种写法，随便用：
     · 首字母  ZJL      → 周杰伦
     · 全拼    ZHOULUN  → 周杰伦（只打前面几个字母也行，ZHOUL）
   ========================================================================== */
const SR_GRID = [
  ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'],
  ['I', 'J', 'K', 'L', 'M', 'N', 'O', 'P'],
  ['Q', 'R', 'S', 'T', 'U', 'V', 'W', 'X'],
  ['Y', 'Z', '⌫', '清空']
];
const SR = {
  q: '',
  mode: 'title',        // title 歌名 | artist 歌手
  kr: 0, kc: 0,
  focus: 'keys',        // keys | mode | res
  res: [], ri: 0, resTop: 0,
  tracks: null, idx: null, loading: false, built: false
};

/* —— 拼音表：第一次用到时才展开，别拖慢启动 —— */
let _pyMap = null;
function srPyMap() {
  if (_pyMap) return _pyMap;
  const m = Object.create(null);
  try {
    const cs = PY_CHARS || '';
    const ps = (PY_FULL || '').split(',');
    for (let i = 0; i < cs.length; i++) m[cs.charAt(i)] = ps[i] || '';
  } catch (e) {}
  _pyMap = m;
  return m;
}
function srFull(s, map) {
  let o = '';
  for (let i = 0; i < s.length; i++) {
    const ch = s.charAt(i);
    if (/[\u4e00-\u9fa5]/.test(ch)) o += map[ch] || '';
    else if (/[a-zA-Z0-9]/.test(ch)) o += ch.toLowerCase();
  }
  return o;
}
function srInit(s, map) {
  let o = '';
  for (let i = 0; i < s.length; i++) {
    const ch = s.charAt(i);
    if (/[\u4e00-\u9fa5]/.test(ch)) { const p = map[ch]; if (p) o += p.charAt(0); }
    else if (/[a-zA-Z0-9]/.test(ch)) o += ch.toLowerCase();
  }
  return o;
}

function srIndex() {
  if (SR.idx) return SR.idx;
  const map = srPyMap();
  SR.idx = (SR.tracks || []).map(function (raw) {
    const t = normalizeTrack(raw);
    const title = t.title || '';
    const artist = t.artist || '';
    return {
      raw: raw, guid: t.guid, title: title, artist: artist,
      py: srFull(title, map), ini: srInit(title, map),
      apy: srFull(artist, map), aini: srInit(artist, map)
    };
  });
  return SR.idx;
}

function srBuildKeys() {
  if (SR.built) return;
  const box = $('#s-keys');
  if (!box) return;
  let html = '';
  for (let r = 0; r < SR_GRID.length; r++) {
    for (let c = 0; c < SR_GRID[r].length; c++) {
      const k = SR_GRID[r][c];
      const isFn = (k === '⌫' || k === '清空');
      const wide = (r === SR_GRID.length - 1) ? ' w2' : '';
      html += '<div class="s-key' + (isFn ? ' fn' : '') + wide + '">' + esc(k) + '</div>';
    }
  }
  box.innerHTML = html;
  SR.built = true;
}

function srPaintKeys() {
  const box = $('#s-keys');
  if (!box) return;
  const kids = box.children;
  let i = 0;
  for (let r = 0; r < SR_GRID.length; r++) {
    for (let c = 0; c < SR_GRID[r].length; c++) {
      const el = kids[i++];
      if (!el) continue;
      el.classList.toggle('focus', SR.focus === 'keys' && r === SR.kr && c === SR.kc);
    }
  }
}

function srPaintBox() {
  const tx = $('#s-text'), ph = $('#s-ph'), bx = $('#s-box');
  if (tx) tx.textContent = SR.q;
  if (ph) ph.classList.toggle('off', !!SR.q);
  if (bx) bx.classList.toggle('focus', SR.focus === 'mode');
  $$('#s-modes .s-opt').forEach(function (el) {
    el.classList.toggle('on', el.getAttribute('data-mode') === SR.mode);
    el.classList.toggle('focus', SR.focus === 'mode' && el.getAttribute('data-mode') === SR.mode);
  });
}

function srRenderRes(tipText) {
  const box = $('#s-res');
  if (!box) return;
  if (tipText) { box.innerHTML = '<div class="s-tip">' + tipText + '</div>'; return; }

  if (!SR.q) {
    box.innerHTML = '<div class="s-tip">按字母开始搜索<br>'
      + '<b>首字母</b>或<b>全拼</b>都行，比如 <b>ZJL</b> 或 <b>ZHOULUN</b><br>'
      + '现在搜的是「' + (SR.mode === 'title' ? '歌曲名' : '歌手') + '」</div>';
    const _c1 = $('#s-count'); if (_c1) _c1.textContent = '';
    return;
  }
  if (!SR.res.length) {
    box.innerHTML = '<div class="s-tip">没找到含 <b>' + esc(SR.q) + '</b> 的'
      + (SR.mode === 'title' ? '歌曲' : '歌手') + '<br>'
      + '少按几个字母试试，或者按 ↑ 换个模式</div>';
    const _c2 = $('#s-count'); if (_c2) _c2.textContent = '0 个结果';
    return;
  }

  const WIN = 11;                       // 右半屏一屏能放 11 行
  if (SR.ri < SR.resTop) SR.resTop = SR.ri;
  if (SR.ri >= SR.resTop + WIN) SR.resTop = SR.ri - WIN + 1;
  const slice = SR.res.slice(SR.resTop, SR.resTop + WIN);
  let html = '';
  for (let k = 0; k < slice.length; k++) {
    const i = SR.resTop + k;
    const it = slice[k];
    const on = (SR.focus === 'res' && i === SR.ri);
    html += '<div class="s-row' + (on ? ' focus' : '') + '" data-i="' + i + '">'
      + '<div class="n">' + (i + 1) + '</div>'
      + '<div class="col"><div class="t">' + esc(it.title) + '</div>'
      + '<div class="a">' + esc(it.artist) + '</div></div></div>';
  }
  box.innerHTML = html;
  const c = $('#s-count');
  if (c) c.textContent = SR.res.length + ' 个结果' + (SR.res.length > WIN ? '（↓ 往下翻）' : '');
}

function srSearch() {
  const q = SR.q.toLowerCase();
  if (!q) { SR.res = []; SR.ri = 0; SR.resTop = 0; srRenderRes(); srPaintBox(); return; }

  const idx = srIndex();
  const byArtist = (SR.mode === 'artist');
  const out = [];
  for (let i = 0; i < idx.length; i++) {
    const it = idx[i];
    const full = byArtist ? it.apy : it.py;
    const ini = byArtist ? it.aini : it.ini;
    let sc = 0;
    if (ini.indexOf(q) === 0 || full.indexOf(q) === 0) sc = 3;   // 开头命中，排前面
    else if (ini.indexOf(q) >= 0) sc = 2;
    else if (full.indexOf(q) >= 0) sc = 1;
    if (sc) out.push({ it: it, sc: sc });
  }
  out.sort(function (a, b) { return b.sc - a.sc; });
  SR.res = out.map(function (x) { return x.it; });
  SR.ri = 0;
  SR.resTop = 0;
  srRenderRes();
  srPaintBox();
}

function srHit(k) {
  if (k === '⌫') { SR.q = SR.q.slice(0, -1); srSearch(); return; }
  if (k === '清空') { SR.q = ''; srSearch(); return; }
  if (/^[A-Z]$/.test(k)) { SR.q += k; srSearch(); return; }
}

async function openSearch() {
  setPage('search');
  hideHintsSoon();
  srBuildKeys();
  SR.focus = 'keys';
  if (!SR.built) SR.built = true;
  if (SR.kr > SR_GRID.length - 1) SR.kr = 0;
  srPaintKeys();
  srPaintBox();

  if (SR.tracks) { srSearch(); return; }
  if (SR.loading) return;

  SR.loading = true;
  srRenderRes('正在读取曲库…');
  try {
    /* 一次要 2000 —— 飞牛接口的硬上限就是 2000，超了会静默退回 50 条。
       搜索必须在全库上做，只拿 500 首会搜不到后面那些。 */
    const r = await api(P() + '/track/list?page=1&size=2000');
    SR.tracks = dataList(r.data);
    SR.idx = null;
    srIndex();
    SR.loading = false;
    srSearch();
  } catch (e) {
    SR.loading = false;
    srRenderRes('曲库读不出来：' + esc(e && e.message ? e.message : '网络错误'));
  }
}

function srKey(name) {
  if (name === 'back') { setPage('player'); return; }
  if (name === 'menu') { openMenu(); return; }

  if (SR.focus === 'mode') {
    if (name === 'left' || name === 'right') {
      SR.mode = (SR.mode === 'title') ? 'artist' : 'title';
      srSearch();
      return;
    }
    if (name === 'down' || name === 'ok') {
      SR.focus = 'keys';
      srPaintKeys(); srPaintBox();
      return;
    }
    return;
  }

  if (SR.focus === 'keys') {
    const row = SR_GRID[SR.kr];
    let r = SR.kr, c = SR.kc;
    if (name === 'left') c = Math.max(0, c - 1);
    else if (name === 'right') c = Math.min(row.length - 1, c + 1);
    else if (name === 'up') {
      if (r === 0) { SR.focus = 'mode'; srPaintKeys(); srPaintBox(); return; }
      r -= 1;
      c = Math.min(c, SR_GRID[r].length - 1);
    } else if (name === 'down') {
      if (r === SR_GRID.length - 1) {
        if (SR.res.length) { SR.focus = 'res'; srRenderRes(); srPaintKeys(); }
        return;
      }
      r += 1;
      c = Math.min(c, SR_GRID[r].length - 1);
    } else if (name === 'ok') {
      srHit(row[c]);
      return;
    }
    SR.kr = r; SR.kc = c;
    srPaintKeys();
    return;
  }

  /* 焦点在结果列表 */
  if (name === 'up') {
    if (SR.ri === 0) { SR.focus = 'keys'; srRenderRes(); srPaintKeys(); return; }
    SR.ri -= 1; srRenderRes();
  } else if (name === 'down') {
    if (SR.ri < SR.res.length - 1) { SR.ri += 1; srRenderRes(); }
  } else if (name === 'ok') {
    const it = SR.res[SR.ri];
    if (!it) return;
    const q = SR.res.map(function (x) { return x.raw; });
    playTrack(it.raw, q);
    setPage('player');
  }
}


window.TV = {
  key: function (name) {
    if (name === 'diag') { nativeProbe(); toggleDiag(); return; }
    var sbox = $('#sanity');
    if (sbox && sbox.className.indexOf('on') >= 0) {
      if (name === 'back') hideDiag();
      return;
    }
    showHints();
    if (S.kb.open) { kbInput(name); return; }
    if (S.page === 'login') { loginKey(name); return; }
    if (S.page === 'search') { srKey(name); return; }
    if (S.page === 'lib') { libKey(name); return; }
    if (S.page === 'menu') { menuKey(name); return; }
    playerKey(name);
  },
  vol: function (cur, max) {
    const hud = $('#hud');
    hud.innerHTML = '<div class="hico">🔊</div><div class="hbar"><i style="width:' +
      Math.round((cur / max) * 100) + '%"></i></div><div class="hnum">' +
      Math.round((cur / max) * 100) + '</div>';
    hud.classList.add('on');
    clearTimeout(window.__hudT);
    window.__hudT = setTimeout(function () { hud.classList.remove('on'); }, 1500);
  },
  toast: toast,
  beforeExit: function () { saveProgress(); },

  /* 1.2.4：远程动作接口。
     电脑上 http://<电视IP>:8646/act?do=playfirst 就能让电视自己播一首，
     不用拿着一只遥控器一步步按、也不用拍屏幕。
     只认下面这几种，不接受任意 JS —— 局域网里毕竟什么设备都有。 */
  act: function (what, arg) {
    TLog('[远程] ' + what + (arg ? ' ' + arg : ''));
    try {
      if (what === 'src') { switchSource(arg === 'docker' ? 'docker' : 'fnos'); return 'ok'; }
      if (what === 'rescan') { scanDocker(); return 'ok'; }
      if (what === 'connect') { doDockerConnect(); return 'ok'; }
      if (what === 'player') { setPage('player'); return 'ok'; }
      if (what === 'lib') { openLib(); return 'ok'; }
      if (what === 'state') {
        return JSON.stringify({
          src: SRC, page: S.page, docker: dockerAddr, queue: S.queue.length,
          cur: S.cur ? S.cur.title : '', guid: S.cur ? S.cur.guid : '',
          paused: audio.paused, t: audio.currentTime, dur: audio.duration,
          rs: audio.readyState, err: audio.error ? audio.error.code : 0,
          srcAttr: String(audio.src || '').slice(-70)
        });
      }
      if (what === 'playfirst') {
        const t = S.queue[0];
        if (!t) return 'empty';
        playTrack(t, S.queue);
        setPage('player');
        return 'ok';
      }
      if (what === 'play') {
        let t = S.queue.filter(function (x) { return x.guid === arg; })[0];
        if (!t && S.lib.items) {
          t = S.lib.items.map(normalizeTrack).filter(function (x) { return x.guid === arg; })[0];
        }
        if (!t) return 'notfound';
        playTrack(t, S.queue.length ? S.queue : null);
        setPage('player');
        return 'ok';
      }
      if (what === 'playn') {
        const n = parseInt(arg, 10) || 0;
        const t = S.queue[n];
        if (!t) return 'empty';
        playTrack(t, S.queue);
        setPage('player');
        return 'ok';
      }
      return 'unknown';
    } catch (e) {
      TLog('[远程] 出错：' + (e && e.message ? e.message : e));
      return 'error:' + (e && e.message ? e.message : e);
    }
  }
};

/* 键盘（USB 键盘 / 调试用）也走同一套状态机 */
window.addEventListener('keydown', function (e) {
  const map = {
    ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'up', ArrowDown: 'down',
    Enter: 'ok', ' ': 'ok', Escape: 'back', Backspace: 'back'
  };
  if (map[e.key]) { e.preventDefault(); window.TV.key(map[e.key]); }
});

/* ==========================================================================
   自检 / 诊断
   --------------------------------------------------------------------------
   电视上既没有 DevTools 也没开 adb，出问题只能靠页面自己交代"我看到了什么"：
     ① 全屏绿字（启动显示 10 秒，按遥控器「菜单 / 信息」键随时再叫出来）
     ② POST 到本机 /diag；同一个数据也从局域网端口吐出来，
        电脑上 curl http://<电视IP>:8646/diag 就能直接看到，不用在电视上敲字
   ========================================================================== */
var DIAG = { err: [] };
window.onerror = function (msg, url, line, col) {
  DIAG.err.push(String(msg) + ' @' + line + ':' + col);
  if (DIAG.err.length > 6) DIAG.err.shift();
  return false;
};
window.addEventListener('unhandledrejection', function (e) {
  DIAG.err.push('promise: ' + ((e && e.reason && e.reason.message) || e.reason || '?'));
});

function diagInfo() {
  var ua = navigator.userAgent || '';
  var m = ua.match(/Chrome\/(\d+)/);
  var imgs = 0, ok = 0;
  $$('img').forEach(function (im) { imgs++; if (im.complete && im.naturalWidth > 0) ok++; });
  var canvasOk = 0;
  try {
    var c = $('#viz');
    if (c && c.getContext) {
      var g = c.getContext('2d');
      g.fillStyle = '#ff0000';
      g.fillRect(0, 0, 2, 2);
      var px = g.getImageData(0, 0, 1, 1).data;
      canvasOk = (px[0] > 200 && px[3] > 200) ? 1 : 0;
    }
  } catch (e) { canvasOk = -1; }
  var rect = { width: 0, height: 0, left: 0, top: 0 };
  try { rect = stage.getBoundingClientRect(); } catch (e) {}
  var cs = null, st = null;
  try { cs = window.getComputedStyle(document.body); } catch (e) {}
  try { st = window.getComputedStyle(stage); } catch (e) {}
  // CSS 自定义属性到底认不认：设一个变量再读回来，最直接
  var cssvar = 'N';
  try {
    var de = document.documentElement;
    de.style.setProperty('--probe', '#123456');
    var pv = window.getComputedStyle(de).getPropertyValue('--probe');
    cssvar = (pv && pv.replace(/\s/g, '').length) ? 'Y' : 'N';
    de.style.removeProperty('--probe');
  } catch (e) { cssvar = 'E'; }
  var vis = '';
  try {
    vis = (cs ? cs.opacity : '') + '/' + (cs ? cs.visibility : '') + '/' + (cs ? cs.display : '');
  } catch (e) {}
  return {
    build: APP_BUILD,
    cssvar: cssvar,
    vis: vis,
    chrome: m ? parseInt(m[1], 10) : 0,
    ua: ua.slice(0, 160),
    win: (window.innerWidth || 0) + 'x' + (window.innerHeight || 0),
    client: (document.documentElement.clientWidth || 0) + 'x' + (document.documentElement.clientHeight || 0),
    screen: (screen.width || 0) + 'x' + (screen.height || 0),
    dpr: window.devicePixelRatio || 1,
    fit: window.__fit || null,
    stage: Math.round(rect.width) + 'x' + Math.round(rect.height) + '@' + Math.round(rect.left) + ',' + Math.round(rect.top),
    bodyBg: cs ? cs.backgroundColor : '',
    stageBg: st ? String(st.backgroundImage || '').slice(0, 46) : '',
    font: cs ? String(cs.fontFamily || '').slice(0, 46) : '',
    page: S.page,
    /* 1.3.1：光标到底停在哪一行。
       用户报「方向键按了，框子不跟着走」——以前只能靠他念屏幕，
       现在 curl 一下 diag 就知道光标卡在哪、有没有跟着键动。 */
    focus: (function () {
      try {
        if (S.page === 'menu') return 'menu:' + (MENU[S.menu.idx] ? MENU[S.menu.idx].key : '?');
        if (S.page === 'login') return 'login:' + (loginFields()[S.login.idx] || '?');
        if (S.page === 'lib') return 'lib:' + S.lib.focus + ':' + S.lib.idx;
        return 'player';
      } catch (e) { return 'ERR'; }
    })(),
    skin: S.skin + (S.theme ? ' +' + S.theme : ''),
    login: S.session.connected ? 1 : 0,
    queue: S.queue.length,
    lib: S.lib.items.length,
    imgs: ok + '/' + imgs,
    canvas: canvasOk,
    err: DIAG.err.join(' | ')
  };
}

function diagText() {
  var d = diagInfo();
  var L = [];
  L.push('咔一下子音乐TV  ' + d.build + '   Chrome/' + d.chrome);
  L.push('页面 ' + d.page + '  登录 ' + d.login + '  队列 ' + d.queue + '  曲库 ' + d.lib);
  L.push('皮肤 ' + d.skin + '   光标 ' + d.focus);
  L.push('window ' + d.win + '  client ' + d.client + '  screen ' + d.screen + '  dpr ' + d.dpr);
  L.push('缩放 ' + JSON.stringify(d.fit));
  L.push('舞台 ' + d.stage);
  L.push('底色 ' + d.bodyBg + '  背景 ' + d.stageBg);
  L.push('字体 ' + d.font);
  L.push('图片 ' + d.imgs + '  canvas ' + d.canvas);
  if (d.err) L.push('错误 ' + d.err);
  L.push('按「菜单」键关闭 / 再按一次还能看');
  return L.join('\n');
}

var diagTimer = 0;
function showDiag(ms) {
  var box = $('#sanity');
  if (!box) return;
  box.textContent = diagText();
  box.className = 'on';
  clearTimeout(diagTimer);
  if (ms) diagTimer = setTimeout(hideDiag, ms);
  diagPost();
}
function hideDiag() {
  var box = $('#sanity');
  if (box) box.className = '';
}
function toggleDiag() {
  var box = $('#sanity');
  if (!box) return;
  if (box.className.indexOf('on') >= 0) hideDiag(); else showDiag(0);
}
/* 把自检结果送到原生层显示。网页这层要是画不出来，这条就是唯一的证据。 */
function nativeProbe() {
  try {
    var n = native();
    if (!n || !n.probe) return;
    var d = diagInfo();
    d.tip = '按菜单键收起';
    n.probe(JSON.stringify(d, null, 0));
  } catch (e) {}
}
window.__nativeProbe = nativeProbe;

function diagPost() {
  try {
    fetch('/diag', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(diagInfo())
    }).catch(function () {});
  } catch (e) {}
}

/* ==========================================================================
   启动
   ========================================================================== */
async function boot() {
  // 告诉原生层"JS 跑起来了"，它会把那条原生状态条改字
  TLog('页面启动 · 数据源=' + SRC + ' · ' + (window.innerWidth + 'x' + window.innerHeight)
       + ' · UA=' + (navigator.userAgent || '').slice(0, 90));
  try { if (native() && native().ready) native().ready(); } catch (e) {}
  loadPrefs();
  applyLook();
  drawViz();
  tickClock();
  setInterval(tickClock, 20000);
  // 有的电视首帧拿到的 innerWidth/Height 是错的，过一会儿再量一次
  setTimeout(fitStage, 400);
  setTimeout(fitStage, 1600);
  setTimeout(fitStage, 3000);

  // 不再自动盖住界面：自检结果直接送到原生层显示（菜单键可调出）
  setTimeout(nativeProbe, 1800);
  setTimeout(nativeProbe, 5000);
  setInterval(diagPost, 30000);

  let j = {};
  try { j = await (await fetch('/api/session')).json(); } catch (e) {}
  form.base = j.savedBase || form.base;
  form.user = j.savedUser || '';
  hasSavedPass = !!j.hasSaved;
  S.session.connected = !!j.connected;
  S.session.username = j.username || j.savedUser || '';
  dockerAddr = j.dockerBase || '';
  updateSrcChip();
  logUrl = j.lanPort ? ('http://' + (j.ip || deviceIpGuess()) + ':' + j.lanPort + '/log') : '';
  TLog('会话 connected=' + !!j.connected + ' · 飞牛地址=' + (j.savedBase || '无')
       + ' · 曲库地址=' + (j.dockerBase || '无')
       + ' · 日志口 ' + (logUrl || '没开'));

  // —— Docker 源：地址还记得、也还连得上 → 直接进（不用密码、不用再选）——
  if (SRC === 'docker') {
    if (dockerAddr) {
      let ok = false;
      try { ok = (await fetch(P() + '/track/list?page=1&size=1')).ok; } catch (e) {}
      if (ok) {
        S.session = { connected: true, username: 'Docker 曲库' };
        goPlayer();
        return;
      }
      // 存的地址失效了（路由器换了 IP / 容器重装）→ 清掉重搜
      dockerAddr = '';
    }
    toLogin();
    scanDocker(true);      // 静默搜，搜到自动连
    return;
  }

  if (S.session.connected) {
    goPlayer();
    if (j.lastTrack && j.lastTrack.guid) restoreLast(j.lastTrack);
  } else if (j.hasSaved) {
    // 存了密码但这次没连上：给登录页，密码留空让他重输
    toLogin();
  } else {
    toLogin();
  }
  setTimeout(hideHintsSoon, 200);
  setTimeout(diagPost, 1200);
}

function tickClock() {
  const d = new Date();
  const s = pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  $('#clock').textContent = s;
  $('#clock2').textContent = s;
}

async function goPlayer() {
  setPage('player');
  updateSrcChip();
  if (!S.queue.length) {
    try {
      const r = await api(P()+'/track/list?page=1&size=500');
      S.queue = dataList(r.data).map(normalizeTrack);
      $('#tag-idx').textContent = '— / ' + (S.queue.length || '—');
    } catch (e) {}
  }
}

function restoreLast(t) {
  S.cur = normalizeTrack(t);
  S.cur.duration = 0;
  $('#t-title').textContent = S.cur.title || '上次播放';
  $('#t-artist').textContent = (S.cur.artist || '') + (S.cur.album ? ' · ' + S.cur.album : '');
  updateUnit(S.cur);
  S._resumeAt = t.time || 0;
  audio.src = location.origin + P()+'/track/stream?guid=' + encodeURIComponent(S.cur.guid);
  loadLyric(S.cur.guid);
  drawViz();
}

setInterval(function () {
  if (!audio.paused && S.cur) saveProgress();
}, 10000);

window.addEventListener('beforeunload', function () { saveProgress(); flushLog(); });

/* JS 里任何一个没人接的异常，以前都是"页面上什么都没变"，
   现在至少能在日志里留下名字和行号。 */
window.addEventListener('error', function (e) {
  TLog('JS 异常：' + (e && e.message ? e.message : '?')
       + ' @' + String((e && e.filename) || '').split('/').pop()
       + ':' + ((e && e.lineno) || 0));
});
window.addEventListener('unhandledrejection', function (e) {
  const r = e && e.reason;
  TLog('未处理的 Promise：' + (r && r.message ? r.message : String(r)));
});
boot();
