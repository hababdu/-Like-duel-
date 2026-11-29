import crypto from 'crypto';
import { pool, tx, isUniqueViolation } from '../db.js';

const MIN_PLAYERS = 3;
const MAX_PLAYERS = 12;
const ROOM_CODE_LENGTH = 6;
const WORD_PAIRS = [
  { category: 'Hayvonlar', word: 'Yo‘lbars' },
  { category: 'Kasblar', word: 'Shifokor' },
  { category: 'Davlatlar', word: 'Yaponiya' },
  { category: 'Taomlar', word: 'Osh' },
  { category: 'Transport', word: 'Poyezd' },
  { category: 'Tabiat', word: 'Sharshara' },
  { category: 'Sport', word: 'Basketbol' },
  { category: 'Buyumlar', word: 'Soyabon' }
];

// Xona hujjati (oddiy obyekt). Jadval: imposter_rooms (players/votes - jsonb).
class ImposterRoom {
  constructor(data = {}) {
    this._id = data._id || null;
    this.roomCode = data.roomCode;
    this.hostId = data.hostId;
    this.matchingSize = data.matchingSize ?? null;
    this.matchKey = data.matchKey ?? null;
    this.status = data.status || 'lobby';
    this.phase = data.phase || 'lobby';
    this.category = data.category || '';
    this.word = data.word || '';
    this.players = (data.players || []).map(normalizePlayer);
    this.votes = data.votes || [];
    this.winner = data.winner || '';
    this.createdAt = data.createdAt || new Date();
    this.startedAt = data.startedAt || null;
    this.finishedAt = data.finishedAt || null;
  }
}

function normalizePlayer(p) {
  return {
    tgId: p.tgId,
    displayName: p.displayName,
    isHost: p.isHost ?? false,
    isReady: p.isReady ?? false,
    clue: p.clue ?? '',
    socketId: p.socketId ?? '',
    role: p.role ?? 'player',
    secretWord: p.secretWord ?? '',
    joinedAt: p.joinedAt || new Date().toISOString()
  };
}

function rowToRoom(row) {
  if (!row) return null;
  return new ImposterRoom({
    _id: row.id, roomCode: row.room_code, hostId: row.host_id, matchingSize: row.matching_size,
    matchKey: row.match_key, status: row.status, phase: row.phase, category: row.category, word: row.word,
    players: row.players, votes: row.votes, winner: row.winner, createdAt: row.created_at,
    startedAt: row.started_at, finishedAt: row.finished_at
  });
}

const holdsPlayer = (tgId) => JSON.stringify([{ tgId }]);

async function loadRoom(whereSql, params, runner = pool) {
  const { rows } = await runner.query(`SELECT * FROM imposter_rooms WHERE ${whereSql} LIMIT 1`, params);
  return rowToRoom(rows[0]);
}

async function insertRoom(runner, room) {
  const { rows } = await runner.query(
    `INSERT INTO imposter_rooms (id, room_code, host_id, matching_size, match_key, status, phase, category, word, players, votes, winner)
     VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING *`,
    [room.roomCode, room.hostId, room.matchingSize, room.matchKey, room.status, room.phase, room.category,
     room.word, JSON.stringify(room.players), JSON.stringify(room.votes), room.winner]
  );
  return rowToRoom(rows[0]);
}

async function saveRoom(client, room) {
  await client.query(
    `UPDATE imposter_rooms SET host_id=$2, matching_size=$3, match_key=$4, status=$5, phase=$6, category=$7, word=$8,
       players=$9, votes=$10, winner=$11, started_at=$12, finished_at=$13, updated_at=now() WHERE id=$1`,
    [room._id, room.hostId, room.matchingSize, room.matchKey, room.status, room.phase, room.category, room.word,
     JSON.stringify(room.players), JSON.stringify(room.votes), room.winner, room.startedAt, room.finishedAt]
  );
}

// Atomik o'zgartirish: qatorni qulflaydi (FOR UPDATE), mutator(room) ni bajaradi va saqlaydi.
// mutator `false` qaytarsa (shart bajarilmagan) hech narsa yozilmaydi va null qaytadi.
// Bu Mongo'dagi shartli findOneAndUpdate o'rnini bosadi.
async function mutateRoom(whereSql, params, mutator) {
  return tx(async (client) => {
    const { rows } = await client.query(`SELECT * FROM imposter_rooms WHERE ${whereSql} LIMIT 1 FOR UPDATE`, params);
    if (!rows[0]) return null;
    const room = rowToRoom(rows[0]);
    if (mutator(room) === false) return null;
    await saveRoom(client, room);
    return room;
  });
}

