// 듣기 노트 Edge Function: remind (표현 알림 문제 보내기)
// - POST { action: "key" }   (로그인 필요) → 알림 켤 때 쓰는 공개 열쇠
// - POST { action: "test" }  (로그인 필요) → 내 기기로 지금 하나 보내기
// - POST { action: "cron" }  (30분마다 시간표가 부름) → 기기가 있는 곳 시간으로 아침 8시·오후 4시 반·밤 10시에만, 한 번씩만 보냄
//
// 따로 넣을 비밀값은 없어요. 알림 서명 열쇠는 처음 부를 때 스스로 만들어 push_keys 표에 둬요.
// 설정: "Verify JWT" 는 꺼 주세요 (로그인 확인은 아래에서 직접 해요).

const env = (k: string): string => (globalThis as any).Deno?.env.get(k) ?? "";
const URL_ = env("SUPABASE_URL");
const firstKey = (name: string): string => {
  try {
    return String(Object.values(JSON.parse(env(name) || "{}"))[0] || "");
  } catch {
    return "";
  }
};
const SERVICE = env("SUPABASE_SERVICE_ROLE_KEY") || firstKey("SUPABASE_SECRET_KEYS");
const ALLOWED_EMAIL = env("ALLOWED_EMAIL").trim().toLowerCase();
const SITE = "https://rbals0407.github.io/listen-note/";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });

