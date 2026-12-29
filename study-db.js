/* ==========================================================================
   study-db.js — 공부방 2단계 Firestore 데이터 계층

   쓰는 경로는 딱 두 컬렉션 (config.js 의 DATA_ROOT 아래):
   - /apps/studyApp/categories/{categoryId}
       { subject, name, order, createdAt }
   - /apps/studyApp/problems/{problemId}
       { subject, categoryId, number, images, solution, answer,
         choices, answerIndex, hints, createdAt, updatedAt }

   - 보안 규칙: 두 계정 읽기, 관리자만 쓰기 (firestore.rules 참고)
   - 날짜는 모두 ISO 문자열 (new Date().toISOString())
   - 복합 색인이 필요한 쿼리(where + orderBy 다른 필드)는 피한다.
     꼭 필요한 nextNumber 만 시도 후 실패(failed-precondition)하면
     이미 불러 둔 목록에서 계산한다.
   ========================================================================== */

import { DATA_ROOT } from './config.js?v=3';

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
  };
}
