// Injected into every page the window loads. Navigation is restricted to the server origin in
// Rust, so in practice this only ever runs on the Anton UI. It exposes exactly three calls.
// globalThis is the page's window here. It is used instead of `window` so the file lints without a
// browser-globals override in the repo config.
(function () {
  var internals = globalThis.__TAURI_INTERNALS__;
  if (!internals || typeof internals.invoke !== "function") return;
  var invoke = internals.invoke;
  Object.defineProperty(globalThis, "__ANTON_DESKTOP__", {
    value: Object.freeze({
      openOrFocus: function () {
        return invoke("open_or_focus");
      },
      notify: function (title, body) {
        return invoke("notify", { title: String(title), body: String(body) });
      },
      setBadge: function (count) {
        return invoke("set_badge", { count: Number(count) });
      },
    }),
    configurable: false,
    writable: false,
  });
})();
