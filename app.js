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
  speed: 6,
  toke: false,
  gap: 3,
  line: 5,
  load() {
    try {
      const s = JSON.parse(localStorage.getItem('settings') || '{}');
      this.offset = Number(s.offset) || 0;
      this.speed = clamp(Number(s.speed) || 6, 1, 10);
      this.toke = !!s.toke;
      this.gap = s.gap === undefined ? 3 : clamp(Math.round(Number(s.gap)) || 0, 0, 10);
      this.line = s.line === undefined ? 5 : clamp(Math.round(Number(s.line)) || 0, 0, 10);
    } catch (_) { /* 無視 */ }
  },
  save() {
    try { localStorage.setItem('settings', JSON.stringify({ offset: this.offset, speed: this.speed, toke: this.toke, gap: this.gap, line: this.line })); }
    catch (_) { /* 無視 */ }
  },
};

// ── ハイスコア ──────────────────────────────────────────
// 記録は譜面ID（ランキングと同じ、ノーツ内容のハッシュ）ごとに覚える。
// 譜面を作り直すとIDが変わるので、古い譜面の記録は新しい譜面に表示されない。
const highscore = {
  key: (chartId) => `hs2:${chartId}`,
  load(chartId, song, diff) {
    try {
      const v = localStorage.getItem(this.key(chartId));
      if (v) return JSON.parse(v);
      // 旧形式（曲名+長さ+難易度）の記録は、いま入っている譜面のものとして一度だけ引き継ぐ
      const legacy = `hs:${song.id}:${diff}`;
      const old = localStorage.getItem(legacy);
      if (old) {
        localStorage.setItem(this.key(chartId), old);
        localStorage.removeItem(legacy);
        return JSON.parse(old);
      }
    } catch (_) { /* 無視 */ }
    return null;
  },
  save(chartId, score, acc, combo) {
    let old = null;
    try { old = JSON.parse(localStorage.getItem(this.key(chartId))); } catch (_) { /* 無視 */ }
    if (old && old.score >= score) return false;
    try { localStorage.setItem(this.key(chartId), JSON.stringify({ score, acc, combo })); } catch (_) { /* 無視 */ }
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
const screens = ['home', 'detail', 'ranking', 'play', 'result'];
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
    m.textContent = fmtTime(s.duration);
    li.append(t, m);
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
async function openDetail(song) {
  currentSong = song;
  const chartIds = await Promise.all(song.diffs.map((d) => chartIdOf(song, d)));
  $('detailTitle').textContent = song.title;
  $('detailMeta').textContent = fmtTime(song.duration);
  const box = $('diffList');
  box.textContent = '';
  for (const [i, d] of song.diffs.entries()) {
    const c = song.charts[d];
    const hs = highscore.load(chartIds[i], song, d);
    const b = document.createElement('button');
    b.className = 'diff-btn';
    b.style.setProperty('--c', DIFF_COLORS[d] || '#ccc');
    const l = document.createElement('div');
    l.className = 'diff-name';
    l.textContent = d;
    const sc = document.createElement('div');
    sc.className = 'diff-score';
    sc.textContent = hs ? `${c.notes.length} notes  ·  BEST ${hs.score.toLocaleString()} (${hs.acc.toFixed(1)}%)` : `${c.notes.length} notes`;
    b.append(l, sc);
    b.addEventListener('click', () => startGame(song, d));

    const row = document.createElement('div');
    row.className = 'diff-row';
    row.append(b);
    if (RANKING_API) {
      const r = document.createElement('button');
      r.className = 'rank-btn';
      r.setAttribute('aria-label', `${d} のランキング`);
      const ico = document.createElement('span');
      ico.textContent = '🏆';
      r.append(ico, 'RANKING');
      r.addEventListener('click', () => openRanking(song, d, 'detail'));
      row.append(r);
    }
    box.append(row);
  }
  show('detail');
}

// ── オンラインランキング（Cloudflare Workers + D1）──────────
// 曲 × 難易度（譜面の内容のハッシュ）ごとに、プレイヤー1人につきベストスコア1件。
// 名前はサーバー側でプレイヤーIDに紐づくので、改名すると全ランキングに反映される。
const PROD_API = 'https://mememusic-ranking.area-score.workers.dev';
const LOCAL_HOSTS = ['localhost', '127.0.0.1'];
const RANKING_API = LOCAL_HOSTS.includes(location.hostname) ? 'http://127.0.0.1:8787' : PROD_API;
const NAME_MAX = 16;
const RE_INVISIBLE = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g;
const toHex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');

// この端末のプレイヤー。secret は端末だけが持つ合言葉で、サーバーにはハッシュしか保存されない
const player = {
  id: '', secret: '', name: '', synced: '',
  load() {
    try {
      const p = JSON.parse(localStorage.getItem('player') || '{}');
      this.id = typeof p.id === 'string' ? p.id : '';
      this.secret = typeof p.secret === 'string' ? p.secret : '';
      this.name = typeof p.name === 'string' ? p.name : '';
      this.synced = typeof p.synced === 'string' ? p.synced : '';
    } catch (_) { /* 無視 */ }
  },
  save() {
    try { localStorage.setItem('player', JSON.stringify({ id: this.id, secret: this.secret, name: this.name, synced: this.synced })); }
    catch (_) { /* 無視 */ }
  },
  ensureIdentity() {
    if (this.id && this.secret) return;
    this.id = crypto.randomUUID();
    this.secret = toHex(crypto.getRandomValues(new Uint8Array(16)));
    this.synced = '';
    this.save();
  },
};

function cleanName(raw) {
  const n = String(raw).normalize('NFC').replace(RE_INVISIBLE, '').replace(/\s+/g, ' ').trim();
  return Array.from(n).slice(0, NAME_MAX).join('');
}

async function api(path, body) {
  const init = { signal: AbortSignal.timeout ? AbortSignal.timeout(10000) : undefined };
  if (body) Object.assign(init, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const res = await fetch(RANKING_API + path, init);
  let data = null;
  try { data = await res.json(); } catch (_) { /* 無視 */ }
  if (!res.ok) {
    const e = new Error((data && data.error) || `HTTP ${res.status}`);
    e.status = res.status;
    throw e;
  }
  return data;
}

// 通信できなかった/混雑/サーバー側の一時エラーは、あとで再送すれば成功し得る
const isRetryable = (e) => !e.status || e.status === 429 || e.status >= 500;

// 名前をサーバーへ反映する。'ok' | 'offline'（あとで再試行）| 'rejected'
async function syncName() {
  if (!RANKING_API || !player.name) return 'ok';
  player.ensureIdentity();
  if (player.synced === player.name) return 'ok';
  try {
    await api('/api/players', { id: player.id, secret: player.secret, name: player.name });
    player.synced = player.name;
    player.save();
    return 'ok';
  } catch (e) {
    return isRetryable(e) ? 'offline' : 'rejected';
  }
}

// 譜面ID: 曲名・難易度・ノーツ内容のハッシュ。同じ .memechart なら全員同じ値になる
const chartIdCache = new WeakMap(); // 譜面データ(オブジェクト)ごと。読み込み直して中身が変われば別のIDになる
function chartIdOf(song, diff) {
  const chart = song.charts[diff];
  if (!chartIdCache.has(chart)) {
    chartIdCache.set(chart, (async () => {
      const text = `${song.title}\n${diff}\n${JSON.stringify(chart.notes)}`;
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
      return toHex(new Uint8Array(digest).slice(0, 16));
    })());
  }
  return chartIdCache.get(chart);
}

// 送信できなかったスコアは端末に保存し、次に起動/プレイしたときに再送する（譜面ごとにベストだけ）
const pending = {
  load() {
    try {
      const a = JSON.parse(localStorage.getItem('pendingScores') || '[]');
      return Array.isArray(a) ? a : [];
    } catch (_) { return []; }
  },
  save(list) {
    try { localStorage.setItem('pendingScores', JSON.stringify(list)); } catch (_) { /* 無視 */ }
  },
  add(entry) {
    const list = this.load();
    const old = list.find((x) => x.chartId === entry.chartId);
    if (old && old.score >= entry.score) return;
    this.save(list.filter((x) => x.chartId !== entry.chartId).concat(entry));
  },
  remove(chartId) { this.save(this.load().filter((x) => x.chartId !== chartId)); },
};

async function postScore(entry) {
  player.ensureIdentity();
  const sync = await syncName();
  if (sync !== 'ok') {
    const e = new Error(sync === 'offline' ? 'offline' : '名前を登録できませんでした');
    if (sync === 'rejected') e.status = 400;
    throw e;
  }
  return api('/api/scores', { playerId: player.id, secret: player.secret, ...entry });
}

let flushing = false;
async function flushPending() {
  if (!RANKING_API || !player.name || flushing) return;
  flushing = true;
  try {
    for (const entry of pending.load()) {
      try {
        await postScore(entry);
        pending.remove(entry.chartId);
      } catch (e) {
        if (isRetryable(e)) break;
        pending.remove(entry.chartId); // 恒久的に拒否される送信は捨てる
      }
    }
  } finally {
    flushing = false;
  }
}

let resultFor = null; // いま表示中のリザルトのゲーム（古い応答で表示を上書きしないため）

async function submitResult(gm, acc) {
  const line = $('resOnline');
  line.textContent = '';
  $('resRankBtn').hidden = true;
  if (!RANKING_API || gm.retired) return;
  $('resRankBtn').hidden = false;
  if (!player.name) { line.textContent = '曲一覧でプレイヤー名を入力すると、ランキングに登録できます'; return; }

  line.textContent = 'ランキングに送信中…';
  const entry = {
    chartId: await chartIdOf(gm.song, gm.diff),
    title: gm.song.title, difficulty: gm.diff, noteCount: gm.notes.length,
    score: gm.score, acc, maxCombo: gm.maxCombo, counts: { ...gm.counts },
  };
  try {
    const r = await postScore(entry);
    if (resultFor !== gm) return;
    line.textContent = r.updated
      ? `🏆 ランキング ${r.rank}位 / ${r.total}人`
      : `自己ベストを更新できませんでした（現在 ${r.rank}位 / ${r.total}人）`;
    pending.remove(entry.chartId);
  } catch (e) {
    if (isRetryable(e)) pending.add(entry);
    if (resultFor !== gm) return;
    line.textContent = isRetryable(e)
      ? 'オンラインに接続できませんでした。次に接続できたときに自動で送信します'
      : `ランキングに登録できませんでした（${e.message}）`;
  }
}

let rankingCtx = null;

async function openRanking(song, diff, from) {
  const ctx = { song, diff, from };
  rankingCtx = ctx;
  $('rankTitle').textContent = song.title;
  $('rankDiff').textContent = `[${diff}]`;
  $('rankDiff').style.color = DIFF_COLORS[diff] || '#ccc';
  $('rankStatus').textContent = '読み込み中…';
  $('rankList').textContent = '';
  $('rankMe').textContent = '';
  show('ranking');
  try {
    const q = new URLSearchParams({ chartId: await chartIdOf(song, diff), limit: '50' });
    if (player.id) q.set('playerId', player.id);
    const data = await api(`/api/ranking?${q}`);
    if (rankingCtx !== ctx) return;
    renderRanking(data);
  } catch (e) {
    if (rankingCtx !== ctx) return;
    $('rankStatus').textContent = 'ランキングを取得できません。オンラインか確認してください';
  }
}

function renderRanking(data) {
  const list = $('rankList');
  list.textContent = '';
  $('rankStatus').textContent = data.entries.length ? `${data.total}人が参加` : 'まだ記録がありません。最初の記録を作ろう！';
  for (const e of data.entries) {
    const li = document.createElement('li');
    if (e.me) li.className = 'me';
    const no = document.createElement('span');
    no.className = 'rk-no';
    no.textContent = String(e.rank);
    const name = document.createElement('span');
    name.className = 'rk-name';
    name.textContent = e.name;
    const sc = document.createElement('span');
    sc.className = 'rk-score';
    sc.textContent = e.score.toLocaleString();
    const sub = document.createElement('span');
    sub.className = 'rk-sub';
    sub.textContent = `ACC ${e.acc.toFixed(2)}%  ·  MAX COMBO ${e.maxCombo}`;
    li.append(no, name, sc, sub);
    list.append(li);
  }
  if (data.me && !data.entries.some((e) => e.me)) {
    $('rankMe').textContent = `あなたの順位: ${data.me.rank}位（${data.me.score.toLocaleString()}）`;
  }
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
let NEAR_W = 720, LANE_W = 180, GAP = 0, CX = 640, Y_TOP = 76, Y_HIT = 616;
let FALL_SEC = 1.7, K = 1;
let SAFE = { t: 0, r: 0, b: 0, l: 0 };

const sOf = (dt) => 1 / (1 + K * dt);
const yOf = (s) => Y_TOP + (Y_HIT - Y_TOP) * (s - S_FAR) / (1 - S_FAR);
// 中央にすき間(GAP)を空けて、②③を左右の親指に近づける。NEAR_W はすき間込みの全幅
const laneEdge = (i) => -NEAR_W / 2 + i * LANE_W + (i >= 2 ? GAP : 0);
const laneCx = (i) => CX + laneEdge(i) + LANE_W / 2;

function applyLayout() {
  NEAR_W = Math.min(W * 0.86, W - 2 * (Math.max(SAFE.l, SAFE.r) + 20));
  GAP = NEAR_W * 0.03 * settings.gap;
  LANE_W = (NEAR_W - GAP) / LANES;
  CX = W / 2;
  Y_TOP = 76 + SAFE.t;
  Y_HIT = H - SAFE.b - (70 + settings.line * 16); // 設定で上下（0: 下寄り 〜 10: 上寄り）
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

  const chartId = await chartIdOf(song, diff);
  game = null;
  $('pause').hidden = true;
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
    song, diff, chartId, star: chart.star, notes, idx: 0, active: [],
    score: 0, combo: 0, maxCombo: 0,
    counts: { PERFECT: 0, GOOD: 0, BAD: 0, MISS: 0 },
    judges: [], laneFlash: new Array(LANES).fill(0), pressed: new Array(LANES).fill(0),
    maxScore: n ? Array.from({ length: n }, (_, i) => 1000 * (1 + Math.floor((i + 1) / 10))).reduce((a, b) => a + b, 0) : 1,
    best: highscore.load(chartId, song, diff),
    src, startCtx: audioCtx.currentTime + COUNTDOWN_S, ended: false, endAt: null,
    clockCt: audioCtx.currentTime, clockPerf: performance.now(),
    paused: false, pauseT: 0, resumeTimer: 0,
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

// タップ位置 → レーン。見た目の道(奥行きで狭くなる)に沿って判定する。
//  ・境界付近: 両隣のうちタイミングが近いノーツのあるレーンを選ぶ（EDGE_ASSIST）
//  ・同時押し補正: 境界に指を寝かせた1タップで、両隣にほぼ同時刻のノーツがあれば2レーンとも判定する（CHORD_ASSIST）
const EDGE_ASSIST = 0.25;
const CHORD_ASSIST = 0.35;
const CHORD_GAP = 0.12; // 同時押しとみなす、2ノーツの時刻差(秒)

function resolveLane(x, y) {
  const yy = clamp(y, Y_TOP, Y_HIT);
  const s = S_FAR + (yy - Y_TOP) * (1 - S_FAR) / (Y_HIT - Y_TOP);
  // 中央のすき間は、近い側のレーンのタップ範囲に含める
  const u = (x - CX) / s;
  const pos = clamp(u <= 0 ? Math.min((u + NEAR_W / 2) / LANE_W, 2 - 1e-6) : 2 + Math.max((u - GAP / 2) / LANE_W, 0), 0, LANES - 1e-6);
  const lane = Math.floor(pos), frac = pos - lane;
  const side = (th) => (frac < th ? lane - 1 : frac > 1 - th ? lane + 1 : -1);
  const valid = (l) => (l >= 0 && l < LANES ? l : -1);
  return { lane, alt: valid(side(EDGE_ASSIST)), chordAlt: valid(side(CHORD_ASSIST)) };
}

function nearestNote(lane, t) {
  let best = null, bd = Infinity;
  for (const a of game.active) {
    if (a.lane !== lane || a.hit || a.miss) continue;
    const d = Math.abs(t - a.time);
    if (d < bd) { bd = d; best = a; }
  }
  return { note: best, diff: bd };
}

function pickLane(lane, alt, t) {
  if (alt < 0) return lane;
  const da = nearestNote(alt, t).diff;
  return da <= BAD_MS / 1000 && da < nearestNote(lane, t).diff ? alt : lane;
}

// 隣り合う2レーンに、判定内でほぼ同時刻のノーツがあるか
function isChord(laneA, laneB, t) {
  if (laneB < 0) return false;
  const a = nearestNote(laneA, t), b = nearestNote(laneB, t);
  return !!a.note && !!b.note && a.diff <= BAD_MS / 1000 && b.diff <= BAD_MS / 1000
    && Math.abs(a.note.time - b.note.time) <= CHORD_GAP + 1e-6;
}

canvas.addEventListener('pointerdown', (e) => {
  if (!game || game.endAt !== null || game.paused) return;
  e.preventDefault();
  const r = canvas.getBoundingClientRect();
  const x = ((e.clientX - r.left) / r.width) * W;
  const y = ((e.clientY - r.top) / r.height) * H;
  if (x > W - SAFE.r - 110 && y < SAFE.t + 84) { pauseGame(); return; }
  try { canvas.setPointerCapture(e.pointerId); } catch (_) { /* 無視 */ }
  const t = eventSongTime(e);
  const { lane, alt, chordAlt } = resolveLane(x, y);
  const lanes = isChord(lane, chordAlt, t) ? [lane, chordAlt] : [pickLane(lane, alt, t)];
  game.pointers.set(e.pointerId, lanes);
  for (const l of lanes) press(l, t);
});
const upHandler = (e) => {
  if (!game || !game.pointers.has(e.pointerId)) return;
  for (const l of game.pointers.get(e.pointerId)) release(l);
  game.pointers.delete(e.pointerId);
};
canvas.addEventListener('pointerup', upHandler);
canvas.addEventListener('pointercancel', upHandler);
canvas.addEventListener('contextmenu', (e) => e.preventDefault());

window.addEventListener('keydown', (e) => {
  if (!game || $('play').hidden || e.repeat) return;
  if (e.key === 'Escape') { pauseGame(); return; }
  const lane = KEYS[e.key.toLowerCase()];
  if (lane !== undefined && game.endAt === null && !game.paused) press(lane, songNow());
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
  if (gm.paused) { draw(gm.pauseT); gm.raf = requestAnimationFrame(frame); return; }
  const t = songNow();
  update(t, dt);
  draw(t);
  if (gm.endAt === null && (t >= gm.song.duration + 0.3 || (gm.ended && t > 1))) {
    finishGame(false);
    return;
  }
  gm.raf = requestAnimationFrame(frame);
}

// ── 一時停止 ─────────────────────────────────────────
// 音の進み(AudioContext)ごと止めるので、曲もノーツも判定もその場で止まる
function pauseGame() {
  const gm = game;
  if (!gm || gm.endAt !== null || gm.paused) return;
  gm.paused = true;
  gm.pauseT = songNow();
  gm.pointers.clear();
  gm.pressed.fill(0);
  audioCtx.suspend().catch(() => {});
  $('pauseMenu').hidden = false;
  $('resumeCount').hidden = true;
  $('pause').hidden = false;
}

// 再開は3秒のカウントダウンのあと（いきなり流れ出して取りこぼさないように）
function resumeGame() {
  const gm = game;
  if (!gm || !gm.paused || gm.resumeTimer) return;
  let n = 3;
  const label = $('resumeCount');
  $('pauseMenu').hidden = true;
  label.hidden = false;
  label.textContent = String(n);
  gm.resumeTimer = setInterval(() => {
    if (--n > 0) { label.textContent = String(n); return; }
    clearInterval(gm.resumeTimer);
    gm.resumeTimer = 0;
    audioCtx.resume().catch(() => {}).then(() => {
      if (game !== gm || gm.endAt !== null) return;
      gm.clockCt = audioCtx.currentTime;
      gm.clockPerf = performance.now();
      gm.last = performance.now();
      gm.paused = false;
      $('pause').hidden = true;
    });
  }, 1000);
}

function finishGame(retired) {
  const gm = game;
  if (!gm || gm.endAt !== null) return;
  clearInterval(gm.resumeTimer);
  $('pause').hidden = true;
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
  const halves = GAP > 0 ? [[L, laneEdge(1) + LANE_W], [laneEdge(2), R]] : [[L, R]];
  for (const [hl, hr] of halves) {
    poly([[CX + hl * S_FAR, Y_TOP], [CX + hr * S_FAR, Y_TOP], [CX + hr * sBot, H], [CX + hl * sBot, H]]);
    g.fill();
  }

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
    for (const [hl, hr] of halves) { g.beginPath(); g.moveTo(CX + hl * s, y); g.lineTo(CX + hr * s, y); g.stroke(); }
  }

  // レーン区切り線（すき間があるときは②の右端と③の左端にそれぞれ引く）
  const lines = [];
  for (let i = 0; i < LANES; i++) lines.push(laneEdge(i));
  lines.push(laneEdge(LANES - 1) + LANE_W);
  if (GAP > 0) lines.push(laneEdge(1) + LANE_W);
  for (const e of lines) {
    const near = (v) => Math.abs(e - v) < 0.01;
    const edge = near(L) || near(R) || (GAP > 0 && (near(laneEdge(2)) || near(laneEdge(1) + LANE_W)));
    g.strokeStyle = edge ? 'rgba(190,210,255,0.55)' : 'rgba(180,200,255,0.2)';
    g.lineWidth = edge ? 3 : 1.5;
    g.beginPath(); g.moveTo(CX + e * S_FAR, Y_TOP); g.lineTo(CX + e * sBot, H); g.stroke();
  }

  // 判定ライン
  g.strokeStyle = 'rgba(255,255,255,0.7)';
  g.lineWidth = 4;
  for (const [hl, hr] of halves) {
    g.beginPath(); g.moveTo(CX + hl - (hl === L ? 10 : 0), Y_HIT); g.lineTo(CX + hr + (hr === R ? 10 : 0), Y_HIT); g.stroke();
  }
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
      const size = Math.min(xr - xl, H * 0.27) * s;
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
    const rx = Math.min(LANE_W * 0.46, 150), ry = rx * 0.42;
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
    g.fillText(j.kind, laneCx(j.lane), Y_HIT - 78 - p * 26);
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
  const maxW = Math.max(120, CX - NEAR_W * S_FAR / 2 - left - 20);
  while (title.length > 1 && g.measureText(title).width > maxW) title = title.slice(0, -1);
  g.fillText(title === gm.song.title ? title : `${title}…`, left, top + 30);
  g.font = '16px Dela, sans-serif';
  g.fillStyle = DIFF_COLORS[gm.diff] || '#ccc';
  g.fillText(`[${gm.diff}]`, left, top + 58);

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

  // 一時停止ボタン
  g.fillStyle = 'rgba(255,255,255,0.7)';
  g.fillRect(right - 30, top + 16, 9, 28);
  g.fillRect(right - 15, top + 16, 9, 28);
  g.textAlign = 'center';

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
  const newRecord = highscore.save(gm.chartId, gm.score, acc, gm.maxCombo);

  $('resTitle').textContent = gm.song.title;
  $('resDiff').textContent = `[${gm.diff}]`;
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
  resultFor = gm;
  submitResult(gm, acc);
}

// ── 初期化 ──────────────────────────────────────────────
function setNameStatus(text, cls = '') {
  const el = $('nameStatus');
  el.textContent = text;
  el.className = cls ? `name-status ${cls}` : 'name-status';
}

async function commitName() {
  const input = $('playerName');
  const name = cleanName(input.value);
  input.value = name;
  if (name !== player.name) {
    player.name = name;
    player.save();
  }
  if (!name) { setNameStatus('名前が空のため、ランキングには登録されません', 'warn'); return; }
  setNameStatus('反映中…');
  const r = await syncName();
  if (player.name !== name) return; // 反映中にさらに変更された
  if (r === 'ok') {
    setNameStatus('✓ ランキングの名前に反映しました', 'ok');
    flushPending();
  } else if (r === 'offline') {
    setNameStatus('オンラインに接続できません。接続できたときに反映します', 'warn');
  } else {
    setNameStatus('名前を反映できませんでした。別の名前を試してください', 'warn');
  }
}

function bindUi() {
  const input = $('fileInput');
  input.addEventListener('change', async () => {
    const files = Array.from(input.files);
    input.value = '';
    if (files.length) await handleFiles(files);
  });
  $('importBtn').addEventListener('click', () => input.click());
  $('backBtn').addEventListener('click', () => show('home'));
  $('deleteBtn').addEventListener('click', async () => {
    if (!currentSong || !confirm(`「${currentSong.title}」を削除しますか？`)) return;
    await db.del(currentSong.id);
    currentSong = null;
    await renderHome();
    show('home');
  });
  $('rankBackBtn').addEventListener('click', () => {
    const ctx = rankingCtx;
    rankingCtx = null;
    if (ctx && ctx.from === 'result' && game) show('result');
    else openDetail(currentSong || (ctx && ctx.song));
  });
  $('resRankBtn').addEventListener('click', () => { if (game) openRanking(game.song, game.diff, 'result'); });

  // プレイヤー名（変更するとサーバー側の全ランキングの表示名も変わる）
  const nameInput = $('playerName');
  nameInput.value = player.name;
  nameInput.addEventListener('change', commitName);
  nameInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') nameInput.blur(); });
  $('player').hidden = !RANKING_API;

  $('resumeBtn').addEventListener('click', resumeGame);
  $('quitBtn').addEventListener('click', () => finishGame(true));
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
  const gp = $('gap'), gpVal = $('gapVal');
  const gapLabel = () => (settings.gap === 0 ? 'なし' : String(settings.gap));
  gp.value = settings.gap;
  gpVal.textContent = gapLabel();
  gp.addEventListener('input', () => {
    settings.gap = Number(gp.value);
    gpVal.textContent = gapLabel();
    settings.save();
  });
  const ln = $('line'), lnVal = $('lineVal');
  ln.value = settings.line;
  lnVal.textContent = String(settings.line);
  ln.addEventListener('input', () => {
    settings.line = Number(ln.value);
    lnVal.textContent = String(settings.line);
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

  // 他アプリ（LINE等）から開いた場合や、ドラッグ&ドロップ
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => {
    e.preventDefault();
    if (e.dataTransfer && e.dataTransfer.files.length) handleFiles(Array.from(e.dataTransfer.files));
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden && game && !$('play').hidden && game.endAt === null) pauseGame();
  });
}

// タッチが主な入力でない端末（PCなど）では遊べないようにする。
// 開発用に localhost だけは除外する。
function isUnsupportedDevice() {
  if (LOCAL_HOSTS.includes(location.hostname)) return false;
  return !window.matchMedia('(pointer: coarse)').matches;
}

async function init() {
  if (isUnsupportedDevice()) {
    document.body.classList.add('pc-blocked');
    $('pcblock').hidden = false;
    return;
  }
  settings.load();
  player.load();
  bindUi();
  try { await document.fonts.load('20px Dela'); } catch (_) { /* 無視 */ }
  await renderHome();
  show('home');
  // 前回オフラインで反映できなかった名前・スコアがあれば送る
  if (RANKING_API && player.name) syncName().then((r) => { if (r === 'ok') flushPending(); });
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
}

init();
