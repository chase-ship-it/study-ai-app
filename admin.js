/* ==========================================================================
   admin.js — 공부방 2~5단계: 관리자(문제 등록 + 동생 현황) 화면

   - 과목별 카테고리(추가·이름 바꾸기·순서·삭제)와 문제 목록
   - 문제 등록/수정 시트: 사진 압축(최대 3장) · 풀이(KaTeX 미리보기) ·
     정답 · 보기(객관식) · 힌트(직접 또는 Worker /api/hints 초안)
   - 5단계 [동생 현황]: 동생 계정의 진행 현황(과목·카테고리별 집계), 틀린 문제 목록,
     아이디어 읽기 전용 목록·상세 — 모두 읽기 전용 (users/{동생uid}/... 를 관리자가 읽는다)
   - Firestore 경로·동작은 study-db.js, 규칙은 firestore.rules 참고
   - app.js 가 initAdminPanel(hooks) 와 onAdminViewChange(visible, subjectId) 를 부른다.
   ========================================================================== */

import { WORKER_URL, STORAGE_KEYS, SUBJECTS, USER_EMAIL } from './config.js?v=8';
import { createStudyDb, firestoreErrorCode } from './study-db.js?v=8';

const $id = (id) => document.getElementById(id);

/* ---------- 사진 압축 상수 ---------- */
const MAX_PHOTOS = 3;
const MAX_EDGE = 1400; // 장변 최대 px
const MAX_IMAGE_CHARS = 230000; // 사진 1장 dataURL 목표 길이
const MAX_TOTAL_CHARS = 820000; // 3장 합계 상한 (저장 전 막음)
const AI_TIMEOUT_MS = 90000;

/* ---------- 상태 ---------- */

const A = {
  hooks: null,
  mounted: false,
  db: null,

  visible: false,
  subjectId: null,

  catsBySubject: {}, // subjectId -> 카테고리 배열
  catsLoading: false,
  catsError: '',
  selected: {}, // subjectId -> 선택한 categoryId
  counts: {}, // categoryId -> 문제 수 (null 이면 모름)

  problems: [],
  problemsFor: null,
  problemsLoading: false,
  problemsError: '',

  catForm: { open: false, mode: 'add', busy: false, error: '' },

  loadToken: 0,
  problemToken: 0,

  sheet: null,
  sheetBaseline: '',
  lastTrigger: null,
  previewTimer: null,

  confirmResolve: null,

  // 5단계: 동생 현황 (읽기 전용 시트)
  brother: {
    open: false,
    status: 'idle', // 'idle' | 'loading' | 'ready' | 'error' | 'empty'
    error: '',
    emptyText: '',
    token: 0,
    data: null, // { uid, progress, catsBySubject, countsByCat, metaById, ideas, ideaCats }
    selectedSubject: '', // '' = 전체
    ideaDetailId: null,
  },
};

/** DOM 참조 (bindDom 에서 채움) */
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
      else if (k === 'onclick') el.addEventListener('click', v);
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

function storageGet(key) {
  try {
    return sessionStorage.getItem(key);
  } catch (err) {
    return null;
  }
}

function storageSet(key, value) {
  try {
    sessionStorage.setItem(key, value);
  } catch (err) {
    /* 저장소를 못 쓰면 메모리 상태로만 동작 */
  }
}

function storageRemove(key) {
  try {
    sessionStorage.removeItem(key);
  } catch (err) {
    /* noop */
  }
}

function subjectLabelOf(id) {
  const found = SUBJECTS.find((s) => s.id === id);
  return found ? found.label : id;
}

function autosize(el) {
  if (!el) return;
  el.style.height = 'auto';
  const max = 420;
  const next = Math.min(el.scrollHeight + 2, max);
  el.style.height = `${next}px`;
  el.style.overflowY = el.scrollHeight > max ? 'auto' : 'hidden';
}

function normalizeName(raw) {
  return String(raw == null ? '' : raw).replace(/\s+/g, ' ').trim();
}

function sameName(a, b) {
  return normalizeName(a).toLowerCase() === normalizeName(b).toLowerCase();
}

function currentCats() {
  return A.catsBySubject[A.subjectId] || [];
}

function selectedId() {
  const id = A.selected[A.subjectId];
  const cats = currentCats();
  return cats.some((c) => c.id === id) ? id : null;
}

function setSelected(subjectId, categoryId) {
  A.selected[subjectId] = categoryId || null;
  if (categoryId) storageSet(STORAGE_KEYS.categoryPrefix + subjectId, categoryId);
  else storageRemove(STORAGE_KEYS.categoryPrefix + subjectId);
}

function ensureDb() {
  if (A.db) return A.db;
  const fb = A.hooks ? A.hooks.getFirebase() : null;
  if (!fb || !fb.db || !fb.fsMod) {
    const err = new Error('Firestore를 아직 쓸 수 없어요.');
    err.code = 'no-firestore';
    throw err;
  }
  A.db = createStudyDb(fb.db, fb.fsMod);
  return A.db;
}

function describeError(err, prefix) {
  const code = firestoreErrorCode(err);
  if (code === 'no-firestore') return 'Firestore를 준비하지 못했어요. 새로고침한 뒤 다시 시도해 주세요.';
  if (code.includes('permission-denied')) return `${prefix}: 권한이 없어요. 관리자 계정으로 로그인했는지 확인해 주세요.`;
  if (code.includes('unauthenticated')) return `${prefix}: 로그인이 만료됐어요. 다시 로그인해 주세요.`;
  if (code.includes('unavailable')) return `${prefix}: 인터넷 연결을 확인해 주세요.`;
  if (code.includes('failed-precondition')) return `${prefix}: Firestore 설정(색인)이 필요해요.`;
  if (code.includes('resource-exhausted')) return `${prefix}: 저장할 내용이 너무 커요. 사진을 줄여 주세요.`;
  if (code.includes('invalid-argument')) return `${prefix}: 저장할 내용이 너무 크거나 형식이 맞지 않아요.`;
  if (code.includes('not-found')) return `${prefix}: 이미 지워진 항목이에요.`;
  return `${prefix}. 잠시 후 다시 시도해 주세요.`;
}

function describeSaveError(err) {
  const code = firestoreErrorCode(err);
  const msg = String((err && err.message) || '');
  if (code.includes('resource-exhausted') || /maximum size|1 MiB|1048576/i.test(msg)) {
    return '문제 내용이 너무 커요. 사진을 줄이거나 장수를 줄여 주세요.';
  }
  return describeError(err, '저장하지 못했어요');
}

/* ======================================================================
   5단계: 동생 현황 — 순수 집계 (단위 확인용으로 export)
   ====================================================================== */

function statusBucket(rec) {
  const s = rec && typeof rec === 'object' ? rec.status : '';
  if (s === 'correct') return 'correct';
  if (s === 'incorrect') return 'incorrect';
  if (s === 'revealed') return 'revealed';
  return '';
}

/**
 * 과목별·카테고리별 현황 집계 (클라이언트 계산, 색인 없음)
 * - countsByCat: categoryId -> 문제 수(number) | null·undefined(모름)
 * - progress: problemId -> 진행 기록 문서
 * - 안 푼 = (확인한 문제 총수) - (맞음+틀림+답 봄). 모르는 카테고리가 있으면 총·안 푼은 null
 * - 카테고리가 지워진 기록은 '(카테고리 없음)' 행으로 따로 세어 보여 준다
 * 반환: { bySubject, catRows, totals }
 */
export function aggregateBrotherStatus(opts) {
  const o = opts || {};
  const subjects = Array.isArray(o.subjects) ? o.subjects : [];
  const catsBySubject = o.catsBySubject || {};
  const countsByCat = o.countsByCat || {};
  const progress = o.progress || {};
  const records = Object.keys(progress)
    .map((k) => progress[k])
    .filter((r) => r && typeof r === 'object');

  const bySubject = {};
  const catRows = {};
  const totals = { correct: 0, incorrect: 0, revealed: 0, none: 0, total: 0, unknownCats: 0 };
  let knownTotalSum = 0;

  for (const subj of subjects) {
    const sid = subj.id;
    const cats = Array.isArray(catsBySubject[sid]) ? catsBySubject[sid] : [];
    const rows = {};
    const order = [];
    let total = 0;
    let unknownCats = 0;
    for (const cat of cats) {
      const raw = countsByCat[cat.id];
      const known = typeof raw === 'number' && Number.isFinite(raw);
      if (known) total += raw;
      else unknownCats += 1;
      const row = {
        categoryId: String(cat.id),
        name: String(cat.name || ''),
        total: known ? raw : null,
        correct: 0,
        incorrect: 0,
        revealed: 0,
        none: null,
      };
      rows[cat.id] = row;
      order.push(row);
    }
    const sum = { correct: 0, incorrect: 0, revealed: 0 };
    let other = null;
    for (const rec of records) {
      if (rec.subject !== sid) continue;
      const key = statusBucket(rec);
      if (!key) continue;
      sum[key] += 1;
      const cid = rec.categoryId == null ? '' : String(rec.categoryId);
      const row = rows[cid];
      if (row) {
        row[key] += 1;
      } else {
        if (!other) {
          other = {
            categoryId: '',
            name: '(카테고리 없음)',
            total: null,
            correct: 0,
            incorrect: 0,
            revealed: 0,
            none: null,
          };
        }
        other[key] += 1;
      }
    }
    for (const row of order) {
      row.none = row.total != null ? Math.max(0, row.total - (row.correct + row.incorrect + row.revealed)) : null;
    }
    if (other) order.push(other);
    const done = sum.correct + sum.incorrect + sum.revealed;
    bySubject[sid] = {
      subjectId: sid,
      correct: sum.correct,
      incorrect: sum.incorrect,
      revealed: sum.revealed,
      none: unknownCats > 0 ? null : Math.max(0, total - done),
      total: unknownCats > 0 ? null : total,
      unknownCats,
    };
    catRows[sid] = order;
    totals.correct += sum.correct;
    totals.incorrect += sum.incorrect;
    totals.revealed += sum.revealed;
    totals.unknownCats += unknownCats;
    if (unknownCats === 0) knownTotalSum += total;
  }

  totals.total = totals.unknownCats > 0 ? null : knownTotalSum;
  const doneAll = totals.correct + totals.incorrect + totals.revealed;
  totals.none = totals.total != null ? Math.max(0, totals.total - doneAll) : null;
  return { bySubject, catRows, totals };
}

/**
 * 틀린 문제 목록(status 'incorrect') — 과목 순서 → 카테고리 순서 → 문제 번호 → id 순.
 * metaById: problemId -> { number, subject, categoryId } | null(삭제됨) | 'failed' | undefined
 */
