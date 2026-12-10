import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

// Raum- und Gebäudezuordnung aus einer YAML-Datei (config/raeume.yaml). Andere
// Schulen konfigurieren Raumcast über eine eigene Datei (--config bzw. RAUMCAST_CONFIG).

export type RoomMapConfig = {
  version: 1;
  empfaenger: { name_muster: string; namens_praefix_entfernen: string };
  code: { muster: string };
  bereiche: Record<string, string>;
  anzeige: { label: string };
};

export type RoomParts = { bereich: string; nummer: string };

function compile(pattern: string, flags: string, source: string, what: string): RegExp {
  try {
    return new RegExp(pattern, flags);
  } catch (error) {
    throw new Error(`Raumkonfiguration ${source}: ${what} ist kein gültiges RegExp (${pattern}): ${error instanceof Error ? error.message : String(error)}`);
  }
}

// Empfängernamen aus der Discovery sind kurz; längere Eingaben werden vor dem Match abgeschnitten.
const MAX_NAME_LENGTH = 128;

/** Heuristik gegen katastrophales Backtracking: Gruppe mit innenliegendem Quantor, die selbst quantifiziert wird. */
export function hasNestedQuantifier(pattern: string): boolean {
  const stack: boolean[] = []; // pro offener Gruppe: gab es innen einen Quantor?
  let inClass = false;
  const quantifier = (ch: string | undefined) => ch !== undefined && (ch === '+' || ch === '*' || ch === '?' || ch === '{');
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '\\') { i++; continue; }
    if (inClass) { if (ch === ']') inClass = false; continue; }
    if (ch === '[') { inClass = true; continue; }
    if (ch === '(') {
      // Gruppenkopf (?: (?= (?! (?<= (?<! (?<name>) überspringen: das '?' ist hier kein Quantor.
      let j = i + 1;
      if (pattern[j] === '?') {
        j++;
        if (pattern[j] === '<') {
          if (pattern[j + 1] === '=' || pattern[j + 1] === '!') j += 2;          // Lookbehind
          else { while (j < pattern.length && pattern[j] !== '>') j++; j++; }   // benannte Gruppe
        } else j++;                                                            // (?: (?= (?!
      }
      i = j - 1;
      stack.push(false);
      continue;
    }
    if (ch === ')') {
      const inner = stack.pop();
      if (inner === undefined) continue;
      if (inner && quantifier(pattern[i + 1])) return true;
      if (stack.length) stack[stack.length - 1] = true;
      continue;
    }
    if (quantifier(ch) && stack.length) stack[stack.length - 1] = true;
  }
  return false;
}

export function validateRoomMapConfig(value: unknown, source: string): RoomMapConfig {
  const fail = (message: string): never => { throw new Error(`Raumkonfiguration ${source}: ${message}`); };
  const record = (item: unknown, what: string): Record<string, unknown> => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) fail(`${what} muss ein Objekt sein.`);
    return item as Record<string, unknown>;
  };
  const text = (item: unknown, what: string): string => {
    if (typeof item !== 'string' || !item) fail(`${what} muss eine nicht leere Zeichenkette sein.`);
    return item as string;
  };
  const data = record(value, 'Die Datei');
  if (data.version !== 1) fail('version muss 1 sein.');
  const keys = new Set(Object.keys(data));
  for (const known of ['version', 'empfaenger', 'code', 'bereiche', 'anzeige']) keys.delete(known);
  if (keys.size) fail(`Unbekannte Schlüssel: ${[...keys].join(', ')}.`);
  const empfaenger = record(data.empfaenger, 'empfaenger');
  const ekeys = new Set(Object.keys(empfaenger));
  for (const known of ['name_muster', 'namens_praefix_entfernen']) ekeys.delete(known);
  if (ekeys.size) fail(`Unbekannte Schlüssel in empfaenger: ${[...ekeys].join(', ')}.`);
  const nameMuster = text(empfaenger.name_muster, 'empfaenger.name_muster');
  const strip = text(empfaenger.namens_praefix_entfernen, 'empfaenger.namens_praefix_entfernen');
  const code = record(data.code, 'code');
  const ckeys = new Set(Object.keys(code));
  for (const known of ['muster']) ckeys.delete(known);
  if (ckeys.size) fail(`Unbekannte Schlüssel in code: ${[...ckeys].join(', ')}.`);
  const codeMuster = text(code.muster, 'code.muster');
  for (const [pattern, what] of [[nameMuster, 'empfaenger.name_muster'], [strip, 'empfaenger.namens_praefix_entfernen'], [codeMuster, 'code.muster']] as const) {
    if (hasNestedQuantifier(pattern)) fail(`${what} enthält verschachtelte Quantoren (z. B. (a+)+) – nicht erlaubt, weil das Muster hängen bleiben kann.`);
  }
  const nameRe = compile(nameMuster, 'i', source, 'empfaenger.name_muster');
  if (!nameRe.source.includes('(?<code>')) fail('empfaenger.name_muster braucht die benannte Gruppe (?<code>…).');
  compile(strip, 'i', source, 'empfaenger.namens_praefix_entfernen');
  const codeRe = compile(codeMuster, 'i', source, 'code.muster');
  for (const group of ['bereich', 'nummer']) {
    if (!codeRe.source.includes(`(?<${group}>`)) fail(`code.muster braucht die benannte Gruppe (?<${group}>…).`);
  }
  const rawBereiche = record(data.bereiche, 'bereiche');
  const bereiche: Record<string, string> = {};
  for (const [key, item] of Object.entries(rawBereiche)) bereiche[key] = text(item, `bereiche.${key || "''"}`);
  const anzeige = record(data.anzeige, 'anzeige');
  const akeys = new Set(Object.keys(anzeige));
  for (const known of ['label']) akeys.delete(known);
  if (akeys.size) fail(`Unbekannte Schlüssel in anzeige: ${[...akeys].join(', ')}.`);
  return { version: 1, empfaenger: { name_muster: nameMuster, namens_praefix_entfernen: strip }, code: { muster: codeMuster }, bereiche, anzeige: { label: text(anzeige.label, 'anzeige.label') } };
}

