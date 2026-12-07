import type { Session, State } from "../kernel/state.js";
import { blocked, get, id, integer, invalid, list, MINUTE, object, text, timestamp, unique } from "../kernel/validation.js";
import { screenById, screening } from "./calendar.js";
import type { Copy } from "./materials.js";

export interface RelayStop {
  session: string;
  receiveBy: number;
  travelMinutes: number;
}
export interface Relay {
  id: string;
  copy: string;
  stops: RelayStop[];
  createdAt: number;
  revisedAt: number;
  revision: number;
  closedAt: number | null;
}
export type CareKind = "keep" | "hold" | "contact" | "clear";
export interface CareRecord {
  session: string;
  kind: CareKind;
  reason: string;
  at: number;
  by: string;
}
export interface DelayRecord {
  copy: string;
  at: number;
  until: number;
  note: string;
  by: string;
}

function live(show: Session): boolean {
  return show.status==="draft" || show.status==="published";
}

export function currentCare(s: State,session: string): CareRecord | null {
  for(let i=s.care.length-1;i>=0;i--) {
    const row=s.care[i];
    if(row.session===session) {
      return row.kind==="clear" ? null : row;
    }
  }
  return null;
}

export function salePaused(s: State,session: string): CareRecord | null {
  const care=currentCare(s,session);
  return care && (care.kind==="hold" || care.kind==="contact") ? care : null;
}

function mark(s: State,session: string,kind: CareKind,reason: string,at: number,by: string) {
  s.care.push({session,kind,reason,at,by});
}

export function clearCareForSession(s: State,session: string,at: number,reason: string,by: string) {
  if(currentCare(s,session)) {
    mark(s,session,"clear",reason,at,by);
  }
}

function stopServed(s: State,stop: RelayStop): boolean {
  const show=screening(s,stop.session);
  if(show.status==="finished" || show.status==="cancelled") {
    return true;
  }
  const assignment=s.assignments.find(x=>x.session===show.id && x.releasedAt===null);
  if(!assignment) {
    return false;
  }
  if(assignment.checkedAt!==null) {
    return true;
  }
  const copy=s.copies.find(x=>x.id===assignment.copy);
  return !!copy && copy.state==="ready" && copy.location===screenById(s,show.screen).site;
}

function checkChain(s: State,stops: RelayStop[]) {
  for(const [index,stop] of stops.entries()) {
    const show=screening(s,stop.session);
    if(stop.receiveBy>=show.start) {
      invalid("各站最晚验收时点须早于该站开映");
    }
    if(index===0) {
      continue;
    }
    const prev=screening(s,stops[index-1].session);
    const clearing=prev.end+screenById(s,prev.screen).turnover*MINUTE;
    if(clearing+stop.travelMinutes*MINUTE>stop.receiveBy) {
      blocked("relay_infeasible","上一站清场加运送时间赶不上该站最晚验收",{session:show.id});
    }
  }
}

function parseStops(s: State,copy: Copy,value: unknown): RelayStop[] {
  const rows=list(value,"接力站",0,12,raw=>{
    const d=object(raw,["session","receiveBy","travelMinutes"]);
    return {
      session:id(d.session,"场次"),
      receiveBy:timestamp(d.receiveBy,"最晚验收"),
      travelMinutes:integer(d.travelMinutes,"运送分钟",0,10080),
    };
  });
  unique(rows.map(x=>x.session),"接力站场次");
  for(const stop of rows) {
    const show=screening(s,stop.session);
    if(!live(show)) {
      invalid("仅草稿或已公开场次可排入接力");
    }
    if(show.film!==copy.film || show.format!==copy.format) {
      blocked("relay_mismatch","场次片目或版本与拷贝不符",{session:show.id});
    }
  }
  rows.sort((a,b)=>screening(s,a.session).start-screening(s,b.session).start || a.session.localeCompare(b.session));
  checkChain(s,rows);
  return rows;
}

function committedElsewhere(s: State,session: string,except: string | null): boolean {
  return s.relays.some(relay=>relay.id!==except && relay.closedAt===null &&
    relay.stops.some(stop=>stop.session===session && live(screening(s,stop.session))));
}

function checkRelief(s: State,copy: Copy,stop: RelayStop) {
  if(!currentCare(s,stop.session)) {
    return;
  }
  const site=screenById(s,screening(s,stop.session).screen).site;
  if(copy.location!==site || copy.state!=="ready" || copy.inspectedAt===null ||
      s.deliveries.some(x=>x.copy===copy.id && x.receivedAt===null)) {
    blocked("relief_copy_not_ready","补位拷贝须已在目的馆验收就绪");
  }
}

