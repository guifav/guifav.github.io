// Trava da conta esperada (#350). Quem remove da conta o próprio email de entrada passa, com a mesma sessão, a usar uma
// conta separada; um pedido atrasado, feito para a conta antiga, não pode ser gravado na nova.
//
// - Toda leitura da conta devolve `conta`, um identificador opaco (HMAC do email principal). A página o repete no
//   cabeçalho `x-conta-esperada` de cada gravação. Nunca é o email, que apareceria nos cabeçalhos registrados pelo
//   Cloudflare, e serve igual para JSON, formulário, multipart e DELETE sem corpo.
// - `abrirTrava` recusa na chegada o pedido cuja conta não é a atual. `condicaoConta` repete a conferência dentro da
//   própria instrução (ou de cada instrução do lote) que grava, porque a conta pode mudar entre a leitura e a gravação.
// - `gravarNaConta` lê a condição no mesmo lote, que é uma transação: é essa leitura que diz se o pedido foi recusado.
//   Uma leitura posterior erraria nos dois sentidos, se a conta mudasse de novo logo depois da gravação.
// - Com a conta informada, o pedido nunca é levado para outra conta, nem depois de uma união: a resposta é 409
//   `conta_mudou`, e a página relê a conta.
// - Sem o cabeçalho (páginas abertas antes da #350), o pedido é aceito até `CONTA_OBRIGATORIA_DESDE`; depois, 428.
import type { D1AllResult, D1Like, D1RunResult, D1Stmt } from './conversoes.ts';
import { emailHmac } from './forget.ts';

export const CONTA_HEADER = 'x-conta-esperada';
/** `access-control-allow-headers` das rotas que gravam na conta. */
export const CORS_HEADERS_CONTA = `authorization, content-type, ${CONTA_HEADER}`;

/**
 * A partir daqui, gravação sem a conta informada é recusada: 22/01/2027, 0h de Brasília, 30 dias depois de as páginas que
 * informam a conta irem ao ar (decisão do Gui, 23/12/2026).
 */
export const CONTA_OBRIGATORIA_DESDE = Date.UTC(2027, 0, 22, 3);

/** Conta que o pedido informou, já conferida na chegada. `null` quando o pedido não informou nenhuma. */
export type Trava = { login: string; principal: string } | null;

/** Identificador opaco da conta: HMAC-SHA256 do email principal com FORGET_HMAC_KEY. */
export function contaId(principal: string, secret: string): Promise<string> {
  return emailHmac('conta-v1\n', principal, secret);
}

/**
 * Compara a conta informada com a atual (`principal`, já resolvida para `login`). Devolve a resposta de recusa, com os
 * cabeçalhos `h`, quando são diferentes ou quando a conta não veio e já é obrigatória em `agora`.
 */
export async function abrirTrava(
  req: Request, login: string, principal: string, secret: string, agora: number, h: Record<string, string>,
): Promise<Trava | Response> {
  const informada = req.headers.get(CONTA_HEADER);
  if (informada === null) {
    if (agora < CONTA_OBRIGATORIA_DESDE) return null;
    console.error('gravação recusada: conta_ausente');
    return recusa(428, 'conta_ausente', 'Esta página está desatualizada. Recarregue a página e tente de novo.', h);
  }
  return informada === await contaId(principal, secret) ? { login, principal } : respostaContaMudou(h);
}

/** Condição SQL, com os seus parâmetros: o login ainda pertence à conta informada. Sem conta informada, sempre vale. */
export function condicaoConta(trava: Trava): { sql: string; args: string[] } {
  if (!trava) return { sql: '1', args: [] };
  return {
    sql: 'coalesce((SELECT principal FROM conta_email WHERE email = ?), ?) = ?',
    args: [trava.login, trava.login, trava.principal],
  };
}

type Resultado = D1RunResult & D1AllResult;

/**
 * Executa as instruções da gravação, todas com `condicaoConta` no SQL. `recusada`: a conta não era a informada e nada
 * foi gravado. Sem recusa, o pedido foi avaliado na conta informada e não deve ser refeito em outra.
 */
export async function gravarNaConta(db: D1Like, trava: Trava, stmts: D1Stmt[]): Promise<{ recusada: boolean; res: Resultado[] }> {
  if (!trava && stmts.length === 1) return { recusada: false, res: [await stmts[0].run()] };
  if (!db.batch) throw new Error('lote indisponível');
  if (!trava) return { recusada: false, res: await db.batch(stmts) };
  const c = condicaoConta(trava);
  const [conferida, ...res] = await db.batch([db.prepare(`SELECT ${c.sql} AS vale`).bind(...c.args), ...stmts]);
  const vale = conferida?.results?.[0]?.vale;
  if (vale !== 0 && vale !== 1) throw new Error('conta não conferida');
  return { recusada: vale === 0, res };
}

/** Leitura avulsa da condição, para o pedido que não grava nada ou cujo lote foi abortado. */
export async function contaMudou(db: D1Like, trava: Trava): Promise<boolean> {
  if (!trava) return false;
  const c = condicaoConta(trava);
  const row = await db.prepare(`SELECT ${c.sql} AS vale`).bind(...c.args).first<{ vale: number }>();
  if (!row) throw new Error('conta não conferida');
  return row.vale !== 1;
}

export function respostaContaMudou(h: Record<string, string>): Response {
  return recusa(409, 'conta_mudou', 'A conta deste login mudou. Recarregue a página e confira os dados antes de tentar de novo.', h);
}

function recusa(status: number, codigo: string, erro: string, h: Record<string, string>): Response {
  return new Response(JSON.stringify({ ok: false, erro, codigo }), {
    status,
    headers: { ...h, 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}
