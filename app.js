/* ==========================================================================
   app.js — 공부방 화면 전환: 로그인 + 역할별 화면 (관리자 · 사용자 · 미리보기)
   - Firebase SDK는 페이지가 열리자마자 부르지 않는다.
     첫 화면이 뜬 뒤 브라우저가 한가할 때(또는 로그인 버튼을 누를 때) 지연 import 한다.
   - 로그인: signInWithPopup 우선 → 팝업이 막히면 signInWithRedirect 폴백
     (돌아오면 getRedirectResult로 결과 처리)
   - 역할 구분: ADMIN_EMAIL → 관리자, USER_EMAIL → 사용자, 그 밖의 계정 → 안내 후 즉시 로그아웃
   - 3단계: 관리자는 [동생 화면 미리보기]로 관리자 계정 그대로 사용자 화면을 볼 수 있다
     (상태 state.preview — 로그아웃·계정 변경 시 해제)
   - 5단계: 홈 화면에 추가 안내 시트(install-guide.js)를 초기화하고, 로그아웃 시 닫는다
   - 비밀값 없음. 설정은 config.js 참고.
   ========================================================================== */

import {
  APP_NAME,
  APP_TAGLINE,
  ADMIN_EMAIL,
  USER_EMAIL,
  FIREBASE_VERSION,
  firebaseConfig,
  SUBJECTS,
  DEFAULT_SUBJECT,
  WORKER_URL,
  STORAGE_KEYS,
} from './config.js?v=8';

import { initAdminPanel, onAdminViewChange } from './admin.js?v=8';
import { initUserPanel, onUserViewChange } from './user.js?v=8';
import { initInstallGuide, closeInstallGuide } from './install-guide.js?v=8';

/* ---------- DOM ---------- */

const $id = (id) => document.getElementById(id);

const els = {
  body: document.body,
  topbar: $id('topbar'),
  topbarEmail: $id('topbar-email'),
  topbarRole: $id('topbar-role'),
  topbarLogout: $id('topbar-logout'),

  viewLogin: $id('view-login'),
  viewForbidden: $id('view-forbidden'),
  viewApp: $id('view-app'),

  loginBtn: $id('login-btn'),
  loginBtnLabel: $id('login-btn-label'),
  loginStatus: $id('login-status'),
  loginError: $id('login-error'),
  loginTagline: $id('login-tagline'),

  forbiddenEmail: $id('forbidden-email'),
  forbiddenLogout: $id('forbidden-logout'),

  tabs: $id('subject-tabs'),
  subjectTitle: $id('subject-title'),
  adminPanel: $id('admin-panel'),
  userPanel: $id('user-panel'),
  connCheckBtn: $id('conn-check-btn'),
  connStatus: $id('conn-status'),

  toast: $id('toast'),
};

/* ---------- 상태 ---------- */

const state = {
  phase: 'login', // 'login' | 'forbidden' | 'app'
  role: null, // 'admin' | 'user'
  email: '',
  rejectedEmail: '',
  subject: normalizeSubjectId(storageGet(STORAGE_KEYS.subject)),
  signingIn: false,
  signingOut: false,
  authChecked: false,
  loginError: '',
  redirectPending: storageGet(STORAGE_KEYS.redirectPending) === '1',
  preview: false, // 관리자 계정으로 사용자 화면을 미리보는 중 (3단계)
};

let fb = null; // Firebase 사용 준비 완료 후 { appMod, authMod, fsMod, app, auth, db }
let authPromise = null; // init 중복 방지
let toastTimer = null;

/* ---------- 작은 도우미 ---------- */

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
    /* 저장소를 못 쓰는 브라우저면 그냥 넘어간다 (메모리 상태로 동작) */
  }
}

function storageRemove(key) {
  try {
    sessionStorage.removeItem(key);
  } catch (err) {
    /* noop */
  }
}

function getSubject(id) {
  return (
    SUBJECTS.find((subject) => subject.id === id) ||
    SUBJECTS.find((subject) => subject.id === DEFAULT_SUBJECT) ||
    SUBJECTS[0]
  );
}

function normalizeSubjectId(id) {
  return SUBJECTS.some((subject) => subject.id === id) ? id : DEFAULT_SUBJECT;
}

/* ---------- 과목 탭 ---------- */

