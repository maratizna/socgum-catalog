#!/usr/bin/env python3
"""Сборщик каталога номеров СоцГума.

Берёт данные из Google Таблицы (или из демо-файла), проверяет их, готовит обложки
и собирает готовый статический сайт в папку site/.

Если в таблице есть ошибки, сайт НЕ пересобирается: на публикации остаётся прошлая
версия, а в отчёте написано, на каком листе и в какой строке что исправить.

Переменные окружения (все необязательные):
  SHEET_ID        идентификатор Google Таблицы (длинный код из её адреса)
  SHEET_XLSX_URL  прямая ссылка на xlsx (вместо SHEET_ID)
  SHEET_FILE      путь к локальному xlsx-файлу (для проверки на своём компьютере)
Если не задано ничего, используется data/demo.xlsx и на сайте показывается пометка «демо».
"""
import datetime as dt
import difflib
import hashlib
import html
import io
import json
import os
import random
import re
import shutil
import sys
import tempfile
import time
import urllib.error
import urllib.request
import zipfile
from collections import OrderedDict, defaultdict
from pathlib import Path
from urllib.parse import parse_qs, urlparse

import openpyxl
from jinja2 import Environment, FileSystemLoader, select_autoescape
from PIL import Image, ImageDraw, ImageFilter, ImageFont, ImageOps

ROOT = Path(__file__).resolve().parent
OUT = ROOT / "site"
TMP = ROOT / "site.tmp"
COVERS = ROOT / "covers"
Image.MAX_IMAGE_PIXELS = 200_000_000

# ---------------------------------------------------------------- вспомогательное

TRANSLIT = dict(zip("абвгдежзийклмнопрстуфхцчшщъыьэюя", [
    "a", "b", "v", "g", "d", "e", "zh", "z", "i", "y", "k", "l", "m", "n", "o", "p", "r", "s", "t",
    "u", "f", "kh", "ts", "ch", "sh", "shch", "", "y", "", "e", "yu", "ya"]))


def norm(s):
    """Для сравнения имён и названий: без регистра, без лишних пробелов, ё = е."""
    return re.sub(r"\s+", " ", str(s or "").strip()).casefold().replace("ё", "е")


def ru_plural(n, one, few, many):
    """Русское склонение: 1 номер, 2 номера, 5 номеров."""
    n = abs(int(n))
    if n % 10 == 1 and n % 100 != 11:
        return one
    if 2 <= n % 10 <= 4 and not (12 <= n % 100 <= 14):
        return few
    return many


def slugify(s):
    s = norm(s)
    s = "".join(TRANSLIT.get(ch, ch) for ch in s)
    s = re.sub(r"[^a-z0-9]+", "-", s).strip("-")
    return s or "x"


class Slugs:
    def __init__(self):
        self.used = set()

    def make(self, text):
        base = slugify(text)
        slug, i = base, 2
        while slug in self.used:
            slug = f"{base}-{i}"
            i += 1
        self.used.add(slug)
        return slug


ID_RE = re.compile(r"[A-Za-z0-9_-]+")


def assign_slugs(rows, sheet, report, label):
    """Адрес строки = её ID из таблицы. Если ID нет, делаем из названия и предупреждаем:
    такой адрес сменится при переименовании. Возвращает ({номер строки: адрес}, Slugs)."""
    slugs, out = Slugs(), {}
    for r in rows:
        sid = r.get("id", "")
        if not sid:
            continue
        if not ID_RE.fullmatch(sid):
            report.error(sheet, r["_row"], f"ID «{sid}» должен состоять только из латинских букв, цифр, дефиса и подчёркивания.")
        elif sid.casefold() in slugs.used:
            report.error(sheet, r["_row"], f"ID «{sid}» уже встречался выше. У каждой строки свой ID.")
        else:
            slugs.used.add(sid.casefold())
            out[r["_row"]] = sid
    missing = []
    for r in rows:
        if r["_row"] not in out and r.get("name"):
            out[r["_row"]] = slugs.make(r["name"])
            missing.append(r["_row"])
    if missing:
        report.warn(sheet, missing[0], f"{label}: у {len(missing)} строк нет ID, адрес взят из названия и сменится при переименовании. "
                                       "Выберите в таблице Каталог → Проставить ID.")
    return out, slugs


def hms(sec):
    sec = int(sec)
    h, rem = divmod(sec, 3600)
    m, s = divmod(rem, 60)
    return f"{h}:{m:02d}:{s:02d}" if h else f"{m}:{s:02d}"


def vk_t(sec):
    sec = int(sec)
    h, rem = divmod(sec, 3600)
    m, s = divmod(rem, 60)
    out = (f"{h}h" if h else "") + (f"{m}m" if m or h else "") + f"{s}s"
    return out


MONTHS = ["января", "февраля", "марта", "апреля", "мая", "июня", "июля", "августа",
          "сентября", "октября", "ноября", "декабря"]


def ru_date(d):
    return f"{d.day} {MONTHS[d.month - 1]} {d.year}" if d else ""


def cell_text(v):
    if v is None:
        return ""
    if isinstance(v, dt.datetime):
        return v.date().isoformat() if v.time() == dt.time(0) else v.isoformat(sep=" ")
    if isinstance(v, dt.date):
        return v.isoformat()
    if isinstance(v, dt.time):
        return f"{v.hour}:{v.minute:02d}:{v.second:02d}"
    if isinstance(v, dt.timedelta):
        return hms(v.total_seconds())
    if isinstance(v, float) and v.is_integer():
        return str(int(v))
    return str(v).strip()


def parse_seconds(v):
    """Время из таблицы -> секунды. None, если не удалось разобрать."""
    if v is None or v == "":
        return None
    if isinstance(v, dt.time):
        return v.hour * 3600 + v.minute * 60 + v.second
    if isinstance(v, dt.timedelta):
        return int(v.total_seconds())
    if isinstance(v, dt.datetime):
        return v.hour * 3600 + v.minute * 60 + v.second
    if isinstance(v, (int, float)):
        if 0 < v < 1:  # доля суток, если ячейка в формате «время»
            return int(round(v * 86400))
        return int(v)
    s = str(v).strip().lower().replace("ч", "h").replace("м", "m").replace("с", "s")
    m = re.fullmatch(r"(?:(\d+):)?(\d{1,2}):(\d{2})(?:[.,]\d+)?", s)
    if m:
        h, mi, se = int(m.group(1) or 0), int(m.group(2)), int(m.group(3))
        if mi > 59 or se > 59:
            return None
        return h * 3600 + mi * 60 + se
    m = re.fullmatch(r"(?:(\d+)h)?\s*(?:(\d+)m)?\s*(?:(\d+)s)?", s)
    if m and any(m.groups()):
        return int(m.group(1) or 0) * 3600 + int(m.group(2) or 0) * 60 + int(m.group(3) or 0)
    if re.fullmatch(r"\d+", s):
        return int(s)
    return None


def parse_date(v):
    if v is None or v == "":
        return None
    if isinstance(v, dt.datetime):
        return v.date()
    if isinstance(v, dt.date):
        return v
    s = str(v).strip()
    for fmt in ("%Y-%m-%d", "%d.%m.%Y", "%d.%m.%y", "%Y.%m.%d"):
        try:
            return dt.datetime.strptime(s, fmt).date()
        except ValueError:
            pass
    return None


def parse_video(url):
    """Ссылка VK -> параметры встраивания. None, если это не ссылка на видео VK."""
    url = html.unescape(str(url or "")).strip()
    if not url:
        return None
    parsed = urlparse(url if "://" in url else "https://" + url)
    q = parse_qs(parsed.query)
    oid = vid = None
    h = (q.get("hash") or [""])[0]
    if "oid" in q and "id" in q:
        oid, vid = q["oid"][0], q["id"][0]
    else:
        m = re.search(r"video(-?\d+)_(\d+)", url)
        if m:
            oid, vid = m.group(1), m.group(2)
    if not (oid and vid and re.fullmatch(r"-?\d+", oid) and re.fullmatch(r"\d+", vid)):
        return None
    host = "vkvideo.ru" if "vkvideo.ru" in parsed.netloc else "vk.com"
    if h and not re.fullmatch(r"[0-9a-fA-F]+", h):
        h = ""
    return {"oid": oid, "id": vid, "hash": h, "host": host}


def season_of(raw, date, year):
    """Учебный год: «25-26» или «2025–2026» из таблицы, иначе по дате (с сентября начинается новый год).
    Возвращает (подпись «2025–2026», год начала) или ("", 0)."""
    m = re.fullmatch(r"\s*(\d{2,4})\s*[-–—/]\s*(\d{2,4})\s*", str(raw or ""))
    if m:
        a, b = int(m.group(1)), int(m.group(2))
        a = a + 2000 if a < 100 else a
        b = b + 2000 if b < 100 else b
        if b == a + 1:
            return f"{a}–{b}", a
    if date:
        a = date.year if date.month >= 9 else date.year - 1
        return f"{a}–{a + 1}", a
    return "", 0


def watch_link(url):
    """Ссылка на запись, которую нельзя встроить плеером (пост VK, YouTube): кнопка «Смотреть…»."""
    url = html.unescape(str(url or "")).strip()
    if not re.match(r"^https?://\S+$", url, re.I):
        return None
    host = urlparse(url).netloc.lower()
    if host.endswith(("vk.com", "vk.ru", "vkvideo.ru")):
        label = "во ВКонтакте"
    elif "youtube.com" in host or "youtu.be" in host:
        label = "на YouTube"
    else:
        label = "по ссылке"
    return {"url": url, "label": label}


def safe_href(value):
    """Внешняя ссылка для страницы: пропускаем только http(s), иначе пустая строка.
    Нужно, чтобы из таблицы (или из профиля) не попала ссылка вида javascript:."""
    value = html.unescape(str(value or "")).strip()
    return value if re.match(r"^https?://\S+$", value, re.I) else ""


SOCIAL_KINDS = [
    (("vk.com", "vk.ru", "vkvideo.ru"), "vk", "ВКонтакте"),
    (("t.me", "telegram.me", "telegram.org"), "tg", "Telegram"),
    (("instagram.com",), "ig", "Instagram"),
    (("youtube.com", "youtu.be"), "yt", "YouTube"),
    (("tiktok.com",), "tt", "TikTok"),
    (("rutube.ru",), "rt", "Rutube"),
]


def social_links(text):
    """Ссылки на группы и соцсети из ячейки (через пробел, запятую или перенос строки): значок и название сети."""
    out, seen = [], set()
    for part in re.split(r"[\s,;]+", html.unescape(str(text or ""))):
        url = part.strip()
        if not re.match(r"^https?://\S+$", url, re.I) or url in seen:
            continue
        seen.add(url)
        host = urlparse(url).netloc.lower().removeprefix("www.")
        kind, label = "web", host or "Сайт"
        for hosts, k, name in SOCIAL_KINDS:
            if any(host == h or host.endswith("." + h) for h in hosts):
                kind, label = k, name
                break
        out.append({"url": url, "kind": kind, "label": label})
    return out


