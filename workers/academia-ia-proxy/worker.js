// academia-ia-proxy: serve o curso ChatGPT no dia a dia em guifav.dev/cursos/chatgpt-no-dia-a-dia (guifav/guifav.github.io#146, #166).
// Rotas na zona guifav.dev: guifav.dev/cursos/chatgpt-no-dia-a-dia*, guifav.dev/cursos/academia-ia*, guifav.dev/academia-ia*, guifav.dev/__/auth/*,
// guifav.dev/__/firebase/*.
// - /cursos/chatgpt-no-dia-a-dia e subcaminhos: GitHub Pages.
// - /cursos/academia-ia* e /academia-ia* são endereços anteriores do curso.
// - /__/auth/* e /__/firebase/*: repassa ao handler do Firebase Auth (authDomain = guifav.dev).
// - Qualquer outro caminho que caia nas rotas (ex.: /academia-ia-outro): segue para o GitHub Pages.
const FIREBASE = "https://mindapps.firebaseapp.com";
const PUBLIC = "https://guifav.dev";
const BASE = "/cursos/chatgpt-no-dia-a-dia";
const OLD_BASES = ["/cursos/academia-ia", "/academia-ia"];
const PRIVATE = "private, no-store";
const REVALIDATE = "public, max-age=0, must-revalidate";
const CDN_HEADERS = ["CDN-Cache-Control", "Cloudflare-CDN-Cache-Control"];

function under(p, base) {
  return p === base || p.startsWith(base + "/");
}

function isFirebase(p) {
  return p.startsWith("/__/auth/") || p.startsWith("/__/firebase/");
}

function rewriteLocation(resp) {
  const loc = resp.headers.get("Location");
  if (!loc) return resp;
  let fixed = loc;
  try {
    const u = new URL(loc, PUBLIC);
    if (u.host === "mindapps.firebaseapp.com") {
      fixed = PUBLIC + u.pathname + u.search + u.hash;
    }
  } catch {
    return resp;
  }
  if (fixed === loc) return resp;
  const out = new Response(resp.body, resp);
  out.headers.set("Location", fixed);
  return out;
}

async function forward(request, origin, url) {
  const headers = new Headers(request.headers);
  headers.set("Host", new URL(origin).host);
  headers.set("X-Forwarded-Host", url.host);
  headers.set("X-Forwarded-Proto", "https");
  headers.delete("cf-connecting-ip");
  headers.delete("cf-ray");
  const init = { method: request.method, headers, redirect: "manual", cache: "no-store" };
  if (request.method !== "GET" && request.method !== "HEAD") init.body = request.body;
  const resp = await fetch(origin + url.pathname + url.search, init);
  return rewriteLocation(resp);
}

// Limites das quatro semanas conferidos contra o catálogo nos testes.
const WEEK_START = [0, 8, 15, 22, 31];
function isLesson(route) {
  const match = /^\/dia\/week-([1-4])-day-(0|[1-9]\d?)$/.exec(route);
  if (!match) return false;
  const week = Number(match[1]);
  const day = Number(match[2]);
  return day >= WEEK_START[week - 1] && day < WEEK_START[week];
}

// Os emails do app usavam next=/dia/<dayId>. Reconstrói o destino em vez
// de entregar ao navegador a URL fornecida. Nunca propaga s ou cria sessão.
function sessionTarget(next) {
  const path = next.startsWith(BASE + "/") ? next.slice(BASE.length) : next;
  return /^\/dia\/week-\d+-day-\d+\/?$/.test(path) ? BASE + path.replace(/\/?$/, "/") : BASE + "/";
}

function missing(method) {
  const html = `<!doctype html>
<html lang="pt-BR"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Página não encontrada | ChatGPT no dia a dia</title>
<style>body{margin:12vh auto;padding:0 1.5rem;max-width:36rem;font:1.2rem/1.5 system-ui;color:#171717}a{color:#92371d}</style>
</head><body><main><h1>Página não encontrada</h1>
<p>Escolha uma aula no índice do curso <a href="${BASE}/">ChatGPT no dia a dia</a>.</p></main></body></html>`;
  return new Response(method === "HEAD" ? null : html, { status: 404, headers: {
    "Content-Type": "text/html; charset=utf-8", "Cache-Control": PRIVATE,
    "Referrer-Policy": "no-referrer", "X-Robots-Tag": "noindex",
  } });
}

