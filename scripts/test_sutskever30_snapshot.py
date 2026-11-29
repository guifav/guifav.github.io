#!/usr/bin/env python3
"""Testes do scripts/sutskever30_snapshot.py (issue #221). Sem rede: as respostas da API são montadas aqui."""
import copy
import json
import re
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
import sutskever30_snapshot as S  # noqa: E402

PL_DESC = """Sutskever 30 explica em português os trabalhos da lista.

Cada vídeo mostra o raciocínio completo.

Os episódios, em dois atos:

I. Como uma rede aprende a ver
01 CS231n (2015)
02 AlexNet (2012)

Final. O que é inteligência
03 Superinteligência (2008)

O link para o artigo original está na descrição de cada episódio.
Autor: guifav.dev"""


def video_desc(source_line: str, ref: str, footer: bool = True) -> str:
    d = f"""Primeiro parágrafo da aula, com o contexto.
Segunda linha da abertura.

{source_line}
Referência: {ref}

Neste episódio:
• Tópico um
• Tópico dois

Capítulos:
00:00 Abertura
02:09 Como a série funciona
1:02:03 Para levar
"""
    if footer:
        d += """
Sutskever 30 · episódio 1 de 30 · I. Como uma rede aprende a ver
Uma série que explica.
Próximo episódio: #02 AlexNet

Autor: guifav.dev

#CS231n #Stanford"""
    return d


def fixture():
    playlist = {"id": "PLtest", "snippet": {"description": PL_DESC}}
    specs = [
        ("vid000000a1", "CS231n: como uma rede aprende a ver | Sutskever 30 #01", "Fonte original: https://cs231n.github.io/",
         'Fei-Fei Li, Andrej Karpathy et al. (Stanford). "CS231n: Convolutional Neural Networks". 2015. Notas do curso CS231n (Stanford).'),
        ("vid000000a2", "AlexNet: o salto de 2012 | Sutskever 30 #02",
         "Fonte original: https://papers.nips.cc/paper/4824-imagenet-classification-with-deep-convolutional-neural-networks",
         'Alex Krizhevsky, Ilya Sutskever, Geoffrey Hinton. "ImageNet Classification". 2012. NeurIPS 2012.'),
        ("vid000000a3", "Machine Super Intelligence: inteligência numa equação | Sutskever 30 #03",
         "Fonte original: https://www.vetta.org/documents/Machine_Super_Intelligence.pdf",
         'Shane Legg. "Machine Super Intelligence". 2008. Tese de doutorado (Università della Svizzera italiana, 2008).'),
    ]
    items, videos = [], []
    for vid, title, src, ref in specs:
        items.append({"contentDetails": {"videoId": vid}})
        videos.append({"id": vid, "snippet": {"title": title, "description": video_desc(src, ref), "publishedAt": "2026-10-02T15:00:09Z"},
                       "contentDetails": {"duration": "PT1H5M"}, "status": {"privacyStatus": "public", "embeddable": True}})
    return playlist, items, videos


