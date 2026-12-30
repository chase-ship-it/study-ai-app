/* ==========================================================================
   공부방 — Gemini 중계 Worker (Cloudflare Workers, 모듈 형식)
   2026-12-30

   역할
   - 앱(GitHub Pages)이 부르는 유일한 창구. Gemini API 키는 이 Worker의
     비밀값(env.GEMINI_API_KEY)에만 있고 앱 코드·저장소에는 없다.
   - 부르는 사람이 정말 우리 두 계정(관리자·동생)인지 Firebase ID 토큰을
     Google identitytoolkit에 물어 확인한다. 아니면 거절(401/403).
   - 허용된 계정이면 Gemini를 불러 결과를 돌려준다.

   엔드포인트 (모두 POST, JSON)
   - /api/hints   : 문제 사진 + 풀이 + 정답 → 힌트 1~3개 초안 { hints: [...] }
   - /api/grade   : 정답 + 학생 답 → { verdict: 'correct'|'incorrect'|'uncertain', reason }
   - /api/health  : 살아 있나 확인 (인증 필요)
   ※ /api/suggest(추천 아이디어)는 5단계에서 추가 예정.

   환경값
   - GEMINI_API_KEY   (비밀값, wrangler secret / 대시보드에서)
   - FIREBASE_API_KEY (공개 식별자, 웹 firebaseConfig의 apiKey)
   - GEMINI_MODEL     (선택, 기본 gemini-2.5-flash)
   ========================================================================== */

const ALLOWED_EMAILS = new Set([
  'chase08yu@gmail.com',   // 관리자(채현)
  'handdelay@gmail.com',   // 관리자(추가)
  'chelsey11yu@gmail.com', // 사용자(동생)
]);

const ALLOWED_ORIGINS = new Set([
  'https://chase-ship-it.github.io',
]);

const FIREBASE_PROJECT_ID = 'sejong-study-calendar';
const DEFAULT_MODEL = 'gemini-3.5-flash-lite';

function corsHeaders(request) {
  const origin = request.headers.get('Origin') || '';
  const allow = ALLOWED_ORIGINS.has(origin) ? origin : 'https://chase-ship-it.github.io';
  return {
    'Access-Control-Allow-Origin': allow,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin',
  };
}

function json(body, status, request) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...corsHeaders(request) },
  });
}

