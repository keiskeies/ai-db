#!/usr/bin/env node
// Static governance for service wiring, support metadata and delivery claims.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const read = (file) => readFileSync(join(root, file), 'utf8');
const json = (file) => JSON.parse(read(file));
const workflow = (file) => yaml.load(read(file));
const sorted = (values) => [...values].sort();
const actionPins = (job) => new Map(
  job.steps.filter((step) => step.uses).map((step) => {
    const [name, sha] = step.uses.split('@');
    return [name, sha];
  }),
);

const ci = workflow('.github/workflows/ci.yml');
const external = workflow('.github/workflows/external-engines.yml');
const liveJob = external.jobs.contracts;
const liveStep = liveJob.steps.find((step) => step.name === 'Run live engine contracts');
const selectedFiles = sorted([...liveStep.run.matchAll(/apps\/gateway\/test\/[a-z0-9-]+\.test\.ts/g)].map((match) => match[0]));

const expectedServices = {
  mysql: { image: 'mysql:8.4.6', port: '3306:3306', health: 'mysqladmin ping' },
  postgres: { image: 'postgres:17.6-alpine', port: '5432:5432', health: 'pg_isready' },
  mongodb: { image: 'mongo:8.0.4', port: '27017:27017', health: 'mongosh' },
  'redis-stack': { image: 'redis/redis-stack-server:7.4.0-v10', port: '6379:6379', health: 'redis-cli ping' },
};
const expectedLiveFiles = sorted([
  'apps/gateway/test/agent-transaction.test.ts',
  'apps/gateway/test/external-engine-readonly.test.ts',
  'apps/gateway/test/mysql-transaction.test.ts',
  'apps/gateway/test/tx-reclaim.test.ts',
  'apps/gateway/test/nosql.test.ts',
  'apps/gateway/test/nosql-http.test.ts',
  'apps/gateway/test/redis-stack.test.ts',
  'apps/gateway/test/redis-key.test.ts',
  'apps/gateway/test/redis-keys-delete.test.ts',
]);

test('normal CI stays service-free while static wiring checks run', () => {
  assert.deepEqual(sorted(Object.keys(ci.on)), ['pull_request', 'push', 'workflow_call']);
  assert.equal(ci.jobs.quality.services, undefined);
  assert.equal(ci.permissions.contents, 'read');
  assert.equal(ci.jobs.quality.permissions.contents, 'read');
  const pkg = json('package.json');
  assert.match(pkg.scripts['verify:ci'], /npm run test:workflows/);
  assert.equal(pkg.scripts['test:workflows'], 'node --test scripts/workflows.test.mjs');
  const audit = ci.jobs.quality.steps.find((step) => step.name === 'Audit production and build dependencies');
  assert.equal(audit?.run, 'npm run audit:all');
  assert.match(pkg.scripts['audit:all'], /^npm audit --audit-level=low /);
  assert.doesNotMatch(pkg.scripts['audit:all'], /--omit=dev/);
});

