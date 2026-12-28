// A Bitrix24 portal in memory, answering as the live one did on the check of 23.12.2026: one queue of events per user,
// buttons that say their words from the one who pressed, no event for a mention of someone outside the task's chat.
export const WEBHOOK = "https://portal.example/rest/50/secretkey/";
type Message = {id: number; chat: number; author: number; text: string; params: Record<string, any>; files?: any[]; at?: number};
export class FakePortal {
  users: Record<number, any> = {50: {id: 50, name: "Агент", type: "user"}, 7: {id: 7, name: "Хозяин", type: "user"}, 9: {id: 9, name: "Мира", type: "user"},
    11: {id: 11, name: "Гость", type: "extranet", extranet: true}, 12: {id: 12, name: "По ссылке", type: "guest"}};
  chats: Record<number, {id: number; type: string; name: string; entityType: string; entityId: string; users: number[]}> = {
    100: {id: 100, type: "private", name: "", entityType: "", entityId: "", users: [50, 7]},
    101: {id: 101, type: "private", name: "", entityType: "", entityId: "", users: [50, 9]},
    42: {id: 42, type: "chat", name: "Стройка", entityType: "", entityId: "", users: [50, 7, 9, 11, 12]},
    43: {id: 43, type: "chat", name: "Чужой чат", entityType: "", entityId: "", users: [50, 9]},
    44: {id: 44, type: "tasksTask", name: "Смета", entityType: "TASKS_TASK", entityId: "501", users: [7]}};
  departments: any[] = [{ID: "1", NAME: "Компания"}, {ID: "5", NAME: "Проекты", PARENT: "1"}, {ID: "8", NAME: "Сметы", PARENT: "5"}, {ID: "6", NAME: "Кадры", PARENT: "1"}];
  staff: any[] = [{ID: "9", ACTIVE: true, NAME: "Мира", LAST_NAME: "Тестова", WORK_POSITION: "инженер", UF_DEPARTMENT: [8], USER_TYPE: "employee"}];
  /** By number. The chat of a task is `chat`; whoever has a part in it is in the chat too. */
  tasks: Record<number, {id: number; chat: number; at: number; createdBy: number; responsibleId: number; auditors: number[]; group: number}> = {501: {id: 501, chat: 44, at: 0, createdBy: 7, responsibleId: 7, auditors: [], group: 0}};
  groups: Record<number, {IS_EXTRANET: string}> = {};
  /** What one search costs the portal, in seconds. */
  searchCost = 0.02; now = () => Date.now();
  task(id: number, chat: number, people: number[], group = 0) {
    this.chats[chat] = {id: chat, type: "tasksTask", name: "Задача " + id, entityType: "TASKS_TASK", entityId: String(id), users: people};
    return this.tasks[id] = {id, chat, at: this.now(), createdBy: people[0], responsibleId: people.at(-1)!, auditors: [], group};
  }
  messages: Message[] = []; calls: {method: string; params: any}[] = []; subscribed = false;
  queue: any[] = []; files: Record<string, {name: string; body: string; extra?: object}> = {};
  /** Breaks the next call of a method: an error of the portal, or a break of the line before or after the work is done. */
  trouble: Record<string, {error?: string; status?: number; line?: "refused" | "lost"; always?: true}> = {};
  /** The key is in the link too, as on the live portal. */
  redirect?: string; link?: string;
  /** How many people the portal gives at once, whatever is asked. */
  pageMax = 200;
  last = 1000; event = 0;
  private dialog(id: string) { const n = Number(id.replace(/^chat/, "")); return id.startsWith("chat") ? this.chats[n] : Object.values(this.chats).find(c => c.type === "private" && c.users.includes(n))!; }
  private happened(type: string, chat: number, data: object) {
    const c = this.chats[chat];
    if (!this.subscribed || !c.users.includes(50)) return;
    const {users, ...shown} = c;
    this.queue.push({eventId: ++this.event, type, date: new Date().toISOString(), data: {chat: {...shown, dialogId: c.type === "private" ? String(users.find(u => u !== 50)) : "chat" + chat}, language: "ru", additionalMessages: [], ...data}});
  }
  say(chat: number, author: number, text: string, params: Record<string, any> = {}, more: object = {}) {
    if (text.length > 20_006) text = text.slice(0, 20_000) + " (...)";   // silently, as the portal does
    const m: Message = {id: ++this.last, chat, author, text, params, at: this.now()};
    const task = this.chats[chat].entityType === "TASKS_TASK" && this.tasks[Number(this.chats[chat].entityId)]; if (task) task.at = this.now();
    if (params.FILE_ID) m.files = params.FILE_ID.map((id: string) => ({id: Number(id), name: this.files[id].name, size: Buffer.byteLength(this.files[id].body), type: "file", extension: this.files[id].name.split(".").pop(), ...this.files[id].extra}));
    this.messages.push(m);
    const original = params.REPLY_ID && this.messages.find(x => x.id === Number(params.REPLY_ID));
    this.happened("ONIMV2MESSAGEADD", chat, {message: {id: m.id, chatId: chat, authorId: author, date: new Date().toISOString(), text, isSystem: author === 0, forward: null, params: {...params, ...(params.KEYBOARD && {KEYBOARD: params.KEYBOARD.BUTTONS})}, ...more}, user: this.users[author],
      additionalMessages: original ? [{id: original.id, authorId: original.author, text: original.text}] : []});
    return m.id;
  }
  /** Meetings by number: who is invited and how they have answered. The chat of a meeting is made by the portal. */
  meetings: Record<number, {id: number; people: [number, string][]}> = {};
  meeting(id: number, chat: number, people: [number, string][]) {
    this.chats[chat] = {id: chat, type: "calendar", name: "Встреча " + id, entityType: "CALENDAR", entityId: String(id), users: people.map(([one]) => one)};
    return this.meetings[id] = {id, people};
  }
  /** The portal's own program writes the results of a call: the blocks are of the live message's kinds, the words are invented. */
  results(chat: number, call: number, blocks: object[] = [{MESSAGE: "[B]Итоги[/B]"}, {MESSAGE: "1. Смету сдаёт [USER=9]Мира[/USER]"}], params: object = {}) {
    this.users[866] = {id: 866, name: "Программа портала", type: "bot", bot: true};
    return this.say(chat, 866, `Программа проанализировала [URL=/call/${call}]звонок №${call}[/URL]`, {COMPONENT_PARAMS: {SYNC_MESSAGE_CODE: "x", SYNC_MESSAGE_TYPE: "SYNC_ANALYSIS"}, ATTACH: [{ID: 1, DESCRIPTION: "", COLOR: "#000000", BLOCKS: blocks}], ...params});
  }
  change(id: number, text: string) { const m = this.messages.find(x => x.id === id)!; m.text = text; this.happened("ONIMV2MESSAGEUPDATE", m.chat, {message: {id, chatId: m.chat, authorId: m.author, text, isSystem: false, params: {}}, user: this.users[m.author]}); }
  erase(id: number) { const m = this.messages.find(x => x.id === id)!; this.happened("ONIMV2MESSAGEDELETE", m.chat, {messageId: id, user: this.users[m.author]}); }
  join(chat: number, user: number) { this.chats[chat].users.push(user); this.happened("ONIMV2JOINCHAT", chat, {user: this.users[user]}); }
  press(id: number, title: string, by: number) {
    const m = this.messages.find(x => x.id === id)!, b = m.params.KEYBOARD.BUTTONS.find((x: any) => x.TEXT === title);
    return this.say(m.chat, by, b.ACTION_VALUE);
  }
  private run(method: string, p: any): unknown {
    switch (method) {
      case "user.current": return {ID: "50", NAME: "Агент", LAST_NAME: ""};
      case "im.v2.Event.subscribe": return this.subscribed = true;
      case "im.v2.Event.unsubscribe": this.subscribed = false; this.queue = []; return true;
      case "im.v2.Event.get": {
        if (p.offset) this.queue = this.queue.filter(e => e.eventId >= p.offset);
        const events = this.queue.slice(0, p.limit ?? 100);
        return {events, nextOffset: events.length ? events.at(-1).eventId + 1 : p.offset ?? 0, hasMore: this.queue.length > events.length};
      }
      case "im.message.add": if (!this.dialog(p.DIALOG_ID).users.includes(50)) throw "CANCELED"; if (p.REPLY_ID && !this.messages.some(m => m.id === p.REPLY_ID)) throw "REPLY_ACCESS_ERROR"; return this.say(this.dialog(p.DIALOG_ID).id, 50, p.MESSAGE, {...(p.REPLY_ID && {REPLY_ID: String(p.REPLY_ID)}), ...(p.KEYBOARD && {KEYBOARD: p.KEYBOARD})});
      case "im.message.update": { const m = this.messages.find(x => x.id === p.MESSAGE_ID); if (!m || m.author !== 50) throw "CANT_EDIT_MESSAGE"; if (p.MESSAGE === "") { this.messages.splice(this.messages.indexOf(m), 1); return true; } if (p.MESSAGE) m.text = p.MESSAGE; if (p.KEYBOARD) m.params.KEYBOARD = p.KEYBOARD === "N" ? undefined : p.KEYBOARD; return true; }
      case "im.message.delete": { const i = this.messages.findIndex(x => x.id === p.MESSAGE_ID); if (i < 0) throw "MESSAGE_NOT_FOUND"; this.messages.splice(i, 1); return true; }
      case "im.message.like": case "im.dialog.writing": return true;
      case "im.dialog.users.list": return this.dialog(p.DIALOG_ID).users.filter(id => id > (p.LAST_ID ?? 0)).sort((a, b) => a - b).slice(0, Math.min(p.LIMIT || 50, this.pageMax)).map(id => ({internal_account: true, ...this.users[id], id}));
      case "im.dialog.messages.get": if (p.LAST_ID) {
        const older = this.messages.filter(x => x.chat === this.dialog(p.DIALOG_ID).id && x.id < p.LAST_ID).slice(-p.LIMIT).reverse();
        return {messages: older.map(x => ({id: x.id, author_id: x.author, date: new Date().toISOString(), text: x.text, params: x.params})), users: [...new Set(older.map(x => x.author))].filter(Boolean).map(id => this.users[id]), files: older.flatMap(x => x.files ?? [])};
      } else { const m = this.messages.filter(x => x.chat === this.dialog(p.DIALOG_ID).id && x.id > p.FIRST_ID).slice(0, p.LIMIT); return {messages: m.map(x => ({id: x.id, author_id: x.author, date: new Date().toISOString(), text: x.text, params: x.params})), users: [...new Set(m.map(x => x.author))].filter(Boolean).map(id => this.users[id]), files: m.flatMap(x => x.files ?? [])}; }
      case "im.v2.File.upload": { const id = String(900 + Object.keys(this.files).length); this.files[id] = {name: p.fields.name, body: Buffer.from(p.fields.content, "base64").toString()}; return {file: {id: Number(id)}, messageId: this.say(this.dialog(p.dialogId).id, 50, p.fields.message ?? "", {FILE_ID: [id]})}; }
      case "im.v2.File.download": if (!this.files[p.fileId]) throw "FILE_NOT_FOUND"; return {downloadUrl: this.link ?? WEBHOOK + "download/?token=" + p.fileId};
      case "im.dialog.get": { const c = this.dialog(p.DIALOG_ID); return {id: c.id, name: c.name, entity_type: c.entityType, entity_id: c.entityId}; }
      case "tasks.task.list": return {tasks: Object.values(this.tasks).filter(t => t.id > p.filter[">ID"] && t.at > Date.parse(p.filter[">ACTIVITY_DATE"])).sort((a, b) => a.id - b.id).slice(0, 50)
        .map(t => ({id: String(t.id), chatId: String(t.chat), activityDate: new Date(t.at).toISOString(), createdBy: String(t.createdBy), responsibleId: String(t.responsibleId), auditors: t.auditors.map(String), accomplices: []}))};
      case "tasks.task.get": { const t = this.tasks[p.taskId]; return {task: {id: String(t.id), title: "Задача " + t.id, groupId: String(t.group), createdBy: String(t.createdBy), responsibleId: String(t.responsibleId), auditors: t.auditors.map(String), accomplices: []}}; }
      case "sonet_group.get": return this.groups[p.FILTER.ID] ? [{ID: String(p.FILTER.ID), ...this.groups[p.FILTER.ID]}] : [];
      // As the live one on 28.12: the raw words are searched, a system line of the same mention is found too.
      case "im.dialog.messages.search": {
        const found = this.messages.filter(m => m.chat === Number(p.CHAT_ID) && (!p.SEARCH_MESSAGE || m.text.includes(p.SEARCH_MESSAGE)) && (!p.DATE_FROM || m.at! >= Date.parse(p.DATE_FROM)));
        const up = (p.ORDER?.ID ?? p["ORDER[ID]"]) === "ASC"; found.sort((a, b) => up ? a.id - b.id : b.id - a.id);
        return {messages: found.slice(0, Number(p.LIMIT ?? 50)).map(m => ({id: m.id, chatId: m.chat, authorId: m.author, date: new Date(m.at!).toISOString(), text: m.text, isSystem: m.author === 0, forward: null, params: m.params}))};
      }
      case "batch": {
        const out: any = {result: {}, result_error: {}, result_time: {}};
        for (const [name, line] of Object.entries(p.cmd as Record<string, string>)) {
          const [inner, query] = line.split("?"), params = Object.fromEntries(new URLSearchParams(query)), t = this.trouble[inner + ":" + params.CHAT_ID] ?? this.trouble[inner];
          this.calls.push({method: "batch:" + inner, params});
          if (t?.error) out.result_error[name] = {error: t.error}; else out.result[name] = this.run(inner, params);
          out.result_time[name] = {duration: this.searchCost};
        }
        // PHP gives an empty list where nothing is named.
        for (const key of Object.keys(out)) if (!Object.keys(out[key]).length) out[key] = [];
        return out;
      }
      case "v3:tasks.task.chat.message.send": {
        const t = this.tasks[p.fields.taskId]; if (!t) throw "BITRIX_REST_V3_EXCEPTION_ACCESSDENIEDEXCEPTION";
        if (!this.chats[t.chat].users.includes(50)) { this.chats[t.chat].users.push(50); t.auditors.push(50); }
        this.say(t.chat, 50, p.fields.text); return {result: true};
      }
      case "calendar.event.getbyid": { const m = this.meetings[p.id]; return m ? {ID: String(m.id), PARENT_ID: String(m.id), IS_MEETING: true, ATTENDEE_LIST: m.people.map(([id, status]) => ({id, entryId: "1", status}))} : null; }
      case "department.get": return this.departments.slice(p.start ?? 0, (p.start ?? 0) + 50);
      // As the documentation says: fifty at once, the department itself without those under it.
      case "user.get": return this.staff.filter(u => (p.filter.ACTIVE === undefined || u.ACTIVE === p.filter.ACTIVE) && (!p.filter.ID || p.filter.ID.map(String).includes(u.ID)) &&
        (!p.filter.UF_DEPARTMENT || u.UF_DEPARTMENT.some((d: number) => p.filter.UF_DEPARTMENT.includes(d)))).slice(p.start ?? 0, (p.start ?? 0) + 50);
      default: throw "ERROR_METHOD_NOT_FOUND";
    }
  }
  fetch = (async (url: any, init: any) => {
    const at = String(url);
    if (at.includes("/download/?token=") && this.redirect) return new Response(null, {status: 302, headers: {location: this.redirect}});
    if (at.startsWith("http://127.0.0.1")) return new Response("внутренняя страница");
    if (at.includes("/download/?token=")) return new Response(this.files[at.split("token=")[1]].body);
    const third = WEBHOOK.replace("/rest/", "/rest/api/");
    if (!at.startsWith(WEBHOOK) && !at.startsWith(third)) throw Error("не тот адрес");
    const method = at.startsWith(third) ? "v3:" + at.slice(third.length) : at.slice(WEBHOOK.length), params = JSON.parse(init.body), t = this.trouble[method];
    this.calls.push({method, params});
    if (t && !t.always) delete this.trouble[method];
    if (t?.line === "refused") throw Object.assign(TypeError("fetch failed"), {cause: {code: "ECONNREFUSED"}});
    if (t?.error) return Response.json({error: t.error, error_description: "подробности портала"}, {status: t.status ?? 400});
    try {
      const result = this.run(method, params);
      if (t?.line === "lost") throw Object.assign(TypeError("fetch failed"), {cause: {code: "ECONNRESET"}});
      return Response.json({result, time: {}});
    } catch (error) { if (typeof error === "string") return Response.json({error: method.startsWith("v3:") ? {code: error, message: "подробности"} : error}, {status: 400}); throw error; }
  }) as typeof fetch;
}