export function collectWrongRecords(opts) {
  const o = opts || {};
  const subjects = Array.isArray(o.subjects) ? o.subjects : [];
  const catsBySubject = o.catsBySubject || {};
  const progress = o.progress || {};
  const metaById = o.metaById || {};
  const subjOrder = {};
  subjects.forEach((s, i) => {
    subjOrder[s.id] = i;
  });
  const catIndex = (sid, cid) => {
    const cats = catsBySubject[sid] || [];
    const i = cats.findIndex((c) => c.id === cid);
    return i < 0 ? 9999 : i;
  };
  const list = [];
  for (const key of Object.keys(progress)) {
    const rec = progress[key];
    if (!rec || typeof rec !== 'object' || rec.status !== 'incorrect') continue;
    const pid = String(rec.problemId || key);
    const meta = metaById[pid];
    const metaOk = meta && typeof meta === 'object';
    const subject = String(rec.subject || (metaOk && meta.subject) || '');
    const categoryId =
      rec.categoryId != null ? String(rec.categoryId) : metaOk ? String(meta.categoryId || '') : '';
    const number =
      metaOk && meta.number != null && Number.isFinite(Number(meta.number)) ? Number(meta.number) : null;
    const cats = catsBySubject[subject] || [];
    const cat = cats.find((c) => c.id === categoryId);
    list.push({
      problemId: pid,
      subject,
      categoryId,
      categoryName: cat ? String(cat.name || '') : '',
      number,
      deleted: meta === null,
      metaFailed: meta === 'failed',
      lastAnswer: String(rec.lastAnswer == null ? '' : rec.lastAnswer),
      reason: String(rec.reason == null ? '' : rec.reason),
      verdict: String(rec.verdict == null ? '' : rec.verdict),
      updatedAt: String(rec.updatedAt || rec.createdAt || ''),
    });
  }
  list.sort((a, b) => {
    const sa = subjOrder[a.subject] == null ? 99 : subjOrder[a.subject];
    const sb = subjOrder[b.subject] == null ? 99 : subjOrder[b.subject];
    if (sa !== sb) return sa - sb;
    const ca = catIndex(a.subject, a.categoryId);
    const cb = catIndex(b.subject, b.categoryId);
    if (ca !== cb) return ca - cb;
    const na = a.number == null ? Infinity : a.number;
    const nb = b.number == null ? Infinity : b.number;
    if (na !== nb) return na < nb ? -1 : 1;
    return a.problemId.localeCompare(b.problemId);
  });
  return list;
}

function formatWhen(iso) {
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

function renderAdminMath(el) {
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
      /* 수식이 깨져도 글은 그대로 보인다 */
    }
  }
}

/* ---------- 확인 대화상자 ---------- */

function confirmDialog({ title, message, okLabel = '확인', cancelLabel = '취소', danger = false }) {
  return new Promise((resolve) => {
    if (A.confirmResolve) {
      const prev = A.confirmResolve;
      A.confirmResolve = null;
      prev(false);
    }
    A.confirmResolve = resolve;
    D.confirmTitle.textContent = title || '';
    D.confirmMessage.textContent = message || '';
    D.confirmOk.textContent = okLabel;
    D.confirmOk.classList.toggle('btn-danger', !!danger);
    D.confirmOk.classList.toggle('btn-primary', !danger);
    D.confirmCancel.textContent = cancelLabel;
    D.confirmLayer.hidden = false;
    window.setTimeout(() => {
      try {
        D.confirmCancel.focus();
      } catch (err) {
        /* noop */
      }
    }, 30);
  });
}

function closeConfirm(result) {
  if (!A.confirmResolve) return;
  const resolve = A.confirmResolve;
  A.confirmResolve = null;
  D.confirmLayer.hidden = true;
  resolve(result);
}

/* ======================================================================
   카테고리
   ====================================================================== */

async function loadCategories() {
  const subjectId = A.subjectId;
  const token = ++A.loadToken;
  A.catsLoading = true;
  A.catsError = '';
  renderCatBar();
  renderProblemList();

  let db;
  try {
    db = ensureDb();
  } catch (err) {
    A.catsLoading = false;
    A.catsError = describeError(err, '카테고리를 불러오지 못했어요');
    renderCatBar();
    return;
  }

  try {
    const cats = await db.listCategories(subjectId);
    if (token !== A.loadToken || subjectId !== A.subjectId) return;
    A.catsBySubject[subjectId] = cats;
    let sel = A.selected[subjectId] || storageGet(STORAGE_KEYS.categoryPrefix + subjectId);
    if (!cats.some((c) => c.id === sel)) sel = cats.length ? cats[0].id : null;
    setSelected(subjectId, sel);
    A.catsLoading = false;
    renderCatBar();
    if (cats.length) loadCounts(subjectId, cats);
    if (sel) {
      loadProblems(sel);
    } else {
      A.problems = [];
      A.problemsFor = null;
      A.problemsLoading = false;
      A.problemsError = '';
      renderProblemList();
    }
  } catch (err) {
    if (token !== A.loadToken) return;
    A.catsLoading = false;
    A.catsError = describeError(err, '카테고리를 불러오지 못했어요');
    renderCatBar();
  }
}

async function loadCounts(subjectId, cats) {
  let db;
  try {
    db = ensureDb();
  } catch (err) {
    return;
  }
  const token = A.loadToken;
  const res = await db.countProblemsByCategory(cats.map((c) => c.id));
  if (token !== A.loadToken || subjectId !== A.subjectId) return;
  Object.assign(A.counts, res);
  renderCatBar();
}

function selectCategory(id) {
  if (!A.subjectId) return;
  if (selectedId() === id) return;
  setSelected(A.subjectId, id);
  closeCatForm();
  renderCatBar();
  loadProblems(id);
}

function openCatForm(mode) {
  const cat = currentCats().find((c) => c.id === selectedId());
  if (mode === 'rename' && !cat) return;
  A.catForm = { open: true, mode, busy: false, error: '' };
  D.catFormInput.value = mode === 'rename' ? cat.name : '';
  renderCatForm();
  try {
    D.catFormInput.focus();
    if (mode === 'rename') D.catFormInput.select();
  } catch (err) {
    /* noop */
  }
}

function closeCatForm() {
  A.catForm = { open: false, mode: 'add', busy: false, error: '' };
  renderCatForm();
}

async function handleCatSubmit(ev) {
  if (ev) ev.preventDefault();
  const f = A.catForm;
  if (!f.open || f.busy) return;

  const name = normalizeName(D.catFormInput.value);
  if (!name) {
    f.error = '이름을 입력해 주세요.';
    renderCatForm();
    return;
  }
  if (name.length > 30) {
    f.error = '이름은 30자까지 쓸 수 있어요.';
    renderCatForm();
    return;
  }

  const cats = currentCats();
  const subjectId = A.subjectId;

  if (f.mode === 'rename') {
    const id = selectedId();
    const cur = cats.find((c) => c.id === id);
    if (!cur) {
      closeCatForm();
      return;
    }
    if (name === cur.name) {
      closeCatForm();
      return;
    }
    if (cats.some((c) => c.id !== id && sameName(c.name, name))) {
      f.error = '같은 과목에 이미 있는 이름이에요.';
      renderCatForm();
      return;
    }
    f.busy = true;
    f.error = '';
    renderCatForm();
    try {
      await ensureDb().renameCategory(id, name);
      cur.name = name;
      f.busy = false;
      closeCatForm();
      renderCatBar();
      if (A.problemsFor === id) renderProblemList();
    } catch (err) {
      f.busy = false;
      f.error = describeError(err, '이름을 바꾸지 못했어요');
      renderCatForm();
    }
    return;
  }

  // 새 카테고리
  if (cats.some((c) => sameName(c.name, name))) {
    f.error = '같은 과목에 이미 있는 이름이에요.';
    renderCatForm();
    return;
  }
  f.busy = true;
  f.error = '';
  renderCatForm();
  try {
    const db = ensureDb();
    const newId = await db.addCategory(subjectId, name, cats);
    const nextCats = await db.listCategories(subjectId);
    if (subjectId !== A.subjectId) return;
    A.catsBySubject[subjectId] = nextCats;
    setSelected(subjectId, newId);
    f.busy = false;
    closeCatForm();
    renderCatBar();
    loadCounts(subjectId, nextCats);
    loadProblems(newId);
  } catch (err) {
    f.busy = false;
    f.error = describeError(err, '카테고리를 추가하지 못했어요');
    renderCatForm();
  }
}

async function moveCategory(delta) {
  const subjectId = A.subjectId;
  const cats = currentCats();
  const id = selectedId();
  const i = cats.findIndex((c) => c.id === id);
  const j = i + delta;
  if (i < 0 || j < 0 || j >= cats.length) return;

  const a = cats[i];
  const b = cats[j];
  const oa = Number(a.order) || 0;
  const ob = Number(b.order) || 0;
  let newA = ob;
  const newB = oa;
  if (newA === newB) newA = delta > 0 ? ob + 1 : ob - 1;

  try {
    await ensureDb().updateCategoryOrders([
      [a.id, newA],
      [b.id, newB],
    ]);
    a.order = newA;
    b.order = newB;
    A.catsBySubject[subjectId] = cats
      .slice()
      .sort((x, y) => {
        const diff = (Number(x.order) || 0) - (Number(y.order) || 0);
        if (diff !== 0) return diff;
        return String(x.name || '').localeCompare(String(y.name || ''), 'ko');
      });
    renderCatBar();
  } catch (err) {
    A.hooks.showToast(describeError(err, '순서를 바꾸지 못했어요'));
  }
}

async function handleCatDelete() {
  const subjectId = A.subjectId;
  const cats = currentCats();
  const id = selectedId();
  const idx = cats.findIndex((c) => c.id === id);
  if (idx < 0) return;
  const cat = cats[idx];

  let n = A.counts[id];
  if ((n == null || typeof n !== 'number') && A.problemsFor === id) n = A.problems.length;
  if (n == null || typeof n !== 'number') {
    try {
      const res = await ensureDb().countProblemsByCategory([id]);
      n = res[id];
    } catch (err) {
      n = null;
    }
  }

  const message =
    typeof n === 'number' && n > 0
      ? `문제 ${n}개가 있어요. 정말 삭제할까요? 문제는 지워지지 않고 목록에 남지만 카테고리를 잃어요.`
      : `'${cat.name}' 카테고리를 삭제할까요?`;
  const ok = await confirmDialog({
    title: '카테고리 삭제',
    message,
    okLabel: '삭제',
    cancelLabel: '취소',
    danger: true,
  });
  if (!ok) return;

  try {
    await ensureDb().deleteCategory(id);
    if (subjectId !== A.subjectId) return;
    const rest = cats.filter((c) => c.id !== id);
    A.catsBySubject[subjectId] = rest;
    const nextSel = rest.length ? rest[Math.min(idx, rest.length - 1)].id : null;
    setSelected(subjectId, nextSel);
    delete A.counts[id];
    closeCatForm();
    renderCatBar();
    if (nextSel) {
      loadProblems(nextSel);
    } else {
      A.problems = [];
      A.problemsFor = null;
      A.problemsLoading = false;
      A.problemsError = '';
      renderProblemList();
    }
    A.hooks.showToast('카테고리를 삭제했어요');
  } catch (err) {
    A.hooks.showToast(describeError(err, '카테고리를 삭제하지 못했어요'));
  }
}