class Parsing(unittest.TestCase):
    def test_playlist_description(self):
        about, acts = S.parse_playlist_description(PL_DESC)
        self.assertEqual(about, ["Sutskever 30 explica em português os trabalhos da lista.", "Cada vídeo mostra o raciocínio completo."])
        self.assertEqual([a["nome"] for a in acts], ["I. Como uma rede aprende a ver", "Final. O que é inteligência"])
        self.assertEqual(acts[0]["aulas"], [{"n": 1, "nome_curto": "CS231n", "ano": 2015}, {"n": 2, "nome_curto": "AlexNet", "ano": 2012}])
        self.assertEqual(acts[1]["aulas"], [{"n": 3, "nome_curto": "Superinteligência", "ano": 2008}])

    def test_playlist_without_acts(self):
        with self.assertRaises(S.SnapshotError):
            S.parse_playlist_description("Só texto.\n\nSem lista.")

    def test_video_description_cuts_series_footer_and_hashtags(self):
        d = S.parse_video_description(video_desc("Artigo no arXiv: https://arxiv.org/abs/1706.03762", 'A, B. "T". 2017. arXiv:1706.03762.'))
        self.assertEqual(d["abertura"], ["Primeiro parágrafo da aula, com o contexto.", "Segunda linha da abertura."])
        self.assertEqual(d["topicos"], ["Tópico um", "Tópico dois"])
        self.assertEqual(d["capitulos"], [{"t": 0, "rotulo": "00:00", "nome": "Abertura"},
                                          {"t": 129, "rotulo": "02:09", "nome": "Como a série funciona"},
                                          {"t": 3723, "rotulo": "1:02:03", "nome": "Para levar"}])
        blob = json.dumps(d, ensure_ascii=False)
        for gone in ("Sutskever 30 ·", "#CS231n", "Próximo episódio", "Autor: guifav.dev"):
            self.assertNotIn(gone, blob)
        # O rodapé encerra a leitura: um horário dentro dele não vira capítulo.
        d2 = S.parse_video_description(video_desc("Fonte original: https://x.org/a.pdf", 'A. "T". 2017. V.')
                                       .replace("Próximo episódio: #02 AlexNet", "03:00 Próximo episódio"))
        self.assertEqual([c["t"] for c in d2["capitulos"]], [0, 129, 3723])
        self.assertEqual(d["material"], {"tipo": "pdf", "url": "https://arxiv.org/pdf/1706.03762", "host": "arxiv.org", "arxiv": "1706.03762"})

    def test_video_description_requirements(self):
        ok = video_desc("Fonte original: https://x.org/a.pdf", 'A. "T". 2017. V.')
        cases = {
            "sem abertura": ok.split("\n", 3)[3],
            "sem tópicos": ok.replace("• Tópico um\n• Tópico dois\n", ""),
            "sem capítulos": ok.replace("00:00 Abertura\n02:09 Como a série funciona\n1:02:03 Para levar\n", ""),
            "capítulo sem 00:00": ok.replace("00:00 Abertura\n", ""),
            "capítulos fora de ordem": ok.replace("02:09 Como", "1:05:00 Como"),
            "capítulo repetido": ok.replace("02:09 Como", "00:00 Como"),
            "sem fonte": ok.replace("Fonte original: https://x.org/a.pdf\n", ""),
            "sem referência": ok.replace('Referência: A. "T". 2017. V.\n', ""),
            "segundos impossíveis": ok.replace("02:09 Como", "00:99 Como"),
            "minutos impossíveis": ok.replace("1:02:03 Para", "1:62:03 Para"),
            "segundos impossíveis com hora": ok.replace("1:02:03 Para", "1:02:63 Para"),
            "minutos sem hora acima de 59": ok.replace("1:02:03 Para", "75:00 Para"),
            "linha estranha nos capítulos": ok.replace("02:09 Como a série funciona\n", "02:09 Como a série funciona\nVeja também o post\n"),
            "tópico com outro marcador": ok.replace("• Tópico dois\n", "• Tópico dois\n- Tópico novo em outro formato\n"),
            "tópico vazio": ok.replace("• Tópico dois\n", "• Tópico dois\n•   \n"),
            "seção nova antes dos capítulos": ok.replace("Capítulos:\n", "Leituras extras:\nCapítulos:\n"),
            "linha solta depois da referência": ok.replace('Referência: A. "T". 2017. V.\n', 'Referência: A. "T". 2017. V.\nCódigo: github.com/x\n'),
            "fonte repetida": ok.replace("Fonte original: https://x.org/a.pdf\n",
                                         "Fonte original: https://x.org/a.pdf\nArtigo no arXiv: https://arxiv.org/abs/1706.03762\n"),
            "referência repetida": ok.replace('Referência: A. "T". 2017. V.\n',
                                              'Referência: A. "T". 2017. V.\nReferência: B. "U". 2018. W.\n'),
        }
        for name, desc in cases.items():
            with self.subTest(name), self.assertRaises(S.SnapshotError):
                S.parse_video_description(desc)

    def test_reference(self):
        self.assertEqual(S.parse_reference('Xi Chen, Diederik Kingma, Tim Salimans et al.. "Variational Lossy Autoencoder". 2016. arXiv:1611.02731.'),
                         {"autores": "Xi Chen, Diederik Kingma, Tim Salimans et al.", "titulo": "Variational Lossy Autoencoder",
                          "ano": 2016, "veiculo": "arXiv:1611.02731"})
        self.assertEqual(S.parse_reference('Fei-Fei Li et al. (Stanford). "CS231n". 2015. Notas do curso CS231n (Stanford).')["autores"],
                         "Fei-Fei Li et al. (Stanford)")
        self.assertEqual(S.parse_reference('Shane Legg. "Machine Super Intelligence". 2008. Tese (USI, 2008).'),
                         {"autores": "Shane Legg", "titulo": "Machine Super Intelligence", "ano": 2008, "veiculo": "Tese (USI, 2008)"})
        self.assertEqual(S.parse_reference('Scott Aaronson. "The First Law". 2011.')["veiculo"], "")
        # "et al." com um ponto só antes do título: o ponto é da abreviação e fica.
        self.assertEqual(S.parse_reference('Ashish Vaswani et al. "Attention Is All You Need". 2017. arXiv:1706.03762.')["autores"],
                         "Ashish Vaswani et al.")
        with self.assertRaises(S.SnapshotError):
            S.parse_reference("Sem aspas nem ano")

    def test_material_link_needs_host_and_no_spaces(self):
        for url in ("https://", "https:///a.pdf", "https://x.org/a b.pdf", "http://x.org/a.pdf"):
            with self.subTest(url), self.assertRaises(S.SnapshotError):
                S.material_for(url)

    def test_playlist_description_requirements(self):
        about, acts = S.parse_playlist_description(PL_DESC)
        self.assertTrue(about and acts)
        # Parágrafo colado no primeiro ato, sem linha em branco: entra na abertura em vez de sumir.
        colado = PL_DESC.replace("Os episódios, em dois atos:\n\n", "Último parágrafo da abertura.\n")
        self.assertEqual(S.parse_playlist_description(colado)[0][-1], "Último parágrafo da abertura.")
        first_act = next(l for l in PL_DESC.splitlines() if S.ACT_RE.match(l.strip()))
        first_ep = next(l for l in PL_DESC.splitlines() if S.EPISODE_LINE_RE.match(l.strip()))
        final = "Final. O que é inteligência\n"
        cases = {
            "sem abertura": (PL_DESC[PL_DESC.index(first_act):], "sem parágrafo de abertura"),
            "episódio repetido em outro ato": (PL_DESC.replace(final, final + first_ep + "\n"), "listado duas vezes"),
            "ato vazio": (PL_DESC.replace(final, "IX. Ato sem episódios\n\n" + final), "ato sem episódios"),
            # Cabeçalho de ato em formato novo: vira rodapé e o episódio seguinte acusa, em vez de cair no ato anterior.
            "cabeçalho de ato em formato novo": (PL_DESC.replace(final, "Ato final: O que é inteligência\n"),
                                                 "depois do fim da lista"),
            "linha solta dentro de um ato": (PL_DESC.replace("02 AlexNet (2012)\n", "02 AlexNet (2012)\nbônus\n"),
                                             "fora do formato dentro da lista"),
            "ato depois do rodapé": (PL_DESC + "\nIX. Extra\n", "depois do fim da lista"),
        }
        for name, (desc, reason) in cases.items():
            with self.subTest(name), self.assertRaisesRegex(S.SnapshotError, re.escape(reason)):
                S.parse_playlist_description(desc)

    def test_material(self):
        self.assertEqual(S.material_for("https://arxiv.org/abs/math/0406077"),
                         {"tipo": "pdf", "url": "https://arxiv.org/pdf/math/0406077", "host": "arxiv.org", "arxiv": "math/0406077"})
        nips = "https://papers.nips.cc/paper/4824-imagenet-classification-with-deep-convolutional-neural-networks"
        self.assertEqual(S.material_for(nips)["url"], S.MATERIAL_PDF[nips])
        self.assertEqual(S.material_for(nips)["tipo"], "pdf")
        self.assertEqual(S.material_for("https://www.lirmm.fr/~ashen/kolmbook-eng-scan.pdf"),
                         {"tipo": "pdf", "url": "https://www.lirmm.fr/~ashen/kolmbook-eng-scan.pdf", "host": "www.lirmm.fr"})
        self.assertEqual(S.material_for("https://scottaaronson.blog/?p=762"),
                         {"tipo": "web", "url": "https://scottaaronson.blog/?p=762", "host": "scottaaronson.blog"})
        self.assertEqual(S.material_for("https://karpathy.github.io/2015/05/21/rnn-effectiveness/")["tipo"], "web")
        for bad in ("http://arxiv.org/abs/1706.03762", "javascript:alert(1)", "ftp://x/a.pdf"):
            with self.subTest(bad), self.assertRaises(S.SnapshotError):
                S.material_for(bad)
        # abs com versão ou sufixo não casa com o padrão do arXiv e vira página web, nunca um PDF inventado
        self.assertEqual(S.material_for("https://arxiv.org/abs/1706.03762v7")["tipo"], "web")

    def test_duration(self):
        self.assertEqual(S.duration_seconds("PT43M8S"), 2588)
        self.assertEqual(S.duration_seconds("PT1H5M"), 3900)
        self.assertEqual(S.duration_seconds("PT1H2M"), 3720)
        self.assertEqual(S.duration_seconds("PT59S"), 59)
        for bad in ("PT", "", "43:08", "P1D"):
            with self.subTest(bad), self.assertRaises(S.SnapshotError):
                S.duration_seconds(bad)

    def test_slugify(self):
        self.assertEqual(S.slugify("Convoluções dilatadas"), "convolucoes-dilatadas")
        self.assertEqual(S.slugify("Busca densa (DPR)"), "busca-densa-dpr")


