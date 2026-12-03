import test from 'node:test';
import assert from 'node:assert/strict';
import { SKILL_ENV_BASE, skillChildEnv } from '../src/skillRunner';
import type { SkillManifest } from '@aidb/core';

/**
 * Skill 子进程环境白名单（docs/33 G5）。
 *
 * 改造前脚本继承整个 process.env——里面躺着模型 API key 与连接凭据。
 * 这里钉的是「默认什么都拿不到」，以及「运行必需的那几个仍然要在」，两头都不能松。
 */

const dirs = { skillDir: '/s/skill', workspace: '/s/run', input: '/s/input', output: '/s/out' };

const hostEnv = {
  PATH: '/usr/bin',
  HOME: '/home/user',
  SystemRoot: 'C:\\Windows',
  PATHEXT: '.COM;.EXE',
  OPENAI_API_KEY: 'sk-secret',
  ANTHROPIC_API_KEY: 'sk-ant-secret',
  AWS_SECRET_ACCESS_KEY: 'aws-secret',
  AIDB_MASTER_KEY: 'master',
  DATABASE_URL: 'mysql://root:pw@10.0.0.5:3306/shop',
  TZ: 'Asia/Shanghai',
  npm_config_registry: 'https://registry.internal',
};

test('默认只放行运行必需变量，凭据一律不进子进程', () => {
  const { env, missing } = skillChildEnv({ hostEnv: hostEnv as NodeJS.ProcessEnv, dirs });
  assert.equal(env.PATH, '/usr/bin');
  assert.equal(env.HOME, '/home/user');
  assert.equal(env.TZ, 'Asia/Shanghai');
  assert.equal(env.OPENAI_API_KEY, undefined);
  assert.equal(env.ANTHROPIC_API_KEY, undefined);
  assert.equal(env.AWS_SECRET_ACCESS_KEY, undefined);
  assert.equal(env.AIDB_MASTER_KEY, undefined);
  assert.equal(env.DATABASE_URL, undefined);
  assert.equal(env.npm_config_registry, undefined, '包源之类的构建变量也不该飘进去');
  assert.deepEqual(missing, []);
});

test('permissions.env 显式声明才透传，缺失时如实报告', () => {
  const manifest = { permissions: { env: ['HTTPS_PROXY', 'DATABASE_URL', 'NOT_ON_HOST'] } } as SkillManifest;
  const { env, missing } = skillChildEnv({ hostEnv: hostEnv as NodeJS.ProcessEnv, manifest, dirs });
  assert.equal(env.DATABASE_URL, 'mysql://root:pw@10.0.0.5:3306/shop');
  assert.equal(env.HTTPS_PROXY, undefined);
  assert.deepEqual(missing.sort(), ['HTTPS_PROXY', 'NOT_ON_HOST']);
});

test('目录变量、密钥与 entrypoint env 的优先级：entry.env 最后覆盖', () => {
  const manifest = { secrets: ['GITHUB_TOKEN'] } as SkillManifest;
  const { env } = skillChildEnv({
    hostEnv: hostEnv as NodeJS.ProcessEnv,
    manifest,
    dirs,
    secrets: { GITHUB_TOKEN: 'ghtok' },
    entryEnv: { SKILL_WORKSPACE: '/override', PYTHONUNBUFFERED: '1' },
  });
  assert.equal(env.SKILL_DIR, '/s/skill');
  assert.equal(env.SKILL_INPUT_DIR, '/s/input');
  assert.equal(env.SKILL_OUTPUT_DIR, '/s/out');
  assert.equal(env.GITHUB_TOKEN, 'ghtok');
  assert.equal(env.PYTHONUNBUFFERED, '1');
  assert.equal(env.SKILL_WORKSPACE, '/override');
});

test('密钥声明了但宿主取不到时不注入空值', () => {
  const { env } = skillChildEnv({ hostEnv: hostEnv as NodeJS.ProcessEnv, manifest: { secrets: ['GITHUB_TOKEN'] } as SkillManifest, dirs, secrets: undefined });
  assert.equal('GITHUB_TOKEN' in env, false, '空字符串会让脚本走进「有变量但值为空」的分支');
});

test('白名单本身不含凭据类变量名', () => {
  for (const name of SKILL_ENV_BASE) {
    assert.equal(/KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|AUTH/i.test(name), false, `${name} 不该被固定放行`);
  }
  assert.ok(SKILL_ENV_BASE.includes('PATH'));
  assert.ok(SKILL_ENV_BASE.includes('SystemRoot'), 'Windows 缺 SystemRoot 可能连进程都起不来');
});
