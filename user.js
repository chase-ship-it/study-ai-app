/* ==========================================================================
   user.js — 공부방 3~5단계: 사용자(동생) 문제풀기 + 아이디어 노트 연동 + 추천 아이디어

   - 이어 풀기: 카테고리 order ↑ → 문제 number ↑ 순서로
       ① 진행 기록이 없는 첫 문제 → ② 상태 'incorrect' 첫 문제 → ③ 완료 화면
     문제 문서에 큰 사진이 들어 있어서 카테고리는 한 개씩, 필요할 때만 내려받는다.
     (진행 기록 users/{uid}/progress 전체는 작아서 한 번에 읽어 맵으로 둔다)
   - 문제 화면: 사진(라이트박스 확대) · 힌트 1개씩 · 답 입력(보기 칩 / 주관식 칸)
     · 제출·채점(객관식 answerIndex 비교, 주관식 정규화 비교 → 다르면 Worker /api/grade)
     · 전체 답 보기(제출 전 확인 → 'revealed') · 다음 문제 · 틀린 문제 다시 풀기
     · 💡 내 아이디어: 이 문제에 연결된 아이디어 카드 · [이 문제에 아이디어 쓰기]
       · [기존 아이디어에 이 문제 연결] · [아이디어 노트] (4단계 — ideas.js)
     · ✨ 핵심 아이디어 추천(5단계): 틀렸거나(incorrect·uncertain) 힌트를 다 본 뒤에만 버튼이 나타난다.
       누를 때만 Gemini(/api/gemini)에 문제 사진·풀이·정답을 보내 후보 2~3개를 받는다(동생 답·아이디어는 안 보냄).
       성공하면 users/{uid}/suggestions/{problemId}에 캐시 저장 — 다시 열면 호출 없이 보여 준다.
   - 아이디어 노트 화면은 ideas.js 가 그린다. user.js 는 화면 전환(home/solve/ideas)과
     아이디어 → 연관 문제 점프(jumpToProblem), 점프 후 [←]로 아이디어 상세로 돌아오기만 맡는다.
   - 기록: apps/studyApp/users/{uid}/progress/{problemId} (merge)
     apps/studyApp/users/{uid} (최근 위치, merge)
   - app.js 가 initUserPanel(hooks) 와 onUserViewChange(visible, subjectId, ctx) 를 부른다.
     ctx = { uid, email, isPreview }  (isPreview: 관리자 계정의 '동생 화면 미리보기')
     hooks = { getFirebase, showToast, exitPreview, selectSubject }
   ========================================================================== */

import { WORKER_URL, SUBJECTS } from './config.js?v=10';
import { createStudyDb, firestoreErrorCode } from './study-db.js?v=10';
import * as Ideas from './ideas.js?v=10';

const $id = (id) => document.getElementById(id);

const GRADE_TIMEOUT_MS = 90000;
const SUGGEST_TIMEOUT_MS = 90000;
const MAX_SUGGESTIONS = 3;
const CIRCLE_NUMBERS = ['①', '②', '③', '④', '⑤', '⑥', '⑦', '⑧', '⑨', '⑩'];

/* ---------- 상태 ---------- */

const U = {
  hooks: null,
  mounted: false,
  db: null,

  visible: false,
  subjectId: null,
  ctx: { uid: '', email: '', isPreview: false },
  uid: '',
  lastArgs: '',

  view: 'home', // 'home'(타일 두 개) | 'solve'(문제풀기) | 'ideas'(아이디어 노트)
  subjects: {}, // subjectId -> SubjectState

  ideasFrom: 'home', // 아이디어 노트 [←] 가 돌아갈 곳: 'home' | 'solve'
  returnFrom: null, // 아이디어 → 문제 점프 뒤 [←] 로 돌아갈 곳: { view:'ideas', ideaId }
  pendingJump: null, // { subjectId, categoryId, problemId } — 과목 전환 뒤 실행할 점프

  progress: {}, // problemId -> 진행 기록 문서
  progressFor: null,
  progressLoaded: false,
  progressPromise: null,

  lightbox: { open: false, images: [], index: 0, zoomed: false },

  confirmResolve: null,
  metaLast: '',
};

/** DOM 참조 (initUserPanel 에서 채움) */
const D = {};

/* ---------- 작은 도우미 ---------- */

function mk(tag, attrs, ...children) {
  const el = document.createElement(tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'text') el.textContent = v;
      else if (k === 'value') el.value = String(v);
      else if (k === 'dataset') Object.assign(el.dataset, v);
      else if (v === true) el.setAttribute(k, '');
      else el.setAttribute(k, String(v));
    }
  }
  for (const c of children.flat()) {
    if (c == null || c === false) continue;
    el.append(c.nodeType ? c : document.createTextNode(String(c)));
  }
  return el;
}

function subjectLabelOf(id) {
  const found = SUBJECTS.find((s) => s.id === id);
  return found ? found.label : String(id || '');
}

function scrollTop() {
  try {
    if (typeof window !== 'undefined' && typeof window.scrollTo === 'function') window.scrollTo(0, 0);
  } catch (err) {
    /* noop */
  }
}

/** 수식($...$, $$...$$) 렌더. KaTeX가 없거나 깨져도 글은 그대로 보인다 */
function renderMath(el) {
  if (!el) return;
  if (typeof window !== 'undefined' && typeof window.renderMathInElement === 'function') {
    try {
      window.renderMathInElement(el, {
        delimiters: [
          { left: '$$', right: '$$', display: true },
          { left: '$', right: '$', display: false },
        ],
        throwOnError: false,
      });
    } catch (err) {
      /* noop */
    }
  }
}

function currentUid() {
  if (U.ctx && U.ctx.uid) return U.ctx.uid;
  const fb = U.hooks ? U.hooks.getFirebase() : null;
  return fb && fb.auth && fb.auth.currentUser && fb.auth.currentUser.uid ? fb.auth.currentUser.uid : '';
}

function ensureDb() {
  if (U.db) return U.db;
  const fb = U.hooks ? U.hooks.getFirebase() : null;
  if (!fb || !fb.db || !fb.fsMod) {
    const err = new Error('Firestore를 아직 쓸 수 없어요.');
    err.code = 'no-firestore';
    throw err;
  }
  U.db = createStudyDb(fb.db, fb.fsMod);
  return U.db;
}

/* ---------- 순수 로직 (채점·상태) ---------- */

/**
 * 주관식 답 비교용 정규화 — 과하게 하지 않는다.
 * trim · NFKC · 소문자 · 유니코드 마이너스(− – — 등)→'-' · 모든 공백 제거 · 끝 마침표 제거
 */
function normalizeAnswer(raw) {
  let s = String(raw == null ? '' : raw);
  try {
    s = s.normalize('NFKC');
  } catch (err) {
    /* 아주 오래된 브라우저면 그대로 비교 */
  }
  s = s.toLowerCase();
  s = s.replace(/[\u2212\u2013\u2014\u2015\uFE63\uFF0D]/g, '-');
  s = s.replace(/\s+/g, '');
  s = s.replace(/[.。]+$/u, '');
  return s;
}

function getChoices(problem) {
  if (!problem || !Array.isArray(problem.choices)) return [];
  return problem.choices.map((c) => (c == null ? '' : String(c)));
}

/** 객관식: choices가 2개 이상이고 answerIndex가 유효할 때만. 그 밖엔 주관식 */
function isObjectiveProblem(problem) {
  if (!problem || !Array.isArray(problem.choices) || problem.choices.length < 2) return false;
  const idx = problem.answerIndex;
  return Number.isInteger(idx) && idx >= 0 && idx < problem.choices.length;
}

/** 진행 기록 문서 → 'correct' | 'incorrect' | 'revealed' | 'none' */
function statusOf(rec) {
  if (!rec || typeof rec !== 'object') return 'none';
  const s = rec.status;
  return s === 'correct' || s === 'incorrect' || s === 'revealed' ? s : 'none';
}

/* ---------- 5단계: 핵심 아이디어 추천 — 순수 로직 ---------- */

/**
 * 추천 버튼을 보여 줄 상황인가.
 * - 결과가 틀림(incorrect·uncertain)일 때
 * - 힌트가 1개 이상 있고 마지막 힌트까지 다 본 뒤
 * 채점 중에는 숨긴다. 힌트가 0개인 문제는 힌트 조건만으로는 뜨지 않는다.
 */
export function shouldOfferSuggestion(cur) {
  if (!cur || !cur.problem) return false;
  if (cur.phase === 'grading') return false;
  const r = cur.result;
  const wrong = !!r && (r.kind === 'incorrect' || r.kind === 'uncertain');
  const hints = Array.isArray(cur.hints) ? cur.hints : [];
  const seen = Number(cur.hintsShown) || 0;
  const allHintsSeen = hints.length > 0 && seen >= hints.length;
  return wrong || allHintsSeen;
}

/** 추천 후보 → 아이디어 노트 글 (제목이 있으면 제목 + 빈 줄 + 본문) */
export function suggestionToNoteText(idea) {
  if (!idea || typeof idea !== 'object') return '';
  const title = String(idea.title == null ? '' : idea.title).trim();
  const body = String(idea.body == null ? '' : idea.body).trim();
  const text = title && body ? `${title}\n\n${body}` : title || body;
  return text.slice(0, 20000);
}

/** 추천 후보 목록 정리 — 객체·문자열 모두 받고, 빈 항목 제거, 최대 3개 */
export function normalizeSuggestionIdeas(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    let title = '';
    let body = '';
    if (typeof item === 'string') {
      body = item;
    } else if (item && typeof item === 'object') {
      title = typeof item.title === 'string' ? item.title : '';
      body =
        typeof item.body === 'string'
          ? item.body
          : typeof item.description === 'string'
            ? item.description
            : '';
    }
    title = title.trim().slice(0, 120);
    body = body.trim().slice(0, 800);
    if (!title && !body) continue;
    out.push({ title, body });
    if (out.length >= MAX_SUGGESTIONS) break;
  }
  return out;
}

/**
 * Gemini 응답(후보 JSON)을 해석한다.
 * 배열 [{"title","body"}] 또는 {"ideas":[...]} 둘 다 허용, 코드 블록도 벗겨 본다. 실패하면 [].
 */
export function parseSuggestionsFromGemini(data) {
  try {
    const cand = data && data.candidates && data.candidates[0];
    const text =
      cand && cand.content && Array.isArray(cand.content.parts)
        ? cand.content.parts.map((p) => (p && p.text) || '').join('')
        : '';
    if (!text || !text.trim()) return [];
    let parsed = null;
    try {
      parsed = JSON.parse(text);
    } catch (err) {
      const m = text.match(/```(?:json)?\s*([\s\S]*?)```/);
      if (m) {
        try {
          parsed = JSON.parse(m[1]);
        } catch (e2) {
          parsed = null;
        }
      }
    }
    if (parsed && !Array.isArray(parsed) && typeof parsed === 'object') {
      if (Array.isArray(parsed.ideas)) parsed = parsed.ideas;
      else if (Array.isArray(parsed.suggestions)) parsed = parsed.suggestions;
      else if (Array.isArray(parsed.items)) parsed = parsed.items;
      else if (typeof parsed.title === 'string' || typeof parsed.body === 'string') parsed = [parsed];
    }
    return normalizeSuggestionIdeas(parsed);
  } catch (err) {
    return [];
  }
}

