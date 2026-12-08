import assert from 'node:assert/strict';
import test from 'node:test';
import { runDemo } from '../src/scenario.mjs';

test('端到端叙事：双取舍、停机续接、同一补办请求、新楼层端与资料外告知', async () => {
  const result = await runDemo({ verbose: false });
  assert.ok(result.checks.length >= 30, `检查数应足够多，实际 ${result.checks.length}`);
  const failed = result.checks.filter((c) => !c.ok);
  assert.deepEqual(failed, [], `存在失败检查：${failed.map((f) => f.name).join('；')}`);
  // 关键产物齐备
  assert.ok(result.views.A.markdown.includes('wing3'));
  assert.ok(result.views.B.markdown.includes('迟来确认复核'));
  assert.ok(result.views.C.markdown.includes('n9-unknown'));
});
