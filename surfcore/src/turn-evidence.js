// Ephemeral exact joins. Never infer the speaker from "most recent session".
const id = x => typeof x === 'string' && x.length > 0 && x.length < 256;
const ordinal = x => Number.isSafeInteger(x) && x >= 0;
const idsOk = a => Array.isArray(a) && a.length > 0 && a.every(id) && new Set(a).size === a.length;

export function turnEvidence({ commit, now = Date.now, windowMs = 45 * 60000, observe = () => {} }) {
  const turns = new Map(), prompts = new Map(), consumed = new Map();
  const trim = map => {
    for (const [k, v] of map) if (now() - v.at > windowMs || now() < v.at) map.delete(k);
    while (map.size > 128) map.delete(map.keys().next().value);
  };
  function match(t) {
    const a = prompts.get(t.rpc);
    if (!a || a.key !== t.key || a.session !== t.session || !t.local || !t.result ||
        t.blocked || t.done || !a.current() || a.at > t.local.at || now() - a.at > windowMs) return;
    const x = t.local;
    if (t.result.length !== x.ids.length || !t.result.every((v,i) => v === x.ids[i])) return;
    t.done = true;
    prompts.delete(t.rpc);
    consumed.set(t.rpc,{at:now()}); trim(consumed);
    const recorded = commit({ key:a.key, source:a.source, at:a.at, spokeAt:x.at, text:x.text, echo:x.echo });
    observe(a.source, recorded ? 'recorded' : 'held');
  }
  function accepted({ key, session, rpc, source, at, current }) {
    trim(prompts); trim(consumed); trim(turns);
    if (!id(session) || !id(rpc) || !id(key) || !['drive','purpose'].includes(source) ||
        !Number.isSafeInteger(at) || at>now() || now()-at>windowMs || !current() ||
        consumed.has(rpc) || prompts.has(rpc)) return;
    prompts.set(rpc,{key,session,source,at,current});
    observe(source,'accepted');
    const t=turns.get(session);
    if (t && t.rpc===rpc) match(t);
  }
  function frame({key,session,event,send=false}) {
    if (!id(key)||!id(session)||!event) return;
    const {type,data:d={}}=event;
    if(type==='turn/start') {
      turns.delete(session); trim(turns);
      if(ordinal(d.turn)) turns.set(session,{key,session,turn:d.turn,at:now()});
      return;
    }
    const t=turns.get(session);
    if(!t) return;
    if(type==='turn/end' || t.key!==key || now()-t.at>windowMs) {
      if(t.rpc) {
        const p=prompts.get(t.rpc);
        if(p && p.session===session) {
          observe(p.source,t.blocked?'conflict':'without_proof');
          prompts.delete(t.rpc);
        }
      }
      turns.delete(session);return;
    }
    if(t.blocked || t.done) return;
    if(type==='user/message'){
      const rpc=d.source?.rpcId;
      // Runtime context messages are not user submissions.
      if(['runtime-context','compact-checkpoint','repeat-tool-reminder'].includes(d.source?.kind) && rpc==null) return;
      if(d.source?.kind!=='user' || t.rpc || !id(rpc) || !id(d.id) || consumed.has(rpc)) { t.blocked=true;return; }
      t.rpc=rpc;
      return;
    }
    if(type==='tool/call'&&send) {
      if(!t.rpc || t.call || t.seen?.has(d.callId) || !id(d.callId) || d.turn!==t.turn || !ordinal(d.step)) {t.blocked=true;return;}
      let target;
      try { target=(typeof d.arguments==='string'?JSON.parse(d.arguments):d.arguments)?.key; } catch {}
      if(target!==key) { t.blocked=true;return; }
      (t.seen??=new Set()).add(d.callId);
      t.call=d.callId;t.step=d.step;
    }
    if(type!=='tool/result' || !t.call || !d.message) return;
    const m=d.message;
    if(m.source?.callId!==t.call && m.toolCallId!==t.call) return;
    // Only an explicitly failed tool with no local delivery can release this slot.
    if(m.isError===true && !t.local && m.source?.callId===t.call && m.toolCallId===t.call &&
       d.turn===t.turn && d.step===t.step) { t.call=null;return; }
    if(m.source?.callId!==t.call || m.toolCallId!==t.call || d.turn!==t.turn || t.step!==d.step ||
        d.error || m.isError!==false || m.content?.length!==1 || m.content[0]?.type!=='text' ||
        m.content[0]?.isError || !t.local || t.result) {t.blocked=true;return;}
    let result;
    try { result=JSON.parse(m.content[0].text); } catch { t.blocked=true;return; }
    if(result?.ok!==true || result.key!==key || result.failed!==0 || !idsOk(result.messageIds) ||
        result.sent!==result.messageIds.length) {t.blocked=true;return;}
    t.result=result.messageIds; match(t);
  }
  function sent({key,session,ids,text,at,echo,eligible}) {
    const t=turns.get(session);
    if(!t || t.done || t.blocked || t.key!==key) return;
    if(!eligible || !t.rpc || !t.call || t.local || !idsOk(ids) || !text ||
       !Number.isSafeInteger(at) || at<t.at || at>now() || at-t.at>windowMs) { t.blocked=true;return; }
    t.local={ids:ids.slice(),text,at,echo};
  }
  function reset() { prompts.clear();turns.clear(); }
  function incoming(key) {
    for (const t of turns.values()) if(t.key===key && t.rpc && !t.done) t.blocked=true;
  }
  return { accepted, frame, sent, reset, incoming };
}

