// Utilitários compartilhados da API de contatos e segmentos do Resend (confirm/enroll e /conta/emails).
export const RESEND_API = 'https://api.resend.com';

// Páginas de 100 (o máximo do Resend); o teto evita laço sem fim se a API repetir o cursor.
const SEGMENT_PAGE = 100;
const SEGMENT_MAX_PAGES = 20;

/** Caminho do contato na API do Resend: o email, com o @ literal como na documentação. */
export const contactPath = (email: string) => `${RESEND_API}/contacts/${encodeURIComponent(email).replace('%40', '@')}`;

export async function inSegment(
  id: string,
  env: { SEGMENT_ID: string },
  deps: { fetch: typeof fetch },
  headers: Record<string, string>,
): Promise<boolean | null> {
  let after = '';
  const seen = new Set<string>();
  for (let i = 0; i < SEGMENT_MAX_PAGES; i++) {
    const q = new URLSearchParams({ limit: String(SEGMENT_PAGE) });
    if (after) q.set('after', after);
    const res = await deps.fetch(`${RESEND_API}/contacts/${encodeURIComponent(id)}/segments?${q}`, { headers });
    if (!res.ok) return null;
    const body = (await res.json()) as { data?: Array<{ id?: unknown }>; has_more?: unknown };
    if (!Array.isArray(body.data)) return null;
    if (body.data.some((x) => x?.id === env.SEGMENT_ID)) return true;
    if (body.has_more !== true) return false;
    const last = body.data.at(-1)?.id;
    if (typeof last !== 'string' || !last || seen.has(last)) return null;
    seen.add(last);
    after = last;
  }
  return null;
}
