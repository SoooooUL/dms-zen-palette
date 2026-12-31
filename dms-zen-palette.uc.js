(function () {
  "use strict";
  try {
    const watcher = ChromeUtils.importESModule(
      "chrome://sine/content/dms-zen-palette/watcher.sys.mjs"
    ).default;
    const client = watcher.attach(window);
    if (typeof window.addUnloadListener === "function") {
      window.addUnloadListener(() => watcher.detach(client));
    } else {
      window.addEventListener("unload", () => watcher.detach(client), { once: true });
    }
  } catch (error) {
    console.error("[DMS Zen Palette] Failed to initialize:", error);
  }
})();
