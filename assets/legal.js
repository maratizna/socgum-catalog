/* Согласия: плашка cookie, настройки cookie и галочка перед входом/заявкой.
   Подключается на всех страницах до social.js. */
(function () {
  var VERSION = "2026-12-01";
  var LEGAL = "sg:legal";
  var COOKIE = "sg:cookie";
  var root = document.documentElement.getAttribute("data-root") || "";

  function read(k) {
    try { var v = localStorage.getItem(k); return v ? JSON.parse(v) : null; } catch (e) { return null; }
  }
  function write(k, v) {
    try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { }
  }
  function stale(k) {
    var v = read(k);
    return !(v && v.t && Date.now() - v.t < 365 * 864e5);
  }
  function prefs() {
    var v = read(COOKIE) || {};
    return { mode: v.mode === "all" ? "all" : "necessary", analytics: !!v.analytics, t: v.t || 0 };
  }
  function savePrefs(p) {
    write(COOKIE, { mode: p.analytics ? "all" : "necessary", analytics: !!p.analytics, t: Date.now() });
  }
  function ok() {
    var v = read(LEGAL);
    return !!(v && v.v === VERSION);
  }
  function agree() { write(LEGAL, { v: VERSION, t: Date.now() }); }

  function el(tag, attrs, kids) {
    var n = document.createElement(tag);
    if (attrs) for (var k in attrs) {
      var v = attrs[k];
      if (typeof v === "function" && k.indexOf("on") === 0) n.addEventListener(k.slice(2), v);
      else if (k === "class") n.className = v;
      else if (k === "text") n.textContent = v;
      else if (k === "html") n.innerHTML = v;
      else if (v === true) n.setAttribute(k, "");
      else if (v === false || v == null) { /* пропускаем */ }
      else n.setAttribute(k, v);
    }
    (kids || []).forEach(function (c) {
      if (c == null) return;
      n.appendChild(typeof c === "string" ? document.createTextNode(c) : c);
    });
    return n;
  }
  function link(href, text) {
    var a = el("a", { href: root + href }, [text]);
    if (/^(https?:|mailto:)/.test(href)) { a.target = "_blank"; a.rel = "noopener"; }
    return a;
  }
  function hideBar() {
    var bar = document.querySelector(".cookie-bar");
    if (bar) bar.remove();
    document.body.classList.remove("has-cookie-bar");
  }
  function dialog() {
    return el("dialog", { class: "legal-dialog" }, []);
  }

  /* ---------- плашка cookie ---------- */
  function cookieBar() {
    if (!stale(COOKIE) || document.querySelector(".cookie-bar")) return;
    var bar = el("aside", { class: "cookie-bar", role: "dialog", "aria-label": "Использование cookie" }, [
      el("p", { class: "cookie-text" }, [
        el("b", { text: "Мы используем cookie. " }),
        "Они нужны, чтобы работал вход и сохранялся каталог, а аналитика включается только с вашего согласия. ",
        link("cookies/", "Подробнее"),
        "."
      ]),
      el("div", { class: "cookie-actions" }, [
        el("button", { class: "btn btn-s", type: "button", text: "Принять все", onclick: function () { savePrefs({ analytics: true }); hideBar(); } }),
        el("button", { class: "btn btn-s btn-ghost", type: "button", text: "Только необходимые", onclick: function () { savePrefs({ analytics: false }); hideBar(); } }),
        el("button", { class: "btn btn-s btn-ghost", type: "button", text: "Настроить", onclick: function () { openSettings(); } })
      ])
    ]);
    document.body.appendChild(bar);
    document.body.classList.add("has-cookie-bar");
  }

  /* ---------- настройки cookie ---------- */
  function openSettings() {
    var old = document.getElementById("cookie-dialog");
    if (old) old.remove();
    var p = prefs();
    var necessary = el("input", { type: "checkbox", checked: true, disabled: true, id: "cookie-necessary" });
    var analytics = el("input", { type: "checkbox", id: "cookie-analytics" });
    if (p.analytics) analytics.checked = true;
    var dlg = dialog();
    dlg.id = "cookie-dialog";
    var card = el("div", { class: "legal-card" }, [
      el("h2", { text: "Настройки cookie" }),
      el("p", { text: "Необходимые файлы нужны для входа и работы каталога — отключить их нельзя. Необязательные можно включать и выключать." }),
      el("label", { class: "legal-check legal-check-off" }, [
        necessary,
        el("span", null, [el("b", { text: "Необходимые" }), " — вход, плейлисты, офлайн-копия каталога. Всегда включены."])
      ]),
      el("label", { class: "legal-check" }, [
        analytics,
        el("span", null, [el("b", { text: "Аналитика и статистика" }), " — чтобы понимать, что на сайте смотрят и что искать. Не включается по умолчанию."])
      ]),
      el("div", { class: "legal-actions" }, [
        el("button", { class: "btn", type: "button", text: "Сохранить", onclick: function () { savePrefs({ analytics: analytics.checked }); hideBar(); dlg.close(); } }),
        el("button", { class: "btn btn-ghost", type: "button", text: "Только необходимые", onclick: function () { savePrefs({ analytics: false }); hideBar(); dlg.close(); } }),
        el("button", { class: "btn btn-ghost", type: "button", text: "Отмена", onclick: function () { dlg.close(); } })
      ])
    ]);
    dlg.appendChild(card);
    dlg.addEventListener("click", function (e) { if (e.target === dlg) dlg.close(); });
    dlg.addEventListener("close", function () { dlg.remove(); });
    document.body.appendChild(dlg);
    if (dlg.showModal) dlg.showModal(); else dlg.setAttribute("open", "");
  }

  /* ---------- галочка согласия перед входом ---------- */
  function gate(cb) {
    if (ok()) { if (cb) cb(); return; }
    var old = document.getElementById("legal-dialog");
    if (old) old.remove();
    var check = el("input", { type: "checkbox", id: "legal-agree" });
    var go = el("button", { class: "btn", type: "button", text: "Продолжить", disabled: true });
    check.addEventListener("change", function () { go.disabled = !check.checked; });
    var dlg = dialog();
    dlg.id = "legal-dialog";
    var card = el("div", { class: "legal-card" }, [
      el("h2", { text: "Один шаг перед входом" }),
      el("p", { text: "Чтобы оценивать, комментировать и собирать плейлисты, нужно ваше согласие. Читать каталог можно и без входа." }),
      el("label", { class: "legal-check" }, [
        check,
        el("span", null, [
          "Принимаю ",
          link("terms/", "Пользовательское соглашение"),
          ", ",
          link("privacy/", "Политику обработки персональных данных"),
          " и ",
          link("cookies/", "Политику cookie"),
          "."
        ])
      ]),
      el("div", { class: "legal-actions" }, [
        go,
        el("button", { class: "btn btn-ghost", type: "button", text: "Отмена", onclick: function () { dlg.close(); } })
      ])
    ]);
    dlg.appendChild(card);
    dlg.addEventListener("click", function (e) { if (e.target === dlg) dlg.close(); });
    dlg.addEventListener("close", function () { dlg.remove(); });
    go.addEventListener("click", function () {
      if (!check.checked) return;
      agree();
      dlg.close();
      if (cb) cb();
    });
    document.body.appendChild(dlg);
    if (dlg.showModal) dlg.showModal(); else dlg.setAttribute("open", "");
  }

  window.SGLegal = { ok: ok, agree: agree, gate: gate, openSettings: openSettings };

  function init() {
    cookieBar();
    var reset = document.getElementById("cookie-settings");
    if (reset) reset.addEventListener("click", function (e) { e.preventDefault(); openSettings(); });
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init); else init();
})();
