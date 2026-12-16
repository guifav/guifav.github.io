import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { entradaCurso, saidaCurso, validarEntrada, validarSaida } from '../src/curso-links.ts';
import { cursoEmail, MODELOS, AULAS } from '../src/curso-email.ts';
import { parseOrigem } from '../src/origem.ts';
import { signLink, TTL_MS } from '../src/token.ts';

const email = 'a+curso@example.org';
const secrets = { CONFIRM_SECRET: randomBytes(32).toString('hex'), DRIP_HMAC_SECRET: randomBytes(32).toString('hex') };
const now = Date.UTC(2026, 11, 16);
const origem = parseOrigem(new URLSearchParams('origem_canal=busca&origem_fonte=google'));

test('sair do curso com assinatura nova ou antiga, somente para o mesmo endereço', async () => {
  const old = createHmac('sha256', secrets.DRIP_HMAC_SECRET).update('unsub:' + email).digest('hex');
  for (const params of [new URLSearchParams({ email, token: old }), new URLSearchParams(await saidaCurso(email, secrets.CONFIRM_SECRET))]) {
    assert.equal(await validarSaida(params, secrets), email);
    assert.equal(await validarEntrada(params, secrets.CONFIRM_SECRET, now), null);
    params.set('email', 'b@example.org');
    assert.equal(await validarSaida(params, secrets), null);
  }
  const session = createHmac('sha256', secrets.DRIP_HMAC_SECRET).update('session:' + email).digest('hex');
  assert.equal(await validarSaida(new URLSearchParams({ email, token: session }), secrets), null);
});

test('confirmação só para o curso, origem assinada e expiração em 48 horas', async () => {
  const params = new URLSearchParams(await entradaCurso(email, secrets.CONFIRM_SECRET, now, origem));
  assert.deepEqual(await validarEntrada(params, secrets.CONFIRM_SECRET, now + TTL_MS - 1), { email, issued: now, origem });
  assert.equal(await validarEntrada(params, secrets.CONFIRM_SECRET, now + TTL_MS), null);
  assert.equal(await validarSaida(params, secrets), null);
  const newsletter = new URLSearchParams(await signLink(email, now, secrets.CONFIRM_SECRET, origem));
  assert.equal(await validarEntrada(newsletter, secrets.CONFIRM_SECRET, now), null);
  params.set('o', 'direto~~~~~');
  assert.equal(await validarEntrada(params, secrets.CONFIRM_SECRET, now), null);
});

test('oito modelos com HTML, texto e descadastro, catálogo completo e Expert Insights', () => {
  const sair = 'https://guifav.dev/cursos/chatgpt-no-dia-a-dia/unsubscribe/?email=teste&token=exemplo';
  assert.equal(MODELOS.length, 8);
  assert.equal(AULAS.length, 31);
  for (const modelo of MODELOS) {
    const m = cursoEmail(modelo, 1, 0, sair);
    assert.ok(m.subject && m.text.includes(sair) && m.html.includes(sair.replace('&', '&amp;')));
    assert.doesNotMatch(m.html + m.text + m.subject, /substack|drip\/session/i);
    if (modelo === 'conclusao') assert.match(m.text, /https:\/\/guifav.dev\/blog\/assinar\//);
  }
  for (const day of AULAS) {
    const m = cursoEmail('boas-vindas', day.aula, 0, sair);
    assert.ok(m.text.includes(day.url) && m.html.includes(day.url) && m.subject.includes(day.dia));
  }
});