function renderCatBar() {
  const cats = currentCats();
  const selId = selectedId();

  // 칩 목록
  D.catChips.textContent = '';
  if (A.catsLoading && cats.length === 0) {
    D.catChips.append(mk('span', { class: 'cat-loading', text: '카테고리를 불러오는 중…' }));
  }
  for (const cat of cats) {
    const active = cat.id === selId;
    const count = A.counts[cat.id];
    const chip = mk(
      'button',
      {
        type: 'button',
        class: `cat-chip${active ? ' is-active' : ''}`,
        role: 'tab',
        'aria-selected': active ? 'true' : 'false',
        dataset: { id: cat.id },
        onclick: () => selectCategory(cat.id),
      },
      mk('span', { class: 'cat-chip-name', text: cat.name }),
      count != null ? mk('span', { class: 'cat-badge', text: String(count) }) : null,
    );
    D.catChips.append(chip);
  }

  // 비어 있음 / 오류
  const isEmpty = !A.catsLoading && !A.catsError && cats.length === 0;
  D.catEmpty.hidden = !isEmpty;
  D.catError.hidden = !A.catsError;
  D.catErrorText.textContent = A.catsError || '';

  // 선택한 카테고리 도구줄
  const selCat = cats.find((c) => c.id === selId) || null;
  D.catToolbar.hidden = !selCat;
  if (selCat) {
    const idx = cats.indexOf(selCat);
    D.catToolbarName.textContent = selCat.name;
    D.catUpBtn.disabled = idx <= 0;
    D.catDownBtn.disabled = idx >= cats.length - 1;
  }

  // 문제 머리(등록 버튼)
  D.problemHead.hidden = !selCat;
  if (selCat) D.problemHeadTitle.textContent = `${selCat.name} 문제`;
}

function renderCatForm() {
  const f = A.catForm;
  D.catForm.hidden = !f.open;
  if (!f.open) {
    D.catFormError.hidden = true;
    D.catFormError.textContent = '';
    return;
  }
  D.catFormLabel.textContent = f.mode === 'rename' ? '카테고리 이름 바꾸기' : '새 카테고리 이름';
  D.catFormInput.placeholder = f.mode === 'rename' ? '예: 공통수학2' : '예: 공통수학1';
  D.catFormSubmit.textContent = f.busy ? '저장 중…' : f.mode === 'rename' ? '바꾸기' : '추가';
  D.catFormSubmit.disabled = f.busy;
  D.catFormCancel.disabled = f.busy;
  D.catFormInput.disabled = f.busy;
  D.catFormError.hidden = !f.error;
  D.catFormError.textContent = f.error || '';
}

/* ======================================================================
   문제 목록
   ====================================================================== */

async function loadProblems(categoryId) {
  const token = ++A.problemToken;
  const subjectId = A.subjectId;
  A.problems = [];
  A.problemsFor = categoryId;
  A.problemsLoading = true;
  A.problemsError = '';
  renderProblemList();

  let db;
  try {
    db = ensureDb();
  } catch (err) {
    A.problemsLoading = false;
    A.problemsError = describeError(err, '문제를 불러오지 못했어요');
    renderProblemList();
    return;
  }

  try {
    const list = await db.listProblems(categoryId);
    if (token !== A.problemToken || subjectId !== A.subjectId) return;
    if (selectedId() !== categoryId) return;
    A.problems = list;
    A.problemsLoading = false;
    renderProblemList();
  } catch (err) {
    if (token !== A.problemToken) return;
    A.problemsLoading = false;
    A.problemsError = describeError(err, '문제를 불러오지 못했어요');
    renderProblemList();
  }
}

function retryLoadProblems() {
  const id = selectedId();
  if (id) loadProblems(id);
}

async function refreshAfterChange(categoryId) {
  const cats = currentCats();
  if (cats.length) loadCounts(A.subjectId, cats);
  if (categoryId) await loadProblems(categoryId);
}

async function handleDeleteProblem(problem) {
  const ok = await confirmDialog({
    title: '문제 삭제',
    message: `${problem.number != null ? `${problem.number}번 ` : ''}문제를 삭제할까요? 삭제하면 되돌릴 수 없어요.`,
    okLabel: '삭제',
    cancelLabel: '취소',
    danger: true,
  });
  if (!ok) return;
  try {
    await ensureDb().deleteProblem(problem.id);
    A.hooks.showToast('문제를 삭제했어요');
    await refreshAfterChange(A.selected[A.subjectId]);
  } catch (err) {
    A.hooks.showToast(describeError(err, '문제를 삭제하지 못했어요'));
  }
}

function renderProblemList() {
  const cats = currentCats();
  const selId = selectedId();
  const hasCat = !!selId && cats.some((c) => c.id === selId);

  D.problemHead.hidden = !hasCat;
  if (hasCat) {
    const cat = cats.find((c) => c.id === selId);
    D.problemHeadTitle.textContent = `${cat.name} 문제`;
  }

  D.problemList.textContent = '';
  D.problemError.hidden = true;
  D.problemError.textContent = '';

  if (!hasCat) return;

  if (A.problemsLoading) {
    D.problemList.append(
      mk('div', { class: 'list-note' }, mk('span', { class: 'spinner small', 'aria-hidden': 'true' }), '문제를 불러오는 중…'),
    );
    return;
  }

  if (A.problemsError) {
    D.problemError.hidden = false;
    D.problemError.textContent = A.problemsError;
    D.problemList.append(
      mk('button', { type: 'button', class: 'btn btn-ghost btn-sm', dataset: { act: 'retry-problems' }, text: '다시 시도' }),
    );
    return;
  }

  if (A.problemsFor !== selId) return;

  if (A.problems.length === 0) {
    D.problemList.append(
      mk(
        'div',
        { class: 'empty-card' },
        mk('p', { class: 'empty-text', text: '이 카테고리에는 아직 문제가 없어요. 사진·풀이·힌트로 첫 문제를 등록해 보세요.' }),
        mk('button', { type: 'button', class: 'btn btn-primary btn-sm', dataset: { act: 'create' }, text: '+ 문제 등록' }),
      ),
    );
    return;
  }

  for (const p of A.problems) {
    const hintCount = Array.isArray(p.hints) ? p.hints.filter((h) => String(h).trim()).length : 0;
    const isObjective = Array.isArray(p.choices) && p.choices.length > 0;
    const firstImage = Array.isArray(p.images) && p.images.length ? p.images[0] : '';
    const card = mk(
      'article',
      { class: 'problem-card', dataset: { id: p.id } },
      mk(
        'div',
        { class: 'problem-thumb-wrap' },
        firstImage
          ? mk('img', { class: 'problem-thumb', src: firstImage, alt: `${p.number != null ? `${p.number}번 ` : ''}문제 사진`, loading: 'lazy' })
          : mk('div', { class: 'problem-thumb is-empty', text: '사진 없음' }),
      ),
      mk(
        'div',
        { class: 'problem-info' },
        mk(
          'div',
          { class: 'problem-top' },
          mk('span', { class: 'problem-num', text: p.number != null ? `${p.number}번` : '번호 없음' }),
          isObjective ? mk('span', { class: 'problem-tag', text: '객관식' }) : null,
        ),
        mk('p', { class: 'problem-answer', text: `정답: ${p.answer || '(비어 있음)'}`, title: p.answer || '' }),
        mk('p', { class: 'problem-meta', text: hintCount > 0 ? `힌트 ${hintCount}개` : '힌트 없음' }),
      ),
      mk(
        'div',
        { class: 'problem-actions' },
        mk('button', { type: 'button', class: 'btn btn-sm btn-ghost', dataset: { act: 'edit', id: p.id }, text: '수정' }),
        mk('button', { type: 'button', class: 'btn btn-sm btn-danger-soft', dataset: { act: 'delete', id: p.id }, text: '삭제' }),
      ),
    );
    D.problemList.append(card);
  }
}

function onProblemListClick(ev) {
  const btn = ev.target.closest('button[data-act]');
  if (!btn) return;
  const act = btn.dataset.act;
  if (act === 'create') {
    openCreateSheet(btn);
  } else if (act === 'retry-problems') {
    retryLoadProblems();
  } else if (act === 'edit') {
    const p = A.problems.find((x) => x.id === btn.dataset.id);
    if (p) openEditSheet(p, btn);
  } else if (act === 'delete') {
    const p = A.problems.find((x) => x.id === btn.dataset.id);
    if (p) handleDeleteProblem(p);
  }
}

/* ======================================================================
   사진 압축
   ====================================================================== */

async function decodeImage(file) {
  if (typeof createImageBitmap === 'function') {
    try {
      const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
      return {
        source: bmp,
        width: bmp.width,
        height: bmp.height,
        close: () => {
          try {
            if (bmp && typeof bmp.close === 'function') bmp.close();
          } catch (err) {
            /* noop */
          }
        },
      };
    } catch (err) {
      /* 이 브라우저가 옵션을 못 받으면 <img> 로 대신한다 */
    }
  }
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise((resolve, reject) => {
      const im = new Image();
      im.onload = () => resolve(im);
      im.onerror = () => reject(new Error('decode'));
      im.src = url;
    });
    return {
      source: img,
      width: img.naturalWidth || img.width,
      height: img.naturalHeight || img.height,
      close: () => URL.revokeObjectURL(url),
    };
  } catch (err) {
    URL.revokeObjectURL(url);
    throw err;
  }
}

/** 장변 ≤ 1400px, 품질 0.8→0.6, 그래도 길면 크기를 줄여 dataURL 길이 ≤ 230,000자 목표 */
async function compressImage(file) {
  const img = await decodeImage(file);
  try {
    if (!img.width || !img.height) throw new Error('empty');
    const scale0 = Math.min(1, MAX_EDGE / Math.max(img.width, img.height));
    let w = Math.max(1, Math.round(img.width * scale0));
    let h = Math.max(1, Math.round(img.height * scale0));

    const canvas = document.createElement('canvas');
    const ctx2d = canvas.getContext('2d');
    if (!ctx2d) throw new Error('canvas');
    const qualities = [0.8, 0.7, 0.6];
    let fallback = '';

    for (let round = 0; round < 8; round += 1) {
      canvas.width = w;
      canvas.height = h;
      ctx2d.fillStyle = '#ffffff';
      ctx2d.fillRect(0, 0, w, h);
      ctx2d.drawImage(img.source, 0, 0, w, h);

      for (const q of qualities) {
        const dataUrl = canvas.toDataURL('image/jpeg', q);
        if (dataUrl.length <= MAX_IMAGE_CHARS) return dataUrl;
        fallback = dataUrl;
      }
      if (Math.max(w, h) <= 360) break;
      w = Math.max(1, Math.round(w * 0.82));
      h = Math.max(1, Math.round(h * 0.82));
    }
    return fallback;
  } finally {
    img.close();
  }
}