/**
 * 추천 아이디어 Gemini 요청 본문 (Worker /api/gemini 패스스루).
 * 문제 사진 · 선생님 풀이 · 정답 · 과목/단원만 담는다. 동생이 쓴 답·아이디어 글은 넣지 않는다.
 */
export function buildSuggestionGeminiRequest(info) {
  const o = info || {};
  const systemText = [
    '너는 한국의 고등학생을 가르치는 친절하고 꼼꼼한 과외 선생님이다.',
    '학생이 이 문제를 틀렸거나 힌트를 다 본 상태다.',
    '답을 다시 베끼게 하지 말고, 다음에 비슷한 문제를 만났을 때 떠올려야 할 핵심 아이디어(접근법·보조선·불변량·전환 등)를 제안한다.',
    '규칙:',
    '- 후보는 2~3개. 서로 다른 각도의 아이디어로 낸다.',
    '- 각 후보는 짧은 제목(title)과 1~2문장 설명(body)으로 쓴다. 한국어로 쓴다.',
    '- 문제와 선생님 풀이 방향에 맞게 쓴다.',
    '- 설명은 다음에 비슷한 문제를 만나면 무엇을 먼저 떠올릴지가 드러나게 쓴다.',
    '- 수식은 필요하면 $...$로 쓴다.',
    '- 출력은 JSON 배열 하나만: [{"title":"...","body":"..."}]. 코드 블록이나 설명 없이 JSON만.',
  ].join('\n');

  const subject = String(o.subjectLabel || '').trim();
  const category = String(o.categoryName || '').trim();
  const solution = String(o.solution || '').trim();
  const answer = String(o.answer || '').trim();

  const prompt = [
    `과목: ${subject || '(알 수 없음)'}${category ? ` / 단원: ${category}` : ''}`,
    '아래는 문제 사진이고, 이어서 선생님이 적은 풀이와 정답이 있다.',
    '이 문제의 핵심 아이디어 후보를 JSON 배열로 만들어라.',
    solution ? `\n[선생님 풀이]\n${solution}` : '',
    answer ? `\n[정답]\n${answer}` : '',
  ].join('\n');

  const imageParts = (Array.isArray(o.images) ? o.images : [])
    .map((img) => {
      const m = String(img || '').match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
      return m ? { inline_data: { mime_type: m[1], data: m[2] } } : null;
    })
    .filter(Boolean)
    .slice(0, 4);

  return {
    systemInstruction: { parts: [{ text: systemText }] },
    contents: [{ role: 'user', parts: [{ text: prompt }, ...imageParts] }],
    generationConfig: { temperature: 0.4, maxOutputTokens: 1024, responseMimeType: 'application/json' },
  };
}

/* ---------- 오류 문구 ---------- */

function describeLoadError(err) {
  const code = firestoreErrorCode(err);
  const raw = err && err.code ? String(err.code) : '';
  if (code === 'no-firestore') return 'Firestore를 준비하지 못했어요. 새로고침한 뒤 다시 시도해 주세요.';
  if (raw === 'no-auth') return '로그인 정보를 확인하지 못했어요. 새로고침한 뒤 다시 시도해 주세요.';
  if (code.includes('permission-denied')) return '문제를 불러오지 못했어요: 볼 권한이 없어요. 로그인한 계정을 확인해 주세요.';
  if (code.includes('unauthenticated')) return '문제를 불러오지 못했어요: 로그인이 만료됐어요. 다시 로그인해 주세요.';
  if (code.includes('unavailable')) return '문제를 불러오지 못했어요: 인터넷 연결을 확인해 주세요.';
  if (code.includes('failed-precondition')) return '문제를 불러오지 못했어요: Firestore 설정(색인)이 필요해요. 관리자에게 알려 주세요.';
  if (code.includes('resource-exhausted')) return '문제를 불러오지 못했어요: 요청이 너무 잦아요. 잠시 후 다시 시도해 주세요.';
  return '문제를 불러오지 못했어요. 잠시 후 다시 시도해 주세요.';
}

function describeSaveError(err) {
  const code = firestoreErrorCode(err);
  if (code.includes('permission-denied')) return '기록을 저장하지 못했어요: 권한이 없어요. 화면은 계속 쓸 수 있어요.';
  if (code.includes('unauthenticated')) return '기록을 저장하지 못했어요: 로그인이 만료됐어요. 화면은 계속 쓸 수 있어요.';
  if (code.includes('unavailable')) return '기록을 저장하지 못했어요: 인터넷 연결을 확인해 주세요. 화면은 계속 쓸 수 있어요.';
  return '기록을 저장하지 못했어요. 화면은 계속 쓸 수 있어요.';
}

/* ---------- 과목 상태 ---------- */

function newSubjectState() {
  return {
    status: 'idle', // 'idle' | 'loading' | 'error' | 'empty' | 'problem' | 'done'
    error: '',
    emptyKind: '', // 'no-cats' | 'no-problems'
    token: 0,
    cats: null, // 카테고리 배열 (order 오름차순)
    problemsByCat: {}, // categoryId -> 문제 배열 (그 카테고리를 처음 필요할 때만 내려받음)
    session: 'normal', // 'normal' | 'retry'
    retryQueue: null, // [{ categoryId, problemId }]
    retryIndex: 0,
    cur: null, // 문제 화면 상태
    doneNote: '', // '' | 'retry'
    nextBusy: false,
  };
}

function isActiveSubject(subjectId) {
  return !!(U.visible && U.subjectId === subjectId && U.view === 'solve');
}

function renderIfActive(subjectId) {
  if (isActiveSubject(subjectId)) render();
}

function activeState() {
  return U.subjects[U.subjectId] || null;
}

function activeCur() {
  const st = U.subjects[U.subjectId];
  if (!st || st.status !== 'problem' || !st.cur) return null;
  return st.cur;
}

function resetForUser(uid) {
  U.uid = uid || '';
  U.subjects = {};
  U.progress = {};
  U.progressFor = null;
  U.progressLoaded = false;
  U.progressPromise = null;
  U.metaLast = '';
  U.db = null;
  U.view = 'home';
  U.ideasFrom = 'home';
  U.returnFrom = null;
  U.pendingJump = null;
  closeLightbox();
  closeConfirm(false);
  if (Ideas && typeof Ideas.resetForUser === 'function') Ideas.resetForUser(uid);
}

/* ---------- 진행 기록 읽기/쓰기 ---------- */

async function loadProgress() {
  const uid = currentUid();
  if (!uid) {
    const err = new Error('로그인 정보를 확인하지 못했어요.');
    err.code = 'no-auth';
    throw err;
  }
  if (U.progressLoaded && U.progressFor === uid) return U.progress;
  if (U.progressPromise) return U.progressPromise;

  const p = (async () => {
    const db = ensureDb();
    const map = await db.getAllProgress(uid);
    U.progress = map && typeof map === 'object' ? map : {};
    U.progressFor = uid;
    U.progressLoaded = true;
    return U.progress;
  })();
  U.progressPromise = p;
  try {
    return await p;
  } finally {
    if (U.progressPromise === p) U.progressPromise = null;
  }
}

/** 최근 위치(users/{uid} 문서) merge 저장 — 같은 값이면 건너뛴다 */
async function saveMeta(subjectId, categoryId, problemId) {
  const uid = currentUid();
  if (!uid) return;
  const email = U.ctx.email || '';
  const fp = `${uid}|${email}|${subjectId}|${categoryId}|${problemId}`;
  if (fp === U.metaLast) return;
  const db = ensureDb();
  await db.saveUserMeta(uid, {
    email,
    lastSubject: subjectId,
    lastCategoryId: categoryId,
    lastProblemId: problemId,
    updatedAt: new Date().toISOString(),
  });
  U.metaLast = fp;
}

async function writeProgress(subjectId, cur, rec) {
  // 화면(이어 풀기·요약)이 바로 새 기록을 보도록 메모리 맵부터 갱신
  U.progress[cur.problemId] = rec;
  const uid = currentUid();
  if (!uid) {
    U.hooks.showToast('로그인 정보를 확인하지 못해 기록을 저장하지 못했어요. 화면은 계속 쓸 수 있어요.');
    return;
  }
  try {
    const db = ensureDb();
    await db.saveProgress(uid, cur.problemId, rec);
    await saveMeta(subjectId, cur.categoryId, cur.problemId);
  } catch (err) {
    U.hooks.showToast(describeSaveError(err));
  }
}

/** 제출 1회 기록. attempts +1 */
function saveAttempt(subjectId, cur, r) {
  const rawPrev = U.progress[cur.problemId];
  const prev = rawPrev && typeof rawPrev === 'object' ? rawPrev : {};
  const now = new Date().toISOString();
  const status = r.status === 'correct' ? 'correct' : 'incorrect';
  const rec = {
    problemId: cur.problemId,
    subject: subjectId,
    categoryId: cur.categoryId,
    status,
    lastAnswer: String(r.lastAnswer == null ? '' : r.lastAnswer),
    verdict: r.verdict,
    reason: String(r.reason == null ? '' : r.reason).slice(0, 200),
    attempts: (Number(prev.attempts) || 0) + 1,
    revealed: prev.revealed === true || status === 'revealed',
    createdAt: typeof prev.createdAt === 'string' && prev.createdAt ? prev.createdAt : now,
    updatedAt: now,
  };
  return writeProgress(subjectId, cur, rec);
}

/**
 * 제출 전에 정답·풀이를 공개했을 때 기록.
 * 이미 'correct'면 상태는 그대로 두고 revealed만 남긴다.
 */
function saveReveal(subjectId, cur) {
  const rawPrev = U.progress[cur.problemId];
  const prev = rawPrev && typeof rawPrev === 'object' ? rawPrev : {};
  const now = new Date().toISOString();
  const alreadyCorrect = prev.status === 'correct';
  const rec = {
    problemId: cur.problemId,
    subject: subjectId,
    categoryId: cur.categoryId,
    status: alreadyCorrect ? 'correct' : 'revealed',
    lastAnswer: typeof prev.lastAnswer === 'string' ? prev.lastAnswer : '',
    verdict: alreadyCorrect ? (typeof prev.verdict === 'string' && prev.verdict ? prev.verdict : 'revealed') : 'revealed',
    reason: alreadyCorrect && typeof prev.reason === 'string' ? prev.reason : '',
    attempts: Number(prev.attempts) || 0,
    revealed: true,
    createdAt: typeof prev.createdAt === 'string' && prev.createdAt ? prev.createdAt : now,
    updatedAt: now,
  };
  return writeProgress(subjectId, cur, rec);
}

/* ---------- 이어 풀기 · 문제 열기 ---------- */