def playlist_entry(text):
    """Ссылка на плейлист концерта -> параметры встраивания. None, если ссылка не распознана."""
    url = html.unescape(str(text or "")).strip()
    if not re.match(r"^https?://\S+$", url, re.I):
        return None
    parsed = urlparse(url)
    host = parsed.netloc.lower().removeprefix("www.")
    # ВКонтакте: https://vk.ru/music/playlist/<владелец>_<id>_<hash>  (hash необязателен)
    if host.endswith(("vk.com", "vk.ru")):
        m = re.search(r"/music/playlist/(-?\d+)_(\d+)(?:_([0-9a-fA-F]+))?", url)
        if m:
            return {"kind": "vk-playlist", "url": url, "label": "ВКонтакте",
                    "owner": int(m.group(1)), "playlist": int(m.group(2)), "hash": m.group(3) or ""}
        return None
    # Яндекс Музыка: https://music.yandex.ru/album/<id>
    if host.endswith(("music.yandex.ru", "music.yandex.com")):
        m = re.search(r"/album/(\d+)", url)
        if m:
            return {"kind": "yandex-album", "url": url, "label": "Яндекс Музыка", "album": int(m.group(1))}
        return None
    # SoundCloud: https://soundcloud.com/<кто-то>/sets/<название>
    if host.endswith("soundcloud.com"):
        if "/sets/" in parsed.path:
            return {"kind": "sc-set", "url": url, "label": "SoundCloud"}
        return None
    return None


TRACK_KINDS = [
    (("music.yandex.ru", "music.yandex.com", "music.yandex.by", "music.yandex.kz"), "Яндекс Музыка"),
    (("disk.yandex.ru", "disk.yandex.com", "yadi.sk"), "Яндекс Диск"),
    (("vk.com", "vk.ru", "vkvideo.ru"), "ВКонтакте"),
    (("zvuk.com",), "Звук"),
    (("spotify.com", "open.spotify.com"), "Spotify"),
    (("soundcloud.com",), "SoundCloud"),
    (("music.apple.com",), "Apple Music"),
    (("music.youtube.com",), "YouTube Music"),
    (("youtube.com", "youtu.be"), "YouTube"),
]


def track_links(text):
    """Ссылки на трек из ячейки «Трек» (через пробел, запятую или перенос строки): адрес и название сервиса."""
    out, seen = [], set()
    for part in re.split(r"[\s,;]+", html.unescape(str(text or ""))):
        url = part.strip()
        if not re.match(r"^https?://\S+$", url, re.I) or url in seen:
            continue
        seen.add(url)
        host = urlparse(url).netloc.lower().removeprefix("www.")
        label = host or "Трек"
        for hosts, name in TRACK_KINDS:
            if any(host == h or host.endswith("." + h) for h in hosts):
                label = name
                break
        out.append({"url": url, "label": label})
    return out


def split_people(text):
    seen, out = set(), []
    for part in re.split(r"[,;\n]+", text or ""):
        name = re.sub(r"\s+", " ", part).strip()
        if name and norm(name) not in seen:
            seen.add(norm(name))
            out.append(name)
    return out


# ---------------------------------------------------------------- отчёт

class Report:
    def __init__(self):
        self.errors, self.warnings = [], []

    @staticmethod
    def _where(sheet, row):
        return f"лист «{sheet}», строка {row}" if row else f"лист «{sheet}»"

    def error(self, sheet, row, text):
        self.errors.append((self._where(sheet, row), text))

    def warn(self, sheet, row, text):
        self.warnings.append((self._where(sheet, row), text))

    def markdown(self, source, stats):
        lines = ["# Отчёт сборки каталога", "", f"Источник данных: {source}", ""]
        if stats:
            lines += [stats, ""]
        if self.errors:
            lines += [f"## Ошибки: {len(self.errors)}. Сайт не обновлён, на публикации осталась прошлая версия.", ""]
            lines += [f"- {w}: {t}" for w, t in self.errors] + [""]
        else:
            lines += ["## Ошибок нет", ""]
        if self.warnings:
            lines += [f"## Предупреждения: {len(self.warnings)}. Сайт собран, но стоит проверить.", ""]
            lines += [f"- {w}: {t}" for w, t in self.warnings] + [""]
        return "\n".join(lines)


# ---------------------------------------------------------------- чтение таблицы

SPEC = {
    "Концерты": {
        "name": ["название"], "date": ["дата"], "video": ["видео", "ссылка на видео"], "about": ["описание"],
        "id": ["id"], "season": ["учебный год", "поколение"], "year": ["год"], "topic": ["тема"],
        "cover": ["обложка"], "video2": ["видео 2", "видео2"], "ctype": ["тип концерта", "вид концерта"],
        "playlist": ["плейлист", "плейлист концерта", "музыка"],
    },
    "Направления": {"name": ["название"], "about": ["описание"], "id": ["id"], "kind": ["тип", "вне сцены"],
                    "c1": ["критерий 1"], "c2": ["критерий 2"], "c3": ["критерий 3"], "c4": ["критерий 4"],
                    "c5": ["общее впечатление"], "rnote": ["пояснение к оценке", "пояснение"]},
    "Номера": {
        "id": ["id"], "concert": ["концерт"], "direction": ["направление"],
        "order": ["№ в концерте", "номер в концерте", "порядок"], "title": ["название"],
        "collective": ["коллектив"], "performers": ["участники", "исполнители"], "choreographers": ["постановщики"],
        "about": ["описание"], "cover": ["обложка"], "start": ["начало"], "end": ["конец"],
        "old_url": ["старый адрес"], "links": ["ссылки", "соцсети", "группа"], "track": ["трек", "саундтрек"], "direction2": ["ещё направление", "еще направление", "второе направление"],
        "photos": ["фото", "фотографии", "фото номера"], "video": ["видео", "видео номера", "запись"],
        "start2": ["начало 2", "начало во второй записи"], "end2": ["конец 2", "конец во второй записи"],
    },
    "Люди": {"name": ["имя"], "about": ["о себе", "описание"], "link": ["ссылка"], "id": ["id"]},
    "Формы": {"title": ["форма"], "url": ["ссылка для сотрудников", "ссылка"]},
    "Доп. материалы": {"scope": ["относится к", "привязка"], "target": ["что", "к чему", "объект"], "mtype": ["тип"],
                       "url": ["ссылка", "ссылки", "фото"], "caption": ["подпись"], "other": ["связанный номер", "другой номер"], "author": ["кто добавил", "автор", "добавил"],},
}
REQUIRED = {
    "Концерты": ["name"], "Направления": ["name"],
    "Номера": ["id", "concert", "title"], "Люди": ["name"], "Формы": ["title", "url"], "Доп. материалы": ["target"],
}
OPTIONAL_SHEETS = {"Люди", "Формы", "Доп. материалы"}
RAW_COLS = {("Номера", "start"), ("Номера", "end")}  # время разбираем сами


FORMS = []   # ссылки на формы из листа «Формы», попадают в подвал сайта


def hnorm(s):
    return re.sub(r"[^0-9a-zа-я№]+", "", norm(s))


def open_workbook(report):
    """Возвращает (workbook, описание источника, демо?)."""
    local = os.environ.get("SHEET_FILE", "").strip()
    url = os.environ.get("SHEET_XLSX_URL", "").strip()
    sheet_id = os.environ.get("SHEET_ID", "").strip()
    if sheet_id and not url:
        if not re.fullmatch(r"[A-Za-z0-9_-]{20,}", sheet_id):
            report.error("настройки", None, "SHEET_ID похож не на идентификатор таблицы. Нужен длинный код из адреса таблицы между /d/ и /edit.")
            return None, "", False
        url = f"https://docs.google.com/spreadsheets/d/{sheet_id}/export?format=xlsx"
    if local:
        return openpyxl.load_workbook(local, data_only=True), f"файл {local}", False
    if url:
        data = None
        for attempt in range(3):
            try:
                req = urllib.request.Request(url, headers={"User-Agent": "socgum-catalog-builder/1.0"})
                with urllib.request.urlopen(req, timeout=60) as r:
                    data = r.read()
                break
            except (urllib.error.URLError, TimeoutError) as e:
                err = str(e)
                time.sleep(3 * (attempt + 1))
        if data is None:
            report.error("настройки", None, f"Не удалось скачать таблицу ({err}). Проверьте доступ: «Все, у кого есть ссылка — Читатель».")
            return None, "", False
        if not zipfile.is_zipfile(io.BytesIO(data)):
            report.error("настройки", None, "Вместо таблицы пришла веб-страница. Откройте доступ «Все, у кого есть ссылка — Читатель» и проверьте SHEET_ID.")
            return None, "", False
        return openpyxl.load_workbook(io.BytesIO(data), data_only=True), "Google Таблица", False
    return openpyxl.load_workbook(ROOT / "data" / "demo.xlsx", data_only=True), "демо-данные (data/demo.xlsx)", True


def read_sheet(wb, name, report):
    """Список словарей {поле: значение, '_row': номер строки}."""
    titles = {norm(t): t for t in wb.sheetnames}
    if norm(name) not in titles:
        if name not in OPTIONAL_SHEETS:
            report.error(name, None, f"Нет листа «{name}». Не переименовывайте листы.")
        return []
    ws = wb[titles[norm(name)]]
    rows = ws.iter_rows(values_only=True)
    header = next(rows, None)
    if not header:
        report.error(name, 1, "Лист пуст: нет строки с заголовками.")
        return []
    pos = {}
    hdr = {hnorm(h): i for i, h in enumerate(header) if h is not None}
    for field, aliases in SPEC[name].items():
        for a in aliases:
            if hnorm(a) in hdr:
                pos[field] = hdr[hnorm(a)]
                break
    for field in REQUIRED[name]:
        if field not in pos:
            report.error(name, 1, f"Нет столбца «{SPEC[name][field][0]}». Не меняйте заголовки в первой строке.")
    if any(f not in pos for f in REQUIRED[name]):
        return []
    out = []
    for i, row in enumerate(rows, start=2):
        rec = {"_row": i}
        for field, idx in pos.items():
            v = row[idx] if idx < len(row) else None
            rec[field] = v if (name, field) in RAW_COLS or field == "date" else cell_text(v)
        if all(cell_text(rec.get(f)) == "" for f in pos):
            continue
        out.append(rec)
    return out


# ---------------------------------------------------------------- модель данных

FORM_URL_RE = re.compile(r"^https://(docs\.google\.com/forms/|forms\.gle/)[^\s]+$")