function buildTabs() {
  els.tabs.textContent = '';
  for (const subject of SUBJECTS) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'subject-chip';
    chip.id = `subject-tab-${subject.id}`;
    chip.dataset.subject = subject.id;
    chip.setAttribute('role', 'tab');
    chip.setAttribute('aria-selected', 'false');

    const dot = document.createElement('span');
    dot.className = 'chip-dot';
    dot.setAttribute('aria-hidden', 'true');

    const label = document.createElement('span');
    label.textContent = subject.label;

    chip.append(dot, label);
    chip.addEventListener('click', () => selectSubject(subject.id));
    els.tabs.appendChild(chip);
  }
}

function selectSubject(id) {
  const subject = getSubject(id);
  state.subject = subject.id;
  storageSet(STORAGE_KEYS.subject, subject.id);
  render();

  const chip = $id(`subject-tab-${subject.id}`);
  if (chip && typeof chip.scrollIntoView === 'function') {
    try {
      chip.scrollIntoView({ inline: 'center', block: 'nearest', behavior: 'smooth' });
    } catch (err) {
      /* 오래된 브라우저는 옵션을 못 받는다 — 그냥 둔다 */
    }
  }
}

function handleTabsKeydown(event) {
  const keys = ['ArrowRight', 'ArrowLeft', 'Home', 'End'];
  if (!keys.includes(event.key)) return;
  const chips = Array.from(els.tabs.children);
  const current = chips.indexOf(document.activeElement);
  if (current < 0) return;

  let next = current;
  if (event.key === 'ArrowRight') next = (current + 1) % chips.length;
  else if (event.key === 'ArrowLeft') next = (current - 1 + chips.length) % chips.length;
  else if (event.key === 'Home') next = 0;
  else if (event.key === 'End') next = chips.length - 1;

  event.preventDefault();
  const target = chips[next];
  target.focus();
  selectSubject(target.dataset.subject);
}

/* ---------- 토스트 ---------- */

function showToast(message) {
  els.toast.textContent = message;
  els.toast.classList.add('is-visible');
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastTimer = null;
    els.toast.classList.remove('is-visible');
  }, 2400);
}

/* ---------- 화면 그리기 ---------- */

function render() {
  document.title = APP_NAME;
  const subject = getSubject(state.subject);

  els.body.dataset.subject = subject.id;
  els.body.dataset.phase = state.phase;

  // 보이는 화면 하나만
  els.viewLogin.hidden = state.phase !== 'login';
  els.viewForbidden.hidden = state.phase !== 'forbidden';
  els.viewApp.hidden = state.phase !== 'app';
  els.topbar.hidden = state.phase !== 'app';

  // 공통 상단바 (로그인 후)
  const previewing = state.phase === 'app' && state.role === 'admin' && state.preview;
  if (state.phase === 'app') {
    els.topbarEmail.textContent = state.email;
    els.topbarEmail.title = state.email;
    const roleLabel = state.role === 'admin' ? (previewing ? '관리자 · 미리보기' : '관리자') : '사용자';
    els.topbarRole.textContent = roleLabel;
    els.topbarRole.classList.toggle('is-admin', state.role === 'admin');
    els.topbarRole.classList.toggle('is-user', state.role === 'user');
    els.topbarLogout.disabled = state.signingOut;
    els.topbarLogout.textContent = state.signingOut ? '로그아웃 중…' : '로그아웃';
  }

  // 로그인 화면
  els.loginBtn.disabled = state.signingIn;
  els.loginBtn.classList.toggle('is-loading', state.signingIn);
  els.loginBtn.setAttribute('aria-busy', state.signingIn ? 'true' : 'false');
  els.loginBtnLabel.textContent = state.signingIn ? '로그인 중…' : 'Google 로그인';

  const showChecking = !state.authChecked && !state.signingIn && !state.loginError;
  els.loginStatus.hidden = !showChecking;
  els.loginStatus.textContent = state.redirectPending
    ? '로그인 확인 중…'
    : '로그인 상태를 확인하고 있어요…';

  els.loginError.hidden = !state.loginError;
  els.loginError.textContent = state.loginError || '';

  // 초대되지 않은 계정 안내 화면
  els.forbiddenEmail.hidden = !state.rejectedEmail;
  els.forbiddenEmail.textContent = state.rejectedEmail
    ? `방금 ${state.rejectedEmail} 계정으로 로그인했어요.`
    : '';
  els.forbiddenLogout.disabled = state.signingOut;
  els.forbiddenLogout.textContent = state.signingOut ? '로그아웃 중…' : '로그아웃';

  // 과목 탭
  for (const chip of els.tabs.children) {
    const active = chip.dataset.subject === subject.id;
    chip.classList.toggle('is-active', active);
    chip.setAttribute('aria-selected', active ? 'true' : 'false');
    chip.tabIndex = active ? 0 : -1;
  }
  els.subjectTitle.textContent = subject.label;

  // 역할별 내용 영역 (관리자 미리보기 중에는 사용자 화면만)
  const adminVisible = state.phase === 'app' && state.role === 'admin' && !previewing;
  const userVisible = state.phase === 'app' && (state.role === 'user' || previewing);
  els.adminPanel.hidden = !adminVisible;
  els.userPanel.hidden = !userVisible;

  // 관리자 화면(admin.js)에 보임/과목 변경 알림
  onAdminViewChange(adminVisible, subject.id);

  // 사용자 화면(user.js)에 보임/과목/계정 알림 — 미리보기 중 진행 기록은 관리자 uid 아래에 따로 쌓인다
  onUserViewChange(userVisible, subject.id, {
    uid: currentUid(),
    email: state.email,
    isPreview: previewing,
  });
}