class Build(unittest.TestCase):
    def test_snapshot(self):
        snap = S.build_snapshot(*fixture())
        self.assertEqual(snap["playlist_id"], "PLtest")
        self.assertEqual(snap["atos"], [{"nome": "I. Como uma rede aprende a ver", "aulas": [1, 2]},
                                        {"nome": "Final. O que é inteligência", "aulas": [3]}])
        a1, a2, a3 = snap["aulas"]
        self.assertEqual((a1["n"], a1["slug"], a1["titulo"], a1["nome_curto"], a1["ano"], a1["duracao_s"], a1["publicado_em"]),
                         (1, "01-cs231n", "CS231n: como uma rede aprende a ver", "CS231n", 2015, 3900, "2026-10-02T15:00:09Z"))
        self.assertEqual(a1["material"]["tipo"], "web")
        self.assertEqual(a2["material"]["url"], S.MATERIAL_PDF[a2["fonte"]])
        self.assertEqual(a3["slug"], "03-superinteligencia")
        self.assertEqual(a3["ato"], "Final. O que é inteligência")

    def test_order_follows_episode_number_not_playlist_position(self):
        pl, items, videos = fixture()
        snap = S.build_snapshot(pl, list(reversed(items)), videos)
        self.assertEqual([a["n"] for a in snap["aulas"]], [1, 2, 3])

    def test_rejections(self):
        def mutate(fn):
            pl, items, videos = copy.deepcopy(fixture())
            fn(pl, items, videos)
            return pl, items, videos
        cases = {
            "privado": (lambda pl, it, v: v[0]["status"].update(privacyStatus="unlisted"), "não é público e incorporável"),
            "não incorporável": (lambda pl, it, v: v[0]["status"].update(embeddable=False), "não é público e incorporável"),
            "sem dados do vídeo": (lambda pl, it, v: v.pop(0), "vídeo da playlist sem dados"),
            "título fora do formato": (lambda pl, it, v: v[0]["snippet"].update(title="CS231n sem número"), "título fora do formato"),
            "episódio repetido": (lambda pl, it, v: v[1]["snippet"].update(title="AlexNet | Sutskever 30 #01"), "episódio 1 repetido"),
            "episódio fora dos atos": (lambda pl, it, v: v[2]["snippet"].update(title="X | Sutskever 30 #09"), "episódio 9 fora da lista dos atos"),
            "falta episódio": (lambda pl, it, v: (it.pop(), v.pop()), "não batem com a lista dos atos"),
            "ano da referência diferente": (lambda pl, it, v: v[0]["snippet"].update(
                description=video_desc("Fonte original: https://cs231n.github.io/", 'F. "C". 2016. N.')), "ano da referência 2016"),
            "descrição quebrada": (lambda pl, it, v: v[1]["snippet"].update(description="sem nada"), "episódio 2: "),
            # Último capítulo em 1:02:03 (3723 s): vídeo de 1:02:03 exatos ou menos não tem esse capítulo.
            "capítulo depois do fim do vídeo": (lambda pl, it, v: v[0]["contentDetails"].update(duration="PT1H2M3S"),
                                                "depois do fim do vídeo"),
        }
        for name, (fn, reason) in cases.items():
            with self.subTest(name), self.assertRaisesRegex(S.SnapshotError, re.escape(reason)):
                S.build_snapshot(*mutate(fn))


    def test_error_names_the_episode(self):
        pl, items, videos = fixture()
        videos[1]["snippet"]["description"] = "sem nada"
        with self.assertRaises(S.SnapshotError) as cm:
            S.build_snapshot(pl, items, videos)
        self.assertIn("episódio 2", str(cm.exception))

    def test_serialize_is_stable(self):
        snap = S.build_snapshot(*fixture())
        text = S.serialize(snap)
        self.assertEqual(text, S.serialize(json.loads(text)))
        self.assertTrue(text.endswith("\n"))
        self.assertIn("Superinteligência", text, "UTF-8 sem escapar acentos")


