// #306. As gravações do curso são independentes da opção de heating.
import { emailHmac } from './forget.ts';
import { condicaoConta, contaMudou, type Trava } from './conta-esperada.ts';
import type { D1Like } from './conversoes.ts';

export const CHATGPT = 'chatgpt-no-dia-a-dia';
export const EMAIL_CURSOS = 'cursos@guifav.dev';
/** Catálogo dos cursos do site com progresso: slug -> número de aulas (alinhar com CURSOS em heating_sync.py). */
export const CURSOS_PROGRESSO: Readonly<Record<string, number>> = Object.freeze({ 'sutskever-30': 30, [CHATGPT]: 31 });
export const PERMITIDO = 'NOT EXISTS (SELECT 1 FROM curso_esquecido WHERE context=? AND email_hmac=?)';
type Banco = { DB: D1Like; FORGET_HMAC_KEY: string };

export function cursoEsquecidoHmac(curso: string, email: string, secret: string) {
  return emailHmac(`curso-esquecido-v1\ncurso:${curso}\n`, email, secret);
}

export async function guardaCurso(email: string, env: Pick<Banco, 'FORGET_HMAC_KEY'>) {
  return ['curso:' + CHATGPT, await cursoEsquecidoHmac(CHATGPT, email, env.FORGET_HMAC_KEY)];
}

// Só vincula inscrições já existentes. O primeiro uid é permanente para o heating.
export async function vincularCurso(env: Banco, email: string, uid: string) {
  const guard = await guardaCurso(email, env);
  if (!env.DB.batch) throw new Error('lote indisponível');
  await env.DB.batch([
    env.DB.prepare(`UPDATE curso_inscricao SET uid=?, proxima_aula=NULL
      WHERE curso=? AND email=? AND uid IS NULL AND ${PERMITIDO}`).bind(uid, CHATGPT, email, ...guard),
    linhaZero(env, email, guard),
  ]);
}

export function linhaZero(env: Banco, email: string, guard: string[], trava: Trava = null) {
  const naConta = condicaoConta(trava);
  return env.DB.prepare(`INSERT INTO curso_progresso (curso,email,aula,uid,assistida_em)
    SELECT curso,email,0,uid,criada_em FROM curso_inscricao
    WHERE curso=? AND email=? AND uid IS NOT NULL AND ${PERMITIDO}
      AND NOT EXISTS (SELECT 1 FROM conta_email WHERE email=?) AND ${naConta.sql}
    ON CONFLICT(curso,email,aula) DO NOTHING`).bind(CHATGPT, email, ...guard, email, ...naConta.args);
}

/** Devolve `false`, sem gravar nada, só quando a conta informada em `trava` (#350) não é mais a do login. */
export async function pararCurso(
  env: Banco,
  email: string,
  quando: string,
  status: 'bounced' | 'unsubscribed',
  origem?: string,
  via: 'pedido' | 'webhook' = 'pedido',
  trava: Trava = null,
): Promise<boolean> {
  if (!env.DB.batch) throw new Error('lote indisponível');
  const seguirPrincipal = status !== 'bounced';
  const maxTentativas = seguirPrincipal ? 3 : 1;
  const naConta = condicaoConta(trava);
  let alvoAtual = email;

  for (let tentativa = 0; tentativa < maxTentativas; tentativa++) {
    // Com a conta informada (#350), o destino é sempre ela: seguir a união aqui alcançaria outra conta.
    if (seguirPrincipal && !trava) {
      const link = await env.DB
        .prepare('SELECT principal FROM conta_email WHERE email = ?')
        .bind(alvoAtual)
        .first<{ principal: unknown }>();
      if (link && typeof link.principal === 'string' && link.principal) {
        alvoAtual = link.principal;
      }
    }
    const guard = await guardaCurso(alvoAtual, env);
    const qAdds = env.DB.prepare('SELECT email FROM conta_email WHERE principal = ?').bind(alvoAtual);
    if (typeof qAdds.all !== 'function') throw new Error('consulta indisponível');
    const resAdds = await qAdds.all<{ email: unknown }>();
    const alvos = new Set<string>([alvoAtual]);
    if (origem) alvos.add(origem);
    if (email !== alvoAtual) alvos.add(email);
    for (const r of Array.isArray(resAdds?.results) ? resAdds.results : []) {
      if (typeof r?.email === 'string' && r.email) alvos.add(r.email);
    }

    const stmts = [];
    if (seguirPrincipal) {
      // Guarda transacional: se alvoAtual virar adicional durante a leitura, aborta CHECK e repete no novo principal.
      // Se o login saiu da conta informada (#350), aborta e não repete.
      stmts.push(
        env.DB
          .prepare(
            `INSERT INTO curso_confirmacao_cancelada(email_hmac, cancelada_em)
             SELECT 'guard:principal', ''
             WHERE EXISTS (SELECT 1 FROM conta_email WHERE email = ?) OR NOT (${naConta.sql})`,
          )
          .bind(alvoAtual, ...naConta.args),
      );
    }
    for (const alvo of alvos) {
      const g = alvo === alvoAtual ? guard : await guardaCurso(alvo, env);
      stmts.push(
        env.DB.prepare(`INSERT INTO curso_confirmacao_cancelada(email_hmac,cancelada_em)
          SELECT ?,? WHERE ${PERMITIDO} AND NOT EXISTS (
            SELECT 1 FROM curso_inscricao WHERE curso=? AND email=?)
          ON CONFLICT(email_hmac) DO UPDATE SET cancelada_em=max(cancelada_em,excluded.cancelada_em)`)
          .bind(g[1], quando, ...g, CHATGPT, alvo),
      );
    }
    // A primeira denúncia vence o empate com a opção ativa. A reativação em
    // curso-emails.ts avança opcao_em além da saída, então a reentrega com
    // o mesmo instante assinado fica para trás, mesmo sem histórico de heating.
    // Bounce prevalece e cada pedido humano continua invalidando confirmações.
    const filtro = via === 'webhook'
      ? `AND (opcao_em IS NULL OR opcao_em < ? OR (? = 'bounced' AND status <> 'bounced')
              OR (opcao_em = ? AND emails = 1))`
      : '';
    stmts.push(
      env.DB.prepare(`UPDATE curso_inscricao SET emails=0, status=CASE WHEN status='bounced' THEN status ELSE ? END,
        opcao_versao=opcao_versao+1, opcao_em=max(coalesce(opcao_em,''),?)
      WHERE curso=? AND email=? AND ${PERMITIDO} ${filtro}`)
        .bind(status, quando, CHATGPT, alvoAtual, ...guard, ...(via === 'webhook' ? [quando, status, quando] : [])),
    );

    try {
      await env.DB.batch(stmts);
      return true;
    } catch (e) {
      if (await contaMudou(env.DB, trava)) return false;
      if (!seguirPrincipal || trava || tentativa === maxTentativas - 1) throw e;
      const novoLink = await env.DB
        .prepare('SELECT principal FROM conta_email WHERE email = ?')
        .bind(alvoAtual)
        .first<{ principal: unknown }>();
      if (novoLink && typeof novoLink.principal === 'string' && novoLink.principal && novoLink.principal !== alvoAtual) {
        alvoAtual = novoLink.principal;
        continue;
      }
      throw e;
    }
  }
  throw new Error('principal alterado repetidamente ao parar o curso');
}
