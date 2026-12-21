const settings = new URL("../renderer/settings.html", import.meta.url);
const offline = new URL("../renderer/offline.html", import.meta.url);

function httpUrl(input) {
  if (typeof input !== "string") return null;
  try {
    const url = new URL(input.trim());
    return ["http:", "https:"].includes(url.protocol) ? url : null;
  } catch {
    return null;
  }
}

export function normalizeServerUrl(input) {
  const url = httpUrl(input);
  if (!url || url.username || url.password) {
    throw new TypeError("请输入有效的 HTTP 或 HTTPS 服务器地址，不要包含账号或密码。");
  }
  return url.origin + url.pathname.replace(/\/+$/, "");
}

export function classifyNavigation(targetUrl, serverUrl) {
  const target = httpUrl(targetUrl);
  const server = httpUrl(serverUrl);
  if (!target || !server) return "blocked";
  return target.origin === server.origin ? "same-origin" : "external";
}

export function decideWindowOpen(targetUrl, serverUrl) {
  switch (classifyNavigation(targetUrl, serverUrl)) {
    case "same-origin": return "child-window";
    case "external": return "external";
    default: return "deny";
  }
}

function localPage(url) {
  try {
    const page = new URL(url);
    page.search = "";
    page.hash = "";
    return page.href;
  } catch {
    return null;
  }
}

export function isOfflinePage(url) {
  return localPage(url) === offline.href;
}

export function isLocalAppPage(url) {
  const page = localPage(url);
  return page === settings.href || page === offline.href;
}
