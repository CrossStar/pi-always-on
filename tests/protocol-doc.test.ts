// 导出文档（gateway.v1.schema.json）里的 $defs/$ref 只是换了写法：展开后必须与 METHODS/NOTIFICATIONS 完全一致。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { canonicalJson } from '../src/kernel/common/canonical-json.ts';
import { METHODS, NAMED_SCHEMAS, NOTIFICATIONS, protocolDocument } from '../src/protocol/v1.ts';

function expand(node: unknown, defs: Record<string, unknown>, depth = 0): unknown {
  assert.ok(depth < 50, 'ref cycle');
  if (node === null || typeof node !== 'object') return node;
  if (Array.isArray(node)) return node.map((x) => expand(x, defs, depth));
  const obj = node as Record<string, unknown>;
  if (typeof obj['$ref'] === 'string') {
    const name = obj['$ref'].replace('#/$defs/', '');
    assert.ok(name in defs, `dangling $ref ${obj['$ref']}`);
    return expand(defs[name], defs, depth + 1);
  }
  return Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, expand(v, defs, depth)]));
}

test('exported document: $refs resolve and expand back to the exact schemas', () => {
  const doc = protocolDocument();
  assert.equal(Object.keys(doc.$defs).length, Object.keys(NAMED_SCHEMAS).length);
  const plain = JSON.parse(JSON.stringify({ methods: METHODS, notifications: NOTIFICATIONS })) as unknown;
  const expanded = { methods: expand(doc.methods, doc.$defs), notifications: expand(doc.notifications, doc.$defs) };
  assert.equal(canonicalJson(expanded), canonicalJson(plain));
  assert.ok(JSON.stringify(doc.methods).includes('"$ref":"#/$defs/JobListItem"'), 'shared shapes are referenced');
});
