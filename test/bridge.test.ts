import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

// End-to-End-Test der einbettbaren Engine (engine/bridge.ts) im Demo-Modus:
// JSON-Zeilen auf stdin, Antworten und Ereignisse auf stdout.

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const tsx = join(root, 'node_modules', 'tsx', 'dist', 'cli.mjs');
const bridge = join(root, 'engine', 'bridge.ts');

type Reply = { id: number | null; ok: boolean; result?: unknown; error?: string };
type Event = { event: string; data: unknown };

class Bridge {
  private child: ChildProcess;
  private nextId = 0;
  private pending = new Map<number, { resolve: (r: Reply) => void; reject: (e: Error) => void }>();
  private events: Event[] = [];
  private buffer = '';
  constructor(args: string[]) {
    this.child = spawn(process.execPath, [tsx, bridge, ...args], { stdio: ['pipe', 'pipe', 'pipe'] });
    this.child.stdout!.setEncoding('utf8');
    this.child.stdout!.on('data', (chunk: string) => {
      this.buffer += chunk;
      let index: number;
      while ((index = this.buffer.indexOf('\n')) >= 0) {
        const line = this.buffer.slice(0, index).trim();
        this.buffer = this.buffer.slice(index + 1);
        if (!line) continue;
        const message = JSON.parse(line) as Reply & Event;
        if (typeof message.id === 'number') {
          const entry = this.pending.get(message.id);
          if (entry) { this.pending.delete(message.id); entry.resolve(message); }
        } else if (message.event) {
          this.events.push(message);
        }
      }
    });
    this.child.stderr!.setEncoding('utf8');
  }
  call(method: string, params: Record<string, unknown> = {}, timeout = 15_000): Promise<Reply> {
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`Zeitlimit bei ${method}`)); }, timeout);
      this.pending.set(id, { resolve: (r) => { clearTimeout(timer); resolve(r); }, reject });
      this.child.stdin!.write(`${JSON.stringify({ id, method, params })}\n`);
    });
  }
  async waitEvent(name: string, timeout = 15_000): Promise<Event> {
    const deadline = Date.now() + timeout;
    for (;;) {
      const found = this.events.find(e => e.event === name);
      if (found) return found;
      if (Date.now() > deadline) throw new Error(`Kein Ereignis ${name}`);
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  }
  async close() {
    this.child.stdin!.end();
    await new Promise(resolve => { this.child.once('exit', resolve); setTimeout(resolve, 10_000); });
  }
}

test('Bridge antwortet auf ping/config/snapshot und startet im Demo eine Übertragung', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'raumcast-bridge-'));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const bridge = new Bridge(['--demo', '--data-dir', join(dir, 'data')]);
  t.after(async () => { await bridge.close(); });

  const ready = await bridge.waitEvent('ready');
  assert.equal((ready.data as { demo: boolean }).demo, true);

  const ping = await bridge.call('ping');
  assert.equal(ping.ok, true);
  assert.equal((ping.result as { pong: boolean }).pong, true);

  const config = await bridge.call('config');
  assert.equal(config.ok, true);
  assert.match((config.result as { path: string }).path, /raeume\.yaml$/);
  assert.equal((config.result as { bereiche: Record<string, string> }).bereiche.RD, 'D');

  const snapshot = await bridge.call('snapshot') as Reply & { result: { rooms: { name: string; label: string; prefix: string }[] } };
  assert.equal(snapshot.ok, true);
  const raum = snapshot.result.rooms.find(r => r.name === 'CWSR208PCWB');
  assert.equal(raum?.label, 'Raum A208');
  assert.equal(raum?.prefix, 'A');

  const start = await bridge.call('start', { name: 'CWSR208PCWB', mode: 'desktop' });
  assert.equal(start.ok, true, start.error);
  const active = (start.result as { owned: string; phase: string }).owned;
  assert.equal(active, 'CWSR208PCWB');
  const state = await bridge.waitEvent('state');
  assert.ok(state);

  const stop = await bridge.call('stop');
  assert.equal(stop.ok, true, stop.error);
  assert.equal((stop.result as { owned: string | null }).owned, null);

  const unbekannt = await bridge.call('gibt-es-nicht');
  assert.equal(unbekannt.ok, false);
  assert.match(unbekannt.error ?? '', /Unbekannte Methode/);
});
