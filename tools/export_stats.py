"""Статистика номеров для карточек и сортировок: data/stats.json.

Запускается в GitHub Actions ДО сборки сайта (секрет GOOGLE_SA_JSON).
Читает из Firestore агрегаты (одно чтение на документ, без чтения
комментариев и оценок):
  * buzz/<номер>     — поле total: сколько комментариев у номера;
  * rateAgg/<номер>  — n: сколько оценок, overall: сумма «общего впечатления».

Пишет `data/stats.json`:
  {"updated": "2026-...", "numbers": {"<id>": {"c": 12, "r": 4.5, "n": 3}}}

Файл читает build.py при рендере карточек: число комментариев и звёзды,
плюс сортировки «по обсуждению» и «по оценке». Клиент Firestore не трогает.
"""
import json
import sys
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import apply_edits as ae  # noqa: E402

import os  # noqa: E402

PROJECT = os.environ.get("FIREBASE_PROJECT", "socgum-catalog-sandbox")
ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "data"
BASE = f"{ae.FS}/projects/{PROJECT}/databases/(default)/documents"


def list_docs(token, coll, page=300):
    """Все документы коллекции (с постраничной догрузкой)."""
    out = []
    url = f"{BASE}/{coll}?pageSize={page}"
    while url:
        data = ae.api(url, token)
        out.extend(data.get("documents", []))
        nxt = data.get("nextPageToken")
        url = f"{BASE}/{coll}?pageSize={page}&pageToken={nxt}" if nxt else None
    return out


def doc_id(doc):
    return doc.get("name", "").rsplit("/", 1)[-1]


def num(fields, key):
    v = (fields or {}).get(key) or {}
    try:
        if "integerValue" in v:
            return int(v["integerValue"])
        if "doubleValue" in v:
            return int(float(v["doubleValue"]))
    except (TypeError, ValueError):
        pass
    return 0


def main():
    sa = ae.service_account()
    if not sa:
        print("Секрет GOOGLE_SA_JSON не задан — статистику пропускаю…")
        return 0
    token = ae.access_token(sa)
    stats = {}

    for d in list_docs(token, "buzz"):
        nid = doc_id(d)
        total = num(d.get("fields"), "total")
        if total:
            stats.setdefault(nid, {})["c"] = total

    rated = 0
    for d in list_docs(token, "rateAgg"):
        nid = doc_id(d)
        f = d.get("fields")
        n = num(f, "n")
        overall = num(f, "overall")
        idea = num(f, "idea")
        comp = num(f, "comp")
        perf = num(f, "perf")
        stage = num(f, "stage")
        if n <= 0:
            continue
        # средняя сумма по 26-балльной шкале сайта:
        # 4 критерия по 5 + «общее впечатление» x1.2 (OVERALL_W в social.js), максимум 26
        avg = round((idea + comp + perf + stage + overall * 1.2) / n, 1)
        if avg <= 0:
            continue
        item = stats.setdefault(nid, {})
        item["r"] = avg
        item["n"] = n
        rated += 1

    DATA.mkdir(parents=True, exist_ok=True)
    out = DATA / "stats.json"
    payload = {"updated": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"), "numbers": stats}
    out.write_text(json.dumps(payload, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    print(f"Статистика: {len(stats)} номеров (с оценками {rated}) → data/stats.json ({out.stat().st_size} байт)")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as exc:  # сборку сайта не валим
        print("::error::Статистика не собралась:", exc)
        sys.exit(0)
