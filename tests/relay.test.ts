import assert from "node:assert/strict";
import { test } from "node:test";
import { DAY, MINUTE } from "../src/kernel/validation.js";
import { catalogue, day, digest, eastRoom, end, order, reserve, show, showInput, station } from "./fixture.js";
import type { Office } from "./fixture.js";

const HOUR=60*MINUTE;
const start2=end+4*HOUR;
const end2=start2+60*MINUTE;
const receiveBy2=start2-60*MINUTE;
const start3=show+DAY;
const receiveBy3=start3-45*MINUTE;
const window="?from="+day+"&until="+(day+3*DAY);

async function tour(office: Office) {
  await catalogue(office);
  await eastRoom(office);
  await office.apply("/program/draft","program",showInput("s1"));
  await office.apply("/program/draft","program",showInput("s2",{screen:"east-room",start:start2,saleEnd:start2-40*MINUTE}));
  await office.apply("/program/draft","program",showInput("s3",{start:start3,saleEnd:start3-40*MINUTE}));
  await office.apply("/program/publish","program",{id:"s1"});
  await office.apply("/program/publish","program",{id:"s2"});
  await office.apply("/program/publish","program",{id:"s3"});
  await office.apply("/program/copies","program",{id:"tour-print",film:"tides",format:"original",
    location:"north-site",checksum:digest,externalReference:"tour-master-1"});
  await office.apply("/program/copies","program",{id:"backup-print",film:"tides",format:"original",
    location:"north-site",checksum:digest,externalReference:"tour-master-2"});
  await office.apply("/venue/inspect","north",{copy:"tour-print",checksum:digest,passed:true});
  await office.apply("/venue/assign","north",{session:"s1",copy:"tour-print"});
  await office.apply("/venue/cue","north",{session:"s1",duration:60,notes:"首场试放完成"});
  const relay=await office.apply("/program/relays","program",{id:"relay-1",copy:"tour-print",stops:[
    {session:"s1",receiveBy:show-30*MINUTE,travelMinutes:0},
    {session:"s2",receiveBy:receiveBy2,travelMinutes:120},
    {session:"s3",receiveBy:receiveBy3,travelMinutes:150},
  ]});
  assert.deepEqual(relay.stops.map((x:{session:string})=>x.session),["s1","s2","s3"]);
  office.advance(end);
  await office.apply("/venue/finish","north",{id:"s1"});
}

test("接力延误登记触发保留或临时停买，拷贝补齐后恢复售票与现场准备",async t=>{
  const office=await station();
  t.after(office.close);
  await tour(office);
  const plan=await office.read("/program/planning"+window,"program");
  assert.equal(plan.relays.length,1);
  assert.deepEqual(plan.relays[0].stops.map((x:{session:string})=>x.session),["s1","s2","s3"]);
  assert.equal(plan.relays[0].stops[0].state,"done");
  const materials=await office.read("/venue/materials","east");
  assert.deepEqual(materials.commitments,[{relay:"relay-1",copy:"tour-print",session:"s2",
    receiveBy:receiveBy2,travelMinutes:120,care:null}]);
  await office.apply("/self/hold","alice",reserve("h-alice","alice",["A1"],{session:"s2"}));
  await office.apply("/self/order","alice",order("o-alice","h-alice",3500));
  await office.apply("/self/hold","carol",reserve("h-carol","carol",["A2"],{session:"s2"}));
  const kept=await office.apply("/venue/delay","north",{copy:"tour-print",
    until:receiveBy2-30*MINUTE,note:"高速封路，改道后仍可按承诺到馆"});
  assert.equal(kept.outcome.session,"s2");
  assert.equal(kept.outcome.kind,"keep");
  const keepBrief=await office.read("/venue/briefing","east");
  assert.equal(keepBrief.care[0].session,"s2");
  assert.equal(keepBrief.care[0].kind,"keep");
  assert.equal((await office.read("/inventory?session=s2")).open,true);
  const held=await office.apply("/venue/delay","north",{copy:"tour-print",
    until:receiveBy2+30*MINUTE,note:"车辆故障，需换车转运"});
  assert.equal(held.outcome.kind,"hold");
  await office.reject("/self/hold","bob",reserve("h-bob","bob",["A3"],{session:"s2"}),"sale_paused");
  await office.reject("/self/wait","bob",{id:"q-bob",session:"s2",quantity:1,preference:"regular"},"sale_paused");
  assert.equal((await office.read("/inventory?session=s2")).open,false);
  await office.apply("/self/order","carol",order("o-carol","h-carol",3500));
  assert.equal((await office.read("/self/order?id=o-alice","alice")).order.status,"active");
  const risky=await office.read("/program/planning"+window,"program");
  const leg=risky.relays[0].stops.find((x:{session:string})=>x.session==="s2");
  assert.equal(leg.atRisk,true);
  assert.equal(leg.care,"hold");
  await office.apply("/venue/send","north",{id:"leg-1",copy:"tour-print",to:"east-site",circuit:"van-77"});
  office.advance(end+30*MINUTE);
  await office.apply("/venue/receive","east",{id:"leg-1",copy:"tour-print"});
  await office.apply("/venue/inspect","east",{copy:"tour-print",checksum:digest,passed:true});
  await office.apply("/venue/assign","east",{session:"s2",copy:"tour-print"});
  assert.equal((await office.read("/venue/briefing","east")).care.length,0);
  await office.apply("/self/hold","bob",reserve("h-bob","bob",["A3"],{session:"s2"}));
  assert.equal((await office.read("/inventory?session=s2")).open,true);
  await office.apply("/venue/cue","east",{session:"s2",duration:60,notes:"画音字幕匹配"});
  const stale=await office.apply("/venue/delay","east",{copy:"tour-print",
    until:receiveBy3+60*MINUTE,note:"迟到的在途消息"});
  assert.equal(stale.outcome.session,"s3");
  assert.equal(stale.outcome.kind,"hold");
  assert.equal((await office.read("/venue/briefing","east")).care.length,0);
  assert.equal((await office.read("/inventory?session=s2")).open,true);
  const northBrief=await office.read("/venue/briefing","north");
  assert.equal(northBrief.care[0].session,"s3");
  assert.equal(northBrief.care[0].kind,"hold");
  office.advance(start2-30*MINUTE);
  const scan=await office.apply("/venue/scan","east",{id:"scan-1",session:"s2",ticket:"o-alice~1",entrance:"north"});
  assert.equal(scan.scan.result,"accepted");
});

