import { pool, tx, isUniqueViolation } from '../db.js';
import crypto from 'crypto';

const MIN_PLAYERS = 2;
const MAX_PLAYERS = 8;
const ROOM_SIZES = [2, 3, 4, 5, 6, 7, 8];
const HEROES = [
  { id: 'scout', name: 'Izquvar', ability: 'Bir yurishda +1 qadam olish imkoniyati' },
  { id: 'scholar', name: 'Donishmand', ability: 'Jumboq uchun bitta qo‘shimcha urinish' },
  { id: 'guardian', name: 'Himoyachi', ability: 'Bir marta jarima qadamini bekor qilish' },
  { id: 'explorer', name: 'Sayyoh', ability: 'Mukofot katagida +1 qadam' }
];
const EVENTS = [
  { type: 'riddle', title: 'Qadimiy yozuv', prompt: 'Qaysi narsa undan qancha ko‘p olinsa, shuncha kattalashadi?', options: ['Chuqur', 'Daraxt', 'Kitob'], answer: 0, success: 2, failure: 0 },
  { type: 'quiz', title: 'O‘rmon bilimi', prompt: 'Yer yuzidagi eng katta okean qaysi?', options: ['Atlantika', 'Tinch', 'Hind'], answer: 1, success: 2, failure: 0 },
  { type: 'team', title: 'Jamoaviy tanlov', prompt: 'Yo‘l ikkiga bo‘lindi. Jamoa qaysi yo‘lni tanlaydi?', options: ['Qadimiy ko‘prik', 'Yashil so‘qmoq', 'Toshli yo‘l'], answer: null, success: 1, failure: 0 },
  { type: 'reward', title: 'Xazina sandig‘i', prompt: 'Siz xazina topdingiz! Bonus qadam olasiz.', options: [], answer: null, success: 2, failure: 0 },
  { type: 'logic', title: 'Sirli belgilar', prompt: 'Ketma-ketlikni davom ettiring: 2, 4, 8, 16, ?', options: ['18', '24', '32'], answer: 2, success: 2, failure: 0 }
];

// Jadvallar: jumanji_rooms (players/current_event - jsonb), jumanji_history
const normPlayer = (p) => ({
  tgId: String(p.tgId), name: p.name ?? 'O‘yinchi', heroId: p.heroId ?? 'scout', position: p.position ?? 0,
  score: p.score ?? 0, socketId: p.socketId ?? '', abilityUsed: p.abilityUsed ?? false, isBot: p.isBot === true
});
const rowToRoom = (row) => row && ({
  _id: row.id, code: row.code, hostId: row.host_id, status: row.status, maxPlayers: Number(row.max_players) || 8,
  players: (row.players || []).map(normPlayer), turnIndex: row.turn_index, lastRoll: row.last_roll,
  currentEvent: row.current_event, winnerId: row.winner_id, createdAt: row.created_at
});
const holds = (tgId) => JSON.stringify([{ tgId }]);

