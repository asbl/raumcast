import { loadRoomMap, defaultConfigPath, type RoomMap } from '../engine/room-map.js';

// Die mitgelieferte Standardkonfiguration (config/raeume.yaml) für alle Tests.
export const map: RoomMap = await loadRoomMap(defaultConfigPath());
