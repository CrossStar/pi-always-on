// coop 包的接口 schema（骨架）。内置包把 schema 写进协议定义（always-on SDK 的 @always-on/protocol，引擎用 vendor 副本）的 METHODS（随引擎发布、生成客户端类型、
// 契约测试逐个覆盖）；这个示例放在 examples/ 里，不进正式协议，所以 schema 单独放在这里，由 tests/example-pack.test.ts 校验。
// 写法与 v1.ts 相同：每个方法一对 { params, result }。

import { Type, type TSchema } from 'typebox';

const Str = Type.String();
const Int = Type.Integer();
const Opt = <T extends TSchema>(s: T) => Type.Optional(s);

export const Participant = Type.Object({ name: Str, contact: Opt(Str) });

export const Meeting = Type.Object({
  id: Str,
  title: Str,
  /** 所属工作区（任务）；从网关建时为调用方会话绑定的任务。 */
  owner: Str,
  participants: Type.Array(Participant),
  /** 当前第几轮（0 表示还没开始）。 */
  round: Int,
  createdAt: Int,
});

export const Question = Type.Object({ id: Str, meeting: Str, text: Str, createdAt: Int });

export const Round = Type.Object({ meeting: Str, round: Int, openedAt: Int, questions: Int });

const m = (params: TSchema, result: TSchema): { params: TSchema; result: TSchema } => ({ params, result });

/** coop.* 方法的 schema（方法名必须以包名 coop. 开头）。 */
export const COOP_METHODS = {
  'coop.meetings.create': m(Type.Object({ title: Str, participants: Opt(Type.Array(Participant)) }), Meeting),
  'coop.meetings.list': m(Type.Object({}), Type.Array(Meeting)),
  'coop.meetings.get': m(Type.Object({ id: Str }), Type.Object({ meeting: Meeting, questions: Type.Array(Question) })),
  'coop.questions.add': m(Type.Object({ meeting: Str, text: Str }), Question),
  'coop.rounds.open': m(Type.Object({ meeting: Str }), Round),
  'coop.minutes.write': m(Type.Object({ meeting: Str, dir: Str }), Type.Object({ path: Str, bytes: Int })),
} as const;

/** 包发出的事件（类型带包名前缀）。 */
export const CoopEvents = {
  roundOpened: 'coop.round.opened',
} as const;
