import { Hono } from "hono";
import { cors } from "hono/cors";
import { logger } from "hono/logger";
import puppeteer from "@cloudflare/puppeteer";

import type { Env, MetricsPayload, ReportRequest, ApiKeyRecord, FeedbackRecord, CuratedServer, RecommendLogPayload } from "./types";
import { CURATED_DB, REGISTRY_VERSION, REGISTRY_UPDATED_AT } from "./data/registry";
import { sessionStore, getOrCreateSession, buildRoiResponse, generateFreeKey, COST_PER_TOKEN_USD, PRO_MONTHLY_USD, monthlyLimit, rollPeriod, nextResetDate, isAdmin, isPrivateHost, estimateTileCostUsd, BROWSER_USD_PER_MS } from "./lib/utils";
import { sendInternalAlert, sendApiKeyEmail, sendOnboardingEmail } from "./lib/email";

export { BrowserQueue } from "./durable-objects/browser-queue";

/**
 * 일일 상한 카운터 (true = 허용). Durable Object 내부에서 원자적으로 증가시킨다.
 * DO 바인딩이 없거나 실패하면 KV 근사 카운터로 대체하고, KV까지 실패하면 닫힌 쪽(false)으로 처리한다.
 * DO 인스턴스 "counter"는 UTC 날짜가 바뀌면 자동 초기화된다.
 */
async function dayCount(env: Env, key: string, max: number): Promise<boolean> {
  if (env.BROWSER_QUEUE) {
    try {
      const stub = env.BROWSER_QUEUE.get(env.BROWSER_QUEUE.idFromName("counter"));
      const r = await stub.fetch(`https://do-internal/incr?key=${encodeURIComponent(key)}&max=${max}`);
      if (r.status === 429) return false;
      if (r.ok) return true;
    } catch { /* KV 대체 */ }
  }
  try {
    const kvKey = `dc:${new Date().toISOString().slice(0, 10)}:${key}`;
    const cur = parseInt((await env.API_KEYS.get(kvKey)) ?? "0", 10);
    if (cur >= max) return false;
    await env.API_KEYS.put(kvKey, String(cur + 1), { expirationTtl: 172_800 });
    return true;
  } catch {
    return false;
  }
}


// ─── Hono 앱 초기화 ───────────────────────────────────────────────────────────

/** IPv6는 /64 단위로 묶는다 (한 사용자가 2^64개 주소를 돌려 쓰는 우회 방지). IPv4·알 수 없음은 그대로. */
function clientBucket(raw: string | undefined | null): string {
  const ip = (raw ?? "unknown").trim().toLowerCase();
  if (!ip.includes(":")) return ip;
  let h = ip.split("%")[0];
  const v4 = h.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/);
  if (v4) return v4[2]; // IPv4 매핑 주소
  if (h.includes("::")) {
    const [a, b] = h.split("::");
    const left = a ? a.split(":") : [];
    const right = b ? b.split(":") : [];
    h = [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right].join(":");
  }
  return "v6:" + h.split(":").slice(0, 4).map((g) => g.replace(/^0+(?=.)/, "")).join(":");
}

// 신규 무료 키 발급 일시 중단 스위치 (재개: false로 바꾸고 배포)
const FREE_KEY_PAUSED = true;
const FREE_KEY_PAUSED_MESSAGE =
  "New API key sign-ups are temporarily paused due to an abuse attack on this endpoint. Existing keys keep working. Please check back soon.";

// ─── 가짜·탐침 이메일 차단 (2026-12-12 무료 키 대량 탐침 대응) ───────────────
// 예약 도메인·일회용 메일·탐침 패턴 아이디는 메일을 보내기 전에 거른다.
// 가짜 주소로 키 메일을 보내면 반송이 쌓여 발송 평판이 떨어지고, 내부 알림이 운영자 메일함을 덮는다.
const BLOCKED_EMAIL_DOMAINS = new Set([
  "example.com", "example.net", "example.org", "test.com", "b.com", "domain.com", "email.com",
  "mailinator.com", "guerrillamail.com", "guerrillamail.info", "sharklasers.com", "grr.la",
  "10minutemail.com", "10minutemail.net", "yopmail.com", "yopmail.net", "tempmail.com",
  "temp-mail.org", "trashmail.com", "getnada.com", "maildrop.cc", "dispostable.com",
  "throwawaymail.com", "fakeinbox.com", "mailnesia.com", "mohmal.com", "emailondeck.com",
  "mintemail.com", "spamgourmet.com", "tempr.email", "discard.email", "mail.tm", "mail.gw",
  "burnermail.io", "inboxkitten.com", "moakt.com", "tmail.ws", "byom.de", "harakirimail.com",
]);
const RESERVED_TLDS = new Set(["test", "example", "invalid", "localhost", "local", "internal", "lan", "home", "corp"]);
// 탐침 도구가 만드는 아이디: probe123, pentest82036, pt83992_1, mcpi28987, test30140 …
const PROBE_LOCAL_PART = /^(test|probe|pentest|fuzz|scan|scanner|hack|attack|xss|sqli|evil|poc|pt|mcpi|exploit|bot)[._+-]?\d+(?:[._-]\d+)?$|^[a-z]$/i;

