// What a terminal says by itself when a program asks it something: where the cursor is, what it can do,
// which colours it has, that it got or lost the focus. When old output is drawn again the old questions are in it, and their answers
// would arrive at whatever runs now as if somebody had typed them.
const reply =
  /\u001b(?:\[[?>=]?[\d;:]*(?:\$y|[RcntyIO])|\[\?[\d;]*u|\][\d;]+;[^\u0007\u001b]*(?:\u0007|\u001b\\)|P[^\u001b]*\u001b\\)/g
export const withoutReplies = (typed: string) => typed.replace(reply, '')
