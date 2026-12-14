// 审批的白话说明（approval-text.ts）与事件循环卡顿监测（loop-lag.ts）的单元测试。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { approvalLines, approvalTextProblem, jobCostText, outcomeText, slurmHours } from '../src/kernel/hub/approval-text.ts';
import { startLoopLagMonitor } from '../src/runtime/loop-lag.ts';

test('jobCostText: GPUs and wall time from sbatch options or the command; display only', () => {
  assert.equal(jobCostText({ spec: { command: ['python', 'x.py'], sbatch: { gres: 'gpu:a100:2', time: '0-12:00:00' } } }), '2 张 GPU，最长约 12 小时');
  assert.equal(jobCostText({ spec: { command: 'sbatch --gres=gpu:4 --time=02:30:00 run.sh' } }), '4 张 GPU，最长约 2.5 小时');
  assert.equal(jobCostText({ spec: { command: ['sbatch', '--gres=gpu:1', 'run.sh'] } }), '1 张 GPU');
  assert.equal(jobCostText({ spec: { command: ['python', 'x.py'], sbatch: { time: '30' } } }), '最长约 30 分钟');
  assert.equal(jobCostText({ spec: { command: ['python', 'x.py'] } }), undefined);
  assert.equal(jobCostText(undefined), undefined);
  assert.equal(slurmHours('1-02'), 26);
  assert.equal(slurmHours('1-00:30'), 24.5);
  assert.equal(slurmHours('bogus'), undefined);
});

test('approvalLines: four lines (cost omitted when absent); fallbacks for old approvals', () => {
  assert.deepEqual(approvalLines({ title: 't', risk: 'spend', kind: 'ops', what: 'a', why: 'b', cost: 'c', ifDenied: 'd' }), ['要做什么：a', '为什么要你批：b', '代价：c', '不批会怎样：d']);
  const old = approvalLines({ title: '重跑 x', risk: 'irreversible', kind: 'ops' });
  assert.deepEqual(old.map((l) => l.split('：')[0]), ['要做什么', '为什么要你批', '不批会怎样']);
  assert.equal(old[0], '要做什么：重跑 x');
});

test('approvalTextProblem: missing or long fields are rejected with a rewrite hint', () => {
  assert.equal(approvalTextProblem({ title: 't', what: 'w', why: 'y', ifDenied: 'n' }), undefined);
  assert.match(approvalTextProblem({ title: 't', what: ' ', why: 'y', ifDenied: 'n' }) ?? '', /missing what.*no commands/);
  assert.match(approvalTextProblem({ title: '一'.repeat(31), what: 'w', why: 'y', ifDenied: 'n' }) ?? '', /title is longer than 30/);
  assert.match(approvalTextProblem({ title: 't', what: 'w', why: 'y'.repeat(201), ifDenied: 'n' }) ?? '', /why longer than 200/);
});

test('outcomeText: executing, done, failed, queued; nothing for denied or plain decisions', () => {
  const base = { status: 'approved' as const, action: { type: 'submit' } };
  assert.equal(outcomeText({ ...base, result: undefined }, true), '正在执行…');
  assert.equal(outcomeText({ ...base, result: { id: 'j_9' } }, false), '已执行：作业 j_9 已提交');
  assert.equal(outcomeText({ ...base, result: { error: 'ssh: connect to host moon port 22: timed out' } }, false), '执行失败：ssh: connect to host moon port 22: timed out');
  assert.equal(outcomeText({ ...base, result: { deferred: true, queued: 'q_1', exec: 'pc', title: 't', message: 'm' } }, false), '已排队：目标电脑上线后执行');
  assert.equal(outcomeText({ status: 'approved', action: { type: 'retry-or-resume' }, result: { choice: 'resume', result: { id: 'j_2' } } }, false), '已执行：作业 j_2 已提交');
  assert.equal(outcomeText({ status: 'approved', action: { type: 'stop' }, result: null }, false), '已执行：作业已停止');
  assert.equal(outcomeText({ status: 'denied', action: { type: 'stop' }, result: undefined }, false), undefined);
  assert.equal(outcomeText({ status: 'approved', action: { type: 'decision' }, result: { ok: true } }, true), undefined);
});

test('loop lag monitor: logs "[loop] blocked <ms>ms" when a tick is more than 1 s late, rate-limited', async () => {
  const logs: string[] = [];
  let t = 0;
  const stop = startLoopLagMonitor((l) => logs.push(l), { intervalMs: 5, rateMs: 60_000, now: () => t });
  try {
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(logs.length, 0);
    t += 1_500; // 下一次到点时看起来晚了约 1.5 秒
    await new Promise((r) => setTimeout(r, 20));
    t += 2_000;
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(logs.length, 1, logs.join('\n'));
    assert.match(logs[0]!, /^\[loop\] blocked \d+ms$/);
  } finally {
    stop();
  }
});
