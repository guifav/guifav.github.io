// Testes unitários do módulo cliente assets/certificado.js (issue #305):
// validação estrita de state antes de chamar o Worker (obrigatório #6), fallback em erro/popup/permissão,
// Add to Profile URL e texto sugerido do post.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { validarNomeCertificado } from '../src/certificados.ts';

const require = createRequire(import.meta.url);
const certMod = require('../../../assets/certificado.js') as {
  CERTIFICADOS_API: string;
  LINKEDIN_AUTH_URL: string;
  validarNome: (raw: unknown) => { ok: boolean; nome?: string; erro?: string };
  postSugeridoLinkedin: (cert: Record<string, unknown>) => string;
  linkedinAddToProfileUrl: (cert: Record<string, unknown>) => string;
  linkedinShareFallbackUrl: (cert: Record<string, unknown>) => string;
  publicarNoLinkedin: (opts: Record<string, unknown>) => Promise<Record<string, unknown>>;
};

const CERT = {
  codigo: 'K8mP2xQ9vL4nR7wT3zB6cJ',
  curso: 'sutskever-30',
  curso_titulo: 'Sutskever 30',
  total_aulas: 30,
  nome: 'Maria Clara Oliveira',
  concluido_em: '2026-12-16T15:00:00.000Z',
  concluido_em_sp: '16 de dezembro de 2026',
  concluido_ano_sp: 2026,
  concluido_mes_sp: 12,
  publico: true,
  url: 'https://guifav.dev/certificados/K8mP2xQ9vL4nR7wT3zB6cJ',
};

const PNG_BLOB = new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])], { type: 'image/png' });

function makeChannel(emitOnCreate: (emit: (msg: unknown) => void) => void, posted: unknown[] = []) {
  return class FakeBroadcastChannel {
    listeners: Array<(ev: { data: unknown }) => void> = [];
    onmessage: ((ev: { data: unknown }) => void) | null = null;
    closed = false;
    constructor(_name: string) {
      queueMicrotask(() => {
        emitOnCreate((data: unknown) => {
          if (this.closed) return;
          for (const fn of this.listeners) fn({ data });
          if (this.onmessage) this.onmessage({ data });
        });
      });
    }
    addEventListener(_ev: string, fn: (ev: { data: unknown }) => void) {
      this.listeners.push(fn);
    }
    postMessage(msg: unknown) {
      if (!this.closed) posted.push(msg);
    }
    close() {
      this.closed = true;
    }
  };
}

/** Publicação com janela, canal e Worker controlados pelo teste. */
function abrirFluxo(opts: Record<string, unknown> = {}) {
  const posted: unknown[] = [];
  const s = { posts: 0, contas: [] as unknown[], janelas: 0, fases: [] as string[], fechou: 0, posted, emitir: (_m: unknown) => {}, cancelar: () => {}, res: null as Record<string, unknown> | null };
  const fluxo = certMod.publicarNoLinkedin({
    cert: CERT, texto: 'Post', pngBlob: PNG_BLOB, conta: 'conta-teste', idToken: async () => 'tok', stateFn: () => 'State_Certo_1234567890',
    openPopup: () => { s.janelas += 1; return { closed: true, close: () => { s.fechou += 1; } }; },
    BroadcastChannelCtor: makeChannel((emit) => { s.emitir = emit; }, posted),
    aoAguardar: (c: () => void) => { s.fases.push('aguardar'); s.cancelar = c; },
    aoEnviar: () => { s.fases.push('enviar'); },
    ...opts,
    fetchFn: async (_url: string, init: RequestInit) => {
      s.posts += 1;
      s.contas.push((init.headers as Record<string, string>)['x-conta-esperada']);
      return (opts.fetchFn as (() => Promise<Response>) | undefined)?.() ?? new Response('{"ok":true,"post_id":"p1"}', { status: 201 });
    },
  }).then((x) => { s.res = x; return x; });
  return Object.assign(s, { fluxo });
}
const micro = async () => { for (let i = 0; i < 30; i += 1) await Promise.resolve(); };
const AUTORIZADO = { tipo: 'linkedin-oauth', code: 'CodeOk', state: 'State_Certo_1234567890', error: '' };