function shareable(page) {
  if (![200, 304].includes(page.status) || page.headers.has("Set-Cookie")) return false;
  const vary = page.headers.get("Vary");
  if (vary && vary.split(",").some(name => name.trim().toLowerCase() !== "accept-encoding")) return false;
  return ["Cache-Control", "Pragma", ...CDN_HEADERS].every(name =>
    !/\b(?:private|no-store|no-cache)\b/i.test(page.headers.get(name)));
}

function withPolicy(response, headers, method) {
  const out = new Response(method === "HEAD" ? null : response.body, response);
  for (const name of CDN_HEADERS) out.headers.delete(name);
  headers.forEach((value, key) => out.headers.set(key, value));
  return out;
}

async function fromPages(request, url, prefix) {
  const path = url.pathname.slice(prefix.length);
  const route = path.replace(/\/$/, "");
  const privatePage = route === "/unsubscribe" || route === "/confirmar";
  const headers = new Headers({ "Cache-Control": PRIVATE });
  if (privatePage) headers.set("X-Robots-Tag", "noindex, nofollow");
  if (privatePage || route === "/api/drip/session" || url.search) headers.set("Referrer-Policy", "no-referrer");
  if (request.method !== "GET" && request.method !== "HEAD") {
    headers.set("Allow", "GET, HEAD");
    return new Response(null, { status: 405, headers });
  }

  function redirect(target, status = 302) {
    headers.set("Location", PUBLIC + target);
    return new Response(null, { status, headers });
  }
  if (route === "/api/drip/session") return redirect(sessionTarget(url.searchParams.get("next") || ""));
  if (prefix !== BASE) {
    const temporary = privatePage || route === "/dashboard" || route === "/admin";
    return redirect(BASE + path + url.search, temporary ? 302 : 301);
  }
  if (route === "/dashboard") return redirect("/conta/#cursos");
  if (route === "/admin") return redirect("/admin");
  if (route === "/program") return redirect(BASE + "/" + url.search, 301);
  const lesson = isLesson(route);
  if (!path || (lesson && !path.endsWith("/"))) return redirect(url.pathname + "/" + url.search, 301);

  // A rota da zona usa o próprio domínio para alcançar a origem (GitHub
  // Pages). O HTML de descadastro lê a query no navegador. Mesmo o 404
  // genérico do site contém analytics, então não o sirva nesse endereço.
  const reading = path === "/" || lesson;
  if (!privatePage && !reading && !path.startsWith("/sandbox/")) return missing(request.method);

  // O endereço no navegador conserva a query. O Pages recebe só os
  // validadores das leituras públicas e decide se a versão ainda vale.
  const canShare = reading && !url.search && !request.headers.has("Cookie") &&
    !request.headers.has("Authorization") && !/\bno-store\b/i.test(request.headers.get("Cache-Control"));
  const validators = new Headers();
  if (canShare) {
    for (const name of ["If-None-Match", "If-Modified-Since"]) {
      if (request.headers.has(name)) validators.set(name, request.headers.get(name));
    }
  }
  const target = privatePage ? BASE + route + "/" : url.pathname;
  const page = await fetch(PUBLIC + target, {
    method: request.method, headers: validators, redirect: "manual", cache: "no-store",
  });
  if (privatePage && page.status !== 200) return new Response(null, { status: 503, headers });
  if (page.status === 404) return missing(request.method);
  if (canShare && shareable(page)) headers.set("Cache-Control", REVALIDATE);
  return withPolicy(page, headers, request.method);
}

export default {
  async fetch(request) {
    const url = new URL(request.url);
    const p = url.pathname;
    if (isFirebase(p)) {
      const r = await forward(request, FIREBASE, url);
      return withPolicy(r, new Headers({ "Cache-Control": PRIVATE }), request.method);
    }
    for (const prefix of [BASE, ...OLD_BASES]) {
      if (under(p, prefix)) return fromPages(request, url, prefix);
    }
    return fetch(request);
  },
};
