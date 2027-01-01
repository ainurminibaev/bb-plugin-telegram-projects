import test from "node:test";
import assert from "node:assert/strict";
import {threadAnswerText} from "../owner-ask";
import type {Ask} from "../send-command";

const ask = {id: "a1b2c3d4", target: 8, question: "Заказать полки?", at: 1, origin: {chat: 8, topic: 0}, originThread: "thr_owner"} as Ask;
const STAYS = "Обычный итог этого хода в чат не уйдёт";
const times = (text: string, part: string) => text.split(part).length - 1;

test("the owner's answer in words: the agent hears that its final stays and how to write to the owner", () => {
  const text = threadAnswerText(ask, "бежевую, как на стенах", "text", undefined, true);
  assert.equal(times(text, STAYS), 1);
  assert.match(text, /Продолжи дело по нему\. Обычный итог этого хода в чат не уйдёт: что нужно владельцу, отправь командой \(bb telegram-projects send --person owner --text …\)\./);
  assert.doesNotMatch(text, /ask-outcome/);
});

for (const [answer, command] of [["да", "--done"], ["нет", "--next"]] as const)
  test(`the owner's button «${answer}»: one command for the result, the one under the question`, () => {
    const text = threadAnswerText(ask, answer, "button", undefined, true);
    assert.equal(times(text, STAYS), 1);
    assert.match(text, /что нужно владельцу, отправь командой ниже\.\n/);
    assert.match(text, new RegExp(`ask-outcome ${command} .*--ask a1b2c3d4`));
    assert.doesNotMatch(text, /--person owner/);
  });

test("a button with words of its own has no outcome line: the command to the owner is named", () => {
  const text = threadAnswerText(ask, "в пятницу", "button", undefined, true);
  assert.match(text, /--person owner --text/);
  assert.doesNotMatch(text, /командой ниже/);
});

test("an answer from a group's topic: the place is that topic, the owner's chat is not named beside it", () => {
  const where = "Ответ пришёл из темы Telegram 7 в группе -1001. Если нужен ответ или итог владельцу, отправь его в эту тему.";
  for (const [answer, via] of [["завтра", "text"], ["да", "button"]] as const) {
    const text = threadAnswerText(ask, answer, via, undefined, true, where);
    assert.match(text, /Обычный итог этого хода в чат не уйдёт\.\nОтвет пришёл из темы Telegram 7/);
    assert.doesNotMatch(text, /--person owner/);
  }
});

test("another person's answer keeps its words", () => {
  const text = threadAnswerText(ask, "завтра", "text", "Анна", false);
  assert.match(text, /^(?!.*Это ответ самого владельца)[^]*Это слова этого человека, а не владельца/);
  assert.equal(times(text, STAYS), 1);
});
