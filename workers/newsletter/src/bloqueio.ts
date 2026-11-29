// Emails bloqueados (issue #214, corte 1): o Gui marca no Twenty o campo Bloqueado da Pessoa (vale para todos os emails
// dela) ou cadastra o email em "Emails bloqueados"; o `blog-src/scripts/bloqueados_sync.py` copia o conjunto a cada 15
// minutos para a tabela `email_bloqueado` do D1 (migração
// 0016), só com o HMAC-SHA256 de `bloqueado-v1\n` + email normalizado com FORGET_HMAC_KEY. O Worker consulta a tabela
// antes de cada envio e, se a consulta falha ou estoura o prazo, não envia (fecha o envio quando a lista não pode ser lida).
import { emailHmac, FORGET_TIMEOUT_MS } from './forget.ts';
import { motivo, type D1Like } from './conversoes.ts';

const BLOQUEADO_PREFIX = 'bloqueado-v1\n';

/** HMAC-SHA256 em hexadecimal minúsculo de `bloqueado-v1\n` + email normalizado, igual ao `bloqueados_sync.py`. */
export function bloqueadoHmac(email: string, secret: string): Promise<string> {
  return emailHmac(BLOQUEADO_PREFIX, email, secret);
}

export type BloqueioStatus = 'ok' | 'bloqueado' | 'error';

/**
 * Consulta `email_bloqueado` para o email (issue #214).
 * - 'bloqueado': o HMAC do email está na tabela;
 * - 'ok': não está;
 * - 'error': falha na leitura do D1, prazo estourado (`timeoutMs`, padrão o mesmo da tabela `forgotten`) ou email/chave
 *   inválidos. Quem chama trata 'error' como 'bloqueado' para o envio (logado sem o email).
 */
export async function checkBloqueado(db: D1Like, email: string, secret: string, timeoutMs = FORGET_TIMEOUT_MS): Promise<BloqueioStatus> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const hmac = await bloqueadoHmac(email, secret);
    const query = db.prepare('SELECT 1 AS b FROM email_bloqueado WHERE email_hmac = ?').bind(hmac).first<{ b: unknown }>();
    // Evita rejeição sem tratamento se o D1 responder com erro depois que o prazo já estourou.
    query.catch(() => {});
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`tempo esgotado (${timeoutMs} ms)`)), timeoutMs);
    });
    const row = await Promise.race([query, timeout]);
    return row ? 'bloqueado' : 'ok';
  } catch (e) {
    console.error(`lista de emails bloqueados não lida: ${motivo(e)}`);
    return 'error';
  } finally {
    clearTimeout(timer);
  }
}
