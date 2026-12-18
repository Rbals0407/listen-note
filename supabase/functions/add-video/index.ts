// 듣기 노트 Edge Function: add-video
// - POST { url }                         → 유튜브 자막을 가져와 문장으로 나누고, Gemini로 해석·핵심 표현을 만들어 저장
// - POST { action: "translate", video_id } → 해석이 빠진 문장만 다시 만들기
//
// 필요한 Secrets: GEMINI_API_KEY (필수), ALLOWED_EMAIL (권장), GEMINI_MODEL (선택)
// 이 파일 하나만으로 동작해요 (외부 import 없음). 대시보드 편집기에 그대로 붙여넣어도 돼요.

const SUPABASE_URL = (globalThis as any).Deno?.env.get("SUPABASE_URL") ?? "";
// 공개 키: 앱이 보내 주는 apikey 헤더를 먼저 쓰고, 없으면 기본 환경변수에서 찾음
const ENV_ANON = (() => {
  const env = (globalThis as any).Deno?.env;
  if (!env) return "";
  try {
    const keys = JSON.parse(env.get("SUPABASE_PUBLISHABLE_KEYS") || "{}");
    const first = Object.values(keys)[0];
    if (typeof first === "string") return first;
  } catch {
    /* 없음 */
  }
  return env.get("SUPABASE_PUBLISHABLE_KEY") || env.get("SUPABASE_ANON_KEY") || "";
})();
const GEMINI_KEY = (globalThis as any).Deno?.env.get("GEMINI_API_KEY") ?? "";
const MODEL = (globalThis as any).Deno?.env.get("GEMINI_MODEL") || "gemini-3.8-flash";
const ALLOWED_EMAIL = ((globalThis as any).Deno?.env.get("ALLOWED_EMAIL") ?? "").trim().toLowerCase();

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });

// ───────────────────────── 유튜브 ID ─────────────────────────
export function youtubeId(input: string): string | null {
  const s = String(input || "").trim();
  if (/^[\w-]{11}$/.test(s)) return s;
  let u: URL;
  try {
    u = new URL(s.startsWith("http") ? s : "https://" + s);
  } catch {
    return null;
  }
  const host = u.hostname.replace(/^www\.|^m\.|^music\./, "");
  let id: string | null = null;
  if (host === "youtu.be") id = u.pathname.slice(1).split("/")[0];
  else if (host.endsWith("youtube.com") || host.endsWith("youtube-nocookie.com")) {
    id = u.searchParams.get("v");
    if (!id) {
      const m = u.pathname.match(/^\/(?:shorts|embed|live|v)\/([\w-]{11})/);
      if (m) id = m[1];
    }
  }
  return id && /^[\w-]{11}$/.test(id) ? id : null;
}

// ───────────────────────── 자막 → 단어(시간 포함) ─────────────────────────
export type Word = { t: string; s: number; e: number };

const decodeEntities = (s: string) =>
  s
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&");

// 한 줄(시작~끝)을 단어로 나누고, 글자 수에 비례해 시간을 나눠 줌
function spreadLine(text: string, s: number, e: number, out: Word[]) {
  const parts = text.replace(/\s+/g, " ").trim().split(" ").filter(Boolean);
  if (!parts.length) return;
  const total = parts.reduce((a, p) => a + p.length + 1, 0);
  let acc = 0;
  for (const p of parts) {
    const ws = s + ((e - s) * acc) / total;
    acc += p.length + 1;
    const we = s + ((e - s) * acc) / total;
    out.push({ t: p, s: ws, e: we });
  }
}

