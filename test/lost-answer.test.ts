import test from "node:test";
import assert from "node:assert/strict";
import {createServer} from "node:http";
import type {AddressInfo} from "node:net";
import {telegram} from "../adapters";
import {TelegramFailure} from "../model";

/** A messenger that answers a send after `delay`; without a delay it drops the connection. */
async function messenger(delay?:number) {
  const got:string[]=[];
  const server=createServer((req,res)=>{ req.resume().on("end",()=>{ got.push(req.url!.split("/").at(-1)!);
    if (delay===undefined) {req.socket.destroy();return;}
    setTimeout(()=>res.end(JSON.stringify({ok:true,result:{message_id:7}})),delay); }); });
  await new Promise<void>(done=>server.listen(0,"127.0.0.1",done));
  const root=`http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {got,root,close:()=>new Promise(done=>{server.closeAllConnections();server.close(done);})};
}
const failure=(p:Promise<unknown>)=>p.then(()=>assert.fail("sent"),(e:TelegramFailure)=>e);

test("the bridge stops in the middle of a send: the send is let finish and its receipt is known", async () => {
  const m=await messenger(300), stop=new AbortController();
  try {
    const sent=telegram(async()=>"t",stop.signal,15_000,()=>1,async()=>m.root)<{message_id:number}>("sendMessage",{text:"Готово."});
    setTimeout(()=>stop.abort(),100);
    assert.equal((await sent).message_id,7);
    // One that has not started stays here, and may go after the start.
    const late=await failure(telegram(async()=>"t",stop.signal,15_000,()=>1,async()=>m.root)("sendMessage",{text:"Ещё."}));
    assert.equal(late.notSent,true); assert.deepEqual(m.got,["sendMessage"]);
  } finally { await m.close(); }
});

test("a stop waits for a send no longer than BB lets it, and for nothing else", async () => {
  const m=await messenger(20_000), stop=new AbortController(), at=Date.now();
  try {
    const api=telegram(async()=>"t",stop.signal,15_000,()=>1,async()=>m.root);
    const read=failure(api("getChat",{})).then(()=>Date.now()-at), sent=failure(api("sendMessage",{text:"Готово."}));
    setTimeout(()=>stop.abort(),50);
    assert.ok(await read<1500);
    const e=await sent; assert.equal(e.ambiguous && !e.notSent,true);   // not known whether it arrived
    const took=Date.now()-at; assert.ok(took>3500 && took<4900,String(took));
  } finally { await m.close(); }
});

test("no connection is «did not leave»; a connection that broke is «not known»", async () => {
  const m=await messenger(), api=(root:string)=>telegram(async()=>"t",new AbortController().signal,5_000,()=>1,async()=>root);
  const broke=await failure(api(m.root)("sendMessage",{text:"Готово."})); assert.deepEqual([broke.ambiguous,broke.notSent],[true,false]);
  await m.close();
  assert.equal((await failure(api(m.root)("sendMessage",{text:"Готово."}))).notSent,true);
});

test("the token cannot be read at a start: an answer has not left, a read says what is wrong as before", async () => {
  const api=telegram(async()=>{throw Error("bot_configuration_unavailable");},new AbortController().signal,5_000,()=>1);
  const e=await failure(api("sendMessage",{text:"Готово."})); assert.deepEqual([e.code,e.notSent],["bot_configuration_unavailable",true]);
  await assert.rejects(api("getChat",{}),e=>!(e instanceof TelegramFailure) && (e as Error).message==="bot_configuration_unavailable");
});
