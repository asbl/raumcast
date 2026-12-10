// Raumcast-Engine: UI-unabhängiger Kern (Discovery, Steuerung, Raumnamen).
// Einbettbar ohne Desktop-Oberfläche, z. B. als Plugin in Materialwerkstatt
// (siehe engine/bridge.ts für das JSON-Protokoll auf stdin/stdout).
export { CastController, type Sink, type CastTransport } from './controller.js';
export { ChromiumCastTransport, validateRouterState, supportsDesktop, supportsMode, preferredMode } from './cast-support.js';
export { DemoTransport } from './demo.js';
export { PreferenceStore, dataDirectory, type Preferences, type RoomPreference } from './storage.js';
export { NetworkMonitor, type NetworkState } from './network.js';
export {
  RoomMap, loadRoomMap, loadRoomMapFrom, resolveConfigPath, defaultConfigPath, packageRoot,
  validateRoomMapConfig, roomLabel, roomPrefix, roomParts, DEFAULT_CONFIG_NAME,
  type RoomMapConfig, type RoomParts,
} from './room-map.js';
export { findBrowser, browserGraphicsArgs } from './browser.js';
