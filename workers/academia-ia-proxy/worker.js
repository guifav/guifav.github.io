// academia-ia-proxy: serve o curso ChatGPT no dia a dia em guifav.dev/cursos/chatgpt-no-dia-a-dia (guifav/guifav.github.io#146, #166).
// Rotas na zona guifav.dev: guifav.dev/cursos/chatgpt-no-dia-a-dia*, guifav.dev/cursos/academia-ia*, guifav.dev/academia-ia*, guifav.dev/__/auth/*,
// guifav.dev/__/firebase/*.
// - /cursos/chatgpt-no-dia-a-dia e subcaminhos: repassa ao Cloud Run do app (basePath /cursos/chatgpt-no-dia-a-dia).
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

export default {
  async fetch(request) {
    const url = new URL(request.url);
    const p = url.pathname;
    if (isFirebase(p)) {
      const r = await forward(request, FIREBASE, url);
      const out = new Response(r.body, r);
      out.headers.set("Cache-Control", "private, no-store");
      return out;
    }
    if (under(p, BASE)) {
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
