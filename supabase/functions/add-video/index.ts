// 듣기 노트 Edge Function: add-video
// - POST { url }                         → 유튜브 자막을 가져와 문장으로 나누고, Gemini로 해석·핵심 표현을 만들어 저장
// - POST { action: "translate", video_id } → 해석이 빠진 문장만 다시 만들기
// - POST { action: "continue", video_id }  → 멈춘 작업 이어 가기
// - POST { action: "part", video_id, from, to } → 이 구간(장면)만 해석 (자막이 없으면 이 구간만 받아 적기부터)
//   영상을 넣을 땐 자막만 가져오고 Gemini는 안 씀. 해석은 공부할 장면을 열 때만 그 장면만 만들어서 무료 한도를 아낌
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
    signal: AbortSignal.timeout(15000),
  });
  const html = await page.text();
  const key = html.match(/"INNERTUBE_API_KEY":"([^"]+)"/)?.[1];
  let title = decodeEntities(html.match(/<title>([^<]*)<\/title>/)?.[1] || "").replace(/ - YouTube$/, "");
  if (!key) throw new Error("youtube page blocked");
  const pr = await fetch(`https://www.youtube.com/youtubei/v1/player?key=${key}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "User-Agent": UA },
    body: JSON.stringify({ context: { client: { clientName: "ANDROID", clientVersion: "20.10.38" } }, videoId: vid }),
    signal: AbortSignal.timeout(15000),
  });
  const player = await pr.json();
  if (player?.videoDetails?.title) title = player.videoDetails.title;
  const tracks: any[] = player?.captions?.playerCaptionsTracklistRenderer?.captionTracks || [];
  const en = tracks.filter((t) => String(t.languageCode || "").startsWith("en"));
  const track = en.find((t) => t.kind !== "asr") || en[0];
  if (!track?.baseUrl) throw new Error(tracks.length ? "no english captions" : "no captions");
  const base = String(track.baseUrl).replace(/&fmt=[^&]*/, "");
  const r = await fetch(base + "&fmt=json3", { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(15000) });
  const body = await r.text();
  let words: Word[] = [];
  try {
    words = wordsFromJson3(JSON.parse(body));
  } catch {
    words = wordsFromXml(body);
  }
  if (!words.length) {
    const r2x = await fetch(base, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(15000) });
    words = wordsFromXml(await r2x.text());
  }
  if (!words.length) throw new Error("empty captions");
  return { title, words };
}

async function fetchTitle(vid: string): Promise<string> {
  try {
    const r = await fetch(`https://www.youtube.com/oembed?format=json&url=https://www.youtube.com/watch?v=${vid}`, { signal: AbortSignal.timeout(8000) });
    if (r.ok) return (await r.json()).title || "";
  } catch {
    /* 제목 없이 진행 */
  }
  return "";
}

// ───────────────────────── Gemini ─────────────────────────
class GeminiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