// json3 형식 (유튜브 timedtext &fmt=json3)
export function wordsFromJson3(data: any): Word[] {
  const out: Word[] = [];
  for (const ev of data?.events || []) {
    if (!ev.segs) continue;
    const s0 = (ev.tStartMs || 0) / 1000;
    const e0 = s0 + (ev.dDurationMs || 0) / 1000;
    const segs = ev.segs.filter((g: any) => g.utf8 && g.utf8.trim());
    if (!segs.length) continue;
    const timed = segs.some((g: any) => typeof g.tOffsetMs === "number");
    if (!timed || segs.length === 1) {
      spreadLine(segs.map((g: any) => g.utf8).join(""), s0, e0, out);
      continue;
    }
    // 자동 생성 자막: 단어마다 시작 시간이 있음
    segs.forEach((g: any, k: number) => {
      const ws = s0 + (g.tOffsetMs || 0) / 1000;
      const next = segs[k + 1];
      const nextStart = next ? s0 + (next.tOffsetMs || 0) / 1000 : e0;
      // 단어 끝 시간은 없어서 길이로 추정 (쉬는 구간을 찾기 위해)
      const guess = ws + 0.15 + 0.07 * g.utf8.trim().length;
      const we = Math.min(nextStart, guess);
      spreadLine(g.utf8, ws, Math.max(we, ws + 0.05), out);
    });
  }
  return cleanWords(out);
}

// XML 형식 (<text start="1.2" dur="3.4">...</text>)
export function wordsFromXml(xml: string): Word[] {
  const out: Word[] = [];
  const re = /<text[^>]*\sstart="([\d.]+)"(?:[^>]*\sdur="([\d.]+)")?[^>]*>([\s\S]*?)<\/text>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml))) {
    const s = parseFloat(m[1]);
    const d = parseFloat(m[2] || "2");
    const text = decodeEntities(decodeEntities(m[3]).replace(/<[^>]+>/g, ""));
    spreadLine(text, s, s + d, out);
  }
  return cleanWords(out);
}

function cleanWords(ws: Word[]): Word[] {
  const out = ws
    .map((w) => ({ ...w, t: w.t.replace(/\u200b/g, "").trim() }))
    .filter((w) => w.t && !/^\[[^\]]*\]$/.test(w.t) && !/^[♪♫]+$/.test(w.t))
    .sort((a, b) => a.s - b.s);
  // 자동 자막은 줄끼리 겹치니까, 단어 끝을 다음 단어 시작에서 자름
  for (let i = 0; i < out.length; i++) {
    const n = out[i + 1];
    if (n && out[i].e > n.s) out[i].e = Math.max(out[i].s + 0.05, n.s);
    if (out[i].e - out[i].s > 2) out[i].e = out[i].s + 2;
  }
  return out;
}

// ───────────────────────── 단어 → 문장 ─────────────────────────
export type Sent = { idx: number; start_sec: number; end_sec: number; en: string; ko?: string | null; expressions?: any[] };

const ABBR = /^(mr|mrs|ms|dr|st|vs|etc|jr|sr|mt|no)\.$/i;
const countWords = (ws: Word[]) => ws.length;