// ───────────────────────── DB (서버 권한) ─────────────────────────
async function db(path: string, method = "GET", body?: unknown, prefer = "return=representation"): Promise<any> {
  const r = await fetch(`${URL_}/rest/v1/${path}`, {
    method,
    headers: { apikey: SERVICE, Authorization: `Bearer ${SERVICE}`, "Content-Type": "application/json", Prefer: prefer },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`DB 오류 ${r.status}: ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : null;
}

// ───────────────────────── 웹 푸시 (RFC 8291 암호화 + RFC 8292 서명) ─────────────────────────
const enc = new TextEncoder();
export const b64u = (b: ArrayBuffer | Uint8Array): string =>
  btoa(String.fromCharCode(...new Uint8Array(b as ArrayBuffer))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
export const unb64u = (s: string): Uint8Array =>
  Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
const join = (...parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
};
async function hkdf(salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, len: number): Promise<Uint8Array> {
  const k = await crypto.subtle.importKey("raw", ikm as any, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info } as any, k, len * 8));
}

export async function encrypt(p256dh: string, auth: string, text: string): Promise<Uint8Array> {
  const ua = unb64u(p256dh);
  const curve = { name: "ECDH", namedCurve: "P-256" };
  const uaKey = await crypto.subtle.importKey("raw", ua as any, curve, false, []);
  const me = (await crypto.subtle.generateKey(curve, true, ["deriveBits"])) as CryptoKeyPair;
  const mine = new Uint8Array(await crypto.subtle.exportKey("raw", me.publicKey));
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: uaKey } as any, me.privateKey, 256));
  const ikm = await hkdf(unb64u(auth), shared, join(enc.encode("WebPush: info\0"), ua, mine), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, enc.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, enc.encode("Content-Encoding: nonce\0"), 12);
  const k = await crypto.subtle.importKey("raw", cek as any, "AES-GCM", false, ["encrypt"]);
  const body = join(enc.encode(text), new Uint8Array([2]));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce } as any, k, body as any));
  return join(salt, new Uint8Array([0, 0, 16, 0, mine.length]), mine, ct);
}

export async function vapidJwt(endpoint: string, jwk: any): Promise<string> {
  const k = await crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const part = (o: unknown) => b64u(enc.encode(JSON.stringify(o)));
  const exp = Math.floor(Date.now() / 1000) + 12 * 3600;
  const head = `${part({ typ: "JWT", alg: "ES256" })}.${part({ aud: new URL(endpoint).origin, exp, sub: SITE })}`;
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, k, enc.encode(head));
  return `${head}.${b64u(sig)}`;
}

async function keys(): Promise<{ pub: string; jwk: any }> {
  const [old] = await db("push_keys?id=eq.1&select=pub,jwk");
  if (old) return old;
  const kp = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const pub = b64u(await crypto.subtle.exportKey("raw", kp.publicKey));
  const { kty, crv, x, y, d } = (await crypto.subtle.exportKey("jwk", kp.privateKey)) as any;
  await db("push_keys?on_conflict=id", "POST", { id: 1, pub, jwk: { kty, crv, x, y, d } }, "resolution=ignore-duplicates");
  return (await db("push_keys?id=eq.1&select=pub,jwk"))[0]; // 동시에 만들었어도 저장된 하나만 씀
}

type Sub = { endpoint: string; user_id: string; p256dh: string; auth: string; tz: string };
async function send(sub: Sub, msg: unknown, k: { pub: string; jwk: any }): Promise<number> {
  const r = await fetch(sub.endpoint, {
    method: "POST",
    headers: {
      Authorization: `vapid t=${await vapidJwt(sub.endpoint, k.jwk)}, k=${k.pub}`,
      "Content-Encoding": "aes128gcm",
      "Content-Type": "application/octet-stream",
      TTL: "14400",
      Urgency: "high",
    },
    body: (await encrypt(sub.p256dh, sub.auth, JSON.stringify(msg))) as any,
    signal: AbortSignal.timeout(15000),
  });
  if (r.status === 404 || r.status === 410) await db(`push_subs?endpoint=eq.${encodeURIComponent(sub.endpoint)}`, "DELETE"); // 알림을 끈 기기
  else if (!r.ok) console.log("push failed", r.status, (await r.text()).slice(0, 200));
  return r.status;
}

// ───────────────────────── 문제 고르기 ─────────────────────────
export function localTime(tz: string, now = new Date()) {
  const opt = { hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" } as const;
  let f: Intl.DateTimeFormat;
  try {
    f = new Intl.DateTimeFormat("en-US", { ...opt, timeZone: tz });
  } catch {
    f = new Intl.DateTimeFormat("en-US", { ...opt, timeZone: "Asia/Seoul" }); // 모르는 시간대
  }
  const p = Object.fromEntries(f.formatToParts(now).map((x) => [x.type, x.value]));
  return { day: `${p.year}-${p.month}-${p.day}`, min: +p.hour * 60 + +p.minute };
}
export const SLOTS = [8 * 60, 16 * 60 + 30, 22 * 60];
export function slotNow(tz: string, now = new Date()): string | null {
  const { day, min } = localTime(tz, now);
  const s = SLOTS.find((x) => min >= x && min < x + 20);
  return s === undefined ? null : `${day} ${s}`;
}

// 오늘 물어볼 표현 중 가장 오래 안 물어본 것. 오늘 것이 없으면 아직 못 외운 것 중에서
async function pick(userId: string, tz: string) {
  const base = `cards?user_id=eq.${userId}&done=is.false&select=id,en,ko,sent_ko&order=asked_at.asc.nullsfirst,due.asc,created_at.asc&limit=1`;
  const [due] = await db(`${base}&due=lte.${localTime(tz).day}`);
  return due || (await db(base))[0] || null;
}

async function remind(userId: string, subs: Sub[], isTest: boolean) {
  const k = await keys();
  const card = await pick(userId, subs[0].tz);
  if (!card && !isTest) return { sent: 0, card: false };
  const msg = card
    ? {
        title: "영어로 뭐였지?",
        body: `${card.ko}${card.sent_ko && card.sent_ko !== card.ko ? `\n장면에서: ${card.sent_ko}` : ""}`.slice(0, 300),
        card: card.id,
      }
    : { title: "알림이 잘 와요", body: "쉐도잉하다가 외울 표현을 저장하면 문제로 보내 줄게요." };
  const codes = await Promise.all(
    subs.map((s) =>
      send(s, msg, k).catch((e) => {
        console.log("push error", (e as Error).message);
        return 0;
      })
    )
  );
  const sent = codes.filter((c) => c >= 200 && c < 300).length;
  if (card && sent) await db(`cards?id=eq.${card.id}`, "PATCH", { asked_at: new Date().toISOString() });
  return { sent, card: !!card, codes };
}

export async function handle(req: Request): Promise<Response> {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "POST만 돼요" }, 405);
  const body = await req.json().catch(() => ({}));
  try {
    if (body.action === "cron") {
      // 누가 불러도 정해진 시간에 딱 한 번만 나가게: 그 시간 자리를 먼저 차지한 호출만 보냄
      const subs: Sub[] = await db("push_subs?select=endpoint,user_id,p256dh,auth,tz");
      const groups = new Map<string, Sub[]>(); // 같은 사람·같은 시간대 기기끼리
      for (const s of subs) groups.set(`${s.user_id}|${s.tz}`, [...(groups.get(`${s.user_id}|${s.tz}`) || []), s]);
      for (const [g, list] of groups) {
        const at = slotNow(list[0].tz);
        if (!at) continue;
        const got = await db("push_log?on_conflict=slot", "POST", { slot: `${g}|${at}` }, "resolution=ignore-duplicates,return=representation");
        if (got?.length) await remind(list[0].user_id, list, false);
      }
      return json({ ok: true });
    }

    const token = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
    const apikey = req.headers.get("apikey") || "";
    const ur = await fetch(`${URL_}/auth/v1/user`, { headers: { apikey, Authorization: `Bearer ${token}` } });
    if (!ur.ok) return json({ error: "로그인이 필요해요." }, 401);
    const user = await ur.json();
    if (ALLOWED_EMAIL && String(user.email || "").toLowerCase() !== ALLOWED_EMAIL) return json({ error: "허용되지 않은 계정이에요." }, 403);

    if (body.action === "key") return json({ key: (await keys()).pub });
    if (body.action === "test") {
      const subs: Sub[] = await db(`push_subs?user_id=eq.${user.id}&select=endpoint,user_id,p256dh,auth,tz`);
      if (!subs.length) return json({ error: "알림을 켠 기기가 없어요." }, 400);
      return json(await remind(user.id, subs, true));
    }
    return json({ error: "모르는 요청이에요." }, 400);
  } catch (e) {
    console.log("remind error", (e as Error).message);
    return json({ error: "서버에서 문제가 생겼어요. 잠깐 뒤에 다시 해 주세요." }, 500);
  }
}

if ((globalThis as any).Deno?.serve) (globalThis as any).Deno.serve(handle);
