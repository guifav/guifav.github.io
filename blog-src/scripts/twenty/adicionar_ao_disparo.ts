import { CoreApiClient } from 'twenty-client-sdk/core';

// Disparo: adicionar selecionados (guifav.github.io #214, corte 2).
//
// Código do passo CODE do workflow "Disparo: adicionar selecionados" no Twenty (gatilho manual BULK_RECORDS em
// People, depois um formulário que pergunta o disparo). Para cada Pessoa selecionada cria uma linha em
// "Destinatários" ligando a Pessoa ao Disparo, sem repetir o par: o Twenty não tem unicidade na dupla, então a
// garantia é daqui. Esta é a fonte canônica; a cópia viva fica na logic function do workflow.
//
// Contrato:
// - lê o disparo e TODAS as ligações dele antes de criar qualquer linha; leitura incompleta ou fora do formato
//   interrompe sem criar (criar com a lista parcial duplicaria quem ficou de fora da leitura);
// - disparo "Enviado" não recebe ninguém;
// - cada ligação leva a chave única `<disparo>:<pessoa>` (campo `chave`, isUnique no Twenty): dois cliques ao mesmo
//   tempo não criam o mesmo par duas vezes, porque o Twenty recusa a duplicada;
// - cria em lotes; um lote recusado (o Twenty desfaz o lote inteiro) é refeito uma a uma, e a recusa de uma ligação
//   cujo par já existe na releitura conta como "já estava"; qualquer outra falha interrompe (rodar de novo completa);
// - grava em "Última adição" do disparo o resumo da execução, inclusive quando recusa ou falha, e a execução
//   falha (erro no histórico do workflow) sempre que não adicionou todos.

const LOTE = 50;
const PAGINA = 200;
const MAX_PAGINAS = 500;

type Cliente = { query: (q: any) => Promise<any>; mutation: (m: any) => Promise<any> };

const texto = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

const quando = (agora: Date): string =>
  agora.toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });

const nomePessoa = (p: any): string => {
  const n = p && typeof p === 'object' ? p.name : null;
  const s = [texto(n?.firstName), texto(n?.lastName)].filter(Boolean).join(' ');
  return s || 'Contato';
};

// Seleção do gatilho BULK_RECORDS: lista de registros de Pessoa (`{{trigger.payload.people}}`). Aceita também o
// objeto `{people: [...]}` e lista de ids, para não depender de um detalhe de formato do Twenty.
const pessoasSelecionadas = (bruto: unknown): { id: string; nome: string }[] => {
  let itens: unknown[] = [];
  if (Array.isArray(bruto)) itens = bruto;
  else if (bruto && typeof bruto === 'object' && Array.isArray((bruto as any).people)) itens = (bruto as any).people;
  const vistos = new Set<string>();
  const out: { id: string; nome: string }[] = [];
  for (const it of itens) {
    const id = typeof it === 'string' ? texto(it) : texto((it as any)?.id);
    if (!id || vistos.has(id)) continue;
    vistos.add(id);
    out.push({ id, nome: typeof it === 'string' ? 'Contato' : nomePessoa(it) });
  }
  return out;
};