async function initSubject(subjectId) {
  if (!U.subjects[subjectId]) U.subjects[subjectId] = newSubjectState();
  const st = U.subjects[subjectId];
  const token = ++st.token;
  st.status = 'loading';
  st.error = '';
  st.cur = null;
  st.doneNote = '';
  st.session = 'normal';
  st.retryQueue = null;
  st.retryIndex = 0;
  st.nextBusy = false;
  st.cats = null;
  st.problemsByCat = {};
  renderIfActive(subjectId);

  try {
    const db = ensureDb();
    await loadProgress();
    if (st.token !== token) return;

    const cats = await db.listCategories(subjectId);
    if (st.token !== token) return;
    st.cats = Array.isArray(cats) ? cats : [];

    if (!st.cats.length) {
      st.status = 'empty';
      st.emptyKind = 'no-cats';
      renderIfActive(subjectId);
      return;
    }

    // 카테고리 order ↑ → 문제 number ↑ 순서로 ① 진행 기록 없는 첫 문제, ② 'incorrect' 첫 문제
    let firstNew = null;
    let firstIncorrect = null;
    let anyProblem = false;

    for (const cat of st.cats) {
      let probs = await db.listProblems(cat.id);
      if (st.token !== token) return;
      if (!Array.isArray(probs)) probs = [];
      st.problemsByCat[cat.id] = probs;
      if (probs.length) anyProblem = true;
      for (const p of probs) {
        const s = statusOf(U.progress[p.id]);
        if (s === 'none' && !firstNew) firstNew = { categoryId: cat.id, problemId: p.id };
        if (s === 'incorrect' && !firstIncorrect) firstIncorrect = { categoryId: cat.id, problemId: p.id };
      }
      // 이어 풀 문제를 찾았으면 다음 카테고리는 내려받지 않는다 (지연 로드)
      if (firstNew) break;
    }

    if (!anyProblem) {
      st.status = 'empty';
      st.emptyKind = 'no-problems';
      renderIfActive(subjectId);
      return;
    }

    const pick = firstNew || firstIncorrect;
    if (pick) {
      openProblem(subjectId, pick.categoryId, pick.problemId);
    } else {
      await showDone(subjectId, '');
    }
  } catch (err) {
    if (st.token !== token) return;
    st.status = 'error';
    st.error = describeLoadError(err);
    renderIfActive(subjectId);
  }
}

function retryActiveLoad() {
  const subjectId = U.subjectId;
  const st = U.subjects[subjectId];
  if (st) st.token += 1; // 진행 중이던 요청 무시
  U.subjects[subjectId] = newSubjectState();
  U.progressLoaded = false;
  U.progressFor = null;
  U.progressPromise = null;
  initSubject(subjectId);
}

function openProblem(subjectId, categoryId, problemId) {
  const st = U.subjects[subjectId];
  if (!st) return false;
  const list = st.problemsByCat[categoryId] || [];
  const idx = list.findIndex((p) => p.id === problemId);
  if (idx < 0) return false;
  const problem = list[idx];
  const cats = st.cats || [];
  const catIdx = cats.findIndex((c) => c.id === categoryId);
  const catName = catIdx >= 0 ? String(cats[catIdx].name || '') : '';
  const hints = (Array.isArray(problem.hints) ? problem.hints : [])
    .map((h) => String(h == null ? '' : h))
    .filter((h) => h.trim());
  const images = (Array.isArray(problem.images) ? problem.images : []).filter((x) => typeof x === 'string' && x);
  const isChoice = isObjectiveProblem(problem);

  st.status = 'problem';
  st.cur = {
    subjectId,
    categoryId,
    problemId,
    problem,
    images,
    catName,
    catIndex: catIdx,
    posIndex: idx,
    catCount: list.length,
    hints,
    hintsShown: 0,
    mode: isChoice ? 'choice' : 'text',
    selectedIndex: -1,
    inputText: '',
    phase: 'answering', // 'answering' | 'grading' | 'graded' | 'gradeError' | 'revealed'
    result: null,
    gradeError: '',
    revealOpen: false,
    // 5단계: 핵심 아이디어 추천 상태 (문제마다 새로 시작 — 캐시가 있으면 바로 채운다)
    suggest: newSuggestState(),
  };

  // 문제가 바뀌었으니 문제별 DOM 캐시(사진·보기)를 새로 그리게 한다
  if (D.solvePhotoWrap) D.solvePhotoWrap.dataset.forId = '';
  if (D.solveChoices) D.solveChoices.dataset.forId = '';
  if (D.solveInput) D.solveInput.value = '';
  if (D.lightbox && U.lightbox.open) closeLightbox();

  saveMeta(subjectId, categoryId, problemId).catch(() => {
    /* 최근 위치 기록 실패는 조용히 넘어간다 (화면은 계속) */
  });

  // 저장된 추천 아이디어가 있으면 호출 없이 보여 준다(과금 절약)
  loadSuggestionCache(subjectId, st.cur);

  if (isActiveSubject(subjectId)) {
    render();
    scrollTop();
  }
  return true;
}

async function showDone(subjectId, note) {
  const st = U.subjects[subjectId];
  if (!st) return;
  st.status = 'done';
  st.cur = null;
  st.doneNote = note || '';
  st.nextBusy = false;
  renderIfActive(subjectId);

  // 요약 숫자를 정확히 세려고, 아직 안 불러온 카테고리가 있으면 마저 불러온다
  const cats = st.cats || [];
  for (const cat of cats) {
    if (!st.problemsByCat[cat.id]) {
      try {
        const probs = await ensureDb().listProblems(cat.id);
        if (U.subjects[subjectId] !== st) return;
        st.problemsByCat[cat.id] = Array.isArray(probs) ? probs : [];
        if (st.status === 'done') renderIfActive(subjectId);
      } catch (err) {
        /* 일부만 덜 보일 수 있지만 화면은 그대로 */
      }
    }
  }
}

function computeSummary(st) {
  let correct = 0;
  let incorrect = 0;
  let revealed = 0;
  let none = 0;
  let total = 0;
  for (const cat of st.cats || []) {
    const probs = st.problemsByCat[cat.id] || [];
    for (const p of probs) {
      total += 1;
      const s = statusOf(U.progress[p.id]);
      if (s === 'correct') correct += 1;
      else if (s === 'incorrect') incorrect += 1;
      else if (s === 'revealed') revealed += 1;
      else none += 1;
    }
  }
  return { correct, incorrect, revealed, none, total };
}

async function startRetry(subjectId) {
  const st = U.subjects[subjectId];
  if (!st) return;
  const queue = [];
  try {
    for (const cat of st.cats || []) {
      let probs = st.problemsByCat[cat.id];
      if (!probs) {
        probs = await ensureDb().listProblems(cat.id);
        if (U.subjects[subjectId] !== st) return;
        st.problemsByCat[cat.id] = Array.isArray(probs) ? probs : [];
        probs = st.problemsByCat[cat.id];
      }
      for (const p of probs) {
        if (statusOf(U.progress[p.id]) === 'incorrect') queue.push({ categoryId: cat.id, problemId: p.id });
      }
    }
  } catch (err) {
    U.hooks.showToast(describeLoadError(err));
    return;
  }
  if (!queue.length) {
    U.hooks.showToast('틀린 문제가 없어요');
    renderIfActive(subjectId);
    return;
  }
  st.session = 'retry';
  st.retryQueue = queue;
  st.retryIndex = 0;
  openProblem(subjectId, queue[0].categoryId, queue[0].problemId);
}

function restartSubject(subjectId) {
  const st = U.subjects[subjectId];
  if (!st) return;
  st.session = 'normal';
  st.retryQueue = null;
  st.retryIndex = 0;
  for (const cat of st.cats || []) {
    const probs = st.problemsByCat[cat.id] || [];
    if (probs.length) {
      openProblem(subjectId, cat.id, probs[0].id);
      return;
    }
  }
  U.hooks.showToast('이 과목에는 아직 문제가 없어요');
  renderIfActive(subjectId);
}

/* ---------- 채점 ---------- */

function gradeError(message, code) {
  const err = new Error(message);
  err.gradeCode = code;
  return err;
}

async function callGradeApi(answer, userAnswer) {
  const fb = U.hooks ? U.hooks.getFirebase() : null;
  if (!fb || !fb.auth || !fb.auth.currentUser) {
    throw gradeError('로그인이 만료됐어요. 로그아웃했다가 다시 로그인한 뒤 다시 채점해 주세요.', 401);
  }
  let token;
  try {
    token = await fb.authMod.getIdToken(fb.auth.currentUser, true);
  } catch (err) {
    throw gradeError('로그인이 만료됐어요. 로그아웃했다가 다시 로그인한 뒤 다시 채점해 주세요.', 401);
  }

  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  let timer = null;
  if (controller && typeof setTimeout === 'function') {
    timer = setTimeout(() => {
      try {
        controller.abort();
      } catch (err) {
        /* noop */
      }
    }, GRADE_TIMEOUT_MS);
  }

  let res;
  try {
    const init = {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(buildGradeGeminiRequest(String(answer == null ? '' : answer), String(userAnswer == null ? '' : userAnswer))),
    };
    if (controller) init.signal = controller.signal;
    // Worker /api/gemini 는 본문을 읽지 않고 Gemini로 그대로 중계한다(힌트와 같은 길).
    // Gemini 요청은 앱이 직접 만들고 응답도 앱에서 해석한다.
    res = await fetch(`${WORKER_URL}/api/gemini`, init);
  } catch (err) {
    if (err && err.name === 'AbortError') {
      throw gradeError('AI가 너무 오래 걸려요. 잠시 후 다시 채점해 주세요.', 'timeout');
    }
    throw gradeError('AI 채점 서버에 닿지 못했어요. 인터넷 연결을 확인하고 다시 채점해 주세요.', 'network');
  } finally {
    if (timer) clearTimeout(timer);
  }

  const data = res && typeof res.json === 'function' ? await res.json().catch(() => null) : null;
  if (!res || !res.ok) {
    const status = res ? res.status : 0;
    if (status === 401) {
      throw gradeError('로그인이 만료됐어요. 로그아웃했다가 다시 로그인한 뒤 다시 채점해 주세요.', 401);
    }
    let msg = `서버 오류 (${status})`;
    if (data && data.error) {
      msg = typeof data.error === 'string' ? data.error : (data.error.message || msg);
    }
    throw gradeError(`AI 채점 서버 오류: ${msg}`, status || 'server');
  }

  return parseGradeFromGemini(data);
}

/* ---------- AI 채점 요청·응답 (힌트와 같은 /api/gemini 중계를 쓴다) ---------- */

function buildGradeGeminiRequest(answer, userAnswer) {
  const systemText = [
    '너는 채점 보조자다. 선생님이 적은 정답과 학생이 적은 답이 같은 뜻인지 판정한다.',
    '표기 차이(공백, 부호, 순서, 동치인 수식 등)는 같은 답으로 본다. 정답이 여러 개의 값이면 순서가 달라도 같은 답이다.',
    '값이 다르거나 빠졌으면 incorrect. 판단이 어려우면 uncertain.',
    '출력은 JSON 하나만: {"verdict":"correct|incorrect|uncertain","reason":"짧은 한국어 설명(한 문장)"}',
  ].join('\n');
  const prompt = `[정답]\n${answer}\n\n[학생 답]\n${userAnswer}`;
  return {
    systemInstruction: { parts: [{ text: systemText }] },
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    generationConfig: { temperature: 0, maxOutputTokens: 512, responseMimeType: 'application/json' },
  };
}

