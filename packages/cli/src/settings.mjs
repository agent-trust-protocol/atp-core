// Layered settings, like Claude Code: user (~/.atp/settings.json) then project
// (<cwd>/.atp/settings.json). Later layers override earlier ones key by key.
import { join } from 'node:path';
import { BUILTIN_PROFILES } from 'atp-profiles';
import { ensureHome, paths, readJson, writeJson } from './home.mjs';

export const DEFAULTS = Object.freeze({
  profile: 'safe-default',
  state: 'executing',
  tools: {},
});

const STATES = new Set(['planning', 'executing', 'communicating', 'completed']);

export class SettingsError extends Error {}

export function settingsLayers(cwd = process.cwd()) {
  return [
    { scope: 'user', file: paths.settings() },
    { scope: 'project', file: join(cwd, '.atp', 'settings.json') },
  ];
}

function readLayer(file) {
  let value;
  try {
    value = readJson(file);
  } catch (error) {
    throw new SettingsError(`${file}: ${error.message}`);
  }
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new SettingsError(`${file}: must be a JSON object`);
  if (value.tools !== undefined && (!value.tools || typeof value.tools !== 'object' || Array.isArray(value.tools))) {
    throw new SettingsError(`${file}: tools must be an object`);
  }
  return value;
}

function apply(base, value) {
  const next = { ...base, tools: { ...base.tools } };
  if (value.profile !== undefined) next.profile = value.profile;
  if (value.state !== undefined) next.state = value.state;
  if (value.tools !== undefined) Object.assign(next.tools, value.tools);
  return next;
}

function validate(settings, label) {
  if (typeof settings.profile !== 'string' || !Object.hasOwn(BUILTIN_PROFILES, settings.profile)) {
    throw new SettingsError(`${label}: unknown profile "${settings.profile}" (built-in: ${Object.keys(BUILTIN_PROFILES).join(', ')})`);
  }
  if (!STATES.has(settings.state)) throw new SettingsError(`${label}: state must be one of ${[...STATES].join(', ')}`);
  for (const [tool, category] of Object.entries(settings.tools)) {
    if (category !== null && (typeof category !== 'string' || category === '')) {
      throw new SettingsError(`${label}: tools.${tool} must be an ATP category string or null`);
    }
  }
}

/**
 * Load ATP settings. The user layer (~/.atp/settings.json, or ATP_HOME) is the
 * trusted policy and is returned at the top level. A project layer
 * (<cwd>/.atp/settings.json) comes from the working tree, which an agent or a
 * cloned repository controls, so it is returned separately as `project` (the
 * user layer with the project's keys applied). Callers must use the stricter
 * of the two decisions: a project layer can tighten the trusted policy, never
 * loosen it. Any unreadable or invalid layer throws, so callers fail closed.
 */
export function loadSettings(cwd = process.cwd()) {
  const [userLayer, projectLayer] = settingsLayers(cwd);
  const sources = [];
  let trusted = { ...DEFAULTS, tools: { ...DEFAULTS.tools } };
  const userValue = readLayer(userLayer.file);
  if (userValue !== undefined) {
    sources.push(userLayer.file);
    trusted = apply(trusted, userValue);
  }
  validate(trusted, userValue === undefined ? 'defaults' : userLayer.file);
  let project = null;
  const projectValue = readLayer(projectLayer.file);
  if (projectValue !== undefined) {
    sources.push(projectLayer.file);
    project = { ...apply(trusted, projectValue), file: projectLayer.file };
    validate(project, projectLayer.file);
  }
  return { ...trusted, project, sources };
}

/** Set the profile in the user settings layer (~/.atp/settings.json), preserving other keys. */
export function setUserProfile(profile) {
  if (typeof profile !== 'string' || !Object.hasOwn(BUILTIN_PROFILES, profile)) {
    throw new SettingsError(`unknown profile "${profile}" (built-in: ${Object.keys(BUILTIN_PROFILES).join(', ')})`);
  }
  ensureHome();
  const current = readJson(paths.settings(), {});
  writeJson(paths.settings(), { ...current, profile });
}