function makeRoomCode() {
  // Avoid ambiguous characters (0/O and 1/I).
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < ROOM_CODE_LENGTH; i += 1) {
    code += alphabet[crypto.randomInt(0, alphabet.length)];
  }
  return code;
}

function publicRoom(room) {
  return {
    roomCode: room.roomCode,
    status: room.status,
    phase: room.phase,
    category: room.category,
    hostId: room.hostId,
    matchingSize: room.matchingSize || null,
    isMatchmaking: Boolean(room.matchingSize),
    players: room.players.map((player) => ({
      tgId: player.tgId,
      displayName: player.displayName,
      isHost: player.isHost,
      isReady: player.isReady,
      ...(room.phase !== 'clue' ? { clue: player.clue } : {})
    })),
    playerCount: room.players.length,
    minPlayers: MIN_PLAYERS,
    maxPlayers: MAX_PLAYERS,
    votesSubmitted: room.votes.length,
    winner: room.status === 'finished' ? room.winner : ''
  };
}

function resultFor(room) {
  if (room.status !== 'finished') return null;
  const counts = new Map();
  room.votes.forEach((vote) => counts.set(vote.targetId, (counts.get(vote.targetId) || 0) + 1));
  const maxVotes = counts.size ? Math.max(...counts.values()) : 0;
  const leaders = [...counts.entries()].filter(([, count]) => count === maxVotes).map(([id]) => id);
  const eliminatedId = leaders.length === 1 ? leaders[0] : null;
  const eliminated = eliminatedId ? room.players.find((player) => player.tgId === eliminatedId) : null;
  return {
    winner: room.winner,
    eliminatedPlayerId: eliminatedId,
    eliminatedRole: eliminated?.role || 'unknown'
  };
}

function privateRole(room, tgId) {
  const player = room.players.find((item) => item.tgId === tgId);
  if (!player || room.status !== 'active') return null;
  return {
    role: player.role,
    word: player.role === 'imposter' ? null : player.secretWord,
    category: room.category
  };
}

function emitRoom(io, room) {
  io.to(room.roomCode).emit('imposter:room_updated', publicRoom(room));
}

function reply(ack, payload) {
  if (typeof ack === 'function') ack(payload);
}

function fail(ack, code, message) {
  reply(ack, { ok: false, error: { code, message } });
}

function playerName(tgId) {
  return `O‘yinchi ${tgId.slice(-4)}`;
}

async function findPlayerRoom(tgId, roomCode) {
  if (roomCode) {
    return loadRoom('room_code = $1 AND players @> $2::jsonb ORDER BY created_at DESC',
      [String(roomCode).trim().toUpperCase(), holdsPlayer(tgId)]);
  }
  return loadRoom(`players @> $1::jsonb AND status IN ('lobby','active') ORDER BY created_at DESC`, [holdsPlayer(tgId)]);
}

const MATCH_WHERE = `status = 'lobby' AND matching_size = $1 AND match_key = $2 AND NOT (players @> $3::jsonb)
  AND jsonb_array_length(players) < $1 ORDER BY created_at ASC`;

function pickWordAndRoles(room, extra = {}) {
  const selected = WORD_PAIRS[crypto.randomInt(0, WORD_PAIRS.length)];
  const imposterIndex = crypto.randomInt(0, room.players.length);
  room.players = room.players.map((player, index) => ({
    ...player,
    ...extra,
    role: index === imposterIndex ? 'imposter' : 'player',
    secretWord: index === imposterIndex ? '' : selected.word,
    clue: ''
  }));
  room.status = 'active';
  room.phase = 'clue';
  room.category = selected.category;
  room.word = selected.word;
  room.votes = [];
  room.startedAt = new Date();
}

async function startMatchedGame(io, room) {
  if (!room || room.status !== 'lobby' || !room.matchingSize || room.players.length !== room.matchingSize) return null;
  const started = await mutateRoom('id = $1', [room._id], (r) => {
    if (r.status !== 'lobby' || r.matchingSize !== room.matchingSize || r.players.length !== room.matchingSize) return false;
    pickWordAndRoles(r, { isReady: true });
    r.matchKey = null;
  });
  if (!started) return null;
  for (const player of started.players) {
    const recipient = io.sockets.sockets.get(player.socketId);
    if (recipient) recipient.emit('imposter:private_role', privateRole(started, player.tgId));
  }
  emitRoom(io, started);
  io.to(started.roomCode).emit('imposter:match_found', { room: publicRoom(started) });
  return started;
}