export const executar = async (params: Record<string, any>, client: Cliente, agora: () => Date = () => new Date()) => {
  const d: any = params?.disparo;
  const disparoId = d && typeof d === 'object' ? texto(d.id) : texto(d);
  if (!disparoId) throw new Error('DISPARO :: o formulário não trouxe o disparo');

  const r: any = await client.query({
    disparos: { __args: { filter: { id: { eq: disparoId } }, first: 1 }, edges: { node: { id: true, name: true, estado: true } } },
  });
  const disparo = r?.disparos?.edges?.[0]?.node;
  if (!disparo || texto(disparo.id) !== disparoId) throw new Error('DISPARO :: disparo não encontrado');
  const nomeDisparo = texto(disparo.name) || 'Disparo';

  const registrar = async (resumo: string) => {
    await client.mutation({ updateDisparo: { __args: { id: disparoId, data: { ultimaAdicao: `${quando(agora())}: ${resumo}` } }, id: true } });
  };
  const recusar = async (resumo: string): Promise<never> => {
    try {
      await registrar(resumo);
    } catch (e) {
      // o resumo segue no erro do workflow mesmo se a gravação no disparo também falhar
    }
    throw new Error('DISPARO :: ' + resumo);
  };

  const pessoas = pessoasSelecionadas(params?.selecionados);
  if (pessoas.length === 0) return recusar('nenhuma pessoa selecionada chegou ao botão; nada foi adicionado');
  if (disparo.estado === 'ENVIADO') return recusar(`disparo já enviado; ${pessoas.length} selecionadas, nada foi adicionado`);

  // Todas as ligações atuais do disparo, com conferência de paginação e de total.
  const existentes = new Set<string>();
  const idsVistos = new Set<string>();
  const cursoresVistos = new Set<string>();
  let cursor: string | null = null;
  let total: number | null = null;
  let lidas = 0;
  for (let pagina = 0; ; pagina++) {
    if (pagina >= MAX_PAGINAS) return recusar('leitura das ligações não terminou; nada foi adicionado');
    const args: any = { filter: { disparoId: { eq: disparoId } }, first: PAGINA };
    if (cursor) args.after = cursor;
    let res: any;
    try {
      res = await client.query({
        destinatariosDisparo: { __args: args, totalCount: true, pageInfo: { hasNextPage: true, endCursor: true }, edges: { node: { id: true, pessoaId: true } } },
      });
    } catch (e) {
      return recusar('falha ao ler as ligações do disparo; nada foi adicionado');
    }
    const conn = res?.destinatariosDisparo;
    const edges = conn?.edges;
    const info = conn?.pageInfo;
    if (!Array.isArray(edges) || !info || typeof info.hasNextPage !== 'boolean' || typeof conn.totalCount !== 'number') {
      return recusar('ligações do disparo fora do formato; nada foi adicionado');
    }
    if (total === null) total = conn.totalCount;
    else if (total !== conn.totalCount) return recusar('o total de ligações mudou durante a leitura; nada foi adicionado');
    for (const e of edges) {
      const lid = e?.node?.id;
      const pid = e?.node?.pessoaId;
      if (typeof lid !== 'string' || !lid || idsVistos.has(lid) || (pid !== null && typeof pid !== 'string')) {
        return recusar('ligação do disparo fora do formato ou repetida na leitura; nada foi adicionado');
      }
      idsVistos.add(lid);
      lidas++;
      if (pid) existentes.add(pid);
    }
    if (!info.hasNextPage) break;
    const prox = info.endCursor;
    if (typeof prox !== 'string' || !prox || cursoresVistos.has(prox)) return recusar('paginação das ligações parada; nada foi adicionado');
    cursoresVistos.add(prox);
    cursor = prox;
  }
  if (lidas !== total) return recusar(`li ${lidas} de ${total} ligações; nada foi adicionado`);

  // O Gui pode ter enviado durante a leitura: o estado é relido antes da primeira criação. Sobra a janela entre esta
  // releitura e as criações (aceita; o disparo.py também confere o estado e não toca disparo enviado).
  let relido: any;
  try {
    relido = await client.query({
      disparos: { __args: { filter: { id: { eq: disparoId } }, first: 1 }, edges: { node: { id: true, estado: true } } },
    });
  } catch (e) {
    return recusar('falha ao reler o disparo; nada foi adicionado');
  }
  const d2 = relido?.disparos?.edges?.[0]?.node;
  if (!d2 || texto(d2.id) !== disparoId || typeof d2.estado !== 'string') return recusar('disparo relido fora do formato; nada foi adicionado');
  if (d2.estado === 'ENVIADO') return recusar(`disparo já enviado; ${pessoas.length} selecionadas, nada foi adicionado`);

  const novas = pessoas.filter((p) => !existentes.has(p.id));
  let jaEstavam = pessoas.length - novas.length;
  let criadas = 0;
  let concorrentes = 0; // pares criados por outro clique entre a leitura e a criação
  const linha = (p: { id: string; nome: string }) => ({ name: `${p.nome} · ${nomeDisparo}`, disparoId, pessoaId: p.id, chave: `${disparoId}:${p.id}` });
  const parExiste = async (pessoaId: string): Promise<boolean> => {
    const r2: any = await client.query({
      destinatariosDisparo: { __args: { filter: { chave: { eq: `${disparoId}:${pessoaId}` } }, first: 1 }, edges: { node: { id: true } } },
    });
    const ed = r2?.destinatariosDisparo?.edges;
    if (!Array.isArray(ed)) throw new Error('releitura fora do formato');
    return ed.length > 0;
  };
  const falhou = () =>
    recusar(`${pessoas.length} selecionadas, ${criadas} adicionadas, ${jaEstavam} já estavam; ERRO ao criar ligações, ${novas.length - criadas - concorrentes} ficaram de fora: rode o botão de novo com a mesma seleção`);
  for (let i = 0; i < novas.length; i += LOTE) {
    const lote = novas.slice(i, i + LOTE);
    let ok = false;
    try {
      const m: any = await client.mutation({ createDestinatariosDisparo: { __args: { data: lote.map(linha) }, id: true } });
      ok = Array.isArray(m?.createDestinatariosDisparo) && m.createDestinatariosDisparo.length === lote.length;
    } catch (e) {
      ok = false;
    }
    if (ok) {
      criadas += lote.length;
      continue;
    }
    // Lote recusado (o Twenty desfaz o lote inteiro): uma a uma, para separar a duplicada de um clique simultâneo.
    for (const p of lote) {
      try {
        const m1: any = await client.mutation({ createDestinatarioDisparo: { __args: { data: linha(p) }, id: true } });
        if (typeof m1?.createDestinatarioDisparo?.id !== 'string') return falhou();
        criadas++;
      } catch (e) {
        let existe = false;
        try {
          existe = await parExiste(p.id);
        } catch (e2) {
          existe = false;
        }
        if (!existe) return falhou();
        concorrentes++;
        jaEstavam++;
      }
    }
  }
  await registrar(`${pessoas.length} selecionadas, ${criadas} adicionadas, ${jaEstavam} já estavam`);
  return { ok: true, disparo: nomeDisparo, selecionadas: pessoas.length, adicionadas: criadas, jaEstavam };
};

const main = async (params: Record<string, any>) => executar(params, new CoreApiClient() as unknown as Cliente);

export { main };