test('external engines trigger on path-filtered PRs, manual dispatch, least-privilege and pinned services', () => {
  assert.deepEqual(Object.keys(external.on), ['pull_request', 'workflow_dispatch']);
  // Service-backed suites are too heavy for every push; PRs that touch the
  // Gateway/core contract surface (or this workflow/test) must run them.
  const paths = external.on.pull_request?.paths ?? [];
  assert.ok(Array.isArray(paths) && paths.length > 0, 'pull_request trigger must have paths filters');
  for (const requiredPath of ['apps/gateway/src/**', 'apps/gateway/test/**', 'packages/core/src/**', '.github/workflows/external-engines.yml']) {
    assert.ok(paths.includes(requiredPath), `external engine PR trigger paths must include ${requiredPath}`);
  }
  assert.deepEqual(external.permissions, { contents: 'read' });
  assert.deepEqual(liveJob.permissions, { contents: 'read' });
  assert.equal(liveJob['runs-on'], 'ubuntu-24.04');
  assert.deepEqual(sorted(Object.keys(liveJob.services)), sorted(Object.keys(expectedServices)));
  for (const [name, expected] of Object.entries(expectedServices)) {
    const service = liveJob.services[name];
    assert.equal(service.image, expected.image, `${name} image must stay version-pinned`);
    assert.deepEqual(service.ports, [expected.port], `${name} host port must match test env`);
    assert.match(service.options, new RegExp(`--health-cmd=.*${expected.health.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
    assert.match(service.options, /--health-interval=/);
    assert.match(service.options, /--health-timeout=/);
    assert.match(service.options, /--health-retries=/);
  }
  assert.doesNotMatch(JSON.stringify(liveJob.services), /:latest(?:"|\\|\s|$)/);
});

test('every selected live test has a non-empty wired gate', () => {
  assert.deepEqual(selectedFiles, expectedLiveFiles);
  assert.match(liveStep.run, /--test-concurrency=1/);
  assert.match(liveStep.run, /--test-timeout=120000/);
  const requiredEnv = new Set();
  for (const file of selectedFiles) {
    const source = read(file);
    assert.ok(existsSync(join(root, file)), `${file} must exist`);
    assert.match(source, /\{\s*skip:/, `${file} must remain explicitly environment-gated`);
    for (const match of source.matchAll(/AIDB_TEST_[A-Z0-9_]+/g)) requiredEnv.add(match[0]);
  }
  assert.deepEqual(sorted(Object.keys(liveJob.env)), sorted(requiredEnv));
  for (const [name, value] of Object.entries(liveJob.env)) {
    assert.ok(String(value).trim(), `${name} must not be empty or silently skip its test`);
  }
  assert.equal(liveJob.env.AIDB_TEST_MYSQL_PASSWORD, liveJob.services.mysql.env.MYSQL_ROOT_PASSWORD);
  assert.equal(liveJob.env.AIDB_TEST_PG_TX_PASSWORD, liveJob.services.postgres.env.POSTGRES_PASSWORD);
  assert.equal(liveJob.env.AIDB_TEST_MYSQL_PORT, liveJob.services.mysql.ports[0].split(':')[0]);
  assert.equal(liveJob.env.AIDB_TEST_PG_TX_PORT, liveJob.services.postgres.ports[0].split(':')[0]);
  assert.equal(liveJob.env.AIDB_TEST_MONGO_PORT, liveJob.services.mongodb.ports[0].split(':')[0]);
  assert.equal(liveJob.env.AIDB_TEST_REDIS_PORT, liveJob.services['redis-stack'].ports[0].split(':')[0]);
  assert.equal(liveJob.env.AIDB_TEST_REDIS_STACK_PORT, liveJob.services['redis-stack'].ports[0].split(':')[0]);
});

test('action pins match normal CI and checkout does not persist credentials', () => {
  const normalPins = actionPins(ci.jobs.quality);
  const livePins = actionPins(liveJob);
  for (const action of ['actions/checkout', 'actions/setup-node']) {
    assert.match(livePins.get(action), /^[0-9a-f]{40}$/);
    assert.equal(livePins.get(action), normalPins.get(action), `${action} pin drifted from CI`);
  }
  const checkout = liveJob.steps.find((step) => step.uses?.startsWith('actions/checkout@'));
  assert.equal(checkout.with['persist-credentials'], false);
});

test('root and release metadata agree without duplicating mobile versions', () => {
  const pkg = json('package.json');
  assert.equal(pkg.engines.node, '>=22.13');

  const release = read('README.md').match(/releases\/tag\/(v\d+\.\d+\.\d+)"><img alt="Release (v\d+\.\d+\.\d+)"/);
  assert.ok(release, 'release link and image alt must be paired');
  assert.equal(release[1], `v${pkg.version}`);
  assert.equal(release[2], release[1]);

  const matrix = read('docs/09-multi-engine.md');
  assert.ok(matrix.includes(`版本基线：${pkg.version}`));
  assert.ok(matrix.includes(`Node.js ≥ ${pkg.engines.node.replace('>=', '')}`));
  assert.ok(read('SUPPORT.md').includes(pkg.version));
  assert.ok(read('SUPPORT.md').includes(pkg.engines.node.replace('>=', '')));
});

test('support matrix accounts for every external-instance gate and mocked boundary', () => {
  const matrix = read('docs/09-multi-engine.md');
  const testDir = join(root, 'apps/gateway/test');
  const gated = readdirSync(testDir).filter((file) => file.endsWith('.test.ts') && /AIDB_TEST_[A-Z0-9_]+/.test(readFileSync(join(testDir, file), 'utf8')));
  for (const file of gated) assert.ok(matrix.includes(`\`${file}\``), `support matrix omits ${file}`);
  assert.ok(matrix.includes('`recon-redis.test.ts`'), 'legacy Redis recon gate must be documented separately');
  for (const file of ['mysql-metadata.test.ts', 'postgres-metadata.test.ts', 'oracle-metadata.test.ts', 'redis-cluster.test.ts', 'cassandra-legacy.test.ts', 'clickhouse-timeout.test.ts']) {
    assert.ok(matrix.includes(`\`${file}\``), `mocked boundary omits ${file}`);
  }
  for (const token of ['workflow_dispatch', '真实', 'mock', 'opt-in', '未覆盖', 'Oracle', 'DM8', 'SSH']) {
    assert.ok(matrix.includes(token), `support matrix lacks ${token}`);
  }
});

test('release notes carry user-facing changes from the changelog (D6 version narrative)', () => {
  const rel = workflow('.github/workflows/release.yml');
  const releaseJob = rel.jobs.release;
  const stepNames = releaseJob.steps.map((s) => s.name || s.uses?.split('@')[0]);
  assert.ok(stepNames.includes('actions/checkout'), 'release job must checkout the repo to read docs/CHANGELOG.md');
  assert.ok(stepNames.includes('Extract user-facing changes for this release'), 'release job must extract the changelog section');
  const extract = releaseJob.steps.find((s) => s.name === 'Extract user-facing changes for this release');
  assert.ok(extract && /docs\/CHANGELOG\.md/.test(extract.run), 'extraction must read docs/CHANGELOG.md');
  const notes = releaseJob.steps.find((s) => s.name === 'Generate release notes');
  const notesRun = notes?.run ?? '';
  assert.ok(notesRun.includes('用户能感知的变化'), 'generated release notes must include the user-facing section');
  assert.ok(notesRun.includes('USER_CHANGES'), 'generated release notes must inject the extracted section');
  const changelog = read('docs/CHANGELOG.md');
  assert.ok(changelog.includes('## v0.0.13（'), 'changelog must document the latest release (v0.0.13)');
  assert.ok(changelog.includes('用户能感知的变化') || changelog.includes('用户结果'), 'changelog must be organized around user-visible results');
  for (const tag of ['v0.0.10', 'v0.0.9', 'v0.0.8', 'v0.0.7', 'v0.0.6', 'v0.0.5']) {
    assert.ok(changelog.includes(`## ${tag}（`), `changelog must document ${tag}`);
  }
});

test('D1 installer size and cold-start baseline is enforced as a CI budget', () => {
  const budget = json('docs/d1-budget.json');
  assert.ok(Number.isFinite(budget?.installerBytes?.budgetBytes) && budget.installerBytes.budgetBytes > 0, 'budget must define a positive installer byte limit');
  assert.ok(Number.isFinite(budget?.installerBytes?.targetBytes) && budget.installerBytes.targetBytes > 0, 'budget must define a positive installer byte target');
  assert.ok(Number.isFinite(budget?.coldStartMs?.totalMs) && budget.coldStartMs.totalMs > 0, 'budget must define a positive cold-start total');
  assert.ok(Number.isFinite(budget?.coldStartMs?.targetMs) && budget.coldStartMs.targetMs > 0, 'budget must define a positive cold-start target');

  const scripts = json('package.json').scripts;
  assert.ok(scripts['budget:d1']?.includes('check-d1-budget.mjs'), 'root must expose a budget:d1 script that runs the checker');
  assert.ok(scripts['verify:ci'].includes('npm run budget:d1'), 'verify:ci must run the D1 budget gate');

  const release = workflow('.github/workflows/release.yml');
  const desktop = release.jobs.desktop;
  const steps = desktop.steps ?? [];
  const record = steps.find((s) => s.name === 'Record installer sizes to D1 budget');
  assert.ok(record, 'desktop job must record installer sizes to the budget');
  assert.ok(record.run.includes('docs/ci-d1-installers.json'), 'record step must write the measured report to docs');
  assert.ok(record.run.includes('d1-budget.json'), 'record step must compare measured sizes against the budget');

  const measureScript = read('scripts/measure-startup.mjs');
  assert.ok(measureScript.includes('/api/health/ready'), 'cold-start measurement must probe readiness');
  assert.ok(measureScript.includes('/api/bootstrap'), 'cold-start measurement must probe bootstrap payload');
  const checker = read('scripts/check-d1-budget.mjs');
  assert.ok(checker.includes('installerBytes'), 'budget checker must validate installer size');
  assert.ok(checker.includes('coldStartMs'), 'budget checker must validate cold-start phases');

  // The default report in docs is a checked-in baseline; CI must measure a fresh
  // report after the build and gate THAT report, otherwise startup regressions
  // could hide behind a stale baseline file.
  const qualitySteps = ci.jobs.quality.steps;
  const verifyIndex = qualitySteps.findIndex((step) => typeof step.run === 'string' && step.run.includes('npm run verify:ci'));
  const measureIndex = qualitySteps.findIndex((step) => typeof step.run === 'string' && step.run.includes('scripts/measure-startup.mjs'));
  const measureStep = qualitySteps[measureIndex];
  assert.ok(verifyIndex >= 0 && measureIndex > verifyIndex, 'CI must run the cold-start measurement after verify:ci (which builds gateway dist)');
  assert.ok(measureStep, 'CI quality job must run the cold-start measurement script');
  assert.match(measureStep.run, /measure-startup\.mjs --out \"?\$?\{?\w*D1_STARTUP_REPORT\}?\"?/);
  assert.match(measureStep.run, /check-d1-budget\.mjs --report \"?\$?\{?\w*D1_STARTUP_REPORT\}?\"?/);
  assert.equal(measureStep.env?.D1_STARTUP_REPORT, '${{ runner.temp }}/d1-startup-report.json');
  assert.doesNotMatch(measureStep.run, /d1-startup-report-default\.json/, 'CI must not gate a stale checked-in report');
});

test('commercial governance policies exist without invented contacts or guarantees', () => {  const security = read('SECURITY.md');
  const support = read('SUPPORT.md');
  const privacy = read('PRIVACY.md');
  for (const [name, text] of Object.entries({ SECURITY: security, SUPPORT: support, PRIVACY: privacy })) {
    assert.ok(text.length > 500, `${name} must contain a substantive policy`);
  }
  assert.match(security, /GitHub[\s\S]*private vulnerability reporting/i);
  assert.match(security, /private reporting is unavailable/i);
  assert.match(security, /not a guaranteed SLA/i);
  assert.doesNotMatch(security, /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i, 'do not invent a security email');
  assert.match(support, /not a guaranteed SLA/i);
  assert.match(support, /latest published/i);
  for (const boundary of ['local', 'telemetry', 'model and embedding providers', 'pairing', 'SecureStore', 'backup', 'export', 'AES-256-GCM']) {
    assert.ok(privacy.toLowerCase().includes(boundary.toLowerCase()), `privacy policy lacks ${boundary} boundary`);
  }
});

test('glossary and terminology checker agree on every term', () => {  const glossary = read('docs/29-glossary.md');
  const checker = read('scripts/verify-terms.mjs');
  const rules = [...checker.matchAll(/\{ term: '([^']+)', forbidden: \[([^\]]*)\] \}/g)].map((match) => ({
    term: match[1],
    forbidden: [...match[2].matchAll(/'([^']+)'/g)].map((entry) => entry[1]),
  }));
  assert.ok(rules.length >= 6, 'terminology checker lost a rule');
  for (const rule of rules) {
    assert.ok(glossary.includes(`| ${rule.term} |`), `glossary omits the canonical term ${rule.term}`);
    for (const bad of rule.forbidden) {
      assert.ok(glossary.includes(bad), `glossary omits the forbidden term ${bad} (rule ${rule.term})`);
    }
  }
  const scripts = json('package.json').scripts;
  assert.equal(scripts['verify:terms'], 'node scripts/verify-terms.mjs');
  for (const gate of ['verify', 'verify:ci']) {
    assert.ok(scripts[gate].includes('npm run verify:terms &&'), `${gate} must run the terminology gate`);
  }
});

test('D1 budget checker accepts measured flat/nested reports and fails closed on missing fields', async () => {
  const { checkBudget } = await import('./check-d1-budget.mjs');
  const budget = json('docs/d1-budget.json');
  const measured = json('docs/d1-startup-report-default.json');
  assert.deepEqual(checkBudget(budget, measured).failures, [], 'the checked-in measured report must pass the budget');
  const nested = { coldStartMs: { ...measured } };
  assert.deepEqual(checkBudget(budget, nested).failures, [], 'nested coldStartMs shape remains supported');
  const over = checkBudget(budget, { ...measured, totalMs: budget.coldStartMs.totalMs + 1 }).failures;
  assert.ok(over.some((line) => /cold start total/.test(line)), 'an over-budget total must fail');
  const overPhase = checkBudget(budget, { ...measured, spawnToLivenessMs: budget.coldStartMs.phases.spawnToLivenessMs + 1 }).failures;
  assert.ok(overPhase.some((line) => /phase spawnToLivenessMs/.test(line)), 'an over-budget phase must fail');
  const missingTotal = { ...measured };
  delete missingTotal.totalMs;
  assert.ok(checkBudget(budget, missingTotal).failures.some((line) => /totalMs/.test(line)), 'a missing total must fail instead of passing silently');
  const missingPhase = { ...measured };
  delete missingPhase.readyToBootstrapMs;
  assert.ok(checkBudget(budget, missingPhase).failures.some((line) => /readyToBootstrapMs/.test(line)), 'a missing phase must fail instead of passing silently');
  assert.ok(checkBudget(budget, undefined).failures.length > 0, 'a missing report must fail');
  const conflicting = { ...measured, coldStartMs: { ...measured, totalMs: measured.totalMs + 1000 } };
  assert.ok(checkBudget(budget, conflicting).failures.some((line) => /disagrees/.test(line)), 'shapes that disagree must fail');
});
