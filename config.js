/* ==========================================================================
   config.js — 공부방(가칭) 앱 설정 한 곳
   - 앱 이름을 바꾸려면 APP_NAME만 고치면 된다. (index.html의 <title>만 따로 있음)
   - 여기 있는 값은 모두 공개 식별자다. 비밀값(API 키·비밀번호·토큰)은 없다.
   - Firebase 설정은 기존 sejong-study-calendar 프로젝트의 웹 설정을 그대로 쓴다.
   ========================================================================== */

/** 앱 이름 (가칭) */
export const APP_NAME = '공부방';

/** 로그인 화면 소개 한 줄 */
export const APP_TAGLINE = '동생의 문제 풀이와 아이디어 노트 — 관리자 채현, 사용자 동생 전용';

/** Firebase JS SDK 버전 (gstatic CDN에서 지연 import) */
export const FIREBASE_VERSION = '13.5.1';

/** Firebase 웹 앱 설정 — 공개 식별자 (기존 sejong-study-calendar 프로젝트) */
export const firebaseConfig = {
  apiKey: 'AIzaSyBb-pFzg7uTplyvcAOQ80jYDVsgEdMMNkI',
  authDomain: 'sejong-study-calendar.firebaseapp.com',
  projectId: 'sejong-study-calendar',
  storageBucket: 'sejong-study-calendar.firebasestorage.app',
  messagingSenderId: '402119940987',
  appId: '1:402119940987:web:0fb2ecdc963cc51f5b3bde',
};

/** Gemini 중계 Worker 주소 (Cloudflare Workers). 키는 이 Worker 안에만 있다 */
export const WORKER_URL = 'https://gongbubang-api.gongbubang-study.workers.dev';

/**
 * Firestore 데이터 루트 (문서 경로).
 * collections: /apps/studyApp/categories/{id}, /apps/studyApp/problems/{id}
 * 보안 규칙의 match /apps/studyApp/... 와 정확히 같아야 한다. (firestore.rules 참고)
 */
export const DATA_ROOT = ['apps', 'studyApp'];

/** 허용 계정 — 관리자 여러 명(첫 번째가 대표 관리자), 사용자 1명 */
export const ADMIN_EMAILS = ['chase08yu@gmail.com', 'handdelay@gmail.com'];
export const ADMIN_EMAIL = ADMIN_EMAILS[0];
export const USER_EMAIL = 'chelsey11yu@gmail.com';

/** 과목 탭 5개 (과목별 포인트 색은 styles.css의 body[data-subject] 참고) */
export const SUBJECTS = [
  { id: 'math', label: '수학' },
  { id: 'physics', label: '물리' },
  { id: 'chemistry', label: '화학' },
  { id: 'biology', label: '생명과학' },
  { id: 'earth', label: '지구과학' },
];

export const DEFAULT_SUBJECT = 'math';

/** sessionStorage 키 */
export const STORAGE_KEYS = {
  subject: 'gongbubang.subject',
  redirectPending: 'gongbubang.redirectPending',
  // 과목별로 마지막에 고른 카테고리 id — 'gongbubang.category.' + 과목 id
  categoryPrefix: 'gongbubang.category.',
  // 과목별로 마지막에 고른 세부 카테고리(아이디어 노트) id 또는 'all' — 'gongbubang.ideaCategory.' + 과목 id
  ideaCategoryPrefix: 'gongbubang.ideaCategory.',
};