export function toSentences(words: Word[]): Sent[] {
  const out: Sent[] = [];
  let cur: Word[] = [];
  const punctuated = words.filter((w) => /[.!?]["')\]]*$/.test(w.t)).length > words.length / 40;
  const flush = () => {
    if (!cur.length) return;
    const en = cur.map((w) => w.t).join(" ").replace(/\s+([,.!?;:])/g, "$1").trim();
    if (en) out.push({ idx: out.length, start_sec: r2(cur[0].s), end_sec: r2(cur[cur.length - 1].e), en });
    cur = [];
  };
  words.forEach((w, k) => {
    cur.push(w);
    const n = words[k + 1];
    const gap = n ? n.s - w.e : Infinity;
    const len = countWords(cur);
    const endPunct = /[.!?…]["')\]]*$/.test(w.t) && !ABBR.test(w.t);
    if (!n) return flush();
    if (endPunct && len >= 2) return flush();
    if (gap > 1.2 && len >= 3) return flush();
    if (!punctuated) {
      // 문장부호 없는 자동 자막: 쉼과 길이로 자름
      if (gap > 0.6 && len >= 6) return flush();
      if (len >= 14 && gap > 0.25) return flush();
    }
    if (len >= 28) return flush();
  });
  flush();
  // 끝 시간이 다음 문장 시작을 넘지 않게
  for (let i = 0; i < out.length - 1; i++) {
    if (out[i].end_sec > out[i + 1].start_sec) out[i].end_sec = out[i + 1].start_sec;
    if (out[i].end_sec <= out[i].start_sec) out[i].end_sec = r2(out[i].start_sec + 0.5);
  }
  return out;
}
const r2 = (n: number) => Math.round(n * 100) / 100;

// ───────────────────────── 유튜브 자막 가져오기 ─────────────────────────
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";

async function fetchCaptions(vid: string): Promise<{ title: string; words: Word[] }> {
  const page = await fetch(`https://www.youtube.com/watch?v=${vid}&hl=en`, {
    headers: { "User-Agent": UA, "Accept-Language": "en-US,en;q=0.9", Cookie: "CONSENT=YES+1; SOCS=CAI" },
  });
  const html = await page.text();
  const key = html.match(/"INNERTUBE_API_KEY":"([^"]+)"/)?.[1];
  let title = decodeEntities(html.match(/<title>([^<]*)<\/title>/)?.[1] || "").replace(/ - YouTube$/, "");
  if (!key) throw new Error("youtube page blocked");
  const pr = await fetch(`https://www.youtube.com/youtubei/v1/player?key=${key}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "User-Agent": UA },
    body: JSON.stringify({ context: { client: { clientName: "ANDROID", clientVersion: "20.10.38" } }, videoId: vid }),
  });
  const player = await pr.json();
  if (player?.videoDetails?.title) title = player.videoDetails.title;
  const tracks: any[] = player?.captions?.playerCaptionsTracklistRenderer?.captionTracks || [];
  const en = tracks.filter((t) => String(t.languageCode || "").startsWith("en"));
  const track = en.find((t) => t.kind !== "asr") || en[0];
  if (!track?.baseUrl) throw new Error(tracks.length ? "no english captions" : "no captions");
  const base = String(track.baseUrl).replace(/&fmt=[^&]*/, "");
  const r = await fetch(base + "&fmt=json3", { headers: { "User-Agent": UA } });
  const body = await r.text();
  let words: Word[] = [];
  try {
    words = wordsFromJson3(JSON.parse(body));
  } catch {
    words = wordsFromXml(body);
  }
  if (!words.length) {
    const r2x = await fetch(base, { headers: { "User-Agent": UA } });
    words = wordsFromXml(await r2x.text());
  }
  if (!words.length) throw new Error("empty captions");
  return { title, words };
}

async function fetchTitle(vid: string): Promise<string> {
  try {
    const r = await fetch(`https://www.youtube.com/oembed?format=json&url=https://www.youtube.com/watch?v=${vid}`);
    if (r.ok) return (await r.json()).title || "";
  } catch {
    /* 제목 없이 진행 */
  }
  return "";
}

// ───────────────────────── Gemini ─────────────────────────
async function gemini(parts: any[], schema: any, tries = 3): Promise<any> {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`;
  const generationConfig: any = { responseMimeType: "application/json", responseSchema: schema, temperature: 0.3 };
  // 생각(thinking)을 줄여서 빠르게: 모델 세대마다 설정 이름이 달라요
  if (/^gemini-2\.5-flash/.test(MODEL)) generationConfig.thinkingConfig = { thinkingBudget: 0 };
  else if (/^gemini-3/.test(MODEL) && /flash/.test(MODEL)) generationConfig.thinkingConfig = { thinkingLevel: "low" };
  let last = "";
  let simplified = false;
  for (let k = 0; k < tries + 1; k++) {
    const r = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": GEMINI_KEY },
      body: JSON.stringify({ contents: [{ role: "user", parts }], generationConfig }),
    });
    if (r.ok) {
      const data = await r.json();
      const text = (data?.candidates?.[0]?.content?.parts || []).map((p: any) => p.text || "").join("");
      try {
        return JSON.parse(text);
      } catch {
        last = "Gemini 응답을 읽지 못했어요";
      }
    } else {
      last = `Gemini 오류 ${r.status}: ${(await r.text()).slice(0, 200)}`;
      // 400: 모델이 설정 일부를 안 받을 수 있음 → 한 번만 단순한 설정으로 다시
      if (r.status === 400 && !simplified) {
        simplified = true;
        delete generationConfig.thinkingConfig;
        delete generationConfig.responseSchema;
        continue;
      }
      if (r.status === 400 || r.status === 403 || r.status === 404) break; // 키·모델 문제는 다시 해도 같음
      await new Promise((res) => setTimeout(res, r.status === 429 ? 8000 * (k + 1) : 1500));
    }
  }
  throw new Error(last);
}

const EXPR_SCHEMA = {
  type: "ARRAY",
  items: { type: "OBJECT", properties: { phrase: { type: "STRING" }, meaning: { type: "STRING" } }, required: ["phrase", "meaning"] },
};

const TRANSLATE_RULES = `규칙:
- ko: 한국 고등학생이 바로 이해할 자연스러운 구어체 한국어. 직역 말고 상황에 맞게. 앞뒤 문장 흐름을 보고 해석.
- en: 단어는 그대로 두고 대문자와 문장부호만 바르게 고친 영어 문장. (자동 자막이라 부호가 없을 수 있음)
- expressions: 그 문장에서 외워 둘 만한 구어 표현·구동사·관용구 0~2개. phrase는 문장에 나온 그대로, meaning은 짧은 한국어 뜻(필요하면 뉘앙스 한마디). 평범한 문장이면 빈 배열.`;

async function translateBatch(title: string, batch: Sent[], context: Sent[]): Promise<Map<number, any>> {
  const prompt = `유튜브 영상 "${title}"의 영어 자막을 한국어로 해석해 주세요.
${TRANSLATE_RULES}
앞 문맥(해석하지 말 것): ${context.map((s) => s.en).join(" ") || "(없음)"}

답은 JSON 배열: [{"i": 번호, "en": "...", "ko": "...", "expressions": [{"phrase": "...", "meaning": "..."}]}]
해석할 문장들 (i = 번호, 모든 i에 대해 하나씩 답하기):
${JSON.stringify(batch.map((s) => ({ i: s.idx, en: s.en })))}`;
  const schema = {
    type: "ARRAY",
    items: {
      type: "OBJECT",
      properties: { i: { type: "INTEGER" }, en: { type: "STRING" }, ko: { type: "STRING" }, expressions: EXPR_SCHEMA },
      required: ["i", "ko"],
    },
  };
  const res = await gemini([{ text: prompt }], schema);
  const map = new Map<number, any>();
  for (const r of Array.isArray(res) ? res : []) if (r && typeof r.i === "number" && r.ko) map.set(r.i, r);
  return map;
}

// 유튜브 자막을 못 가져왔을 때: Gemini가 영상을 직접 듣고 문장·시간·해석을 만듦 (시간은 대략적)
async function sentencesFromVideo(vid: string, title: string): Promise<Sent[]> {
  const prompt = `이 유튜브 영상${title ? ` "${title}"` : ""}에서 말하는 영어를 처음부터 끝까지 빠짐없이 문장 단위로 받아 적어 주세요.
- start, end: 그 문장을 말하기 시작하고 끝나는 시간(초, 소수점 1자리). 최대한 정확하게.
${TRANSLATE_RULES}
- 노래 가사·효과음은 빼고, 사람이 말하는 영어만.
답은 JSON 배열: [{"start": 1.2, "end": 3.4, "en": "...", "ko": "...", "expressions": [{"phrase": "...", "meaning": "..."}]}]`;
  const schema = {
    type: "ARRAY",
    items: {
      type: "OBJECT",
      properties: {
        start: { type: "NUMBER" },
        end: { type: "NUMBER" },
        en: { type: "STRING" },
        ko: { type: "STRING" },
        expressions: EXPR_SCHEMA,
      },
      required: ["start", "end", "en", "ko"],
    },
  };
  const res = await gemini([{ file_data: { file_uri: `https://www.youtube.com/watch?v=${vid}` } }, { text: prompt }], schema, 2);
  const rows = (Array.isArray(res) ? res : [])
    .filter((r) => r && r.en && isFinite(r.start))
    .sort((a, b) => a.start - b.start)
    .map((r, idx) => ({
      idx,
      start_sec: r2(+r.start),
      end_sec: r2(Math.max(+r.end || 0, +r.start + 0.8)),
      en: String(r.en).trim(),
      ko: String(r.ko || "").trim() || null,
      expressions: Array.isArray(r.expressions) ? r.expressions.slice(0, 2) : [],
    }));
  for (let i = 0; i < rows.length - 1; i++) if (rows[i].end_sec > rows[i + 1].start_sec) rows[i].end_sec = rows[i + 1].start_sec;
  return rows;
}

// ───────────────────────── DB (사용자 토큰으로 → RLS 적용) ─────────────────────────
function db(token: string, apikey: string) {
  const h = { apikey, Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
  const call = async (path: string, init: RequestInit = {}) => {
    const r = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, { ...init, headers: { ...h, ...(init.headers || {}) } });
    const text = await r.text();
    if (!r.ok) throw new Error(`DB 오류 ${r.status}: ${text.slice(0, 200)}`);
    return text ? JSON.parse(text) : null;
  };
  return {
    get: (path: string) => call(path),
    insert: (table: string, rows: unknown) =>
      call(table, { method: "POST", headers: { Prefer: "return=representation" }, body: JSON.stringify(rows) }),
    upsert: (table: string, rows: unknown, onConflict: string) =>
      call(`${table}?on_conflict=${onConflict}`, {
        method: "POST",
        headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
        body: JSON.stringify(rows),
      }),
    patch: (path: string, body: unknown) =>
      call(path, { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify(body) }),
    del: (path: string) => call(path, { method: "DELETE", headers: { Prefer: "return=minimal" } }),
  };
}

async function translateMissing(D: ReturnType<typeof db>, video: any) {
  const all: Sent[] = await D.get(`sentences?video_id=eq.${video.id}&select=idx,start_sec,end_sec,en,ko,expressions&order=idx`);
  const todo = all.filter((s) => !s.ko);
  const SIZE = 40;
  const batches: Sent[][] = [];
  for (let i = 0; i < todo.length; i += SIZE) batches.push(todo.slice(i, i + SIZE));
  let failed = 0;
  let lastErr = "";
  // 동시에 3개씩 (무료 등급 요청 한도 고려)
  let next = 0;
  const worker = async () => {
    while (next < batches.length) {
      const b = batches[next++];
      const ctx = all.filter((s) => s.idx < b[0].idx).slice(-3);
      try {
        const map = await translateBatch(video.title || "", b, ctx);
        const rows = b
          .filter((s) => map.has(s.idx))
          .map((s) => {
            const r = map.get(s.idx);
            const fixed = String(r.en || "").trim();
            // 단어가 거의 같을 때만 고친 영어로 바꿈 (시간이 어긋나지 않게)
            const same = fixed && fixed.toLowerCase().replace(/[^a-z']/g, "") === s.en.toLowerCase().replace(/[^a-z']/g, "");
            return {
              video_id: video.id,
              idx: s.idx,
              start_sec: s.start_sec,
              end_sec: s.end_sec,
              en: same ? fixed : s.en,
              ko: String(r.ko).trim(),
              expressions: Array.isArray(r.expressions) ? r.expressions.slice(0, 2) : [],
            };
          });
        failed += b.length - rows.length;
        if (rows.length) await D.upsert("sentences", rows, "video_id,idx");
      } catch (e) {
        failed += b.length;
        lastErr = String((e as Error).message || e);
      }
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  await D.patch(`videos?id=eq.${video.id}`, {
    status: "ready",
    error: failed ? `해석 ${failed}개를 못 만들었어요. ${lastErr}`.trim() : null,
  });
}

async function processVideo(D: ReturnType<typeof db>, video: any) {
  try {
    let sents: Sent[] = [];
    let source = "captions";
    let title = video.title || "";
    try {
      const cap = await fetchCaptions(video.youtube_id);
      sents = toSentences(cap.words);
      title = cap.title || title;
    } catch (e) {
      console.log("captions failed:", (e as Error).message);
      source = "gemini";
      sents = await sentencesFromVideo(video.youtube_id, title);
    }
    if (!sents.length) throw new Error("영상에서 영어 문장을 찾지 못했어요.");
    await D.patch(`videos?id=eq.${video.id}`, { title, source });
    await D.del(`sentences?video_id=eq.${video.id}`);
    for (let i = 0; i < sents.length; i += 200) {
      await D.insert(
        "sentences",
        sents.slice(i, i + 200).map((s) => ({
          video_id: video.id,
          idx: s.idx,
          start_sec: s.start_sec,
          end_sec: s.end_sec,
          en: s.en,
          ko: s.ko ?? null,
          expressions: s.expressions ?? [],
        }))
      );
    }
    await translateMissing(D, { ...video, title });
  } catch (e) {
    await D.patch(`videos?id=eq.${video.id}`, { status: "error", error: String((e as Error).message || e).slice(0, 500) }).catch(() => {});
  }
}

// 응답은 바로 보내고, 무거운 일은 뒤에서 계속 (EdgeRuntime.waitUntil)
function background(p: Promise<unknown>) {
  const rt = (globalThis as any).EdgeRuntime;
  if (rt?.waitUntil) rt.waitUntil(p);
  return p;
}

export async function handle(req: Request): Promise<Response> {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "POST만 돼요" }, 405);
  if (!GEMINI_KEY) return json({ error: "GEMINI_API_KEY 비밀값이 없어요. Edge Functions > Secrets 에 넣어 주세요." }, 500);

  const token = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  const apikey = req.headers.get("apikey") || ENV_ANON;
  const ur = await fetch(`${SUPABASE_URL}/auth/v1/user`, { headers: { apikey, Authorization: `Bearer ${token}` } });
  if (!ur.ok) return json({ error: "로그인이 필요해요." }, 401);
  const user = await ur.json();
  if (ALLOWED_EMAIL && String(user.email || "").toLowerCase() !== ALLOWED_EMAIL) return json({ error: "허용되지 않은 계정이에요." }, 403);

  const D = db(token, apikey);
  const body = await req.json().catch(() => ({}));

  if (body.action === "translate") {
    const [video] = await D.get(`videos?id=eq.${encodeURIComponent(body.video_id)}&select=*`);
    if (!video) return json({ error: "영상을 찾지 못했어요." }, 404);
    await D.patch(`videos?id=eq.${video.id}`, { status: "processing", error: null });
    background(translateMissing(D, video).catch((e) => D.patch(`videos?id=eq.${video.id}`, { status: "error", error: String(e.message || e) })));
    return json({ video_id: video.id });
  }

  const vid = youtubeId(body.url);
  if (!vid) return json({ error: "유튜브 링크를 읽지 못했어요." }, 400);

  const [old] = await D.get(`videos?youtube_id=eq.${vid}&select=*`);
  if (old && old.status === "ready" && !body.force) return json({ video_id: old.id, existed: true });
  let video = old;
  if (video) await D.patch(`videos?id=eq.${video.id}`, { status: "processing", error: null });
  else {
    const title = await fetchTitle(vid);
    [video] = await D.insert("videos", { youtube_id: vid, title, status: "processing" });
  }
  background(processVideo(D, video));
  return json({ video_id: video.id });
}

if ((globalThis as any).Deno?.serve) (globalThis as any).Deno.serve(handle);