export function registerImposterHandlers(io) {
  io.on('connection', (socket) => {
    const tgId = String(socket.data.tgId || '');
    if (!tgId) return;

    const newPlayer = (extra) => normalizePlayer({ tgId, displayName: playerName(tgId), socketId: socket.id, ...extra });
    const setSocketId = (room, id) => {
      const me = room.players.find((p) => p.tgId === tgId);
      if (!me) return false;
      me.socketId = id;
    };

    socket.on('imposter:find_match', async (payload = {}, ack) => {
      try {
        const requestedSize = Number(payload.playerCount);
        if (!Number.isInteger(requestedSize) || requestedSize < MIN_PLAYERS || requestedSize > MAX_PLAYERS) {
          return fail(ack, 'INVALID_PLAYER_COUNT', `O‘yinchilar soni ${MIN_PLAYERS} dan ${MAX_PLAYERS} gacha bo‘lishi kerak.`);
        }
        const existing = await findPlayerRoom(tgId);
        if (existing) return fail(ack, 'ALREADY_IN_ROOM', 'Siz allaqachon faol xona yoki navbatdasiz.');
        const matchKey = `match:${requestedSize}`;
        const joinOpen = () => mutateRoom(MATCH_WHERE, [requestedSize, matchKey, holdsPlayer(tgId)], (r) => {
          r.players.push(newPlayer({ isReady: true }));
        });
        let room = await joinOpen();
        if (!room) {
          try {
            room = await insertRoom(pool, new ImposterRoom({
              roomCode: makeRoomCode(),
              hostId: tgId,
              matchingSize: requestedSize,
              matchKey,
              players: [newPlayer({ isHost: true, isReady: true })]
            }));
          } catch (error) {
            if (!isUniqueViolation(error)) throw error;
            room = await joinOpen();
            if (!room) throw error;
          }
        }
        await socket.join(room.roomCode);
        emitRoom(io, room);
        const started = await startMatchedGame(io, room);
        const latest = started || room;
        reply(ack, { ok: true, room: publicRoom(latest), waiting: !started, playerCount: latest.players.length, matchingSize: requestedSize });
      } catch (error) {
        console.error('[Imposter] find_match:', error.message);
        fail(ack, 'MATCH_FAILED', 'Mos o‘yinchilarni topib bo‘lmadi. Qayta urinib ko‘ring.');
      }
    });

    socket.on('imposter:cancel_match', async (payload = {}, ack) => {
      try {
        const found = await tx(async (client) => {
          const { rows } = await client.query(
            `SELECT * FROM imposter_rooms WHERE players @> $1::jsonb AND status = 'lobby' AND matching_size IS NOT NULL
             ORDER BY created_at DESC LIMIT 1 FOR UPDATE`, [holdsPlayer(tgId)]);
          if (!rows[0]) return null;
          const room = rowToRoom(rows[0]);
          const remaining = room.players.filter((player) => player.tgId !== tgId);
          if (!remaining.length) {
            await client.query('DELETE FROM imposter_rooms WHERE id = $1', [room._id]);
          } else {
            room.players = remaining;
            await saveRoom(client, room);
          }
          return room;
        });
        if (!found) return reply(ack, { ok: true, cancelled: false });
        socket.leave(found.roomCode);
        reply(ack, { ok: true, cancelled: true });
      } catch (error) {
        console.error('[Imposter] cancel_match:', error.message);
        fail(ack, 'CANCEL_MATCH_FAILED', 'Qidiruvni bekor qilib bo‘lmadi.');
      }
    });

    socket.on('imposter:create_room', async (payload = {}, ack) => {
      try {
        const existing = await findPlayerRoom(tgId);
        if (existing) return fail(ack, 'ALREADY_IN_ROOM', 'Siz allaqachon faol xonadasiz.');
        let room;
        for (let attempt = 0; attempt < 5; attempt += 1) {
          try {
            room = await insertRoom(pool, new ImposterRoom({
              roomCode: makeRoomCode(),
              hostId: tgId,
              players: [newPlayer({ isHost: true, isReady: false })]
            }));
            break;
          } catch (error) {
            if (!isUniqueViolation(error) || attempt === 4) throw error;
          }
        }
        await socket.join(room.roomCode);
        const state = publicRoom(room);
        reply(ack, { ok: true, room: state });
        socket.emit('imposter:room_updated', state);
      } catch (error) {
        console.error('[Imposter] create_room:', error.message);
        fail(ack, 'CREATE_FAILED', 'Xona yaratib bo‘lmadi. Qayta urinib ko‘ring.');
      }
    });

    socket.on('imposter:join_room', async (payload = {}, ack) => {
      try {
        const code = String(payload.roomCode || '').trim().toUpperCase();
        if (!/^[A-HJ-NP-Z2-9]{6}$/.test(code)) return fail(ack, 'INVALID_CODE', 'Xona kodi noto‘g‘ri.');
        const existing = await findPlayerRoom(tgId);
        if (existing) {
          if (existing.roomCode !== code) return fail(ack, 'ALREADY_IN_ROOM', 'Avval joriy xonadan chiqing.');
          await socket.join(code);
          const refreshed = await mutateRoom('room_code = $1', [code], (r) => setSocketId(r, socket.id));
          reply(ack, { ok: true, room: publicRoom(refreshed), privateRole: privateRole(refreshed, tgId) });
          socket.emit('imposter:room_updated', publicRoom(refreshed));
          return;
        }
        const room = await mutateRoom(`room_code = $1 AND status = 'lobby'`, [code], (r) => {
          if (r.players.length >= MAX_PLAYERS || r.players.some((p) => p.tgId === tgId)) return false;
          r.players.push(newPlayer({ isReady: false }));
        });
        if (!room) return fail(ack, 'ROOM_UNAVAILABLE', 'Xona topilmadi yoki unga qo‘shilish mumkin emas.');
        await socket.join(code);
        emitRoom(io, room);
        reply(ack, { ok: true, room: publicRoom(room) });
      } catch (error) {
        console.error('[Imposter] join_room:', error.message);
        fail(ack, 'JOIN_FAILED', 'Xonaga qo‘shilib bo‘lmadi.');
      }
    });

    socket.on('imposter:set_ready', async (payload = {}, ack) => {
      try {
        const room = await findPlayerRoom(tgId, payload.roomCode);
        if (!room || room.status !== 'lobby') return fail(ack, 'ROOM_NOT_FOUND', 'Faol kutish xonasi topilmadi.');
        const updated = await mutateRoom(`id = $1 AND status = 'lobby'`, [room._id], (r) => {
          const me = r.players.find((p) => p.tgId === tgId);
          if (!me) return false;
          me.isReady = Boolean(payload.isReady);
          me.socketId = socket.id;
        }) || await loadRoom('id = $1', [room._id]);
        emitRoom(io, updated);
        reply(ack, { ok: true, room: publicRoom(updated) });
      } catch (error) {
        console.error('[Imposter] set_ready:', error.message);
        fail(ack, 'READY_FAILED', 'Tayyorlik holati saqlanmadi.');
      }
    });

    socket.on('imposter:start_game', async (payload = {}, ack) => {
      try {
        const room = await findPlayerRoom(tgId, payload.roomCode);
        if (!room || room.status !== 'lobby') return fail(ack, 'ROOM_NOT_FOUND', 'Kutish xonasi topilmadi.');
        if (room.hostId !== tgId) return fail(ack, 'HOST_ONLY', 'O‘yinni faqat xona egasi boshlashi mumkin.');
        if (room.players.length < MIN_PLAYERS) return fail(ack, 'NOT_ENOUGH_PLAYERS', `O‘yinni boshlash uchun kamida ${MIN_PLAYERS} o‘yinchi kerak.`);
        if (room.players.some((player) => !player.isReady)) return fail(ack, 'PLAYERS_NOT_READY', 'Barcha o‘yinchilar tayyor bo‘lishi kerak.');

        const started = await mutateRoom(`id = $1 AND status = 'lobby' AND host_id = $2`, [room._id, tgId], (r) => {
          pickWordAndRoles(r);
        });
        if (!started) return fail(ack, 'START_CONFLICT', 'O‘yin holati o‘zgardi. Xonani yangilang.');
        for (const player of started.players) {
          const recipient = io.sockets.sockets.get(player.socketId);
          if (recipient) recipient.emit('imposter:private_role', privateRole(started, player.tgId));
        }
        emitRoom(io, started);
        reply(ack, { ok: true, room: publicRoom(started) });
      } catch (error) {
        console.error('[Imposter] start_game:', error.message);
        fail(ack, 'START_FAILED', 'O‘yinni boshlab bo‘lmadi.');
      }
    });

    socket.on('imposter:get_state', async (payload = {}, ack) => {
      try {
        const room = await findPlayerRoom(tgId, payload.roomCode);
        if (!room) return fail(ack, 'ROOM_NOT_FOUND', 'Siz uchun faol xona topilmadi.');
        await socket.join(room.roomCode);
        const refreshed = await mutateRoom('id = $1', [room._id], (r) => setSocketId(r, socket.id)) || room;
        const state = publicRoom(refreshed);
        const role = privateRole(refreshed, tgId);
        socket.emit('imposter:room_updated', state);
        if (role) socket.emit('imposter:private_role', role);
        reply(ack, { ok: true, room: state, privateRole: role, result: resultFor(refreshed) });
      } catch (error) {
        console.error('[Imposter] get_state:', error.message);
        fail(ack, 'STATE_FAILED', 'Xona ma’lumotini olib bo‘lmadi.');
      }
    });

    socket.on('imposter:submit_clue', async (payload = {}, ack) => {
      try {
        const room = await findPlayerRoom(tgId, payload.roomCode);
        if (!room || room.status !== 'active' || room.phase !== 'clue') return fail(ack, 'CLUE_CLOSED', 'Maslahat yuborish vaqti emas.');
        const clue = String(payload.clue || '').trim().slice(0, 80);
        if (!clue) return fail(ack, 'EMPTY_CLUE', 'Maslahat matnini kiriting.');
        const updated = await mutateRoom(`id = $1 AND status = 'active' AND phase = 'clue'`, [room._id], (r) => {
          const me = r.players.find((p) => p.tgId === tgId && p.clue === '');
          if (!me) return false;
          me.clue = clue;
        });
        if (!updated) return fail(ack, 'CLUE_ALREADY_SENT', 'Siz maslahat yuborib bo‘lgansiz.');
        emitRoom(io, updated);
        reply(ack, { ok: true, submitted: true });
      } catch (error) {
        console.error('[Imposter] submit_clue:', error.message);
        fail(ack, 'CLUE_FAILED', 'Maslahatni saqlab bo‘lmadi.');
      }
    });

    socket.on('imposter:advance_phase', async (payload = {}, ack) => {
      try {
        const room = await findPlayerRoom(tgId, payload.roomCode);
        if (!room || room.status !== 'active') return fail(ack, 'GAME_NOT_ACTIVE', 'O‘yin faol emas.');
        if (room.hostId !== tgId) return fail(ack, 'HOST_ONLY', 'Bosqichni faqat xona egasi o‘zgartiradi.');
        const next = { clue: 'discussion', discussion: 'voting' }[room.phase];
        if (!next) return fail(ack, 'INVALID_PHASE', 'Bu bosqichdan keyin o‘tib bo‘lmaydi.');
        const updated = await mutateRoom(`id = $1 AND status = 'active' AND phase = $2 AND host_id = $3`, [room._id, room.phase, tgId], (r) => {
          r.phase = next;
          if (next === 'voting') r.votes = [];
        });
        if (!updated) return fail(ack, 'PHASE_CONFLICT', 'O‘yin bosqichi o‘zgargan. Holatni yangilang.');
        emitRoom(io, updated);
        reply(ack, { ok: true, room: publicRoom(updated) });
      } catch (error) {
        console.error('[Imposter] advance_phase:', error.message);
        fail(ack, 'PHASE_FAILED', 'O‘yin bosqichini o‘zgartirib bo‘lmadi.');
      }
    });

    socket.on('imposter:vote', async (payload = {}, ack) => {
      try {
        const room = await findPlayerRoom(tgId, payload.roomCode);
        if (!room || room.status !== 'active' || room.phase !== 'voting') return fail(ack, 'VOTING_CLOSED', 'Ovoz berish hozir ochiq emas.');
        const targetId = String(payload.targetId || '');
        if (!room.players.some((p) => p.tgId === targetId)) return fail(ack, 'INVALID_TARGET', 'Tanlangan o‘yinchi bu xonada yo‘q.');
        if (targetId === tgId) return fail(ack, 'SELF_VOTE', 'O‘zingizga ovoz bera olmaysiz.');

        // Ovoz yozish va (oxirgi ovoz bo'lsa) o'yinni yakunlash bitta tranzaksiyada
        let finishedInfo = null;
        const updated = await mutateRoom(`id = $1 AND status = 'active' AND phase = 'voting'`, [room._id], (r) => {
          if (!r.players.some((p) => p.tgId === tgId) || r.votes.some((v) => v.voterId === tgId)) return false;
          r.votes.push({ voterId: tgId, targetId });
          if (r.votes.length === r.players.length) {
            const counts = new Map();
            r.votes.forEach((vote) => counts.set(vote.targetId, (counts.get(vote.targetId) || 0) + 1));
            const maxVotes = Math.max(...counts.values());
            const leaders = [...counts.entries()].filter(([, count]) => count === maxVotes).map(([id]) => id);
            const eliminatedId = leaders.length === 1 ? leaders[0] : null;
            const eliminated = eliminatedId ? r.players.find((p) => p.tgId === eliminatedId) : null;
            const winner = eliminated?.role === 'imposter' ? 'crew' : 'imposter';
            r.status = 'finished';
            r.phase = 'results';
            r.winner = winner;
            r.finishedAt = new Date();
            finishedInfo = { winner, eliminatedId, eliminatedRole: eliminated?.role || 'unknown' };
          }
        });
        if (!updated) return fail(ack, 'ALREADY_VOTED', 'Siz ovoz berib bo‘lgansiz.');
        io.to(updated.roomCode).emit('imposter:vote_progress', { votesSubmitted: updated.votes.length, totalPlayers: updated.players.length });
        if (finishedInfo) {
          io.to(updated.roomCode).emit('imposter:game_result', {
            winner: finishedInfo.winner,
            eliminatedPlayerId: finishedInfo.eliminatedId,
            eliminatedRole: finishedInfo.eliminatedRole,
            votes: updated.votes.map((vote) => ({ targetId: vote.targetId })),
            room: publicRoom(updated)
          });
        }
        reply(ack, { ok: true, votesSubmitted: updated.votes.length, room: publicRoom(updated) });
      } catch (error) {
        console.error('[Imposter] vote:', error.message);
        fail(ack, 'VOTE_FAILED', 'Ovoz saqlanmadi. Qayta urinib ko‘ring.');
      }
    });

    socket.on('imposter:leave_room', async (payload = {}, ack) => {
      try {
        const room = await findPlayerRoom(tgId, payload.roomCode);
        if (!room) return reply(ack, { ok: true });
        if (room.status !== 'lobby') return fail(ack, 'GAME_IN_PROGRESS', 'O‘yin boshlanganidan keyin xonani tark etib bo‘lmaydi.');
        const outcome = await tx(async (client) => {
          const { rows } = await client.query(`SELECT * FROM imposter_rooms WHERE id = $1 AND status = 'lobby' FOR UPDATE`, [room._id]);
          if (!rows[0]) return { deleted: false, room: null };
          const locked = rowToRoom(rows[0]);
          const remaining = locked.players.filter((player) => player.tgId !== tgId);
          if (!remaining.length) {
            await client.query('DELETE FROM imposter_rooms WHERE id = $1', [locked._id]);
            return { deleted: true, room: locked };
          }
          const nextHost = locked.hostId === tgId ? remaining[0].tgId : locked.hostId;
          locked.players = remaining.map((player) => ({ ...player, isHost: player.tgId === nextHost }));
          locked.hostId = nextHost;
          await saveRoom(client, locked);
          return { deleted: false, room: locked };
        });
        socket.leave(room.roomCode);
        if (outcome.deleted) return reply(ack, { ok: true, deleted: true });
        if (!outcome.room) return reply(ack, { ok: true });
        emitRoom(io, outcome.room);
        reply(ack, { ok: true, room: publicRoom(outcome.room) });
      } catch (error) {
        console.error('[Imposter] leave_room:', error.message);
        fail(ack, 'LEAVE_FAILED', 'Xonadan chiqib bo‘lmadi.');
      }
    });

    socket.on('disconnect', async () => {
      try {
        const room = await findPlayerRoom(tgId);
        if (!room || room.status !== 'lobby') return;
        await mutateRoom(`id = $1 AND status = 'lobby'`, [room._id], (r) => {
          const me = r.players.find((p) => p.tgId === tgId && p.socketId === socket.id);
          if (!me) return false;
          me.socketId = '';
        });
      } catch (error) {
        console.error('[Imposter] disconnect cleanup:', error.message);
      }
    });
  });
}

export { ImposterRoom, publicRoom };