test('Obrigatório #6: state diferente não chama o Worker nem derruba a tentativa atual', async () => {
  const s = abrirFluxo();
  await micro();
  for (let i = 0; i < 3; i += 1) s.emitir({ ...AUTORIZADO, code: 'CodeAlheio', state: 'State_De_Outra_Aba_1234' });
  await micro();
  assert.deepEqual([s.posts, s.res, s.posted.length], [0, null, 0], 'a aba antiga repete a mensagem dela e é ignorada');
  s.emitir(AUTORIZADO);
  s.emitir(AUTORIZADO);
  await s.fluxo;
  assert.equal(s.posts, 1);
  assert.equal(s.res!.ok, true);
});

test('janela que o navegador diz fechada não encerra a espera; quem encerra é Cancelar ou o prazo', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const tarde = abrirFluxo();
  await micro();
  t.mock.timers.tick(9 * 60 * 1000);
  await micro();
  assert.equal(tarde.res, null);
  tarde.emitir(AUTORIZADO);
  tarde.cancelar(); // depois da autorização o post já está saindo: cancelar não pode dizer que nada foi enviado
  await tarde.fluxo;
  assert.deepEqual([tarde.res, tarde.posts, tarde.fases], [{ ok: true, post_id: 'p1' }, 1, ['aguardar', 'enviar']]);

  const desistiu = abrirFluxo();
  await micro();
  desistiu.cancelar();
  desistiu.emitir(AUTORIZADO);
  await desistiu.fluxo;
  assert.deepEqual([desistiu.res!.motivo, desistiu.posts, desistiu.fechou], ['cancelado', 0, 1]);

  const expirou = abrirFluxo();
  await micro();
  t.mock.timers.tick(10 * 60 * 1000);
  await expirou.fluxo;
  assert.deepEqual([expirou.res!.motivo, expirou.posts], ['autorizacao_expirada', 0]);
});

test('sem confirmação depois do envio, avisa que o post pode ter saído; recusa clara não avisa', async () => {
  const incertos: Array<[string, () => Promise<Response>]> = [
    ['conexão caiu', async () => { throw new TypeError('Failed to fetch'); }],
    ['201 com corpo cortado', async () => new Response('{"ok":tr', { status: 201 })],
    ['502 sem corpo legível', async () => new Response('<html>', { status: 502 })],
    ['504 sem corpo legível', async () => new Response('', { status: 504 })],
    ['502 marcado pelo Worker', async () => new Response('{"ok":false,"possivelmente_publicado":true,"erro":"Confira seu perfil."}', { status: 502 })],
  ];
  for (const [nome, fetchFn] of incertos) {
    const s = abrirFluxo({ fetchFn });
    await micro();
    s.emitir(AUTORIZADO);
    await s.fluxo;
    assert.equal(s.res!.possivelmente_publicado, true, nome);
    assert.match(String(s.res!.erro), /confira seu perfil/i, nome);
  }
  for (const [nome, extra] of [
    ['recusa do Worker', { fetchFn: async () => new Response('{"ok":false,"erro":"Não foi possível enviar a imagem."}', { status: 502 }) }],
    ['sessão falhou antes do envio', { idToken: async () => { throw new Error('x'); } }],
  ] as const) {
    const s = abrirFluxo(extra);
    await micro();
    s.emitir(AUTORIZADO);
    await s.fluxo;
    assert.equal(s.res!.ok, false, nome);
    assert.equal(s.res!.possivelmente_publicado, undefined, nome);
  }
});

test('nome: conta caracteres visíveis e recusa invisíveis, texto invertido e nome sem letra', () => {
  const ok = ['Li', 'José da Silva', "Ana D'Ávila", '李小龙', 'Ana \u{1F600}', 'A'.repeat(120)];
  const ruim = ['\u{1F600}', '\u{1F600}\u{1F600}', '\u200B\u200B', '\u3164\u3164', 'Ana\u202Eavlis', 'Ana\u2066x', 'Ana\uFFF9x', '\u{20BB7}', 'Ana\u0007', '12', 'A'.repeat(121)];
  for (const n of ok) {
    assert.equal(certMod.validarNome(n).ok, true, JSON.stringify(n));
    assert.deepEqual(validarNomeCertificado(n), { ok: true, nome: n });
  }
  for (const n of ruim) {
    assert.equal(certMod.validarNome(n).ok, false, JSON.stringify(n));
    assert.equal(validarNomeCertificado(n).ok, false, JSON.stringify(n));
  }
});