async function handlePhotoFiles(fileList) {
  const s = A.sheet;
  if (!s || s.photoBusy) return;
  const files = Array.from(fileList || []);
  if (!files.length) return;

  s.photoError = '';
  const remaining = MAX_PHOTOS - s.images.length;
  if (remaining <= 0) {
    s.photoError = '사진은 최대 3장까지 넣을 수 있어요.';
    renderPhotos();
    return;
  }
  const accepted = files.slice(0, remaining);
  const skipped = files.length - accepted.length;

  s.photoBusy = true;
  renderPhotos();

  const errors = [];
  for (const file of accepted) {
    if (file.type && !file.type.startsWith('image/')) {
      errors.push('사진 파일만 넣을 수 있어요.');
      continue;
    }
    const currentTotal = s.images.reduce((n, u) => n + u.length, 0);
    if (currentTotal >= MAX_TOTAL_CHARS) {
      errors.push('사진이 너무 커요. 장수를 줄이거나 다시 찍어 주세요.');
      break;
    }
    try {
      const dataUrl = await compressImage(file);
      if (!dataUrl) {
        errors.push('사진을 읽지 못했어요. 다른 사진으로 다시 시도해 주세요.');
        continue;
      }
      const nextTotal = s.images.reduce((n, u) => n + u.length, 0) + dataUrl.length;
      if (nextTotal > MAX_TOTAL_CHARS) {
        errors.push('사진이 너무 커요. 장수를 줄이거나 다시 찍어 주세요.');
        continue;
      }
      s.images.push(dataUrl);
    } catch (err) {
      errors.push('사진을 읽지 못했어요. 다른 사진으로 다시 시도해 주세요.');
    }
  }
  if (skipped > 0) errors.push(`사진은 최대 3장까지라 ${skipped}장은 넣지 않았어요.`);

  s.photoBusy = false;
  s.photoError = errors.join(' ');
  if (A.sheet !== s) return;
  renderPhotos();
}

function renderPhotos() {
  const s = A.sheet;
  if (!s) return;
  D.photoList.textContent = '';
  s.images.forEach((url, i) => {
    D.photoList.append(
      mk(
        'div',
        { class: 'photo-item' },
        mk('img', { class: 'photo-thumb', src: url, alt: `사진 ${i + 1}` }),
        mk('button', {
          type: 'button',
          class: 'photo-remove',
          'aria-label': `사진 ${i + 1} 삭제`,
          dataset: { i: String(i) },
          text: '×',
        }),
      ),
    );
  });
  D.photoList.hidden = s.images.length === 0;
  D.photoAddBtn.disabled = s.photoBusy || s.images.length >= MAX_PHOTOS;
  D.photoAddBtn.textContent = s.photoBusy ? '사진을 줄이는 중…' : '+ 사진 추가';
  D.photoCount.textContent = `${s.images.length} / ${MAX_PHOTOS}장`;
  D.photoError.hidden = !s.photoError;
  D.photoError.textContent = s.photoError || '';
}

/* ======================================================================
   문제 등록/수정 시트
   ====================================================================== */

function sheetFingerprint(s) {
  return JSON.stringify({
    images: s.images,
    solution: s.solution,
    answer: s.answer,
    useChoices: s.useChoices,
    choices: s.choices,
    answerIndex: s.answerIndex,
    hints: s.hints,
  });
}

function baseSheet(extra) {
  return Object.assign(
    {
      mode: 'create',
      problemId: null,
      number: null,
      createdAt: null,
      categoryId: null,
      categoryName: '',
      images: [],
      solution: '',
      answer: '',
      useChoices: false,
      choices: [],
      answerIndex: null,
      hints: [],
      solutionPreview: false,
      busy: false,
      photoBusy: false,
      photoError: '',
      formError: '',
      aiBusy: false,
      aiMessage: '',
      aiError: '',
      aiTried: false,
    },
    extra || {},
  );
}

function openCreateSheet(triggerEl) {
  const cat = currentCats().find((c) => c.id === selectedId());
  if (!cat) {
    A.hooks.showToast('먼저 카테고리를 추가해 주세요');
    return;
  }
  openSheet(
    baseSheet({
      mode: 'create',
      categoryId: cat.id,
      categoryName: cat.name,
    }),
    triggerEl,
  );
}

function openEditSheet(problem, triggerEl) {
  const images = Array.isArray(problem.images) ? problem.images.slice() : [];
  const useChoices = Array.isArray(problem.choices) && problem.choices.length > 0;
  const catId = problem.categoryId || selectedId();
  const cat = currentCats().find((c) => c.id === catId);
  openSheet(
    baseSheet({
      mode: 'edit',
      problemId: problem.id,
      number: problem.number != null ? problem.number : null,
      createdAt: problem.createdAt || null,
      categoryId: catId,
      categoryName: cat ? cat.name : '',
      images,
      solution: typeof problem.solution === 'string' ? problem.solution : '',
      answer: typeof problem.answer === 'string' ? problem.answer : '',
      useChoices,
      choices: useChoices ? problem.choices.map((c) => String(c)) : [],
      answerIndex: useChoices && Number.isInteger(problem.answerIndex) ? problem.answerIndex : null,
      hints: Array.isArray(problem.hints) ? problem.hints.map((h) => String(h)) : [],
    }),
    triggerEl,
  );
}

function openSheet(sheet, triggerEl) {
  A.sheet = sheet;
  A.lastTrigger = triggerEl || null;
  A.sheetBaseline = sheetFingerprint(sheet);

  D.sheetTitle.textContent = sheet.mode === 'create' ? '문제 등록' : `문제 수정 · ${sheet.number != null ? `${sheet.number}번` : ''}`;
  D.solutionInput.value = sheet.solution;
  D.answerInput.value = sheet.answer;
  D.choicesToggle.checked = sheet.useChoices;
  D.choicesArea.hidden = !sheet.useChoices;
  D.sheetError.hidden = true;
  D.sheetError.textContent = '';
  D.sheetBody.scrollTop = 0;

  D.problemSheet.hidden = false;
  syncAdminSheetOpen();

  renderPhotos();
  renderSolutionPreview();
  renderChoices();
  renderHints();
  renderSheetFooter();
  autosize(D.solutionInput);

  window.setTimeout(() => {
    try {
      D.sheetCard.focus({ preventScroll: true });
    } catch (err) {
      /* noop */
    }
  }, 40);
}

function syncSheetFromDom() {
  const s = A.sheet;
  if (!s) return;
  s.solution = D.solutionInput.value;
  s.answer = D.answerInput.value;
  s.useChoices = !!D.choicesToggle.checked;
  D.choicesList.querySelectorAll('input.choice-input').forEach((inp) => {
    const i = Number(inp.dataset.i);
    if (Number.isInteger(i) && i >= 0 && i < s.choices.length) s.choices[i] = inp.value;
  });
  D.hintsList.querySelectorAll('textarea.hint-input').forEach((ta) => {
    const i = Number(ta.dataset.i);
    if (Number.isInteger(i) && i >= 0 && i < s.hints.length) s.hints[i] = ta.value;
  });
}

function isSheetDirty() {
  const s = A.sheet;
  if (!s) return false;
  syncSheetFromDom();
  return sheetFingerprint(s) !== A.sheetBaseline;
}

function requestCloseSheet() {
  const s = A.sheet;
  if (!s || s.busy) return;
  if (isSheetDirty()) {
    confirmDialog({
      title: '저장하지 않고 닫을까요?',
      message: '지금 닫으면 적은 내용이 사라져요.',
      okLabel: '닫기',
      cancelLabel: '계속 적기',
      danger: true,
    }).then((ok) => {
      if (ok) closeSheetForce();
    });
    return;
  }
  closeSheetForce();
}

function closeSheetForce() {
  A.sheet = null;
  A.sheetBaseline = '';
  if (A.previewTimer) {
    window.clearTimeout(A.previewTimer);
    A.previewTimer = null;
  }
  D.problemSheet.hidden = true;
  syncAdminSheetOpen();
  D.photoInput.value = '';
  const trigger = A.lastTrigger;
  A.lastTrigger = null;
  if (trigger && trigger.isConnected && typeof trigger.focus === 'function') {
    try {
      trigger.focus({ preventScroll: true });
    } catch (err) {
      /* noop */
    }
  }
}

/* ---------- 풀이 미리보기 ---------- */

function renderSolutionPreview() {
  const s = A.sheet;
  if (!s) return;
  const open = !!s.solutionPreview;
  D.solutionPreview.hidden = !open;
  D.solutionPreviewToggle.textContent = open ? '미리보기 닫기' : '미리보기';
  D.solutionPreviewToggle.setAttribute('aria-pressed', open ? 'true' : 'false');
  if (!open) return;

  const text = D.solutionInput.value;
  D.solutionPreview.textContent = text.trim() ? text : '미리 볼 풀이가 아직 없어요.';
  if (text.trim() && typeof window.renderMathInElement === 'function') {
    try {
      window.renderMathInElement(D.solutionPreview, {
        delimiters: [
          { left: '$$', right: '$$', display: true },
          { left: '$', right: '$', display: false },
        ],
        throwOnError: false,
      });
    } catch (err) {
      /* 수식이 깨져도 글은 그대로 보인다 */
    }
  }
}

function toggleSolutionPreview() {
  const s = A.sheet;
  if (!s) return;
  s.solutionPreview = !s.solutionPreview;
  renderSolutionPreview();
}

/* ---------- 보기(객관식) ---------- */

function renderChoices() {
  const s = A.sheet;
  if (!s) return;
  D.choicesArea.hidden = !s.useChoices;
  D.choicesToggle.checked = s.useChoices;
  D.choicesList.textContent = '';
  if (!s.useChoices) return;

  s.choices.forEach((text, i) => {
    const checked = s.answerIndex === i;
    const radio = mk('input', {
      type: 'radio',
      name: 'sheet-answer-index',
      class: 'choice-radio-input',
      value: String(i),
      dataset: { i: String(i) },
      'aria-label': `${i + 1}번 보기를 정답으로`,
    });
    radio.checked = checked;
    const row = mk(
      'div',
      { class: `choice-row${checked ? ' is-answer' : ''}` },
      mk('label', { class: 'choice-radio' }, radio, mk('span', { class: 'choice-radio-dot', 'aria-hidden': 'true' })),
      mk('input', {
        type: 'text',
        class: 'input choice-input',
        value: text,
        dataset: { i: String(i) },
        placeholder: `보기 ${i + 1}`,
        'aria-label': `보기 ${i + 1}`,
        autocomplete: 'off',
      }),
      mk('button', {
        type: 'button',
        class: 'icon-btn choice-remove',
        dataset: { i: String(i) },
        'aria-label': `보기 ${i + 1} 삭제`,
        disabled: s.choices.length <= 2,
        text: '×',
      }),
    );
    D.choicesList.append(row);
  });

  D.choiceAddBtn.hidden = s.choices.length >= 5;
  D.choiceAddBtn.disabled = s.choices.length >= 5;
  D.choicesCount.textContent = `${s.choices.length} / 5개`;
  D.choicesAnswerNote.textContent =
    s.answerIndex == null
      ? '왼쪽 동그라미를 눌러 정답 보기를 정해 주세요. (필수)'
      : `정답으로 고른 보기: ${s.answerIndex + 1}번`;
}

