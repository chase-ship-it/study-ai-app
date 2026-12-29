# 공부방 (가칭) — 동생용 AI 학습 웹앱

> 동생의 문제 풀이와 아이디어 노트 — 관리자 채현, 사용자 동생 전용

수학·물리·화학·생명과학·지구과학 문제를 관리자(채현)가 사진·풀이·힌트로 등록하고, 동생이 이어서 풀며 힌트·답을 보고, 문제마다 아이디어 노트에 자기 생각을 쌓는 웹앱(PWA)입니다.
기존 세종과고 학습 캘린더(`work/sejong-study-calendar/`)와는 별개 앱이고, Firebase 프로젝트만 함께 씁니다. (데이터 경로는 2단계부터 `studyApp/...`로 새로 만들어 캘린더와 완전히 분리)

---

## 1단계에서 한 것 (2026-12-30)

- **로그인 화면**: 앱 소개 한 줄 + [Google 로그인] 버튼 하나. 누르는 동안 로딩 표시.
- **로그인 방식**: `signInWithPopup` 우선 → 팝업이 막힌 환경이면 `signInWithRedirect`로 폴백. 리다이렉트로 돌아오면 `getRedirectResult`로 결과를 처리.
- **역할 구분 (이메일 기준)**
  - `chase08yu@gmail.com` → 관리자 화면
  - `chelsey11yu@gmail.com` → 사용자(동생) 화면
  - 그 밖의 계정 → "초대된 계정이 아니에요. 관리자나 동생 계정으로 로그인해 주세요." 안내 화면 + [로그아웃] 버튼. 안내를 띄운 뒤 바로 로그아웃하되, 로그아웃되어도 안내 화면은 사라지지 않음.
- **공통 상단바**: 왼쪽 앱 이름, 오른쪽에 로그인한 이메일 · 역할 배지(관리자/사용자) · [로그아웃]
- **과목 탭 5개**: 수학 · 물리 · 화학 · 생명과학 · 지구과학. 가로로 스크롤되는 칩 형태, 탭을 누르면 내용 영역과 포인트 색이 바뀜. 선택한 과목은 `sessionStorage`에 유지.
- **관리자 화면**: "곧 여기에 카테고리(예: 공통수학1)와 문제 목록이 생겨요" 카드 + 비활성 자리표시 버튼 [카테고리 추가] [문제 등록] + "2단계에서 만들 예정이에요"
- **사용자(동생) 화면**: 큰 버튼 두 개 [문제풀기] [아이디어 노트]. 누르면 "3단계에서 만들 예정이에요" / "4단계에서 만들 예정이에요" 토스트.
- **디자인**: 폰 세로 화면 우선, 밝은 테마 기본 + 시스템 다크 모드 최소 대응. 과목별 포인트 색, 누르는 요소 최소 44px 높이와 눌림 표시, 시스템 산세리프 글꼴.
- **PWA 준비물**: `manifest.json` + `icons/icon.svg` (앱 이름 공부방, standalone). 서비스워커는 이번 단계에서 만들지 않음.
- **지연 로딩**: Firebase JS SDK(v13.5.1)는 페이지가 열리자마자 부르지 않고, 첫 화면이 뜬 뒤 브라우저가 한가할 때(또는 로그인 버튼을 누를 때) gstatic에서 동적 import.

## 2단계에서 한 것 (2026-12-30)

- **관리자 화면 (`#admin-panel`) 교체** — 자리표시 카드를 빼고 카테고리 관리 + 문제 목록 + 문제 등록/수정 시트를 넣었어요. AI 서버 연결 확인 카드는 맨 아래에 그대로.
- **카테고리** (선택한 과목 기준)
  - 가로 스크롤 칩(이름 + 문제 수 배지). 누르면 선택, 선택은 과목별로 `sessionStorage`에 기억
  - `[+ 카테고리]` 인라인 입력 → 추가(빈 이름·같은 과목 중복 이름 막음, `order` = 현재 최대 + 1, 바로 선택)
  - 선택한 카테고리 도구줄: `↑ 위로` · `↓ 아래로`(이웃과 order 맞바꿈) · `이름 바꾸기` · `삭제`
  - 삭제 시 문제가 있으면 "문제 N개가 있어요. 정말 삭제할까요? 문제는 지워지지 않고 목록에 남지만 카테고리를 잃어요" 경고 후 카테고리 문서만 삭제 (문제는 그대로 남음)
