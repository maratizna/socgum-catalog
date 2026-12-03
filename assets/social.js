/* Вход через Google, комментарии с метками времени, кабинет постановщика.
   Подключается только если в config.json заполнен блок "firebase". Без него сайт остаётся статическим. */
(function () {
  "use strict";

  var cfgEl = document.getElementById("fb-config");
  if (!cfgEl) return;
  var CFG = JSON.parse(cfgEl.textContent);
  var ROOT = document.documentElement.dataset.root || "";
  /* SDK лежит рядом с сайтом (assets/vendor/firebasejs): так первый экран не зависит
     от gstatic — в России он иногда отвечает десятки секунд или недоступен. */
  var SDK = "./vendor/firebasejs/";
  var SDK_FALLBACK = "https://www.gstatic.com/firebasejs/11.0.2/";

  function $(sel, ctx) { return (ctx || document).querySelector(sel); }
  function norm(s) { return String(s || "").trim().replace(/\s+/g, " ").toLowerCase().replace(/ё/g, "е"); }
  function el(tag, attrs) {
    var n = document.createElement(tag);
    if (attrs) Object.keys(attrs).forEach(function (k) {
      if (k === "class") n.className = attrs[k];
      else if (k === "text") n.textContent = attrs[k];
      else if (k.slice(0, 2) === "on") n.addEventListener(k.slice(2), attrs[k]);
      else if (attrs[k] === true) n.setAttribute(k, "");
      else if (attrs[k] !== false && attrs[k] != null) n.setAttribute(k, attrs[k]);
    });
    for (var i = 2; i < arguments.length; i++) {
      var c = arguments[i];
      if (c == null || c === false) continue;
      n.append(c.nodeType ? c : document.createTextNode(c));
    }
    return n;
  }
  function clear(n) { while (n.firstChild) n.removeChild(n.firstChild); return n; }

  /* ------------------------------------------------------------ кеш чтений
     Ответы сервиса держатся в памяти и в localStorage на ограниченное время, чтобы не ходить на сервер при каждом заходе.
     Без localStorage всё работает, только без запоминания между страницами. */
  /* Единая таблица TTL. Что сбрасывает кэш раньше срока:
     me — вход/выход и действия администратора со страницами;
     pub — сохранение профиля, заявки, админ-действия, свои комментарии/оценки;
     comments — отправка/правка/удаление комментария, лайк, смена фото или ника;
     commentsOld — то же, что comments, но для номеров старше 7 дней;
     note — сохранение слова постановщика;
     avatar — смена фото, ника или соцсетей, вход/выход;
     likers — постановка или снятие лайка у этого комментария. */
  var TTL = { me: 3 * 86400e3, pub: 10 * 60e3, comments: 10 * 60e3, commentsOld: 3600e3, note: 2 * 60e3, avatar: 14 * 86400e3, likers: 30e3,
    cmtFresh: 30 * 60e3, cmtMid: 6 * 3600e3, cmtDay: 24 * 3600e3, userPage: 6 * 3600e3, requests: 3600e3 };
  var MEM = {};
  function store() { try { return window.localStorage; } catch (e) { return null; } }
  function pack(v) {
    if (v && typeof v === "object") {
      if (typeof v.toMillis === "function") return { __t: v.toMillis() };
      if (Array.isArray(v)) return v.map(pack);
      var o = {}; Object.keys(v).forEach(function (k) { o[k] = pack(v[k]); }); return o;
    }
    return v;
  }
  function unpack(v) {
    if (v && typeof v === "object") {
      if (typeof v.__t === "number") { var ms = v.__t; return { toMillis: function () { return ms; }, toDate: function () { return new Date(ms); } }; }
      if (Array.isArray(v)) return v.map(unpack);
      var o = {}; Object.keys(v).forEach(function (k) { o[k] = unpack(v[k]); }); return o;
    }
    return v;
  }
  function cget(key, ttl) {
    var now = Date.now(), r = MEM[key];
    if (!r) {
      var st = store();
      try { r = st && JSON.parse(st.getItem("sg:" + key)); } catch (e) { r = null; }
      if (r) MEM[key] = r;
    }
    return r && now - r.t < ttl ? { v: unpack(r.v) } : null;
  }
  function cput(key, v) {
    var r = { t: Date.now(), v: pack(v) };
    MEM[key] = r;
    try { var st = store(); if (st) st.setItem("sg:" + key, JSON.stringify(r)); } catch (e) { }
  }
  function cdrop(prefix) {
    Object.keys(MEM).forEach(function (k) { if (k.indexOf(prefix) === 0) delete MEM[k]; });
    try {
      var st = store();
      if (st) for (var i = st.length - 1; i >= 0; i--) { var k = st.key(i); if (k && k.indexOf("sg:" + prefix) === 0) st.removeItem("sg:" + k.slice(3)); }
    } catch (e) { }
  }
  /* прочитать через кеш: fetchFn возвращает обещание значения */
  function cached(key, ttl, fresh, fetchFn) {
    if (!fresh) { var hit = cget(key, ttl); if (hit) return Promise.resolve(hit.v); }
    return fetchFn().then(function (v) { cput(key, v); return v; }, function (e) {
      /* нет сети или сервис не отвечает: показываем сохранённое раньше, каким бы старым оно ни было */
      var old = cget(key, Infinity);
      if (old) return old.v;
      throw e;
    });
  }

  /* ------------------------------------------------------------ фильтр мата
     Проверка в браузере до отправки комментария. Понимает замену букв латиницей и цифрами, повтор букв,
     пробелы и знаки между буквами. Корни ищутся с начала слова (с приставками),
     чтобы не ловить обычные слова вроде «небо», «хлеб», «скипидар». Слова с буквой, закрытой звёздочкой, пропускаются. Список правится только здесь. */
  /* PROFANITY BEGIN */
  var LATMAP = { a: "а", b: "в", c: "с", e: "е", h: "н", k: "к", m: "м", o: "о", p: "р", t: "т", x: "х", y: "у" };
  var BAD_CYR = [
    /^(?:[а-я]{0,2}|раз|рас|при|под|про|над|пере|недо)?ху(?:й|ю|я|е|ил)/,
    /пизд/,
    /^пид[оае]р|^пидр/,
    /^(?:за|вы|на|по|до|про|у|раз|объ|подъ|отъ|съ|сь|недо|долбо|мудо|дебило)?[ъь]?еб(?:а|у|л|н|и|ы|ет|ешь|ем|ете|ут)/,
    /^(?:долбо|мудо|дебило|у|за|на|вы|съ|сь)[ъь]?еб(?:ок|ки|ан|$)/,
    /^бля$|бляд|блят/,
    /^сук(?:а|и|у|е|ой|ам|ами)$|^сучар/,
    /мудак|мудил|мудозв|мудох/,
    /залуп/,
    /^г[ао]ндон/,
    /^шлюх|^шлюшк/,
    /^хули$/
  ];
  var BAD_LAT = /^(?:[xh]u[yij]|xy[ijyu]|pizd|pezd|ebat|ebal|eban|ebu|blya|blyat|blyad|pidor|pidar|pidr|mudak|gandon|zalup)/;
  function badCyr(w) { for (var i = 0; i < BAD_CYR.length; i++) if (BAD_CYR[i].test(w)) return true; return false; }
  function badWord(raw) {
    var w = raw.toLowerCase().replace(/ё/g, "е");
    if (/[а-яa-z][*#@%$&]+[а-яa-z]/.test(w)) return false;   // слово с буквой, закрытой звёздочкой, пропускаем
    var cyr = /[а-я]/.test(w);
    if (cyr) w = w.replace(/[a-z]/g, function (c) { return LATMAP[c] || c; }).replace(/0/g, "о").replace(/3/g, "з").replace(/6/g, "б").replace(/4/g, "ч");
    w = w.replace(/[^а-яa-z]/g, "").replace(/(.)\1+/g, "$1");
    if (w.length < 2) return false;
    return cyr ? badCyr(w) : BAD_LAT.test(w);
  }
  /* Возвращает найденное слово (как написал человек) или "" */
  function findProfanity(text) {
    var toks = String(text || "").split(/[\s.,;:!?()\[\]{}"«»…\/\\|<>=+~^_—–]+/).filter(Boolean), i, k;
    for (i = 0; i < toks.length; i++) {
      var t = toks[i];
      if (badWord(t)) return t;
      if (t.indexOf("-") !== -1) {
        var ps = t.split(/-+/);
        for (k = 0; k < ps.length; k++) if (ps[k] && badWord(ps[k])) return t;
      }
    }
    // буквы по одной: «х у й», «х.у.й»
    var run = [];
    for (i = 0; i <= toks.length; i++) {
      var s = toks[i];
      if (s && /^[A-Za-zА-Яа-яЁё]$/.test(s)) { run.push(s); continue; }
      if (run.length >= 3 && badWord(run.join(""))) return run.join(" ");
      run = [];
    }
    return "";
  }
  /* PROFANITY END */

  /* ------------------------------------------------------------ метки времени в тексте */
  var TC = /(^|[^\d:])((?:\d{1,2}:)?[0-5]?\d:[0-5]\d)(?![\d:])/g;
  function tcSeconds(s) {
    var p = s.split(":").map(Number);
    return p.length === 3 ? p[0] * 3600 + p[1] * 60 + p[2] : p[0] * 60 + p[1];
  }
  function tcList(text) {
    var out = [], m;
    TC.lastIndex = 0;
    while ((m = TC.exec(text))) { out.push({ label: m[2], sec: tcSeconds(m[2]) }); TC.lastIndex = m.index + m[1].length + m[2].length; }
    return out;
  }
  /* Текст → узлы. Время превращается в кнопку, которая перематывает запись (её слушает app.js). */
  function richText(text, canSeek) {
    var frag = document.createDocumentFragment(), last = 0, m;
    TC.lastIndex = 0;
    while ((m = TC.exec(text))) {
      var start = m.index + m[1].length, tc = m[2];
      frag.append(text.slice(last, start));
      frag.append(canSeek
        ? el("button", { type: "button", class: "tc", "data-t": tcSeconds(tc), title: "Открыть запись с этого места", text: tc })
        : tc);
      last = start + tc.length;
      TC.lastIndex = last;
    }
    frag.append(text.slice(last));
    return frag;
  }

  /* ------------------------------------------------------------ загрузка SDK */
  var fb = null;          // { auth, db, a, f } после загрузки
  var state = { user: null, admin: false, claims: {}, ready: false };
  var views = [];         // функции перерисовки страниц

  function refreshViews() { views.forEach(function (v) { try { v(); } catch (e) { console.error(e); } }); }

  function load() {
    function sdk(base) {
      return Promise.all([
        import(base + "firebase-app.js"),
        import(base + "firebase-auth.js"),
        import(base + "firebase-firestore.js")
      ]);
    }
    /* Сначала свои файлы; если их нет (старая сборка) — запасной вариант с gstatic. */
    return sdk(SDK).catch(function (e) {
      if (window.console) console.warn("Локальный Firebase SDK не загрузился, беру gstatic", e);
      return sdk(SDK_FALLBACK);
    }).then(function (m) {
      var app = m[0].initializeApp(CFG);
      /* Кэш Firestore в браузере (IndexedDB): страницы и данные открываются быстрее,
         повторный заход и работа без сети не требуют загрузки заново. Если браузер не
         поддерживает — работаем как раньше, без кэша. */
      var db;
      try {
        db = m[2].initializeFirestore(app, {
          localCache: m[2].persistentLocalCache({ tabManager: m[2].persistentMultipleTabManager() })
        });
      } catch (e) {
        if (window.console) console.warn("Кэш Firestore недоступен, работаю без него", e);
        db = m[2].getFirestore(app);
      }
      fb = { a: m[1], f: m[2], auth: m[1].getAuth(app), db: db };
    });
  }

  function fdoc(path) { return fb.f.doc.apply(null, [fb.db].concat(path.split("/"))); }
  function fcol(name) { return fb.f.collection(fb.db, name); }

  /* ------------------------------------------------------------ лимиты
     Счётчики лежат в usage/{аккаунт}_d{день} (комментарии, лайки, добавления в плейлисты) и usage/{аккаунт}_m{месяц} (фото, смена имени).
     День и месяц считаются по времени Самары (UTC+4), так же, как в правилах базы. */
  var LIM = { comments: 10, likes: 50, plAdds: 50, avatars: 3, renames: 5 };
  function sTime() { return new Date(Date.now() + 4 * 3600e3); }
  function dayStamp() { var d = sTime(); return d.getUTCFullYear() + "-" + (d.getUTCMonth() + 1) + "-" + d.getUTCDate(); }
  function monthStamp() { var d = sTime(); return d.getUTCFullYear() + "-" + (d.getUTCMonth() + 1); }
  function usageRef(kind) { return fdoc("usage/" + state.user.uid + "_" + (kind === "d" ? "d" + dayStamp() : "m" + monthStamp())); }
  function readUsage(kind) { return fb.f.getDoc(usageRef(kind)).then(function (s) { return s.exists() ? s.data() : {}; }); }
  function bumpUsage(batch, kind, cur, field) {
    var d = { uid: state.user.uid, updatedAt: fb.f.serverTimestamp() };
    (kind === "d" ? ["comments", "likes", "plAdds"] : ["avatars", "renames"]).forEach(function (f) { d[f] = (cur[f] || 0) + (f === field ? 1 : 0); });
    batch.set(usageRef(kind), d);
  }

  /* ------------------------------------------------------------ обсуждаемое
     Счётчики комментариев по номерам лежат в buzz/{номер}: total (всего) и wkn (неделя*10000 + число комментариев недели).
     Неделя идёт с понедельника по времени Самары. Так главную и страницу «Самое обсуждаемое» собирают 5–25 чтениями,
     а не чтением всех комментариев. Счётчик меняется в том же пакете, что и комментарий; если правила базы ещё
     не обновлены, комментарий всё равно сохраняется, а счёт поправит кнопка «Пересчитать обсуждаемое» в кабинете. */
  var WEEK_MS = 604800000;
  function weekOf(ms) { return Math.floor((ms + 4 * 3600e3 + 3 * 86400e3) / WEEK_MS); }
  function buzzRef(nid) { return fdoc("buzz/" + nid); }
  function readBuzz(nid) { return fb.f.getDoc(buzzRef(nid)).then(function (s) { return s.exists() ? s.data() : null; }, function () { return null; }); }
  function buzzNext(old, delta, createdMs) {
    var o = old || {}, total = Math.max(0, (o.total || 0) + delta), wkn = o.wkn || 0;
    var cw = weekOf(createdMs), bw = Math.floor(wkn / 10000), nw = weekOf(Date.now());
    if (cw === bw) wkn = Math.max(cw * 10000, wkn + delta);
    else if (delta > 0 && cw === nw && cw > bw) wkn = cw * 10000 + 1;
    return { total: total, wkn: wkn };
  }
  function buzzSet(batch, nid, old, delta, createdMs, cid) {
    var v = buzzNext(old, delta, createdMs);
    if (cid) v.ref = cid;
    batch.set(buzzRef(nid), v);
  }
  function isDenied(e) { return !!e && e.code === "permission-denied"; }

  /* Сводка оценок номера: rateAgg/номер = { n — сколько оценок, absent — сколько «не был(а) на концерте», idea, comp, perf, stage, overall — суммы }.
     Меняется на разницу «новая оценка минус прежняя» в том же пакете, что и сама оценка. Правила базы проверяют эту разницу по самим документам оценок. */
  var AGG_KEYS = ["idea", "comp", "perf", "stage", "overall"];
  function aggWrite(b, newR, oldR, aggDoc, canCreate, aref, refId) {
    if (aggDoc === undefined || oldR === undefined) return;   // не удалось прочитать: сводку не трогаем
    var num = function (r, k) { return (r && r[k]) || 0; };
    var abs = function (r) { return r && r.ctx === "absent" ? 1 : 0; };
    var d = { n: (newR ? 1 : 0) - (oldR ? 1 : 0), absent: abs(newR) - abs(oldR) };
    AGG_KEYS.forEach(function (k) { d[k] = num(newR, k) - num(oldR, k); });
    if (!d.n && !d.absent && AGG_KEYS.every(function (k) { return !d[k]; })) return;
    if (aggDoc) {
      var u = { ref: refId, n: fb.f.increment(d.n), absent: fb.f.increment(d.absent) };
      AGG_KEYS.forEach(function (k) { u[k] = fb.f.increment(d[k]); });
      b.update(aref, u);
    } else if (canCreate && newR && !oldR) {
      var c = { ref: refId, n: 1, absent: abs(newR) };
      AGG_KEYS.forEach(function (k) { c[k] = num(newR, k); });
      b.set(aref, c);
    }
  }

  /* ------------------------------------------------------------ вход: окно с двумя способами */
  function authError(e) {
    var c = e && e.code || "";
    var map = {
      "auth/email-already-in-use": "Этот e-mail уже зарегистрирован. Войдите или восстановите пароль.",
      "auth/invalid-credential": "Неверный e-mail или пароль.",
      "auth/wrong-password": "Неверный e-mail или пароль.",
      "auth/user-not-found": "Неверный e-mail или пароль.",
      "auth/invalid-email": "Проверьте e-mail: он записан с ошибкой.",
      "auth/weak-password": "Пароль слишком короткий: нужно не меньше 6 символов.",
      "auth/too-many-requests": "Слишком много попыток. Подождите немного и повторите.",
      "auth/network-request-failed": "Нет связи с сервисом. Проверьте интернет и повторите.",
      "auth/popup-blocked": "Браузер заблокировал окно входа. Разрешите всплывающие окна для этого сайта и повторите."
    };
    return map[c] || ("Не удалось войти: " + ((e && e.message) || c));
  }

  function signInGoogle() {
    var provider = new fb.a.GoogleAuthProvider();
    provider.setCustomParameters({ prompt: "select_account" });
    // Вход «с переходом на другую страницу» между разными адресами браузеры ломают, поэтому только окно входа.
    return fb.a.signInWithPopup(fb.auth, provider);
  }

  function signIn() {
    if (window.SGLegal && !window.SGLegal.ok()) { window.SGLegal.gate(signIn); return; }
    var old = document.getElementById("auth-dialog");
    if (old) old.remove();
    var mode = "login";
    var dlg = el("dialog", { id: "auth-dialog", class: "auth-dialog", "aria-label": "Вход на сайт" });
    var body = el("div", { class: "auth-body" });
    dlg.append(body);
    dlg.addEventListener("click", function (e) { if (e.target === dlg) dlg.close(); });
    dlg.addEventListener("close", function () { dlg.remove(); });
    document.body.append(dlg);

    function finish(p, msg) {
      return p.then(function () { dlg.close(); }, function (e) {
        var c = e && e.code || "";
        if (c === "auth/popup-closed-by-user" || c === "auth/cancelled-popup-request") return;
        console.warn("Вход не удался:", c, e && e.message);
        note(body, authError(e), "err");
        busy(false);
      });
    }
    var buttons = [];
    function busy(on) { buttons.forEach(function (b) { b.disabled = on; }); }

    function draw() {
      clear(box);
      if (window.SGSlow && window.SGSlow.done && state.ready) window.SGSlow.done();
      if (!state.ready) { box.append(loadingState("Проверяем вход…")); return; }
      if (!state.user) {
        box.append(signInPrompt("Войдите, чтобы править каталог", "Правка каталога доступна администраторам сайта. Войти можно через Google или по e-mail."));
        return;
      }
      if (!state.admin) {
        box.append(emptyState("Правка каталога только для администраторов",
          "Ваш аккаунт не отмечен как администратор. Если это ошибка — напишите тому, кто ведёт каталог.",
          el("a", { class: "btn btn-s", href: ROOT + "account/", text: "В кабинет" })));
        return;
      }
      if (A.dataErr) {
        box.append(errorState("Не удалось загрузить каталог.", function () { A.dataErr = false; loadData().then(draw); }));
        return;
      }
      if (!A.data) { box.append(loadingState("Загружаем каталог…")); loadData().then(draw); return; }

      var head = el("div", { class: "adm-tools" });
      var tabs = el("nav", { class: "adm-tabs", "aria-label": "Что правим" });
      [["numbers", "Номера"], ["concerts", "Концерты"], ["people", "Люди"]].forEach(function (t) {
        tabs.append(el("button", {
          type: "button", class: "adm-tab" + (A.tab === t[0] ? " is-on" : ""), text: t[1],
          onclick: function () {
            if (A.tab === t[0]) return;
            A.qBy[A.tab] = A.q;
            A.tab = t[0];
            A.cur = null;
            A.q = A.qBy[A.tab] || "";
            draw();
          }
        }));
      });
      var search = el("input", { class: "adm-in adm-search", type: "search", name: "catalog-search", placeholder: "Поиск по названию или ID", autocomplete: "off", autocorrect: "off", autocapitalize: "off", spellcheck: "false", "data-1p-ignore": "1", "data-lpignore": "true", "aria-label": "Поиск по каталогу" });
      search.value = A.q;
      /* браузер (особенно с менеджером паролей) иногда сам подставляет почту в поиск —
         вычищаем подстановку, чтобы поле не расходилось с состоянием. */
      function scrubAutofill() {
        if (!A.q && search.value) { search.value = ""; }
      }
      var born = Date.now(), typed = false;
      setTimeout(scrubAutofill, 0);
      setTimeout(scrubAutofill, 400);
      search.addEventListener("focus", scrubAutofill);
      search.addEventListener("keydown", function () { typed = true; });
      search.addEventListener("paste", function () { typed = true; });
      search.addEventListener("input", function () {
        if (!typed && Date.now() - born < 800) { search.value = A.q || ""; return; }
        A.q = search.value;
        if (A.cur || !A.listHost) return;
        clear(A.listHost);
        A.listHost.append(renderList());
      });
      head.append(tabs, search);
      box.append(head);
      A.listHost = el("div", { class: "adm-list-host" });
      A.listHost.append(A.cur ? renderForm() : renderList());
      box.append(A.listHost);
      box.append(renderOverview(), renderSubs(), renderReports(), renderAvatars(), renderQueue(), renderHistory(), renderSync());
    }
    draw();
    if (dlg.showModal) dlg.showModal(); else dlg.setAttribute("open", "");
  }

  function toast(text) {
    var t = document.getElementById("toast");
    if (!t) { t = el("p", { id: "toast", class: "toast", role: "alert" }); document.body.append(t); }
    t.textContent = text; t.hidden = false;
    clearTimeout(t._h); t._h = setTimeout(function () { t.hidden = true; }, 9000);
  }
  function signOut() { cdrop("me:"); cdrop("ua:"); return fb.a.signOut(fb.auth); }

  var avatars = {};   // uid → картинка (строка) или "" если фото нет
  var avatarStatus = {}; // uid → "pending" | "approved" | "rejected"
  var nicks = {};     // uid → ник из кабинета или "" (если не менялся)
  var realNames = {}; // uid → имя аккаунта (публичное поле users/{uid}.name)
  var userLinks = {};     // uid → ссылки на соцсети { vk, tg, ig, yt, web }
  var peopleNames = {};   // id страницы человека → имя на странице (из каталога)
  function nrm(s) { return String(s || "").trim().replace(/\s+/g, " ").toLowerCase().replace(/ё/g, "е"); }
  function myName() { var u = state.user; return u ? (nicks[u.uid] || u.displayName || "Без имени") : "Без имени"; }
  /* Имя на странице не меняется. Если ник отличается от него, рядом в скобках стоит имя со страницы. */
  function fullName(name, pid) {
    var n = name || "Без имени", pn = pid && peopleNames[pid];
    return pn && nrm(pn) !== nrm(n) ? n + " (" + pn + ")" : n;
  }
  function putUA(u) { cput("ua:" + u, { a: avatars[u] || "", n: nicks[u] || "", m: realNames[u] || "", l: userLinks[u] || {} }); }

  function loadMe(user, fresh) {
    state.user = user; state.admin = false; state.claims = {};
    /* запоминаем, что человек входил: при следующем заходе кружок аватарки виден сразу, ещё до ответа сервиса */
    try { if (user) { window.localStorage.setItem("sg:signed", "1"); document.documentElement.setAttribute("data-signed", "1"); } else { window.localStorage.removeItem("sg:signed"); document.documentElement.removeAttribute("data-signed"); } } catch (e) { }
    if (!user) { state.ready = true; return Promise.resolve(); }
    var uid = user.uid;
    return Promise.all([
      cached("me:" + uid + ":admin", TTL.me, fresh, function () {
        return fb.f.getDoc(fdoc("admins/" + uid)).then(function (s) { return s.exists(); });
      }).then(function (v) { state.admin = !!v; }, function () { }),
      cached("me:" + uid + ":claims", TTL.pub, fresh, function () {
        return fb.f.getDocs(fb.f.query(fcol("claims"), fb.f.where("uid", "==", uid))).then(function (s) {
          var o = {}; s.forEach(function (d) { o[d.id] = d.data(); }); return o;
        });
      }).then(function (v) { state.claims = v || {}; }, function () { }),
      loadAvatars([uid], fresh)
    ]).then(function () {
      state.ready = true;
      /* публичное имя аккаунта нужно, чтобы у страницы пользователя было имя, даже если он ещё ничего не писал */
      var nm = user.displayName || "";
      if (nm && realNames[uid] !== nm) {
        fb.f.setDoc(fdoc("users/" + uid), { name: nm.slice(0, 100), updatedAt: fb.f.serverTimestamp() }, { merge: true })
          .then(function () { realNames[uid] = nm; putUA(uid); }, function () { });
      }
    });
  }

  /* Файл avatars.json собирается при сборке сайта (tools/export_public.py):
     в нём фото, ники, имена и ссылки всех пользователей. Читаем один раз,
     поэтому страницы не делают по запросу в Firestore на каждого автора.
     Если файла нет (старая сборка), тихо возвращаемся к чтению из базы. */
  var staticUsers = null, staticUsersJob = null;
  function loadStaticUsers() {
    if (staticUsers) return Promise.resolve(staticUsers);
    if (!staticUsersJob) {
      staticUsersJob = fetch(ROOT + "avatars.json", { cache: "no-cache" })
        .then(function (r) { return r.ok ? r.json() : {}; })
        .then(function (j) { staticUsers = j || {}; return staticUsers; }, function () { staticUsers = {}; return staticUsers; });
    }
    return staticUsersJob;
  }
  function useUser(u, a, n, m, l) { avatars[u] = a || ""; nicks[u] = n || ""; realNames[u] = m || ""; userLinks[u] = l || {}; }
  /* фото пользователей: users/{uid}.avatar, маленькая картинка. Из avatars.json, при промахе — из базы одним запросом. */
  function loadAvatars(uids, fresh) {
    return loadStaticUsers().then(function (fixed) {
      var need = [];
      uids.forEach(function (u) {
        if (!u || (!fresh && avatars[u] !== undefined)) return;
        var hit = fresh ? null : cget("ua:" + u, TTL.avatar);
        if (hit) { useUser(u, hit.v.a, hit.v.n, hit.v.m, hit.v.l); return; }
        var f = fixed[u];
        if (f && !fresh) { useUser(u, f.a, f.n, f.m, f.l); putUA(u); return; }
        if (need.indexOf(u) === -1) need.push(u);
      });
      if (!need.length) return;
      var jobs = [];
      for (var i = 0; i < need.length; i += 30) {
        (function (chunk) {
          jobs.push(fb.f.getDocs(fb.f.query(fcol("users"), fb.f.where(fb.f.documentId(), "in", chunk))).then(function (s) {
            var got = {}, gotN = {}, gotM = {}, gotL = {};
            s.forEach(function (d) {
              var x = d.data(), st = x.avatarStatus || "approved";
              avatarStatus[d.id] = st;
              got[d.id] = st === "approved" ? (x.avatar || "") : "";
              gotN[d.id] = x.nick || ""; gotM[d.id] = x.name || ""; gotL[d.id] = x.links || {};
            });
            chunk.forEach(function (u) { useUser(u, got[u], gotN[u], gotM[u], gotL[u]); putUA(u); });
          }, function () { chunk.forEach(function (u) { if (avatars[u] === undefined) useUser(u, "", "", "", {}); }); }));
        })(need.slice(i, i + 30));
      }
      return Promise.all(jobs);
    });
  }
  function hue(s) { var h = 0; for (var i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) % 360; return h; }
  /* круглая картинка: фото или первая буква имени */

  function avatarNode(uid, name, size) {
    var cls = "avatar avatar-" + (size || "s");
    if (avatars[uid]) return el("img", { class: cls, src: avatars[uid], alt: "", "data-photo": avatars[uid] });
    var ch = (String(name || "?").trim().charAt(0) || "?").toUpperCase();
    var n = el("span", { class: cls + " avatar-init", "aria-hidden": "true", text: ch });
    n.style.background = "hsl(" + hue(String(uid || name)) + ",35%,32%)";
    return n;
  }

  /* ссылки на соцсети в профиле: ВКонтакте, Telegram, Instagram, YouTube, сайт */
  var SOC = [
    { k: "vk", label: "ВКонтакте", ph: "https://vk.com/ваш_адрес" },
    { k: "tg", label: "Telegram", ph: "https://t.me/ваш_ник" },
    { k: "ig", label: "Instagram", ph: "https://instagram.com/ваш_ник" },
    { k: "yt", label: "YouTube", ph: "https://youtube.com/@ваш_канал" },
    { k: "web", label: "Сайт", ph: "https://" }
  ];
  var SOC_SVG = {
    vk: '<svg class="soc-i" viewBox="0 0 24 24" aria-hidden="true"><rect x="2" y="2" width="20" height="20" rx="5" fill="currentColor"/><path d="M5.5 8.5h2c.1 3 1.4 4.3 2.4 4.6V8.5h1.9v2.6c1-.1 2.1-1.3 2.5-2.6h1.9c-.3 1.6-1.4 2.7-2.2 3.2.8.4 2.1 1.4 2.6 3.3h-2.1c-.4-1.3-1.4-2.3-2.7-2.4v2.4h-.3c-4 0-6.2-2.8-6.3-6.5z" fill="#0b0a08"/></svg>',
    tg: '<svg class="soc-i" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="10" fill="currentColor"/><path d="M5.8 11.8l11.3-4.4c.5-.2 1 .1.8.9l-1.9 9c-.1.6-.5.8-1 .5l-2.9-2.1-1.4 1.4c-.2.2-.3.3-.6.3l.2-3 5.4-4.9c.2-.2 0-.3-.4-.1l-6.7 4.2-2.9-.9c-.6-.2-.6-.6.1-.9z" fill="#0b0a08"/></svg>',
    ig: '<svg class="soc-i" viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="5.5" fill="none" stroke="currentColor" stroke-width="2"/><circle cx="12" cy="12" r="4.2" fill="none" stroke="currentColor" stroke-width="2"/><circle cx="17.2" cy="6.8" r="1.2" fill="currentColor"/></svg>',
    yt: '<svg class="soc-i" viewBox="0 0 24 24" aria-hidden="true"><rect x="2" y="5" width="20" height="14" rx="4.5" fill="currentColor"/><path d="M10 9l5.5 3-5.5 3z" fill="#0b0a08"/></svg>',
    web: '<svg class="soc-i" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" stroke-width="2"/><path d="M3 12h18M12 3c3 3.2 3 14.8 0 18M12 3c-3 3.2-3 14.8 0 18" fill="none" stroke="currentColor" stroke-width="1.6"/></svg>'
  };
  /* значок: готовая разметка из константы выше, пользовательский текст сюда не попадает */
  function socIcon(kind) { var w = el("span", { class: "soc-ic" }); w.innerHTML = SOC_SVG[kind] || SOC_SVG.web; return w; }
  function socialRow(links) {
    var row = el("p", { class: "social-links" });
    SOC.forEach(function (s) {
      var u = links && links[s.k];
      if (!u || !/^https?:\/\/\S+$/i.test(u)) return;
      row.append(el("a", { class: "add-btn add-btn-s soc soc-" + s.k, href: u, rel: "noopener nofollow ugc", target: "_blank" }, socIcon(s.k), el("span", { text: s.label })));
    });
    return row.firstChild ? row : null;
  }
  /* адрес из поля: добавляем https://, пустое остаётся пустым, непохожее на адрес — null */
  function cleanUrl(v) {
    v = String(v || "").trim();
    if (!v) return "";
    if (!/^https?:\/\//i.test(v)) v = "https://" + v;
    return v.length <= 200 && /^https?:\/\/[^\s\/]+\.[^\s\/]{2,}\S*$/i.test(v) ? v : null;
  }
  function plural(n, one, few, many) {
    var a = n % 10, b = n % 100;
    return a === 1 && b !== 11 ? one : (a >= 2 && a <= 4 && !(b >= 12 && b <= 14) ? few : many);
  }
  function statItem(n, one, few, many) { return el("li", null, el("b", { text: String(n) }), " " + plural(n, one, few, many)); }
  /* число комментариев пользователя: считает сервис без загрузки самих комментариев, ответ держится в кеше */
  function commentCount(uid, fresh) {
    return cached("user:ccount:" + uid, TTL.userPage, fresh === true, function () {
      var q = fb.f.query(fcol("comments"), fb.f.where("uid", "==", uid), fb.f.where("status", "==", "visible"));
      if (fb.f.getCountFromServer) return fb.f.getCountFromServer(q).then(function (s) { return s.data().count; });
      return fb.f.getDocs(q).then(function (s) { return s.size; });
    });
  }

  /* ------------------------------------------------------------ единая страница человека
     Подтверждённый владелец ведёт одну страницу: описание и ссылка лежат в profiles/{pid}, а фото одно на аккаунт.
     Фото аккаунта (users) и фото страниц, которыми он владеет (profiles), меняются вместе. */
  function readProfile(pid) { return fb.f.getDoc(fdoc("profiles/" + pid)).then(function (s) { return s.exists() ? s.data() : null; }); }
  function profileCached(pid, fresh) { return cached("pub:profile:" + pid, TTL.userPage, fresh === true, function () { return readProfile(pid); }); }
  function writeProfile(pid, patch) {
    return readProfile(pid).then(function (cur) {
      cur = cur || {};
      var d = { bio: cur.bio || "", link: cur.link || "", avatar: cur.avatar || "", updatedAt: fb.f.serverTimestamp() };
      Object.keys(patch).forEach(function (k) { d[k] = patch[k]; });
      return fb.f.setDoc(fdoc("profiles/" + pid), d);
    }).then(function () { cdrop("pub:profile:" + pid); });
  }
  function approvedPids() {
    return Object.keys(state.claims).filter(function (p) { return state.claims[p].status === "approved"; });
  }
  /* Фото владельца подтягивается на страницу, если у страницы своего фото ещё нет. Возвращает актуальный профиль. */
  function ownProfile(pid) {
    return profileCached(pid).then(function (p) {
      var a = state.user && avatars[state.user.uid];
      if ((p && p.avatar) || !a) return p;
      return writeProfile(pid, { avatar: a }).then(function () { return profileCached(pid, true); }, function () { return p; });
    });
  }
  /* Подтверждение заявки администратором: фото человека сразу переходит на его страницу. */
  function approveClaim(pid, uid) {
    return fb.f.updateDoc(fdoc("claims/" + pid), { status: "approved" }).then(function () {
      cdrop("me:"); cdrop("pub:"); cdrop("admin:");
      return Promise.all([loadAvatars([uid], true), profileCached(pid, true)]).then(function (r) {
        var a = avatars[uid];
        if (a && !(r[1] && r[1].avatar)) return writeProfile(pid, { avatar: a });
      }).catch(function () { });
    });
  }
  /* Лимит фото проверяем до выбора и обрезки, чтобы человек не делал лишнюю работу */
  function avatarLimitLeft() {
    return readUsage("m").then(function (cur) {
      if ((cur.avatars || 0) >= LIM.avatars) throw new Error("Фото можно менять " + LIM.avatars + " раза в месяц. На этот месяц лимит исчерпан.");
      return cur;
    });
  }
  function setMyAvatar(file) {
    var u = state.user;
    return avatarLimitLeft().then(function (cur) {
      return Promise.all([shrink(file, 128, 30000), shrink(file, 192, 100000)]).then(function (r) {
        var b = fb.f.writeBatch(fb.db);
        b.set(fdoc("users/" + u.uid), { avatar: r[0], avatarStatus: "pending", avatarBig: r[1], updatedAt: fb.f.serverTimestamp() }, { merge: true });
        bumpUsage(b, "m", cur, "avatars");
        return b.commit().then(function () {
          avatars[u.uid] = ""; avatarStatus[u.uid] = "pending"; putUA(u.uid); cdrop("comments:");
          toast("Фото отправлено на проверку администратору. После одобрения появится у комментариев и на вашей странице.");
        }).then(function () { refreshViews(); return r[1]; });
      });
    });
  }
  function clearMyAvatar() {
    var u = state.user;
    return fb.f.setDoc(fdoc("users/" + u.uid), { avatar: "", avatarStatus: "", updatedAt: fb.f.serverTimestamp() }, { merge: true }).then(function () {
      avatars[u.uid] = ""; avatarStatus[u.uid] = ""; putUA(u.uid); cdrop("comments:");
      return Promise.all(approvedPids().map(function (pid) { return writeProfile(pid, { avatar: "" }); }));
    }).then(function () { refreshViews(); });
  }
  /* Смена имени в кабинете: имя на странице не меняется, в комментариях появится новое (ник) */
  function setMyNick(nm) {
    var u = state.user;
    if (nm === myName()) return Promise.resolve();
    return readUsage("m").then(function (cur) {
      if ((cur.renames || 0) >= LIM.renames) throw new Error("Имя можно менять " + LIM.renames + " раз в месяц. На этот месяц лимит исчерпан.");
      var nick = nm === (u.displayName || "") ? "" : nm;
      var b = fb.f.writeBatch(fb.db);
      b.set(fdoc("users/" + u.uid), { nick: nick, updatedAt: fb.f.serverTimestamp() }, { merge: true });
      bumpUsage(b, "m", cur, "renames");
      return b.commit().then(function () { nicks[u.uid] = nick; putUA(u.uid); cdrop("comments:"); refreshViews(); });
    });
  }
  /* Аккаунт, созданный по почте, приходит без имени, а правила базы требуют, чтобы подпись
     комментария совпадала с ником в профиле. Поэтому имя спрашиваем ровно в момент отправки
     комментария или рецензии — до этого человек просто смотрит сайт, ничего не требуя. */
  function nameMissing() {
    var u = state.user;
    return !!(u && !nicks[u.uid] && !u.displayName);
  }
  function promptName(container, done) {
    var old = container.querySelector(".name-ask");
    if (old) { var oi = old.querySelector("input"); if (oi) oi.focus(); return; }
    var inp = el("input", { type: "text", class: "c-input", maxlength: "40", placeholder: "Например: Аня Тестова", "aria-label": "Как вас показать рядом с комментарием" });
    var btn = el("button", { type: "button", class: "btn", text: "Сохранить имя", onclick: save });
    var box = el("div", { class: "name-ask" },
      el("p", { class: "name-ask-t", text: "Как вас показать?" }),
      el("p", { class: "c-hint", text: "Имя видно рядом с комментариями и оценками. Поменять можно в кабинете." }),
      inp,
      el("div", { class: "c-row" }, btn));
    function save() {
      var nm = inp.value.trim();
      if (nm.length < 2) { note(box, "Напишите имя — хотя бы две буквы.", "err"); inp.focus(); return; }
      btn.disabled = true; btn.textContent = "Сохраняем…";
      setMyNick(nm).then(function () {
        box.remove();
        done();
      }, function (e) {
        btn.disabled = false; btn.textContent = "Сохранить имя";
        note(box, errText(e), "err");
      });
    }
    inp.addEventListener("keydown", function (e) { if (e.key === "Enter") { e.preventDefault(); save(); } });
    container.prepend(box);
    inp.focus();
  }
  function pageUrl(pid) { return new URL(ROOT + "p/" + pid + "/", location.href).href; }
  function shareButton(pid, title, urlOverride, label) {
    var url = urlOverride || pageUrl(pid), b = el("button", { type: "button", class: "btn btn-s", text: label || "Поделиться страницей", onclick: function () {
      if (navigator.share) { navigator.share({ title: title, url: url }).catch(function () { }); return; }
      var copy = navigator.clipboard && navigator.clipboard.writeText ? navigator.clipboard.writeText(url) : Promise.reject();
      copy.then(function () { b.textContent = "Ссылка скопирована"; setTimeout(function () { b.textContent = label || "Поделиться страницей"; }, 2500); },
        function () { window.prompt("Скопируйте ссылку", url); });
    } });
    return b;
  }
  /* Редактор страницы: описание, ссылка, фото. own: владелец правит свою страницу, и фото общее с аккаунтом. */
  function profileEditor(pid, profile, aboutDefault, own, done) {
    var ta = el("textarea", { class: "c-input", rows: "5", maxlength: "2000", "aria-label": "О себе", placeholder: "Коротко о себе" });
    ta.value = profile && profile.bio || aboutDefault || "";
    var link = el("input", { class: "c-input", type: "url", maxlength: "300", "aria-label": "Ссылка", placeholder: "https://vk.com/…" });
    link.value = profile && profile.link || "";
    var avatar = profile && profile.avatar || "";
    var prev = el("img", { class: "avatar avatar-l", alt: "", hidden: !avatar, src: avatar || null });
    var wrap;
    var file = el("input", { type: "file", accept: "image/*", "aria-label": "Фото", hidden: true, onchange: function () {
      var f = file.files[0]; if (!f) return;
      file.value = "";
      (own ? avatarLimitLeft() : Promise.resolve()).then(function () { return cropDialog(f); }).then(function (blob) {
        if (own) {
          note(wrap, "Загружаем…");
          return setMyAvatar(blob).then(function (big) { avatar = big; prev.src = big; prev.hidden = false; note(wrap, "Фото сохранено.", "ok"); done && done(); });
        }
        return shrink(blob).then(function (data) { avatar = data; prev.src = data; prev.hidden = false; });
      }).catch(function (e) {
        if (e && e.cancelled) return;
        note(wrap, e && e.code ? errText(e) : (e && e.message) || "Не удалось загрузить фото.", "err");
      });
    } });
    var removeBtn = el("button", { type: "button", class: "linkbtn", text: "Убрать фото", onclick: function () {
      if (own) {
        clearMyAvatar().then(function () { avatar = ""; prev.hidden = true; note(wrap, "Фото убрано.", "ok"); done && done(); }, function (e) { note(wrap, errText(e), "err"); });
      } else { avatar = ""; prev.hidden = true; }
    } });
    wrap = el("div", { class: "edit-box" },
      el("label", null, "О себе", ta), el("label", null, "Ссылка (сайт или страница)", link),
      el("div", { class: "c-row" }, prev,
        el("button", { type: "button", class: "btn btn-s", text: "Загрузить фото", onclick: function () { file.click(); } }), removeBtn, file),
      own ? el("p", { class: "c-hint", text: "Это же фото показывается рядом с вашими комментариями." }) : null,
      el("div", { class: "c-row" }, el("button", { type: "button", class: "btn", text: "Сохранить", onclick: function () {
        var l = link.value.trim();
        if (l && !/^https?:\/\//i.test(l)) { note(wrap, "Ссылка должна начинаться с https://", "err"); return; }
        var patch = { bio: ta.value.trim(), link: l };
        if (!own) patch.avatar = avatar;
        writeProfile(pid, patch).then(function () { note(wrap, "Сохранено.", "ok"); done && done(); }, function (e) { note(wrap, errText(e), "err"); });
      } })));
    return wrap;
  }

  /* ------------------------------------------------------------ шапка: вход */
  /* Страница самого пользователя: подтверждённая страница человека, иначе временная страница аккаунта */
  function ownPageUrl() {
    var ids = approvedPids();
    return ids.length ? ROOT + "p/" + ids[0] + "/" : ROOT + "u/?id=" + encodeURIComponent(state.user.uid);
  }
  /* число новых заявок: видит только администратор */
  function adminPending() {
    return cached("admin:pending", TTL.comments, false, function () {
      return fb.f.getDocs(fb.f.query(fcol("claims"), fb.f.where("status", "==", "pending"))).then(function (q) { return q.size; });
    });
  }
  var menuOpen = false;
  function setMenu(on, focusBtn) {
    menuOpen = on; drawAuth();
    var b = document.querySelector(".head-me");
    if (on) { var f = document.querySelector(".user-menu .um-item"); if (f) f.focus(); } else if (focusBtn && b) b.focus();
  }
  /* путь клика берём заранее: к моменту обработки кнопка меню уже перерисована и из документа убрана */
  document.addEventListener("click", function (e) {
    if (!menuOpen) return;
    var path = e.composedPath ? e.composedPath() : [], inside = path.some(function (n) { return n && n.id === "auth-slot"; });
    if (!inside) setMenu(false);
  });
  document.addEventListener("keydown", function (e) { if (menuOpen && e.key === "Escape") setMenu(false, true); });
  var UM_ICON = {
    list: '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path d="M8 6h12M8 12h12M8 18h12" stroke="currentColor" stroke-width="2" stroke-linecap="round"/><circle cx="4" cy="6" r="1.6" fill="currentColor"/><circle cx="4" cy="12" r="1.6" fill="currentColor"/><circle cx="4" cy="18" r="1.6" fill="currentColor"/></svg>',
    page: '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><circle cx="12" cy="8" r="4" fill="none" stroke="currentColor" stroke-width="2"/><path d="M4.5 20c.8-3.6 3.7-5.5 7.5-5.5s6.7 1.9 7.5 5.5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>',
    gear: '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><circle cx="12" cy="12" r="3.2" fill="none" stroke="currentColor" stroke-width="2"/><path d="M12 2.8v3M12 18.2v3M2.8 12h3M18.2 12h3M5.5 5.5l2.1 2.1M16.4 16.4l2.1 2.1M18.5 5.5l-2.1 2.1M7.6 16.4l-2.1 2.1" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>',
    admin: '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path d="M12 3l7.5 3v5.5c0 4.6-3.1 8.2-7.5 9.5-4.4-1.3-7.5-4.9-7.5-9.5V6z" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/></svg>',
    pencil: '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path d="M4 20h4L18.5 9.5l-4-4L4 16v4z" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/><path d="M13.5 6.5l4 4" stroke="currentColor" stroke-width="2"/></svg>',
    plus: '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" stroke-width="2"/><path d="M12 8v8M8 12h8" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>'
  };
  function umItem(href, icon, text, extra) {
    var a = el("a", { class: "um-item", role: "menuitem", href: href });
    var ic = el("span", { class: "um-ic" }); ic.innerHTML = UM_ICON[icon];
    a.append(ic, el("span", { class: "um-text", text: text }));
    if (extra) a.append(extra);
    return a;
  }
  function drawAuth() {
    var slot = document.getElementById("auth-slot");
    if (!slot) return;
    if (!state.ready) return;   // до ответа сервиса остаётся кружок из страницы
    clear(slot);
    if (!state.user) {
      menuOpen = false;
      slot.append(el("button", { type: "button", class: "head-link head-btn", text: "Войти", title: "Войти, чтобы писать комментарии и ставить оценки", onclick: signIn }));
      return;
    }
    var uid = state.user.uid, nm = myName();
    var btn = el("button", { type: "button", class: "head-link head-me", "aria-haspopup": "menu", "aria-expanded": menuOpen ? "true" : "false",
      "aria-label": "Меню профиля: " + nm, title: nm, onclick: function () { setMenu(!menuOpen); } }, avatarNode(uid, nm, "s"));
    slot.append(btn);
    if (menuOpen) {
      var menu = el("div", { class: "user-menu", role: "menu", "aria-label": "Профиль" },
        el("div", { class: "um-head" }, avatarNode(uid, nm, "s"),
          el("div", { class: "um-who" }, el("b", { text: nm }), state.admin ? el("span", { class: "c-hint", text: "Администратор" }) : null)),
        umItem(ownPageUrl(), "page", "Моя страница"),
        umItem(ROOT + "settings/", "gear", "Настройки профиля"));
      var admItem = null;
      if (state.admin) { admItem = umItem(ROOT + "account/", "admin", "Кабинет администратора"); menu.append(admItem); }
      slot.append(menu);
    }
    if (state.admin) {
      adminPending().then(function (n) {
        if (n > 0 && btn.isConnected) {
          btn.append(el("span", { class: "head-badge", title: "Заявки на подтверждение страниц", text: String(n) }));
          var it = slot.querySelector(".um-item[href$='account/']");
          if (it) it.append(el("span", { class: "head-badge", text: String(n) }));
        }
      }, function () { });
    }
  }

  function note(container, text, kind) {
    var n = container.querySelector(".msg");
    if (!n) { n = el("p", { class: "msg", role: "status" }); container.append(n); }
    n.className = "msg" + (kind ? " msg-" + kind : "");
    n.textContent = text || "";
    n.hidden = !text;
  }
  function errText(e) {
    var c = e && e.code || "";
    if (c.indexOf("permission-denied") !== -1) return "Нет прав на это действие.";
    if (c.indexOf("unavailable") !== -1) return "Нет связи с сервисом. Попробуйте ещё раз.";
    return (e && e.message) || "Что-то пошло не так.";
  }

  /* ------------------------------------------------------------ страница номера: оценки и комментарии */
  /* Критерии оценки 1–5: ключ в базе, название, подсказка, короткое название для строки под комментарием */
  var RATE_DEFAULT = [
    ["idea", "Замысел", "идея, образы, история номера", "замысел"],
    ["comp", "Постановка", "что придумал постановщик: рисунок, переходы, ритм, музыка", "постановка"],
    ["perf", "Исполнение", "как выступили артисты: техника, синхронность, игра", "исполнение"],
    ["stage", "Сценическое воплощение", "свет, костюмы, видео, реквизит", "сцена"],
    ["overall", "Общее впечатление", "эмоции, атмосфера, вайб", "впечатление"]
  ];
  var RATE = RATE_DEFAULT;   // на странице направления вне сцены заменяется критериями из листа «Направления»
  var OFFSTAGE = false;
  var CTX = [["team", "Я участвовал(а) в концерте или в команде"], ["hall", "Я был(а) на концерте зрителем"], ["absent", "Меня не было на концерте, сужу по тому, что видел(а) со стороны"]];
  /* Вес общего впечатления в сумме: четыре критерия по 1, общее впечатление ×1,2. Каждая оценка по-прежнему от 1 до 5. */
  var OVERALL_W = 1.2;
  var TOTAL_MAX = 4 * 5 + 5 * OVERALL_W;   // 26
  /* ------------------------------------------------------------ состояния: пусто, загрузка, ошибка, нужен вход */
  function emptyState(title, text, action, icon) {
    return el("div", { class: "empty-state" },
      el("span", { class: "empty-icon", "aria-hidden": "true", text: icon || "○" }),
      el("p", { class: "empty-title", text: title }), text ? el("p", { class: "c-hint", text: text }) : null, action || null);
  }
  function loadingState(text) {
    return el("div", { class: "loading-state", role: "status", "aria-live": "polite" },
      el("span", { class: "spinner", "aria-hidden": "true" }), el("span", { text: text || "Загружаем…" }));
  }
  /* Скелетоны: держат место списка, пока данные грузятся (страница не «прыгает») */
  function skelRow(kind) {
    var row = el("div", { class: "skel-row" + (kind ? " skel-" + kind : "") });
    if (kind === "comment") row.append(el("span", { class: "skel-ava" }));
    var lines = el("span", { class: "skel-lines" });
    lines.append(el("span", { class: "skel-line skel-w40" }));
    lines.append(el("span", { class: "skel-line skel-w90" }));
    if (kind === "comment") lines.append(el("span", { class: "skel-line skel-w60" }));
    row.append(lines);
    return row;
  }
  function skeletonList(rows, kind) {
    var box = el("div", { class: "skeleton-list", role: "status", "aria-label": "Загружаем…" });
    for (var i = 0, n = rows || 3; i < n; i++) box.append(skelRow(kind));
    return box;
  }
  function setLoading(btn, on, label) {
    btn.disabled = !!on;
    btn.setAttribute("aria-busy", on ? "true" : "false");
    btn.textContent = on ? "Загружаем…" : (label || "Показать ещё");
  }
  /* Одна кнопка догрузки на все списки. Видимый текст один, aria-label уточняет, что именно подгружается. */
  function moreBtn(onClick, label) {
    var b = el("button", { type: "button", class: "btn btn-s btn-more", text: "Показать ещё", "aria-label": label || "Показать ещё" });
    b.addEventListener("click", function () {
      if (b.disabled) return;
      setLoading(b, true);
      Promise.resolve().then(onClick).catch(function (e) {
        setLoading(b, false);
        toast(errText(e));
      });
    });
    return el("div", { class: "c-more more-row" }, b);
  }
  function errorState(text, retry) {
    var offline = typeof navigator !== "undefined" && navigator.onLine === false;
    var box = el("div", { class: "error-state", role: "alert" }, el("span", { class: "empty-icon", "aria-hidden": "true", text: "!" }), el("p", { class: "empty-title", text: "Не получилось загрузить" }),
      el("p", { class: "c-hint", text: offline ? "Нет соединения с интернетом. Проверьте сеть и повторите." : text }));
    if (retry) {
      var b = el("button", { type: "button", class: "btn btn-s", text: "Повторить" });
      b.addEventListener("click", function () { setLoading(b, true, "Повторить"); retry(); });
      box.append(b);
    }
    return box;
  }
  function signInPrompt(title, text) {
    return el("div", { class: "login-card" }, el("span", { class: "empty-icon", "aria-hidden": "true", text: "→" }), el("p", { class: "empty-title", text: title }),
      el("p", { class: "c-hint", text: text || "Войдите через Google или по e-mail. Так мы знаем, кто пишет: можно оставлять комментарии и оценки, ставить лайки, собирать плейлисты и вести свою страницу. Читать каталог можно и без входа." }),
      el("button", { type: "button", class: "btn", text: "Войти", onclick: signIn }));
  }
  function fmtT(x) { var s = fmt1(x); return s.slice(-2) === ",0" ? s.slice(0, -2) : s; }
  var SORTS = [["old", "Сначала старые"], ["new", "Сначала новые"], ["top", "Популярные"]];
  function fmt1(x) { return (Math.round(x * 10) / 10).toFixed(1).replace(".", ","); }
  function plRate(n) {
    var m = n % 100, d = n % 10;
    return n + " " + (m > 10 && m < 20 ? "оценок" : d === 1 ? "оценка" : d > 1 && d < 5 ? "оценки" : "оценок");
  }

  /* Сумма пяти оценок: четыре критерия плюс общее впечатление ×1,2 (от 5,2 до 26). Считается только если поставлены все пять. */
  function ratingTotal(r, K) {
    K = K || RATE;
    var t = 0;
    for (var i = 0; i < K.length; i++) {
      var v = r && r[K[i][0]];
      if (!v) return null;
      t += K[i][0] === "overall" ? v * OVERALL_W : v;
    }
    return Math.round(t * 10) / 10;
  }
  function tipText(k, v) { return k[1] + ": " + v + " из 5" + (k[2] ? " (" + k[2] + ")" : ""); }
  function closeTips(except) { Array.prototype.forEach.call(document.querySelectorAll(".rt-chip.is-open,.rt-total.is-open"), function (n) { if (n !== except) n.classList.remove("is-open"); }); }
  document.addEventListener("click", function (e) { if (!e.target.closest || !e.target.closest(".rt-chip,.rt-total")) closeTips(); });
  /* Компактная строка оценки у комментария: сумма и пять цифр, подсказка по наведению или нажатию */
  function ratingNode(r, K) {
    K = K || RATE;
    var wrap = el("div", { class: "rt", role: "group", "aria-label": "Оценка" });
    var tot = ratingTotal(r, K);
    var toggle = function (ev) { var b = ev.currentTarget; closeTips(b); b.classList.toggle("is-open"); };
    if (tot !== null) wrap.append(el("button", { type: "button", class: "rt-total", "data-tip": "Сумма: четыре критерия и общее впечатление ×1,2. " + fmtT(tot) + " из " + TOTAL_MAX, "aria-label": "Сумма оценок: " + fmtT(tot) + " из " + TOTAL_MAX, onclick: toggle }, el("b", { text: fmtT(tot) }), "/" + TOTAL_MAX));
    K.forEach(function (k) {
      var v = r[k[0]];
      if (!v) return;
      wrap.append(el("button", { type: "button", class: "rt-chip v" + v + (k[0] === "overall" ? " vibe" : ""), "data-tip": tipText(k, v), "aria-label": tipText(k, v), onclick: toggle, text: String(v) }));
    });
    if (r.ctx === "absent") wrap.append(el("span", { class: "rt-ctx", text: "не был(а) на концерте" }));
    return wrap;
  }

  function initNumber() {
    var root = document.getElementById("comments");
    if (!root) return;
    var nid = root.dataset.number;
    var numNavOn = true;
    try { numNavOn = localStorage.getItem("sg:numNav") !== "0"; } catch (e) { }
    var pnNav = document.querySelector(".num-prev-next");
    if (pnNav && !numNavOn) pnNav.hidden = true;
    if (pnNav && numNavOn) {
      document.addEventListener("keydown", function (e) {
        if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
        if (e.ctrlKey || e.metaKey || e.altKey) return;
        if (e.target && (e.target.tagName === "INPUT" || e.target.tagName === "TEXTAREA" || e.target.isContentEditable)) return;
        var link = pnNav.querySelector(e.key === "ArrowLeft" ? ".pn-prev" : ".pn-next");
        if (link) { e.preventDefault(); location.href = link.href; }
      });
    }
    OFFSTAGE = !!root.dataset.offstage;
    RATE = RATE_DEFAULT;
    if (root.dataset.rate) {
      try { var pr = JSON.parse(root.dataset.rate); if (Array.isArray(pr) && pr.length === 5) RATE = pr; } catch (e) { }
    }
    var rateNote = root.dataset.rateNote || "";
    var directors = (root.dataset.directors || "").split(" ").filter(Boolean);
    var stage = document.getElementById("stage");
    var canSeek = !!(stage && stage.dataset.oid);
    var comments = [], loaded = false, replyTo = null, noteData = null, fail = "", justDone = null;
    var editing = {}, editSess = {}, editDraft = {};   // правка комментария: открыта сейчас / начата на этой странице (после обновления страницы сбрасывается) / несохранённый текст
    var EDIT_MIN = 15;                                  // сколько минут после отправки можно начать правку
    var myLikes = {}, openLikers = {};   // мои лайки на этой странице; комментарии с раскрытым списком лайкнувших
    var PHOTO_MAX = 3;                  // сколько ссылок на фото можно приложить к отзыву
    var photoInput = null;               // поле со ссылками на фото в форме отзыва
    var ratings = [], ratingBy = {}, firstTop = {};   // оценки зрителей этого номера; они же по аккаунтам; первый комментарий каждого автора (под ним показываем оценку)
    var sortMode = "old";
    try { var sv = store() && store().getItem("sg:sort"); if (sv === "new" || sv === "old" || sv === "top") sortMode = sv; } catch (e) { }
    var PAGE = 5;                 // сколько комментариев подгружаем за раз
    var commentsDone = false;     // «Показать ещё» больше нечего грузить
    var lastMs = 0;               // createdAt последнего загруженного комментария (для следующей страницы)
    /* Кэш комментариев зависит от активности номера: свежие отзывы — 30 минут,
       были в этом веке, но не на этой неделе — 6 часов, совсем тихие — сутки.
       Время последнего отзыва запоминаем сами при загрузке, поэтому лишних чтений нет. */
    var nAge = parseInt(root.dataset.age || "0", 10) || 0;
    function lastCommentKey() { return "sg:lastc:" + nid; }
    function markLastComment(list) {
      try {
        var st = store(); if (!st) return;
        var best = 0;
        (list || []).forEach(function (c) { var v = ms(c); if (v > best) best = v; });
        var prev = parseInt(st.getItem(lastCommentKey()) || "0", 10) || 0;
        if (!prev || (best && best - prev > 60000)) st.setItem(lastCommentKey(), String(best || prev || Date.now()));
      } catch (e) { }
    }
    function commentsTTL() {
      var t = 0;
      try { var st = store(); t = st ? parseInt(st.getItem(lastCommentKey()) || "0", 10) || 0 : 0; } catch (e) { }
      if (!t) return TTL.cmtDay;
      var age = Date.now() - t;
      return age < 86400e3 ? TTL.cmtFresh : age < 7 * 86400e3 ? TTL.cmtMid : TTL.cmtDay;
    }

    var sumBox = el("div", { class: "rate-sum", hidden: true });
    var sortBar = el("div", { class: "c-sort", hidden: true });
    var list = el("div", { class: "c-list" });
    var photosBox = el("section", { class: "c-photos", hidden: true });

    var form = el("div", { class: "c-form" });
    var moments = el("details", { class: "moments", open: true });
    var noteBox = document.getElementById("director-note");
    /* Порядок: оценка и поле комментария → итоги оценок → сами комментарии. */
    var commentsTitle = document.getElementById("cm-h");
    root.append(form, sumBox, moments, sortBar, list, photosBox);
    if (commentsTitle) root.insertBefore(commentsTitle, sortBar);

    function commentsKey() { return "comments:" + nid + (state.admin ? ":a" : state.user ? ":" + state.user.uid : ""); }
    function docToComment(d) { var x = d.data(); x.id = d.id; return x; }
    /* Первая страница или следующая. Порядок по createdAt, чтобы работала startAfter.
       «Популярные» (по лайкам) не пагинируется: грузим целиком, как раньше. */
    function commentsQuery(limit, afterMs) {
      var q = state.admin
        ? fb.f.query(fcol("comments"), fb.f.where("numberId", "==", nid))
        : fb.f.query(fcol("comments"), fb.f.where("numberId", "==", nid), fb.f.where("status", "==", "visible"));
      q = fb.f.query(q, fb.f.orderBy("createdAt", sortMode === "new" ? "desc" : "asc"));
      q = fb.f.query(q, fb.f.limit(limit));
      if (afterMs) q = fb.f.query(q, fb.f.startAfter(fb.f.Timestamp.fromMillis(afterMs)));
      return q;
    }
    function fetchPage(limit, afterMs) {
      return fb.f.getDocs(commentsQuery(limit, afterMs)).then(function (s) {
        var list = s.docs.map(docToComment);
        markLastComment(list);
        return { list: list, lastMs: list.length ? ms(list[list.length - 1]) : (afterMs || 0), all: false };
      }, function (e) {
        /* нет составного индекса (numberId+createdAt) — откатываемся к загрузке всех без сортировки */
        if (e && (e.code === "failed-precondition" || /index/i.test(String(e.message || "")))) {
          var q0 = state.admin
            ? fb.f.query(fcol("comments"), fb.f.where("numberId", "==", nid))
            : fb.f.query(fcol("comments"), fb.f.where("numberId", "==", nid), fb.f.where("status", "==", "visible"));
          return fb.f.getDocs(q0).then(function (s) { var all = s.docs.map(docToComment); markLastComment(all); return { list: all, lastMs: 0, all: true }; });
        }
        throw e;
      });
    }
    function loadComments(fresh) {
      comments = []; commentsDone = false; lastMs = 0;
      var key = commentsKey();
      var fetchFn;
      if (sortMode === "top") {
        var q0 = state.admin
          ? fb.f.query(fcol("comments"), fb.f.where("numberId", "==", nid))
          : fb.f.query(fcol("comments"), fb.f.where("numberId", "==", nid), fb.f.where("status", "==", "visible"));
        fetchFn = function () { return fb.f.getDocs(q0).then(function (s) { var all = s.docs.map(docToComment); markLastComment(all); return { list: all, lastMs: 0, all: true }; }); };
      } else {
        fetchFn = function () { return fetchPage(PAGE, 0); };
      }
      return cached(key, commentsTTL(), fresh, fetchFn).then(function (p) {
        comments = p.list || [];
        lastMs = p.lastMs || 0;
        commentsDone = p.all || comments.length < PAGE;
        loaded = true; fail = "";
        return Promise.all([loadAvatars(comments.map(function (c) { return c.uid; })), loadMyLikes(fresh), loadRatings(fresh)]);
      }, function (e) { loaded = true; fail = errText(e); });
    }
    /* «Показать ещё» — догружаем следующую страницу и дописываем кэш. */
    function loadMoreComments() {
      if (commentsDone || sortMode === "top") return Promise.resolve();
      return fetchPage(PAGE, lastMs).then(function (p) {
        var list = p.list || [];
        if (list.length) {
          comments = comments.concat(list);
          lastMs = p.lastMs || 0;
          commentsDone = p.all || list.length < PAGE;
          cput(commentsKey(), { list: comments, lastMs: lastMs });
          return Promise.all([loadAvatars(list.map(function (c) { return c.uid; })), loadRatings(true)]);
        }
        commentsDone = true;
        return null;
      });
    }
    /* Лайки читаются одним документом на аккаунт: likesByUser/{uid} = { ids: {id комментария: 1} }.
       Старые лайки ещё лежат в коллекции likes (по документу), поэтому при первом заходе
       без свёртки собираем их один раз и сохраняем — дальше только одно чтение. */
    function loadMyLikes(fresh) {
      myLikes = {};
      if (!state.user) return Promise.resolve();
      var uid = state.user.uid;
      return cached("likes:" + nid + ":" + uid, TTL.comments, fresh, function () {
        return fb.f.getDoc(fdoc("likesByUser/" + uid)).then(function (s) {
          if (s.exists()) return Object.keys((s.data() || {}).ids || {});
          return fb.f.getDocs(fb.f.query(fcol("likes"), fb.f.where("uid", "==", uid), fb.f.where("numberId", "==", nid))).then(function (q) {
            var ids = q.docs.map(function (d) { return d.data().commentId; }).filter(Boolean);
            if (ids.length) {
              var map = {};
              ids.forEach(function (id) { map[id] = 1; });
              fb.f.setDoc(fdoc("likesByUser/" + uid), { ids: map, updatedAt: fb.f.serverTimestamp() }, { merge: true }).catch(function () { });
            }
            return ids;
          });
        });
      }).then(function (ids) { (ids || []).forEach(function (id) { myLikes[id] = true; }); }, function () { });
    }
    /* Оценки: по одному документу на человека и номер (ratings/номер_аккаунт).
       Итоги номера лежат одним документом rateAgg/номер: читаем его (одно чтение), а сами оценки берём только у авторов
       комментариев на странице и мою. Если сводки ещё нет (номер без оценок), полный список оценок не читаем. */
    var agg = null;
    function ratingFrom(d) {
      var x = d.data(), o = { uid: x.uid };
      if (x.ctx) o.ctx = x.ctx;
      RATE.forEach(function (r) { if (typeof x[r[0]] === "number") o[r[0]] = x[r[0]]; });
      return o;
    }
    function ratingsOf(uids) {
      var ids = [], seen = {};
      uids.forEach(function (u) { if (u && !seen[u]) { seen[u] = 1; ids.push(nid + "_" + u); } });
      var jobs = [];
      for (var i = 0; i < ids.length; i += 30) {
        jobs.push(fb.f.getDocs(fb.f.query(fcol("ratings"), fb.f.where(fb.f.documentId(), "in", ids.slice(i, i + 30)))).then(function (s) { return s.docs.map(ratingFrom); }));
      }
      return Promise.all(jobs).then(function (parts) { return [].concat.apply([], parts); });
    }
    function loadRatings(fresh) {
      var me = state.user ? state.user.uid : "";
      return cached("ragg:" + nid, TTL.comments, fresh, function () {
        return fb.f.getDoc(fdoc("rateAgg/" + nid)).then(function (s) { return s.exists() ? s.data() : null; });
      }).then(function (a) { agg = a || null; }, function () { agg = null; }).then(function () {
        if (!agg) return [];
        var who = comments.map(function (c) { return c.uid; }); if (me) who.push(me);
        return cached("ratings:" + nid + ":" + me, TTL.comments, fresh, function () { return ratingsOf(who); });
      }).then(function (arr) {
        ratings = arr || []; ratingBy = {};
        ratings.forEach(function (r) { ratingBy[r.uid] = r; });
      }, function () { ratings = []; ratingBy = {}; });
    }
    function dropComments() { cdrop("comments:" + nid); cdrop("likes:" + nid); cdrop("ratings:" + nid); cdrop("ragg:" + nid); cdrop("hot:"); cdrop("user:ccount:"); cdrop("user:comments3:"); }
    function likesLabel(n) {
      var m = n % 100, d = n % 10;
      return n + " " + (m > 10 && m < 20 ? "лайков" : d === 1 ? "лайк" : d > 1 && d < 5 ? "лайка" : "лайков");
    }
    function toggleLike(c) {
      if (!state.user) { toast("Войдите, чтобы ставить лайки."); return Promise.resolve(); }
      var uid = state.user.uid, on = !myLikes[c.id], b = fb.f.writeBatch(fb.db), ref = fdoc("likes/" + c.id + "_" + uid), cref = fdoc("comments/" + c.id), mine = fdoc("likesByUser/" + uid);
      return (on ? readUsage("d") : Promise.resolve({})).then(function (cur) {
        if (on && (cur.likes || 0) >= LIM.likes) throw new Error("Лимит: " + LIM.likes + " лайков в день. Продолжить можно завтра.");
        if (on) {
          var addMap = {}; addMap[c.id] = 1;
          b.set(ref, { commentId: c.id, numberId: nid, uid: uid, userName: myName(), createdAt: fb.f.serverTimestamp() });
          b.update(cref, { likeCount: fb.f.increment(1) });
          b.set(mine, { ids: addMap, updatedAt: fb.f.serverTimestamp() }, { merge: true });
          bumpUsage(b, "d", cur, "likes");
        } else {
          var delMap = {}; delMap[c.id] = fb.f.deleteField();
          b.delete(ref);
          b.update(cref, { likeCount: fb.f.increment(-1) });
          b.set(mine, { ids: delMap, updatedAt: fb.f.serverTimestamp() }, { merge: true });
        }
        return b.commit();
      }).then(function () {
        myLikes[c.id] = on;
        c.likeCount = Math.max(0, (c.likeCount || 0) + (on ? 1 : -1));
        dropComments(); cdrop("likers:" + c.id);
        drawList();
      }, function (e) { toast(errText(e)); });
    }
    /* список лайкнувших: один запрос, только после раскрытия */
    function likersBox(c) {
      var box = el("div", { class: "like-list" });
      function fill() {
        clear(box).append(loadingState("Загружаем лайки…"));
        cached("likers:" + c.id, TTL.likers, false, function () {
          return fb.f.getDocs(fb.f.query(fcol("likes"), fb.f.where("commentId", "==", c.id), fb.f.limit(200))).then(function (s) {
            return s.docs.map(function (d) { var x = d.data(); return { uid: x.uid, userName: x.userName, createdAt: x.createdAt }; });
          });
        }).then(function (arr) {
          arr.sort(function (a, b) { return ms(a) - ms(b); });
          return loadAvatars(arr.map(function (a) { return a.uid; })).then(function () { return arr; });
        }).then(function (arr) {
          clear(box);
          if (!arr.length) { box.append(el("p", { class: "c-hint", text: "Лайков пока нет." })); return; }
          arr.forEach(function (a) {
            box.append(el("a", { class: "c-who", href: ROOT + "u/?id=" + encodeURIComponent(a.uid), title: "Страница пользователя" },
              avatarNode(a.uid, a.userName, "xs"), el("span", { text: a.userName || "Без имени" })));
          });
        }, function (e) { clear(box).append(errorState(errText(e), fill)); });
      }
      fill();
      return box;
    }
    /* комментарий удаляется вместе со своими лайками одним пакетом */
    function deleteComment(c) {
      return fb.f.getDocs(fb.f.query(fcol("likes"), fb.f.where("commentId", "==", c.id), fb.f.limit(450))).then(function (s) {
        return (c.status === "visible" ? readBuzz(nid) : Promise.resolve(null)).then(function (buz) {
          var run = function (withBuzz) {
            var b = fb.f.writeBatch(fb.db);
            s.forEach(function (d) { b.delete(d.ref); });
            b.delete(fdoc("comments/" + c.id));
            if (withBuzz && buz) buzzSet(b, nid, buz, -1, ms(c), c.id);
            return b.commit().catch(function (e) { if (withBuzz && buz && isDenied(e)) return run(false); throw e; });
          };
          return run(true);
        });
      }).then(function () { cdrop("likers:" + c.id); cdrop("photos:" + nid); });
    }
    /* скрыть или показать комментарий (администратор); счётчик обсуждаемого меняется вместе с ним */
    function toggleHidden(c) {
      var show = c.status === "hidden", upd = { status: show ? "visible" : "hidden" };
      return readBuzz(nid).then(function (buz) {
        var b = fb.f.writeBatch(fb.db);
        b.update(fdoc("comments/" + c.id), upd);
        if (buz) buzzSet(b, nid, buz, show ? 1 : -1, ms(c), null);
        return b.commit().catch(function (e) {
          if (buz && isDenied(e)) return fb.f.updateDoc(fdoc("comments/" + c.id), upd);
          throw e;
        });
      }).then(function () { cdrop("photos:" + nid); });
    }
    function ms(c) { return c.createdAt && c.createdAt.toMillis ? c.createdAt.toMillis() : Date.now(); }
    function when(c) {
      if (!c.createdAt || !c.createdAt.toDate) return "только что";
      return c.createdAt.toDate().toLocaleString("ru-RU", { day: "numeric", month: "long", year: "numeric", hour: "2-digit", minute: "2-digit" });
    }

    /* Страница, от имени которой пишется комментарий: подтверждённая страница автора (постановщика этого номера — в первую очередь) */
    function myPersonForComment() { return myDirectorPerson() || approvedPids()[0] || null; }
    function myDirectorPerson() {
      var ids = Object.keys(state.claims).filter(function (p) { return state.claims[p].status === "approved" && directors.indexOf(p) !== -1; });
      return ids[0] || null;
    }

    function drawMoments() {
      clear(moments);
      var items = [];
      comments.forEach(function (c) {
        if (c.status !== "visible") return;
        tcList(c.text).forEach(function (t) { items.push({ sec: t.sec, label: t.label, c: c }); });
      });
      if (noteData) tcList(noteData.text).forEach(function (t) { items.push({ sec: t.sec, label: t.label, c: null }); });
      moments.hidden = items.length === 0;
      if (!items.length) return;
      items.sort(function (a, b) { return a.sec - b.sec; });
      moments.append(el("summary", { text: "Моменты, о которых пишут (" + items.length + ")" }));
      // один человек: все его моменты рядом, по времени
      var groups = [], byKey = {};
      items.forEach(function (it) {
        var key = it.c ? "u:" + it.c.uid : "note";
        if (!byKey[key]) { byKey[key] = { c: it.c, items: [] }; groups.push(byKey[key]); }
        byKey[key].items.push(it);
      });
      groups.sort(function (a, b) { return a.items[0].sec - b.items[0].sec; });
      var ul = el("ul", { class: "moment-list" });
      groups.forEach(function (g) {
        var line = el("span", { class: "who" });
        var seen = {};
        g.items.forEach(function (it) {
          if (seen[it.sec]) return;
          seen[it.sec] = true;
          line.append(canSeek ? el("button", { type: "button", class: "tc", "data-t": it.sec, text: it.label }) : el("span", { class: "tc", text: it.label }));
        });
        ul.append(el("li", null, line,
          g.c ? el("a", { href: "#c-" + g.items[0].c.id, text: " " + g.c.authorName }) : el("span", { text: " слово постановщика" })));
      });
      moments.append(ul);
    }

    function canEdit(c) {
      if (!state.user || c.uid !== state.user.uid || c.status === "hidden") return false;
      return !!editSess[c.id] || Date.now() - ms(c) < EDIT_MIN * 60e3;
    }
    /* Первая правка записывает «окно» (editUntil) — оно нужно правилам базы, чтобы пустить сохранение и после 15 минут.
       Кнопка «Править» после обновления страницы пропадает, когда 15 минут уже прошли. */
    function startEdit(c) {
      if (editSess[c.id]) { editing[c.id] = true; drawList(); return; }
      fb.f.updateDoc(fdoc("comments/" + c.id), { editUntil: new Date(Date.now() + 5 * 3600e3) }).then(function () {
        editSess[c.id] = true; editing[c.id] = true; drawList();
      }, function (e) { toast(errText(e)); });
    }
    function editBox(c) {
      var ta = el("textarea", { class: "c-input", rows: "3", maxlength: "2000", "aria-label": "Текст комментария" });
      ta.value = editDraft[c.id] != null ? editDraft[c.id] : c.text;
      ta.addEventListener("input", function () { editDraft[c.id] = ta.value; });
      var msg = el("p", { class: "msg msg-err", hidden: true });
      var save = el("button", { type: "button", class: "btn btn-s", text: "Сохранить" });
      var fail = function (t) { msg.textContent = t; msg.hidden = false; };
      save.addEventListener("click", function () {
        var t = ta.value.trim();
        if (!t) { fail("Комментарий не может быть пустым. Чтобы убрать его, нажмите «Удалить»."); return; }
        var bad = findProfanity(t);
        if (bad) { fail("Мат не проходит: слово «" + bad + "». Уберите его и сохраните снова."); return; }
        if (t === c.text) { editing[c.id] = false; delete editDraft[c.id]; drawList(); return; }
        save.disabled = true;
        fb.f.updateDoc(fdoc("comments/" + c.id), { text: t, editedAt: fb.f.serverTimestamp() }).then(function () {
          editing[c.id] = false; delete editDraft[c.id]; dropComments(); return loadComments(true);
        }).then(draw, function (e) { save.disabled = false; fail(errText(e)); });
      });
      return el("div", { class: "c-edit" }, ta, msg, el("div", { class: "c-row" }, save,
        el("button", { type: "button", class: "linkbtn", text: "Отмена", onclick: function () { editing[c.id] = false; delete editDraft[c.id]; drawList(); } })));
    }
    /* ---- фото к отзывам (ссылками) -----------------------------------------
       Фото не загружаем файлом: в отзыве сохраняем ссылки. Каждая ссылка —
       отдельный документ commentPhotos/{id комментария}_{номер ссылки}, чтобы
       сам комментарий оставался лёгким. Галерея внизу страницы номера читает
       до 30 последних ссылок и показывает 12. */
    function photoUrlList() {
      var raw = photoInput ? String(photoInput.value || "") : "";
      var list = raw.split(/[\s,;]+/).filter(function (s) { return !!s; });
      return list.slice(0, PHOTO_MAX);
    }
    /* Одно окно просмотра на весь сайт (app.js): картинки, счётчик, стрелки. */
    function openPhoto(items, index, opts) {
      if (!items || !items.length) return;
      if (window.SGPhoto) window.SGPhoto.open(items, index || 0, opts || {});
      else window.open(items[index || 0].url, "_blank", "noopener");
    }
    function openLightbox(src) { if (src) openPhoto([{ url: src }], 0, {}); }
    /* Фото номера: клик по плитке сразу открывает снимок, между снимками можно листать */
    var numPhotoEls = Array.prototype.slice.call(document.querySelectorAll(".num-photo"));
    var numPhotoItems = numPhotoEls.map(function (b) { return { url: b.dataset.src, alt: "Фото номера" }; });
    numPhotoEls.forEach(function (b, idx) {
      b.addEventListener("click", function () { openPhoto(numPhotoItems, idx, {}); });
    });
    function drawPhotos() {
      clear(photosBox);
      var arr = [];
      comments.forEach(function (c) {
        if (c.status === "hidden" || !c.photos || !c.photos.length) return;
        c.photos.forEach(function (u) { if (arr.length < 12) arr.push({ url: u, author: fullName(c.authorName, c.authorPersonId) }); });
      });
      photosBox.hidden = !arr.length;
      if (!arr.length) return;
      photosBox.append(
        el("h2", { class: "c-photos-h", text: "Фото зрителей" }),
        el("p", { class: "c-photos-sub", text: arr.length + " " + plural(arr.length, "снимок", "снимка", "снимков") + " к отзывам об этом номере" }));
      var grid = el("div", { class: "c-photos-grid" });
      arr.forEach(function (p, idx) {
        grid.append(el("button", { type: "button", class: "c-photo", title: p.author ? "Фото: " + p.author : "Открыть фото", "aria-label": "Открыть фото", onclick: function () { openPhoto(arr, idx, { author: true }); } },
          el("img", { src: p.url, alt: "Фото зрителя", loading: "lazy", decoding: "async", onerror: function () { if (this.parentNode) this.parentNode.hidden = true; } }),
          p.author ? el("span", { class: "c-photo-by", text: p.author }) : null));
      });
      var prev = el("button", { type: "button", class: "c-car-prev", "aria-label": "Предыдущие фото", text: "‹", hidden: true, onclick: function () { step(-1); } });
      var next = el("button", { type: "button", class: "c-car-next", "aria-label": "Следующие фото", text: "›", hidden: true, onclick: function () { step(1); } });
      function step(dir) {
        var card = grid.querySelector(".c-photo");
        var w = card ? card.getBoundingClientRect().width + 12 : 240;
        grid.scrollBy({ left: dir * w * 2, behavior: "smooth" });
      }
      function syncArrows() {
        var over = grid.scrollWidth > grid.clientWidth + 4;
        prev.hidden = next.hidden = !over;
        if (!over) return;
        prev.disabled = grid.scrollLeft < 4;
        next.disabled = grid.scrollLeft + grid.clientWidth >= grid.scrollWidth - 4;
      }
      grid.addEventListener("scroll", syncArrows, { passive: true });
      window.addEventListener("resize", syncArrows);
      setTimeout(syncArrows, 60);
      photosBox.append(el("div", { class: "c-carousel" }, prev, grid, next));
    }

    function imgsNode(c) {
      var urls = (c.photos || []).filter(function (u) { return typeof u === "string" && u.indexOf("http") === 0; });
      if (!urls.length || c.status === "hidden") return null;
      var wrap = el("div", { class: "c-imgs" });
      var photoItems = urls.map(function (u) { return { url: u, alt: "Фото к отзыву" }; });
      urls.forEach(function (u, idx) {
        var img = el("img", { src: u, alt: "Фото к отзыву", loading: "lazy", decoding: "async", onerror: function () { if (img.parentNode) img.parentNode.hidden = true; } });
        wrap.append(el("button", { type: "button", class: "c-img", onclick: function () { openPhoto(photoItems, idx, {}); } }, img));
      });
      return wrap;
    }
    /* Пожаловаться на комментарий: кебаб -> причины -> reports/{autoId} */
    function closeReportMenu() {
      var ws = document.querySelectorAll(".c-kebab-wrap.is-open");
      for (var i = 0; i < ws.length; i++) {
        ws[i].classList.remove("is-open");
        var mm = ws[i].querySelector(".c-menu");
        if (mm) mm.hidden = true;
      }
    }
    document.addEventListener("click", function (e) {
      if (!e.target.closest || !e.target.closest(".c-kebab-wrap")) closeReportMenu();
    });
    document.addEventListener("keydown", function (e) {
      if (e.key !== "Escape") return;
      closeReportMenu();
      var d0 = document.getElementById("rep-dlg");
      if (d0) d0.remove();
    });
    function openReportDialog(c) {
      closeReportMenu();
      var reasons = [["spam", "Спам или реклама"], ["abuse", "Оскорбления или травля"], ["ads", "Реклама и ссылки"], ["other", "Другое"]];
      var cur = "spam";
      var old = document.getElementById("rep-dlg");
      if (old) old.remove();
      var dlg = el("div", { class: "rep-dlg", id: "rep-dlg", role: "dialog", "aria-modal": "true", "aria-labelledby": "rep-t" });
      var card = el("div", { class: "rep-card" },
        el("p", { class: "rep-t", id: "rep-t", text: "Что не так с комментарием?" }),
        el("p", { class: "rep-sub", text: "Жалоба уйдёт модератору. Автор не увидит, кто её отправил." }));
      reasons.forEach(function (r) {
        var inp = el("input", { type: "radio", name: "rep-reason", value: r[0], checked: r[0] === cur });
        inp.addEventListener("change", function () { cur = r[0]; });
        card.append(el("label", { class: "rep-reason" }, inp, el("span", { text: r[1] })));
      });
      var btn = el("button", { type: "button", class: "btn", text: "Отправить жалобу" });
      var cancel = el("button", { type: "button", class: "btn btn-ghost", text: "Отмена" });
      cancel.addEventListener("click", function () { dlg.remove(); });
      dlg.addEventListener("click", function (e) { if (e.target === dlg) dlg.remove(); });
      btn.addEventListener("click", function () {
        if (!state.user) { dlg.remove(); signIn(); return; }
        btn.disabled = true;
        fb.f.addDoc(fcol("reports"), { commentId: c.id, numberId: nid, uid: state.user.uid, reason: cur, createdAt: fb.f.serverTimestamp(), status: "new" })
          .then(function () { dlg.remove(); toast("Спасибо, жалоба отправлена модератору."); },
            function (e) {
              btn.disabled = false;
              toast(isDenied(e) ? "Нет прав на жалобу: скорее всего, в базе ещё не опубликованы обновлённые правила." : errText(e));
            });
      });
      card.append(el("div", { class: "rep-actions" }, btn, cancel));
      dlg.append(card);
      document.body.append(dlg);
    }
    function reportKebab(c) {
      var menu = el("div", { class: "c-menu", hidden: true },
        el("button", { type: "button", class: "c-menu-item", text: "Пожаловаться", onclick: function () { openReportDialog(c); } }));
      var btn = el("button", { type: "button", class: "c-kebab", "aria-label": "Действия с комментарием", "aria-haspopup": "menu", text: "⋯" });
      var wrap = el("span", { class: "c-kebab-wrap" }, btn, menu);
      btn.addEventListener("click", function (e) {
        e.stopPropagation();
        var open = !menu.hidden;
        closeReportMenu();
        if (!open) { menu.hidden = false; wrap.classList.add("is-open"); }
      });
      return wrap;
    }
    function commentNode(c, isReply) {
      var isDir = c.authorPersonId && directors.indexOf(c.authorPersonId) !== -1;
      var mine = state.user && c.uid === state.user.uid;
      var head = el("p", { class: "c-head" },
        el("a", { class: "c-who", href: c.authorPersonId ? ROOT + "p/" + c.authorPersonId + "/" : ROOT + "u/?id=" + encodeURIComponent(c.uid), title: "Страница автора" },
          avatarNode(c.uid, c.authorName, "xs"), el("strong", { text: fullName(c.authorName, c.authorPersonId) })),
        isDir && el("span", { class: "badge", text: "Постановщик" }),
        c.status === "hidden" && el("span", { class: "badge badge-off", text: "Скрыт" }),
        el("a", { class: "c-date", href: "#c-" + c.id, text: when(c) }),
        c.editedAt && el("span", { class: "c-date", text: "изменён" }));
      var actions = el("p", { class: "c-actions" });
      var n = c.likeCount || 0, liked = !!myLikes[c.id];
      if (c.status !== "hidden") actions.append(el("button", { type: "button", class: "like-btn" + (liked ? " is-on" : ""), "aria-pressed": liked ? "true" : "false",
        "aria-label": liked ? "Убрать лайк" : "Поставить лайк", title: liked ? "Убрать лайк" : "Нравится", onclick: function () { toggleLike(c); } },
        el("span", { "aria-hidden": "true", text: "♥" })));
      if (n > 0) actions.append(el("button", { type: "button", class: "linkbtn like-count", "aria-expanded": openLikers[c.id] ? "true" : "false", text: likesLabel(n),
        onclick: function () { openLikers[c.id] = !openLikers[c.id]; drawList(); } }));
      if (!isReply && state.user) actions.append(el("button", { type: "button", class: "linkbtn", text: "Ответить", onclick: function () { replyTo = c; drawForm(); form.scrollIntoView({ block: "center" }); } }));
      if (state.admin) actions.append(el("button", { type: "button", class: "linkbtn", text: c.status === "hidden" ? "Показать" : "Скрыть", onclick: function () { act(toggleHidden(c)); } }));
      if (canEdit(c) && !editing[c.id]) actions.append(el("button", { type: "button", class: "linkbtn", text: "Править", onclick: function () { startEdit(c); } }));
      if (mine || state.admin) actions.append(el("button", { type: "button", class: "linkbtn", text: "Удалить", onclick: function () { if (confirm("Удалить комментарий насовсем?")) act(deleteComment(c)); } }));
      if (state.user && c.uid !== state.user.uid && c.status !== "hidden") actions.append(reportKebab(c));
      var rt = !isReply && firstTop[c.uid] === c.id && ratingBy[c.uid], rline = rt ? ratingNode(rt) : null;
      return el("article", { class: "comment" + (isReply ? " reply" : "") + (c.status === "hidden" ? " is-hidden" : "") + (justDone && justDone.cid === c.id ? " is-new" : ""), id: "c-" + c.id, tabindex: justDone && justDone.cid === c.id ? "-1" : null },
        head, editing[c.id] ? editBox(c) : el("p", { class: "c-text" }, richText(c.text, canSeek)), imgsNode(c), rline, actions, n > 0 && openLikers[c.id] ? likersBox(c) : null);
    }
    function act(p) { return p.then(function () { dropComments(); return loadComments(true); }).then(draw, function (e) { toast(errText(e)); }); }

    /* Сводка: средняя сумма крупно, пять средних полосками (четыре критерия и общее впечатление) */
    function drawSummary() {
      clear(sumBox);
      var sum = {}, cnt = {}, tsum = 0, tcnt = 0, absentN = 0, nAll = 0;
      if (agg) {
        /* итоги из одного документа rateAgg: в нём все оценки полные (пять из пяти) */
        nAll = Math.max(0, agg.n || 0);
        if (!nAll) { sumBox.hidden = true; root.classList.add("no-ratings"); return; }
        absentN = Math.max(0, agg.absent || 0);
        RATE.forEach(function (k) {
          sum[k[0]] = Math.max(0, agg[k[0]] || 0); cnt[k[0]] = nAll;
          tsum += sum[k[0]] * (k[0] === "overall" ? OVERALL_W : 1);
        });
        tcnt = nAll;
      } else {
        if (!ratings.length) { sumBox.hidden = true; root.classList.add("no-ratings"); return; }
        nAll = ratings.length;
        ratings.forEach(function (r) {
          if (r.ctx === "absent") absentN++;
          RATE.forEach(function (k) { if (r[k[0]]) { sum[k[0]] = (sum[k[0]] || 0) + r[k[0]]; cnt[k[0]] = (cnt[k[0]] || 0) + 1; } });
          var t = ratingTotal(r); if (t !== null) { tsum += t; tcnt++; }
        });
      }
      var bars = el("ul", { class: "rate-bars" });
      RATE.forEach(function (k) {
        var v = cnt[k[0]] ? sum[k[0]] / cnt[k[0]] : null;
        bars.append(el("li", { class: k[0] === "overall" ? "vibe" : null, title: k[2] ? k[1] + ": " + k[2] : k[1] },
          el("span", { class: "rate-bar-name", text: k[1] }),
          el("span", { class: "rate-bar", role: "img", "aria-label": v === null ? "нет оценок" : fmt1(v) + " из 5" }, el("i", { style: "width:" + (v === null ? 0 : Math.round(v / 5 * 100)) + "%" })),
          el("span", { class: "rate-bar-val", text: v === null ? "–" : fmt1(v) })));
      });
      sumBox.append(el("h3", { text: OFFSTAGE ? "Оценки" : "Оценки зрителей" }),
        el("div", { class: "rate-sum-grid" },
          tcnt ? el("p", { class: "rate-big" }, el("strong", { text: fmtT(tsum / tcnt) }), el("span", { text: " из " + TOTAL_MAX }),
            el("small", { text: "средняя сумма, " + plRate(tcnt) })) : el("p", { class: "rate-big" }, el("small", { text: plRate(nAll) + ", полных нет" })),
          bars),
        OFFSTAGE && absentN ? el("p", { class: "rate-ctx-note", text: "Не были на концерте: " + absentN + " из " + nAll }) : "");
      sumBox.hidden = false;
      root.classList.remove("no-ratings");
    }
    function drawSort(topCount) {
      clear(sortBar);
      sortBar.hidden = topCount < 2;
      if (topCount < 2) return;
      sortBar.append(el("span", { class: "c-sort-label", text: "Порядок:" }));
      SORTS.forEach(function (s) {
        sortBar.append(el("button", { type: "button", class: "chip", "aria-pressed": sortMode === s[0] ? "true" : "false", text: s[1],
          onclick: function () {
            sortMode = s[0];
            try { store() && store().setItem("sg:sort", sortMode); } catch (e) { }
            dropComments();
            loadComments(true).then(draw);
          } }));
      });
    }
    function cmpFor(mode) {
      if (mode === "new") return function (a, b) { return ms(b) - ms(a); };
      if (mode === "top") return function (a, b) { return (b.likeCount || 0) - (a.likeCount || 0) || ms(a) - ms(b); };
      return function (a, b) { return ms(a) - ms(b); };
    }

    function drawList() {
      clear(list);
      if (!loaded) { sortBar.hidden = true; list.append(skeletonList(3, "comment")); return; }
      if (fail) {
        sortBar.hidden = true;
        var needLogin = /permission|insufficient|denied/i.test(fail);
        list.append(errorState(
          needLogin ? "Комментарии временно недоступны: опубликуйте актуальные правила базы." : "Не удалось загрузить комментарии. Проверьте соединение и попробуйте снова.",
          function () { loadComments(true).then(draw); }));
        if (!drawList.onlineBound) {
          drawList.onlineBound = true;
          window.addEventListener("online", function () {
            if (fail) { fail = ""; loadComments(true).then(draw); }
          });
        }
        return;
      }
      var top = comments.filter(function (c) { return !c.parentId; });
      var byParent = {};
      comments.forEach(function (c) { if (c.parentId) (byParent[c.parentId] = byParent[c.parentId] || []).push(c); });
      var ids = {}; comments.forEach(function (c) { ids[c.id] = 1; });
      comments.forEach(function (c) { if (c.parentId && !ids[c.parentId]) top.push(c); }); // ответ на удалённый
      firstTop = {};
      top.slice().sort(function (a, b) { return ms(a) - ms(b); }).forEach(function (c) { if (!firstTop[c.uid]) firstTop[c.uid] = c.id; });
      top.sort(cmpFor(sortMode));
      drawSort(top.length);
      if (!top.length) {
        list.append(emptyState("Пока нет комментариев", "Напишите первым: что запомнилось в номере, что понравилось, кому спасибо.",
          el("button", { type: "button", class: "btn btn-s", text: state.user ? "Написать первым" : "Войти и написать", onclick: function () {
            var ta = form.querySelector("textarea");
            if (ta) { ta.focus(); form.scrollIntoView({ block: "center", behavior: "smooth" }); } else signIn();
          } }), "✎"));
        return;
      }
      top.forEach(function (c) {
        list.append(commentNode(c, false));
        (byParent[c.id] || []).forEach(function (r) { list.append(commentNode(r, true)); });
      });
      if (!commentsDone) list.append(moreBtn(function () { return loadMoreComments().then(draw); }, "Показать ещё комментарии"));
    }

    /* Итог после отправки: крупная сумма и «Спасибо», исчезает через 20 секунд */
    function thanksNode() {
      var d = justDone;
      if (!d || Date.now() - d.t > 20000) return null;
      var n = el("div", { class: "rate-thanks", role: "status" });
      if (d.rate) {
        n.append(el("p", { class: "rate-thanks-big" }, el("b", { text: d.tot !== null ? fmtT(d.tot) : "✓" }), d.tot !== null ? el("span", { text: " из " + TOTAL_MAX }) : null),
          el("p", { class: "empty-title", text: "Спасибо, оценка учтена" }),
          el("p", { class: "c-hint", text: (d.text ? "Комментарий опубликован. " : "") + "Оценку можно изменить в любой момент: откройте блок «Ваша оценка»." }));
      } else if (d.clear) {
        n.append(el("p", { class: "empty-title", text: "Оценка убрана" }), el("p", { class: "c-hint", text: d.text ? "Комментарий опубликован." : "Поставить новую можно в любой момент." }));
      } else {
        n.append(el("p", { class: "empty-title", text: "Комментарий опубликован" }));
      }
      setTimeout(function () { if (n.parentNode) n.remove(); }, Math.max(1000, 20000 - (Date.now() - d.t)));
      return n;
    }

    /* Форма: необязательные оценки (ползунки, выпадающий блок), потом комментарий */
    function drawForm() {
      clear(form);
      if (!state.ready) return;
      if (!state.user) {
        form.append(el("h2", { class: "rate-title", text: "Оценить номер" }),
          signInPrompt("Хотите оценить номер или написать комментарий?"));
        return;
      }
      var uid = state.user.uid;
      var thanks = thanksNode();
      if (thanks) form.append(thanks);
      var prev = ratingBy[uid] || null;                // уже сохранённая оценка этого человека
      var draft = {}; RATE.forEach(function (k) { if (prev && prev[k[0]]) draft[k[0]] = prev[k[0]]; });
      var cleared = false;                              // человек нажал «Убрать оценку»
      var ctxv = (prev && prev.ctx) || "";              // откуда человек знает работу направления (только вне сцены)

      var ta = el("textarea", { class: "c-input", rows: "3", maxlength: "2000", placeholder: canSeek ? "Ваш комментарий. Время вида 1:23:45 станет ссылкой на этот момент записи." : "Ваш комментарий", "aria-label": "Комментарий" });
      var send = el("button", { type: "submit", class: "btn", text: "Отправить" });

      /* Черновик комментария: текст хранится в браузере (не в базе) и переживает уход со страницы.
         Ключ привязан к номеру и к тому, ответ это или обычный комментарий. После отправки черновик стирается. */
      var draftKey = "draft:" + nid + (replyTo ? ":re:" + replyTo.id : "");
      (function () {
        try {
          var st = store(); if (!st) return;
          var saved = st.getItem(draftKey);
          if (saved && !ta.value) { ta.value = saved; toast("Черновик восстановлен — текст сохранился на этом устройстве."); }
        } catch (e) { }
      })();
      var draftTimer = 0;
      function saveDraft() {
        clearTimeout(draftTimer);
        draftTimer = setTimeout(function () {
          try {
            var st = store(); if (!st) return;
            if (ta.value.trim()) st.setItem(draftKey, ta.value); else st.removeItem(draftKey);
          } catch (e) { }
        }, 400);
      }
      function clearDraft() {
        clearTimeout(draftTimer);
        try { var st = store(); if (st) st.removeItem(draftKey); } catch (e) { }
      }

      function setCount() { return Object.keys(draft).length; }
      function same() { return RATE.every(function (k) { return (draft[k[0]] || 0) === ((prev && prev[k[0]]) || 0); }) && (!OFFSTAGE || ctxv === ((prev && prev.ctx) || "")); }
      function rateChanged() { return !same(); }
      function syncSend() {
        var hasText = !!ta.value.trim(), rc = rateChanged() && setCount() > 0;
        send.textContent = hasText ? (rc ? "Отправить с оценкой" : "Отправить") : (rc ? "Сохранить оценку" : (cleared ? "Убрать оценку" : "Отправить"));
      }

      var rateBox = null, rateTitle = null;
      if (!replyTo) {
        rateTitle = el("h2", { class: "rate-title", text: "Оценить номер" });
        var sumLine = el("span", { class: "rate-state" }), totalLine = el("p", { class: "rate-total" });
        var painters = [];
        var showState = function () {
          var n = setCount(), tot = ratingTotal(draft);
          sumLine.textContent = cleared ? "оценку уберём" : prev && same() && tot !== null ? "сохранена" : n ? "выбрано " + n + " из " + RATE.length : "необязательно";
          totalLine.textContent = tot !== null ? "Сумма: " + fmtT(tot) + " из " + TOTAL_MAX + " (общее впечатление считается с множителем 1,2)" : "Сумма появится, когда поставите все пять оценок";
          totalLine.classList.toggle("is-full", tot !== null);
        };
        var sliderRow = function (k) {
          var out = el("span", { class: "rate-val", "aria-hidden": "true", text: "–" });
          var inp = el("input", { type: "range", class: "rate-range", min: "1", max: "5", step: "1", value: String(draft[k[0]] || 3), "aria-label": k[1] + (k[2] ? " (" + k[2] + ")" : "") + ", от 1 до 5" });
          var paint = function () {
            var v = draft[k[0]];
            inp.classList.toggle("is-unset", !v);
            inp.style.setProperty("--p", v ? ((v - 1) / 4 * 100) + "%" : "0%");
            out.textContent = v ? String(v) : "–";
            inp.setAttribute("aria-valuetext", v ? v + " из 5" : "не выбрано");
          };
          var take = function () { draft[k[0]] = Number(inp.value); cleared = false; paint(); showState(); syncSend(); };
          inp.addEventListener("input", take);
          inp.addEventListener("pointerup", take);     // нажать на среднюю тройку без сдвига тоже считается выбором
          painters.push(function () { inp.value = String(draft[k[0]] || 3); paint(); });
          paint();
          return el("div", { class: "rate-row" },
            el("div", { class: "rate-head" }, el("span", { class: "rate-name" }, k[1], k[2] ? el("small", { text: k[2] }) : null), out),
            inp, el("span", { class: "rate-ticks", "aria-hidden": "true" }, el("i", { text: "1" }), el("i", { text: "2" }), el("i", { text: "3" }), el("i", { text: "4" }), el("i", { text: "5" })));
        };
        var grpCrit = el("div", { class: "rate-grp" }), grpVibe = el("div", { class: "rate-grp rate-vibe" });
        RATE.forEach(function (k) { (k[0] === "overall" ? grpVibe : grpCrit).append(sliderRow(k)); });
        grpVibe.append(el("p", { class: "rate-feel", text: OFFSTAGE ? "Общее впечатление: ощущение от работы направления в целом. В сумме оно весит больше остальных (×1,2). Своими словами расскажите об этом в комментарии ниже." : "Эмоциональный отклик: что вы почувствовали? Этот пункт про ощущение от номера в целом, и в сумме он весит больше остальных (×1,2). Своими словами расскажите об этом в комментарии ниже." }));
        var ctxSel = null, ctxBox = null;
        if (OFFSTAGE) {
          ctxSel = el.apply(null, ["select", { class: "rate-ctx-sel", "aria-label": "Откуда вы знаете работу направления" }, el("option", { value: "", text: "Выберите…" })]
            .concat(CTX.map(function (c) { return el("option", { value: c[0], text: c[1] }); })));
          ctxSel.value = ctxv;
          ctxSel.addEventListener("change", function () { ctxv = ctxSel.value; cleared = false; showState(); syncSend(); });
          ctxBox = el("label", { class: "rate-ctx" }, el("span", { text: "Откуда вы знаете работу направления?" }), ctxSel);
        }
        var reset = el("button", { type: "button", class: "linkbtn", text: prev ? "Убрать мою оценку" : "Сбросить", onclick: function () {
          draft = {}; cleared = !!prev; ctxv = "";
          if (ctxSel) ctxSel.value = "";
          painters.forEach(function (f) { f(); });
          showState(); syncSend();
        } });
        rateBox = el("details", { class: "rate-box" },
          el("summary", null, el("span", { text: prev ? "Ваша оценка" : "Оценить" }), " ", sumLine),
          el("p", { class: "c-hint", text: "От 1 до 5, ползунком. Нужны все пять пунктов, сумма считается по ним. Если оценка не нужна, оставьте блок закрытым." }),
          OFFSTAGE && rateNote ? el("p", { class: "c-hint rate-note", text: rateNote }) : null, ctxBox,
          grpCrit, grpVibe, totalLine, el("div", { class: "c-row" }, reset));
        showState();
      }

      /* Правила — шапка самого поля комментария, а не отдельная плашка.
         Один визуальный контейнер с textarea: общий фон, рамка и разделитель. */
      /* Фото к отзыву — ссылками (файлом не загружаем): ссылки уходят в базу после сохранения текста. */
      photoInput = el("input", { type: "url", class: "c-input", placeholder: "https://… (до " + PHOTO_MAX + " ссылок)", "aria-label": "Ссылки на фото" });
      var photosField = el("label", { class: "c-photo-field" },
        el("span", { class: "c-label", text: "Фото к отзыву" }),
        photoInput,
        el("span", { class: "c-hint", text: "Вставьте ссылки на фотографии — они появятся внизу страницы в блоке «Фото зрителей»." }));

      var rules = el("div", { class: "c-rules" },
        el("div", { class: "c-rules-h" },
          el("span", { class: "c-rules-ico", "aria-hidden": "true" }),
          el("strong", { text: "Правила написания рецензий" })),
        el("ul", { class: "c-rules-list" },
          el("li", { text: "без мата" }),
          el("li", { text: "без оскорблений" }),
          el("li", { text: "без рекламы" }),
          el("li", { text: "без нейрослопа, пишите самостоятельно" }),
          el("li", { text: "содержательные" })));

      ta.addEventListener("input", function () { syncSend(); saveDraft(); });
      var f = el("form", { class: "c-form", onsubmit: function (ev) {
        ev.preventDefault();
        var text = ta.value.trim(), full = setCount() === RATE.length;
        var photoList = photoUrlList();
        var badPhoto = photoList.filter(function (u) { return !/^https?:\/\/\S+$/i.test(u); })[0];
        if (badPhoto) { note(form, "Ссылка на фото должна начинаться с http:// или https://", "err"); photoInput.focus(); return; }

        if (photoList.length && !text) { note(form, "Коротко опишите, чем запомнился номер: фото прикладываются к отзыву.", "err"); ta.focus(); return; }
        if (setCount() && !full && rateChanged()) { note(form, "Оцените все пять пунктов или нажмите «Сбросить».", "err"); return; }
        if (OFFSTAGE && full && rateChanged() && !ctxv) { note(form, "Выберите, откуда вы знаете работу направления.", "err"); return; }
        var wantRate = full && rateChanged(), wantClear = cleared && !!prev && !wantRate;
        if (!text && !wantRate && !wantClear) { note(form, replyTo ? "Напишите текст ответа." : "Напишите комментарий или поставьте оценку.", "err"); return; }
        if (text) {
          var bad = findProfanity(text);
          if (bad) { note(form, "Мат не проходит: слово «" + bad + "». Уберите его и отправьте снова.", "err"); ta.focus(); return; }
        }
        /* Имя спрашиваем только здесь, когда человек уже что-то отправляет. */
        if (text && nameMissing()) { promptName(f, function () { send.click(); }); return; }
        var doneInfo = { rate: wantRate, clear: wantClear, text: !!text, tot: wantRate ? ratingTotal(draft) : null };
        var newComment = null;
        justDone = null;
        send.disabled = true;
        var buz = null;
        (text ? readUsage("d") : Promise.resolve({})).then(function (cur) {
          return (text ? readBuzz(nid) : Promise.resolve(null)).then(function (b0) { buz = b0; return cur; });
        }).then(function (cur) {
          var rref = fdoc("ratings/" + nid + "_" + uid), aref = fdoc("rateAgg/" + nid);
          /* Перед сохранением оценки читаем её прежнюю версию и сводку номера: итоги меняются на разницу (старая → новая) */
          var pre = (wantRate || wantClear) ? Promise.all([
            fb.f.getDoc(rref).then(function (s) { return s.exists() ? s.data() : null; }, function () { return undefined; }),
            fb.f.getDoc(aref).then(function (s) { return s.exists() ? s.data() : null; }, function () { return undefined; })
          ]).then(function (pv) {
            // сводки нет: создать её можно, только если у номера вообще нет других оценок (иначе итоги стали бы неполными, их соберёт пересчёт)
            if (pv[1] === null && wantRate && pv[0] === null) {
              return fb.f.getDocs(fb.f.query(fcol("ratings"), fb.f.where("numberId", "==", nid), fb.f.limit(1))).then(function (s) { pv[2] = s.empty; return pv; }, function () { pv[2] = false; return pv; });
            }
            return pv;
          }) : Promise.resolve([null, null]);
          return pre.then(function (pv) {
            var oldR = pv[0], aggDoc = pv[1], canCreateAgg = !!pv[2];
            /* Данные комментария собираются заново перед каждой попыткой: имя и страница автора могли устареть */
            var prepare = function (cur) {
              var data = { cdata: null, cref: null };
              if (!text) return data;
              var n = (cur.comments || 0) + 1;
              if (n > LIM.comments) throw new Error("Лимит: " + LIM.comments + " комментариев в день. Следующий можно оставить завтра.");
              /* номер комментария за день входит в его ключ: так правила базы не дают обойти лимит */
              data.cref = fdoc("comments/" + dayStamp() + "_" + uid + "_" + n);
              var cdata = { numberId: nid, uid: uid, authorName: myName(), text: text, createdAt: fb.f.serverTimestamp(), status: "visible" };
              if (replyTo) cdata.parentId = replyTo.id;
              if (photoList.length) cdata.photos = photoList;
              var pid = myPersonForComment();
              if (pid) cdata.authorPersonId = pid;
              data.cdata = cdata;
              return data;
            };
            /* Один пакет: комментарий, оценка и сводка вместе. withCtx — с пометкой «откуда знаю работу» (для направлений вне сцены) */
            var go = function (cur, data, withCtx, withBuzz, withAgg) {
              var b = fb.f.writeBatch(fb.db), cref = data.cref, cdata = data.cdata;
              if (text) {
                b.set(cref, cdata); bumpUsage(b, "d", cur, "comments");
                if (withBuzz) buzzSet(b, nid, buz, 1, Date.now(), cref.path.split("/").pop());
              }
              var rd = null;
              if (wantRate) {
                rd = { numberId: nid, uid: uid, updatedAt: fb.f.serverTimestamp() };
                RATE.forEach(function (k) { rd[k[0]] = draft[k[0]]; });
                if (withCtx && OFFSTAGE && ctxv) rd.ctx = ctxv;
                b.set(rref, rd);
              } else if (wantClear) b.delete(rref);
              if (withAgg && (wantRate || wantClear)) aggWrite(b, rd, oldR, aggDoc, canCreateAgg, aref, nid + "_" + uid);
              return b.commit();
            };
            var run = function (cur, data, withCtx, withBuzz, withAgg) {
              return go(cur, data, withCtx, withBuzz, withAgg).catch(function (e) {
                /* пока правила базы не обновлены, сводка оценок, счётчик обсуждаемого и поле ctx отклоняются: сохраняем без них */
                if (isDenied(e) && withAgg) return run(cur, data, withCtx, withBuzz, false);
                if (isDenied(e) && withBuzz && text) return run(cur, data, withCtx, false, false);
                if (isDenied(e) && withCtx && wantRate && OFFSTAGE) return run(cur, data, false, false, false);
                throw e;
              });
            };
            /* Правила проверяют имя и подтверждённую страницу автора по базе. В памяти браузера они могут быть
               устаревшими (например, старая заявка после переименования страницы), поэтому при отказе перечитываем
               профиль, заявки и лимиты и пробуем ещё раз. Последняя попытка — без привязки к странице автора:
               лучше опубликовать текст, чем не опубликовать его вовсе. */
            var attempt = function (cur, step) {
              var data;
              try { data = prepare(cur); } catch (e) { return Promise.reject(e); }
              var ok = function () { return data; };
              return run(cur, data, true, true, true).then(ok, function (e) {
                if (!text || !isDenied(e) || !state.user) throw e;
                if (step === 0) {
                  return loadMe(state.user, true)
                    .then(function () { return readUsage("d"); })
                    .then(function (cur2) { return attempt(cur2, 1); });
                }
                if (step === 1 && data.cdata.authorPersonId) {
                  delete data.cdata.authorPersonId;
                  return run(cur, data, true, true, true).then(ok);
                }
                throw e;
              });
            };
            return attempt(cur, 0).then(function (data) {
              if (data.cdata) {
                newComment = data.cdata;
                newComment.id = data.cref.path.split("/").pop();
              }

            });
          });
        }).then(function () {
          clearDraft();
          replyTo = null;
          justDone = { k: 1, t: Date.now(), rate: doneInfo.rate, clear: doneInfo.clear, text: doneInfo.text, tot: doneInfo.tot, cid: newComment ? newComment.id : "" };
          dropComments();
          drawPhotos();
          return loadComments(true).then(function () {
            if (newComment && !comments.some(function (c) { return c.id === newComment.id; })) comments.push(newComment);
          });
        }).then(draw, function (e) {
          send.disabled = false;
          if (text && isDenied(e) && nameMissing()) {
            note(form, "Укажите имя — без него сервер не принимает комментарий.", "err");
            promptName(f, function () { send.click(); });
            return;
          }
          note(form, errText(e), "err");
        });
      } },
        replyTo && el("p", { class: "c-replyto" }, "Ответ для " + replyTo.authorName + " ",
          el("button", { type: "button", class: "linkbtn", text: "отменить", onclick: function () { replyTo = null; drawForm(); } })),
        rateTitle, rateBox, el("div", { class: "c-compose" }, rules, ta),
        photosField,
        el("div", { class: "c-row" }, send,
          el("span", { class: "c-hint", text: "Не больше " + LIM.comments + " комментариев в день." })));
      form.append(f);
      syncSend();
      note(form, "");
    }

    /* слово постановщика */
    function loadNote(fresh) {
      return cached("note:" + nid, TTL.note, fresh, function () {
        return fb.f.getDoc(fdoc("notes/" + nid)).then(function (s) { return s.exists() ? s.data() : null; });
      }).then(function (v) { noteData = v; }, function () { noteData = null; });
    }
    function drawNote() {
      if (!noteBox) return;
      clear(noteBox);
      var pid = myDirectorPerson();
      var editorPid = pid || (state.admin ? directors[0] : null);
      if (noteData && noteData.text) {
        noteBox.append(el("h2", { text: "Слово постановщика" }), el("p", { class: "c-text" }, richText(noteData.text, canSeek)));
      }
      if (editorPid) {
        var ta = el("textarea", { class: "c-input", rows: "4", maxlength: "3000", placeholder: "Что вы хотите сказать о номере: замысел, благодарности, важные моменты (время вида 1:23:45 станет ссылкой)", "aria-label": "Слово постановщика" });
        ta.value = noteData ? noteData.text : "";
        var box = el("details", { class: "edit-box" }, el("summary", { text: noteData ? "Изменить слово постановщика" : "Добавить слово постановщика" }),
          ta, el("div", { class: "c-row" },
            el("button", { type: "button", class: "btn", text: "Сохранить", onclick: function () {
              var t = ta.value.trim();
              var p = t ? fb.f.setDoc(fdoc("notes/" + nid), { text: t, personId: editorPid, updatedAt: fb.f.serverTimestamp() }) : fb.f.deleteDoc(fdoc("notes/" + nid));
              p.then(function () { cdrop("note:" + nid); return loadNote(true); }).then(function () { drawNote(); drawMoments(); }, function (e) { note(box, errText(e), "err"); });
            } })));
        noteBox.append(box);
      }
      noteBox.hidden = !noteBox.firstChild;
    }

    function revealNewComment() {
      var cid = justDone && justDone.cid;
      if (!cid) return;
      justDone.cid = "";
      setTimeout(function () {
        var n = document.getElementById("c-" + cid);
        if (!n) return;
        try { history.replaceState(null, "", location.pathname + location.search + "#c-" + cid); } catch (e) { }
        n.scrollIntoView({ block: "center", behavior: "smooth" });
        try { n.focus({ preventScroll: true }); } catch (e) { n.focus(); }
      }, 0);
    }
    function draw() { drawSummary(); drawMoments(); drawList(); drawForm(); drawNote(); drawPhotos(); revealNewComment(); }
    /* Комментарии, оценки и мои лайки читаются из базы только когда блок почти виден на экране (или в него нажали):
       тот, кто просто смотрит видео и уходит, не тратит ни одного чтения. Слово постановщика стоит рядом с видео, его читаем сразу. */
    var armed = false, armCb = null, armObs = null;
    function arm() {
      if (armed) return;
      armed = true;
      if (armObs) { armObs.disconnect(); armObs = null; }
      root.removeEventListener("focusin", arm); root.removeEventListener("pointerdown", arm);
      var cb = armCb; armCb = null;
      if (cb) cb();
    }
    function whenNear(cb) {
      if (armed) return cb();
      armCb = cb;
      if (armObs) return;
      if (!("IntersectionObserver" in window)) return arm();
      armObs = new IntersectionObserver(function (es) { if (es.some(function (e) { return e.isIntersecting; })) arm(); }, { rootMargin: "600px 0px" });
      armObs.observe(root);
      root.addEventListener("focusin", arm); root.addEventListener("pointerdown", arm);
    }
    views.push(function () {
      loaded = false; replyTo = null; draw();
      loadNote().then(function () { drawNote(); drawMoments(); });
      whenNear(function () { loadComments().then(draw); });
    });
    catalogInfo().then(function () { draw(); });   // имена на страницах людей нужны для подписи «ник (имя)»
  }

  /* ------------------------------------------------------------ страница человека */
  function initPerson() {
    var box = document.getElementById("claim");
    if (!box) return;
    var pid = box.dataset.person, pname = box.dataset.name, isDirector = box.dataset.director === "1";
    var claim = null, profile = null, profileLoaded = false;
    var aboutEl = document.getElementById("p-about"), linkEl = document.getElementById("p-link"), avatarEl = document.getElementById("p-avatar");

    function approved() { return !!(claim && claim.status === "approved"); }
    function loadPublic(fresh) {
      fresh = fresh === true;
      return Promise.all([
        cached("pub:claim:" + pid, TTL.pub, fresh, function () { return fb.f.getDoc(fdoc("claims/" + pid)).then(function (s) { return s.exists() ? s.data() : null; }); })
          .then(function (v) { claim = v; }, function () { claim = null; }),
        profileCached(pid, fresh).then(function (v) { profile = v; }, function () { profile = null; })
      ]).then(function () {
        if (!approved()) return;
        // фото владельца: подтягиваем на страницу, а гостям показываем фото аккаунта, пока у страницы нет своего
        return loadAvatars([claim.uid]).then(function () {
          if (mine()) return ownProfile(pid).then(function (p) { profile = p; });
        }).catch(function () { });
      }).then(function () { profileLoaded = true; });
    }
    function reloadPublic() { cdrop("pub:"); return loadPublic(true); }
    function applyProfile() {
      var h1 = document.getElementById("p-name");
      if (h1) {
        var nk = approved() ? nicks[claim.uid] : "";
        h1.textContent = nk && nrm(nk) !== nrm(pname) ? nk + " (" + pname + ")" : pname;
      }
      if (profile && profile.bio && aboutEl) { aboutEl.textContent = profile.bio; aboutEl.hidden = false; }
      if (profile && profile.link && linkEl) {
        var pl = String(profile.link || "");
        if (/^https?:\/\//i.test(pl)) {
          clear(linkEl).append(el("a", { href: pl, rel: "noopener ugc", text: pl.replace(/^https?:\/\/(www\.)?/, "").replace(/\/$/, "") }));
        } else {
          /* ссылка с другой схемой (javascript:, data: …) — только текстом, без клика */
          clear(linkEl).append(el("span", { text: pl }));
        }
        linkEl.hidden = false;
      }
      var av = profile && profile.avatar || (approved() && avatars[claim.uid]) || "";
      if (avatarEl) { if (av) { avatarEl.src = av; avatarEl.hidden = false; } else avatarEl.hidden = true; }
      var socEl = document.getElementById("p-social");
      if (socEl) {
        clear(socEl);
        var row = approved() ? socialRow(userLinks[claim.uid]) : null;
        if (row) socEl.append(row);
        socEl.hidden = !row;
      }
      var commEl = document.getElementById("p-st-comm");
      if (commEl) {
        if (!approved()) commEl.hidden = true;
        else commentCount(claim.uid).then(function (n) {
          clear(commEl).append(el("b", { text: String(n) }), " " + plural(n, "комментарий", "комментария", "комментариев"));
          commEl.hidden = false;
        }, function () { });
      }
    }

    function mine() { return !!(state.user && claim && claim.uid === state.user.uid && claim.status === "approved"); }
    function claimPerson() {
      var u = state.user;
      return submitClaim(pid, "").then(reloadPublic).then(draw, function (e) {
          note(box, e && e.code === "permission-denied"
            ? "Страница ещё не передана сервису. Попросите администратора открыть «Кабинет» и нажать «Обновить список»."
            : errText(e), "err");
        });
    }

    function draw() {
      clear(box);
      if (!state.ready || !profileLoaded) return;
      applyProfile();
      box.hidden = false;
      var u = state.user;
      var tabsHost = document.getElementById("p-tabs");
      if (tabsHost) { if (approved()) mountTabs(tabsHost, { uid: claim.uid, name: pname, self: mine() }); else unmountTabs(tabsHost); }
      if (approved()) box.append(el("p", { class: "c-hint", text: "Страница подтверждена владельцем." }));
      if (!u) {
        if (!claim) box.append(signInPrompt("Это ваша страница?", "Войдите, чтобы вести эту страницу: добавить фото и ссылки, писать комментарии под своим именем. Заявку проверит администратор."));
      } else if (!claim) {
        box.append(el("button", { type: "button", class: "btn", text: "Это моя страница", onclick: claimPerson }),
          el("p", { class: "c-hint", text: "Заявку проверит и подтвердит администратор." }));
      } else if (claim.uid === u.uid && claim.status === "pending") {
        box.append(el("p", { class: "msg", text: "Заявка отправлена. Администратор подтвердит её, и здесь появится редактирование." }),
          el("button", { type: "button", class: "linkbtn", text: "Отозвать заявку", onclick: function () { fb.f.deleteDoc(fdoc("claims/" + pid)).then(function () { return loadMe(u, true); }).then(reloadPublic).then(draw); } }));
      }
      if (mine()) {
        box.append(el("div", { class: "c-row" }, shareButton(pid, pname),
            el("a", { class: "btn btn-s btn-ghost", href: ROOT + "settings/", text: "Настройки профиля" })),
          el("button", { type: "button", class: "linkbtn", text: "Отказаться от страницы", onclick: function () { if (confirm("Отвязать аккаунт от этой страницы?")) fb.f.deleteDoc(fdoc("claims/" + pid)).then(function () { return loadMe(u, true); }).then(reloadPublic).then(draw); } }));
      }
      if (state.admin) {
        var adm = el("div", { class: "admin-box" }, el("p", { class: "c-hint", text: claim ? "Аккаунт: " + claim.name + ", статус: " + (claim.status === "approved" ? "подтверждён" : "ждёт подтверждения") : "Страницу пока никто не занял." }));
        if (claim && claim.status === "pending") adm.append(el("button", { type: "button", class: "btn", text: "Подтвердить", onclick: function () { approveClaim(pid, claim.uid).then(reloadPublic).then(draw, function (e) { toast(errText(e)); }); } }));
        if (claim) adm.append(el("button", { type: "button", class: "linkbtn", text: "Отозвать доступ", onclick: function () { if (confirm("Отозвать доступ у «" + claim.name + "»?")) fb.f.deleteDoc(fdoc("claims/" + pid)).then(reloadPublic).then(draw); } }));
        if (!mine()) adm.append(el("details", { class: "edit-box" }, el("summary", { text: "Править страницу как администратор" }),
          profileEditor(pid, profile, aboutEl ? aboutEl.textContent.trim() : "", false, function () { reloadPublic().then(draw); })));
        box.append(adm);
      }
    }
    views.push(function () { draw(); loadPublic().then(draw); });
  }

  /* ------------------------------------------------------------ вкладки профиля
     Номера (у людей со страницей), комментарии с оценками внутри, все оценки, плейлисты.
     Данные читаются лениво: вкладка загружается, когда её открыли. */
  var catP = null;
  function catalogInfo() {
    if (!catP) catP = Promise.all([
      fetch(ROOT + "catalog.json").then(function (r) { return r.json(); }).catch(function () { return {}; }),
      fetch(ROOT + "rate.json").then(function (r) { return r.json(); }).catch(function () { return {}; })
    ]).then(function (r) {
      var titles = {}; ((r[0] && r[0].numbers) || []).forEach(function (n) { titles[n.id] = n.title; });
      ((r[0] && r[0].people) || []).forEach(function (p) { peopleNames[p.id] = p.name; });
      return { titles: titles, rate: r[1] || {}, numbers: (r[0] && r[0].numbers) || [], people: (r[0] && r[0].people) || [] };
    });
    return catP;
  }
  /* Обложка номера, как на главной (card.webp), с отложенной загрузкой */
  function numCover(id) {
    var img = el("img", { src: ROOT + "img/" + encodeURIComponent(id) + "/card.webp", alt: "", width: "640", height: "480", loading: "lazy", decoding: "async" });
    img.addEventListener("error", function () { img.style.visibility = "hidden"; });
    return el("a", { class: "pcard-cover", href: ROOT + "n/" + encodeURIComponent(id) + "/", tabindex: "-1", "aria-hidden": "true" }, img);
  }
  function pcard(id, body) { return el("article", { class: "comment user-comment pcard" }, numCover(id), el.apply(null, ["div", { class: "pcard-body" }].concat(body))); }
  /* Маленькое превью номера для строк списков; битая обложка убирает себя, чтобы не оставлять пустую рамку */
  function numThumb(id) {
    var img = el("img", { src: ROOT + "img/" + encodeURIComponent(id) + "/card.webp", alt: "", width: "640", height: "480", loading: "lazy", decoding: "async" });
    var a = el("a", { class: "pl-thumb", href: ROOT + "n/" + encodeURIComponent(id) + "/", tabindex: "-1", "aria-hidden": "true" }, img);
    img.addEventListener("error", function () { a.remove(); });
    return a;
  }
  /* Стопка обложек плейлиста: до max штук, остальные — счётчиком «+N» */
  function plStack(ids, max) {
    ids = ids || []; max = max || 3;
    if (!ids.length) return null;
    var stack = el("span", { class: "pl-stack", "aria-hidden": "true" });
    ids.slice(0, max).forEach(function (id) {
      var img = el("img", { src: ROOT + "img/" + encodeURIComponent(id) + "/card.webp", alt: "", width: "640", height: "480", loading: "lazy", decoding: "async" });
      img.addEventListener("error", function () { img.remove(); });
      stack.append(img);
    });
    if (ids.length > max) stack.append(el("span", { class: "pl-more", text: "+" + (ids.length - max) }));
    return stack;
  }
  /* Обложка плейлиста крупным планом: первая обложка, сзади «листы», если номеров несколько */
  function plDeck(ids) {
    ids = ids || [];
    var deck = el("span", { class: "pl-deck" + (ids.length > 2 ? " lot" : ids.length > 1 ? " many" : ""), "aria-hidden": "true" });
    if (!ids.length) return deck;
    var img = el("img", { src: ROOT + "img/" + encodeURIComponent(ids[0]) + "/card.webp", alt: "", width: "640", height: "480", loading: "lazy", decoding: "async" });
    img.addEventListener("error", function () { img.remove(); deck.classList.add("is-empty"); });
    deck.append(img, el("span", { class: "pl-count", text: String(ids.length) }));
    return deck;
  }
  function numLink(info, id, cls) { return el("a", { class: cls || null, href: ROOT + "n/" + encodeURIComponent(id) + "/", text: info.titles[id] || "Номер" }); }
  function tsMs(t) { return t && t.toMillis ? t.toMillis() : 0; }
  function tsText(t) {
    return t && t.toDate ? t.toDate().toLocaleString("ru-RU", { day: "numeric", month: "long", year: "numeric", hour: "2-digit", minute: "2-digit" }) : "";
  }
  function critOf(info, nid) { var r = info.rate[nid]; return r && r.k && r.k.length === 5 ? r.k : RATE_DEFAULT; }
  var USER_PAGE = 5;
  function mapComment(d) {
    var x = d.data();
    return { id: d.id, numberId: x.numberId, text: x.text, authorName: x.authorName, createdAt: x.createdAt, likeCount: x.likeCount || 0, parentId: x.parentId || "", photos: Array.isArray(x.photos) ? x.photos : [] };
  }
  function mapRating(d) {
    var x = d.data(), o = { numberId: x.numberId, updatedAt: x.updatedAt };
    if (x.ctx) o.ctx = x.ctx;
    RATE_DEFAULT.forEach(function (k) { if (typeof x[k[0]] === "number") o[k[0]] = x[k[0]]; });
    return o;
  }
  /* Постраничная загрузка списков на странице человека: по 5, «Показать ещё» догружает следующие.
     Порядок — новые сверху. Без составного индекса Firestore откатываемся на загрузку всех, как раньше. */
  function userPageQuery(col, uid, extraWhere, orderField, limit, afterMs) {
    var q = fb.f.query(fcol(col), fb.f.where("uid", "==", uid));
    extraWhere.forEach(function (f) { q = fb.f.query(q, fb.f.where(f[0], f[1], f[2])); });
    q = fb.f.query(q, fb.f.orderBy(orderField, "desc"));
    q = fb.f.query(q, fb.f.limit(limit));
    if (afterMs) q = fb.f.query(q, fb.f.startAfter(fb.f.Timestamp.fromMillis(afterMs)));
    return q;
  }
  function fetchUserPage(col, uid, extraWhere, orderField, mapFn, limit, afterMs) {
    return fb.f.getDocs(userPageQuery(col, uid, extraWhere, orderField, limit, afterMs)).then(function (s) {
      var list = s.docs.map(mapFn);
      var last = list.length ? (orderField === "createdAt" ? tsMs(list[list.length - 1].createdAt) : tsMs(list[list.length - 1].updatedAt)) : (afterMs || 0);
      return { list: list, lastMs: last, all: false };
    }, function (e) {
      if (e && (e.code === "failed-precondition" || /index/i.test(String(e.message || "")))) {
        var q0 = fb.f.query(fcol(col), fb.f.where("uid", "==", uid));
        extraWhere.forEach(function (f) { q0 = fb.f.query(q0, fb.f.where(f[0], f[1], f[2])); });
        return fb.f.getDocs(q0).then(function (s) { return { list: s.docs.map(mapFn), lastMs: 0, all: true }; });
      }
      throw e;
    });
  }
  function loadUserComments(uid, fresh) {
    return cached("user:comments3:" + uid, TTL.userPage, fresh === true, function () {
      return fetchUserPage("comments", uid, [["status", "==", "visible"]], "createdAt", mapComment, USER_PAGE, 0);
    });
  }
  function loadUserCommentsMore(uid, afterMs) {
    return fetchUserPage("comments", uid, [["status", "==", "visible"]], "createdAt", mapComment, USER_PAGE, afterMs);
  }
  function loadUserRatings(uid, fresh) {
    return cached("user:ratings:" + uid, TTL.userPage, fresh === true, function () {
      return fb.f.getDocs(fb.f.query(fcol("ratings"), fb.f.where("uid", "==", uid), fb.f.limit(300))).then(function (s) { return s.docs.map(mapRating); });
    });
  }
  function loadUserRatingsFirst(uid, fresh) {
    return cached("user:ratingspage:" + uid, TTL.userPage, fresh === true, function () {
      return fetchUserPage("ratings", uid, [], "updatedAt", mapRating, USER_PAGE, 0);
    });
  }
  function loadUserRatingsMore(uid, afterMs) {
    return fetchUserPage("ratings", uid, [], "updatedAt", mapRating, USER_PAGE, afterMs);
  }
  function loadUserPlaylists(uid, fresh) {
    return cached("user:pl:" + uid, TTL.userPage, fresh === true, function () {
      return fb.f.getDocs(fb.f.query(fcol("playlists"), fb.f.where("uid", "==", uid), fb.f.limit(60))).then(function (s) {
        return s.docs.map(function (d) { var x = d.data(); return { id: d.id, name: x.name, numberIds: x.numberIds || [], createdAt: x.createdAt }; });
      });
    });
  }
  function dropPlaylists() { cdrop("user:pl:"); }
  var PL_MAX = 30, PL_ITEMS = 200;
  function plCreate(name, ids) {
    ids = ids || [];
    var data = {
      uid: state.user.uid, ownerName: state.user.displayName || "Без имени", name: name, numberIds: ids,
      createdAt: fb.f.serverTimestamp(), updatedAt: fb.f.serverTimestamp()
    };
    if (!ids.length) return fb.f.addDoc(fcol("playlists"), data).then(function (r) { dropPlaylists(); return r; });
    /* Создание сразу с номером — это тоже добавление: тот же дневной лимит, что и у plAddNumber */
    return readUsage("d").then(function (cur) {
      if ((cur.plAdds || 0) + ids.length > LIM.plAdds) throw new Error("Лимит: " + LIM.plAdds + " добавлений в плейлисты в день. Продолжить можно завтра.");
      var b = fb.f.writeBatch(fb.db), ref = fb.f.doc(fcol("playlists"));
      b.set(ref, data);
      bumpUsage(b, "d", cur, "plAdds");
      return b.commit().then(function () { dropPlaylists(); return ref; });
    });
  }
  function plSetItems(p, ids) {
    return fb.f.updateDoc(fdoc("playlists/" + p.id), { numberIds: ids, updatedAt: fb.f.serverTimestamp() }).then(function () { dropPlaylists(); p.numberIds = ids; });
  }
  /* Добавление номера в плейлист — с дневным лимитом, как у лайков: счётчик usage растёт в том же пакете */
  function plAddNumber(p, ids) {
    return readUsage("d").then(function (cur) {
      if ((cur.plAdds || 0) + 1 > LIM.plAdds) throw new Error("Лимит: " + LIM.plAdds + " добавлений в плейлисты в день. Продолжить можно завтра.");
      var b = fb.f.writeBatch(fb.db);
      b.update(fdoc("playlists/" + p.id), { numberIds: ids, updatedAt: fb.f.serverTimestamp() });
      bumpUsage(b, "d", cur, "plAdds");
      return b.commit();
    }).then(function () { dropPlaylists(); p.numberIds = ids; });
  }
  function plNameError(v) {
    v = (v || "").trim();
    if (!v) return "Введите название плейлиста.";
    var bad = findProfanity(v);
    return bad ? "Мат не проходит: слово «" + bad + "»." : "";
  }

  /* «Показать ещё» создаётся общим moreBtn() выше: одинаковый вид, состояние загрузки и aria-label. */
  function panelComments(panel, uid, info, self) {
    var all = [], rbn = {}, lastMs = 0, done = false, loadErr = "";
    function loadMore() {
      return loadUserCommentsMore(uid, lastMs).then(function (p) {
        var list2 = p.list || [];
        loadErr = "";
        if (list2.length) { all = all.concat(list2); lastMs = p.lastMs || 0; done = p.all || list2.length < USER_PAGE; }
        else done = true;
        draw();
      }, function (e) { loadErr = errText(e); draw(); });
    }
    function draw() {
      var list = all.slice().sort(function (a, b) { return tsMs(b.createdAt) - tsMs(a.createdAt); });
      var first = {};   // оценка под самым первым комментарием человека к номеру
      list.slice().sort(function (a, b) { return tsMs(a.createdAt) - tsMs(b.createdAt); }).forEach(function (c) { if (!c.parentId && !first[c.numberId]) first[c.numberId] = c.id; });
      clear(panel);
      if (!list.length) {
        panel.append(self
          ? emptyState("Вы пока ничего не писали", "Откройте номер и напишите первый комментарий.", el("a", { class: "btn btn-s", href: ROOT || "./", text: "Выбрать номер" }), "✎")
          : emptyState("Комментариев пока нет", "Когда человек напишет о номерах, комментарии появятся здесь.", el("a", { class: "btn btn-s", href: ROOT || "./", text: "Выбрать номер" }), "✎"));
        return;
      }
      panel.append(el("p", { class: "c-hint", text: "Порядок: сначала новые." }));
      var ul = el("div", { class: "c-list" });
      list.forEach(function (c) {
        var rt = first[c.numberId] === c.id && rbn[c.numberId];
        ul.append(pcard(c.numberId, [
          el("p", { class: "c-head" }, numLink(info, c.numberId),
            el("a", { class: "c-date", href: ROOT + "n/" + encodeURIComponent(c.numberId) + "/#c-" + c.id, text: tsText(c.createdAt) }),
            c.likeCount ? el("span", { class: "c-date", text: "♥ " + c.likeCount }) : null),
          el("p", { class: "c-text", text: c.text }),
          rt ? ratingNode(rt, critOf(info, c.numberId)) : null]));
      });
      panel.append(ul);
      if (loadErr) panel.append(errorState(loadErr, function () { loadErr = ""; loadMore(); }));
      else if (!done) panel.append(moreBtn(loadMore, "Показать ещё комментарии"));
    }
    return Promise.all([loadUserComments(uid), loadUserRatings(uid).catch(function () { return []; })]).then(function (r) {
      var p = r[0]; all = p.list || []; lastMs = p.lastMs || 0; done = p.all || all.length < USER_PAGE;
      (r[1] || []).forEach(function (x) { rbn[x.numberId] = x; });
      draw();
    });
  }
  function panelRatings(panel, uid, info, self) {
    var all = [], lastMs = 0, done = false, loadErr = "";
    function loadMore() {
      return loadUserRatingsMore(uid, lastMs).then(function (p) {
        var list2 = p.list || [];
        loadErr = "";
        if (list2.length) { all = all.concat(list2); lastMs = p.lastMs || 0; done = p.all || list2.length < USER_PAGE; }
        else done = true;
        draw();
      }, function (e) { loadErr = errText(e); draw(); });
    }
    function reloadFirst() {
      loadErr = "";
      clear(panel).append(loadingState("Загружаем оценки…"));
      return loadUserRatingsFirst(uid, true).then(function (p) {
        all = p.list || []; lastMs = p.lastMs || 0; done = p.all || all.length < USER_PAGE;
        draw();
      }, function (e) { loadErr = errText(e); draw(); });
    }
    function draw() {
      var list = all.slice().sort(function (a, b) { return tsMs(b.updatedAt) - tsMs(a.updatedAt); });
      clear(panel);
      if (loadErr && !all.length) { panel.append(errorState("Оценки не загрузились: " + loadErr, reloadFirst)); return; }
      if (!list.length && !loadErr) {
        panel.append(self
          ? emptyState("Вы пока ничего не оценили", "Откройте номер и нажмите «Оценить».", el("a", { class: "btn btn-s", href: ROOT || "./", text: "Выбрать номер" }), "☆")
          : emptyState("Оценок пока нет", "Когда человек оценит номера, они появятся здесь.", el("a", { class: "btn btn-s", href: ROOT || "./", text: "Выбрать номер" }), "☆"));
        return;
      }
      panel.append(el("p", { class: "c-hint", text: "Порядок: сначала новые." }));
      var ul = el("div", { class: "c-list" });
      list.forEach(function (x) {
        ul.append(pcard(x.numberId, [
          el("p", { class: "c-head" }, numLink(info, x.numberId), el("span", { class: "c-date", text: tsText(x.updatedAt) })),
          ratingNode(x, critOf(info, x.numberId))]));
      });
      panel.append(ul);
      if (loadErr) panel.append(errorState(loadErr, function () { loadErr = ""; return all.length ? loadMore() : reloadFirst(); }));
      else if (!done) panel.append(moreBtn(loadMore, "Показать ещё оценки"));
    }
    loadUserRatingsFirst(uid).then(function (p) {
      all = p.list || []; lastMs = p.lastMs || 0; done = p.all || all.length < USER_PAGE;
      draw();
    }, function (e) { loadErr = errText(e); draw(); });
  }
  function dateShort(ts) {
    try {
      var d = ts && ts.toDate ? ts.toDate() : (ts ? new Date(ts) : null);
      if (!d || isNaN(d.getTime())) return "";
      var p = function (n) { return (n < 10 ? "0" : "") + n; };
      return p(d.getDate()) + "." + p(d.getMonth() + 1) + "." + d.getFullYear() + " " + p(d.getHours()) + ":" + p(d.getMinutes());
    } catch (e) { return ""; }
  }
  /* «Мои заявки»: что человек отправил на сайт и на каком это этапе */
  function panelRequests(panel) {
    var uid = state.user && state.user.uid;
    if (!uid) { clear(panel).append(signInPrompt("Войдите, чтобы увидеть свои заявки")); return Promise.resolve(); }
    clear(panel).append(skeletonList(3, "row"));
    var KIND = { "number": "Номер", "number-new": "Новый номер", "number-extra": "Ссылки номера", "team": "Команда направления", "concert-new": "Новый концерт" };
    var STATUS = {
      "new": ["На проверке", "adm-chip-new"],
      "approved": ["Одобрено", "adm-chip-new"],
      "applied": ["Принято", "adm-chip-applied"],
      "error": ["Ошибка переноса", "adm-chip-error"],
      "rejected": ["Отклонено", "adm-chip-error"]
    };
    return cached("user:reqs:" + uid, TTL.requests, false, function () {
      return fb.f.getDocs(fb.f.query(fcol("submissions"), fb.f.where("uid", "==", uid), fb.f.limit(30))).then(function (q) {
        return q.docs.map(function (d) {
          var x = d.data() || {};
          return { id: d.id, kind: x.kind, number: x.number, concert: x.concert, status: x.status, createdAt: x.createdAt, fields: x.fields || {}, error: x.error || "" };
        }).sort(function (a, b) { return tsMs(b.createdAt) - tsMs(a.createdAt); });
      });
    }).then(function (list) {
      clear(panel);
      if (!list.length) {
        panel.append(emptyState("Заявок пока нет", "Дополните номер или добавьте концерт — заявка появится здесь и будет видна, на каком она этапе.",
          el("a", { class: "btn btn-s", href: ROOT + "add/", text: "Добавить в каталог" }), "✎"));
        return;
      }
      var box = el("div", { class: "req-list" });
      list.forEach(function (r) {
        var st = STATUS[r.status] || ["В обработке", "adm-chip-new"];
        var title = r.number || r.concert || (r.fields && (r.fields.title || r.fields.name)) || "заявка";
        var fields = Object.keys(r.fields || {}).filter(function (k) { return r.fields[k]; }).length;
        box.append(el("article", { class: "req" },
          el("div", { class: "req-top" },
            el("p", { class: "req-t" }, el("b", { text: title })),
            el("span", { class: "adm-chip " + st[1], text: st[0] })),
          el("p", { class: "req-s", text: [KIND[r.kind] || "Заявка", r.concert || "", fields ? "полей: " + fields : ""].filter(Boolean).join(" · ") }),
          r.status === "error" && r.error ? el("p", { class: "req-err", text: r.error }) : null,
          el("p", { class: "req-date", text: dateShort(r.createdAt) })));
      });
      panel.append(box);
      panel.append(el("p", { class: "c-hint", text: "Заявку проверяет администратор. После проверки она уходит в таблицу и появляется на сайте." }));
    }, function (e) {
      clear(panel).append(errorState(errText(e), function () { cdrop("user:reqs:" + uid); panelRequests(panel); }));
    });
  }
  function panelPlaylists(panel, uid, self, info) {
    var menuOpen = {}, editMode = {}, orderMode = {}, openState = {}, curList = [], loadErr = "";   // состояния по id переживают перерисовку   // состояния по id переживают перерисовку
    function closeMenus() {
      if (!Object.keys(menuOpen).some(function (id) { return menuOpen[id]; })) return;
      menuOpen = {}; draw(curList);
    }
    if (!panel._plDocBound) {
      panel._plDocBound = true;
      document.addEventListener("click", function (e) {
        if (!e.target.closest || !e.target.closest(".pl-wrap")) closeMenus();
      });
      document.addEventListener("keydown", function (e) { if (e.key === "Escape") closeMenus(); });
    }
    function moveItem(p, idx, dir, list) {
      var ids = (p.numberIds || []).slice();
      var j = idx + dir;
      if (idx < 0 || j < 0 || j >= ids.length) return;
      var t = ids[idx]; ids[idx] = ids[j]; ids[j] = t;
      plSetItems(p, ids).then(function () { draw(list); }, function (e) { toast(errText(e)); });
    }
    function reload() {
      loadErr = "";
      clear(panel).append(loadingState("Загружаем плейлисты…"));
      return loadUserPlaylists(uid, true).then(draw, function (e) { loadErr = errText(e); draw([]); });
    }
    function draw(list) {
      curList = list || [];
      clear(panel);
      list = curList.slice().sort(function (a, b) { return tsMs(b.createdAt) - tsMs(a.createdAt); });
      if (loadErr) { panel.append(errorState("Плейлисты не загрузились: " + loadErr, reload)); return; }
      if (self) {
        var inp = el("input", { class: "c-input", type: "text", maxlength: "80", placeholder: "Название нового плейлиста", "aria-label": "Название плейлиста" });
        var msg = el("p", { class: "msg msg-err", hidden: true });
        var go = el("button", { type: "submit", class: "btn btn-s", text: "Создать" });
        panel.append(el("form", { class: "pl-new", onsubmit: function (ev) {
          ev.preventDefault();
          var er = plNameError(inp.value);
          if (!er && list.length >= PL_MAX) er = "Можно создать до " + PL_MAX + " плейлистов.";
          if (er) { msg.textContent = er; msg.hidden = false; return; }
          go.disabled = true;
          plCreate(inp.value.trim(), []).then(function () { return loadUserPlaylists(uid, true); }).then(draw, function (e) { go.disabled = false; msg.textContent = errText(e); msg.hidden = false; });
        } }, el("div", { class: "c-row" }, inp, go), msg));
      }
      if (!list.length) {
        panel.append(self
          ? emptyState("Плейлистов пока нет", "Создайте первый, а номера добавляйте кнопкой «В плейлист» на странице номера.", null, "≡")
          : emptyState("Плейлистов пока нет", "Когда человек соберёт плейлисты, они появятся здесь.", el("a", { class: "btn btn-s", href: ROOT || "./", text: "Выбрать номер" }), "≡"));
        return;
      }
      var MAX_ROWS = 6;   // длинные плейлисты показываем частично; все номера — на странице плейлиста
      var grid = el("div", { class: "pl-grid" });
      list.forEach(function (p) {
        var ids = p.numberIds || [];
        var items = el("ol", { class: "pl-items" });
        (ids.length > MAX_ROWS ? ids.slice(0, MAX_ROWS) : ids).forEach(function (id) {
          items.append(el("li", { class: "pl-item" }, numThumb(id), numLink(info, id, "pl-link"),
            self && editMode[p.id] ? el("button", { type: "button", class: "linkbtn", text: "убрать", "aria-label": "Убрать из плейлиста", onclick: function () {
              plSetItems(p, p.numberIds.filter(function (x) { return x !== id; })).then(function () { draw(list); }, function (e) { toast(errText(e)); });
            } }) : null,
            self && orderMode[p.id] ? el("span", { class: "pl-move" },
              el("button", { type: "button", class: "pl-move-btn", text: "↑", "aria-label": "Выше", onclick: function () { moveItem(p, ids.indexOf(id), -1, list); } }),
              el("button", { type: "button", class: "pl-move-btn", text: "↓", "aria-label": "Ниже", onclick: function () { moveItem(p, ids.indexOf(id), 1, list); } })) : null));
        });
        var card = el("details", { class: "pl", open: openState[p.id] ? true : null },
          el("summary", { "aria-label": "Плейлист «" + p.name + "», " + (ids.length ? ids.length + " " + plural(ids.length, "номер", "номера", "номеров") : "пустой") }, plDeck(ids),
            el("span", { class: "pl-face" },
              el("span", { class: "pl-face-top" },
                el("span", { class: "pl-name", text: p.name }),
                el("span", { class: "pl-caret", "aria-hidden": "true", text: "▾" })),
              el("span", { class: "people-n", text: ids.length ? ids.length + " " + plural(ids.length, "номер", "номера", "номеров") : "пустой" }))),
          ids.length ? items : el("p", { class: "c-hint", text: "В плейлисте пока нет номеров." }),
          ids.length > MAX_ROWS ? el("p", { class: "pl-all" }, el("a", { class: "btn btn-s", href: ROOT + "list/?id=" + encodeURIComponent(p.id), text: "Открыть полностью — все " + ids.length + " " + plural(ids.length, "номер", "номера", "номеров") })) : null);
        /* раскрытие карточки переживает перерисовки (меню «⋯», режим правки, «убрать») */
        card.addEventListener("toggle", function () { openState[p.id] = card.open; });
        if (!self) { grid.append(card); return; }
        /* Меню «⋯»: режим «убрать номера» и удаление плейлиста */
        var menuId = "pl-menu-" + p.id;
        var kebab = el("button", { type: "button", class: "pl-kebab", text: "⋯", title: "Действия с плейлистом", "aria-label": "Действия с плейлистом «" + p.name + "»", "aria-haspopup": "menu", "aria-controls": menuId, "aria-expanded": menuOpen[p.id] ? "true" : "false", onclick: function () {
          menuOpen[p.id] = !menuOpen[p.id]; draw(curList);
        } });
        var menu = menuOpen[p.id] ? el("div", { class: "pl-menu", id: menuId, role: "menu", "aria-label": "Действия с плейлистом" },
          el("button", { type: "button", class: "pl-menu-item", role: "menuitem", text: editMode[p.id] ? "Готово" : "Убрать номера", onclick: function () {
            editMode[p.id] = !editMode[p.id]; menuOpen[p.id] = false; draw(list);
          } }),
          el("button", { type: "button", class: "pl-menu-item", role: "menuitem", text: orderMode[p.id] ? "Готово с порядком" : "Порядок номеров", onclick: function () {
            orderMode[p.id] = !orderMode[p.id]; menuOpen[p.id] = false; draw(list);
          } }),
          el("button", { type: "button", class: "pl-menu-item", role: "menuitem", text: "Скопировать ссылку", onclick: function () {
            menuOpen[p.id] = false;
            shareButton(null, p.name || "Плейлист", location.origin + ROOT + "list/?id=" + encodeURIComponent(p.id), "Скопировать ссылку");
            draw(list);
          } }),
          el("button", { type: "button", class: "pl-menu-item danger", role: "menuitem", text: "Удалить плейлист", onclick: function () {
            menuOpen[p.id] = false;
            if (!confirm("Удалить плейлист «" + p.name + "»?")) { draw(list); return; }
            fb.f.deleteDoc(fdoc("playlists/" + p.id)).then(function () { dropPlaylists(); return loadUserPlaylists(uid, true); }).then(draw, function (e) { toast(errText(e)); });
          } })) : null;
        grid.append(el("div", { class: "pl-wrap" }, card, kebab, menu));
      });
      panel.append(grid);
    }
    return loadUserPlaylists(uid).then(draw, function (e) { loadErr = errText(e); draw([]); });
  }

  /* host — блок страницы. Если внутри уже лежит панель «Номера» (#p-nums), она становится первой вкладкой. */
  function unmountTabs(host) {
    if (!host._st) return;
    host._st.nodes.forEach(function (n) { n.remove(); });
    var nums = host.querySelector("#p-nums"); if (nums) nums.hidden = false;
    host._st = null;
  }
  function mountTabs(host, o) {
    var st = host._st;
    if (st && st.uid === o.uid) {
      var was = st.self; st.self = !!o.self;
      /* человек вошёл (или вышел) уже после открытия страницы: набор вкладок меняется, пересобираем */
      if (was !== st.self) { unmountTabs(host); return mountTabs(host, o); }
      /* уже загруженные вкладки перерисовываем с подсказками для владельца */
      ["comments", "ratings", "playlists"].forEach(function (id) { if (st.loaded[id] && id === "playlists") st.show(id, true); });
      return;
    }
    unmountTabs(host);
    var nums = host.querySelector("#p-nums");
    st = host._st = { uid: o.uid, self: !!o.self, loaded: {}, nodes: [], cur: "" };
    var defs = [];
    if (nums) defs.push({ id: "nums", label: "Номера", panel: nums });
    defs.push({ id: "comments", label: "Комментарии" }, { id: "ratings", label: "Оценки" }, { id: "playlists", label: "Плейлисты" });
    if (o.self) defs.push({ id: "requests", label: "Мои заявки" });
    var bar = el("div", { class: "ptabs-bar", role: "tablist" });
    host.insertBefore(bar, host.firstChild); st.nodes.push(bar);
    defs.forEach(function (d) {
      if (!d.panel) { d.panel = el("div", { class: "ptabs-panel", id: "pt-" + d.id, role: "tabpanel", hidden: true }); host.append(d.panel); st.nodes.push(d.panel); }
      d.tabId = "ptab-" + d.id;
      d.panel.setAttribute("aria-labelledby", d.tabId);
      d.btn = el("button", { type: "button", class: "ptab", id: d.tabId, role: "tab", "aria-controls": d.panel.id, "aria-selected": "false", tabindex: "-1", text: d.label, onclick: function () { st.show(d.id); } });
      bar.append(d.btn);
    });
    bar.addEventListener("keydown", function (e) {
      if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
      e.preventDefault();
      var i = defs.map(function (d) { return d.id; }).indexOf(st.cur);
      i = (i + (e.key === "ArrowRight" ? 1 : -1) + defs.length) % defs.length;
      st.show(defs[i].id); defs[i].btn.focus();
    });
    st.show = function (id, force) {
      if (!force) st.cur = id;
      defs.forEach(function (d) {
        var on = d.id === st.cur;
        d.btn.setAttribute("aria-selected", on ? "true" : "false");
        d.btn.setAttribute("tabindex", on ? "0" : "-1");
        d.btn.classList.toggle("is-on", on);
        d.panel.hidden = !on;
      });
      var d = defs.filter(function (x) { return x.id === id; })[0];
      if (!d || d.id === "nums" || (st.loaded[id] && !force)) return;
      st.loaded[id] = true;
      clear(d.panel).append(skeletonList(4, "row"));
      catalogInfo().then(function (info) {
        if (id === "requests") return panelRequests(d.panel);
        if (id === "comments") return panelComments(d.panel, st.uid, info, st.self);
        if (id === "ratings") return panelRatings(d.panel, st.uid, info, st.self);
        return panelPlaylists(d.panel, st.uid, st.self, info);
      }).catch(function (e) { st.loaded[id] = false; clear(d.panel).append(errorState(errText(e), function () { st.show(id, true); })); });
    };
    var h = (location.hash || "").replace("#", ""), start = defs[0].id;
    defs.forEach(function (d) { if (d.id === h) start = d.id; });
    st.show(start);
  }

  /* Кнопка «В плейлист» на странице номера */
  function initPlaylistAdd() {
    var host = document.getElementById("pl-add");
    if (!host) return;
    var nid = host.dataset.number, open = false, lists = null, busy = false;
    function setOpen(v) { open = v; draw(); }
    function onDocClick(e) { if (open && !host.contains(e.target)) setOpen(false); }
    function onKey(e) { if (open && e.key === "Escape") { e.stopPropagation(); setOpen(false); } }
    function draw() {
      document.removeEventListener("click", onDocClick);
      document.removeEventListener("keydown", onKey);
      clear(host);
      var btn = el("button", { type: "button", class: "add-btn add-btn-s", "aria-expanded": open ? "true" : "false", "aria-haspopup": "dialog", "aria-controls": "pl-pop", text: "В плейлист", onclick: function () {
        if (!state.user) { toast("Войдите, чтобы собирать плейлисты."); return; }
        open = !open;
        if (open && !lists) { loadUserPlaylists(state.user.uid, true).then(function (l) { lists = l; draw(); }, function (e) { open = false; toast(errText(e)); draw(); }); }
        draw();
      } });
      host.append(btn);
      if (!open || !state.user) return;
      var box = el("div", { class: "pl-pop pop-panel", id: "pl-pop", role: "dialog", "aria-label": "В плейлист" },
        el("div", { class: "pop-head" }, el("strong", { text: "В плейлист" }),
          el("button", { type: "button", class: "pop-close", "aria-label": "Закрыть", text: "×", onclick: function () { setOpen(false); } })));
      if (!lists) { box.append(loadingState("Загружаем плейлисты…")); host.append(box); document.addEventListener("click", onDocClick); document.addEventListener("keydown", onKey); return; }
      lists.forEach(function (p) {
        var has = (p.numberIds || []).indexOf(nid) !== -1;
        var cb = el("input", { type: "checkbox", "aria-label": "Сохранить в плейлист «" + p.name + "»" }); cb.checked = has;
        cb.addEventListener("change", function () {
          if (busy) { cb.checked = !cb.checked; return; }
          var adding = cb.checked;
          var ids = (p.numberIds || []).filter(function (x) { return x !== nid; });
          if (adding) { if (ids.length >= PL_ITEMS) { cb.checked = false; toast("В плейлисте может быть до " + PL_ITEMS + " номеров."); return; } ids.push(nid); }
          busy = true;
          /* добавление идёт через лимит, убирание — без него */
          (adding ? plAddNumber(p, ids) : plSetItems(p, ids)).then(function () { busy = false; draw(); }, function (e) { busy = false; cb.checked = !cb.checked; toast(errText(e)); });
        });
        box.append(el("label", { class: "pl-row" }, cb, plStack(p.numberIds), el("span", { text: p.name })));
      });
      if (!lists.length) box.append(el("p", { class: "c-hint", text: "У вас пока нет плейлистов. Создайте первый:" }));
      var inp = el("input", { class: "c-input", type: "text", maxlength: "80", placeholder: "Новый плейлист", "aria-label": "Название нового плейлиста" });
      var msg = el("p", { class: "msg msg-err", hidden: true });
      var go = el("button", { type: "submit", class: "btn btn-s", text: "Создать и добавить" });
      box.append(el("form", { class: "pl-new", onsubmit: function (ev) {
        ev.preventDefault();
        var er = plNameError(inp.value);
        if (!er && lists.length >= PL_MAX) er = "Можно создать до " + PL_MAX + " плейлистов.";
        if (er) { msg.textContent = er; msg.hidden = false; return; }
        go.disabled = true;
        plCreate(inp.value.trim(), [nid]).then(function () { return loadUserPlaylists(state.user.uid, true); }).then(function (l) { lists = l; draw(); },
          function (e) { go.disabled = false; msg.textContent = errText(e); msg.hidden = false; });
      } }, el("div", { class: "c-row" }, inp, go), msg),
        el("p", { class: "c-hint" }, "Плейлисты видны всем на вашей странице."));
      host.append(box);
      document.addEventListener("click", onDocClick);
      document.addEventListener("keydown", onKey);
    }
    views.push(function () { if (!state.user) { open = false; lists = null; } draw(); });
    draw();
  }

  /* ------------------------------------------------------------ страница плейлиста
     Сюда ведёт «Открыть полностью» из карточки плейлиста: все номера с обложками. Плейлисты читают все, вход не нужен. */
  function initPlPage() {
    var box = document.getElementById("pl-page");
    if (!box) return;
    var pid = new URLSearchParams(location.search).get("id") || "";
    function load() {
      if (!pid) { clear(box).append(emptyState("Нет ссылки на плейлист", "Откройте страницу человека и выберите плейлист там.", el("a", { class: "btn btn-s", href: ROOT || "./", text: "Выбрать номер" }), "≡")); return Promise.resolve(); }
      return Promise.all([fb.f.getDoc(fdoc("playlists/" + pid)), catalogInfo()]).then(function (r) {
        var s = r[0], info = r[1];
        if (!s.exists()) { clear(box).append(emptyState("Плейлист не найден", "Возможно, владелец удалил его.", el("a", { class: "btn btn-s", href: ROOT || "./", text: "Выбрать номер" }), "≡")); return; }
        var p = s.data(), ids = p.numberIds || [], byId = {};
        (info.numbers || []).forEach(function (n) { byId[n.id] = n; });
        clear(box);
        box.append(
          el("h2", { class: "pl-page-title", text: p.name || "Плейлист" }),
          el("p", { class: "c-hint" }, "Плейлист пользователя ",
            el("a", { href: ROOT + "u/?id=" + encodeURIComponent(p.uid), text: p.ownerName || "Без имени" }),
            " · " + ids.length + " " + plural(ids.length, "номер", "номера", "номеров")));
        if (!ids.length) { box.append(emptyState("В плейлисте пока нет номеров", "Номера добавляются кнопкой «В плейлист» на странице номера.", el("a", { class: "btn btn-s", href: ROOT || "./", text: "Выбрать номер" }), "≡")); return; }
        var owner = !!(state.user && state.user.uid === p.uid);
        var tools = el("div", { class: "pl-page-tools" });
        tools.append(shareButton(null, p.name || "Плейлист", location.href, "Поделиться плейлистом"));
        var orderBox = null;
        if (owner && ids.length > 1) {
          var ordered = ids.slice();
          var orderOn = false;
          orderBox = el("div", { class: "pl-order", hidden: true });
          var tog = el("button", { type: "button", class: "btn btn-s btn-ghost", text: "Изменить порядок", onclick: function () {
            orderOn = !orderOn; tog.textContent = orderOn ? "Готово" : "Изменить порядок"; orderBox.hidden = !orderOn;
          } });
          tools.append(tog);
          function swapOrder(i, d) {
            var j = i + d; if (j < 0 || j >= ordered.length) return;
            var t = ordered[i]; ordered[i] = ordered[j]; ordered[j] = t;
            plSetItems({ id: p.id, numberIds: ordered }, ordered.slice()).then(function () { paintOrder(); }, function (e) { toast(errText(e)); });
          }
          function paintOrder() {
            clear(orderBox);
            ordered.forEach(function (id, i) {
              orderBox.append(el("div", { class: "pl-order-row" },
                el("span", { class: "pl-order-t", text: (byId[id] && byId[id].title) || info.titles[id] || id }),
                el("span", { class: "pl-order-b" },
                  el("button", { type: "button", class: "pl-move-btn", text: "↑", "aria-label": "Выше", disabled: i === 0, onclick: function () { swapOrder(i, -1); } }),
                  el("button", { type: "button", class: "pl-move-btn", text: "↓", "aria-label": "Ниже", disabled: i === ordered.length - 1, onclick: function () { swapOrder(i, 1); } }))));
            });
          }
          paintOrder();
        }
        box.append(tools);
        if (orderBox) box.append(orderBox);
        var grid = el("div", { class: "grid pl-page-grid" });
        ids.forEach(function (id) {
          var img = el("img", { src: ROOT + "img/" + encodeURIComponent(id) + "/card.webp", alt: "", width: "640", height: "480", loading: "lazy", decoding: "async" });
          img.addEventListener("error", function () { img.style.visibility = "hidden"; });
          var sub = byId[id] ? (byId[id].collective || byId[id].concert || "") : "";
          grid.append(el("div", { class: "card" },
            el("a", { class: "card-link", href: ROOT + "n/" + encodeURIComponent(id) + "/" },
              el("span", { class: "card-cover" }, img),
              el("span", { class: "card-title", text: (byId[id] && byId[id].title) || info.titles[id] || "Номер" })),
            sub ? el("p", { class: "card-sub", text: sub }) : null));
        });
        box.append(grid);
      }, function (e) {
        clear(box).append(errorState("Плейлист не загрузился: " + errText(e), function () { clear(box).append(loadingState("Загружаем плейлист…")); load(); }));
      });
    }
    load();
  }

  /* ------------------------------------------------------------ страница пользователя
     Создаётся сама для каждого, кто оставил комментарий: имя, фото и его комментарии.
     Если аккаунт подтверждён владельцем страницы человека, ссылка ведёт сразу на ту страницу. */
  function initUserPage() {
    var box = document.getElementById("user-page");
    if (!box) return;
    var uid = new URLSearchParams(location.search).get("id") || "";
    var data = null, info = null, claimsOf = {}, done = false, moved = false, loadErr = "";
    var tabsHost = el("div", { class: "ptabs" });

    function load(fresh) {
      if (!uid) { done = true; return Promise.resolve(); }
      return Promise.all([
        cached("user:claims:" + uid, TTL.requests, fresh === true, function () {
          return fb.f.getDocs(fb.f.query(fcol("claims"), fb.f.where("uid", "==", uid))).then(function (s) {
            var o = {}; s.forEach(function (d) { o[d.id] = d.data(); }); return o;
          });
        }).catch(function () { return {}; }),
        loadUserComments(uid).catch(function (e) { loadErr = errText(e); return null; }),
        loadAvatars([uid]),
        catalogInfo()
      ]).then(function (r) {
        claimsOf = r[0] || {}; data = r[1]; info = r[3];
        var pids = Object.keys(claimsOf).filter(function (p) { return claimsOf[p].status === "approved"; });
        if (pids.length && (location.hash || "") !== "#requests") { moved = true; location.replace(ROOT + "p/" + pids[0] + "/"); return; }
        done = true;
      });
    }
    function dismissed(pid) { try { return window.localStorage.getItem("sg:nomatch:" + uid + ":" + pid) === "1"; } catch (e) { return false; } }
    function dismiss(pid) { try { window.localStorage.setItem("sg:nomatch:" + uid + ":" + pid, "1"); } catch (e) { } }
    function refresh() { cdrop("user:claims:" + uid); return load(true).then(draw); }

    /* «Это ваша страница?»: в каталоге нашёлся человек с таким же именем */
    function matchCard(p, taken, ambiguous) {
      var nums = numbersOfPerson(info, p.name);
      var patr = el("input", { class: "c-input", type: "text", maxlength: "40", "aria-label": "Отчество", placeholder: ambiguous ? "Отчество (в каталоге есть тёзки)" : "Отчество (по желанию)" });
      var card = el("section", { class: "match-card" },
        el("h2", { text: "Это ваша страница?" }),
        el("p", { class: "match-name" }, el("a", { href: ROOT + "p/" + p.id + "/", text: p.name }),
          el("span", { class: "c-hint", text: nums.length ? " · номеров: " + nums.length : "" })));
      var ul = el("div", { class: "c-list match-nums" });
      nums.slice(0, 4).forEach(function (n) { ul.append(pcard(n.id, [el("p", { class: "c-head" }, numLink(info, n.id)), el("p", { class: "c-hint", text: n.concert || "" })])); });
      card.append(ul);
      if (nums.length > 4) card.append(el("p", { class: "c-hint" }, el("a", { href: ROOT + "p/" + p.id + "/", text: "Все номера на странице" })));
      if (taken) {
        card.append(el("p", { class: "msg", text: "На эту страницу уже подана заявка с другого аккаунта. Если вы не тот человек, нажмите «Нет, не моя»." }));
      } else {
        card.append(patr);
      }
      var row = el("div", { class: "c-row" });
      if (!taken) row.append(el("button", { type: "button", class: "btn", text: "Да, это моя страница", onclick: function (ev) {
        var pt = patr.value.trim().replace(/\s+/g, " ");
        if (ambiguous && !pt) { note(card, "Впишите отчество: в каталоге есть человек с таким же именем и фамилией.", "err"); patr.focus(); return; }
        ev.target.disabled = true;
        submitClaim(p.id, pt).then(function () { toast("Заявка отправлена администратору."); return refresh(); },
          function (e) { ev.target.disabled = false; note(card, e && e.code === "permission-denied" ? "Страница ещё не передана сервису. Попробуйте позже." : errText(e), "err"); });
      } }));
      row.append(el("button", { type: "button", class: "btn btn-ghost", text: "Нет, не моя", onclick: function () { dismiss(p.id); card.remove(); } }));
      card.append(row);
      if (!taken) card.append(el("p", { class: "c-hint", text: "После заявки страница будет «не подтверждена», пока её не проверит администратор." }));
      return card;
    }
    function drawMatches(host) {
      var ms = matchPeople(info, state.user.displayName || "").filter(function (p) { return !dismissed(p.id); });
      if (!ms.length) return;
      Promise.all(ms.map(function (p) {
        return fb.f.getDoc(fdoc("claims/" + p.id)).then(function (d) { return d.exists() ? d.data() : null; }, function () { return null; });
      })).then(function (taken) {
        ms.forEach(function (p, i) { host.append(matchCard(p, taken[i], ms.length > 1)); });
      });
    }
    function searchBox() {
      var inp = el("input", { class: "c-input", type: "text", list: "pu-people", placeholder: "Фамилия и имя", "aria-label": "Найти свою страницу", autocomplete: "off" });
      var dl = el("datalist", { id: "pu-people" });
      (info.people || []).forEach(function (p) { dl.append(el("option", { value: p.name })); });
      var msg = el("p", { class: "msg msg-err", hidden: true });
      var go = function () {
        var v = nrm(inp.value), hit = (info.people || []).filter(function (p) { return nrm(p.name) === v; })[0] || matchPeople(info, inp.value)[0];
        if (hit) { location.href = ROOT + "p/" + hit.id + "/"; return; }
        msg.textContent = "Такой страницы нет. Выберите имя из подсказки."; msg.hidden = false;
      };
      return el("details", { class: "edit-box" }, el("summary", { text: "Найти свою страницу среди участников" }),
        el("p", { class: "c-hint", text: "Выступали под другой фамилией? Найдите страницу по прежнему имени и нажмите «Это моя страница»." }),
        el("div", { class: "c-row" }, inp, dl, el("button", { type: "button", class: "btn btn-s", text: "Открыть", onclick: go })), msg);
    }

    function draw() {
      clear(box);
      if (!uid) { box.append(el("p", { class: "c-hint", text: "Не указан пользователь." })); return; }
      if (!done || moved) { box.append(loadingState("Загружаем страницу…")); return; }
      if (loadErr) {
        box.append(errorState("Страница не загрузилась: " + loadErr, function () {
          loadErr = ""; cdrop("user:comments3:" + uid); load(true).then(draw);
        }));
        return;
      }
      var self = !!(state.user && state.user.uid === uid);
      if (self && !state.ready) { box.append(loadingState("Загружаем страницу…")); return; }
      if (self && approvedPids().length) { location.replace(ownPageUrl()); return; }
      var cl = self ? state.claims : claimsOf;
      var pend = Object.keys(cl || {}).filter(function (p) { return cl[p].status === "pending"; });
      var list = ((data && data.list) || []).slice().sort(function (a, b) { return tsMs(b.createdAt) - tsMs(a.createdAt); });
      var name = nicks[uid] || realNames[uid] || (list.length && list[0].authorName) || (self && myName()) || "Пользователь";
      document.title = document.title.replace(/^[^:]*:/, name + ":");
      var ttl = el("div", null, el("h1", { text: name }));
      if (pend.length) {
        ttl.append(el("p", { class: "user-pend" }, el("span", { class: "badge badge-off", text: "Не подтверждено" }), " ",
          el("a", { href: ROOT + "p/" + pend[0] + "/", text: "страница «" + (peopleNames[pend[0]] || pend[0]) + "»" })));
      } else if (self) ttl.append(el("p", { class: "c-hint", text: "Это ваша страница. Её видят все, кто нажмёт на ваше имя." }));
      var stats = el("ul", { class: "pstats" }), commLi = el("li", { hidden: true });
      stats.append(commLi); ttl.append(stats);
      commentCount(uid).then(function (n) {
        clear(commLi).append(el("b", { text: String(n) }), " " + plural(n, "комментарий", "комментария", "комментариев"));
        commLi.hidden = false;
      }, function () { });
      var soc = socialRow(userLinks[uid]); if (soc) ttl.append(soc);
      box.append(el("div", { class: "user-head" }, avatarNode(uid, name, "l"), ttl));

      if (self) {
        if (pend.length) {
          box.append(el("p", { class: "msg", text: "Заявка на страницу «" + (peopleNames[pend[0]] || pend[0]) + "» отправлена администратору. Пока она не подтверждена, у вас эта временная страница. После подтверждения они объединятся." }),
            el("button", { type: "button", class: "linkbtn", text: "Отозвать заявку", onclick: function () { withdrawClaim(pend[0]).then(refresh, function (e) { toast(errText(e)); }); } }));
        } else {
          var mh = el("div", { class: "match-host" });
          box.append(mh); drawMatches(mh);
          box.append(searchBox());
        }
        box.append(el("div", { class: "c-row" }, shareButton("", name, location.href),
          el("a", { class: "btn btn-s btn-ghost", href: ROOT + "settings/", text: "Настройки профиля" })));
      }
      box.append(tabsHost);
      mountTabs(tabsHost, { uid: uid, name: name, self: self });
    }
    views.push(draw);
    load().then(draw);
  }

  /* ------------------------------------------------------------ страница пользователя: общие части */
  /* Имя и фамилия сравниваются по первым двум словам, в любом порядке («Белоусова Виктория» = «Виктория Белоусова») */
  function nameKeys(full) {
    var t = nrm(full).split(" ").filter(Boolean);
    if (t.length < 2) return [nrm(full)];
    var a = t.slice(0, 2);
    return [a.join(" "), a.slice().reverse().join(" ")];
  }
  function matchPeople(info, name) {
    if (nrm(name).split(" ").filter(Boolean).length < 2) return [];
    var keys = nameKeys(name);
    return (info.people || []).filter(function (p) { return nameKeys(p.name).some(function (k) { return keys.indexOf(k) !== -1; }); });
  }
  function numbersOfPerson(info, name) {
    var key = nrm(name);
    return (info.numbers || []).filter(function (n) {
      return (n.performers || []).concat(n.choreographers || []).some(function (x) { return nrm(x) === key; });
    });
  }
  /* Заявка «это моя страница»: отчество (если нужно) дописывается к имени заявки, чтобы администратор мог отличить тёзок */
  function submitClaim(pid, patronymic) {
    var u = state.user, nm = (u.displayName || "Без имени") + (patronymic ? " " + patronymic : "");
    return fb.f.setDoc(fdoc("claims/" + pid), { uid: u.uid, name: nm.slice(0, 100), status: "pending", createdAt: fb.f.serverTimestamp() })
      .then(function () { cdrop("admin:"); return loadMe(u, true); }).then(function () { drawAuth(); });
  }
  function withdrawClaim(pid) {
    return fb.f.deleteDoc(fdoc("claims/" + pid)).then(function () { cdrop("admin:"); return loadMe(state.user, true); }).then(function () { drawAuth(); });
  }
  /* Окно обрезки фото: двигать пальцем или мышью, менять размер ползунком, колесом или щипком. Результат — квадрат 512 px. */
  function cropDialog(file) {
    return new Promise(function (ok, bad) {
      var url = URL.createObjectURL(file), img = new Image();
      var cancel = function () { var e = new Error("cancel"); e.cancelled = true; bad(e); };
      img.onerror = function () { URL.revokeObjectURL(url); bad(new Error("Не удалось открыть изображение.")); };
      img.onload = function () {
        var W = img.naturalWidth, H = img.naturalHeight;
        var S = Math.max(220, Math.min(320, Math.floor(Math.min(window.innerWidth, window.innerHeight) * 0.78)));
        var base = S / Math.min(W, H), zoom = 1, x = 0, y = 0;
        var pic = el("img", { class: "crop-img", alt: "", draggable: "false", src: url, style: "width:" + W + "px;height:" + H + "px" });
        var frame = el("div", { class: "crop-frame" });
        var stage = el("div", { class: "crop-stage", style: "width:" + S + "px;height:" + S + "px", tabindex: "0", "aria-label": "Область фото: перетащите, чтобы сдвинуть" }, pic, frame);
        var range = el("input", { type: "range", class: "crop-zoom", min: "1", max: "4", step: "0.01", value: "1", "aria-label": "Масштаб" });
        var okBtn = el("button", { type: "button", class: "btn", text: "Готово" });
        var noBtn = el("button", { type: "button", class: "btn btn-ghost", text: "Отмена" });
        var ov = el("div", { class: "crop-ov", role: "dialog", "aria-modal": "true", "aria-label": "Настройка фото" },
          el("div", { class: "crop-box" }, el("h2", { text: "Фото профиля" }),
            el("p", { class: "c-hint", text: "Подвиньте фото и выберите размер. В круге останется то, что будет видно." }),
            stage, el("div", { class: "crop-zoom-row" }, el("span", { "aria-hidden": "true", text: "−" }), range, el("span", { "aria-hidden": "true", text: "+" })),
            el("div", { class: "c-row" }, okBtn, noBtn)));
        function clamp() {
          var sc = base * zoom;
          x = Math.min(0, Math.max(S - W * sc, x));
          y = Math.min(0, Math.max(S - H * sc, y));
        }
        function paint() { clamp(); pic.style.transform = "translate(" + x + "px," + y + "px) scale(" + (base * zoom) + ")"; range.value = String(zoom); }
        function setZoom(z, px, py) {   // масштаб вокруг точки (px, py) внутри окна
          z = Math.min(4, Math.max(1, z));
          var o = base * zoom, n = base * z;
          x = px - (px - x) * n / o; y = py - (py - y) * n / o;
          zoom = z; paint();
        }
        x = (S - W * base) / 2; y = (S - H * base) / 2; paint();
        var ptr = {}, last = null;
        function dist() { var k = Object.keys(ptr); return Math.hypot(ptr[k[0]].x - ptr[k[1]].x, ptr[k[0]].y - ptr[k[1]].y); }
        stage.addEventListener("pointerdown", function (e) {
          try { stage.setPointerCapture(e.pointerId); } catch (er) { }
          ptr[e.pointerId] = { x: e.clientX, y: e.clientY };
          last = Object.keys(ptr).length === 2 ? { d: dist(), z: zoom } : null;
          stage.classList.add("is-drag");
        });
        stage.addEventListener("pointermove", function (e) {
          var p = ptr[e.pointerId]; if (!p) return;
          var n = Object.keys(ptr).length;
          if (n === 1) { x += e.clientX - p.x; y += e.clientY - p.y; p.x = e.clientX; p.y = e.clientY; paint(); }
          else if (n === 2) {
            p.x = e.clientX; p.y = e.clientY;
            if (last && last.d > 0) setZoom(last.z * dist() / last.d, S / 2, S / 2);
          }
        });
        function up(e) { delete ptr[e.pointerId]; last = null; if (!Object.keys(ptr).length) stage.classList.remove("is-drag"); }
        stage.addEventListener("pointerup", up); stage.addEventListener("pointercancel", up);
        stage.addEventListener("wheel", function (e) { e.preventDefault(); setZoom(zoom * (e.deltaY < 0 ? 1.08 : 1 / 1.08), S / 2, S / 2); }, { passive: false });
        stage.addEventListener("keydown", function (e) {
          var st = 12, k = e.key;
          if (k === "ArrowLeft") x += st; else if (k === "ArrowRight") x -= st; else if (k === "ArrowUp") y += st; else if (k === "ArrowDown") y -= st;
          else if (k === "+" || k === "=") { setZoom(zoom * 1.1, S / 2, S / 2); e.preventDefault(); return; }
          else if (k === "-") { setZoom(zoom / 1.1, S / 2, S / 2); e.preventDefault(); return; }
          else return;
          e.preventDefault(); paint();
        });
        range.addEventListener("input", function () { setZoom(Number(range.value), S / 2, S / 2); });
        var prevFocus = document.activeElement, prevOverflow = document.body.style.overflow;
        function close() { document.removeEventListener("keydown", onKey, true); ov.remove(); document.body.style.overflow = prevOverflow; URL.revokeObjectURL(url); try { prevFocus && prevFocus.focus(); } catch (er) { } }
        function onKey(e) { if (e.key === "Escape") { e.stopPropagation(); close(); cancel(); } }
        noBtn.addEventListener("click", function () { close(); cancel(); });
        ov.addEventListener("pointerdown", function (e) { if (e.target === ov) { close(); cancel(); } });
        okBtn.addEventListener("click", function () {
          var sc = base * zoom, c = document.createElement("canvas"); c.width = c.height = 512;
          var g = c.getContext("2d"); g.fillStyle = "#fff"; g.fillRect(0, 0, 512, 512);
          g.drawImage(img, -x / sc, -y / sc, S / sc, S / sc, 0, 0, 512, 512);
          c.toBlob(function (b) {
            close();
            if (b) ok(b); else bad(new Error("Не удалось обработать фото."));
          }, "image/jpeg", 0.92);
        });
        document.addEventListener("keydown", onKey, true);
        document.body.style.overflow = "hidden";
        document.body.append(ov);
        okBtn.focus();
      };
      img.src = url;
    });
  }

  /* уменьшаем фото до 192 px: Storage не нужен, картинка хранится строкой в профиле */
  function shrink(file, side, limit) {
    side = side || 192; limit = limit || 100000;
    return new Promise(function (ok, bad) {
      var img = new Image(), url = URL.createObjectURL(file);
      img.onload = function () {
        var s = side, c = document.createElement("canvas"); c.width = c.height = s;
        var sq = Math.min(img.width, img.height), sx = (img.width - sq) / 2, sy = (img.height - sq) / 3;
        c.getContext("2d").drawImage(img, sx, Math.max(0, sy), sq, sq, 0, 0, s, s);
        URL.revokeObjectURL(url);
        var q = 0.85, d = c.toDataURL("image/jpeg", q);
        while (d.length > limit && q > 0.3) { q -= 0.15; d = c.toDataURL("image/jpeg", q); }
        d.length > limit * 1.2 ? bad(new Error("Фото слишком тяжёлое. Выберите другое.")) : ok(d);
      };
      img.onerror = function () { URL.revokeObjectURL(url); bad(new Error("Не удалось открыть изображение.")); };
      img.src = url;
    });
  }

  /* ------------------------------------------------------------ кабинет */
  function initAccount() {
    var box = document.getElementById("account");
    if (!box) return;
    var names = {}, catalog = null, pending = [], approved = [], syncMsg = "", buzzMsg = "";
    var myProfiles = {};   // pid → профиль страницы, которой владеет этот аккаунт

    function loadMine() {
      myProfiles = {};
      if (!state.user) return Promise.resolve();
      return Promise.all(approvedPids().map(function (pid) {
        return ownProfile(pid).then(function (p) { myProfiles[pid] = p || {}; }, function () { myProfiles[pid] = {}; });
      }));
    }

    function loadCatalog() {
      if (catalog) return Promise.resolve(catalog);
      return fetch(ROOT + "catalog.json", { cache: "no-store" }).then(function (r) { return r.json(); }).then(function (j) {
        catalog = j; (j.people || []).forEach(function (p) { names[p.id] = p.name; }); return j;
      }, function () { return null; });
    }
    function nameOf(pid) { return names[pid] || pid; }

    function loadAdmin() {
      if (!state.admin) return Promise.resolve();
      return fb.f.getDocs(fcol("claims")).then(function (s) {
        pending = []; approved = [];
        s.forEach(function (d) { var x = d.data(); x.id = d.id; (x.status === "pending" ? pending : approved).push(x); });
      }, function (e) { syncMsg = errText(e); });
    }

    /* Список людей и номеров из catalog.json переносится в сервис: по нему правила узнают постановщиков. */
    function sync(force) {
      return loadCatalog().then(function (cat) {
        if (!cat || !cat.people) throw new Error("Не удалось прочитать catalog.json.");
        return fb.f.getDoc(fdoc("meta/sync")).then(function (m) {
          if (!force && m.exists() && m.data().hash === cat.sync_hash) return "Список уже актуален.";
          var people = cat.people, nums = cat.numbers;
          return Promise.all([fb.f.getDocs(fcol("people")), fb.f.getDocs(fcol("numbers"))]).then(function (old) {
            var ops = [];
            people.forEach(function (p) { ops.push(["set", "people/" + p.id, { name: p.name, nameKey: norm(p.name), isDirector: !!p.director }]); });
            nums.forEach(function (n) { ops.push(["set", "numbers/" + n.id, { title: n.title, directors: n.director_ids || [] }]); });
            var keepP = {}, keepN = {};
            people.forEach(function (p) { keepP[p.id] = 1; }); nums.forEach(function (n) { keepN[n.id] = 1; });
            old[0].forEach(function (d) { if (!keepP[d.id]) ops.push(["del", "people/" + d.id]); });
            old[1].forEach(function (d) { if (!keepN[d.id]) ops.push(["del", "numbers/" + d.id]); });
            ops.push(["set", "meta/sync", { hash: cat.sync_hash, generated: cat.generated || "", at: fb.f.serverTimestamp() }]);
            var chunks = [];
            for (var i = 0; i < ops.length; i += 400) chunks.push(ops.slice(i, i + 400));
            return chunks.reduce(function (p, chunk) {
              return p.then(function () {
                var b = fb.f.writeBatch(fb.db);
                chunk.forEach(function (o) { o[0] === "set" ? b.set(fdoc(o[1]), o[2]) : b.delete(fdoc(o[1])); });
                return b.commit();
              });
            }, Promise.resolve()).then(function () { return "Список обновлён: людей " + people.length + ", номеров " + nums.length + "."; });
          });
        });
      });
    }

    /* своя фотография: сжимается в браузере и хранится строкой. Одно фото на аккаунт и на все его подтверждённые страницы. */
    function avatarBox() {
      var u = state.user, wrap = el("div", { class: "avatar-edit" });
      var file = el("input", { type: "file", accept: "image/*", "aria-label": "Выбрать фото", hidden: true, onchange: function () {
        var f = file.files[0]; if (!f) return;
        file.value = "";
        avatarLimitLeft().then(function () { return cropDialog(f); }).then(function (blob) {
          note(wrap, "Загружаем…");
          return setMyAvatar(blob).then(function () { note(wrap, "Фото сохранено.", "ok"); return loadMine(); }).then(draw);
        }).catch(function (e) {
          if (e && e.cancelled) return;
          note(wrap, e && e.code ? errText(e) : (e && e.message) || "Не удалось загрузить фото.", "err");
        });
      } });
      var on = approvedPids().length ? " и на вашей странице" : "";
      wrap.append(avatarNode(u.uid, myName(), "l"),
        el("div", null,
          el("button", { type: "button", class: "btn btn-s", text: avatars[u.uid] ? "Заменить фото" : "Загрузить фото", onclick: function () { file.click(); } }),
          avatars[u.uid] && el("button", { type: "button", class: "linkbtn", text: "Убрать фото", onclick: function () { clearMyAvatar().then(loadMine).then(draw, function (e) { note(wrap, errText(e), "err"); }); } }),
          el("p", { class: "c-hint", text: "Фото видно рядом с вашими комментариями" + on + ". Менять фото можно до " + LIM.avatars + " раз в месяц. Подойдёт любая картинка, она сожмётся и обрежется до квадрата." }),
          avatarStatus[state.user.uid] === "pending" ? el("p", { class: "c-hint", text: "Фото на проверке: администратор увидит его в кабинете и одобрит или отклонит. Пока оно нигде не показывается." }) : null,
          avatarStatus[state.user.uid] === "rejected" ? el("p", { class: "c-hint", text: "Фото отклонено модератором — загрузите другое." }) : null),
        file);
      return wrap;
    }

    function draw() {
      clear(box);
      if (!state.ready) { box.append(loadingState("Загружаем кабинет…")); return; }
      if (!state.user) {
        box.append(signInPrompt("Войдите, чтобы вести свою страницу"));
        return;
      }
      box.append(el("p", { class: "lead", text: myName() + (state.admin ? ". Вы администратор." : "") }));
      box.append(avatarBox());
      var nameIn = el("input", { class: "c-input", type: "text", maxlength: "40", "aria-label": "Имя в комментариях" });
      nameIn.value = myName();
      var nameBox = el("details", { class: "edit-box" }, el("summary", { text: "Изменить имя" }),
        el("label", null, "Имя или ник в комментариях", nameIn),
        el("p", { class: "c-hint", text: "Имя на вашей странице не меняется. Если оно отличается от ника, в комментариях оно появится в скобках после ника. Менять можно до " + LIM.renames + " раз в месяц." }),
        el("button", { type: "button", class: "btn btn-s", text: "Сохранить имя", onclick: function () {
          var nm = nameIn.value.trim().replace(/\s+/g, " ");
          if (nm.length < 2) { note(nameBox, "Имя слишком короткое.", "err"); return; }
          var bad = findProfanity(nm);
          if (bad) { note(nameBox, "Мат не проходит: слово «" + bad + "».", "err"); return; }
          setMyNick(nm).then(function () { note(nameBox, "Имя сохранено.", "ok"); draw(); }, function (e) { note(nameBox, errText(e), "err"); });
        } }));
      box.append(nameBox);
      var viaPass = state.user.providerData.some(function (p) { return p.providerId === "password"; });
      if (viaPass && !state.user.emailVerified) {
        box.append(el("p", { class: "c-hint", text: "E-mail " + state.user.email + " пока не подтверждён." }),
          el("button", { type: "button", class: "linkbtn", text: "Отправить письмо ещё раз", onclick: function (ev) {
            fb.a.sendEmailVerification(state.user).then(function () { ev.target.textContent = "Письмо отправлено"; }, function (e) { toast(errText(e)); }); } }));
      }
      var mineIds = Object.keys(state.claims);
      box.append(el("h2", { text: "Мои страницы" }));
      if (!mineIds.length) box.append(el("p", { class: "c-hint", text: "Пока нет. Откройте свою страницу в каталоге и нажмите «Это моя страница». После подтверждения она станет вашим кабинетом: фото и описание общие, а ссылкой на страницу можно делиться." }));
      else {
        var ul = el("div", { class: "my-pages" });
        mineIds.forEach(function (pid) {
          var ok = state.claims[pid].status === "approved", pr = myProfiles[pid] || {};
          var shown = pr.avatar || avatars[state.user.uid] || "";
          var card = el("div", { class: "my-page" },
            shown ? el("img", { class: "avatar avatar-l", src: shown, alt: "" }) : avatarNode(state.user.uid, nameOf(pid), "l"),
            el("div", { class: "my-page-body" },
              el("div", null, el("a", { href: ROOT + "p/" + pid + "/", text: nameOf(pid) }), " ",
                el("span", { class: "badge" + (ok ? "" : " badge-off"), text: ok ? "подтверждена" : "ждёт подтверждения" })),
              ok && pr.bio ? el("p", { class: "c-hint my-page-bio", text: pr.bio.length > 160 ? pr.bio.slice(0, 160) + "…" : pr.bio }) : null,
              ok ? el("div", { class: "c-row" }, shareButton(pid, nameOf(pid)), el("a", { class: "btn btn-s btn-ghost", href: ROOT + "p/" + pid + "/", text: "Открыть страницу" })) : null),
            ok ? el("details", { class: "edit-box my-page-edit" }, el("summary", { text: "Описание, ссылка и фото" }),
              profileEditor(pid, pr, "", true, function () { loadMine().then(draw); })) : null);
          ul.append(card);
        });
        box.append(ul);
      }
      if (state.admin) {
        box.append(el("div", { class: "adm-entry" },
          el("div", { class: "adm-entry-t" }, "Администратор"),
          el("p", { class: "c-hint", text: "Правка номеров и концертов прямо в таблице каталога: изменения уходят в Google Таблицу, потом сайт пересобирается." }),
          el("div", { class: "c-row" },
            el("a", { class: "btn btn-s", href: ROOT + "admin/", text: "Правка каталога" }),
            el("a", { class: "btn btn-s btn-ghost", href: ROOT + "add/", text: "Добавить номер или концерт" }))));
        box.append(el("h2", { text: "Заявки на подтверждение" }));
        if (!pending.length) box.append(el("p", { class: "c-hint", text: "Новых заявок нет." }));
        else {
          var pl = el("ul", { class: "acc-list" });
          pending.forEach(function (c) {
            pl.append(el("li", null, el("a", { href: ROOT + "p/" + c.id + "/", text: nameOf(c.id) }), " ← аккаунт «" + c.name + "» ",
              el("button", { type: "button", class: "btn btn-s", text: "Подтвердить", onclick: function () { approveClaim(c.id, c.uid).then(reload); } }), " ",
              el("button", { type: "button", class: "linkbtn", text: "Отклонить", onclick: function () { fb.f.deleteDoc(fdoc("claims/" + c.id)).then(reload); } })));
          });
          box.append(pl);
        }
        box.append(el("h2", { text: "Подтверждённые страницы" }));
        if (!approved.length) box.append(el("p", { class: "c-hint", text: "Пока нет." }));
        else {
          var al = el("ul", { class: "acc-list" });
          approved.forEach(function (c) {
            al.append(el("li", null, el("a", { href: ROOT + "p/" + c.id + "/", text: nameOf(c.id) }), " ← «" + c.name + "» ",
              el("button", { type: "button", class: "linkbtn", text: "Отозвать", onclick: function () { if (confirm("Отозвать доступ у «" + c.name + "»?")) fb.f.deleteDoc(fdoc("claims/" + c.id)).then(reload); } })));
          });
          box.append(al);
        }
        box.append(el("h2", { text: "Список людей и номеров" }),
          el("p", { class: "c-hint", text: "Сервис узнаёт постановщиков из таблицы. После правок в таблице и обновления сайта нажмите кнопку, чтобы передать ему новый список. Это нужно, например, когда добавили нового постановщика." }),
          el("button", { type: "button", class: "btn", text: "Обновить список", onclick: function (ev) {
            ev.target.disabled = true; syncMsg = "Обновляем…"; draw();
            sync(true).then(function (m) { syncMsg = m; }, function (e) { syncMsg = errText(e); }).then(draw);
          } }), el("p", { class: "msg", text: syncMsg, hidden: !syncMsg }),
          el("h2", { text: "Самое обсуждаемое и оценки" }),
          el("p", { class: "c-hint", text: "Счётчики комментариев и итоги оценок по номерам ведутся сами. Если они разошлись с жизнью (после обновления правил базы, после ручного удаления в консоли, при первом запуске), нажмите кнопку: сервис один раз прочитает все видимые комментарии и все оценки сайта и пересчитает итоги. Это самое дорогое действие для бесплатного лимита Firebase (50 000 чтений в сутки), поэтому не чаще раза в неделю." }),
          el("p", { class: "c-hint", text: recountWhen() }),
          el("button", { type: "button", class: "btn", text: "Пересчитать обсуждаемое и оценки", onclick: function (ev) {
            if (!confirm("Сервис прочитает все видимые комментарии и все оценки сайта. Чем их больше, тем больше расход бесплатного лимита чтений. " + recountWhen() + " Пересчитать сейчас?")) return;
            ev.target.disabled = true; buzzMsg = "Считаем…"; draw();
            recountBuzz().then(function (m) { buzzMsg = m; }, function (e) { buzzMsg = errText(e); }).then(function () { cdrop("hot:"); draw(); });
          } }), el("p", { class: "msg", text: buzzMsg, hidden: !buzzMsg }));
      }
      box.append(el("h2", { text: "Выход" }),
        el("button", { type: "button", class: "btn btn-s", text: "Выйти из аккаунта", onclick: signOut }));
    }
    function reload() { loadMe(state.user, true).then(loadAdmin).then(loadMine).then(draw); }
    views.push(function () {
      if (state.ready && state.user && !state.admin) { location.replace(ownPageUrl()); return; }   // у обычных пользователей кабинет заменила собственная страница
      draw();
      loadMine().then(draw);
      loadCatalog().then(function () {
        if (!state.admin) return draw();
        return sync(false).then(function (m) { syncMsg = /обновлён/.test(m) ? m : ""; }, function (e) { syncMsg = errText(e); }).then(loadAdmin).then(draw);
      });
    });
  }


  /* пересчёт счётчиков по всем видимым комментариям и сводок по всем оценкам (только администратор).
     Читает ВСЕ видимые комментарии и ВСЕ оценки сайта: это самое дорогое действие для бесплатного лимита, нажимать редко. */
  var RECOUNT_KEY = "sg:lastRecount";
  function lastRecount() { try { var t = +store().getItem(RECOUNT_KEY); return t ? t : 0; } catch (e) { return 0; } }
  function recountWhen() {
    var t = lastRecount();
    if (!t) return "Пересчёт на этом устройстве ещё не запускали.";
    var d = new Date(t), p = function (x) { return (x < 10 ? "0" : "") + x; };
    return "Последний пересчёт с этого устройства: " + p(d.getDate()) + "." + p(d.getMonth() + 1) + "." + d.getFullYear() + " " + p(d.getHours()) + ":" + p(d.getMinutes()) + ".";
  }
  function recountBuzz() {
    var cw = weekOf(Date.now()), by = {}, n = 0, rated = {}, rn = 0, reads = 0;
    return fb.f.getDocs(fb.f.query(fcol("comments"), fb.f.where("status", "==", "visible"))).then(function (s) {
      reads += s.size;
      s.forEach(function (d) {
        var x = d.data(); if (!x.numberId) return;
        var o = by[x.numberId] || (by[x.numberId] = { total: 0, w: 0 });
        o.total++; n++;
        if (x.createdAt && x.createdAt.toMillis && weekOf(x.createdAt.toMillis()) === cw) o.w++;
      });
      return fb.f.getDocs(fcol("buzz"));
    }).then(function (old) {
      reads += old.size;
      old.forEach(function (d) { if (!by[d.id]) by[d.id] = { total: 0, w: 0 }; });
      var ids = Object.keys(by), jobs = [];
      for (var i = 0; i < ids.length; i += 400) {
        var b = fb.f.writeBatch(fb.db);
        ids.slice(i, i + 400).forEach(function (id) { b.set(buzzRef(id), { total: by[id].total, wkn: cw * 10000 + Math.min(by[id].w, 9999) }); });
        jobs.push(b.commit());
      }
      return Promise.all(jobs);
    }).then(function () {
      return fb.f.getDocs(fcol("ratings"));
    }).then(function (rs) {
      reads += rs.size;
      rs.forEach(function (d) {
        var x = d.data(), id = x.numberId;
        if (!id || !AGG_KEYS.every(function (k) { return typeof x[k] === "number" && x[k] >= 1 && x[k] <= 5; })) return;   // неполные оценки в сводку не входят
        var o = rated[id] || (rated[id] = { n: 0, absent: 0, idea: 0, comp: 0, perf: 0, stage: 0, overall: 0 });
        o.n++; rn++;
        if (x.ctx === "absent") o.absent++;
        AGG_KEYS.forEach(function (k) { o[k] += x[k]; });
      });
      return fb.f.getDocs(fcol("rateAgg"));
    }).then(function (old) {
      reads += old.size;
      old.forEach(function (d) { if (!rated[d.id]) rated[d.id] = { n: 0, absent: 0, idea: 0, comp: 0, perf: 0, stage: 0, overall: 0 }; });
      var ids = Object.keys(rated), jobs = [];
      for (var i = 0; i < ids.length; i += 400) {
        var b = fb.f.writeBatch(fb.db);
        ids.slice(i, i + 400).forEach(function (id) { b.set(fdoc("rateAgg/" + id), rated[id]); });
        jobs.push(b.commit());
      }
      return Promise.all(jobs);
    }).then(function () {
      try { store().setItem(RECOUNT_KEY, String(Date.now())); } catch (e) { }
      cdrop("ragg:");
      return "Готово: комментариев — " + n + " (номеров " + Object.keys(by).length + "), оценок — " + rn + " (номеров " + Object.keys(rated).length + "). Прочитано документов: " + reads + ".";
    });
  }

  /* ------------------------------------------------------------ самое обсуждаемое: полоса на главной и страница /hot/ */
  function hotMeta() { try { return JSON.parse(document.getElementById("hot-json").textContent) || {}; } catch (e) { return {}; } }
  function loadHot(kind, lim, fresh) {
    var base = weekOf(Date.now()) * 10000;
    return cached("hot:" + kind + lim + (kind === "w" ? ":" + weekOf(Date.now()) : ""), TTL.pub, fresh === true, function () {
      var q = kind === "w"
        ? fb.f.query(fcol("buzz"), fb.f.where("wkn", ">", base), fb.f.orderBy("wkn", "desc"), fb.f.limit(lim))
        : fb.f.query(fcol("buzz"), fb.f.where("total", ">", 0), fb.f.orderBy("total", "desc"), fb.f.limit(lim));
      return fb.f.getDocs(q).then(function (s) {
        return s.docs.map(function (d) { var x = d.data(); return { id: d.id, n: kind === "w" ? (x.wkn || 0) - base : x.total || 0 }; });
      });
    });
  }
  function hotWord(n) { return n + " " + plural(n, "комментарий", "комментария", "комментариев"); }
  function hotCard(meta, it, tag) {
    var m = meta[it.id];
    if (!m) return null;
    var img = el("img", { src: ROOT + "img/" + encodeURIComponent(it.id) + "/card.webp", width: "160", height: "120", alt: "", loading: "lazy", decoding: "async" });
    return el("a", { class: "hot-card", href: ROOT + "n/" + encodeURIComponent(it.id) + "/" }, img,
      el("span", { class: "hot-t" }, el("b", { text: m[0] }), m[1] ? el("small", { text: m[1] }) : null, el("small", { text: m[2] || "" }),
        el("span", { class: "hot-n", text: hotWord(it.n) })));
  }
  function initHot() {
    var strip = document.getElementById("hot-strip"), page = document.getElementById("hot-page");
    if (!strip && !page) return;
    var meta = hotMeta();
    if (strip) {
      /* данные берутся с сервера только когда человек раскрыл блок; после обновления страницы блок снова свёрнут */
      var row = document.getElementById("hot-row"), done = false;
      var openStrip = function () {
        if (done || !strip.open) return;
        done = true;
        clear(row).append(el("li", { class: "hot-wait" }, skeletonList(2, "hot")));
        loadHot("a", 5).then(function (arr) {
          var cards = (arr || []).map(function (it) { return hotCard(meta, it); }).filter(Boolean);
          clear(row);
          if (!cards.length) { row.append(el("li", { class: "hot-wait" }, emptyState("Пока никто не комментировал", "Откройте номер и напишите первым.", el("a", { class: "btn btn-s", href: ROOT || "./", text: "Выбрать номер" }), "✎"))); return; }
          cards.forEach(function (c) { row.append(el("li", null, c)); });
        }, function (e) {
          done = false;
          clear(row).append(el("li", { class: "hot-wait" }, errorState("Не удалось загрузить: " + errText(e), openStrip)));
        });
      };
      strip.addEventListener("toggle", openStrip);
    }
    if (page) {
      var wk = document.getElementById("hot-week"), all = document.getElementById("hot-all");
      var fill = function (box, kind, lim, emptyTitle, emptyText) {
        clear(box).append(skeletonList(3, "hot"));
        return loadHot(kind, lim).then(function (arr) {
          var items = (arr || []).filter(function (it) { return meta[it.id]; }).map(function (it, i) {
            return el("li", null, el("span", { class: "hot-rank", text: String(i + 1) }), hotCard(meta, it));
          });
          clear(box);
          if (!items.length) { box.append(emptyState(emptyTitle, emptyText, el("a", { class: "btn btn-s", href: ROOT || "./", text: "Выбрать номер" }), "✎")); return; }
          var ol = el("ol", { class: "hot-list" });
          items.forEach(function (li) { ol.append(li); });
          box.append(ol);
        }, function (e) { clear(box).append(errorState("Не удалось загрузить: " + errText(e), function () { fill(box, kind, lim, emptyTitle, emptyText); })); });
      };
      fill(wk, "w", 5, "На этой неделе пока тихо", "Комментарии, оставленные с понедельника, появятся здесь. Откройте номер и напишите первым.");
      fill(all, "a", 20, "Пока никто не комментировал", "Когда появятся комментарии, здесь будут самые обсуждаемые номера.");
    }
  }

  /* ------------------------------------------------------------ настройки профиля
     Здесь всё личное: фото, ник, соцсети, «о себе», лимиты и выход. Публичное (номера, комментарии, оценки) лежит на странице человека. */
  function initSettings() {
    var box = document.getElementById("settings");
    if (!box) return;
    var tab = location.hash === "#limits" ? "limits" : "main";
    var usage = null, usageErr = false, prof = null, started = false;

    function loadUsage() {
      usageErr = false;
      return Promise.all([readUsage("d"), readUsage("m")]).then(function (r) { usage = { d: r[0], m: r[1] }; },
        function () { usage = null; usageErr = true; });
    }
    function loadProf() {
      var ids = approvedPids();
      if (!ids.length) { prof = null; return Promise.resolve(); }
      return ownProfile(ids[0]).then(function (p) { prof = p || {}; }, function () { prof = {}; });
    }
    function left(kind, field, max) { return usage ? Math.max(0, max - ((usage[kind] && usage[kind][field]) || 0)) : null; }
    function card(title, hint) {
      return el("section", { class: "set-card" }, el("h2", { text: title }), hint ? el("p", { class: "c-hint", text: hint }) : null);
    }
    function prefsCard() {
      var on = true;
      try { on = localStorage.getItem("sg:numNav") !== "0"; } catch (e) { }
      var c = card("Просмотр номеров", "Когда включено, на странице номера есть стрелки «предыдущий / следующий» между номерами одного концерта и работают клавиши ← и →.");
      var inp = el("input", { type: "checkbox", checked: on, id: "set-num-nav" });
      inp.addEventListener("change", function () {
        try { localStorage.setItem("sg:numNav", inp.checked ? "1" : "0"); } catch (e) { }
        toast(inp.checked ? "Переключение между номерами включено." : "Переключение между номерами выключено.");
      });
      c.append(el("label", { class: "set-check", for: "set-num-nav" }, inp, el("span", { text: "Переключаться между номерами в концерте" })));
      return c;
    }
    function reloadAll() { usage = null; return Promise.all([loadUsage(), loadProf()]).then(draw); }

    function avatarCard() {
      var u = state.user, c = card("Фото", "Фото можно менять " + LIM.avatars + " раза в месяц. Оно сразу появится рядом с вашими комментариями и на вашей странице. Подойдёт любая картинка: окно поможет выбрать, что войдёт в круг.");
      var l = left("m", "avatars", LIM.avatars);
      if (l !== null) c.append(el("p", { class: "c-hint", text: "Осталось смен в этом месяце: " + l + " из " + LIM.avatars + "." }));
      c.append(el("p", { class: "c-hint", text: "На другом устройстве фото в вашем аккаунте может поменяться не сразу, а через какое-то время (до двух недель). Чтобы увидеть новое фото быстрее, выйдите из профиля и войдите снова." }));
      var file = el("input", { type: "file", accept: "image/*", "aria-label": "Выбрать фото", hidden: true, onchange: function () {
        var f = file.files[0]; if (!f) return;
        file.value = "";
        avatarLimitLeft().then(function () { return cropDialog(f); }).then(function (blob) {
          note(c, "Загружаем…");
          return setMyAvatar(blob).then(function () { return reloadAll(); });
        }).catch(function (e) {
          if (e && e.cancelled) return;
          note(c, e && e.code ? errText(e) : (e && e.message) || "Не удалось загрузить фото.", "err");
        });
      } });
      c.append(el("div", { class: "set-photo" }, avatarNode(u.uid, myName(), "xl"),
        el("div", { class: "set-photo-btns" },
          el("button", { type: "button", class: "btn", text: avatars[u.uid] ? "Заменить фото" : "Выбрать изображение", onclick: function () { file.click(); } }),
          avatars[u.uid] && el("button", { type: "button", class: "linkbtn", text: "Убрать фото", onclick: function () {
            clearMyAvatar().then(function () { draw(); }, function (e) { note(c, errText(e), "err"); }); } }))), file);
      return c;
    }
    function nameCard() {
      var u = state.user, ids = approvedPids(), shown = (ids.length && peopleNames[ids[0]]) || u.displayName || "Без имени";
      var c = card("Имя", "Имя нельзя изменить: оно остаётся таким же на вашей странице и в каталоге. Менять можно только ник.");
      c.append(el("input", { class: "c-input", type: "text", value: shown, readonly: true, "aria-label": "Имя" }));
      return c;
    }
    function nickCard() {
      var c = card("Ник", "Ник виден в комментариях и на вашей странице. Если он отличается от имени, имя стоит рядом в скобках. Менять можно до " + LIM.renames + " раз в месяц.");
      var l = left("m", "renames", LIM.renames);
      if (l !== null) c.append(el("p", { class: "c-hint", text: "Осталось смен в этом месяце: " + l + " из " + LIM.renames + "." }));
      var inp = el("input", { class: "c-input", type: "text", maxlength: "40", "aria-label": "Ник" });
      inp.value = myName();
      c.append(inp, el("div", { class: "c-row" }, el("button", { type: "button", class: "btn", text: "Сохранить ник", onclick: function () {
        var nm = inp.value.trim().replace(/\s+/g, " ");
        if (nm.length < 2) { note(c, "Ник слишком короткий.", "err"); return; }
        var bad = findProfanity(nm);
        if (bad) { note(c, "Мат не проходит: слово «" + bad + "».", "err"); return; }
        setMyNick(nm).then(function () { return reloadAll(); }, function (e) { note(c, errText(e), "err"); });
      } })));
      return c;
    }
    function socialCard() {
      var u = state.user, cur = userLinks[u.uid] || {}, c = card("Соцсети", "Ссылки покажутся на вашей странице. Оставьте поле пустым, если ссылка не нужна.");
      var ins = {};
      SOC.forEach(function (sc) {
        ins[sc.k] = el("input", { class: "c-input", type: "url", inputmode: "url", maxlength: "200", placeholder: sc.ph, "aria-label": sc.label });
        ins[sc.k].value = cur[sc.k] || "";
        c.append(el("label", { class: "soc-field" }, el("span", { class: "soc-field-name soc" }, socIcon(sc.k), el("span", { text: sc.label })), ins[sc.k]));
      });
      c.append(el("div", { class: "c-row" }, el("button", { type: "button", class: "btn", text: "Сохранить ссылки", onclick: function () {
        var out = {}, bad = "";
        SOC.forEach(function (sc) { var v = cleanUrl(ins[sc.k].value); if (v === null) bad = bad || sc.label; else out[sc.k] = v; });
        if (bad) { note(c, "Ссылка «" + bad + "» не похожа на адрес сайта.", "err"); return; }
        fb.f.setDoc(fdoc("users/" + u.uid), { links: out, updatedAt: fb.f.serverTimestamp() }, { merge: true }).then(function () {
          userLinks[u.uid] = out; putUA(u.uid);
          SOC.forEach(function (sc) { ins[sc.k].value = out[sc.k]; });
          note(c, "Сохранено.", "ok");
        }, function (e) { note(c, e && e.code === "permission-denied" ? "Сервис пока не принимает ссылки. Попробуйте позже." : errText(e), "err"); });
      } })));
      return c;
    }
    function bioCard() {
      var ids = approvedPids();
      if (!ids.length) return null;
      var c = card("О себе", "Текст на вашей странице в каталоге.");
      var ta = el("textarea", { class: "c-input", rows: "5", maxlength: "2000", "aria-label": "О себе", placeholder: "Коротко о себе" });
      ta.value = (prof && prof.bio) || "";
      c.append(ta, el("div", { class: "c-row" }, el("button", { type: "button", class: "btn", text: "Сохранить", onclick: function () {
        writeProfile(ids[0], { bio: ta.value.trim() }).then(function () { return loadProf(); }).then(function () { note(c, "Сохранено.", "ok"); }, function (e) { note(c, errText(e), "err"); });
      } })));
      return c;
    }
    function footer() {
      var u = state.user, out = el("div", { class: "set-foot" });
      var viaPass = u.providerData && u.providerData.some(function (p) { return p.providerId === "password"; });
      if (viaPass && !u.emailVerified) {
        out.append(el("p", { class: "c-hint", text: "E-mail " + u.email + " пока не подтверждён." }),
          el("button", { type: "button", class: "linkbtn", text: "Отправить письмо ещё раз", onclick: function (ev) {
            fb.a.sendEmailVerification(u).then(function () { ev.target.textContent = "Письмо отправлено"; }, function (e) { toast(errText(e)); }); } }));
      }
      if (state.admin) out.append(el("a", { class: "btn btn-ghost", href: ROOT + "account/", text: "Кабинет администратора" }));
      out.append(el("button", { type: "button", class: "btn btn-out", text: "Выйти из профиля", onclick: function () { signOut().then(function () { location.href = ROOT || "./"; }); } }));
      return out;
    }

    function limitRow(label, used, max, reset) {
      var rest = Math.max(0, max - used), full = rest === 0;
      return el("div", { class: "lim-row" + (full ? " is-full" : "") },
        el("div", { class: "lim-top" }, el("span", { class: "lim-name", text: label }), el("span", { class: "lim-num", text: used + " из " + max })),
        el("div", { class: "lim-bar", role: "progressbar", "aria-valuemin": "0", "aria-valuemax": String(max), "aria-valuenow": String(Math.min(used, max)), "aria-label": label },
          el("span", { style: "width:" + Math.min(100, Math.round(used / max * 100)) + "%" })),
        el("p", { class: "c-hint", text: (full ? "Лимит исчерпан. " : "Осталось: " + rest + ". ") + reset }));
    }
    function limitsPanel() {
      var wrap = el("div", { class: "set-panel" });
      if (usageErr) {
        var bad = card("Лимиты", "Не удалось загрузить лимиты.");
        bad.append(el("button", { type: "button", class: "btn btn-s", text: "Повторить", onclick: function () { usageErr = false; usage = null; loadUsage().then(draw); } }));
        wrap.append(bad);
        return wrap;
      }
      if (!usage) { wrap.append(loadingState("Загружаем лимиты…")); return wrap; }
      var day = card("Сегодня", "Счётчики дня обнуляются в полночь по времени Самары (UTC+4).");
      day.append(limitRow("Комментарии", usage.d.comments || 0, LIM.comments, "Новые комментарии и ответы."),
        limitRow("Лайки комментариям", usage.d.likes || 0, LIM.likes, "Лайки комментариям других людей."),
        limitRow("Добавления в плейлисты", usage.d.plAdds || 0, LIM.plAdds, "Добавление номеров в свои плейлисты."));
      var mon = card("В этом месяце", "Счётчики месяца обнуляются первого числа.");
      mon.append(limitRow("Смена фото", usage.m.avatars || 0, LIM.avatars, "Загрузка нового фото."),
        limitRow("Смена ника", usage.m.renames || 0, LIM.renames, "Имя на странице не меняется."));
      wrap.append(day, mon);
      return wrap;
    }

    function tabBtn(id, label) {
      return el("button", { type: "button", class: "set-tab" + (tab === id ? " is-on" : ""), "aria-current": tab === id ? "page" : null, text: label, onclick: function () {
        tab = id;
        try { history.replaceState(null, "", id === "limits" ? "#limits" : location.pathname + location.search); } catch (e) { }
        if (id === "limits") { usage = null; loadUsage().then(draw); }
        draw();
      } });
    }
    function draw() {
      clear(box);
      if (!state.ready) { box.append(loadingState("Загружаем настройки…")); return; }
      if (!state.user) {
        box.append(signInPrompt("Войдите, чтобы открыть настройки профиля", "Здесь фото, ник, соцсети и лимиты вашего профиля. Войти можно через Google или по e-mail."));
        return;
      }
      if (!started) { started = true; catalogInfo().then(draw, function () { }); reloadAll(); }
      var arrow = el("span", { class: "set-tab-ic" }); arrow.innerHTML = '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path d="M7 17L17 7M9 7h8v8" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
      box.append(el("nav", { class: "set-tabs", "aria-label": "Разделы настроек" }, tabBtn("main", "Основные"), tabBtn("limits", "Лимиты"),
        el("a", { class: "set-tab set-tab-link", href: ownPageUrl() }, "Моя страница", arrow)));
      if (tab === "limits") { box.append(limitsPanel()); return; }
      var main = el("div", { class: "set-panel" }, avatarCard(), nameCard(), nickCard(), socialCard(), bioCard(), prefsCard(), footer());
      box.append(main);
    }
    views.push(draw);
    draw();
  }

  /* ------------------------------------------------------------ сборка сайта по кнопке
     Запускает GitHub Actions (workflow build.yml) с токеном из meta/sync. Нужна там, где
     правки должны попасть на сайт не сразу, а когда администратор сам нажмёт кнопку. */
  function ghDispatch() {
    var repo = "maratizna/socgum-catalog";
    return fb.f.getDoc(fdoc("meta/sync")).then(function (s) {
      var pat = (s.exists() && s.data() && s.data().ghPat) || "";
      if (!pat) return "no-token";
      return fetch("https://api.github.com/repos/" + repo + "/actions/workflows/build.yml/dispatches", {
        method: "POST",
        headers: { "Authorization": "Bearer " + pat, "Accept": "application/vnd.github+json", "Content-Type": "application/json" },
        body: JSON.stringify({ ref: "main" })
      }).then(function (r) { return (r.status === 204 || r.status === 201) ? "sent" : "fail:" + r.status; },
        function () { return "fail:net"; });
    }, function () { return "fail:read"; });
  }

  /* ------------------------------------------------------------ правка прямо на странице номера
     Администратор на /n/<id>/ жмёт «Править номер» и меняет то, что видно из Google Таблицы:
     название, коллектив, концерт, учебный год, направления, участников, постановщиков, описание.
     Изменения уходят документами в очередь edits (как у /admin/), а на сайт попадают по кнопке
     «Обновить сайт»: сборка переносит правки в таблицу и пересобирает страницы. */
  function initNumberEdit() {
    var cm = document.getElementById("comments");
    var mainEl = document.querySelector(".number-main");
    var side = document.querySelector(".number-side");
    if (!cm || !mainEl || !side) return;
    var nid = cm.dataset.number;
    var E = { open: false, busy: false, publishing: false, data: null, num: null, con: null, orig: null, in: {}, lists: {}, status: null, pubBtn: null };
    var bar = el("div", { class: "ed-bar", hidden: true });
    mainEl.insertBefore(bar, mainEl.querySelector(".num-actions") || null);

    function adminOn() { return !!(state.ready && state.user && state.admin); }
    function toggleAddLink() {
      var a = document.getElementById("num-add");
      if (a) a.hidden = adminOn();
    }
    function splitNames(v) { return String(v || "").split(/[,;]+/).map(function (s) { return s.trim(); }).filter(Boolean); }
    function cName(c) { return (c && (c.name || c.title)) || ""; }
    function dirNames(d) {
      return ((d && d.directions) || []).map(function (x) { return typeof x === "string" ? x : ((x && x.name) || ""); }).filter(Boolean);
    }
    function findConcert(d, name) {
      var list = (d && d.concerts) || [];
      for (var i = 0; i < list.length; i++) if (cName(list[i]) === name) return list[i];
      return null;
    }
    function note(msg, kind) {
      if (!E.status) return;
      E.status.textContent = msg;
      E.status.className = "ed-status" + (kind === "ok" ? " ed-ok" : kind === "err" ? " ed-err" : "");
    }

    function drawBar() {
      toggleAddLink();
      if (!adminOn()) { bar.hidden = true; return; }
      bar.hidden = false;
      if (E.open) return;
      clear(bar);
      bar.className = "ed-bar";
      bar.append(
        el("button", { type: "button", class: "btn btn-s", text: "Править номер", onclick: function () { enter(); } }),
        el("span", { class: "ed-hint", text: "Видите это только вы. Правки уйдут в Google Таблицу, а на сайт — по кнопке «Обновить сайт»." }));
    }

    function loadData() {
      if (E.data) return Promise.resolve(E.data);
      return fetch(ROOT + "admin.json", { cache: "no-store" }).then(function (r) {
        if (!r.ok) throw new Error("admin.json " + r.status);
        return r.json();
      }).then(function (d) { E.data = d; return d; });
    }

    function enter() {
      if (E.busy || E.open) return;
      E.busy = true;
      loadData().then(function (d) {
        E.busy = false;
        var num = null, list = (d.numbers || []);
        for (var i = 0; i < list.length; i++) if (list[i].id === nid) { num = list[i]; break; }
        if (!num) { toast("Номера нет в данных для правки. Обновите страницу после ближайшей сборки."); return; }
        E.num = num;
        E.con = findConcert(d, num.concert || "");
        E.orig = {
          title: num.title || "",
          collective: num.collective || "",
          concert: num.concert || "",
          direction: num.direction || "",
          direction2: num.direction2 || "",
          season: (E.con && E.con.season) || "",
          about: num.about || "",
          performers: splitNames(num.performers),
          choreographers: splitNames(num.choreographers)
        };
        buildEdit(d);
      }, function () { E.busy = false; toast("Не удалось загрузить данные для правки. Проверьте соединение и обновите страницу."); });
    }

    function optSelect(list, value, emptyText) {
      var s = el("select", { class: "ed-in" });
      if (emptyText) s.append(el("option", { value: "", text: emptyText }));
      list.forEach(function (v) { s.append(el("option", { value: v, text: v })); });
      s.value = value || "";
      return s;
    }

    function nameEditor(values, onChange) {
      var list = values.slice();
      var ul = el("ul", { class: "ed-chips" });
      function render() {
        clear(ul);
        if (!list.length) ul.append(el("li", { class: "ed-empty", text: "пока никого" }));
        list.forEach(function (nm, idx) {
          ul.append(el("li", { class: "ed-chip" },
            el("span", { text: nm }),
            el("button", {
              type: "button", class: "ed-x", title: "Убрать", "aria-label": "Убрать " + nm, text: "×",
              onclick: function () { list.splice(idx, 1); render(); }
            })));
        });
        if (onChange) onChange(list);
      }
      render();
      var inp = el("input", { class: "ed-in ed-name-in", type: "text", list: "ed-people", placeholder: "Имя Фамилия" });
      function add() {
        var v = inp.value.trim();
        if (!v) { inp.focus(); return; }
        list.push(v);
        inp.value = "";
        render();
        inp.focus();
      }
      inp.addEventListener("keydown", function (e) { if (e.key === "Enter") { e.preventDefault(); add(); } });
      var wrap = el("div", { class: "ed-names" }, ul,
        el("div", { class: "ed-add" }, inp,
          el("button", { type: "button", class: "btn btn-ghost btn-s", text: "Добавить", onclick: add })));
      return { el: wrap, get: function () { return list.slice(); } };
    }

    function buildEdit(d) {
      E.open = true;
      var h1 = mainEl.querySelector("h1");
      var titleInp = el("input", { class: "ed-in ed-title", type: "text", "aria-label": "Название номера" });
      titleInp.value = E.orig.title;
      if (h1) { mainEl.insertBefore(titleInp, h1); h1.hidden = true; } else mainEl.prepend(titleInp);
      E.in.title = titleInp;

      var colP = mainEl.querySelector(".collective");
      var colInp = el("input", { class: "ed-in ed-collective", type: "text", placeholder: "Коллектив (если есть)", "aria-label": "Название коллектива" });
      colInp.value = E.orig.collective;
      mainEl.insertBefore(colInp, titleInp.nextSibling);
      if (colP) colP.hidden = true;
      E.in.collective = colInp;

      var people = (d.people || []).map(function (p) { return p && p.name; }).filter(Boolean);
      var concerts = ((d.concerts || []).map(cName)).filter(Boolean).sort(function (a, b) { return a.localeCompare(b, "ru"); });
      var dirs = dirNames(d);
      var seasons = [];
      (d.concerts || []).forEach(function (c) { if (c.season && seasons.indexOf(c.season) < 0) seasons.push(c.season); });

      var dl = el("dl", { class: "facts ed-facts" });
      var conSel = optSelect(concerts, E.orig.concert);
      E.in.concert = conSel;
      dl.append(el("div", null, el("dt", { text: "Концерт" }), el("dd", null, conSel)));
      var seasonInp = el("input", { class: "ed-in", type: "text", list: "ed-seasons", placeholder: "2025–2026", "aria-label": "Учебный год" });
      seasonInp.value = E.orig.season;
      E.in.season = seasonInp;
      dl.append(el("div", null, el("dt", { text: "Учебный год" }), el("dd", null, seasonInp)));
      var dirSel = optSelect(dirs, E.orig.direction, "— нет —");
      E.in.direction = dirSel;
      dl.append(el("div", null, el("dt", { text: "Направление" }), el("dd", null, dirSel)));
      var dir2Sel = optSelect(dirs, E.orig.direction2, "— нет —");
      E.in.direction2 = dir2Sel;
      dl.append(el("div", null, el("dt", { text: "Ещё направление" }), el("dd", null, dir2Sel)));

      var oldDl = side.querySelector(".facts");
      if (oldDl) oldDl.replaceWith(dl); else side.insertBefore(dl, side.firstChild);
      var oldAbout = side.querySelector(".about");
      var ta = el("textarea", { class: "ed-in ed-about", rows: "5", placeholder: "Описание номера (если нужно)", "aria-label": "Описание" });
      ta.value = E.orig.about;
      E.in.about = ta;
      var aboutWrap = el("div", { class: "about ed-about-wrap" }, ta);
      if (oldAbout) oldAbout.replaceWith(aboutWrap); else dl.parentNode.insertBefore(aboutWrap, dl.nextSibling);

      var chSec = side.querySelector("section.people");
      if (!chSec) {
        chSec = el("section", { class: "people" }, el("h2", { text: "Постановщики" }), el("ul"));
        side.insertBefore(chSec, side.querySelector("#performers") || null);
      }
      var chEditor = nameEditor(E.orig.choreographers);
      var chUl = chSec.querySelector("ul");
      if (chUl) chUl.replaceWith(chEditor.el); else chSec.append(chEditor.el);
      E.lists.choreographers = chEditor.get;

      var pf = side.querySelector("#performers");
      if (!pf) {
        pf = el("details", { class: "people people-fold", id: "performers", open: true },
          el("summary", null, el("h2", { id: "pf-h" }, "Участники ", el("span", { class: "people-n" }))));
        side.insertBefore(pf, chSec.nextSibling);
      }
      pf.open = true;
      var cntN = pf.querySelector(".people-n");
      var pfEditor = nameEditor(E.orig.performers, function (l) { if (cntN) cntN.textContent = String(l.length); });
      var pfUl = pf.querySelector("ul");
      if (pfUl) pfUl.replaceWith(pfEditor.el); else pf.append(pfEditor.el);
      E.lists.performers = pfEditor.get;

      var dlp = document.getElementById("ed-people");
      if (!dlp) { dlp = el("datalist", { id: "ed-people" }); document.body.append(dlp); }
      clear(dlp);
      people.forEach(function (nm) { dlp.append(el("option", { value: nm })); });
      var dls = document.getElementById("ed-seasons");
      if (!dls) { dls = el("datalist", { id: "ed-seasons" }); document.body.append(dls); }
      clear(dls);
      seasons.forEach(function (s) { dls.append(el("option", { value: s })); });

      clear(bar);
      bar.className = "ed-bar is-editing";
      var status = el("span", { class: "ed-status", text: "Правка включена: меняйте поля и нажмите «Сохранить»." });
      E.status = status;
      var saveBtn = el("button", { type: "button", class: "btn btn-s", text: "Сохранить" });
      saveBtn.addEventListener("click", function () { save(saveBtn); });
      var pub = el("button", { type: "button", class: "btn btn-ghost btn-s", text: "Обновить сайт", hidden: true });
      pub.addEventListener("click", function () { publish(pub); });
      E.pubBtn = pub;
      bar.append(saveBtn, el("button", { type: "button", class: "btn btn-ghost btn-s", text: "Отмена", onclick: function () { location.reload(); } }), pub, status);
    }

    function currentValues() {
      var pf = E.lists.performers ? E.lists.performers() : E.orig.performers.slice();
      var ch = E.lists.choreographers ? E.lists.choreographers() : E.orig.choreographers.slice();
      return {
        title: E.in.title.value.trim(),
        collective: E.in.collective.value.trim(),
        concert: E.in.concert.value,
        season: E.in.season.value.trim(),
        direction: E.in.direction.value,
        direction2: E.in.direction2.value,
        about: E.in.about.value.trim(),
        performers: pf,
        choreographers: ch
      };
    }

    function save(btn) {
      var cur = currentValues();
      if (!cur.title) { note("Название не может быть пустым.", "err"); return; }
      if (!cur.concert) { note("Выберите концерт — без него правка не уйдёт.", "err"); return; }
      var nf = {};
      function num(k, now, was) { if (String(now) !== String(was == null ? "" : was)) nf[k] = now; }
      num("title", cur.title, E.orig.title);
      num("collective", cur.collective, E.orig.collective);
      num("concert", cur.concert, E.orig.concert);
      num("direction", cur.direction, E.orig.direction);
      num("direction2", cur.direction2, E.orig.direction2);
      num("about", cur.about, E.orig.about);
      if (cur.performers.join(", ") !== E.orig.performers.join(", ")) nf.performers = cur.performers.join(", ");
      if (cur.choreographers.join(", ") !== E.orig.choreographers.join(", ")) nf.choreographers = cur.choreographers.join(", ");
      var cf = {};
      if (cur.season !== String(E.orig.season || "")) cf.season = cur.season;
      var con = findConcert(E.data, cur.concert);
      if (Object.keys(cf).length && !con) cf = {};
      if (!Object.keys(nf).length && !Object.keys(cf).length) { note("Ничего не изменено — правка не отправлена.", ""); return; }

      btn.disabled = true;
      note("Сохраняем…", "");
      var chain = Promise.resolve();
      if (Object.keys(nf).length) chain = chain.then(function () {
        return fb.f.addDoc(fcol("edits"), {
          kind: "number", targetId: nid, fields: nf,
          uid: state.user.uid, email: state.user.email || "",
          createdAt: fb.f.serverTimestamp(), status: "new"
        });
      });
      if (Object.keys(cf).length && con) chain = chain.then(function () {
        return fb.f.addDoc(fcol("edits"), {
          kind: "concert", targetId: con.id, fields: cf,
          uid: state.user.uid, email: state.user.email || "",
          createdAt: fb.f.serverTimestamp(), status: "new"
        });
      });
      chain.then(function () {
        btn.disabled = false;
        E.orig.title = cur.title;
        E.orig.collective = cur.collective;
        E.orig.concert = cur.concert;
        E.orig.direction = cur.direction;
        E.orig.direction2 = cur.direction2;
        E.orig.season = cur.season;
        E.orig.about = cur.about;
        E.orig.performers = cur.performers.slice();
        E.orig.choreographers = cur.choreographers.slice();
        if (E.pubBtn) E.pubBtn.hidden = false;
        note("Сохранено в очередь. Нажмите «Обновить сайт», чтобы правки появились у всех (1–2 минуты).", "ok");
      }, function (e) {
        btn.disabled = false;
        if (isDenied(e)) note("Нет прав на правку: в базе, скорее всего, ещё не опубликованы обновлённые правила.", "err");
        else note(errText(e), "err");
      });
    }

    function publish(btn) {
      if (E.publishing) return;
      E.publishing = true;
      btn.disabled = true;
      note("Запускаем сборку…", "");
      ghDispatch().then(function (r) {
        E.publishing = false;
        btn.disabled = false;
        if (r === "sent") note("Сборка запущена: обычно 1–2 минуты. Потом обновите страницу — правки будут у всех.", "ok");
        else if (r === "no-token") note("Нужен токен GitHub: откройте «Правку каталога» (/admin/), блок «Сборка сайта», вставьте токен и сохраните.", "err");
        else note("Не удалось запустить сборку (" + r + "). Попробуйте ещё раз через минуту.", "err");
      });
    }

    views.push(drawBar);
    drawBar();
  }

  /* ------------------------------------------------------------ дополнение номера
     Страница /add/. Любой вошедший может предложить дополнение к номеру: коллектив,
     участники, постановщики, время, обложка, описание. Заявка уходит документом в
     submissions/{id}; администратор принимает её в /admin/, после чего сборка на GitHub
     переносит поля в Google Таблицу (tools/apply_edits.py) и сайт пересобирается. */
  function initAdd() {
    var box = document.getElementById("add");
    if (!box) return;

    var OFFSTAGE = ["SMM", "Сценарка", "Админка", "Декор", "Рабы сцены", "Футажи"];
    var CTYPES = [["auto", "Определим по названию"], ["gala", "Гала-концерт"], ["debut", "Дебют"], ["vesna", "Весна"], ["lavash", "Лаваш / летняя Студвесна"]];
    var FIELDS = [
      { k: "collective", label: "Коллектив", ph: "Например: Limerence", hint: "Сольный номер — оставьте пустым." },
      { k: "performers", label: "Участники", type: "area", hint: "Через запятую, имена так же, как на странице человека: Алиев Марат, Куницына Арина." },
      { k: "choreographers", label: "Постановщики", type: "area", hint: "Через запятую." },
      { k: "about", label: "Описание", type: "area", hint: "Как проходит номер, откуда музыка — что важно знать зрителю." }
    ];
    var MEDIA_FIELDS = [
      { k: "cover", label: "Обложка", ph: "ссылка на картинку", hint: "Только ссылка — файл загружать не нужно. Обложка идёт первой на странице номера: без неё видео не показывается." },
      { k: "photos", label: "Фото номера", type: "area", rows: 2, hint: "Ссылки на фотографии через запятую — до 12 штук. Появятся блоком «Фото номера»." },
      { k: "video", label: "Видео номера", ph: "https://…", hint: "Запись репетиции или любая другая запись. Показывается поверх обложки — сначала фото, потом видео. Пусто — номер идёт из основной концертной записи по таймкоду выше." }
    ];
    var D = { data: null, dataErr: false, mode: "", team: false, qc: "", qcOpen: false, numsOpen: true, concert: "", cur: null, busy: false, done: false, patchId: "" };
    var MODES = {
      concert: ["Добавить концерт", "≈ 1 минута", "Название, дата, ссылка на запись, описание и обложка. Концерт появится в каталоге."],
      number: ["Добавить номер или команду направления", "≈ 2 минуты", "Новый номер к концерту или команда внесценического направления: SMM, сценарка, админка, декор, рабы сцены, футажи."],
      patch: ["Дополнить номер или работу направления", "≈ 2 минуты", "Дописать участников, постановщиков, время, обложку и описание — к номеру концерта или к работе внесценического направления."]
    };
    function modeNow() {
      var h = String(location.hash || "").replace("#", "");
      if (h.indexOf("patch=") === 0) { D.patchId = decodeURIComponent(h.slice(6)); return "patch"; }
      if (h === "concert" || h === "patch") return h;
      if (h === "number" || h === "team") return "number";
      return "";
    }
    function goMode(m, team) {
      D.mode = m;
      D.team = !!team;
      D.done = false;
      D.busy = false;
      try { history.replaceState(null, "", "#" + (m === "number" && team ? "team" : m || "add")); } catch (e) { }
      draw();
    }

    function loadData() {
      return fetch(ROOT + "admin.json", { cache: "no-store" }).then(function (r) {
        if (!r.ok) throw new Error("admin.json: " + r.status);
        return r.json();
      }).then(function (d) { D.data = d; D.dataErr = false; }, function (e) { D.dataErr = true; console.error(e); });
    }
    function concerts() { return (D.data && D.data.concerts) || []; }
    function allNumbers() { return (D.data && D.data.numbers) || []; }
    function numbersOf(name) { return allNumbers().filter(function (n) { return !name || n.concert === name; }); }
    function concertByName(name) { var c = concerts().filter(function (x) { return x.name === name; })[0]; return c || null; }
    function directions() { return (D.data && D.data.directions) || []; }
    function seasons() {
      var out = [], known = (D.data && D.data.concerts) || [];
      known.forEach(function (c) { if (c.season && out.indexOf(c.season) < 0) out.push(c.season); });
      ["2025–2026", "2026–2027"].forEach(function (s) { if (out.indexOf(s) < 0) out.push(s); });
      return out;
    }
    function has(n, k) { return String(n[k] || "").trim() !== ""; }
    function missing(n) {
      var out = [];
      if (!has(n, "collective")) out.push("нет коллектива");
      if (!has(n, "performers")) out.push("нет участников");
      if (!has(n, "choreographers")) out.push("нет постановщиков");
      if (!has(n, "start") && !has(n, "end")) out.push("нет времени");
      if (!has(n, "cover")) out.push("нет обложки");
      if (!has(n, "about")) out.push("нет описания");
      return out;
    }
    function chips(list, cls) {
      var w = el("span", { class: "add-badges" });
      list.forEach(function (t) { w.append(el("span", { class: "add-chip" + (cls ? " " + cls : ""), text: t })); });
      return w;
    }

    /* Автор заявки берётся из аккаунта: имя из профиля, почта из входа,
       ссылка — на страницу пользователя в каталоге (её же видно в таблице). */
    function authorInfo() {
      var u = state.user || {};
      var page = "";
      try { if (u.uid && approvedPids().length) page = ownPageUrl(); } catch (e) { page = ""; }
      return {
        name: String(myName() || "").slice(0, 100),
        email: String(u.email || "").slice(0, 200),
        nick: String(nicks[u.uid] || "").slice(0, 60),
        links: String(page || "").slice(0, 400)
      };
    }

    function input(k, ph, opts) {
      var i = el("input", { class: "add-in", type: "text", placeholder: ph || "" });
      i.dataset.fk = k;
      if (opts && opts.mode) i.setAttribute("inputmode", opts.mode);
      return i;
    }
    function area(k, ph, rows) {
      var t = el("textarea", { class: "add-in add-area", rows: rows || 3, placeholder: ph || "" });
      t.dataset.fk = k;
      return t;
    }
    function select(k, list, value) {
      var s = el("select", { class: "add-in" });
      list.forEach(function (o) { s.append(el("option", { value: o[0], text: o[1] })); });
      s.dataset.fk = k;
      if (value != null) s.value = value;
      return s;
    }
    function field(label, control, hint, wide) {
      return el("label", { class: "add-field" + (wide ? " add-field-wide" : "") },
        el("span", { class: "add-label", text: label }), control,
        hint ? el("span", { class: "add-hint", text: hint }) : null);
    }
    function collect(form) {
      var out = {};
      Array.prototype.forEach.call(form.querySelectorAll("[data-fk]"), function (inp) {
        out[inp.dataset.fk] = String(inp.value || "").trim();
      });
      return out;
    }
    function formMsg(form, text, isErr) {
      var m = form.querySelector(".msg");
      if (!m) return;
      m.className = "msg" + (isErr ? " msg-err" : "");
      m.textContent = text;
    }
    function busyForm(form, on) {
      Array.prototype.forEach.call(form.querySelectorAll("button"), function (b) { b.disabled = !!on; });
    }
    var TIME_RE = /^\d{1,2}(:\d{1,2}){1,2}$/;
    var DATE_RE = /^(\d{1,2}\.\d{1,2}\.\d{4}|\d{4}-\d{2}-\d{2})$/;
    var URL_RE = /^https?:\/\/\S+$/i;

    function subDoc(kind, fields, number, concert, target) {
      var who = authorInfo();
      var doc = {
        kind: kind, targetId: String(target || "new"),
        number: String(number || "").slice(0, 200), concert: String(concert || "").slice(0, 200),
        fields: fields,
        authorName: who.name || "Пользователь",
        authorEmail: who.email,
        authorNick: who.nick,
        authorLinks: who.links,
        uid: state.user.uid, createdAt: fb.f.serverTimestamp()
      };
      if (state.admin) {
        doc.status = "approved";
        doc.approvedBy = state.user.uid;
        doc.approvedAt = fb.f.serverTimestamp();
      } else {
        doc.status = "new";
      }
      return doc;
    }
    function afterSubmitMsg() {
      return state.admin
        ? "Принято автоматически: вы администратор. Нажмите «Собрать сайт сейчас» в кабинете — изменения появятся на сайте."
        : "Заявка отправлена. Администратор проверит её и обновит сайт.";
    }

    /* «Что отправится»: живёт под формой и показывает, какие поля уйдут в заявку */
    function sendSummary(form, labels, opts) {
      var boxEl = el("section", { class: "add-send" });
      var list = el("ul", { class: "add-send-list" });
      var note = el("p", { class: "add-hint" });
      var who = authorInfo();
      var keys = Object.keys(labels);
      function paint() {
        clear(list);
        var count = 0;
        keys.forEach(function (k) {
          var inp = form.querySelector('[data-k="' + k + '"]') || form.querySelector('[data-fk="' + k + '"]') || form.querySelector('[data-x="' + k + '"]');
          if (!inp) return;
          var val = String(inp.value || "").trim();
          if (!val) return;
          if (inp.dataset.was !== undefined && val === String(inp.dataset.was || "")) return;
          count++;
          list.append(el("li", { class: "add-send-row" },
            el("span", { class: "add-send-k", text: labels[k] }),
            el("span", { class: "add-send-v", text: val.length > 90 ? val.slice(0, 90) + "…" : val })));
        });
        var rels = form.querySelectorAll(".add-rel-row");
        if (rels.length) {
          var changedRels = 0;
          Array.prototype.forEach.call(rels, function (row) {
            var rid = row._relId ? row._relId() : "";
            if (!rid) return;
            var rcap = row._relCap ? row._relCap() : "";
            if (!row._relKnown) { changedRels++; return; }
            if (rcap !== (row._relWas || "")) changedRels++;
          });
          if (changedRels) { count++; list.append(el("li", { class: "add-send-row" }, el("span", { class: "add-send-k", text: "Связанные номера" }), el("span", { class: "add-send-v", text: changedRels + " шт." }))); }
        }
        list.hidden = !count;
        note.textContent = count
          ? "Отправится от имени " + (who.name || "вас") + " (" + (who.email || "почта аккаунта") + "). Администратор проверит и опубликует."
          : "Пока ничего не изменено — заполните поля выше.";
      }
      form.addEventListener("input", paint);
      form.addEventListener("change", paint);
      setTimeout(paint, 30);
      boxEl.append(el("h3", { class: "add-send-t", text: "Что отправится" }), list, note);
      if (opts && opts.before) boxEl.append(opts.before);
      return boxEl;
    }

    function consentRow() {
      var a1 = el("a", { href: ROOT + "terms/", target: "_blank", rel: "noopener", text: "Пользовательским соглашением" });
      var a2 = el("a", { href: ROOT + "privacy/", target: "_blank", rel: "noopener", text: "Политикой обработки персональных данных" });
      return el("label", { class: "legal-check" },
        el("input", { type: "checkbox", name: "consent", required: true }),
        el("span", null, "Принимаю ", a1, " и даю согласие на обработку данных по ", a2, "."));
    }

    function submitNew(kind, fields, form, doneTitle) {
      if (D.busy) return;
      D.busy = true;
      busyForm(form, true);
      formMsg(form, "Отправляем заявку…");
      fb.f.addDoc(fcol("submissions"), subDoc(kind, fields, fields.title || "", fields.concert || "")).then(function () {
        D.busy = false;
        D.done = true;
        try { cdrop("user:reqs:" + (state.user && state.user.uid)); } catch (e) { }
        toast(afterSubmitMsg());
        draw(doneTitle);
      }, function (e) {
        D.busy = false;
        busyForm(form, false);
        formMsg(form, isDenied(e)
          ? "Нет прав на отправку. Скорее всего, в базе ещё не опубликованы правила — напишите тому, кто ведёт сайт."
          : errText(e), true);
      });
    }

    function none(title, hint, mode, team) {
      return el("div", { class: "add-done" },
        el("h2", { class: "add-done-t", text: title }),
        el("p", { class: "add-hint", text: hint }),
        el("button", { type: "button", class: "btn", text: "Отправить ещё одну заявку", onclick: function () { D.done = false; D.cur = null; D.concert = ""; goMode(mode || "", team); } }));
    }
    function backLink(label) {
      return el("p", { class: "add-back" },
        el("button", { type: "button", class: "add-link", text: label, onclick: function () { D.done = false; D.cur = null; goMode(""); } }));
    }

    /* Иконка направления — та же логика, что в build.py (assets/dir-icons.svg) */
    function dirIconName(d) {
      var rules = [["вокально", "note"], ["вокал", "mic"], ["инструмент", "guitar"], ["барабан", "drum"], ["удар", "drum"],
        ["хореограф", "dance"], ["танц", "dance"], ["театр", "ticket"], ["актер", "star"], ["оригинал", "spiral"],
        ["smm", "megaphone"], ["сценар", "script"], ["админ", "clipboard"], ["раб", "hammer"], ["декор", "spray"],
        ["футаж", "video"], ["видео", "video"], ["фото", "photo"]];
      var k = norm(d);
      for (var i = 0; i < rules.length; i++) if (k.indexOf(rules[i][0]) >= 0) return rules[i][1];
      return "star";
    }
    function dirField(opts) {
      opts = opts || {};
      var chosen = opts.value || "", team = !!opts.team;
      var box = el("div", { class: "add-dirs" });
      var hidden = el("input", { type: "hidden", name: "direction", value: chosen });
      var list;
      if (team) {
        list = OFFSTAGE.filter(function (x) { return directions().indexOf(x) >= 0; });
        if (!list.length) list = OFFSTAGE.slice();
      } else {
        var all = directions();
        var STAGE_ORDER = ["Хореография", "Вокал", "Театр", "Оригинальный жанр", "Инструментал", "Вокально-инструментальное", "Актёрка"];
        var stage = all.filter(function (d) { return OFFSTAGE.indexOf(d) < 0; })
          .sort(function (a, b) {
            var ia = STAGE_ORDER.indexOf(a), ib = STAGE_ORDER.indexOf(b);
            if (ia < 0) ia = 99; if (ib < 0) ib = 99;
            return ia - ib || a.localeCompare(b, "ru");
          });
        var off = all.filter(function (d) { return OFFSTAGE.indexOf(d) >= 0; });
        list = stage.concat(off);
      }
      list.forEach(function (d) {
        var ic = el("span", { class: "add-dir-ic", "aria-hidden": "true" });
        ic.innerHTML = '<svg class="di" aria-hidden="true" focusable="false"><use href="' + ROOT + 'assets/dir-icons.svg#di-' + dirIconName(d) + '"/></svg>';
        var b = el("button", { type: "button", class: "add-dir" + (chosen === d ? " is-on" : "") }, ic, el("span", { text: d }));
        b.addEventListener("click", function () {
          chosen = d; hidden.value = d;
          Array.prototype.forEach.call(box.querySelectorAll(".add-dir"), function (x) { x.classList.toggle("is-on", x === b); });
        });
        box.append(b);
      });
      box.append(hidden);
      return el("div", { class: "add-field add-field-wide" },
        el("span", { class: "add-label", text: "Направление" }),
        el("p", { class: "add-hint", text: team ? "Внесценические направления." : "Сначала сценические, ниже — внесценические." }),
        box);
    }
    function concertField(hintText) {
      var picked = "", sec = el("div", { class: "add-field add-field-wide" });
      var inp = el("input", { class: "add-in add-search", type: "search", placeholder: "Начните вводить: гала, студвесна, 2025" });
      var hidden = el("input", { type: "hidden", name: "concert", value: "" });
      var picks = el("div", { class: "add-picks" });
      function fill() {
        var q = norm(inp.value), items = concerts().filter(function (c) {
          return !q || norm((c.name || "") + " " + (c.season || "") + " " + (c.year || "")).indexOf(q) >= 0;
        }).slice(0, 8);
        clear(picks);
        if (!items.length) { picks.append(el("p", { class: "add-pick-empty", text: "Концерт не найден — возможно, его ещё нет в каталоге." })); return; }
        items.forEach(function (c) {
          var b = el("button", { type: "button", class: "add-pick" + (picked === c.name ? " is-on" : "") },
            el("span", { class: "add-pick-t", text: c.name }),
            el("span", { class: "add-pick-s", text: [c.season, c.year, plural((numbersOf(c.name) || []).length, "номер", "номера", "номеров")].filter(Boolean).join(" · ") }));
          b.addEventListener("click", function () { picked = c.name; hidden.value = c.name; inp.value = c.name; fill(); });
          picks.append(b);
        });
      }
      inp.addEventListener("input", function () { picked = ""; hidden.value = ""; fill(); });
      fill();
      sec.append(el("span", { class: "add-label", text: "Концерт" }), el("p", { class: "add-hint", text: hintText || "" }), inp, hidden, picks);
      return sec;
    }
    function chooseView() {
      var wrap = el("div", { class: "add-modes" });
      [["concert", "Концерт"], ["number", "Номер и команда направления"], ["patch", "Дополнить номер"]].forEach(function (pair) {
        var m = MODES[pair[0]];
        wrap.append(el("div", { class: "add-mode" },
          el("button", { type: "button", class: "add-mode-btn", onclick: function () { goMode(pair[0], false); } },
            el("span", { class: "add-mode-t", text: m[0] }),
            el("span", { class: "add-mode-d", text: m[2] }),
            el("span", { class: "add-mode-m", text: m[1] }))));
      });
      return wrap;
    }

    /* --- новый концерт ------------------------------------------------------------- */
    function concertFormView() {
      var wrap = el("div", { class: "add-work" });
      wrap.append(backLink("← Добавить в каталог"));
      var form = el("form", { class: "add-form" });
      var grid = el("div", { class: "add-grid" });
      var nameF = field("Название концерта", input("topic", "Например: Отель Соблазн"), "Необязательно — если пусто, соберём из типа и сезона.");
      nameF.classList.add("add-field-wide");
      grid.append(nameF);
      grid.append(field("Дата", input("date", "14.05.2026", { mode: "numeric" }), "Можно не заполнять — поставим, когда появятся номера."));
      grid.append(field("Ссылка на запись в VK", input("video", "https://vk.ru/video-227636138_456239051"), "Нужна ссылка на видео, а не на пост с анонсом. Если записи ещё нет — вставьте ссылку на пост: заменим позже."));
      grid.append(field("Тип концерта", select("ctype", CTYPES, "auto")));
      grid.append(field("Сезон", select("season", seasons().map(function (s) { return [s, s]; }), "2025–2026"), "Из типа и сезона соберём название, если не заполнить поле выше."));
      var seas = seasons().map(function (s) { return [s, s]; });

      grid.append(field("Аватарка", input("cover", "ссылка на картинку"), "Только ссылка — файл загружать не нужно."));
      grid.append(field("Описание", area("about", "Что это за концерт, для зрителя", 4), "Необязательно.", true));
      form.append(grid);
      var more = el("details", { class: "add-more" });
      more.append(el("summary", { text: "Вторая запись концерта — нужна редко" }));
      more.append(el("div", { class: "add-more-body" },
        el("label", { class: "add-field" },
          el("span", { class: "add-label", text: "Ссылка на вторую запись" }),
          input("video2", "если есть другая версия записи"),
          el("span", { class: "add-hint", text: "Например, запись с другой камеры. Обычно не нужна." }))));
      form.append(more);
      form.append(sendSummary(form, {
        topic: "Название", date: "Дата", video: "Ссылка на запись", video2: "Вторая запись",
        ctype: "Тип концерта", season: "Сезон", cover: "Аватарка", about: "Описание",
      }));
      form.append(consentRow());
      form.append(el("div", { class: "add-actions" },
        el("button", { type: "submit", class: "btn", text: "Отправить заявку" }),
        el("span", { class: "msg", role: "status" })));
      form.addEventListener("submit", function (e) {
        e.preventDefault();
        var f = collect(form);
        var ctypeLabel = "";
        CTYPES.forEach(function (x) { if (x[0] === f.ctype) ctypeLabel = x[1]; });
        if (!f.topic) f.topic = (ctypeLabel && f.ctype !== "auto" ? ctypeLabel : "Концерт") + (f.season ? ", " + f.season : "");
        f.title = f.topic;
        if (!f.video || !URL_RE.test(f.video)) { formMsg(form, "Нужна ссылка на запись в VK — начните с https://", true); return; }
        if (f.video2 && !URL_RE.test(f.video2)) { formMsg(form, "Вторая запись тоже должна быть ссылкой.", true); return; }
        if (f.date && !DATE_RE.test(f.date)) { formMsg(form, "Дата — в виде 14.05.2026.", true); return; }
        if (f.cover && !URL_RE.test(f.cover) && !/^[^\s/]+\.(jpe?g|png|webp)$/i.test(f.cover)) { formMsg(form, "Обложка — ссылка на картинку.", true); return; }
        submitNew("concert-new", f, form, "Заявка на концерт отправлена");
      });
      wrap.append(form);
      return wrap;
    }

    /* --- новый номер или команда направления --------------------------------------- */
    function numberFormView() {
      var team = D.team;
      var wrap = el("div", { class: "add-work" });
      wrap.append(backLink("← Добавить в каталог"));
      var tabs = el("div", { class: "add-tabs" },
        el("button", { type: "button", class: "add-tab" + (team ? "" : " is-on"), text: "Новый номер", onclick: function () { if (team) goMode("number", false); } }),
        el("button", { type: "button", class: "add-tab" + (team ? " is-on" : ""), text: "Команда направления", onclick: function () { if (!team) goMode("number", true); } }));
      wrap.append(tabs);

      var conList = concerts().map(function (c) { return [c.name, c.name]; });
      var dirList = (team ? OFFSTAGE.filter(function (x) { return directions().indexOf(x) >= 0; }) : directions()).map(function (d) { return [d, d]; });
      if (team && !dirList.length) dirList = OFFSTAGE.map(function (d) { return [d, d]; });

      var form = el("form", { class: "add-form" });
      var grid = el("div", { class: "add-grid" });
      if (team) {
        grid.append(concertField("Команда относится к конкретному концерту."));
        grid.append(dirField({ team: true }));
        grid.append(field("Название", input("title", "оставьте пустым — будет «Команда СММ»"), "Можно не заполнять."));
        grid.append(field("Участники", area("performers", "Алиев Марат, Куницына Арина", 3), "Через запятую.", true));
        grid.append(field("Постановщики", area("choreographers", "кто ведёт направление", 2), "Через запятую."));
        grid.append(field("Описание", area("about", "Чем занимается команда", 3), "Необязательно.", true));
        grid.append(field("Аватарка", input("cover", "ссылка на картинку"), "Только ссылка."));
      } else {
        grid.append(concertField("Номер привяжется к этому концерту."));
        grid.append(dirField({}));
        grid.append(field("Название номера", input("title", "Например: Ритм сердца")));
        grid.append(field("Коллектив", input("collective", "Например: Limerence"), "Сольный номер — оставьте пустым."));
        grid.append(field("Участники", area("performers", "Алиев Марат, Куницына Арина", 3), "Через запятую."));
        grid.append(field("Постановщики", area("choreographers", "ФИО постановщиков", 2), "Через запятую."));
        grid.append(field("Начало", input("start", "0:52:10", { mode: "numeric" }), "Время в записи концерта."));
        grid.append(field("Конец", input("end", "0:58:10", { mode: "numeric" })));
        grid.append(field("Начало 2", input("start2", "0:12:30", { mode: "numeric" }), "Если номер есть и во второй записи концерта."));
        grid.append(field("Конец 2", input("end2", "0:18:40", { mode: "numeric" }), "Можно не заполнять."));
        grid.append(field("Ссылки", input("links", "трек, группа — через запятую")));
        grid.append(field("Описание", area("about", "О чём номер, кто автор", 4), "Необязательно.", true));
        grid.append(field("Аватарка", input("cover", "ссылка на картинку"), "Только ссылка — файл загружать не нужно.", true));
      }
      form.append(grid);
      form.append(sendSummary(form, team ? {
        concert: "Концерт", direction: "Направление", title: "Название", performers: "Участники",
        choreographers: "Постановщики", about: "Описание", cover: "Аватарка",
      } : {
        concert: "Концерт", direction: "Направление", title: "Название", collective: "Коллектив",
        performers: "Участники", choreographers: "Постановщики", start: "Начало", end: "Конец",
        start2: "Начало 2", end2: "Конец 2", links: "Ссылки", about: "Описание", cover: "Аватарка",
      }));
      form.append(consentRow());
      form.append(el("div", { class: "add-actions" },
        el("button", { type: "submit", class: "btn", text: "Отправить заявку" }),
        el("span", { class: "msg", role: "status" })));
      form.addEventListener("submit", function (e) {
        e.preventDefault();
        var f = collect(form);
        if (!f.concert) { formMsg(form, "Выберите концерт.", true); return; }
        if (!f.direction) { formMsg(form, team ? "Выберите направление команды." : "Выберите направление.", true); return; }
        if (team) {
          if (!f.performers) { formMsg(form, "Добавьте хотя бы одного участника.", true); return; }
          if (!f.title) f.title = "Команда " + f.direction;
        } else if (!f.title) { formMsg(form, "Напишите название номера.", true); return; }
        if (f.start && !TIME_RE.test(f.start)) { formMsg(form, "Начало — мм:сс или ч:мм:сс.", true); return; }
        if (f.end && !TIME_RE.test(f.end)) { formMsg(form, "Конец — мм:сс или ч:мм:сс.", true); return; }
        if (f.start2 && !TIME_RE.test(f.start2)) { formMsg(form, "Начало во второй записи — мм:сс или ч:мм:сс.", true); return; }
        if (f.end2 && !TIME_RE.test(f.end2)) { formMsg(form, "Конец во второй записи — мм:сс или ч:мм:сс.", true); return; }
        if (f.cover && !URL_RE.test(f.cover) && !/^[^\s/]+\.(jpe?g|png|webp)$/i.test(f.cover)) { formMsg(form, "Обложка — ссылка на картинку.", true); return; }
        submitNew(team ? "team" : "number-new", f, form, team ? "Заявка на команду направления отправлена" : "Заявка на новый номер отправлена");
      });
      wrap.append(form);
      return wrap;
    }

    /* --- «Дополнить номер»: поиск концерта, выбор номера, правка полей ---------------- */
    function stepHead(num, title, hint) {
      return el("div", { class: "add-step-head" },
        el("span", { class: "add-step-num", text: num }),
        el("h2", { class: "add-step-title", text: title }),
        hint ? el("span", { class: "add-step-hint", text: hint }) : null);
    }
    function concertPicks() {
      var q = norm(D.qc);
      var list = concerts().filter(function (c) { return !q || norm(c.name + " " + (c.season || "") + " " + (c.year || "")).indexOf(q) >= 0; });
      var ul = el("ul", { class: "add-picks" });
      if (!list.length) { ul.append(el("li", { class: "add-empty", text: "Ничего не нашлось. Попробуйте год или часть названия." })); return ul; }
      list.slice(0, 12).forEach(function (c) {
        var n = numbersOf(c.name).length;
        var b = el("button", { type: "button", class: "add-pick" + (D.concert === c.name ? " is-on" : ""),
          onclick: function () { D.concert = c.name; D.cur = null; D.done = false; D.qc = ""; D.qcOpen = false; D.numsOpen = true; draw(); } },
          el("span", { class: "add-pick-t", text: c.name || "Без названия" }),
          el("span", { class: "add-pick-s", text: [c.season ? "учебный год " + c.season : "", n ? n + " " + plural(n, "номер", "номера", "номеров") : "номера не заведены"].filter(Boolean).join(" · ") }));
        ul.append(el("li", null, b));
      });
      return ul;
    }
    function concertStep() {
      var sec = el("section", { class: "add-step" });
      sec.append(stepHead("1", "Концерт", "поиск по названию, году и направлению"));
      var open = !D.concert || D.qcOpen;
      if (!open) {
        sec.append(el("button", { type: "button", class: "add-pick is-on add-pick-single",
          title: "Нажмите, чтобы выбрать другой концерт",
          onclick: function () { D.qcOpen = true; draw(); } },
          el("span", { class: "add-pick-t", text: D.concert }),
          el("span", { class: "add-pick-s", text: "выбран · нажмите, чтобы изменить" })));
        sec.append(el("p", { class: "add-open-link" },
          el("button", { type: "button", class: "add-link", text: "Раскрыть все концерты", onclick: function () { D.qcOpen = true; draw(); } })));
        return sec;
      }
      var inp = el("input", { class: "add-in add-search", type: "search", placeholder: "Например: гала, студвесна, 2025" });
      inp.value = D.qc;
      inp.addEventListener("input", function () {
        D.qc = inp.value;
        var list = sec.querySelector(".add-picks");
        if (list) list.replaceWith(concertPicks());
      });
      sec.append(inp);
      sec.append(concertPicks());
      return sec;
    }
    function isOffstageDir(d) { return OFFSTAGE.indexOf(String(d || "")) >= 0; }
    function works() { return allNumbers().filter(function (n) { return isOffstageDir(n.direction); }); }

    function numberRow(n, extras) {
      var m = missing(n);
      var sub = [n.concert, n.direction, n.start ? "с " + n.start : ""].filter(Boolean).join(" · ");
      return el("li", null, el("button", { type: "button", class: "add-row" + (D.cur && D.cur.id === n.id ? " is-on" : ""),
        onclick: function () { D.cur = n; D.done = false; D.numsOpen = false; draw(); } },
        el("span", { class: "add-row-main" },
          el("b", { class: "add-row-t", text: n.title || "Без названия" }),
          el("span", { class: "add-row-s", text: sub + (extras ? " · " + extras : "") })),
        m.length ? chips(m) : el("span", { class: "add-chip add-chip-ok", text: "всё заполнено" })));
    }

    function numberStep() {
      var sec = el("section", { class: "add-step" });
      sec.append(stepHead("2", "Номер или команда направления", "бейджи показывают, чего не хватает"));
      if (!D.concert) {
        sec.append(el("p", { class: "add-hint", text: "Сначала выберите концерт — покажем его номера и команды направлений." }));
        return sec;
      }
      if (D.cur && !D.numsOpen) {
        sec.append(el("p", { class: "add-open-link" },
          el("button", { type: "button", class: "add-link", text: "Раскрыть номера и команды направлений", onclick: function () { D.numsOpen = true; draw(); } })));
        return sec;
      }
      var list = numbersOf(D.concert);
      if (list.length) {
        var ul = el("ul", { class: "add-rows" });
        list.forEach(function (n) { ul.append(numberRow(n)); });
        sec.append(ul);
      } else {
        sec.append(el("p", { class: "add-hint", text: "У этого концерта пока нет номеров на сайте. Напишите администратору — их добавят." }));
      }
      return sec;
    }
    function picked() {
      var n = D.cur;
      var card = el("article", { class: "add-picked" });
      var cover;
      if (has(n, "cover")) {
        var src = n.cover;
        if (src.indexOf("http") !== 0) src = ROOT + "covers/" + src;
        cover = el("img", { class: "add-picked-img", src: src, alt: "" });
      } else {
        cover = el("button", { type: "button", class: "add-picked-img add-picked-img-empty", text: "нет обложки — добавить",
          title: "Перейти к обложке, фото и видео",
          onclick: function () {
            var media = document.getElementById("add-media");
            if (!media) return;
            media.scrollIntoView({ behavior: "smooth", block: "center" });
            var inp = media.querySelector('[data-k="cover"]');
            if (inp) setTimeout(function () { inp.focus({ preventScroll: true }); }, 350);
          } });
      }
      var body = el("div", { class: "add-picked-body" },
        el("h2", { class: "add-picked-t", text: n.title || "Без названия" }),
        el("p", { class: "add-picked-s", text: [isOffstageDir(n.direction) ? "работа направления" : "", n.direction, n.concert, [n.start, n.end].filter(Boolean).join("–")].filter(Boolean).join(" · ") }));
      var m = missing(n);
      if (m.length) body.append(chips(m, "add-chip-warn"));
      if (n.url) body.append(el("a", { class: "add-link", href: n.url, target: "_blank", rel: "noopener", text: "Открыть страницу на сайте ↗" }));
      card.append(cover, body);
      return card;
    }
    function patchForm() {
      var n = D.cur;
      var c = concertByName(n.concert);
      var offstage = isOffstageDir(n.direction);
      var form = el("form", { class: "add-form" });
      var canTime = !!c && (!!c.video || has(n, "start") || has(n, "end"));
      if (canTime) {
        var timing = el("div", { class: "add-timing" });
        timing.append(
          el("div", { class: "add-timing-head" },
            el("b", { text: offstage ? "Время работы в записи концерта" : "Время номера в записи" }),
            c && c.video ? el("a", { class: "add-link", href: c.video, target: "_blank", rel: "noopener", text: "Открыть запись концерта ↗" }) : null));
        var row = el("div", { class: "add-time-row" });
        [["start", "Начало", "0:52:10"], ["end", "Конец", "0:58:10"]].forEach(function (x) {
          var inp = el("input", { class: "add-in add-time", type: "text", inputmode: "numeric", placeholder: x[2] });
          inp.dataset.k = x[0]; inp.dataset.was = n[x[0]] || ""; inp.value = n[x[0]] || "";
          row.append(el("label", { class: "add-field" }, el("span", { class: "add-label", text: x[1] }), inp));
        });
        timing.append(row);
        timing.append(el("p", { class: "add-hint", text: "Включите запись, остановите на начале номера и впишите время: принимаем 0:52:10 и 52:10." }));
        form.append(timing);
      }

      function patchGrid(defs) {
        var grid = el("div", { class: "add-grid" });
        defs.forEach(function (f) {
          var inp = f.type === "area"
            ? el("textarea", { class: "add-in add-area", rows: f.rows || (f.k === "about" ? 4 : 2) })
            : el("input", { class: "add-in", type: "text", placeholder: f.ph || "" });
          inp.dataset.k = f.k;
          inp.dataset.was = n[f.k] || "";
          inp.value = n[f.k] || "";
          grid.append(el("label", { class: "add-field" + (f.type === "area" ? " add-field-wide" : "") },
            el("span", { class: "add-label", text: f.label }), inp,
            f.hint ? el("span", { class: "add-hint", text: f.hint }) : null));
        });
        return grid;
      }

      form.append(patchGrid(FIELDS));

      var media = el("section", { class: "add-media", id: "add-media" });
      media.append(el("h3", { class: "add-extra-t", text: "Обложка, фото и видео" }), patchGrid(MEDIA_FIELDS));
      form.append(media);

      if (c) {
        var others = allNumbers().filter(function (x) { return x.id !== n.id; })
          .sort(function (a, b) { return norm(a.title + " " + a.collective + " " + a.concert) < norm(b.title + " " + b.collective + " " + b.concert) ? -1 : 1; });

        function relRow(init) {
          if (relBox.querySelectorAll(".add-rel-row").length >= 3) return;
          function refreshSend() {
            try { form.dispatchEvent(new Event("input", { bubbles: true })); } catch (e) { }
          }
          var pickedId = init && init.id ? init.id : "";
          var pickedCap = init && init.caption ? init.caption : "";
          var picked = el("button", { type: "button", class: "add-rel-picked", hidden: true });
          var inp = el("input", { class: "add-in add-rel-search", type: "search", placeholder: "Название или коллектив" });
          var list = el("ul", { class: "add-rel-list", hidden: true });
          var cap = el("input", { class: "add-in add-rel-cap", type: "text", maxlength: "120", placeholder: "Почему связаны — заголовок блока" });
          function byId(id) { return others.filter(function (x) { return x.id === id; })[0] || null; }
          function paintPicked() {
            picked.hidden = !pickedId;
            if (!pickedId) { picked.textContent = ""; return; }
            var x = byId(pickedId);
            picked.textContent = "✓ " + (x ? (x.title || x.id) : pickedId) + " — нажмите, чтобы сменить";
          }
          function renderList(q) {
            clear(list);
            var nq = norm(q);
            var found = others.filter(function (x) {
              return !nq || norm((x.title || "") + " " + (x.collective || "") + " " + (x.concert || "")).indexOf(nq) >= 0;
            }).slice(0, 8);
            list.append(el("li", { class: "add-rel-empty", text: found.length ? "Выберите номер:" : "Ничего не нашлось — попробуйте другое слово." }));
            found.forEach(function (x) {
              list.append(el("li", null, el("button", { type: "button", class: "add-rel-opt",
                onclick: function () { pickedId = x.id; inp.value = ""; list.hidden = true; paintPicked(); refreshSend(); },
              }, el("b", { text: x.title || "Без названия" }),
                el("span", { text: [x.collective, x.concert, x.direction].filter(Boolean).join(" · ") }))));
            });
          }
          inp.addEventListener("focus", function () { renderList(inp.value); list.hidden = false; });
          inp.addEventListener("input", function () { renderList(inp.value); list.hidden = false; });
          inp.addEventListener("blur", function () { setTimeout(function () { list.hidden = true; }, 160); });
          picked.addEventListener("click", function () { pickedId = ""; paintPicked(); refreshSend(); inp.focus(); });
          cap.addEventListener("input", refreshSend);
          var s = el("div", { class: "add-rel-pick" },
            el("span", { class: "add-label", text: "Связанный номер" }), picked, inp, list);
          var row = el("div", { class: "add-rel-row" }, s,
            el("label", { class: "add-rel-cap-box" }, el("span", { class: "add-label", text: "Подпись (необязательно)" }), cap),
            el("button", { type: "button", class: "add-rel-x", "aria-label": "Убрать связку", text: "×", onclick: function () { row.remove(); refreshSend(); } }));
          if (pickedId) { cap.value = pickedCap; paintPicked(); }
          row._relId = function () { return pickedId; };
          row._relCap = function () { return String(cap.value || "").trim().slice(0, 120); };
          row._relKnown = !!(init && init.id);
          row._relWas = (init && init.caption) || "";
          relBox.append(row);
        }

        var relBox = el("div", { class: "add-rel" });
        var relSec = el("section", { class: "add-rel-sec" });
        relSec.append(el("h3", { class: "add-extra-t", text: "Связанные номера" }));
        var addRelBtn = el("button", { type: "button", class: "btn btn-s btn-ghost", text: "+ Добавить связанный номер" });
        addRelBtn.addEventListener("click", function () { relRow(); if (relBox.lastChild) relBox.lastChild.scrollIntoView({ block: "nearest" }); });
        (n.related || []).slice(0, 3).forEach(function (r) { relRow(r && r.id ? r : { id: r }); });
        relSec.append(relBox, addRelBtn,
          el("p", { class: "add-hint", text: "Другой номер, с которым этот связан — например, «Горе» и номер «Горе» коллектива «Сумрак» (подтанцовка). Подпись станет заголовком блока, а ваше имя подпишется под ним. Если подпись не заполнить, заголовком будет направление связанного номера — у каждой стороны связки оно своё." }));
        form.append(relSec);

        var more = el("details", { class: "add-more" });
        more.append(el("summary", { text: "Вторая запись концерта — нужна редко" }));
        var v2 = el("input", { class: "add-in", type: "text", placeholder: "https://vk.ru/video..." });
        v2.dataset.x = "video2"; v2.dataset.was = c.video2 || ""; v2.value = c.video2 || "";
        var v2s = el("input", { class: "add-in", type: "text", placeholder: "0:12:30", inputmode: "numeric" });
        v2s.dataset.k = "start2"; v2s.dataset.was = n.start2 || ""; v2s.value = n.start2 || "";
        var v2e = el("input", { class: "add-in", type: "text", placeholder: "0:18:40", inputmode: "numeric" });
        v2e.dataset.k = "end2"; v2e.dataset.was = n.end2 || ""; v2e.value = n.end2 || "";
        more.append(el("div", { class: "add-more-body" },
          el("label", { class: "add-field" },
            el("span", { class: "add-label", text: "Ссылка на вторую запись" }), v2,
            el("span", { class: "add-hint", text: "Если концерт выложен ещё раз отдельным видео — вставьте ссылку." })),
          el("label", { class: "add-field" },
            el("span", { class: "add-label", text: "Начало во второй записи" }), v2s,
            el("span", { class: "add-hint", text: "Где номер начинается в этой записи. Можно не заполнять." })),
          el("label", { class: "add-field" },
            el("span", { class: "add-label", text: "Конец во второй записи" }), v2e,
            el("span", { class: "add-hint", text: "Можно не заполнять." }))));
        form.append(more);
      }

      form.append(sendSummary(form, {
        collective: "Коллектив", performers: "Участники", choreographers: "Постановщики", about: "Описание",
        cover: "Обложка", photos: "Фото номера", video: "Видео номера", start: "Начало", end: "Конец",
        video2: "Вторая запись",
      }));
      form.append(consentRow());
      form.append(el("div", { class: "add-actions" },
        el("button", { type: "submit", class: "btn", text: "Отправить заявку" }),
        el("span", { class: "msg", role: "status" })));
      form.addEventListener("submit", function (e) { e.preventDefault(); sendPatch(form); });
      return form;
    }
    function sendPatch(form) {
      if (D.busy) return;
      var n = D.cur, fields = {}, changed = 0, bad = "";
      Array.prototype.forEach.call(form.querySelectorAll("[data-k]"), function (inp) {
        var k = inp.dataset.k, v = inp.value.trim();
        if (v === (inp.dataset.was || "")) return;
        fields[k] = v; changed++;
      });
      var extra = {};
      Array.prototype.forEach.call(form.querySelectorAll("[data-x]"), function (inp) {
        var k = inp.dataset.x, v = String(inp.value || "").trim();
        if (v === (inp.dataset.was || "")) return;
        extra[k] = v;
      });
      var rels = [];
      var curCover = Object.prototype.hasOwnProperty.call(fields, "cover") ? fields.cover : (n.cover || "");
      var curVideo = Object.prototype.hasOwnProperty.call(fields, "video") ? fields.video : (n.video || "");
      Array.prototype.forEach.call(form.querySelectorAll(".add-rel-row"), function (row) {
        var id = row._relId ? row._relId() : "";
        if (!id) return;
        if (rels.some(function (r) { return r.id === id; })) return;
        rels.push({ id: id, caption: row._relCap ? row._relCap() : "", known: !!(row._relKnown) });
      });
      var knownCaps = {};
      (n.related || []).forEach(function (r) {
        if (r && typeof r === "object" && r.id) knownCaps[r.id] = r.caption || "";
        else if (typeof r === "string") knownCaps[r] = "";
      });
      var relOut = [];
      rels.forEach(function (r) {
        if (Object.prototype.hasOwnProperty.call(knownCaps, r.id)) {
          if ((knownCaps[r.id] || "") !== r.caption) relOut.push({ id: r.id, caption: r.caption, known: true });
        } else {
          relOut.push({ id: r.id, caption: r.caption });
        }
      });
      if (relOut.length) extra.related = relOut;
      var hasExtra = Object.keys(extra).length > 0;
      if (!changed && !hasExtra) { formMsg(form, "Ничего не изменили — заполните хотя бы одно поле."); return; }
      if (curVideo && !curCover) bad = "Видео показывать не с чем: первым на странице всегда идёт обложка, добавьте её.";
      else if (extra.video2 && !URL_RE.test(extra.video2)) bad = "Вторая запись — ссылка, начните с https://";
      else if (fields.start && !TIME_RE.test(fields.start)) bad = "Начало — мм:сс или ч:мм:сс.";
      else if (fields.end && !TIME_RE.test(fields.end)) bad = "Конец — мм:сс или ч:мм:сс.";
      else Object.keys(fields).forEach(function (k) {
        if (bad) return;
        if (k === "about" && fields[k].length > 4000) bad = "Описание слишком длинное.";
        else if (k !== "about" && fields[k].length > 1000) bad = "Одно из полей слишком длинное.";
      });
      if (bad) { formMsg(form, bad, true); return; }
      var jobs = [];
      if (changed) jobs.push(fb.f.addDoc(fcol("submissions"), subDoc("number", fields, n.title, n.concert, n.id)));
      if (hasExtra) jobs.push(fb.f.addDoc(fcol("submissions"), subDoc("number-extra", extra, n.title, n.concert, n.id)));
      D.busy = true;
      busyForm(form, true);
      formMsg(form, "Отправляем заявку…");
      Promise.all(jobs).then(function () {
        D.busy = false; D.done = true;
        try { cdrop("user:reqs:" + (state.user && state.user.uid)); } catch (e) { }
        toast(afterSubmitMsg());
        draw();
      }, function (e) {
        D.busy = false;
        busyForm(form, false);
        formMsg(form, isDenied(e)
          ? "Нет прав на отправку. Скорее всего, в базе ещё не опубликованы правила — напишите тому, кто ведёт сайт."
          : errText(e), true);
      });
    }

    function draw(doneTitle) {
      clear(box);
      if (!state.ready) { box.append(loadingState("Проверяем вход…")); return; }
      if (!state.user) {
        box.append(signInPrompt("Войдите, чтобы добавить в каталог",
          "Так администратор узнает, кого спросить, а новые номера привяжутся к вашей странице. Смотреть каталог можно и без входа."));
        return;
      }
      if (!D.mode) D.mode = modeNow();
      if (!D.mode) { box.append(chooseView()); return; }

      if (D.dataErr) { box.append(errorState("Не удалось загрузить каталог.", function () { D.dataErr = false; loadData().then(function () { draw(); }); })); return; }
      if (!D.data) { box.append(loadingState("Загружаем каталог…")); loadData().then(function () { draw(doneTitle); }); return; }
      if (D.patchId && !D.cur) {
        var want = String(D.patchId);
        var found = allNumbers().filter(function (n) { return n.id === want; })[0];
        if (found) { D.cur = found; D.concert = found.concert || ""; D.qc = ""; D.numsOpen = false; }
        D.patchId = "";
        try { history.replaceState(null, "", "#patch"); } catch (e) { }
        draw(doneTitle);
        return;
      }
      if (D.mode === "concert") { box.append(concertFormView()); return; }
      if (D.mode === "number") {
        if (D.done) box.append(none(doneTitle || "Заявка отправлена",
          "Администратор проверит заявку и обновит сайт — обычно это занимает день.",
          "number", D.team));
        else box.append(numberFormView());
        return;
      }
      var wrap = el("div", { class: "add-work" });
      wrap.append(backLink("← Добавить в каталог"));
      wrap.append(concertStep());
      wrap.append(numberStep());
      if (D.cur && D.done) wrap.append(none("Заявка отправлена",
        "Администратор проверит дополнение и обновит страницу — правку увидят все.",
        "patch", false));
      else if (D.cur) { wrap.append(picked()); wrap.append(patchForm()); }
      box.append(wrap);
    }

    window.addEventListener("hashchange", function () {
      var m = modeNow();
      if (m && m !== D.mode) {
        D.mode = m; D.done = false;
        if (!D.patchId) { D.cur = null; D.concert = ""; D.qc = ""; D.qcOpen = false; D.numsOpen = true; }
        draw();
      }
    });
    views.push(draw);
    draw();
  }

  /* ------------------------------------------------------------ правка каталога
     Страница /admin/. Администратор меняет поля номера, концерта или человека.
     Правка уходит документом в edits/{id}; её переносит в Google Таблицу сборка на GitHub
     (tools/apply_edits.py), после чего сайт пересобирается — и правку видят все. */
  function initAdmin() {
    var box = document.getElementById("admin");
    if (!box) return;
    var REPO = "maratizna/socgum-catalog";
    var KIND = { numbers: "number", concerts: "concert", people: "person" };
    var A = { tab: "numbers", q: "", qBy: {}, open: {}, listHost: null, data: null, dataErr: false, cur: null, busy: false,
              meta: null, metaErr: false, queue: [], queueErr: false,
              subs: [], subsErr: false, subsBusy: false, reports: [], reportsErr: false, userPhotos: [], photosErr: false };

    /* свернуть/развернуть секцию админки, сохраняя состояние между перерисовками */
    function foldSection(id, title, opts) {
      opts = opts || {};
      var det = el("details", { class: "adm-card adm-fold" });
      det.open = A.open[id] !== undefined ? A.open[id] : !!opts.open;
      det.addEventListener("toggle", function () { A.open[id] = det.open; });
      var sum = el("summary", { class: "adm-sum" }, el("span", { class: "adm-sum-t", text: title }));
      if (opts.count != null && opts.count !== "") sum.append(el("span", { class: "adm-chip adm-chip-count", text: String(opts.count) }));
      if (opts.hint) sum.append(el("span", { class: "c-hint adm-sum-hint", text: opts.hint }));
      var body = el("div", { class: "adm-fold-body" });
      det.append(sum, body);
      return { root: det, body: body };
    }
    function fmtVal(v) {
      if (v == null) return "";
      if (Array.isArray(v)) return v.join(", ");
      if (typeof v === "object") { try { return JSON.stringify(v); } catch (e) { return ""; } }
      return String(v);
    }
    function fieldLabel(kind, k) {
      var defs = tabOfKind(kind) === "numbers" ? NUM_FIELDS : tabOfKind(kind) === "concerts" ? CON_FIELDS : PPL_FIELDS;
      for (var i = 0; i < defs.length; i++) if (defs[i].k === k) return defs[i].label;
      var map = { start2: "Начало 2", end2: "Конец 2", video2: "Видео 2", direction2: "Ещё направление" };
      return map[k] || k;
    }
    function tabOfKind(kind) {
      if (kind === "number" || kind === "number-new" || kind === "number-extra") return "numbers";
      if (kind === "concert" || kind === "concert-new") return "concerts";
      return "people";
    }
    function adminItem(kind, id) {
      var arr = (A.data && A.data[tabOfKind(kind)]) || [];
      for (var i = 0; i < arr.length; i++) if (arr[i].id === id) return arr[i];
      return null;
    }
    /* «было → станет» для правки/истории: значения из каталога против полей правки */
    function diffBlock(kind, before, after) {
      after = after || {};
      var keys = Object.keys(after);
      if (!keys.length) return null;
      var box = el("div", { class: "adm-diff" });
      keys.forEach(function (k) {
        var bv = fmtVal(before ? before[k] : ""), av = fmtVal(after[k]);
        if (bv === av) return;
        box.append(el("div", { class: "adm-diff-row" },
          el("span", { class: "adm-diff-k", text: fieldLabel(kind, k) }),
          el("span", { class: "adm-diff-v" },
            bv ? el("s", { class: "adm-diff-old", text: bv }) : el("span", { class: "c-hint", text: "пусто" }),
            el("span", { class: "adm-diff-arr", "aria-hidden": "true", text: "→" }),
            el("b", { class: "adm-diff-new", text: av || "пусто" }))));
      });
      return box.childNodes.length ? box : null;
    }
    var NUM_FIELDS = [
      { k: "title", label: "Название", req: true },
      { k: "collective", label: "Коллектив" },
      { k: "concert", label: "Концерт", type: "select", opts: "concerts" },
      { k: "direction", label: "Направление", type: "select", opts: "directions" },
      { k: "direction2", label: "Ещё направление", type: "select", opts: "directions" },
      { k: "order", label: "№ в концерте", hint: "Порядок номера внутри концерта: 1, 2, 3… Если пусто — сайт поставит по времени начала." },
      { k: "performers", label: "Участники", type: "area", hint: "Имена через запятую — так же, как на странице человека: по ним строятся связи и похожие номера." },
      { k: "choreographers", label: "Постановщики", type: "area", hint: "Имена через запятую." },
      { k: "about", label: "Описание", type: "area" },
      { k: "cover", label: "Обложка", hint: "Имя файла в папке covers (например vs26-svyazany.jpg) или прямая ссылка на картинку." },
      { k: "start", label: "Начало", hint: "мм:сс или ч:мм:сс — с этого места начнётся запись концерта." },
      { k: "end", label: "Конец", hint: "Можно оставить пустым." },
      { k: "links", label: "Ссылки", type: "area", hint: "Соцсети через запятую, пробел или с новой строки." },
      { k: "track", label: "Трек", type: "area", hint: "Ссылка на аудио ВКонтакте." },
      { k: "old_url", label: "Старый адрес" },
    ];
    var CON_FIELDS = [
      { k: "name", label: "Название", req: true },
      { k: "date", label: "Дата", hint: "ГГГГ-ММ-ДД, например 2026-05-14." },
      { k: "video", label: "Видео", hint: "Ссылка на запись концерта. Ссылка на пост ВК тоже подойдёт." },
      { k: "video2", label: "Видео 2", hint: "Запасная ссылка: используется, если основная не открылась." },
      { k: "topic", label: "Тема" },
      { k: "season", label: "Учебный год", hint: "25-26 или 2025–2026." },
      { k: "year", label: "Год", hint: "Четыре цифры." },
      { k: "ctype", label: "Тип концерта" },
      { k: "playlist", label: "Плейлист", hint: "Ссылка на плейлист ВКонтакте или альбом Яндекс Музыки." },
      { k: "cover", label: "Обложка" },
      { k: "about", label: "Описание", type: "area" },
    ];
    var PPL_FIELDS = [
      { k: "name", label: "Имя", req: true, hint: "Меняйте осторожно: в номерах люди записаны этими именами. После переименования поправьте и номера." },
      { k: "about", label: "О себе", type: "area" },
      { k: "link", label: "Ссылка" },
    ];
    function fieldDefs() { return A.tab === "numbers" ? NUM_FIELDS : A.tab === "concerts" ? CON_FIELDS : PPL_FIELDS; }
    function items() { return (A.data && A.data[A.tab]) || []; }
    function titleOf(it) { return A.tab === "people" ? it.name : it.title || it.name || ""; }
    function subOf(it) {
      if (A.tab === "numbers") return [it.concert, it.direction].filter(Boolean).join(" · ");
      if (A.tab === "concerts") return [it.date, it.topic].filter(Boolean).join(" · ");
      return it.link || "";
    }
    function kindLabel(k) {
      if (k === "number") return "Номер";
      if (k === "number-extra") return "Ссылки номера";
      if (k === "concert") return "Концерт";
      if (k === "number-new") return "Новый номер";
      if (k === "team") return "Команда направления";
      if (k === "concert-new") return "Новый концерт";
      return "Человек";
    }

    function loadData() {
      return fetch(ROOT + "admin.json", { cache: "no-store" }).then(function (r) {
        if (!r.ok) throw new Error("admin.json: " + r.status);
        return r.json();
      }).then(function (d) { A.data = d; A.dataErr = false; }, function (e) { A.dataErr = true; console.error(e); });
    }
    function loadMeta() {
      A.metaErr = false;
      return fb.f.getDoc(fdoc("meta/sync")).then(function (s) { A.meta = s.exists() ? s.data() : {}; },
        function () { A.meta = {}; A.metaErr = true; });
    }
    function loadQueue() {
      A.queueErr = false;
      return fb.f.getDocs(fb.f.query(fcol("edits"), fb.f.orderBy("createdAt", "desc"), fb.f.limit(20))).then(function (sn) {
        A.queue = [];
        sn.forEach(function (d) { var v = d.data(); v.id = d.id; A.queue.push(v); });
      }, function (e) { A.queueErr = true; console.error(e); });
    }
    /* заявки с /add/: ждут проверки (new) или ждут переноса в таблицу (approved) */
    function loadSubs() {
      A.subsErr = false;
      return fb.f.getDocs(fb.f.query(fcol("submissions"), fb.f.where("status", "in", ["new", "approved"]), fb.f.limit(30))).then(function (sn) {
        A.subs = [];
        sn.forEach(function (d) { var v = d.data(); v.id = d.id; A.subs.push(v); });
        A.subs.sort(function (a, b) {
          var ta = a.createdAt && a.createdAt.toMillis ? a.createdAt.toMillis() : 0;
          var tb = b.createdAt && b.createdAt.toMillis ? b.createdAt.toMillis() : 0;
          return tb - ta;
        });
      }, function (e) { A.subsErr = true; console.error(e); });
    }
    function loadReports() {
      A.reportsErr = false;
      return fb.f.getDocs(fb.f.query(fcol("reports"), fb.f.where("status", "==", "new"), fb.f.limit(20))).then(function (snap) {
        var list = [];
        snap.forEach(function (d) { var o = d.data(); o.id = d.id; list.push(o); });
        list.sort(function (a, b) { return tsMs(b.createdAt) - tsMs(a.createdAt); });
        return Promise.all(list.map(function (r) {
          return fb.f.getDoc(fdoc("comments/" + r.commentId)).then(function (cd) {
            r.comment = cd.exists() ? cd.data() : null;
            return r;
          }, function () { r.comment = null; return r; });
        }));
      }).then(function (list) { A.reports = list; draw(); }, function () { A.reportsErr = true; draw(); });
    }
    function reasonLabel(k) { return k === "abuse" ? "оскорбления" : k === "ads" ? "реклама и ссылки" : k === "other" ? "другое" : "спам"; }
    function resolveReport(r, status, commentStatus) {
      var jobs = [];
      if (commentStatus) jobs.push(fb.f.updateDoc(fdoc("comments/" + r.commentId), { status: commentStatus }));
      jobs.push(fb.f.updateDoc(fdoc("reports/" + r.id), { status: status, resolvedBy: state.user.uid, resolvedAt: fb.f.serverTimestamp() }));
      return Promise.all(jobs).then(function () {
        toast(status === "resolved" ? "Комментарий скрыт." : "Жалоба отклонена.");
      }).then(reload, function (e) { toast(errText(e)); });
    }
    function renderReports() {
      var live = (A.reports || []).filter(function (r) { return r.status === "new"; });
      var f = foldSection("reports", "Жалобы", { open: !!live.length, count: live.length });
      f.body.append(el("p", { class: "c-hint", text: "Приходят с кнопки «⋯» под комментарием. «Скрыть» убирает комментарий с сайта." }));
      if (A.reportsErr) { f.body.append(el("p", { class: "c-hint", text: "Не удалось прочитать жалобы. Проверьте правила базы." })); return f.root; }
      if (!live.length) { f.body.append(el("p", { class: "c-hint", text: "Жалоб нет." })); return f.root; }
      live.forEach(function (r) {
        var c = r.comment;
        var row = el("div", { class: "adm-report" });
        row.append(el("p", { class: "adm-report-t", text: (c && c.authorName ? c.authorName + ": " : "") + (c ? c.text : "комментарий не найден") }));
        row.append(el("p", { class: "c-hint", text: "Причина: " + reasonLabel(r.reason) + (r.numberId ? " · номер " + r.numberId : "") }));
        var hide = el("button", { type: "button", class: "btn btn-s", text: "Скрыть комментарий" });
        hide.addEventListener("click", function () { hide.disabled = true; resolveReport(r, "resolved", "hidden"); });
        var skip = el("button", { type: "button", class: "btn btn-s btn-ghost", text: "Отклонить" });
        skip.addEventListener("click", function () { skip.disabled = true; resolveReport(r, "rejected", ""); });
        row.append(el("div", { class: "adm-admin-actions" }, hide, skip));
        f.body.append(row);
      });
      return f.root;
    }
    function reload() { return Promise.all([loadMeta(), loadQueue(), loadSubs(), loadReports(), loadAvatarList()]).then(draw); }

    /* Фото пользователей: новые фото приходят со статусом pending и ждут проверки.
       approved — видно на сайте, rejected — скрыто, у человека растёт счётчик отклонений. */
    function loadAvatarList() {
      A.userPhotos = [];
      A.photosErr = false;
      return fb.f.getDocs(fb.f.query(fcol("users"), fb.f.limit(300))).then(function (sn) {
        sn.forEach(function (d) {
          var x = d.data() || {};
          var st = x.avatarStatus || "approved";
          if (!x.avatar && st === "approved") return;
          if (st !== "pending" && st !== "rejected" && !x.avatar) return;
          A.userPhotos.push({
            uid: d.id, avatar: x.avatar || "", avatarBig: x.avatarBig || "",
            status: st, rejects: x.avatarRejects || 0,
            name: x.name || "", nick: x.nick || ""
          });
        });
        A.userPhotos.sort(function (a, b) {
          var rank = { pending: 0, rejected: 1, approved: 2 };
          var dr = (rank[a.status] || 9) - (rank[b.status] || 9);
          if (dr) return dr;
          return String(a.name || a.nick).localeCompare(String(b.name || b.nick), "ru");
        });
      }, function (e) { A.photosErr = true; console.error(e); });
    }
    function setProfilesAvatar(uid, val) {
      return fb.f.getDocs(fb.f.query(fcol("profiles"), fb.f.where("uid", "==", uid))).then(function (sn) {
        if (sn.empty) return;
        var b = fb.f.writeBatch(fb.db);
        sn.forEach(function (d) { b.set(fdoc("profiles/" + d.id), { avatar: val }, { merge: true }); });
        return b.commit();
      }, function () { });
    }
    function approveUserAvatar(u) {
      return fb.f.updateDoc(fdoc("users/" + u.uid), { avatarStatus: "approved", approveCheckedAt: fb.f.serverTimestamp() })
        .then(function () { return setProfilesAvatar(u.uid, u.avatarBig || u.avatar); })
        .then(function () { toast("Фото одобрено — появится на сайте после обновления."); return reload(); },
          function (e) { toast(errText(e)); });
    }
    function rejectUserAvatar(u) {
      return fb.f.updateDoc(fdoc("users/" + u.uid), {
        avatarStatus: "rejected",
        avatarRejects: fb.f.increment(1),
        rejectCheckedAt: fb.f.serverTimestamp()
      }).then(function () { return setProfilesAvatar(u.uid, ""); })
        .then(function () { toast("Фото отклонено. У человека это учтено."); return reload(); },
          function (e) { toast(errText(e)); });
    }
    function removeUserAvatar(uid) {
      return fb.f.updateDoc(fdoc("users/" + uid), { avatar: "", avatarStatus: "", updatedAt: fb.f.serverTimestamp() })
        .then(function () { return setProfilesAvatar(uid, ""); })
        .then(function () { toast("Фото убрано."); return reload(); },
          function (e) { toast(errText(e)); });
    }
    function avatarGroupBox(title, arr, kind) {
      var box = el("div", { class: "adm-ava-group" });
      box.append(el("h3", { class: "adm-ava-h", text: title + " · " + arr.length }));
      if (!arr.length) { box.append(el("p", { class: "c-hint", text: "Пусто." })); return box; }
      var wrap = el("div", { class: "adm-avas" });
      arr.forEach(function (u) {
        var acts = el("div", { class: "adm-ava-acts" });
        if (u.status !== "approved") acts.append(el("button", { type: "button", class: "btn btn-s", text: "Одобрить", onclick: function () { approveUserAvatar(u); } }));
        if (u.status !== "rejected") acts.append(el("button", { type: "button", class: "btn btn-s btn-ghost", text: "Отклонить", onclick: function () { rejectUserAvatar(u); } }));
        acts.append(el("button", { type: "button", class: "linkbtn", text: "Убрать", onclick: function () { if (confirm("Убрать фото совсем?")) removeUserAvatar(u.uid); } }));
        wrap.append(el("div", { class: "adm-ava adm-ava-" + u.status },
          u.avatar ? el("img", { class: "adm-ava-img", src: u.avatar, alt: "" }) : el("span", { class: "adm-ava-img adm-ava-none", text: "—" }),
          el("span", { class: "adm-ava-nm", text: u.name || u.nick || u.uid }),
          el("span", { class: "c-hint", text: u.status === "pending" ? "ждёт проверки" : u.status === "rejected" ? "отклонено" + (u.rejects ? " · всего " + u.rejects : "") : "одобрено" }),
          acts));
      });
      box.append(wrap);
      return box;
    }
    function renderAvatars() {
      var list = A.userPhotos || [];
      var pend = list.filter(function (u) { return u.status === "pending"; });
      var rej = list.filter(function (u) { return u.status === "rejected"; });
      var appr = list.filter(function (u) { return u.status !== "pending" && u.status !== "rejected"; });
      var f = foldSection("photos", "Фото пользователей", { open: !!pend.length, count: pend.length ? pend.length + " ждут" : list.length });
      f.body.append(el("p", { class: "adm-hint-text", text: "Новое фото сначала ждёт проверки: «Одобрить» — появится у комментариев и на странице человека, «Отклонить» — скрыто, человек увидит статус и сможет загрузить другое. Счётчик отклонений копится у человека." }));
      if (A.photosErr) { f.body.append(el("p", { class: "c-hint", text: "Не удалось прочитать список фото." })); return f.root; }
      if (!list.length) { f.body.append(el("p", { class: "c-hint", text: "Фотографий пока нет." })); return f.root; }
      if (pend.length) f.body.append(avatarGroupBox("Ждут проверки", pend, "pending"));
      if (rej.length) f.body.append(avatarGroupBox("Отклонены", rej, "rejected"));
      f.body.append(avatarGroupBox("Одобрены", appr, "approved"));
      return f.root;
    }

    function dispatchBuild() {
      var pat = (A.meta && A.meta.ghPat) || "";
      if (!pat) return Promise.resolve("cron");
      return fetch("https://api.github.com/repos/" + REPO + "/actions/workflows/build.yml/dispatches", {
        method: "POST",
        headers: { "Authorization": "Bearer " + pat, "Accept": "application/vnd.github+json", "Content-Type": "application/json" },
        body: JSON.stringify({ ref: "main" })
      }).then(function (r) { return r.status === 204 || r.status === 201 ? "sent" : "fail:" + r.status; },
        function () { return "fail:net"; });
    }

    function fieldRow(f, value) {
      var input;
      if (f.type === "select") {
        var list = f.opts === "concerts"
          ? ((A.data && A.data.concerts) || []).map(function (c) { return c.name; })
          : ((A.data && A.data[f.opts]) || []);
        input = el("select", { class: "adm-in", name: f.k });
        input.append(el("option", { value: "", text: "— не выбрано —" }));
        list.forEach(function (v) {
          var o = el("option", { value: v, text: v });
          if (v === value) o.selected = true;
          input.append(o);
        });
        if (value && list.indexOf(value) < 0) {   // значение из таблицы, которого нет в списке
          var extra = el("option", { value: value, text: value + " (нет в списке)" });
          extra.selected = true;
          input.append(extra);
        }
      } else if (f.type === "area") {
        input = el("textarea", { class: "adm-in adm-area", name: f.k, rows: f.k === "about" ? 4 : 2 });
        input.value = value || "";
      } else {
        input = el("input", { class: "adm-in", name: f.k, type: "text" });
        input.value = value || "";
      }
      input.dataset.k = f.k;
      input.dataset.was = value || "";
      return el("label", { class: "adm-field" + (f.k === "about" || f.type === "area" ? " adm-wide" : "") },
        el("span", { class: "adm-label", text: f.label + (f.req ? " *" : "") }),
        input,
        f.hint ? el("span", { class: "adm-hint", text: f.hint }) : null);
    }

    function renderForm() {
      var it = A.cur;
      var wrap = el("div", { class: "adm-card" });
      wrap.append(
        el("div", { class: "adm-card-head" },
          el("button", { type: "button", class: "linkbtn adm-back", text: "← к списку", onclick: function () { A.cur = null; draw(); } }),
          el("h2", { class: "adm-title", text: titleOf(it) || "Без названия" }),
          el("span", { class: "c-hint", text: "ID: " + it.id })),
        it.url ? el("p", { class: "adm-sub" }, el("a", { class: "linkbtn", href: it.url, target: "_blank", rel: "noopener", text: "Открыть страницу на сайте" })) : null);
      var form = el("form", { class: "adm-form", onsubmit: function (e) { e.preventDefault(); save(form); } });
      fieldDefs().forEach(function (f) {
        var row = fieldRow(f, it[f.k]);
        if (A.tab === "concerts" && f.k === "name") row.append(el("span", { class: "adm-warn", text: "Имя концерта указано в каждом номере — после переименования проверьте номера этого концерта." }));
        form.append(row);
      });
      form.append(el("div", { class: "adm-actions" },
        el("button", { type: "submit", class: "btn adm-save", text: "Сохранить правку" }),
        el("button", { type: "button", class: "btn btn-ghost", text: "Отмена", onclick: function () { A.cur = null; draw(); } }),
        el("span", { class: "adm-msg", role: "status" })));
      wrap.append(form);
      return wrap;
    }

    function checkValues(fields, form) {
      var defs = fieldDefs();
      for (var i = 0; i < defs.length; i++) {
        var f = defs[i], v = fields[f.k];
        if (v == null) continue;
        if (f.req && !String(v).trim()) return "Заполните поле «" + f.label + "».";
        if (String(v).length > (f.k === "about" ? 4000 : 1000)) return "Поле «" + f.label + "» слишком длинное.";
      }
      if (A.tab === "concerts") {
        if (fields.date && !/^\d{4}-\d{2}-\d{2}$/.test(fields.date.trim())) return "Дата — в виде ГГГГ-ММ-ДД.";
        if (fields.year && !/^\d{4}$/.test(fields.year.trim())) return "Год — четыре цифры.";
      }
      if (A.tab === "numbers") {
        var t = /^\d{1,2}(:\d{1,2}){1,2}$/;
        if (fields.start && fields.start.trim() && !t.test(fields.start.trim())) return "Начало — мм:сс или ч:мм:сс.";
        if (fields.end && fields.end.trim() && !t.test(fields.end.trim())) return "Конец — мм:сс или ч:мм:сс.";
      }
      return "";
    }

    function save(form) {
      if (A.busy) return;
      var msg = form.querySelector(".adm-msg");
      var fields = {}, changed = 0;
      Array.prototype.forEach.call(form.querySelectorAll("[data-k]"), function (inp) {
        var k = inp.dataset.k, v = inp.value;
        if (v !== (inp.dataset.was || "")) { fields[k] = v; changed++; }
      });
      var bad = checkValues(fields, form);
      if (bad) { if (msg) msg.textContent = bad; return; }
      if (!changed) { toast("Ничего не изменилось"); return; }
      A.busy = true;
      Array.prototype.forEach.call(form.querySelectorAll("button"), function (b) { b.disabled = true; });
      if (msg) msg.textContent = "Отправляем правку…";
      fb.f.addDoc(fcol("edits"), {
        kind: KIND[A.tab], targetId: A.cur.id, fields: fields,
        uid: state.user.uid, email: state.user.email || "",
        createdAt: fb.f.serverTimestamp(), status: "new"
      }).then(function () {
        if (msg) msg.textContent = "Правка отправлена. Обновляем таблицу…";
        return dispatchBuild().then(function (res) {
          A.busy = false;
          toast(res === "sent" ? "Правка отправлена. Сайт обновится через 1–2 минуты."
            : res === "cron" ? "Правка в очереди. Сайт пересоберётся сам в течение 10 минут."
              : "Правка в очереди, но запустить сборку не удалось. Сайт пересоберётся сам в течение 10 минут.");
          A.cur = null;
          return reload();
        });
      }, function (e) {
        A.busy = false;
        Array.prototype.forEach.call(form.querySelectorAll("button"), function (b) { b.disabled = false; });
        if (msg) msg.textContent = isDenied(e)
          ? "Нет прав на запись правки. Скорее всего, в базе ещё не опубликованы обновлённые правила — напишите тому, кто ведёт сайт."
          : errText(e);
      });
    }

    function renderList() {
      var q = norm(A.q);
      var all = items();
      var list = all.filter(function (it) {
        if (!q) return true;
        return norm([titleOf(it), subOf(it), it.id].join(" ")).indexOf(q) >= 0;
      });
      var wrap = el("div", { class: "adm-list-wrap" });
      if (q) {
        wrap.append(el("div", { class: "adm-bar" },
          el("span", { class: "adm-count", text: "Найдено: " + list.length + " из " + all.length }),
          el("button", { type: "button", class: "linkbtn", text: "Сбросить поиск", onclick: function () { A.q = ""; draw(); } })));
      }
      if (!list.length) {
        wrap.append(el("p", { class: "c-hint", text: q ? "По запросу «" + A.q + "» ничего не найдено. Проверьте раскладку или сбросьте поиск." : "В этом разделе пока пусто." }));
        return wrap;
      }
      var ul = el("ul", { class: "adm-list" });
      list.slice(0, 400).forEach(function (it) {
        var btn = el("button", { type: "button", class: "adm-item", onclick: function () { A.cur = it; draw(); } },
          el("span", { class: "adm-item-t", text: titleOf(it) || "Без названия" }),
          subOf(it) ? el("span", { class: "adm-item-s", text: subOf(it) }) : null,
          el("span", { class: "adm-item-id", text: it.id }));
        ul.append(el("li", null, btn));
      });
      wrap.append(ul);
      return wrap;
    }

    function statusChip(st) {
      var map = { new: "в очереди", applied: "применено", error: "ошибка", approved: "принята", rejected: "отклонена", cancelled: "отменена" };
      return el("span", { class: "adm-chip adm-chip-" + (st || "new"), text: map[st] || st || "—" });
    }
    function fmtStamp(ts) {
      try { if (ts && ts.toDate) { var d = ts.toDate(); return d.toLocaleString("ru-RU", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }); } } catch (e) { }
      return "";
    }

    function renderOverview() {
      var subsNew = (A.subs || []).filter(function (s) { return s.status === "new"; }).length;
      var qNew = (A.queue || []).filter(function (q) { return q.status === "new"; }).length;
      var repNew = (A.reports || []).filter(function (r) { return r.status === "new"; }).length;
      var phNew = (A.userPhotos || []).filter(function (u) { return u.status === "pending"; }).length;
      var f = foldSection("overview", "Сводка", { open: true });
      function cell(n, t, note) {
        return el("div", { class: "adm-ov-box" }, el("b", { class: "adm-ov-n", text: String(n) }), el("span", { class: "adm-ov-t", text: t }), el("span", { class: "c-hint", text: note || "" }));
      }
      f.body.append(el("div", { class: "adm-ov" },
        cell(subsNew, "новые заявки", "ждут проверки"),
        cell(qNew, "правки в очереди", "уйдут при сборке"),
        cell(repNew, "жалобы", "на разбор"),
        cell(phNew, "фото на проверке", "оранжевые ниже")));
      f.body.append(el("p", { class: "c-hint", text: "Правки и заявки применяются кнопкой «Собрать сайт сейчас»." }));
      return f.root;
    }

    function renderQueue() {
      var f = foldSection("queue", "Очередь правок", { open: true, count: (A.queue || []).length });
      if (A.queueErr) {
        f.body.append(el("p", { class: "c-hint", text: "Не удалось прочитать очередь. Проверьте права администратора и правила базы." }));
        return f.root;
      }
      if (!A.queue.length) {
        f.body.append(el("p", { class: "c-hint", text: "Правок пока нет. Всё, что вы сохраните выше, появится здесь." }));
        return f.root;
      }
      var ul = el("ul", { class: "adm-queue-list" });
      A.queue.forEach(function (q) {
        var item = adminItem(q.kind, q.targetId);
        var named = item ? (item.title || item.name || "") : "";
        var nf = q.fields ? Object.keys(q.fields).length : 0;
        var right = el("span", { class: "adm-queue-r" },
          statusChip(q.status),
          el("span", { class: "c-hint", text: fmtStamp(q.createdAt) }));
        if (q.status === "new") {
          right.append(el("button", { type: "button", class: "btn btn-s btn-ghost", text: "Отменить", onclick: function () {
            if (!confirm("Отменить эту правку? В таблицу она не попадёт.")) return;
            fb.f.updateDoc(fdoc("edits/" + q.id), { status: "cancelled", cancelledAt: fb.f.serverTimestamp(), cancelledBy: state.user.uid })
              .then(function () { toast("Правка отменена."); return reload(); }, function (e) { toast(errText(e)); });
          } }));
        }
        var before = {};
        if (item) Object.keys(q.fields || {}).forEach(function (k) { before[k] = item[k]; });
        ul.append(el("li", { class: "adm-queue-item" },
          el("div", { class: "adm-q-head" },
            el("span", { class: "adm-queue-t", text: kindLabel(q.kind) + (named ? ": " + named : "") }),
            el("span", { class: "c-hint adm-q-id", text: q.targetId || "" })),
          diffBlock(q.kind, before, q.fields),
          el("div", { class: "adm-q-foot" },
            el("span", { class: "c-hint", text: nf + " пол." + (q.error ? " · ошибка: " + q.error : "") }),
            right)));
      });
      f.body.append(ul);
      f.body.append(el("p", { class: "c-hint", text: "Сверху — что было в каталоге, снизу строки — какой станет запись после сборки." }));
      return f.root;
    }

    function renderHistory() {
      var done = (A.queue || []).filter(function (q) { return q.status === "applied"; });
      var f = foldSection("history", "История правок", { open: false, count: done.length });
      if (A.queueErr) {
        f.body.append(el("p", { class: "c-hint", text: "Не удалось прочитать историю. Проверьте права администратора." }));
        return f.root;
      }
      if (!done.length) {
        f.body.append(el("p", { class: "c-hint", text: "Применённых правок пока нет. После первой сборки здесь появится история с откатом." }));
        return f.root;
      }
      var ul = el("ul", { class: "adm-queue-list" });
      done.forEach(function (q) {
        var item = adminItem(q.kind, q.targetId);
        var named = item ? (item.title || item.name || "") : "";
        var prev = q.prev || {}, keys = Object.keys(prev);
        var after = {};
        if (item) keys.forEach(function (k) { after[k] = item[k]; });
        var right = el("span", { class: "adm-queue-r" },
          statusChip("applied"),
          el("span", { class: "c-hint", text: fmtStamp(q.appliedAt || q.createdAt) }));
        if (keys.length) {
          right.append(el("button", { type: "button", class: "btn btn-s btn-ghost", text: "Откатить", onclick: function () {
            if (!confirm("Вернуть прежние значения? Изменение уйдёт в таблицу после сборки.")) return;
            var back = {};
            keys.forEach(function (k) { back[k] = prev[k]; });
            fb.f.addDoc(fcol("edits"), {
              kind: q.kind, targetId: q.targetId, fields: back,
              uid: state.user.uid, email: state.user.email || "",
              createdAt: fb.f.serverTimestamp(), status: "new",
              reverts: q.id, label: "Откат правки"
            }).then(function () {
              toast("Откат отправлен. Сайт обновится после сборки.");
              dispatchBuild();
              return reload();
            }, function (e) { toast(errText(e)); });
          } }));
        } else {
          right.append(el("span", { class: "c-hint", text: "без сохранённых значений" }));
        }
        ul.append(el("li", { class: "adm-queue-item" },
          el("div", { class: "adm-q-head" },
            el("span", { class: "adm-queue-t", text: kindLabel(q.kind) + (named ? ": " + named : "") }),
            el("span", { class: "c-hint adm-q-id", text: q.targetId || "" })),
          diffBlock(q.kind, Object.keys(after).length ? after : null, prev),
          el("div", { class: "adm-q-foot" }, el("span", { class: "c-hint", text: "сейчас → было" }), right)));
      });
      f.body.append(ul);
      return f.root;
    }

    function renderSubs() {
      var newN = (A.subs || []).filter(function (x) { return x.status === "new"; }).length;
      var f = foldSection("subs", "Заявки с сайта", { open: !!newN, count: (A.subs || []).length });
      if (A.subsErr) {
        f.body.append(el("p", { class: "c-hint", text: "Не удалось прочитать заявки. Проверьте права администратора и правила базы." }));
        return f.root;
      }
      if (!A.subs.length) {
        f.body.append(el("p", { class: "c-hint", text: "Заявок пока нет. Всё, что пришлют через страницу «Дополнить номер», появится здесь." }));
        return f.root;
      }
      var ul = el("ul", { class: "adm-queue-list" });
      var search = el("input", { class: "c-input adm-subs-search", type: "search", placeholder: "Поиск: номер, концерт, автор, почта", "aria-label": "Поиск по заявкам" });
      search.addEventListener("input", function () {
        var q = norm(search.value);
        Array.prototype.forEach.call(ul.children, function (li) {
          li.hidden = !!q && norm(li.getAttribute("data-s") || "").indexOf(q) < 0;
        });
      });
      A.subs.forEach(function (s) {
        var flds = s.fields || {}, keys = Object.keys(flds);
        var det = keys.map(function (k) { return fieldLabel(s.kind, k) + ": " + String(flds[k]).slice(0, 80); }).join("; ");
        var right = el("span", { class: "adm-queue-r" });
        if (s.status === "new") {
          right.append(
            el("button", { type: "button", class: "btn btn-s", text: "Принять", onclick: function () { decide(s, "approved"); } }),
            el("button", { type: "button", class: "btn btn-s btn-ghost", text: "Отклонить", onclick: function () { decide(s, "rejected"); } }));
        } else {
          right.append(statusChip(s.status));
        }
        right.append(el("span", { class: "c-hint", text: fmtStamp(s.createdAt) }));
        var title = s.number || s.targetId || "";
        if (!title || title === "new") {
          title = flds.title || flds.name || flds.direction || "заявка";
        }
        ul.append(el("li", { class: "adm-queue-item", "data-s": norm([kindLabel(s.kind), title, s.concert, s.authorName, s.authorEmail, det].filter(Boolean).join(" ")) },
          el("div", { class: "adm-q-head" },
            el("span", { class: "adm-queue-t", text: kindLabel(s.kind) + ": " + title }),
            el("span", { class: "c-hint", text: fmtStamp(s.createdAt) })),
          el("span", { class: "c-hint", text: [s.concert, s.authorName, s.authorEmail].filter(Boolean).join(" · ") + (keys.length ? " · " + keys.length + " пол." : "") }),
          det ? el("span", { class: "c-hint adm-sub-det", text: det }) : null,
          right));
      });
      f.body.append(search);
      f.body.append(ul);
      return f.root;
    }

    function decide(s, status) {
      if (A.subsBusy) return;
      A.subsBusy = true;
      fb.f.setDoc(fdoc("submissions/" + s.id), {
        status: status,
        approvedBy: state.user.email || state.user.uid,
        approvedAt: fb.f.serverTimestamp()
      }, { merge: true }).then(function () {
        A.subsBusy = false;
        if (status === "approved") {
          toast("Заявка принята. Нажмите «Собрать сайт сейчас» в блоке «Сборка сайта» — она уйдёт в таблицу, и сайт обновится.");
        } else {
          toast("Заявка отклонена.");
        }
        return reload();
      }, function (e) {
        A.subsBusy = false;
        toast(isDenied(e) ? "Нет прав на это действие. Проверьте правила базы." : errText(e));
      });
    }

    function renderSync() {
      var f = foldSection("sync", "Сборка сайта", { open: false });
      var pat = (A.meta && A.meta.ghPat) || "";
      var msg = el("span", { class: "adm-msg", role: "status" });
      var inp = el("input", { class: "adm-in adm-secret", type: "text", name: "gh-token", placeholder: pat ? "токен сохранён — вставьте новый, чтобы заменить" : "github_pat_…", autocomplete: "off", autocapitalize: "off", spellcheck: "false", "data-1p-ignore": "1", "data-lpignore": "true" });
      f.body.append(
        el("p", { class: "adm-hint-text", text: "Чтобы правка была на сайте через минуту, сайту нужен токен GitHub (право Actions: write). Вставьте его один раз — он хранится в базе и виден только администраторам. Без токена правки тоже применяются, но сборка ждёт ближайшего запуска по расписанию (до 10 минут)." }),
        el("div", { class: "adm-row" }, inp,
          el("button", { type: "button", class: "btn adm-save", text: "Сохранить токен", onclick: function () {
            var v = inp.value.trim();
            fb.f.setDoc(fdoc("meta/sync"), { ghPat: v, ghPatUpdated: fb.f.serverTimestamp(), by: state.user.uid }, { merge: true }).then(function () {
              if (A.meta) A.meta.ghPat = v;
              msg.textContent = v ? "Токен сохранён." : "Токен удалён.";
              toast(v ? "Токен сохранён" : "Токен удалён");
            }, function (e) { msg.textContent = isDenied(e) ? "Нет прав на это действие." : errText(e); });
          } }),
          el("button", { type: "button", class: "btn btn-ghost", text: "Собрать сайт сейчас", onclick: function () {
            msg.textContent = "Запускаем сборку…";
            dispatchBuild().then(function (res) {
              msg.textContent = res === "sent" ? "Сборка запущена."
                : res === "cron" ? "Токен не задан — сайт соберётся сам по расписанию."
                  : "Не получилось запустить сборку: проверьте токен.";
            });
          } })),
        msg,
        el("p", { class: "adm-hint-text", text: "Где взять токен: GitHub → Settings → Developer settings → Personal access tokens → Fine-grained tokens → новый токен с доступом к репозиторию socgum-catalog и правом Actions: Read and write." }));
      return f.root;
    }

    function draw() {
      clear(box);
      if (window.SGSlow && window.SGSlow.done && state.ready) window.SGSlow.done();
      if (!state.ready) { box.append(loadingState("Проверяем вход…")); return; }
      if (!state.user) {
        box.append(signInPrompt("Войдите, чтобы править каталог", "Правка каталога доступна администраторам сайта. Войти можно через Google или по e-mail."));
        return;
      }
      if (!state.admin) {
        box.append(emptyState("Правка каталога только для администраторов",
          "Ваш аккаунт не отмечен как администратор. Если это ошибка — напишите тому, кто ведёт каталог.",
          el("a", { class: "btn btn-s", href: ROOT + "account/", text: "В кабинет" })));
        return;
      }
      if (A.dataErr) {
        box.append(errorState("Не удалось загрузить каталог.", function () { A.dataErr = false; loadData().then(draw); }));
        return;
      }
      if (!A.data) { box.append(loadingState("Загружаем каталог…")); loadData().then(draw); return; }

      var head = el("div", { class: "adm-tools" });
      var tabs = el("nav", { class: "adm-tabs", "aria-label": "Что правим" });
      [["numbers", "Номера"], ["concerts", "Концерты"], ["people", "Люди"]].forEach(function (t) {
        tabs.append(el("button", {
          type: "button", class: "adm-tab" + (A.tab === t[0] ? " is-on" : ""), text: t[1],
          onclick: function () { if (A.tab === t[0]) return; A.tab = t[0]; A.cur = null; A.q = ""; draw(); }
        }));
      });
      var search = el("input", { class: "adm-in adm-search", type: "search", placeholder: "Поиск по названию или ID" });
      search.value = A.q;
      search.addEventListener("input", function () {
        A.q = search.value;
        if (A.cur) return;   // не перерисовываем форму из-под руки
        var slotEl = document.getElementById("adm-list-slot");
        if (slotEl) { clear(slotEl); slotEl.append(renderList()); }
      });
      head.append(tabs, search);
      box.append(head);
      if (A.cur) {
        box.append(renderForm());
      } else {
        var tabTitles = { numbers: "Номера", concerts: "Концерты", people: "Люди" };
        var totalItems = items().length;
        var listFold = foldSection("list-" + A.tab, tabTitles[A.tab] + " каталога", { open: true, count: totalItems });
        var slotEl = el("div", { class: "adm-list-slot", id: "adm-list-slot" });
        slotEl.append(renderList());
        listFold.body.append(slotEl);
        box.append(listFold.root);
      }
      box.append(renderOverview(), renderSubs(), renderReports(), renderAvatars(), renderQueue(), renderHistory(), renderSync());
    }

    views.push(draw);
    reload();
  }

  /* ------------------------------------------------------------ запуск */
  var slot = document.getElementById("auth-slot");
  load().then(function () {
    initNumber(); initNumberEdit(); initPlaylistAdd(); initPerson(); initAccount(); initUserPage(); initPlPage(); initSettings(); initHot(); initAdd(); initAdmin();
    views.unshift(drawAuth);
    fb.a.onAuthStateChanged(fb.auth, function (user) { loadMe(user).then(refreshViews); });
  }, function (e) {
    console.error(e);
    if (slot) slot.textContent = "";
    var acc = document.getElementById("account");
    if (acc) acc.textContent = "Сервис входа сейчас недоступен. Попробуйте позже.";
    var cm = document.getElementById("comments");
    if (cm) cm.append(errorState("Сервис комментариев сейчас недоступен.", function () { location.reload(); }));
  });
})();
