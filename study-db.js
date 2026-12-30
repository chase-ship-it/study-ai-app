/* ==========================================================================
   study-db.js — 공부방 Firestore 데이터 계층 (2단계 문제·카테고리 + 3단계 진행 기록 + 4단계 아이디어 노트)

   쓰는 경로 (config.js 의 DATA_ROOT 아래):
   - /apps/studyApp/categories/{categoryId}
       { subject, name, order, createdAt }
   - /apps/studyApp/problems/{problemId}
       { subject, categoryId, number, images, solution, answer,
         choices, answerIndex, hints, createdAt, updatedAt }
   - /apps/studyApp/users/{uid}/progress/{problemId}   (3단계 — 내 진행 기록, 문제마다 1문서)
       { problemId, subject, categoryId, status, lastAnswer, verdict, reason,
         attempts, revealed, createdAt, updatedAt }
   - /apps/studyApp/users/{uid}                        (3단계 — 최근 위치)
       { email, lastSubject, lastCategoryId, lastProblemId, updatedAt }
   - /apps/studyApp/users/{uid}/ideaCategories/{id}    (4단계 — 동생이 만든 세부 카테고리)
       { subject, name, order, createdAt }
   - /apps/studyApp/users/{uid}/ideas/{ideaId}         (4단계 — 아이디어 노트)
       { subject, categoryId, text, problemIds, createdAt, updatedAt }
       (categoryId 없으면 '' — 화면에선 '미분류')
   - /apps/studyApp/users/{uid}/suggestions/{problemId} (5단계 — 추천 아이디어 캐시, 문제마다 1문서)
       { problemId, ideas: [{ title, body }], createdAt }
   - 관리자 화면(5단계)은 위 users/{uid}·하위 경로를 관리자 uid 대신 동생 uid로 읽는다(읽기 전용).
     동생 uid는 users 컬렉션에서 email == USER_EMAIL 문서로 찾는다(findUserByEmail).

   - 보안 규칙: 두 계정 읽기, 관리자만 문제·카테고리 쓰기, 진행 기록은 본인만 쓰기 (firestore.rules 참고)
   - 날짜는 모두 ISO 문자열 (new Date().toISOString())
   - 복합 색인이 필요한 쿼리(where + orderBy 다른 필드)는 피한다.
     꼭 필요한 nextNumber 만 시도 후 실패(failed-precondition)하면
     이미 불러 둔 목록에서 계산한다.
   ========================================================================== */

import { DATA_ROOT } from './config.js?v=10';

/** Firestore 오류 코드에서 짧은 안내 문구 만들기 */
export function firestoreErrorCode(err) {
  return err && err.code ? String(err.code) : '';
}

/**
 * @param {object} db  firebase/firestore 의 getFirestore(app) 결과
 * @param {object} fs  firebase/firestore 모듈 네임스페이스
 */