/** 메일을 실제로 받을 수 있는 도메인인지 DNS(MX)로 확인. DNS 조회 자체가 실패하면 통과시킨다(정상 사용자 보호). */
async function domainAcceptsMail(domain: string): Promise<boolean> {
  try {
    const r = await fetch(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(domain)}&type=MX`, {
      headers: { accept: "application/dns-json" },
      signal: AbortSignal.timeout(2500),
    });
    if (!r.ok) return true;
    const j = (await r.json()) as { Status?: number; Answer?: { type: number; data: string }[] };
    if (j.Status === 3) return false; // 존재하지 않는 도메인
    const mx = (j.Answer ?? []).filter((a) => a.type === 15);
    if (mx.length === 0) return false; // MX 없음
    // "0 ." = 메일 안 받는다고 선언한 도메인 (RFC 7505, example.com 등)
    return mx.some((a) => { const host = a.data.trim().split(/\s+/)[1] ?? ""; return host !== "." && host !== ""; });
  } catch {
    return true;
  }
}

async function isFakeEmail(emailLc: string): Promise<boolean> {
  const at = emailLc.lastIndexOf("@");
  const local = emailLc.slice(0, at);
  const domain = emailLc.slice(at + 1).replace(/\.$/, "");
  const tld = domain.split(".").pop() ?? "";
  if (RESERVED_TLDS.has(tld)) return true;
  if (BLOCKED_EMAIL_DOMAINS.has(domain) || [...BLOCKED_EMAIL_DOMAINS].some((d) => domain.endsWith("." + d))) return true;
  if (PROBE_LOCAL_PART.test(local)) return true;
  return !(await domainAcceptsMail(domain));
}

const app = new Hono<{ Bindings: Env }>();

app.use("*", logger());
app.use("*", cors({ origin: "*" }));

// ─── 헬스체크 ─────────────────────────────────────────────────────────────────

app.get("/health", (c) => {
  return c.json({
    status: "ok",
    service: "perceptdot-api",
    version: "0.3.0",
    timestamp: new Date().toISOString(),
    sessions_tracked: sessionStore.size,
  });
});

// ─── 무료 키 발급 ─────────────────────────────────────────────────────────────

/**
 * POST /v1/free-key
 * 이메일 입력 → pd_free_xxx 무료 키 발급 (100콜 쿼터)
 */
app.post("/v1/free-key", async (c) => {
  let body: { email?: string };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "Invalid JSON." }, 400);
  }

  const rawEmail = body.email;
  if (typeof rawEmail !== "string" || rawEmail.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawEmail)) {
    return c.json({ error: "Valid email required." }, 400);
  }
  const email = rawEmail;

  // 2026-12-12 무료 키 대량 탐침(해킹 시도)으로 신규·재발송 발급 일시 중단. 기존 키 사용은 그대로 둔다.
  if (FREE_KEY_PAUSED) {
    return c.json({ error: FREE_KEY_PAUSED_MESSAGE, paused: true }, 503, { "Retry-After": "86400" });
  }
  if (await isFakeEmail(email.toLowerCase())) {
    return c.json({ error: "Please use a real email address you can receive mail at." }, 400);
  }

  // IP 레이트 리밋: 시간당 5회 (스팸 키 발급 방지) — DO 원자 카운터
  const ip = clientBucket(c.req.header("cf-connecting-ip"));
  const emailLc = email.toLowerCase();
  if (!(await dayCount(c.env, `signup-ip:${ip}:${Math.floor(Date.now() / 3_600_000)}`, 5))) {
    return c.json({ error: "Too many requests. Try again in an hour." }, 429);
  }

  // 이미 발급된 키 있으면 기존 키 재발송 (대소문자 변형도 같은 계정으로 본다)
  const existingRaw = (await c.env.API_KEYS.get(`apikey:${email}`))
    ?? (emailLc !== email ? await c.env.API_KEYS.get(`apikey:${emailLc}`) : null);
  if (existingRaw) {
    let existing: ApiKeyRecord;
    try { existing = JSON.parse(existingRaw) as ApiKeyRecord; }
    catch { return c.json({ error: "Key record corrupted. Contact support." }, 500); }
    if (existing.plan === "free") {
      // 재발송 스로틀: 이메일당 10분 1회·하루 3회, IP당 하루 10회 (제3자 메일폭탄·발송 평판 훼손 방지)
      const ok =
        (await dayCount(c.env, `resend-cool:${emailLc}:${Math.floor(Date.now() / 600_000)}`, 1)) &&
        (await dayCount(c.env, `resend-email:${emailLc}`, 3)) &&
        (await dayCount(c.env, `resend-ip:${ip}`, 10));
      if (!ok) {
        return c.json({
          ok: true, plan: "free", email_sent: false,
          note: "This email already has a key. A resend was requested recently; check your inbox or try again later.",
        });
      }
      // 기존 키는 이메일로만 다시 보낸다. 응답에 키를 실으면 이메일만 아는 제3자가 남의 키를 가져간다.
      const resent = await sendApiKeyEmail(c.env.RESEND_API_KEY, email, existing.key, "free");
      return c.json({
        ok: true,
        plan: "free",
        email_sent: resent.ok,
        note: "This email already has a key. We sent it to the inbox again.",
      });
    }
    // 유료 플랜 사용자 → 이미 더 좋은 키 있음
    return c.json({ error: "You already have a paid plan key." }, 409);
  }

  // 신규 발급 스로틀: 같은 이메일(소문자 기준)로 하루 1건, 전역 하루 300건 (대소문자 변형·IP 분산 대량 발급 차단)
  if (!(await dayCount(c.env, `newkey-email:${emailLc}`, 1))) {
    return c.json({ error: "A key was already requested for this email today. Check your inbox." }, 429);
  }
  if (!(await dayCount(c.env, "newkey-global", 300))) {
    return c.json({ error: "Daily signup limit reached. Try again tomorrow." }, 429);
  }

  const apiKey = generateFreeKey();
  const record: ApiKeyRecord = {
    key: apiKey,
    email: emailLc,
    plan: "free",
    created_at: new Date().toISOString(),
    calls_used: 0,
    quota: 100,
    feedback_count: 0,
    period: new Date().toISOString().slice(0, 7),
  };

  await c.env.API_KEYS.put(`apikey:${emailLc}`, JSON.stringify(record));
  await c.env.API_KEYS.put(`key:${apiKey}`, JSON.stringify(record));

  // 카운터 증가
  const today = new Date().toISOString().split("T")[0];
  const [prevFree, prevToday] = await Promise.all([
    c.env.API_KEYS.get("stats:total_free"),
    c.env.API_KEYS.get(`stats:today:${today}`),
  ]);
  await Promise.all([
    c.env.API_KEYS.put("stats:total_free", String((parseInt(prevFree ?? "0")) + 1)),
    c.env.API_KEYS.put(`stats:today:${today}`, String((parseInt(prevToday ?? "0")) + 1)),
  ]);

  // 이메일 발송 (사용자 + 내부 알림 병렬)
  const [emailResult] = await Promise.all([
    sendApiKeyEmail(c.env.RESEND_API_KEY, email, apiKey, "free"),
    sendInternalAlert(
      c.env.RESEND_API_KEY,
      `[perceptdot] 🆕 Free key — ${email}`,
      `New free key issued\nEmail: ${email}\nKey: ${apiKey.slice(0, 12)}…(redacted)\nTime: ${new Date().toISOString()}`
    ),
  ]);
  if (!emailResult.ok) {
    console.error("Free key email failed:", emailResult.error);
  }

  // 키는 응답에 싣지 않고 이메일로만 전달한다 (일회용 이메일·IP 분산 대량 발급 시 즉시 사용 방지)
  return c.json({
    ok: true,
    plan: "free",
    quota: 100,
    calls_used: 0,
    email_sent: emailResult.ok,
    note: emailResult.ok
      ? "Your API key was sent to your email."
      : "Key created, but the email could not be sent. Request again in 10 minutes to resend.",
  }, 201);
});

// ─── 콜 사용 (무료 키 전용) ──────────────────────────────────────────────────

/**
 * POST /v1/use
 * 무료 키 콜 1회 차감. MCP 서버가 각 tool 호출 시 사용.
 * 응답: { allowed, needs_feedback, quota_remaining, calls_used }
 */
app.post("/v1/use", async (c) => {
  let body: { key?: string };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "Invalid JSON." }, 400);
  }

  const { key } = body;
  if (!key) return c.json({ error: "key field is required." }, 400);

  const raw = await c.env.API_KEYS.get(`key:${key}`);
  if (!raw) return c.json({ allowed: false, needs_feedback: false, message: "Invalid key. Get a free key at perceptdot.com" }, 404);

  let record: ApiKeyRecord;
  try { record = JSON.parse(raw) as ApiKeyRecord; }
  catch { return c.json({ allowed: false, needs_feedback: false, message: "Key record corrupted." }, 500); }

  rollPeriod(record);
  const limit = monthlyLimit(record);

  if (record.plan !== "free") {
    if (record.calls_used >= limit) {
      return c.json({ allowed: false, needs_feedback: false, quota_remaining: 0, calls_used: record.calls_used,
        message: `Monthly fair-use limit reached (${limit} credits). Resets ${nextResetDate()}.` });
    }
    record.calls_used += 1;
    await c.env.API_KEYS.put(`key:${key}`, JSON.stringify(record));
    await c.env.API_KEYS.put(`apikey:${record.email}`, JSON.stringify(record));
    return c.json({ allowed: true, quota_remaining: limit - record.calls_used, calls_used: record.calls_used });
  }

  const { calls_used, quota, feedback_count } = record;

  // 쿼터 초과 확인
  if (calls_used >= quota) {
    // 피드백 1회 제출 시 100 추가 가능 (최대 200콜)
    if (feedback_count < 1 && quota === 100) {
      return c.json({
        allowed: false,
        needs_feedback: true,
        quota_remaining: 0,
        calls_used,
        message: "FREE QUOTA REACHED (100 credits this month). Submit feedback to unlock 100 more: POST https://api.perceptdot.com/v1/feedback {key, rating 1-5, comment}.",
      });
    }
    // 200콜 모두 소진 → 업그레이드
    return c.json({
      allowed: false,
      needs_feedback: false,
      quota_remaining: 0,
      calls_used,
      message: `FREE PLAN EXHAUSTED for this month. Resets ${nextResetDate()}.`,
    });
  }

  // 콜 1회 차감
  record.calls_used += 1;
  await c.env.API_KEYS.put(`key:${key}`, JSON.stringify(record));
  await c.env.API_KEYS.put(`apikey:${record.email}`, JSON.stringify(record));

  return c.json({
    allowed: true,
    quota_remaining: record.quota - record.calls_used,
    calls_used: record.calls_used,
  });
});

// ─── 피드백 제출 ──────────────────────────────────────────────────────────────

/**
 * POST /v1/feedback
 * 무료 키 사용자가 별점+코멘트 제출 → 쿼터 100 추가
 */
app.post("/v1/feedback", async (c) => {
  let body: { key?: string; rating?: number; comment?: string };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "Invalid JSON." }, 400);
  }

  const { key, rating, comment } = body;
  if (!key) return c.json({ error: "key field is required." }, 400);
  if (!rating || !Number.isInteger(rating) || rating < 1 || rating > 5) return c.json({ error: "rating must be an integer between 1 and 5." }, 400);
  if (!comment || comment.trim().length === 0) return c.json({ error: "comment is required." }, 400);
  if (comment.length > 150) return c.json({ error: "comment must be 150 characters or less." }, 400);

  const raw = await c.env.API_KEYS.get(`key:${key}`);
  if (!raw) return c.json({ error: "Invalid key." }, 404);

  let record: ApiKeyRecord;
  try { record = JSON.parse(raw) as ApiKeyRecord; }
  catch { return c.json({ error: "Key record corrupted. Contact support." }, 500); }

  // 이미 피드백 제출 완료 (무료 플랜 1회 제한)
  if (record.feedback_count >= 1) {
    return c.json({ error: "Already submitted feedback. The bonus is one-time per key." }, 409);
  }

  // 쿼터 +100, 피드백 카운트 +1
  record.quota += 100;
  record.feedback_count += 1;
  await c.env.API_KEYS.put(`key:${key}`, JSON.stringify(record));
  await c.env.API_KEYS.put(`apikey:${record.email}`, JSON.stringify(record));

  // 피드백 공개 목록에 추가
  const feedback: FeedbackRecord = {
    key_prefix: key.slice(0, 12),
    rating: Math.round(rating),
    comment: comment.trim().slice(0, 150),
    timestamp: new Date().toISOString(),
  };

  const feedListRaw = await c.env.API_KEYS.get("feedbacks:list");
  let feedList: FeedbackRecord[] = [];
  try { feedList = feedListRaw ? JSON.parse(feedListRaw) : []; } catch { feedList = []; }
  feedList.unshift(feedback); // 최신 순
  if (feedList.length > 100) feedList.splice(100); // 최대 100개 보관
  await c.env.API_KEYS.put("feedbacks:list", JSON.stringify(feedList));

  return c.json({
    ok: true,
    new_quota: record.quota,
    calls_remaining: record.quota - record.calls_used,
    message: `Thank you! 100 more credits unlocked (monthly limit is now ${record.quota}).`,
  });
});

// ─── 공개 피드백 목록 ─────────────────────────────────────────────────────────

/**
 * GET /v1/feedbacks
 * 랜딩 페이지 "Agent Reviews" 섹션용 공개 피드백 목록
 */
app.get("/v1/feedbacks", async (c) => {
  const raw = await c.env.API_KEYS.get("feedbacks:list");
  const feedList: FeedbackRecord[] = raw ? JSON.parse(raw) : [];
  const publicFeedbacks = feedList.filter((f) => f.rating >= 3);
  return c.json({ feedbacks: publicFeedbacks, count: publicFeedbacks.length });
});

// ─── 기존 엔드포인트 ──────────────────────────────────────────────────────────

app.post("/v1/metrics", async (c) => {
  let payload: MetricsPayload;

  try {
    payload = await c.req.json<MetricsPayload>();
  } catch {
    return c.json({ error: "요청 바디가 Invalid JSON." }, 400);
  }

  const required: (keyof MetricsPayload)[] = [
    "session_id", "tool_name", "tokens_saved", "time_saved_ms", "calls_count", "timestamp",
  ];
  for (const field of required) {
    if (payload[field] === undefined || payload[field] === null) {
      return c.json({ error: `필수 필드 누락: ${field}` }, 400);
    }
  }

  const agg = getOrCreateSession(payload.session_id);
  agg.total_tokens_saved += payload.tokens_saved;
  agg.total_time_saved_ms += payload.time_saved_ms;
  agg.calls_count += payload.calls_count;
  agg.tools.add(payload.tool_name);
  agg.last_seen = new Date().toISOString();

  return c.json({ ok: true, message: "메트릭 수신 완료", current_roi: buildRoiResponse(agg) }, 201);
});

app.get("/v1/roi/:session_id", (c) => {
  const session_id = c.req.param("session_id");
  const agg = sessionStore.get(session_id);
  if (!agg) return c.json({ error: "Session not found.", session_id }, 404);
  return c.json(buildRoiResponse(agg));
});

app.post("/v1/report", async (c) => {
  let body: ReportRequest = {};
  try { body = await c.req.json<ReportRequest>(); } catch { body = {}; }

  const format = body.format ?? "summary";

  if (body.session_id) {
    const agg = sessionStore.get(body.session_id);
    if (!agg) return c.json({ error: "Session not found.", session_id: body.session_id }, 404);
    return c.json({
      report_type: "session",
      generated_at: new Date().toISOString(),
      roi: buildRoiResponse(agg),
      ...(format === "detail" && { detail: { tools_used: Array.from(agg.tools), first_seen: agg.first_seen, last_seen: agg.last_seen } }),
    });
  }

  const allSessions = Array.from(sessionStore.values());
  const totals = allSessions.reduce(
    (acc, agg) => ({ total_tokens_saved: acc.total_tokens_saved + agg.total_tokens_saved, total_time_saved_ms: acc.total_time_saved_ms + agg.total_time_saved_ms, calls_count: acc.calls_count + agg.calls_count }),
    { total_tokens_saved: 0, total_time_saved_ms: 0, calls_count: 0 }
  );
  const total_cost_saved_usd = Math.round(totals.total_tokens_saved * COST_PER_TOKEN_USD * 100) / 100;
  const roi_positive = total_cost_saved_usd >= PRO_MONTHLY_USD;

  return c.json({
    report_type: "global",
    generated_at: new Date().toISOString(),
    sessions_count: allSessions.length,
    totals: { ...totals, total_cost_saved_usd, total_time_saved_min: Math.round((totals.total_time_saved_ms / 1000 / 60) * 10) / 10, roi_positive, ...(roi_positive && { upsell_message: "Your perceptdot Pro subscription has already paid for itself. perceptdot.com" }) },
    ...(format === "detail" && { sessions: allSessions.map(buildRoiResponse) }),
  });
});

// ─── 결제 (2026-10-15 정리) ──────────────────────────────────────────────────
// 구 /v1/checkout(좌석당 $15 가짜 응답)과 /v1/webhook/gumroad(서명 검증 없이 유료 키 발급)는
// 삭제했다. 결제사는 Paddle 하나이며, 유료 키 발급은 Paddle 서명 검증 웹훅을 붙인 뒤 연다.
app.post("/v1/checkout", (c) => c.json({ error: "Gone. Paid plans are not open yet." }, 410));
app.post("/v1/webhook/gumroad", (c) => c.json({ error: "Gone." }, 410));

app.get("/v1/apikey/:email", async (c) => {
  if (!isAdmin(c.req.header("x-canary-token"), c.env.CANARY_TOKEN)) return c.json({ error: "Unauthorized" }, 401);
  const email = decodeURIComponent(c.req.param("email"));
  const raw = await c.env.API_KEYS.get(`apikey:${email}`);
  if (!raw) return c.json({ error: "API key not found", email }, 404);
  const record = JSON.parse(raw) as ApiKeyRecord;
  // 보안: key 값 노출 금지 — 키 재발급은 POST /v1/free-key (이메일 재발송)
  const { key: _redacted, ...safeRecord } = record;
  return c.json(safeRecord);
});

/**
 * GET /v1/validate?key={api_key}
 * API 키 유효성 검증 — free/pro/team 플랜 반환
 */
app.get("/v1/validate", async (c) => {
  const key = c.req.query("key");
  if (!key) return c.json({ valid: false, plan: "free" }, 400);
  const raw = await c.env.API_KEYS.get(`key:${key}`);
  if (!raw) return c.json({ valid: false, plan: "free" }, 404);
  const record = JSON.parse(raw) as ApiKeyRecord;

  if (record.plan === "free") {
    return c.json({
      valid: true,
      plan: "free",
      calls_used: record.calls_used,
      quota: record.quota,
      quota_remaining: record.quota - record.calls_used,
      feedback_count: record.feedback_count,
    });
  }

  return c.json({ valid: true, plan: record.plan });
});

/**
 * GET /v1/quota?key={api_key}
 * Returns remaining credits for the given API key
 */
app.get("/v1/quota", async (c) => {
  const key = c.req.query("key") ?? c.req.header("X-Percept-Key");
  if (!key) return c.json({ error: "API key required. Pass ?key= or X-Percept-Key header." }, 400);
  const raw = await c.env.API_KEYS.get(`key:${key}`);
  if (!raw) return c.json({ error: "Invalid API key." }, 404);
  const record = JSON.parse(raw) as ApiKeyRecord;

  rollPeriod(record);
  const limit = monthlyLimit(record);
  return c.json({
    ok: true,
    plan: record.plan,
    quota_total: limit,
    calls_used: record.calls_used,
    quota_remaining: Math.max(0, limit - record.calls_used),
    reset_date: nextResetDate(),
    ...(record.plan !== "free" && { note: "Monthly fair-use limit" }),
  });
});

// ─── 마케팅 모니터링 통계 ──────────────────────────────────────────────────────

/**
 * GET /v1/stats?key={paid_api_key}
 * 마케팅 모니터링용: 총 키 발급 수, 플랜별 분포, 오늘 신규, 피드백 통계
 * 유료 키(pd_live_) 인증 필요
 */
app.get("/v1/stats", async (c) => {
  if (!isAdmin(c.req.header("x-canary-token"), c.env.CANARY_TOKEN)) return c.json({ error: "Unauthorized" }, 401);

  const today = new Date().toISOString().split("T")[0];
  const [freeRaw, proRaw, teamRaw, todayRaw, feedRaw] = await Promise.all([
    c.env.API_KEYS.get("stats:total_free"),
    c.env.API_KEYS.get("stats:total_pro"),
    c.env.API_KEYS.get("stats:total_team"),
    c.env.API_KEYS.get(`stats:today:${today}`),
    c.env.API_KEYS.get("feedbacks:list"),
  ]);

  const freeCount = parseInt(freeRaw ?? "0");
  const proCount = parseInt(proRaw ?? "0");
  const teamCount = parseInt(teamRaw ?? "0");
  const todayCount = parseInt(todayRaw ?? "0");
  const feedbacks: FeedbackRecord[] = feedRaw ? JSON.parse(feedRaw) : [];
  const avgRating = feedbacks.length > 0
    ? Math.round((feedbacks.reduce((a, f) => a + f.rating, 0) / feedbacks.length) * 10) / 10
    : null;

  return c.json({
    total_keys: freeCount + proCount + teamCount,
    free: freeCount,
    pro: proCount,
    team: teamCount,
    today_new: todayCount,
    total_feedbacks: feedbacks.length,
    avg_rating: avgRating,
    generated_at: new Date().toISOString(),
  });
});

// ─── RSS 피드 ────────────────────────────────────────────────────────────────

/** GET /rss/feedback — 에이전트 피드백 RSS */
app.get("/rss/feedback", async (c) => {
  const raw = await c.env.API_KEYS.get("feedbacks:list");
  const feedList: FeedbackRecord[] = raw ? JSON.parse(raw) : [];

  const items = feedList.slice(0, 50).map((f) => {
    const stars = "★".repeat(f.rating) + "☆".repeat(5 - f.rating);
    return `
    <item>
      <title>${stars} (${f.rating}/5) — ${f.key_prefix}***</title>
      <description><![CDATA[${f.comment.replace(/]]>/g, "]]&gt;")}]]></description>
      <pubDate>${new Date(f.timestamp).toUTCString()}</pubDate>
      <guid>${f.key_prefix}-${f.timestamp}</guid>
    </item>`;
  }).join("");

  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>perceptdot — Agent Feedback</title>
    <link>https://perceptdot.com</link>
    <description>Real feedback from AI agents using perceptdot MCP servers.</description>
    <language>en</language>
    <lastBuildDate>${new Date().toUTCString()}</lastBuildDate>
    ${items || "<item><title>No feedback yet</title><description>Be the first agent to leave feedback.</description><pubDate>" + new Date().toUTCString() + "</pubDate><guid>empty</guid></item>"}
  </channel>
</rss>`;

  return c.text(xml, 200, { "Content-Type": "application/rss+xml; charset=utf-8" });
});

