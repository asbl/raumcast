import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  RoomMap, loadRoomMap, loadRoomMapFrom, resolveConfigPath, defaultConfigPath,
  validateRoomMapConfig, roomLabel, roomPrefix,
} from '../engine/room-map.js';

async function tempDir(t: { after: (fn: () => Promise<void>) => void }) {
  const dir = await mkdtemp(join(tmpdir(), 'raumcast-map-'));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  return dir;
}

const ANDERE_SCHULE = `
version: 1
empfaenger:
  name_muster: '^SCHULE-(?<code>.+)$'
  namens_praefix_entfernen: '^Zimmer\\s+'
code:
  muster: '^(?<bereich>[A-Za-z]*)\\s*[- ]?(?<nummer>\\d+[A-Za-z]?)$'
bereiche:
  '': H
  N: N
  S: S
anzeige:
  label: 'Zimmer {bereich}{nummer}'
`;

test('Standardkonfiguration wird aus config/raeume.yaml geladen und bildet CWS-Namen ab', async () => {
  const path = defaultConfigPath();
  assert.match(path, /config[/\\]raeume\.yaml$/);
  const map = await loadRoomMap(path);
  assert.equal(roomLabel('CWSR208PCWB', map), 'Raum A208');
  assert.equal(roomLabel('CWSD32PCWB', map), 'Raum D32');
  assert.equal(roomLabel('CWSRD01PCWB', map), 'Raum D01');
  assert.equal(roomLabel('CWSRE01PCWB', map), 'Raum E01');
  assert.equal(roomLabel('CWSRA01PCWB', map), 'Raum A01');
  assert.equal(roomLabel('CWSRG01PCWB', map), 'Raum G01');
  assert.equal(roomLabel('208', map), 'Raum A208');
  assert.equal(roomLabel('Raum e02', map), 'Raum E02');
  assert.equal(roomLabel('Beamer Aula', map), 'Beamer Aula');
  assert.equal(roomPrefix('CWSG01PCWB', map), 'G');
  assert.equal(roomPrefix('Beamer Aula', map), '');
});

test('andere Schule: eigene Zuordnungsdatei per --config und RAUMCAST_CONFIG', async t => {
  const dir = await tempDir(t);
  const file = join(dir, 'andere-schule.yaml');
  await writeFile(file, ANDERE_SCHULE);
  const map = await loadRoomMap(file);
  assert.equal(map.label('SCHULE-N12'), 'Zimmer N12');
  assert.equal(map.label('SCHULE-205'), 'Zimmer H205');
  assert.equal(map.label('Zimmer s03'), 'Zimmer S03');
  assert.equal(map.label('Beamer'), 'Beamer');
  assert.equal(map.prefix('SCHULE-S07'), 'S');
  // --config und RAUMCAST_CONFIG lösen dieselbe Datei auf.
  assert.equal(resolveConfigPath(['--config', file], {}), file);
  assert.equal(resolveConfigPath(['--config=' + file], {}), file);
  assert.equal(resolveConfigPath([], { RAUMCAST_CONFIG: file }), file);
  const fromArgs = await loadRoomMapFrom(['--config', file], {});
  assert.equal(fromArgs.label('SCHULE-N12'), 'Zimmer N12');
});