function onChoicesToggle() {
  const s = A.sheet;
  if (!s) return;
  s.useChoices = !!D.choicesToggle.checked;
  if (s.useChoices && s.choices.length < 2) s.choices = ['', ''];
  if (!s.useChoices) {
    // 껐다 켜도 고른 보기는 남겨 둔다 (저장할 때만 주관식으로 보냄)
  }
  renderChoices();
}

function onChoicesListInput(ev) {
  const s = A.sheet;
  if (!s) return;
  const inp = ev.target.closest('input.choice-input');
  if (!inp) return;
  const i = Number(inp.dataset.i);
  if (Number.isInteger(i) && i >= 0 && i < s.choices.length) s.choices[i] = inp.value;
}

function onChoicesListChange(ev) {
  const s = A.sheet;
  if (!s) return;
  const radio = ev.target.closest('input.choice-radio-input');
  if (!radio) return;
  const i = Number(radio.dataset.i);
  if (!Number.isInteger(i) || i < 0 || i >= s.choices.length) return;
  s.answerIndex = i;
  renderChoices();
}

function onChoicesListClick(ev) {
  const s = A.sheet;
  if (!s) return;
  const btn = ev.target.closest('.choice-remove');
  if (!btn) return;
  if (s.choices.length <= 2) return;
  const i = Number(btn.dataset.i);
  if (!Number.isInteger(i) || i < 0 || i >= s.choices.length) return;
  s.choices.splice(i, 1);
  if (s.answerIndex === i) s.answerIndex = null;
  else if (s.answerIndex != null && s.answerIndex > i) s.answerIndex -= 1;
  renderChoices();
}

function addChoice() {
  const s = A.sheet;
  if (!s || s.choices.length >= 5) return;
  s.choices.push('');
  renderChoices();
  const inputs = D.choicesList.querySelectorAll('input.choice-input');
  const last = inputs[inputs.length - 1];
  if (last) {
    try {
      last.focus();
    } catch (err) {
      /* noop */
    }
  }
}

/* ---------- 힌트 ---------- */

function renderHints() {
  const s = A.sheet;
  if (!s) return;
  D.hintsList.textContent = '';
  s.hints.forEach((text, i) => {
    const ta = mk('textarea', {
      class: 'input textarea auto-grow hint-input',
      rows: '2',
      dataset: { i: String(i) },
      placeholder: '학생이 스스로 생각할 수 있게 이끄는 짧은 문장 1~2개',
      'aria-label': `힌트 ${i + 1}`,
    });
    ta.value = text;
    D.hintsList.append(
      mk(
        'div',
        { class: 'hint-row' },
        mk(
          'div',
          { class: 'hint-row-head' },
          mk('span', { class: 'hint-tag', text: `힌트 ${i + 1}` }),
          mk('button', {
            type: 'button',
            class: 'icon-btn hint-remove',
            dataset: { i: String(i) },
            'aria-label': `힌트 ${i + 1} 삭제`,
            text: '×',
          }),
        ),
        ta,
      ),
    );
  });
  D.hintsEmpty.hidden = s.hints.length > 0;
  D.hintAddBtn.hidden = s.hints.length >= 3;
  D.hintAddBtn.disabled = s.hints.length >= 3;

  D.aiHintsBtn.disabled = !!s.aiBusy;
  D.aiHintsBtn.textContent = s.aiBusy ? '✨ 힌트 만드는 중…' : '✨ AI 힌트 초안 만들기';
  D.aiHintsStatus.hidden = !s.aiBusy && !s.aiMessage;
  D.aiHintsStatus.textContent = s.aiBusy ? 'AI가 문제를 읽고 힌트를 만드는 중… (10~30초)' : s.aiMessage || '';
  D.aiHintsStatus.classList.toggle('is-busy', !!s.aiBusy);
  D.aiHintsError.hidden = !s.aiError;
  D.aiHintsError.textContent = s.aiError || '';

  D.hintsList.querySelectorAll('textarea').forEach(autosize);
}

function onHintsInput(ev) {
  const s = A.sheet;
  if (!s) return;
  const ta = ev.target.closest('textarea.hint-input');
  if (!ta) return;
  const i = Number(ta.dataset.i);
  if (Number.isInteger(i) && i >= 0 && i < s.hints.length) s.hints[i] = ta.value;
  autosize(ta);
}

function onHintsClick(ev) {
  const s = A.sheet;
  if (!s) return;
  const btn = ev.target.closest('.hint-remove');
  if (!btn) return;
  const i = Number(btn.dataset.i);
  if (!Number.isInteger(i) || i < 0 || i >= s.hints.length) return;
  s.hints.splice(i, 1);
  renderHints();
}

function addHint() {
  const s = A.sheet;
  if (!s || s.hints.length >= 3) return;
  s.hints.push('');
  renderHints();
  const areas = D.hintsList.querySelectorAll('textarea.hint-input');
  const last = areas[areas.length - 1];
  if (last) {
    try {
      last.focus();
    } catch (err) {
      /* noop */
    }
  }
}

/* ---------- AI 힌트 (Gemini 요청은 앱이 만들고 Worker는 그대로 중계) ---------- */

function buildHintsGeminiRequest(s) {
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

  const solution = String(s.solution || '').trim();
  const answer = String(s.answer || '').trim();
  const category = s.categoryName || '';
  const prompt = [
    `과목: ${subjectLabelOf(A.subjectId)}${category ? ` / 단원: ${category}` : ''}`,
    '아래는 문제 사진이고, 이어서 선생님이 적은 풀이와 정답이 있다.',
    '이 문제의 힌트를 JSON 배열로 만들어라.',
    solution ? `\n[선생님 풀이]\n${solution}` : '',
    answer ? `\n[정답]\n${answer}` : '',
  ].join('\n');

  const imageParts = (s.images || [])
    .map((img) => {
      const m = String(img || '').match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
      return m ? { inline_data: { mime_type: m[1], data: m[2] } } : null;
    })
    .filter(Boolean)
    .slice(0, 4);

  return {
    systemInstruction: { parts: [{ text: systemText }] },
    contents: [{ role: 'user', parts: [{ text: prompt }, ...imageParts] }],
    generationConfig: { temperature: 0.5, maxOutputTokens: 2048, responseMimeType: 'application/json' },
  };
}

function parseHintsFromGemini(data) {
  try {
    const cand = data && data.candidates && data.candidates[0];
    const text = cand && cand.content && Array.isArray(cand.content.parts)
      ? cand.content.parts.map((p) => p.text || '').join('') : '';
    if (!text) return [];
    let arr = null;
    try { arr = JSON.parse(text); } catch (_) {
      const m = text.match(/```(?:json)?\s*([\s\S]*?)```/);
      if (m) { try { arr = JSON.parse(m[1]); } catch (_) {} }
    }
    if (arr && !Array.isArray(arr) && Array.isArray(arr.hints)) arr = arr.hints;
    if (!Array.isArray(arr)) {
      arr = text.split(/\n+/).map((x) => x.replace(/^[-*\d.\s]+/, '').trim()).filter(Boolean);
    }
    return arr.map((h) => String(h).trim()).filter(Boolean).slice(0, 3);
  } catch (_) {
    return [];
  }
}

async function handleAiHints() {
  const s = A.sheet;
  if (!s || s.aiBusy) return;
  syncSheetFromDom();
  s.aiError = '';
  s.aiMessage = '';

  if (s.images.length === 0) {
    s.aiError = '사진을 먼저 추가해 주세요.';
    renderHints();
    return;
  }
  const solution = s.solution.trim();
  const answer = s.answer.trim();
  if (!solution && !answer) {
    s.aiError = '정답이나 풀이를 먼저 적어 주세요. 힌트를 만들 재료가 필요해요.';
    renderHints();
    return;
  }

  const fb = A.hooks.getFirebase();
  if (!fb || !fb.auth || !fb.auth.currentUser) {
    s.aiError = '로그인 정보가 없어요. 로그아웃했다가 다시 로그인해 주세요.';
    renderHints();
    return;
  }

  if (s.hints.some((h) => String(h).trim())) {
    const ok = await confirmDialog({
      title: '힌트를 바꿀까요?',
      message: '지금 쓴 힌트가 있어요. AI가 만든 힌트로 덮어쓸까요?',
      okLabel: '덮어쓰기',
      cancelLabel: '취소',
    });
    if (!ok) return;
    if (A.sheet !== s) return;
  }

  s.aiBusy = true;
  s.aiTried = true;
  renderHints();

  try {
    const token = await fb.authMod.getIdToken(fb.auth.currentUser, true);
    const geminiBody = buildHintsGeminiRequest(s);
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), AI_TIMEOUT_MS);
    let res;
    try {
      res = await fetch(`${WORKER_URL}/api/gemini`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify(geminiBody),
        signal: controller.signal,
      });
    } finally {
      window.clearTimeout(timer);
    }
    const data = await res.json().catch(() => null);
    if (A.sheet !== s) return;

    if (!res.ok) {
      if (res.status === 401) {
        s.aiError = '로그인이 만료됐어요. 로그아웃했다가 다시 로그인한 뒤 시도해 주세요.';
      } else {
        let msg = `서버 오류 (${res.status})`;
        if (data && data.error) {
          msg = typeof data.error === 'string' ? data.error : (data.error.message || msg);
        }
        s.aiError = `AI 서버 오류: ${msg}`;
      }
    } else {
      const hints = parseHintsFromGemini(data);
      if (hints.length === 0) {
        s.aiError = 'AI가 힌트를 만들지 못했어요. 다시 시도해 주세요.';
      } else {
        s.hints = hints;
        s.aiMessage = 'AI가 만든 힌트예요. 고치거나 지운 뒤 저장해 주세요.';
      }
    }
  } catch (err) {
    if (A.sheet !== s) return;
    if (err && err.name === 'AbortError') {
      s.aiError = 'AI가 너무 오래 걸려요. 잠시 후 다시 시도해 주세요.';
    } else {
      s.aiError = 'AI 서버에 닿지 못했어요. 인터넷 연결을 확인해 주세요.';
    }
  } finally {
    if (A.sheet === s) {
      s.aiBusy = false;
      renderHints();
    }
  }
}

/* ---------- 오류 표시 / 저장 ---------- */

function renderSheetError() {
  const s = A.sheet;
  if (!s) return;
  D.sheetError.hidden = !s.formError;
  D.sheetError.textContent = s.formError || '';
}

function renderSheetFooter() {
  const s = A.sheet;
  if (!s) return;
  D.sheetSaveBtn.disabled = !!s.busy;
  D.sheetSaveBtn.textContent = s.busy ? '저장 중…' : '저장';
  D.sheetCancelBtn.disabled = !!s.busy;
  D.sheetCloseBtn.disabled = !!s.busy;
  renderSheetError();
}

function showSheetError(message, focusEl) {
  const s = A.sheet;
  if (!s) return;
  s.formError = message;
  renderSheetError();
  if (focusEl && typeof focusEl.focus === 'function') {
    try {
      focusEl.focus();
    } catch (err) {
      /* noop */
    }
  }
}