class Main(unittest.TestCase):
    def run_main(self, out: Path, fetched=None, raises=None):
        def fake_fetch(_tok):
            if raises:
                raise raises
            return fetched or fixture()
        with mock.patch.object(S, "_token", return_value="tok"), mock.patch.object(S, "fetch", side_effect=fake_fetch), \
                mock.patch("sys.stdout"), mock.patch("sys.stderr"):
            return S.main(["--token", "/dev/null", "--out", str(out)])

    def test_writes_then_no_change(self):
        with tempfile.TemporaryDirectory() as d:
            out = Path(d) / "dados" / "s.json"
            self.assertEqual(self.run_main(out), 0)
            first = out.read_text(encoding="utf-8")
            self.assertEqual(json.loads(first)["playlist_id"], "PLtest")
            mtime = out.stat().st_mtime_ns
            self.assertEqual(self.run_main(out), 0)
            self.assertEqual(out.stat().st_mtime_ns, mtime, "sem mudança não regrava")

    def test_invalid_data_keeps_old_file(self):
        with tempfile.TemporaryDirectory() as d:
            out = Path(d) / "s.json"
            out.write_text("antigo\n", encoding="utf-8")
            self.assertEqual(self.run_main(out, raises=S.SnapshotError("quebrado")), 1)
            self.assertEqual(out.read_text(encoding="utf-8"), "antigo\n")

    def test_default_out_is_repo_dados(self):
        self.assertEqual(S.SNAPSHOT.relative_to(Path(S.__file__).resolve().parent.parent).as_posix(), "dados/sutskever-30.json")


if __name__ == "__main__":
    unittest.main()
