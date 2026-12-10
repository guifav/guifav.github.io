// Catálogo completo de posts do blog para o painel /admin/conteudos (issue #193) e para a área logada /conta/
// (issue #284, corte 3). O build do blog publica /blog/catalogo.json a cada merge, e o cron do Worker `blog-admin`
// copia `caminho`, `titulo` e `data` para `content_catalog` (D1, migração 0009, limite de 2 MiB).
// Entra todo post publicado, indexável ou não e de qualquer tipo, para resolver títulos de páginas de entrada no painel
// e exibir metadados dos artigos salvos em /conta/#salvos sem criar um segundo catálogo.
// Este módulo não importa `topics.ts` nem `schema.ts` (que dependem de `astro/zod`) para continuar importável pelos
// testes de `workers/admin/` sem `blog-src/node_modules`; `catalogo.json.ts` passa `TOPICS.map(t => t.id)`, e
// `tests/catalogo.test.ts` garante que `DEFAULT_PUBLISHED_TOPIC_IDS` acompanha `TOPICS`.
import { postPath, readingMinutes } from './blog.ts';

export const RESUMO_MAX = 240;

export const DEFAULT_PUBLISHED_TOPIC_IDS: readonly string[] = [
  'ia-sobre-dados-da-empresa',
  'custos-e-modelos-de-ia',
  'agentes-de-ia',
  'implantacao-de-ia',
];

export interface CatalogoPost {
  id: string;
  body?: string;
  data: {
    title: string;
    date: Date;
    description?: string;
    topics?: readonly string[];
  };
}

export interface CatalogoItem {
  caminho: string;
  titulo: string;
  data: string; // AAAA-MM-DD, em UTC
  slug: string;
  resumo: string;
  temas: string[];
  leituraMin: number;
}

/** Limpa HTML e controles de um resumo e limita a `max` caracteres mantendo o JSON leve. */
export function cleanResumo(raw?: string, max = RESUMO_MAX): string {
  if (!raw) return '';
  const clean = raw
    .replace(/<[^>]*>/g, ' ')
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (clean.length <= max) return clean;
  const slice = clean.slice(0, Math.max(0, max - 3)).trimEnd();
  const cut = slice.lastIndexOf(' ');
  const base = cut > Math.floor((max - 3) / 2) ? slice.slice(0, cut).trimEnd() : slice;
  return `${base}...`;
}

/** Filtra apenas os IDs de temas publicados, sem duplicatas e preservando a ordem declarada no post. */
function publishedTopics(raw: readonly string[] | undefined, allowed: ReadonlySet<string>): string[] {
  if (!raw || raw.length === 0) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const id of raw) {
    if (allowed.has(id) && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

/** Todos os posts publicados, na mesma ordem de sortedPosts (mais recente primeiro; mesma data desempata pelo slug). */
export function catalogoPosts(
  posts: CatalogoPost[],
  base: string,
  publishedTopicIds: Iterable<string> = DEFAULT_PUBLISHED_TOPIC_IDS,
): { posts: CatalogoItem[] } {
  const allowedTopics = new Set(publishedTopicIds);
  return {
    posts: [...posts]
      .sort((a, b) => b.data.date.getTime() - a.data.date.getTime() || a.id.localeCompare(b.id))
      .map((p) => ({
        caminho: postPath(base, p.id),
        titulo: p.data.title,
        data: p.data.date.toISOString().slice(0, 10),
        slug: p.id,
        resumo: cleanResumo(p.data.description),
        temas: publishedTopics(p.data.topics, allowedTopics),
        leituraMin: readingMinutes(p.body, p.data.description),
      })),
  };
}
