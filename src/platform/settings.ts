import { DEFAULT_SETTINGS, Settings, SETTINGS_KEY } from '../contracts';
import { kvGet, kvSet } from './kvs';

/** Admin settings; a missing or malformed value reads as the defaults. */
export async function getSettings(): Promise<Settings> {
  return (await kvGet(SETTINGS_KEY, Settings)) ?? DEFAULT_SETTINGS;
}

/** Validates (fail closed: throws on invalid input), fills defaults and stores. */
export async function saveSettings(input: unknown): Promise<Settings> {
  const settings = Settings.parse(input);
  await kvSet(SETTINGS_KEY, settings);
  return settings;
}

/** Empty captureSpaces means every space is captured. */
export const captureSpaceAllowed = (settings: Settings, spaceKey: string): boolean =>
  settings.captureSpaces.length === 0 || settings.captureSpaces.includes(spaceKey);
