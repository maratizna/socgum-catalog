/* Согласия: плашка cookie и галочка перед входом/заявкой.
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
  function ok() {
    var v = read(LEGAL);
    return !!(v && v.v === VERSION);
  }
  function agree() { write(LEGAL, { v: VERSION, t: Date.now() }); }

  function el(tag, attrs, kids) {
    var n = document.createElement(tag);
    if (attrs) for (var k in attrs) {
      if (k === "class") n.className = attrs[k];
      else if (k === "text") n.textContent = attrs[k];
      else if (k === "html") n.innerHTML = attrs[k];
      else n.setAttribute(k, attrs[k]);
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

  /* ---------- плашка cookie ---------- */
  function cookieBar() {
    if (!stale(COOKIE) || document.querySelector(".cookie-bar")) return;
    var bar = el("aside", { class: "cookie-bar", role: "dialog", "aria-label": "Использование cookie" }, [
      el("p", { class: "cookie-text" }, [
        el("b", { text: "Мы используем cookie. " }),
        "Они нужны, чтобы работал вход, сохранялись плейлисты и каталог открывался без сети. Аналитика — только с вашего согласия. ",
        link("cookies/", "Подробнее"),
        "."
      ]),
      el("div", { class: "cookie-actions" }, [
        el("button", { class: "btn btn-s", type: "button", text: "Принять все", onclick: function () { write(COOKIE, { mode: "all", t: Date.now() }); bar.remove(); document.body.classList.remove("has-cookie-bar"); } }),
        el("button", { class: "btn btn-s btn-ghost", type: "button", text: "Только необходимые", onclick: function () { write(COOKIE, { mode: "necessary", t: Date.now() }); bar.remove(); document.body.classList.remove("has-cookie-bar"); } })
      ])
    ]);
    document.body.appendChild(bar);
    document.body.classList.add("has-cookie-bar");
  }

  /* ---------- галочка согласия перед входом ---------- */
  function gate(cb) {
    if (ok()) { if (cb) cb(); return; }
    var old = document.getElementById("legal-dialog");
    if (old) old.remove();
    var check = el("input", { type: "checkbox", id: "legal-agree" });
    var go = el("button", { class: "btn", type: "button", text: "Продолжить", disabled: "" });
    check.addEventListener("change", function () { go.disabled = !check.checked; });
    var dlg = el("dialog", { id: "legal-dialog", class: "legal-dialog", "aria-label": "Согласие на обработку данных" }, [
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
      el("div", { class: "legal-dialog-actions" }, [
        go,
        el("button", { class: "btn btn-ghost", type: "button", text: "Отмена", onclick: function () { dlg.close(); } })
      ])
    ]);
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

  window.SGLegal = { ok: ok, agree: agree, gate: gate };

  function init() {
    cookieBar();
    /* «Настроить cookie» в подвале */
    var reset = document.getElementById("cookie-settings");
    if (reset) reset.addEventListener("click", function (e) { e.preventDefault(); write(COOKIE, null); cookieBar(); });
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init); else init();
})();