function parseGradeFromGemini(data) {
  try {
    const cand = data && data.candidates && data.candidates[0];
    const text = cand && cand.content && Array.isArray(cand.content.parts)
      ? cand.content.parts.map((p) => p.text || '').join('') : '';
    if (!text) return { verdict: 'uncertain', reason: '' };
    let parsed = null;
    try { parsed = JSON.parse(text); } catch (err) {
      const m = text.match(/```(?:json)?\s*([\s\S]*?)```/);
      if (m) { try { parsed = JSON.parse(m[1]); } catch (e2) { /* noop */ } }
    }
    const p = parsed || {};
    const verdict = ['correct', 'incorrect', 'uncertain'].includes(p.verdict) ? p.verdict : 'uncertain';
    const reason = typeof p.reason === 'string' ? p.reason.slice(0, 200) : '';
    return { verdict, reason };
  } catch (err) {
    return { verdict: 'uncertain', reason: '' };
  }
}

function submitCurrent() {
  const subjectId = U.subjectId;
  const cur = activeCur();
  if (!cur || cur.phase !== 'answering') return;
  const p = cur.problem;

  if (cur.mode === 'choice') {
    if (!(cur.selectedIndex >= 0)) return;
    const choices = getChoices(p);
    const chosen = cur.selectedIndex;
    const right = chosen === p.answerIndex;
    finishAttempt(subjectId, cur, {
      kind: right ? 'correct' : 'incorrect',
      reason: '',
      verdict: 'choice',
      status: right ? 'correct' : 'incorrect',
      lastAnswer: String(choices[chosen] == null ? '' : choices[chosen]),
    });
    return;
  }

  const text = cur.inputText.trim();
  if (!text) return;
  const answer = String(p.answer == null ? '' : p.answer);
  const normAnswer = normalizeAnswer(answer);
  if (normAnswer && normalizeAnswer(text) === normAnswer) {
    finishAttempt(subjectId, cur, {
      kind: 'correct',
      reason: '',
      verdict: 'auto',
      status: 'correct',
      lastAnswer: text,
    });
    return;
  }

  cur.phase = 'grading';
  cur.gradeError = '';
  renderIfActive(subjectId);
  runAiGrade(subjectId, cur, text);
}

function retryGrade() {
  const subjectId = U.subjectId;
  const cur = activeCur();
  if (!cur || cur.phase !== 'gradeError') return;
  const text = cur.inputText.trim();
  if (!text) return;
  cur.phase = 'grading';
  cur.gradeError = '';
  renderIfActive(subjectId);
  runAiGrade(subjectId, cur, text);
}

async function runAiGrade(subjectId, cur, userAnswer) {
  let data;
  try {
    data = await callGradeApi(cur.problem.answer, userAnswer);
  } catch (err) {
    const st = U.subjects[subjectId];
    if (!st || st.cur !== cur) return;
    cur.phase = 'gradeError';
    cur.gradeError = (err && err.message) || 'AI 채점 서버에 닿지 못했어요. 인터넷 연결을 확인하고 다시 채점해 주세요.';
    renderIfActive(subjectId);
    return;
  }
  const st = U.subjects[subjectId];
  if (!st || st.cur !== cur) return;
  if (data.verdict === 'correct') {
    finishAttempt(subjectId, cur, { kind: 'correct', reason: data.reason, verdict: 'ai', status: 'correct', lastAnswer: userAnswer });
  } else if (data.verdict === 'incorrect') {
    finishAttempt(subjectId, cur, { kind: 'incorrect', reason: data.reason, verdict: 'ai', status: 'incorrect', lastAnswer: userAnswer });
  } else {
    // uncertain: 배너 안내 + 기록은 'incorrect'
    finishAttempt(subjectId, cur, { kind: 'uncertain', reason: data.reason, verdict: 'uncertain', status: 'incorrect', lastAnswer: userAnswer });
  }
}

function finishAttempt(subjectId, cur, r) {
  const st = U.subjects[subjectId];
  if (!st || st.cur !== cur) return;
  const p = cur.problem;
  cur.phase = 'graded';
  cur.result = {
    kind: r.kind, // 'correct' | 'incorrect' | 'uncertain'
    reason: r.reason || '',
    verdict: r.verdict,
    status: r.status,
    chosenIndex: cur.mode === 'choice' ? cur.selectedIndex : -1,
    correctIndex: cur.mode === 'choice' && Number.isInteger(p.answerIndex) ? p.answerIndex : -1,
  };
  renderIfActive(subjectId);
  saveAttempt(subjectId, cur, r);
}

/* ---------- 5단계: 핵심 아이디어 추천 — 상태·호출·캐시 ---------- */

function newSuggestState() {
  return {
    status: 'idle', // 'idle' | 'loading' | 'ready' | 'error'
    ideas: [], // [{ title, body }]
    error: '',
    fromCache: false,
    collapsed: false,
    createdAt: '',
    token: 0, // 문제 안에서 다시 추천을 누를 때마다 올려 늦게 온 응답을 버린다
  };
}

function suggestError(message, code) {
  const err = new Error(message);
  err.suggestCode = code;
  return err;
}

/** Worker /api/gemini 로 추천 후보를 받는다: 성공하면 [{title, body}]. 실패는 한국어 메시지의 Error */
async function callSuggestionApi(cur) {
  const fb = U.hooks ? U.hooks.getFirebase() : null;
  if (!fb || !fb.auth || !fb.auth.currentUser) {
    throw suggestError('로그인이 만료됐어요. 로그아웃했다가 다시 로그인한 뒤 다시 시도해 주세요.', 401);
  }
  let token;
  try {
    token = await fb.authMod.getIdToken(fb.auth.currentUser, true);
  } catch (err) {
    throw suggestError('로그인이 만료됐어요. 로그아웃했다가 다시 로그인한 뒤 다시 시도해 주세요.', 401);
  }

  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  let timer = null;
  if (controller && typeof setTimeout === 'function') {
    timer = setTimeout(() => {
      try {
        controller.abort();
      } catch (err) {
        /* noop */
      }
    }, SUGGEST_TIMEOUT_MS);
  }

  const p = cur.problem || {};
  let res;
  try {
    const init = {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(
        buildSuggestionGeminiRequest({
          subjectLabel: subjectLabelOf(cur.subjectId),
          categoryName: cur.catName,
          images: cur.images,
          solution: p.solution,
          answer: p.answer,
        }),
      ),
    };
    if (controller) init.signal = controller.signal;
    res = await fetch(`${WORKER_URL}/api/gemini`, init);
  } catch (err) {
    if (err && err.name === 'AbortError') {
      throw suggestError('AI가 너무 오래 걸려요. 잠시 후 다시 시도해 주세요.', 'timeout');
    }
    throw suggestError('AI 서버에 닿지 못했어요. 인터넷 연결을 확인하고 다시 시도해 주세요.', 'network');
  } finally {
    if (timer) clearTimeout(timer);
  }

  const data = res && typeof res.json === 'function' ? await res.json().catch(() => null) : null;
  if (!res || !res.ok) {
    const status = res ? res.status : 0;
    if (status === 401) {
      throw suggestError('로그인이 만료됐어요. 로그아웃했다가 다시 로그인한 뒤 다시 시도해 주세요.', 401);
    }
    if (status === 429) {
      throw suggestError('AI를 너무 많이 불렀어요. 잠시 후 다시 시도해 주세요.', 429);
    }
    if (status >= 500) {
      throw suggestError(`AI 서버가 잠시 문제가 있어요 (${status}). 잠시 후 다시 시도해 주세요.`, status);
    }
    let msg = `AI 서버 오류 (${status})`;
    if (data && data.error) {
      msg =
        typeof data.error === 'string'
          ? `AI 서버 오류: ${data.error}`
          : `AI 서버 오류: ${data.error.message || status}`;
    }
    throw suggestError(msg, status || 'server');
  }

  return parseSuggestionsFromGemini(data);
}

/** 문제를 열 때 저장된 추천이 있으면 호출 없이 채운다. 읽기 실패는 조용히 넘어간다 */
function loadSuggestionCache(subjectId, cur) {
  const uid = currentUid();
  if (!uid || !cur) return;
  const st = U.subjects[subjectId];
  (async () => {
    try {
      const db = ensureDb();
      const doc = await db.getSuggestion(uid, cur.problemId);
      if (!st || st.cur !== cur) return;
      const s = cur.suggest;
      if (!s || s.status !== 'idle' || s.token > 0) return; // 그 사이 추천을 눌렀으면 무시
      const ideas = normalizeSuggestionIdeas(doc && doc.ideas);
      if (!ideas.length) return;
      s.ideas = ideas;
      s.status = 'ready';
      s.fromCache = true;
      s.createdAt = doc && typeof doc.createdAt === 'string' ? doc.createdAt : '';
      renderIfActive(subjectId);
    } catch (err) {
      /* 캐시 읽기 실패는 조용히 — 버튼은 그대로 보인다 */
    }
  })();
}

/** [✨ 핵심 아이디어 추천 받기] · [다시 시도] · [다시 추천] — 누를 때만 AI 호출(과금) */
async function requestSuggestions() {
  const subjectId = U.subjectId;
  const st = U.subjects[subjectId];
  const cur = activeCur();
  if (!st || !cur || !cur.suggest) return;
  const s = cur.suggest;
  if (s.status === 'loading') return; // 중복 클릭 막기
  const token = ++s.token;
  s.status = 'loading';
  s.error = '';
  renderIfActive(subjectId);

  let ideas;
  try {
    ideas = await callSuggestionApi(cur);
  } catch (err) {
    if (st.cur !== cur || s.token !== token) return;
    s.status = 'error';
    s.error = (err && err.message) || 'AI가 핵심 아이디어를 만들지 못했어요. 잠시 후 다시 시도해 주세요.';
    renderIfActive(subjectId);
    return;
  }
  if (st.cur !== cur || s.token !== token) return;
  if (!Array.isArray(ideas) || ideas.length === 0) {
    s.status = 'error';
    s.error = 'AI가 핵심 아이디어를 만들지 못했어요. 다시 시도해 주세요.';
    renderIfActive(subjectId);
    return;
  }
  s.ideas = ideas;
  s.status = 'ready';
  s.error = '';
  s.fromCache = false;
  s.collapsed = false;
  s.createdAt = new Date().toISOString();
  renderIfActive(subjectId);

  // 캐시 저장(과금 절약) — 실패해도 화면는 그대로 쓴다
  const uid = currentUid();
  if (!uid) return;
  try {
    const db = ensureDb();
    await db.saveSuggestion(uid, cur.problemId, {
      problemId: cur.problemId,
      ideas: ideas.map((it) => ({ title: it.title, body: it.body })),
      createdAt: s.createdAt,
    });
  } catch (err) {
    /* 저장 실패는 조용히 — 이번 화면에는 보이고, 다시 열면 다시 받아야 한다 */
  }
}

function toggleSuggestCollapsed() {
  const cur = activeCur();
  if (!cur || !cur.suggest) return;
  cur.suggest.collapsed = !cur.suggest.collapsed;
  renderIfActive(U.subjectId);
}

/** [노트에 저장] → 아이디어 쓰기 시트를 후보 글로 미리 채우고 이 문제를 연관 문제로 넣는다 */
async function onSuggestListClick(ev) {
  const btn =
    ev.target && typeof ev.target.closest === 'function'
      ? ev.target.closest('button[data-suggest-save]')
      : null;
  if (!btn) return;
  const cur = activeCur();
  if (!cur || !cur.suggest) return;
  const idx = Number(btn.dataset.suggestSave);
  const idea = Array.isArray(cur.suggest.ideas) ? cur.suggest.ideas[idx] : null;
  if (!idea) return;
  await Ideas.openComposeForProblem({
    problemId: cur.problemId,
    subjectId: cur.subjectId,
    label: problemLabelForCur(cur),
    text: suggestionToNoteText(idea),
  });
}

