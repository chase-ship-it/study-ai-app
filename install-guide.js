/* ==========================================================================
   install-guide.js — 공부방 5단계: 폰 홈 화면에 추가하는 안내

   - 사용자 홈 타일 아래 [📲 홈 화면에 추가하는 법]과 관리자 화면 아래쪽 같은 버튼이
     이 시트(#install-guide-layer)를 연다. 안내만 한다 — 서비스 워커·설치 프롬프트 자동화 없음.
   - Android Chrome: 주소창 오른쪽 ⋮(또는 메뉴) → '홈 화면에 추가'(또는 '앱 설치')
   - iPhone Safari: 공유 버튼 → '홈 화면에 추가'
   - 이미 홈 화면(standalone)에서 열고 있으면 "이미 홈 화면에서 열고 있어요!"
   - 카톡 인앱 브라우저 등이면 "Chrome·Safari로 열어서 추가해 주세요" 한 줄
   - app.js 가 initInstallGuide() 를 한 번 부르고, 화면이 앱 밖으로 나가면 closeInstallGuide() 를 부른다.
   ========================================================================== */

const $id = (id) => document.getElementById(id);

const STATE = { mounted: false };

const IN_APP_RE = /KAKAOTALK|Instagram|FBAN|FBAV|Line\/|MicroMessenger|NAVER\(inapp|DaumApps|EverytimeApp/i;

/**
 * 지금 창의 실행 환경을 본다 (순수 함수 — 테스트용으로 nav·matchMedia를 받는다).
 * 반환: { standalone, inApp, platform: 'android' | 'ios' | 'other' }
 */
export function detectInstallContext(nav, matchMediaFn) {
  const ua = String((nav && nav.userAgent) || '');
  let standalone = false;
  if (nav && nav.standalone === true) standalone = true; // iOS Safari 홈 화면 앱
  if (typeof matchMediaFn === 'function') {
    try {
      const mq = matchMediaFn('(display-mode: standalone)');
      if (mq && mq.matches) standalone = true;
    } catch (err) {
      /* matchMedia를 못 쓰면 userAgent만으로 판단 */
    }
  }
  const inApp = IN_APP_RE.test(ua);
  let platform = 'other';
  const touchMac = /Macintosh/i.test(ua) && nav && Number(nav.maxTouchPoints) > 1; // iPadOS
  if (/iPhone|iPad|iPod/i.test(ua) || touchMac) platform = 'ios';
  else if (/Android/i.test(ua)) platform = 'android';
  return { standalone, inApp, platform };
}

/**
 * 안내 문구 만들기 (순수 함수)
 * 반환: { standalone, headline, inAppNote, sections: [{ id, label, steps: [] }], note }
 */
export function buildInstallGuide(info) {
  const o = info || {};
  if (o.standalone) {
    return {
      standalone: true,
      headline: '이미 홈 화면에서 열고 있어요!',
      inAppNote: '',
      sections: [],
      note: '지금처럼 홈 화면의 공부방 아이콘으로 열면 주소창 없이 앱처럼 쓸 수 있어요.',
    };
  }

  const android = {
    id: 'android',
    label: 'Android — Chrome',
    steps: [
      'Chrome에서 이 페이지를 연 뒤, 주소창 오른쪽의 ⋮ 버튼(또는 브라우저 메뉴)을 누르세요.',
      "목록에서 '홈 화면에 추가'(또는 '앱 설치')를 누르세요.",
      "'추가'를 누르면 홈 화면에 공부방 아이콘이 생겨요.",
    ],
  };
  const ios = {
    id: 'ios',
    label: 'iPhone — Safari',
    steps: [
      'Safari에서 이 페이지를 연 뒤, 아래쪽의 공유 버튼(네모에 화살표)을 누르세요.',
      "목록에서 '홈 화면에 추가'를 누르세요.",
      "오른쪽 위 '추가'를 누르면 홈 화면에 공부방 아이콘이 생겨요.",
    ],
  };

  // 지금 기기의 방법을 위에 둔다 (다른 기기 방법도 아래에 함께 보여 준다)
  const first = o.platform === 'ios' ? 'ios' : 'android';
  const sections = first === 'ios' ? [ios, android] : [android, ios];

  let headline = '폰 브라우저에서 홈 화면에 추가해 보세요';
  if (first === 'ios') headline = 'iPhone은 Safari에서 추가할 수 있어요';
  else if (first === 'android') headline = 'Android는 Chrome에서 추가할 수 있어요';

  return {
    standalone: false,
    headline,
    inAppNote: o.inApp
      ? '지금은 카톡 같은 앱 안의 브라우저로 보고 있어요. Chrome·Safari로 열어서 추가해 주세요.'
      : '',
    sections,
    note: '',
  };
}

function mk(tag, attrs, ...children) {
  const el = document.createElement(tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'text') el.textContent = v;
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

/** 안내 시트 본문을 그린다 — 테스트에서 결과를 확인할 수 있게 buildInstallGuide 결과를 돌려준다 */
export function renderInstallGuideBody(info) {
  const guide = buildInstallGuide(info);
  const body = $id('install-guide-body');
  if (!body) return guide;
  body.textContent = '';
  body.append(
    mk('p', {
      class: `install-headline${guide.standalone ? ' is-standalone' : ''}`,
      text: guide.headline,
    }),
  );
  if (guide.inAppNote) {
    body.append(mk('p', { class: 'install-inapp', role: 'note', text: guide.inAppNote }));
  }
  for (const sec of guide.sections) {
    const ol = mk('ol', { class: 'install-steps' });
    for (const step of sec.steps) ol.append(mk('li', { text: step }));
    body.append(
      mk(
        'section',
        { class: `install-section install-section-${sec.id}`, dataset: { section: sec.id } },
        mk('h3', { class: 'install-section-title', text: sec.label }),
        ol,
      ),
    );
  }
  if (guide.note) body.append(mk('p', { class: 'install-note', text: guide.note }));
  return guide;
}

/** 지금 환경을 다시 읽어 안내 시트를 연다 */
export function openInstallGuide() {
  const nav = typeof navigator !== 'undefined' ? navigator : null;
  const mm =
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia.bind(window)
      : null;
  const info = detectInstallContext(nav, mm);
  const guide = renderInstallGuideBody(info);
  const layer = $id('install-guide-layer');
  if (layer) layer.hidden = false;
  document.body.classList.add('sheet-open');
  const card = $id('install-guide-card');
  if (card) {
    try {
      card.focus({ preventScroll: true });
    } catch (err) {
      /* noop */
    }
  }
  return guide;
}

export function closeInstallGuide() {
  const layer = $id('install-guide-layer');
  if (!layer || layer.hidden) return;
  layer.hidden = true;
  // 다른 시트(user·admin·ideas)가 열려 있을 수 있으니 sheet-open은 그대로 두고,
  // 열린 시트가 정말 없을 때만 푼다.
  const others = ['idea-compose-layer', 'idea-detail-layer', 'idea-link-layer', 'problem-sheet', 'brother-status-layer', 'brother-idea-layer'];
  let any = false;
  for (const id of others) {
    const el = $id(id);
    if (el && !el.hidden) {
      any = true;
      break;
    }
  }
  if (!any) document.body.classList.remove('sheet-open');
}

export function initInstallGuide() {
  if (STATE.mounted) return;
  STATE.mounted = true;
  for (const id of ['install-guide-btn-user', 'install-guide-btn-admin']) {
    const btn = $id(id);
    if (btn) btn.addEventListener('click', () => openInstallGuide());
  }
  const close = $id('install-guide-close');
  if (close) close.addEventListener('click', closeInstallGuide);
  const ok = $id('install-guide-ok');
  if (ok) ok.addEventListener('click', closeInstallGuide);
  const backdrop = $id('install-guide-backdrop');
  if (backdrop) backdrop.addEventListener('click', closeInstallGuide);
  document.addEventListener('keydown', (ev) => {
    if (!ev || ev.key !== 'Escape') return;
    const layer = $id('install-guide-layer');
    if (!layer || layer.hidden) return;
    ev.preventDefault();
    closeInstallGuide();
  });
}
