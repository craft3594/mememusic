'use strict';

// ── 定数（PC版 game.py と同じ判定・スコア）────────────────
const LANES = 4;
const PERFECT_MS = 60, GOOD_MS = 120, BAD_MS = 180;
const LANE_COLORS = ['#50a0ff', '#50ffa0', '#ffc83c', '#ff50a0'];
const KEYS = { d: 0, f: 1, j: 2, k: 3 };
const JUDGE_COLORS = { PERFECT: '#fff050', GOOD: '#50dc78', BAD: '#dc8c3c', MISS: '#c83c3c' };
const DIFF_COLORS = { EASY: '#50b4ff', NORMAL: '#64c864', HARD: '#ffb432', EXPERT: '#ff5050' };
const COUNTDOWN_S = 3;

const $ = (id) => document.getElementById(id);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

// ── 設定 ────────────────────────────────────────────────
const settings = {
  offset: 0,
  casual: false,
  speed: 6,
  toke: false,
  load() {
    try {
      const s = JSON.parse(localStorage.getItem('settings') || '{}');
      this.offset = Number(s.offset) || 0;
      this.casual = !!s.casual;
      this.speed = clamp(Number(s.speed) || 6, 1, 10);
      this.toke = !!s.toke;
    } catch (_) { /* 無視 */ }
  },
  save() {
    try { localStorage.setItem('settings', JSON.stringify({ offset: this.offset, casual: this.casual, speed: this.speed, toke: this.toke })); }
    catch (_) { /* 無視 */ }
  },
};

// ── ハイスコア ──────────────────────────────────────────
const highscore = {
  key: (id, diff) => `hs:${id}:${diff}`,
  load(id, diff) {
    try { return JSON.parse(localStorage.getItem(this.key(id, diff))); } catch (_) { return null; }
  },
  save(id, diff, score, acc, combo) {
    const old = this.load(id, diff);
    if (old && old.score >= score) return false;
    try { localStorage.setItem(this.key(id, diff), JSON.stringify({ score, acc, combo })); } catch (_) { /* 無視 */ }
    return true;
  },
};

// ── IndexedDB（曲ライブラリ）──────────────────────────
const db = {
  _p: null,
  open() {
    if (!this._p) {
      this._p = new Promise((resolve, reject) => {
        const req = indexedDB.open('memeMusicWeb', 1);
        req.onupgradeneeded = () => req.result.createObjectStore('songs', { keyPath: 'id' });
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    }
    return this._p;
  },
  async tx(mode, fn) {
    const d = await this.open();
    return new Promise((resolve, reject) => {
      const t = d.transaction('songs', mode);
      const r = fn(t.objectStore('songs'));
      t.oncomplete = () => resolve(r && r.result);
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error);
    });
  },
  put: (song) => db.tx('readwrite', (s) => s.put(song)),
  all: () => db.tx('readonly', (s) => s.getAll()),
  get: (id) => db.tx('readonly', (s) => s.get(id)),
  del: (id) => db.tx('readwrite', (s) => s.delete(id)),
};

// ── .memechart (zip) 読み込み ──────────────────────────
async function readZip(buf) {
  const dv = new DataView(buf);
  let i = buf.byteLength - 22;
  while (i >= 0 && dv.getUint32(i, true) !== 0x06054b50) i--;
  if (i < 0) throw new Error('zipとして読めません');
  const n = dv.getUint16(i + 10, true);
  let p = dv.getUint32(i + 16, true);
  const files = {};
  for (let k = 0; k < n; k++) {
    const nlen = dv.getUint16(p + 28, true), elen = dv.getUint16(p + 30, true), clen = dv.getUint16(p + 32, true);
    const name = new TextDecoder().decode(new Uint8Array(buf, p + 46, nlen));
    files[name] = { method: dv.getUint16(p + 10, true), csize: dv.getUint32(p + 20, true), lho: dv.getUint32(p + 42, true) };
    p += 46 + nlen + elen + clen;
  }
  return {
    has: (name) => name in files,
    async get(name) {
      const f = files[name];
      if (!f) throw new Error(`${name} がありません`);
      const start = f.lho + 30 + dv.getUint16(f.lho + 26, true) + dv.getUint16(f.lho + 28, true);
      const data = new Uint8Array(buf, start, f.csize);
      if (f.method === 0) return data.slice();
      const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
      return new Uint8Array(await new Response(stream).arrayBuffer());
    },
  };
}

async function importBuffer(buf) {
  const zip = await readZip(buf);
  const meta = JSON.parse(new TextDecoder().decode(await zip.get('meta.json')));
  if (meta.format !== 1) throw new Error('未対応のファイル形式です');
  const charts = {};
  for (const c of meta.charts) {
    const data = JSON.parse(new TextDecoder().decode(await zip.get(c.file)));
    charts[c.difficulty] = { star: c.star, notes: data.notes };
  }
  const audio = await zip.get(meta.audio);
  const song = {
    id: `${meta.title}|${Math.round(meta.duration * 1000)}`,
    title: meta.title,
    bpm: meta.bpm,
    duration: meta.duration,
    diffs: meta.charts.map((c) => c.difficulty),
    charts,
    audio: new Blob([audio], { type: 'audio/mpeg' }),
    added: Date.now(),
  };
  await db.put(song);
  return song;
}

// ── 画面切り替え ────────────────────────────────────────
const screens = ['home', 'detail', 'play', 'result'];
function show(name) {
  for (const s of screens) $(s).hidden = s !== name;
  if (name === 'play') resizeCanvas();
}

function toast(msg) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.add('on');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.remove('on'), 3200);
}