/* ---------- 확인 대화상자 · 전체 답 보기 ---------- */

function confirmDialog(opts) {
  const title = opts && opts.title ? opts.title : '';
  const message = opts && opts.message ? opts.message : '';
  const okLabel = opts && opts.okLabel ? opts.okLabel : '확인';
  const cancelLabel = opts && opts.cancelLabel ? opts.cancelLabel : '취소';
  return new Promise((resolve) => {
    if (U.confirmResolve) {
      const prev = U.confirmResolve;
      U.confirmResolve = null;
      prev(false);
    }
    U.confirmResolve = resolve;
    D.confirmTitle.textContent = title;
    D.confirmMessage.textContent = message;
    D.confirmOk.textContent = okLabel;
    D.confirmCancel.textContent = cancelLabel;
    D.confirmLayer.hidden = false;
    if (typeof window.setTimeout === 'function') {
      window.setTimeout(() => {
        try {
          D.confirmCancel.focus();
        } catch (err) {
          /* noop */
        }
      }, 30);
    }
  });
}

function closeConfirm(result) {
  if (!U.confirmResolve) {
    if (D.confirmLayer) D.confirmLayer.hidden = true;
    return;
  }
  const resolve = U.confirmResolve;
  U.confirmResolve = null;
  if (D.confirmLayer) D.confirmLayer.hidden = true;
  resolve(result);
}

function revealBeforeSubmit(subjectId, cur) {
  const rawPrev = U.progress[cur.problemId];
  const prev = rawPrev && typeof rawPrev === 'object' ? rawPrev : {};
  const wasCorrect = prev.status === 'correct';
  const p = cur.problem;
  cur.phase = 'revealed';
  cur.revealOpen = true;
  cur.result = {
    kind: 'revealed',
    reason: wasCorrect ? "이미 맞힌 문제라 '맞음' 기록은 그대로예요." : "'답을 본 문제'로 기록돼요.",
    verdict: 'revealed',
    status: wasCorrect ? 'correct' : 'revealed',
    chosenIndex: cur.mode === 'choice' ? cur.selectedIndex : -1,
    correctIndex: cur.mode === 'choice' && Number.isInteger(p.answerIndex) ? p.answerIndex : -1,
  };
  renderIfActive(subjectId);
  saveReveal(subjectId, cur);
}

async function handleReveal() {
  const subjectId = U.subjectId;
  const cur = activeCur();
  if (!cur) return;
  if (cur.phase === 'grading') return;

  if (cur.phase === 'answering') {
    const ok = await confirmDialog({
      title: '정답과 풀이를 볼까요?',
      message: "보면 이 문제는 '답을 본 문제'로 남아요.",
      okLabel: '보기',
      cancelLabel: '취소',
    });
    if (!ok) return;
    const now = activeCur();
    if (!now || now !== cur) return;
    if (cur.phase !== 'answering') return;
    revealBeforeSubmit(subjectId, cur);
    return;
  }

  if (cur.phase === 'gradeError') {
    // 채점에 실패한 상태에서 답을 보면 '답을 본 문제'로 기록하고 더 채점하지 않는다
    revealBeforeSubmit(subjectId, cur);
    return;
  }

  // 이미 채점된 문제: 기록은 그대로 두고 정답·풀이만 바로 공개
  cur.revealOpen = true;
  renderIfActive(subjectId);
}

/* ---------- 다음 문제 ---------- */

async function handleNext() {
  const subjectId = U.subjectId;
  const st = U.subjects[subjectId];
  if (!st || st.status !== 'problem' || !st.cur) return;
  if (st.nextBusy) return;
  const cur = st.cur;
  if (!(cur.phase === 'graded' || cur.phase === 'revealed' || cur.phase === 'gradeError')) return;

  if (st.session === 'retry' && Array.isArray(st.retryQueue)) {
    nextRetry(subjectId, st);
    return;
  }

  st.nextBusy = true;
  renderIfActive(subjectId);

  const stale = () => U.subjects[subjectId] !== st || st.cur !== cur;

  try {
    // 1) 같은 카테고리 다음 번호
    const list = st.problemsByCat[cur.categoryId] || [];
    const idx = list.findIndex((p) => p.id === cur.problemId);
    if (idx >= 0 && idx < list.length - 1) {
      st.nextBusy = false;
      openProblem(subjectId, cur.categoryId, list[idx + 1].id);
      return;
    }

    // 2) 카테고리 끝이면 다음 카테고리 첫 문제 (그때 그 카테고리만 내려받는다)
    const cats = st.cats || [];
    const ci = cats.findIndex((c) => c.id === cur.categoryId);
    for (let k = ci + 1; k < cats.length; k += 1) {
      const cat = cats[k];
      let probs = st.problemsByCat[cat.id];
      if (!probs) {
        probs = await ensureDb().listProblems(cat.id);
        if (stale()) {
          st.nextBusy = false;
          renderIfActive(subjectId);
          return;
        }
        st.problemsByCat[cat.id] = Array.isArray(probs) ? probs : [];
        probs = st.problemsByCat[cat.id];
      }
      if (probs.length) {
        st.nextBusy = false;
        openProblem(subjectId, cat.id, probs[0].id);
        return;
      }
    }

    // 3) 다음 문제가 없으면 완료 화면
    st.nextBusy = false;
    await showDone(subjectId, '');
  } catch (err) {
    st.nextBusy = false;
    renderIfActive(subjectId);
    U.hooks.showToast(describeLoadError(err));
  }
}

function nextRetry(subjectId, st) {
  const q = st.retryQueue || [];
  let i = st.retryIndex + 1;
  while (i < q.length) {
    const it = q[i];
    const list = st.problemsByCat[it.categoryId] || [];
    if (list.some((p) => p.id === it.problemId)) {
      st.retryIndex = i;
      openProblem(subjectId, it.categoryId, it.problemId);
      return;
    }
    i += 1;
  }
  st.session = 'normal';
  st.retryQueue = null;
  st.retryIndex = 0;
  showDone(subjectId, 'retry');
}

/* ---------- 라이트박스 (문제 사진 확대) ---------- */

function openLightbox(images, index) {
  const list = Array.isArray(images) ? images.filter((x) => typeof x === 'string' && x) : [];
  if (!list.length) return;
  let i = Number(index) || 0;
  if (i < 0) i = 0;
  if (i >= list.length) i = list.length - 1;
  U.lightbox = { open: true, images: list, index: i, zoomed: false };
  renderLightbox();
  try {
    D.lightboxClose.focus();
  } catch (err) {
    /* noop */
  }
}

function renderLightbox() {
  const lb = U.lightbox;
  if (!D.lightbox) return;
  D.lightbox.hidden = !lb.open;
  document.body.classList.toggle('lightbox-open', lb.open);
  if (!lb.open) return;
  D.lightboxImg.src = lb.images[lb.index] || '';
  D.lightboxImg.classList.toggle('is-zoomed', !!lb.zoomed);
  const many = lb.images.length > 1;
  D.lightboxPrev.hidden = !many;
  D.lightboxNext.hidden = !many;
  D.lightboxCount.hidden = !many;
  D.lightboxCount.textContent = many ? `${lb.index + 1} / ${lb.images.length}` : '';
  if (D.lightboxStage) {
    D.lightboxStage.scrollLeft = 0;
    D.lightboxStage.scrollTop = 0;
  }
}

function closeLightbox() {
  if (!U.lightbox.open) return;
  U.lightbox = { open: false, images: [], index: 0, zoomed: false };
  if (!D.lightbox) return;
  D.lightbox.hidden = true;
  document.body.classList.remove('lightbox-open');
  D.lightboxImg.classList.remove('is-zoomed');
}

function moveLightbox(delta) {
  const lb = U.lightbox;
  if (!lb.open || lb.images.length <= 1) return;
  const n = lb.images.length;
  lb.index = (lb.index + delta + n) % n;
  lb.zoomed = false;
  renderLightbox();
}

function toggleLightboxZoom(ev) {
  const lb = U.lightbox;
  if (!lb.open) return;
  const img = D.lightboxImg;
  const stage = D.lightboxStage;
  if (!lb.zoomed) {
    let fx = 0.5;
    let fy = 0.5;
    if (ev && typeof img.getBoundingClientRect === 'function') {
      const rect = img.getBoundingClientRect() || {};
      if (rect.width > 0) fx = Math.min(Math.max(((ev.clientX || 0) - rect.left) / rect.width, 0), 1);
      if (rect.height > 0) fy = Math.min(Math.max(((ev.clientY || 0) - rect.top) / rect.height, 0), 1);
    }
    lb.zoomed = true;
    img.classList.add('is-zoomed');
    const scrollNow = () => {
      if (!stage) return;
      const sw = stage.scrollWidth || 0;
      const sh = stage.scrollHeight || 0;
      stage.scrollLeft = Math.max(0, fx * sw - (stage.clientWidth || 0) / 2);
      stage.scrollTop = Math.max(0, fy * sh - (stage.clientHeight || 0) / 2);
    };
    if (typeof window.setTimeout === 'function') window.setTimeout(scrollNow, 30);
    else scrollNow();
  } else {
    lb.zoomed = false;
    img.classList.remove('is-zoomed');
    if (stage) {
      stage.scrollLeft = 0;
      stage.scrollTop = 0;
    }
  }
}

/* ======================================================================
   그리기
   ====================================================================== */

function render() {
  if (!U.mounted || !U.visible) return;
  D.previewBar.hidden = !U.ctx.isPreview;

  const view = U.view;
  D.userHome.hidden = view !== 'home';
  D.solveRoot.hidden = view !== 'solve';
  if (D.ideasRoot) D.ideasRoot.hidden = view !== 'ideas';

  // 아이디어 노트 화면은 ideas.js 가 그린다 (보임/과목/계정이 바뀔 때만 다시 그림)
  if (Ideas && typeof Ideas.onIdeasViewChange === 'function') {
    Ideas.onIdeasViewChange(U.visible && view === 'ideas', U.subjectId, ctxOf());
  }

  if (view !== 'solve') return;
  const st = U.subjects[U.subjectId] || null;
  renderSolveState(st);
}

/** app.js 가 넘겨 준 ctx 를 ideas.js 에게도 그대로 넘긴다 */
function ctxOf() {
  return {
    uid: (U.ctx && U.ctx.uid) || currentUid(),
    email: (U.ctx && U.ctx.email) || '',
    isPreview: !!(U.ctx && U.ctx.isPreview),
  };
}