export function createStudyDb(db, fs) {
  const root = DATA_ROOT;
  const categoriesCol = () => fs.collection(db, ...root, 'categories');
  const problemsCol = () => fs.collection(db, ...root, 'problems');
  const categoryDoc = (id) => fs.doc(db, ...root, 'categories', id);
  const problemDoc = (id) => fs.doc(db, ...root, 'problems', id);

  /* ---------------- 카테고리 ---------------- */

  async function listCategories(subject) {
    const snap = await fs.getDocs(
      fs.query(categoriesCol(), fs.where('subject', '==', subject)),
    );
    return snap.docs
      .map((d) => ({ id: d.id, ...d.data() }))
      .sort((a, b) => {
        const diff = (Number(a.order) || 0) - (Number(b.order) || 0);
        if (diff !== 0) return diff;
        return String(a.name || '').localeCompare(String(b.name || ''), 'ko');
      });
  }

  async function addCategory(subject, name, existingCategories) {
    const maxOrder = (existingCategories || []).reduce(
      (m, c) => Math.max(m, Number(c.order) || 0),
      0,
    );
    const ref = await fs.addDoc(categoriesCol(), {
      subject,
      name,
      order: maxOrder + 1,
      createdAt: new Date().toISOString(),
    });
    return ref.id;
  }

  async function renameCategory(id, name) {
    await fs.updateDoc(categoryDoc(id), { name });
  }

  /** order 한 번에 바꾸기: pairs = [[id, order], ...] */
  async function updateCategoryOrders(pairs) {
    const batch = fs.writeBatch(db);
    for (const [id, order] of pairs || []) {
      batch.update(categoryDoc(id), { order: Number(order) || 0 });
    }
    await batch.commit();
  }

  /** 카테고리만 지운다. 그 카테고리의 문제 문서는 건드리지 않는다 */
  async function deleteCategory(id) {
    await fs.deleteDoc(categoryDoc(id));
  }

  /** 카테고리별 문제 수 (문서를 내려받지 않는 count 쿼리) — 실패한 칸은 null */
  async function countProblemsByCategory(categoryIds) {
    const out = {};
    if (typeof fs.getCountFromServer !== 'function') return out;
    await Promise.all(
      categoryIds.map(async (id) => {
        try {
          const snap = await fs.getCountFromServer(
            fs.query(problemsCol(), fs.where('categoryId', '==', id)),
          );
          out[id] = snap.data().count;
        } catch (err) {
          out[id] = null;
        }
      }),
    );
    return out;
  }

  /* ---------------- 문제 ---------------- */

  /** 한 카테고리의 문제 목록 (number 오름차순, 문서 전체 포함) */
  async function listProblems(categoryId) {
    const snap = await fs.getDocs(
      fs.query(problemsCol(), fs.where('categoryId', '==', categoryId)),
    );
    return snap.docs
      .map((d) => ({ id: d.id, ...d.data() }))
      .sort((a, b) => (Number(a.number) || 0) - (Number(b.number) || 0));
  }

  /**
   * 새 문제 번호 = 그 카테고리의 현재 최대 number + 1.
   * 1) where categoryId == + orderBy number desc + limit 1 (복합 색인 있으면 한 번에)
   * 2) 색인이 없어 failed-precondition 이면 → loadedProblems(이미 불러 둔 그 카테고리 목록)에서 최대값 + 1
   */
  async function nextNumber(categoryId, loadedProblems) {
    try {
      const snap = await fs.getDocs(
        fs.query(
          problemsCol(),
          fs.where('categoryId', '==', categoryId),
          fs.orderBy('number', 'desc'),
          fs.limit(1),
        ),
      );
      const top = snap.empty ? 0 : Number(snap.docs[0].data().number) || 0;
      return top + 1;
    } catch (err) {
      const code = firestoreErrorCode(err);
      if (code.includes('failed-precondition') && Array.isArray(loadedProblems)) {
        const maxNumber = loadedProblems.reduce(
          (m, p) => Math.max(m, Number(p.number) || 0),
          0,
        );
        return maxNumber + 1;
      }
      throw err;
    }
  }

  async function createProblem(data) {
    const ref = await fs.addDoc(problemsCol(), data);
    return ref.id;
  }

  async function updateProblem(id, data) {
    await fs.updateDoc(problemDoc(id), data);
  }

  async function deleteProblem(id) {
    await fs.deleteDoc(problemDoc(id));
  }

  /* ---------------- 사용자 진행 기록 (3단계) ---------------- */

  const userDoc = (uid) => fs.doc(db, ...root, 'users', uid);
  const progressCol = (uid) => fs.collection(db, ...root, 'users', uid, 'progress');
  const progressDoc = (uid, problemId) => fs.doc(db, ...root, 'users', uid, 'progress', problemId);

  /** 내 진행 기록 전체(문제마다 1문서, 작음) → { [problemId]: record } */
  async function getAllProgress(uid) {
    const snap = await fs.getDocs(progressCol(uid));
    const out = {};
    for (const d of snap.docs) out[d.id] = d.data();
    return out;
  }

  /** 진행 기록 1문제 저장 (merge: true — attempts·createdAt 등 기존 값 유지) */
  async function saveProgress(uid, problemId, data) {
    await fs.setDoc(progressDoc(uid, problemId), data, { merge: true });
  }

  /** 최근 위치 등 사용자 문서 저장 (merge) */
  async function saveUserMeta(uid, data) {
    await fs.setDoc(userDoc(uid), data, { merge: true });
  }

  /* ---------------- 아이디어 노트 (4단계) ---------------- */

  const ideaCategoriesCol = (uid) => fs.collection(db, ...root, 'users', uid, 'ideaCategories');
  const ideaCategoryDoc = (uid, id) => fs.doc(db, ...root, 'users', uid, 'ideaCategories', id);
  const ideasCol = (uid) => fs.collection(db, ...root, 'users', uid, 'ideas');
  const ideaDoc = (uid, id) => fs.doc(db, ...root, 'users', uid, 'ideas', id);

  /** 내 세부 카테고리 전체 (order 오름차순, 같으면 이름순) */
  async function listIdeaCategories(uid) {
    const snap = await fs.getDocs(ideaCategoriesCol(uid));
    return snap.docs
      .map((d) => ({ id: d.id, ...d.data() }))
      .sort((a, b) => {
        const diff = (Number(a.order) || 0) - (Number(b.order) || 0);
        if (diff !== 0) return diff;
        return String(a.name || '').localeCompare(String(b.name || ''), 'ko');
      });
  }

  /** 세부 카테고리 추가 — order = 그 과목의 현재 최대 + 1 */
  async function addIdeaCategory(uid, subject, name, existingCategories) {
    const maxOrder = (existingCategories || []).reduce(
      (m, c) => Math.max(m, Number(c.order) || 0),
      0,
    );
    const ref = await fs.addDoc(ideaCategoriesCol(uid), {
      subject,
      name,
      order: maxOrder + 1,
      createdAt: new Date().toISOString(),
    });
    return ref.id;
  }

  async function renameIdeaCategory(uid, id, name) {
    await fs.updateDoc(ideaCategoryDoc(uid, id), { name });
  }

  /**
   * 세부 카테고리만 지운다. 그 카테고리에 있던 아이디어는 남기고 categoryId만 ''(
   * 미분류)로 정리한다 — 카테고리 삭제와 아이디어 정리를 한 배치로 묶는다.
   * 아이디어의 updatedAt은 건드리지 않는다(정렬 순서 유지).
   */
  async function deleteIdeaCategory(uid, categoryId, ideaIdsToClear) {
    const batch = fs.writeBatch(db);
    for (const ideaId of ideaIdsToClear || []) {
      batch.update(ideaDoc(uid, ideaId), { categoryId: '' });
    }
    batch.delete(ideaCategoryDoc(uid, categoryId));
    await batch.commit();
  }

  /** 내 아이디어 전체 → [{ id, subject, categoryId, text, problemIds, createdAt, updatedAt }] */
  async function getAllIdeas(uid) {
    const snap = await fs.getDocs(ideasCol(uid));
    return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
  }

  async function addIdea(uid, data) {
    const ref = await fs.addDoc(ideasCol(uid), data);
    return ref.id;
  }

  async function updateIdea(uid, id, data) {
    await fs.updateDoc(ideaDoc(uid, id), data);
  }

  async function deleteIdea(uid, id) {
    await fs.deleteDoc(ideaDoc(uid, id));
  }

  /* ---------------- 추천 아이디어 캐시 (5단계) ---------------- */

  // 문서 id에 '/'는 못 쓰므로 방어적으로 바꾼다(문제 id는 보통 영숫자 자동 id)
  const suggestionDoc = (uid, problemId) =>
    fs.doc(db, ...root, 'users', uid, 'suggestions', String(problemId || '').replace(/\//g, '_'));

  /** 저장된 추천 아이디어 → { problemId, ideas, createdAt } | null */
  async function getSuggestion(uid, problemId) {
    if (!uid || !problemId) return null;
    const snap = await fs.getDoc(suggestionDoc(uid, problemId));
    const exists = typeof snap.exists === 'function' ? snap.exists() : !!snap.exists;
    if (!exists) return null;
    return snap.data() || null;
  }

  /** 추천 아이디어 저장(덮어쓰기) — { problemId, ideas:[{title, body}], createdAt } */
  async function saveSuggestion(uid, problemId, data) {
    await fs.setDoc(suggestionDoc(uid, problemId), data);
  }

  /* ---------------- 관리자: 동생 계정 찾기 (5단계) ---------------- */

  const usersCol = () => fs.collection(db, ...root, 'users');

  /** 이메일로 사용자 문서 찾기 → { uid, ...data } | null */
  async function findUserByEmail(email) {
    const target = String(email || '').trim().toLowerCase();
    if (!target) return null;
    const pick = (docs) => {
      for (const d of docs || []) {
        const data = (typeof d.data === 'function' ? d.data() : d.data) || {};
        if (String(data.email || '').trim().toLowerCase() === target) {
          return { uid: String(d.id || ''), ...data };
        }
      }
      return null;
    };
    const snap = await fs.getDocs(fs.query(usersCol(), fs.where('email', '==', target)));
    const exact = pick(snap && snap.docs);
    if (exact) return exact;
    // 이메일 대소문자가 다르게 저장돼 있을 수 있어 목록에서 한 번 더 찾는다(users 문서는 몇 개 안 됨)
    const all = await fs.getDocs(usersCol());
    return pick(all && all.docs);
  }

  /**
   * 연관 문제 배지에 필요한 최소 정보만 읽는다.
   * 문제 문서는 사진 때문에 크지만, 연관된 문제 id만 getDoc으로 하나씩(캐시는 호출부에서) 읽는다.
   * 없으면 null.
   */
  async function getProblemMeta(problemId) {
    const snap = await fs.getDoc(problemDoc(problemId));
    const exists = typeof snap.exists === 'function' ? snap.exists() : !!snap.exists;
    if (!exists) return null;
    const d = snap.data() || {};
    return {
      id: snap.id || problemId,
      subject: String(d.subject || ''),
      categoryId: String(d.categoryId || ''),
      number: d.number != null && Number.isFinite(Number(d.number)) ? Number(d.number) : null,
    };
  }

  return {
    listCategories,
    addCategory,
    renameCategory,
    updateCategoryOrders,
    deleteCategory,
    countProblemsByCategory,
    listProblems,
    nextNumber,
    createProblem,
    updateProblem,
    deleteProblem,
    getAllProgress,
    saveProgress,
    saveUserMeta,
    listIdeaCategories,
    addIdeaCategory,
    renameIdeaCategory,
    deleteIdeaCategory,
    getAllIdeas,
    addIdea,
    updateIdea,
    deleteIdea,
    getProblemMeta,
    getSuggestion,
    saveSuggestion,
    findUserByEmail,
  };
}