// simplify=false: 400 오류를 그대로 돌려줌 (영상 옵션을 바꿔 가며 다시 시도할 때)
async function gemini(parts: any[], schema: any, opts: { tries?: number; simplify?: boolean; extra?: any } = {}): Promise<any> {
  const tries = opts.tries ?? 3;
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`;
  const generationConfig: any = { responseMimeType: "application/json", responseSchema: schema, temperature: 0.3, ...(opts.extra || {}) };
  // 생각(thinking)을 줄여서 빠르게: 모델 세대마다 설정 이름이 달라요
  if (/^gemini-2\.5-flash/.test(MODEL)) generationConfig.thinkingConfig = { thinkingBudget: 0 };
  else if (/^gemini-3/.test(MODEL) && /flash/.test(MODEL)) generationConfig.thinkingConfig = { thinkingLevel: "low" };
  let last = new GeminiError(0, "Gemini 응답 없음");
  let simplified = opts.simplify === false;
  for (let k = 0; k < tries + 1; k++) {
    let r: Response;
    try {
      r = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": GEMINI_KEY },
        body: JSON.stringify({ contents: [{ role: "user", parts }], generationConfig }),
        signal: AbortSignal.timeout(110000),
      });
    } catch (e) {
      last = new GeminiError(0, "Gemini 응답이 너무 오래 걸렸어요");
      continue;
    }
    if (r.ok) {
      const data = await r.json();
      const text = (data?.candidates?.[0]?.content?.parts || []).map((p: any) => p.text || "").join("");
      try {
        return JSON.parse(text.replace(/^```(?:json)?\s*|\s*```$/g, ""));
      } catch {
        last = new GeminiError(0, "Gemini 응답을 읽지 못했어요");
      }
    } else {
      last = new GeminiError(r.status, `Gemini 오류 ${r.status}: ${(await r.text()).slice(0, 300)}`);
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
  throw last;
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

// "1:23.4", "83.4", 83.4 → 초
export function toSec(v: unknown): number {
  if (typeof v === "number") return v;
  const s = String(v ?? "").trim();
  if (/^\d+(\.\d+)?$/.test(s)) return parseFloat(s);
  const parts = s.split(":").map((x) => parseFloat(x));
  if (parts.some((x) => !isFinite(x))) return NaN;
  return parts.reduce((a, x) => a * 60 + x, 0);
}

// Gemini가 클립 기준 시간을 줬는지, 전체 영상 기준 시간을 줬는지 판단해서 전체 기준으로 맞춤
export function toAbsolute<T extends { start: number; end: number }>(rows: T[], from: number, to: number): T[] {
  if (!rows.length || from <= 0) return rows;
  const starts = rows.map((r) => r.start);
  const absolute = Math.min(...starts) >= from - 5 && Math.max(...starts) <= to + 5;
  return absolute ? rows : rows.map((r) => ({ ...r, start: r.start + from, end: r.end + from }));
}

// 유튜브 자막을 못 가져왔을 때: Gemini가 영상의 한 구간(5분)을 듣고 영어 문장과 시간을 받아 적음
const WINDOW = 300;
// 영상 옵션은 모델마다 받는 게 달라서, 되는 걸 찾을 때까지 단순한 쪽으로 바꿔 가며 시도
const VIDEO_VARIANTS = [
  (from: number, to: number) => ({
    part: { mediaProcessing: "STATIC", videoMetadata: { startOffset: `${from}s`, endOffset: `${to}s`, contentLayers: ["AUDIO", "TRANSCRIPT"] } },
    extra: {},
  }),
  (from: number, to: number) => ({
    part: { mediaProcessing: "STATIC", videoMetadata: { startOffset: `${from}s`, endOffset: `${to}s` } },
    extra: { mediaResolution: "MEDIA_RESOLUTION_LOW" },
  }),
  (from: number, to: number) => ({ part: { videoMetadata: { startOffset: `${from}s`, endOffset: `${to}s` } }, extra: {} }),
];

type WindowResult = { rows: Sent[]; end: boolean; variant: number };

async function transcribeWindow(vid: string, title: string, from: number, variantStart: number, len = WINDOW): Promise<WindowResult> {
  const to = from + len;
  const prompt = `이 클립은 유튜브 영상${title ? ` "${title}"` : ""}의 ${from}초~${to}초 부분이에요.
클립에서 사람이 말하는 영어를 빠짐없이 문장 단위로 받아 적어 주세요. 노래 가사·효과음은 빼요.
- start, end: 그 문장을 말하기 시작하고 끝나는 시간. 클립 시작을 0으로 한 "분:초.소수" 형식 (예: "1:05.3"). 최대한 정확하게.
- en: 들은 그대로의 영어 문장 (대문자·문장부호 포함).
- 클립 끝에서 잘린 문장도 들린 데까지 적어요.
답은 JSON 배열: [{"start": "0:01.2", "end": "0:03.4", "en": "..."}]. 영어가 하나도 없으면 [].`;
  const schema = {
    type: "ARRAY",
    items: {
      type: "OBJECT",
      properties: { start: { type: "STRING" }, end: { type: "STRING" }, en: { type: "STRING" } },
      required: ["start", "end", "en"],
    },
  };
  let lastErr: GeminiError | null = null;
  for (let v = variantStart; v < VIDEO_VARIANTS.length; v++) {
    const { part, extra } = VIDEO_VARIANTS[v](from, to);
    try {
      const res = await gemini(
        [{ fileData: { fileUri: `https://www.youtube.com/watch?v=${vid}` }, ...part }, { text: prompt }],
        schema,
        { tries: 2, simplify: false, extra }
      );
      let rows = (Array.isArray(res) ? res : [])
        .map((r) => ({ start: toSec(r?.start), end: toSec(r?.end), en: String(r?.en || "").trim() }))
        .filter((r) => r.en && isFinite(r.start));
      rows = toAbsolute(rows, from, to);
      const out = rows
        .filter((r) => r.start >= from - 1 && r.start < to + 1)
        .sort((a, b) => a.start - b.start)
        .map((r) => ({
          idx: 0,
          start_sec: r2(Math.max(0, r.start)),
          end_sec: r2(Math.max(isFinite(r.end) ? r.end : 0, r.start + 0.8)),
          en: r.en,
        }));
      return { rows: out, end: false, variant: v };
    } catch (e) {
      lastErr = e as GeminiError;
      if (lastErr.status !== 400) throw lastErr; // 한도·서버 문제는 옵션을 바꿔도 같음
      // 시작 시간이 영상 길이를 넘으면 400 → 영상 끝
      if (from > 0 && /offset|duration|length|exceed|beyond|longer/i.test(lastErr.message)) return { rows: [], end: true, variant: v };
    }
  }
  if (from > 0) return { rows: [], end: true, variant: variantStart }; // 모든 옵션이 400이면 영상 끝으로 봄
  throw lastErr ?? new Error("Gemini가 영상을 읽지 못했어요");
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
type DB = ReturnType<typeof db>;

