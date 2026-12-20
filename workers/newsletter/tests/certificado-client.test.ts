// Testes unitários do módulo cliente assets/certificado.js (issue #305):
// validação estrita de state antes de chamar o Worker (obrigatório #6), fallback em erro/popup/permissão,
// Add to Profile URL e texto sugerido do post.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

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

test('Obrigatório #6: state diferente no BroadcastChannel não chama o Worker e retorna fallback', async () => {
  let fetchCalls = 0;
  const popupOpened: string[] = [];
  const posted: unknown[] = [];

  const res = await certMod.publicarNoLinkedin({
    cert: CERT,
    texto: 'Meu certificado',
    pngBlob: PNG_BLOB,
    idToken: async () => 'id-token-teste',
    stateFn: () => 'StateEsperado_1234567890',
    openPopup: (url: string) => {
      popupOpened.push(url);
      return { closed: false };
    },
    BroadcastChannelCtor: makeChannel((emit) => {
      emit({
        tipo: 'linkedin-oauth',
        code: 'CodeValido',
        state: 'StateDiferente_999999999',
        error: '',
      });
    }, posted),
    fetchFn: async () => {
      fetchCalls += 1;
      return new Response('{}', { status: 201 });
    },
  });

  assert.equal(popupOpened.length, 1);
  assert.match(popupOpened[0], /state=StateEsperado_1234567890/);
  assert.equal(fetchCalls, 0);
  assert.deepEqual(posted, []);
  assert.equal(res.ok, false);
  assert.equal(res.motivo, 'state_invalido');
  assert.equal(res.fallback, true);
});

test('permissão negada e popup bloqueado não chamam o Worker e levam ao compartilhamento comum', async () => {
  let fetchCalls = 0;

  const rPopup = await certMod.publicarNoLinkedin({
    cert: CERT,
    texto: 'Meu certificado',
    pngBlob: PNG_BLOB,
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

test('autorização que chega logo depois de o popup fechar publica uma vez e não vira "janela fechada"', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const popup = { closed: false };
  let emitir!: (msg: unknown) => void;
  let responder!: (r: Response) => void;
  let posts = 0;
  let final: Record<string, unknown> | null = null;
  const micro = async () => { for (let i = 0; i < 20; i += 1) await Promise.resolve(); };

  const fluxo = certMod.publicarNoLinkedin({
    cert: CERT,
    texto: 'Post aprovado',
    pngBlob: PNG_BLOB,
    idToken: async () => 'id-token-ok',
    stateFn: () => 'State_Corrida_1234567890',
    openPopup: () => popup,
    BroadcastChannelCtor: makeChannel((emit) => { emitir = emit; }),
    fetchFn: () => { posts += 1; return new Promise<Response>((r) => { responder = r; }); },
  }).then((r) => { final = r; });
  await micro();

  popup.closed = true;
  t.mock.timers.tick(350); // a checagem vê a janela fechada e abre a espera de 600 ms
  t.mock.timers.tick(450);
  emitir({ tipo: 'linkedin-oauth', code: 'CodeTardio', state: 'State_Corrida_1234567890', error: '' });
  await micro();
  assert.equal(posts, 1);
  t.mock.timers.tick(5000); // o POST ainda está em andamento
  await micro();
  assert.equal(final, null, 'a tela não pode encerrar enquanto o post está sendo enviado');

  responder(new Response(JSON.stringify({ ok: true, post_id: 'urn:li:ugcPost:7' }), { status: 201 }));
  await fluxo;
  assert.deepEqual(final, { ok: true, post_id: 'urn:li:ugcPost:7' });
  assert.equal(posts, 1);
});

test('popup fechado sem autorização continua encerrando com o compartilhamento comum', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  let posts = 0;
  const fluxo = certMod.publicarNoLinkedin({
    cert: CERT, texto: 'x', pngBlob: PNG_BLOB, idToken: async () => 'tok',
    stateFn: () => 'State_Fechado_1234567890',
    openPopup: () => ({ closed: true }),
    BroadcastChannelCtor: makeChannel(() => {}),
    fetchFn: async () => { posts += 1; return new Response('{}'); },
  });
  t.mock.timers.tick(350);
  t.mock.timers.tick(600);
  const res = await fluxo;
  assert.equal(res.motivo, 'popup_fechado');
  assert.equal(posts, 0);
});

test('texto sugerido do ChatGPT no dia a dia cita o curso certo e termina no endereço do certificado', () => {
  const post = certMod.postSugeridoLinkedin({ ...CERT, curso: 'chatgpt-no-dia-a-dia', curso_titulo: 'ChatGPT no dia a dia' });
  assert.match(post, /^Concluí o curso ChatGPT no dia a dia, do Guilherme Favaron, com 31 aulas/);
  assert.doesNotMatch(post, /Sutskever/);
  assert.ok(post.endsWith(`Certificado: ${CERT.url}`));
});
