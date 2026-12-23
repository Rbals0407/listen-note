// 듣기 노트 (폰·맥 공용 웹앱)
// 유튜브 링크 → 서버(Supabase Edge Function)가 자막·해석·핵심 표현을 만들어 저장 → 어느 기기에서든 바로 동기화
import { createClient } from 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm';

const $ = (id) => document.getElementById(id);
const esc = (s) =>
  String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const local = {
  get(k, d) {
    try {
      const v = localStorage.getItem(k);
      return v ? JSON.parse(v) : d;
    } catch (e) {
      return d;
    }
  },
  set(k, v) {
    try {
      localStorage.setItem(k, JSON.stringify(v));
    } catch (e) {
      /* 저장 공간 문제 */
    }
  },
};

// ---------- 설정 (Supabase 주소와 공개 키) ----------
const fileCfg = window.LN_CONFIG || {};
let cfg = fileCfg.SUPABASE_URL && fileCfg.SUPABASE_ANON_KEY ? { url: fileCfg.SUPABASE_URL, key: fileCfg.SUPABASE_ANON_KEY } : local.get('ln.cfg', null);
let sb = null;
let user = null;

// ---------- 날짜, 연속 기록 (기존 기능 유지, 이 기기에만 저장) ----------
let log = local.get('ln.log', { days: [], said: 0, exprs: [] });
const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
function streak() {
  const set = new Set(log.days);
  const d = new Date();
  if (!set.has(ymd(d))) d.setDate(d.getDate() - 1);
  let n = 0;
  while (set.has(ymd(d))) {
    n++;
    d.setDate(d.getDate() - 1);
  }
  return n;
}
function markToday() {
  const t = ymd(new Date());
  if (!log.days.includes(t)) {
    log.days.push(t);
    local.set('ln.log', log);
    header();
  }
}
function header() {
  const d = new Date();
  $('date').textContent = `${d.getMonth() + 1}월 ${d.getDate()}일`;
  const s = streak();
  $('streak').textContent = s ? `${s}일째` : '';
}
const fmt = (sec) => {
  sec = Math.max(0, Math.floor(sec || 0));
  return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`;
};

const view = (h) => ($('view').innerHTML = h);
function showStage(on) {
  $('stage').hidden = !on;
  $('top').hidden = on;
  document.body.classList.toggle('study', on);
}

// ---------- 1) 처음 설정 ----------
function renderSetup(msg) {
  showStage(false);
  view(`
    <h1>처음 설정</h1>
    <p class="meta">Supabase 대시보드 → Project Settings → API 에 있는 값 두 개를 넣어 주세요. 한 번만 하면 돼요.</p>
    <form id="setupForm" class="form">
      <label>Project URL<input id="sUrl" type="url" placeholder="https://xxxx.supabase.co" autocomplete="off" autocapitalize="off" required></label>
      <label>anon public 키 (또는 publishable 키)<input id="sKey" type="text" placeholder="eyJ... 또는 sb_publishable_..." autocomplete="off" autocapitalize="off" spellcheck="false" required></label>
      ${msg ? `<div class="err">${esc(msg)}</div>` : ''}
      <button class="main" type="submit">저장</button>
    </form>
    <p class="note">service_role 키나 secret 키는 절대 넣지 마세요. 그건 공개되면 안 되는 키예요.</p>
  `);
}

// ---------- 2) 로그인 ----------
function renderLogin(msg) {
  showStage(false);
  view(`
    <h1>로그인</h1>
    <p class="meta">Supabase에서 만든 내 계정으로 로그인해요. 맥과 폰에서 같은 계정을 쓰면 자동으로 동기화돼요.</p>
    <form id="loginForm" class="form">
      <label>이메일<input id="lEmail" type="email" autocomplete="username" autocapitalize="off" required></label>
      <label>비밀번호<input id="lPw" type="password" autocomplete="current-password" required></label>
      ${msg ? `<div class="err">${esc(msg)}</div>` : ''}
      <button class="main" type="submit">로그인</button>
    </form>
    <p class="note"><button class="link" data-a="resetCfg">Supabase 설정 다시 입력</button></p>
  `);
}

// ---------- 3) 영상 목록 ----------
let videos = [];
const STATUS = { processing: '자막 가져오는 중…', ready: '', error: '실패 · 눌러서 다시 시도' };

function libProg(id) {
  const p = prog[id];
  if (!p || !p.n) return '';
  return ` 장면 ${p.n}개 · ${p.done.length}개 끝냄`;
}

async function loadLibrary() {
  const { data, error } = await sb.from('videos').select('*').order('created_at', { ascending: false });
  if (error) return view(`<div class="err">목록을 못 불러왔어요: ${esc(error.message)}</div>`);
  videos = data || [];
  const r = route();
  if (r.v || r.w || r.q) return;
  renderLibrary();
}

function renderLibrary(msg, busy) {
  showStage(false);
  header();
  const items = videos
    .map(
      (v) => `<li><button class="vid" data-open="${esc(v.id)}">
        <img src="https://i.ytimg.com/vi/${esc(v.youtube_id)}/mqdefault.jpg" alt="" loading="lazy">
        <span><b>${esc(v.title || v.youtube_id)}</b>
        <span class="meta ${v.status === 'error' ? 'bad' : ''}">${STATUS[v.status] || ''}${libProg(v.id)}</span></span>
      </button></li>`
    )
    .join('');
  view(`
    <h1>Shadowing</h1>
    <button class="words" data-a="words"><b>내 표현</b><span class="meta">${cardLine()}</span></button>
    <form id="addForm" class="add">
      <input id="url" type="url" inputmode="url" placeholder="유튜브 링크 붙여넣기" autocomplete="off" autocapitalize="off" ${busy ? 'disabled' : ''}>
      <button type="button" data-a="paste" ${busy ? 'disabled' : ''}>붙여넣기</button>
      <button class="main" type="submit" ${busy ? 'disabled' : ''}>${busy ? '넣는 중…' : '추가'}</button>
    </form>
    ${msg ? `<div class="${msg.ok ? 'note' : 'err'}">${esc(msg.t)}</div>` : ''}
    ${videos.length ? `<ul class="vids">${items}</ul>` : `<p class="meta">아직 영상이 없어요. 유튜브 앱에서 공유 → 링크 복사 한 뒤 위에 붙여 넣어요.</p>`}
    <p class="note foot">${esc(user?.email || '')} · <button class="link" data-a="logout">로그아웃</button></p>
  `);
}

async function callFn(body, fn = 'add-video') {
  const { data } = await sb.auth.getSession();
  const token = data?.session?.access_token;
  const r = await fetch(`${cfg.url.replace(/\/$/, '')}/functions/v1/${fn}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, apikey: cfg.key },
    body: JSON.stringify(body),
  });
  let out = {};
  try {
    out = await r.json();
  } catch (e) {
    /* 빈 응답 */
  }
  if (!r.ok) throw new Error(out.error || out.message || `서버 오류 ${r.status}`);
  return out;
}

async function addVideo(url) {
  if (!/youtu/.test(url) && !/^[\w-]{11}$/.test(url)) return renderLibrary({ t: '유튜브 링크를 넣어 주세요.' });
  renderLibrary(null, true);
  try {
    const out = await callFn({ url });
    await loadLibrary();
    location.hash = `v=${out.video_id}`;
  } catch (e) {
    renderLibrary({ t: `못 넣었어요: ${e.message}` });
  }
}

// ---------- 4) 공부 화면 (케이크 스타일) ----------
let cur = null; // 지금 영상
let sents = []; // 문장들
let activeIdx = -1;
let repeatIdx = null;
let hideKo = local.get('ln.hideKo', false);
let rate = local.get('ln.rate', 1);
let revealed = new Set();
let lastUserScroll = 0;

// ---------- 장면 나누기 (긴 영상은 2~3분짜리 장면으로) ----------
// 1분 40초~3분 30초 사이에서 말이 가장 오래 끊긴 곳을 장면 경계로 씀 (모음 영상은 클립이 바뀌는 곳)
function makeScenes(list) {
  const out = [];
  let a = 0;
  while (a < list.length) {
    const t0 = list[a].start_sec;
    let best = -1;
    let bestGap = -1;
    let j = a + 1;
    for (; j < list.length; j++) {
      const d = list[j].start_sec - t0;
      if (d < 100) continue;
      if (d > 210) break;
      const gap = list[j].start_sec - list[j - 1].end_sec;
      if (gap > bestGap) {
        bestGap = gap;
        best = j;
      }
    }
    let b = best > 0 ? best : j < list.length ? j : list.length;
    if (b < list.length && list[list.length - 1].end_sec - list[b].start_sec < 60) b = list.length; // 짧은 꼬리는 합치기
    out.push({ a, b, s: list[a].start_sec, e: list[b - 1].end_sec });
    a = b;
  }
  return out;
}