const now = () => new Date().toISOString();
async function setVideo(D: DB, id: string, patch: Record<string, unknown>) {
  await D.patch(`videos?id=eq.${id}`, { ...patch, updated_at: now() });
}

async function insertSentences(D: DB, videoId: string, rows: Sent[]) {
  for (let i = 0; i < rows.length; i += 200) {
    await D.upsert(
      "sentences",
      rows.slice(i, i + 200).map((s) => ({
        video_id: videoId,
        idx: s.idx,
        start_sec: s.start_sec,
        end_sec: s.end_sec,
        en: s.en,
        ko: s.ko ?? null,
        expressions: s.expressions ?? [],
      })),
      "video_id,idx"
    );
  }
}

// 해석이 빠진 문장 중 최대 120개(40개씩 3개 동시)만 이번에 만들고, 남은 개수를 돌려줌
async function translateSome(D: DB, video: any): Promise<{ left: number; done: number; err: string }> {
  const all: Sent[] = await D.get(`sentences?video_id=eq.${video.id}&select=idx,start_sec,end_sec,en,ko,expressions&order=idx`);
  const todo = all.filter((s) => !s.ko);
  const SIZE = 40;
  const batches: Sent[][] = [];
  for (let i = 0; i < Math.min(todo.length, SIZE * 3); i += SIZE) batches.push(todo.slice(i, i + SIZE));
  let done = 0;
  let err = "";
  await Promise.all(
    batches.map(async (b) => {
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
              ...s,
              en: same ? fixed : s.en,
              ko: String(r.ko).trim(),
              expressions: Array.isArray(r.expressions) ? r.expressions.slice(0, 2) : [],
            };
          });
        if (rows.length) await insertSentences(D, video.id, rows);
        done += rows.length;
      } catch (e) {
        err = String((e as Error).message || e);
      }
    })
  );
  return { left: todo.length - done, done, err };
}

// 문장 몇 개만 해석해서 저장 (40개씩, 최대 maxBatches개 동시)
async function translateRows(D: DB, video: any, todo: Sent[], ctxBefore: Sent[], maxBatches = 2): Promise<{ done: number; err: string; status: number }> {
  const SIZE = 40;
  const batches: Sent[][] = [];
  for (let i = 0; i < Math.min(todo.length, SIZE * maxBatches); i += SIZE) batches.push(todo.slice(i, i + SIZE));
  let done = 0;
  let err = "";
  let status = 0;
  await Promise.all(
    batches.map(async (b, k) => {
      const ctx = k === 0 ? ctxBefore : todo.slice(Math.max(0, k * SIZE - 3), k * SIZE);
      try {
        const map = await translateBatch(video.title || "", b, ctx);
        const rows = b
          .filter((s) => map.has(s.idx))
          .map((s) => {
            const r = map.get(s.idx);
            const fixed = String(r.en || "").trim();
            const same = fixed && fixed.toLowerCase().replace(/[^a-z']/g, "") === s.en.toLowerCase().replace(/[^a-z']/g, "");
            return { ...s, en: same ? fixed : s.en, ko: String(r.ko).trim(), expressions: Array.isArray(r.expressions) ? r.expressions.slice(0, 2) : [] };
          });
        if (rows.length) await insertSentences(D, video.id, rows);
        done += rows.length;
      } catch (e) {
        err = String((e as Error).message || e);
        status = (e as any).status || 0;
      }
    })
  );
  return { done, err, status };
}