def form_links(rows):
    """Лист «Формы» -> три кнопки для подвала: добавить концерт, добавить номер, дополнить номер."""
    found = {}
    for r in rows:
        title, url = norm(r.get("title") or ""), (r.get("url") or "").strip()
        if not FORM_URL_RE.match(url):
            continue
        if "дополн" in title:
            found.setdefault("C", url)
        elif "концерт" in title and "номер" not in title:
            found.setdefault("A", url)
        elif "номер" in title:
            found.setdefault("B", url)
    labels = {"A": "Добавить концерт", "B": "Добавить номер или направление", "C": "Дополнить номер или направление"}
    return [{"label": labels[k], "url": found[k]} for k in ("A", "B", "C") if k in found]


# Критерии оценки. Ключи в базе всегда одни и те же (idea, comp, perf, stage, overall), меняются только названия и подсказки.
# Формат: (ключ, название, подсказка, короткое название для строки под комментарием)
RATE_KEYS = ["idea", "comp", "perf", "stage", "overall"]
RATE_STAGE = [
    ("idea", "Замысел", "идея, образы, история номера", "замысел"),
    ("comp", "Постановка", "что придумал постановщик: рисунок, переходы, ритм, музыка", "постановка"),
    ("perf", "Исполнение", "как выступили артисты: техника, синхронность, игра", "исполнение"),
    ("stage", "Сценическое воплощение", "свет, костюмы, видео, реквизит", "сцена"),
    ("overall", "Общее впечатление", "эмоции, атмосфера, вайб", "впечатление"),
]
# Запасные критерии для направлений вне сцены. Их можно переопределить в листе «Направления» (столбцы «Критерий 1» … «Общее впечатление»).
RATE_OFF = {
    "админка": [
        ("Организованность", "порядок, сроки, чёткие договорённости", "организованность"),
        ("Понятность и связь", "ясно ли, что, где и когда; быстро ли отвечали", "связь"),
        ("Забота об участниках", "внимание, поддержка, атмосфера в команде", "забота"),
        ("Итог для концерта", "зал, расписание, всё ли сложилось в день концерта", "итог"),
        ("Общее впечатление", "чувствовали ли вы, что о вас позаботились", "впечатление"),
    ],
    "smm": [
        ("Подача и стиль", "оформление, единый визуальный язык", "подача"),
        ("Идея и тексты", "рубрики, анонсы, как рассказали о концерте", "тексты"),
        ("Живость и отклик", "интерес людей, ощущение живой группы", "отклик"),
        ("Фото и видео", "качество съёмки, монтажа, фотоотчётов", "фото и видео"),
        ("Общее впечатление", "захотелось ли прийти и участвовать", "впечатление"),
    ],
    "сценарка": [
        ("История и идея", "о чём концерт и как это придумано", "идея"),
        ("Тексты и диалоги", "слова ведущих и переходов", "тексты"),
        ("Связность концерта", "как номера собрались в одну историю", "связность"),
        ("Юмор и эмоции", "где улыбнулись и где задело", "юмор"),
        ("Общее впечатление", "как сценарий работал на концерт", "впечатление"),
    ],
    "декор": [
        ("Замысел", "образ и идея оформления", "замысел"),
        ("Исполнение на сцене", "как выглядит вживую: качество, детали", "исполнение"),
        ("Вписанность в номера", "помогал ли декор номерам и сцене", "вписанность"),
        ("Аккуратность", "надёжность, чистота работы", "аккуратность"),
        ("Общее впечатление", "создал ли декор атмосферу", "впечатление"),
    ],
    "рабы сцены": [
        ("Незаметность", "смены проходили без лишнего шума и пауз", "незаметность"),
        ("Чёткость и скорость", "реквизит, свет и смены вовремя", "чёткость"),
        ("Слаженность команды", "каждый знал своё место", "слаженность"),
        ("Безопасность", "аккуратность с реквизитом и техникой", "безопасность"),
        ("Общее впечатление", "всё ли шло как по маслу", "впечатление"),
    ],
}
RATE_OFF_GENERIC = [
    ("Организованность", "порядок и чёткость работы", "организованность"),
    ("Результат", "что получилось в итоге", "результат"),
    ("Команда", "слаженность и атмосфера", "команда"),
    ("Польза для концерта", "насколько это помогло концерту", "польза"),
    ("Общее впечатление", "ощущение от работы направления в целом", "впечатление"),
]


# Типы концертов для фильтра. Порядок — как в списке на сайте.
CONCERT_TYPES = [("gala", "Гала-концерты"), ("debut", "Дебюты"), ("vesna", "Весны"), ("lavash", "Лаваш")]


def concert_type(cell, name, topic=""):
    """Тип концерта: из столбца «Тип концерта», иначе по названию. Лаваш — летняя Студвесна."""
    for text in ((cell or ""), f"{name} {topic}"):
        t = norm(text)
        if not t:
            continue
        if "лаваш" in t or "летн" in t:
            return "lavash"
        if "гала" in t:
            return "gala"
        if "дебют" in t:
            return "debut"
        if "весн" in t:
            return "vesna"
    return ""


def _split_crit(cell):
    """«Название — подсказка» → (название, подсказка)."""
    t = (cell or "").strip()
    for sep in (" — ", " – ", " - "):
        if sep in t:
            a, b = t.split(sep, 1)
            return a.strip(), b.strip()
    return t, ""


def rate_criteria(r, offstage):
    """Пять критериев направления: из листа «Направления», иначе запасные. None — для сцены по умолчанию."""
    cells = [r.get(k) for k in ("c1", "c2", "c3", "c4", "c5")]
    given = [c for c in cells if (c or "").strip()]
    if not given and not offstage:
        return None
    base = RATE_OFF.get(norm(r.get("name", "")), RATE_OFF_GENERIC) if offstage else [(k[1], k[2], k[3]) for k in RATE_STAGE]
    out = []
    for i, key in enumerate(RATE_KEYS):
        if (cells[i] or "").strip():
            name, hint = _split_crit(cells[i])
            out.append((key, name, hint, name.lower()))
        else:
            b = base[i]
            out.append((key, b[0], b[1], b[2]))
    return out



IMG_EXT_RE = re.compile(r"\.(jpe?g|png|webp|gif)(\?|$)", re.I)


def parse_materials(rows, concerts, directions, numbers, report):
    """Лист «Доп. материалы»: фото, ссылки и связки номеров с другими концертами."""
    S = "Доп. материалы"
    pools = {"n": numbers, "c": concerts, "d": directions}

    def find(scope, target):
        if scope == "n":
            return numbers.get(target.strip().casefold())
        return pools[scope].get(norm(target))

    for r in rows:
        row, target = r["_row"], (r.get("target") or "").strip()
        if not target:
            report.warn(S, row, "Не заполнено, к чему относится строка (столбец «Что»). Строка пропущена.")
            continue
        sc = norm(r.get("scope"))
        scope = "n" if sc.startswith("ном") else "c" if sc.startswith("конц") else "d" if sc.startswith("напр") else None
        if sc and not scope:
            report.warn(S, row, f"«Относится к» = «{r['scope']}» не понято. Выберите из списка: Номер, Концерт или Направление. Строка пропущена.")
            continue
        if not scope:  # не указали: ищем по всем трём
            scope = next((k for k in ("n", "c", "d") if find(k, target)), None)
        obj = find(scope, target) if scope else None
        if not obj:
            report.warn(S, row, f"Не найдено «{target}» среди номеров, концертов и направлений. Строка пропущена.")
            continue
        raw_url = (r.get("url") or "").strip()
        other = (r.get("other") or "").strip()
        caption = (r.get("caption") or "").strip()
        t = norm(r.get("mtype"))
        kind = ("related" if t.startswith(("связ", "тот же", "друг", "номер")) else "photo" if t.startswith("фото") else
                "link" if t.startswith("ссыл") else None)
        if not kind:
            kind = "related" if other else ("photo" if raw_url and IMG_EXT_RE.search(raw_url) else "link" if raw_url else None)
        if not kind:
            report.warn(S, row, "Нет ни ссылки, ни связанного номера. Строка пропущена.")
            continue
        if kind == "related":
            if scope != "n":
                report.warn(S, row, "Связка с другим концертом возможна только для номера. Строка пропущена.")
                continue
            tid = other or raw_url
            o = numbers.get(tid.casefold())
            if not o:
                report.warn(S, row, f"Связанный номер «{tid}» не найден (нужен ID с листа «Номера»). Строка пропущена.")
                continue
            if o is obj:
                report.warn(S, row, "Номер связан сам с собой. Строка пропущена.")
                continue
            if o["concert"] is obj["concert"]:
                report.warn(S, row, f"Номера «{obj['title']}» и «{o['title']}» из одного концерта. Связка нужна для исполнения на разных концертах.")
            author = (r.get("author") or "").strip()
            # Подпись относится только к той стороне, для которой заведена строка:
            # у обратной связки подпись своя (или пустая — тогда покажем направление).
            for a, b in ((obj, o), (o, obj)):
                if not any(x["n"] is b for x in a["related"]):
                    a["related"].append({"n": b, "caption": caption if a is obj else "", "author": author})
            continue
        urls = [u for u in re.split(r"[\s;,]+", raw_url) if u]
        if not urls:
            report.warn(S, row, "Не заполнена ссылка. Строка пропущена.")
            continue
        for u in urls:
            if kind == "link":
                if not re.match(r"^https?://\S+$", u):
                    report.warn(S, row, f"«{u}» не похоже на ссылку (нужно начало https://). Пропущено.")
                    continue
                obj["materials"]["links"].append({"url": u, "label": caption or re.sub(r"^https?://(www\.)?", "", u).split("/")[0]})
            else:
                if not re.match(r"^https?://\S+$", u):
                    report.warn(S, row, f"Фото «{u}»: нужна прямая ссылка на картинку (начало https://). Пропущено.")
                    continue
                if re.match(r"^https?://(www\.|m\.)?vk\.com/", u, re.I):
                    report.warn(S, row, "Это страница ВК, а не картинка. Откройте фото, нажмите «Открыть оригинал» и скопируйте адрес картинки "
                                        "(он начинается с sun9-… и заканчивается на userapi.com/…). Фото не показано.")
                    continue
                m = re.search(r"drive\.google\.com/file/d/([\w-]+)", u) or re.search(r"drive\.google\.com/(?:open|uc)\?[^#]*?id=([\w-]+)", u)
                if m:
                    u = f"https://drive.google.com/thumbnail?id={m.group(1)}&sz=w1600"
                obj["materials"]["photos"].append({"src": u, "caption": caption})


# Иконки направлений (файл assets/dir-icons.svg): подбираются по названию направления, порядок правил важен.
ICON_RULES = [
    ("вокально", "note"), ("вокал", "mic"), ("инструмент", "guitar"), ("барабан", "drum"), ("удар", "drum"),
    ("хореограф", "dance"), ("танц", "dance"), ("театр", "ticket"), ("актер", "star"), ("оригинал", "spiral"),
    ("smm", "megaphone"), ("сценар", "script"), ("админ", "clipboard"), ("раб", "hammer"), ("декор", "spray"),
    ("футаж", "video"), ("видео", "video"), ("фото", "photo"), ("монтаж", "scissors"), ("мод", "hanger"), ("костюм", "hanger"),
]