const fmtTime = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
const stars = (n) => '★'.repeat(n) + '☆'.repeat(5 - n);

// ── ホーム（曲一覧）────────────────────────────────────
let currentSong = null;

async function renderHome() {
  const songs = (await db.all()).sort((a, b) => b.added - a.added);
  const list = $('songList');
  list.textContent = '';
  $('empty').hidden = songs.length > 0;
  for (const s of songs) {
    const li = document.createElement('li');
    li.className = 'card';
    const t = document.createElement('div');
    t.className = 'card-title';
    t.textContent = s.title;
    const m = document.createElement('div');
    m.className = 'card-meta';
    m.textContent = `${fmtTime(s.duration)}  ·  BPM ${Math.round(s.bpm)}`;
    const chips = document.createElement('div');
    chips.className = 'chips';
    for (const d of s.diffs) {
      const c = document.createElement('span');
      c.className = 'chip';
      c.textContent = d;
      c.style.color = DIFF_COLORS[d] || '#ccc';
      chips.append(c);
    }
    li.append(t, m, chips);
    li.addEventListener('click', () => openDetail(s));
    list.append(li);
  }
}

async function handleFiles(files) {
  let ok = 0;
  for (const f of files) {
    try {
      await importBuffer(await f.arrayBuffer());
      ok++;
    } catch (e) {
      toast(`「${f.name}」を読み込めません: ${e.message}`);
    }
  }
  if (ok) toast(`${ok}曲を追加しました`);
  await renderHome();
}

// ── 難易度選択 ──────────────────────────────────────────
function openDetail(song) {
  currentSong = song;
  $('detailTitle').textContent = song.title;
  $('detailMeta').textContent = `${fmtTime(song.duration)}  ·  BPM ${Math.round(song.bpm)}`;
  const box = $('diffList');
  box.textContent = '';
  for (const d of song.diffs) {
    const c = song.charts[d];
    const hs = highscore.load(song.id, d);
    const b = document.createElement('button');
    b.className = 'diff-btn';
    b.style.setProperty('--c', DIFF_COLORS[d] || '#ccc');
    const l = document.createElement('div');
    l.className = 'diff-name';
    l.textContent = d;
    const st = document.createElement('div');
    st.className = 'diff-star';
    st.textContent = stars(c.star);
    const sc = document.createElement('div');
    sc.className = 'diff-score';
    sc.textContent = hs ? `BEST ${hs.score.toLocaleString()}  (${hs.acc.toFixed(1)}%)` : `${c.notes.length} notes`;
    b.append(l, st, sc);
    b.addEventListener('click', () => startGame(song, d));
    box.append(b);
  }
  show('detail');
}

// ── ゲーム本体（横向き・奥行きのあるハイウェイ表示）──────────
const TOKE_COUNT = 21;
const tokeImgs = [];
function ensureTokeImages() {
  if (tokeImgs.length) return;
  for (let i = 0; i < TOKE_COUNT; i++) {
    const im = new Image();
    im.src = `images/toke${i}.png`;
    tokeImgs.push(im);
  }
}

const canvas = $('stage');
const g = canvas.getContext('2d');
let game = null;
let audioCtx = null;
let bgCanvas = null;

// 論理座標は高さ720固定。幅は画面の縦横比で決まる。
// 奥行き: s = 1/(1+K*dt) （dt=判定時刻までの秒数, 手前=1, 奥=S_FAR）。画面座標は s に対して線形。
const H = 720;
const S_FAR = 0.42;
const NOTE_THICK = 34;
const MISS_LATE = 0.14;
let W = 1280;
let NEAR_W = 720, LANE_W = 180, CX = 640, Y_TOP = 76, Y_HIT = 616;
let FALL_SEC = 1.7, K = 1;
let SAFE = { t: 0, r: 0, b: 0, l: 0 };

