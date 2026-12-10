// Eventos de pedido (generate_lead) e download (material_download) de material no GA4 pelo Measurement Protocol
// (issue #99). Os dois partem do Worker, depois de todas as validações (Turnstile, email, limites e lista de bloqueio),
// garantindo paridade com o D1 e zero leads falsos de robôs ou envios recusados sem quebrar a resposta indistinguível
// (M6 / #214). Nunca levam email: só o material (e arquivo no download), a origem no lead, o client_id e, quando
// disponível, o session_id do navegador do pedido, que existem só para quem aceitou os cookies. Sem client_id real
// (visitante recusou os cookies ou pedido sem ga_cid), o evento não é enviado ao GA4 para não fabricar sessões
// sintéticas em Unassigned/(not set); o pedido e o download seguem contados integralmente no D1 e no Twenty. Melhor
// esforço: roda depois da resposta (waitUntil) e nunca rejeita.

const MP = 'https://www.google-analytics.com/mp/collect';

/** client_id do GA4 vindo do formulário (cookies _ga ou gtag('get')), ou null. */
export function parseGaClientId(raw: string | null): string | null {
  const v = (raw ?? '').trim();
  return /^\d{1,20}\.\d{1,20}$/.test(v) ? v : null;
}

/** session_id do GA4 vindo do formulário (cookie _ga_K7Y87QNCX8 ou gtag('get')), ou null. */
export function parseGaSessionId(raw: string | null): string | null {
  const v = (raw ?? '').trim();
  return /^\d{1,20}$/.test(v) ? v : null;
}

async function postEvent(
  cfg: { measurementId: string; apiSecret?: string },
  fetchFn: typeof fetch,
  clientId: string | null,
  name: string,
  params: Record<string, string | number>,
): Promise<void> {
  if (!clientId) return;
  if (!cfg.measurementId || !cfg.apiSecret) {
    console.error('evento do GA4 não enviado: GA4_MEASUREMENT_ID ou GA4_API_SECRET ausente');
    return;
  }
  // O segredo vai na URL (exigência do Measurement Protocol): a URL nunca entra em log.
  const url = `${MP}?${new URLSearchParams({ measurement_id: cfg.measurementId, api_secret: cfg.apiSecret })}`;
  const body = {
    client_id: clientId,
    // Só medição: nada para anúncios, mesmo de quem aceitou os cookies.
    consent: { ad_user_data: 'DENIED', ad_personalization: 'DENIED' },
    events: [{ name, params }],
  };
  try {
    const r = await fetchFn(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    if (!r.ok) console.error(`evento do GA4 não enviado: HTTP ${r.status}`);
  } catch (err) {
    console.error(`evento do GA4 não enviado: ${(err as Error)?.name ?? 'erro'}`);
  }
}

export async function sendLeadEvent(
  cfg: { measurementId: string; apiSecret?: string },
  fetchFn: typeof fetch,
  e: {
    clientId: string | null;
    sessionId?: string | null;
    material: string;
    originChannel: string;
    originSource?: string | null;
    pageLocation?: string | null;
  },
): Promise<void> {
  const params: Record<string, string | number> = {
    material_id: e.material,
    origin_channel: e.originChannel,
    engagement_time_msec: 1,
  };
  if (e.originSource) params.origin_source = e.originSource;
  if (e.pageLocation) params.page_location = e.pageLocation;
  if (e.sessionId) params.session_id = e.sessionId;
  await postEvent(cfg, fetchFn, e.clientId, 'generate_lead', params);
}

export async function sendDownloadEvent(
  cfg: { measurementId: string; apiSecret?: string },
  fetchFn: typeof fetch,
  e: { clientId: string | null; sessionId?: string | null; material: string; file: string; pageLocation?: string | null },
): Promise<void> {
  const params: Record<string, string | number> = {
    material_id: e.material,
    file_id: e.file,
    engagement_time_msec: 1,
  };
  if (e.pageLocation) params.page_location = e.pageLocation;
  if (e.sessionId) params.session_id = e.sessionId;
  await postEvent(cfg, fetchFn, e.clientId, 'material_download', params);
}