def tilda_link(name, season):
    """Ссылка на блок концерта на тильда-странице СоцГума (только для известных типов).

    Год в якоре — год события: берём из названия, иначе из учебного года
    (для осенних концертов — следующий календарный год).
    """
    k = norm(name)
    m = re.search(r"(20\d\d)", name or "")
    if m:
        yy = m.group(1)[2:]
    else:
        ms = re.search(r"(20\d\d)", season or "")
        if not ms:
            return ""
        base = int(ms.group(1)) + (1 if "осень" in k else 0)
        yy = str(base % 100).zfill(2)
    if "гала" in k and "универ" in k:
        return f"https://socgumsu.tilda.ws/all_concert/socgum#galkaunivera{yy}"
    if "дебют" in k and "гала" in k:
        return f"https://socgumsu.tilda.ws/all_concert/socgum#galkadebutov{yy}"
    if "дебют" in k:
        for word, fac in (("соцфак", "socfuck"), ("ффж", "ffg"), ("истфак", "istfuck"), ("психфак", "psihfuck")):
            if word in k:
                return f"https://socgumsu.tilda.ws/all_concert/{fac}#debut{fac}{yy}"
        return ""
    if "весна" in k:
        for word, fac in (("соцфак", "socfuck"), ("ффж", "ffg"), ("истфак", "istfuck"), ("психфак", "psihfuck")):
            if word in k:
                return f"https://socgumsu.tilda.ws/all_concert/{fac}#vesna{fac}{yy}"
    if "гала" in k and "соцгум" in k:
        return f"https://socgumsu.tilda.ws/all_concert/socgum#galkadebutov{yy}"
    if "лаваш" in k:
        return f"https://socgumsu.tilda.ws/all_concert/socgum#letovesnasocgum{yy}"
    if "весна" in k or "студвесна" in k:
        return f"https://socgumsu.tilda.ws/all_concert/socgum#vesnasocgum{yy}"
    return ""


def direction_icon(name):
    k = norm(name)
    for word, icon in ICON_RULES:
        if word in k:
            return icon
    return None


GRAPH_MAX = 40   # сколько людей показывать на графе связей человека


def build_model(wb, report):
    sheets = {n: read_sheet(wb, n, report) for n in SPEC}
    FORMS[:] = form_links(sheets.get("Формы") or [])
    c_slug, _ = assign_slugs(sheets["Концерты"], "Концерты", report, "Концерты")
    d_slug, _ = assign_slugs(sheets["Направления"], "Направления", report, "Направления")
    p_slug, slugs_p = assign_slugs(sheets["Люди"], "Люди", report, "Люди")

    # Концерты
    concerts = OrderedDict()
    for r in sheets["Концерты"]:
        name = r["name"]
        if not name:
            report.error("Концерты", r["_row"], "Не заполнено название.")
            continue
        if norm(name) in concerts:
            report.error("Концерты", r["_row"], f"Концерт «{name}» записан дважды.")
            continue
        date = parse_date(r.get("date"))
        if r.get("date") not in (None, "") and not date:
            report.warn("Концерты", r["_row"], f"Дата «{cell_text(r['date'])}» не распознана. Формат: ГГГГ-ММ-ДД.")
        video_raw = r.get("video", "")
        video = parse_video(video_raw)
        links = []
        for raw in (video_raw if not video else "", r.get("video2", "")):
            if raw:
                wl = watch_link(raw)
                if wl:
                    links.append(wl)
                else:
                    report.warn("Концерты", r["_row"], f"Ссылка «{raw}» не похожа на ссылку на запись. Кнопки на сайте не будет.")
        season, season_start = season_of(r.get("season"), date, r.get("year"))
        if r.get("season") and not season:
            report.warn("Концерты", r["_row"], f"Учебный год «{r['season']}» не распознан. Пишите так: 25-26 или 2025–2026.")
        year = int(r["year"]) if re.fullmatch(r"\d{4}", r.get("year") or "") else (date.year if date else 0)
        cover_url = r.get("cover", "") if re.match(r"^https?://\S+$", r.get("cover", "") or "") else ""
        concerts[norm(name)] = {
            "name": name, "slug": c_slug[r["_row"]], "date": date, "video": video,
            "video_url": video_raw if "://" in str(video_raw) else "", "links": links, "row": r["_row"],
            "about": r.get("about", ""), "numbers": [], "season": season, "season_start": season_start,
            "year": year, "topic": r.get("topic", ""), "cover_url": cover_url,
            "ctype": concert_type(r.get("ctype"), name, r.get("topic", "")),
            "playlist": playlist_entry(r.get("playlist")),
            "tilda": tilda_link(name, season),
        }

    # Направления
    directions = OrderedDict()
    for r in sheets["Направления"]:
        name = r["name"]
        if name and norm(name) not in directions:
            directions[norm(name)] = {"name": name, "slug": d_slug[r["_row"]], "about": r.get("about", ""),
                                      "offstage": "вне" in norm(r.get("kind", "")),
                                      "criteria": rate_criteria(r, "вне" in norm(r.get("kind", ""))),
                                      "rate_note": (r.get("rnote") or "").strip() or None,
                                      "icon": direction_icon(name)}

    def suggest(value, options):
        close = difflib.get_close_matches(norm(value), list(options), n=1, cutoff=0.6)
        return f" Возможно, имелось в виду «{options[close[0]]['name']}»." if close else ""

    # Номера
    numbers, ids = OrderedDict(), set()
    for r in sheets["Номера"]:
        row, nid = r["_row"], r["id"]
        ok = True
        if not nid:
            report.error("Номера", row, "Не заполнен ID."); ok = False
        elif not re.fullmatch(r"[A-Za-z0-9_-]+", nid):
            report.error("Номера", row, f"ID «{nid}» должен состоять только из латинских букв, цифр, дефиса и подчёркивания."); ok = False
        elif nid.casefold() in ids:
            report.error("Номера", row, f"ID «{nid}» уже встречался выше. Каждый номер должен иметь свой ID."); ok = False
        if not r["title"]:
            report.error("Номера", row, "Не заполнено название."); ok = False
        concert = concerts.get(norm(r["concert"]))
        if not r["concert"]:
            report.error("Номера", row, "Не выбран концерт."); ok = False
        elif not concert:
            report.error("Номера", row, f"Концерта «{r['concert']}» нет на листе «Концерты».{suggest(r['concert'], concerts)}"); ok = False
        dirs_found = []
        for cell in (r.get("direction"), r.get("direction2")):
            if not cell:
                continue
            whole = directions.get(norm(cell))
            parts = [cell] if whole else [x.strip() for x in re.split(r"[;,/]+", cell) if x.strip()]
            for part in parts:
                d = directions.get(norm(part))
                if not d:
                    report.error("Номера", row, f"Направления «{part}» нет на листе «Направления».{suggest(part, directions)}"); ok = False
                elif d not in dirs_found:
                    dirs_found.append(d)
        direction = dirs_found[0] if dirs_found else None
        if not dirs_found and ok:
            report.warn("Номера", row, f"У номера «{r['title']}» не выбрано направление: он не попадёт в фильтр по направлениям.")
        start, end = parse_seconds(r.get("start")), parse_seconds(r.get("end"))
        if cell_text(r.get("start")) and start is None:
            report.error("Номера", row, f"Начало «{cell_text(r['start'])}» не распознано. Формат: ч:мм:сс, например 0:20:52."); ok = False
        if cell_text(r.get("end")) and end is None:
            report.error("Номера", row, f"Конец «{cell_text(r['end'])}» не распознан. Формат: ч:мм:сс, например 0:24:10."); ok = False
        if start is not None and end is not None:
            if end <= start:
                report.error("Номера", row, f"Конец ({hms(end)}) раньше начала ({hms(start)})."); ok = False
            elif end - start > 30 * 60:
                report.warn("Номера", row, f"Номер «{r['title']}» длится {hms(end - start)}. Если это ошибка, проверьте формат времени (ч:мм:сс).")
        order = None
        if r.get("order"):
            if re.fullmatch(r"\d+", r["order"]):
                order = int(r["order"])
            else:
                report.warn("Номера", row, f"№ в концерте «{r['order']}» не число, порядок возьмётся по времени начала.")
        if not ok:
            continue
        ids.add(nid.casefold())
        num = {
            "id": nid, "row": row, "title": r["title"], "collective": r.get("collective", ""),
            "concert": concert, "direction": direction, "directions": dirs_found, "order": order,
            "performers": split_people(r.get("performers")), "choreographers": split_people(r.get("choreographers")),
            "about": r.get("about", ""), "cover_name": r.get("cover", ""), "start": start, "end": end,
            "old_url": r.get("old_url", ""), "social": social_links(r.get("links")), "tracks": track_links(r.get("track")),
            "photos": r.get("photos", ""), "video": r.get("video", ""), "start2": (r.get("start2") or "").strip(), "end2": (r.get("end2") or "").strip(),
            "offstage": any(d.get("offstage") for d in dirs_found),
            "rate_dir": next((d for d in dirs_found if d.get("offstage")), None) or next((d for d in dirs_found if d.get("criteria")), None),
        }
        if concert and concert["video"] and start is None:
            report.warn("Номера", row, f"У номера «{r['title']}» нет начала: видео откроется с самого начала записи.")
        numbers[nid.casefold()] = num
        concert["numbers"].append(num)

    # порядок внутри концерта
    for c in concerts.values():
        c["numbers"].sort(key=lambda n: (n["order"] is None, n["order"] or 0, n["start"] is None, n["start"] or 0, n["row"]))
        for i, n in enumerate(c["numbers"], start=1):
            n["position"] = i

    # Доп. материалы
    for obj in list(concerts.values()) + list(directions.values()) + list(numbers.values()):
        obj["materials"] = {"photos": [], "links": []}
    for n in numbers.values():
        n["related"] = []
    parse_materials(sheets["Доп. материалы"], concerts, directions, numbers, report)

    # Люди
    people = OrderedDict()
    extra = {norm(r["name"]): r for r in sheets["Люди"] if r.get("name")}

    def person(name):
        k = norm(name)
        if k not in people:
            e = extra.get(k, {})
            people[k] = {"name": name, "slug": p_slug[e["_row"]] if e else slugs_p.make(name), "numbers": [],
                         "about": e.get("about", ""), "link": safe_href(e.get("link", ""))}
        return people[k]

    for n in numbers.values():
        n["people"] = {"choreographers": [], "performers": []}
        for role_key, role_word in (("choreographers", "постановщик"), ("performers", "участник")):
            for name in n[role_key]:
                p = person(name)
                n["people"][role_key].append(p)
                entry = next((x for x in p["numbers"] if x["number"] is n), None)
                if entry:
                    entry["roles"].append(role_word)
                else:
                    p["numbers"].append({"number": n, "roles": [role_word]})
    for k, e in extra.items():
        if k not in people:
            report.warn("Люди", e["_row"], f"«{e['name']}» нет ни в одном номере. Строка пока ни на что не влияет.")
    # кто добавил связку номеров: если такой человек есть в каталоге — ссылка на его страницу
    for n in numbers.values():
        for rel in n.get("related") or []:
            a = (rel.get("author") or "").strip()
            p = people.get(norm(a)) if a else None
            rel["author_name"] = a
            rel["author_slug"] = p["slug"] if p else ""

    loose = [p["name"] for k, p in people.items() if k not in extra]
    if loose:
        report.warn("Люди", None, f"У {len(loose)} человек нет строки на листе «Люди» (например, «{loose[0]}»): адрес их страницы зависит от написания имени. "
                                  "Выберите Каталог → Собрать список людей.")

    # похожие имена
    keys = list(people)
    by_tokens = defaultdict(list)
    for k in keys:
        by_tokens[" ".join(sorted(k.split()))].append(k)
    for group in by_tokens.values():
        if len(group) > 1:
            names = ", ".join(f"«{people[k]['name']}»" for k in group)
            report.warn("Номера", None, f"Возможно, это один человек: {names} (одинаковые слова в другом порядке). Приведите к одному написанию.")
    for i, a in enumerate(keys):
        for b in keys[i + 1:]:
            if abs(len(a) - len(b)) <= 2 and a[:2] == b[:2] and " ".join(sorted(a.split())) != " ".join(sorted(b.split())):
                if difflib.SequenceMatcher(None, a, b).ratio() >= 0.9:
                    report.warn("Номера", None, f"Возможно, это один человек: «{people[a]['name']}» и «{people[b]['name']}». Проверьте написание.")

    for p in people.values():
        def newest(x):
            c = x["number"]["concert"]
            when = c["date"].toordinal() if c["date"] else (dt.date(c["year"], 1, 1).toordinal() if c["year"] else 0)
            return (c["season_start"], when, -c["row"], x["number"]["position"])
        p["numbers"].sort(key=newest, reverse=True)
        for entry in p["numbers"]:
            entry["roles"] = sorted(set(entry["roles"]))
        p["is_director"] = any("постановщик" in e["roles"] for e in p["numbers"])
        # сводка для страницы человека: считается при каждой сборке (после правок таблицы и раз в сутки по расписанию)
        cons = OrderedDict()
        for e in p["numbers"]:
            cons.setdefault(e["number"]["concert"]["slug"], {"concert": e["number"]["concert"], "numbers": []})["numbers"].append(e)
        p["concerts"] = list(cons.values())
        p["dir_names"] = sorted({d["name"] for e in p["numbers"] for d in (e["number"].get("directions") or [])})

    # связи людей: с кем делал номера вместе (число общих номеров). Считается при сборке, сервис и таблица при просмотре не нужны.
    by_num = {n["id"]: {id(q): q for q in n["people"]["choreographers"] + n["people"]["performers"]} for n in numbers.values()}
    for p in people.values():
        cnt, ref = defaultdict(int), {}
        for e in p["numbers"]:
            for qid, q in by_num[e["number"]["id"]].items():
                if q is not p:
                    cnt[qid] += 1
                    ref[qid] = q
        order = sorted(cnt, key=lambda k: (-cnt[k], norm(ref[k]["name"])))
        p["graph"] = {"nodes": [{"n": ref[k]["name"], "s": ref[k]["slug"], "c": cnt[k]} for k in order[:GRAPH_MAX]],
                      "total": len(order)}

    compute_similar(numbers)
    # сырые строки листов — нужны только странице правки каталога (admin.json)
    admin_raw = {
        "numbers": sheets["Номера"], "concerts": sheets["Концерты"], "people": sheets["Люди"],
        "number_ids": {n["row"]: n["id"] for n in numbers.values()},
        "concert_ids": {c["row"]: c["slug"] for c in concerts.values()},
        "people_ids": {r["_row"]: p_slug[r["_row"]] for r in sheets["Люди"] if r.get("name")},
    }
    return concerts, directions, numbers, people, admin_raw


