// The portal in memory (fake-portal.ts) behind real https, for a check of the adapter on a stand:
//   STAND_CERT=cert.pem STAND_KEY=key.pem STAND_PORT=39443 [STAND_LAST=5000] tsx test/stand-portal.ts
// The webhook is https://localhost:<port>/rest/50/secretkey/ (BB is started with NODE_EXTRA_CA_CERTS=cert.pem). People act
// through /control: {"do":"say","args":[100,7,"привет"]}; {"do":"state"} shows the messages and the number of calls;
// {"do":"slow","method":"im.v2.File.upload","ms":70000} makes the portal think that long.
import {readFileSync} from "node:fs";
import {createServer} from "node:https";
import {FakePortal, WEBHOOK} from "./fake-portal";

const portal = new FakePortal(), slow = new Map<string, number>();
// A portal started anew must not repeat the numbers the bridge has already seen.
portal.last = Number(process.env.STAND_LAST ?? portal.last); portal.event = Number(process.env.STAND_LAST ?? 0);
const deeds: Record<string, (...args: any[]) => unknown> = {
  say: (...a) => (portal.say as any)(...a), change: (id, text) => portal.change(id, text), erase: id => portal.erase(id), press: (id, title, by) => portal.press(id, title, by),
  join: (chat, user) => portal.join(chat, user), file: (id, name, body, extra, base64) => { portal.files[id] = {name, ...(extra && {extra}), body: base64 ? Buffer.from(body, "base64") as any : body}; }, link: to => { portal.link = to; }, redirect: to => { portal.redirect = to; },
  trouble: (method, how) => { portal.trouble[method] = how; },
};
createServer({cert: readFileSync(process.env.STAND_CERT!), key: readFileSync(process.env.STAND_KEY!)}, async (request, response) => {
  const parts: Buffer[] = []; for await (const part of request) parts.push(part);
  const body = Buffer.concat(parts).toString(), path = request.url!;
  const reply = (status: number, value: unknown) => response.writeHead(status, {"content-type": "application/json"}).end(JSON.stringify(value));
  try {
    if (path === "/control") {
      const q = JSON.parse(body);
      if (q.do === "state") return reply(200, {subscribed: portal.subscribed, waiting: portal.queue.length, calls: Object.fromEntries(Object.entries(Object.groupBy(portal.calls, c => c.method)).map(([k, v]) => [k, v!.length])), messages: portal.messages.slice(-(q.last ?? 30)), files: Object.fromEntries(Object.entries(portal.files).map(([k, f]) => [k, [f.name, f.body.length]]))});
      if (q.do === "slow") { slow.set(q.method, q.ms); return reply(200, {}); }
      return reply(200, {result: deeds[q.do](...q.args ?? []) ?? null});
    }
    const there = WEBHOOK.replace(/\/rest\/.*/, "") + path, method = path.split("/").at(-1)!;
    await new Promise(r => setTimeout(r, slow.get(method) ?? 0));
    const got = await portal.fetch(there, {body});
    const headers: Record<string, string> = {}; got.headers.forEach((v, k) => { headers[k] = v; });
    // Links to files name the portal itself.
    const data = Buffer.from(await got.arrayBuffer());
    response.writeHead(got.status, headers).end(headers["content-type"]?.includes("json") ? data.toString().replaceAll("portal.example", request.headers.host!) : data);
  } catch (error) { if (path === "/control") reply(500, {error: String(error)}); else request.socket.destroy(); }
}).listen(Number(process.env.STAND_PORT ?? 39443), "127.0.0.1");
