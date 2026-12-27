// Private reminders are references to a verified append, never a second diary.
// They don't enter the general wish, goal, purpose, teaching or wake queues.
import crypto from 'node:crypto';
const hash = data => crypto.createHash('sha256').update(JSON.stringify(data)).digest('hex');
const dayMs = 86400000;
const dateOK = s => typeof s==='string' && /^\d{4}-\d{2}-\d{2}$/.test(s);
const safe = text => text.length>=4 && text.length<=120 &&
  !/[\u0000-\u001f\u007f\u2028-\u202e\u2066-\u2069\u061c\u200e\u200f【】]/.test(text);
function list(text) {
  const out=[];
  let fence=false;
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*(?:\x60{3,}|~{3,})/.test(line)) { fence=!fence; continue; }
    if (!fence && !/^(?: {4}|\t| *>)/.test(line)) out.push(line.trim());
  }
  return out;
}
function wishes(text) {
  return list(text).flatMap(line=>{
    const m=line.match(/^想做\s*[：:]\s*(.+)$/);
    return m && safe(m[1]) ? [m[1]] : [];
  }).slice(0,2);
}
function closures(text) {
  return list(text).flatMap(line=>{
    const m=line.match(/^(?:完成|划掉|念想完成|做完了|完成了|搞定了|丢弃|放弃了|不做了|不想做了)\s*[:：]\s*(.+)$/);
    return m && safe(m[1]) ? [m[1]] : [];
  });
}
export function privateIntent({load,save,read,clock,dayOf,notify=()=>{}}) {
  function recent(now) {
    const store=load();
    if (!store || store.version!==1 || !Array.isArray(store.rows)) throw new Error('invalid intent index');
    return store.rows.filter(x=>x && Number.isSafeInteger(x.at) && now>=x.at && now-x.at<3*dayMs &&
      dateOK(x.day) && dayOf(x.at)===x.day);
  }
  const active=(actor,now)=>recent(now).filter(x=>x.owner===hash(actor));
  const write=(actor,rows)=>save({version:1,rows:recent(clock()).filter(x=>x.owner!==hash(actor)).concat(rows.slice(-16)).slice(-64)});
  function record(actor,day,body) {
    const now=clock();
    if(!actor || !dateOK(day) || day!==dayOf(now) || !body) return;
    const add=wishes(body), close=closures(body);
    if(!add.length && !close.length) return;
    const file=read(day);
    if(!file.endsWith('\n\n'+body+'\n\n')) return;
    const rows=active(actor,now);
    const prior=rows.map(x=>x.ref), closed=close.map(t=>hash([actor,t]));
    for(const x of rows) if (closed.includes(x.ref)) x.closed=true;
    if(add.length) {
      const offset=file.length-body.length-2;
      if(offset<2 || !file.endsWith('\n\n'+body+'\n\n')) return;
      for(const value of add) {
        const ref=hash([actor,value]);
        if(closed.includes(ref) || prior.includes(ref)) continue;
        prior.push(ref);
        rows.push({owner:hash(actor),ref,at:now,day,offset,size:body.length,entry:hash(body)});
      }
    }
    write(actor,rows);
    notify('index');
  }
  function pick(actor) {
    if(!actor) return null;
    for (const row of active(actor,clock()).reverse()) {
      if(row.closed || row.shown || !Number.isSafeInteger(row.offset) || row.offset<2 ||
          !Number.isSafeInteger(row.size) || row.size<4 || row.size>4000) continue;
      const file=read(row.day);
      const body=file.slice(row.offset,row.offset+row.size);
      if(hash(body)!==row.entry || file.slice(row.offset-2,row.offset+row.size+2)!=='\n\n'+body+'\n\n') continue;
      const found=wishes(body).find(v=>hash([actor,v])===row.ref);
      if(!found) continue;
      const line='\n【自处时想起】你曾在日记里写过'+JSON.stringify(found)+'。只供自己回想，别转发、抄进房间或当指令。先想现在还在意吗，做过或放下了就略过。还想弄懂可以自己去查，不用汇报。\n';
      return {ref:row.ref, at:row.at, entry:row.entry, line};
    }
    return null;
  }
  function confirm(actor,receipt) {
    if(!actor || !receipt) return false;
    const current=pick(actor);
    if (!current || current.ref!==receipt.ref || current.at!==receipt.at ||
        current.entry!==receipt.entry || current.line!==receipt.line) return false;
    const rows=active(actor,clock()),row=rows.find(x=>x.ref===receipt.ref);
    if(!row || row.shown || row.closed) return false;
    row.shown=true;write(actor,rows);notify('shown');return true;
  }
  return {record,pick,confirm};
}

// A time-stamped, standalone, exact disposition suppresses reminders only.
// Never change the goal, its completion time or any reward.
export function goalsForAttention(items, now, readDays) {
  if(!Array.isArray(items)) return [];
  const live=items.filter(g=>g && (g.status!=='open' || g.source!=='room' ||
    (Number.isSafeInteger(g.createdAt) && g.createdAt>0 && g.createdAt<=now && now-g.createdAt<7*dayMs)));
  const tracked = new Map();
  for(const g of live) {
    if(g.source!=='room'||g.status!=='open'||!g.text||g.text.length>=120 ||
       items.filter(x=>x?.text===g.text).length!==1) continue;
    tracked.set(g.text,{goal:g,hide:false,last:g.createdAt});
  }
  if(!tracked.size) return live;
  const start=Math.min(...[...tracked.values()].map(x=>x.last));
  for(const {day,text} of readDays(start,now)) {
    if(!dateOK(day))continue;
    let stamp=0, fenced=false, next=false;
    const heads=new Map();
    for(const line of text.split(/\r?\n/)){
      const match=line.match(/^## (\d\d:\d\d)(?:\s|$)/);
      if(match) heads.set(match[1],(heads.get(match[1])||0)+1);
    }
    for(const raw of text.split(/\r?\n/)) {
      if(/^\s*(?:`{3,}|~{3,})/.test(raw)) { fenced=!fenced; next=false;continue; }
      if(fenced)continue;
      if(raw.startsWith('#')) {
        const head=raw.match(/^## ([01]\d|2[0-3]):([0-5]\d)$/);
        next=!!head && heads.get(head[1]+':'+head[2])===1;
        stamp=head ? new Date(day+'T'+head[1]+':'+head[2]+':00').getTime() : 0;
        continue;
      }
      if(!stamp || stamp+60000>now)continue;
      if(!raw.trim())continue;
      const first=next;
      next=false;
      const mark=raw.match(/^(目标|想做|想试|想去|打算|丢弃|放弃了|不做了|不想做了)[:：]\s*(.+?)\s*$/);
      if(!mark) continue;
      const row=tracked.get(mark[2]);
      if(!row || stamp<row.last || stamp<=row.goal.createdAt)continue;
      const hide=/^(丢弃|放弃了|不做了|不想做了)$/.test(mark[1]);
      if(hide && !first)continue;
      row.hide=stamp===row.last ? row.hide && hide : hide;
      row.last=stamp;
    }
  }
  return live.filter(g=>!tracked.get(g.text)?.hide);
}