const sOf = (dt) => 1 / (1 + K * dt);
const yOf = (s) => Y_TOP + (Y_HIT - Y_TOP) * (s - S_FAR) / (1 - S_FAR);
const laneEdge = (i) => -NEAR_W / 2 + i * LANE_W;
const laneCx = (i) => CX + laneEdge(i) + LANE_W / 2;

function applyLayout() {
  NEAR_W = Math.min(820, W * 0.56);
  LANE_W = NEAR_W / LANES;
  CX = W / 2;
  Y_TOP = 76 + SAFE.t;
  Y_HIT = H - 104 - SAFE.b;
  FALL_SEC = 2.6 - (settings.speed - 1) * (1.6 / 9);
  K = (1 / S_FAR - 1) / FALL_SEC;
}

function safeInsets() {
  const d = document.createElement('div');
  d.style.cssText = 'position:fixed;top:0;left:0;visibility:hidden;'
    + 'padding:env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left)';
  document.body.append(d);
  const cs = getComputedStyle(d);
  const r = {
    t: parseFloat(cs.paddingTop) || 0, r: parseFloat(cs.paddingRight) || 0,
    b: parseFloat(cs.paddingBottom) || 0, l: parseFloat(cs.paddingLeft) || 0,
  };
  d.remove();
  return r;
}

function resizeCanvas() {
  const vw = window.innerWidth, vh = window.innerHeight;
  const scale = vh / H;
  const newW = clamp(Math.round(vw / scale), 320, 2400);
  if (newW !== W) bgCanvas = null;
  W = newW;
  const si = safeInsets();
  SAFE = { t: si.t / scale, r: si.r / scale, b: si.b / scale, l: si.l / scale };
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  canvas.style.width = `${vw}px`;
  canvas.style.height = `${vh}px`;
  const pw = Math.round(vw * dpr), ph = Math.round(vh * dpr);
  if (canvas.width !== pw || canvas.height !== ph) {
    canvas.width = pw;
    canvas.height = ph;
  }
  g.setTransform(pw / W, 0, 0, ph / H, 0, 0);
  applyLayout();
}

function buildBackground() {
  const c = document.createElement('canvas');
  c.width = W; c.height = H;
  const x = c.getContext('2d');
  const base = x.createLinearGradient(0, 0, 0, H);
  base.addColorStop(0, '#0d0322');
  base.addColorStop(1, '#190837');
  x.fillStyle = base;
  x.fillRect(0, 0, W, H);
  const left = x.createRadialGradient(0, 0, 0, 0, 0, W * 0.7);
  left.addColorStop(0, 'rgba(50,160,255,0.40)');
  left.addColorStop(1, 'rgba(50,160,255,0)');
  x.fillStyle = left; x.fillRect(0, 0, W, H);
  const right = x.createRadialGradient(W, 0, 0, W, 0, W * 0.7);
  right.addColorStop(0, 'rgba(190,80,255,0.40)');
  right.addColorStop(1, 'rgba(190,80,255,0)');
  x.fillStyle = right; x.fillRect(0, 0, W, H);
  let seed = 42;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  for (let i = 0; i < 26; i++) {
    const bx = rnd() * W, by = H * 0.1 + rnd() * H * 0.8, br = 30 + rnd() * 80;
    const gr = x.createRadialGradient(bx, by, 0, bx, by, br);
    gr.addColorStop(0, `${LANE_COLORS[Math.floor(rnd() * 4)]}30`);
    gr.addColorStop(1, 'rgba(0,0,0,0)');
    x.fillStyle = gr;
    x.fillRect(bx - br, by - br, br * 2, br * 2);
  }
  return c;
}

function poly(pts) {
  g.beginPath();
  g.moveTo(pts[0][0], pts[0][1]);
  for (let i = 1; i < pts.length; i++) g.lineTo(pts[i][0], pts[i][1]);
  g.closePath();
}

const isPortrait = () => window.innerWidth < window.innerHeight;

function waitLandscape() {
  if (!isPortrait()) return Promise.resolve();
  return new Promise((resolve) => {
    const f = () => {
      if (!isPortrait()) { window.removeEventListener('resize', f); resolve(); }
    };
    window.addEventListener('resize', f);
  });
}