async function handleSave() {
  const s = A.sheet;
  if (!s || s.busy) return;
  syncSheetFromDom();
  s.formError = '';
  s.photoError = '';
  renderSheetError();
  renderPhotos();

  if (s.images.length === 0) {
    s.photoError = '사진을 추가해 주세요.';
    renderPhotos();
    showSheetError('사진을 추가해 주세요.');
    return;
  }
  const totalLen = s.images.reduce((n, u) => n + u.length, 0);
  if (totalLen > MAX_TOTAL_CHARS) {
    s.photoError = '사진이 너무 커요. 장수를 줄이거나 다시 찍어 주세요.';
    renderPhotos();
    showSheetError('사진이 너무 커요. 장수를 줄이거나 다시 찍어 주세요.');
    return;
  }
  if (!s.answer.trim()) {
    showSheetError('정답을 입력해 주세요.', D.answerInput);
    return;
  }

  let choices = [];
  let answerIndex = null;
  if (s.useChoices) {
    if (s.choices.length < 2) {
      showSheetError('보기는 2개 이상 넣어 주세요.');
      return;
    }
    choices = s.choices.map((c) => String(c).trim());
    if (choices.some((c) => !c)) {
      showSheetError('보기 내용을 모두 채워 주세요.');
      const empty = Array.from(D.choicesList.querySelectorAll('input.choice-input')).find((inp) => !inp.value.trim());
      if (empty) {
        try {
          empty.focus();
        } catch (err) {
          /* noop */
        }
      }
      return;
    }
    if (s.answerIndex == null || !(s.answerIndex >= 0 && s.answerIndex < choices.length)) {
      showSheetError('정답 보기를 하나 골라 주세요. (왼쪽 동그라미)');
      return;
    }
    answerIndex = s.answerIndex;
  } else {
    choices = [];
    answerIndex = null;
  }

  const hints = s.hints
    .map((h) => String(h).trim())
    .filter(Boolean)
    .slice(0, 3);

  if (hints.length === 0 && !s.aiTried) {
    const ok = await confirmDialog({
      title: '힌트 없이 저장할까요?',
      message: '힌트를 넣으면 학생이 막혔을 때 도움을 받아요. 지금 저장하면 힌트 없이 등록돼요.',
      okLabel: '힌트 없이 저장',
      cancelLabel: '돌아가기',
    });
    if (!ok) return;
    if (A.sheet !== s) return;
  } else if (hints.length === 0 && s.aiTried) {
    const ok = await confirmDialog({
      title: '힌트 없이 저장할까요?',
      message: '지금은 힌트가 비어 있어요. 힌트 없이 저장하면 학생이 힌트를 볼 수 없어요.',
      okLabel: '힌트 없이 저장',
      cancelLabel: '돌아가기',
    });
    if (!ok) return;
    if (A.sheet !== s) return;
  }

  const solution = s.solution;
  const answer = s.answer.trim();
  const payloadBase = {
    images: s.images.slice(),
    solution,
    answer,
    choices,
    answerIndex,
    hints,
  };

  s.busy = true;
  renderSheetFooter();

  try {
    const db = ensureDb();
    const now = new Date().toISOString();
    if (s.mode === 'create') {
      const loaded = A.problemsFor === s.categoryId ? A.problems : null;
      const number = await db.nextNumber(s.categoryId, loaded);
      await db.createProblem(
        Object.assign({}, payloadBase, {
          subject: A.subjectId,
          categoryId: s.categoryId,
          number,
          createdAt: now,
          updatedAt: now,
        }),
      );
    } else {
      await db.updateProblem(
        s.problemId,
        Object.assign({}, payloadBase, {
          updatedAt: now,
        }),
      );
    }
    const catId = s.categoryId;
    closeSheetForce();
    A.hooks.showToast('저장했어요');
    await refreshAfterChange(catId);
  } catch (err) {
    if (A.sheet !== s) return;
    s.busy = false;
    renderSheetFooter();
    showSheetError(describeSaveError(err));
  }
}

/* ======================================================================
   5단계: 동생 현황 (읽기 전용 시트 · 동생 아이디어 상세 시트)
   ====================================================================== */

/** 관리자 화면의 시트(문제 시트 · 동생 현황 · 동생 아이디어) 중 하나라도 열려 있으면 body.sheet-open */
function syncAdminSheetOpen() {
  const any =
    (D.problemSheet && !D.problemSheet.hidden) ||
    (D.brotherLayer && !D.brotherLayer.hidden) ||
    (D.biLayer && !D.biLayer.hidden);
  document.body.classList.toggle('sheet-open', !!any);
}

function openBrotherStatus() {
  const b = A.brother;
  closeBrotherIdeaDetail();
  b.open = true;
  D.brotherLayer.hidden = false;
  syncAdminSheetOpen();
  try {
    D.brotherClose.focus();
  } catch (err) {
    /* noop */
  }
  // 열 때마다 새로 읽는다 — 그동안 동생이 푼 기록이 반영되게
  loadBrotherStatus();
}

function closeBrotherStatus() {
  const b = A.brother;
  b.token += 1; // 진행 중인 로드 결과는 버린다
  b.open = false;
  b.ideaDetailId = null;
  if (D.brotherLayer) D.brotherLayer.hidden = true;
  if (D.biLayer) D.biLayer.hidden = true;
  syncAdminSheetOpen();
}

function newBrotherData() {
  return {
    uid: '',
    progress: {},
    catsBySubject: {},
    countsByCat: {},
    metaById: {},
    ideas: [],
    ideaCats: [],
  };
}

async function loadBrotherStatus() {
  const b = A.brother;
  const token = ++b.token;
  b.status = 'loading';
  b.error = '';
  b.emptyText = '';
  renderBrotherStatus();

  let db;
  try {
    db = ensureDb();
  } catch (err) {
    if (token !== b.token) return;
    b.status = 'error';
    b.error = describeError(err, '동생 현황을 불러오지 못했어요');
    renderBrotherStatus();
    return;
  }

  try {
    // 1) 동생 uid 찾기 — users 컬렉션에서 email == USER_EMAIL
    const user = await db.findUserByEmail(USER_EMAIL);
    if (token !== b.token) return;
    if (!user || !user.uid) {
      b.status = 'empty';
      b.emptyText = '동생이 아직 앱에서 문제를 풀지 않았어요';
      b.data = newBrotherData();
      renderBrotherStatus();
      return;
    }
    const uid = String(user.uid);

    // 2) 진행 기록 · 아이디어 · 세부 카테고리 (동생 uid 아래, 관리자 읽기 허용)
    const results = await Promise.all([
      db.getAllProgress(uid),
      db.getAllIdeas(uid),
      db.listIdeaCategories(uid),
    ]);
    if (token !== b.token) return;
    const progress = results[0] && typeof results[0] === 'object' ? results[0] : {};
    const ideas = Array.isArray(results[1]) ? results[1] : [];
    const ideaCats = Array.isArray(results[2]) ? results[2] : [];

    // 3) 과목별 카테고리(이름·순서)와 카테고리별 문제 수(count 쿼리 — 문제 문서를 내려받지 않는다)
    const catsBySubject = {};
    for (const s of SUBJECTS) {
      const cats = await db.listCategories(s.id);
      if (token !== b.token) return;
      catsBySubject[s.id] = Array.isArray(cats) ? cats : [];
    }
    const catIds = [];
    for (const s of SUBJECTS) {
      for (const c of catsBySubject[s.id] || []) catIds.push(c.id);
    }
    const countsByCat = catIds.length ? await db.countProblemsByCategory(catIds) : {};
    if (token !== b.token) return;

    // 4) 번호를 보여 줄 문제만 getDoc — 틀린 문제 전부와 아이디어에 연결된 문제
    const metaIds = [];
    const needMeta = (pid) => {
      if (!pid || typeof pid !== 'string') return;
      if (metaIds.includes(pid)) return;
      metaIds.push(pid);
    };
    for (const key of Object.keys(progress)) {
      const rec = progress[key];
      if (rec && rec.status === 'incorrect') needMeta(String(rec.problemId || key));
    }
    for (const it of ideas) {
      for (const pid of Array.isArray(it && it.problemIds) ? it.problemIds : []) needMeta(pid);
    }
    const metaById = {};
    await Promise.all(
      metaIds.map(async (pid) => {
        try {
          metaById[pid] = await db.getProblemMeta(pid);
        } catch (err) {
          metaById[pid] = 'failed';
        }
      }),
    );
    if (token !== b.token) return;

    b.data = { uid, progress, catsBySubject, countsByCat, metaById, ideas, ideaCats };
    b.status = 'ready';
    renderBrotherStatus();
  } catch (err) {
    if (token !== b.token) return;
    b.status = 'error';
    b.error = describeError(err, '동생 현황을 불러오지 못했어요');
    renderBrotherStatus();
  }
}

function brotherIdeaSubjectCats(d) {
  return Array.isArray(d && d.ideaCats) ? d.ideaCats : [];
}

function brotherIdeaCatName(idea, d) {
  if (!idea || !idea.categoryId) return '미분류';
  const cat = brotherIdeaSubjectCats(d).find((c) => c && c.id === idea.categoryId);
  return cat && cat.name ? String(cat.name) : '미분류';
}

/** 동생 아이디어에 연결된 문제 라벨 목록 — '수학 · 공통수학1 · 3번' (읽기 전용 글자) */
function brotherIdeaProblemLabels(idea, d) {
  const pids = Array.isArray(idea && idea.problemIds) ? idea.problemIds : [];
  const out = [];
  for (const pid of pids) {
    const meta = d && d.metaById ? d.metaById[pid] : undefined;
    if (meta && typeof meta === 'object') {
      const cats = (d.catsBySubject && d.catsBySubject[meta.subject]) || [];
      const cat = cats.find((c) => c.id === meta.categoryId);
      const parts = [subjectLabelOf(meta.subject)];
      if (cat && cat.name) parts.push(String(cat.name));
      if (meta.number != null) parts.push(`${meta.number}번`);
      out.push(parts.join(' · '));
    } else if (meta === null) {
      out.push('삭제된 문제');
    } else {
      out.push('문제 정보를 불러오지 못했어요');
    }
  }
  return out;
}

function sortBrotherIdeas(list) {
  return (Array.isArray(list) ? list.slice() : []).sort((a, b) => {
    const ua = String((a && a.updatedAt) || '');
    const ub = String((b && b.updatedAt) || '');
    if (ua !== ub) return ua < ub ? 1 : -1;
    const ca = String((a && a.createdAt) || '');
    const cb = String((b && b.createdAt) || '');
    if (ca !== cb) return ca < cb ? 1 : -1;
    return String((a && a.id) || '').localeCompare(String((b && b.id) || ''));
  });
}

function renderBrotherSubjectChips(selected) {
  D.brotherSubjectChips.textContent = '';
  const mkChip = (value, label) => {
    const active = selected === value;
    return mk('button', {
      type: 'button',
      class: `btn-chip brother-subject-chip${active ? ' is-active' : ''}`,
      role: 'tab',
      'aria-selected': active ? 'true' : 'false',
      dataset: { brotherSubject: value },
      text: label,
    });
  };
  D.brotherSubjectChips.append(mkChip('', '전체'));
  for (const s of SUBJECTS) D.brotherSubjectChips.append(mkChip(s.id, s.label));
}