export function createRelay(s: State,input: unknown,by: string) {
  const d=object(input,["id","copy","stops","at"]);
  const key=id(d.id,"接力");
  const copy=get(s.copies,x=>x.id===id(d.copy,"拷贝"),"拷贝");
  const at=timestamp(d.at,"登记时点");
  if(s.relays.some(x=>x.id===key)) {
    blocked("relay_exists","接力编号已使用");
  }
  if(s.relays.some(x=>x.copy===copy.id && x.closedAt===null)) {
    blocked("relay_open","该拷贝已有进行中的接力");
  }
  const stops=parseStops(s,copy,d.stops);
  if(!stops.length) {
    invalid("接力至少包含一站");
  }
  for(const stop of stops) {
    if(committedElsewhere(s,stop.session,null)) {
      blocked("session_committed","场次已在另一接力承诺中",{session:stop.session});
    }
    checkRelief(s,copy,stop);
  }
  const relay:Relay={id:key,copy:copy.id,stops,createdAt:at,revisedAt:at,revision:1,closedAt:null};
  s.relays.push(relay);
  for(const stop of stops) {
    if(currentCare(s,stop.session)) {
      mark(s,stop.session,"clear","接力已补上已验收拷贝",at,by);
    }
  }
  return relayView(s,relay,at);
}

export function rerouteRelay(s: State,input: unknown,by: string) {
  const d=object(input,["id","stops","note","at"]);
  const relay=get(s.relays,x=>x.id===id(d.id,"接力"),"接力");
  const at=timestamp(d.at,"改排时点");
  const note=text(d.note,"改排说明");
  if(relay.closedAt!==null) {
    blocked("relay_closed","接力已结束，不能改排");
  }
  const copy=get(s.copies,x=>x.id===relay.copy,"拷贝");
  const submitted=parseStops(s,copy,d.stops);
  const active=relay.stops.filter(stop=>live(screening(s,stop.session)));
  const served=relay.stops.filter(stop=>screening(s,stop.session).status==="finished");
  const submittedIds=new Set(submitted.map(x=>x.session));
  const activeIds=new Set(active.map(x=>x.session));
  const removed=active.filter(stop=>!submittedIds.has(stop.session));
  const added=submitted.filter(stop=>!activeIds.has(stop.session));
  for(const stop of removed) {
    if(s.assignments.some(x=>x.session===stop.session && x.copy===copy.id && x.releasedAt===null)) {
      blocked("copy_assigned","该站拷贝仍由场馆占用，先释放再改排",{session:stop.session});
    }
  }
  for(const stop of added) {
    if(committedElsewhere(s,stop.session,relay.id)) {
      blocked("session_committed","场次已在另一接力承诺中",{session:stop.session});
    }
    checkRelief(s,copy,stop);
  }
  relay.stops=[...served,...submitted].sort((a,b)=>
    screening(s,a.session).start-screening(s,b.session).start || a.session.localeCompare(b.session));
  checkChain(s,relay.stops);
  for(const stop of removed) {
    const show=screening(s,stop.session);
    if(show.status==="published" && !stopServed(s,stop)) {
      mark(s,show.id,"contact","接力改道，本场拷贝承诺已撤下："+note,at,by);
    }
  }
  for(const stop of submitted) {
    if(!currentCare(s,stop.session)) {
      continue;
    }
    if(activeIds.has(stop.session)) {
      mark(s,stop.session,"keep","接力重排后保留本场："+note,at,by);
    } else {
      mark(s,stop.session,"clear","接力已补上已验收拷贝："+note,at,by);
    }
  }
  relay.revision++;
  relay.revisedAt=at;
  if(!relay.stops.some(stop=>live(screening(s,stop.session)))) {
    relay.closedAt=at;
  }
  return {
    relay:relayView(s,relay,at),
    removed:removed.map(x=>x.session),
    added:added.map(x=>x.session),
  };
}