export class RoomMap {
  private readonly nameRe: RegExp;
  private readonly stripRe: RegExp;
  private readonly codeRe: RegExp;
  constructor(readonly source: string, readonly config: RoomMapConfig) {
    this.nameRe = compile(config.empfaenger.name_muster, 'i', source, 'empfaenger.name_muster');
    this.stripRe = compile(config.empfaenger.namens_praefix_entfernen, 'i', source, 'empfaenger.namens_praefix_entfernen');
    this.codeRe = compile(config.code.muster, 'i', source, 'code.muster');
  }
  parts(name: string): RoomParts | null {
    const trimmed = name.trim().slice(0, MAX_NAME_LENGTH);
    const code = this.nameRe.exec(trimmed)?.groups?.code ?? trimmed.replace(this.stripRe, '');
    const match = this.codeRe.exec(code);
    if (!match?.groups) return null;
    const prefix = (match.groups.bereich ?? '').toUpperCase();
    return { bereich: this.config.bereiche[prefix] ?? prefix, nummer: (match.groups.nummer ?? '').toUpperCase() };
  }
  label(name: string): string {
    const parts = this.parts(name);
    if (!parts) return name;
    return this.config.anzeige.label.replaceAll('{bereich}', parts.bereich).replaceAll('{nummer}', parts.nummer);
  }
  prefix(name: string): string {
    return this.parts(name)?.bereich ?? '';
  }
}

/** Programmordner: erstes Verzeichnis aufwärts mit package.json (src wie dist). */
export function packageRoot(start: string): string {
  let current = start;
  for (;;) {
    if (existsSync(join(current, 'package.json'))) return current;
    const parent = dirname(current);
    if (parent === current) return start;
    current = parent;
  }
}

export const DEFAULT_CONFIG_NAME = join('config', 'raeume.yaml');

export function defaultConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(packageRoot(dirname(fileURLToPath(import.meta.url))), DEFAULT_CONFIG_NAME);
}

/** Konfigurationsdatei aus --config/--config=, RAUMCAST_CONFIG oder dem Standard. */
export function resolveConfigPath(args: readonly string[], env: NodeJS.ProcessEnv = process.env): string {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--config' && args[i + 1]) return args[i + 1];
    if (args[i].startsWith('--config=')) return args[i].slice('--config='.length);
  }
  return env.RAUMCAST_CONFIG || defaultConfigPath(env);
}

export async function loadRoomMap(path: string): Promise<RoomMap> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    throw new Error(`Raumkonfiguration ${path} ist nicht lesbar: ${error instanceof Error ? error.message : String(error)}. Datei anlegen oder --config/RAUMCAST_CONFIG setzen.`);
  }
  let parsed: unknown;
  try {
    parsed = parse(text);
  } catch (error) {
    throw new Error(`Raumkonfiguration ${path} ist kein gültiges YAML: ${error instanceof Error ? error.message : String(error)}`);
  }
  return new RoomMap(path, validateRoomMapConfig(parsed, path));
}

export async function loadRoomMapFrom(args: readonly string[], env: NodeJS.ProcessEnv = process.env): Promise<RoomMap> {
  return loadRoomMap(resolveConfigPath(args, env));
}

// Funktionszugriff für bestehende Aufrufer (Tests, Paket-Smoke).
export function roomParts(name: string, map: RoomMap): RoomParts | null { return map.parts(name); }
export function roomLabel(name: string, map: RoomMap): string { return map.label(name); }
export function roomPrefix(name: string, map: RoomMap): string { return map.prefix(name); }
