#!/usr/bin/env python3
"""공부방 Worker 배포 스크립트 (Cloudflare API 사용)

- 토큰·키는 환경변수로만 읽는다: CLOUDFLARE_API_TOKEN, GEMINI_API_KEY
  (vault에 저장된 이름값이 명령이 그 이름을 읽을 때 환경변수로 들어온다)
- 하는 일
  1) 계정 id 찾기
  2) worker.js 를 모듈로 업로드 (평문 바인딩 FIREBASE_API_KEY 포함)
  3) GEMINI_API_KEY 를 비밀값(secret_text)으로 설정
  4) workers.dev 서브도메인 확인/설정, 접속 주소 출력
"""
import json
import os
import sys

import requests

API = "https://api.cloudflare.com/client/v4"
SCRIPT = "gongbubang-api"
FIREBASE_API_KEY = "AIzaSyBb-pFzg7uTplyvcAOQ80jYDVsgEdMMNkI"
HERE = os.path.dirname(os.path.abspath(__file__))


def die(msg, data=None):
    print("FAIL:", msg)
    if data is not None:
        print(json.dumps(data, ensure_ascii=False)[:1500])
    sys.exit(1)


def main():
    token = os.environ.get("CLOUDFLARE_API_TOKEN", "")
    gkey = os.environ.get("GEMINI_API_KEY", "")
    if not token:
        die("CLOUDFLARE_API_TOKEN 이 없어요")
    if not gkey:
        die("GEMINI_API_KEY 가 없어요")

    h = {"Authorization": f"Bearer {token}"}

    # 1) 계정
    r = requests.get(f"{API}/accounts", headers=h, timeout=30)
    j = r.json() if r.content else {}
    if not j.get("success"):
        die("계정 목록 조회 실패", j)
    accts = j.get("result") or []
    if not accts:
        die("계정이 없어요")
    acct = accts[0]
    acct_id = acct["id"]
    print("account:", acct.get("name"), acct_id[:6] + "…")

    # 2) worker.js 업로드
    with open(os.path.join(HERE, "worker.js"), "rb") as f:
        code = f.read()
    meta = {
        "main_module": "worker.js",
        "compatibility_date": "2026-12-01",
        "bindings": [
            {"type": "plain_text", "name": "FIREBASE_API_KEY", "text": FIREBASE_API_KEY},
            {"type": "plain_text", "name": "GEMINI_MODEL", "text": "gemini-3.5-flash-lite"},
        ],
    }
    r = requests.put(
        f"{API}/accounts/{acct_id}/workers/scripts/{SCRIPT}",
        headers=h,
        files={
            "metadata": (None, json.dumps(meta), "application/json"),
            "worker.js": ("worker.js", code, "application/javascript+module"),
        },
        timeout=60,
    )
    j = r.json() if r.content else {}
    if not j.get("success"):
        die("스크립트 업로드 실패", j)
    print("script uploaded:", SCRIPT)

    # 3) 비밀값 설정
    r = requests.put(
        f"{API}/accounts/{acct_id}/workers/scripts/{SCRIPT}/secrets",
        headers={**h, "Content-Type": "application/json"},
        json={"name": "GEMINI_API_KEY", "text": gkey, "type": "secret_text"},
        timeout=30,
    )
    j = r.json() if r.content else {}
    if not j.get("success"):
        die("비밀값 설정 실패", j)
    print("secret set: GEMINI_API_KEY")

    # 4) workers.dev 서브도메인
    r = requests.get(f"{API}/accounts/{acct_id}/workers/subdomain", headers=h, timeout=30)
    j = r.json() if r.content else {}
    sub = (j.get("result") or {}).get("subdomain") if j.get("success") else None
    if not sub:
        for cand in ["gongbubang-study", "gongbubang", "chase-study-app"]:
            r = requests.put(
                f"{API}/accounts/{acct_id}/workers/subdomain",
                headers={**h, "Content-Type": "application/json"},
                json={"subdomain": cand},
                timeout=30,
            )
            j = r.json() if r.content else {}
            if j.get("success"):
                sub = (j.get("result") or {}).get("subdomain") or cand
                break
            print("subdomain 시도 실패:", cand, (j.get("errors") or [{}])[0].get("message"))
    if not sub:
        print("NOTE: workers.dev 서브도메인을 못 정했어요. 대시보드에서 한 번 정해 주세요.")
        return
    print("worker url: https://%s.%s.workers.dev" % (SCRIPT, sub))

    # 5) 밖에서 부르면 거절되는지 확인 (토큰 없이)
    r = requests.post(f"https://{SCRIPT}.{sub}.workers.dev/api/health", json={}, timeout=30)
    print("unauthenticated health:", r.status_code, r.text[:200])


if __name__ == "__main__":
    main()