// ---------- 짧은 한마디 묶기 ----------
// "헉!", "오케이!" 같은 짧은 말은 혼자 두지 않고 가까운 문장에 붙임. 말이 덜 끝난 줄은 다음 줄과 이음.
// 장면 경계(cuts)는 넘지 않음
const nWords = (t) => String(t || '').split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;
// 짧은 말만 여러 개 모인 것도 짧은 걸로 봄 ("Nothing. Oh my God!")
const isShort = (x) => String(x.en).split(/[.!?…]+/).every((p) => nWords(p) <= 3);
const ended = (x) => /[.!?…]["'”’)\]]*$/.test(String(x.en).trim());
function groupShort(rows, cuts) {
  const punct = rows.filter(ended).length > rows.length / 2; // 문장부호가 있는 자막인지
  const out = [];
  let u = null;
  const fits = (a, b, words, sec) => nWords(a.en) + nWords(b.en) <= words && b.end_sec - a.start_sec <= sec;
  rows.forEach((x, i) => {
    let join = false;
    if (u && !cuts.has(i)) {
      const gap = x.start_sec - u.end_sec;
      const nx = cuts.has(i + 1) ? null : rows[i + 1];
      if (punct && !ended(u)) join = gap < 3 && fits(u, x, 40, 15);
      else if (isShort(u)) join = gap < 6 && fits(u, x, 24, 10);
      else if (isShort(x) && gap < 6 && fits(u, x, 24, 10)) {
        // 앞 문장과 뒤 문장 중 가까운 쪽에 붙임. 앞이 질문이면 대답이니까 앞에
        const g2 = nx ? nx.start_sec - x.end_sec : Infinity;
        join = g2 >= 6 || !fits(x, nx, 24, 10) || gap < g2 - 0.3 || (/\?["'”’)\]]*$/.test(u.en) && gap <= g2 + 0.3);
      }
    }
    if (join) {
      u.en += ` ${x.en}`;
      u.ko = u.ko && x.ko ? `${u.ko} ${x.ko}` : null;
      u.end_sec = Math.max(u.end_sec, x.end_sec);
      u.expressions = [...u.expressions, ...(x.expressions || [])];
    } else {
      u = { ...x, expressions: [...(x.expressions || [])], raw: i };
      out.push(u);
    }
  });
  return out;
}

// ---------- 싱크 맞추기 ----------
// 소리와 문장 시간이 어긋나면 그 문장부터 장면 끝까지 같이 옮김 (원래 시간은 t0, t1에 그대로 둠)
// ln.sync[영상][장면] = { from: { 문장 원래 시작: 옮길 초 }, end: { 문장 원래 시작: 끝을 늘릴 초 } }
const sync = local.get('ln.sync', {});
const r1 = (n) => Math.round(n * 10) / 10;
function shiftOf(u) {
  const m = ((sync[cur.id] || {})[u.seg] || {}).from || {};
  return r1(Object.keys(m).reduce((a, k) => (+k <= u.t0 + 0.001 ? a + m[k] : a), 0));
}
function applySync(list) {
  for (const u of list) {
    const d = shiftOf(u);
    const e = (((sync[cur.id] || {})[u.seg] || {}).end || {})[u.t0] || 0;
    u.start_sec = Math.max(0, u.t0 + d);
    u.end_sec = Math.max(u.start_sec + 0.5, u.t1 + d + e);
  }
}
function moveSync(kind, by) {
  const s = curSent();
  if (!s) return;
  const v = (sync[cur.id] = sync[cur.id] || {});
  if (kind === 'reset') delete v[s.seg];
  else {
    const c = (v[s.seg] = v[s.seg] || { from: {}, end: {} });
    c[kind][s.t0] = r1((c[kind][s.t0] || 0) + by);
  }
  local.set('ln.sync', sync);
  applySync(sents);
  if (step === 0) step = 1;
  renderShadow();
  playSent(s);
}
// Gemini가 받아 적은 시간은 어림값이라 앞뒤를 조금 넉넉하게 틂
function playSent(s, cb) {
  const pad = cur.source === 'gemini' ? 0.3 : 0;
  playClip(Math.max(0, s.start_sec - pad), s.end_sec + pad, cb);
}
let syncOpen = false;
function syncHtml(s) {
  if (!syncOpen) return `<button class="link" data-a="syncOpen">소리랑 문장이 안 맞아요</button>`;
  const d = shiftOf(s);
  return `<div class="box sync"><b>싱크 맞추기</b><div class="meta">누르면 0.5초씩 옮기고 다시 들려줘요. 이 문장부터 장면 끝까지 같이 맞춰져요.${
    d ? ` 지금 ${Math.abs(d)}초 ${d < 0 ? '앞으로' : '뒤로'} 옮겼어요.` : ''
  }</div>
    <button data-a="syncEarly">앞이 잘려요</button> <button data-a="syncLate">앞 문장이 들려요</button>
    <button data-a="syncEnd">끝이 잘려요</button> <button data-a="syncReset">원래대로</button>
    <button data-a="syncOpen">닫기</button></div>`;
}

let capScenes = []; // 자막 있는 영상의 장면들 (묶은 문장 번호로)
function setSents(rows) {
  const gem = cur.source === 'gemini';
  const base = gem ? [] : makeScenes(rows); // 장면은 묶기 전 문장으로 나눠서, 전에 끝낸 장면 번호가 그대로 맞음
  const cuts = new Set(base.map((c) => c.a));
  if (gem) rows.forEach((x, i) => i && Math.floor(x.start_sec / GWIN) !== Math.floor(rows[i - 1].start_sec / GWIN) && cuts.add(i));
  const here = route().sc != null ? curSent() : null; // 지금 하던 문장
  const units = groupShort(rows, cuts);
  const at = (raw) => {
    const k = units.findIndex((x) => x.raw >= raw);
    return k < 0 ? units.length : k;
  };
  let seg = -1;
  for (const u of units) {
    if (gem) seg = Math.floor(u.start_sec / GWIN);
    else while (base[seg + 1] && u.raw >= base[seg + 1].a) seg++;
    Object.assign(u, { seg, t0: u.start_sec, t1: u.end_sec });
  }
  capScenes = base.map((c) => ({ ...c, a: at(c.a), b: at(c.b) }));
  applySync(units);
  sents = units;
  const p = vp(cur.id);
  if (!p.u && rows.length) {
    // 묶기 전에 저장한 위치를 새 번호로 바꿈 (한 번만)
    p.u = 1;
    for (const k of Object.keys(p.at)) {
      let a = gem ? rows.findIndex((x) => x.start_sec >= k * GWIN - 0.01) : base[k] ? base[k].a : -1;
      if (a < 0) continue;
      const to = a + p.at[k];
      const end = gem ? rows.length : base[k].b;
      let n = units.filter((x) => x.raw >= a && x.raw < Math.min(to, end)).length;
      if (to < end && !units.some((x) => x.raw === to)) n--; // 묶음 가운데였으면 그 묶음부터
      p.at[k] = Math.max(0, n);
    }
    saveProg();
    if (route().sc != null) pos = p.at[scIdx] || 0;
  } else if (here && scenes[scIdx]) {
    // 해석이 오면서 묶음이 달라져도 하던 문장에 그대로 있게
    let k = -1;
    units.forEach((x, i) => x.idx <= here.idx && (k = i));
    const a = gem ? units.findIndex((x) => x.t0 >= scenes[scIdx].s - 0.01) : capScenes[scIdx] ? capScenes[scIdx].a : -1;
    if (k >= 0 && a >= 0 && k >= a) pos = k - a;
  }
}

// 영상마다 어디까지 했는지 (이 기기에 저장)
const prog = local.get('ln.prog', {});
function vp(id) {
  if (!prog[id]) prog[id] = { n: 0, done: [], at: {}, last: null };
  return prog[id];
}
const saveProg = () => local.set('ln.prog', prog);

let scenes = [];
let scIdx = 0; // 지금 장면
let pos = 0; // 장면 안에서 몇 번째 문장
let step = 0; // 0 듣기 전 · 1 가리고 들음 · 2 영어 봄 · 3 해석 봄 · 4 혼자 말하기
let watching = false; // 장면 통째로 보기
let watchEn = false; // 통째로 볼 때 영어 보이기
let introDone = false; // 처음 통째로 보기를 했는지
let clip = null; // 지금 트는 구간 { from, to, cb, armed, at, stopped }
let shadowKey = '';

function stopClip() {
  clip = null;
  try {
    if (ready) player.pauseVideo();
  } catch (e) {
    /* 무시 */
  }
}

function playClip(from, to, cb) {
  playFrom(from);
  clip = { from, to, cb: cb || null, armed: false, at: Date.now(), stopped: 0, reseek: 0 };
  markToday();
}

// 구간 끝에서 멈추기. 브라우저마다 재생 상태와 시간이 늦게 오기도 해서:
// - 옮겨 간 위치의 시간이 실제로 보인 뒤에만(armed) 끝났는지 판단
// - 멈추라는 말을 놓칠 수 있어서, 진짜 멈출 때까지 잠깐 동안 계속 말함
function clipTick(t, state) {
  const c = clip;
  if (!c) return false;
  const S = YT.PlayerState;
  const now = Date.now();
  if (c.stopped) {
    if (state === S.PAUSED || state === S.ENDED || now - c.stopped > 1500) clip = null;
    else player.pauseVideo();
    return true;
  }
  if (t >= c.from - 1.5 && t < c.to) c.armed = true;
  const waited = now - c.at;
  const past = t >= c.to + 0.15 && (c.armed || (waited > 2500 && t < c.to + 5 && state === S.PLAYING));
  if (past || (c.armed && state === S.ENDED)) {
    c.stopped = now;
    player.pauseVideo();
    if (c.cb) c.cb();
    return true;
  }
  // 엉뚱한 곳이 재생되고 있으면 (위치 이동을 놓친 경우) 다시 옮김
  if (!c.armed && waited > 3000 && state === S.PLAYING && c.reseek < 2) {
    c.reseek++;
    c.at = now;
    player.seekTo(Math.max(0, c.from - 0.05), true);
  }
  return false;
}

async function openVideo(id) {
  showStage(true);
  const r = route();
  const key = `${id}|${r.sc ?? ''}`;
  if (key !== shadowKey) {
    shadowKey = key;
    stopClip();
    watching = false;
    watchEn = false;
    introDone = false;
    step = 0;
    if (r.sc != null) {
      scIdx = +r.sc;
      pos = vp(id).at[scIdx] || 0;
      vp(id).last = scIdx;
      saveProg();
    }
  }
  let v = videos.find((x) => x.id === id);
  if (!v) {
    const { data } = await sb.from('videos').select('*').eq('id', id).maybeSingle();
    v = data;
  }
  if (!v) {
    location.hash = '';
    return;
  }
  if (!cur || cur.id !== v.id) {
    activeIdx = -1;
    repeatIdx = null;
    revealed = new Set();
    sents = [];
    capScenes = [];
  }
  cur = v;
  $('vTitle').textContent = v.title || '';
  cueVideo();
  syncCtrl();
  renderStudy();
  await loadSentences();
}

async function loadSentences() {
  if (!cur) return;
  const id = cur.id;
  const [{ data: v }, { data: rows, error }] = await Promise.all([
    sb.from('videos').select('*').eq('id', id).maybeSingle(),
    sb.from('sentences').select('idx,start_sec,end_sec,en,ko,expressions').eq('video_id', id).order('idx').limit(5000),
  ]);
  if (!cur || cur.id !== id) return;
  if (v) {
    cur = v;
    $('vTitle').textContent = v.title || '';
  }
  if (!error) setSents(rows || []);
  if (route().sc != null && (step === 4 || watching) && scenes.length) return; // 말하는 중엔 화면을 다시 그리지 않음
  renderStudy();
}

const kicked = new Set(); // 멈춘 작업을 이번에 이미 다시 깨웠는지
const STALE_MS = 3 * 60 * 1000;

function statusBox() {
  const v = cur;
  const total = sents.length;
  const done = sents.filter((s) => s.ko).length;
  const p = v.progress || {};
  if (!('updated_at' in v)) {
    return `<div class="box bad">Supabase 표를 새 버전으로 바꿔야 해요. SQL Editor에서 schema.sql 전체를 다시 Run 해 주세요.</div>`;
  }
  if (v.status === 'processing') {
    const stale = Date.now() - new Date(v.updated_at).getTime() > STALE_MS;
    if (stale && !kicked.has(v.id)) {
      kicked.add(v.id);
      callFn({ action: 'continue', video_id: v.id }).catch(() => {});
    }
    let msg = '영어 자막을 가져오는 중… (보통 몇 초면 끝나요)';
    if (p.stage === 'transcribe') {
      msg = `유튜브 자막을 못 가져와서 Gemini가 영상을 듣고 받아 적는 중… ${fmt(p.next || 0)}까지 했어요`;
    } else if (p.stage === 'translate' || total) {
      msg = `해석 만드는 중… ${done} / ${total}`;
    }
    return `<div class="box">${esc(msg)}<span class="meta"> 화면을 닫아도 계속 만들어져요.</span>${
      stale ? `<br><button data-a="resume">이어서 하기</button>` : ''
    }</div>`;
  }
  if (v.status === 'error') {
    return `<div class="box bad">${esc(v.error || '실패했어요.')}<br><button data-a="resume">멈춘 곳부터 다시</button> <button data-a="retry">처음부터 다시</button></div>`;
  }
  let h = '';
  if (v.source === 'gemini') h += `<p class="note">이 영상은 유튜브 자막이 없어서, 장면을 열면 Gemini가 그 장면만 듣고 받아 적어요. 시간이 조금 어긋날 수 있어요.</p>`;
  return h;
}

function sentHtml(s) {
  const ex = exHtml(s);
  const hidden = hideKo && !revealed.has(s.idx);
  return `<li class="s${s.idx === activeIdx ? ' on' : ''}${s.idx === repeatIdx ? ' rep' : ''}" data-i="${s.idx}">
    <span class="t">${fmt(s.start_sec)}</span>
    <div class="en">${esc(s.en)}</div>
    ${
      s.ko
        ? `<div class="kobox${hidden ? ' veil' : ''}" data-reveal="${s.idx}"><div class="ko">${esc(s.ko)}</div>${ex ? `<ul class="ex">${ex}</ul>` : ''}</div>`
        : `<div class="ko wait">해석 만드는 중</div>`
    }
  </li>`;
}

// 자막이 없던 영상: 영상 길이를 3분씩 나눈 게 장면 (그 장면을 열 때 받아 적음)
const GWIN = 180;
let durTimer = null;
function videoDur() {
  const m = local.get('ln.dur', {});
  if (m[cur.youtube_id]) return m[cur.youtube_id];
  try {
    const d = ready && loadedVid === cur.youtube_id ? player.getDuration() : 0;
    if (d > 0) {
      m[cur.youtube_id] = d;
      local.set('ln.dur', m);
      return d;
    }
  } catch (e) {
    /* 아직 모름 */
  }
  return 0;
}
function windowScenes() {
  const dur = videoDur();
  const endAt = (cur.progress || {}).end_at;
  const out = [];
  if (!dur) {
    clearTimeout(durTimer);
    durTimer = setTimeout(() => cur && renderStudy(), 1000);
    return out;
  }
  for (let s0 = 0; s0 < dur; s0 += GWIN) {
    if (endAt != null && s0 >= endAt) break;
    const e0 = Math.min(s0 + GWIN, dur);
    let a = sents.findIndex((x) => x.t0 >= s0 - 0.01);
    if (a < 0) a = sents.length;
    let b = sents.findIndex((x) => x.t0 >= e0);
    if (b < 0) b = sents.length;
    out.push({ a, b, s: s0, e: e0, win: true });
  }
  return out;
}
// 장면을 서버에 보낼 때 쓰는 구간 (다음 장면 시작 전까지)
function sceneRange(k) {
  const c = scenes[k];
  if (c.win) return [c.s, c.e];
  const nx = scenes[k + 1];
  return [Math.floor(c.s), Math.ceil(nx ? nx.s : c.e + 5)];
}
const sceneReady = (c) => c.b > c.a && sents.slice(c.a, c.b).every((x) => x.ko);

// 장면 하나만 해석 만들기 (열 때, 그리고 끝나 갈 때 다음 장면 미리)
const partBusy = new Set();
const partErr = {};
const partTries = {};
async function ensurePart(k) {
  if (!cur || !scenes[k]) return;
  const c = scenes[k];
  const heard = (cur.progress || {}).heard || [];
  const needHear = c.win && !heard.includes(c.s);
  if (!needHear && sceneReady(c)) return;
  const key = `${cur.id}|${k}`;
  if (partBusy.has(key) || partErr[key]) return; // 실패하면 자동으로 다시 안 함 (버튼으로)
  partTries[key] = (partTries[key] || 0) + 1;
  if (partTries[key] > 3) return; // 같은 장면을 계속 부르지 않게
  partBusy.add(key);
  if (scIdx === k && route().sc != null) setTimeout(() => cur && !watching && step !== 4 && renderStudy(), 0);
  const vid = cur.id;
  const [from, to] = sceneRange(k);
  try {
    for (let n = 0; n < 6; n++) {
      const r = await callFn({ action: 'part', video_id: vid, from, to });
      if (!cur || cur.id !== vid) break;
      if (!r.left || !r.done) break;
    }
  } catch (e) {
    partErr[key] = e.message;
  } finally {
    partBusy.delete(key);
  }
  if (cur && cur.id === vid) {
    await loadSentences();
    if (partErr[key]) renderStudy();
  }
}
function partState(k) {
  const key = `${cur.id}|${k}`;
  return { busy: partBusy.has(key), err: partErr[key] };
}

function renderStudy() {
  if (!cur) return;
  scenes = cur.source === 'gemini' ? windowScenes() : capScenes;
  const p = vp(cur.id);
  if (p.n !== scenes.length && cur.status === 'ready') {
    p.n = scenes.length;
    saveProg();
  }
  const r = route();
  document.body.classList.toggle('listmode', !!r.all);
  if (r.all) return renderAll();
  if (r.sc != null && scenes[+r.sc]) return renderShadow();
  return renderScenes();
}

function renderScenes() {
  const p = vp(cur.id);
  const items = scenes
    .map((c, k) => {
      const n = c.b - c.a;
      const at = Math.min(p.at[k] || 0, n);
      const ps = partState(k);
      const state = p.done.includes(k)
        ? '끝냄'
        : ps.busy
          ? '해석 만드는 중'
          : !n
            ? '열면 만들어요'
            : at
              ? `${at} / ${n} 문장`
              : `${n} 문장${sceneReady(c) ? '' : ' · 열면 해석해요'}`;
      return `<li><button class="scene${k === p.last ? ' last' : ''}" data-sc="${k}">
        <span class="t">${fmt(c.s)}</span>
        <span class="sc-body"><b>장면 ${k + 1}</b><span class="meta">${state}${k === p.last ? ' · 마지막으로 한 곳' : ''}</span>
        <span class="first">${esc(n ? sents[c.a].en : `${fmt(c.s)} ~ ${fmt(c.e)}`)}</span></span>
      </button></li>`;
    })
    .join('');
  view(`${statusBox()}
    ${scenes.length ? `<p class="meta">장면을 골라요. 해석은 연 장면만 그때 만들어요. 통째로 보고, 한 문장씩 따라 하고, 다시 통째로 봐요.</p><ol class="scenes">${items}</ol>
    <p class="note"><button class="link" data-a="all">전체 문장 한 번에 보기</button></p>` : ''}`);
}

const STEP_HINT = [
  '귀로만 먼저 들어요. 영어도 해석도 가려져 있어요.',
  '뭐라고 했는지 떠올려 봐요. 안 들리면 다시 듣기.',
  '영어를 보고 무슨 뜻일지 생각해 봐요.',
  '이제 따라 하기. 소리를 들으면서 겹쳐서 같이 말해요.',
  '이제 혼자 한 번 말해요. 다 했으면 다음 문장.',
];
const STEP_BTN = ['듣기', '영어 보기', '해석 보기', '따라 하기', '다음 문장'];

function renderShadow() {
  const c = scenes[scIdx];
  const n = c.b - c.a;
  ensurePart(scIdx);
  if (n && pos >= n - 5) ensurePart(scIdx + 1); // 끝나 가면 다음 장면 미리
  const ps = partState(scIdx);
  if (!n) {
    view(`<div class="shad">
      <div class="sh-top"><span>장면 ${scIdx + 1} / ${scenes.length}</span><span>${fmt(c.s)} ~ ${fmt(c.e)}</span></div>
      ${
        ps.err
          ? `<div class="box bad">${esc(ps.err)}<br><button data-a="partRetry">다시 해 보기</button></div>`
          : ps.busy || (c.win && !((cur.progress || {}).heard || []).includes(c.s))
            ? `<p class="step">이 장면 문장과 해석을 만드는 중이에요. 1분쯤 걸려요.</p>`
            : `<p class="step">이 장면엔 영어 대사가 없어요.</p>`
      }
      <div class="acts col"><button data-a="toScenes">장면 목록</button></div></div>`);
    return;
  }
  const top = `<div class="sh-top"><span>장면 ${scIdx + 1} / ${scenes.length}</span><span>${Math.min(pos + 1, n)} / ${n}</span></div>
    <div class="bar"><i style="width:${(Math.min(pos, n) / n) * 100}%"></i></div>`;
  if (watching) {
    view(`<div class="shad">${top}
      <p class="step">${pos >= n ? '다시 통째로 보는 중. 처음보다 얼마나 더 들리는지 봐요.' : '통째로 보는 중. 다 안 들려도 괜찮아요. 무슨 상황인지만 봐요.'}</p>
      <div id="wLine" class="say"${watchEn ? '' : ' hidden'}></div>
      <div class="acts two"><button data-a="wEn">${watchEn ? '영어 가리기' : '영어 보기'}</button>
      <button data-a="wStop">${pos >= n ? '그만 보기' : '한 문장씩 하기'}</button></div></div>`);
    return;
  }
  if (pos === 0 && step === 0 && !introDone) {
    view(`<div class="shad">${top}
      <h1>먼저 통째로 보기</h1>
      <p class="meta">장면을 멈추지 않고 한 번 봐요. 그다음 ${n}문장을 하나씩 따라 하고, 마지막에 다시 한 번 통째로 봐요.</p>
      <div class="acts col">
        <button class="main" data-a="watch">장면 통째로 보기</button>
        <button data-a="skipIntro">건너뛰고 한 문장씩 하기</button>
      </div></div>`);
    return;
  }
  if (pos >= n) {
    const next = scenes[scIdx + 1];
    view(`<div class="shad done">${top}
      <h1>장면 ${scIdx + 1} 끝</h1>
      <p class="meta">문장 ${n}개를 다 따라 했어요. 이제 다시 통째로 보면서 얼마나 더 들리는지 봐요.</p>
      <div class="acts col">
        <button class="main" data-a="watch">다시 통째로 보기</button>
        ${next ? `<button data-a="nextScene">다음 장면 (장면 ${scIdx + 2})</button>` : '<p class="meta">이 영상의 마지막 장면이에요.</p>'}
        <button data-a="again">이 장면 처음부터 다시</button>
        <button data-a="toScenes">장면 목록</button>
      </div></div>`);
    return;
  }
  const s = sents[c.a + pos];
  const ex = exHtml(s, true);
  const ko = s.ko
    ? `<div class="ko big">${esc(s.ko)}</div>${ex ? `<ul class="ex">${ex}</ul>` : ''}`
    : `<div class="ko wait">${ps.err ? '해석을 아직 못 만들었어요' : '해석 만드는 중… 잠깐만요'}</div>`;
  const dur = Math.max(1.5, (s.end_sec - s.start_sec) * 1.4 + 1);
  view(`<div class="shad">${top}
    ${ps.err && !s.ko ? `<div class="box bad">${esc(ps.err)}<br><button data-a="partRetry">다시 해 보기</button></div>` : ''}
    ${syncOpen ? syncHtml(s) : ''}
    <p class="step">${STEP_HINT[step]}</p>
    <div class="say${step >= 2 ? '' : ' hidden'}"${step >= 2 ? '' : ' aria-label="가려진 영어 문장"'}>${esc(s.en)}</div>
    <div class="kobox${step >= 3 ? '' : ' veil'}">${ko}</div>
    ${step === 4 ? `<div class="timer"><i style="animation-duration:${dur}s"></i></div>` : ''}
    <button class="main wide" data-a="sMain">${STEP_BTN[step]}</button>
    <div class="acts four">
      <button data-a="sPrev" ${pos === 0 ? 'disabled' : ''}>이전</button>
      <button data-a="sAgain">다시 듣기</button>
      <button data-a="slow" class="${rate < 1 ? 'on' : ''}">느리게</button>
      <button data-a="sSkip">넘기기</button>
    </div>${syncOpen ? '' : syncHtml(s)}</div>`);
}

function endWatch() {
  watching = false;
  introDone = true;
  renderStudy();
}

function curSent() {
  const c = scenes[scIdx];
  return c ? sents[c.a + pos] : null;
}

function savePos() {
  const p = vp(cur.id);
  p.at[scIdx] = pos;
  p.last = scIdx;
  const c = scenes[scIdx];
  if (c && pos >= c.b - c.a && !p.done.includes(scIdx)) p.done.push(scIdx);
  saveProg();
}

function shadowMain() {
  const s = curSent();
  if (!s) return;
  if (step === 0) {
    step = 1;
    renderShadow();
    playSent(s);
  } else if (step === 1 || step === 2) {
    step++;
    renderShadow();
  } else if (step === 3) {
    playSent(s, () => {
      step = 4;
      renderShadow();
    });
  } else nextSentence();
}

// 다음 문장으로 (남은 단계가 있어도 바로 넘어감)
function nextSentence() {
  const c = scenes[scIdx];
  if (!c || pos >= c.b - c.a) return;
  stopClip();
  pos++;
  savePos();
  const nx = pos < c.b - c.a ? curSent() : null;
  step = nx ? 1 : 0;
  renderShadow();
  if (nx) playSent(nx);
}

function renderAll() {
  const list = sents.map(sentHtml).join('');
  const keep = $('view').scrollTop;
  view(`${statusBox()}<ol class="sents">${list}</ol>`);
  $('view').scrollTop = keep;
}

function setActive(i) {
  if (i === activeIdx) return;
  const old = document.querySelector('.s.on');
  if (old) old.classList.remove('on');
  activeIdx = i;
  const el = document.querySelector(`.s[data-i="${i}"]`);
  if (!el) return;
  el.classList.add('on');
  if (Date.now() - lastUserScroll > 4000) {
    const box = $('view');
    const top = el.offsetTop - box.clientHeight / 3; // main이 기준(position: relative)
    box.scrollTo({ top, behavior: 'smooth' });
  }
}

function setRepeat(i) {
  repeatIdx = i;
  document.querySelectorAll('.s.rep').forEach((e) => e.classList.remove('rep'));
  if (i != null) {
    const el = document.querySelector(`.s[data-i="${i}"]`);
    if (el) el.classList.add('rep');
  }
  syncCtrl();
}

function syncCtrl() {
  const on = repeatIdx != null;
  $('bRepeat').classList.toggle('on', on);
  $('bRepeat').setAttribute('aria-pressed', String(on));
  $('bKo').classList.toggle('on', hideKo);
  $('bKo').setAttribute('aria-pressed', String(hideKo));
  $('bKo').textContent = hideKo ? '해석 보기' : '해석 가리기';
  document.querySelectorAll('.rate').forEach((b) => b.classList.toggle('on', +b.dataset.r === rate));
}

// ---------- 유튜브 플레이어 (youtube.com: 프리미엄 로그인이 이어져서 광고가 안 나오게) ----------
let player = null;
let ready = false;
let loadedVid = null;
let everPlayed = false;

window.onYouTubeIframeAPIReady = () => {
  player = new YT.Player('player', {
    host: 'https://www.youtube.com',
    width: '100%',
    height: '100%',
    playerVars: { playsinline: 1, rel: 0, iv_load_policy: 3, modestbranding: 1, cc_load_policy: 0, fs: 0 },
    events: {
      onReady: () => {
        ready = true;
        cueVideo();
      },
      onStateChange: (e) => {
        if (e.data === YT.PlayerState.PLAYING) {
          everPlayed = true;
          $('tapHint').hidden = true;
          try {
            if (player.getPlaybackRate() !== rate) player.setPlaybackRate(rate);
          } catch (err) {
            /* 무시 */
          }
        }
      },
    },
  });
};

function cueVideo() {
  if (!ready || !cur || loadedVid === cur.youtube_id) return;
  player.cueVideoById({ videoId: cur.youtube_id });
  loadedVid = cur.youtube_id;
}

function playFrom(s) {
  if (!ready) return;
  if (loadedVid !== cur.youtube_id) {
    player.loadVideoById({ videoId: cur.youtube_id, startSeconds: Math.max(0, s - 0.05) });
    loadedVid = cur.youtube_id;
  } else {
    player.seekTo(Math.max(0, s - 0.05), true);
    player.playVideo();
  }
  try {
    player.setPlaybackRate(rate);
  } catch (e) {
    /* 무시 */
  }
  // 아이폰이 처음 재생을 막으면 영상을 직접 한 번 누르게 안내
  if (!everPlayed) {
    setTimeout(() => {
      if (!everPlayed) $('tapHint').hidden = false;
    }, 1800);
  }
}

function findIdx(t) {
  let lo = 0;
  let hi = sents.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const m = (lo + hi) >> 1;
    if (sents[m].start_sec <= t + 0.05) {
      ans = m;
      lo = m + 1;
    } else hi = m - 1;
  }
  return ans >= 0 ? sents[ans].idx : -1;
}

// 문제 찾기용: 쉐도잉 화면 맨 위 "장면 1 / 20" 줄을 누르면 재생 상태가 보임
let dbg = false;
function dbgLine(t, state) {
  const el = document.querySelector('.sh-top');
  if (!el) return;
  let d = $('dbg');
  if (!d) {
    d = document.createElement('div');
    d.id = 'dbg';
    d.className = 'meta';
    el.after(d);
  }
  d.textContent = `상태 ${state} · 시간 ${t.toFixed(1)} · ${clip ? `멈출 곳 ${clip.to.toFixed(1)}${clip.armed ? '' : ' (이동 중)'}${clip.stopped ? ' (멈추는 중)' : ''}` : '멈출 곳 없음'}`;
}

// 0.1초마다: 지금 문장 표시, 한 문장 반복
setInterval(() => {
  if (!ready || !cur || $('stage').hidden || !sents.length) return;
  let t = 0;
  let state = -1;
  try {
    t = player.getCurrentTime() || 0;
    state = player.getPlayerState();
  } catch (e) {
    return;
  }
  if (dbg) dbgLine(t, state);
  if (clipTick(t, state)) return;
  if (watching && state === YT.PlayerState.PLAYING) {
    const el = $('wLine');
    const i = findIdx(t);
    const s = sents.find((x) => x.idx === i);
    if (el && s && el.textContent !== s.en) el.textContent = s.en;
    return;
  }
  if (!route().all) return;
  if (repeatIdx != null && state === YT.PlayerState.PLAYING) {
    const s = sents.find((x) => x.idx === repeatIdx);
    if (s && (t >= s.end_sec + 0.25 || t < s.start_sec - 1)) {
      player.seekTo(Math.max(0, s.start_sec - 0.05), true);
      return;
    }
  }
  if (state === YT.PlayerState.PLAYING) setActive(findIdx(t));
}, 100);

// 만드는 중이면 30초마다 새로 확인 (실시간 연결이 끊겨도 진행 상황이 보이게, 멈추면 다시 깨우기)
setInterval(() => {
  if (cur && cur.status === 'processing' && !document.hidden && route().v) loadSentences();
}, 30000);

// ---------- 외울 표현 (저장 → 알림 문제 → 알았어/몰랐어) ----------
let cards = null; // null이면 아직 못 불러옴
let cardErr = false;
const GAP = [1, 3, 7, 14]; // 맞힌 횟수별로 며칠 뒤에 다시 물어볼지 (4번 맞히면 외운 표현)
const TIMES = '아침 8시, 오후 4시 반, 밤 10시';
const TZ = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Seoul'; // 이 기기가 있는 곳의 시간대
const kday = (plus = 0) => {
  const d = new Date();
  d.setDate(d.getDate() + plus);
  return ymd(d);
};
const dueCards = () => (cards || []).filter((c) => !c.done && c.due <= kday());

async function loadCards() {
  const { data, error } = await sb.from('cards').select('*').order('created_at', { ascending: false }).limit(2000);
  cardErr = !!error;
  if (!error) cards = data || [];
}
function cardLine() {
  if (!cards) return '';
  if (!cards.length) return '저장한 표현이 여기 모여요';
  const d = dueCards().length;
  return d ? `오늘 복습 ${d}개` : `${cards.length}개 · 오늘 복습 끝`;
}

const findCard = (en, ko) => (cards || []).find((c) => c.en === en && c.ko === ko);
// k: 표현 번호, 'all'이면 문장 전체
function pickExpr(s, k) {
  if (k === 'all') return { en: s.en, ko: s.ko };
  const x = (s.expressions || [])[+k];
  return x ? { en: x.phrase, ko: x.meaning } : null;
}
function saveBtn(s, k) {
  const x = pickExpr(s, k);
  const on = x && findCard(x.en, x.ko);
  return `<button class="save${on ? ' on' : ''}" data-save="${s.idx}" data-k="${k}">${on ? '저장됨' : k === 'all' ? '문장 저장' : '저장'}</button>`;
}
function exHtml(s, whole) {
  const li = (s.expressions || []).map(
    (x, k) => `<li><span><span class="mark">${esc(x.phrase)}</span> ${esc(x.meaning)}</span>${saveBtn(s, k)}</li>`
  );
  if (whole && s.ko) li.push(`<li><span class="meta">이 문장 통째로</span>${saveBtn(s, 'all')}</li>`);
  return li.join('');
}
async function toggleSave(b) {
  const s = sents.find((x) => x.idx === +b.dataset.save);
  const x = s && pickExpr(s, b.dataset.k);
  if (!x || !cur) return;
  b.disabled = true;
  const old = findCard(x.en, x.ko);
  const { data, error } = old
    ? await sb.from('cards').delete().eq('id', old.id)
    : await sb
        .from('cards')
        .insert({ en: x.en, ko: x.ko, video_id: cur.id, idx: s.idx, sent_en: s.en, sent_ko: s.ko, due: kday() })
        .select()
        .maybeSingle();
  b.disabled = false;
  if (error && error.code !== '23505') return alert('저장을 못 했어요. 인터넷을 확인하고 다시 눌러 주세요.');
  if (old) cards = cards.filter((c) => c !== old);
  else if (data) cards = [data, ...(cards || [])];
  else await loadCards();
  const on = !!findCard(x.en, x.ko);
  b.classList.toggle('on', on);
  b.textContent = on ? '저장됨' : b.dataset.k === 'all' ? '문장 저장' : '저장';
}

// --- 내 표현 목록 ---
async function renderWords() {
  showStage(false);
  header();
  const back = `<button class="link" data-a="home">← 영상 목록</button>`;
  if (!cards) {
    return view(`${back}<h1>내 표현</h1>${
      cardErr ? `<div class="err">표현을 못 불러왔어요. 인터넷을 확인하고 다시 열어 주세요.</div>` : `<p class="meta">불러오는 중…</p>`
    }`);
  }
  const d = dueCards().length;
  const row = (c) => `<li><div><div class="en">${esc(c.en)}</div><div class="ko">${esc(c.ko)}</div>
    <div class="meta">${c.done ? '외웠어요' : c.due <= kday() ? '오늘 복습' : `${+c.due.slice(5, 7)}월 ${+c.due.slice(8)}일에 다시`}${c.box && !c.done ? ` · ${c.box}번 맞힘` : ''}</div></div>
    <button class="save" data-drop="${esc(c.id)}">빼기</button></li>`;
  const now = cards.filter((c) => !c.done);
  const done = cards.filter((c) => c.done);
  view(`${back}<h1>내 표현</h1>
    ${d ? `<button class="main wide" data-a="quiz">오늘 복습 ${d}개 하기</button>` : ''}
    ${cards.length ? '' : `<p class="meta">아직 없어요. 한 문장씩 따라 하다가 해석이 나오면, 표현 옆의 저장을 눌러요. 하루에 3~5개면 충분해요.</p>`}
    <div id="alarm" class="box">알림 상태 보는 중…</div>
    ${now.length ? `<h2>외우는 중 ${now.length}</h2><ul class="cards">${now.map(row).join('')}</ul>` : ''}
    ${done.length ? `<h2>외운 표현 ${done.length}</h2><ul class="cards">${done.map(row).join('')}</ul>` : ''}`);
  renderAlarm();
}

// --- 문제 풀기 ---
let quizId = null;
let shown = false;
function renderQuiz() {
  showStage(false);
  header();
  if (!cards) return renderWords();
  const want = route().q;
  let c = cards.find((x) => x.id === quizId);
  if (!c && want !== 'next') c = cards.find((x) => x.id === want);
  if (!c) c = dueCards()[dueCards().length - 1]; // 먼저 저장한 것부터
  if (!c) {
    return view(`<h1>오늘 복습 끝</h1><p class="meta">틀린 건 내일, 맞힌 건 며칠 뒤에 다시 물어볼게요.</p>
      <div class="acts col"><button class="main" data-a="words">내 표현 보기</button><button data-a="home">영상 목록</button></div>`);
  }
  if (c.id !== quizId) shown = false;
  quizId = c.id;
  view(`<button class="link" data-a="words">← 내 표현</button>
    <div class="shad quiz">
      <p class="step">영어로 뭐였지? 소리 내서 먼저 말해 봐요.</p>
      <div class="qko">${esc(c.ko)}</div>
      ${c.sent_ko && c.sent_ko !== c.ko ? `<p class="meta">장면에서: ${esc(c.sent_ko)}</p>` : ''}
      ${
        shown
          ? `<div class="say"><span class="mark">${esc(c.en)}</span></div>
             ${c.sent_en && c.sent_en !== c.en ? `<p class="qsent">${esc(c.sent_en)}</p>` : ''}
             ${'speechSynthesis' in window ? `<button data-a="qSay">소리 듣기</button>` : ''}
             <div class="acts two"><button data-a="qNo">몰랐어</button><button class="main" data-a="qYes">알았어</button></div>`
          : `<button class="main wide" data-a="qShow">답 보기</button>`
      }
    </div>`);
}
async function grade(ok) {
  const c = (cards || []).find((x) => x.id === quizId);
  if (!c) return;
  document.querySelectorAll('.quiz button').forEach((x) => (x.disabled = true));
  const early = c.due > kday(); // 아직 때가 아닌데 맞힌 건 단계를 안 올림
  let up = null;
  if (!ok) up = { box: 0, due: kday(GAP[0]), done: false };
  else if (!early && !c.done) {
    const box = c.box + 1;
    up = { box, due: kday(GAP[Math.min(box, 3)]), done: box >= 4 };
  }
  if (up) {
    const { error } = await sb.from('cards').update(up).eq('id', c.id);
    if (error) {
      renderQuiz();
      return alert('기록을 못 했어요. 인터넷을 확인하고 다시 눌러 주세요.');
    }
    Object.assign(c, up);
  }
  markToday();
  quizId = null;
  shown = false;
  if (route().q === 'next') renderQuiz();
  else location.hash = 'q=next';
}
function sayIt(text) {
  const u = new SpeechSynthesisUtterance(text);
  u.lang = 'en-US';
  u.rate = 0.95;
  speechSynthesis.cancel();
  speechSynthesis.speak(u);
}

// --- 알림 켜기 ---
const canPush = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
const isPhone = /iPhone|iPad|iPod/.test(navigator.userAgent) || (/Mac/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
const inApp = () => navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;
async function mySub() {
  const reg = await navigator.serviceWorker.getRegistration();
  return reg && reg.pushManager ? reg.pushManager.getSubscription() : null;
}
async function renderAlarm(msg) {
  const put = (h) => {
    const el = $('alarm');
    if (el) el.innerHTML = h + (msg ? `<div class="${msg.ok ? 'note' : 'err'}">${esc(msg.t)}</div>` : '');
  };
  if (isPhone && !inApp()) {
    return put(`<b>알림 받기</b><br>아이폰은 홈 화면에 추가한 앱에서만 알림을 켤 수 있어요.
      <ol class="how"><li>브라우저의 공유 버튼(Share)을 눌러요.</li><li>Add to Home Screen을 눌러요.</li><li>홈 화면의 Shadowing을 열고 로그인해요.</li><li>이 화면으로 와서 알림 켜기를 눌러요.</li></ol>`);
  }
  if (!canPush()) return put('이 브라우저에서는 알림을 켤 수 없어요. 아이폰은 iOS 16.4 이상이어야 해요.');
  if (Notification.permission === 'denied') {
    return put('알림이 막혀 있어요. 아이폰 Settings → Notifications → Shadowing에서 Allow Notifications를 켜 주세요.');
  }
  const sub = await mySub().catch(() => null);
  if (sub && Notification.permission === 'granted') {
    return put(`<b>알림이 켜져 있어요</b><br>${TIMES}에 하나씩 물어봐요.<br>
      <button data-a="pushTest">지금 하나 보내 보기</button> <button data-a="pushOff">알림 끄기</button>`);
  }
  put(`<b>알림 받기</b><br>${TIMES}에 표현을 하나씩 물어봐요.<br><button class="main" data-a="pushOn">알림 켜기</button>`);
}
async function pushOn() {
  // 허락 창은 버튼을 누른 바로 그 순간에 물어봐야 뜸
  const ok = await Notification.requestPermission();
  if (ok !== 'granted') return renderAlarm({ t: '허용을 눌러야 알림을 보낼 수 있어요.' });
  try {
    const { key } = await callFn({ action: 'key' }, 'remind');
    const raw = Uint8Array.from(atob(key.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
    const reg = await navigator.serviceWorker.ready;
    const old = await reg.pushManager.getSubscription();
    if (old) await old.unsubscribe();
    const j = (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: raw })).toJSON();
    const { error } = await sb.from('push_subs').upsert({ endpoint: j.endpoint, p256dh: j.keys.p256dh, auth: j.keys.auth, tz: TZ });
    if (error) throw error;
    renderAlarm({ ok: 1, t: '켰어요.' });
  } catch (e) {
    const s = await mySub().catch(() => null);
    if (s) await s.unsubscribe().catch(() => {}); // 반만 켜진 채로 두지 않게
    renderAlarm({ t: `못 켰어요: ${e.message}` });
  }
}
// 다른 나라로 가도 그곳 시간에 맞게 오도록, 앱을 열 때 시간대를 맞춤
async function syncTz() {
  if (!canPush()) return;
  const s = await mySub().catch(() => null);
  if (s) await sb.from('push_subs').update({ tz: TZ }).eq('endpoint', s.endpoint);
}
async function pushOff() {
  const s = await mySub().catch(() => null);
  if (s) {
    await sb.from('push_subs').delete().eq('endpoint', s.endpoint);
    await s.unsubscribe().catch(() => {});
  }
  renderAlarm({ ok: 1, t: '껐어요.' });
}
async function pushTest() {
  try {
    const r = await callFn({ action: 'test' }, 'remind');
    renderAlarm(r.sent ? { ok: 1, t: '보냈어요. 몇 초 안에 와요.' } : { t: '못 보냈어요. 알림을 껐다가 다시 켜 주세요.' });
  } catch (e) {
    renderAlarm({ t: `못 보냈어요: ${e.message}` });
  }
}
// 앱이 켜진 채로 알림을 누르면 서비스 워커가 어느 문제인지 알려 줌
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.addEventListener('message', (e) => {
    if (e.data && typeof e.data.go === 'string' && e.data.go.startsWith('q=')) location.hash = e.data.go;
  });
}

// ---------- 실시간 동기화 ----------
let channel = null;
let timerLib = null;
let timerSent = null;
function subscribe() {
  if (channel) sb.removeChannel(channel);
  channel = sb
    .channel('ln-sync')
    .on('postgres_changes', { event: '*', schema: 'public', table: 'videos' }, () => {
      clearTimeout(timerLib);
      timerLib = setTimeout(async () => {
        await loadLibrary();
        if (cur && route().v) loadSentences();
      }, 400);
    })
    .on('postgres_changes', { event: '*', schema: 'public', table: 'sentences' }, (p) => {
      const vid = (p.new && p.new.video_id) || (p.old && p.old.video_id);
      if (cur && vid && vid !== cur.id) return;
      clearTimeout(timerSent);
      timerSent = setTimeout(loadSentences, 500);
    })
    .subscribe();
}

// ---------- 화면 이동 ----------
const route = () => Object.fromEntries(new URLSearchParams(location.hash.slice(1)));
function onRoute() {
  if (!user) return;
  const r = route();
  if (r.v) openVideo(r.v);
  else if (r.w || r.q) {
    cur = null;
    shadowKey = '';
    stopClip();
    quizId = null;
    shown = false;
    if (r.q) renderQuiz();
    else renderWords();
  } else {
    cur = null;
    shadowKey = '';
    stopClip();
    try {
      if (ready) player.pauseVideo();
    } catch (e) {
      /* 무시 */
    }
    renderLibrary();
  }
}
window.addEventListener('hashchange', onRoute);

// ---------- 버튼 ----------
document.addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target;
  if (f.id === 'setupForm') {
    const url = $('sUrl').value.trim();
    const key = $('sKey').value.trim();
    if (!/^https:\/\/.+/.test(url)) return renderSetup('URL은 https:// 로 시작해야 해요.');
    if (/^sb_secret_/.test(key) || /service_role/.test(atobSafe(key))) return renderSetup('이건 비밀 키예요. anon(또는 publishable) 키를 넣어 주세요.');
    cfg = { url, key };
    local.set('ln.cfg', cfg);
    start();
  } else if (f.id === 'loginForm') {
    const { error } = await sb.auth.signInWithPassword({ email: $('lEmail').value.trim(), password: $('lPw').value });
    if (error) renderLogin(error.message.includes('Invalid') ? '이메일이나 비밀번호가 맞지 않아요.' : error.message);
  } else if (f.id === 'addForm') {
    addVideo($('url').value.trim());
  }
});