function renderBrotherStatus() {
  if (!D.brotherLayer) return;
  const b = A.brother;
  D.brotherLoading.hidden = b.status !== 'loading';
  D.brotherError.hidden = b.status !== 'error';
  D.brotherErrorText.textContent = b.status === 'error' ? b.error || '' : '';
  D.brotherEmpty.hidden = b.status !== 'empty';
  D.brotherEmptyText.textContent = b.status === 'empty' ? b.emptyText || '' : '';
  D.brotherContent.hidden = b.status !== 'ready';
  D.brotherRefresh.disabled = b.status === 'loading';
  D.brotherRefresh.textContent = b.status === 'loading' ? '불러오는 중…' : '새로고침';
  // 오류일 때만 [다시 시도]가 아니라 본문 숨김 상태에서도 보인다
  if (b.status === 'loading') {
    D.brotherContent.hidden = true;
  }
  if (b.status !== 'ready' || !b.data) return;

  const d = b.data;
  const agg = aggregateBrotherStatus({
    subjects: SUBJECTS,
    catsBySubject: d.catsBySubject,
    countsByCat: d.countsByCat,
    progress: d.progress,
  });
  const t = agg.totals;
  const fmt = (n) => (n == null ? '?' : String(n));

  D.brotherSummary.textContent = `맞음 ${t.correct} · 틀림 ${t.incorrect} · 답 봄 ${t.revealed} · 안 푼 ${fmt(t.none)} (전체 ${fmt(t.total)})`;

  // 과목별 표
  D.brotherSubjectBody.textContent = '';
  for (const s of SUBJECTS) {
    const row = agg.bySubject[s.id];
    if (!row) continue;
    D.brotherSubjectBody.append(
      mk(
        'tr',
        { dataset: { subject: s.id } },
        mk('th', { scope: 'row', text: s.label }),
        mk('td', { class: row.correct ? 'is-correct' : '', text: String(row.correct) }),
        mk('td', { class: row.incorrect ? 'is-incorrect' : '', text: String(row.incorrect) }),
        mk('td', { class: row.revealed ? 'is-revealed' : '', text: String(row.revealed) }),
        mk('td', { text: fmt(row.none) }),
        mk('td', { text: fmt(row.total) }),
      ),
    );
  }

  D.brotherCountNote.hidden = t.unknownCats === 0;
  D.brotherCountNote.textContent =
    t.unknownCats > 0
      ? `문제 수를 확인하지 못한 카테고리가 ${t.unknownCats}개 있어, 그 과목의 안 푼 개수와 전체는 '?'로 표시했어요.`
      : '';

  // 자체 과목 선택 ('' = 전체)
  const selected =
    b.selectedSubject && SUBJECTS.some((s) => s.id === b.selectedSubject) ? b.selectedSubject : '';
  b.selectedSubject = selected;
  renderBrotherSubjectChips(selected);

  // 카테고리별 요약 — 과목을 골랐을 때만
  D.brotherCatBody.textContent = '';
  const catRows = selected ? agg.catRows[selected] || [] : [];
  D.brotherCatTable.hidden = !selected || catRows.length === 0;
  if (!selected) {
    D.brotherCatEmpty.hidden = false;
    D.brotherCatEmpty.textContent = '과목을 고르면 카테고리별 맞음·틀림·안 푼을 볼 수 있어요.';
  } else if (catRows.length === 0) {
    D.brotherCatEmpty.hidden = false;
    D.brotherCatEmpty.textContent = '이 과목에는 아직 카테고리가 없어요.';
  } else {
    D.brotherCatEmpty.hidden = true;
    D.brotherCatEmpty.textContent = '';
    for (const row of catRows) {
      D.brotherCatBody.append(
        mk(
          'tr',
          null,
          mk('th', { scope: 'row', text: row.name || '(이름 없음)' }),
          mk('td', { text: String(row.correct) }),
          mk('td', { text: String(row.incorrect) }),
          mk('td', { text: fmt(row.none) }),
          mk('td', { text: fmt(row.total) }),
        ),
      );
    }
  }

  // 틀린 문제 목록 — 과목을 골랐으면 그 과목만
  const wrongAll = collectWrongRecords({
    subjects: SUBJECTS,
    catsBySubject: d.catsBySubject,
    progress: d.progress,
    metaById: d.metaById,
  });
  const wrong = selected ? wrongAll.filter((w) => w.subject === selected) : wrongAll;
  D.brotherWrongTitle.textContent = selected
    ? `${subjectLabelOf(selected)} · 틀린 문제 ${wrong.length}`
    : `틀린 문제 ${wrong.length}`;
  D.brotherWrongList.textContent = '';
  D.brotherWrongEmpty.hidden = wrong.length > 0;
  D.brotherWrongEmpty.textContent = selected
    ? '이 과목에는 틀린 문제가 없어요.'
    : '틀린 문제가 없어요.';
  for (const w of wrong) {
    const numText =
      w.number != null ? `${w.number}번` : w.deleted ? '삭제된 문제' : w.metaFailed ? '번호 미확인' : '번호 없음';
    const pos = [subjectLabelOf(w.subject), w.categoryName, numText].filter(Boolean).join(' · ');
    const when = formatWhen(w.updatedAt);
    const children = [
      mk(
        'div',
        { class: 'brother-wrong-top' },
        mk('span', { class: 'brother-wrong-pos', text: pos }),
        when ? mk('span', { class: 'brother-wrong-date', text: `최근 ${when}` }) : null,
      ),
    ];
    if (w.verdict === 'uncertain') {
      children.push(
        mk('span', { class: 'brother-wrong-tag is-uncertain', text: 'AI가 확실히 판단하지 못했어요' }),
      );
    }
    children.push(
      mk(
        'p',
        { class: 'brother-wrong-answer' },
        mk('span', { class: 'brother-wrong-label', text: '동생 답' }),
        mk('span', { class: 'brother-wrong-answer-text', text: w.lastAnswer || '(비어 있음)' }),
      ),
    );
    if (w.reason) {
      children.push(
        mk(
          'p',
          { class: 'brother-wrong-reason' },
          mk('span', { class: 'brother-wrong-label', text: 'AI' }),
          mk('span', { class: 'brother-wrong-reason-text', text: w.reason }),
        ),
      );
    }
    D.brotherWrongList.append(mk('article', { class: 'brother-wrong-card', dataset: { problemId: w.problemId } }, children));
  }

  // 동생 아이디어 목록(보기 전용)
  const ideas = sortBrotherIdeas(d.ideas);
  D.brotherIdeasTitle.textContent = `동생 아이디어 ${ideas.length}`;
  D.brotherIdeaList.textContent = '';
  D.brotherIdeaEmpty.hidden = ideas.length > 0;
  for (const idea of ideas) {
    const labels = brotherIdeaProblemLabels(idea, d);
    const when = formatWhen(idea.updatedAt || idea.createdAt);
    const preview = String(idea.text == null ? '' : idea.text).replace(/\s+/g, ' ').trim();
    const metaParts = [];
    if (labels.length) {
      metaParts.push(`연관 문제: ${labels[0]}${labels.length > 1 ? ` 외 ${labels.length - 1}개` : ''}`);
    }
    if (when) metaParts.push(`고친 날 ${when}`);
    D.brotherIdeaList.append(
      mk(
        'button',
        { type: 'button', class: 'brother-idea-card', dataset: { brotherIdea: String(idea.id) } },
        mk(
          'span',
          { class: 'brother-idea-top' },
          mk('span', { class: 'brother-idea-subj', text: subjectLabelOf(idea.subject) }),
          mk('span', { class: 'brother-idea-cat', text: brotherIdeaCatName(idea, d) }),
        ),
        mk('span', { class: 'brother-idea-text', text: preview || '(빈 글)' }),
        metaParts.length ? mk('span', { class: 'brother-idea-meta', text: metaParts.join(' · ') }) : null,
      ),
    );
  }
}

/** 동생 아이디어 읽기 전용 상세 */
function openBrotherIdeaDetail(ideaId) {
  const b = A.brother;
  const d = b.data;
  if (!d) return;
  const idea = (d.ideas || []).find((it) => it && it.id === ideaId);
  if (!idea) return;
  b.ideaDetailId = String(ideaId);
  const when = formatWhen(idea.updatedAt || idea.createdAt);
  const parts = [subjectLabelOf(idea.subject), brotherIdeaCatName(idea, d)];
  if (when) parts.push(`고친 날 ${when}`);
  D.biMeta.textContent = parts.join(' · ');
  D.biText.textContent = String(idea.text == null ? '' : idea.text);
  renderAdminMath(D.biText);
  D.biProblems.textContent = '';
  const labels = brotherIdeaProblemLabels(idea, d);
  D.biProblemsEmpty.hidden = labels.length > 0;
  for (const label of labels) D.biProblems.append(mk('span', { class: 'bi-problem-chip', text: label }));
  D.biLayer.hidden = false;
  syncAdminSheetOpen();
  try {
    D.biClose.focus();
  } catch (err) {
    /* noop */
  }
}

function closeBrotherIdeaDetail() {
  const b = A.brother;
  b.ideaDetailId = null;
  if (D.biLayer) D.biLayer.hidden = true;
  if (D.biText) D.biText.textContent = '';
  if (D.biProblems) D.biProblems.textContent = '';
  syncAdminSheetOpen();
}

function onBrotherStatusClick(ev) {
  const t = ev.target;
  if (!t || typeof t.closest !== 'function') return;
  const chip = t.closest('button[data-brother-subject]');
  if (chip) {
    const v = chip.dataset.brotherSubject || '';
    if (A.brother.selectedSubject === v) return;
    A.brother.selectedSubject = v;
    renderBrotherStatus();
    return;
  }
  const idea = t.closest('button[data-brother-idea]');
  if (idea) openBrotherIdeaDetail(idea.dataset.brotherIdea);
}

/* ======================================================================
   화면 전환 훅 · 이벤트 연결
   ====================================================================== */