test('permissão negada e popup bloqueado não chamam o Worker e levam ao compartilhamento comum', async () => {
  let fetchCalls = 0;

  const rPopup = await certMod.publicarNoLinkedin({
    cert: CERT,
    texto: 'Meu certificado',
    pngBlob: PNG_BLOB,
    conta: 'conta-teste',
    idToken: async () => 'id-token-teste',
    stateFn: () => 'State_1234567890abcdef',
    openPopup: () => null,
    BroadcastChannelCtor: makeChannel(() => {}),
    fetchFn: async () => {
      fetchCalls += 1;
      return new Response('{}', { status: 201 });
    },
  });
  assert.equal(rPopup.ok, false);
  assert.equal(rPopup.motivo, 'popup_bloqueado');
  assert.equal(rPopup.fallback, true);
  assert.equal(fetchCalls, 0);

  const postedNegado: unknown[] = [];
  const rNegado = await certMod.publicarNoLinkedin({
    cert: CERT,
    texto: 'Meu certificado',
    pngBlob: PNG_BLOB,
    conta: 'conta-teste',
    idToken: async () => 'id-token-teste',
    stateFn: () => 'State_1234567890abcdef',
    openPopup: () => ({ closed: false }),
    BroadcastChannelCtor: makeChannel((emit) => {
      emit({
        tipo: 'linkedin-oauth',
        code: '',
        state: 'State_1234567890abcdef',
        error: 'user_cancelled_authorize',
      });
    }, postedNegado),
    fetchFn: async () => {
      fetchCalls += 1;
      return new Response('{}', { status: 201 });
    },
  });
  assert.equal(rNegado.ok, false);
  assert.equal(rNegado.motivo, 'permissao_negada');
  assert.equal(rNegado.fallback, true);
  assert.equal(fetchCalls, 0);
  assert.deepEqual(postedNegado, [{ tipo: 'linkedin-oauth-ok', state: 'State_1234567890abcdef' }]);
});

test('state igual + code envia FormData ao Worker e trata 201 e 504 timeout', async () => {
  const reqs: Array<{ url: string; init: RequestInit }> = [];
  const postedOk: unknown[] = [];

  const rOk = await certMod.publicarNoLinkedin({
    cert: CERT,
    texto: 'Post aprovado',
    pngBlob: PNG_BLOB,
    conta: 'conta-teste',
    idToken: async () => 'id-token-ok',
    stateFn: () => 'State_Ok_1234567890',
    openPopup: () => ({ closed: false }),
    BroadcastChannelCtor: makeChannel((emit) => {
      emit({ tipo: 'linkedin-oauth', code: 'AuthCodeOk', state: 'State_Ok_1234567890', error: '' });
    }, postedOk),
    fetchFn: async (url: string, init: RequestInit) => {
      reqs.push({ url, init });
      return new Response(JSON.stringify({ ok: true, post_id: 'urn:li:ugcPost:42' }), {
        status: 201,
        headers: { 'content-type': 'application/json' },
      });
    },
  });

  assert.equal(reqs.length, 1);
  assert.deepEqual(postedOk, [{ tipo: 'linkedin-oauth-ok', state: 'State_Ok_1234567890' }]);
  assert.equal(reqs[0].url, `${certMod.CERTIFICADOS_API}/${CERT.codigo}/publicar`);
  assert.equal((reqs[0].init.headers as Record<string, string>).Authorization, 'Bearer id-token-ok');
  const fd = reqs[0].init.body as FormData;
  assert.equal(fd.get('code'), 'AuthCodeOk');
  assert.equal(fd.get('texto'), 'Post aprovado');
  assert.ok(fd.get('imagem') instanceof Blob);
  assert.deepEqual(rOk, { ok: true, post_id: 'urn:li:ugcPost:42' });

  const rTimeout = await certMod.publicarNoLinkedin({
    cert: CERT,
    texto: 'Post aprovado',
    pngBlob: PNG_BLOB,
    conta: 'conta-teste',
    idToken: async () => 'id-token-ok',
    stateFn: () => 'State_Time_1234567890',
    openPopup: () => ({ closed: false }),
    BroadcastChannelCtor: makeChannel((emit) => {
      emit({ tipo: 'linkedin-oauth', code: 'AuthCodeTime', state: 'State_Time_1234567890', error: '' });
    }),
    fetchFn: async () =>
      new Response(JSON.stringify({ ok: false, possivelmente_publicado: true, erro: 'Confira seu perfil.' }), {
        status: 504,
        headers: { 'content-type': 'application/json' },
      }),
  });
  assert.equal(rTimeout.ok, false);
  assert.equal(rTimeout.possivelmente_publicado, true);
  assert.equal(rTimeout.fallback, true);
});