async function startGame(song, diff) {
  // iOS: マナーモード(サイレントスイッチ)でも鳴らす
  if (navigator.audioSession) navigator.audioSession.type = 'playback';
  // iOS は ユーザー操作の中で AudioContext を作成・resume する必要がある
  if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
  if (audioCtx.state !== 'running') await audioCtx.resume().catch(() => {});
  let buffer;
  try {
    const data = await song.audio.arrayBuffer();
    buffer = await audioCtx.decodeAudioData(data);
  } catch (e) {
    toast('音声をデコードできませんでした');
    return;
  }

  game = null;
  show('play');
  await waitLandscape();
  if (audioCtx.state !== 'running') await audioCtx.resume().catch(() => {});

  const chart = song.charts[diff];
  const notes = chart.notes.map(([time, lane]) => ({ time, lane, hit: false, miss: false, toke: Math.floor(Math.random() * TOKE_COUNT) }));
  const n = notes.length;
  const src = audioCtx.createBufferSource();
  src.buffer = buffer;
  src.connect(audioCtx.destination);

  game = {
    song, diff, star: chart.star, notes, idx: 0, active: [],
    score: 0, combo: 0, maxCombo: 0,
    counts: { PERFECT: 0, GOOD: 0, BAD: 0, MISS: 0 },
    judges: [], laneFlash: new Array(LANES).fill(0), pressed: new Array(LANES).fill(0),
    maxScore: n ? Array.from({ length: n }, (_, i) => 1000 * (1 + Math.floor((i + 1) / 10))).reduce((a, b) => a + b, 0) : 1,
    best: highscore.load(song.id, diff),
    src, startCtx: audioCtx.currentTime + COUNTDOWN_S, ended: false, endAt: null,
    clockCt: audioCtx.currentTime, clockPerf: performance.now(),
    pointers: new Map(), comboPulse: 0, retired: false, raf: 0, last: performance.now(),
  };
  src.onended = () => { if (game && game.src === src && game.endAt === null) game.ended = true; };
  src.start(game.startCtx);
  game.last = performance.now();
  game.raf = requestAnimationFrame(frame);
}

function latency() {
  return audioCtx.outputLatency || audioCtx.baseLatency || 0;
}

// ctx.currentTime は粗いので performance.now で補間する
function songNow() {
  const gm = game;
  const ct = audioCtx.currentTime;
  const pf = performance.now();
  if (ct !== gm.clockCt) { gm.clockCt = ct; gm.clockPerf = pf; }
  const interp = Math.min((pf - gm.clockPerf) / 1000, 0.05);
  return gm.clockCt + interp - latency() - gm.startCtx + settings.offset / 1000;
}

function tryHit(lane, t) {
  const gm = game;
  let best = null, bestDiff = 999;
  for (const a of gm.active) {
    if (a.lane !== lane || a.hit || a.miss) continue;
    const d = Math.abs(t - a.time);
    if (d < bestDiff) { bestDiff = d; best = a; }
  }
  const whiff = () => {
    if (settings.casual) return;
    gm.combo = 0;
    gm.judges.push({ kind: 'BAD', lane, age: 0 });
  };
  if (!best) {
    for (let i = gm.idx; i < Math.min(gm.idx + 10, gm.notes.length); i++) {
      const nt = gm.notes[i];
      if (nt.lane === lane && (nt.time - t) * 1000 <= BAD_MS) return;
    }
    whiff();
    return;
  }
  const ms = bestDiff * 1000;
  let kind, pts;
  if (ms <= PERFECT_MS) { kind = 'PERFECT'; pts = 1000; }
  else if (ms <= GOOD_MS) { kind = 'GOOD'; pts = 700; }
  else if (ms <= BAD_MS) { kind = 'BAD'; pts = 300; }
  else { whiff(); return; }

  best.hit = true;
  gm.combo++;
  gm.maxCombo = Math.max(gm.maxCombo, gm.combo);
  gm.score += pts * (1 + Math.floor(gm.combo / 10));
  gm.counts[kind]++;
  gm.judges.push({ kind, lane, age: 0 });
  gm.comboPulse = 1;
}

function press(lane, t) {
  game.pressed[lane]++;
  game.laneFlash[lane] = 1;
  tryHit(lane, t);
}

function release(lane) {
  game.pressed[lane] = Math.max(0, game.pressed[lane] - 1);
}

function eventSongTime(e) {
  let delta = (performance.now() - e.timeStamp) / 1000;
  if (!(delta >= 0 && delta < 0.1)) delta = 0;
  return songNow() - delta;
}

function laneFromEvent(e) {
  const r = canvas.getBoundingClientRect();
  const x = ((e.clientX - r.left) / r.width) * W;
  const y = ((e.clientY - r.top) / r.height) * H;
  return { x, y, lane: clamp(Math.floor((x - (CX - NEAR_W / 2)) / LANE_W), 0, LANES - 1) };
}

