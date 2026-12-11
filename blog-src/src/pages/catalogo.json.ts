// Catálogo completo de posts do blog (issues #193 e #284): /blog/catalogo.json, coletado pelo cron do Worker
// `blog-admin` e lido pela área logada /conta/#salvos.
import { catalogoPosts } from '../lib/catalogo';
import { sortedPosts } from '../lib/posts';
import { TOPICS } from '../lib/topics';

export async function GET() {
  const body = catalogoPosts(
    await sortedPosts(),
    import.meta.env.BASE_URL,
    TOPICS.map((t) => t.id),
  );
  return new Response(JSON.stringify(body, null, 2) + '\n', {
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  });
}