/** Authorization: Bearer <Firebase ID token> 을 Google에 물어 확인한다 */
async function verifyUser(request, env) {
  const auth = request.headers.get('Authorization') || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  if (!token) return { ok: false, error: '로그인이 필요해요.' };
  if (!env.FIREBASE_API_KEY) return { ok: false, error: '서버 설정이 덜 됐어요(FIREBASE_API_KEY).' };

  const res = await fetch(
    `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(env.FIREBASE_API_KEY)}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idToken: token }),
    },
  );
  if (!res.ok) return { ok: false, error: '로그인 확인에 실패했어요.' };
  const data = await res.json().catch(() => null);
  const user = data && Array.isArray(data.users) ? data.users[0] : null;
  const email = user && typeof user.email === 'string' ? user.email.toLowerCase() : '';
  const signInProvider = user && user.providerUserInfo && user.providerUserInfo[0]
    ? user.providerUserInfo[0].providerId : '';
  // 예전에 만든 Firebase 토큰이 Google 계정이 아니면 거절
  if (!email) return { ok: false, error: '로그인 확인에 실패했어요.' };
  if (signInProvider && signInProvider !== 'google.com') {
    return { ok: false, error: '허용된 로그인 방법이 아니에요.' };
  }
  if (!ALLOWED_EMAILS.has(email)) return { ok: false, error: '초대된 계정이 아니에요.', status: 403 };
  return { ok: true, email, uid: user.localId };
}

/** Gemini 호출. parts: [{text}|{inline_data:{mime_type,data}}], JSON 응답을 받아 파싱 */
async function callGemini(env, { systemText, parts, wantJson = true, maxOutputTokens = 2048, temperature = 0.4 }) {
  const key = env.GEMINI_API_KEY;
  if (!key) return { ok: false, error: '서버에 Gemini 키가 없어요.' };
  const model = env.GEMINI_MODEL || DEFAULT_MODEL;

  const body = {
    contents: [{ role: 'user', parts }],
    generationConfig: {
      temperature,
      maxOutputTokens,
      ...(wantJson ? { responseMimeType: 'application/json' } : {}),
    },
    ...(systemText ? { systemInstruction: { parts: [{ text: systemText }] } } : {}),
  };

  const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const msg = data && data.error && data.error.message ? data.error.message : `HTTP ${res.status}`;
    return { ok: false, error: `Gemini 호출 실패: ${msg}` };
  }
  const cand = data && data.candidates && data.candidates[0];
  const text = cand && cand.content && Array.isArray(cand.content.parts)
    ? cand.content.parts.map((p) => p.text || '').join('') : '';
  if (!text) {
    const finish = cand && cand.finishReason ? ` (${cand.finishReason})` : '';
    return { ok: false, error: `Gemini가 빈 답을 줬어요${finish}.` };
  }
  let parsed = null;
  if (wantJson) {
    try { parsed = JSON.parse(text); } catch (_) {
      const m = text.match(/```(?:json)?\s*([\s\S]*?)```/);
      if (m) { try { parsed = JSON.parse(m[1]); } catch (_) {} }
    }
  }
  return { ok: true, text, parsed };
}

function cleanDataUrl(img) {
  // { mime, data } 또는 data:image/...;base64,.... 문자열 모두 받는다
  if (!img) return null;
  if (typeof img === 'string') {
    const m = img.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
    if (!m) return null;
    return { mime_type: m[1], data: m[2] };
  }
  if (typeof img.data === 'string' && typeof img.mime === 'string') {
    return { mime_type: img.mime, data: img.data };
  }
  return null;
}

/* ---------------------------------------------------------------- 라우트 */

async function handleHints(body, env) {
  const images = Array.isArray(body.images) ? body.images.map(cleanDataUrl).filter(Boolean).slice(0, 4) : [];
  const solution = typeof body.solution === 'string' ? body.solution.trim() : '';
  const answer = typeof body.answer === 'string' ? body.answer.trim() : '';
  const subject = typeof body.subject === 'string' ? body.subject : '';
  const category = typeof body.category === 'string' ? body.category : '';
  if (images.length === 0) return { ok: false, error: '문제 사진이 필요해요.', status: 400 };
  if (!answer && !solution) return { ok: false, error: '정답이나 풀이가 있어야 힌트를 만들 수 있어요.', status: 400 };

  const systemText = [
    '너는 한국의 고등학생(과학고 입학 예정)을 가르치는 친절하고 꼼꼼한 과외 선생님이다.',
    '문제 사진과 선생님이 정리한 풀이·정답을 보고, 학생이 스스로 생각할 수 있게 이끄는 힌트를 만든다.',
    '규칙:',
    '- 힌트는 1개에서 3개. 문제 난이도에 따라 스스로 정한다(쉬우면 1개, 어려우면 단계적으로 2~3개).',
    '- 각 힌트는 학생이 다음 한 걸음을 내딛게 하는 짧은 문장 1~2개. 한 번에 모든 단계를 가르치지 않는다.',
    '- 최종 답이나 답이 되는 숫자·수식의 형태를 직접 말하지 않는다.',
    '- 학생이 흔히 하는 실수를 부드럽게 짚어 줄 수는 있다.',
    '- 가능하면 문제에서 요구하는 풀이 방향(정선생님 풀이와 같은 방향)으로 이끈다.',
    '- 출력은 JSON 배열 하나만: ["힌트1", "힌트2", ...]. 코드 블록이나 설명 없이 JSON만.',
  ].join('\n');

  const prompt = [
    `과목: ${subject || '(알 수 없음)'}${category ? ` / 단원: ${category}` : ''}`,
    '아래는 문제 사진이고, 이어서 선생님이 적은 풀이와 정답이 있다.',
    '이 문제의 힌트를 JSON 배열로 만들어라.',
    solution ? `\n[선생님 풀이]\n${solution}` : '',
    answer ? `\n[정답]\n${answer}` : '',
  ].join('\n');

  const parts = [{ text: prompt }, ...images.map((i) => ({ inline_data: i }))];
  const r = await callGemini(env, { systemText, parts, wantJson: true, maxOutputTokens: 2048, temperature: 0.5 });
  if (!r.ok) return r;

  let arr = r.parsed;
  if (arr && !Array.isArray(arr) && Array.isArray(arr.hints)) arr = arr.hints;
  if (isNaN(arr) || !Array.isArray(arr)) {
    // 드물게 JSON 대신 문장으로 왔을 때: 줄바꿈으로 나눠 최대 3개
    const lines = r.text.split(/\n+/).map((s) => s.replace(/^[-*\d.\s]+/, '').trim()).filter(Boolean);
    arr = lines.slice(0, 3);
  }
  const hints = arr.map((h) => String(h).trim()).filter(Boolean).slice(0, 3);
  if (hints.length === 0) return { ok: false, error: '힌트를 만들지 못했어요. 다시 시도해 주세요.' };
  return { hints };
}

async function handleGrade(body, env) {
  const answer = typeof body.answer === 'string' ? body.answer.trim() : '';
  const userAnswer = typeof body.userAnswer === 'string' ? body.userAnswer.trim() : '';
  if (!answer || !userAnswer) return { ok: false, error: '정답과 내 답이 필요해요.', status: 400 };

  const systemText = [
    '너는 채점 보조자다. 선생님이 적은 정답과 학생이 적은 답이 같은 뜻인지 판정한다.',
    '표기 차이(공백, 부호, 순서, 동치인 수식 등)는 같은 답으로 본다. 정답이 여러 개의 값이면 순서가 달라도 같은 답이다.',
    '값이 다르거나 빠졌으면 incorrect. 판단이 어려우면 uncertain.',
    '출력은 JSON 하나만: {"verdict":"correct|incorrect|uncertain","reason":"짧은 한국어 설명(한 문장)"}',
  ].join('\n');

  const prompt = `[정답]\n${answer}\n\n[학생 답]\n${userAnswer}`;
  const r = await callGemini(env, { systemText, parts: [{ text: prompt }], wantJson: true, maxOutputTokens: 512, temperature: 0 });
  if (!r.ok) return r;
  const p = r.parsed || {};
  const verdict = ['correct', 'incorrect', 'uncertain'].includes(p.verdict) ? p.verdict : 'uncertain';
  const reason = typeof p.reason === 'string' ? p.reason.slice(0, 200) : '';
  return { verdict, reason };
}

export default {
  async fetch(request, env) {
    try {
      return await handleRequest(request, env);
    } catch (e) {
      // 바깥에서 터진 오류도 어떤 오류인지 글로 돌려준다(디버그·운영 공통)
      return json({ error: `Worker 예외: ${e && e.message ? e.message : e}` }, 500, request);
    }
  },
};

async function passthroughGemini(request, env) {
  const key = env.GEMINI_API_KEY;
  if (!key) return json({ error: '서버에 Gemini 키가 없어요.' }, 500, request);
  const model = env.GEMINI_MODEL || DEFAULT_MODEL;
  const upstream = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
    body: request.body,
  });
  const text = await upstream.text();
  return new Response(text, {
    status: upstream.status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...corsHeaders(request) },
  });
}

async function handleRequest(request, env) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(request) });
    }
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '');

    if (request.method !== 'POST') return json({ error: 'POST만 받아요.' }, 405, request);

    if (!['/api/health', '/api/hints', '/api/grade', '/api/suggest', '/api/gemini'].includes(path)) {
      return json({ error: '없는 주소예요.' }, 404, request);
    }

    const u = await verifyUser(request, env);
    if (!u.ok) return json({ error: u.error }, u.status || 401, request);

    // 본문을 Worker가 읽지 않고 그대로 Gemini로 흘려보낸다(큰 사진을 넣으면
    // 무료 Worker의 CPU 한도를 넘어 502가 났기 때문 — 2026-12-30).
    if (path === '/api/gemini') return passthroughGemini(request, env);

    let body = {};
    try { body = await request.json(); } catch (_) { body = {}; }

    if (path === '/api/health') {
      return json({ ok: true, email: u.email, model: env.GEMINI_MODEL || DEFAULT_MODEL, hasKey: !!env.GEMINI_API_KEY }, 200, request);
    }

    let out;
    try {
      if (path === '/api/hints') out = await handleHints(body, env);
      else if (path === '/api/grade') out = await handleGrade(body, env);
      else out = { ok: false, error: '아직 준비 중이에요.', status: 404 };
    } catch (e) {
      out = { ok: false, error: `서버 오류: ${e && e.message ? e.message : e}` };
    }
    if (!out.ok) return json({ error: out.error }, out.status || 502, request);
    const { ok, status, ...rest } = out;
    return json(rest, 200, request);
}