canvas.addEventListener('pointerdown', (e) => {
  if (!game || game.endAt !== null) return;
  e.preventDefault();
  const { x, y, lane } = laneFromEvent(e);
  if (x > W - SAFE.r - 110 && y < SAFE.t + 84) { finishGame(true); return; }
  try { canvas.setPointerCapture(e.pointerId); } catch (_) { /* 無視 */ }
  game.pointers.set(e.pointerId, lane);
  press(lane, eventSongTime(e));
});
const upHandler = (e) => {
  if (!game || !game.pointers.has(e.pointerId)) return;
  release(game.pointers.get(e.pointerId));
  game.pointers.delete(e.pointerId);
};
canvas.addEventListener('pointerup', upHandler);
canvas.addEventListener('pointercancel', upHandler);
canvas.addEventListener('contextmenu', (e) => e.preventDefault());

window.addEventListener('keydown', (e) => {
  if (!game || $('play').hidden || e.repeat) return;
  if (e.key === 'Escape') { finishGame(true); return; }
  const lane = KEYS[e.key.toLowerCase()];
  if (lane !== undefined && game.endAt === null) press(lane, songNow());
});
window.addEventListener('keyup', (e) => {
  if (!game || $('play').hidden) return;
  const lane = KEYS[e.key.toLowerCase()];
  if (lane !== undefined) release(lane);
});
window.addEventListener('resize', () => { if (!$('play').hidden) resizeCanvas(); });

function update(t, dt) {
  const gm = game;
  while (gm.idx < gm.notes.length && t >= gm.notes[gm.idx].time - FALL_SEC) {
    gm.active.push(gm.notes[gm.idx++]);
  }
  for (const a of gm.active) {
    if (!a.hit && !a.miss && t - a.time > MISS_LATE) {
      a.miss = true;
      gm.combo = 0;
      gm.counts.MISS++;
      gm.judges.push({ kind: 'MISS', lane: a.lane, age: 0 });
    }
  }
  gm.active = gm.active.filter((a) => !a.hit && t - a.time < 0.45);
  for (const j of gm.judges) j.age += dt;
  gm.judges = gm.judges.filter((j) => j.age < 0.7);
  for (let i = 0; i < LANES; i++) gm.laneFlash[i] = Math.max(0, gm.laneFlash[i] - dt * 5);
  gm.comboPulse = Math.max(0, gm.comboPulse - dt * 8);
}

function frame(now) {
  const gm = game;
  if (!gm) return;
  const dt = Math.min((now - gm.last) / 1000, 0.1);
  gm.last = now;
  const t = songNow();
  update(t, dt);
  draw(t);
  if (gm.endAt === null && (t >= gm.song.duration + 0.3 || (gm.ended && t > 1))) {
    finishGame(false);
    return;
  }
  gm.raf = requestAnimationFrame(frame);
}

function finishGame(retired) {
  const gm = game;
  if (!gm || gm.endAt !== null) return;
  gm.endAt = performance.now();
  gm.retired = retired;
  cancelAnimationFrame(gm.raf);
  try { gm.src.onended = null; gm.src.stop(); } catch (_) { /* 無視 */ }
  showResult(gm);
}

// ── 描画 ────────────────────────────────────────────────
function draw(t) {
  const gm = game;
  if (!bgCanvas) bgCanvas = buildBackground();
  g.drawImage(bgCanvas, 0, 0);
  drawTrack(gm, t);
  drawCombo(gm);
  drawNotes(gm, t);
  drawReceptors(gm);
  drawJudges(gm);
  drawHud(gm, t);
}