- **문제 목록**: 번호 · 첫 사진 썸네일 · 정답 한 줄 · 힌트 개수 · [수정] [삭제]. 비어 있으면 안내 + [문제 등록].
- **문제 등록/수정 시트**: 폰은 아래에서 올라오는 전체 시트, 데스크톱(720px↑)은 가운데 모달. ESC · 바깥 누르기 · [닫기]/[취소]로 닫고, 저장 안 한 내용이 있으면 확인.
  - **사진**: 최대 3장. canvas로 장변 ≤ 1400px, JPEG 품질 0.8→0.6, 부족하면 크기를 더 줄여 dataURL 1장 ≤ 23만 자 목표. 3장 합계 82만 자를 넘으면 "사진이 너무 커요. 장수를 줄이거나 다시 찍어 주세요"로 막음. EXIF 회전은 `createImageBitmap(file, {imageOrientation:'from-image'})`(안 되면 `<img>`)로 처리
  - **풀이**: 여러 줄 textarea(자동 높이) + [미리보기] → KaTeX(`$...$`, `$$...$$`). CDN이 안 와도 글은 그대로 보임
  - **정답**: 한 줄 input(필수)
  - **보기(객관식)**: 체크하면 보기 2~5개, 왼쪽 라디오로 정답 보기 지정(필수). 끄면 `choices: []`, `answerIndex: null`
  - **힌트(0~3개)**: `[✨ AI 힌트 초안 만들기]` → Worker `POST /api/hints` → 초안 1~3개 채움(기존 힌트가 있으면 덮어쓰기 확인). 직접 입력·수정·삭제 가능. 0개로 저장하면 "힌트 없이 저장할까요?" 확인
  - 저장: 새 문제면 `number` = 그 카테고리 최대 + 1(색인 있는 쿼리 시도 → 없으면 이미 불러 둔 목록에서 계산), 수정이면 `number` 유지. `createdAt`은 새로 만들 때만, `updatedAt`은 항상 ISO 문자열
- **Firestore 데이터 경로** (규칙 `firestore.rules` 와 일치)
  - `apps/studyApp/categories/{categoryId}` — `subject`, `name`, `order`, `createdAt`
  - `apps/studyApp/problems/{problemId}` — `subject`, `categoryId`, `number`, `images[]`, `solution`, `answer`, `choices[]`, `answerIndex`, `hints[]`, `createdAt`, `updatedAt`
  - ※ 1단계에서 게시한 `match /studyApp/...`(3칸)는 문서 경로가 아니라 실제로 적용되지 않았습니다. `apps/studyApp/...`(4칸)로 고친 규칙을 다시 게시해야 동작해요.
- **캐시 무력화 버전 쿼리**: `?v=3`

## 파일 설명

| 파일 | 역할 |
| --- | --- |
| `index.html` | 화면 뼈대(로그인 · 계정 안내 · 앱 · 문제 시트 · 확인 대화상자). GitHub Pages 하위 경로에서 열리도록 상대 경로만 사용. KaTeX는 CDN |
| `styles.css` | 스타일: 모바일 세로 우선, 밝은 테마 + 시스템 다크 모드, 과목별 포인트 색, 관리자 화면·시트 |
| `config.js` | 앱 이름(`APP_NAME`) · 소개 줄 · 과목 목록 · 허용 계정 · Firebase 설정(공개 식별자) · `DATA_ROOT` |
| `app.js` | 화면 전환, 로그인 흐름(팝업→리다이렉트 폴백), 역할 구분, 과목 탭, 토스트, Firestore 초기화 |
| `admin.js` | 관리자 화면: 카테고리 · 문제 목록 · 문제 등록/수정 시트 · 사진 압축 · KaTeX 미리보기 · AI 힌트 호출 |
| `study-db.js` | Firestore 데이터 계층(카테고리/문제 조회·저장·수정·삭제, 다음 번호, 문제 수 count) |
| `firestore.rules` | Firestore 보안 규칙(콘솔에 붙여넣는 용 사본). 두 계정만, 문제·카테고리 쓰기는 관리자만 |
| `manifest.json` | PWA 매니페스트 (name/short_name 공부방, start_url ./, display standalone) |
| `icons/icon.svg` | 앱 아이콘 (SVG 하나) |
| `README.md` | 이 문서 |

앱 이름을 바꾸려면 `config.js`의 `APP_NAME`과 `index.html`의 `<title>`·`manifest.json`의 name/short_name을 고치면 됩니다.

## Firebase · 허용 계정

- **Firebase 프로젝트**: `sejong-study-calendar` (기존 프로젝트를 그대로 사용, 새로 만들지 않음)
  - Authentication → Sign-in method → Google 사용 설정
  - Authentication → Settings → 승인 도메인에 `chase-ship-it.github.io` (기존 캘린더 때 추가됨 — 배포 후 한 번 더 확인)
  - 웹 설정 6개 값은 `config.js`의 `firebaseConfig`에 들어 있음
- **허용 계정 2개**
  - 관리자: `chase08yu@gmail.com`
  - 사용자(동생): `chelsey11yu@gmail.com`
