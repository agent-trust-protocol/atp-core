import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// The newest published release of every supported package, installed side by side. Pinning old
// versions here would keep passing while a new developer's install breaks.
const PUBLISHED = ['atp-sdk', '@atpdeveloper/did-atp', 'atp-profiles', 'create-atp-agent', '@atpdeveloper/atp-cli', 'atp-hermes-hook'];
const REPOSITORY = {
  'atp-sdk': 'sdk', '@atpdeveloper/did-atp': 'did-atp', 'atp-profiles': 'atp-profiles',
  'create-atp-agent': 'create-atp-agent', '@atpdeveloper/atp-cli': 'cli', 'atp-hermes-hook': 'hermes-hook',
};
const newer = (a, b) => a.split('.').map(Number).reduce((order, part, i) => order || part - Number(b.split('.')[i]), 0) > 0;
const consumer = mkdtempSync(join(tmpdir(), 'atp-entry-points-'));
const run = (command, args, cwd = consumer) => execFileSync(command, args, {
  cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 180_000,
});
let dashboard;
let dashboardOutput = '';
try {
  writeFileSync(join(consumer, 'package.json'), JSON.stringify({ private: true, type: 'module' }));
  console.log(run('npm', ['install', '--ignore-scripts', '--engine-strict', ...PUBLISHED.map((name) => `${name}@latest`)]));
  console.log(run('npm', ['ls', '--depth=0']));
  const published = Object.fromEntries(PUBLISHED.map((name) =>
    [name, JSON.parse(readFileSync(join(consumer, 'node_modules', name, 'package.json'), 'utf8')).version]));
  // A version that is only in the repository is not a failure of what is published, but it must be visible.
  for (const [name, folder] of Object.entries(REPOSITORY)) {
    const { version } = JSON.parse(readFileSync(new URL(`../packages/${folder}/package.json`, import.meta.url), 'utf8'));
    if (newer(version, published[name])) console.log(`::warning::${name} ${version} is in the repository, npm still serves ${published[name]}`);
  }
  writeFileSync(join(consumer, 'identity.mjs'), `
    import assert from 'node:assert/strict';
    import { Agent } from 'atp-sdk';
    import { atpE1Fingerprint, buildAtpV2Did } from '@atpdeveloper/did-atp';
    import { BUILTIN_PROFILES, evaluateActionWithProfile } from 'atp-profiles';
    const agent = await Agent.quickstart('EntryPointCheck');
    assert.equal(agent.isStandalone(), true);
    assert.match(agent.getDID(), /^did:atp:/);
    const ed = new Uint8Array(32);
    const pq = new Uint8Array(1952);
    assert.match(atpE1Fingerprint(ed), /^e1_/);
    assert.match(buildAtpV2Did('example.com', ['agent'], ed, pq), /^did:atp:example.com:agent:e1_/);
    console.log('PASS published SDK quickstart and scoped DID primitives');
    const profile = BUILTIN_PROFILES['safe-default'];
    const decisions = [
      { actionType: 'filesystem', sessionState: 'executing' },
      { actionType: 'shell', sessionState: 'executing' },
      { actionType: 'filesystem', sessionState: 'completed' }
    ].map(context => evaluateActionWithProfile(profile, { agentDid: agent.getDID(), trustScore: 0.8, ...context }).decision);
    assert.deepEqual(decisions, ['allow', 'require_approval', 'deny']);
    console.log('PASS published Profiles allow, approval-required and deny decisions');
    for (const actionType of ['Shell', 'exec', 'credential'])
      assert.deepEqual(evaluateActionWithProfile(BUILTIN_PROFILES['enterprise-locked'], { actionType, state: 'executing' }), { allowed: false, decision: 'deny', reason: 'unknown_action_type' });
    assert.deepEqual(evaluateActionWithProfile(BUILTIN_PROFILES['dev-mode'], { actionType: 'exec', state: 'executing' }), { allowed: false, decision: 'require_approval', reason: 'unknown_action_type' });
    for (const missing of [undefined, BUILTIN_PROFILES['typo'], BUILTIN_PROFILES['__proto__']])
      assert.deepEqual(evaluateActionWithProfile(missing, { actionType: 'filesystem' }), { allowed: false, decision: 'deny', reason: 'unknown_profile' });
    console.log('PASS published Profiles fail closed on unrecognized actions and missing profiles');
    const sdk = await import('atp-sdk');
    assert.equal(sdk.evaluateActionWithProfile, evaluateActionWithProfile);
    assert.equal(new sdk.ATPClient({ baseUrl: 'http://127.0.0.1:9' }).evaluateActionWithProfile({ profileId: 'typo', actionType: 'filesystem' }), 'deny');
    console.log('PASS published SDK exports the canonical evaluator and denies unknown profiles');
  `);
  console.log(run(process.execPath, ['identity.mjs']));

  const cli = join(consumer, 'node_modules/create-atp-agent/dist/index.js');
  console.log(run(process.execPath, [cli, 'entry-point-agent', '--no-dashboard', '--skip-install']));
  const project = join(consumer, 'entry-point-agent');
  console.log(run('npm', ['install', '--ignore-scripts', '--engine-strict'], project));
  // Check the SDK installed by the starter's own dependency range, not the outer test fixture.
  const { version: starterSdkVersion } = JSON.parse(readFileSync(join(project, 'node_modules/atp-sdk/package.json'), 'utf8'));
  assert.equal(starterSdkVersion, published['atp-sdk'],
    `Expected the generated starter to install atp-sdk ${published['atp-sdk']}, got ${starterSdkVersion}`);
  console.log(`PASS generated starter installed atp-sdk@${starterSdkVersion}`);
  const starterOutput = run('npm', ['start'], project);
  assert.match(starterOutput, /Standalone:\s*true/);
  console.log(starterOutput);
  console.log('PASS published CLI scaffold and generated agent');

  // The same identity and the same record across the SDK, the CLI and the starter.
  const atpHome = join(consumer, 'atp-home');
  const atpCli = join(consumer, 'node_modules/@atpdeveloper/atp-cli/bin/atp.mjs');
  const env = { ...process.env, ATP_HOME: atpHome, ATP_CLI: atpCli, NO_COLOR: '1' };
  const atp = (args, input) => spawnSync(process.execPath, [atpCli, ...args], { cwd: consumer, env, input, encoding: 'utf8', timeout: 60_000 });
  const ok = (result) => { assert.equal(result.status, 0, result.stdout + result.stderr); return result.stdout; };
  ok(atp(['identity', 'create', '--name', 'entry-point-host']));
  const hostDid = JSON.parse(readFileSync(join(atpHome, 'identity.json'), 'utf8')).did;
  const agentFile = join(consumer, 'agent-identity.json');
  writeFileSync(join(consumer, 'save-identity.mjs'), `
    import { loadOrCreateIdentity } from 'atp-sdk/node';
    console.log((await loadOrCreateIdentity(${JSON.stringify(agentFile)}, { path: ['entry-point'] })).did);
  `);
  const agentDid = run(process.execPath, ['save-identity.mjs']).trim().split('\n').pop();
  const ask = (action) => atp(['guard', 'hook', 'agent', '--identity', agentFile], JSON.stringify(action));
  const allowed = JSON.parse(ok(ask({ actionType: 'filesystem', name: 'read' })));
  assert.deepEqual([allowed.decision, allowed.agent], ['allow', agentDid]);
  assert.equal(ask({ actionType: 'shell', name: 'rm' }).status, 2);
  if (newer(published['create-atp-agent'], '1.7.99')) {
    const starter = () => execFileSync('npm', ['start'], { cwd: project, env, encoding: 'utf8', timeout: 60_000 });
    const runs = [starter(), starter()];
    assert.equal(...runs.map((output) => output.match(/did:atp:\S+/)[0]), 'The starter must keep one identity across runs');
    for (const output of runs) {
      assert.match(output, /ATP allow: read README\.md/);
      assert.match(output, /ATP require_approval: rm -rf build/);
    }
    console.log('PASS published starter keeps its identity and asks the published CLI');
  } else {
    console.log(`SKIP starter ${published['create-atp-agent']} predates the saved identity and the ATP check`);
  }
  ok(atp(['audit', 'verify', '--require-pq', '--expect-did', hostDid]));
  const trail = join(atpHome, 'audit.jsonl');
  writeFileSync(trail, readFileSync(trail, 'utf8').replace('"require_approval"', '"allow"'));
  assert.notEqual(atp(['audit', 'verify']).status, 0, 'An edited record must not verify');
  console.log('PASS published SDK identity is accepted by the published CLI, and its signed record verifies');

  dashboard = spawn(process.execPath, [cli, '--dashboard-only', '--no-open'], {
    cwd: consumer, env: { ...process.env, CREATE_ATP_AGENT_NO_OPEN: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  dashboard.stdout.on('data', chunk => { dashboardOutput += chunk; });
  dashboard.stderr.on('data', chunk => { dashboardOutput += chunk; });
  let base;
  for (let attempt = 0; attempt < 100; attempt++) {
    base = dashboardOutput.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
    if (base) break;
    if (dashboard.exitCode !== null) throw new Error(`Dashboard exited: ${dashboardOutput}`);
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  assert.ok(base, `Dashboard did not announce its URL: ${dashboardOutput}`);
  const page = await fetch(base);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Onboard Agent/);
  const script = await fetch(`${base}/onboard.js`);
  assert.match(await script.text(), /atp-hat-mark-transparent\.png/);
  const logo = await fetch(`${base}/atp-hat-mark-transparent.png`);
  assert.equal(logo.status, 200);
  assert.equal(logo.headers.get('content-type'), 'image/png');
  const bytes = new Uint8Array(await logo.arrayBuffer());
  assert.deepEqual([...bytes.slice(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  assert.ok(bytes.length > 1000);
  console.log('PASS published CLI onboarding page and repaired PNG asset');
} finally {
  if (dashboard && dashboard.exitCode === null) {
    dashboard.kill('SIGTERM');
    await new Promise(resolve => dashboard.once('exit', resolve));
  }
  rmSync(consumer, { recursive: true, force: true });
}