function drawTrack(gm, t) {
  const sBot = S_FAR + (H - Y_TOP) * (1 - S_FAR) / (Y_HIT - Y_TOP);
  const L = -NEAR_W / 2, R = NEAR_W / 2;

  // 路面（奥ほど薄く）
  const body = g.createLinearGradient(0, Y_TOP, 0, H);
  body.addColorStop(0, 'rgba(8,6,30,0)');
  body.addColorStop(0.25, 'rgba(8,6,30,0.55)');
  body.addColorStop(1, 'rgba(24,14,60,0.78)');
  g.fillStyle = body;
  poly([[CX + L * S_FAR, Y_TOP], [CX + R * S_FAR, Y_TOP], [CX + R * sBot, H], [CX + L * sBot, H]]);
  g.fill();

  // 押下中のレーンを光らせる
  for (let i = 0; i < LANES; i++) {
    const f = Math.max(gm.laneFlash[i], gm.pressed[i] ? 0.7 : 0);
    if (f <= 0) continue;
    const l = laneEdge(i), r = l + LANE_W;
    const grd = g.createLinearGradient(0, Y_HIT, 0, Y_TOP);
    grd.addColorStop(0, LANE_COLORS[i]);
    grd.addColorStop(1, `${LANE_COLORS[i]}00`);
    g.globalAlpha = 0.38 * f;
    g.fillStyle = grd;
    poly([[CX + l, Y_HIT], [CX + r, Y_HIT], [CX + r * S_FAR, Y_TOP], [CX + l * S_FAR, Y_TOP]]);
    g.fill();
    g.globalAlpha = 1;
  }

  // 拍の目安線（手前に流れてくる）
  const bpm = gm.song.bpm > 40 && gm.song.bpm < 300 ? gm.song.bpm : 120;
  let spacing = 60 / bpm;
  while (spacing < 0.3) spacing *= 2;
  for (let k = Math.ceil(t / spacing); k * spacing - t < FALL_SEC; k++) {
    const s = sOf(k * spacing - t);
    const y = yOf(s);
    if (y > H) continue;
    g.strokeStyle = `rgba(160,190,255,${0.05 + 0.1 * s})`;
    g.lineWidth = 1 + s;
    g.beginPath(); g.moveTo(CX + L * s, y); g.lineTo(CX + R * s, y); g.stroke();
  }

  // レーン区切り線
  for (let i = 0; i <= LANES; i++) {
    const e = laneEdge(i);
    const edge = i === 0 || i === LANES;
    g.strokeStyle = edge ? 'rgba(190,210,255,0.55)' : 'rgba(180,200,255,0.2)';
    g.lineWidth = edge ? 3 : 1.5;
    g.beginPath(); g.moveTo(CX + e * S_FAR, Y_TOP); g.lineTo(CX + e * sBot, H); g.stroke();
  }

  // 判定ライン
  g.strokeStyle = 'rgba(255,255,255,0.7)';
  g.lineWidth = 4;
  g.beginPath(); g.moveTo(CX + L - 10, Y_HIT); g.lineTo(CX + R + 10, Y_HIT); g.stroke();
}

function drawNotes(gm, t) {
  const trackH = (Y_HIT - Y_TOP) / (1 - S_FAR);
  const pad = LANE_W * 0.05;
  for (let n = gm.active.length - 1; n >= 0; n--) {
    const a = gm.active[n];
    const dt = a.time - t;
    const denom = 1 + K * dt;
    if (denom < 0.25) continue;
    const s = 1 / denom;
    const ds = NOTE_THICK * s / trackH;
    const s1 = s + ds / 2, s2 = s - ds / 2;
    const y1 = yOf(s1), y2 = yOf(s2);
    if (y2 > H + 20) continue;
    const xl = laneEdge(a.lane) + pad, xr = laneEdge(a.lane) + LANE_W - pad;
    const fade = clamp((FALL_SEC - dt) / (FALL_SEC * 0.16), 0, 1);
    g.globalAlpha = (a.miss ? 0.35 : 1) * fade;

    if (!a.miss && !settings.toke) {
      g.fillStyle = `${LANE_COLORS[a.lane]}40`;
      const gp = 7 * s;
      poly([[CX + (xl - gp) * s2, y2 - gp], [CX + (xr + gp) * s2, y2 - gp],
        [CX + (xr + gp) * s1, y1 + gp], [CX + (xl - gp) * s1, y1 + gp]]);
      g.fill();
    }
    const img = settings.toke ? tokeImgs[a.toke] : null;
    if (img && img.complete && img.naturalWidth) {
      const size = (xr - xl) * s;
      const cx = CX + (xl + xr) / 2 * s, cy = yOf(s) - size * 0.25;
      g.drawImage(img, cx - size / 2, cy - size / 2, size, size);
      continue;
    }
    g.fillStyle = LANE_COLORS[a.lane];
    poly([[CX + xl * s2, y2], [CX + xr * s2, y2], [CX + xr * s1, y1], [CX + xl * s1, y1]]);
    g.fill();
    // 上面のハイライト
    const sh = s2 + ds * 0.45, yh = yOf(sh);
    g.fillStyle = 'rgba(255,255,255,0.75)';
    poly([[CX + xl * s2, y2], [CX + xr * s2, y2], [CX + xr * sh, yh], [CX + xl * sh, yh]]);
    g.fill();
  }
  g.globalAlpha = 1;
}