export function registerDelay(s: State,input: unknown,site: string) {
  const d=object(input,["copy","until","note","at"]);
  const copy=get(s.copies,x=>x.id===id(d.copy,"拷贝"),"拷贝");
  const at=timestamp(d.at,"登记时点");
  const until=timestamp(d.until,"预计可验收");
  if(until<at) {
    invalid("预计可验收时点须不早于登记时点");
  }
  const moving=s.deliveries.find(x=>x.copy===copy.id && x.receivedAt===null);
  if(copy.location!==site && moving?.from!==site && moving?.to!==site) {
    blocked("delay_not_here","本馆与该拷贝当前交接无关");
  }
  const delay:DelayRecord={copy:copy.id,at,until,note:text(d.note,"延误说明"),by:site};
  s.delays.push(delay);
  const relay=s.relays.find(x=>x.copy===copy.id && x.closedAt===null);
  let outcome:null | {session: string;kind: CareKind;receiveBy: number}=null;
  if(relay) {
    const next=relay.stops
      .filter(stop=>live(screening(s,stop.session)) && !stopServed(s,stop))
      .sort((a,b)=>screening(s,a.session).start-screening(s,b.session).start)[0];
    if(next) {
      const show=screening(s,next.session);
      if(show.status==="published" && currentCare(s,show.id)?.kind!=="contact") {
        if(until<=next.receiveBy) {
          mark(s,show.id,"keep","运输延迟，预计仍能按期验收，保留本场",at,site);
          outcome={session:show.id,kind:"keep",receiveBy:next.receiveBy};
        } else {
          mark(s,show.id,"hold","运输延迟，预计无法及时验收试放，暂停新的预留",at,site);
          outcome={session:show.id,kind:"hold",receiveBy:next.receiveBy};
        }
      }
    }
  }
  return {delay,outcome,relay:relay ? relayView(s,relay,at) : null};
}

export function retireFromRelay(s: State,show: Session,at: number) {
  for(const relay of s.relays.filter(x=>x.closedAt===null)) {
    const index=relay.stops.findIndex(stop=>stop.session===show.id);
    if(index===-1) {
      continue;
    }
    if(show.status==="cancelled") {
      relay.stops.splice(index,1);
    }
    relay.revision++;
    relay.revisedAt=at;
    if(!relay.stops.some(stop=>live(screening(s,stop.session)))) {
      relay.closedAt=at;
    }
  }
}

export function relayView(s: State,relay: Relay,at: number) {
  const copy=get(s.copies,x=>x.id===relay.copy,"拷贝");
  const delay=[...s.delays].reverse().find(x=>x.copy===copy.id);
  const moving=s.deliveries.find(x=>x.copy===copy.id && x.receivedAt===null);
  let loose=at;
  let delayPending=delay!==undefined;
  const stops=relay.stops.map(stop=>{
    const show=screening(s,stop.session);
    const room=screenById(s,show.screen);
    const assignment=s.assignments.find(x=>x.session===show.id && x.releasedAt===null);
    let state:string;
    if(show.status==="cancelled") {
      state="cancelled";
    } else if(show.status==="finished") {
      state="done";
    } else if(assignment?.checkedAt) {
      state="cued";
    } else if(assignment) {
      state="onsite";
    } else if(copy.location===room.site && !moving) {
      state="arrived";
    } else if(moving?.to===room.site) {
      state="transit";
    } else {
      state="waiting";
    }
    let projected:number|null=null;
    if(live(show)) {
      if(state==="transit" && moving) {
        projected=delayPending && delay!==undefined && delay.at>=moving.sentAt
          ? delay.until : moving.sentAt+stop.travelMinutes*MINUTE;
        delayPending=false;
      } else if(state==="waiting") {
        projected=Math.max(loose,at)+stop.travelMinutes*MINUTE;
        if(delayPending && delay!==undefined && delay.until>projected) {
          projected=delay.until;
        }
        delayPending=false;
      } else {
        projected=at;
      }
      loose=Math.max(loose,show.end+room.turnover*MINUTE);
    }
    return {
      session:show.id,site:room.site,city:room.city,start:show.start,end:show.end,
      receiveBy:stop.receiveBy,travelMinutes:stop.travelMinutes,state,
      projectedAcceptance:projected,
      atRisk:projected!==null && projected>stop.receiveBy &&
        (state==="waiting" || state==="transit" || state==="arrived"),
      care:currentCare(s,show.id)?.kind??null,
      assignedCopy:assignment?.copy??null,
    };
  });
  return {
    id:relay.id,copy:copy.id,film:copy.film,format:copy.format,
    revision:relay.revision,createdAt:relay.createdAt,revisedAt:relay.revisedAt,closedAt:relay.closedAt,
    stops,
  };
}
