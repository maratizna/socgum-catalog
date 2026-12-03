/* Плашка при долгой загрузке: 15 секунд — подсказка, 50 — усиленный текст.
   Страну берём у ipwho.is (кэш 12 часов), VPN определить точно нельзя — только «похоже». */
(function () {
  var KEY = "sg:geo";
  var DISMISS = "sg:slow";
  try { if (sessionStorage.getItem(DISMISS) === "1") return; } catch (e) { }

  var GEO_URL = "https://ipwho.is/";
  var shown = false, dismissed = false, escalated = false, geo = undefined, bar = null;
  var appDone = false;
  // страница, которая считается загруженной только когда приложение отрисовало первый экран
  var needApp = /(^|\s)page-admin(\s|$)/.test((document.body && document.body.className) || "");
  var texts = {
    ru: "Похоже, вы из России. Если страница грузится долго, попробуйте включить VPN или переключиться на другую сеть.",
    nonru: "Если вы не из России, попробуйте включить VPN или перезагрузить страницу.",
    vpn: "Похоже, вы заходите через VPN. Попробуйте отключить его или сменить сервер — иногда из-за этого сайт грузится медленнее.",
    unknown: "Загрузка затянулась. Попробуйте перезагрузить страницу, сменить сеть или включить/отключить VPN."
  };

  function el(tag, attrs, kids) {
    var n = document.createElement(tag);
    if (attrs) for (var k in attrs) {
      var v = attrs[k];
      if (typeof v === "function" && k.indexOf("on") === 0) n.addEventListener(k.slice(2), v);
      else if (k === "class") n.className = v;
      else if (k === "text") n.textContent = v;
      else if (k === "html") n.innerHTML = v;
      else n.setAttribute(k, v);
    }
    (kids || []).forEach(function (c) { if (c == null) return; n.appendChild(typeof c === "string" ? document.createTextNode(c) : c); });
    return n;
  }

  function cached() {
    try {
      var v = JSON.parse(localStorage.getItem(KEY) || "null");
      if (v && Date.now() - v.t < 12 * 36e5) return v.d;
    } catch (e) { }
    return undefined;
  }
  function save(d) { try { localStorage.setItem(KEY, JSON.stringify({ t: Date.now(), d: d })); } catch (e) { } }

  function loadGeo() {
    geo = cached();
    if (geo !== undefined) return;
    var ctl = window.AbortController ? new AbortController() : null;
    var timer = setTimeout(function () { if (ctl) ctl.abort(); }, 2500);
    fetch(GEO_URL, ctl ? { signal: ctl.signal, cache: "no-store" } : { cache: "no-store" })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (j) {
        clearTimeout(timer);
        if (!j || j.success === false) { geo = null; save(null); return; }
        var tz = "";
        try { tz = Intl.DateTimeFormat().resolvedOptions().timeZone || ""; } catch (e) { }
        geo = {
          country: j.country_code || "", tz: (j.timezone && j.timezone.id) || "",
          isp: (j.connection && (j.connection.isp || j.connection.org)) || "",
          mismatch: !!(j.timezone && j.timezone.id && tz && j.timezone.id !== tz)
        };
        save(geo);
        paint();
      })
      .catch(function () { clearTimeout(timer); geo = null; save(null); paint(); });
  }

  function looksVpn(g) {
    if (!g) return false;
    if (g.mismatch) return true;
    return /vpn|proxy|hosting|datacenter|data center|cloud|server/i.test(g.isp || "") && /llc|ltd|gmbh|inc|hosting|cloud|server/i.test(g.isp || "");
  }

  function text() {
    var base;
    if (looksVpn(geo)) base = texts.vpn;
    else if (!geo || !geo.country) base = texts.unknown;
    else if (geo.country === "RU") base = texts.ru;
    else base = texts.nonru;
    if (escalated) base += " Если не помогает — подождите ещё немного: страница может грузиться медленно из-за сети.";
    return base;
  }

  function paint() {
    if (!bar) return;
    bar.querySelector(".slow-text").textContent = text();
  }

  function done() {
    appDone = true;
    if (bar) { bar.remove(); bar = null; }
  }

  function close() {
    dismissed = true;
    try { sessionStorage.setItem(DISMISS, "1"); } catch (e) { }
    if (bar) bar.remove();
    bar = null;
  }

  function show() {
    if (shown || dismissed || appDone) return;
    if (!needApp && document.readyState === "complete") return;
    shown = true;
    if (geo === undefined) loadGeo();
    var reload = el("button", { class: "btn btn-s btn-ghost", type: "button", text: "Перезагрузить", onclick: function () { location.reload(); } });
    var okBtn = el("button", { class: "btn btn-s", type: "button", text: "Понятно", onclick: close });
    bar = el("aside", { class: "slow-note", role: "status", "aria-live": "polite" }, [
      el("p", { class: "slow-text", text: text() }),
      el("div", { class: "slow-actions" }, [okBtn, reload])
    ]);
    document.body.appendChild(bar);
    setTimeout(paint, 60);
  }

  window.SGSlow = { show: show, text: text, done: done };

  document.addEventListener("DOMContentLoaded", function () {
    setTimeout(show, 15000);
    setTimeout(function () {
      if (!shown || dismissed) return;
      escalated = true; paint();
    }, 50000);
    window.addEventListener("load", function () {
      if (!shown) return;
      setTimeout(function () { if (!needApp || appDone) close(); }, 2500);
    }, { once: true });
  });
})();
