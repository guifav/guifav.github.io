// Testes da contagem de artigos por tema da home do site (issue #240).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { homeTopics, type HomeTopicPost } from '../src/lib/home.ts';
import { TOPIC_IDS } from '../src/lib/schema.ts';
import type { Topic, WaitingTopic } from '../src/lib/topics.ts';

function post(id: string, topics: string[], extra: Partial<HomeTopicPost['data']> = {}): HomeTopicPost {
  return {
    id,
    data: { date: new Date(Date.UTC(2026, 10, 1, 15)), index: true, type: 'newsletter',
      topics: topics as HomeTopicPost['data']['topics'], ...extra },
  };
}

function topic(id: string, slugs: string[]): Topic {
  return { id, name: id, about: id, short: id, description: '', intro: '', pageCta: [], blockCta: null,
    posts: slugs.map((slug) => ({ slug, question: '?' })) } as unknown as Topic;
}

const slugs = (p: string, n: number) => Array.from({ length: n }, (_, i) => `${p}${i}`);

// Os demais temas do schema ficam em espera, como no blog real.
function waiting(topics: Topic[]): WaitingTopic[] {
  return TOPIC_IDS.filter((id) => !topics.some((t) => t.id === id)).map((id) => ({ id, name: id, reason: 'teste' }));
}

test('um item por tema, na ordem dos temas, com o caminho da página e o número de artigos dela', () => {
  const a = slugs('a', 6);
  const b = slugs('b', 5);
  const posts = [...a.map((s) => post(s, ['agentes-de-ia'])), ...b.map((s) => post(s, ['implantacao-de-ia'])),
    post('sem-tema', [])];
  const topics = [topic('implantacao-de-ia', b), topic('agentes-de-ia', a)];
  assert.deepEqual(homeTopics(posts, '/blog', topics, waiting(topics)), [
    { id: 'implantacao-de-ia', caminho: '/blog/tema/implantacao-de-ia/', artigos: 5 },
    { id: 'agentes-de-ia', caminho: '/blog/tema/agentes-de-ia/', artigos: 6 },
  ]);
});

test('post em dois temas conta nos dois', () => {
  const a = slugs('a', 5);
  const posts = [...a.map((s) => post(s, ['agentes-de-ia', 'implantacao-de-ia']))];
  const topics = [topic('agentes-de-ia', a), topic('implantacao-de-ia', a)];
  const got = homeTopics(posts, '/blog/', topics, waiting(topics));
  assert.deepEqual(got.map((t) => t.artigos), [5, 5]);
});

test('tema que não bate com os posts derruba o build, como a página do tema', () => {
  const a = slugs('a', 5);
  const posts = a.map((s) => post(s, ['agentes-de-ia']));
  const topics = [topic('agentes-de-ia', a.slice(0, 4))];
  assert.throws(() => homeTopics(posts, '/blog', topics, waiting(topics)), /temas do blog/);
});