function drawReceptors(gm) {
  for (let i = 0; i < LANES; i++) {
    const cx = laneCx(i);
    const on = gm.pressed[i] > 0;
    const f = Math.max(gm.laneFlash[i], on ? 1 : 0);
    const rx = LANE_W * 0.4, ry = rx * 0.34;
    g.save();
    g.translate(cx, Y_HIT);
    g.scale(1, ry / rx);
    g.beginPath();
    g.arc(0, 0, rx, 0, Math.PI * 2);
    g.restore();
    g.fillStyle = on ? LANE_COLORS[i] : 'rgba(8,8,22,0.85)';
    g.globalAlpha = on ? 0.85 : 1;
    g.shadowColor = LANE_COLORS[i];
    g.shadowBlur = 6 + 20 * f;
    g.fill();
    g.shadowBlur = 0;
    g.globalAlpha = 1;
    g.lineWidth = on ? 4 : 3;
    g.strokeStyle = on ? '#f0f5ff' : LANE_COLORS[i];
    g.stroke();
  }
}

function drawJudges(gm) {
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  for (const j of gm.judges) {
    const p = j.age / 0.7;
    const pop = Math.min(j.age * 8, 1);
    g.globalAlpha = 1 - p * p;
    g.fillStyle = JUDGE_COLORS[j.kind];
    g.font = `${Math.round(30 * (0.7 + 0.3 * pop))}px Dela, sans-serif`;
    g.fillText(j.kind, laneCx(j.lane), Y_HIT - 62 - p * 26);
  }
  g.globalAlpha = 1;
}

function scoreColor(r) {
  const stops = [[200, 210, 255], [255, 240, 60], [255, 160, 20], [255, 60, 60], [200, 50, 255]];
  const x = clamp(r, 0, 1) * 4, i = Math.min(Math.floor(x), 3), f = x - i;
  return `rgb(${stops[i].map((v, k) => Math.round(v + (stops[i + 1][k] - v) * f)).join(',')})`;
}

function drawCombo(gm) {
  if (gm.combo < 2) return;
  const s = 1 + gm.comboPulse * 0.18;
  g.save();
  g.globalAlpha = 0.9;
  g.translate(CX, Y_TOP + (Y_HIT - Y_TOP) * 0.4);
  g.scale(s, s);
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  const cr = clamp(gm.combo / 200, 0, 1);
  g.fillStyle = cr < 0.5 ? `rgb(255,${240 - Math.round(cr * 2 * 100)},${80 - Math.round(cr * 2 * 50)})` : '#dc50ff';
  g.font = '78px Dela, sans-serif';
  g.fillText(String(gm.combo), 0, 0);
  g.fillStyle = 'rgba(230,230,255,0.85)';
  g.font = '20px Dela, sans-serif';
  g.fillText('COMBO', 0, 50);
  g.restore();
}

function drawHud(gm, t) {
  const left = SAFE.l + 24, right = W - SAFE.r - 24, top = SAFE.t;
  g.textBaseline = 'middle';

  // 進行バー
  g.fillStyle = 'rgba(255,255,255,0.12)';
  g.fillRect(0, top, W, 5);
  g.fillStyle = '#7ab4ff';
  g.fillRect(0, top, W * clamp(t / gm.song.duration, 0, 1), 5);

  // 曲名・難易度
  g.textAlign = 'left';
  g.font = '22px Dela, sans-serif';
  g.fillStyle = '#c8c8dc';
  let title = gm.song.title;
  const maxW = Math.max(120, CX - NEAR_W * 0.5 - left - 20);
  while (title.length > 1 && g.measureText(title).width > maxW) title = title.slice(0, -1);
  g.fillText(title === gm.song.title ? title : `${title}…`, left, top + 30);
  g.font = '16px Dela, sans-serif';
  g.fillStyle = DIFF_COLORS[gm.diff] || '#ccc';
  g.fillText(`[${gm.diff}] ${stars(gm.star)}`, left, top + 58);
  if (settings.casual) {
    g.fillStyle = '#64dcff';
    g.fillText('CASUAL', left, top + 82);
  }

  // スコア
  g.textAlign = 'right';
  g.fillStyle = scoreColor(gm.score / gm.maxScore);
  g.font = '44px Dela, sans-serif';
  g.fillText(gm.score.toLocaleString(), right - 64, top + 44);
  if (gm.best) {
    g.fillStyle = 'rgba(200,200,230,0.7)';
    g.font = '16px Dela, sans-serif';
    g.fillText(`BEST ${gm.best.score.toLocaleString()}`, right - 64, top + 80);
  }

  // 終了ボタン
  g.textAlign = 'center';
  g.fillStyle = 'rgba(255,255,255,0.6)';
  g.font = '34px Dela, sans-serif';
  g.fillText('✕', right - 18, top + 40);

  // カウントダウン
  if (t < 0) {
    g.fillStyle = '#fff';
    g.font = '150px Dela, sans-serif';
    g.fillText(String(Math.ceil(-t)), CX, H * 0.4);
  }
}

