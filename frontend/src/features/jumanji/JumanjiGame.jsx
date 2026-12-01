import React, { useEffect, useState } from 'react';
import './JumanjiGame.css';

const request = (socket, event, payload={}) => new Promise((resolve,reject)=>{
  if(!socket?.connected)return reject(new Error('Server bilan aloqa yo‘q.'));
  socket.timeout(10000).emit(event,payload,(err,res)=>{
    if(err)return reject(new Error('Server javob bermadi.'));
    if(!res?.ok)return reject(new Error(res?.error?.message||'Amal bajarilmadi.'));
    resolve(res);
  });
});

/* ---------- Taxta geometriyasi (bir marta hisoblanadi) ---------- */
const BOARD_W = 360;
const BOARD_H = 720;
const STEPS = 30;
const ROOM_SIZES = [2, 3, 4, 5, 6, 7, 8];
const PLAYER_COLORS = ['#ff5a4f', '#4da3ff', '#ffd23f', '#b57bff', '#ff9a3c', '#ff7bb3', '#4fe3e0', '#f2f2f2'];
const HERO_ICON = { scout: '🧭', scholar: '📚', guardian: '🛡️', explorer: '🗺️' };
// Belgi kataklar: faqat bezak va mo'ljal, o'yin qoidasiga ta'sir qilmaydi.
const LANDMARKS = { 6: '🪵', 12: '💧', 18: '🗿', 24: '🔥', 30: '💎' };
const LEAF_TONES = ['#2c6f40', '#225c36', '#3a804a'];

function buildTrack() {
  const N = 900;
  const pts = [];
  for (let k = 0; k <= N; k++) {
    const t = k / N;
    pts.push({ x: BOARD_W / 2 + 118 * Math.sin(Math.PI * 5 * t), y: BOARD_H - 48 - t * (BOARD_H - 96) });
  }
  const cum = [0];
  for (let k = 1; k <= N; k++) cum.push(cum[k - 1] + Math.hypot(pts[k].x - pts[k - 1].x, pts[k].y - pts[k - 1].y));
  const total = cum[N];
  const spots = [];
  let k = 1;
  for (let i = 0; i <= STEPS; i++) {
    const target = (total * i) / STEPS;
    while (k < N && cum[k] < target) k++;
    const a = pts[k - 1];
    const b = pts[k];
    const seg = cum[k] - cum[k - 1] || 1;
    const f = Math.min(1, Math.max(0, (target - cum[k - 1]) / seg));
    spots.push({
      x: a.x + (b.x - a.x) * f,
      y: a.y + (b.y - a.y) * f,
      angle: (Math.atan2(b.y - a.y, b.x - a.x) * 180) / Math.PI,
    });
  }
  const d = 'M' + pts.filter((_, i) => i % 6 === 0 || i === N).map(p => p.x.toFixed(1) + ' ' + p.y.toFixed(1)).join(' L');
  let seed = 7;
  const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
  const leaves = [];
  for (let n = 0; n < 160 && leaves.length < 58; n++) {
    const x = rnd() * BOARD_W;
    const y = rnd() * BOARD_H;
    const r = rnd() * 360;
    const s = 0.7 + rnd() * 0.9;
    const tone = Math.floor(rnd() * LEAF_TONES.length);
    if (pts.some((p, i) => i % 12 === 0 && Math.hypot(p.x - x, p.y - y) < 52)) continue;
    leaves.push({ x, y, r, s, tone });
  }
  return { spots, d, leaves };
}
const TRACK = buildTrack();

const colorOf = (room, tgId) => {
  const idx = room.players.findIndex(p => p.tgId === tgId);
  return PLAYER_COLORS[(idx < 0 ? 0 : idx) % PLAYER_COLORS.length];
};
const initialOf = name => (String(name || '?').replace(/^AI\s+/i, '').trim()[0] || '?').toUpperCase();

/* ---------- Kichik komponentlar ---------- */
const PIPS = {
  1: [[0, 0]],
  2: [[-1, -1], [1, 1]],
  3: [[-1, -1], [0, 0], [1, 1]],
  4: [[-1, -1], [1, -1], [-1, 1], [1, 1]],
  5: [[-1, -1], [1, -1], [0, 0], [-1, 1], [1, 1]],
  6: [[-1, -1], [1, -1], [-1, 0], [1, 0], [-1, 1], [1, 1]],
};

