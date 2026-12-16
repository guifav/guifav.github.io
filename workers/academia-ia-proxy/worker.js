// academia-ia-proxy: serve o curso ChatGPT no dia a dia em guifav.dev/cursos/chatgpt-no-dia-a-dia (guifav/guifav.github.io#146, #166).
// Rotas na zona guifav.dev: guifav.dev/cursos/chatgpt-no-dia-a-dia*, guifav.dev/cursos/academia-ia*, guifav.dev/academia-ia*, guifav.dev/__/auth/*,
// guifav.dev/__/firebase/*.
// - /cursos/chatgpt-no-dia-a-dia e subcaminhos: Cloud Run por padrão, GitHub Pages na prévia e após a virada.
// - /cursos/academia-ia* e /academia-ia*: endereços anteriores; 301 para o mesmo caminho sob o BASE, com a query.
// - /__/auth/* e /__/firebase/*: repassa ao handler do Firebase Auth (authDomain = guifav.dev).
// - Qualquer outro caminho que caia nas rotas (ex.: /academia-ia-outro): segue para o GitHub Pages.
// NOINDEX = true volta a pôr X-Robots-Tag noindex em toda resposta do curso (desligado desde 29/11, #221).
const RUN = "https://academia-ia-486000748530.us-central1.run.app";
const RUN_HOST = new URL(RUN).host;
const FIREBASE = "https://mindapps.firebaseapp.com";
const PUBLIC = "https://guifav.dev";
const BASE = "/cursos/chatgpt-no-dia-a-dia";
// Endereços anteriores (#146 e #166): 301 direto para o mesmo caminho sob BASE, com a query.
const OLD_BASES = ["/cursos/academia-ia", "/academia-ia"];
// Decisão 3A do Gui (29/11, guifav/guifav.github.io#221): os cursos entram no Google e no Bing.
const NOINDEX = false;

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
    if (u.host === RUN_HOST || u.host === "mindapps.firebaseapp.com") {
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
  const init = { method: request.method, headers, redirect: "manual" };
  if (request.method !== "GET" && request.method !== "HEAD") init.body = request.body;
  const resp = await fetch(origin + url.pathname + url.search, init);
  return rewriteLocation(resp);
}

// Prévia temporária (#306). Só o resumo fica no Worker. O navegador guarda
// o valor aleatório em um cookie Secure restrito ao caminho do curso.
const PREVIEW_COOKIE = "__Secure-curso-previa=";
const DAY = /^\/dia\/week-\d+-day-\d+\/?$/;

function takePreview(request) {
  const cookies = request.headers.get("Cookie") || "";
  if (!cookies.includes(PREVIEW_COOKIE)) return { request };
  const parts = cookies.split(";").map(s => s.trim());
  const matches = parts.filter(s => s.startsWith(PREVIEW_COOKIE));
  const rest = parts.filter(s => !s.startsWith(PREVIEW_COOKIE)).join("; ");
  const headers = new Headers(request.headers);
  if (rest) headers.set("Cookie", rest);
  else headers.delete("Cookie");
  return {
    request: new Request(request, { headers }),
    value: matches.length === 1 ? matches[0].slice(PREVIEW_COOKIE.length) : null,
  };
}

async function canPreview(value, digest) {
  if (!digest || !/^[0-9a-f]{64}$/.test(value)) return false;
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, "0")).join("") === digest;
}

// Os emails do app usavam next=/dia/<dayId>. Reconstrói o destino em vez
// de entregar ao navegador a URL fornecida. Nunca propaga s ou cria sessão.
function sessionTarget(next) {
  const path = next.startsWith(BASE + "/") ? next.slice(BASE.length) : next;
  return DAY.test(path) ? BASE + path.replace(/\/?$/, "/") : BASE + "/";
}

async function fromPages(request, url, preview) {
  const path = url.pathname.slice(BASE.length);
  const route = path.replace(/\/$/, "");
  const privatePage = route === "/unsubscribe" || route === "/confirmar";
  const headers = new Headers({ "Cache-Control": "private, no-store" });
  if (preview || privatePage || NOINDEX) headers.set("X-Robots-Tag", "noindex, nofollow");
  if (privatePage || route === "/api/drip/session") headers.set("Referrer-Policy", "no-referrer");
  if (request.method !== "GET" && request.method !== "HEAD") {
    headers.set("Allow", "GET, HEAD");
    return new Response(null, { status: 405, headers });
  }

  function redirect(target) {
    headers.set("Location", PUBLIC + target);
    return new Response(null, { status: 302, headers });
  }
  if (route === "/api/drip/session") return redirect(sessionTarget(url.searchParams.get("next") || ""));
  if (route === "/dashboard") return redirect("/conta/#cursos");
  if (route === "/admin") return redirect("/admin");
  if (route === "/program") return redirect(BASE + "/" + url.search);
  if (!path || (DAY.test(path) && !path.endsWith("/"))) return redirect(url.pathname + "/" + url.search);

  // A rota da zona usa o próprio domínio para alcançar a origem (GitHub
  // Pages). O HTML de descadastro lê a query no navegador. Mesmo o 404
  // genérico do site contém analytics, então não o sirva nesse endereço.
  if (!privatePage && path !== "/" && !DAY.test(path) && !path.startsWith("/sandbox/")) {
    return new Response(null, { status: 404, headers });
  }
  const target = privatePage ? BASE + route + "/" : url.pathname;
  const page = await fetch(PUBLIC + target, {
    method: request.method, redirect: "manual", cache: "no-store",
  });
  if (privatePage && page.status !== 200) return new Response(null, { status: 503, headers });
  const out = new Response(page.body, page);
  headers.forEach((value, key) => out.headers.set(key, value));
  return out;
}

export default {
  async fetch(incoming, env = {}) {
    const { request, value } = takePreview(incoming);
    const url = new URL(request.url);
    const p = url.pathname;
    if (isFirebase(p)) {
      const r = await forward(request, FIREBASE, url);
      const out = new Response(r.body, r);
      out.headers.set("Cache-Control", "private, no-store");
      return out;
    }
    if (under(p, BASE)) {
      if (env.CURSO_ORIGEM === "site") return fromPages(request, url, false);
      if (env.CURSO_ORIGEM === "app" && await canPreview(value, env.CURSO_PREVIA_SHA256)) {
        return fromPages(request, url, true);
      }
      const r = await forward(request, RUN, url);
      if (!NOINDEX) return r;
      const out = new Response(r.body, r);
      out.headers.set("X-Robots-Tag", "noindex, nofollow");
      return out;
    }
    for (const old of OLD_BASES) {
      if (under(p, old)) {
        const rest = p.slice(old.length);
        return Response.redirect(PUBLIC + BASE + rest + url.search, 301);
      }
    }
    return fetch(request);
  },
};