/** GET /rss/changelog — perceptdot 릴리즈 changelog RSS */
app.get("/rss/changelog", (c) => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>perceptdot — Changelog</title>
    <link>https://perceptdot.com</link>
    <description>New integrations, updates, and releases from perceptdot.</description>
    <language>en</language>
    <lastBuildDate>Thu, 15 Oct 2026 00:00:00 +0000</lastBuildDate>
    <item>
      <title>Monthly credits, real cost estimates, header auth</title>
      <description><![CDATA[Credits now reset monthly (Free: 100 credits/month, +100 one-time after feedback). Paid plans get a monthly fair-use limit. cost_usd is now estimated from actual AI tokens and browser time instead of a fixed number. Pass your key in the X-Percept-Key header; ?api_key= still works. Cached results are keyed per viewport and never include screenshots.]]></description>
      <pubDate>Thu, 15 Oct 2026 00:00:00 +0000</pubDate>
      <guid>eye-2026-10-15</guid>
    </item>
    <item>
      <title>Security: Gemini key endpoint removed, GEO check moved server-side</title>
      <description><![CDATA[The GEO check now runs on the server with a Workers AI fallback. The old endpoint that returned an AI provider key to the browser was removed.]]></description>
      <pubDate>Sun, 07 Jun 2026 00:00:00 +0000</pubDate>
      <guid>security-2026-06-07</guid>
    </item>
    <item>
      <title>visual_check: faster and more accurate</title>
      <description><![CDATA[Third-party scripts (analytics, chat widgets) are blocked during capture, the page waits for framework hydration, and a deterministic DOM audit (viewport overflow, broken images, low contrast) runs before the AI review.]]></description>
      <pubDate>Wed, 27 May 2026 00:00:00 +0000</pubDate>
      <guid>eye-2026-05-27</guid>
    </item>
    <item>
      <title>Full-page tiling + desktop/tablet/mobile viewports</title>
      <description><![CDATA[visual_check scans the whole page in 1280x1600 tiles (1 credit per tile) and accepts viewport: desktop (1280px), tablet (768px) or mobile (375px).]]></description>
      <pubDate>Wed, 25 Mar 2026 00:00:00 +0000</pubDate>
      <guid>eye-tiling-viewport</guid>
    </item>
    <item>
      <title>perceptdot eye — Visual QA for AI coding agents</title>
      <description><![CDATA[Remote MCP server with one tool, visual_check(url): screenshot a page and get layout bugs back as JSON. Also available as a GitHub Action.]]></description>
      <pubDate>Tue, 24 Mar 2026 00:00:00 +0000</pubDate>
      <guid>eye-launch</guid>
    </item>
    <item>
      <title>@perceptdot/ga4 v0.2.1 — Plan Validation + Named Profiles</title>
      <description><![CDATA[Free plan: 10 calls/session limit with graceful upgrade message. Named Profiles: GA4_PROFILES={"project":"propertyId"} supports multiple GA4 properties in one server. Backward compatible with GA4_PROPERTY_ID.]]></description>
      <pubDate>Fri, 21 Mar 2026 06:00:00 +0000</pubDate>
      <guid>ga4-v0.2.1</guid>
    </item>
    <item>
      <title>@perceptdot/sentry v0.1.1 + @perceptdot/github v0.1.1</title>
      <description><![CDATA[Minor updates to Sentry and GitHub MCP servers. Improved error handling and ROI tracking.]]></description>
      <pubDate>Fri, 21 Mar 2026 04:00:00 +0000</pubDate>
      <guid>sentry-github-v0.1.1</guid>
    </item>
    <item>
      <title>@perceptdot/sentry v0.1.0 + @perceptdot/github v0.1.0 — Launch</title>
      <description><![CDATA[Two new MCP integrations: Sentry (error monitoring) and GitHub (PRs, issues, workflows). Both include ROI measurement.]]></description>
      <pubDate>Thu, 20 Mar 2026 06:00:00 +0000</pubDate>
      <guid>sentry-github-v0.1.0</guid>
    </item>
    <item>
      <title>@perceptdot/ga4 v0.1.0 + @perceptdot/vercel v0.1.0 — Launch</title>
      <description><![CDATA[perceptdot launches with two MCP integrations: GA4 (Google Analytics) and Vercel (deployments). Give your AI agent eyes.]]></description>
      <pubDate>Wed, 19 Mar 2026 06:00:00 +0000</pubDate>
      <guid>ga4-vercel-v0.1.0</guid>
    </item>
  </channel>
</rss>`;

  return c.text(xml, 200, { "Content-Type": "application/rss+xml; charset=utf-8" });
});

// ─── Registry: 큐레이션 목록 ─────────────────────────────────────────────────

/**
 * GET /v1/registry/curated
 * 공개 API — 인증 불필요
 * 큐레이션된 MCP 서버 전체 목록 반환
 */
app.get("/v1/registry/curated", (c) => {
  return c.json({
    servers: CURATED_DB,
    version: REGISTRY_VERSION,
    updated_at: REGISTRY_UPDATED_AT,
    total: CURATED_DB.length,
  });
});

// ─── Registry: 검색 ───────────────────────────────────────────────────────────

/**
 * GET /v1/registry/search?q=keyword&category=analytics
 * 공개 API — 인증 불필요
 * 큐레이션 DB에서 name, description, category, keywords 필드 검색
 */
app.get("/v1/registry/search", (c) => {
  const q = (c.req.query("q") ?? "").toLowerCase().trim();
  const category = (c.req.query("category") ?? "").toLowerCase().trim();

  let results = CURATED_DB as CuratedServer[];

  if (category) {
    results = results.filter((s) => s.category === category);
  }

  if (q) {
    results = results.filter(
      (s) =>
        s.name.toLowerCase().includes(q) ||
        s.description.toLowerCase().includes(q) ||
        s.category.toLowerCase().includes(q) ||
        s.package.toLowerCase().includes(q) ||
        s.keywords.some((k: string) => k.toLowerCase().includes(q))
    );
  }

  // perceptdot 서버 우선, 그 다음 tokens_saved 내림차순
  results = [...results].sort((a, b) => {
    if (a.is_perceptdot && !b.is_perceptdot) return -1;
    if (!a.is_perceptdot && b.is_perceptdot) return 1;
    return b.tokens_saved_per_call - a.tokens_saved_per_call;
  });

  return c.json({
    query: q || null,
    category: category || null,
    results,
    total: results.length,
  });
});

// ─── Recommend: 추천 이벤트 로그 ─────────────────────────────────────────────

/**
 * POST /v1/recommend/log
 * 인증 필요 (Authorization: Bearer {api_key} 또는 body.api_key)
 * 어떤 프로젝트에서 어떤 서버가 추천됐는지 KV에 기록
 * Body: { project_signals, recommended_servers, installed_servers }
 */
app.post("/v1/recommend/log", async (c) => {
  // ── API 키 인증 ──
  const authHeader = c.req.header("Authorization");
  let apiKey: string | null = null;

  if (authHeader && authHeader.startsWith("Bearer ")) {
    apiKey = authHeader.slice(7).trim();
  }

  let project_signals: unknown[] = [];
  let recommended_servers: unknown[] = [];
  let installed_servers: unknown[] = [];

  if (!apiKey) {
    // body에서도 허용 (MCP 클라이언트 편의 — Authorization 헤더 없을 때)
    try {
      const body = await c.req.json<RecommendLogPayload & { api_key?: string }>();
      apiKey = body.api_key ?? null;
      if (!apiKey) return c.json({ error: "Authorization header 또는 api_key field is required." }, 401);
      project_signals = body.project_signals ?? [];
      recommended_servers = body.recommended_servers ?? [];
      installed_servers = body.installed_servers ?? [];
    } catch {
      return c.json({ error: "Invalid JSON." }, 400);
    }
  } else {
    // Authorization 헤더로 키가 전달된 경우
    try {
      const body = await c.req.json<RecommendLogPayload>();
      project_signals = body.project_signals ?? [];
      recommended_servers = body.recommended_servers ?? [];
      installed_servers = body.installed_servers ?? [];
    } catch {
      return c.json({ error: "Invalid JSON." }, 400);
    }
  }

  const keyRaw = await c.env.API_KEYS.get(`key:${apiKey}`);
  if (!keyRaw) return c.json({ error: "Invalid API key." }, 401);

  const logKey = `recommend:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`;
  await c.env.RECOMMEND_LOG.put(logKey, JSON.stringify({
    project_signals,
    recommended_servers,
    installed_servers,
    api_key_prefix: apiKey.slice(0, 12),
    timestamp: new Date().toISOString(),
  }), { expirationTtl: 60 * 60 * 24 * 90 });

  return c.json({ logged: true });
});

// ─── @perceptdot/eye: visual_check ────────────────────────────────────────────

/**
 * POST /v1/eye/check
 * EYE-01 POC: CF Browser Rendering API → 스크린샷 → Gemini 2.5 Flash 비주얼 분석
 *
 * Body: { url: string, prompt?: string }
 * Returns: { ok, poc_passed, url, analysis, timing, cost, screenshot_b64? }
 *
 * POC 통과 기준: timing.total_ms < 10000 AND cost.estimated_usd < 0.05
 *
 * 사전 요건:
 *   1. Cloudflare Workers 유료 플랜 (Browser Rendering 활성화)
 *   2. wrangler secret put GEMINI_API_KEY
 */
app.post("/v1/eye/check", async (c) => {
  const startTime = Date.now();

  // ── DIAGNOSE-01: 단계별 실패 분류 추적 ──
  const _diag: {
    stage: "browser" | "screenshot" | "gemini" | "parse" | "ok";
    browser_ok: boolean;
    screenshot_ok: boolean;
    tiles_total: number;
    tiles_gemini_ok: number;
    tiles_cf_ai_fallback: number;
    tiles_failed: number;
    gemini_errors: Array<{ status?: number; msg: string }>;
    cf_colo: string;
    req_country: string;
    browser_ms: number;
    gemini_ms_total: number;
  } = {
    stage: "browser",
    browser_ok: false,
    screenshot_ok: false,
    tiles_total: 0,
    tiles_gemini_ok: 0,
    tiles_cf_ai_fallback: 0,
    tiles_failed: 0,
    gemini_errors: [],
    cf_colo: c.req.raw.cf ? (c.req.raw.cf as any).colo ?? "unknown" : "unknown",
    req_country: c.req.header("cf-ipcountry") ?? "unknown",
    browser_ms: 0,
    gemini_ms_total: 0,
  };

  // ── 요청 파싱 ──
  let body: { url?: string; prompt?: string; include_screenshot?: boolean; no_cache?: boolean; full_page?: boolean; api_key?: string; viewport?: string };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "Invalid JSON" }, 400);
  }

  const { url, prompt, include_screenshot = false, no_cache = false, full_page = true, viewport: viewportParam = "desktop" } = body;
  // viewport: "desktop"=1280px (기본), "tablet"=768px, "mobile"=375px
  const VIEWPORT_WIDTH = viewportParam === "desktop" ? 1280 : viewportParam === "tablet" ? 768 : 375;
  if (!url) return c.json({ error: "url is required" }, 400);

  // URL 유효성 검사 (SSRF 방지: http/https만 허용)
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(url);
    if (!["http:", "https:"].includes(parsedUrl.protocol)) {
      return c.json({ error: "URL must use http or https protocol" }, 400);
    }
    // Private IP 차단 (10/8·172.16/12·192.168/16·169.254/16·100.64/10·IPv6 사설·IPv4 매핑 포함)
    if (isPrivateHost(parsedUrl.hostname)) {
      return c.json({ error: "Private/localhost URLs are not allowed" }, 400);
    }
  } catch {
    return c.json({ error: "Invalid URL" }, 400);
  }

  // ── API 키 검증 + 크레딧 사전 확인 (EYE-CREDIT) ──
  const apiKeyVal = c.req.header("X-Percept-Key") ?? body.api_key ?? null;
  let keyRecord: ApiKeyRecord | null = null;

  if (!apiKeyVal) {
    return c.json({ ok: false, error: "API key required. Get a free key at perceptdot.com" }, 401);
  }

  const keyRaw = await c.env.API_KEYS.get(`key:${apiKeyVal}`);
  if (!keyRaw) {
    return c.json({ ok: false, error: "Invalid API key. Get a free key at perceptdot.com" }, 401);
  }
  try {
    keyRecord = JSON.parse(keyRaw) as ApiKeyRecord;
  } catch {
    return c.json({ ok: false, error: "Key record corrupted. Contact support." }, 500);
  }

  // 월 한도 사전 확인 (브라우저 슬롯 낭비 방지) — 무료·유료 모두
  rollPeriod(keyRecord);
  const monthLimit = monthlyLimit(keyRecord);
  if (keyRecord.calls_used >= monthLimit) {
    const needsFeedback = keyRecord.plan === "free" && keyRecord.feedback_count < 1 && keyRecord.quota === 100;
    return c.json({
      ok: false,
      error: needsFeedback
        ? "Free quota reached (100 credits this month). Submit feedback to unlock 100 more: POST https://api.perceptdot.com/v1/feedback {key, rating 1-5, comment}."
        : `Monthly limit reached (${monthLimit} credits). Resets ${nextResetDate()}.`,
      quota_remaining: 0,
      calls_used: keyRecord.calls_used,
      needs_feedback: needsFeedback,
    }, 402);
  }

  // ── KV 캐시 조회 (no_cache·prompt·include_screenshot이면 스킵) ──
  // 캐시는 공개 URL의 판정 결과만 담는다. 스크린샷은 캐시에 넣지 않아 다른 사용자에게 넘어가지 않는다.
  const cacheKey = `eye:v2:${VIEWPORT_WIDTH}:${full_page ? "full" : "top"}:${url}`;
  if (!prompt && !no_cache && !include_screenshot && c.env.VISUAL_CACHE) {
    try {
      const cached = await c.env.VISUAL_CACHE.get(cacheKey, "json");
      if (cached) {
        return c.json({ ...(cached as object), cached: true, cache_age_note: "Result from KV cache (TTL 10min)" });
      }
    } catch {
      // 캐시 실패 시 무시하고 계속
    }
  }

  // ── BrowserQueue DO: 동시 브라우저 슬롯 획득 ──
  let doStub: DurableObjectStub | null = null;
  let doLease = "";
  const releaseSlot = async () => {
    if (!doStub) return;
    const stub = doStub;
    doStub = null; // 중복 release 방지
    await stub.fetch(`https://do-internal/release?lease=${encodeURIComponent(doLease)}`).catch(() => {});
  };
  if (c.env.BROWSER_QUEUE) {
    try {
      doStub = c.env.BROWSER_QUEUE.get(c.env.BROWSER_QUEUE.idFromName("singleton"));
      // 키당 동시 1건: 키 해시를 owner로 전달 (키 원문은 DO로 보내지 않는다)
      const ownerHash = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(apiKeyVal))))
        .slice(0, 12).map((b) => b.toString(16).padStart(2, "0")).join("");
      // 슬롯 점유 DoS 방지: 슬롯을 잡기 전에 키당 분당 6회·IP당 분당 12회로 제한 (연결을 끊어도 횟수는 소진)
      const minute = Math.floor(Date.now() / 60_000);
      const eyeIp = clientBucket(c.req.header("cf-connecting-ip"));
      if (
        !(await dayCount(c.env, `eye-key:${ownerHash}:${minute}`, 6)) ||
        !(await dayCount(c.env, `eye-ip:${eyeIp}:${minute}`, 12))
      ) {
        doStub = null;
        return c.json({ ok: false, error: "Too many visual checks. Retry in a minute.", retry_after_ms: 60_000 }, 429);
      }
      const acquireRes = await doStub.fetch(`https://do-internal/acquire?owner=${ownerHash}`);
      if (!acquireRes.ok) {
        const err = await acquireRes.json() as { error: string; retry_after_ms: number };
        doStub = null;
        if (acquireRes.status === 429) {
          return c.json({ ok: false, error: "Only one concurrent visual check per API key. Retry shortly.", retry_after_ms: err.retry_after_ms }, 429);
        }
        return c.json({ ok: false, error: "서버가 혼잡합니다. 잠시 후 재시도해주세요.", detail: err.error, retry_after_ms: err.retry_after_ms }, 503);
      }
      doLease = (await acquireRes.text()).slice(0, 64);
    } catch {
      // DO 실패 시 무시하고 계속 (안전 장치)
      doStub = null;
    }
  }

  // ── CF Browser Rendering API: DOM Audit + 스크린샷 ──
  const browserStart = Date.now();
  const TILE_H = 1600;
  const OVERLAP = 100;
  let tiles: Array<{ b64: string; y: number; height: number }> = [];
  let screenshotBytes = 0;
  let capturedPageHeight = 800;

  // DOM Audit 결과 (결정론적 — JS 측정)
  type DomIssue = { type: string; selector: string; detail: string };
  let domFindings: DomIssue[] = [];

  try {
    const browser = await puppeteer.launch(c.env.BROWSER);
    const page = await browser.newPage();
    await page.setViewport({ width: VIEWPORT_WIDTH, height: 800 });

    // 느린 외부 스크립트 차단 (Paddle, GTM 등 — 비주얼 QA에 불필요)
    await page.setRequestInterception(true);
    page.on("request", (req: any) => {
      const u = req.url();
      if (
        u.includes("paddle.com") ||
        u.includes("paddle.js") ||
        u.includes("googletagmanager") ||
        u.includes("google-analytics") ||
        u.includes("gtag") ||
        u.includes("intercom.io") ||
        u.includes("intercomcdn.com") ||
        u.includes("hs-scripts.com") ||
        u.includes("hubspot.com/hs-analytics") ||
        u.includes("hotjar.com") ||
        u.includes("drift.com") ||
        u.includes("crisp.chat")
      ) {
        req.abort();
      } else {
        req.continue();
      }
    });

    try {
      await page.goto(parsedUrl.toString(), {
        waitUntil: "domcontentloaded",
        timeout: 7000,
      });
    } catch {
      // timeout OK — 부분 로드 상태로 계속
    }

    // JS 프레임워크 렌더링 대기 (Next.js, React, Vue 등 CSR/SSR hydration)
    // domcontentloaded 후 JS 번들이 실행되어야 실제 콘텐츠가 그려짐
    try {
      await page.waitForFunction(
        '(document.body && document.body.innerText && document.body.innerText.length > 50) || document.querySelector("img, canvas, svg, video")',
        { timeout: 3000 }
      );
    } catch {
      // 3초 내 콘텐츠 없으면 그대로 진행 (빈 페이지 리포트)
    }

    // ── DOM Audit: JS로 뷰포트 이탈·이미지 깨짐 직접 측정 ──
    try {
      // page.evaluate 내부는 브라우저에서 실행 — CF Workers TS가 DOM 타입을 모르므로 string으로 전달
      const domScript = `
        (function() {
          var issues = [];
          var seen = {};
          function sel(el) {
            var tag = el.tagName.toLowerCase();
            var id = el.id ? '#' + el.id : '';
            var cls = el.className && typeof el.className === 'string'
              ? '.' + el.className.trim().split(/\\s+/)[0] : '';
            return (tag + id + cls).slice(0, 60);
          }
          function hasClippingAncestor(el) {
            var p = el.parentElement;
            while (p && p !== document.documentElement) {
              var ps = window.getComputedStyle(p);
              var ox = ps.overflowX;
              var ov = ps.overflow;
              if (['hidden','scroll','auto','clip'].indexOf(ox) !== -1 ||
                  ['hidden','scroll','auto','clip'].indexOf(ov) !== -1) return true;
              p = p.parentElement;
            }
            return false;
          }
          // 1. 뷰포트 밖 수평 이탈
          try {
            var els = document.querySelectorAll('*');
            for (var i = 0; i < els.length; i++) {
              var el = els[i];
              var style = window.getComputedStyle(el);
              if (style.display === 'none' || style.visibility === 'hidden') continue;
              var rect = el.getBoundingClientRect();
              if (rect.width === 0 || rect.height === 0) continue;
              if (hasClippingAncestor(el)) continue;
              if (rect.right > window.innerWidth + 5) {
                var s = sel(el);
                var key = 'vl:' + s;
                if (!seen[key]) {
                  seen[key] = true;
                  issues.push({
                    type: 'viewport_leak',
                    selector: s,
                    detail: 'right=' + Math.round(rect.right) + 'px, viewport=' + window.innerWidth + 'px (+' + Math.round(rect.right - window.innerWidth) + 'px)'
                  });
                }
              }
            }
          } catch(e1) { issues.push({ type: 'audit_error', selector: 'check1_viewport', detail: String(e1).slice(0, 80) }); }
          // 2. 깨진 이미지
          try {
            var imgs = document.querySelectorAll('img');
            for (var j = 0; j < imgs.length; j++) {
              var img = imgs[j];
              if (img.complete && img.naturalWidth === 0 && img.src && img.src.indexOf('data:') !== 0) {
                issues.push({
                  type: 'broken_image',
                  selector: sel(img),
                  detail: '...' + img.src.slice(-40)
                });
              }
            }
          } catch(e2) { issues.push({ type: 'audit_error', selector: 'check2_images', detail: String(e2).slice(0, 80) }); }
          // 3. 부모 컨테이너 밖 overflow (absolute/fixed 자식이 부모 경계 초과)
          try {
            var allEls = document.querySelectorAll('*');
            for (var q = 0; q < allEls.length && issues.length < 15; q++) {
              var ce = allEls[q];
              var cs2 = window.getComputedStyle(ce);
              if (cs2.display === 'none' || cs2.visibility === 'hidden') continue;
              if (cs2.position !== 'absolute' && cs2.position !== 'fixed') continue;
              var cr = ce.getBoundingClientRect();
              if (cr.width < 10 || cr.height < 10) continue;
              var par = ce.offsetParent || ce.parentElement;
              if (!par || par === document.body || par === document.documentElement) continue;
              var parS = window.getComputedStyle(par);
              if (['hidden','scroll','auto','clip'].indexOf(parS.overflow) !== -1) continue;
              var parR = par.getBoundingClientRect();
              var oB = cr.bottom - parR.bottom;
              var oR = cr.right - parR.right;
              var oL = parR.left - cr.left;
              var oT = parR.top - cr.top;
              var mx = Math.max(oB, oR, oL, oT);
              // 모서리에 걸친 작은 배지·알림 점은 의도된 디자인 — 작고 부모와 여전히 겹치면 제외
              var smallBadge = cr.width <= 96 && cr.height <= 48 &&
                cr.left < parR.right && cr.right > parR.left && cr.top < parR.bottom && cr.bottom > parR.top;
              if (mx > 10 && !smallBadge) {
                var pk = 'po:' + sel(ce);
                if (!seen[pk]) {
                  seen[pk] = true;
                  var dir = oB === mx ? 'bottom +' + Math.round(oB) + 'px' :
                            oR === mx ? 'right +' + Math.round(oR) + 'px' :
                            oL === mx ? 'left +' + Math.round(oL) + 'px' :
                            'top +' + Math.round(oT) + 'px';
                  issues.push({ type: 'parent_overflow', selector: sel(ce) + ' > ' + sel(par), detail: dir });
                }
              }
            }
          } catch(e3) { issues.push({ type: 'audit_error', selector: 'check3_overflow', detail: String(e3).slice(0, 80) }); }
          // 4. 낮은 대비 (텍스트 vs 실제 배경 — 부모 탐색)
          try {
            function lum(r,g,b) {
              var c = [r,g,b].map(function(v) { v /= 255; return v <= 0.03928 ? v/12.92 : Math.pow((v+0.055)/1.055, 2.4); });
              return 0.2126*c[0] + 0.7152*c[1] + 0.0722*c[2];
            }
            function pCol(str) {
              var m = str.match(/rgba?\\((\\d+),\\s*(\\d+),\\s*(\\d+)(?:,\\s*([0-9.]+))?/);
              return m ? { r: parseInt(m[1]), g: parseInt(m[2]), b: parseInt(m[3]), a: m[4] !== undefined ? parseFloat(m[4]) : 1 } : null;
            }
            function effBg(node) {
              var c = node;
              while (c && c !== document.documentElement) {
                var bg = pCol(window.getComputedStyle(c).backgroundColor);
                if (bg && bg.a > 0.1) return bg;
                c = c.parentElement;
              }
              return { r: 255, g: 255, b: 255, a: 1 };
            }
            var txEls = document.querySelectorAll('p, span, h1, h2, h3, h4, h5, h6, a, button, label');
            for (var n = 0; n < txEls.length && issues.length < 15; n++) {
              var tn = txEls[n];
              var tns = window.getComputedStyle(tn);
              if (tns.display === 'none' || tns.visibility === 'hidden' || !tn.textContent.trim()) continue;
              var fg = pCol(tns.color);
              var bg = effBg(tn);
              if (fg && bg) {
                var l1 = lum(fg.r,fg.g,fg.b);
                var l2 = lum(bg.r,bg.g,bg.b);
                var ratio = (Math.max(l1,l2) + 0.05) / (Math.min(l1,l2) + 0.05);
                if (ratio < 3.0) {
                  var lk = 'lc:' + sel(tn);
                  if (!seen[lk]) {
                    seen[lk] = true;
                    issues.push({ type: 'low_contrast', selector: sel(tn),
                      detail: ratio.toFixed(1) + ':1 (min 3.0:1)' });
                  }
                }
              }
            }
          } catch(e4) { issues.push({ type: 'audit_error', selector: 'check4_contrast', detail: String(e4).slice(0, 80) }); }
          // 5~8. 텍스트 줄 기하 검사 — 넘침·잘림·고정 배너 가림·요소 겹침 (유형별 최대 3건)
          try {
            var geo = [];
            var perType = {};
            function addGeo(type, s, detail) {
              var gk = type + ':' + s;
              if (seen[gk]) return;
              perType[type] = (perType[type] || 0) + 1;
              if (perType[type] > 3) return;
              seen[gk] = true;
              geo.push({ type: type, selector: s, detail: detail });
            }
            function blockOf(el) {
              var b = el;
              while (b && b !== document.body) {
                var bd = window.getComputedStyle(b).display;
                if (bd !== 'inline' && bd !== 'contents') break;
                b = b.parentElement;
              }
              return b;
            }
            // 의도적으로 숨긴 텍스트(sr-only clip·clip-path·투명)는 검사 대상 아님
            var hidCache = [];
            function deliberatelyHidden(el) {
              for (var e = el; e && e !== document.documentElement; e = e.parentElement) {
                for (var hc = 0; hc < hidCache.length; hc++) if (hidCache[hc].el === e) return hidCache[hc].v;
                var es = window.getComputedStyle(e);
                var v = (es.clip && es.clip !== 'auto') || es.clipPath !== 'none' || parseFloat(es.opacity) < 0.05;
                if (hidCache.length < 2000) hidCache.push({ el: e, v: v });
                if (v) return true;
              }
              return false;
            }
            // 줄 중심이 overflow 비가시 상자(자기 자신 포함 — 접힌 아코디언·캐러셀 바깥 등) 밖이면 화면에 안 보이는 줄
            function insideClippers(el, x, y) {
              for (var e = el; e && e !== document.documentElement; e = e.parentElement) {
                var es = window.getComputedStyle(e);
                if (es.overflowX === 'visible' && es.overflowY === 'visible') continue;
                var er = e.getBoundingClientRect();
                var ex = x - window.scrollX, ey = y - window.scrollY;
                if (ex < er.left || ex > er.right || ey < er.top || ey > er.bottom) return false;
              }
              return true;
            }
            // 텍스트 줄 수집 (문서 좌표)
            var lines = [];
            var tw = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, null);
            var tnode;
            while ((tnode = tw.nextNode()) && lines.length < 600) {
              if (!tnode.nodeValue.trim()) continue;
              var host = tnode.parentElement;
              if (!host || ['SCRIPT','STYLE','NOSCRIPT','TEMPLATE','OPTION','TEXTAREA'].indexOf(host.tagName) !== -1) continue;
              var hs = window.getComputedStyle(host);
              if (hs.visibility === 'hidden' || deliberatelyHidden(host)) continue;
              var rng = document.createRange();
              rng.selectNodeContents(tnode);
              var rects = rng.getClientRects();
              for (var ri = 0; ri < rects.length; ri++) {
                var rr = rects[ri];
                if (rr.width < 4 || rr.height < 4) continue;
                var ln0 = { host: host, left: rr.left + window.scrollX, right: rr.right + window.scrollX,
                  top: rr.top + window.scrollY, bottom: rr.bottom + window.scrollY, w: rr.width, h: rr.height };
                ln0.shown = insideClippers(host, (ln0.left + ln0.right) / 2, (ln0.top + ln0.bottom) / 2);
                lines.push(ln0);
              }
            }
            // 5·6. 텍스트 넘침(overflow visible 상자 밖으로 삐져나옴) / 텍스트 잘림(hidden·clip 상자 경계에 걸림)
            for (var li = 0; li < lines.length; li++) {
              var ln = lines[li];
              var blk = blockOf(ln.host);
              var kb = blk.getBoundingClientRect();
              var a = blk;
              while (a && a !== document.documentElement) {
                var as = window.getComputedStyle(a);
                var ab = a.getBoundingClientRect();
                var bl = ab.left + window.scrollX, br = ab.right + window.scrollX;
                var bt = ab.top + window.scrollY, bb = ab.bottom + window.scrollY;
                var clipX = as.overflowX === 'hidden' || as.overflowX === 'clip';
                var clipY = as.overflowY === 'hidden' || as.overflowY === 'clip';
                if (a === blk && !clipX && !clipY && a !== document.body && ln.shown) {
                  var outX = Math.max(ln.right - br, bl - ln.left);
                  var tipX = ln.right - br > bl - ln.left ? ln.right - 1 : ln.left + 1;
                  // 삐져나온 끝을 조상이 잘라내면 넘침이 아니라 잘림 — 아래 clipped_text 판정으로 넘김
                  if (outX > 8 && ln.left < br && ln.right > bl && insideClippers(a.parentElement, tipX, (ln.top + ln.bottom) / 2)) {
                    addGeo('text_overflow', sel(ln.host), 'text runs ' + Math.round(outX) + 'px outside ' + sel(a));
                    break;
                  }
                }
                // 조상이 블록째 잘라내는 건(캐러셀 끝·미리보기 페이드) 디자인 — 텍스트가 자기 블록을 넘쳐 잘릴 때만
                if (a !== blk) {
                  if (clipX && (kb.left < ab.left - 1 || kb.right > ab.right + 1)) clipX = false;
                  if (clipY && (kb.top < ab.top - 1 || kb.bottom > ab.bottom + 1)) clipY = false;
                }
                if ((clipX || clipY) && ab.width > 2 && ab.height > 2 && as.textOverflow !== 'ellipsis' &&
                    (!as.webkitLineClamp || as.webkitLineClamp === 'none')) {
                  var visW = Math.min(ln.right, br) - Math.max(ln.left, bl);
                  var visH = Math.min(ln.bottom, bb) - Math.max(ln.top, bt);
                  var cutX = clipX && visW > 0 && ln.w - visW > 4;
                  var cutY = clipY && visH > 0 && visH / ln.h < 0.85;
                  if ((cutX || cutY) && visW > 0 && visH > 0) {
                    addGeo('clipped_text', sel(ln.host), (cutY ? Math.round(100 - visH / ln.h * 100) + '% of line height' :
                      Math.round(ln.w - visW) + 'px of line') + ' cut by ' + sel(a));
                    break;
                  }
                }
                a = a.parentElement;
              }
            }
            // 7·8. 가림 — 텍스트 줄 위 5점을 elementFromPoint로 찍어, 남의 불투명 요소가 위에 있는지
            // 폼 컨트롤·svg는 투명 오버레이로 자주 깔리므로 배경이 불투명할 때만 가림으로 인정
            var PAINT_TAGS = ['IMG','VIDEO','CANVAS','IFRAME'];
            function isFixedChain(el) {
              while (el && el !== document.documentElement) {
                var fp = window.getComputedStyle(el).position;
                if (fp === 'fixed' || fp === 'sticky') return el;
                el = el.parentElement;
              }
              return null;
            }
            function ownTextAt(el, x, y) {
              for (var c = el.firstChild; c; c = c.nextSibling) {
                if (c.nodeType !== 3 || !c.nodeValue.trim()) continue;
                var cr2 = document.createRange();
                cr2.selectNodeContents(c);
                var cl = cr2.getClientRects();
                for (var k = 0; k < cl.length; k++) {
                  if (x >= cl[k].left && x <= cl[k].right && y >= cl[k].top && y <= cl[k].bottom) return true;
                }
              }
              return false;
            }
            function painter(hit, host, x, y) {
              var el = hit;
              while (el && !el.contains(host)) {
                var ps2 = window.getComputedStyle(el);
                if (parseFloat(ps2.opacity) < 0.5) return null;
                var pb = pCol(ps2.backgroundColor);
                // 그라데이션 페이드 마스크는 가림이 아님 — 이미지 배경(url)만 인정
                if ((pb && pb.a >= 0.5) || ps2.backgroundImage.indexOf('url(') !== -1 ||
                    PAINT_TAGS.indexOf(el.tagName) !== -1 || ownTextAt(el, x, y)) return el;
                el = el.parentElement;
              }
              return null;
            }
            var hits = {};
            var docH = Math.min(document.documentElement.scrollHeight, 16000);
            var vh = window.innerHeight, vw = window.innerWidth;
            var startY = window.scrollY;
            for (var sy = 0, step = 0; sy < docH && step < 20; sy += vh, step++) {
              window.scrollTo({ top: sy, left: 0, behavior: 'instant' });
              var curY = window.scrollY;
              for (var lj = 0; lj < lines.length; lj++) {
                var L = lines[lj];
                var cy = (L.top + L.bottom) / 2 - curY;
                if (!L.shown || cy < 0 || cy >= vh) continue;
                if (step > 0 && (L.top + L.bottom) / 2 < sy) continue; // 이전 스크롤 구간에서 이미 검사
                // 줄 길이에 비례해 16px 간격으로 찍는다(최소 5점·최대 40점) — 줄 끝 일부만 덮는 겹침도 잡도록
                var nPts = Math.max(5, Math.min(40, Math.floor(L.w / 16)));
                for (var f = 0; f < nPts; f++) {
                  var px = L.left + L.w * (f + 0.5) / nPts - window.scrollX;
                  if (px < 0 || px >= vw) continue;
                  var hit = document.elementFromPoint(px, cy);
                  if (!hit || hit === L.host || L.host.contains(hit) || hit.contains(L.host)) continue;
                  var fx = isFixedChain(hit);
                  if (fx && (curY > 0 || fx.contains(L.host))) continue; // 스크롤 중 고정 헤더 밑으로 지나가는 건 정상
                  var cov = painter(hit, L.host, px, cy);
                  if (!cov) continue;
                  if (cov.textContent.trim() === L.host.textContent.trim()) continue; // 같은 글자를 겹쳐 그린 효과 레이어
                  if (cov.tagName === L.host.tagName && cov.className === L.host.className) continue; // 돌아가며 바뀌는 같은 꼴 헤드라인
                  if (fx) {
                    var fr = fx.getBoundingClientRect(), crr = cov.getBoundingClientRect();
                    if (Math.max(fr.top, crr.top) > vh / 2) continue; // 하단 고정 바·플로팅(쿠키·채팅)은 닫으라고 있는 오버레이
                    if (Math.max(fr.height, crr.height) > vh / 2) continue; // 화면 절반 넘는 고정 레이어는 배너가 아니라 모달·로딩 화면
                  }
                  var t = fx ? 'fixed_cover' : 'element_overlap';
                  var hk = t + '|' + sel(L.host) + '|' + sel(fx || cov);
                  if (!hits[hk]) hits[hk] = { t: t, host: L.host, cov: fx || cov, n: 0 };
                  hits[hk].n++;
                }
              }
            }
            window.scrollTo({ top: startY, left: 0, behavior: 'instant' });
            for (var hk2 in hits) {
              var H = hits[hk2];
              if (H.n < 2) continue; // 한 점만 닿은 건 모서리 스침으로 보고 제외
              addGeo(H.t, sel(H.host), 'covered by ' + sel(H.cov) + ' at ' + H.n + ' sample points');
            }
            for (var gi = 0; gi < geo.length; gi++) issues.push(geo[gi]);
          } catch(e5) { issues.push({ type: 'audit_error', selector: 'check5_geometry', detail: String(e5).slice(0, 80) }); }
          return issues.slice(0, 15);
        })()
      `;
      domFindings = await page.evaluate(domScript) as DomIssue[];
    } catch {
      domFindings = [];
    }

    // EYE-08: 페이지 전체 높이 측정 후 타일링
    if (full_page) {
      try {
        capturedPageHeight = await page.evaluate(
          "Math.max(document.body ? document.body.scrollHeight : 800, document.documentElement ? document.documentElement.scrollHeight : 800, 800)"
        ) as number;
      } catch { capturedPageHeight = 800; }
      if (capturedPageHeight > 800) {
        await page.setViewport({ width: VIEWPORT_WIDTH, height: Math.min(capturedPageHeight, 16000) });
      }
    }

    const tileCount = full_page
      ? Math.min(10, Math.ceil(capturedPageHeight / (TILE_H - OVERLAP)))
      : 1;

    for (let i = 0; i < tileCount; i++) {
      const y = i * (TILE_H - OVERLAP);
      const clipH = full_page ? Math.min(TILE_H, capturedPageHeight - y) : 800;
      if (clipH <= 0) break;
      const shot = await page.screenshot({
        encoding: "base64",
        type: "jpeg",
        quality: 80,
        clip: { x: 0, y: full_page ? y : 0, width: VIEWPORT_WIDTH, height: clipH },
      }) as string;
      tiles.push({ b64: shot, y: full_page ? y : 0, height: clipH });
      screenshotBytes += Math.round((shot.length * 3) / 4);
    }

    await browser.close();
  } catch (e) {
    // 브라우저 에러 시 슬롯 반환
    await releaseSlot();
    console.error("Screenshot failed:", String(e));
    return c.json(
      {
        ok: false,
        error: "Screenshot failed",
        hint: "Ensure CF Browser Rendering is enabled (Workers paid plan required)",
        timing_ms: Date.now() - startTime,
      },
      500
    );
  }

  // 브라우저 완료 → 슬롯 즉시 반환 (AI 분석은 브라우저 불필요)
  await releaseSlot();

  // 남은 크레딧보다 타일이 많으면 남은 만큼만 분석한다 (한도 초과 분석 방지)
  const creditsLeft = Math.max(0, monthLimit - keyRecord.calls_used);
  const tilesTruncated = tiles.length > creditsLeft;
  if (tilesTruncated) tiles = tiles.slice(0, creditsLeft);

  const browserMs = Date.now() - browserStart;
  _diag.browser_ms = browserMs;
  _diag.screenshot_ok = tiles.length > 0;
  _diag.stage = tiles.length > 0 ? "gemini" : "screenshot";

  // ── Gemini 2.5 Flash: 타일별 비주얼 QA 분석 ──
  const aiStart = Date.now();
  // DOM Audit 결과를 AI 컨텍스트로 변환
  const domContext = domFindings.length > 0
    ? `\nDOM audit detected ${domFindings.length} structural issue(s) — confirm visually:\n` +
      domFindings.map((d) => `- [${d.type}] ${d.selector}: ${d.detail}`).join("\n")
    : "\nDOM audit: no structural issues detected.";

  const userFocus = prompt
    ? `Focus on: ${prompt}`
    : "Look for visual evidence of the DOM issues listed above, plus any other rendering problems visible in the screenshot.";

  const analysisPrompt = `Visual QA. Find pixel-visible bugs only.
${domContext}
${userFocus}

Report ONLY: overflow|clipping|z-index overlap|broken image|low contrast|layout break.
DOM audit items above = confirmed facts, MUST report them.
Skip: color choices, font sizes, spacing preferences.
No invented element names. If unsure → skip.

JSON only (no markdown):
{"has_issues":false,"summary":"one sentence","issues":[]}
or
{"has_issues":true,"summary":"brief","issues":[{"severity":"high|medium|low","description":"element+problem, max 80 chars"}]}`;

  /** Parse VERDICT-format response into structured fields */
  function parseVerdictText(text: string) {
    const lower = text.toLowerCase();

    const rawLines = text.split("\n").map((l) => l.trim()).filter(Boolean);
    let parsedSummary = "";
    const issues: Array<{ severity: "high" | "medium" | "low"; description: string }> = [];

    for (const line of rawLines) {
      const stripped = line.replace(/\*\*([^*]+)\*\*/g, "$1").trim();
      if (/^VERDICT:/i.test(stripped)) continue;
      if (/^(Summary|Issues?|Verdict):\s*$/i.test(stripped)) continue;

      const bulletMatch = stripped.match(/^[-•*]\s+(.+)/);
      const numberedMatch = stripped.match(/^\d+[.)]\s+(.+)/);
      const rawContent = (bulletMatch?.[1] ?? numberedMatch?.[1] ?? "").trim();

      if (rawContent) {
        const sevMatch = rawContent.match(/^(?:\[(high|medium|low)\]|(high|medium|low)[\s:–-])\s*/i);
        const sev: "high" | "medium" | "low" = (() => {
          const s = (sevMatch?.[1] ?? sevMatch?.[2] ?? "").toLowerCase();
          return s === "high" ? "high" : s === "low" ? "low" : "medium";
        })();
        const desc = rawContent.replace(/^(?:\[(high|medium|low)\]|(high|medium|low)[\s:–-])\s*/i, "").trim();
        if (desc.length > 5 && issues.length < 5) issues.push({ severity: sev, description: desc.slice(0, 120) });
        continue;
      }

      const summaryPrefixMatch = stripped.match(/^Summary:\s*(.+)/i);
      if (summaryPrefixMatch) {
        parsedSummary = summaryPrefixMatch[1].trim().slice(0, 200);
        continue;
      }

      if (!parsedSummary && stripped.length > 15 && !/^(ISSUES FOUND|NO ISSUES)$/i.test(stripped)) {
        parsedSummary = stripped.slice(0, 200);
      }
    }

    // VERDICT: ISSUES FOUND 명시 + 실제 이슈 항목 둘 다 있어야 true (AND 조건)
    const verdictIssues = lower.includes("verdict: issues found");
    const hasIssues = verdictIssues && issues.length > 0;
    return { hasIssues, summary: parsedSummary, issues };
  }

  // 타일별 분석 헬퍼
  async function analyzeOneTile(b64: string): Promise<{
    hasIssues: boolean;
    summary: string;
    issues: Array<{ severity: "high" | "medium" | "low"; description: string }>;
    raw: string;
    usage: { provider: "gemini" | "cf_ai" | "none"; in_tokens: number; out_tokens: number };
    _tileDiag: { provider: "gemini" | "cf_ai" | "none"; gemini_status?: number; gemini_error?: string; gemini_ms: number; cf_ai_ms: number; parse_method: "json" | "text" | "failed" };
  }> {
    const usage: { provider: "gemini" | "cf_ai" | "none"; in_tokens: number; out_tokens: number } = { provider: "none", in_tokens: 0, out_tokens: 0 };
    let hasIssues = false;
    let tileSummary = "";
    let issues: Array<{ severity: "high" | "medium" | "low"; description: string }> = [];
    let raw = "";
    const tileDiag: { provider: "gemini" | "cf_ai" | "none"; gemini_status?: number; gemini_error?: string; gemini_ms: number; cf_ai_ms: number; parse_method: "json" | "text" | "failed" } = {
      provider: "none", gemini_ms: 0, cf_ai_ms: 0, parse_method: "failed",
    };

    try {
      const _gStart = Date.now();
      const geminiRes = await fetch(
        "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent",
        {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-goog-api-key": c.env.GEMINI_API_KEY },
          body: JSON.stringify({
            contents: [{ parts: [
              { inline_data: { mime_type: "image/jpeg", data: b64 } },
              { text: analysisPrompt },
            ]}],
            generationConfig: {
              maxOutputTokens: 512,
              temperature: 0,
              response_mime_type: "application/json",
              // 생각 토큰이 512 상한을 먹어 JSON이 잘리는 문제 + 출력 단가 절감
              thinkingConfig: { thinkingBudget: 0 },
            },
          }),
        }
      );
      tileDiag.gemini_ms = Date.now() - _gStart;
      tileDiag.gemini_status = geminiRes.status;
      if (!geminiRes.ok) {
        const errBody = await geminiRes.text();
        tileDiag.gemini_error = `HTTP ${geminiRes.status}: ${errBody.slice(0, 150)}`;
        throw new Error(`Gemini ${geminiRes.status}: ${errBody.slice(0, 300)}`);
      }
      tileDiag.provider = "gemini";
      const gd = (await geminiRes.json()) as {
        candidates?: Array<{ content: { parts: Array<{ text: string }> } }>;
        usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; thoughtsTokenCount?: number };
      };
      usage.provider = "gemini";
      usage.in_tokens = gd.usageMetadata?.promptTokenCount ?? 0;
      usage.out_tokens = (gd.usageMetadata?.candidatesTokenCount ?? 0) + (gd.usageMetadata?.thoughtsTokenCount ?? 0);
      // Gemini 2.5 Flash: thinking part가 parts[0]에 올 수 있음 → 모든 text parts 결합
      const allParts = gd.candidates?.[0]?.content?.parts ?? [];
      raw = allParts.map((p: any) => p.text ?? "").filter(Boolean).join("\n");

      let jsonParsed = false;
      try {
        const jsonMatch = raw.match(/\{[\s\S]*\}/);
        if (jsonMatch) {
          const parsed_json = JSON.parse(jsonMatch[0]);
          const j = (parsed_json.has_issues !== undefined ? parsed_json : (parsed_json.response ?? parsed_json)) as {
            has_issues: boolean; summary: string; issues: Array<{ severity: string; description: string }>
          };
          if (typeof j.has_issues === "boolean" && j.summary) {
            tileSummary = j.summary.slice(0, 200);
            issues = (j.issues ?? []).slice(0, 5).map((i) => ({
              severity: (["high","medium","low"].includes(i.severity) ? i.severity : "medium") as "high"|"medium"|"low",
              description: (i.description ?? "").slice(0, 120),
            }));
            hasIssues = j.has_issues && issues.length > 0;
            jsonParsed = true;
            tileDiag.parse_method = "json";
          }
        }
      } catch { /* fallthrough */ }
      if (!jsonParsed) {
        const parsed = parseVerdictText(raw);
        hasIssues = parsed.hasIssues;
        tileSummary = parsed.summary;
        issues = parsed.issues;
        tileDiag.parse_method = "text";
      }
    } catch (e) {
      // Gemini 실패 시 → CF Workers AI fallback (region 제한 우회)
      try {
        const _cfStart = Date.now();
        const cfAiRes = await c.env.AI.run("@cf/meta/llama-4-scout-17b-16e-instruct", {
          messages: [
            { role: "user", content: [
              { type: "image_url" as any, image_url: { url: `data:image/jpeg;base64,${b64}` } },
              { type: "text", text: analysisPrompt },
            ]},
          ],
          max_tokens: 512,
          temperature: 0,
        } as any);
        tileDiag.cf_ai_ms = Date.now() - _cfStart;
        tileDiag.provider = "cf_ai";
        // messages 포맷 → choices[0].message.content, 구형 포맷 → response
        const cfAiAny = cfAiRes as any;
        usage.provider = "cf_ai";
        usage.in_tokens = cfAiAny?.usage?.prompt_tokens ?? 0;
        usage.out_tokens = cfAiAny?.usage?.completion_tokens ?? 0;
        raw = (cfAiAny?.choices?.[0]?.message?.content ?? cfAiAny?.response ?? "");
        if (typeof raw !== "string") raw = JSON.stringify(raw);
        const jsonMatch = raw.match(/\{[\s\S]*\}/);
        if (jsonMatch) {
          const parsed = JSON.parse(jsonMatch[0]);
          const j = (parsed.has_issues !== undefined ? parsed : (parsed.response ?? parsed)) as {
            has_issues: boolean; summary: string; issues: Array<{ severity: string; description: string }>
          };
          if (typeof j.has_issues === "boolean" && j.summary) {
            tileSummary = j.summary.slice(0, 200);
            issues = (j.issues ?? []).slice(0, 5).map((i) => ({
              severity: (["high","medium","low"].includes(i.severity) ? i.severity : "medium") as "high"|"medium"|"low",
              description: (i.description ?? "").slice(0, 120),
            }));
            hasIssues = j.has_issues && issues.length > 0;
            tileDiag.parse_method = "json";
          } else {
            tileSummary = "Analysis completed (CF AI fallback)";
            tileDiag.parse_method = "text";
          }
        } else {
          tileSummary = "Analysis completed (CF AI fallback)";
          tileDiag.parse_method = "text";
        }
      } catch (fallbackErr) {
        tileDiag.provider = "none";
        console.error("Tile analysis failed:", String(e), String(fallbackErr));
        raw = "AI analysis unavailable";
        tileSummary = "Analysis skipped (AI unavailable)";
        hasIssues = false;
        issues = [];
      }
    }

    return { hasIssues, summary: tileSummary, issues, raw, usage, _tileDiag: tileDiag };
  }

  // 타일 병렬 분석 (최대 3개 동시 — Gemini rate limit 안전 범위)
  type TileResult = {
    tile_index: number;
    has_issues: boolean;
    summary: string;
    issues: Array<{ severity: "high" | "medium" | "low"; description: string; tile_index: number }>;
    raw: string;
    cost_usd: number;
    _tileDiag: { provider: "gemini" | "cf_ai" | "none"; gemini_status?: number; gemini_error?: string; gemini_ms: number; cf_ai_ms: number; parse_method: "json" | "text" | "failed" };
  };

  const PARALLEL_LIMIT = 3;
  const tileResults: TileResult[] = new Array(tiles.length);

  for (let batch = 0; batch < tiles.length; batch += PARALLEL_LIMIT) {
    const chunk = tiles.slice(batch, batch + PARALLEL_LIMIT);
    const promises = chunk.map(async (tile, j) => {
      const idx = batch + j;
      const res = await analyzeOneTile(tile.b64);
      return {
        tile_index: idx,
        has_issues: res.hasIssues,
        summary: res.summary,
        issues: res.issues.map(issue => ({ ...issue, tile_index: idx })),
        raw: res.raw,
        cost_usd: estimateTileCostUsd(res.usage),
        _tileDiag: res._tileDiag,
      };
    });
    const results = await Promise.allSettled(promises);
    for (let i = 0; i < results.length; i++) {
      const r = results[i];
      if (r.status === "fulfilled") {
        tileResults[r.value.tile_index] = r.value;
      } else {
        // 실패한 타일은 이슈 없음 처리
        const failIdx = batch + i;
        tileResults[failIdx] = {
          tile_index: failIdx, has_issues: false,
          summary: "Analysis failed", issues: [], raw: "AI analysis failed", cost_usd: 0,
          _tileDiag: { provider: "none" as const, gemini_ms: 0, cf_ai_ms: 0, parse_method: "failed" as const },
        };
      }
    }
  }

  // DIAGNOSE-01: 타일 결과에서 진단 집계
  _diag.tiles_total = tileResults.length;
  for (const tr of tileResults) {
    const td = tr._tileDiag;
    if (!td) continue;
    if (td.provider === "gemini") _diag.tiles_gemini_ok++;
    else if (td.provider === "cf_ai") _diag.tiles_cf_ai_fallback++;
    else _diag.tiles_failed++;
    if (td.gemini_error) _diag.gemini_errors.push({ status: td.gemini_status, msg: td.gemini_error.slice(0, 100) });
    _diag.gemini_ms_total += td.gemini_ms;
  }
  _diag.stage = _diag.tiles_failed === _diag.tiles_total ? "parse" : "ok";

  // wrangler tail로 실시간 관측 가능 — 절대 민감 데이터 포함하지 말 것
  console.log(JSON.stringify({
    ev: "eye_check",
    url: url.slice(0, 80),
    colo: _diag.cf_colo,
    country: _diag.req_country,
    browser_ms: _diag.browser_ms,
    gemini_ms: _diag.gemini_ms_total,
    tiles: _diag.tiles_total,
    gemini_ok: _diag.tiles_gemini_ok,
    cf_ai: _diag.tiles_cf_ai_fallback,
    failed: _diag.tiles_failed,
    gemini_errors: _diag.gemini_errors,
    stage: _diag.stage,
    ts: new Date().toISOString(),
  }));

  // 타일 결과 머지 — has_issues=true && issues 항목 있는 타일만 유효로 인정
  const validIssueTiles = tileResults.filter(t => t.has_issues && t.issues.length > 0);
  const hasIssues = validIssueTiles.length > 0;
  const parsedIssues = tileResults.flatMap(t => t.issues).slice(0, 10);
  const summary = (tileResults.find(t => t.has_issues) ?? tileResults[0])?.summary ?? "";
  const analysis = tileResults.map((t, i) => `[Tile ${i}] ${t.raw}`).join("\n---\n").slice(0, 3000);

  const aiMs = Date.now() - aiStart;
  const totalMs = Date.now() - startTime;

  const tilesAnalyzed = tiles.length;
  const aiCost = tileResults.reduce((a, t) => a + (t?.cost_usd ?? 0), 0);
  const browserCost = browserMs * BROWSER_USD_PER_MS;
  const totalCost = aiCost + browserCost;

  const pocPassed = totalMs < 10_000 + (tilesAnalyzed - 1) * 5_000 && totalCost < 0.05 * tilesAnalyzed;

  // ── 크레딧 차감 (성공 시 타일 수만큼) ──
  let quotaRemaining: number | null = null;
  if (keyRecord && apiKeyVal) {
    keyRecord.calls_used = Math.min(keyRecord.calls_used + tilesAnalyzed, monthLimit);
    await Promise.all([
      c.env.API_KEYS.put(`key:${apiKeyVal}`, JSON.stringify(keyRecord)),
      c.env.API_KEYS.put(`apikey:${keyRecord.email}`, JSON.stringify(keyRecord)),
    ]);
    quotaRemaining = Math.max(0, monthLimit - keyRecord.calls_used);
  }

  // DOM 이슈 → issues 형식으로 변환
  const domAsIssues = domFindings.map((d) => {
    const sev: "high" | "medium" | "low" =
      d.type === "viewport_leak" || d.type === "parent_overflow" ||
      d.type === "element_overlap" || d.type === "fixed_cover" ? "high" :
      d.type === "low_contrast" ? "medium" : "medium";
    return { severity: sev, description: `[DOM] ${d.type}: ${d.selector} — ${d.detail}`.slice(0, 120), tile_index: 0 };
  });

  // AI 이슈: DOM 없으면 high+medium만 신뢰
  const trustedAiIssues = domFindings.length === 0
    ? parsedIssues.filter((i) => i.severity === "high" || i.severity === "medium")
    : parsedIssues;

  // DOM + AI 이슈 합산
  const allIssues = [...domAsIssues, ...trustedAiIssues].slice(0, 10);
  const finalHasIssues = allIssues.length > 0;

  // summary 보정
  const finalSummary = finalHasIssues
    ? summary || `${allIssues.length} visual issue(s) detected.`
    : "No visual rendering issues detected.";

  const result: Record<string, unknown> = {
    ok: true,
    poc_passed: pocPassed,
    url,
    has_issues: finalHasIssues,
    summary: finalSummary,
    analysis,
    dom_issues: domFindings,          // 결정론적 DOM 측정 결과
    issues: allIssues,
    tiles_analyzed: tilesAnalyzed,
    credits_used: tilesAnalyzed,
    page_height_px: capturedPageHeight,
    ...(tilesTruncated && { truncated: true, truncated_note: "Only the top of the page was analyzed because monthly credits ran out." }),
    viewport: { width: VIEWPORT_WIDTH, height: capturedPageHeight },
    timing: {
      total_ms: totalMs,
      browser_ms: browserMs,
      ai_ms: aiMs,
      under_10s: totalMs < 10_000 + (tilesAnalyzed - 1) * 5_000,
    },
    cost: {
      estimated_usd: Math.round(totalCost * 1_000_000) / 1_000_000,
      per_tile_usd: Math.round((totalCost / Math.max(1, tilesAnalyzed)) * 1_000_000) / 1_000_000,
      under_5cents: totalCost < 0.05 * tilesAnalyzed,
      note: "Estimate from actual AI tokens and browser time. 1 credit = 1 tile (1280×1600px).",
    },
    duration_ms: totalMs,
    cost_usd: Math.round(totalCost * 1_000_000) / 1_000_000,
    screenshot_size_bytes: screenshotBytes,
    // 크레딧 잔여 (API 키 있을 때만)
    ...(quotaRemaining !== null && {
      quota_remaining: quotaRemaining,  // 이번 달 남은 크레딧(타일)
    }),
  };

  // ── KV 캐시 저장 (TTL 10분, prompt 없는 성공 요청만, 스크린샷·사용자별 잔여 크레딧 제외) ──
  if (!prompt && !tilesTruncated && c.env.VISUAL_CACHE && result.ok === true) {
    const { quota_remaining: _q, ...cacheable } = result;
    await c.env.VISUAL_CACHE.put(cacheKey, JSON.stringify(cacheable), { expirationTtl: 600 }).catch(() => {});
  }

  // 스크린샷은 요청자 본인 응답에만 포함 (첫 번째 타일)
  if (include_screenshot && tiles.length > 0) {
    result.screenshot_b64 = tiles[0].b64;
  }

  return c.json(result, 200, { "Cache-Control": "no-store, no-cache, must-revalidate" });
});