test('linkedinAddToProfileUrl e postSugeridoLinkedin geram campos e texto aprovados', () => {
  const addUrl = new URL(certMod.linkedinAddToProfileUrl(CERT));
  assert.equal(addUrl.origin + addUrl.pathname, 'https://www.linkedin.com/profile/add');
  assert.equal(addUrl.searchParams.get('startTask'), 'CERTIFICATION_NAME');
  assert.equal(addUrl.searchParams.get('name'), 'Sutskever 30');
  assert.equal(addUrl.searchParams.get('organizationName'), 'Guilherme Favaron');
  assert.equal(addUrl.searchParams.get('issueYear'), '2026');
  assert.equal(addUrl.searchParams.get('issueMonth'), '12');
  assert.equal(addUrl.searchParams.get('certUrl'), CERT.url);
  assert.equal(addUrl.searchParams.get('certId'), CERT.codigo);

  const post = certMod.postSugeridoLinkedin(CERT);
  assert.match(post, /Concluí o curso Sutskever 30, do Guilherme Favaron/);
  assert.match(post, /Certificado: https:\/\/guifav\.dev\/certificados\/K8mP2xQ9vL4nR7wT3zB6cJ$/);
  assert.equal(
    certMod.linkedinShareFallbackUrl(CERT),
    'https://www.linkedin.com/sharing/share-offsite/?url=https%3A%2F%2Fguifav.dev%2Fcertificados%2FK8mP2xQ9vL4nR7wT3zB6cJ',
  );
  assert.equal(certMod.validarNome('  Maria Clara  ').nome, 'Maria Clara');
  assert.equal(certMod.validarNome('A').ok, false);
});

test('texto sugerido do ChatGPT no dia a dia cita o curso certo e termina no endereço do certificado', () => {
  const post = certMod.postSugeridoLinkedin({ ...CERT, curso: 'chatgpt-no-dia-a-dia', curso_titulo: 'ChatGPT no dia a dia' });
  assert.match(post, /^Concluí o curso ChatGPT no dia a dia, do Guilherme Favaron, com 31 aulas/);
  assert.doesNotMatch(post, /Sutskever/);
  assert.ok(post.endsWith(`Certificado: ${CERT.url}`));
});

test('#350: a publicação leva a conta da tela; recusada, diz que a conta mudou e não que o post pode ter saído', async () => {
  const s = abrirFluxo({ fetchFn: async () => new Response(JSON.stringify({ ok: false, codigo: 'conta_mudou', erro: 'mudou' }), { status: 409 }) });
  await micro();
  s.emitir(AUTORIZADO);
  await s.fluxo;
  assert.deepEqual([s.contas, s.res], [['conta-teste'], { ok: false, motivo: 'conta_mudou', fallback: false, erro: 'mudou' }]);

  const outro = abrirFluxo({ fetchFn: async () => new Response(JSON.stringify({ ok: false, erro: 'Curso removido.' }), { status: 409 }) });
  await micro();
  outro.emitir(AUTORIZADO);
  await outro.fluxo;
  assert.equal(outro.res!.motivo, 'api_erro');
});

test('#350: sem a conta da tela, nem a janela do LinkedIn abre', async () => {
  for (const conta of [undefined, '']) {
    const s = abrirFluxo({ conta });
    await s.fluxo;
    assert.deepEqual([s.res!.motivo, s.janelas, s.posts], ['sessao_expirada', 0, 0]);
  }
});