function renderSolveState(st) {
  const status = st ? st.status : 'loading';

  D.solveLoading.hidden = !(status === 'loading' || status === 'idle');
  D.solveError.hidden = status !== 'error';
  D.solveEmpty.hidden = status !== 'empty';
  D.solveProblem.hidden = status !== 'problem';
  D.solveDone.hidden = status !== 'done';

  if (status === 'error') {
    D.solveErrorText.textContent = st.error || '문제를 불러오지 못했어요. 잠시 후 다시 시도해 주세요.';
  } else if (status === 'empty') {
    D.solveEmptyText.textContent =
      st.emptyKind === 'no-cats'
        ? '이 과목에는 아직 카테고리가 없어요. 관리자가 카테고리와 문제를 등록하면 여기에 나타나요.'
        : '이 과목에는 아직 문제가 없어요. 문제가 등록되면 이어서 풀 수 있어요.';
  } else if (status === 'problem' && st.cur) {
    renderProblemView(st);
  } else if (status === 'done') {
    renderDoneView(st);
  }
}

function renderProblemView(st) {
  const cur = st.cur;
  const p = cur.problem;
  const label = subjectLabelOf(U.subjectId);
  const numText = p.number != null ? `${p.number}번` : '번호 없음';
  D.solveTitle.textContent = cur.catName ? `${label} · ${cur.catName} · ${numText}` : `${label} · ${numText}`;

  let sub = `${cur.posIndex + 1} / ${cur.catCount}`;
  if (st.session === 'retry' && Array.isArray(st.retryQueue) && st.retryQueue.length) {
    sub += ` · 틀린 문제 다시 풀기 ${Math.min(st.retryIndex + 1, st.retryQueue.length)} / ${st.retryQueue.length}`;
  }
  D.solveSub.textContent = sub;

  renderMedia(cur);
  renderHints(cur);
  renderAnswerArea(cur);
  renderResult(cur);
  renderSuggest(cur);
  renderReveal(cur);
  renderNext(st, cur);
  renderSolveIdeas(cur);
}

/**
 * 문제 화면의 '💡 내 아이디어' 자리 (4단계)
 * 이 문제에 연결된 아이디어가 있으면 짧은 카드로 보여 주고, 누르면 아이디어 상세가 열린다.
 */
function renderSolveIdeas(cur) {
  if (!D.solveIdeaLinked) return;
  D.solveIdeaLinked.textContent = '';
  const uid = currentUid();
  const state = Ideas.getLoadState();
  if (!state.loaded) {
    D.solveIdeaState.hidden = false;
    if (state.error) {
      D.solveIdeaState.textContent = '아이디어를 불러오지 못했어요.';
      D.solveIdeaRetryBtn.hidden = false;
    } else {
      D.solveIdeaState.textContent = '아이디어를 불러오는 중…';
      D.solveIdeaRetryBtn.hidden = true;
      if (!state.loading && uid) {
        Ideas.ensureLoaded(uid).catch(() => {
          /* 오류는 상태로 다시 그린다 */
        });
      }
    }
    return;
  }
  D.solveIdeaState.hidden = true;
  D.solveIdeaRetryBtn.hidden = true;

  const linked = Ideas.getLinkedIdeas(cur.problemId);
  if (!linked.length) return;
  for (const idea of linked) {
    D.solveIdeaLinked.append(
      mk(
        'button',
        { type: 'button', class: 'solve-idea-card', dataset: { ideaId: idea.id } },
        mk('span', { class: 'solve-idea-card-cat', text: Ideas.categoryNameOf(idea) }),
        mk('span', { class: 'solve-idea-card-text', text: Ideas.previewOf(idea.text) }),
      ),
    );
  }
}

function renderMedia(cur) {
  const images = cur.images || [];
  if (D.solvePhotoWrap.dataset.forId !== cur.problemId) {
    D.solvePhotoWrap.dataset.forId = cur.problemId;
    if (images.length) D.solvePhotoFirst.setAttribute('src', images[0]);
    else D.solvePhotoFirst.removeAttribute('src');

    D.solvePhotoMore.textContent = '';
    images.slice(1).forEach((src, i) => {
      const btn = mk(
        'button',
        { type: 'button', class: 'solve-photo-thumb', 'aria-label': `사진 ${i + 2} 크게 보기`, dataset: { index: String(i + 1) } },
        mk('img', { src, alt: `문제 사진 ${i + 2}` }),
      );
      D.solvePhotoMore.append(btn);
    });
  }
  const hasPhoto = images.length > 0;
  D.solvePhotoWrap.hidden = !hasPhoto;
  D.solveNoPhoto.hidden = hasPhoto;
  D.solvePhotoMore.hidden = images.length <= 1;
}

function renderHints(cur) {
  const hints = cur.hints || [];
  D.solveHints.hidden = hints.length === 0;
  D.solveHintList.textContent = '';
  const shown = Math.min(cur.hintsShown, hints.length);
  for (let i = 0; i < shown; i += 1) {
    const textEl = mk('p', { class: 'solve-hint-text' });
    textEl.textContent = hints[i];
    const card = mk('div', { class: 'solve-hint-card' }, mk('span', { class: 'hint-tag', text: `힌트 ${i + 1}` }), textEl);
    D.solveHintList.append(card);
    renderMath(textEl);
  }
  const remaining = hints.length - shown;
  D.solveHintBtn.hidden = hints.length === 0 || remaining <= 0;
  D.solveHintBtn.disabled = remaining <= 0;
  D.solveHintBtn.textContent = `힌트 보기 (남은 ${Math.max(0, remaining)}개)`;
}

function renderAnswerArea(cur) {
  const answering = cur.phase === 'answering';
  const isChoice = cur.mode === 'choice';
  D.solveChoices.hidden = !isChoice;
  D.solveInputRow.hidden = isChoice;

  if (isChoice) {
    const choices = getChoices(cur.problem);
    if (D.solveChoices.dataset.forId !== cur.problemId) {
      D.solveChoices.dataset.forId = cur.problemId;
      D.solveChoices.textContent = '';
      choices.forEach((text, i) => {
        const numEl = mk('span', { class: 'solve-choice-num', 'aria-hidden': 'true', text: CIRCLE_NUMBERS[i] || `${i + 1}.` });
        const textEl = mk('span', { class: 'solve-choice-text' });
        textEl.textContent = text;
        const btn = mk(
          'button',
          { type: 'button', class: 'solve-choice', role: 'radio', 'aria-checked': 'false', dataset: { index: String(i) } },
          numEl,
          textEl,
        );
        D.solveChoices.append(btn);
        renderMath(textEl);
      });
    }
    const result = cur.result;
    const marked = !!result && (result.kind === 'correct' || result.kind === 'incorrect');
    Array.from(D.solveChoices.children).forEach((btn, i) => {
      const selected = cur.selectedIndex === i;
      const isCorrectChoice = marked && result.correctIndex === i;
      const isWrongChoice = marked && result.kind === 'incorrect' && result.chosenIndex === i && i !== result.correctIndex;
      btn.classList.toggle('is-selected', answering && selected);
      btn.classList.toggle('is-correct', isCorrectChoice);
      btn.classList.toggle('is-wrong', isWrongChoice);
      btn.setAttribute('aria-checked', selected ? 'true' : 'false');
      btn.disabled = !answering;
    });
  } else {
    if (D.solveInput.value !== cur.inputText) D.solveInput.value = cur.inputText;
    D.solveInput.disabled = !answering;
  }

  const hasAnswer = isChoice ? cur.selectedIndex >= 0 : String(cur.inputText || '').trim() !== '';

  D.solveSubmitBtn.hidden = cur.phase !== 'answering';
  D.solveSubmitBtn.disabled = cur.phase !== 'answering' || !hasAnswer;
  D.solveSubmitBtn.textContent = '제출';

  D.solveRetryGradeBtn.hidden = cur.phase !== 'gradeError';
  D.solveRetryGradeBtn.disabled = cur.phase !== 'gradeError';

  D.solveGradeBusy.hidden = cur.phase !== 'grading';

  const showGradeError = cur.phase === 'gradeError';
  D.solveGradeError.hidden = !showGradeError;
  D.solveGradeError.textContent = showGradeError ? cur.gradeError || '' : '';

  const revealHidden = cur.revealOpen || cur.phase === 'grading';
  D.solveRevealBtn.hidden = revealHidden;
  D.solveRevealBtn.disabled = cur.phase === 'grading';
  D.solveRevealBtn.textContent = cur.phase === 'answering' ? '전체 답 보기' : '정답과 풀이 보기';
}

function renderResult(cur) {
  const r = cur.result;
  if (!r) {
    D.solveResult.hidden = true;
    D.solveResultTitle.textContent = '';
    D.solveResultReason.textContent = '';
    return;
  }
  let title = '';
  if (r.kind === 'correct') title = '정답이에요!';
  else if (r.kind === 'incorrect') title = '틀렸어요';
  else if (r.kind === 'uncertain') title = 'AI가 확실히 판단하지 못했어요. 정답과 풀이를 보고 스스로 확인해 보세요';
  else if (r.kind === 'revealed') title = '정답과 풀이를 열었어요';

  D.solveResult.hidden = false;
  D.solveResult.className = `solve-result is-${r.kind}`;
  D.solveResultTitle.textContent = title;
  D.solveResultReason.textContent = r.reason || '';
  D.solveResultReason.hidden = !r.reason;
}

/**
 * 5단계: 핵심 아이디어 추천 영역
 * - 버튼은 틀렸거나(incorrect·uncertain) 힌트를 다 본 뒤에만 뜬다(자동 호출 없음).
 * - 저장된 추천(캐시)이 있으면 조건과 상관없이 바로 보여 준다(호출 없음).
 */
function renderSuggest(cur) {
  if (!D.solveSuggest) return;
  const s = cur.suggest || newSuggestState();
  const ideas = Array.isArray(s.ideas) ? s.ideas : [];
  const hasIdeas = ideas.length > 0;
  const loading = s.status === 'loading';
  const errored = s.status === 'error';
  const offer = shouldOfferSuggestion(cur);
  const show = offer || hasIdeas || loading || errored;
  D.solveSuggest.hidden = !show;
  if (!show) return;

  const collapsed = hasIdeas && !!s.collapsed;
  D.solveSuggest.classList.toggle('is-collapsed', collapsed);

  D.solveSuggestToggle.hidden = !hasIdeas;
  D.solveSuggestToggle.textContent = s.collapsed ? '펼치기' : '접기';
  D.solveSuggestToggle.setAttribute('aria-expanded', s.collapsed ? 'false' : 'true');

  D.solveSuggestNote.hidden = !hasIdeas;
  D.solveSuggestNote.textContent = hasIdeas
    ? '다음에 비슷한 문제를 만나면 떠올려 볼 아이디어예요. [노트에 저장]으로 아이디어 노트에 담아 둘 수 있어요.'
    : '';

  // 처음 받기 버튼 — 조건을 만족하고, 아직 결과·오류가 없을 때
  // (호출 중에는 버튼을 숨기지 않고 비활성으로 둔 채 "생각하는 중…" 문구를 함께 보여 준다)
  const showGo = offer && !hasIdeas && !errored;
  D.solveSuggestBtn.hidden = !showGo;
  D.solveSuggestBtn.disabled = loading || !showGo;

  D.solveSuggestBusy.hidden = !loading;
  D.solveSuggestBusy.textContent = loading ? 'AI가 핵심 아이디어를 생각하는 중…' : '';

  D.solveSuggestError.hidden = !errored;
  D.solveSuggestError.textContent = errored ? s.error || '' : '';
  D.solveSuggestRetry.hidden = !errored;
  D.solveSuggestRetry.disabled = loading;

  D.solveSuggestList.hidden = !(hasIdeas && !collapsed);
  D.solveSuggestList.textContent = '';
  if (hasIdeas && !collapsed) {
    ideas.forEach((it, i) => {
      const titleText = it.title || `아이디어 ${i + 1}`;
      const titleEl = mk('span', { class: 'suggest-card-title' });
      titleEl.textContent = titleText;
      const bodyEl = it.body ? mk('p', { class: 'suggest-card-body' }) : null;
      if (bodyEl) bodyEl.textContent = it.body;
      const saveBtn = mk('button', {
        type: 'button',
        class: 'btn btn-soft btn-sm suggest-save-btn',
        dataset: { suggestSave: String(i) },
        text: '노트에 저장',
      });
      const card = mk(
        'article',
        { class: 'suggest-card' },
        mk(
          'div',
          { class: 'suggest-card-head' },
          mk('span', { class: 'suggest-card-num', 'aria-hidden': 'true', text: String(i + 1) }),
          titleEl,
        ),
        bodyEl,
        mk('div', { class: 'suggest-card-actions' }, saveBtn),
      );
      D.solveSuggestList.append(card);
      renderMath(titleEl);
      if (bodyEl) renderMath(bodyEl);
    });
  }

  const showFoot = hasIdeas && !collapsed;
  D.solveSuggestFoot.hidden = !showFoot;
  D.solveSuggestAgain.disabled = loading;
  D.solveSuggestAgain.textContent = loading ? '다시 추천 중…' : '다시 추천';
}