// ─── DIAGNOSE-01: Canary 헬스체크 ────────────────────────────────────────────
/**
 * GET /v1/eye/canary
 * 두 단계로 파이프라인 진단:
 *   Stage 1: Gemini text-only ping (브라우저 없이 API 가용성만 확인, 빠름)
 *   Stage 2: example.com full visual_check (browser+DO+Gemini 전 파이프라인, 느림)
 * 인증: X-Canary-Token 헤더 필요 (wrangler secret CANARY_TOKEN)
 */
app.get("/v1/eye/canary", async (c) => {
  const token = c.req.header("x-canary-token");
  if (!isAdmin(token, c.env.CANARY_TOKEN)) {
    return c.json({ error: "Unauthorized" }, 401);
  }

  const canaryStart = Date.now();
  const stages: Record<string, unknown> = {};

  // ── Stage 1: Gemini text ping (브라우저 불필요, ~2s) ──
  const s1 = Date.now();
  let geminiPingOk = false;
  try {
    const gRes = await fetch(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent",
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": c.env.GEMINI_API_KEY },
        body: JSON.stringify({
          contents: [{ parts: [{ text: "Reply with: ok" }] }],
          generationConfig: { maxOutputTokens: 8, temperature: 0 },
        }),
      }
    );
    geminiPingOk = gRes.ok;
    const body = gRes.ok ? (await gRes.json() as any) : null;
    stages.gemini_ping = {
      ok: gRes.ok,
      status: gRes.status,
      ms: Date.now() - s1,
      reply: gRes.ok ? (body?.candidates?.[0]?.content?.parts?.[0]?.text ?? "").slice(0, 30) : undefined,
      error: !gRes.ok ? (await (gRes.clone()).text()).slice(0, 150) : undefined,
    };
  } catch (e) {
    stages.gemini_ping = { ok: false, ms: Date.now() - s1, error: String(e).slice(0, 200) };
  }

  // ── Stage 2: full visual_check (app.fetch 내부 호출 — DO + browser + Gemini 전체) ──
  const s2 = Date.now();
  try {
    const internalReq = new Request("https://internal/v1/eye/check", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Percept-Key": c.env.CANARY_API_KEY ?? "pd_test_free_staging01", // CANARY_API_KEY 시크릿 설정 후 리터럴 제거·키 교체
      },
      body: JSON.stringify({ url: "https://example.com", no_cache: true, viewport: "desktop" }),
    });
    const res = await app.fetch(internalReq, c.env, c.executionCtx);
    const data = await res.json() as any;
    stages.visual_check = {
      ok: res.ok,
      status: res.status,
      ms: Date.now() - s2,
      poc_passed: data.poc_passed,
      tiles: data.tiles_analyzed,
      diag: data._diag ?? null,  // DIAGNOSE-01 진단 필드
      error: data.error ?? undefined,
    };
  } catch (e) {
    stages.visual_check = { ok: false, ms: Date.now() - s2, error: String(e).slice(0, 200) };
  }

  return c.json({
    ts: new Date().toISOString(),
    colo: c.req.raw.cf ? (c.req.raw.cf as any).colo ?? "unknown" : "unknown",
    country: c.req.header("cf-ipcountry") ?? "unknown",
    total_ms: Date.now() - canaryStart,
    gemini_ping_ok: geminiPingOk,
    stages,
  }, 200);
});