SIMILAR_MAX = 6      # сколько похожих номеров показывать внизу страницы номера
SIMILAR_MIN = 2.5    # слабое сходство (одно только направление или один участник) в подборку не берём


def compute_similar(numbers):
    """Похожие номера: общие постановщики, общие участники, тот же коллектив, то же направление. Считается при сборке, сервис не нужен.
    Номера того же концерта и уже связанные вручную («тот же номер на другом концерте») не повторяются."""
    items = list(numbers.values())
    meta = {}
    for o in items:
        c = o["concert"]
        meta[id(o)] = {
            "ch": {id(p): p["name"] for p in o["people"]["choreographers"]},
            "pf": {id(p): p["name"] for p in o["people"]["performers"]},
            "coll": norm(o["collective"]) if o["collective"] else "",
            "dirs": {d["slug"]: d["name"] for d in (o.get("directions") or [])},
            "rec": (c["season_start"], c["date"].toordinal() if c["date"] else 0),
        }

    for n in items:
        m = meta[id(n)]
        skip = {id(x["n"]) for x in n["related"]}
        scored = []
        for o in items:
            if o is n or id(o) in skip or o["concert"]["slug"] == n["concert"]["slug"]:
                continue
            q = meta[id(o)]
            sh_ch = [name for k, name in m["ch"].items() if k in q["ch"]]
            sh_pf = [name for k, name in m["pf"].items() if k in q["pf"]]
            same_coll = bool(m["coll"]) and m["coll"] == q["coll"]
            sh_dirs = [name for s, name in m["dirs"].items() if s in q["dirs"]]
            score = 4.0 * len(sh_ch) + min(len(sh_pf), 5) + (3.0 if same_coll else 0)
            if sh_dirs:
                score += 4.0 if (n["offstage"] and o["offstage"]) else 1.5
            if score < SIMILAR_MIN:
                continue
            why = []
            if sh_ch:
                why.append(("Тот же постановщик: " if len(sh_ch) == 1 else "Общие постановщики: ") + ", ".join(sh_ch[:3]))
            if sh_pf:
                why.append("Общие участники: " + ", ".join(sh_pf[:2]) + (f" и ещё {len(sh_pf) - 2}" if len(sh_pf) > 2 else ""))
            if same_coll:
                why.append("Тот же коллектив")
            if sh_dirs and not why:
                why.append("Направление: " + ", ".join(sh_dirs[:2]))
            scored.append((-score, (-q["rec"][0], -q["rec"][1]), o["row"], o, "; ".join(why)))
        scored.sort(key=lambda t: (t[0], t[1], t[2]))
        n["similar"] = [{"n": t[3], "why": t[4]} for t in scored[:SIMILAR_MAX]]


# ---------------------------------------------------------------- обложки

COVER_MAX_BYTES = 8_388_608   # 8 МБ: больше обложку из ссылки не берём (формы принимают до 1,5 МБ, это проверяет скрипт)
_DL_CACHE = {}


def drive_direct(url):
    """Ссылка на файл Google Диска -> прямая ссылка на скачивание. Остальные ссылки без изменений."""
    m = re.search(r"drive\.google\.com/file/d/([\w-]+)", url) or re.search(r"drive\.google\.com/(?:open|uc)\?[^#]*?id=([\w-]+)", url)
    return f"https://drive.google.com/uc?export=download&id={m.group(1)}" if m else url


def download_cover(url, report, n):
    """Скачивает обложку по ссылке (Google Диск или любая прямая). Возвращает путь к файлу или None."""
    url = drive_direct(url.strip())
    if url in _DL_CACHE:
        return _DL_CACHE[url]
    path = None
    try:
        req = urllib.request.Request(url, headers={"User-Agent": "socgum-catalog-build"})
        with urllib.request.urlopen(req, timeout=30) as r:
            data = r.read(COVER_MAX_BYTES + 1)
            ctype = r.headers.get("Content-Type", "")
        if len(data) > COVER_MAX_BYTES:
            report.warn(n.get("sheet", "Номера"), n["row"], f"Файл по ссылке больше 8 МБ, не взят. Сожмите фото. {n.get('tail', 'Показана заглушка.')}")
        elif "image" not in ctype and not data[:4] in (b"\xff\xd8\xff\xe0", b"\xff\xd8\xff\xe1", b"\x89PNG", b"RIFF"):
            report.warn(n.get("sheet", "Номера"), n["row"], f"По ссылке не картинка, а веб-страница (для ВК это страница фото, а не файл). Дайте прямую ссылку на файл или ссылку Google Диска «всем, у кого есть ссылка» либо положите файл в папку materials. {n.get('tail', 'Показана заглушка.')}")
        else:
            dl = Path(tempfile.gettempdir()) / "socgum-covers"
            dl.mkdir(parents=True, exist_ok=True)
            path = dl / (hashlib.sha1(url.encode()).hexdigest() + ".bin")
            path.write_bytes(data)
    except Exception as e:  # noqa: BLE001
        report.warn(n.get("sheet", "Номера"), n["row"], f"Не удалось скачать файл по ссылке: {e}. {n.get('tail', 'Показана заглушка.')}")
    _DL_CACHE[url] = path
    return path


def find_cover(n, report=None):
    if re.match(r"https?://", n["cover_name"] or "", re.I):
        return download_cover(n["cover_name"], report, n) if report else None
    if not COVERS.exists():
        return None
    files = {f.name.casefold(): f for f in COVERS.iterdir() if f.is_file()}
    if n["cover_name"]:
        want = n["cover_name"].casefold()
        if want in files:
            return files[want]
        for ext in (".jpg", ".jpeg", ".png", ".webp"):
            if want + ext in files:
                return files[want + ext]
    for ext in (".jpg", ".jpeg", ".png", ".webp"):
        if n["id"].casefold() + ext in files:
            return files[n["id"].casefold() + ext]
    return None