// ── リザルト ────────────────────────────────────────────
function showResult(gm) {
  const total = Object.values(gm.counts).reduce((a, b) => a + b, 0) || 1;
  const acc = (gm.counts.PERFECT + gm.counts.GOOD * 0.7 + gm.counts.BAD * 0.3) / total * 100;
  const rank = acc >= 100 ? 'SSS' : acc >= 98 ? 'SS' : acc >= 95 ? 'S' : acc >= 85 ? 'A' : acc >= 70 ? 'B' : acc >= 55 ? 'C' : 'D';
  const rankCol = { SSS: '#ff78ff', SS: '#ffc850', S: '#ffd700', A: '#a0ff6e', B: '#50c8ff', C: '#dcc850', D: '#c85a5a' }[rank];
  const fc = !gm.retired && gm.counts.MISS === 0 && gm.counts.BAD === 0;
  const newRecord = highscore.save(gm.song.id, gm.diff, gm.score, acc, gm.maxCombo);

  $('resTitle').textContent = gm.song.title;
  $('resDiff').textContent = `[${gm.diff}] ${stars(gm.star)}`;
  $('resDiff').style.color = DIFF_COLORS[gm.diff] || '#ccc';
  $('resRank').textContent = rank;
  $('resRank').style.color = rankCol;
  $('resFlag').textContent = gm.retired ? 'RETIRED' : fc ? 'FULL COMBO' : '';
  $('resScore').textContent = gm.score.toLocaleString();
  $('resNew').hidden = !newRecord || gm.retired;
  $('resAcc').textContent = `${acc.toFixed(2)}%`;
  $('resCombo').textContent = String(gm.maxCombo);
  for (const k of ['PERFECT', 'GOOD', 'BAD', 'MISS']) $(`res${k}`).textContent = String(gm.counts[k]);
  show('result');
}

// ── 初期化 ──────────────────────────────────────────────
function bindUi() {
  const input = $('fileInput');
  input.addEventListener('change', async () => {
    const files = Array.from(input.files);
    input.value = '';
    if (files.length) await handleFiles(files);
  });
  $('importBtn').addEventListener('click', () => input.click());
  $('importBtn2').addEventListener('click', () => input.click());
  $('backBtn').addEventListener('click', () => show('home'));
  $('deleteBtn').addEventListener('click', async () => {
    if (!currentSong || !confirm(`「${currentSong.title}」を削除しますか？`)) return;
    await db.del(currentSong.id);
    currentSong = null;
    await renderHome();
    show('home');
  });
  $('retryBtn').addEventListener('click', () => startGame(game.song, game.diff));
  $('resBackBtn').addEventListener('click', () => { game = null; openDetail(currentSong); });
  $('resHomeBtn').addEventListener('click', async () => { game = null; await renderHome(); show('home'); });

  const off = $('offset'), offVal = $('offsetVal');
  off.value = settings.offset;
  offVal.textContent = `${settings.offset} ms`;
  off.addEventListener('input', () => {
    settings.offset = Number(off.value);
    offVal.textContent = `${settings.offset} ms`;
    settings.save();
  });
  const spd = $('speed'), spdVal = $('speedVal');
  spd.value = settings.speed;
  spdVal.textContent = String(settings.speed);
  spd.addEventListener('input', () => {
    settings.speed = Number(spd.value);
    spdVal.textContent = String(settings.speed);
    settings.save();
  });
  const tk = $('toke');
  tk.checked = settings.toke;
  if (settings.toke) ensureTokeImages();
  tk.addEventListener('change', () => {
    settings.toke = tk.checked;
    if (settings.toke) ensureTokeImages();
    settings.save();
  });
  const cas = $('casual');
  cas.checked = settings.casual;
  cas.addEventListener('change', () => { settings.casual = cas.checked; settings.save(); });

  // 他アプリ（LINE等）から開いた場合や、ドラッグ&ドロップ
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => {
    e.preventDefault();
    if (e.dataTransfer && e.dataTransfer.files.length) handleFiles(Array.from(e.dataTransfer.files));
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden && game && !$('play').hidden && game.endAt === null) finishGame(true);
  });
}

async function init() {
  settings.load();
  bindUi();
  try { await document.fonts.load('20px Dela'); } catch (_) { /* 無視 */ }
  await renderHome();
  show('home');
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
}

init();
