import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { deepLinkTarget } from '../src/deeplink';

describe('deepLinkTarget', () => {
  it('aidb://approval 命中 approval', () => {
    assert.equal(deepLinkTarget('approval', '/'), 'approval');
  });
  it('aidb://approval/ 带尾斜杠命中 approval', () => {
    assert.equal(deepLinkTarget('approval/', '/'), 'approval'); // hostname 带斜杠按路径首段仍解析为 approval
  });
  it('路径 /approval 命中 approval', () => {
    assert.equal(deepLinkTarget(undefined, '/approval'), 'approval');
    assert.equal(deepLinkTarget(null, '/approval'), 'approval');
  });
  it('aidb://pair 命中 pair', () => {
    assert.equal(deepLinkTarget('pair', '/'), 'pair');
    assert.equal(deepLinkTarget(undefined, 'pair'), 'pair');
  });
  it('无关深链返回 null', () => {
    assert.equal(deepLinkTarget('session', '/'), null);
    assert.equal(deepLinkTarget(undefined, '/session/123'), null);
    assert.equal(deepLinkTarget(null, null), null);
    assert.equal(deepLinkTarget(undefined, undefined), null);
  });
});