function Die({ value }) {
  const pips = PIPS[value];
  if (!pips) return null;
  return <svg className="jmj-die" viewBox="-30 -30 60 60" role="img" aria-label={`Kubik: ${value}`}>
    <rect x="-26" y="-26" width="52" height="52" rx="13" fill="#f6efd8" stroke="#b99a5e" strokeWidth="3" />
    {pips.map(([a, b], i) => <circle key={i} cx={a * 13} cy={b * 13} r="4.6" fill="#2b2110" />)}
  </svg>;
}

function Token({ color, name, ring, pulse, r = 9 }) {
  return <g>
    {pulse && <circle className="jmj-pulse" r={r + 6} fill="none" stroke="#fff" strokeWidth="2" />}
    {ring && <circle r={r + 3.2} fill="none" stroke="#f2c14e" strokeWidth="2.4" />}
    <circle r={r} fill={color} stroke="#fff" strokeWidth="2" />
    <text className="jmj-token-letter" y={r * 0.38} fontSize={r * 1.15} textAnchor="middle">{initialOf(name)}</text>
  </g>;
}

function Dot({ color, name }) {
  return <span className="jmj-dot" style={{ background: color }} aria-hidden="true">{initialOf(name)}</span>;
}

function Board({ room, meId, currentId }) {
  const { spots, d, leaves } = TRACK;
  const groups = {};
  room.players.forEach(p => {
    const pos = Math.min(STEPS, Math.max(0, Number(p.position) || 0));
    (groups[pos] = groups[pos] || []).push(p);
  });
  const current = room.players.find(p => p.tgId === currentId);
  const curPos = current ? Math.min(STEPS, Math.max(0, Number(current.position) || 0)) : -1;
  const summary = room.players.map(p => `${p.name}: ${p.position}-katak`).join(', ');
  return <svg className="jmj-board" viewBox={`0 0 ${BOARD_W} ${BOARD_H}`} role="img" aria-label={`Sarguzasht xaritasi, ${STEPS} katak. ${summary}`}>
    <defs>
      <linearGradient id="jmj-stone" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor="#efe0b4" /><stop offset="1" stopColor="#c8ae77" /></linearGradient>
      <linearGradient id="jmj-gold" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor="#ffe9a0" /><stop offset="1" stopColor="#e0a93a" /></linearGradient>
      <radialGradient id="jmj-ground" cx="50%" cy="50%" r="75%"><stop offset="0" stopColor="#1d4a30" /><stop offset="1" stopColor="#0b2016" /></radialGradient>
      <filter id="jmj-grain" x="0" y="0" width="100%" height="100%">
        <feTurbulence type="fractalNoise" baseFrequency="0.9" numOctaves="2" seed="3" result="n" />
        <feColorMatrix in="n" type="matrix" values="0 0 0 0 0.25  0 0 0 0 0.18  0 0 0 0 0.08  0 0 0 0.35 0" result="g" />
        <feComposite in="g" in2="SourceGraphic" operator="in" result="gi" />
        <feMerge><feMergeNode in="SourceGraphic" /><feMergeNode in="gi" /></feMerge>
      </filter>
    </defs>
    <rect width={BOARD_W} height={BOARD_H} fill="url(#jmj-ground)" />
    {leaves.map((l, i) => <g key={i} transform={`translate(${l.x.toFixed(1)} ${l.y.toFixed(1)}) rotate(${l.r.toFixed(0)}) scale(${l.s.toFixed(2)})`} opacity="0.85">
      <path d="M0 0 Q15 -10 32 0 Q15 10 0 0Z" fill={LEAF_TONES[l.tone]} />
      <path d="M2 0 L28 0" stroke="#0e2a1b" strokeWidth="0.9" opacity="0.6" />
    </g>)}
    <path d={d} fill="none" stroke="#071a10" strokeOpacity="0.6" strokeWidth="64" strokeLinecap="round" strokeLinejoin="round" />
    <path d={d} fill="none" stroke="#6f5d3a" strokeWidth="56" strokeLinecap="round" strokeLinejoin="round" />
    <path d={d} fill="none" stroke="#85714a" strokeWidth="50" strokeLinecap="round" strokeLinejoin="round" />

    <g transform={`translate(${spots[0].x} ${spots[0].y})`}>
      <circle r="27" fill="#4b3320" stroke="#2a1b0e" strokeWidth="3" />
      <circle r="21" fill="#6b4a2a" stroke="#a37a47" strokeWidth="1.5" strokeDasharray="3 4" />
      <text className="jmj-pad-text" y="4" textAnchor="middle">Start</text>
    </g>

    {spots.slice(1).map((s, idx) => {
      const i = idx + 1;
      const mark = LANDMARKS[i];
      const end = i === STEPS;
      const w = end ? 50 : 42;
      const h = end ? 42 : 34;
      return <g key={i} transform={`translate(${s.x.toFixed(1)} ${s.y.toFixed(1)})`}>
        <rect transform={`rotate(${s.angle.toFixed(1)})`} x={-w / 2} y={-h / 2 + 3.5} width={w} height={h} rx="9" fill="#000" opacity="0.4" />
        <g filter="url(#jmj-grain)">
          <rect transform={`rotate(${s.angle.toFixed(1)})`} x={-w / 2} y={-h / 2} width={w} height={h} rx="9" fill={mark ? 'url(#jmj-gold)' : 'url(#jmj-stone)'} stroke={mark ? '#fff1b8' : '#8a7442'} strokeWidth="1.6" />
        </g>
        <rect transform={`rotate(${s.angle.toFixed(1)})`} x={-w / 2 + 3} y={-h / 2 + 3} width={w - 6} height={h - 6} rx="6" fill="none" stroke="#fff" strokeOpacity="0.45" strokeWidth="1" />
        {mark
          ? <><text y="3" fontSize={end ? 22 : 17} textAnchor="middle">{mark}</text><text className="jmj-tile-no small" y={end ? 17 : 13.5} textAnchor="middle">{i}</text></>
          : <text className="jmj-tile-no" y="4.5" textAnchor="middle">{i}</text>}
      </g>;
    })}

    {curPos >= 0 && <circle className="jmj-halo" cx={spots[curPos].x} cy={spots[curPos].y} r="30" fill="none" stroke="#f2c14e" strokeWidth="3" />}

    {Object.entries(groups).map(([pos, list]) => {
      const s = spots[Number(pos)];
      const n = list.length;
      const radius = n === 1 ? 0 : n <= 3 ? 9 : n <= 5 ? 13 : 16;
      const r = n <= 4 ? 9 : 7.5;
      return <g key={pos} transform={`translate(${s.x.toFixed(1)} ${s.y.toFixed(1)})`}>
        {list.map((p, j) => {
          const a = (2 * Math.PI * j) / n - Math.PI / 2;
          return <g key={p.tgId} transform={`translate(${(Math.cos(a) * radius).toFixed(1)} ${(Math.sin(a) * radius).toFixed(1)})`}>
            <Token color={colorOf(room, p.tgId)} name={p.name} r={r} ring={p.tgId === meId} pulse={p.tgId === currentId && room.status === 'active'} />
          </g>;
        })}
      </g>;
    })}
  </svg>;
}

