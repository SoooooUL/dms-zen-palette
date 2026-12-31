const { Subprocess } = ChromeUtils.importESModule("resource://gre/modules/Subprocess.sys.mjs");
const { setTimeout, clearTimeout } = ChromeUtils.importESModule(
  "resource://gre/modules/Timer.sys.mjs"
);

const chromeDir = Services.dirsvc.get("UChrm", Ci.nsIFile);
const palettePath = PathUtils.join(chromeDir.path, "dms-zen.css");
const userChrome = chromeDir.clone();
userChrome.append("userChrome.css");
const paletteFile = chromeDir.clone();
paletteFile.append("dms-zen.css");
const entryURL = Services.io.newFileURI(userChrome).spec;
const fileURL = Services.io.newFileURI(paletteFile).spec;
const styles = Cc["@mozilla.org/content/style-sheet-service;1"].getService(Ci.nsIStyleSheetService);
const clients = new Set();
let palette;
let activeURI;
let running = false;
let generation = 0;
let watcher;
let loopDone = Promise.resolve();
let cancelPause;

function report(error) {
  try {
    console.error("[DMS Zen Palette]", error);
  } catch {}
}

function pause(ms) {
  return new Promise(resolve => {
    const timer = setTimeout(() => {
      cancelPause = null;
      resolve();
    }, ms);
    cancelPause = () => {
      clearTimeout(timer);
      cancelPause = null;
      resolve();
    };
  });
}

function removeDmsImport(win) {
  if (!win || win.closed) {
    return;
  }
  try {
    const sheet = win.InspectorUtils.getAllStyleSheets(win.document)
      .find(sheet => sheet.href === entryURL);
    if (!sheet) {
      return;
    }
    const rules = sheet.cssRules;
    for (let index = rules.length - 1; index >= 0; index--) {
      if (rules[index].styleSheet?.href === fileURL) {
        sheet.deleteRule(index);
      }
    }
  } catch (error) {
    report(error);
  }
}

function applyPalette(css) {
  const scoped = `@-moz-document url-prefix("chrome://browser/"), url-prefix("chrome://zen/") {\n${css}\n}`;
  const uri = Services.io.newURI(`data:text/css;charset=utf-8,${encodeURIComponent(scoped)}`);
  styles.loadAndRegisterSheet(uri, styles.USER_SHEET);
  const previous = activeURI;
  activeURI = uri;
  palette = css;
  if (previous) {
    styles.unregisterSheet(previous, styles.USER_SHEET);
  }
  // The static userChrome @import caches the palette from window creation.
  // Remove it in memory so every declaration (important or not) comes from
  // the active palette sheet. The file on disk is left untouched.
  for (const client of clients) {
    removeDmsImport(client.win);
  }
}

async function refresh(gen) {
  try {
    const updated = await IOUtils.readUTF8(palettePath);
    if (running && gen === generation && updated !== palette && updated.trim()) {
      applyPalette(updated);
    }
  } catch (error) {
    // Keep the last palette if DMS temporarily removes the file.
    if (running && gen === generation && error.name !== "NotFoundError") {
      report(error);
    }
  }
}

async function run(gen) {
  const change = "\x01";
  let retryDelay = 500;
  let failures = 0;
  while (running && gen === generation) {
    let child;
    let readyAt = 0;
    let startup = "";
    try {
      // setpriv ties the watcher to Zen even if the browser cannot shut down cleanly.
      child = await Subprocess.call({
        command: "/usr/bin/setpriv",
        arguments: ["--pdeathsig", "TERM", "/usr/bin/inotifywait", "--monitor",
          "--event", "close_write,moved_to", "--include", "(^|/)dms-zen[.]css$",
          "--format", change, "--no-newline", "--", chromeDir.path],
        stderr: "stdout",
        environment: { LC_ALL: "C" },
        environmentAppend: true,
      });
      if (!running || gen !== generation) {
        return;
      }
      watcher = child;
      for (let chunk; running && gen === generation && (chunk = await child.stdout.readString()); ) {
        if (!readyAt) {
          startup += chunk;
          // Read the initial palette only after inotify has installed its watch.
          if (!startup.includes("\nWatches established.\n")) {
            continue;
          }
          readyAt = Date.now();
          startup = "";
          await refresh(gen);
        } else if (chunk.includes(change)) {
          await refresh(gen);
        }
      }
      if (!running || gen !== generation) {
        return;
      }
      const { exitCode } = await child.wait();
      throw new Error(`DMS Zen palette watcher exited (${exitCode}): ${startup.trim()}`);
    } catch (error) {
      if (!running || gen !== generation) {
        return;
      }
      if (readyAt && Date.now() - readyAt > 5000) {
        retryDelay = 500;
        failures = 0;
      }
      failures++;
      if (failures === 1 || failures % 6 === 0) {
        report(error);
      }
    } finally {
      if (watcher === child) {
        watcher = null;
      }
      if (child) {
        try {
          await child.kill(0);
        } catch {}
      }
    }
    if (!running || gen !== generation) {
      return;
    }
    await pause(retryDelay);
    retryDelay = Math.min(retryDelay * 2, 10000);
  }
}

function start() {
  if (running) {
    return;
  }
  running = true;
  const gen = ++generation;
  loopDone = run(gen).catch(report);
}

function stop() {
  running = false;
  generation++;
  if (cancelPause) {
    cancelPause();
  }
  const child = watcher;
  watcher = null;
  if (child) {
    try {
      child.kill(0).catch(() => {});
    } catch {}
  }
  // Keep the last applied sheet until process exit. Removing it would reveal
  // each window's stale cached userChrome @import. On restart the untouched
  // import loads the current file again if the mod is disabled.
  return loopDone.catch(() => {});
}

function attach(win) {
  const client = { win };
  clients.add(client);
  if (palette !== undefined) {
    removeDmsImport(win);
  }
  if (clients.size === 1) {
    start();
  }
  return client;
}

function detach(client) {
  clients.delete(client);
  if (!clients.size) {
    return stop();
  }
}

Services.obs.addObserver(function onQuit() {
  clients.clear();
  stop();
}, "quit-application");

export default { attach, detach };
