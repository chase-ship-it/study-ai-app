/* ==========================================================================
   ideas.js — 공부방 4단계: 사용자(동생) 아이디어 노트

   - 화면: 과목 탭과 연동(과목별로 아이디어 노트가 바뀜) · 세부 카테고리 칩(전체 + 직접 만든 것)
     · 검색 한 줄 · 아이디어 카드 목록(글 앞부분 + 세부 카테고리 + 연관 문제 배지) · 빈/로딩/오류 상태
   - 아이디어 상세 시트: 전체 글(KaTeX) · 세부 카테고리 · 연관 문제 칩 → 그 문제로 점프
     [글 고치기] · [연관 문제 빼기] · [삭제](확인)
   - 아이디어 쓰기/고치기 시트: 세부 카테고리 고르기(그 자리에서 '+'로 새 카테고리) + 여러 줄 글
     문제 화면에서 열면 problemIds에 그 문제가 자동으로 들어간다.
     5단계: user.js 의 추천 아이디어 [노트에 저장]이 text(제목+본문)를 미리 채워 openComposeForProblem 을 부른다.
   - 기존 아이디어에 문제 연결 시트: 과목/전체 과목 목록 + 검색 → 고르면 problemIds에 문제 id 추가
     (이미 연결돼 있으면 '이미 연결됨' 표시·비활성)
   - 데이터 (규칙 변경 없음 — users/{uid} 하위는 본인 쓰기·본인/관리자 읽기):
       apps/studyApp/users/{uid}/ideaCategories/{id}  { subject, name, order, createdAt }
       apps/studyApp/users/{uid}/ideas/{ideaId}       { subject, categoryId(없으면 ''), text, problemIds[], createdAt, updatedAt }
   - 아이디어는 과목 단위로 한 번에 읽어 두고(수십~수백 개 규모) 화면에서 거른다.
     연관 문제 배지에 필요한 문제 정보(과목·카테고리·번호)는 연관된 문제 id만 getDoc으로 읽어 캐시한다.
   - user.js 가 initIdeas(hooks) 와 onIdeasViewChange(visible, subjectId, ctx) 를 부른다.
     hooks = { getFirebase, showToast, confirm(opts)->Promise<boolean>, jumpToProblem(problemId, meta, ideaId),
               onIdeasChanged, exitIdeas, goSolve }
   ========================================================================== */

import { SUBJECTS, STORAGE_KEYS } from './config.js?v=10';
import { createStudyDb, firestoreErrorCode } from './study-db.js?v=10';

const $id = (id) => document.getElementById(id);

const ALL = 'all';
const NONE = '__none__';
const MAX_IDEA_LEN = 20000;
const MAX_CAT_NAME = 30;
const MAX_CARD_BADGES = 3;

/* ---------- 상태 ---------- */

const I = {
  hooks: null,
  mounted: false,
  db: null,

  visible: false,
  subjectId: '',
  ctx: { uid: '', email: '', isPreview: false },
  lastViewArgs: '',

  loadedFor: '',
  loaded: false,
  loading: false,
  loadError: '',
  loadPromise: null,

  ideas: [], // 전체 아이디어(모든 과목)
  cats: [], // 내 세부 카테고리(모든 과목)

  selected: {}, // subjectId -> 세부 카테고리 id | 'all'
  search: {}, // subjectId -> 검색어

  meta: {}, // problemId -> { id, subject, categoryId, number } | null(없음) | 'failed'
  metaLoading: {}, // problemId -> true
  catNames: {}, // subjectId -> { categoryId: name }  (연관 문제 검색에 쓰는 카테고리 이름)
  catNamesLoading: {},

  catForm: { open: false, mode: 'add', busy: false, error: '' },

  detail: { ideaId: null },
  compose: null,
  link: null,

  renderQueued: false,
};

/** DOM 참조 (initIdeas 에서 채움) */
const D = {};

/* ==========================================================================
   순수 로직 (단위 확인용으로 export)
   ========================================================================== */

/** 이름 정규화 — 공백을 하나로 접고 앞뒤를 자른다 */
export function normalizeName(raw) {
  return String(raw == null ? '' : raw).replace(/\s+/g, ' ').trim();
}

export function sameName(a, b) {
  return normalizeName(a).toLowerCase() === normalizeName(b).toLowerCase();
}

/** 최신 수정순(updatedAt 내림차순), 같으면 만든 순, 그래도 같으면 id 순 */
export function sortIdeas(list) {
  return (list || []).slice().sort((a, b) => {
    const ua = String((a && a.updatedAt) || '');
    const ub = String((b && b.updatedAt) || '');
    if (ua !== ub) return ua < ub ? 1 : -1;
    const ca = String((a && a.createdAt) || '');
    const cb = String((b && b.createdAt) || '');
    if (ca !== cb) return ca < cb ? 1 : -1;
    return String((a && a.id) || '').localeCompare(String((b && b.id) || ''));
  });
}

/** 카드에 보여 줄 글 앞부분 — 줄바꿈·연속 공백을 한 칸으로 접는다(말줄임은 CSS) */
export function ideaPreview(text) {
  return String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
}

/** 세부 카테고리 이름 검사 — 빈 이름·같은 과목 중복 차단 */
export function validateCategoryName(raw, catsOfSubject, excludeId) {
  const name = normalizeName(raw);
  if (!name) return { ok: false, name, error: '이름을 입력해 주세요.' };
  if (name.length > MAX_CAT_NAME) return { ok: false, name, error: '이름은 30자까지 쓸 수 있어요.' };
  const dup = (catsOfSubject || []).some(
    (c) => c && c.id !== excludeId && sameName(c.name, name),
  );
  if (dup) return { ok: false, name, error: '같은 과목에 이미 있는 이름이에요.' };
  return { ok: true, name, error: '' };
}

/** 새 세부 카테고리 order = 그 과목의 현재 최대 + 1 */
export function nextCategoryOrder(catsOfSubject) {
  return (
    (catsOfSubject || []).reduce((m, c) => Math.max(m, Number(c && c.order) || 0), 0) + 1
  );
}

/** 연관 문제 id 추가(이미 있으면 changed:false) */
export function addProblemLink(problemIds, problemId) {
  const list = Array.isArray(problemIds)
    ? problemIds.filter((x) => typeof x === 'string' && x)
    : [];
  if (!problemId || typeof problemId !== 'string') return { changed: false, problemIds: list };
  if (list.includes(problemId)) return { changed: false, problemIds: list };
  return { changed: true, problemIds: list.concat([problemId]) };
}

/** 연관 문제 id 빼기 */
export function removeProblemLink(problemIds, problemId) {
  const list = Array.isArray(problemIds)
    ? problemIds.filter((x) => typeof x === 'string' && x)
    : [];
  const next = list.filter((x) => x !== problemId);
  return { changed: next.length !== list.length, problemIds: next };
}

/**
 * 목록 필터 — 과목(subjectId) · 세부 카테고리(categoryId: 'all' 이면 전체) ·
 * 검색어(글 내용 · 세부 카테고리 이름 · 연관 문제 라벨들의 조합)로 거르고 최신 수정순 정렬.
 * 검색어는 공백으로 나눈 낱말이 모두 들어 있어야 맞는다.
 */
export function filterIdeas(ideas, opts) {
  const o = opts || {};
  const subjectId = o.subjectId || '';
  const categoryId = o.categoryId || ALL;
  const query = String(o.query == null ? '' : o.query).trim().toLowerCase();
  const tokens = query ? query.split(/\s+/).filter(Boolean) : [];
  const categoryNameOf = typeof o.categoryNameOf === 'function' ? o.categoryNameOf : () => '';
  const problemLabelsOf = typeof o.problemLabelsOf === 'function' ? o.problemLabelsOf : () => [];
  const out = [];
  for (const idea of ideas || []) {
    if (!idea) continue;
    if (subjectId && idea.subject !== subjectId) continue;
    if (categoryId && categoryId !== ALL && String(idea.categoryId || '') !== categoryId) continue;
    if (tokens.length) {
      const parts = [String(idea.text || ''), String(categoryNameOf(idea) || '')];
      const labels = problemLabelsOf(idea);
      if (Array.isArray(labels)) {
        for (const label of labels) parts.push(String(label == null ? '' : label));
      }
      const hay = parts.join(' ').toLowerCase();
      let ok = true;
      for (const token of tokens) {
        if (!hay.includes(token)) {
          ok = false;
          break;
        }
      }
      if (!ok) continue;
    }
    out.push(idea);
  }
  return sortIdeas(out);
}

/* ==========================================================================
   작은 도우미
   ========================================================================== */

