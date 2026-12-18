// 듣기 노트 (아이폰용)
// 정해진 틀: 영어 자막 → 한국어 자막 → 핵심 포인트 → 따라 말하기 → 자막 없이
{
  const $ = (id) => document.getElementById(id);
  const esc = (s) =>
    String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

  // ---------- 저장 (이 아이폰 안에만) ----------
  const store = {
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
  let queue = store.get('ln.queue', []); // 장면 목록
  let st = store.get('ln.state', { i: 0, phase: 'en', k: 0, rep: 0 }); // 어디까지 했는지
  let log = store.get('ln.log', { days: [], said: 0, exprs: [] }); // 기록
  const save = () => {
    store.set('ln.queue', queue);
    store.set('ln.state', st);
    store.set('ln.log', log);
  };

  const PHASES = ['en', 'ko', 'points', 'shadow', 'plain'];
  const PHASE_NAME = { en: '영어 자막', ko: '한국어 자막', points: '핵심 포인트', shadow: '따라 말하기', plain: '자막 없이' };
  const REPS = 3;

  // ---------- 날짜, 연속 기록 ----------
  const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const today = () => ymd(new Date());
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
    if (!log.days.includes(today())) log.days.push(today());
  }
  const fmt = (sec) => {
    sec = Math.max(0, Math.floor(sec || 0));
    return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`;
  };

  function header() {
    const d = new Date();
    $('date').textContent = `${d.getMonth() + 1}월 ${d.getDate()}일`;
    const s = streak();
    $('streak').textContent = s ? `${s}일째` : '';
  }

  const scene = () => queue[st.i];

  // 핵심 문장 3개 (해설이 없으면 긴 문장 3개)
  function keyLines(sc) {
    const out = [];
    (sc.key || []).forEach((k) => {
      const l = sc.lines[k.i - 1];
      if (l && out.length < 3) out.push(Object.assign({}, l, { k }));
    });
    if (out.length) return out.sort((a, b) => a.s - b.s);
    return sc.lines
      .map((l, n) => ({ l, n }))
      .sort((a, b) => b.l.en.split(' ').length - a.l.en.split(' ').length)
      .slice(0, 3)
      .sort((a, b) => a.n - b.n)
      .map((x) => Object.assign({}, x.l, { k: null }));
  }

  // ---------- 유튜브 플레이어 ----------
  let player = null;
  let ready = false;
  let loadedVid = null;
  let seg = null; // {s, e, cb}
  let subMode = 'none'; // en | ko | none
  let everPlayed = false;

  window.onYouTubeIframeAPIReady = () => {
    player = new YT.Player('player', {
      width: '100%',
      height: '100%',
      playerVars: { playsinline: 1, controls: 0, disablekb: 1, rel: 0, iv_load_policy: 3, fs: 0, cc_load_policy: 0, modestbranding: 1 },
      events: {
        onReady: () => {
          ready = true;
          cueCurrent();
        },
        onStateChange: (e) => {
          if (e.data === YT.PlayerState.PLAYING) {
            everPlayed = true;
            $('tapHint').hidden = true;
          }
        },
      },
    });
  };

  function cueCurrent() {
    const sc = scene();
    if (!ready || !sc) return;
    if (loadedVid !== sc.vid) {
      player.cueVideoById({ videoId: sc.vid, startSeconds: sc.start });
      loadedVid = sc.vid;
    }
  }

  // s~e 구간 재생, 끝나면 멈추고 cb
  function playSeg(s, e, cb) {
    const sc = scene();
    if (!ready || !sc) return;
    seg = { s, e, cb };
    $('cover').hidden = true;
    if (loadedVid !== sc.vid) {
      player.loadVideoById({ videoId: sc.vid, startSeconds: s });
      loadedVid = sc.vid;
    } else {
      player.seekTo(s, true);
      player.playVideo();
    }
    // 아이폰이 재생을 막으면 영상을 직접 한 번 누르게 안내
    if (!everPlayed) {
      setTimeout(() => {
        if (!everPlayed && seg) $('tapHint').hidden = false;
      }, 1800);
    }
  }

  function stopSeg() {
    seg = null;
    if (ready) player.pauseVideo();
    if (everPlayed) $('cover').hidden = false;
  }

  // 50ms마다: 자막, 구간 끝, 진행 막대
  setInterval(() => {
    if (!ready || !scene()) return;
    let t = 0;
    try {
      t = player.getCurrentTime() || 0;
    } catch (e) {
      return;
    }
    const sc = scene();
    showSub(sc, t);
    if (running && (st.phase === 'en' || st.phase === 'ko' || st.phase === 'plain')) {
      const p = (t - sc.start) / (sc.end - sc.start);
      $('barFill').style.width = Math.max(0, Math.min(100, p * 100)) + '%';
    }
    if (seg && t >= seg.e - 0.05) {
      const cb = seg.cb;
      seg = null;
      player.pauseVideo();
      $('cover').hidden = false; // 멈췄을 때 유튜브 추천 영상이 안 보이게
      if (cb) cb();
    }
  }, 50);

  let lastSub = '';
  function showSub(sc, t) {
    let text = '';
    if (subMode !== 'none') {
      const l = sc.lines.find((x) => t >= x.s - 0.02 && t < x.e);
      if (l) text = subMode === 'ko' ? l.ko || l.en : l.en;
    }
    const key = subMode + text;
    if (key === lastSub) return;
    lastSub = key;
    $('sub').className = subMode === 'ko' ? 'ko' : '';
    $('sub').innerHTML = text ? `<span>${esc(text)}</span>` : '';
  }

  // ---------- 진행 ----------
  let running = false;
  let timer = null;
  let anim = null;

  function clearTimers() {
    clearTimeout(timer);
    timer = null;
    if (anim) anim.cancel();
    anim = null;
  }

  function go(phase) {
    clearTimers();
    st.phase = phase;
    if (phase !== 'shadow') {
      st.k = 0;
      st.rep = 0;
    }
    save();
    runPhase();
  }

  function nextPhase() {
    const n = PHASES.indexOf(st.phase) + 1;
    if (n >= PHASES.length) return finish();
    go(PHASES[n]);
  }

  function runPhase() {
    const sc = scene();
    running = true;
    $('barFill').style.width = '0%';
    if (st.phase === 'en' || st.phase === 'ko' || st.phase === 'plain') {
      subMode = st.phase === 'plain' ? 'none' : st.phase;
      renderWatch();
      playSeg(sc.start, sc.end, nextPhase);
    } else if (st.phase === 'points') {
      subMode = 'none';
      renderPoints();
      countdown(25, nextPhase);
    } else if (st.phase === 'shadow') {
      subMode = 'none';
      runRep();
    }
  }

  function countdown(sec, cb) {
    const bar = document.querySelector('.timer i');
    if (bar && bar.animate) {
      anim = bar.animate([{ width: '100%' }, { width: '0%' }], { duration: sec * 1000, easing: 'linear', fill: 'forwards' });
    }
    timer = setTimeout(cb, sec * 1000);
  }

  // 따라 말하기: 문장 재생 → 멈추고 노란 막대 동안 말하기 → 3번 → 다음 문장
  function runRep() {
    clearTimers();
    const lines = keyLines(scene());
    if (st.k >= lines.length) return nextPhase();
    const l = lines[st.k];
    renderShadow(l, lines.length, 'listen');
    playSeg(l.s, l.e, () => {
      renderShadow(l, lines.length, 'speak');
      const sec = Math.max(1.8, (l.e - l.s) * 1.15 + 1);
      countdown(sec, () => {
        st.rep++;
        if (st.rep >= REPS) {
          st.rep = 0;
          st.k++;
          log.said++;
          markToday();
          header();
        }
        save();
        runRep();
      });
    });
  }

  function again() {
    clearTimers();
    if (st.phase === 'shadow') return runRep();
    go(st.phase);
  }

  function skip() {
    clearTimers();
    stopSeg();
    if (st.phase === 'shadow') {
      st.k++;
      st.rep = 0;
      save();
      return runRep();
    }
    nextPhase();
  }

  function finish() {
    clearTimers();
    stopSeg();
    running = false;
    subMode = 'none';
    $('barFill').style.width = '0%';
    const sc = scene();
    markToday();
    if (sc.expr && sc.expr.phrase) log.exprs.unshift(Object.assign({ date: today() }, sc.expr));
    st = { i: st.i + 1, phase: 'en', k: 0, rep: 0 };
    save();
    header();
    renderDone(sc);
    cueCurrent();
  }

  // ---------- 화면 ----------
  const view = (h) => ($('view').innerHTML = h);
  function foot(btns) {
    const f = $('foot');
    f.className = btns.length === 1 ? 'one' : '';
    f.innerHTML = btns.map((b) => `<button class="${b.main ? 'main' : ''}" data-a="${b.a}">${esc(b.t)}</button>`).join('');
  }
  const stepLine = () => {
    const n = PHASES.indexOf(st.phase) + 1;
    return `<div class="step"><b>${n} / ${PHASES.length}</b> ${PHASE_NAME[st.phase]}</div>`;
  };

  function renderHome() {
    running = false;
    subMode = 'none';
    lastSub = '';
    showSub({ lines: [] }, 0);
    $('barFill').style.width = '0%';
    const sc = scene();
    if (!sc) return renderEmpty();
    const left = queue.length - st.i;
    const resume = st.phase !== 'en' || st.k > 0;
    view(`
      <h1>오늘 장면</h1>
      <p class="meta">${esc(sc.title || '')}</p>
      <p class="meta">${fmt(sc.start)} – ${fmt(sc.end)} · 문장 ${sc.lines.length}개</p>
      <p class="meta">${resume ? `${PHASE_NAME[st.phase]}부터 이어서` : '5분 정도 걸려요'}</p>
      <p class="meta">남은 장면 ${left}개 · <button class="link" data-a="import">장면 넣기</button></p>
    `);
    foot([{ t: '시작', a: 'start', main: true }]);
  }

  function renderEmpty() {
    view(`
      <h1>장면이 없어요</h1>
      <p class="meta">컴퓨터에서 이번 주 장면을 받아 와요. 일주일에 한 번, 10분이면 돼요.</p>
      <ol class="how">
        <li>컴퓨터 유튜브에서 듣기 노트 패널을 열어요.</li>
        <li>해설을 받아 넣은 뒤 <b>폰으로 보내기</b>를 눌러요.</li>
        <li>여기서 <b>붙여넣기</b>를 눌러요.</li>
      </ol>
    `);
    foot([{ t: '붙여넣기', a: 'import', main: true }]);
  }

  function renderImport(msg) {
    running = false;
    view(`
      <h1>장면 넣기</h1>
      <p class="meta">컴퓨터에서 폰으로 보내기를 누른 다음, 아래 칸을 길게 눌러 붙여넣기 하세요.</p>
      <textarea id="pack" placeholder="여기에 붙여넣기"></textarea>
      ${msg ? `<div class="err">${esc(msg)}</div>` : ''}
    `);
    foot([
      { t: '취소', a: 'home' },
      { t: '넣기', a: 'doImport', main: true },
    ]);
    // 클립보드에 있으면 바로 채우기 (아이폰이 허용할 때만)
    if (navigator.clipboard && navigator.clipboard.readText) {
      navigator.clipboard
        .readText()
        .then((t) => {
          if (t && t.includes('LISTEN-NOTE-PACK') && $('pack') && !$('pack').value) $('pack').value = t;
        })
        .catch(() => {});
    }
  }

  function renderWatch() {
    const tip = {
      en: '영어 자막만 보면서 흐름을 따라가요. 모르는 단어가 있어도 그냥 넘어가요.',
      ko: '무슨 상황인지, 어디가 웃긴지 보면서 한 번 더.',
      plain: '이번엔 자막 없이 귀로만. 처음보다 얼마나 들리는지 느껴 봐요.',
    }[st.phase];
    view(`${stepLine()}<p class="note">${tip}</p>`);
    foot([
      { t: '한 번 더', a: 'again' },
      { t: '다음', a: 'skip' },
    ]);
  }

  function renderPoints() {
    const sc = scene();
    const pts = keyLines(sc)
      .map(
        (l) => `<div class="pt">
        <div class="en">${esc(l.en)}</div>
        ${l.ko ? `<div class="ko">${esc(l.ko)}</div>` : ''}
        ${
          l.k
            ? `<dl>
          ${l.k.sound ? `<dt>소리</dt><dd>${esc(l.k.sound)}</dd>` : ''}
          ${l.k.meaning ? `<dt>뜻</dt><dd>${esc(l.k.meaning)}</dd>` : ''}
          ${l.k.joke ? `<dt>웃긴 점</dt><dd>${esc(l.k.joke)}</dd>` : ''}
          ${l.k.teen ? `<dt>요즘</dt><dd>${esc(l.k.teen)}</dd>` : ''}
        </dl>`
            : ''
        }
      </div>`
      )
      .join('');
    view(`${stepLine()}${pts}<div class="timer"><i></i></div><p class="note">막대가 끝나면 따라 말하기로 넘어가요.</p>`);
    foot([
      { t: '한 번 더', a: 'again' },
      { t: '다음', a: 'skip' },
    ]);
  }

  function renderShadow(l, total, mode) {
    const show = st.rep < REPS - 1;
    const label = mode === 'listen' ? '듣기' : '지금 말하기';
    view(`
      ${stepLine()}
      <p class="meta">문장 ${st.k + 1} / ${total} · ${st.rep + 1} / ${REPS}번째 · ${label}</p>
      <div class="say ${show ? '' : 'hidden'}">${esc(l.en)}</div>
      ${show && l.ko ? `<div class="ko">${esc(l.ko)}</div>` : ''}
      <div class="timer"><i style="width:${mode === 'speak' ? '100%' : '0%'}"></i></div>
      <p class="note">${show ? '소리 안 내고 입만 움직여도 돼요.' : '이번엔 글자 없이. 들은 그대로 따라 해요.'}</p>
    `);
    foot([
      { t: '한 번 더', a: 'again' },
      { t: '다음', a: 'skip' },
    ]);
  }

  function renderDone(sc) {
    const e = sc.expr;
    view(`
      <div class="done">
        <h1>오늘 끝.</h1>
        <p class="meta">${streak()}일째</p>
        <div class="row">
          <div class="meta">따라 말한 문장</div>
          <div class="num">${log.said}</div>
        </div>
        ${
          e && e.phrase
            ? `<div class="row">
          <div class="meta">오늘의 표현</div>
          <div class="expr"><span class="mark">${esc(e.phrase)}</span></div>
          ${e.meaning ? `<div>${esc(e.meaning)}</div>` : ''}
          ${e.example ? `<p class="note">${esc(e.example)}</p>` : ''}
        </div>`
            : ''
        }
      </div>
    `);
    foot([{ t: '닫기', a: 'home' }]);
  }

  // ---------- 장면 넣기 ----------
  function importPack(text) {
    const a = text.indexOf('{');
    const b = text.lastIndexOf('}');
    if (a < 0 || b < a) throw new Error('붙여 넣은 내용에 장면이 없어요. 컴퓨터에서 폰으로 보내기를 다시 눌러 주세요.');
    let pack;
    try {
      pack = JSON.parse(text.slice(a, b + 1));
    } catch (e) {
      throw new Error('내용이 중간에 잘린 것 같아요. 다시 복사해서 붙여 넣어 주세요.');
    }
    const scenes = (pack.scenes || []).filter((s) => s && Array.isArray(s.lines) && s.lines.length && isFinite(s.start) && isFinite(s.end));
    if (!pack.vid || !scenes.length) throw new Error('장면을 찾지 못했어요.');
    const have = new Set(queue.map((s) => `${s.vid}@${Math.round(s.start)}`));
    let added = 0;
    scenes.forEach((s) => {
      const id = `${pack.vid}@${Math.round(s.start)}`;
      if (have.has(id)) return;
      have.add(id);
      queue.push({
        vid: pack.vid,
        title: pack.title || '',
        start: +s.start,
        end: +s.end,
        lines: s.lines.map((l) => ({ s: +l.s, e: +l.e, en: String(l.en || ''), ko: String(l.ko || '') })),
        key: Array.isArray(s.key) ? s.key : [],
        expr: s.expr && typeof s.expr === 'object' ? s.expr : s.expr ? { phrase: String(s.expr) } : null,
      });
      added++;
    });
    // 다 한 장면은 정리 (최근 것만 남김)
    if (st.i > 30) {
      queue = queue.slice(st.i - 10);
      st.i = 10;
    }
    save();
    return added;
  }

  // ---------- 버튼 ----------
  document.addEventListener('click', (e) => {
    const b = e.target.closest('[data-a]');
    if (!b) return;
    const a = b.dataset.a;
    if (a === 'start') {
      keepAwake();
      runPhase();
    } else if (a === 'again') again();
    else if (a === 'skip') skip();
    else if (a === 'home') {
      clearTimers();
      stopSeg();
      renderHome();
    } else if (a === 'import') {
      clearTimers();
      stopSeg();
      renderImport();
    } else if (a === 'doImport') {
      const t = $('pack') ? $('pack').value : '';
      try {
        const n = importPack(t);
        renderHome();
        cueCurrent();
        if (!n) $('view').insertAdjacentHTML('beforeend', '<p class="note">이미 넣은 장면이에요.</p>');
      } catch (err) {
        renderImport(err.message);
      }
    }
  });

  // 화면 꺼짐 방지 (지원하는 아이폰에서만)
  let lock = null;
  async function keepAwake() {
    try {
      if ('wakeLock' in navigator && !lock) {
        lock = await navigator.wakeLock.request('screen');
        lock.addEventListener('release', () => (lock = null));
      }
    } catch (e) {
      lock = null;
    }
  }

  // 다른 앱으로 가면 멈추고, 돌아오면 이어서 하기 화면
  document.addEventListener('visibilitychange', () => {
    if (document.hidden && running) {
      clearTimers();
      stopSeg();
      save();
      renderHome();
    }
  });

  header();
  renderHome();
}
