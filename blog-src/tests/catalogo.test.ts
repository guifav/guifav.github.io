// Testes do catálogo de posts publicado em /blog/catalogo.json (issues #193 e #284).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  catalogoPosts,
  cleanResumo,
  DEFAULT_PUBLISHED_TOPIC_IDS,
  RESUMO_MAX,
  type CatalogoPost,
} from '../src/lib/catalogo.ts';
import { readingMinutes } from '../src/lib/blog.ts';
import { TOPICS, WAITING_TOPICS } from '../src/lib/topics.ts';

type PostTeste = CatalogoPost & { data: CatalogoPost['data'] & { index?: boolean; type?: string } };

function post(
  id: string,
  day: number,
  extra: Partial<PostTeste['data']> = {},
  body?: string,
): PostTeste {
  return {
    id,
    body,
    data: { date: new Date(Date.UTC(2026, 10, day, 15)), title: `T ${id}`, index: true, type: 'newsletter', ...extra },
  };
}

test('inclui todos os posts publicados, inclusive fora do índice e podcasts, dos mais recentes aos mais antigos', () => {
  const entrada = [
    post('a', 1),
    post('pod', 9, { type: 'podcast', index: false }),
    post('fora', 8, { index: false }),
    post('b', 5, { type: 'podcast', index: true }),
    post('c', 3),
  ];
  const copia = [...entrada];
  const res = catalogoPosts(entrada, '/blog');
  assert.deepEqual(res.posts.map((p) => p.caminho), [
    '/blog/pod/',
    '/blog/fora/',
    '/blog/b/',
    '/blog/c/',
    '/blog/a/',
  ]);
  assert.deepEqual(entrada, copia, 'não altera a ordem da lista recebida');
});

test('mesma data: desempata pelo slug, como sortedPosts', () => {
  const res = catalogoPosts([post('z', 4), post('m', 4)], '/blog');
  assert.deepEqual(res.posts.map((p) => p.caminho), ['/blog/m/', '/blog/z/']);
});

test('campos do item: caminho, titulo, data UTC, slug, resumo, temas publicados e leituraMin', () => {
  const corpo = Array.from({ length: 450 }, () => 'palavra').join(' ');
  const res = catalogoPosts(
    [
      post(
        'x',
        24,
        {
          date: new Date('2026-11-24T23:30:00-03:00'),
          description: 'Resumo curto sobre <b>agentes</b> em produção.',
          topics: ['agentes-de-ia', 'ia-sobre-dados-da-empresa', 'engenharia-de-software-com-ia', 'agentes-de-ia'],
        },
        corpo,
      ),
    ],
    '/blog/',
  );
  assert.deepEqual(res, {
    posts: [
      {
        caminho: '/blog/x/',
        titulo: 'T x',
        data: '2026-11-25',
        slug: 'x',
        resumo: 'Resumo curto sobre agentes em produção.',
        temas: ['agentes-de-ia', 'ia-sobre-dados-da-empresa'],
        leituraMin: 3,
      },
    ],
  });
});

test('base sem barra final gera o mesmo caminho e post sem tema publicado sai com temas vazio', () => {
  const waitingId = WAITING_TOPICS[0].id;
  const res = catalogoPosts([post('primeiro-post', 10, { topics: [waitingId] })], '/blog');
  assert.deepEqual(res.posts, [
    {
      caminho: '/blog/primeiro-post/',
      titulo: 'T primeiro-post',
      data: '2026-11-10',
      slug: 'primeiro-post',
      resumo: '',
      temas: [],
      leituraMin: 1,
    },
  ]);
});

test('DEFAULT_PUBLISHED_TOPIC_IDS acompanha exatamente os temas publicados em topics.ts', () => {
  assert.deepEqual(
    DEFAULT_PUBLISHED_TOPIC_IDS,
    TOPICS.map((t) => t.id),
  );
});

test('cleanResumo limpa HTML/controles e limita ao teto sem estourar RESUMO_MAX', () => {
  assert.equal(cleanResumo('  Um\ttexto\ncom <em>HTML</em>\u0007 e espaços  '), 'Um texto com HTML e espaços');
  const longo = 'palavra '.repeat(60).trim();
  const truncado = cleanResumo(longo);
  assert.ok(truncado.length <= RESUMO_MAX, `tamanho ${truncado.length} acima de ${RESUMO_MAX}`);
  assert.ok(truncado.endsWith('...'));
});

test('readingMinutes estima corretamente a partir do Markdown e garante inteiro positivo >= 1', () => {
  assert.equal(readingMinutes(''), 1);
  assert.equal(readingMinutes(undefined), 1);
  assert.equal(readingMinutes('![alt](https://guifav.dev/img.png) <p>Texto [com link](https://exemplo.com)</p>'), 1);
  assert.equal(readingMinutes(Array.from({ length: 200 }, () => 'termo').join(' ')), 1);
  assert.equal(readingMinutes(Array.from({ length: 201 }, () => 'termo').join(' ')), 2);
  assert.equal(readingMinutes(Array.from({ length: 1000 }, () => 'ia').join(' ')), 5);
});