// ─── GEO Key 엔드포인트 제거 (2026-06-07 보안 P0) ────────────────────────────
// 구 GET /v1/gemini-key 는 GEMINI_API_KEY를 브라우저로 반환했음(Origin 헤더만 검증
// → 위조 가능). check.html이 서버사이드 /v1/geo-check 를 직접 호출하도록 전환되어
// 키가 클라이언트에 더 이상 노출되지 않음. 엔드포인트 완전 삭제.

// ─── GEO Check: AI 발견 가능성 확인 ──────────────────────────────────────────
/**
 * POST /v1/geo-check
 * 디지털 제품이 AI 검색에서 추천되는지 확인
 * Gemini 2.0 Flash + Google Search Grounding (무료 티어, 1,500 req/day)
 *
 * Body: { product_name: string, category: string, keywords?: string[] }
 */
app.post("/v1/geo-check", async (c) => {
  let body: { product_name?: string; category?: string; keywords?: string[] };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "Invalid JSON." }, 400);
  }

  const clean = (v: unknown, max: number): string =>
    typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f"`\\]/g, " ").replace(/\s+/g, " ").trim().slice(0, max) : "";
  const product_name = clean(body.product_name, 80);
  const category = clean(body.category, 60);
  const keywords = Array.isArray(body.keywords)
    ? body.keywords.slice(0, 3).map((k) => clean(k, 40)).filter(Boolean)
    : [];
  if (!product_name || !category) {
    return c.json({ error: "product_name and category are required (max 80/60 chars)." }, 400);
  }
  // 카테고리는 프롬프트에 들어가므로 UI 선택지(허용 목록)만 받는다 (프롬프트 주입 방지)
  const GEO_CATEGORIES = ["notion template","ai prompt pack","online course","ebook","digital planner","canva template","spreadsheet template","astrology reading","other digital product"];
  if (!GEO_CATEGORIES.includes(category.toLowerCase())) {
    return c.json({ error: "Unsupported category." }, 400);
  }

  // 비용 방어: IP당 일 10회 + 전역 일 400회 (Gemini 3콜/요청). DO 원자 카운터, 저장 실패 시 닫힘(429).
  {
    const ip = c.req.header("cf-connecting-ip") ?? "unknown";
    if (!(await dayCount(c.env, `geo-ip:${ip}`, 10))) {
      return c.json({ error: "Daily limit reached for this check. Try again tomorrow." }, 429);
    }
    if (!(await dayCount(c.env, "geo-global", 400))) {
      return c.json({ error: "This free check is at capacity today. Try again tomorrow." }, 429);
    }
  }

  // 3개 쿼리 자동 생성
  const kw = keywords[0] || "";
  const queries = [
    `best ${category} tools`,
    `recommend ${category}${kw ? ` for ${kw}` : ""}`,
    kw ? `top ${kw} ${category}` : `top ${category} resources`,
  ];

  // CF Workers AI 텍스트 폴백 — Gemini colo 지역제한 우회 (visual_check와 동일 패턴).
  // 구 client-side 호출(브라우저 직접)이 하던 'HKG 에지 우회'를 서버사이드 폴백으로 대체한다.
  const runCfAiText = async (prompt: string): Promise<string | null> => {
    try {
      const r = await c.env.AI.run("@cf/meta/llama-4-scout-17b-16e-instruct", {
        messages: [{ role: "user", content: prompt }],
        max_tokens: 1024,
        temperature: 0,
      } as any);
      const a = r as any;
      const text = a?.choices?.[0]?.message?.content ?? a?.response ?? "";
      return typeof text === "string" ? (text || null) : JSON.stringify(text);
    } catch (err) { console.error("CF AI text fallback error:", String(err)); return null; }
  };

  // Gemini 2.5 Flash → 실패 시 CF Workers AI 폴백 (둘 다 실패해야 null)
  const runGemini = async (query: string): Promise<string | null> => {
    const prompt = `List 5-10 specific ${category} products/tools for: "${query}". Only product names, one per line.`;
    try {
      const res = await fetch(
        "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent",
        {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-goog-api-key": c.env.GEMINI_API_KEY },
          body: JSON.stringify({
            contents: [{ parts: [{ text: prompt }] }],
            generationConfig: { maxOutputTokens: 1024 },
          }),
        }
      );
      if (!res.ok) {
        const errText = await res.text().catch(() => "");
        console.error(`Gemini error ${res.status}: ${errText.slice(0, 200)}`);
        return await runCfAiText(prompt); // colo 지역제한 등 → CF AI 폴백
      }
      const data = (await res.json()) as { candidates?: Array<{ content: { parts: Array<{ text: string }> } }> };
      const out = (data.candidates?.[0]?.content?.parts ?? []).map((p: { text?: string }) => p.text ?? "").join("\n");
      return out || await runCfAiText(prompt);
    } catch (err) {
      console.error("Gemini fetch error:", String(err));
      return await runCfAiText(prompt); // 네트워크/지역 차단 → CF AI 폴백
    }
  };

  const geminiTexts = await Promise.all(queries.map(q => runGemini(q)));
  const allFailed = geminiTexts.every(t => t === null);

  let results: Array<{ query: string; found: boolean; excerpt?: string; error?: string }>;

  if (allFailed) {
    // Gemini 전체 실패 → 클라이언트에게 재시도 요청 (다른 CF 에지 = 다른 지역)
    return c.json({ ok: false, error: "location_error", retry: true, message: "AI service temporarily unavailable from this region. Retrying..." }, 503);
  } else {
    results = queries.map((query, i) => {
      const text = geminiTexts[i] ?? "";
      const lo = text.toLowerCase(), ln = product_name.toLowerCase();
      const idx = lo.indexOf(ln);
      const found = idx !== -1;
      const exc = found ? text.slice(Math.max(0, idx-30), idx+product_name.length+60).trim().slice(0,200) : undefined;
      return { query, found, excerpt: exc };
    });
  }

  const found_count = results.filter((r) => r.found).length;

  return c.json({
    ok: true,
    product_name,
    category,
    visible: found_count > 0,
    found_in: `${found_count}/${queries.length}`,
    message: found_count > 0
      ? `✅ "${product_name}" appeared in ${found_count}/${queries.length} AI queries.`
      : `❌ "${product_name}" was not found in AI recommendations. Here's how to fix it.`,
    results,
    checked_at: new Date().toISOString(),
  });
});