- 2단계부터 Firestore를 씁니다. 경로는 `apps/studyApp/categories/{id}`, `apps/studyApp/problems/{id}` — 규칙은 `firestore.rules` 참고(두 계정 읽기, 문제·카테고리 쓰기는 관리자만). `apps/studyApp/users/{uid}` 와 그 하위 컬렉션은 3~4단계(진행 기록·아이디어)용으로 본인 쓰기·본인/관리자 읽기.
- **비밀값 없음**: `config.js`의 Firebase 설정 값은 클라이언트에 원래 들어가는 공개 식별자입니다. Gemini API 키 · 비밀번호 · 토큰 같은 비밀값은 이 폴더 어디에도 없습니다.

## 배포 방법 (GitHub Pages)

1. GitHub `chase-ship-it` 계정에 새 저장소 `study-ai-app`을 공개(Public)로 만든다. (기존 `sejong-study-calendar` 저장소는 건드리지 않는다)
2. 이 폴더의 파일을 저장소 루트에 올린다: `index.html`, `styles.css`, `app.js`, `admin.js`, `study-db.js`, `config.js`, `firestore.rules`, `manifest.json`, `icons/icon.svg`, `README.md` (`PLAN.md`, `ROADMAP.md`는 올리지 않아도 됨)
3. 저장소 Settings → Pages → Source: `Deploy from a branch`, Branch: `main` / `/ (root)` 로 저장
4. 몇 분 뒤 https://chase-ship-it.github.io/study-ai-app/ 를 연다
5. 로그인했을 때 `auth/unauthorized-domain` 오류가 나면 Firebase 콘솔 → Authentication → Settings → 승인 도메인에 `chase-ship-it.github.io`를 추가한다

모든 경로가 상대 경로라 `/study-ai-app/` 하위 경로에서 그대로 동작합니다.

## 1단계 확인 목록

- [ ] GitHub Pages 주소에서 [Google 로그인] → 팝업으로 로그인되는지
- [ ] `chase08yu@gmail.com` → 관리자 화면(안내 카드 + 비활성 버튼 2개)
- [ ] `chelsey11yu@gmail.com` → 사용자 화면(큰 버튼 2개, 누르면 토스트)
- [ ] 다른 구글 계정 → "초대된 계정이 아니에요…" 안내가 남고, [로그아웃]으로 로그인 화면 복귀
- [ ] 과목 탭 5개가 가로로 스크롤되고, 누르면 색·제목이 바뀌는지
- [ ] 새로고침해도 로그인이 유지되는지, 상단바 [로그아웃]이 되는지
- [ ] 폰에서 세로 화면이 가로로 넘치지 않는지, 다크 모드에서 배경이 어두워지는지

## 2단계 확인 목록

- [ ] Firebase 콘솔 → Firestore 규칙을 `firestore.rules` 내용으로 다시 게시(캘린더 규칙은 그대로) — 게시 전에는 모든 Firestore 요청이 permission-denied
- [ ] 관리자 계정 로그인 → 과목(수학)에서 [+ 카테고리] → "공통수학1" 추가 → 칩이 생기고 바로 선택
- [ ] [이름 바꾸기] · [↑ 위로]/[↓ 아래로] · [삭제](문제 있으면 경고 문구) 확인
- [ ] [+ 문제 등록] → 사진 1~3장 추가(폰 카메라 사진도 가로로 안 넘어가게 → 세로 사진이 회전돼 잘 보이는지), × 삭제
- [ ] 풀이에 `$$x^2+1$$`, `$\frac{a}{b}$` 입력 → [미리보기]에서 수식 렌더 확인
- [ ] 정답 입력, 보기 체크 → 보기 2개 기본, + 추가 최대 5, 라디오로 정답 지정, 삭제
- [ ] [✨ AI 힌트 초안 만들기] → "힌트 만드는 중…" → 1~3개 채워짐, 다시 누르면 덮어쓰기 확인. 서버 오류 시 한국어 안내
- [ ] 저장 → 시트 닫힘 · 토스트 "저장했어요" · 목록에 번호/썸네일/정답/힌트 N개 표시
- [ ] 문제 [수정] → 값 그대로 열리고 저장 시 번호 유지 · [삭제] 확인 후 사라짐
- [ ] 시트에서 적다가 바깥 누르기/ESC → "저장하지 않고 닫을까요?" 확인
- [ ] 과목 탭을 바꾸면 그 과목의 카테고리·문제가 따로 보이고, 다시 돌아오면 선택 유지
- [ ] 새로고침 후에도 카테고리·문제가 그대로, 다크 모드·폰 세로에서 잘림 없음

## 남은 단계

- **3단계 — 문제풀기**: 이어 풀기, 힌트 1개씩, 전체 답 보기, 답 입력·채점, 맞음/틀림 기록, 틀린 문제 다시. (진행 기록은 `apps/studyApp/users/{uid}/...` 에 저장 — 규칙 들어 있음)
- **4단계 — 아이디어 노트**: 세부 카테고리, 아이디어 쓰기, 기존 아이디어에 문제 연결, 연관 문제 이동, 검색
- **5단계 — 다듬기**: 추천 아이디어(선택), 틀린 문제 모아보기, 홈 화면 설치 안내
