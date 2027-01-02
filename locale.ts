// Telegram texts are written in Russian; English replaces them through this table.
export type Language = "ru" | "en";
export const english: Record<string, string> = {
  "Ответь командой на элемент недавнего альбома в этой теме.": "Reply with the command to an item from a recent album in this topic.",
  "Telegram скопировал только часть альбома. Автоматического повтора не будет.": "Telegram copied only part of the album. No automatic retry is scheduled.",
  "Telegram не подтвердил доставку альбома.": "Telegram did not confirm album delivery.",
  "Не удалось подтвердить доставку альбома.": "Album delivery could not be confirmed.",
  "Получен дополнительный элемент уже принятого альбома. Порядок мог измениться. Пришлите полный альбом новым сообщением.": "An extra item arrived after the album was accepted. The order may have changed. Send the complete album in a new message.",

  "Сначала выбери чат в /chats.": "Select a chat with /chats first.",
  "В очереди": "Queued",
  "Запускается": "Starting",
  "Останавливается": "Stopping",
  "Сейчас ничего не выполняется.": "Nothing is running now.",
  "Этот проект используется в группе. Выбери другой проект.": "This project is used in a group. Choose another project.",
  "Можно сменить модель или продолжить эту переписку с другим агентом.": "Change the model or continue this conversation with another agent.",
  "Другой агент → сохранить историю": "Another agent → keep history",
  "Получаю файл из Telegram…": "Receiving the file from Telegram…",
  "Работаю над задачей…": "Working on the task…",
  "Думаю над ответом…": "Thinking about the answer…",
  "Ответ на это сообщение не отправился из-за сбоя. Напишите, пожалуйста, ещё раз.":
    "The answer to this message was not sent because of a failure. Please write again.",
  "❓ Агентство: нужен ответ": "❓ Agency: answer needed",
  "Агентство · уведомление": "Agency · notice",
  "Уведомления Tasks будут приходить в тему своего проекта. Это проверка доставки, не настоящая задача.": "Tasks notifications will arrive in their project topic. This is a delivery check, not a real task.",
  "Проверка настройки": "Setup check",
  "<b>🧭 Рабочее пространство BB</b>\n\n": "<b>🧭 BB workspace</b>\n\n",
  "\n\nВ темах проектов — чаты BB, отчёты агентов и уведомления Tasks.": "\n\nProject topics hold BB chats, agent reports and Tasks notifications.",
  "\n📱 SMS — коды и сообщения на телефон.": "\n📱 SMS — codes and messages sent to your phone.",
  "\n\n/project — привязать новую тему\n/chats — чаты BB\n/model — агент и модель\n/tasks — активные задачи\n/menu — управление": "\n\n/project — bind a new topic\n/chats — BB chats\n/model — agent and model\n/tasks — active tasks\n/menu — controls",
  "</b>\n\nЗдесь появляются события задач и отчёты агентов этого проекта: кто закончил работу, кто ждёт ответа, что остановилось.\n\n/menu — управление чатом BB\n/new — новая сессия\n/chats — подключиться к существующему чату\n/model — агент и модель\n/tasks — задачи проекта\n\nКакие события присылать, настраивается на странице плагина, вкладка «События».": "</b>\n\nTask events and agent reports for this project appear here: who finished, who is waiting for you, what stopped.\n\n/menu — BB chat controls\n/new — new session\n/chats — connect an existing chat\n/model — agent and model\n/tasks — project tasks\n\nChoose which events to send on the plugin page, Events tab.",
  "✅ Готово, бот привязан к тебе. Напиши сюда, в этот чат, любой вопрос или задачу — отвечу здесь же.": "✅ Done, the bot is linked to you. Write any question or task here, in this chat — I will answer right here.",
  "✅ Готово, бот привязан к тебе. Сюда будут приходить уведомления. Чтобы писать агенту отсюда, включи в настройках бота общение из Telegram.": "✅ Done, the bot is linked to you. Notifications will come here. To write to the agent from here, turn on chatting from Telegram in the bot's settings.",
  "Темы проектов появятся здесь в течение минуты.": "Project topics will appear here within a minute.",
  "✚ Новый чат": "✚ New chat",
  "💬 Чаты": "💬 Chats",
  "📍 Текущий": "📍 Current",
  "📖 Последний ответ": "📖 Last reply",
  "📁 Раздел": "📁 Section",
  "🤖 Агент / модель": "🤖 Agent / model",
  "⏹ Остановить": "⏹ Stop",
  Отключиться: "Disconnect",
  "📂 Все проекты": "📂 All projects",
  "Открыть чат в BB": "Open chat in BB",
  "⚠️ BB был перезапущен во время обработки сообщения. Исход действия не подтверждён. Открой /chats и проверь чат перед повторной отправкой.":
    "⚠️ BB restarted while processing the message. The outcome is unconfirmed. Open /chats and check before sending again.",
  "⚠️ Не удалось подтвердить действие. Проверь /status и /chats перед повтором; подробности доступны в BB.":
    "⚠️ Could not confirm the action. Check /status and /chats before retrying; details are available in BB.",
  "📂 Выбери проект. Новая тема будет привязана к нему.\n\nВнутри проекта: «Новый чат» или «Чаты» → подключиться → написать сообщение.\n/tasks — задачи; /menu — управление чатом.":
    "📂 Choose a project to bind this topic.\n\nInside a project: New chat or Chats → connect → send a message.\n/tasks — tasks; /menu — chat controls.",
  "\n\nСообщение здесь продолжит этот чат. Другие чаты проекта не пересылаются.":
    "\n\nMessages here continue this chat. Other project chats are not forwarded.",
  "✚ Новый чат: напиши первое сообщение.\nНастройки: ":
    "✚ New chat: send your first message.\nSettings: ",
  "по умолчанию BB": "BB default",
  "\nРаздел: ": "\nSection: ",
  "выбран в меню": "selected in menu",
  "корень проекта": "project root",
  "Чат отключён. Выбери «Новый чат» или «Чаты».":
    "Chat disconnected. Choose New chat or Chats.",
  "← Назад": "← Previous",
  "Далее →": "Next →",
  "В меню": "Menu",
  "💬 Чаты проекта\nВыбери чат, чтобы посмотреть его состояние и подключиться.\nСтраница ":
    "💬 Project chats\nChoose a chat to inspect its status and connect.\nPage ",
  "Раздел существующего чата сохраняется. Нажми «Новый чат», затем выбери раздел.":
    "An existing chat keeps its section. Choose New chat, then select a section.",
  "📁 Где создать новый чат?\nИнструкции и файлы будут взяты из выбранного каталога.":
    "📁 Where should the new chat be created?\nInstructions and files come from the selected directory.",
  "Корень проекта": "Project root",
  "Модель текущего чата можно выбрать ниже. Другой агент выбирается для нового чата.":
    "Choose the current chat model below. A different agent starts a new chat.",
  "Модель текущего чата": "Current chat model",
  "Другой агент → новый чат": "Different agent → new chat",
  "🤖 Агент для нового чата. Его модели берутся из настроек BB.":
    "🤖 Agent for the new chat. Models come from BB settings.",
  "По умолчанию BB": "BB default",
  "Модель ": "Model ",
  "Применится к текущему чату, когда он свободен.":
    "Applies to the current chat when it is idle.",
  "Применится к новому чату.": "Applies to the new chat.",
  "Кнопка устарела. Открой /menu.": "This button has expired. Open /menu.",
  "Меню отправлено в тему «": "Menu sent to topic “",
  "». Для отдельного разговора создай тему Telegram и выбери в ней /project.":
    "”. For a separate conversation, create a Telegram topic and use /project there.",
  "Не смог передать это сообщение:":
    "I couldn't pass this message on:",
  "Это сообщение так и не ушло агенту, написано":
    "This message has still not reached the agent; written on",
  "Оно сохранено, пробую дальше. Можно не ждать: начни новый разговор в /menu, и оно уйдёт туда.":
    "It is kept and I go on trying. You need not wait: start a new conversation in /menu and it goes there.",
  "Так и не узнал, дошло ли до агента это сообщение, написано":
    "I still don't know whether the agent got this message; written on",
  "Второй раз сам не отправляю. Если ответа нет, отправь его ещё раз.":
    "I don't send it twice on my own. If there is no answer, send it again.",
  "За ним в этой теме ждут ещё:":
    "Waiting after it in this topic:",
  "Не отправлять":
    "Don't send",
  "Не отправлять:":
    "Don't send:",
  "голосовое":
    "voice message",
  "Ждут отправки агенту:":
    "Waiting to be sent to the agent:",
  "Остановка их не отменяет, для этого кнопка у каждого.":
    "Stopping does not call them off; each has its own button for that.",
  "Показаны последние, без кнопки ещё:":
    "The latest are shown; without a button:",
  "Проверил: агент это сообщение не получил. Не отправляю.":
    "Checked: the agent did not get this message. I am not sending it.",
  "Хорошо, это сообщение не отправлю.":
    "All right, I won't send this message.",
  "Это сообщение уже не ждёт.":
    "This message is no longer waiting.",
  "Это сообщение уже отменено.":
    "This message has already been called off.",
  "Это сообщение уже не ждёт: передать его не вышло.":
    "This message is no longer waiting: it could not be passed on.",
  "Оно уже передано агенту. Остановить работу — /stop.":
    "The agent already has it. To stop the work use /stop.",
  "Не знаю, взял ли агент это сообщение: связь оборвалась при передаче. Сам второй раз не отправлю. Если агент его взял, останови работу через /stop.":
    "I don't know whether the agent got this message: the connection broke while passing it on. I won't send it again on my own. If the agent has it, stop the work with /stop.",
  "агент ждёт ответа на вопрос":
    "the agent waits for an answer to its question",
  "Агент ждёт ответа на вопрос. Ответь ему, и файл уйдёт сам: я его сохранил.":
    "The agent waits for an answer to its question. Answer it and the file goes by itself: I have kept it.",
  "Решение по запросу не принято: связь оборвалась. Нажми кнопку под запросом или напиши ещё раз.":
    "The decision on the request was not taken: the connection broke. Press the button under the request or write again.",
  "Пока не знаю, создан ли новый чат для этого сообщения. Проверяю сам, второй раз не отправляю.":
    "I do not know yet whether a new chat was made for this message. I am checking and will not send it twice.",
  "BB создал новый чат для этого сообщения, но работу в нём за 10 минут не начал. Больше его не жду. Повтори это сообщение — оно пойдёт в другой чат. Если первый чат всё же начнёт позже, поручение может выполниться дважды.":
    "BB made a new chat for this message but has not begun work in it for 10 minutes. I am not waiting for it any longer. Send this message again: it goes to another chat. If the first chat does begin later, the request may be done twice.",
  "Следующие твои сообщения уйдут туда сами.": "Your next messages go there by themselves.",
  "BB создал новый чат для этого сообщения, но работу в нём не начал. Начнёт ли позже, неизвестно. Сам второй раз не отправлю.":
    "BB made a new chat for this message but has not begun work in it. Whether it will later is not known. I will not send it a second time.",
  "Сообщение принято и ждёт: машина, на которой работает агент, не на связи. Оно уйдёт агенту само, когда связь вернётся.": "The message is taken and waits: the machine the agent works on is not connected. It goes to the agent by itself when the connection is back.",
  "Агент не получил это сообщение: не удалось подготовить для него рабочее место. Отправь его ещё раз.": "The agent did not get this message: its workspace could not be made ready. Send it again.",
  "Агент не получил это сообщение: его разговор уже закончен. Если оно ещё нужно, отправь его снова.": "The agent did not get this message: its conversation is over. If it is still needed, send it again.",
  "Агент так и не получил это сообщение: его машина не была на связи больше суток. Отправь его ещё раз, когда она вернётся.": "The agent did not get this message after all: its machine was not connected for more than a day. Send it again when the machine is back.",
  "Агент не начал работу: его машина была не на связи.": "The agent did not begin its work: its machine was not connected.",
  "Агент не начал работу: не удалось подготовить для него рабочее место.": "The agent did not begin its work: its workspace could not be made ready.",
  "Хорошо, эти сообщения не отправлю.": "All right, I won't send these messages.",
  "С этим сообщением уйдут и другие, написанные рядом. Отправь /stop: там кнопка, которая отменяет их все.": "Other messages written next to this one go with it. Send /stop: it has a button that calls them all off.",
  "сообщение": "message",
  "сообщения": "messages",
  "сообщений": "messages",
  ", последнее:": ", the last:",
  "До агента не дошёл ответ на вопрос": "The agent did not get the answer to the question",
  "Не знаю, дошёл ли до агента ответ на вопрос": "It is not known whether the agent got the answer to the question",
  "Если он ещё нужен, напишите его сообщением.": "If it is still needed, send it as a message.",
  "Агент задал вопрос, но показать его здесь не вышло. Ответить на него можно в BB.": "The agent has asked a question, but it could not be shown here. You can answer it in BB.",
  "Агент задал вопрос, но показать его здесь не вышло: не удалось узнать, к какой просьбе он относится. Спросите агента сообщением, что он хотел узнать.":
    "The agent has asked a question, but it could not be shown here: which request it belongs to is not known. Ask the agent in a message what it wanted to know.",
  "Агент задал вопрос, но показать его здесь не вышло. Спросите агента сообщением, что он хотел узнать.":
    "The agent has asked a question, but it could not be shown here. Ask the agent in a message what it wanted to know.",
  "Агент задал вопрос, но показать его здесь не вышло: не удалось узнать, к какой просьбе он относится. Ответить на него можно в BB.":
    "The agent has asked a question, but it could not be shown here: which request it belongs to is not known. You can answer it in BB.",
  "Для этого сообщения создано несколько чатов, и какой из них верный, я не знаю. Выбери нужный в /menu.":
    "Several chats were made for this message and I do not know which one is right. Choose it in /menu.",
  "Это сообщение агент получил в новом чате, но в теме уже идёт другой разговор. Открыть тот чат можно в /menu.":
    "The agent got this message in a new chat, but another conversation goes on in this topic. You can open that chat in /menu.",
  "Вопрос агента уже закрыт, поэтому эти слова ответом на него не стали. Передал их агенту обычным сообщением.":
    "The agent's question is already closed, so these words did not become its answer. I passed them to the agent as an ordinary message.",
  "Не получилось передать ваше сообщение — повторите его, пожалуйста.":
    "I couldn't pass your message on — please send it again.",
  "Разговор этого чата был в архиве и ещё не вернулся. Сообщение не потеряно: передам его, как только разговор вернётся.":
    "This chat's conversation was archived and is not back yet. Your message is not lost: I'll pass it on as soon as the conversation is back.",
  "Разговор, к которому привязан этот чат, удалён или не восстанавливается, поэтому сообщение не передано. Выберите «Новый чат» или «Чаты» и отправьте его ещё раз.":
    "The conversation this chat was linked to has been deleted or cannot be restored, so your message was not passed on. Choose “New chat” or “Chats” and send it again.",
  "Сейчас не могу ответить: меня ещё не до конца настроили. Я уже сообщил тем, кто меня настраивает.":
    "I can't answer right now: my setup isn't finished yet. I've already told the people who set me up.",
  "Сначала привяжи эту тему командой /project. В теме SMS сообщения не отправляются агенту.":
    "First bind this topic using /project. Messages in the SMS topic are not sent to an agent.",
  "Неизвестная команда. /menu — управление, /say /команда — отправить команду как текст агенту.":
    "Unknown command. /menu — controls; /say /command — send a command as text to the agent.",
  "Транскрибация сейчас недоступна. Отправь текст.":
    "Transcription is currently unavailable. Send text.",
  "Не удалось распознать голос. Сообщение не передано помощнику. Можно отправить текст. Ограничение голосовых: 10 минут и 15 МБ.":
    "Could not transcribe the recording. Send text or check BB transcription settings. Limit: 10 minutes and 15 MB.",
  "Голосовое сохранено целиком как файл. Автоматическое распознавание доступно для записей до 10 минут и 15 МБ.":
    "Voice recording saved in full as a file. Automatic transcription supports recordings up to 10 minutes and 15 MB.",
  "🎙 Распознано:\n": "🎙 Transcribed:\n",
  "Отправь текст или голосовое сообщение. Вложения пока открывай в BB.":
    "Send text or a voice message. Open attachments in BB for now.",
  "В чате есть вопрос. Ответь через кнопку или ответом на его карточку. Если форма сложная — открой BB.":
    "The chat has a question. Use a button or reply to its card. Open BB for complex forms.",
  "📨 Сообщение принято BB. Ответ придёт сюда.\n/stop — остановить, /menu — текущий чат.":
    "📨 BB received your message. The reply will arrive here.\n/stop — stop; /menu — current chat.",
  "\n\nПодключение будет пересылать новые ответы и вопросы этого чата в текущую тему.":
    "\n\nConnecting forwards new replies and questions from this chat into this topic.",
  Подключиться: "Connect",
  "Последний ответ": "Last reply",
  "← Чаты": "← Chats",
  "Этот чат уже подключён к другой теме. Сначала отключи его там.":
    "This chat is already connected to another topic. Disconnect it there first.",
  "Смена модели доступна после завершения или остановки текущего запуска.":
    "You can change the model after the current run finishes or stops.",
  "Модель выбрана: ": "Model selected: ",
  "📖 Последний ответ\n\n": "📖 Last reply\n\n",
  "В этом чате ещё нет ответа.": "This chat has no reply yet.",
  "Остановить текущий запуск? Чат и история сохранятся.":
    "Stop the current run? The chat and history will remain.",
  "Да, остановить": "Yes, stop",
  Назад: "Back",
  "Останавливаю.": "Stopping.",
  "Ответ принят.": "Answer received.",
  "Вопрос относится к прежнему подключению. Открой /menu.":
    "This question belongs to a previous connection. Open /menu.",
  "Этот вопрос уже закрыт.": "This question is already closed.",
  "Для этого вопроса выбери кнопку или открой BB.":
    "Choose a button or open BB for this question.",
  "❓ Вопрос\n": "❓ Question\n",
  "Требуется разрешение\n": "Permission required\n",
  "Разрешить один раз": "Allow once",
  Отказать: "Deny",
  "\n\nМожно ответить текстом через «Ответить» на это сообщение.":
    "\n\nYou can answer by replying to this message.",
  "\n\nНесколько вопросов: открой форму в BB.":
    "\n\nMultiple questions: open the form in BB.",
  "Эта форма открывается в BB.": "Open this form in BB.",
  "⚠️ Запуск завершился ошибкой. Подробности в BB.":
    "⚠️ The run failed. See details in BB.",
  "⏹ Запуск остановлен.": "⏹ Run stopped.",
  "Остановлено.": "Stopped.",
  "К прежнему разговору:": "About the former conversation:",
  "Пока не могу взяться за это:": "I cannot start on this yet:",
  "Сообщение сохранил, пробую снова сам и отвечу, когда получится.": "The message is kept; I keep trying and will answer when it works.",
  "нужен ответ": "answer needed",
  "Чат BB": "BB chat",
  Управление: "Controls",
  "В планах": "Backlog",
  "К выполнению": "To do",
  "В работе": "In progress",
  "Нужна проверка": "In review",
  Завершено: "Done",
  Отменено: "Cancelled",
  "🧪 Проверка уведомлений": "🧪 Notification test",
  "🔴 Ошибка исполнителя": "🔴 Worker error",
  "🆕 Новая задача": "🆕 New task",
  "▶️ Исполнитель начал работу": "▶️ Worker started",
  "📅 Изменён срок": "📅 Due date changed",
  "👀 Нужна проверка": "👀 Review needed",
  "✅ Задача завершена": "✅ Task completed",
  "⏹ Задача отменена": "⏹ Task cancelled",
  "🔄 Статус задачи": "🔄 Task status",
  "</b>\nСтатус: ": "</b>\nStatus: ",
  "🧭 Навигация": "🧭 Navigation",
  "\n\nВ темах проектов — чаты BB и уведомления Tasks.\n📱 SMS — коды и сообщения на телефон.\n\n/project — привязать новую тему\n/chats — чаты BB\n/model — агент и модель\n/tasks — активные задачи\n/menu — управление":
    "\n\nProject topics contain BB chats and Tasks notifications.\n📱 SMS — phone messages and codes.\n\n/project — bind a new topic\n/chats — BB chats\n/model — agent and model\n/tasks — active tasks\n/menu — controls",
  "<b>📱 SMS</b>\n\nЗдесь будут новые сообщения на телефон и кнопки копирования кодов.":
    "<b>📱 SMS</b>\n\nNew phone messages and code-copy buttons appear here.",
  "</b>\n\nЗдесь появляются события задач этого проекта.\n\n/menu — управление чатом BB\n/new — новая сессия\n/chats — подключиться к существующему чату\n/model — агент и модель\n/tasks — задачи проекта\n\nВ Telegram приходят только ответы подключённого чата и события Tasks.":
    "</b>\n\nTask events for this project appear here.\n\n/menu — BB chat controls\n/new — new session\n/chats — connect to an existing chat\n/model — agent and model\n/tasks — project tasks\n\nOnly connected chat replies and Tasks events are delivered to Telegram.",
  "Открыть BB": "Open BB",
  "Открыть в BB": "Open in BB",
  "🔌 Подключить здесь": "🔌 Connect here",
  "Открыть Telegram Projects": "Open Telegram Projects",
  "Открыть ": "Open ",
  Принято: "Received",
  "Синхронизация проектов ещё не настроена.":
    "Project sync has not been configured yet.",
  "📂 Проекты\n\n": "📂 Projects\n\n",
  "\n\nОткрой нужную тему в списке тем бота.\n/tasks — активные задачи в текущей теме.":
    "\n\nOpen the project in the bot’s topic list.\n/tasks — active tasks in this topic.",
  "Список задач пока недоступен.": "The task list is currently unavailable.",
  "в планах": "backlog",
  "к выполнению": "to do",
  "в работе": "in progress",
  "нужна проверка": "in review",
  "\n⚠️ Данные давно не обновлялись.":
    "\n⚠️ This data has not been updated recently.",
  "Активные задачи": "Active tasks",
  "Активных задач нет.": "No active tasks.",
  "\n\nЕщё ": "\n\nAnother ",
  " — в BB.": " — in BB.",
  "\n📂 Проекты: ": "\n📂 Projects: ",
  "\nСинхронизация: ": "\nSync: ",
  "\n📂 Синхронизация проектов ещё не подключена":
    "\n📂 Project sync is not connected yet",
  "📱 SMS на телефон · проверка оформления": "📱 Phone SMS · layout test",
  "📱 SMS на телефон": "📱 Phone SMS",
  "От: <b>": "From: <b>",
  "На номер: <code>": "To number: <code>",
  "Получено на Mini: ": "Received on Mini: ",
  "Код ": "Code ",
  Код: "Code",
  "<i>Это демонстрация, не настоящий код входа.</i>":
    "<i>This is a demo, not a real login code.</i>",
  "\n… Полный текст сохранён на Mini.": "\n… Full text is saved on Mini.",
  "📋 Скопировать код ": "📋 Copy code ",
  "📋 Скопировать код": "📋 Copy code",
  "✅ Бот работает на Mac mini\n📱 SMS: Новофон → Mini → Telegram\n🔒 Только твой личный чат\nВ очереди: ":
    "✅ Bot running on Mac mini\n📱 SMS: Novofon → Mini → Telegram\n🔒 Your private chat only\nQueued: ",
  "\nПоследняя ошибка: ": "\nLast error: ",
  "Проверка сервиса": "Service test",
  "Не получилось довести эту задачу до результата. Напишите, если она ещё нужна, — сделаю заново.":
    "I could not bring this task to a result. Write if you still need it — I will do it again.",
  "номер Новофона": "Novofon number",
  "Проверка оформления. Код подтверждения: 123456. Это не настоящий код входа.":
    "Layout test. Verification code: 123456. This is not a real login code.",
  "готов к сообщению": "ready",
  выполняется: "running",
  запускается: "starting",
  "ожидает запуска": "pending",
  останавливается: "stopping",
  ошибка: "error",
  "окружение BB": "BB environment",
  "не указан": "unspecified",
  нет: "none",
  "данные устарели": "stale data",
  работает: "running",
  "\nСрок: ": "\nDue: ",
  "\nСрок снят": "\nDue date removed",
};
Object.assign(english, {
  "🖥 Сервер": "🖥 Server",
  "🎭 Профиль": "🎭 Profile",
  "🖥 Сервер: ": "🖥 Server: ",
  "нет папки проекта": "no project folder",
  "Сервер существующего чата сохраняется. Для другой машины создай новый чат.":
    "Existing chats keep their server. Create a new chat for another machine.",
  "🖥 Где запустить новый чат? Модели и профили будут взяты с выбранной машины.":
    "🖥 Where should the new chat run? Models and profiles come from that machine.",
  "На выбранном сервере для этого провайдера профили не найдены. Будет использован агент по умолчанию.":
    "No profiles were found for this provider on the selected server. The default agent will be used.",
  "Для этой машины ещё не настроена папка проекта в BB. Добавь источник проекта и повтори выбор сервера.":
    "This machine has no project folder configured in BB yet. Add a project source and select the server again.",
  "Страница ": "Page ",
  "🎭 Выбери профиль агента для нового чата. Модель уже выбрана.":
    "🎭 Choose an agent profile for the new chat. The model is already selected.",
  "Не удалось загрузить профили CLI Agents для выбранного раздела. Повтори выбор или используй настройки по умолчанию.":
    "Could not load CLI Agents profiles for this section. Retry or use defaults.",
  Повторить: "Retry",
  "🤖 Провайдер: ": "🤖 Provider: ",
  "🧠 Модель: ": "🧠 Model: ",
  "🎭 Профиль: ": "🎭 Profile: ",
  "📁 Раздел: ": "📁 Section: ",
  "Напиши первое сообщение, чтобы начать.": "Send your first message to start.",
});
export function translate(language: Language, text: string) {
  return language === "en" ? (english[text] ?? text) : text;
}
