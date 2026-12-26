import { useEffect, useRef, useState } from "react";
import { useComposer, useRpc } from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "./server";
import { browserName, canSign, newWindowKey, signWords, windowKey, type WindowKey } from "./window-key";

type Draft = { text: string; files: number; at: number };
type View = { here: boolean; state: "new" | "asked" | "confirmed" | "refused"; code?: string; english?: boolean };

/** Over the message box of a group's thread: signs what the owner sends from here, and asks once to confirm this browser. */
export function OwnerWindow() {
  const rpc = useRpc<typeof rpcContract>(), composer = useComposer();
  const thread = composer.scope.kind === "thread" ? composer.scope.threadId : null;
  const mine = useRef<WindowKey | undefined>(undefined), now = useRef(thread);
  /** What the box held as it was emptied: one of these is what BB says a moment later that it has sent. */
  const last = useRef<Draft | null>(null), left = useRef<Draft[]>([]);
  const [view, setView] = useState<View | null>(null), [busy, setBusy] = useState(false), [failed, setFailed] = useState<"error" | "too_many" | null>(null);
  const [unsigned, setUnsigned] = useState(false), [keys, setKeys] = useState(canSign());
  now.current = thread;

  const files = composer.draft.attachments.length;
  // Before the next effect: another thread's box may already hold a saved draft.
  useEffect(() => { last.current = null; left.current = []; }, [thread]);
  useEffect(() => {
    if (composer.text.trim() || files) last.current = { text: composer.text, files, at: Date.now() };
    else if (last.current) { left.current = [...left.current, { ...last.current, at: Date.now() }].slice(-5); last.current = null; }
  }, [composer.text, files]);

  async function look(): Promise<View | undefined> {
    if (!thread) return;
    if (canSign()) try { mine.current ??= await windowKey(); } catch { setKeys(false); }
    const seen = await rpc.call("windowState", { thread, key: mine.current?.key ?? null });
    if (now.current !== thread) return;   // another thread is open by now
    setView(seen);
    return seen;
  }
  useEffect(() => { setView(null); setFailed(null); setUnsigned(false); void look().catch(() => undefined); }, [thread]);
  // The answer comes in Telegram.
  useEffect(() => {
    if (view?.state !== "asked") return;
    const timer = setInterval(() => void look().catch(() => undefined), 3000);
    return () => clearInterval(timer);
  }, [view?.state, thread]);

  useEffect(() => {
    if (!thread) return;
    return composer.onSubmitted(() => {
      // The box may already hold the next words, or be emptied by hand before: the bridge takes only what was really sent.
      const drafts = left.current.filter(one => Date.now() - one.at < 60_000);
      if (!drafts.length && last.current) drafts.push(last.current);
      left.current = [];
      void (async () => {
        const seen = view?.state === "confirmed" ? view : await look(), key = mine.current;
        if (!seen?.here || seen.state !== "confirmed") return;
        const said = key ? await Promise.all(drafts.map(async one => {
          const { ok } = await rpc.call("windowSaid", await signWords(key, thread, one.text, one.files)); return ok;
        })) : [];
        if (now.current !== thread) return;
        // Two sent in a row: the second may reach BB later, with a word of its own that it was sent.
        if (said.some(Boolean)) left.current = [...drafts.filter((_, n) => !said[n]), ...left.current].slice(-5);
        setUnsigned(!said.some(Boolean));
        if (!said.some(Boolean)) await look();
      })().catch(() => { if (now.current === thread) setUnsigned(true); });
    });
  }, [thread, composer.key, view]);

  async function ask() {
    setBusy(true); setFailed(null);
    try {
      if (!mine.current || view?.state === "refused") mine.current = await newWindowKey();
      const answer = await rpc.call("windowAsk", { key: mine.current.key, ...browserName() });
      if (answer.reason) setFailed("too_many");
      setView(old => old && { ...old, state: answer.state, code: answer.code });
    } catch { setFailed("error"); } finally { setBusy(false); }
  }

  if (!view?.here || view.state === "confirmed" && !unsigned) return null;
  const t = (ru: string, en: string) => (view.english ? en : ru);
  return (
    <div className="px-3 py-2 text-sm text-muted-foreground flex flex-wrap items-center gap-2" role="status">
      {view.state === "confirmed" ? (
        <span>{t("Последнее сообщение ушло без подписи этого окна: в нём нет ваших прав, рабочие инструменты могут быть закрыты. Отправьте его ещё раз.",
          "The last message went without this window's signature: it does not carry your rights, the working tools may be closed. Send it once more.")}</span>
      ) : view.state === "asked" ? (
        <span>
          {t("Код ", "Code ")}<b className="text-foreground">{view.code}</b>
          {t(". Выберите его в личке с ботом в Telegram.", ". Choose it in your private chat with the bot in Telegram.")}
        </span>
      ) : !keys ? (
        <span>{t("Написанное здесь не считается вашими словами. Подтвердить, что пишете вы, можно в обычном окне браузера, открыв BB по адресу с https.",
          "What is written here does not count as your words. To confirm it is you, open BB by its https address in an ordinary browser window.")}</span>
      ) : (
        <>
          <span>{t("Написанное здесь идёт без ваших прав: не видно, что пишете вы, и рабочие инструменты закрыты.", "What is written here goes without your rights: it is not known that it is you, and the working tools are closed.")}</span>
          <button className="underline text-foreground" disabled={busy} onClick={() => void ask()}>{t("Подтвердить в Telegram", "Confirm in Telegram")}</button>
        </>
      )}
      {failed && <span>{failed === "too_many" ? t("Вопросов за час уже три, следующий можно задать позже.", "There were three questions this hour already, ask again later.")
        : t("Не получилось, попробуйте ещё раз.", "It did not work, try again.")}</span>}
    </div>
  );
}