async function findRoom(whereSql, params, runner = pool) {
  const { rows } = await runner.query(`SELECT * FROM jumanji_rooms WHERE ${whereSql} LIMIT 1`, params);
  return rowToRoom(rows[0]);
}
async function saveRoom(client, room) {
  await client.query(
    `UPDATE jumanji_rooms SET host_id=$2, status=$3, players=$4, turn_index=$5, last_roll=$6, current_event=$7,
       winner_id=$8, updated_at=now() WHERE id=$1`,
    [room._id, room.hostId, room.status, JSON.stringify(room.players), room.turnIndex, room.lastRoll,
     room.currentEvent == null ? null : JSON.stringify(room.currentEvent), room.winnerId]
  );
}
// Qatorni qulflab (FOR UPDATE) mutator(room) ni bajaradi, o'zgarishni saqlaydi.
// mutator { fail: 'xabar' } qaytarsa hech narsa yozilmaydi. Natija: { room, out } yoki { error } yoki null (topilmadi)
async function mutateRoom(whereSql, params, mutator) {
  return tx(async (client) => {
    const { rows } = await client.query(`SELECT * FROM jumanji_rooms WHERE ${whereSql} LIMIT 1 FOR UPDATE`, params);
    if (!rows[0]) return null;
    const room = rowToRoom(rows[0]);
    const out = await mutator(room, client);
    if (out && out.fail) return { error: out.fail };
    await saveRoom(client, room);
    return { room, out };
  });
}
async function persistResult(room) {
  if (room.status !== 'finished') return;
  await pool.query(
    `INSERT INTO jumanji_history (id, room_code, winner_id, players) VALUES (gen_random_uuid(), $1, $2, $3)
     ON CONFLICT (room_code) DO NOTHING`,
    [room.code, room.winnerId, JSON.stringify(room.players.map((p) => ({ tgId: p.tgId, name: p.name, heroId: p.heroId, position: p.position, score: p.score })))]
  );
}
const safeRoom = room => ({
  code: room.code, hostId: room.hostId, status: room.status, maxPlayers: room.maxPlayers, players: room.players.map(p => ({
    tgId: p.tgId, name: p.name, heroId: p.heroId, position: p.position, score: p.score, isBot: p.isBot === true
  })),
  turnIndex: room.turnIndex, lastRoll: room.lastRoll,
  currentEvent: room.currentEvent ? (({ answer, ...visibleEvent }) => visibleEvent)(room.currentEvent.toObject ? room.currentEvent.toObject() : room.currentEvent) : null,
  winnerId: room.winnerId, heroes: HEROES
});
const code = () => Array.from({length:6},()=> 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'[crypto.randomInt(0,32)]).join('');
const send = (ack, data) => { if (typeof ack === 'function') ack(data); };
const fail = (ack, message) => send(ack, { ok:false, error:{message} });

async function runBotTurns(io, roomCode) {
  for (let guard = 0; guard < 24; guard += 1) {
    const result = await mutateRoom("code = $1 AND status = 'active'", [roomCode], (room) => {
      const event = room.currentEvent;
      if (event?.type === 'team') {
        const votes = Array.isArray(event.votes) ? event.votes : [];
        for (const bot of room.players.filter(p => p.isBot && !votes.some(v => v.tgId === p.tgId))) {
          votes.push({ tgId: bot.tgId, option: crypto.randomInt(0, event.options.length) });
        }
        event.votes = votes;
        const allVoted = room.players.every(p => votes.some(v => v.tgId === p.tgId));
        if (allVoted) {
          const active = room.players.find(p => p.tgId === event.playerId);
          if (active) active.score += event.success || 1;
          room.currentEvent = null;
          room.turnIndex = (room.turnIndex + 1) % room.players.length;
          return { progressed: true };
        }
        return { progressed: false };
      }
      const player = room.players[room.turnIndex];
      if (!player?.isBot || event) return { progressed: false };
      const roll = crypto.randomInt(1, 7);
      const hero = HEROES.find(h => h.id === player.heroId);
      player.position = Math.min(30, player.position + roll + (hero?.id === 'scout' ? 1 : 0));
      room.lastRoll = roll;
      if (player.position >= 30) {
        room.status = 'finished'; room.winnerId = player.tgId;
        return { progressed: true, finished: true };
      }
      const chosen = EVENTS[crypto.randomInt(0, EVENTS.length)];
      if (chosen.type === 'reward') {
        player.score += chosen.success + (hero?.id === 'explorer' ? 1 : 0);
        room.currentEvent = null;
        room.turnIndex = (room.turnIndex + 1) % room.players.length;
        return { progressed: true };
      }
      if (chosen.type === 'team') {
        room.currentEvent = { ...chosen, playerId: player.tgId, votes: [], createdAt: new Date().toISOString() };
        return { progressed: true };
      }
      const correct = crypto.randomInt(0, 100) < 78;
      if (correct) {
        player.score += chosen.success || 1;
        if (hero?.id === 'scholar' && !player.abilityUsed) { player.score += 1; player.abilityUsed = true; }
      } else if (hero?.id === 'guardian' && !player.abilityUsed) {
        player.abilityUsed = true;
      } else {
        player.position = Math.max(0, player.position - 1);
      }
      room.currentEvent = null;
      room.turnIndex = (room.turnIndex + 1) % room.players.length;
      return { progressed: true };
    });
    if (!result?.room) break;
    await persistResult(result.room);
    io.to(roomCode).emit('jumanji:updated', safeRoom(result.room));
    if (!result.out?.progressed || result.out?.finished) break;
  }
}

export function registerJumanjiHandlers(io) {
  io.on('connection', socket => {
    const tgId = String(socket.data.tgId || '');
    if (!tgId) return;
    const playerName = String(socket.data.firstName || `O‘yinchi ${tgId.slice(-4)}`).slice(0,32);
    const upCode = (v) => String(v || '').toUpperCase();
    const touch = (room) => { const me = room.players.find(p => p.tgId === tgId); if (me && !me.isBot) me.socketId = socket.id; };

    socket.on('jumanji:resume', async (payload={}, ack) => {
      try {
        const found = await mutateRoom(`code = $1 AND status IN ('lobby','active') AND players @> $2::jsonb`, [upCode(payload.code), holds(tgId)], touch);
        if (!found) return fail(ack, 'Davom etayotgan xona topilmadi.');
        await socket.join(found.room.code);
        io.to(found.room.code).emit('jumanji:updated', safeRoom(found.room));
        send(ack, {ok:true, room:safeRoom(found.room)});
      } catch(e) { console.error('[Jumanji] resume',e); fail(ack,'Qayta ulanish amalga oshmadi.'); }
    });
    socket.on('jumanji:history', async (payload={}, ack) => {
      try {
        const { rows } = await pool.query(
          'SELECT * FROM jumanji_history WHERE players @> $1::jsonb ORDER BY finished_at DESC LIMIT 20', [holds(tgId)]);
        const history = rows.map(r => ({ _id: r.id, roomCode: r.room_code, winnerId: r.winner_id, players: r.players, finishedAt: r.finished_at }));
        send(ack,{ok:true,history});
      } catch(e) { console.error('[Jumanji] history',e); fail(ack,'O‘yin tarixini yuklab bo‘lmadi.'); }
    });
    socket.on('jumanji:create', async (payload={}, ack) => {
      try {
        if (await findRoom(`players @> $1::jsonb AND status IN ('lobby','active')`, [holds(tgId)])) return fail(ack,'Siz allaqachon Jumanji xonasidasiz.');
        const maxPlayers = Number(payload.maxPlayers);
        if (!ROOM_SIZES.includes(maxPlayers)) return fail(ack, 'Xona hajmini 2 dan 8 gacha tanlang.');
        let room;
        for(let i=0;i<5;i++){
          try {
            const { rows } = await pool.query(
              `INSERT INTO jumanji_rooms (id, code, host_id, max_players, players) VALUES (gen_random_uuid(), $1, $2, $3, $4) RETURNING *`,
              [code(), tgId, maxPlayers, JSON.stringify([normPlayer({tgId,name:playerName,socketId:socket.id})])]);
            room = rowToRoom(rows[0]); break;
          } catch(e){ if(!isUniqueViolation(e)||i===4) throw e; }
        }
        await socket.join(room.code); send(ack,{ok:true,room:safeRoom(room)});
      } catch(e){ console.error('[Jumanji] create',e); fail(ack,'Xona yaratilmadi.'); }
    });
    socket.on('jumanji:join', async (payload={},ack)=>{
      try{
        const c = upCode(payload.code);
        const joined = await mutateRoom(`code = $1 AND status = 'lobby'`, [c], (r) => {
          if (r.players.some(p => p.tgId === tgId) || r.players.length >= r.maxPlayers) return { fail: 'full' };
          r.players.push(normPlayer({tgId,name:playerName,socketId:socket.id}));
        });
        if(!joined || joined.error){
          const existing = await mutateRoom(`code = $1 AND status IN ('lobby','active') AND players @> $2::jsonb`, [c, holds(tgId)], touch);
          if(existing && existing.room){ await socket.join(existing.room.code); return send(ack,{ok:true,room:safeRoom(existing.room)}); }
          return fail(ack,'Xona topilmadi yoki to‘lgan.');
        }
        const room = joined.room;
        await socket.join(room.code);io.to(room.code).emit('jumanji:updated',safeRoom(room));send(ack,{ok:true,room:safeRoom(room)});
      }catch(e){console.error('[Jumanji] join',e);fail(ack,'Xonaga qo‘shilish amalga oshmadi.');}
    });
    socket.on('jumanji:add_bot', async (payload = {}, ack) => {
      try {
        const res = await mutateRoom("code = $1 AND status = 'lobby' AND host_id = $2", [upCode(payload.code), tgId], (room) => {
          if (room.players.length >= room.maxPlayers) return { fail: 'Xona allaqachon to‘la.' };
          const botNo = room.players.filter(p => p.isBot).length + 1;
          const botId = 'bot:' + crypto.randomUUID();
          const hero = HEROES[(botNo - 1) % HEROES.length];
          room.players.push(normPlayer({ tgId: botId, name: 'AI Bot ' + botNo, heroId: hero.id, isBot: true }));
        });
        if (!res) return fail(ack, 'Botni faqat xona egasi qo‘sha oladi.');
        if (res.error) return fail(ack, res.error);
        io.to(res.room.code).emit('jumanji:updated', safeRoom(res.room));
        send(ack, { ok: true, room: safeRoom(res.room) });
      } catch (e) { console.error('[Jumanji] add_bot', e); fail(ack, 'Bot qo‘shilmadi.'); }
    });
    socket.on('jumanji:remove_bot', async (payload = {}, ack) => {
      try {
        const res = await mutateRoom("code = $1 AND status = 'lobby' AND host_id = $2", [upCode(payload.code), tgId], (room) => {
          const idx = room.players.findIndex(p => p.isBot && p.tgId === String(payload.botId));
          if (idx === -1) return { fail: 'Bot topilmadi.' };
          room.players.splice(idx, 1);
        });
        if (!res) return fail(ack, 'Botni faqat xona egasi olib tashlay oladi.');
        if (res.error) return fail(ack, res.error);
        io.to(res.room.code).emit('jumanji:updated', safeRoom(res.room));
        send(ack, { ok: true, room: safeRoom(res.room) });
      } catch (e) { console.error('[Jumanji] remove_bot', e); fail(ack, 'Bot olib tashlanmadi.'); }
    });
    socket.on('jumanji:choose_hero',async(payload={},ack)=>{
      try{
        const res = await mutateRoom(`code = $1 AND status = 'lobby' AND players @> $2::jsonb`, [payload.code, holds(tgId)], (r) => {
          const me = r.players.find(p => p.tgId === tgId);
          me.heroId = HEROES.some(h=>h.id===payload.heroId)?payload.heroId:'scout';
          me.socketId = socket.id;
        });
        if(!res)return fail(ack,'Qahramonni tanlab bo‘lmadi.');
        io.to(res.room.code).emit('jumanji:updated',safeRoom(res.room));send(ack,{ok:true,room:safeRoom(res.room)});
      }catch(e){console.error('[Jumanji] choose_hero',e);fail(ack,'Qahramonni tanlab bo‘lmadi.');}
    });
    socket.on('jumanji:start',async(payload={},ack)=>{
      try{
        const res = await mutateRoom(`code = $1 AND status = 'lobby'`, [payload.code], (r) => {
          if(r.hostId!==tgId) return { fail: 'O‘yinni faqat xona egasi boshlaydi.' };
          if(r.players.length<MIN_PLAYERS) return { fail: 'Kamida 2 o‘yinchi kerak. Bot qo‘shing yoki do‘stlaringizni kuting.' };
          r.status='active'; r.turnIndex=0;
        });
        if(!res) return fail(ack,'O‘yinni faqat xona egasi boshlaydi.');
        if(res.error) return fail(ack,res.error);
        io.to(res.room.code).emit('jumanji:updated',safeRoom(res.room));send(ack,{ok:true,room:safeRoom(res.room)});
      }catch(e){console.error('[Jumanji] start',e);fail(ack,'O‘yinni boshlab bo‘lmadi.');}
    });
    socket.on('jumanji:roll',async(payload={},ack)=>{
      try{
        const res = await mutateRoom(`code = $1 AND status = 'active'`, [payload.code], (room) => {
          const player=room.players[room.turnIndex];
          if(player?.tgId!==tgId)return { fail: 'Hozir sizning navbatingiz emas.' };
          if(room.currentEvent)return { fail: 'Avval joriy topshiriqni yakunlang.' };
          const roll=crypto.randomInt(1,7);const hero=HEROES.find(h=>h.id===player.heroId);
          const event=EVENTS[crypto.randomInt(0,EVENTS.length)];
          const steps=roll+(hero?.id==='scout'?1:0);
          player.position=Math.min(30,player.position+steps);room.lastRoll=roll;
          room.currentEvent={...event,playerId:tgId,createdAt:new Date().toISOString()};
          if(event.type==='reward'){player.score+=event.success+(hero?.id==='explorer'?1:0);room.currentEvent=null;room.turnIndex=(room.turnIndex+1)%room.players.length;}
          if(player.position>=30){room.status='finished';room.winnerId=tgId;}
        });
        if(!res)return fail(ack,'Faol o‘yin topilmadi.');
        if(res.error)return fail(ack,res.error);
        await persistResult(res.room);io.to(res.room.code).emit('jumanji:updated',safeRoom(res.room));send(ack,{ok:true,room:safeRoom(res.room)}); await runBotTurns(io, res.room.code);
      }catch(e){console.error('[Jumanji] roll',e);fail(ack,'Kubik tashlashda xato.');}
    });
    socket.on('jumanji:vote',async(payload={},ack)=>{
      try{
        const res = await mutateRoom(`code = $1 AND status = 'active'`, [payload.code], (room) => {
          if(room.currentEvent?.type!=='team')return { fail: 'Jamoaviy ovoz berish mavjud emas.' };
          if(!room.players.some(p=>p.tgId===tgId))return { fail: 'Siz bu xonada emassiz.' };
          const option=Number(payload.option);
          if(!Number.isInteger(option)||option<0||option>=room.currentEvent.options.length)return { fail: 'Variant noto‘g‘ri.' };
          const votes=Array.isArray(room.currentEvent.votes)?room.currentEvent.votes:[];
          if(votes.some(v=>v.tgId===tgId))return { fail: 'Siz allaqachon ovoz bergansiz.' };
          votes.push({tgId,option});room.currentEvent.votes=votes;
          const allVoted=room.players.every(p=>votes.some(v=>v.tgId===p.tgId));
          if(allVoted){
            const active=room.players.find(p=>p.tgId===room.currentEvent.playerId);
            if(active)active.score+=room.currentEvent.success||1;
            room.currentEvent=null;room.turnIndex=(room.turnIndex+1)%room.players.length;
          }
          return { resolved: allVoted };
        });
        if(!res)return fail(ack,'Jamoaviy ovoz berish mavjud emas.');
        if(res.error)return fail(ack,res.error);
        io.to(res.room.code).emit('jumanji:updated',safeRoom(res.room));
        await runBotTurns(io, res.room.code);
        send(ack,{ok:true,room:safeRoom(res.room),resolved:res.out.resolved});
      }catch(e){console.error('[Jumanji] vote',e);fail(ack,'Ovoz saqlanmadi.');}
    });
    socket.on('jumanji:answer',async(payload={},ack)=>{
      try{
        const res = await mutateRoom(`code = $1 AND status = 'active'`, [payload.code], (room) => {
          if(!room.currentEvent||room.currentEvent.type==='team'||room.currentEvent.playerId!==tgId)return { fail: 'Topshiriq sizga tegishli emas.' };
          const event=room.currentEvent;const player=room.players[room.turnIndex];
          if(!player||player.tgId!==tgId)return { fail: 'Hozir sizning navbatingiz emas.' };
          const correct=Number(payload.answer)===event.answer;
          if(correct){player.score+=event.success||1;if(player.heroId==='scholar'&&!player.abilityUsed){player.score+=1;player.abilityUsed=true;}}
          else if(player.heroId==='guardian'&&!player.abilityUsed){player.abilityUsed=true;}
          else player.position=Math.max(0,player.position-1);
          room.currentEvent=null;room.turnIndex=(room.turnIndex+1)%room.players.length;
          if(player.position>=30){room.status='finished';room.winnerId=tgId;}
          return { correct };
        });
        if(!res)return fail(ack,'Topshiriq sizga tegishli emas.');
        if(res.error)return fail(ack,res.error);
        await persistResult(res.room);io.to(res.room.code).emit('jumanji:updated',safeRoom(res.room));await runBotTurns(io,res.room.code);send(ack,{ok:true,room:safeRoom(res.room),correct:res.out.correct});
      }catch(e){console.error('[Jumanji] answer',e);fail(ack,'Javobni saqlab bo‘lmadi.');}
    });
    socket.on('jumanji:leave',async(payload={},ack)=>{
      try{
        const left = await tx(async (client) => {
          const { rows } = await client.query(`SELECT * FROM jumanji_rooms WHERE code = $1 AND status = 'lobby' AND players @> $2::jsonb LIMIT 1 FOR UPDATE`, [payload.code, holds(tgId)]);
          if(!rows[0]) return null;
          const room = rowToRoom(rows[0]);
          room.players = room.players.filter(p=>p.tgId!==tgId);
          if(!room.players.some(p => !p.isBot)){ await client.query('DELETE FROM jumanji_rooms WHERE id = $1', [room._id]); return { room, deleted: true }; }
          if(room.hostId===tgId) room.hostId=room.players.find(p => !p.isBot).tgId;
          await saveRoom(client, room);
          return { room, deleted: false };
        });
        if(!left)return send(ack,{ok:true});
        if(!left.deleted) io.to(left.room.code).emit('jumanji:updated',safeRoom(left.room));
        socket.leave(left.room.code);send(ack,{ok:true});
      }catch(e){console.error('[Jumanji] leave',e);fail(ack,'Xonadan chiqib bo‘lmadi.');}
    });
  });
}