/** 지금 로그인된 Firebase uid (아직 준비 전이면 '') */
function currentUid() {
  const user = fb && fb.auth ? fb.auth.currentUser : null;
  return user && user.uid ? String(user.uid) : '';
}

/* ---------- 1단계 확인: AI 중계 Worker 연결 확인 ---------- */

async function handleConnCheck() {
  if (!els.connCheckBtn || !els.connStatus) return;
  if (!fb || !fb.auth || !fb.auth.currentUser) {
    els.connStatus.textContent = '로그인 정보가 없어요. 다시 로그인해 주세요.';
    els.connStatus.className = 'conn-status is-bad';
    return;
  }
  els.connCheckBtn.disabled = true;
  els.connStatus.textContent = '확인 중…';
  els.connStatus.className = 'conn-status';
  try {
    const token = await fb.authMod.getIdToken(fb.auth.currentUser, true);
    const res = await fetch(`${WORKER_URL}/api/health`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: '{}',
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.ok) {
      els.connStatus.textContent = `연결됨 — ${data.email} · 모델 ${data.model}${data.hasKey ? ' · Gemini 키 있음' : ' · 키 없음'}`;
      els.connStatus.className = 'conn-status is-ok';
    } else {
      els.connStatus.textContent = data.error || `연결 실패 (${res.status})`;
      els.connStatus.className = 'conn-status is-bad';
    }
  } catch (err) {
    els.connStatus.textContent = '서버에 닿지 못했어요. 인터넷 연결을 확인해 주세요.';
    els.connStatus.className = 'conn-status is-bad';
  } finally {
    els.connCheckBtn.disabled = false;
  }
}

/* ---------- 오류 문구 (한국어, 짧게) ---------- */

const AUTH_ERROR_MESSAGES = {
  'auth/network-request-failed': '네트워크 연결을 확인하고 다시 시도해 주세요.',
  'auth/unauthorized-domain': '이 주소는 Firebase 승인 도메인에 없어요. 관리자에게 알려 주세요.',
  'auth/operation-not-allowed': 'Google 로그인이 Firebase에서 켜져 있지 않아요.',
  'auth/configuration-not-found': 'Google 로그인 설정을 찾을 수 없어요. 관리자에게 알려 주세요.',
  'auth/popup-blocked': '로그인 창이 차단됐어요. 팝업을 허용하고 다시 시도해 주세요.',
  'auth/popup-closed-by-user': '로그인 창이 닫혀서 로그인이 취소됐어요.',
  'auth/cancelled-popup-request': '로그인 창이 닫혀서 로그인이 취소됐어요.',
  'auth/too-many-requests': '시도가 너무 많아요. 잠시 후 다시 시도해 주세요.',
  'auth/web-storage-unsupported': '브라우저가 로그인 정보 저장을 막고 있어요. 쿠키와 저장소를 허용해 주세요.',
  'auth/internal-error': '로그인 중 문제가 생겼어요. 잠시 후 다시 시도해 주세요.',
  'auth/account-exists-with-different-credential': '다른 방법으로 가입된 계정이에요. Google 계정으로 다시 시도해 주세요.',
};