// 한 장면을 1분씩 나눠 동시에 들음. 길게 한 번에 들으면 뒤로 갈수록 시간이 밀려서.
// 각 조각은 앞 2초·뒤 4초를 더 들려줘서 경계에서 문장이 잘리지 않게 하고, 자기 구간에서 시작한 문장만 씀
const CHUNK = 60;
export async function transcribeFine(
  vid: string, title: string, from: number, to: number, dur: number, variant: number,
  hear: typeof transcribeWindow = transcribeWindow
): Promise<WindowResult> {
  const starts: number[] = [];
  for (let s = from; s < to - 1; s += CHUNK) starts.push(s);
  if (starts.length > 1 && to - starts[starts.length - 1] < 10) starts.pop(); // 10초도 안 되는 꼬리는 앞 조각에
  const limit = dur > 0 ? Math.floor(dur) : to;
  const parts = await Promise.all(
    starts.map((s, k) => {
      const a = Math.max(0, s - 2);
      const last = k === starts.length - 1;
      return hear(vid, title, a, variant, Math.min(limit, (last ? to : s + CHUNK) + 4) - a);
    })
  );
  const norm = (x: string) => x.toLowerCase().replace(/[^a-z0-9']/g, "");
  const rows: Sent[] = [];
  parts.forEach((p, k) => {
    const lo = k ? starts[k] - 0.5 : from;
    const hi = k === starts.length - 1 ? to : starts[k + 1] + 0.5;
    for (const r of p.rows) {
      if (r.start_sec < lo || r.start_sec >= hi) continue;
      if (rows.some((o) => Math.abs(o.start_sec - r.start_sec) < 3 && k > 0 && o.start_sec > lo - 3 && norm(o.en) === norm(r.en) && !p.rows.includes(o))) continue; // 경계에서 두 번 들린 문장
      rows.push(r);
    }
  });
  rows.sort((a, b) => a.start_sec - b.start_sec);
  for (let i = 0; i < rows.length - 1; i++) {
    if (rows[i].end_sec > rows[i + 1].start_sec) rows[i].end_sec = r2(Math.max(rows[i].start_sec + 0.3, rows[i + 1].start_sec));
  }
  return { rows, end: parts[0].end, variant: parts[0].variant };
}

// 한 장면(from~to초)만: 자막이 없던 영상이면 그 구간을 먼저 받아 적고, 해석이 빠진 문장을 해석
async function doPart(D: DB, video: any, from: number, to: number, dur = 0) {
  const p = video.progress || {};
  if (video.source === "gemini" && !(p.fine || []).includes(from)) {
    const r = await transcribeFine(video.youtube_id, video.title || "", from, to, dur, p.variant || 0);
    if (!r.end && r.rows.length) {
      await D.del(`sentences?video_id=eq.${video.id}&start_sec=gte.${from}&start_sec=lt.${to}`); // 예전에 받아 적은 게 있으면 새 것으로
      await insertSentences(D, video.id, r.rows.map((s, i) => ({ ...s, idx: Math.round(from) * 1000 + i })));
    }
    const [v2] = await D.get(`videos?id=eq.${video.id}&select=progress`);
    const p2 = (v2 && v2.progress) || {};
    const next: any = { ...p2, heard: [...new Set([...(p2.heard || []), from])], fine: [...new Set([...(p2.fine || []), from])], variant: r.variant };
    const first = !(p.heard || []).includes(from); // 다시 듣는 장면이면 영상 끝으로 보지 않음
    if (first && (r.end || (!r.rows.length && from > 0)) && !(dur > 0 && to < dur - 1)) next.end_at = Math.min(p2.end_at ?? from, from);
    await setVideo(D, video.id, { progress: next });
    if (r.end && first) return { left: 0, done: 0, end: true };
  }
  const rows: Sent[] = await D.get(
    `sentences?video_id=eq.${video.id}&start_sec=gte.${from - 0.01}&start_sec=lt.${to}&select=idx,start_sec,end_sec,en,ko,expressions&order=idx`
  );
  const todo = rows.filter((s) => !s.ko);
  if (!todo.length) return { left: 0, done: 0 };
  const before: Sent[] = from > 0
    ? (await D.get(`sentences?video_id=eq.${video.id}&start_sec=lt.${from}&select=idx,start_sec,end_sec,en&order=idx.desc&limit=3`)).reverse()
    : [];
  const r = await translateRows(D, video, todo, before);
  if (!r.done && r.err) {
    const e: any = new Error(r.status === 429 ? "Gemini 무료 사용량을 잠깐 다 썼어요. 1분쯤 뒤에 다시 눌러 주세요." : r.err);
    e.status = r.status;
    throw e;
  }
  return { left: todo.length - r.done, done: r.done };
}

// 한 번 호출에 한 단계씩만 하고(Supabase 함수 시간 제한 때문), 남은 일은 함수가 스스로 다시 불러서 이어 감
//   start → (유튜브 자막 성공) translate / (실패) transcribe → translate → 완료
async function step(D: DB, video: any, ctx: { token: string; apikey: string }) {
  const p = video.progress || {};
  const stage = p.stage || "start";
  try {
    if (stage === "start") {
      let title = video.title || "";
      try {
        const cap = await fetchCaptions(video.youtube_id);
        const sents = toSentences(cap.words);
        if (!sents.length) throw new Error("empty sentences");
        title = cap.title || title;
        await D.del(`sentences?video_id=eq.${video.id}`);
        await insertSentences(D, video.id, sents);
        // 해석은 아직 안 만듦: 장면을 열 때 그 장면만 (action: "part")
        await setVideo(D, video.id, { title, source: "captions", status: "ready", progress: { stage: "done" } });
      } catch (e) {
        const why = String((e as Error).message || e);
        console.log("captions failed:", why);
        await D.del(`sentences?video_id=eq.${video.id}`);
        // 자막이 없으면: 장면을 열 때 그 구간만 Gemini가 듣고 받아 적음
        await setVideo(D, video.id, { source: "gemini", status: "ready", progress: { stage: "done", heard: [], variant: 0, captions_error: why.slice(0, 200) } });
      }
      return;
    }

    if (stage === "transcribe") {
      // 5분 구간 3개(15분)를 한 번에
      const starts = [0, 1, 2].map((k) => (p.next || 0) + k * WINDOW);
      let variant = p.variant || 0;
      const results: (WindowResult | null)[] = [];
      // 첫 구간으로 되는 옵션을 먼저 찾고, 나머지는 같은 옵션으로 동시에
      results[0] = await transcribeWindow(video.youtube_id, video.title || "", starts[0], variant);
      variant = results[0].variant;
      if (!results[0].end) {
        const rest = await Promise.all(starts.slice(1).map((s) => transcribeWindow(video.youtube_id, video.title || "", s, variant)));
        results.push(...rest);
      }
      let ended = false;
      for (let k = 0; k < results.length; k++) {
        const r = results[k];
        if (!r || r.end) {
          ended = true;
          break;
        }
        const winIdx = Math.round(starts[k] / WINDOW);
        await insertSentences(D, video.id, r.rows.map((s, i) => ({ ...s, idx: winIdx * 10000 + i })));
        if (!r.rows.length && starts[k] > 0) {
          ended = true; // 영어가 더 없으면 끝으로 봄
          break;
        }
      }
      const next = (p.next || 0) + results.filter((r) => r && !r.end).length * WINDOW;
      if (ended) {
        await fixOverlaps(D, video.id);
        await setVideo(D, video.id, { progress: { stage: "translate", heard_until: next } });
      } else await setVideo(D, video.id, { progress: { ...p, stage: "transcribe", next, variant } });
      return chain(ctx, video.id);
    }

    if (stage === "translate") {
      const r = await translateSome(D, video);
      if (r.left > 0 && r.done > 0) {
        await setVideo(D, video.id, { progress: { ...p, stage: "translate" } });
        return chain(ctx, video.id);
      }
      const any = await D.get(`sentences?video_id=eq.${video.id}&select=idx&limit=1`);
      if (!any.length) throw new Error("영상에서 영어 문장을 찾지 못했어요.");
      await setVideo(D, video.id, {
        status: "ready",
        progress: { stage: "done" },
        error: r.left ? `해석 ${r.left}개를 못 만들었어요. ${r.err}`.trim() : null,
      });
      return;
    }
  } catch (e) {
    await setVideo(D, video.id, { status: "error", error: String((e as Error).message || e).slice(0, 500) }).catch(() => {});
  }
}

// 구간 경계에서 겹친 문장 정리 (끝 시간이 다음 문장 시작을 넘지 않게, 같은 문장 두 번 들어간 것 지우기)
async function fixOverlaps(D: DB, videoId: string) {
  const all: Sent[] = await D.get(`sentences?video_id=eq.${videoId}&select=idx,start_sec,end_sec,en,ko,expressions&order=idx`);
  const changed: Sent[] = [];
  const dup: number[] = [];
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z']/g, "");
  for (let i = 0; i < all.length - 1; i++) {
    const a = all[i];
    const b = all[i + 1];
    if (Math.abs(a.start_sec - b.start_sec) < 1.5 && norm(a.en) === norm(b.en)) {
      dup.push(b.idx);
      all.splice(i + 1, 1);
      i--;
      continue;
    }
    if (a.end_sec > b.start_sec) {
      a.end_sec = Math.max(r2(a.start_sec + 0.3), b.start_sec);
      changed.push(a);
    }
  }
  if (dup.length) await D.del(`sentences?video_id=eq.${videoId}&idx=in.(${dup.join(",")})`);
  if (changed.length) await insertSentences(D, videoId, changed);
}

// 다음 단계를 새 함수 호출로 넘김 (각 호출은 시간 제한 안에서 끝남)
async function chain(ctx: { token: string; apikey: string }, videoId: string) {
  try {
    await fetch(`${SUPABASE_URL}/functions/v1/add-video`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${ctx.token}`, apikey: ctx.apikey },
      body: JSON.stringify({ action: "continue", video_id: videoId }),
      signal: AbortSignal.timeout(20000),
    });
  } catch (e) {
    // 이어 가기에 실패해도 괜찮음: 앱을 열면 멈춘 걸 알아채고 다시 이어 감
    console.log("chain failed:", (e as Error).message);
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
  const ctx = { token, apikey };
  const body = await req.json().catch(() => ({}));

  // 한 장면만 해석 (앱이 장면을 열 때 부름)
  if (body.action === "part") {
    const [video] = await D.get(`videos?id=eq.${encodeURIComponent(body.video_id)}&select=*`);
    if (!video) return json({ error: "영상을 찾지 못했어요." }, 404);
    const from = Math.max(0, Math.floor(Number(body.from) || 0));
    const to = Math.min(from + 600, Math.max(from + 1, Math.ceil(Number(body.to) || from + 180)));
    try {
      return json(await doPart(D, video, from, to, Math.max(0, Number(body.dur) || 0)));
    } catch (e) {
      const st = (e as any).status;
      const msg = st === 429 ? "Gemini 무료 사용량을 잠깐 다 썼어요. 1분쯤 뒤에 다시 눌러 주세요." : String((e as Error).message || e);
      return json({ error: msg.slice(0, 300) }, 500);
    }
  }

  // 이어 가기 (함수 자신이 부르거나, 앱이 멈춘 걸 보고 부름)
  if (body.action === "continue" || body.action === "translate") {
    const [video] = await D.get(`videos?id=eq.${encodeURIComponent(body.video_id)}&select=*`);
    if (!video) return json({ error: "영상을 찾지 못했어요." }, 404);
    if (body.action === "translate") {
      video.progress = { ...(video.progress || {}), stage: "translate" };
      await setVideo(D, video.id, { status: "processing", error: null, progress: video.progress });
    } else if (video.status === "error" && body.resume) {
      // 실패한 곳부터 다시 (처음부터 다시 하지 않음)
      await setVideo(D, video.id, { status: "processing", error: null });
    } else if (video.status !== "processing") return json({ video_id: video.id, idle: true });
    else await setVideo(D, video.id, {}); // "아직 일하는 중" 표시
    background(step(D, video, ctx));
    return json({ video_id: video.id });
  }

  const vid = youtubeId(body.url);
  if (!vid) return json({ error: "유튜브 링크를 읽지 못했어요." }, 400);

  const [old] = await D.get(`videos?youtube_id=eq.${vid}&select=*`);
  if (old && old.status === "ready" && !body.force) return json({ video_id: old.id, existed: true });
  let video = old;
  const fresh = { status: "processing", error: null, progress: { stage: "start" } };
  if (video) {
    await setVideo(D, video.id, fresh);
    video = { ...video, ...fresh };
  } else {
    const title = await fetchTitle(vid);
    [video] = await D.insert("videos", { youtube_id: vid, title, ...fresh });
  }
  background(step(D, video, ctx));
  return json({ video_id: video.id });
}

if ((globalThis as any).Deno?.serve) (globalThis as any).Deno.serve(handle);
