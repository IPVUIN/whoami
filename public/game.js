// ตรรกะเกมทั้งหมด — รันในเบราว์เซอร์ของเจ้าของห้อง แล้วส่ง state ให้ทุกคนผ่าน Supabase Realtime
// room เป็น object ธรรมดา (JSON ได้) เพื่อส่งผ่านเน็ตและเก็บลง localStorage ได้
(function () {
  const { CATEGORIES, parseEntry } = window.WAI_WORDS;

  // คะแนนตามจำนวนผู้เล่น: เล่น N คน → คนแรกได้ N, คนถัดไปได้ N-1, ... คนสุดท้ายได้ 1
  // เช่น 4 คน = 4/3/2/1, 5 คน = 5/4/3/2/1 (ตอบไม่ได้ = 0)
  const pointsFor = (rank, playerCount) => Math.max(1, playerCount - rank);
  const VOTE_MS = 20000;
  const LIMITS = { rounds: [1, 10], roundTime: [60, 900] };
  const MAX_PLAYERS = 12;

  const now = () => Date.now();
  const clamp = (v, [a, b]) => Math.min(b, Math.max(a, Math.round(Number(v) || a)));
  const norm = (s) => String(s || '').toLowerCase().normalize('NFC').replace(/[\s\-_.,'"!?()・:;]/g, '');
  const shuffle = (arr) => {
    const a = [...arr];
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  };

  const getP = (room, id) => room.players.find((p) => p.id === id);
  const nameOf = (room, id) => getP(room, id)?.name ?? '?';
  const isOnline = (room, id) => !!getP(room, id)?.connected;
  function addLog(room, text) {
    room.log.push({ t: now(), text });
    if (room.log.length > 60) room.log.shift();
  }

  function createRoom(code, hostId, hostName) {
    return {
      v: 0,
      code,
      hostId,
      players: [{ id: hostId, name: hostName, score: 0, connected: true }],
      settings: { category: 'anime', customList: '', wordMode: 'random', rounds: 5, roundTime: 300 },
      phase: 'lobby', // lobby | writing | playing | roundEnd | gameOver
      round: 0,
      game: null,
      r: null,
      log: [],
    };
  }

  // ---------- คลังคำ ----------
  function wordPool(room) {
    const s = room.settings;
    if (s.category === 'custom') {
      const list = s.customList.split(/[\n,]/).map(parseEntry).filter(Boolean);
      if (list.length) return list;
    }
    return (CATEGORIES[s.category] || CATEGORIES.anime).words;
  }

  function pickWord(room) {
    const pool = wordPool(room);
    const used = room.game.used;
    let fresh = pool.filter((w) => !used.includes(norm(w.word)));
    if (!fresh.length) {
      used.length = 0;
      fresh = pool;
    }
    const w = fresh[Math.floor(Math.random() * fresh.length)];
    used.push(norm(w.word));
    return w;
  }

  // ---------- ลำดับเกม ----------
  function startGame(room) {
    const participants = room.players.filter((p) => p.connected).map((p) => p.id);
    for (const p of room.players) p.score = 0;
    room.game = { participants, used: [] };
    room.round = 0;
    room.log = [];
    addLog(room, `🎮 เริ่มเกม! ${room.settings.rounds} รอบ`);
    nextRound(room);
  }

  function nextRound(room) {
    room.round++;
    const participants = room.game.participants;
    room.r = {
      participants,
      words: {},
      solved: [],
      out: [], // ทายผิดแล้ว หมดสิทธิ์รอบนี้
      roundPoints: {},
      pending: {},
      turnOrder: [],
      turnIdx: -1,
      turn: null,
      endsAt: 0,
      writeFor: {},
      written: {},
    };
    addLog(room, `— รอบที่ ${room.round} —`);
    if (room.settings.wordMode === 'custom' && participants.length >= 2) {
      // ทุกคนตั้งคำให้เพื่อนคนถัดไป (หมุนเวียนทุกรอบ)
      const n = participants.length;
      const shift = ((room.round - 1) % (n - 1)) + 1;
      participants.forEach((id, i) => (room.r.writeFor[id] = participants[(i + shift) % n]));
      room.phase = 'writing';
    } else {
      beginPlay(room);
    }
  }

  function beginPlay(room) {
    const r = room.r;
    for (const id of r.participants) r.words[id] = r.written[id] || pickWord(room);
    room.phase = 'playing';
    r.endsAt = now() + room.settings.roundTime * 1000;
    r.turnOrder = shuffle(r.participants);
    r.turnIdx = -1;
    advanceTurn(room);
  }

  const canStillPlay = (room, id) => isOnline(room, id) && !room.r.solved.includes(id) && !room.r.out.includes(id);

  // ตาถัดไป: ข้ามคนที่ตอบถูกแล้วหรือหลุด (ไม่มีจับเวลาต่อตา)
  function advanceTurn(room) {
    const r = room.r;
    r.turn = null;
    if (r.final) return checkRoundEnd(room); // ช่วงหมดเวลาไม่มีตา ใครตอบก่อนก็ได้
    const n = r.turnOrder.length;
    for (let step = 1; step <= n; step++) {
      const idx = (r.turnIdx + step) % n;
      const id = r.turnOrder[idx];
      if (canStillPlay(room, id)) {
        r.turnIdx = idx;
        r.turn = { askerId: id };
        return;
      }
    }
    endRound(room);
  }

  function checkRoundEnd(room) {
    if (room.phase !== 'playing') return;
    if (!room.r.participants.some((id) => canStillPlay(room, id))) endRound(room);
  }

  function endRound(room) {
    if (room.phase !== 'playing') return;
    const r = room.r;
    r.turn = null;
    r.pending = {};
    room.phase = room.round >= room.settings.rounds ? 'gameOver' : 'roundEnd';
    addLog(room, `⏹ จบรอบที่ ${room.round}`);
    if (room.phase === 'gameOver') {
      const best = Math.max(...room.players.map((p) => p.score));
      const winners = room.players.filter((p) => p.score === best).map((p) => p.name);
      addLog(room, `🏆 ผู้ชนะ: ${winners.join(', ')} (${best} คะแนน)`);
    }
  }

  // ---------- การทาย (เฉพาะตาตัวเอง, ทายแล้วจบตา) ----------
  function solve(room, id) {
    const r = room.r;
    delete r.pending[id];
    const rank = r.solved.length;
    const pts = pointsFor(rank, r.participants.length);
    r.solved.push(id);
    r.roundPoints[id] = pts;
    getP(room, id).score += pts;
    addLog(room, `🎉 ${nameOf(room, id)} ตอบถูก! "${r.words[id].word}" (อันดับ ${rank + 1}, +${pts})`);
    if (r.turn?.askerId === id) advanceTurn(room);
    checkRoundEnd(room);
  }

  function wrongGuess(room, id, text) {
    const r = room.r;
    delete r.pending[id];
    r.out.push(id);
    addLog(room, `❌ ${nameOf(room, id)} ทายผิด: "${text}" — เฉลยคือ "${r.words[id].word}"`);
    if (r.turn?.askerId === id) advanceTurn(room);
    checkRoundEnd(room);
  }

  function resolvePending(room, id, timedOut = false) {
    if (room.phase !== 'playing') return;
    const pg = room.r.pending[id];
    if (!pg) return;
    const voters = room.r.participants.filter((v) => v !== id && isOnline(room, v));
    const acc = voters.filter((v) => pg.votes[v] === true).length;
    const rej = voters.filter((v) => pg.votes[v] === false).length;
    const need = Math.floor(voters.length / 2) + 1; // ต้องได้เสียงเกินครึ่ง
    if (voters.length && acc >= need) solve(room, id);
    else if (!voters.length || rej > voters.length - need || timedOut) wrongGuess(room, id, pg.text);
  }

  function checkAllWritten(room) {
    const r = room.r;
    const writers = r.participants.filter((w) => isOnline(room, w));
    if (writers.every((w) => r.written[r.writeFor[w]])) beginPlay(room);
  }

  // เมื่อมีคนหลุด/กลับมา ให้เกมเดินต่อได้
  function afterPresence(room) {
    if (room.phase === 'playing') {
      const r = room.r;
      if (r.turn && !isOnline(room, r.turn.askerId) && !r.pending[r.turn.askerId]) advanceTurn(room);
      if (room.phase === 'playing') {
        for (const id of Object.keys(r.pending)) resolvePending(room, id);
        checkRoundEnd(room);
      }
    } else if (room.phase === 'writing') {
      checkAllWritten(room);
    }
  }

  // รองรับ state จากเวอร์ชันเก่า (ห้องที่ค้างใน localStorage ก่อนอัปเดต)
  function upgrade(room) {
    if (room.r && !room.r.out) room.r.out = [];
  }

  // ---------- รับรายชื่อคนออนไลน์ (จาก Supabase Presence) ----------
  function setPresence(room, onlineIds) {
    upgrade(room);
    let changed = false;
    for (const p of [...room.players]) {
      const on = onlineIds.has(p.id);
      if (p.connected !== on) {
        changed = true;
        if (!on && room.phase === 'lobby') room.players.splice(room.players.indexOf(p), 1);
        else p.connected = on;
      }
    }
    if (changed) afterPresence(room);
    return changed;
  }

  // ---------- คำสั่งจากผู้เล่น ----------
  // คืนค่า true ถ้า state เปลี่ยน
  function apply(room, from, a) {
    upgrade(room);
    const me = getP(room, from);
    const isHost = from === room.hostId;
    const r = room.r;
    switch (a?.type) {
      case 'join': {
        const name = String(a.name || '').trim().slice(0, 16) || 'ผู้เล่น';
        if (me) {
          me.name = name;
          me.connected = true;
          afterPresence(room);
          return true;
        }
        if (room.phase !== 'lobby' || room.players.length >= MAX_PLAYERS) return false;
        room.players.push({ id: from, name, score: 0, connected: true });
        return true;
      }
      case 'leave': {
        if (!me) return false;
        if (room.phase === 'lobby') room.players.splice(room.players.indexOf(me), 1);
        else me.connected = false;
        afterPresence(room);
        return true;
      }
    }
    if (!me) return false;

    switch (a.type) {
      case 'settings': {
        if (!isHost || room.phase !== 'lobby') return false;
        const s = a.settings || {};
        const st = room.settings;
        if (s.category in CATEGORIES || s.category === 'custom') st.category = s.category;
        if (s.wordMode === 'random' || s.wordMode === 'custom') st.wordMode = s.wordMode;
        if (typeof s.customList === 'string') st.customList = s.customList.slice(0, 5000);
        for (const k of Object.keys(LIMITS)) if (s[k] !== undefined) st[k] = clamp(s[k], LIMITS[k]);
        return true;
      }
      case 'start':
        if (!isHost || room.phase !== 'lobby' || room.players.filter((p) => p.connected).length < 2) return false;
        startGame(room);
        return true;
      case 'forceStart':
        if (!isHost || room.phase !== 'writing') return false;
        beginPlay(room); // คนที่ยังไม่ตั้งคำ จะได้คำสุ่มแทน
        return true;
      case 'nextRound':
        if (!isHost || room.phase !== 'roundEnd') return false;
        nextRound(room);
        return true;
      case 'backToLobby':
        if (!isHost) return false;
        room.phase = 'lobby';
        room.r = null;
        room.game = null;
        room.round = 0;
        room.players = room.players.filter((p) => p.connected);
        for (const p of room.players) p.score = 0;
        return true;
      case 'endRoundNow':
        if (!isHost || room.phase !== 'playing') return false;
        endRound(room);
        return true;
      case 'submitWord': {
        if (room.phase !== 'writing') return false;
        const target = r.writeFor[from];
        const entry = parseEntry(String(a.text || '').slice(0, 60));
        if (!target || !entry) return false;
        r.written[target] = entry;
        checkAllWritten(room);
        return true;
      }
      // จบตาตัวเอง — เจ้าของห้องกดข้ามตาคนอื่นได้ เผื่อมีคน AFK
      case 'endTurn': {
        if (room.phase !== 'playing') return false;
        if (r.final) {
          // ช่วงหมดเวลา: กดยอมแพ้ได้เองตลอด = 0 คะแนน
          if (!r.participants.includes(from) || r.solved.includes(from) || r.out.includes(from) || r.pending[from]) return false;
          r.out.push(from);
          addLog(room, `🏳️ ${nameOf(room, from)} ยอมแพ้ — เฉลยคือ "${r.words[from].word}"`);
          checkRoundEnd(room);
          return true;
        }
        if (!r.turn || r.pending[r.turn.askerId]) return false;
        if (r.turn.askerId !== from && !isHost) return false;
        const who = r.turn.askerId;
        if (who !== from) addLog(room, `⏭ เจ้าของห้องข้ามตาของ ${nameOf(room, who)}`);
        advanceTurn(room);
        return true;
      }
      case 'guess': {
        if (room.phase !== 'playing' || !r.participants.includes(from)) return false;
        // ปกติทายได้เฉพาะตาตัวเอง / หมดเวลาแล้วใครตอบก่อนก็ได้ (คนละ 1 ครั้ง)
        if (!r.final && r.turn?.askerId !== from) return false;
        if (r.solved.includes(from) || r.out.includes(from) || r.pending[from]) return false;
        const guess = String(a.text || '').trim().slice(0, 60);
        if (!guess) return false;
        const w = r.words[from];
        const g = norm(guess);
        if ([w.word, ...w.aliases].some((x) => norm(x) === g)) {
          solve(room, from);
          return true;
        }
        // ระบบตรวจไม่ได้ → ให้เพื่อนโหวต (เผื่อสะกดต่าง/ใช้ชื่ออื่น)
        r.pending[from] = { text: guess, votes: {}, endsAt: now() + VOTE_MS };
        addLog(room, `🤔 ${me.name} ทายว่า "${guess}" — รอเพื่อนโหวต`);
        resolvePending(room, from);
        return true;
      }
      case 'vote': {
        const pg = r?.pending[a.id];
        if (room.phase !== 'playing' || !pg || a.id === from || !r.participants.includes(from)) return false;
        pg.votes[from] = !!a.accept;
        resolvePending(room, a.id);
        return true;
      }
    }
    return false;
  }

  // ---------- นาฬิกา (เจ้าของห้องเรียกทุก 250ms) ----------
  function tick(room) {
    upgrade(room);
    if (room.phase !== 'playing') return false;
    const t = now();
    const r = room.r;
    if (!r.final && t >= r.endsAt) {
      // หมดเวลา → คนที่ยังเหลือแย่งกันตอบ ไม่มีตา ใครถูกก่อนได้อันดับก่อน (คนละ 1 ครั้ง)
      r.final = true;
      r.turn = null;
      addLog(room, '⏰ หมดเวลา! คนที่เหลือแย่งกันตอบ ใครตอบถูกก่อนได้คะแนนก่อน (คนละ 1 ครั้ง)');
      checkRoundEnd(room);
      return true;
    }
    let changed = false;
    for (const id of Object.keys(r.pending)) {
      if (room.phase === 'playing' && r.pending[id] && t >= r.pending[id].endsAt) {
        resolvePending(room, id, true);
        changed = true;
      }
    }
    return changed;
  }

  // ---------- มุมมองของผู้เล่นแต่ละคน (ซ่อนคำของตัวเอง) ----------
  function view(room, me) {
    upgrade(room);
    const r = room.r;
    const reveal = room.phase === 'roundEnd' || room.phase === 'gameOver';
    const players = room.players.map((p) => {
      const inRound = !!r && r.participants.includes(p.id);
      const rank = r ? r.solved.indexOf(p.id) : -1;
      const w = inRound && r.words[p.id];
      return {
        id: p.id, name: p.name, score: p.score, connected: p.connected,
        inRound, solvedRank: rank,
        out: !!r && r.out.includes(p.id),
        // คนที่ทายผิด/ยอมแพ้ ได้เห็นเฉลยคำตัวเองทันที
        word: w && (p.id !== me || rank >= 0 || reveal || r.out.includes(p.id)) ? w.word : null,
        roundPoints: r ? r.roundPoints[p.id] || 0 : 0,
      };
    });

    let writing = null;
    if (room.phase === 'writing') {
      const target = r.writeFor[me];
      writing = {
        targetId: target || null,
        targetName: target ? nameOf(room, target) : null,
        submitted: target ? !!r.written[target] : true,
        waiting: r.participants.filter((w) => isOnline(room, w) && !r.written[r.writeFor[w]]).map((w) => nameOf(room, w)),
      };
    }

    return {
      me, code: room.code, hostId: room.hostId, phase: room.phase, round: room.round,
      settings: room.settings,
      categories: Object.fromEntries(Object.entries(CATEGORIES).map(([k, v]) => [k, v.label])),
      players,
      roundEndsAt: r?.endsAt || 0,
      final: !!r?.final,
      turn: r?.turn ? { askerId: r.turn.askerId } : null,
      pending: r
        ? Object.entries(r.pending).map(([id, pg]) => ({
            id, text: pg.text, endsAt: pg.endsAt, myVote: pg.votes[me] ?? null,
            accepts: Object.values(pg.votes).filter((v) => v).length,
            rejects: Object.values(pg.votes).filter((v) => !v).length,
          }))
        : [],
      writing,
      log: room.log.slice(-30),
    };
  }

  window.WAI_GAME = { createRoom, apply, tick, setPresence, view, addLog, getP };
})();