// A consumed experience slot is evidence of a model response, not of a build,
// a queue acknowledgement, a tool success or a reply to the group.
export function experienceEvidence({ now = Date.now, ttl = 15 * 60000 } = {}) {
  const pending = new Map(), sessions = new Map();
  function valid(key) {
    const p = pending.get(key);
    if (p && (now() < p.at || now() - p.at >= ttl || !p.current())) pending.delete(key);
    return pending.get(key);
  }
  function finish(p) {
    if (valid(p.key) !== p || !p.accepted || !p.answered) return;
    pending.delete(p.key);
    p.commit();
  }
  function hold({ key, session, commit, current }) {
    if (!id(key) || !id(session) || !current() || valid(key)) return;
    for (const k of pending.keys()) valid(k);
    if (pending.size >= 128) return;
    const p = { key, session, current, commit, at: now() };
    pending.set(key, p);
    const cancel = () => { if (pending.get(key) === p) pending.delete(key); };
    return {
      bind(rpc, digest) {
        if (valid(key) !== p || p.rpc || !id(rpc) || !digest) return cancel();
        p.rpc = rpc;
        p.digest = digest;
      },
      acknowledge(rpc, ok) {
        if (!ok || !p.rpc || rpc !== p.rpc) return cancel();
        p.accepted = true;
        finish(p);
      },
      cancel,
    };
  }
  function frame(key, session, event, digest) {
    const d = event?.data;
    if (!d || !id(session)) return;
    let turns = sessions.get(session);
    if (turns) {
      for (const [n, t] of turns) {
        if (now() < t.at || now() - t.at >= ttl) {
          turns.delete(n);
          const pendingTurn = pending.get(key);
          if (pendingTurn?.session === session && pendingTurn.turn === n) pending.delete(key);
        }
      }
    }
    if (event.type === 'turn/start') {
      if (!ordinal(d.turn)) return;
      if (!turns) {
        if (sessions.size >= 128) sessions.delete(sessions.keys().next().value);
        sessions.set(session, turns = new Map());
      }
      if (turns.size > 64) { sessions.delete(session); pending.delete(key); return; }
      if (turns.has(d.turn)) {
        turns.get(d.turn).blocked = true;
        if (pending.get(key)?.session === session) pending.delete(key);
        return;
      }
      turns.set(d.turn, { at: now(), users: 0 });
    }
    if (!turns) return;
    const p = valid(key);
    if (event.type === 'turn/end') {
      turns.delete(d.turn);
      if (!turns.size) sessions.delete(session);
      if (p?.session === session && ordinal(d.turn) && p.turn === d.turn && !p.answered) pending.delete(key);
      return;
    }
    if (event.type === 'user/message') {
      if (d.source?.kind !== 'user') return;
      // Track other user requests even when no offer is pending. A response
      // within a mixed turn cannot be attributed to a specific input.
      for (const t of turns.values()) t.users++;
      if (!p?.rpc || p.session !== session || p.answered) return;
      if (p.turn !== undefined) { pending.delete(key); return; }
      if (d.source.rpcId !== p.rpc) return;
      // User events usually have no turn ordinal. Never guess when two are open.
      const part = d.content?.[0];
      const turn = turns.keys().next().value;
      if (turns.size !== 1 || turns.get(turn).users !== 1 || turns.get(turn).blocked || (d.turn != null && turn !== d.turn) || !id(d.id) ||
          part?.type !== 'text' || typeof part.text !== 'string' || digest(part.text) !== p.digest) {
        pending.delete(key); return;
      }
      p.turn = turn;
    } else if (p?.rpc && p.session === session && !p.answered &&
        event.type === 'assistant/message' && turns.has(d.turn) && d.turn === p.turn) {
      const m = d.message;
      if (d.error || m?.error || ['error','aborted','cancelled'].includes(m?.finishReason) ||
          m?.role !== 'assistant' || !Array.isArray(m.content) || !m.content.some(x =>
        (['text', 'reasoning'].includes(x?.type) && typeof x.text === 'string' && x.text.trim()) ||
        (x?.type === 'tool-call' && id(x.toolCallId) && id(x.toolName)))) return;
      p.answered = true;
      finish(p);
    }
  }
  return { hold, frame, busy: key => !!valid(key), reset() { sessions.clear(); pending.clear(); } };
}