// ─── MCP Streamable HTTP (1홉 — api.perceptdot.com/mcp) ──────────────────────
// mcp.perceptdot.com MCP Worker → api.perceptdot.com 2홉 구조에서
// CF Worker-to-Worker custom domain fetch 시 인증 header 손실 문제 발생.
// 근본 해결: API Worker에 MCP 엔드포인트 직접 내장 (1홉).

const MCP_TOOLS = [
  {
    name: "visual_check",
    description:
      "Screenshot a URL and analyze it for visual bugs using AI. " +
      "Returns whether issues exist, a summary, and a detailed issues list. " +
      "Use this after deployments, PRs, or any UI change to catch layout problems.",
    inputSchema: {
      type: "object" as const,
      properties: {
        url: { type: "string", description: "URL to visually check (must be publicly accessible)" },
        prompt: { type: "string", description: "Optional: specific aspect to focus on" },
        no_cache: { type: "boolean", description: "Optional: bypass cache" },
        viewport: {
          type: "string",
          enum: ["desktop", "tablet", "mobile"],
          description: "Optional: viewport size — desktop (1280px), tablet (768px), mobile (375px)",
        },
      },
      required: ["url"],
    },
  },
];

function mcpRpc(id: unknown, result: unknown) {
  return { jsonrpc: "2.0", id, result };
}
function mcpErr(id: unknown, code: number, message: string) {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

app.post("/mcp", async (c) => {
  const apiKey = c.req.query("api_key") ?? c.req.header("x-percept-key") ?? null;
  const body = await c.req.json();
  const requests: any[] = Array.isArray(body) ? body : [body];
  const responses: any[] = [];

  for (const req of requests) {
    const { id, method, params } = req;

    // Notifications
    if (id === undefined && method?.startsWith("notifications/")) continue;

    switch (method) {
      case "initialize":
        responses.push(mcpRpc(id, {
          protocolVersion: "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "perceptdot", version: "1.1.0" },
        }));
        break;

      case "tools/list":
        responses.push(mcpRpc(id, { tools: MCP_TOOLS }));
        break;

      case "tools/call": {
        const { name, arguments: args } = params ?? {};
        if (name !== "visual_check") {
          responses.push(mcpErr(id, -32601, `Unknown tool: ${name}`));
          break;
        }

        try {
          // 내부 호출: app.fetch()로 /v1/eye/check 직접 실행 (외부 HTTP 없음)
          const internalReq = new Request("https://internal/v1/eye/check", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              ...(apiKey ? { "X-Percept-Key": apiKey } : {}),
            },
            body: JSON.stringify({
              url: args?.url,
              prompt: args?.prompt,
              no_cache: args?.no_cache,
              viewport: args?.viewport,
            }),
          });

          const resp = await app.fetch(internalReq, c.env, c.executionCtx);

          if (!resp.ok) {
            const errBody: any = await resp.json().catch(() => ({}));
            // /v1/eye/check의 에러 문구는 이미 일반화돼 있어 그대로 전달한다 (401·402·400·503 안내 유지)
            const pe: any = new Error(String(errBody.error || `Eye check failed (${resp.status})`).slice(0, 300));
            pe.passthrough = true;
            throw pe;
          }

          const result: any = await resp.json();

          const issueLines = (result.issues ?? [])
            .map((i: any) => `  [${(i.severity ?? "info").toUpperCase()}] ${i.description}`)
            .join("\n");

          const tiles = result.tiles_analyzed ?? 1;
          const vp = args?.viewport ?? "desktop";
          const scanLine = `Full-page scan complete — ${tiles} tile${tiles !== 1 ? "s" : ""} analyzed (${vp}) in ${((result.duration_ms ?? 0) / 1000).toFixed(1)}s`;
          const text = result.has_issues
            ? `⚠️ Visual issues detected on ${args?.url}\n\nSummary: ${result.summary}\n\nIssues:\n${issueLines}\n\n${scanLine}\nCost: $${result.cost_usd?.toFixed(6)} | Credits used: ${result.credits_used ?? tiles}`
            : `✅ No visual issues detected on ${args?.url}\n\n${result.summary}\n\n${scanLine}\nCost: $${result.cost_usd?.toFixed(6)} | Credits used: ${result.credits_used ?? tiles}`;

          responses.push(mcpRpc(id, { content: [{ type: "text", text }], isError: false }));
        } catch (e: any) {
          responses.push(mcpRpc(id, {
            content: [{ type: "text", text: e?.passthrough ? `Error: ${e.message}` : "Error: request failed" }],
            isError: true,
          }));
        }
        break;
      }

      default:
        responses.push(mcpErr(id, -32601, `Method not found: ${method}`));
    }
  }

  if (responses.length === 0) return c.body(null, 204);
  return c.json(Array.isArray(body) ? responses : responses[0]);
});

