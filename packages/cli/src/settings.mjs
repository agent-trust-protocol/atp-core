// Layered settings, like Claude Code: user (~/.atp/settings.json) then project
// (<cwd>/.atp/settings.json). Later layers override earlier ones key by key.
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { BUILTIN_PROFILES } from 'atp-profiles';
import { destinationsProblem } from './destinations.mjs';
import { atpHome, ensureHome, paths, readJson, writeJson } from './home.mjs';

export const DEFAULTS = Object.freeze({
  profile: 'safe-default',
  state: 'executing',
  tools: {},
  destinations: {},
});

const STATES = new Set(['planning', 'executing', 'communicating', 'completed']);

export class SettingsError extends Error {}

export function settingsLayers(cwd = process.cwd()) {
  return [
    { scope: 'user', file: paths.settings() },
    { scope: 'project', file: join(cwd, '.atp', 'settings.json') },
  ];
}

/** Read and check one settings layer from disk; undefined when the file is absent. */
export function readLayer(file) {
  let value;
  try {
    value = readJson(file);
  } catch (error) {
    throw new SettingsError(`${file}: ${error.message}`);
  }
  return checkLayer(file, value);
}

function apply(base, value) {
  const next = { ...base, tools: { ...base.tools }, destinations: { ...base.destinations } };
  if (value.profile !== undefined) next.profile = value.profile;
  if (value.state !== undefined) next.state = value.state;
  if (value.tools !== undefined) Object.assign(next.tools, value.tools);
  if (value.destinations !== undefined) Object.assign(next.destinations, value.destinations);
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
  // ATP_HOME pointed at a project's .atp folder (where create-atp-agent keeps an agent identity) makes
  // the trusted settings file the project's own .atp/settings.json, which may only ever tighten them.
  // The default ~/.atp is exempt: run from the home folder, both names are the user's own file.
  const real = (p) => { try { return realpathSync(p); } catch { return resolve(p); } };
  const home = real(atpHome());
  if (home !== real(join(homedir(), '.atp')) && home === real(join(cwd, '.atp'))) {
    throw new SettingsError(`ATP_HOME (${home}) is this project's .atp folder, so the trusted settings would be the project layer; use your own ATP home and pass an agent identity with --identity`);
  }
  return composeSettings(
    { file: userLayer.file, value: readLayer(userLayer.file) },
    { file: projectLayer.file, value: readLayer(projectLayer.file) },
  );
}

/** Check one already-parsed layer value; undefined means the layer is absent. */
export function checkLayer(file, value) {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new SettingsError(`${file}: must be a JSON object`);
  if (value.tools !== undefined && (!value.tools || typeof value.tools !== 'object' || Array.isArray(value.tools))) {
    throw new SettingsError(`${file}: tools must be an object`);
  }
  const problem = value.destinations === undefined ? null : destinationsProblem(value.destinations);
  if (problem) throw new SettingsError(`${file}: ${problem}`);
  return value;
}

/**
 * Combine a trusted layer and an optional project layer that were read
 * elsewhere (the ATP service receives the project layer from the hook).
 * Same rules as loadSettings: invalid layers throw, the project only tightens.
 */
export function composeSettings(user, projectLayer) {
  const sources = [];
  let trusted = { ...DEFAULTS, tools: { ...DEFAULTS.tools }, destinations: {} };
  const userValue = checkLayer(user.file, user.value);
  if (userValue !== undefined) {
    sources.push(user.file);
    trusted = apply(trusted, userValue);
  }
  validate(trusted, userValue === undefined ? 'defaults' : user.file);
  let project = null;
  const projectValue = projectLayer ? checkLayer(projectLayer.file, projectLayer.value) : undefined;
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
