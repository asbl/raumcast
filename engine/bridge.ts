// Raumcast-Engine als einbettbarer Dienst (ohne Desktop-Oberfläche).
//
// Aufruf:  node dist/engine/bridge.js [--config <raeume.yaml>] [--data-dir <dir>] [--demo]
//          (Entwicklung: npm run bridge -- [--config …] [--demo])
//
// Protokoll: eine JSON-Zeile je Anfrage auf stdin, eine JSON-Zeile je Antwort/Ereignis
// auf stdout; Diagnose geht nach stderr.
//   Anfrage:  {"id": 1, "method": "snapshot", "params": {…}}
//   Antwort:  {"id": 1, "ok": true, "result": …}  bzw.  {"id": 1, "ok": false, "error": "…"}
//   Ereignis: {"event": "state", "data": {…Snapshot…}}
// Methoden: ping, config, initialize, snapshot, start {name, mode?}, stop, refresh,
//           recover, preference {name, favorite?, alias?}, dispose
import { createInterface } from 'node:readline';
import { mkdir } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';
import { CastController, type CastTransport } from './controller.js';
import { ChromiumCastTransport } from './cast-support.js';
import { DemoTransport } from './demo.js';
import { PreferenceStore, dataDirectory } from './storage.js';
import { loadRoomMap, resolveConfigPath, packageRoot, type RoomMap } from './room-map.js';
import { findBrowser, browserGraphicsArgs } from './browser.js';

function argValue(args: readonly string[], name: string): string | undefined {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === name) return args[i + 1];
    if (args[i].startsWith(`${name}=`)) return args[i].slice(name.length + 1);
  }
  return undefined;
}

function send(message: Record<string, unknown>): void {
  try {
    process.stdout.write(`${JSON.stringify(message)}\n`);
  } catch {
    // stdout geschlossen (Einbetter ist weg): Ereignisse dürfen den Prozess nicht abstürzen lassen.
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const demo = args.includes('--demo');
  const configPath = resolveConfigPath(args, process.env);
  const map: RoomMap = await loadRoomMap(configPath);
  const dataDir = argValue(args, '--data-dir') ?? process.env.RAUMCAST_DATA_DIR ?? join(dataDirectory(), 'engine');
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const store = new PreferenceStore(join(dataDir, 'rooms.json'));
  await store.load();
  const log = (message: string) => { process.stderr.write(`${new Date().toISOString()} ${message}\n`); };
  let browser: Awaited<ReturnType<typeof puppeteer.launch>> | undefined;
  let transport: CastTransport;
  if (demo) {
    transport = new DemoTransport();
  } else {
    browser = await puppeteer.launch({
      executablePath: await findBrowser(), headless: false, pipe: true,
      userDataDir: join(dataDir, 'browser-profile'), defaultViewport: null,
      ignoreDefaultArgs: true, protocolTimeout: 120_000,
      env: { ...process.env, CHROME_DESKTOP: 'raumcast.desktop' },
      args: ['--remote-debugging-pipe', '--no-first-run', '--no-default-browser-check', ...browserGraphicsArgs(),
        '--window-size=480,320', `--user-data-dir=${join(dataDir, 'browser-profile')}`, '--class=Raumcast'],
    });
    const page = (await browser.pages())[0] ?? await browser.newPage();
    const cdp = await page.createCDPSession();
    transport = new ChromiumCastTransport(browser, cdp, log);
  }
  const controller = new CastController(transport, store, map);
  let closing = false;
  const emitState = () => { if (!closing) send({ event: 'state', data: controller.snapshot() }); };
  transport.on('Cast.sinksUpdated', emitState);
  transport.on('Raumcast.audioState', emitState);
  transport.on('Cast.issueUpdated', emitState);
  await controller.initialize();
  log(`Bridge bereit (${demo ? 'demo' : 'live'}); Konfiguration: ${configPath}; Daten: ${dataDir}`);

  const version = (JSON.parse(readFileSync(join(packageRoot(dirname(fileURLToPath(import.meta.url))), 'package.json'), 'utf8')) as { version: string }).version;
  const methods: Record<string, (params: Record<string, unknown>) => Promise<unknown>> = {
    ping: async () => ({ pong: true, version, demo }),
    config: async () => ({ path: configPath, bereiche: map.config.bereiche, label: map.config.anzeige.label, version: map.config.version }),
    initialize: async () => { await controller.initialize(); emitState(); return controller.snapshot(); },
    snapshot: async () => controller.snapshot(),
    start: async (p) => {
      const name = String(p.name ?? '');
      const mode = p.mode === 'desktop' || p.mode === 'audio' || p.mode === 'auto' ? p.mode : 'auto';
      await controller.start(name, mode);
      emitState();
      return controller.snapshot();
    },
    stop: async () => { await controller.stop(); emitState(); return controller.snapshot(); },
    refresh: async () => { await controller.refresh(); emitState(); return controller.snapshot(); },
    recover: async () => { await controller.recover(); emitState(); return controller.snapshot(); },
    preference: async (p) => {
      await controller.preference(String(p.name ?? ''), {
        ...(p.alias !== undefined ? { alias: String(p.alias) } : {}),
        ...(p.favorite !== undefined ? { favorite: Boolean(p.favorite) } : {}),
      });
      emitState();
      return controller.snapshot();
    },
    dispose: async () => { await shutdown(); return { ok: true }; },
  };
  async function shutdown(): Promise<void> {
    if (closing) return;
    closing = true;
    controller.dispose();
    try { await store.flush(); } catch {}
    await browser?.close().catch(() => {});
  }

  const rl = createInterface({ input: process.stdin, terminal: false });
  rl.on('line', (line) => {
    void (async () => {
      let request: { id?: unknown; method?: unknown; params?: unknown };
      try { request = JSON.parse(line); } catch { send({ id: null, ok: false, error: 'Anfrage ist kein JSON.' }); return; }
      const id = typeof request.id === 'number' ? request.id : null;
      const method = typeof request.method === 'string' ? request.method : '';
      const fn = methods[method];
      try {
        if (!fn) throw new Error(`Unbekannte Methode: ${method || '(fehlt)'}`);
        const result = await fn((request.params ?? {}) as Record<string, unknown>);
        send({ id, ok: true, result });
      } catch (error) {
        send({ id, ok: false, error: error instanceof Error ? error.message : String(error) });
      }
    })();
  });
  rl.on('close', () => { void shutdown().finally(() => process.exit(0)); });
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => { void shutdown().finally(() => process.exit(0)); });
  }
  send({ event: 'ready', data: { version, demo, config: configPath } });
}

main().catch(async error => {
  process.stderr.write(`Raumcast-Bridge: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