function atobSafe(k) {
  try {
    return atob(k.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'));
  } catch (e) {
    return '';
  }
}

document.addEventListener('click', async (e) => {
  const open = e.target.closest('[data-open]');
  if (open) {
    location.hash = `v=${open.dataset.open}`;
    return;
  }
  if (e.target.closest('.sh-top')) {
    dbg = !dbg;
    if (!dbg) $('dbg')?.remove();
    return;
  }
  const sv = e.target.closest('[data-save]');
  if (sv && !sv.closest('.veil')) {
    toggleSave(sv);
    return;
  }
  const dr = e.target.closest('[data-drop]');
  if (dr) {
    const c = cards.find((x) => x.id === dr.dataset.drop);
    if (!c || !confirm(`"${c.en}"을(를) 내 표현에서 뺄까요?`)) return;
    const { error } = await sb.from('cards').delete().eq('id', c.id);
    if (error) return alert('못 뺐어요. 인터넷을 확인하고 다시 눌러 주세요.');
    cards = cards.filter((x) => x !== c);
    renderWords();
    return;
  }
  const sc = e.target.closest('[data-sc]');
  if (sc && cur) {
    location.hash = `v=${cur.id}&sc=${sc.dataset.sc}`;
    return;
  }
  // 가려진 곳을 누르면 한 단계씩 열림 (영어 → 해석)
  if (route().sc != null && e.target.closest('.shad .veil, .shad .say.hidden')) {
    step = step < 2 ? 2 : 3;
    renderShadow();
    return;
  }
  const veil = e.target.closest('.veil');
  if (veil) {
    revealed.add(+veil.dataset.reveal);
    veil.classList.remove('veil');
    return;
  }
  const row = e.target.closest('.s[data-i]');
  if (row && !e.target.closest('button')) {
    const i = +row.dataset.i;
    const s = sents.find((x) => x.idx === i);
    if (!s) return;
    if (repeatIdx != null) setRepeat(i);
    setActive(i);
    lastUserScroll = 0;
    playFrom(s.start_sec);
    markToday();
    return;
  }
  const b = e.target.closest('[data-a]');
  if (!b) return;
  const a = b.dataset.a;
  const r0 = route();
  if (a === 'back') location.hash = r0.v && (r0.sc != null || r0.all) ? `v=${r0.v}` : '';
  else if (a === 'all' && cur) location.hash = `v=${cur.id}&all=1`;
  else if (a === 'toScenes' && cur) location.hash = `v=${cur.id}`;
  else if (a === 'home') location.hash = '';
  else if (a === 'words') location.hash = 'w=1';
  else if (a === 'quiz') location.hash = 'q=next';
  else if (a === 'qShow') {
    shown = true;
    renderQuiz();
  } else if (a === 'qYes' || a === 'qNo') grade(a === 'qYes');
  else if (a === 'qSay') sayIt(cards.find((x) => x.id === quizId)?.en || '');
  else if (a === 'pushOn' || a === 'pushOff' || a === 'pushTest') {
    b.disabled = true;
    ({ pushOn, pushOff, pushTest })[a]();
  }
  else if (a === 'syncOpen') {
    syncOpen = !syncOpen;
    if (step === 4) {
      stopClip();
      step = 3;
    }
    renderShadow();
  } else if (a === 'syncEarly') moveSync('from', -0.5);
  else if (a === 'syncLate') moveSync('from', 0.5);
  else if (a === 'syncEnd') moveSync('end', 0.5);
  else if (a === 'syncReset') moveSync('reset');
  else if (a === 'sMain') shadowMain();
  else if (a === 'sSkip') nextSentence();
  else if (a === 'partRetry') {
    delete partErr[`${cur.id}|${scIdx}`];
    delete partTries[`${cur.id}|${scIdx}`];
    renderShadow();
  }
  else if (a === 'sAgain') {
    const s = curSent();
    if (s) {
      if (step === 0) {
        step = 1;
        renderShadow();
      }
      playSent(s);
    }
  } else if (a === 'sPrev') {
    if (pos > 0) {
      pos--;
      savePos();
      step = 1;
      renderShadow();
      const s = curSent();
      playSent(s);
    }
  } else if (a === 'slow') {
    rate = rate < 1 ? 1 : 0.75;
    local.set('ln.rate', rate);
    try {
      if (ready) player.setPlaybackRate(rate);
    } catch (err) {
      /* 무시 */
    }
    syncCtrl();
    if (step !== 4) renderShadow();
    else b.classList.toggle('on', rate < 1);
  } else if (a === 'watch') {
    const c = scenes[scIdx];
    watching = true;
    watchEn = false;
    renderShadow();
    playClip(c.s, c.e, endWatch);
  } else if (a === 'wStop') {
    stopClip();
    endWatch();
  } else if (a === 'wEn') {
    watchEn = !watchEn;
    $('wLine').hidden = !watchEn;
    b.textContent = watchEn ? '영어 가리기' : '영어 보기';
  } else if (a === 'skipIntro') {
    introDone = true;
    shadowMain();
  } else if (a === 'nextScene' && cur) location.hash = `v=${cur.id}&sc=${scIdx + 1}`;
  else if (a === 'again') {
    pos = 0;
    step = 0;
    introDone = false;
    savePos();
    renderShadow();
  }
  else if (a === 'repeat') {
    setRepeat(repeatIdx != null ? null : activeIdx >= 0 ? activeIdx : sents.length ? sents[0].idx : null);
  } else if (a === 'rate') {
    rate = +b.dataset.r;
    local.set('ln.rate', rate);
    try {
      if (ready) player.setPlaybackRate(rate);
    } catch (err) {
      /* 무시 */
    }
    syncCtrl();
  } else if (a === 'ko') {
    hideKo = !hideKo;
    revealed = new Set();
    local.set('ln.hideKo', hideKo);
    syncCtrl();
    renderStudy();
  } else if (a === 'paste') {
    try {
      const t = await navigator.clipboard.readText();
      if (t) $('url').value = t.trim();
    } catch (err) {
      $('url').focus();
    }
  } else if (a === 'retry' && cur) {
    b.disabled = true;
    callFn({ url: cur.youtube_id, force: true }).then(loadSentences, (err) => alert(err.message));
  } else if (a === 'resume' && cur) {
    b.disabled = true;
    callFn({ action: 'continue', video_id: cur.id, resume: true }).then(loadSentences, (err) => alert(err.message));
  } else if (a === 'fill' && cur) {
    b.disabled = true;
    callFn({ action: 'translate', video_id: cur.id }).then(loadSentences, (err) => alert(err.message));
  } else if (a === 'del' && cur) {
    if (!confirm('이 영상과 문장·해석을 모두 지울까요? 되돌릴 수 없어요.')) return;
    const { error } = await sb.from('videos').delete().eq('id', cur.id);
    if (error) return alert(error.message);
    cur = null;
    location.hash = '';
    loadLibrary();
  } else if (a === 'logout') {
    await sb.auth.signOut();
  } else if (a === 'resetCfg') {
    localStorage.removeItem('ln.cfg');
    cfg = null;
    sb = null;
    start();
  }
});

// 손으로 목록을 움직이면 4초 동안은 자동 스크롤 안 함
['touchmove', 'wheel'].forEach((ev) => $('view').addEventListener(ev, () => (lastUserScroll = Date.now()), { passive: true }));

// 앱으로 돌아오면 최신 내용 다시 불러오기 (폰은 뒤로 가면 실시간 연결이 끊길 수 있음)
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && user) {
    loadCards().then(() => {
      const r = route();
      if (r.w) renderWords();
      else if (r.q && !quizId) renderQuiz();
      loadLibrary();
    });
    if (cur) loadSentences();
  }
});

