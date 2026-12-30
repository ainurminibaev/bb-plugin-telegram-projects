# Telegram Bridge for BB — use BB agent threads from Telegram

Send a file or a follow-up from Telegram to a BB thread and receive the result in the chat where you asked. This fork connects a personal bot to an existing assistant conversation and supports group topics and channel publishing. For the complete assistant, start with [Personal Agent for BB](https://github.com/ainurminibaev/bb-personal-assistant).

**Русский.** Telegram-мост для BB связывает личный чат с рабочим тредом. Отправь документ боту с телефона, получи результат в Telegram и продолжи тот же разговор в BB. Для группы можно подключить отдельную тему. Условия установки и отличия форка описаны в [FORK.md](FORK.md).

### Follow up on a group task

In the private bot chat or your paired BB coordinator thread, ask the assistant to remind the group at a specific time if a requested PDF or an owner decision is still outstanding. For a request sent from BB, the confirmation stays in BB. In Telegram the reminder replies to the original task. To fulfil a PDF request, the requester or owner can use Telegram’s Reply on the task or on the bot’s response and attach the PDF. The bridge checks the current permissions before sending a reminder.

В личке бота или в рабочем треде помощника в BB можно попросить «Если к пяти PDF ещё не пришёл, напомни в группе». При обращении из BB подтверждение остаётся в BB. Автор поручения или владелец может приложить PDF ответом на исходное сообщение или ответ бота. В назначенное время мост проверит именно это поручение и права в теме. Если файл уже пришёл, группа не получит лишнее сообщение.

## Upstream Telegram Projects documentation

[![BB](https://img.shields.io/badge/BB-%3E%3D0.43-blue.svg)](https://getbb.app)
[![Plugin SDK](https://img.shields.io/badge/Plugin%20SDK-%3E%3D0.4.87-green.svg)](https://getbb.app)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

Work with your BB agents from Telegram. Every BB project gets its own topic in a private chat with your bot: agents report there when they finish, stop or need an answer, Tasks events arrive in the same place, and you can talk to any BB thread by text or voice.

**English** · [Русский](#русский)

## What you get

- **Agent reports.** When an agent finishes a turn, waits for your answer or stops, its project topic gets a card with the project, section, thread, agent and time. The reply is collapsed; Telegram renders its tables, headings, code and lists natively.
- **Summaries.** Instead of the full reply, a BB model of your choice can write 3–6 points: what was done, the result, what needs attention. You pick provider, model and reasoning with BB's own model picker.
- **Connect from the report.** «🔌 Connect here» binds the reported thread to the topic. Your next messages go to that agent, and its answers come back to Telegram.
- **Chat with BB.** Start a new chat or connect an existing one in any project topic. Voice messages are transcribed by BB's transcription service.
- **Tasks events.** New tasks, status changes, completion, due dates and worker errors from the BB Tasks plugin.
- **Event rules.** Turn every agent and Tasks event on or off, with or without sound, for all projects or selected ones.
- **Project Folders aware.** Hiding a project or section in Projects & Sections removes its topic from Telegram.
- **Russian or English.** The plugin page, the bot menu, topic introductions, cards and bot messages follow the selected language.

## Setup

1. Create a bot with [@BotFather](https://t.me/BotFather). In *Bot Settings → Threads Settings* turn **Threaded Mode** on and **Disallow users to create new threads** off.
2. Install the plugin and open **Telegram** in the BB sidebar.
3. **Connection** tab: paste the bot token and press *Check and save token*. Alternatively store the token in Env Catalog under `TELEGRAM_BOT_TOKEN` (the name is a setting).
4. **General** tab: turn on *Project sync* and save.
5. **Connection** tab → *Owner*: enter your numeric Telegram ID, then open the shown link or send `/start <code>` to the bot. The code works only for this account; without an ID there is no code, unless you choose to link whoever sends it first. An installer does the same with `bb telegram-projects expect-owner --id <ID> [--name "<name>"]`. The bot answers only this Telegram account from then on.
6. **Overview** tab: press *Create topics*. One topic per BB project appears in the bot chat, plus a navigation topic.

## Bot commands

Commands work inside a project topic. The bot menu in Telegram is built from the same list, and the Overview tab shows whether Telegram serves it.

| Command | What it does |
| --- | --- |
| `/menu` | Topic card: connected chat, server, agent, model, section and controls |
| `/project` | Bind this topic to a BB project |
| `/new` | The next message starts a new BB thread |
| `/chats` | Find and connect an existing thread |
| `/history` | Last reply of the connected thread |
| `/stop` | Stop the agent after confirmation |
| `/disconnect` | Unbind the thread; history stays in BB |
| `/model`, `/profile`, `/section`, `/server` | Agent, model, CLI profile, folder and machine for a new chat |
| `/tasks` | Open tasks of the topic's project |
| `/use <thread-id>`, `/say <text>` | Connect a thread by ID; send text that starts with `/` |

## Requirements and costs

- BB 0.43 or later. The bot polls Telegram from the BB server, so the server needs outbound access to `api.telegram.org`. No webhook and no public port.
- Your own Telegram bot. Messages of connected chats, agent reports and task titles are sent to Telegram.
- Optional plugins: **Tasks** for task events, **Projects & Sections** for sections and hiding, **CLI Agents** for native agent profiles, **Env Catalog** for storing the token.
- Summaries and voice use the BB providers and transcription service you configured, with their usage costs.
- Telegram cannot hide a topic in a private bot chat, so hiding a project deletes its topic with its history; showing it again creates a new topic. *Delete topics of deleted projects* works the same way and can be turned off.

## Privacy

The bot token is stored as a secret plugin setting or read from Env Catalog; it is never returned to the plugin page. In a private chat only the paired Telegram account can use the assistant. In a group, the owner configures the topic, who can call the assistant, and whether ordinary messages provide context. Agent output for summaries is sent only to the BB model you choose.

## Advanced

- **Time zone** (General tab): times in cards use the BB server's zone unless you set one, for example `Europe/London`.
- **Companion service** (General → Advanced): a folder where the plugin writes its topic list and reads incoming messages of a companion process, plus an optional SMS topic. Not needed for normal use.
- CLI: `bb telegram-projects status|sync|test <project-id>|bind <project-id|navigation|sms> <topic-id>|chat-status|chat-forget <topic-id>`.

## Development

```sh
npm install
npm run check   # TypeScript
npm test        # unit tests
npm run build   # bb plugin build
```

[Changelog](CHANGELOG.md) · [Architecture](docs/architecture.md) · [Contributing](CONTRIBUTING.md) · [License: MIT](LICENSE)

---

## Русский

Работайте с агентами BB из Telegram. У каждого проекта BB своя тема в личном чате с вашим ботом: туда приходят отчёты агентов (закончил, остановился, ждёт ответа) и события Tasks, а с любым тредом BB можно переписываться текстом или голосом.

### Что умеет

- **Отчёты агентов** с проектом, разделом, тредом, агентом и временем; ответ свёрнут, таблицы, заголовки и код Telegram рисует сам.
- **Саммери** вместо полного ответа: выбранная в родном селекторе BB модель пишет 3–6 пунктов.
- **«🔌 Подключить здесь»** подключает тред из отчёта к теме, дальше переписка идёт с этим агентом.
- **Чат с BB**: новый чат или подключение к существующему, голос распознаёт BB.
- **События Tasks** и **правила событий**: каждое событие отдельно, со звуком или без, для всех или выбранных проектов.
- **Связь с Projects & Sections**: скрытый проект или раздел убирает свою тему.
- **Русский или английский**: страница, меню бота, вступления тем, карточки и сообщения бота переключаются вместе.

### Как подключить

1. Создайте бота в [@BotFather](https://t.me/BotFather), включите **Threaded Mode** и выключите **Disallow users to create new threads**.
2. Установите плагин и откройте **Telegram** в боковом меню BB.
3. Вкладка **Подключение**: вставьте токен и нажмите «Проверить и сохранить токен» или положите его в Env Catalog под именем `TELEGRAM_BOT_TOKEN`.
4. Вкладка **Общие**: включите «Синхронизацию проектов».
5. Вкладка **Подключение** → «Владелец»: укажите свой числовой Telegram ID, затем откройте ссылку или отправьте боту `/start <код>`. Код действует только для этого аккаунта; без ID кода нет, если не выбрать «привязать первого с кодом». Установщик делает то же командой `bb telegram-projects expect-owner --id <ID> [--name "<имя>"]`. Дальше бот отвечает только этому аккаунту.
6. Вкладка **Обзор**: нажмите «Создать темы».

Требования, стоимость и ограничения — в английском разделе выше: свой бот, исходящий доступ сервера BB к Telegram, необязательные плагины Tasks, Projects & Sections, CLI Agents и Env Catalog. В личном чате с ботом Telegram умеет только удалять темы, поэтому скрытие проекта удаляет его тему вместе с историей.

### Recovery routing (personal.4)
Retry notices require the queued retry to belong to the same original Telegram
task; exhausted or unrelated retries do not promise automatic recovery. A late
child completion that produces no public activity no longer creates a generic
progress message. Actual subsequent work and final results still appear.

### Привязка тестовой группы

Для группы подготовьте отдельный рабочий BB-тред в проекте с подходящими для её участников инструкциями и доступами. Владелец личного бота должен быть создателем или администратором группы. Из BB вызовите `bb plugin rpc call telegram-projects bindGroupTopic --input-file group.json --json`. Пример содержимого файла:

```json
{"confirm":true,"chatId":-1001234567890,"topicId":3,"threadId":"thr_example","ownerOnly":true,"requireMention":true}
```

Для обычной группы укажите topicId 0. Параметр ownerOnly ограничивает отправителей владельцем, requireMention требует тег, адресованную команду или ответ на сообщение бота. Telegram определяет, какие сообщения придут боту, с учётом privacy mode и прав администратора. Для отключения вызовите unbindGroupTopic с confirm, chatId и topicId. Другой топик требует другого рабочего треда.

Для вызовов другими участниками, включая персональный список разрешённых пользователей, настройте [изолированный исполнитель](docs/isolated-groups.md) и заново привяжите тему. Старые поручения участников в локальной очереди отменяются до запуска модели.

После назначения проекта группе он исчезает из личного меню выбора проекта. Уже выданные кнопки также проверяют назначение при нажатии. Для личных поручений используйте отдельную папку проекта. Отвязка топика сохраняет прежнее назначение проекта, поскольку в нём остаются история и рабочие файлы.

### Контекст рабочей темы

В bindGroupTopic параметр includeTopicContext включает буфер последних 24 текстов и подписей темы (до 600 символов каждый). Обычная реплика сохраняется без вызова модели. Для рабочего чата задайте requireMention=true: только обращение по тегу или ответ боту от разрешённого человека запускает отдельный тред темы. При requireMention=false каждое текстовое сообщение разрешённого человека запускает ход. ownerOnly=true разрешает владельца и пользователей из необязательного allowedSenderIds (числовые Telegram ID). ownerOnly=false разрешает всем участникам. Ранее подключённые темы продолжают без буфера. Для контекста Telegram должен доставлять сообщения людей: проверьте права бота в группе или Privacy Mode. Учтите, что Telegram назначает видимость на уровне группы; плагин сохраняет реплики только явно привязанной темы. Сообщите участникам, какие темы подключены. При смене политики или отключении темы буфер очищается. Уже отправленные в групповой BB-тред вопросы и цитаты остаются в его истории.

Для текстовой или голосовой правки выберите «Ответить» на сообщение бота в теме. В режиме обращения тег повторять не нужно. Мост проверяет право участника и передаёт расшифровку в тред темы вместе с идентификатором исходного сообщения. Голосовые без обращения в этом режиме не обрабатываются.

PDF для групповой темы сохраняйте под новым именем в outputs рабочего окружения и дайте в итоговом ответе Markdown-ссылку с абсолютным путём. Мост отправит документ в тему и сохранит квитанцию с идентификатором сообщения и суммой SHA-256 отправленных байтов. При ответе на PDF тред получит путь и сумму для проверки версии.

Опция политики темы searchableHistory=true вместе с includeTopicContext=true добавляет локальный полнотекстовый поиск SQLite FTS5. По умолчанию поиск выключен. После включения поступившие тексты и подписи сохраняются в индексе только этой темы, до 4096 символов на сообщение. Разрешённый текстовый вопрос автоматически ищет по словам несколько более ранних совпадений вне недавнего буфера. В тред попадают до пяти цитат и ссылки на исходные сообщения супергруппы. У разрешённого голосового вопроса поисковый запрос берётся из расшифровки. Записи старше 30 дней исключаются из выдачи и удаляются из рабочего индекса при запуске и затем раз в час. Отдельные приватные снимки и ранее отправленные цитаты в BB имеют собственный срок жизни. Смена политики и отвязка темы очищают её рабочую историю.

### Примеры для правок в теме

Ответьте на PDF бота голосовым или текстом «Сейчас скину примеры», затем пришлите фото или документы в ту же тему. Бот ждёт до 90 секунд. После последнего вложения достаточно четырёх секунд тишины. Фраза «всё, делай» завершает сбор сразу. Если вы одновременно дали два поручения, отправляйте материалы ответом на сообщение с соответствующим поручением.

При включённом контексте темы можно сначала отправить альбом, затем в течение двух минут ответить голосовым на PDF бота со словами «используй эти примеры». Для одного автора мост учитывает до десяти последних фото и документов. Если подходят несколько отдельных наборов, он попросит указать нужный. Для явно выбранного файла можно ответить на него текстом с тегом бота. Байты поступают через настроенный локальный Bot API на машину привязанного группового треда. Если скачивание не удалось, бот сообщает об ошибке до передачи поручения модели.

В привязанной групповой теме при обработке разрешённого обращения отображается стандартный индикатор Telegram «печатает». Для фонового сбора контекста и ожидания обещанных файлов он не включается.
Перед передачей поручения в BB бот также отвечает «⏳ Готовлю ответ…» в той же теме без звукового уведомления. После результата мост удаляет этот статус.


### Group history, channel administration and attachment storage

The bridge records the project when the owner binds a group thread. If the thread moves to another project, the bridge cancels pending delivery, including a prepared reply. Bind the intended thread again before resending the request. When upgrading an older installation with multiple registered group projects, renew those topic bindings once so the bridge can verify each project.

Bind a normal group with `topicId=0`. Enable `includeTopicContext`, `searchableHistory` and `retainFullHistory` for a searchable archive from the point of observation. Telegram Bot API does not backfill earlier history. The agent in the bound thread can run `bb telegram-projects search-history <words>`; `--replies-to [CHAT:]MESSAGE` lists the answers to a message and to those answers, and `--short` reads one chat in a row over a period, a line per message. Unbinding removes the scope's local index. Changing its audience or owner resets the index to avoid disclosing previous conversations.

Configure the bot/owner/channel triple under managedChannels and run the inspectChannelRights RPC. The owner needs to be a Telegram channel administrator. For a manually published text post the bot needs can_edit_messages. Give the assistant an unambiguous target. An earlier message, message link or forward may identify it. Manual edits never grant deletion rights to that post.

The local inbox is temporary storage. Save durable files into the project. Hourly maintenance removes completed managed downloads after 30 days, or oldest first above 8 GiB, with a minimum age of one day. Unknown legacy entries and busy thread trees are retained; the storage target is therefore a soft cap.

For private employee settings, per-group administration and scoped action adapters, see [Employee and group setup](docs/employee-policy.md).


### Private owner forums and group attachments

Use the administrative `bindGroupTopic` RPC with `ownerSharedProject: true` and `ownerOnly: true` to attach a named topic in a private owner forum to a dedicated root thread in the assistant's existing project. The forum must contain only its paired owner (the creator) and the bot. The bridge verifies the audience before starting a turn and before sending each result. A changed audience revokes the pending delivery. The paired owner's ordinary private chat and project menus stay available.

After the first topic is bound, the owner can request a new topic from the forum or from an original message in the bot's private chat. If the project has multiple configured owner forums, give the exact forum name or a private forum link in the original private message. From a bound topic, the destination is always that topic’s forum. Specify the title and optionally the exact first message. The bot needs permission to manage topics. Each confirmed creation and delivery has a single receipt.

For an ordinary or isolated group in mention mode, the administrator can optionally set `addressName` when binding a topic. Only the exact name at the start followed by a comma or colon addresses the bot this way. The normal sender gate still applies. Telegram must deliver ordinary messages to the bot for this feature.

Photos and supported image documents in an addressed message or a same-topic reply arrive as native image inputs. An unambiguous owner request to respond to a named participant can also select that participant's recent reply attachment from the same topic when topic context is enabled. The bridge asks for a direct reply when it finds multiple matching attachments. A requested PDF, JPG or PNG in the worker's `outputs/` directory can be returned as an attachment in the original topic.

In the paired owner's existing private BB chat, forum commands work without model tool dispatch:

- `/topic_create Title | Forum | First message` creates a new topic immediately. The forum can be omitted when there is only one eligible forum. Use an exact title or a private forum link to choose among several. Use a link when forum titles match. The first message is optional.
- `/topic_close https://t.me/c/123456/42` pauses a managed topic and keeps its history.
- `/topic_reopen https://t.me/c/123456/42` reopens the topic.
- `/topic_delete https://t.me/c/123456/42` immediately deletes exactly the specified Telegram topic, all its messages and the bridge's searchable history for that topic. The separate BB thread and its history remain. A topic name by itself is insufficient.

Confirm from the paired owner's original chat on the preview card. Closing or deleting waits for that topic's active jobs, reminders and deliveries to drain. An unconfirmed Telegram operation is held for manual verification and is never repeated automatically. Existing bindings and the owner's private BB history remain in place. In a delegated work forum, a newly created topic requires its own administrative worker binding before it can receive new work.

### Forum defaults and delegated topic management

The administrator can call `setForumTopicDefaults` with `confirm: true`, the exact `chatId`, a bound `sourceTopicId`, `enabled: true` and optional lists of Telegram user IDs in `managers` (create), `closeManagers` (close and reopen), and `deleteManagers` (delete). Each list defaults to empty. This copies routing and context settings for new topics seen by this bot. Existing topic bindings and explicit unbinds take precedence. Pass `enabled: false` to stop inheritance. The template must be a closed owner-only forum topic or an isolated work topic with an owner topic-manager project. A new work topic needs a distinct isolated executor for its exact chat and topic IDs. The bridge can name the topic before that executor is configured. It starts collecting context after binding.

An admitted manager can enter `/topic_create@bot_username Title` in a bound forum topic. In a private chat, use `/topic_create Title | Exact forum name or link | First message`. The first message is optional. Delegated private requests require a forum selection. A paired owner can omit the forum if exactly one eligible configured forum exists. The bridge checks current admission, delegation, forum membership and the Telegram rights of both the owner and the bot. A verified request creates the topic without a second confirmation. `/topic_close@bot_username` and `/topic_reopen@bot_username` target the current topic. In private, use the exact topic link. `/topic_delete@bot_username https://t.me/c/123456/42` requires one exact topic link, explicit delete delegation and current Telegram delete rights. The same exact-link requirement applies in private. A direct, authorized Telegram command is sufficient. Old confirmation cards expire when this behavior first goes live.

Each receiving bridge instance uses one bot token. To address multiple bots in the same work group, give each bot its own receiving instance, group policy and isolated executor. With mention mode enabled, a reply to a bot is addressed to that bot even if it also mentions a different bot. Telegram has to deliver an update before a bot can route it or collect its context. See the [Telegram delivery rules](https://core.telegram.org/bots/faq#what-messages-will-my-bot-get).

### Telegram albums

Photo and document albums are collected by bot, chat, topic, sender and
`media_group_id`. The bridge sorts elements by `message_id` and submits one
BB request. A replay of one Telegram update leaves the request unchanged. Two
messages that contain the same Telegram file remain two positions. A nearby
text message follows the ordinary text route. The existing trigger and access
policy still applies to group albums.

Telegram supplies no final-element marker. The bridge waits for 2.5 seconds
of inactivity, for up to 8 seconds from the first item. A new item received
before the worker actually takes the album is still included. If a new item
arrives after handoff, the bridge sends one warning in the original route,
withholds any result it has yet to send, and never opens a second task.
Already delivered results remain in the chat. Send the complete album as a
new message if the warning appears.

An addressed answer with a homogeneous set of files uses `sendMediaGroup`
with the original reply address. Put per-file captions in the Markdown link
labels. Any prose outside those links stays a separate reply. Telegram
requires document albums to contain only documents.

In the paired owner's chat, reply to a recent album item with `/copyalbum`
to copy that album as-is within the same topic. Telegram preserves the album
but the copy has no native reply address. Use `/replyalbum` to resend the same
bot's files as an addressed reply instead. Protected media cannot be re-sent
through these commands. They use up to 24 hours of scoped album metadata.
A partial or uncertain copy does not retry automatically.