test('ungültige Zuordnungsdateien werden mit klarer Meldung abgelehnt', async t => {
  const dir = await tempDir(t);
  const cases: [string, string][] = [
    ['version: 2\n', 'version muss 1 sein'],
    ['version: 1\nfoo: 1\n', 'Unbekannte Schlüssel'],
    ['version: 1\nempfaenger:\n  name_muster: \'(?<code>.*\'\n  namens_praefix_entfernen: x\ncode:\n  muster: \'(?<bereich>.*)(?<nummer>.*)\'\nbereiche:\n  \'\': A\nanzeige:\n  label: x\n', 'kein gültiges RegExp'],
    ['version: 1\nempfaenger:\n  name_muster: \'^X(?<code>.*)$\'\n  namens_praefix_entfernen: x\ncode:\n  muster: \'^(?<bereich>[a-z]*)(?<nummer>\\d+)$\'\nbereiche: []\nanzeige:\n  label: x\n', 'bereiche muss ein Objekt sein'],
  ];
  for (const [content, needle] of cases) {
    const file = join(dir, `bad-${Math.random().toString(36).slice(2)}.yaml`);
    await writeFile(file, content);
    await assert.rejects(loadRoomMap(file), (error: Error) => {
      assert.match(error.message, new RegExp(needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
      assert.match(error.message, /Raumkonfiguration/);
      return true;
    });
  }
  await assert.rejects(loadRoomMap(join(dir, 'fehlt.yaml')), /nicht lesbar/);
});

test('ReDoS-Schutz: verschachtelte Quantoren werden abgelehnt, lange Namen begrenzt', async t => {
  const dir = await tempDir(t);
  const file = join(dir, 'boesartig.yaml');
  await writeFile(file, [
    'version: 1',
    'empfaenger:',
    "  name_muster: '^SCHULE-(?<code>.+)$'",
    "  namens_praefix_entfernen: '^Zimmer\\s+'",
    'code:',
    "  muster: '^(?<bereich>(a+)+$)(?<nummer>x)$'",
    'bereiche:',
    "  '': H",
    'anzeige:',
    "  label: 'Zimmer {bereich}{nummer}'",
    '',
  ].join('\n'));
  await assert.rejects(loadRoomMap(file), /verschachtelte Quantoren/);
  // Selbst mit harmlosem Muster hängt ein überlanger Name nicht: Länge ist begrenzt.
  const map = await loadRoomMap(defaultConfigPath());
  const start = Date.now();
  map.parts('a'.repeat(100_000));
  assert.ok(Date.now() - start < 1000);
  // Die Standardkonfiguration selbst enthält keine verschachtelte Quantoren.
  const { hasNestedQuantifier } = await import('../engine/room-map.js');
  assert.equal(hasNestedQuantifier('^CWS(?<code>.+?)(?:P?CWB)$'), false);
  assert.equal(hasNestedQuantifier('^(?<bereich>[A-Za-z]*)\\s*[- ]?(?<nummer>\\d+[A-Za-z]?)$'), false);
  assert.equal(hasNestedQuantifier('^(?<bereich>(a+)+$)(?<nummer>x)$'), true);
  assert.equal(hasNestedQuantifier('(?:P?CWB)+'), true);   // (a?)+-Klasse
  assert.equal(hasNestedQuantifier('^(?:AB)+$'), false);     // keine innere Quantor
});

test('Validierung prüft benannte Gruppen', () => {
  assert.throws(() => validateRoomMapConfig({
    version: 1,
    empfaenger: { name_muster: '^X(.*)$', namens_praefix_entfernen: 'x' },
    code: { muster: '^(?<bereich>[a-z]*)(?<nummer>\\d+)$' },
    bereiche: { '': 'A' }, anzeige: { label: 'Raum {bereich}{nummer}' },
  }, 'test'), /name_muster braucht die benannte Gruppe/);
  assert.throws(() => validateRoomMapConfig({
    version: 1,
    empfaenger: { name_muster: '^X(?<code>.*)$', namens_praefix_entfernen: 'x' },
    code: { muster: '^(?<bereich>[a-z]*)$' },
    bereiche: { '': 'A' }, anzeige: { label: 'Raum' },
  }, 'test'), /code\.muster braucht die benannte Gruppe/);
});

test('RoomMap bildet alte Erkennungsregeln exakt ab', async () => {
  const map = await loadRoomMap(defaultConfigPath());
  for (const [name, expected] of [
    ['CWSG01PCWB', 'G'], ['CWSE01PCWB', 'E'], ['CWSD32PCWB', 'D'], ['G01', 'G'],
    ['Raum e02', 'E'], ['Raum 208', 'A'], ['208', 'A'], ['CWS208PCWB', 'A'], ['Beamer Aula', ''],
  ] as const) {
    assert.equal(roomPrefix(name, map), expected, name);
  }
  for (const suffix of ['CWB', 'PCWB']) {
    assert.equal(roomLabel(`CWSD12${suffix}`, map), 'Raum D12');
    assert.equal(roomLabel(`CWSRD12${suffix}`, map), 'Raum D12');
    assert.equal(roomLabel(`CWSRG01${suffix}`, map), 'Raum G01');
    assert.equal(roomLabel(`CWSR208${suffix}`, map), 'Raum A208');
  }
  assert.ok(map instanceof RoomMap);
});