test("改接力可换已验收拷贝或调整未公开排期，在途实体全程可追踪",async t=>{
  const office=await station();
  t.after(office.close);
  await tour(office);
  const rerouted=await office.apply("/program/reroute","program",{id:"relay-1",note:"三站改两站，s3 另行安排",stops:[
    {session:"s2",receiveBy:receiveBy2,travelMinutes:120},
  ]});
  assert.deepEqual(rerouted.removed,["s3"]);
  const contactBrief=await office.read("/venue/briefing","north");
  assert.equal(contactBrief.care[0].session,"s3");
  assert.equal(contactBrief.care[0].kind,"contact");
  await office.reject("/self/hold","bob",reserve("h-bob","bob",["A1"],{session:"s3"}),"sale_paused");
  await office.reject("/program/relays","program",{id:"relay-2",copy:"backup-print",stops:[
    {session:"s3",receiveBy:receiveBy3,travelMinutes:0},
  ]},"relief_copy_not_ready");
  await office.apply("/venue/inspect","north",{copy:"backup-print",checksum:digest,passed:true});
  await office.apply("/program/relays","program",{id:"relay-2",copy:"backup-print",stops:[
    {session:"s3",receiveBy:receiveBy3,travelMinutes:0},
  ]});
  assert.equal((await office.read("/venue/briefing","north")).care.length,0);
  await office.apply("/self/hold","bob",reserve("h-bob","bob",["A1"],{session:"s3"}));
  await office.apply("/venue/assign","north",{session:"s3",copy:"backup-print"});
  await office.apply("/program/draft","program",showInput("d1",{start:start3+3*HOUR,saleEnd:start3+3*HOUR-40*MINUTE}));
  await office.apply("/program/reroute","program",{id:"relay-1",note:"接上 d1",stops:[
    {session:"s2",receiveBy:receiveBy2,travelMinutes:120},
    {session:"d1",receiveBy:start3+3*HOUR-30*MINUTE,travelMinutes:200},
  ]});
  await office.apply("/program/draft","program",showInput("d2",{start:start3+4*HOUR,saleEnd:start3+4*HOUR-40*MINUTE}));
  const swapped=await office.apply("/program/reroute","program",{id:"relay-1",note:"d1 换成 d2",stops:[
    {session:"s2",receiveBy:receiveBy2,travelMinutes:120},
    {session:"d2",receiveBy:start3+4*HOUR-30*MINUTE,travelMinutes:200},
  ]});
  assert.deepEqual(swapped.removed,["d1"]);
  assert.equal((await office.read("/venue/briefing","north")).care.length,0);
  await office.apply("/program/cancel","program",{id:"d2",reason:"档期撤下"});
  const trimmed=await office.read("/program/planning"+window,"program");
  assert.deepEqual(trimmed.relays.find((x:{id:string})=>x.id==="relay-1").stops.map((x:{session:string})=>x.session),["s1","s2"]);
  await office.apply("/venue/send","north",{id:"leg-9",copy:"tour-print",to:"east-site",circuit:"van-9"});
  const northStock=await office.read("/venue/materials","north");
  assert.equal(northStock.copies.find((x:{id:string})=>x.id==="tour-print").location,"north-site");
  assert.equal(northStock.enRoute[0].id,"leg-9");
  const eastStock=await office.read("/venue/materials","east");
  assert.equal(eastStock.copies.find((x:{id:string})=>x.id==="tour-print").location,"north-site");
  await office.reject("/venue/send","north",{id:"leg-10",copy:"tour-print",to:"south-site",circuit:"van-10"},"cannot_send_copy");
  await office.reject("/venue/assign","east",{session:"s2",copy:"tour-print"},"cannot_assign_copy");
  const before=await office.read("/program/planning"+window,"program");
  const revision=before.relays.find((x:{id:string})=>x.id==="relay-1").revision;
  await office.apply("/program/reroute","program",{id:"relay-1",note:"在途确认承诺不变",stops:[
    {session:"s2",receiveBy:receiveBy2,travelMinutes:120},
  ]});
  const after=await office.read("/program/planning"+window,"program");
  const current=after.relays.find((x:{id:string})=>x.id==="relay-1");
  assert.equal(current.revision,revision+1);
  assert.equal(current.stops.find((x:{session:string})=>x.session==="s2").state,"transit");
  await office.apply("/venue/receive","east",{id:"leg-9",copy:"tour-print"});
  assert.equal((await office.read("/venue/materials","north")).copies.some((x:{id:string})=>x.id==="tour-print"),false);
  assert.equal((await office.read("/venue/materials","east")).copies.find((x:{id:string})=>x.id==="tour-print").location,"east-site");
  await office.reject("/program/relays","program",{id:"relay-8",copy:"tour-print",stops:[
    {session:"s2",receiveBy:receiveBy2,travelMinutes:120},
  ]},"relay_open");
  await office.apply("/program/copies","program",{id:"third-print",film:"tides",format:"original",
    location:"north-site",checksum:digest,externalReference:"tour-master-3"});
  await office.reject("/program/relays","program",{id:"relay-9",copy:"third-print",stops:[
    {session:"s2",receiveBy:receiveBy2,travelMinutes:120},
  ]},"session_committed");
  await office.apply("/program/draft","program",showInput("s11",{format:"subtitled",start:start3+9*HOUR,saleEnd:start3+9*HOUR-40*MINUTE}));
  await office.reject("/program/relays","program",{id:"relay-10",copy:"third-print",stops:[
    {session:"s11",receiveBy:start3+9*HOUR-10*MINUTE,travelMinutes:0},
  ]},"relay_mismatch");
  await office.apply("/program/draft","program",showInput("s9",{start:start3+6*HOUR,saleEnd:start3+6*HOUR-40*MINUTE}));
  await office.apply("/program/draft","program",showInput("s10",{screen:"east-room",start:start3+8*HOUR,saleEnd:start3+8*HOUR-40*MINUTE}));
  await office.reject("/program/relays","program",{id:"relay-11",copy:"third-print",stops:[
    {session:"s9",receiveBy:start3+6*HOUR-10*MINUTE,travelMinutes:0},
    {session:"s10",receiveBy:start3+8*HOUR-10*MINUTE,travelMinutes:600},
  ]},"relay_infeasible");
  await office.apply("/venue/inspect","east",{copy:"tour-print",checksum:digest,passed:true});
  await office.apply("/venue/assign","east",{session:"s2",copy:"tour-print"});
  await office.apply("/venue/cue","east",{session:"s2",duration:60,notes:"画音字幕匹配"});
  office.advance(end2);
  await office.apply("/venue/finish","east",{id:"s2"});
  const done=await office.read("/program/planning"+window,"program");
  assert.notEqual(done.relays.find((x:{id:string})=>x.id==="relay-1").closedAt,null);
  const history=await office.read("/program/history?subject=relay-1","program");
  assert.equal(history.records[0].operation,"/program/relays");
  assert.equal(history.records.filter((x:{operation:string})=>x.operation==="/program/reroute").length,4);
});