function describeError(err) {
  const code = err && err.code ? String(err.code) : '';
  if (code && AUTH_ERROR_MESSAGES[code]) return AUTH_ERROR_MESSAGES[code];
  if (code.startsWith('auth/')) return '로그인에 실패했어요. 잠시 후 다시 시도해 주세요.';
  return '서버에 연결하지 못했어요. 인터넷 연결을 확인하고 다시 시도해 주세요.';
}

/* ---------- Firebase (지연 import) ---------- */

function ensureAuth() {
  if (authPromise) return authPromise;
  authPromise = initFirebase().catch((err) => {
    authPromise = null; // 다음에 다시 시도할 수 있게
    state.authChecked = true;
    throw err;
  });
  return authPromise;
}

async function initFirebase() {
  if (fb) return fb;

  const base = `https://www.gstatic.com/firebasejs/${FIREBASE_VERSION}`;
  const [appMod, authMod, fsMod] = await Promise.all([
    import(`${base}/firebase-app.js`),
    import(`${base}/firebase-auth.js`),
    import(`${base}/firebase-firestore.js`),
  ]);

  const app = appMod.getApps().length ? appMod.getApp() : appMod.initializeApp(firebaseConfig);
  const auth = authMod.getAuth(app);
  auth.languageCode = 'ko';

  let db = null;
  try {
    db = fsMod.getFirestore(app);
  } catch (err) {
    console.warn('[firestore] 초기화 실패', err);
  }

  try {
    await authMod.setPersistence(auth, authMod.browserLocalPersistence);
  } catch (err) {
    /* 팝업·리다이렉트 로그인은 이 설정 없이도 로그인 상태를 유지한다 */
  }

  fb = { appMod, authMod, fsMod, app, auth, db }; // admin.js 는 getFirebase() 로 이 객체를 받는다

  // 팝업이 막혀 리다이렉트로 로그인했다 돌아온 경우의 결과 처리
  if (state.redirectPending) render();
  authMod
    .getRedirectResult(auth)
    .catch((err) => {
      const code = err && err.code ? String(err.code) : '';
      if (code === 'auth/no-auth-event') return;
      console.warn('[auth] 리다이렉트 로그인 오류', err);
      if (state.phase === 'login') {
        state.loginError = describeError(err);
        render();
      }
    })
    .finally(() => {
      state.redirectPending = false;
      storageRemove(STORAGE_KEYS.redirectPending);
    });

  authMod.onAuthStateChanged(auth, (user) => {
    applyUser(user);
  });

  return fb;
}

/* ---------- 로그인 상태 → 역할별 화면 ---------- */

function applyUser(user) {
  state.authChecked = true;

  if (user) {
    const email = String(user.email || '').trim().toLowerCase();

    if (email === ADMIN_EMAIL.toLowerCase()) {
      if (state.role !== 'admin') state.preview = false;
      state.phase = 'app';
      state.role = 'admin';
      state.email = user.email;
      state.rejectedEmail = '';
      state.loginError = '';
      render();
      return;
    }

    if (email === USER_EMAIL.toLowerCase()) {
      state.phase = 'app';
      state.role = 'user';
      state.preview = false;
      state.email = user.email;
      state.rejectedEmail = '';
      state.loginError = '';
      render();
      return;
    }

    // 초대되지 않은 계정: 안내 화면을 먼저 띄우고 곧바로 로그아웃한다.
    // 로그아웃되며 null이 들어와도 아래 분기에서 'forbidden' 화면을 그대로 유지한다.
    state.phase = 'forbidden';
    state.role = null;
    state.preview = false;
    state.email = '';
    state.rejectedEmail = user.email || '알 수 없는 계정';
    state.loginError = '';
    closeInstallGuide();
    render();
    if (fb) {
      fb.authMod.signOut(fb.auth).catch((err) => {
        console.warn('[auth] 초대되지 않은 계정 로그아웃 오류', err);
      });
    }
    return;
  }

  // 로그아웃 상태 (미리보기도 함께 해제)
  state.email = '';
  state.role = null;
  state.preview = false;
  closeInstallGuide();
  if (state.phase !== 'forbidden') state.phase = 'login';
  render();
}

function resetToLogin() {
  state.phase = 'login';
  state.role = null;
  state.preview = false;
  state.email = '';
  state.rejectedEmail = '';
  state.loginError = '';
  state.authChecked = true;
  closeInstallGuide();
  render();
}

/* ---------- 로그인 버튼 ---------- */

const POPUP_FALLBACK_CODES = [
  'auth/popup-blocked',
  'auth/popup-closed-by-user',
  'auth/cancelled-popup-request',
  'auth/operation-not-supported-in-this-environment',
  'auth/operation-not-allowed',
];

