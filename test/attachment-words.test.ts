import assert from "node:assert/strict";
import { test } from "node:test";
import { localArtifacts, withoutArtifactLinks } from "../telegram-ux";
import { routedCaption } from "../routed-message";
import { rulesNote } from "../rights";

const strip = (text: string) => withoutArtifactLinks(text, localArtifacts(text, {relative: true}));

// 21.12: «Подробно — в PDF [«Что я умею»](…).» reached the chat as «Подробно — в PDF .».
test("an attached link inside a sentence keeps its words; a link on its own line is the file's title", () => {
  assert.equal(strip("Подробно, с примерами — в PDF [«Что я умею»](outputs/a1b2/what-i-can.pdf)."),
    "Подробно, с примерами — в PDF «Что я умею».");
  assert.equal(strip("Подробно — в PDF [](outputs/a1b2/what-i-can.pdf)."), "Подробно — в PDF.", "an empty label leaves no stray space");
  assert.equal(strip("Готово.\n[Отчёт за неделю](/srv/example/outputs/report.pdf)\nДальше текст."), "Готово.\n\nДальше текст.");
  assert.equal(strip("Схемы:\n- [Вариант 1](outputs/a1b2/one.png)\n- [Вариант 2](outputs/a1b2/two.png)"), "Схемы:\n- \n- ");
  assert.equal(strip("[Один](outputs/a1b2/one.png) [Два](outputs/a1b2/two.png)\nТекст."), " \nТекст.", "a line of files is not a sentence");
  assert.equal(strip("Смотри ![схема](outputs/a1b2/one.png) выше."), "Смотри  выше.", "an image's alt text is not the agent's words");
  assert.equal(strip("Ссылка на сайт [пример](https://example.org) остаётся."), "Ссылка на сайт [пример](https://example.org) остаётся.");
});

test("a single file's caption keeps the words of a link inside a sentence", () => {
  const text = "Итоги недели — в [отчёте](/srv/example/outputs/report.pdf), главное: **сроки**.";
  assert.match(routedCaption(text, localArtifacts(text))!, /Итоги недели — в отчёте, главное: <b>сроки<\/b>\./);
});

test("the chat's kind chosen by the owner when the agent was added comes with every group turn", () => {
  const base = {title: "Пример", role: "access" as const, senderName: "Владелец"};
  assert.match(rulesNote({...base, mode: "work"}), /Вид этого чата \(выбрал владелец при добавлении\): рабочий чат/);
  assert.match(rulesNote({...base, mode: "general"}), /Вид этого чата \(выбрал владелец при добавлении\): общий вид/);
  assert.doesNotMatch(rulesNote(base), /Вид этого чата/, "not chosen — no line");
});
