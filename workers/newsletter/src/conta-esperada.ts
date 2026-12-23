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
//   `conta_mudou`, e a página relê a conta. Sem o cabeçalho (páginas abertas antes da #350), nada muda.
import type { D1AllResult, D1Like, D1RunResult, D1Stmt } from './conversoes.ts';
import { emailHmac } from './forget.ts';

export const CONTA_HEADER = 'x-conta-esperada';
/** `access-control-allow-headers` das rotas que gravam na conta. */
export const CORS_HEADERS_CONTA = `authorization, content-type, ${CONTA_HEADER}`;

/** Conta que o pedido informou, já conferida na chegada. `null` quando o pedido não informou nenhuma. */
export type Trava = { login: string; principal: string } | null;

/** Identificador opaco da conta: HMAC-SHA256 do email principal com FORGET_HMAC_KEY. */
export function contaId(principal: string, secret: string): Promise<string> {
  return emailHmac('conta-v1\n', principal, secret);
}

/** Compara a conta informada com a atual (`principal`, já resolvida para `login`). `false` quando são diferentes. */
export async function abrirTrava(req: Request, login: string, principal: string, secret: string): Promise<Trava | false> {
  const informada = req.headers.get(CONTA_HEADER);
  if (informada === null) return null;
  return informada === await contaId(principal, secret) ? { login, principal } : false;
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
  return new Response(JSON.stringify({
    ok: false,
    erro: 'A conta deste login mudou. Recarregue a página e confira os dados antes de tentar de novo.',
    codigo: 'conta_mudou',
  }), {
    status: 409,
    headers: { ...h, 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}
