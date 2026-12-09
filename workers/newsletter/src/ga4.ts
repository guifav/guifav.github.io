// Evento de download de material no GA4 pelo Measurement Protocol (issue #99). O download sai direto do Worker, sem
// página do site, então o evento parte daqui. Nunca leva email: só o material, o arquivo, o client_id e, quando
// disponível, o session_id do navegador do pedido, que existem só para quem aceitou os cookies. Sem client_id real
// (visitante recusou os cookies ou pedido sem ga_cid), o evento não é enviado ao GA4 para não fabricar sessões
// sintéticas em Unassigned/(not set); o download segue contado integralmente no D1 e no Twenty. Melhor esforço: roda
// depois da resposta (waitUntil) e nunca rejeita.

const MP = 'https://www.google-analytics.com/mp/collect';

/** client_id do GA4 vindo do formulário (gtag('get') ou dois últimos números do cookie _ga), ou null. */
export function parseGaClientId(raw: string | null): string | null {
  const v = (raw ?? '').trim();
  return /^\d{1,20}\.\d{1,20}$/.test(v) ? v : null;
}

/** session_id do GA4 vindo do formulário (gtag('get') ou cookie _ga_K7Y87QNCX8), ou null. */
export function parseGaSessionId(raw: string | null): string | null {
  const v = (raw ?? '').trim();
  return /^\d{1,20}$/.test(v) ? v : null;
}

export async function sendDownloadEvent(
  cfg: { measurementId: string; apiSecret?: string },
  fetchFn: typeof fetch,
  e: { clientId: string | null; sessionId?: string | null; material: string; file: string },
): Promise<void> {
  if (!e.clientId) return;
  if (!cfg.measurementId || !cfg.apiSecret) {
    console.error('evento do GA4 não enviado: GA4_MEASUREMENT_ID ou GA4_API_SECRET ausente');
    return;
  }
  // O segredo vai na URL (exigência do Measurement Protocol): a URL nunca entra em log.
  const url = `${MP}?${new URLSearchParams({ measurement_id: cfg.measurementId, api_secret: cfg.apiSecret })}`;
  const params: Record<string, string | number> = {
    material_id: e.material,
    file_id: e.file,
    engagement_time_msec: 1,
  };
  if (e.sessionId) params.session_id = e.sessionId;
  const body = {
    client_id: e.clientId,
    // Só medição: nada para anúncios, mesmo de quem aceitou os cookies.
    consent: { ad_user_data: 'DENIED', ad_personalization: 'DENIED' },
    events: [{ name: 'material_download', params }],
  };
  try {
    const r = await fetchFn(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    if (!r.ok) console.error(`evento do GA4 não enviado: HTTP ${r.status}`);
  } catch (err) {
    console.error(`evento do GA4 não enviado: ${(err as Error)?.name ?? 'erro'}`);
  }
}