function initAdminPanel(hooks) {
  A.hooks = hooks;
  if (A.mounted) return;
  A.mounted = true;

  D.catChips = $id('cat-chips');
  D.catAddBtn = $id('cat-add-btn');
  D.catEmpty = $id('cat-empty');
  D.catError = $id('cat-error');
  D.catErrorText = $id('cat-error-text');
  D.catRetryBtn = $id('cat-retry-btn');
  D.catToolbar = $id('cat-toolbar');
  D.catToolbarName = $id('cat-toolbar-name');
  D.catUpBtn = $id('cat-up-btn');
  D.catDownBtn = $id('cat-down-btn');
  D.catRenameBtn = $id('cat-rename-btn');
  D.catDeleteBtn = $id('cat-delete-btn');
  D.catForm = $id('cat-form');
  D.catFormLabel = $id('cat-form-label');
  D.catFormInput = $id('cat-form-input');
  D.catFormSubmit = $id('cat-form-submit');
  D.catFormCancel = $id('cat-form-cancel');
  D.catFormError = $id('cat-form-error');
  D.problemHead = $id('problem-head');
  D.problemHeadTitle = $id('problem-head-title');
  D.problemAddBtn = $id('problem-add-btn');
  D.problemError = $id('problem-error');
  D.problemList = $id('problem-list');

  D.problemSheet = $id('problem-sheet');
  D.sheetBackdrop = $id('sheet-backdrop');
  D.sheetCard = $id('sheet-card');
  D.sheetTitle = $id('sheet-title');
  D.sheetCloseBtn = $id('sheet-close-btn');
  D.sheetBody = $id('sheet-body');
  D.sheetError = $id('sheet-error');
  D.sheetCancelBtn = $id('sheet-cancel-btn');
  D.sheetSaveBtn = $id('sheet-save-btn');

  D.photoList = $id('photo-list');
  D.photoCount = $id('photo-count');
  D.photoAddBtn = $id('photo-add-btn');
  D.photoInput = $id('photo-input');
  D.photoError = $id('photo-error');

  D.solutionInput = $id('solution-input');
  D.solutionPreviewToggle = $id('solution-preview-toggle');
  D.solutionPreview = $id('solution-preview');
  D.answerInput = $id('answer-input');

  D.choicesToggle = $id('choices-toggle');
  D.choicesArea = $id('choices-area');
  D.choicesList = $id('choices-list');
  D.choiceAddBtn = $id('choice-add-btn');
  D.choicesCount = $id('choices-count');
  D.choicesAnswerNote = $id('choices-answer-note');

  D.aiHintsBtn = $id('ai-hints-btn');
  D.aiHintsStatus = $id('ai-hints-status');
  D.aiHintsError = $id('ai-hints-error');
  D.hintsList = $id('hints-list');
  D.hintsEmpty = $id('hints-empty');
  D.hintAddBtn = $id('hint-add-btn');

  D.confirmLayer = $id('confirm-layer');
  D.confirmBackdrop = $id('confirm-backdrop');
  D.confirmTitle = $id('confirm-title');
  D.confirmMessage = $id('confirm-message');
  D.confirmCancel = $id('confirm-cancel');
  D.confirmOk = $id('confirm-ok');

  /* --- 카테고리 이벤트 --- */
  D.catAddBtn.addEventListener('click', () => openCatForm('add'));
  D.catRetryBtn.addEventListener('click', () => loadCategories());
  D.catUpBtn.addEventListener('click', () => moveCategory(-1));
  D.catDownBtn.addEventListener('click', () => moveCategory(1));
  D.catRenameBtn.addEventListener('click', () => openCatForm('rename'));
  D.catDeleteBtn.addEventListener('click', handleCatDelete);
  D.catForm.addEventListener('submit', handleCatSubmit);
  D.catFormCancel.addEventListener('click', closeCatForm);
  D.catFormInput.addEventListener('input', () => {
    if (A.catForm.error) {
      A.catForm.error = '';
      renderCatForm();
    }
  });

  /* --- 문제 목록 이벤트 --- */
  D.problemAddBtn.addEventListener('click', () => openCreateSheet(D.problemAddBtn));
  D.problemList.addEventListener('click', onProblemListClick);

  /* --- 시트 이벤트 --- */
  D.sheetCloseBtn.addEventListener('click', requestCloseSheet);
  D.sheetCancelBtn.addEventListener('click', requestCloseSheet);
  D.sheetBackdrop.addEventListener('click', requestCloseSheet);
  D.sheetSaveBtn.addEventListener('click', handleSave);

  D.photoAddBtn.addEventListener('click', () => {
    const s = A.sheet;
    if (!s || s.photoBusy) return;
    D.photoInput.click();
  });
  D.photoInput.addEventListener('change', () => {
    const files = Array.from(D.photoInput.files || []);
    D.photoInput.value = '';
    if (files.length) handlePhotoFiles(files);
  });
  D.photoList.addEventListener('click', (ev) => {
    const btn = ev.target.closest('.photo-remove');
    if (!btn) return;
    const s = A.sheet;
    if (!s || s.photoBusy) return;
    const i = Number(btn.dataset.i);
    if (!Number.isInteger(i) || i < 0 || i >= s.images.length) return;
    s.images.splice(i, 1);
    s.photoError = '';
    renderPhotos();
  });

  D.solutionInput.addEventListener('input', () => {
    const s = A.sheet;
    if (!s) return;
    s.solution = D.solutionInput.value;
    autosize(D.solutionInput);
    if (s.solutionPreview) {
      if (A.previewTimer) window.clearTimeout(A.previewTimer);
      A.previewTimer = window.setTimeout(() => {
        A.previewTimer = null;
        renderSolutionPreview();
      }, 160);
    }
  });
  D.solutionPreviewToggle.addEventListener('click', toggleSolutionPreview);
  D.answerInput.addEventListener('input', () => {
    const s = A.sheet;
    if (!s) return;
    s.answer = D.answerInput.value;
    if (s.formError) {
      s.formError = '';
      renderSheetError();
    }
  });

  D.choicesToggle.addEventListener('change', onChoicesToggle);
  D.choiceAddBtn.addEventListener('click', addChoice);
  D.choicesList.addEventListener('input', onChoicesListInput);
  D.choicesList.addEventListener('change', onChoicesListChange);
  D.choicesList.addEventListener('click', onChoicesListClick);

  D.aiHintsBtn.addEventListener('click', handleAiHints);
  D.hintAddBtn.addEventListener('click', addHint);
  D.hintsList.addEventListener('input', onHintsInput);
  D.hintsList.addEventListener('click', onHintsClick);

  /* --- 확인 대화상자 --- */
  D.confirmOk.addEventListener('click', () => closeConfirm(true));
  D.confirmCancel.addEventListener('click', () => closeConfirm(false));
  D.confirmBackdrop.addEventListener('click', () => closeConfirm(false));

  /* --- 3단계: 동생 화면 미리보기 버튼 (app.js 의 enterPreview 로 알린다) --- */
  D.previewBtn = $id('admin-preview-btn');
  if (D.previewBtn) {
    D.previewBtn.addEventListener('click', () => {
      if (A.hooks && typeof A.hooks.enterPreview === 'function') A.hooks.enterPreview();
    });
  }

  /* --- 5단계: 동생 현황 (읽기 전용 시트) --- */
  D.brotherBtn = $id('admin-status-btn');
  D.brotherLayer = $id('brother-status-layer');
  D.brotherBackdrop = $id('brother-status-backdrop');
  D.brotherCard = $id('brother-status-card');
  D.brotherClose = $id('brother-status-close');
  D.brotherCloseBtn = $id('brother-status-close-btn');
  D.brotherRefresh = $id('brother-status-refresh-btn');
  D.brotherLoading = $id('brother-status-loading');
  D.brotherError = $id('brother-status-error');
  D.brotherErrorText = $id('brother-status-error-text');
  D.brotherRetry = $id('brother-status-retry-btn');
  D.brotherEmpty = $id('brother-status-empty');
  D.brotherEmptyText = $id('brother-status-empty-text');
  D.brotherContent = $id('brother-status-content');
  D.brotherSummary = $id('brother-summary');
  D.brotherSubjectBody = $id('brother-subject-body');
  D.brotherCountNote = $id('brother-count-note');
  D.brotherSubjectChips = $id('brother-subject-chips');
  D.brotherCatEmpty = $id('brother-cat-empty');
  D.brotherCatTable = $id('brother-cat-table');
  D.brotherCatBody = $id('brother-cat-body');
  D.brotherWrongTitle = $id('brother-wrong-title');
  D.brotherWrongList = $id('brother-wrong-list');
  D.brotherWrongEmpty = $id('brother-wrong-empty');
  D.brotherIdeasTitle = $id('brother-ideas-title');
  D.brotherIdeaList = $id('brother-idea-list');
  D.brotherIdeaEmpty = $id('brother-idea-empty');
  D.biLayer = $id('brother-idea-layer');
  D.biBackdrop = $id('brother-idea-backdrop');
  D.biCard = $id('brother-idea-card');
  D.biClose = $id('brother-idea-close');
  D.biCloseBtn = $id('brother-idea-close-btn');
  D.biMeta = $id('brother-idea-meta');
  D.biText = $id('brother-idea-text');
  D.biProblems = $id('brother-idea-problems');
  D.biProblemsEmpty = $id('brother-idea-problems-empty');

  if (D.brotherBtn) D.brotherBtn.addEventListener('click', openBrotherStatus);
  if (D.brotherClose) D.brotherClose.addEventListener('click', closeBrotherStatus);
  if (D.brotherCloseBtn) D.brotherCloseBtn.addEventListener('click', closeBrotherStatus);
  if (D.brotherBackdrop) D.brotherBackdrop.addEventListener('click', closeBrotherStatus);
  if (D.brotherRefresh) D.brotherRefresh.addEventListener('click', () => loadBrotherStatus());
  if (D.brotherRetry) D.brotherRetry.addEventListener('click', () => loadBrotherStatus());
  if (D.brotherSubjectChips) D.brotherSubjectChips.addEventListener('click', onBrotherStatusClick);
  if (D.brotherIdeaList) D.brotherIdeaList.addEventListener('click', onBrotherStatusClick);
  if (D.biClose) D.biClose.addEventListener('click', closeBrotherIdeaDetail);
  if (D.biCloseBtn) D.biCloseBtn.addEventListener('click', closeBrotherIdeaDetail);
  if (D.biBackdrop) D.biBackdrop.addEventListener('click', closeBrotherIdeaDetail);
  renderBrotherStatus();

  /* --- ESC --- */
  document.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Escape') return;
    if (!D.confirmLayer.hidden) {
      ev.preventDefault();
      closeConfirm(false);
      return;
    }
    if (A.sheet) {
      ev.preventDefault();
      requestCloseSheet();
      return;
    }
    if (A.brother.ideaDetailId) {
      ev.preventDefault();
      closeBrotherIdeaDetail();
      return;
    }
    if (A.brother.open) {
      ev.preventDefault();
      closeBrotherStatus();
    }
  });

  renderCatForm();
  renderCatBar();
  renderProblemList();
}

/**
 * app.js 의 render() 에서 화면이 바뀔 때마다 부른다.
 * visible: 관리자 화면이 지금 보이는지, subjectId: 현재 과목
 */
function onAdminViewChange(visible, subjectId) {
  if (!A.mounted) return;
  if (!visible) {
    A.visible = false;
    if (A.sheet) closeSheetForce();
    if (A.brother.open || A.brother.ideaDetailId) closeBrotherStatus();
    return;
  }
  const wasVisible = A.visible;
  A.visible = true;

  if (wasVisible && subjectId === A.subjectId) return;

  const subjectChanged = subjectId !== A.subjectId;
  A.subjectId = subjectId;

  if (subjectChanged) {
    A.catForm = { open: false, mode: 'add', busy: false, error: '' };
    A.problems = [];
    A.problemsFor = null;
    A.problemsLoading = false;
    A.problemsError = '';
    renderCatForm();
    renderCatBar();
    renderProblemList();
  }

  loadCategories();
}

export { initAdminPanel, onAdminViewChange, aggregateBrotherStatus, collectWrongRecords };
