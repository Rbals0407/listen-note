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
const STATUS = { processing: '만드는 중…', ready: '', error: '실패 · 눌러서 다시 시도' };

async function loadLibrary() {
  const { data, error } = await sb.from('videos').select('*').order('created_at', { ascending: false });
  if (error) return view(`<div class="err">목록을 못 불러왔어요: ${esc(error.message)}</div>`);
  videos = data || [];
  if (route().v) return;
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
        <span class="meta ${v.status === 'error' ? 'bad' : ''}">${STATUS[v.status] || ''}</span></span>
      </button></li>`
    )
    .join('');
  view(`
    <h1>듣기 노트</h1>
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

async function callFn(body) {
  const { data } = await sb.auth.getSession();
  const token = data?.session?.access_token;
  const r = await fetch(`${cfg.url.replace(/\/$/, '')}/functions/v1/add-video`, {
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

async function openVideo(id) {
  showStage(true);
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
  if (!error) sents = rows || [];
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
    let msg = '자막을 가져오는 중…';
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
  if (total && done < total) h += `<div class="box">해석이 ${total - done}개 비어 있어요. <button data-a="fill">남은 해석 만들기</button></div>`;
  if (v.source === 'gemini') h += `<p class="note">유튜브 자막을 못 가져와서 Gemini가 영상을 듣고 만든 문장이에요. 시간이 조금 어긋날 수 있어요.</p>`;
  return h;
}

function sentHtml(s) {
  const ex = (s.expressions || [])
    .map((x) => `<li><span class="mark">${esc(x.phrase)}</span> ${esc(x.meaning)}</li>`)
    .join('');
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

function renderStudy() {
  if (!cur) return;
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

// ---------- 유튜브 플레이어 (youtube-nocookie.com) ----------
let player = null;
let ready = false;
let loadedVid = null;
let everPlayed = false;

window.onYouTubeIframeAPIReady = () => {
  player = new YT.Player('player', {
    host: 'https://www.youtube-nocookie.com',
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
  else {
    cur = null;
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
  if (a === 'back') location.hash = '';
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
    loadLibrary();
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
        loadLibrary().then(onRoute);
      }
    });
  }
}

if ('serviceWorker' in navigator) navigator.serviceWorker.register('./sw.js').catch(() => {});
start();
