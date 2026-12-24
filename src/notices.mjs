const WAIT = 80; // seconds the server may keep a question open; the web address gives up after 100
const PATIENCE = (WAIT + 15) * 1000;

/**
 * Asks the server how many conversations wait for the reader, and asks again as soon as it has answered. The server answers when the number changes.
 * The page cannot do this: it stops reading the list while its window is hidden.
 */
export function createNotices({ fetch, getUrl, show, sleep = 1000 }) {
  let running = false, tag = "", shown = 0, failures = 0, abort = null, wake = null;
  const set = count => {
    if (count === shown) return;
    shown = count;
    try { show(count); } catch (error) { console.warn("无法显示完成数量：", error.message); }
  };
  const pause = ms => new Promise(resolve => {
    const timer = setTimeout(resolve, ms);
    wake = () => { clearTimeout(timer); resolve(); };
  }).finally(() => { wake = null; });

  async function ask(url) {
    abort = new AbortController();
    const timer = setTimeout(() => abort?.abort(), PATIENCE);
    try {
      const answer = await fetch(`${url}/api/notices?after=${tag}&wait=${WAIT}`, { credentials: "include", cache: "no-store", redirect: "manual", signal: abort.signal });
      if (answer.status === 401 || answer.status === 404) return { status: answer.status }; // not logged in, or a server without this question
      if (!answer.ok) throw new Error(`HTTP ${answer.status}`);
      const { tag: next, count } = await answer.json();
      if (typeof next !== "string" || !Number.isInteger(count) || count < 0) throw new Error("服务器的回答不完整");
      return { status: 200, tag: next, count };
    } finally {
      clearTimeout(timer);
      abort = null;
    }
  }

  async function run() {
    let last = null;
    while (running) {
      const url = getUrl();
      if (url !== last) { tag = ""; last = url; }
      if (!url) { await pause(sleep * 5); continue; }
      try {
        const answer = await ask(url);
        if (!running) return;
        failures = 0;
        if (answer.status === 200) { tag = answer.tag; set(answer.count); continue; }
        tag = "";
        set(0);
        await pause(sleep * 60);
      } catch {
        if (!running) return;
        tag = "";
        if (++failures >= 4) set(0); // an old number is worse than none
        await pause(sleep * Math.min(60, 2 ** failures));
      }
    }
  }
  return {
    start() { if (!running) { running = true; void run(); } },
    /** Something has changed (login, network, address): ask now. */
    again() { failures = 0; tag = ""; abort?.abort(); wake?.(); },
    stop() { running = false; abort?.abort(); wake?.(); },
  };
}