/* ---------- Asosiy komponent ---------- */
export default function JumanjiGame({socket,user,onBack,onNotification}){
  const [room,setRoom]=useState(null);
  const [code,setCode]=useState('');
  const [maxPlayers,setMaxPlayers]=useState(4);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const [answer,setAnswer]=useState(null);
  const meId=String(user?.tgId);
  const me=room?.players?.find(p=>p.tgId===meId);
  const botCount=room?.players?.filter(p=>p.isBot).length||0;
  const roomFull=!!room&&room.players.length>=room.maxPlayers;
  const isHost=room?.hostId===meId;
  const current=room?.players?.[room?.turnIndex];
  const act=async(event,payload={})=>{
    setBusy(true);setError('');
    try{
      const res=await request(socket,event,payload);
      if(res.room){
        setRoom(res.room);
        if(['jumanji:create','jumanji:join','jumanji:resume'].includes(event)) {
          try { window.localStorage.setItem('jumanjiRoomCode:'+String(user?.tgId),res.room.code); } catch {}
        }
      }
      if(event==='jumanji:leave') {
        try { window.localStorage.removeItem('jumanjiRoomCode:'+String(user?.tgId)); } catch {}
      }
      if(res.correct!==undefined)onNotification?.(res.correct?'To‘g‘ri javob!':'Bu safar noto‘g‘ri javob.','info');
      return res;
    }
    catch(e){setError(e.message);onNotification?.(e.message,'error');return null;}
    finally{setBusy(false);}
  };
  useEffect(()=>{
    const update=data=>setRoom(data);
    const resume=()=>{
      if(room) return;
      let saved='';
      try { saved=window.localStorage.getItem('jumanjiRoomCode:'+String(user?.tgId))||''; } catch {}
      if(saved) request(socket,'jumanji:resume',{code:saved}).then(res=>setRoom(res.room)).catch(()=>{});
    };
    socket.on('jumanji:updated',update);
    socket.on('connect',resume);
    if(socket.connected) resume();
    return()=>{
      socket.off('jumanji:updated',update);
      socket.off('connect',resume);
    };
  },[socket,user?.tgId]);
  const copyCode=async()=>{
    try{await navigator.clipboard.writeText(room.code);onNotification?.('Xona kodi nusxalandi.','info');}
    catch{onNotification?.('Nusxalab bo‘lmadi. Kodni qo‘lda yozib oling.','error');}
  };
  const ev=room?.currentEvent;
  const iVoted=!!ev?.votes?.some(v=>v.tgId===meId);
  const myTurn=current?.tgId===meId;
  const winner=room?.players?.find(p=>p.tgId===room?.winnerId);

  return <main className="jmj-screen">
    <header className="jmj-header">
      <button className="jmj-back" onClick={onBack} aria-label="Orqaga">←</button>
      <h2>Jumanji: Sirli O‘rmon</h2>
    </header>

    {!room?<section className="jmj-home">
      <div className="jmj-trail-preview" aria-hidden="true"><i>🌴</i><i>🐾</i><i>🌿</i><i>💎</i></div>
      <h3>Sarguzasht boshlansin</h3>
      <p>Do‘stlaringiz bilan o‘rmon yo‘lidan yuring, jumboqlarni yeching va marraga birinchi yetib boring.</p>
      <div className="jmj-field">
        <span id="jmj-size-label">Xonada nechta o‘yinchi bo‘ladi?</span>
        <div className="jmj-sizes" role="group" aria-labelledby="jmj-size-label">
          {ROOM_SIZES.map(n=><button key={n} className={maxPlayers===n?'on':''} aria-pressed={maxPlayers===n} disabled={busy} onClick={()=>setMaxPlayers(n)}>{n}</button>)}
        </div>
      </div>
      <button className="jmj-primary" disabled={busy||!socket.connected} onClick={()=>act('jumanji:create',{maxPlayers})}>Yangi xona yaratish</button>
      <div className="jmj-divider"><span>yoki kod bilan kiring</span></div>
      <input aria-label="Xona kodi" value={code} onChange={e=>setCode(e.target.value.toUpperCase().replace(/[^A-HJ-NP-Z2-9]/g,'').slice(0,6))} placeholder="6 belgili kod" maxLength={6} autoCapitalize="characters" autoComplete="off"/>
      <button className="jmj-secondary" disabled={busy||code.length!==6||!socket.connected} onClick={()=>act('jumanji:join',{code})}>Xonaga qo‘shilish</button>
    </section>:<>
      <section className="jmj-roomtop">
        <div><small>Xona kodi</small><strong>{room.code}</strong></div>
        <button className="jmj-copy" onClick={copyCode}>Nusxalash</button>
        <span>{room.players.length}/{room.maxPlayers} o‘yinchi</span>
      </section>

      {room.status==='lobby'?<section className="jmj-lobby">
        <h3>Qahramoningizni tanlang</h3>
        <div className="jmj-heroes">{room.heroes.map(h=><button key={h.id} className={me?.heroId===h.id?'selected':''} aria-pressed={me?.heroId===h.id} disabled={busy} onClick={()=>act('jumanji:choose_hero',{code:room.code,heroId:h.id})}>
          <b>{HERO_ICON[h.id]}</b><strong>{h.name}</strong><small>{h.ability}</small>
        </button>)}</div>

        <h3 className="jmj-sub">Jamoa</h3>
        <ul className="jmj-roster">{room.players.map(p=><li key={p.tgId}>
          <Dot color={colorOf(room,p.tgId)} name={p.name}/>
          <div><strong>{p.name}{p.tgId===meId?' (Siz)':''}{p.tgId===room.hostId?' 👑':''}</strong><small>{HERO_ICON[p.heroId]} {room.heroes.find(h=>h.id===p.heroId)?.name||'Izquvar'}{p.isBot?' · bot':''}</small></div>
          {isHost&&p.isBot&&<button className="jmj-x" disabled={busy} title="Botni olib tashlash" aria-label={`${p.name} botini olib tashlash`} onClick={()=>act('jumanji:remove_bot',{code:room.code,botId:p.tgId})}>✕</button>}
        </li>)}
        {Array.from({length:Math.max(0,room.maxPlayers-room.players.length)},(_,i)=><li key={'e'+i} className="empty"><span className="jmj-dot ghost" aria-hidden="true">+</span><div><strong>Bo‘sh joy</strong></div></li>)}
        </ul>

        {isHost?<div className="jmj-host">
          <p>Botlar: {botCount} · Bo‘sh joylar: {room.maxPlayers-room.players.length}</p>
          <button className="jmj-secondary" disabled={busy||roomFull} onClick={()=>act('jumanji:add_bot',{code:room.code})}>Bot qo‘shish</button>
          <button className="jmj-primary" disabled={busy||room.players.length<2} onClick={()=>act('jumanji:start',{code:room.code})}>Sarguzashtni boshlash</button>
          {room.players.length<2&&<small>Boshlash uchun kamida 2 o‘yinchi kerak. Bot qo‘shing yoki do‘stingizni kuting.</small>}
        </div>:<p className="jmj-wait">Xona egasi o‘yinni boshlashini kuting.</p>}
        <button className="jmj-quiet" onClick={async()=>{await act('jumanji:leave',{code:room.code});setRoom(null);}}>Xonadan chiqish</button>
      </section>:<>
        <ul className="jmj-score" aria-label="O‘yinchilar">{room.players.map(p=><li key={p.tgId} className={p.tgId===current?.tgId&&room.status==='active'?'turn':''}>
          <Dot color={colorOf(room,p.tgId)} name={p.name}/>
          <div><strong>{p.name}{p.tgId===meId?' (Siz)':''}</strong><small>{p.position}/{STEPS} katak · ⭐ {p.score}</small></div>
        </li>)}</ul>

        <Board room={room} meId={meId} currentId={current?.tgId}/>

        {room.status==='finished'?<section className="jmj-winner">
          <div className="jmj-gem" aria-hidden="true">💎</div>
          <h3>{winner?.name||'G‘olib'} marraga yetdi!</h3>
          <p>Sarguzasht tugadi. Xonadan chiqib, yangi o‘yin boshlashingiz mumkin.</p>
          <button className="jmj-secondary" onClick={async()=>{await act('jumanji:leave',{code:room.code});setRoom(null);}}>Xonadan chiqish</button>
        </section>:ev?<section className="jmj-event">
          <header><span>{ev.title}</span>{room.lastRoll?<Die value={room.lastRoll}/>:null}</header>
          <h3>{ev.prompt}</h3>
          {ev.type==='team'?<>
            <p className="jmj-hint">Har bir o‘yinchi bitta variantga ovoz beradi. Ko‘pchilik tanlovi qabul qilinadi.</p>
            <div className="jmj-options">{ev.options?.map((opt,i)=><button key={i} className={answer===i?'selected':''} aria-pressed={answer===i} onClick={()=>setAnswer(i)} disabled={busy||iVoted}><i>{String.fromCharCode(65+i)}</i><span>{opt}</span></button>)}</div>
            <button className="jmj-primary" disabled={answer===null||busy||iVoted} onClick={()=>{act('jumanji:vote',{code:room.code,option:answer});setAnswer(null);}}>{iVoted?'Ovozingiz qabul qilindi':'Ovoz berish'}</button>
            <div className="jmj-votes" aria-label={`${ev.votes?.length||0} / ${room.players.length} ovoz berildi`}>
              {room.players.map(p=><span key={p.tgId} className={ev.votes?.some(v=>v.tgId===p.tgId)?'in':''} style={{'--c':colorOf(room,p.tgId)}} title={p.name}>{initialOf(p.name)}</span>)}
              <small>{ev.votes?.length||0}/{room.players.length} ovoz</small>
            </div>
          </>:<>
            {ev.playerId!==meId&&<p className="jmj-hint">{room.players.find(p=>p.tgId===ev.playerId)?.name||'O‘yinchi'} javob berishi kutilmoqda.</p>}
            <div className="jmj-options">{ev.options?.map((opt,i)=><button key={i} className={answer===i?'selected':''} aria-pressed={answer===i} onClick={()=>setAnswer(i)} disabled={ev.playerId!==meId||busy}><i>{String.fromCharCode(65+i)}</i><span>{opt}</span></button>)}</div>
            <button className="jmj-primary" disabled={answer===null||ev.playerId!==meId||busy} onClick={()=>{act('jumanji:answer',{code:room.code,answer});setAnswer(null);}}>Javobni yuborish</button>
          </>}
        </section>:<section className="jmj-turn">
          <div className="jmj-turn-who">
            {current&&<Dot color={colorOf(room,current.tgId)} name={current.name}/>}
            <p>{myTurn?'Sizning navbatingiz':<>Navbat: <b>{current?.name||'—'}</b></>}</p>
            {room.lastRoll?<Die value={room.lastRoll}/>:null}
          </div>
          <button className="jmj-primary roll" disabled={busy||!myTurn} onClick={()=>act('jumanji:roll',{code:room.code})}>Kubik tashlash</button>
        </section>}
      </>}
    </>}
    {error&&<p className="jmj-error" role="alert">{error}</p>}
  </main>;
}