def placeholder(seed):
    """Абстрактная «сценическая» картинка вместо отсутствующей обложки (без текста)."""
    rnd = random.Random(seed)
    w, h = 1200, 900
    base = Image.new("RGBA", (w, h), (13, 7, 2, 255))
    glow = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    d = ImageDraw.Draw(glow)
    cx = rnd.randint(w // 4, 3 * w // 4)
    for _ in range(rnd.randint(4, 7)):
        spread = rnd.randint(60, 220)
        tx = rnd.randint(-200, w + 200)
        shade = rnd.choice([(255, 139, 54), (255, 176, 102), (214, 90, 24), (255, 213, 160)])
        d.polygon([(cx - 8, -20), (cx + 8, -20), (tx + spread, h + 20), (tx - spread, h + 20)],
                  fill=shade + (rnd.randint(28, 70),))
    glow = glow.filter(ImageFilter.GaussianBlur(26))
    floor = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    ImageDraw.Draw(floor).ellipse([w * 0.1, h * 0.82, w * 0.9, h * 1.15], fill=(255, 139, 54, 70))
    floor = floor.filter(ImageFilter.GaussianBlur(40))
    return Image.alpha_composite(Image.alpha_composite(base, glow), floor).convert("RGB")


# ---------------------------------------------------------------- OG-картинки
OG_W, OG_H = 1200, 630
OG_FONTS = [
    ROOT / "assets" / "fonts" / "og-title.ttf",
    Path("/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf"),
    Path("/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"),
    Path("C:/Windows/Fonts/arialbd.ttf"),
    Path("C:/Windows/Fonts/arial.ttf"),
    Path("/System/Library/Fonts/Supplemental/Arial Bold.ttf"),
]


def og_font(size):
    """Системный шрифт с кириллицей. None — если не нашли (тогда текста не будет)."""
    for path in OG_FONTS:
        try:
            if path.exists():
                return ImageFont.truetype(str(path), size)
        except Exception:  # noqa: BLE001
            continue
    return None


def og_wrap(draw, text, font, maxw):
    words = str(text or "").split()
    lines, cur = [], ""
    for w in words:
        probe = (cur + " " + w).strip()
        if draw.textlength(probe, font=font) <= maxw or not cur:
            cur = probe
        else:
            lines.append(cur)
            cur = w
    if cur:
        lines.append(cur)
    return lines


def og_person_base():
    """Тёплый фон для карточки человека: глубокий коричневый + оранжевое свечение."""
    bg = Image.new("RGB", (OG_W, OG_H), (10, 5, 2))
    d = ImageDraw.Draw(bg)
    for y in range(OG_H):
        k = y / OG_H
        d.line([(0, y), (OG_W, y)], fill=(int(10 + 18 * k), int(5 + 9 * k), int(2 + 4 * k)))
    glow = Image.new("RGB", (OG_W, OG_H), (0, 0, 0))
    gd = ImageDraw.Draw(glow)
    gd.ellipse([OG_W * 0.42, -OG_H * 0.45, OG_W * 1.30, OG_H * 1.10], fill=(132, 52, 14))
    glow = glow.filter(ImageFilter.GaussianBlur(140))
    return Image.blend(bg, glow, 0.6)


def og_compose(img, outdir, title, kicker="", sub="", dim=0.22):
    """1200×630: кадр + мягкие затемнения, бренд, концерт, крупное название, подпись."""
    outdir.mkdir(parents=True, exist_ok=True)
    _fit = ImageOps.fit(img, (OG_W, OG_H + 6), Image.LANCZOS, centering=(0.5, 0.35))
    og = _fit.crop((0, 3, OG_W, OG_H + 3)).convert("RGB")
    og = Image.blend(og, Image.new("RGB", og.size, (8, 4, 1)), dim)

    # слева — подложка под текстом: плавно от 0 до 62% ширины
    cover_l = Image.new("RGBA", og.size, (0, 0, 0, 0))
    ld = ImageDraw.Draw(cover_l)
    for x in range(OG_W):
        a = int(170 * max(0.0, 1 - x / (OG_W * 0.62)) ** 1.6)
        if a:
            ld.line([(x, 0), (x, OG_H)], fill=(6, 3, 1, a))
    og = Image.alpha_composite(og.convert("RGBA"), cover_l).convert("RGB")
    # снизу — под названием и подписью
    cover_b = Image.new("RGBA", og.size, (0, 0, 0, 0))
    ld = ImageDraw.Draw(cover_b)
    for y in range(int(OG_H * 0.5), OG_H):
        a = int(130 * max(0.0, (y - OG_H * 0.5) / (OG_H * 0.5)) ** 1.5)
        if a:
            ld.line([(0, y), (OG_W, y)], fill=(6, 3, 1, a))
    og = Image.alpha_composite(og.convert("RGBA"), cover_b).convert("RGB")
    # сверху — под брендом
    cover_t = Image.new("RGBA", og.size, (0, 0, 0, 0))
    ld = ImageDraw.Draw(cover_t)
    for y in range(0, int(OG_H * 0.2)):
        a = int(95 * max(0.0, 1 - y / (OG_H * 0.2)) ** 1.4)
        if a:
            ld.line([(0, y), (OG_W, y)], fill=(6, 3, 1, a))
    og = Image.alpha_composite(og.convert("RGBA"), cover_t).convert("RGB")

    d = ImageDraw.Draw(og)
    f_brand, f_kick, f_title, f_sub = og_font(21), og_font(20), og_font(60), og_font(21)
    if f_brand:
        d.text((64, 42), "НОМЕРА  СОЦГУМА", font=f_brand, fill=(255, 139, 54))
        if kicker and f_kick:
            d.text((64, 78), str(kicker)[:90], font=f_kick, fill=(226, 206, 188))
        lines = og_wrap(d, title, f_title, 780)[:3] if f_title else []
        if lines:
            lh = 68
            total = len(lines) * lh
            top = OG_H - 92 - total
            d.rectangle([64, top - 10, 71, top + total - 22], fill=(255, 139, 54))
            y = top
            for line in lines:
                d.text((92, y), line, font=f_title, fill=(255, 247, 242))
                y += lh
        if sub and f_sub:
            d.text((64, OG_H - 52), str(sub)[:120], font=f_sub, fill=(196, 178, 162))
    og.save(outdir / "og.jpg", "JPEG", quality=86, optimize=True, progressive=True)


def process_cover(img, outdir, meta=None):
    outdir.mkdir(parents=True, exist_ok=True)
    img = ImageOps.exif_transpose(img).convert("RGB")
    card = ImageOps.fit(img, (640, 480), Image.LANCZOS, centering=(0.5, 0.35))
    card.save(outdir / "card.webp", "WEBP", quality=80, method=4)
    cover = img.copy()
    if cover.width > 1280:
        cover = cover.resize((1280, round(cover.height * 1280 / cover.width)), Image.LANCZOS)
    cover.save(outdir / "cover.webp", "WEBP", quality=82, method=4)
    if meta:
        og_compose(img, outdir, meta.get("title", ""), meta.get("kicker", ""), meta.get("sub", ""))
    else:
        _fit = ImageOps.fit(img, (OG_W, OG_H + 6), Image.LANCZOS, centering=(0.5, 0.35))
        og = _fit.crop((0, 3, OG_W, OG_H + 3))
        og.save(outdir / "og.jpg", "JPEG", quality=85, optimize=True, progressive=True)
    return cover.size


# ---------------------------------------------------------------- сборка сайта

def make_env():
    env = Environment(loader=FileSystemLoader(str(ROOT / "templates")),
                      autoescape=select_autoescape(["html"]), trim_blocks=True, lstrip_blocks=True)
    env.filters["hms"] = hms
    env.filters["vk_t"] = vk_t
    env.filters["ru_date"] = ru_date
    env.filters["plural"] = lambda n, one, few, many: (
        one if n % 10 == 1 and n % 100 != 11 else few if 2 <= n % 10 <= 4 and not 12 <= n % 100 <= 14 else many)
    env.filters["domain"] = lambda u: re.sub(r"^https?://(www\.)?", "", str(u)).rstrip("/")
    return env


def write(path, text):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")


def build_site(concerts, directions, numbers, people, report, demo, source, admin_raw=None):
    cfg = json.loads((ROOT / "config.json").read_text(encoding="utf-8"))
    site_url = cfg.get("site_url", "").rstrip("/")
    base_path = urlparse(site_url).path.rstrip("/") + "/" if site_url else "/"
    if TMP.exists():
        shutil.rmtree(TMP)
    TMP.mkdir()
    shutil.copytree(ROOT / "assets", TMP / "assets")
    brand_font = None
    for ext in ("woff2", "woff"):
        if (ROOT / "assets" / "fonts" / f"brand.{ext}").exists():
            brand_font = ext
            write(TMP / "assets" / "brand.css",
                  '@font-face{font-family:"Brand";src:url(fonts/brand.%s) format("%s");font-weight:700;font-display:swap}\n'
                  ':root{--font-brand:"Brand","Unbounded","Arial Black",sans-serif}\n' % (ext, ext))
            break

    # обложки
    def cover_meta(n):
        kicker = n["concert"]["name"] if n.get("concert") else ""
        if n["concert"].get("date"):
            kicker += " · " + ru_date(n["concert"]["date"])
        sub = " · ".join(x for x in (n.get("collective") or "", n["direction"]["name"] if n.get("direction") else "") if x)
        return {"title": n["title"], "kicker": kicker, "sub": sub}

    for n in numbers.values():
        src = find_cover(n, report)
        if src:
            try:
                with Image.open(src) as im:
                    im.load()
                    size = process_cover(im, TMP / "img" / n["id"], cover_meta(n))
                n["has_cover"] = True
            except Exception as e:  # noqa: BLE001
                report.error("Номера", n["row"], f"Не удалось открыть обложку «{src.name}»: {e}")
                continue
        else:
            size = process_cover(placeholder(n["id"]), TMP / "img" / n["id"], cover_meta(n))
            n["has_cover"] = False
            if re.match(r"https?://", n["cover_name"] or "", re.I):
                pass  # причина уже в предупреждении о скачивании
            elif n["cover_name"]:
                report.warn("Номера", n["row"], f"Файл обложки «{n['cover_name']}» не найден в папке covers. Показана заглушка.")
            else:
                report.warn("Номера", n["row"], f"У номера «{n['title']}» нет обложки (положите в covers файл {n['id']}.jpg). Показана заглушка.")
        n["cover_size"] = size
    if report.errors:
        return None

    env = make_env()
    today = dt.date.today().isoformat()
    fbc = cfg.get("firebase") or {}
    firebase = {k: fbc[k] for k in ("apiKey", "authDomain", "projectId", "appId") if fbc.get(k)} if fbc.get("apiKey") and fbc.get("projectId") else None
    asset_v = hashlib.sha1(b"".join((ROOT / "assets" / f).read_bytes() for f in ("style.css", "app.js", "lightbox.js", "social.js", "graph.js", "dir-icons.svg", "player.js", "legal.js", "slow.js"))).hexdigest()[:8]
    stat = {
        "numbers": f"{len(numbers)} {ru_plural(len(numbers), 'номер', 'номера', 'номеров')}",
        "concerts": f"{len(concerts)} {ru_plural(len(concerts), 'концерт', 'концерта', 'концертов')}",
        "people": f"{len(people)} {ru_plural(len(people), 'человек', 'человека', 'человек')}",
    }
    ctx_common = dict(firebase=firebase, asset_v=asset_v, dicon_href=f"assets/dir-icons.svg?v={asset_v}", site_title=cfg["site_title"], site_url=site_url, home_url=cfg.get("home_url", ""),
                      home_label=cfg.get("home_label", ""), demo=demo, brand_font=bool(brand_font),
                      lead=cfg.get("lead", ""), forms=list(FORMS),
                      build_date=dt.date.today().strftime("%d.%m.%Y"), build_year=dt.date.today().year,
                      stat_numbers=stat["numbers"], stat_concerts=stat["concerts"], stat_people=stat["people"],
                      stat_numbers_n=len(numbers), stat_concerts_n=len(concerts))

    def concert_key(c):
        when = c["date"].toordinal() if c["date"] else (dt.date(c["year"], 1, 1).toordinal() if c["year"] else 0)
        return (-c["season_start"], -when, c["row"])

    concert_list = sorted(concerts.values(), key=concert_key)
    rank = {id(c): i for i, c in enumerate(concert_list)}
    all_numbers = sorted(numbers.values(), key=lambda n: (rank[id(n["concert"])], n["position"]))

    # соседи по концерту для стрелок «предыдущий/следующий»
    _by_concert = {}
    for _n in all_numbers:
        _by_concert.setdefault(id(_n["concert"]), []).append(_n)
    for _lst in _by_concert.values():
        _lst.sort(key=lambda x: (x.get("position") or 0, x.get("row") or 0))
        for _i, _x in enumerate(_lst):
            _x["prev_num"] = ({"id": _lst[_i - 1]["id"], "title": _lst[_i - 1]["title"]} if _i > 0 else None)
            _x["next_num"] = ({"id": _lst[_i + 1]["id"], "title": _lst[_i + 1]["title"]} if _i < len(_lst) - 1 else None)
    ctype_used = {c["ctype"] for c in concert_list if c.get("ctype")}
    ctypes = [{"key": k, "label": l} for k, l in CONCERT_TYPES if k in ctype_used]
    seasons = OrderedDict()
    for c in concert_list:
        if c["season"] and c["season"] not in seasons:
            seasons[c["season"]] = c["season_start"]
    used_dirs = [d for d in directions.values() if any(d in n["directions"] for n in numbers.values())]
    dirs_on = [d for d in used_dirs if not d["offstage"]]
    dirs_off = [d for d in used_dirs if d["offstage"]]
    all_people = sorted(people.values(), key=lambda p: norm(p["name"]))

    # статистика для карточек: число комментариев и средняя оценка (data/stats.json собирает tools/export_stats.py)
    stats = {}
    try:
        stats = json.loads((ROOT / "data" / "stats.json").read_text(encoding="utf-8")).get("numbers", {}) or {}
    except Exception:  # noqa: BLE001
        stats = {}
    for n in numbers.values():
        s = stats.get(n["id"]) or {}
        n["stat_comments"] = int(s.get("c") or 0)
        n["stat_votes"] = int(s.get("n") or 0)
        n["stat_rating"] = float(s.get("r") or 0)
        n["stat_rating_s"] = ("%.1f" % n["stat_rating"]).replace(".", ",") if n["stat_rating"] else ""
        n["stat_rating_avg"] = ("%.1f" % (n["stat_rating"] * 5 / 26)).replace(".", ",") if n["stat_rating"] else ""
        n["rating_5"] = round(n["stat_rating"] * 5 / 26, 1) if n["stat_rating"] else None

    _hero = next((x for x in all_numbers if x.get("has_cover")), all_numbers[0] if all_numbers else None)
    write(TMP / "index.html", env.get_template("index.html").render(
        root="", page_title=cfg["site_title"], numbers=all_numbers, concerts=concert_list, ctypes=ctypes, seasons=list(seasons),
        dirs_on=dirs_on, dirs_off=dirs_off, people=all_people, canonical=site_url + "/" if site_url else "",
        og_image="", description=cfg.get("lead", ""), hero_cover=(_hero["id"] if _hero else ""), hero_covers=[x["id"] for x in all_numbers if x.get("has_cover")], **ctx_common))

    for n in numbers.values():
        people_names = ", ".join(p["name"] for p in n["people"]["choreographers"] + n["people"]["performers"])
        desc = n["about"] or (f"{n['collective']}. {n['concert']['name']}." if n["collective"] else n["concert"]["name"])
        d = n["concert"]["date"]
        n["age_days"] = (dt.date.today() - d).days if d else 0
        n["photos_list"] = [u for u in re.split(r"[\s,;]+", (n.get("photos") or "").strip()) if u.startswith(("http://", "https://"))][:12]
        n["video_obj"] = parse_video(n.get("video") or "")
        n["start2"] = (n.get("start2") or "").strip()
        n["end2"] = (n.get("end2") or "").strip()
        # если описания нет — кнопку «Дополнить» показываем не в верхнем ряду, а ниже, вместе с «Добавить в каталог»
        n["needs_desc"] = not (n.get("about") or "").strip()
        # «важные» данные: коллектив, участники, постановщики, обложка и таймкод (для внесценических время не нужно)
        n["needs_fill"] = not (
            bool((n.get("collective") or "").strip())
            and bool(n["people"]["performers"]) and bool(n["people"]["choreographers"])
            and n["has_cover"]
            and (n["offstage"] or (n.get("start") is not None and n.get("end") is not None))
        )
        _own_video = n.get("video") or ""
        _concert_video_url = (n.get("concert") or {}).get("video_url") or ""
        _raw_video = _own_video or _concert_video_url
        _vo = parse_video(_own_video) or parse_video(_concert_video_url) or None
        ld = {
            "@context": "https://schema.org",
            "@type": "VideoObject" if _vo else "CreativeWork",
            "name": n["title"],
            "inLanguage": "ru",
        }
        _url = f"{site_url}/n/{n['id']}/" if site_url else ""
        if _url:
            ld["url"] = _url
            ld["mainEntityOfPage"] = _url
        ld["description"] = desc
        if site_url:
            ld["image"] = [f"{site_url}/img/{n['id']}/og.jpg"]
            ld["thumbnailUrl"] = f"{site_url}/img/{n['id']}/og.jpg"
        if n.get("collective"):
            ld["creator"] = {"@type": "PerformingGroup", "name": n["collective"]}
        _people = [p["name"] for p in n["people"]["choreographers"] + n["people"]["performers"]]
        if _people:
            ld["contributor"] = [{"@type": "Person", "name": x} for x in _people]
        if n.get("direction"):
            ld["genre"] = n["direction"]["name"]
        if n["rating_5"] and n["stat_votes"]:
            ld["aggregateRating"] = {"@type": "AggregateRating", "ratingValue": n["rating_5"],
                                     "bestRating": 5, "worstRating": 1, "ratingCount": n["stat_votes"]}
        if n.get("concert"):
            ld["isPartOf"] = {"@type": "Event", "name": n["concert"]["name"]}
            if n["concert"].get("date"):
                ld["datePublished"] = n["concert"]["date"].isoformat()
        if _vo:
            ld["contentUrl"] = _raw_video
            ld["embedUrl"] = "https://%s/video_ext.php?oid=%s&id=%s%s" % (
                _vo.get("host") or "vk.com", _vo.get("oid"), _vo.get("id"),
                ("&hash=" + _vo["hash"]) if _vo.get("hash") else "")
            ld["uploadDate"] = (n["concert"].get("date").isoformat()
                                if (n.get("concert") or {}).get("date") else today)
            if n.get("start") is not None and n.get("end") is not None:
                ld["duration"] = "PT%dS" % max(1, n["end"] - n["start"])
        n["ld"] = ld
        write(TMP / "n" / n["id"] / "index.html", env.get_template("number.html").render(
            root="../../", n=n, page_title=f"{n['title']}: {cfg['site_title']}",
            canonical=f"{site_url}/n/{n['id']}/" if site_url else "",
            og_image=f"{site_url}/img/{n['id']}/og.jpg" if site_url else "", description=desc,
            video=None if n["offstage"] else n["concert"]["video"], watch_links=[] if n["offstage"] else n["concert"]["links"], people_names=people_names,
            similar=[{"id": x["n"]["id"], "t": x["n"]["title"],
                      "c": x["n"]["concert"]["name"] + (", " + ru_date(x["n"]["concert"]["date"]) if x["n"]["concert"]["date"] else ""),
                      "w": x["why"]} for x in n.get("similar", [])], **ctx_common))

    for p in people.values():
        _bio = (p.get("bio") or "").strip()
        _desc = _bio if _bio else f"Номера и концерты с участием: {p['name']}"
        _roles = []
        for item in p.get("numbers", []):
            for r in item.get("roles") or []:
                if r not in _roles:
                    _roles.append(r)
        og_compose(og_person_base(), TMP / "img" / "people" / p["slug"], p["name"],
                   "Номера СоцГума · страница человека", " · ".join(_roles[:3]), dim=0.0)
        write(TMP / "p" / p["slug"] / "index.html", env.get_template("person.html").render(
            root="../../", p=p, page_title=f"{p['name']}: {cfg['site_title']}",
            canonical=f"{site_url}/p/{p['slug']}/" if site_url else "",
            og_image=f"{site_url}/img/people/{p['slug']}/og.jpg" if site_url else "",
            description=_desc, **ctx_common))

    if firebase:
        write(TMP / "account" / "index.html", env.get_template("account.html").render(
            root="../", page_title=f"Кабинет: {cfg['site_title']}", canonical="", og_image="", description="", **ctx_common))
        write(TMP / "hot" / "index.html", env.get_template("hot.html").render(
            root="../", numbers=all_numbers, page_title=f"Самое обсуждаемое: {cfg['site_title']}",
            canonical=f"{site_url}/hot/" if site_url else "", og_image="", description="Номера, под которыми чаще всего пишут комментарии.", **ctx_common))
        write(TMP / "settings" / "index.html", env.get_template("settings.html").render(
            root="../", page_title=f"Настройки профиля: {cfg['site_title']}", canonical="", og_image="", description="", **ctx_common))
        write(TMP / "u" / "index.html", env.get_template("user.html").render(
            root="../", page_title=f"Пользователь: {cfg['site_title']}", canonical="", og_image="", description="", **ctx_common))
        write(TMP / "list" / "index.html", env.get_template("list.html").render(
            root="../", page_title=f"Плейлист: {cfg['site_title']}", canonical="", og_image="", description="", **ctx_common))
        write(TMP / "admin" / "index.html", env.get_template("admin.html").render(
            root="../", page_title=f"Правка каталога: {cfg['site_title']}", canonical="", og_image="", description="", **ctx_common))
        write(TMP / "add" / "index.html", env.get_template("add.html").render(
            root="../", page_title=f"Добавить в каталог: {cfg['site_title']}", canonical="", og_image="", description="", **ctx_common))
        concert_list = []
        for c in concerts.values():
            v = c.get("video")
            vurl = f"https://vk.com/video{v['oid']}_{v['id']}" if v and v.get("oid") else ""
            concert_list.append({"slug": c["slug"], "name": c["name"], "season": c["season"], "date": c["date"],
                                 "topic": c.get("topic", ""), "tilda": tilda_link(c["name"], c["season"]),
                                 "video_url": vurl, "numbers": c["numbers"]})
        concert_list.sort(key=lambda c: (c["season"] or "", c["date"] or dt.date.min), reverse=True)
        write(TMP / "concerts" / "index.html", env.get_template("concerts.html").render(
            root="../", concerts=concert_list, page_title=f"Концерты: {cfg['site_title']}",
            canonical=f"{site_url}/concerts/" if site_url else "", og_image="",
            description="Все концерты каталога СоцГума: записи, номера и участники.", **ctx_common))
        write(TMP / "faq" / "index.html", env.get_template("faq.html").render(
            root="../", page_title=f"Как это работает: {cfg['site_title']}",
            canonical=f"{site_url}/faq/" if site_url else "", og_image="",
            description="Как добавить номер или концерт в каталог, как проверяются заявки и обновляется сайт.", **ctx_common))

    # правовые страницы: cookie, персональные данные, соглашение, рекомендации
    legal_pages = [
        ("cookies", "Политика cookie", "Какие файлы cookie использует сайт, зачем они и как от них отказаться."),
        ("privacy", "Политика обработки персональных данных", "Какие данные собирает сайт, зачем, кому передаются и как их удалить."),
        ("terms", "Пользовательское соглашение", "Правила сайта: что можно публиковать, как работает модерация и заявки."),
        ("recommendations", "Правила рекомендательных технологий", "Как подбираются «Похожие номера» и «Самое обсуждаемое» и как отказаться от рекомендаций."),
    ]
    for _slug, _ltitle, _llead in legal_pages:
        _cpath = ROOT / "content" / "legal" / f"{_slug}.html"
        if not _cpath.exists():
            report.warn("Право", 0, f"Нет файла content/legal/{_slug}.html — страница /{_slug}/ не собрана.")
            continue
        write(TMP / _slug / "index.html", env.get_template("legal.html").render(
            root="../", body=_cpath.read_text(encoding="utf-8"), legal_title=_ltitle, legal_lead=_llead,
            page_title=f"{_ltitle}: {cfg['site_title']}", canonical=f"{site_url}/{_slug}/" if site_url else "",
            og_image="", description=_llead, **ctx_common))

    # работа без сети: манифест приложения, страница «нет соединения», сервис-воркер
    write(TMP / "manifest.webmanifest", json.dumps({
        "name": cfg["site_title"], "short_name": "СоцГум", "description": cfg.get("lead", ""), "lang": "ru",
        "start_url": "./", "scope": "./", "display": "standalone", "background_color": "#090500", "theme_color": "#090500",
        "icons": [{"src": "assets/icons/icon-192.png", "sizes": "192x192", "type": "image/png"},
                  {"src": "assets/icons/icon-512.png", "sizes": "512x512", "type": "image/png"},
                  {"src": "assets/icons/icon-maskable-512.png", "sizes": "512x512", "type": "image/png", "purpose": "maskable"}]},
        ensure_ascii=False, indent=1))
    write(TMP / "offline.html", env.get_template("offline.html").render(
        root=base_path, page_title=f"Нет соединения: {cfg['site_title']}", canonical="", og_image="", description="", **{**ctx_common, "firebase": None}))
    core = ["./", "offline.html", "catalog.json", "rate.json", "manifest.webmanifest", f"assets/legal.js?v={asset_v}", f"assets/slow.js?v={asset_v}",
            f"assets/style.css?v={asset_v}", f"assets/app.js?v={asset_v}", f"assets/lightbox.js?v={asset_v}", f"assets/graph.js?v={asset_v}", f"assets/dir-icons.svg?v={asset_v}"]
    if firebase:
        core.append(f"assets/social.js?v={asset_v}")
    if brand_font:
        core += ["assets/brand.css", f"assets/fonts/brand.{brand_font}"]
    core += sorted(f"assets/fonts/{p.name}" for p in (ROOT / "assets" / "fonts").glob("*.woff2") if not p.name.startswith("brand."))
    core += sorted(f"assets/icons/{p.name}" for p in (ROOT / "assets" / "icons").glob("*.png"))
    if firebase:
        core += sorted(f"assets/vendor/firebasejs/{p.name}"
                       for p in (ROOT / "assets" / "vendor" / "firebasejs").glob("*.js"))
    write(TMP / "sw.js", (ROOT / "templates" / "sw.js.tpl").read_text(encoding="utf-8")
          .replace("__V__", asset_v).replace("__CORE__", json.dumps(core, ensure_ascii=False)))

    write(TMP / "404.html", env.get_template("404.html").render(
        root=base_path, page_title=f"Страница не найдена: {cfg['site_title']}", canonical="", og_image="",
        description="", **ctx_common))

    feed = [{
        "id": n["id"], "title": n["title"], "collective": n["collective"],
        "concert": n["concert"]["name"], "concert_date": n["concert"]["date"].isoformat() if n["concert"]["date"] else None,
        "direction": n["direction"]["name"] if n["direction"] else None,
        "directions": [d["name"] for d in n["directions"]], "position": n["position"],
        "start": n["start"], "end": n["end"], "performers": n["performers"], "choreographers": n["choreographers"],
        "old_url": n["old_url"], "url": f"n/{n['id']}/"} for n in all_numbers]
    people_feed = [{"id": p["slug"], "name": p["name"], "director": p["is_director"]}
                   for p in sorted(people.values(), key=lambda p: p["slug"])]
    for item, n in zip(feed, all_numbers):
        item["director_ids"] = [p["slug"] for p in n["people"]["choreographers"]]
    # отпечаток того, что нужно сервису комментариев: меняется, только когда меняются люди или постановщики
    sync_hash = hashlib.sha1(json.dumps(
        [people_feed, sorted((f["id"], f["title"], f["director_ids"]) for f in feed)], ensure_ascii=False).encode("utf-8")).hexdigest()[:16]
    write(TMP / "catalog.json", json.dumps({"generated": today, "sync_hash": sync_hash, "people": people_feed, "numbers": feed},
                                           ensure_ascii=False, indent=1))

    # данные для страницы правки каталога: сырые значения ячеек, чтобы админ видел и правил то же,
    # что лежит в таблице (по этим полям Action потом пишет обратно в лист)
    if firebase and admin_raw:
        def av(v):
            if v is None:
                return ""
            if isinstance(v, dt.datetime):
                return v.strftime("%Y-%m-%d")
            if isinstance(v, dt.date):
                return v.isoformat()
            if isinstance(v, float) and v.is_integer():
                return str(int(v))
            return str(v).strip()

        NUM_KEYS = ("title", "collective", "concert", "direction", "direction2", "performers",
                    "choreographers", "about", "cover", "start", "end", "old_url", "links", "track", "photos", "video", "start2", "end2")
        CON_KEYS = ("name", "date", "video", "video2", "about", "cover", "topic", "season", "year", "ctype", "playlist")
        # id связанных номеров («другое исполнение») — для формы дополнения на /add/
        rel_ids = {}
        for _n in numbers.values():
            rel_ids[_n["id"]] = [{"id": x["n"]["id"], "caption": x.get("caption") or ""} for x in (_n.get("related") or []) if (x or {}).get("n")]
        admin_numbers = []
        for r in admin_raw["numbers"]:
            nid = admin_raw["number_ids"].get(r["_row"])
            if not nid:
                continue
            rec = {"id": nid, "row": r["_row"]}
            rec.update({k: av(r.get(k)) for k in NUM_KEYS})
            rec["url"] = f"../n/{nid}/"
            rec["related"] = rel_ids.get(nid, [])
            admin_numbers.append(rec)
        admin_concerts = []
        for r in admin_raw["concerts"]:
            slug = admin_raw["concert_ids"].get(r["_row"])
            if not slug:
                continue
            rec = {"id": slug, "row": r["_row"]}
            rec.update({k: av(r.get(k)) for k in CON_KEYS})
            admin_concerts.append(rec)
        admin_people = []
        for r in admin_raw["people"]:
            pid = admin_raw["people_ids"].get(r["_row"])
            if not pid:
                continue
            rec = {"id": pid, "row": r["_row"], "name": av(r.get("name")), "about": av(r.get("about")),
                   "link": safe_href(av(r.get("link")))}
            rec["url"] = f"../p/{pid}/"
            admin_people.append(rec)
        admin_numbers.sort(key=lambda x: (norm(x["concert"]), x["row"]))
        admin_concerts.sort(key=lambda x: x["row"])
        admin_people.sort(key=lambda x: norm(x["name"]))
        write(TMP / "admin.json", json.dumps({
            "generated": today, "sheet_id": os.environ.get("SHEET_ID", "").strip(), "repo": "maratizna/socgum-catalog",
            "numbers": admin_numbers, "concerts": admin_concerts, "people": admin_people,
            "directions": [d["name"] for d in sorted(directions.values(), key=lambda d: norm(d["name"]))],
        }, ensure_ascii=False, indent=1))

    # названия критериев оценки для страниц людей (где оценки разных номеров показываются списком)
    rate_feed = {n["id"]: {"off": 1 if n["offstage"] else 0, "k": [list(c) for c in n["rate_dir"]["criteria"]]}
                 for n in all_numbers if n.get("rate_dir") and n["rate_dir"].get("criteria")}
    write(TMP / "rate.json", json.dumps(rate_feed, ensure_ascii=False, separators=(",", ":")))

    if site_url:
        urls = [f"{site_url}/"] + [f"{site_url}/concerts/"] + [f"{site_url}/n/{n['id']}/" for n in numbers.values()] + [f"{site_url}/p/{p['slug']}/" for p in people.values()]
        if firebase:
            urls.append(f"{site_url}/faq/")
        urls += [f"{site_url}/{s}/" for s in ("cookies", "privacy", "terms", "recommendations")]
        write(TMP / "sitemap.xml", '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n'
              + "".join(f"<url><loc>{html.escape(u)}</loc><lastmod>{today}</lastmod></url>\n" for u in urls) + "</urlset>\n")
        write(TMP / "robots.txt", f"User-agent: *\nAllow: /\nSitemap: {site_url}/sitemap.xml\n")
    write(TMP / ".nojekyll", "")
    return TMP


def main():
    report = Report()
    wb, source, demo = open_workbook(report)
    stats = ""
    ok = False
    if wb is not None:
        concerts, directions, numbers, people, admin_raw = build_model(wb, report)
        stats = (f"Итог: концертов {len(concerts)}, номеров {len(numbers)}, людей {len(people)}.")
        if not report.errors:
            built = build_site(concerts, directions, numbers, people, report, demo, source, admin_raw)
            if built and not report.errors:
                if OUT.exists():
                    shutil.rmtree(OUT)
                built.rename(OUT)
                ok = True
    if not ok and TMP.exists():
        shutil.rmtree(TMP)
    md = report.markdown(source, stats)
    (ROOT / "build-report.md").write_text(md, encoding="utf-8")
    print(md)
    summary = os.environ.get("GITHUB_STEP_SUMMARY")
    if summary:
        with open(summary, "a", encoding="utf-8") as f:
            f.write(md + "\n")
    if os.environ.get("GITHUB_ACTIONS"):
        for where, text in report.errors:
            print(f"::error title=Ошибка в таблице ({where})::{text}")
        for where, text in report.warnings[:30]:
            print(f"::warning title=Проверьте ({where})::{text}")
    sys.exit(0 if ok else 1)


if __name__ == "__main__":
    main()
