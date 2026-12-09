import { test } from 'node:test';
import assert from 'node:assert';
import { parseEpisodesJs, parseEpsJeton, parseLienResponse } from './animesama';

test('parseEpisodesJs : une URL par tableau-lecteur pour l\'épisode demandé (index)', () => {
  const js = `var eps1 = [\n'https://a.net/e/1a',\n'https://a.net/e/2a',\n];\nvar eps2 = [\n'https://video.sibnet.ru/1b',\n'https://video.sibnet.ru/2b',\n];`;
  assert.deepEqual(parseEpisodesJs(js, 1), ['https://a.net/e/2a', 'https://video.sibnet.ru/2b']); // épisode 2 -> index 1
  assert.deepEqual(parseEpisodesJs(js, 0), ['https://a.net/e/1a', 'https://video.sibnet.ru/1b']);
});

test('parseEpisodesJs : préfixe protocol-relative // -> https, index hors borne ignoré', () => {
  const js = `var epsA = [\n'//cdn.host/x',\n];`;
  assert.deepEqual(parseEpisodesJs(js, 0), ['https://cdn.host/x']);
  assert.deepEqual(parseEpisodesJs(js, 5), []); // épisode inexistant
});

test('parseEpisodesJs : format lien:ID (scripts inline de la page de saison)', () => {
  const html = `<script>var epsJeton = "3086.1796925600.5df0a6bcc27ab69d6825b762";</script>
<script data-source="bdd">var eps1 = ["lien:109343","lien:109345","lien:109347"];
var eps2 = ["lien:287953","lien:287956","lien:287957"];</script>`;
  assert.deepEqual(parseEpisodesJs(html, 0), ['lien:109343', 'lien:287953']);
  assert.deepEqual(parseEpisodesJs(html, 2), ['lien:109347', 'lien:287957']);
  assert.deepEqual(parseEpisodesJs(html, 3), []);
  assert.equal(parseEpsJeton(html), '3086.1796925600.5df0a6bcc27ab69d6825b762');
});

test('parseEpisodesJs : lecteurs mixtes lien:ID + URL directe', () => {
  const js = `var eps1 = ["lien:1","lien:2"];\nvar eps2 = ['https://video.sibnet.ru/1b','https://video.sibnet.ru/2b'];`;
  assert.deepEqual(parseEpisodesJs(js, 1), ['lien:2', 'https://video.sibnet.ru/2b']);
});

test('parseEpsJeton : absent -> null', () => {
  assert.equal(parseEpsJeton('<html>var eps1 = [];</html>'), null);
});

test('parseLienResponse : JSON, texte brut, erreur de jeton', () => {
  assert.deepEqual(parseLienResponse('{"url":"https:\\/\\/video.sibnet.ru\\/shell.php?videoid=1"}'), { url: 'https://video.sibnet.ru/shell.php?videoid=1' });
  assert.deepEqual(parseLienResponse('"//cdn.host/x"'), { url: 'https://cdn.host/x' });
  assert.deepEqual(parseLienResponse(' https://uqload.vc/embed-xxx.html\n'), { url: 'https://uqload.vc/embed-xxx.html' });
  assert.deepEqual(parseLienResponse('{"erreur":"jeton"}'), { url: null, error: 'jeton' });
  assert.deepEqual(parseLienResponse('<html>404</html>'), { url: null });
});
