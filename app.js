'use strict';

// ── 定数（PC版 game.py と同じ判定・スコア）────────────────
const W = 720;
const LANES = 4, LANE_W = 165, LANE_GAP = 4;
const TOTAL_W = LANES * LANE_W + (LANES - 1) * LANE_GAP;
const LANE_X0 = (W - TOTAL_W) / 2;
const NOTE_H = 26, RECEPTOR_R = 44, FALL_SEC = 1.45;
// 画面の縦横比で変わる値（resizeCanvas で更新）。落下時間は常に FALL_SEC
let H = 960, HIT_Y = 790, NOTE_SPEED = HIT_Y / FALL_SEC, SAFE_TOP = 0;
const PERFECT_MS = 60, GOOD_MS = 120, BAD_MS = 180;
const LANE_COLORS = ['#50a0ff', '#50ffa0', '#ffc83c', '#ff50a0'];
const KEYS = { d: 0, f: 1, j: 2, k: 3 };
const JUDGE_COLORS = { PERFECT: '#fff050', GOOD: '#50dc78', BAD: '#dc8c3c', MISS: '#c83c3c' };
const DIFF_COLORS = { EASY: '#50b4ff', NORMAL: '#64c864', HARD: '#ffb432', EXPERT: '#ff5050' };
const COUNTDOWN_S = 3;

const $ = (id) => document.getElementById(id);
const laneX = (i) => LANE_X0 + i * (LANE_W + LANE_GAP);
const laneCx = (i) => laneX(i) + LANE_W / 2;
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

