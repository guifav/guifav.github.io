// Artigos por tema na home do site (issue #240). O build do blog publica em /blog/temas-da-home.json quantos artigos
// tem a página de cada tema, e o scripts/assemble_site.py escreve esse número na home (index.html), porque a home é HTML
// escrito à mão e a contagem nunca é escrita à mão. O JSON é consumido na montagem e não vai ao ar.
import { TOPICS, WAITING_TOPICS, topicPath, topicProblems, type Topic, type TopicPost, type WaitingTopic } from './topics.ts';

export type HomeTopicPost = TopicPost;

export interface HomeTopicItem {
  id: string;
  caminho: string; // /blog/tema/<id>/
  artigos: number; // os posts da página do tema
}

/**
 * Um item por tema com página, na ordem de TOPICS. Falha como a página do tema quando os temas não batem com os posts;
 * sem problema, a ordem de leitura do tema é exatamente o conjunto dos posts da página dele.
 */
export function homeTopics<P extends TopicPost>(
  posts: P[],
  base: string,
  topics: Topic[] = TOPICS,
  waiting: WaitingTopic[] = WAITING_TOPICS,
): HomeTopicItem[] {
  const problems = topicProblems(posts, topics, waiting);
  if (problems.length) throw new Error(`temas do blog (src/lib/topics.ts):\n${problems.join('\n')}`);
  return topics.map((t) => ({ id: t.id, caminho: topicPath(base, t.id), artigos: t.posts.length }));
}