// ---------- 시작 ----------
function start() {
  header();
  if (!cfg) return renderSetup();
  if (!sb) {
    try {
      sb = createClient(cfg.url, cfg.key, { auth: { persistSession: true, autoRefreshToken: true } });
    } catch (e) {
      return renderSetup('설정 값이 이상해요: ' + e.message);
    }
    sb.auth.onAuthStateChange((event, session) => {
      const was = user && user.id;
      user = session ? session.user : null;
      if (!user) {
        if (channel) sb.removeChannel(channel);
        channel = null;
        return renderLogin();
      }
      if (was !== user.id) {
        subscribe();
        Promise.all([loadCards(), loadLibrary()]).then(onRoute);
        syncTz();
      }
    });
  }
}

if ('serviceWorker' in navigator) navigator.serviceWorker.register('./sw.js').catch(() => {});
start();

// ---------- 자동 업데이트 ----------
// 앱을 열 때와 돌아올 때 사이트 파일이 바뀌었는지 보고, 바뀌었으면 새로고침.
// 쉐도잉 중이거나 뭘 입력하는 중이면 기다렸다가 목록으로 나왔을 때 바꿈.
const bootVer = local.get('ln.ver', null); // 지금 켜진 화면의 버전
let newVer = null;
let checking = false;

async function checkUpdate() {
  if (checking || navigator.onLine === false) return;
  checking = true;
  try {
    const texts = await Promise.all(
      ['./', 'app.js', 'style.css', 'config.js'].map(async (f) => {
        const r = await fetch(f, { cache: 'no-cache' });
        if (!r.ok) throw new Error(String(r.status));
        return r.text();
      })
    );
    let h = 5381;
    for (const ch of texts.join('\n')) h = ((h * 33) ^ ch.codePointAt(0)) >>> 0;
    const ver = h.toString(36);
    newVer = ver === bootVer ? null : ver;
    applyUpdate();
  } catch (e) {
    /* 인터넷이 끊겼으면 다음에 */
  } finally {
    checking = false;
  }
}

function canReload() {
  const r = route();
  if (r.sc != null || r.all || r.q || partBusy.size) return false;
  return ![...document.querySelectorAll('#view input')].some((i) => i.value || i.disabled || i === document.activeElement);
}

function applyUpdate() {
  if (!newVer || !canReload()) return;
  if (Date.now() - local.get('ln.verAt', 0) < 60000) return; // 연달아 새로고침하지 않게
  local.set('ln.ver', newVer);
  local.set('ln.verAt', Date.now());
  if (local.get('ln.ver', null) !== newVer) return; // 저장이 안 되면 계속 새로고침될 수 있어서 그만둠
  location.reload();
}

checkUpdate();
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) checkUpdate();
});
window.addEventListener('hashchange', applyUpdate);