// ── 設定 ────────────────────────────────────────────────
const settings = {
  offset: 0,
  casual: false,
  load() {
    try {
      const s = JSON.parse(localStorage.getItem('settings') || '{}');
      this.offset = Number(s.offset) || 0;
      this.casual = !!s.casual;
    } catch (_) { /* 無視 */ }
  },
  save() {
    try { localStorage.setItem('settings', JSON.stringify({ offset: this.offset, casual: this.casual })); }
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

// ── ゲーム本体 ──────────────────────────────────────────
const canvas = $('stage');
const g = canvas.getContext('2d');
let game = null;
let audioCtx = null;
let bgCanvas = null;
let fontReady = false;

function safeInsets() {
  const d = document.createElement('div');
  d.style.cssText = 'position:fixed;top:0;left:0;visibility:hidden;padding:env(safe-area-inset-top) 0 env(safe-area-inset-bottom) 0';
  document.body.append(d);
  const cs = getComputedStyle(d);
  const r = { top: parseFloat(cs.paddingTop) || 0, bottom: parseFloat(cs.paddingBottom) || 0 };
  d.remove();
  return r;
}

function resizeCanvas() {
  const vw = window.innerWidth, vh = window.innerHeight;
  const newH = clamp(Math.round(W * vh / vw), 960, 1600);
  if (newH !== H) bgCanvas = null;
  H = newH;
  const scale = Math.min(vw / W, vh / H);
  const si = safeInsets();
  SAFE_TOP = si.top / scale;
  HIT_Y = H - 170 - si.bottom / scale;
  NOTE_SPEED = HIT_Y / FALL_SEC;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  canvas.style.width = `${Math.floor(W * scale)}px`;
  canvas.style.height = `${Math.floor(H * scale)}px`;
  const pw = Math.round(W * scale * dpr), ph = Math.round(H * scale * dpr);
  if (canvas.width !== pw || canvas.height !== ph) {
    canvas.width = pw;
    canvas.height = ph;
  }
  g.setTransform(canvas.width / W, 0, 0, canvas.height / H, 0, 0);
}

function buildBackground() {
  const c = document.createElement('canvas');
  c.width = W; c.height = H;
  const x = c.getContext('2d');
  const base = x.createLinearGradient(0, 0, 0, H);
  base.addColorStop(0, '#140530');
  base.addColorStop(1, '#190837');
  x.fillStyle = base;
  x.fillRect(0, 0, W, H);
  const left = x.createRadialGradient(60, 0, 0, 60, 0, 760);
  left.addColorStop(0, 'rgba(50,160,255,0.38)');
  left.addColorStop(1, 'rgba(50,160,255,0)');
  x.fillStyle = left; x.fillRect(0, 0, W, H);
  const right = x.createRadialGradient(W - 60, 0, 0, W - 60, 0, 760);
  right.addColorStop(0, 'rgba(190,80,255,0.38)');
  right.addColorStop(1, 'rgba(190,80,255,0)');
  x.fillStyle = right; x.fillRect(0, 0, W, H);
  let seed = 42;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  for (let i = 0; i < 22; i++) {
    const bx = 20 + rnd() * (W - 40), by = H / 8 + rnd() * (H * 0.8), br = 20 + rnd() * 60;
    const gr = x.createRadialGradient(bx, by, 0, bx, by, br);
    gr.addColorStop(0, `${LANE_COLORS[Math.floor(rnd() * 4)]}33`);
    gr.addColorStop(1, 'rgba(0,0,0,0)');
    x.fillStyle = gr;
    x.fillRect(bx - br, by - br, br * 2, br * 2);
  }
  return c;
}

function rr(x, y, w, h, r) {
  g.beginPath();
  g.moveTo(x + r, y);
  g.arcTo(x + w, y, x + w, y + h, r);
  g.arcTo(x + w, y + h, x, y + h, r);
  g.arcTo(x, y + h, x, y, r);
  g.arcTo(x, y, x + w, y, r);
  g.closePath();
}

async function startGame(song, diff) {
  // iOS は ユーザー操作の中で AudioContext を作成・resume する必要がある
  // iOS: マナーモード(サイレントスイッチ)でも鳴らす
  if (navigator.audioSession) navigator.audioSession.type = 'playback';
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
  if (!bgCanvas) bgCanvas = buildBackground();

  const chart = song.charts[diff];
  const notes = chart.notes.map(([time, lane]) => ({ time, lane, hit: false, miss: false }));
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
  show('play');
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
  return { x, y, lane: clamp(Math.floor((x - LANE_X0) / (LANE_W + LANE_GAP)), 0, LANES - 1) };
}

canvas.addEventListener('pointerdown', (e) => {
  if (!game || game.endAt !== null) return;
  e.preventDefault();
  const { x, y, lane } = laneFromEvent(e);
  if (x > W - 100 && y < 100 + SAFE_TOP) { finishGame(true); return; }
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
  const lead = HIT_Y / NOTE_SPEED;
  while (gm.idx < gm.notes.length && t >= gm.notes[gm.idx].time - lead) {
    gm.active.push(gm.notes[gm.idx++]);
  }
  for (const a of gm.active) {
    if (!a.hit && !a.miss && HIT_Y + (t - a.time) * NOTE_SPEED > HIT_Y + NOTE_H * 3) {
      a.miss = true;
      gm.combo = 0;
      gm.counts.MISS++;
      gm.judges.push({ kind: 'MISS', lane: a.lane, age: 0 });
    }
  }
  gm.active = gm.active.filter((a) => !a.hit && HIT_Y + (t - a.time) * NOTE_SPEED < H + 60);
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

  // レーン
  for (let i = 0; i < LANES; i++) {
    const x = laneX(i);
    g.fillStyle = 'rgba(255,255,255,0.035)';
    g.fillRect(x, 0, LANE_W, H);
    const f = Math.max(gm.laneFlash[i], gm.pressed[i] ? 0.6 : 0);
    if (f > 0) {
      const grd = g.createLinearGradient(0, HIT_Y - 420, 0, HIT_Y);
      grd.addColorStop(0, `${LANE_COLORS[i]}00`);
      grd.addColorStop(1, LANE_COLORS[i]);
      g.globalAlpha = 0.32 * f;
      g.fillStyle = grd;
      g.fillRect(x, HIT_Y - 420, LANE_W, 420);
      g.globalAlpha = 1;
    }
  }
  g.strokeStyle = 'rgba(180,200,255,0.18)';
  g.lineWidth = 2;
  for (let i = 0; i <= LANES; i++) {
    const x = i === 0 ? LANE_X0 : laneX(i - 1) + LANE_W + (i === LANES ? 0 : LANE_GAP / 2);
    g.beginPath(); g.moveTo(x, 0); g.lineTo(x, H); g.stroke();
  }
  // 判定ライン
  g.strokeStyle = 'rgba(255,255,255,0.55)';
  g.lineWidth = 3;
  g.beginPath(); g.moveTo(LANE_X0 - 8, HIT_Y); g.lineTo(LANE_X0 + TOTAL_W + 8, HIT_Y); g.stroke();

  // ノーツ
  for (const a of gm.active) {
    const y = HIT_Y + (t - a.time) * NOTE_SPEED;
    if (y < -NOTE_H || y > H + NOTE_H) continue;
    const x = laneX(a.lane) + 3, w = LANE_W - 6;
    g.globalAlpha = a.miss ? 0.35 : 1;
    g.shadowColor = LANE_COLORS[a.lane];
    g.shadowBlur = a.miss ? 0 : 14;
    const grd = g.createLinearGradient(0, y - NOTE_H / 2, 0, y + NOTE_H / 2);
    grd.addColorStop(0, '#ffffff');
    grd.addColorStop(0.35, LANE_COLORS[a.lane]);
    grd.addColorStop(1, LANE_COLORS[a.lane]);
    g.fillStyle = grd;
    rr(x, y - NOTE_H / 2, w, NOTE_H, 10);
    g.fill();
    g.shadowBlur = 0;
    g.globalAlpha = 1;
  }

  // レセプター
  for (let i = 0; i < LANES; i++) {
    const cx = laneCx(i);
    const on = gm.pressed[i] > 0;
    const f = Math.max(gm.laneFlash[i], on ? 1 : 0);
    g.beginPath();
    g.arc(cx, HIT_Y, RECEPTOR_R, 0, Math.PI * 2);
    g.fillStyle = on ? LANE_COLORS[i] : 'rgba(8,8,22,0.9)';
    g.globalAlpha = on ? 0.9 : 1;
    g.shadowColor = LANE_COLORS[i];
    g.shadowBlur = 8 + 22 * f;
    g.fill();
    g.shadowBlur = 0;
    g.globalAlpha = 1;
    g.lineWidth = on ? 4 : 3;
    g.strokeStyle = on ? '#f0f5ff' : LANE_COLORS[i];
    g.stroke();
  }

  // 判定表示
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  for (const j of gm.judges) {
    const p = j.age / 0.7;
    const pop = Math.min(j.age * 8, 1);
    g.globalAlpha = 1 - p * p;
    g.fillStyle = JUDGE_COLORS[j.kind];
    g.font = `${Math.round(30 * (0.7 + 0.3 * pop))}px Dela, sans-serif`;
    g.fillText(j.kind, laneCx(j.lane), HIT_Y - 90 - p * 28);
  }
  g.globalAlpha = 1;

  drawHud(t);
}

function scoreColor(r) {
  const stops = [[200, 210, 255], [255, 240, 60], [255, 160, 20], [255, 60, 60], [200, 50, 255]];
  const x = clamp(r, 0, 1) * 4, i = Math.min(Math.floor(x), 3), f = x - i;
  return `rgb(${stops[i].map((v, k) => Math.round(v + (stops[i + 1][k] - v) * f)).join(',')})`;
}

function drawHud(t) {
  const gm = game;
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.fillStyle = scoreColor(gm.score / gm.maxScore);
  g.font = '46px Dela, sans-serif';
  g.fillText(gm.score.toLocaleString(), W / 2, 62 + SAFE_TOP);

  g.textAlign = 'left';
  g.font = '20px Dela, sans-serif';
  g.fillStyle = '#c8c8dc';
  let title = gm.song.title;
  while (title.length > 1 && g.measureText(title).width > W - 200) title = title.slice(0, -1);
  g.fillText(title === gm.song.title ? title : `${title}…`, 16, 22 + SAFE_TOP);
  g.font = '16px Dela, sans-serif';
  g.fillStyle = DIFF_COLORS[gm.diff] || '#ccc';
  g.fillText(`[${gm.diff}] ${stars(gm.star)}${settings.casual ? '  CASUAL' : ''}`, 16, 46 + SAFE_TOP);
  if (gm.best) {
    g.textAlign = 'center';
    g.fillStyle = 'rgba(200,200,230,0.7)';
    g.fillText(`BEST ${gm.best.score.toLocaleString()}`, W / 2, 98 + SAFE_TOP);
  }

  // 終了ボタン
  g.textAlign = 'center';
  g.fillStyle = 'rgba(255,255,255,0.55)';
  g.font = '34px Dela, sans-serif';
  g.fillText('✕', W - 42, 38 + SAFE_TOP);

  // コンボ
  if (gm.combo >= 2) {
    const s = 1 + gm.comboPulse * 0.18;
    g.save();
    g.translate(W / 2, H * 0.36);
    g.scale(s, s);
    const cr = clamp(gm.combo / 200, 0, 1);
    g.fillStyle = cr < 0.5 ? `rgb(255,${240 - Math.round(cr * 2 * 100)},${80 - Math.round(cr * 2 * 50)})` : '#dc50ff';
    g.font = '84px Dela, sans-serif';
    g.fillText(String(gm.combo), 0, 0);
    g.fillStyle = 'rgba(230,230,255,0.8)';
    g.font = '22px Dela, sans-serif';
    g.fillText('COMBO', 0, 58);
    g.restore();
  }

  // カウントダウン
  if (t < 0) {
    g.fillStyle = '#fff';
    g.textAlign = 'center';
    g.font = '150px Dela, sans-serif';
    g.fillText(String(Math.ceil(-t)), W / 2, H / 2);
  }

  // 進行バー
  g.fillStyle = 'rgba(255,255,255,0.12)';
  g.fillRect(0, SAFE_TOP, W, 6);
  g.fillStyle = '#7ab4ff';
  g.fillRect(0, SAFE_TOP, W * clamp(t / gm.song.duration, 0, 1), 6);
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
  try { await document.fonts.load('20px Dela'); fontReady = true; } catch (_) { /* 無視 */ }
  await renderHome();
  show('home');
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
}

init();