function renderReveal(cur) {
  D.solveReveal.hidden = !cur.revealOpen;
  if (!cur.revealOpen) return;
  const p = cur.problem;
  D.solveAnswerValue.textContent = String(p.answer == null ? '' : p.answer);
  renderMath(D.solveAnswerValue);
  const solution = typeof p.solution === 'string' ? p.solution : '';
  D.solveSolution.textContent = solution.trim() ? solution : '등록된 풀이가 없어요. 정답만 확인해 주세요.';
  if (solution.trim()) renderMath(D.solveSolution);
}

function renderNext(st, cur) {
  const show = cur.phase === 'graded' || cur.phase === 'revealed' || cur.phase === 'gradeError';
  D.solveNextBtn.hidden = !show;
  D.solveNextBtn.disabled = !show || !!st.nextBusy;
  D.solveNextBtn.textContent = st.nextBusy ? '다음 문제를 불러오는 중…' : '다음 문제 →';
}

function renderDoneView(st) {
  const label = subjectLabelOf(U.subjectId);
  const sum = computeSummary(st);
  const retryNote = st.doneNote === 'retry';
  D.solveDoneTitle.textContent = retryNote ? '틀린 문제 다시 풀기를 마쳤어요' : `${label} 문제를 다 풀었어요`;
  D.solveDoneText.textContent = retryNote
    ? '틀린 문제를 다시 풀어 봤어요. 아래 현황을 확인해 보세요.'
    : `${label}${sum.total ? ` 문제 ${sum.total}개` : ''}를 끝까지 확인했어요. 아래에서 현황을 볼 수 있어요.`;
  D.summaryCorrect.textContent = String(sum.correct);
  D.summaryIncorrect.textContent = String(sum.incorrect);
  D.summaryRevealed.textContent = String(sum.revealed);
  D.summaryNone.textContent = String(sum.none);
  D.solveRetryWrongBtn.disabled = sum.incorrect <= 0;
  D.solveRetryWrongBtn.textContent = sum.incorrect > 0 ? `틀린 문제 다시 풀기 (${sum.incorrect})` : '틀린 문제 다시 풀기';
  D.solveRestartBtn.disabled = sum.total <= 0;
}

/* ======================================================================
   이벤트
   ====================================================================== */

function enterSolve() {
  U.view = 'solve';
  U.returnFrom = null;
  const st = U.subjects[U.subjectId];
  if (!st || st.status === 'idle') {
    initSubject(U.subjectId);
  } else {
    render();
  }
}

/** 아이디어 노트 화면으로 (from: 'home' | 'solve', ideaId 가 있으면 그 상세를 바로 연다) */
function enterIdeas(opts) {
  const o = opts || {};
  U.ideasFrom = o.from === 'solve' ? 'solve' : 'home';
  if (U.lightbox.open) closeLightbox();
  U.view = 'ideas';
  render();
  if (o.ideaId && Ideas && typeof Ideas.openIdeaDetail === 'function') {
    Ideas.openIdeaDetail(o.ideaId);
  }
}

function exitIdeas() {
  if (U.ideasFrom === 'solve') {
    U.view = 'solve';
    render();
    return;
  }
  goHome();
}

function goSolveFromIdeas() {
  enterSolve();
}

function goHome() {
  U.view = 'home';
  U.returnFrom = null;
  if (U.lightbox.open) closeLightbox();
  if (Ideas && typeof Ideas.closeAll === 'function') Ideas.closeAll();
  render();
}

/** 문제풀기 [←] — 아이디어에서 점프해 왔으면 그 아이디어 상세로, 아니면 타일로 */
function handleSolveBack() {
  if (U.returnFrom && U.returnFrom.view === 'ideas') {
    const ideaId = U.returnFrom.ideaId || null;
    U.returnFrom = null;
    enterIdeas({ from: 'home', ideaId });
    return;
  }
  goHome();
}

function onUserPanelClick(ev) {
  const tile = ev.target && typeof ev.target.closest === 'function' ? ev.target.closest('button[data-action]') : null;
  if (!tile) return;
  const action = tile.dataset.action;
  if (action === 'solve') enterSolve();
  else if (action === 'notes') enterIdeas({ from: 'home' });
}

/* ---------- 아이디어 → 연관 문제 점프 (4단계) ---------- */

function problemLabelForCur(cur) {
  if (!cur) return '';
  const subj = subjectLabelOf(cur.subjectId);
  const num = cur.problem && cur.problem.number != null ? `${cur.problem.number}번` : '번호 없음';
  return cur.catName ? `${subj} · ${cur.catName} · ${num}` : `${subj} · ${num}`;
}

async function openWriteIdeaForCurrent() {
  const cur = activeCur();
  if (!cur) return;
  await Ideas.openComposeForProblem({
    problemId: cur.problemId,
    subjectId: cur.subjectId,
    label: problemLabelForCur(cur),
  });
}

async function openLinkIdeaForCurrent() {
  const cur = activeCur();
  if (!cur) return;
  await Ideas.openLinkForProblem({
    problemId: cur.problemId,
    subjectId: cur.subjectId,
    label: problemLabelForCur(cur),
  });
}

function ensureSubjectState(subjectId) {
  if (!U.subjects[subjectId]) U.subjects[subjectId] = newSubjectState();
  return U.subjects[subjectId];
}

/**
 * 아이디어 상세의 연관 문제 칩 → 그 문제 화면으로 점프.
 * 풀이 진행 기록은 건드리지 않는다(진행 기록을 쓰는 곳은 같은 문제로 돌아가 [제출]했을 때뿐).
 */
function jumpToProblem(problemId, meta, ideaId) {
  if (!problemId) return;
  const subjectId =
    meta && meta.subject && SUBJECTS.some((s) => s.id === meta.subject) ? meta.subject : U.subjectId;
  const categoryId = meta && meta.categoryId ? String(meta.categoryId) : '';
  if (U.lightbox.open) closeLightbox();
  U.returnFrom = { view: 'ideas', ideaId: ideaId || null };
  U.view = 'solve';
  U.pendingJump = { subjectId, categoryId, problemId: String(problemId) };
  if (subjectId !== U.subjectId && U.hooks && typeof U.hooks.selectSubject === 'function') {
    // 과목 탭을 바꾸면 app.render → onUserViewChange 가 pendingJump 를 이어서 실행한다
    U.hooks.selectSubject(subjectId);
    return;
  }
  runPendingJump();
}

async function runPendingJump() {
  const pj = U.pendingJump;
  if (!pj) return;
  U.pendingJump = null;
  const { subjectId, categoryId, problemId } = pj;
  const st = ensureSubjectState(subjectId);
  const token = ++st.token;

  if (!st.cats || !st.problemsByCat[categoryId]) {
    st.status = 'loading';
    st.error = '';
    st.cur = null;
    if (isActiveSubject(subjectId)) render();
  }

  try {
    const db = ensureDb();
    if (!st.cats) {
      const cats = await db.listCategories(subjectId);
      if (st.token !== token) return;
      st.cats = Array.isArray(cats) ? cats : [];
    }
    let probs = st.problemsByCat[categoryId];
    if (!probs) {
      probs = await db.listProblems(categoryId);
      if (st.token !== token) return;
      st.problemsByCat[categoryId] = Array.isArray(probs) ? probs : [];
    }
    if (st.token !== token) return;
    if (!isActiveSubject(subjectId)) return; // 그 사이 다른 화면으로 갔으면 그만둔다

    const ok = openProblem(subjectId, categoryId, problemId);
    if (!ok) {
      U.hooks.showToast('연결된 문제를 찾을 수 없어요. 문제가 지워졌거나 옮겨졌을 수 있어요.');
      st.status = 'idle';
      initSubject(subjectId);
    }
  } catch (err) {
    if (st.token !== token) return;
    st.status = 'error';
    st.error = describeLoadError(err);
    if (isActiveSubject(subjectId)) render();
  }
}

function handleHintClick() {
  const cur = activeCur();
  if (!cur) return;
  if (cur.hintsShown < cur.hints.length) {
    cur.hintsShown += 1;
    renderIfActive(U.subjectId);
  }
}

function onChoicesClick(ev) {
  const btn = ev.target && typeof ev.target.closest === 'function' ? ev.target.closest('button.solve-choice') : null;
  if (!btn) return;
  const cur = activeCur();
  if (!cur || cur.phase !== 'answering' || cur.mode !== 'choice') return;
  const i = Number(btn.dataset.index);
  if (!Number.isInteger(i) || i < 0 || i >= getChoices(cur.problem).length) return;
  cur.selectedIndex = i;
  renderIfActive(U.subjectId);
}

function onInputChanged() {
  const cur = activeCur();
  if (!cur || cur.phase !== 'answering' || cur.mode === 'choice') return;
  cur.inputText = D.solveInput.value;
  const has = String(cur.inputText || '').trim() !== '';
  D.solveSubmitBtn.disabled = !has;
}

function onInputKeydown(ev) {
  if (!ev || ev.key !== 'Enter') return;
  if (ev.isComposing) return; // 한글 조합 중 Enter는 무시
  ev.preventDefault();
  submitCurrent();
}

function onDocumentKeydown(ev) {
  const key = ev && ev.key;
  if (U.lightbox.open) {
    if (key === 'Escape') {
      ev.preventDefault();
      closeLightbox();
      return;
    }
    if (key === 'ArrowLeft') {
      ev.preventDefault();
      moveLightbox(-1);
      return;
    }
    if (key === 'ArrowRight') {
      ev.preventDefault();
      moveLightbox(1);
    }
    return;
  }
  if (key === 'Escape' && U.confirmResolve) {
    ev.preventDefault();
    closeConfirm(false);
  }
}

/* ======================================================================
   화면 전환 훅 · 초기화
   ====================================================================== */