function mk(tag, attrs, ...children) {
  const el = document.createElement(tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'text') el.textContent = v;
      else if (k === 'value') el.value = String(v);
      else if (k === 'disabled') el.disabled = !!v;
      else if (k === 'dataset') Object.assign(el.dataset, v);
      else if (v === true) el.setAttribute(k, '');
      else el.setAttribute(k, String(v));
    }
  }
  for (const c of flattenNodes(children)) {
    if (c == null || c === false) continue;
    el.append(c.nodeType ? c : document.createTextNode(String(c)));
  }
  return el;
}

function flattenNodes(list, out) {
  const acc = out || [];
  for (const c of list) {
    if (Array.isArray(c)) flattenNodes(c, acc);
    else acc.push(c);
  }
  return acc;
}

function subjectLabelOf(id) {
  const found = SUBJECTS.find((s) => s.id === id);
  return found ? found.label : String(id || '');
}

function autosize(el) {
  if (!el || !el.style) return;
  el.style.height = 'auto';
  const max = 420;
  const scrollH = Number(el.scrollHeight) || 0;
  const next = Math.min(scrollH + 2, max);
  el.style.height = `${next}px`;
  el.style.overflowY = scrollH > max ? 'auto' : 'hidden';
}

function formatDate(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (!d || typeof d.getTime !== 'function' || Number.isNaN(d.getTime())) return '';
  const y = d.getFullYear();
  const m = d.getMonth() + 1;
  const day = d.getDate();
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${y}. ${m}. ${day}. ${hh}:${mm}`;
}

function makeErr(code) {
  const err = new Error(String(code));
  err.code = String(code);
  return err;
}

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
      /* KaTeX가 없거나 깨져도 원문이 그대로 보인다 */
    }
  }
}

function normalizeIdea(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = raw.id ? String(raw.id) : '';
  if (!id) return null;
  const createdAt = typeof raw.createdAt === 'string' ? raw.createdAt : '';
  const updatedAt = typeof raw.updatedAt === 'string' && raw.updatedAt ? raw.updatedAt : createdAt;
  return {
    id,
    subject: String(raw.subject || ''),
    categoryId: raw.categoryId == null ? '' : String(raw.categoryId),
    text: String(raw.text == null ? '' : raw.text),
    problemIds: Array.isArray(raw.problemIds)
      ? raw.problemIds.filter((x) => typeof x === 'string' && x)
      : [],
    createdAt,
    updatedAt,
  };
}

function ensureDb() {
  if (I.db) return I.db;
  const fb = I.hooks ? I.hooks.getFirebase() : null;
  if (!fb || !fb.db || !fb.fsMod) throw makeErr('no-firestore');
  I.db = createStudyDb(fb.db, fb.fsMod);
  return I.db;
}

function currentUid() {
  if (I.ctx && I.ctx.uid) return I.ctx.uid;
  const fb = I.hooks ? I.hooks.getFirebase() : null;
  return fb && fb.auth && fb.auth.currentUser && fb.auth.currentUser.uid
    ? String(fb.auth.currentUser.uid)
    : '';
}

/* ---------- 오류 문구 ---------- */

function describeLoadError(err) {
  const code = firestoreErrorCode(err);
  const raw = err && err.code ? String(err.code) : '';
  if (code === 'no-firestore') return 'Firestore를 준비하지 못했어요. 새로고침한 뒤 다시 시도해 주세요.';
  if (raw === 'no-auth') return '로그인 정보를 확인하지 못했어요. 새로고침한 뒤 다시 시도해 주세요.';
  if (code.includes('permission-denied')) return '아이디어를 불러오지 못했어요: 볼 권한이 없어요. 로그인한 계정을 확인해 주세요.';
  if (code.includes('unauthenticated')) return '아이디어를 불러오지 못했어요: 로그인이 만료됐어요. 다시 로그인해 주세요.';
  if (code.includes('unavailable')) return '아이디어를 불러오지 못했어요: 인터넷 연결을 확인해 주세요.';
  if (code.includes('failed-precondition')) return '아이디어를 불러오지 못했어요: Firestore 설정(색인)이 필요해요. 관리자에게 알려 주세요.';
  if (code.includes('resource-exhausted')) return '아이디어를 불러오지 못했어요: 요청이 너무 잦아요. 잠시 후 다시 시도해 주세요.';
  return '아이디어를 불러오지 못했어요. 잠시 후 다시 시도해 주세요.';
}

function describeSaveError(err, prefix) {
  const code = firestoreErrorCode(err);
  const p = prefix || '저장하지 못했어요';
  if (code.includes('permission-denied')) return `${p}: 권한이 없어요. 화면은 계속 쓸 수 있어요.`;
  if (code.includes('unauthenticated')) return `${p}: 로그인이 만료됐어요. 화면은 계속 쓸 수 있어요.`;
  if (code.includes('unavailable')) return `${p}: 인터넷 연결을 확인해 주세요. 화면은 계속 쓸 수 있어요.`;
  if (code.includes('resource-exhausted')) return `${p}: 글이 너무 길어요. 조금 줄여 주세요.`;
  if (code.includes('not-found')) return `${p}: 이미 지워진 항목이에요.`;
  return `${p}. 잠시 후 다시 시도해 주세요. 화면은 계속 쓸 수 있어요.`;
}

/* ==========================================================================
   불러오기 · 캐시
   ========================================================================== */

/** 지금 계정의 아이디어 로딩 상태 — { loaded, loading, error } */
function getLoadState() {
  const uid = currentUid();
  const same = !!uid && I.loadedFor === uid;
  return {
    loaded: same && !!I.loaded,
    loading: same && !!I.loading,
    error: same && !I.loaded ? I.loadError : '',
  };
}

function resetForUser() {
  I.ideas = [];
  I.cats = [];
  I.visible = false;
  I.loadedFor = '';
  I.loaded = false;
  I.loading = false;
  I.loadError = '';
  I.loadPromise = null;
  I.selected = {};
  I.search = {};
  I.catForm = { open: false, mode: 'add', busy: false, error: '' };
  I.detail = { ideaId: null };
  I.compose = null;
  I.link = null;
  I.lastViewArgs = '';
  closeAll();
}

async function ensureLoaded(uidArg, force) {
  const uid = uidArg || currentUid();
  if (!uid) {
    const err = makeErr('no-auth');
    I.loadError = describeLoadError(err);
    throw err;
  }
  if (I.loaded && I.loadedFor === uid && !force) return true;
  if (I.loading && I.loadedFor === uid && I.loadPromise) return I.loadPromise;

  I.loadedFor = uid;
  I.loading = true;
  I.loadError = '';
  if (force) I.loaded = false;
  scheduleRender();

  const p = (async () => {
    try {
      const db = ensureDb();
      const results = await Promise.all([db.getAllIdeas(uid), db.listIdeaCategories(uid)]);
      if (I.loadedFor !== uid) return false;
      const ideas = Array.isArray(results[0]) ? results[0] : [];
      const cats = Array.isArray(results[1]) ? results[1] : [];
      I.ideas = ideas.map(normalizeIdea).filter(Boolean);
      I.cats = cats
        .filter((c) => c && c.id)
        .map((c) => ({
          id: String(c.id),
          subject: String(c.subject || ''),
          name: String(c.name || ''),
          order: Number(c.order) || 0,
          createdAt: typeof c.createdAt === 'string' ? c.createdAt : '',
        }));
      // 실패했던 문제 정보는 다시 불러와 볼 기회를 준다
      for (const key of Object.keys(I.meta)) {
        if (I.meta[key] === 'failed') delete I.meta[key];
      }
      I.loaded = true;
      I.loading = false;
      I.loadError = '';
      for (const idea of I.ideas) {
        for (const pid of idea.problemIds) ensureMeta(pid);
      }
      return true;
    } catch (err) {
      if (I.loadedFor !== uid) return false;
      I.loading = false;
      I.loaded = false;
      I.loadError = describeLoadError(err);
      throw err;
    }
  })();
  I.loadPromise = p;
  try {
    return await p;
  } finally {
    if (I.loadPromise === p) I.loadPromise = null;
    scheduleRender();
  }
}

function retryLoad() {
  const uid = currentUid();
  I.loadError = '';
  ensureLoaded(uid, true).catch(() => {
    /* 오류 문구는 상태에 남아 화면에 보인다 */
  });
}

/* ---------- 연관 문제 정보 (문제 id만 골라 getDoc, 한 번만 읽어 캐시) ---------- */

function metaState(problemId) {
  if (!problemId) return 'loading';
  if (!Object.prototype.hasOwnProperty.call(I.meta, problemId)) return 'loading';
  const m = I.meta[problemId];
  if (m === null) return 'deleted';
  if (m === 'failed') return 'failed';
  return 'ok';
}

function ensureMeta(problemId) {
  if (!problemId || typeof problemId !== 'string') return;
  if (Object.prototype.hasOwnProperty.call(I.meta, problemId)) return;
  if (I.metaLoading[problemId]) return;
  I.metaLoading[problemId] = true;
  (async () => {
    try {
      const db = ensureDb();
      const m = await db.getProblemMeta(problemId);
      I.meta[problemId] = m || null;
      if (m && m.subject) {
        ensureCatNames(m.subject).then(() => scheduleRender());
      }
    } catch (err) {
      I.meta[problemId] = 'failed';
    } finally {
      delete I.metaLoading[problemId];
      scheduleRender();
    }
  })();
}

/** 한 번 실패했던 문제 정보도 다시 불러와 본다(상세 열기·연결 성공 같은 사용자 동작 때) */
function retryMeta(problemId) {
  if (problemId && I.meta[problemId] === 'failed') delete I.meta[problemId];
  ensureMeta(problemId);
}

function ensureCatNames(subjectId) {
  if (!subjectId) return Promise.resolve({});
  if (I.catNames[subjectId]) return Promise.resolve(I.catNames[subjectId]);
  if (I.catNamesLoading[subjectId]) return I.catNamesLoading[subjectId];
  const p = (async () => {
    try {
      const db = ensureDb();
      const cats = await db.listCategories(subjectId);
      const map = {};
      for (const c of cats || []) {
        if (c && c.id) map[c.id] = String(c.name || '');
      }
      I.catNames[subjectId] = map;
      return map;
    } catch (err) {
      return {};
    } finally {
      delete I.catNamesLoading[subjectId];
    }
  })();
  I.catNamesLoading[subjectId] = p;
  return p;
}

/** 카드 배지용 짧은 라벨 — '수학 3번' */
function problemBadgeLabel(problemId) {
  const st = metaState(problemId);
  if (st === 'ok') {
    const m = I.meta[problemId];
    const num = m.number != null ? ` ${m.number}번` : '';
    return `${subjectLabelOf(m.subject)}${num}`.trim();
  }
  if (st === 'deleted') return '삭제된 문제';
  return '문제';
}

/** 상세 시트용 라벨 — '수학 · 공통수학1 · 3번' */
function problemDetailLabel(problemId) {
  const st = metaState(problemId);
  if (st !== 'ok') {
    if (st === 'deleted') return '삭제된 문제';
    if (st === 'failed') return '문제 정보를 불러오지 못했어요';
    return '문제 정보를 불러오는 중…';
  }
  const m = I.meta[problemId];
  const cat = (I.catNames[m.subject] || {})[m.categoryId] || '';
  const parts = [subjectLabelOf(m.subject)];
  if (cat) parts.push(cat);
  if (m.number != null) parts.push(`${m.number}번`);
  return parts.join(' · ');
}

/** 검색에 걸리는 연관 문제 라벨들 (번호·과목·카테고리 이름) */
function problemSearchLabels(idea) {
  const out = [];
  for (const pid of (idea && idea.problemIds) || []) {
    if (metaState(pid) !== 'ok') continue;
    const m = I.meta[pid];
    const cat = (I.catNames[m.subject] || {})[m.categoryId] || '';
    out.push(`${subjectLabelOf(m.subject)} ${m.number != null ? `${m.number}번` : ''}`.trim());
    if (cat) out.push(cat);
    if (m.number != null) {
      out.push(`${m.number}번`);
      out.push(String(m.number));
    }
  }
  return out;
}

/* ---------- 세부 카테고리 · 선택 기억 ---------- */

function catsForSubject(subjectId) {
  return I.cats
    .filter((c) => c.subject === subjectId)
    .slice()
    .sort((a, b) => {
      const diff = (Number(a.order) || 0) - (Number(b.order) || 0);
      if (diff !== 0) return diff;
      return String(a.name || '').localeCompare(String(b.name || ''), 'ko');
    });
}

function countIdeasForCategory(subjectId, catId) {
  let n = 0;
  for (const it of I.ideas) {
    if (it.subject === subjectId && it.categoryId === catId) n += 1;
  }
  return n;
}

function selectedFor(subjectId) {
  const cats = catsForSubject(subjectId);
  let sel = I.selected[subjectId];
  if (sel === undefined || sel === null) {
    let stored = '';
    try {
      stored = sessionStorage.getItem(STORAGE_KEYS.ideaCategoryPrefix + subjectId) || '';
    } catch (err) {
      stored = '';
    }
    sel = stored || ALL;
  }
  if (sel !== ALL && !cats.some((c) => c.id === sel)) sel = ALL;
  I.selected[subjectId] = sel;
  return sel;
}

function setSelected(subjectId, catId) {
  I.selected[subjectId] = catId || ALL;
  try {
    sessionStorage.setItem(STORAGE_KEYS.ideaCategoryPrefix + subjectId, I.selected[subjectId]);
  } catch (err) {
    /* 저장소를 못 쓰면 메모리 상태로만 동작 */
  }
}

function searchFor(subjectId) {
  return I.search[subjectId] || '';
}

function selectedCat() {
  const subjectId = I.subjectId;
  const sel = selectedFor(subjectId);
  if (sel === ALL) return null;
  return catsForSubject(subjectId).find((c) => c.id === sel) || null;
}

function findIdea(ideaId) {
  if (!ideaId) return null;
  return I.ideas.find((it) => it.id === ideaId) || null;
}

/** 아이디어의 세부 카테고리 이름 — 없으면 '미분류' */
function ideaCategoryName(idea) {
  if (!idea || !idea.categoryId) return '미분류';
  const c = I.cats.find((k) => k.id === idea.categoryId);
  return c && c.name ? c.name : '미분류';
}

function getLinkedIdeas(problemId) {
  if (!I.loaded || !problemId) return [];
  return sortIdeas(I.ideas.filter((it) => (it.problemIds || []).includes(problemId)));
}

/* ==========================================================================
   그리기 — 아이디어 노트 화면
   ========================================================================== */

function renderAll() {
  if (I.visible) renderIdeas();
  if (I.detail && I.detail.ideaId) renderDetail();
  if (I.link) {
    renderLinkScope();
    renderLinkList();
  }
  notifyChanged();
}

function scheduleRender() {
  if (I.renderQueued) return;
  I.renderQueued = true;
  const run = () => {
    I.renderQueued = false;
    try {
      renderAll();
    } catch (err) {
      /* 그리기 오류로 앱이 멈추지 않게 */
    }
  };
  if (typeof Promise === 'function') Promise.resolve().then(run);
  else run();
}

function notifyChanged() {
  if (I.hooks && typeof I.hooks.onIdeasChanged === 'function') {
    try {
      I.hooks.onIdeasChanged();
    } catch (err) {
      /* noop */
    }
  }
}

function renderIdeas() {
  if (!I.mounted || !I.visible) return;
  const subjectId = I.subjectId;
  const st = getLoadState();

  D.ideasLoading.hidden = !(st.loading || (!st.loaded && !st.error));
  D.ideasError.hidden = !(st.error && !st.loaded);
  D.ideasContent.hidden = !st.loaded;
  if (st.error && !st.loaded) {
    D.ideasErrorText.textContent = st.error;
    return;
  }
  if (!st.loaded) return;

  const subjectIdeas = I.ideas.filter((it) => it.subject === subjectId);
  D.ideasSub.textContent = `${subjectLabelOf(subjectId)} · 아이디어 ${subjectIdeas.length}개`;

  renderCatChips();
  renderCatToolbar();
  renderCatForm();

  const q = searchFor(subjectId);
  if (D.ideasSearchInput.value !== q) D.ideasSearchInput.value = q;
  D.ideasSearchClear.hidden = !q;

  const sel = selectedFor(subjectId);
  const list = filterIdeas(I.ideas, {
    subjectId,
    categoryId: sel,
    query: q,
    categoryNameOf: ideaCategoryName,
    problemLabelsOf: problemSearchLabels,
  });

  for (const idea of list) {
    for (const pid of idea.problemIds) ensureMeta(pid);
  }

  D.ideaList.textContent = '';
  for (const idea of list) D.ideaList.append(buildIdeaCard(idea));
  D.ideasCount.textContent = list.length ? `아이디어 ${list.length}개` : '';

  const isEmpty = list.length === 0;
  D.ideasEmpty.hidden = !isEmpty;
  if (isEmpty) {
    let msg;
    let showSolve = false;
    if (!subjectIdeas.length) {
      msg = '아직 아이디어가 없어요. 문제를 풀다 떠오른 생각을 여기에 쌓아 보세요.';
      showSolve = true;
    } else if (q) {
      msg = '검색과 맞는 아이디어가 없어요.';
    } else {
      msg = '이 카테고리에는 아직 아이디어가 없어요.';
    }
    D.ideasEmptyText.textContent = msg;
    D.ideasEmptySolveBtn.hidden = !showSolve;
  }
}

function buildIdeaCard(idea) {
  const pids = idea.problemIds || [];
  const badges = [];
  for (const pid of pids.slice(0, MAX_CARD_BADGES)) {
    badges.push(mk('span', { class: 'idea-problem-badge', text: problemBadgeLabel(pid) }));
  }
  if (pids.length > MAX_CARD_BADGES) {
    badges.push(
      mk('span', { class: 'idea-problem-badge is-more', text: `+${pids.length - MAX_CARD_BADGES}` }),
    );
  }
  const top = mk('span', { class: 'idea-card-top' }, [
    mk('span', { class: 'idea-card-cat', text: ideaCategoryName(idea) }),
    badges,
  ]);
  const date = formatDate(idea.updatedAt);
  return mk(
    'button',
    { type: 'button', class: 'idea-card', dataset: { id: idea.id } },
    top,
    mk('span', { class: 'idea-card-text', text: ideaPreview(idea.text) }),
    date ? mk('span', { class: 'idea-card-date', text: date }) : null,
  );
}

function renderCatChips() {
  const subjectId = I.subjectId;
  const sel = selectedFor(subjectId);
  const subjectIdeas = I.ideas.filter((it) => it.subject === subjectId);
  D.ideasCatChips.textContent = '';

  const makeChip = (value, name, count) => {
    const active = sel === value;
    return mk(
      'button',
      {
        type: 'button',
        class: `cat-chip idea-cat-chip${active ? ' is-active' : ''}`,
        role: 'tab',
        'aria-selected': active ? 'true' : 'false',
        dataset: { cat: value },
      },
      mk('span', { class: 'cat-chip-name', text: name }),
      mk('span', { class: 'cat-badge', text: String(count) }),
    );
  };
  D.ideasCatChips.append(makeChip(ALL, '전체', subjectIdeas.length));
  for (const cat of catsForSubject(subjectId)) {
    D.ideasCatChips.append(makeChip(cat.id, cat.name, countIdeasForCategory(subjectId, cat.id)));
  }
}

function renderCatToolbar() {
  const cat = selectedCat();
  D.ideasCatToolbar.hidden = !cat;
  if (cat) D.ideasCatToolbarName.textContent = cat.name;
}

function openCatForm(mode) {
  const cat = selectedCat();
  if (mode === 'rename' && !cat) return;
  I.catForm = { open: true, mode, busy: false, error: '' };
  D.ideasCatInput.value = mode === 'rename' && cat ? cat.name : '';
  renderCatForm();
  try {
    D.ideasCatInput.focus();
    if (mode === 'rename') D.ideasCatInput.select();
  } catch (err) {
    /* noop */
  }
}

function closeCatForm() {
  if (!I.catForm.open && !I.catForm.error) return;
  I.catForm = { open: false, mode: 'add', busy: false, error: '' };
  renderCatForm();
}

function renderCatForm() {
  const f = I.catForm;
  D.ideasCatForm.hidden = !f.open;
  if (!f.open) {
    D.ideasCatError.hidden = true;
    D.ideasCatError.textContent = '';
    return;
  }
  D.ideasCatFormLabel.textContent =
    f.mode === 'rename' ? '세부 카테고리 이름 바꾸기' : '새 세부 카테고리 이름';
  D.ideasCatSubmit.textContent = f.busy ? '저장 중…' : f.mode === 'rename' ? '바꾸기' : '추가';
  D.ideasCatSubmit.disabled = !!f.busy;
  D.ideasCatCancel.disabled = !!f.busy;
  D.ideasCatInput.disabled = !!f.busy;
  D.ideasCatError.hidden = !f.error;
  D.ideasCatError.textContent = f.error || '';
}

/* ==========================================================================
   세부 카테고리 동작
   ========================================================================== */

function selectCategory(catId) {
  if (!catId) return;
  setSelected(I.subjectId, catId);
  closeCatForm();
  renderIdeas();
}

async function handleCatSubmit(ev) {
  if (ev && typeof ev.preventDefault === 'function') ev.preventDefault();
  const f = I.catForm;
  if (!f.open || f.busy) return;

  const subjectId = I.subjectId;
  const cats = catsForSubject(subjectId);
  const editing = f.mode === 'rename' ? selectedCat() : null;
  if (f.mode === 'rename' && !editing) {
    closeCatForm();
    return;
  }
  if (editing && normalizeName(D.ideasCatInput.value) === normalizeName(editing.name)) {
    closeCatForm();
    return;
  }

  const check = validateCategoryName(D.ideasCatInput.value, cats, editing ? editing.id : '');
  if (!check.ok) {
    f.error = check.error;
    renderCatForm();
    return;
  }
  const name = check.name;

  const uid = currentUid();
  if (!uid) {
    f.error = '로그인 정보를 확인하지 못했어요. 새로고침한 뒤 다시 시도해 주세요.';
    renderCatForm();
    return;
  }

  f.busy = true;
  f.error = '';
  renderCatForm();

  try {
    const db = ensureDb();
    if (editing) {
      await db.renameIdeaCategory(uid, editing.id, name);
      editing.name = name;
      I.catForm = { open: false, mode: 'add', busy: false, error: '' };
      renderAll();
      I.hooks.showToast('이름을 바꿨어요');
    } else {
      const order = nextCategoryOrder(cats);
      const newId = await db.addIdeaCategory(uid, subjectId, name, cats);
      I.cats.push({
        id: String(newId),
        subject: subjectId,
        name,
        order,
        createdAt: new Date().toISOString(),
      });
      I.catForm = { open: false, mode: 'add', busy: false, error: '' };
      if (I.subjectId === subjectId) setSelected(subjectId, String(newId));
      renderAll();
    }
  } catch (err) {
    if (I.catForm === f) {
      I.catForm.busy = false;
      I.catForm.error = describeSaveError(
        err,
        f.mode === 'rename' ? '이름을 바꾸지 못했어요' : '카테고리를 추가하지 못했어요',
      );
      renderCatForm();
    }
  }
}

async function handleCatDelete() {
  const subjectId = I.subjectId;
  const cats = catsForSubject(subjectId);
  const id = selectedFor(subjectId);
  if (id === ALL) return;
  const cat = cats.find((c) => c.id === id);
  if (!cat) return;

  const affected = I.ideas.filter((it) => it.subject === subjectId && it.categoryId === id);
  const n = affected.length;
  const message =
    n > 0
      ? `아이디어 ${n}개가 있어요. 지워도 아이디어는 남고 카테고리만 풀려요. (그 아이디어는 '미분류'로 바뀌어요)`
      : `'${cat.name}' 세부 카테고리를 삭제할까요?`;
  const ok = await I.hooks.confirm({
    title: '세부 카테고리 삭제',
    message,
    okLabel: '삭제',
    cancelLabel: '취소',
    danger: true,
  });
  if (!ok) return;

  const uid = currentUid();
  if (!uid) {
    I.hooks.showToast('로그인 정보를 확인하지 못해 삭제하지 못했어요.');
    return;
  }
  try {
    await ensureDb().deleteIdeaCategory(
      uid,
      id,
      affected.map((it) => it.id),
    );
    for (const it of affected) it.categoryId = '';
    I.cats = I.cats.filter((c) => c.id !== id);
    if (I.subjectId === subjectId) setSelected(subjectId, ALL);
    closeCatForm();
    I.hooks.showToast('세부 카테고리를 삭제했어요');
    renderAll();
  } catch (err) {
    I.hooks.showToast(describeSaveError(err, '세부 카테고리를 삭제하지 못했어요'));
  }
}

/* ==========================================================================
   상세 시트
   ========================================================================== */

function syncSheetClass() {
  const any =
    (D.detailLayer && !D.detailLayer.hidden) ||
    (D.composeLayer && !D.composeLayer.hidden) ||
    (D.linkLayer && !D.linkLayer.hidden);
  document.body.classList.toggle('sheet-open', !!any);
}

function openIdeaDetail(ideaId) {
  if (!ideaId) return;
  const idea = findIdea(ideaId);
  if (!idea) {
    if (!getLoadState().loaded) {
      ensureLoaded(currentUid())
        .then(() => {
          if (findIdea(ideaId)) openIdeaDetail(ideaId);
        })
        .catch(() => {
          /* 로딩 오류는 화면 상태로 보인다 */
        });
      return;
    }
    if (I.hooks) I.hooks.showToast('아이디어를 찾을 수 없어요.');
    return;
  }
  I.detail = { ideaId };
  for (const pid of idea.problemIds) retryMeta(pid);
  renderDetail();
  D.detailLayer.hidden = false;
  syncSheetClass();
  try {
    D.detailClose.focus();
  } catch (err) {
    /* noop */
  }
}

function closeDetail() {
  I.detail = { ideaId: null };
  if (D.detailLayer) {
    D.detailLayer.hidden = true;
    syncSheetClass();
  }
}

function renderDetail() {
  if (!I.detail || !I.detail.ideaId) return;
  const idea = findIdea(I.detail.ideaId);
  if (!idea) {
    closeDetail();
    return;
  }
  D.detailCat.textContent = ideaCategoryName(idea);
  const dt = formatDate(idea.updatedAt);
  D.detailDate.textContent = dt ? `고친 날 ${dt}` : '';
  D.detailText.textContent = idea.text;
  renderMath(D.detailText);

  D.detailProblems.textContent = '';
  const pids = idea.problemIds || [];
  D.detailProblemsEmpty.hidden = pids.length > 0;
  for (const pid of pids) {
    ensureMeta(pid);
    const st = metaState(pid);
    const chip = mk(
      'button',
      {
        type: 'button',
        class: 'idea-problem-chip',
        dataset: { pid },
        disabled: st === 'deleted',
        'aria-label':
          st === 'deleted' ? '삭제된 문제예요' : `${problemDetailLabel(pid)} 문제로 이동`,
      },
      mk('span', { class: 'idea-problem-chip-text', text: problemDetailLabel(pid) }),
      mk('span', {
        class: 'idea-problem-chip-arrow',
        'aria-hidden': 'true',
        text: st === 'deleted' ? '' : '→',
      }),
    );
    const rm = mk('button', {
      type: 'button',
      class: 'idea-unlink-btn',
      dataset: { pid },
      'aria-label': `${problemDetailLabel(pid)} 연결 빼기`,
      text: '빼기',
    });
    D.detailProblems.append(mk('div', { class: 'idea-problem-row' }, chip, rm));
  }
}

async function handleDetailEdit() {
  const idea = I.detail && I.detail.ideaId ? findIdea(I.detail.ideaId) : null;
  if (!idea) return;
  const ideaId = idea.id;
  closeDetail();
  openCompose({
    mode: 'edit',
    ideaId,
    subjectId: idea.subject,
    categoryId: idea.categoryId || '',
    text: idea.text,
    problemId: null,
    problemLabel: '',
    returnToDetail: ideaId,
  });
}

async function handleDetailDelete() {
  const ideaId = I.detail && I.detail.ideaId ? I.detail.ideaId : '';
  const idea = findIdea(ideaId);
  if (!idea) return;
  const ok = await I.hooks.confirm({
    title: '아이디어 삭제',
    message: '이 아이디어를 삭제할까요? 삭제한 내용은 되돌릴 수 없어요.',
    okLabel: '삭제',
    cancelLabel: '취소',
    danger: true,
  });
  if (!ok) return;
  const uid = currentUid();
  if (!uid) {
    I.hooks.showToast('로그인 정보를 확인하지 못해 삭제하지 못했어요.');
    return;
  }
  try {
    await ensureDb().deleteIdea(uid, idea.id);
    I.ideas = I.ideas.filter((it) => it.id !== idea.id);
    closeDetail();
    I.hooks.showToast('아이디어를 삭제했어요');
    renderAll();
  } catch (err) {
    I.hooks.showToast(describeSaveError(err, '아이디어를 삭제하지 못했어요'));
  }
}

async function unlinkProblemFromDetail(problemId) {
  const idea = I.detail && I.detail.ideaId ? findIdea(I.detail.ideaId) : null;
  if (!idea || !problemId) return;
  const res = removeProblemLink(idea.problemIds, problemId);
  if (!res.changed) return;
  const uid = currentUid();
  if (!uid) {
    I.hooks.showToast('로그인 정보를 확인하지 못해 연결을 바꾸지 못했어요.');
    return;
  }
  const now = new Date().toISOString();
  try {
    await ensureDb().updateIdea(uid, idea.id, { problemIds: res.problemIds, updatedAt: now });
    idea.problemIds = res.problemIds;
    idea.updatedAt = now;
    I.hooks.showToast('연결된 문제를 뺐어요');
    renderAll();
  } catch (err) {
    I.hooks.showToast(describeSaveError(err, '연결을 빼지 못했어요'));
  }
}

async function handleIdeaProblemJump(problemId) {
  if (!problemId) return;
  const ideaId = I.detail && I.detail.ideaId ? I.detail.ideaId : null;
  if (I.meta[problemId] === null) {
    I.hooks.showToast('이 문제는 지워졌어요. [빼기]로 연결을 정리할 수 있어요.');
    return;
  }
  let meta = I.meta[problemId] && typeof I.meta[problemId] === 'object' ? I.meta[problemId] : null;
  if (!meta) {
    try {
      const db = ensureDb();
      const m = await db.getProblemMeta(problemId);
      I.meta[problemId] = m || null;
      if (!m) {
        I.hooks.showToast('이 문제는 지워졌어요. [빼기]로 연결을 정리할 수 있어요.');
        renderAll();
        return;
      }
      meta = m;
      if (m.subject) ensureCatNames(m.subject).then(() => scheduleRender());
    } catch (err) {
      I.meta[problemId] = 'failed';
      I.hooks.showToast('문제 정보를 불러오지 못했어요. 잠시 후 다시 시도해 주세요.');
      return;
    }
  }
  closeDetail();
  if (I.hooks && typeof I.hooks.jumpToProblem === 'function') {
    I.hooks.jumpToProblem(problemId, meta, ideaId);
  }
}

/* ==========================================================================
   쓰기 / 고치기 시트
   ========================================================================== */

function composeFingerprint(c) {
  return JSON.stringify({ categoryId: c.categoryId || '', text: String(c.text || '') });
}

function syncComposeFromDom() {
  const c = I.compose;
  if (!c) return;
  c.text = D.composeText.value;
}

function isComposeDirty() {
  const c = I.compose;
  if (!c) return false;
  syncComposeFromDom();
  return composeFingerprint(c) !== c.baseline;
}

function showComposeError(msg) {
  if (!I.compose) return;
  I.compose.error = msg || '';
  D.composeError.hidden = !msg;
  D.composeError.textContent = msg || '';
}

function openCompose(opts) {
  const o = opts || {};
  const c = {
    mode: o.mode === 'edit' ? 'edit' : 'create',
    ideaId: o.ideaId || null,
    subjectId: o.subjectId || I.subjectId,
    categoryId: o.categoryId || '',
    text: String(o.text == null ? '' : o.text),
    problemId: o.problemId || null,
    problemLabel: o.problemLabel || '',
    returnToDetail: o.returnToDetail || null,
    busy: false,
    error: '',
    catForm: { open: false, busy: false, error: '' },
  };
  c.baseline = composeFingerprint(c);
  I.compose = c;

  D.composeTitle.textContent =
    c.mode === 'edit' ? '아이디어 고치기' : c.problemId ? '이 문제에 아이디어 쓰기' : '새 아이디어';
  const showCtx = !!c.problemLabel;
  D.composeContext.hidden = !showCtx;
  D.composeContext.textContent = showCtx ? `연결 문제: ${c.problemLabel}` : '';
  D.composeText.value = c.text;
  D.composeText.disabled = false;
  D.composeError.hidden = true;
  D.composeError.textContent = '';
  D.composeCatInput.value = '';
  D.composeCatFormError.textContent = '';
  D.composeCatFormError.hidden = true;
  D.composeSaveBtn.disabled = false;
  D.composeSaveBtn.textContent = '저장';
  D.composeCancel.disabled = false;
  D.composeClose.disabled = false;

  renderComposeCats();
  renderComposeCatForm();
  D.composeLayer.hidden = false;
  syncSheetClass();
  autosize(D.composeText);
  try {
    D.composeCard.focus({ preventScroll: true });
  } catch (err) {
    /* noop */
  }
}

function closeComposeForce() {
  I.compose = null;
  if (D.composeLayer) D.composeLayer.hidden = true;
  if (D.composeText) D.composeText.value = '';
  if (D.composeCatForm) D.composeCatForm.hidden = true;
  if (D.composeError) {
    D.composeError.hidden = true;
    D.composeError.textContent = '';
  }
  syncSheetClass();
}

function requestCloseCompose() {
  const c = I.compose;
  if (!c || c.busy) return;
  const doClose = () => {
    const ret = c.returnToDetail;
    closeComposeForce();
    renderAll();
    if (ret) openIdeaDetail(ret);
  };
  if (isComposeDirty()) {
    Promise.resolve(
      I.hooks.confirm({
        title: '저장하지 않고 닫을까요?',
        message: '지금 닫으면 적은 내용이 사라져요.',
        okLabel: '닫기',
        cancelLabel: '계속 적기',
        danger: true,
      }),
    ).then((ok) => {
      if (ok) doClose();
    });
    return;
  }
  doClose();
}

function renderComposeCats() {
  const c = I.compose;
  if (!c) return;
  D.composeCats.textContent = '';
  const cats = catsForSubject(c.subjectId);
  const makeChip = (value, label) => {
    const active = c.categoryId === value;
    return mk(
      'button',
      {
        type: 'button',
        class: `cat-chip idea-compose-cat${active ? ' is-active' : ''}`,
        role: 'tab',
        'aria-selected': active ? 'true' : 'false',
        dataset: { cat: value === '' ? NONE : value },
      },
      label,
    );
  };
  D.composeCats.append(makeChip('', '미분류'));
  for (const cat of cats) D.composeCats.append(makeChip(cat.id, cat.name));
  D.composeCats.append(
    mk('button', {
      type: 'button',
      class: 'btn-add-cat idea-compose-cat-add',
      dataset: { role: 'add-cat' },
      text: '+ 새 카테고리',
    }),
  );
}

function renderComposeCatForm() {
  const c = I.compose;
  if (!c) return;
  const f = c.catForm;
  D.composeCatForm.hidden = !f.open;
  D.composeCatFormError.hidden = !f.error;
  D.composeCatFormError.textContent = f.error || '';
  D.composeCatSubmit.disabled = !!f.busy;
  D.composeCatInput.disabled = !!f.busy;
  D.composeCatCancel.disabled = !!f.busy;
  D.composeCatSubmit.textContent = f.busy ? '추가 중…' : '추가';
}

function toggleComposeCatForm(open) {
  const c = I.compose;
  if (!c) return;
  c.catForm.open = !!open;
  c.catForm.error = '';
  if (open) {
    D.composeCatInput.value = '';
    renderComposeCatForm();
    try {
      D.composeCatInput.focus();
    } catch (err) {
      /* noop */
    }
  } else {
    renderComposeCatForm();
  }
}

async function handleComposeCatSubmit(ev) {
  if (ev && typeof ev.preventDefault === 'function') ev.preventDefault();
  const c = I.compose;
  if (!c || !c.catForm.open || c.catForm.busy) return;
  const cats = catsForSubject(c.subjectId);
  const check = validateCategoryName(D.composeCatInput.value, cats, '');
  if (!check.ok) {
    c.catForm.error = check.error;
    renderComposeCatForm();
    return;
  }
  const name = check.name;
  const uid = currentUid();
  if (!uid) {
    c.catForm.error = '로그인 정보를 확인하지 못했어요. 새로고침한 뒤 다시 시도해 주세요.';
    renderComposeCatForm();
    return;
  }
  c.catForm.busy = true;
  c.catForm.error = '';
  renderComposeCatForm();
  try {
    const db = ensureDb();
    const order = nextCategoryOrder(cats);
    const newId = await db.addIdeaCategory(uid, c.subjectId, name, cats);
    I.cats.push({
      id: String(newId),
      subject: c.subjectId,
      name,
      order,
      createdAt: new Date().toISOString(),
    });
    if (I.compose !== c) return;
    c.categoryId = String(newId);
    c.catForm = { open: false, busy: false, error: '' };
    renderComposeCats();
    renderComposeCatForm();
    notifyChanged();
  } catch (err) {
    if (I.compose !== c) return;
    c.catForm.busy = false;
    c.catForm.error = describeSaveError(err, '카테고리를 추가하지 못했어요');
    renderComposeCatForm();
  }
}

function defaultCategoryForCreate(subjectId) {
  const sel = selectedFor(subjectId);
  if (sel !== ALL && catsForSubject(subjectId).some((c) => c.id === sel)) return sel;
  return '';
}

async function openComposeForProblem(info) {
  const o = info || {};
  const ok = await ensureLoaded(currentUid()).catch(() => false);
  if (!ok) {
    I.hooks.showToast(I.loadError || '아이디어를 불러오지 못했어요. 인터넷 연결을 확인하고 다시 시도해 주세요.');
    return;
  }
  const subjectId = o.subjectId || I.subjectId;
  openCompose({
    mode: 'create',
    subjectId,
    categoryId: defaultCategoryForCreate(subjectId),
    // 5단계: 추천 아이디어 [노트에 저장]이 후보 글(제목+본문)을 미리 채워 넘긴다
    text: o.text == null ? '' : String(o.text),
    problemId: o.problemId || null,
    problemLabel: o.label || '',
  });
}

async function openComposeNew() {
  const ok = await ensureLoaded(currentUid()).catch(() => false);
  if (!ok) {
    I.hooks.showToast(I.loadError || '아이디어를 불러오지 못했어요. 인터넷 연결을 확인하고 다시 시도해 주세요.');
    return;
  }
  const subjectId = I.subjectId;
  openCompose({
    mode: 'create',
    subjectId,
    categoryId: defaultCategoryForCreate(subjectId),
    text: '',
    problemId: null,
    problemLabel: '',
  });
}

async function handleComposeSave() {
  const c = I.compose;
  if (!c || c.busy) return;
  syncComposeFromDom();
  const text = String(c.text == null ? '' : c.text).trim();
  if (!text) {
    showComposeError('아이디어 내용을 입력해 주세요.');
    return;
  }
  if (text.length > MAX_IDEA_LEN) {
    showComposeError('아이디어가 너무 길어요. 20,000자까지 저장할 수 있어요.');
    return;
  }
  const uid = currentUid();
  if (!uid) {
    showComposeError('로그인 정보를 확인하지 못했어요. 새로고침한 뒤 다시 시도해 주세요.');
    return;
  }
  // 그 사이 지워진 카테고리를 골라 두었으면 미분류('')로 저장
  const cats = catsForSubject(c.subjectId);
  const categoryId = c.categoryId && cats.some((k) => k.id === c.categoryId) ? c.categoryId : '';

  c.busy = true;
  c.error = '';
  D.composeError.hidden = true;
  D.composeError.textContent = '';
  D.composeSaveBtn.disabled = true;
  D.composeSaveBtn.textContent = '저장 중…';
  D.composeCancel.disabled = true;
  D.composeClose.disabled = true;
  D.composeText.disabled = true;

  try {
    const db = ensureDb();
    const now = new Date().toISOString();
    if (c.mode === 'edit') {
      const idea = findIdea(c.ideaId);
      if (!idea) throw makeErr('not-found');
      await db.updateIdea(uid, idea.id, { categoryId, text, updatedAt: now });
      idea.categoryId = categoryId;
      idea.text = text;
      idea.updatedAt = now;
      const ret = c.returnToDetail;
      closeComposeForce();
      I.hooks.showToast('아이디어를 저장했어요');
      renderAll();
      if (ret) openIdeaDetail(ret);
    } else {
      const data = {
        subject: c.subjectId,
        categoryId,
        text,
        problemIds: c.problemId ? [c.problemId] : [],
        createdAt: now,
        updatedAt: now,
      };
      const newId = await db.addIdea(uid, data);
      I.ideas.push({
        id: String(newId),
        subject: data.subject,
        categoryId: data.categoryId,
        text: data.text,
        problemIds: data.problemIds.slice(),
        createdAt: now,
        updatedAt: now,
      });
      if (data.problemIds.length) retryMeta(data.problemIds[0]);
      const hadProblem = !!c.problemId;
      closeComposeForce();
      I.hooks.showToast(hadProblem ? '아이디어를 저장하고 이 문제에 연결했어요' : '아이디어를 저장했어요');
      renderAll();
    }
  } catch (err) {
    if (I.compose !== c) return;
    c.busy = false;
    D.composeSaveBtn.disabled = false;
    D.composeSaveBtn.textContent = '저장';
    D.composeCancel.disabled = false;
    D.composeClose.disabled = false;
    D.composeText.disabled = false;
    if (firestoreErrorCode(err).includes('not-found')) {
      showComposeError('이미 지워진 아이디어예요. 목록을 새로 불러와 주세요.');
    } else {
      showComposeError(describeSaveError(err, '아이디어를 저장하지 못했어요'));
    }
  }
}

/* ==========================================================================
   기존 아이디어에 문제 연결 시트
   ========================================================================== */

async function openLinkForProblem(info) {
  const o = info || {};
  const ok = await ensureLoaded(currentUid()).catch(() => false);
  if (!ok) {
    I.hooks.showToast(I.loadError || '아이디어를 불러오지 못했어요. 인터넷 연결을 확인하고 다시 시도해 주세요.');
    return;
  }
  I.link = {
    subjectId: o.subjectId || I.subjectId,
    problemId: o.problemId || '',
    problemLabel: o.label || '',
    search: '',
    scope: 'subject',
    busyId: '',
  };
  D.linkContext.textContent = o.label ? `연결할 문제: ${o.label}` : '';
  D.linkSearch.value = '';
  renderLinkScope();
  renderLinkList();
  D.linkLayer.hidden = false;
  syncSheetClass();
  try {
    D.linkSearch.focus();
  } catch (err) {
    /* noop */
  }
}

function closeLinkForce() {
  I.link = null;
  if (D.linkLayer) D.linkLayer.hidden = true;
  if (D.linkSearch) D.linkSearch.value = '';
  syncSheetClass();
}

function renderLinkScope() {
  const l = I.link;
  if (!l) return;
  const buttons = D.linkScope.children;
  for (let i = 0; i < buttons.length; i += 1) {
    const btn = buttons[i];
    const on = btn.dataset.scope === l.scope;
    btn.classList.toggle('is-active', on);
    btn.setAttribute('aria-selected', on ? 'true' : 'false');
  }
}

function renderLinkList() {
  const l = I.link;
  if (!l) return;
  const list = filterIdeas(I.ideas, {
    subjectId: l.scope === 'all' ? '' : l.subjectId,
    categoryId: ALL,
    query: l.search,
    categoryNameOf: ideaCategoryName,
    problemLabelsOf: problemSearchLabels,
  });
  for (const idea of list) {
    for (const pid of idea.problemIds) ensureMeta(pid);
  }
  D.linkList.textContent = '';
  for (const idea of list) {
    const linked = (idea.problemIds || []).includes(l.problemId);
    const busy = l.busyId === idea.id;
    const meta = [];
    meta.push(mk('span', { class: 'idea-link-item-cat', text: ideaCategoryName(idea) }));
    if (l.scope === 'all') {
      meta.push(mk('span', { class: 'idea-link-item-cat', text: subjectLabelOf(idea.subject) }));
    }
    if (linked) meta.push(mk('span', { class: 'idea-link-item-done', text: '이미 연결됨' }));
    else if (busy) meta.push(mk('span', { class: 'idea-link-item-done', text: '연결 중…' }));
    const row = mk(
      'button',
      {
        type: 'button',
        class: `idea-link-item${linked ? ' is-linked' : ''}`,
        dataset: { id: idea.id },
        disabled: linked || !!l.busyId,
      },
      mk('span', { class: 'idea-link-item-text', text: ideaPreview(idea.text) }),
      mk('span', { class: 'idea-link-item-meta' }, meta),
    );
    D.linkList.append(row);
  }
  const empty = list.length === 0;
  D.linkEmpty.hidden = !empty;
  if (empty) {
    let msg;
    if (String(l.search || '').trim()) {
      msg = '검색과 맞는 아이디어가 없어요.';
    } else if (l.scope === 'all') {
      msg = '아직 아이디어가 없어요. 문제 화면에서 [이 문제에 아이디어 쓰기]로 먼저 써 볼 수 있어요.';
    } else {
      msg =
        '이 과목에는 아직 아이디어가 없어요. [전체 과목]으로 다른 과목 아이디어를 보거나, 문제 화면에서 [이 문제에 아이디어 쓰기]로 먼저 써 볼 수 있어요.';
    }
    D.linkEmpty.textContent = msg;
  }
}

async function linkIdeaToProblem(ideaId) {
  const l = I.link;
  if (!l || l.busyId || !l.problemId) return;
  const idea = findIdea(ideaId);
  if (!idea) return;
  const res = addProblemLink(idea.problemIds, l.problemId);
  if (!res.changed) return;
  const uid = currentUid();
  if (!uid) {
    I.hooks.showToast('로그인 정보를 확인하지 못해 연결하지 못했어요.');
    return;
  }
  l.busyId = idea.id;
  renderLinkList();
  const now = new Date().toISOString();
  try {
    await ensureDb().updateIdea(uid, idea.id, { problemIds: res.problemIds, updatedAt: now });
    idea.problemIds = res.problemIds;
    idea.updatedAt = now;
    retryMeta(l.problemId);
    closeLinkForce();
    I.hooks.showToast('이 문제를 아이디어에 연결했어요');
    renderAll();
  } catch (err) {
    if (I.link !== l) return;
    l.busyId = '';
    renderLinkList();
    I.hooks.showToast(describeSaveError(err, '연결하지 못했어요'));
  }
}

/* ==========================================================================
   열린 시트 닫기 · 이벤트
   ========================================================================== */

function closeAll() {
  I.compose = null;
  I.detail = { ideaId: null };
  I.link = null;
  if (D.detailLayer) D.detailLayer.hidden = true;
  if (D.composeLayer) D.composeLayer.hidden = true;
  if (D.linkLayer) D.linkLayer.hidden = true;
  if (D.detailText) D.detailText.textContent = '';
  if (D.detailProblems) D.detailProblems.textContent = '';
  if (D.composeText) D.composeText.value = '';
  if (D.composeError) {
    D.composeError.hidden = true;
    D.composeError.textContent = '';
  }
  if (D.linkSearch) D.linkSearch.value = '';
  if (D.linkList) D.linkList.textContent = '';
  if (D.linkEmpty) D.linkEmpty.hidden = true;
  if (D.detailLayer) syncSheetClass();
}

function onCatChipsClick(ev) {
  const chip =
    ev.target && typeof ev.target.closest === 'function'
      ? ev.target.closest('button[data-cat]')
      : null;
  if (!chip) return;
  selectCategory(chip.dataset.cat);
}

function onIdeaListClick(ev) {
  const card =
    ev.target && typeof ev.target.closest === 'function'
      ? ev.target.closest('button.idea-card')
      : null;
  if (!card) return;
  openIdeaDetail(card.dataset.id);
}

function onSearchInput() {
  I.search[I.subjectId] = String(D.ideasSearchInput.value || '');
  renderIdeas();
}

function onSearchClear() {
  I.search[I.subjectId] = '';
  D.ideasSearchInput.value = '';
  renderIdeas();
  try {
    D.ideasSearchInput.focus();
  } catch (err) {
    /* noop */
  }
}

function onIdeasBack() {
  closeCatForm();
  if (I.hooks && typeof I.hooks.exitIdeas === 'function') I.hooks.exitIdeas();
}

function onGoSolve() {
  if (I.hooks && typeof I.hooks.goSolve === 'function') I.hooks.goSolve();
}

function onDetailProblemsClick(ev) {
  const t = ev.target;
  if (!t || typeof t.closest !== 'function') return;
  const rm = t.closest('button.idea-unlink-btn');
  if (rm) {
    unlinkProblemFromDetail(rm.dataset.pid);
    return;
  }
  const chip = t.closest('button.idea-problem-chip');
  if (chip) {
    if (chip.disabled) return;
    handleIdeaProblemJump(chip.dataset.pid);
  }
}

function onComposeCatsClick(ev) {
  const c = I.compose;
  if (!c) return;
  const t = ev.target;
  if (!t || typeof t.closest !== 'function') return;
  const addBtn = t.closest('button[data-role="add-cat"]');
  if (addBtn) {
    toggleComposeCatForm(true);
    return;
  }
  const chip = t.closest('button.idea-compose-cat');
  if (!chip) return;
  const raw = chip.dataset.cat;
  c.categoryId = raw === NONE ? '' : raw;
  renderComposeCats();
}

function onLinkScopeClick(ev) {
  const l = I.link;
  if (!l) return;
  const btn =
    ev.target && typeof ev.target.closest === 'function'
      ? ev.target.closest('button[data-scope]')
      : null;
  if (!btn) return;
  const scope = btn.dataset.scope === 'all' ? 'all' : 'subject';
  if (l.scope === scope) return;
  l.scope = scope;
  renderLinkScope();
  renderLinkList();
}

function onLinkSearchInput() {
  if (!I.link) return;
  I.link.search = String(D.linkSearch.value || '');
  renderLinkList();
}

function onLinkListClick(ev) {
  const l = I.link;
  if (!l || l.busyId) return;
  const row =
    ev.target && typeof ev.target.closest === 'function'
      ? ev.target.closest('button.idea-link-item')
      : null;
  if (!row || row.disabled) return;
  linkIdeaToProblem(row.dataset.id);
}

function onDocumentKeydown(ev) {
  if (!ev || ev.defaultPrevented) return;
  if (ev.key !== 'Escape') return;
  const confirmLayer = $id('user-confirm-layer');
  if (confirmLayer && !confirmLayer.hidden) return; // 확인 대화상자가 먼저 받는다
  if (I.compose) {
    ev.preventDefault();
    requestCloseCompose();
    return;
  }
  if (I.link) {
    ev.preventDefault();
    closeLinkForce();
    return;
  }
  if (I.detail && I.detail.ideaId) {
    ev.preventDefault();
    closeDetail();
  }
}

/* ==========================================================================
   초기화 · app/user 훅
   ========================================================================== */

function initIdeas(hooks) {
  I.hooks = hooks || {};
  if (I.mounted) return;
  I.mounted = true;

  D.ideasLoading = $id('ideas-loading');
  D.ideasError = $id('ideas-error');
  D.ideasErrorText = $id('ideas-error-text');
  D.ideasRetryBtn = $id('ideas-retry-btn');
  D.ideasErrorBackBtn = $id('ideas-error-back-btn');
  D.ideasContent = $id('ideas-content');
  D.ideasBackBtn = $id('ideas-back-btn');
  D.ideasSub = $id('ideas-sub');
  D.ideasCatChips = $id('ideas-cat-chips');
  D.ideasCatAddBtn = $id('ideas-cat-add-btn');
  D.ideasCatToolbar = $id('ideas-cat-toolbar');
  D.ideasCatToolbarName = $id('ideas-cat-toolbar-name');
  D.ideasCatRenameBtn = $id('ideas-cat-rename-btn');
  D.ideasCatDeleteBtn = $id('ideas-cat-delete-btn');
  D.ideasCatForm = $id('ideas-cat-form');
  D.ideasCatFormLabel = $id('ideas-cat-form-label');
  D.ideasCatInput = $id('ideas-cat-input');
  D.ideasCatSubmit = $id('ideas-cat-submit');
  D.ideasCatCancel = $id('ideas-cat-cancel');
  D.ideasCatError = $id('ideas-cat-error');
  D.ideasSearchInput = $id('ideas-search-input');
  D.ideasSearchClear = $id('ideas-search-clear');
  D.ideasCount = $id('ideas-count');
  D.ideasNewBtn = $id('ideas-new-btn');
  D.ideaList = $id('idea-list');
  D.ideasEmpty = $id('ideas-empty');
  D.ideasEmptyText = $id('ideas-empty-text');
  D.ideasEmptySolveBtn = $id('ideas-empty-solve-btn');

  D.detailLayer = $id('idea-detail-layer');
  D.detailBackdrop = $id('idea-detail-backdrop');
  D.detailCard = $id('idea-detail-card');
  D.detailClose = $id('idea-detail-close');
  D.detailCat = $id('idea-detail-cat');
  D.detailDate = $id('idea-detail-date');
  D.detailText = $id('idea-detail-text');
  D.detailProblems = $id('idea-detail-problems');
  D.detailProblemsEmpty = $id('idea-detail-problems-empty');
  D.detailEditBtn = $id('idea-detail-edit-btn');
  D.detailDeleteBtn = $id('idea-detail-delete-btn');

  D.composeLayer = $id('idea-compose-layer');
  D.composeBackdrop = $id('idea-compose-backdrop');
  D.composeCard = $id('idea-compose-card');
  D.composeTitle = $id('idea-compose-title');
  D.composeClose = $id('idea-compose-close');
  D.composeContext = $id('idea-compose-context');
  D.composeCats = $id('idea-compose-cats');
  D.composeCatForm = $id('idea-compose-cat-form');
  D.composeCatInput = $id('idea-compose-cat-input');
  D.composeCatSubmit = $id('idea-compose-cat-submit');
  D.composeCatCancel = $id('idea-compose-cat-cancel');
  D.composeCatFormError = $id('idea-compose-cat-error');
  D.composeText = $id('idea-compose-text');
  D.composeError = $id('idea-compose-error');
  D.composeCancel = $id('idea-compose-cancel');
  D.composeSaveBtn = $id('idea-compose-save');

  D.linkLayer = $id('idea-link-layer');
  D.linkBackdrop = $id('idea-link-backdrop');
  D.linkCard = $id('idea-link-card');
  D.linkClose = $id('idea-link-close');
  D.linkCloseBtn = $id('idea-link-close-btn');
  D.linkContext = $id('idea-link-context');
  D.linkScope = $id('idea-link-scope');
  D.linkSearch = $id('idea-link-search');
  D.linkList = $id('idea-link-list');
  D.linkEmpty = $id('idea-link-empty');

  /* --- 아이디어 노트 화면 --- */
  D.ideasRetryBtn.addEventListener('click', retryLoad);
  D.ideasErrorBackBtn.addEventListener('click', onIdeasBack);
  D.ideasBackBtn.addEventListener('click', onIdeasBack);
  D.ideasCatChips.addEventListener('click', onCatChipsClick);
  D.ideasCatAddBtn.addEventListener('click', () => openCatForm('add'));
  D.ideasCatRenameBtn.addEventListener('click', () => openCatForm('rename'));
  D.ideasCatDeleteBtn.addEventListener('click', handleCatDelete);
  D.ideasCatForm.addEventListener('submit', handleCatSubmit);
  D.ideasCatCancel.addEventListener('click', closeCatForm);
  D.ideasSearchInput.addEventListener('input', onSearchInput);
  D.ideasSearchClear.addEventListener('click', onSearchClear);
  D.ideasNewBtn.addEventListener('click', openComposeNew);
  D.ideaList.addEventListener('click', onIdeaListClick);
  D.ideasEmptySolveBtn.addEventListener('click', onGoSolve);

  /* --- 상세 시트 --- */
  D.detailClose.addEventListener('click', closeDetail);
  D.detailBackdrop.addEventListener('click', closeDetail);
  D.detailEditBtn.addEventListener('click', handleDetailEdit);
  D.detailDeleteBtn.addEventListener('click', handleDetailDelete);
  D.detailProblems.addEventListener('click', onDetailProblemsClick);

  /* --- 쓰기/고치기 시트 --- */
  D.composeClose.addEventListener('click', requestCloseCompose);
  D.composeCancel.addEventListener('click', requestCloseCompose);
  D.composeBackdrop.addEventListener('click', requestCloseCompose);
  D.composeSaveBtn.addEventListener('click', handleComposeSave);
  D.composeText.addEventListener('input', () => {
    if (I.compose) syncComposeFromDom();
    autosize(D.composeText);
  });
  D.composeCats.addEventListener('click', onComposeCatsClick);
  D.composeCatForm.addEventListener('submit', handleComposeCatSubmit);
  D.composeCatCancel.addEventListener('click', () => toggleComposeCatForm(false));

  /* --- 연결 시트 --- */
  D.linkClose.addEventListener('click', closeLinkForce);
  D.linkCloseBtn.addEventListener('click', closeLinkForce);
  D.linkBackdrop.addEventListener('click', closeLinkForce);
  D.linkScope.addEventListener('click', onLinkScopeClick);
  D.linkSearch.addEventListener('input', onLinkSearchInput);
  D.linkList.addEventListener('click', onLinkListClick);

  document.addEventListener('keydown', onDocumentKeydown);
}

/**
 * user.js 의 render() 에서 부른다.
 * visible: 아이디어 노트 화면이 지금 보이는지, subjectId: 현재 과목, ctx: { uid, email, isPreview }
 */
function onIdeasViewChange(visible, subjectId, ctx) {
  if (!I.mounted) return;
  const safeCtx = {
    uid: ctx && ctx.uid ? String(ctx.uid) : '',
    email: ctx && ctx.email ? String(ctx.email) : '',
    isPreview: !!(ctx && ctx.isPreview),
  };
  I.ctx = safeCtx;
  const subj = subjectId || '';
  const vis = !!visible;
  const key = `${vis ? 1 : 0}|${subj}|${safeCtx.uid}|${safeCtx.email}|${safeCtx.isPreview ? 1 : 0}`;
  if (key === I.lastViewArgs) return;
  I.lastViewArgs = key;

  const subjChanged = subj !== I.subjectId;
  I.visible = vis;
  I.subjectId = subj;
  if (!I.visible) return;
  if (subjChanged) closeCatForm();

  const uid = safeCtx.uid || currentUid();
  const st = getLoadState();
  if (uid && !st.loaded && !st.loading && !st.error) {
    ensureLoaded(uid).catch(() => {
      /* 오류 문구는 상태에 남아 화면에 보인다 */
    });
  }
  renderIdeas();
}

export {
  initIdeas,
  onIdeasViewChange,
  ensureLoaded,
  resetForUser,
  getLoadState,
  getLinkedIdeas,
  openComposeForProblem,
  openLinkForProblem,
  openIdeaDetail,
  closeAll,
  ideaCategoryName as categoryNameOf,
  ideaPreview as previewOf,
};