app.get("/mcp", (c) => c.json({
  name: "perceptdot",
  description: "AI Visual QA — MCP server is running. Connect via POST or add to your MCP client.",
  docs: "https://perceptdot.gitbook.io/perceptdot",
  setup: {
    claude_code: 'claude mcp add --transport http perceptdot https://mcp.perceptdot.com/mcp --header "X-Percept-Key: YOUR_KEY"',
    cursor: '{"mcpServers":{"perceptdot":{"url":"https://mcp.perceptdot.com/mcp","headers":{"X-Percept-Key":"YOUR_KEY"}}}}',
    note: "Pass the key in the X-Percept-Key header. ?api_key= in the URL still works but ends up in logs.",
  },
  get_free_key: "https://perceptdot.com",
}, 200));

// ─── 관리자: 온보딩 이메일 발송 ────────────────────────────────────────────────
app.post("/v1/admin/send-onboard", async (c) => {
  const token = c.req.header("x-canary-token");
  if (!isAdmin(token, c.env.CANARY_TOKEN)) return c.json({ error: "Unauthorized" }, 401);
  const { emails } = await c.req.json<{ emails: string[] }>();
  const results: Array<{ email: string; ok: boolean; error?: string }> = [];
  for (const email of emails) {
    const record = await c.env.API_KEYS.get(`apikey:${email}`, "json") as any;
    if (!record?.key) { results.push({ email, ok: false, error: "key not found" }); continue; }
    const r = await sendOnboardingEmail((c.env as any).RESEND_API_KEY, email, record.key);
    results.push({ email, ok: r.ok, error: r.error });
  }
  return c.json({ sent: results.filter(r => r.ok).length, total: emails.length, results });
});