function initUserPanel(hooks) {
  U.hooks = hooks;
  if (U.mounted) return;
  U.mounted = true;

  D.userPanel = $id('user-panel');
  D.previewBar = $id('preview-bar');
  D.previewExitBtn = $id('preview-exit-btn');
  D.userHome = $id('user-home');
  D.solveRoot = $id('solve-root');

  D.solveLoading = $id('solve-loading');
  D.solveError = $id('solve-error');
  D.solveErrorText = $id('solve-error-text');
  D.solveRetryBtn = $id('solve-retry-btn');
  D.solveErrorBackBtn = $id('solve-error-back-btn');
  D.solveEmpty = $id('solve-empty');
  D.solveEmptyText = $id('solve-empty-text');
  D.solveEmptyBackBtn = $id('solve-empty-back-btn');

  D.solveProblem = $id('solve-problem');
  D.solveBackBtn = $id('solve-back-btn');
  D.solveTitle = $id('solve-title');
  D.solveSub = $id('solve-sub');
  D.solvePhotoWrap = $id('solve-photo-wrap');
  D.solvePhotoFirst = $id('solve-photo-first');
  D.solvePhotoMore = $id('solve-photo-more');
  D.solveNoPhoto = $id('solve-no-photo');
  D.solveHints = $id('solve-hints');
  D.solveHintList = $id('solve-hint-list');
  D.solveHintBtn = $id('solve-hint-btn');
  D.solveChoices = $id('solve-choices');
  D.solveInputRow = $id('solve-input-row');
  D.solveInput = $id('solve-input');
  D.solveGradeBusy = $id('solve-grade-busy');
  D.solveGradeError = $id('solve-grade-error');
  D.solveSubmitBtn = $id('solve-submit-btn');
  D.solveRetryGradeBtn = $id('solve-retry-grade-btn');
  D.solveRevealBtn = $id('solve-reveal-btn');
  D.solveResult = $id('solve-result');
  D.solveResultTitle = $id('solve-result-title');
  D.solveResultReason = $id('solve-result-reason');
  // 5단계: 핵심 아이디어 추천
  D.solveSuggest = $id('solve-suggest');
  D.solveSuggestToggle = $id('solve-suggest-toggle-btn');
  D.solveSuggestNote = $id('solve-suggest-note');
  D.solveSuggestBtn = $id('solve-suggest-btn');
  D.solveSuggestBusy = $id('solve-suggest-busy');
  D.solveSuggestError = $id('solve-suggest-error');
  D.solveSuggestRetry = $id('solve-suggest-retry-btn');
  D.solveSuggestList = $id('solve-suggest-list');
  D.solveSuggestFoot = $id('solve-suggest-foot');
  D.solveSuggestAgain = $id('solve-suggest-again-btn');
  D.solveReveal = $id('solve-reveal');
  D.solveAnswerValue = $id('solve-answer-value');
  D.solveSolution = $id('solve-solution');
  D.solveIdeaBtn = $id('solve-idea-btn');
  D.solveIdeaState = $id('solve-idea-state');
  D.solveIdeaRetryBtn = $id('solve-idea-retry-btn');
  D.solveIdeaLinked = $id('solve-idea-linked');
  D.solveIdeaLinkBtn = $id('solve-idea-link-btn');
  D.solveNotesBtn = $id('solve-notes-btn');
  D.ideasRoot = $id('ideas-root');
  D.solveNextBtn = $id('solve-next-btn');

  D.solveDone = $id('solve-done');
  D.solveDoneTitle = $id('solve-done-title');
  D.solveDoneText = $id('solve-done-text');
  D.summaryCorrect = $id('summary-correct');
  D.summaryIncorrect = $id('summary-incorrect');
  D.summaryRevealed = $id('summary-revealed');
  D.summaryNone = $id('summary-none');
  D.solveRetryWrongBtn = $id('solve-retry-wrong-btn');
  D.solveRestartBtn = $id('solve-restart-btn');
  D.solveDoneBackBtn = $id('solve-done-back-btn');

  D.lightbox = $id('lightbox');
  D.lightboxBackdrop = $id('lightbox-backdrop');
  D.lightboxStage = $id('lightbox-stage');
  D.lightboxImg = $id('lightbox-img');
  D.lightboxClose = $id('lightbox-close');
  D.lightboxPrev = $id('lightbox-prev');
  D.lightboxNext = $id('lightbox-next');
  D.lightboxCount = $id('lightbox-count');

  D.confirmLayer = $id('user-confirm-layer');
  D.confirmBackdrop = $id('user-confirm-backdrop');
  D.confirmTitle = $id('user-confirm-title');
  D.confirmMessage = $id('user-confirm-message');
  D.confirmCancel = $id('user-confirm-cancel');
  D.confirmOk = $id('user-confirm-ok');

  /* --- 사용자 화면 --- */
  D.userPanel.addEventListener('click', onUserPanelClick);
  D.previewExitBtn.addEventListener('click', () => {
    if (U.hooks && typeof U.hooks.exitPreview === 'function') U.hooks.exitPreview();
  });

  /* --- 문제풀기 --- */
  D.solveBackBtn.addEventListener('click', handleSolveBack);
  D.solveRetryBtn.addEventListener('click', retryActiveLoad);
  D.solveErrorBackBtn.addEventListener('click', goHome);
  D.solveEmptyBackBtn.addEventListener('click', goHome);
  D.solveHintBtn.addEventListener('click', handleHintClick);
  D.solveChoices.addEventListener('click', onChoicesClick);
  D.solveInput.addEventListener('input', onInputChanged);
  D.solveInput.addEventListener('keydown', onInputKeydown);
  D.solveSubmitBtn.addEventListener('click', submitCurrent);
  D.solveRetryGradeBtn.addEventListener('click', retryGrade);
  D.solveRevealBtn.addEventListener('click', handleReveal);
  D.solveNextBtn.addEventListener('click', handleNext);
  // 5단계: 핵심 아이디어 추천 버튼(누를 때만 호출)
  D.solveSuggestBtn.addEventListener('click', () => requestSuggestions());
  D.solveSuggestRetry.addEventListener('click', () => requestSuggestions());
  D.solveSuggestAgain.addEventListener('click', () => requestSuggestions());
  D.solveSuggestToggle.addEventListener('click', toggleSuggestCollapsed);
  D.solveSuggestList.addEventListener('click', onSuggestListClick);
  D.solveIdeaBtn.addEventListener('click', openWriteIdeaForCurrent);
  D.solveIdeaLinkBtn.addEventListener('click', openLinkIdeaForCurrent);
  D.solveNotesBtn.addEventListener('click', () => enterIdeas({ from: 'solve' }));
  D.solveIdeaLinked.addEventListener('click', (ev) => {
    const card =
      ev.target && typeof ev.target.closest === 'function'
        ? ev.target.closest('button.solve-idea-card')
        : null;
    if (!card) return;
    if (Ideas && typeof Ideas.openIdeaDetail === 'function') Ideas.openIdeaDetail(card.dataset.ideaId);
  });
  D.solveIdeaRetryBtn.addEventListener('click', () => {
    const uid = currentUid();
    if (!uid) return;
    Ideas.ensureLoaded(uid, true).catch(() => {
      /* 오류는 상태로 다시 그린다 */
    });
  });
  D.solvePhotoWrap.addEventListener('click', () => {
    const cur = activeCur();
    if (cur) openLightbox(cur.images, 0);
  });
  D.solvePhotoMore.addEventListener('click', (ev) => {
    const btn = ev.target && typeof ev.target.closest === 'function' ? ev.target.closest('button[data-index]') : null;
    if (!btn) return;
    const cur = activeCur();
    if (cur) openLightbox(cur.images, Number(btn.dataset.index) || 0);
  });
  D.solveRetryWrongBtn.addEventListener('click', () => startRetry(U.subjectId));
  D.solveRestartBtn.addEventListener('click', () => restartSubject(U.subjectId));
  D.solveDoneBackBtn.addEventListener('click', goHome);

  /* --- 라이트박스 --- */
  D.lightboxClose.addEventListener('click', closeLightbox);
  D.lightboxBackdrop.addEventListener('click', closeLightbox);
  D.lightboxStage.addEventListener('click', (ev) => {
    if (ev.target === D.lightboxStage) closeLightbox();
  });
  D.lightboxImg.addEventListener('click', toggleLightboxZoom);
  D.lightboxPrev.addEventListener('click', () => moveLightbox(-1));
  D.lightboxNext.addEventListener('click', () => moveLightbox(1));

  /* --- 확인 대화상자 --- */
  D.confirmOk.addEventListener('click', () => closeConfirm(true));
  D.confirmCancel.addEventListener('click', () => closeConfirm(false));
  D.confirmBackdrop.addEventListener('click', () => closeConfirm(false));

  document.addEventListener('keydown', onDocumentKeydown);

  /* --- 4단계: 아이디어 노트 모듈 연결 --- */
  if (Ideas && typeof Ideas.initIdeas === 'function') {
    Ideas.initIdeas({
      getFirebase: () => (U.hooks ? U.hooks.getFirebase() : null),
      showToast: (msg) => U.hooks.showToast(msg),
      confirm: (opts) => confirmDialog(opts),
      jumpToProblem,
      exitIdeas,
      goSolve: goSolveFromIdeas,
      onIdeasChanged: () => {
        if (!U.mounted || !U.visible) return;
        if (U.view === 'solve') render();
      },
    });
  }
}

/**
 * app.js 의 render() 에서 화면이 바뀔 때마다 부른다.
 * visible: 사용자 화면이 지금 보이는지(관리자 미리보기 포함), subjectId: 현재 과목
 * ctx: { uid, email, isPreview }
 */
function onUserViewChange(visible, subjectId, ctx) {
  if (!U.mounted) return;
  const safeCtx = {
    uid: ctx && ctx.uid ? String(ctx.uid) : '',
    email: ctx && ctx.email ? String(ctx.email) : '',
    isPreview: !!(ctx && ctx.isPreview),
  };
  const subj = subjectId || '';
  const key = `${visible ? 1 : 0}|${subj}|${safeCtx.uid}|${safeCtx.email}|${safeCtx.isPreview ? 1 : 0}`;
  if (key === U.lastArgs) return;
  U.lastArgs = key;

  // 다른 계정(또는 로그아웃)이면 이전 화면 상태·진행 기록 캐시를 모두 버린다
  if (safeCtx.uid !== U.uid) resetForUser(safeCtx.uid);
  U.ctx = safeCtx;

  if (!visible) {
    U.visible = false;
    closeLightbox();
    closeConfirm(false);
    if (Ideas && typeof Ideas.closeAll === 'function') Ideas.closeAll();
    return;
  }

  const wasVisible = U.visible;
  U.visible = true;
  const subjectChanged = subj !== U.subjectId;
  U.subjectId = subj;

  if (U.view === 'solve' && U.pendingJump && U.pendingJump.subjectId === subj) {
    runPendingJump();
    return;
  }

  if (U.view === 'solve') {
    const st = U.subjects[subj];
    if ((!wasVisible || subjectChanged || !st) && (!st || st.status === 'idle')) {
      initSubject(subj);
      return; // initSubject 가 loading 렌더까지 한다
    }
  }
  render();
}

export {
  initUserPanel,
  onUserViewChange,
  normalizeAnswer,
  isObjectiveProblem,
  statusOf,
};
