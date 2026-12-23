import {telegramNumbers,telegramPlace,type ChannelPerson,type DeliveryPlace} from "./place";
import type {ScheduleAddress,ScheduleRun} from "./schedule-delivery";

// What is kept on disk about a schedule's delivery names its channel, and the ids are strings: an address saved today is
// read as it is when the bridge serves several channels. The code itself counts in Telegram's numbers; this file is the
// only place where one becomes the other.

const TELEGRAM="telegram";
type Placed={channel:"telegram";chat:number;topic:number;replyTo?:number;by?:number};
type OnDisk<T extends Placed>=Omit<T,"channel"|"chat"|"topic"|"replyTo"|"by">&DeliveryPlace&{by?:ChannelPerson};
type Out=ScheduleRun["outs"][number];
type StoredOut=Omit<OnDisk<Out>,"messageIds">&{messageIds:string[]};
export type StoredAddress=Omit<ScheduleAddress,"by"|"places">&{by:ChannelPerson;places:OnDisk<ScheduleAddress["places"][number]>[]};
export type StoredRun=Omit<ScheduleRun,"outs"|"notice">&{outs:StoredOut[];notice?:Omit<NonNullable<ScheduleRun["notice"]>,"to">&{to:ChannelPerson}};

const person=(id:number):ChannelPerson=>({channel:TELEGRAM,id:String(id)});
const place=<T extends Placed>({channel:_,chat,topic,replyTo,by,...rest}:T)=>
  ({...telegramPlace(chat,topic,replyTo),...rest,...(by!==undefined && {by:person(by)})}) as unknown as OnDisk<T>;
const numbers=<T extends Placed>({channel,chat,topic,replyTo,by,...rest}:OnDisk<T>)=>
  ({channel:TELEGRAM,...telegramNumbers({channel,chat,topic,...(replyTo!==undefined && {replyTo})}),...rest,...(by && {by:Number(by.id)})}) as unknown as T;
/** A place of a channel this version does not serve (after a return to it) must not stop the delivery to the others. */
const served=(p:DeliveryPlace)=>p.channel===TELEGRAM;

export const storeAddress=(a:ScheduleAddress):StoredAddress=>({...a,by:person(a.by),places:a.places.map(place)});
export const loadAddress=(a:StoredAddress):ScheduleAddress=>
  ({...a,by:Number(a.by.id),places:a.places.filter(served).map(p=>numbers<ScheduleAddress["places"][number]>(p))});
export const storeRun=({notice,outs,...run}:ScheduleRun):StoredRun=>({...run,...(notice && {notice:{...notice,to:person(notice.to)}}),
  outs:outs.map(o=>({...place(o),messageIds:o.messageIds.map(String)}))});
export const loadRun=({notice,outs,...run}:StoredRun):ScheduleRun=>({...run,...(notice && {notice:{...notice,to:Number(notice.to.id)}}),
  outs:outs.filter(served).map(o=>({...numbers<Out>(o as unknown as OnDisk<Out>),messageIds:o.messageIds.map(Number)}))});
