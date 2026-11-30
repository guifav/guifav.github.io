// Artigos por tema para a home do site (issue #240): /blog/temas-da-home.json, lido pelo scripts/assemble_site.py.
import { homeTopics } from '../lib/home';
import { sortedPosts } from '../lib/posts';

export async function GET() {
  const temas = homeTopics(await sortedPosts(), import.meta.env.BASE_URL);
  return new Response(JSON.stringify({ temas }, null, 2) + '\n', {
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  });
}