async function handleLoginClick() {
  if (state.signingIn) return;
  state.signingIn = true;
  state.loginError = '';
  render();

  try {
    const services = await ensureAuth();

    // 이미 로그인되어 있으면 그대로 반영
    if (services.auth.currentUser) {
      applyUser(services.auth.currentUser);
      return;
    }

    const provider = new services.authMod.GoogleAuthProvider();
    provider.setCustomParameters({ prompt: 'select_account' });

    try {
      // 1순위: 팝업 로그인
      const credential = await services.authMod.signInWithPopup(services.auth, provider);
      if (credential && credential.user) applyUser(credential.user);
    } catch (popupErr) {
      const code = popupErr && popupErr.code ? String(popupErr.code) : '';
      if (!POPUP_FALLBACK_CODES.includes(code)) throw popupErr;

      // 2순위: 팝업이 막힌 환경 → 같은 창에서 리다이렉트로 다시 시도.
      // 돌아오면 페이지가 새로 열리고 initFirebase()의 getRedirectResult가 결과를 받는다.
      state.redirectPending = true;
      storageSet(STORAGE_KEYS.redirectPending, '1');
      try {
        await services.authMod.signInWithRedirect(services.auth, provider);
      } catch (redirectErr) {
        state.redirectPending = false;
        storageRemove(STORAGE_KEYS.redirectPending);
        throw redirectErr;
      }
    }
  } catch (err) {
    console.warn('[auth] 로그인 실패', err);
    state.loginError = describeError(err);
  } finally {
    state.signingIn = false;
    render();
  }
}

/* ---------- 로그아웃 버튼 (상단바 · 초대되지 않은 계정 안내) ---------- */

async function handleSignOut() {
  if (state.signingOut) return;
  if (!fb) {
    resetToLogin();
    return;
  }
  state.signingOut = true;
  render();
  try {
    await fb.authMod.signOut(fb.auth);
    resetToLogin();
  } catch (err) {
    console.warn('[auth] 로그아웃 실패', err);
    showToast('로그아웃하지 못했어요. 다시 시도해 주세요.');
  } finally {
    state.signingOut = false;
    render();
  }
}

/* ---------- 시작 ---------- */

function scheduleBackgroundInit() {
  const kick = () => {
    ensureAuth().catch((err) => {
      console.warn('[auth] 초기 연결 실패', err);
      state.loginError = describeError(err);
      if (state.phase === 'login') render();
    });
  };

  // 리다이렉트 로그인에서 돌아온 경우엔 바로 결과를 확인한다
  if (state.redirectPending) {
    kick();
    return;
  }

  // 첫 화면을 먼저 그린 뒤, 브라우저가 한가할 때 Firebase SDK를 불러온다
  if (typeof window.requestIdleCallback === 'function') {
    window.requestIdleCallback(kick, { timeout: 600 });
  } else {
    setTimeout(kick, 300);
  }
}

function init() {
  // 앱 이름·소개 줄은 config.js 한 곳에서 가져온다
  for (const el of document.querySelectorAll('[data-app-name]')) el.textContent = APP_NAME;
  if (els.loginTagline) els.loginTagline.textContent = APP_TAGLINE;

  buildTabs();
  initAdminPanel({
    getFirebase: () => fb,
    showToast,
    // 3단계: 관리자 계정 그대로 사용자 화면 미리보기
    enterPreview: () => {
      if (state.phase !== 'app' || state.role !== 'admin') return;
      state.preview = true;
      render();
    },
  });
  initUserPanel({
    getFirebase: () => fb,
    showToast,
    exitPreview: () => {
      if (!state.preview) return;
      state.preview = false;
      render();
    },
    // 4단계: 아이디어의 연관 문제로 점프할 때 과목 탭을 바꾼다
    selectSubject: (id) => selectSubject(normalizeSubjectId(id)),
  });
  initInstallGuide(); // 5단계: 홈 화면에 추가하는 법 안내 시트
  els.tabs.addEventListener('keydown', handleTabsKeydown);
  els.loginBtn.addEventListener('click', handleLoginClick);
  els.topbarLogout.addEventListener('click', handleSignOut);
  els.forbiddenLogout.addEventListener('click', handleSignOut);
  if (els.connCheckBtn) els.connCheckBtn.addEventListener('click', handleConnCheck);

  render();
  scheduleBackgroundInit();
}

init();