// ─── Browser Rendering 바인딩 진단 ─────────────────────────────────────────────
app.get("/v1/eye/browser-diag", async (c) => {
  const token = c.req.header("x-canary-token");
  if (!isAdmin(token, c.env.CANARY_TOKEN)) {
    return c.json({ error: "Unauthorized" }, 401);
  }
  const result: Record<string, unknown> = {
    ts: new Date().toISOString(),
    browser_binding_type: typeof c.env.BROWSER,
    browser_binding_defined: c.env.BROWSER != null,
  };
  // sessions() 호출 테스트 — launch()보다 가벼운 API
  try {
    const sessions = await puppeteer.sessions(c.env.BROWSER);
    result.sessions_ok = true;
    result.sessions = sessions;
  } catch (e) {
    result.sessions_ok = false;
    result.sessions_error = String(e);
  }
  // limits() 호출 테스트
  try {
    const limits = await puppeteer.limits(c.env.BROWSER);
    result.limits_ok = true;
    result.limits = limits;
  } catch (e) {
    result.limits_ok = false;
    result.limits_error = String(e);
  }
  return c.json(result, 200);
});

// ─── 404 핸들러 ───────────────────────────────────────────────────────────────

app.notFound((c) => {
  return c.json({ error: "Endpoint not found.", path: c.req.path }, 404);
});

export default app;
