const $ =(s) => document.querySelector(s);
const $$ = (s) => document.querySelectorAll(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const store = {
  get: (k) => { try { return localStorage.getItem(k); } catch { return null; } },
  set: (k, v) => { try { localStorage.setItem(k, v); } catch {} },
  del: (k) => { try { localStorage.removeItem(k); } catch {} },
};

let pid = store.get('wai_pid');
if (!pid) {
  pid = crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(36).slice(2) + Date.now();
  store.set('wai_pid', pid);
}

let S = null;          // state ล่าสุดจากเซิร์ฟเวอร์
let offset = 0;        // เวลาเซิร์ฟเวอร์ - เวลาเครื่อง
let lastAsker = null;
let lastSolvedCount = 0;

// ---------- utils ----------
let toastTimer;
function toast(msg, ms = 2600) {
  const el = $('#toast');
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.hidden = true), ms);
}
function show(id) {
  for (const el of $$('.screen')) el.hidden = el.id !== id;
}
function beep(freq = 660, dur = 0.15) {
  try {
    const ctx = (beep.ctx ||= new (window.AudioContext || window.webkitAudioContext)());
    const o = ctx.createOscillator();
    const g = ctx.createGain();
    o.frequency.value = freq;
    g.gain.setValueAtTime(0.15, ctx.currentTime);
    g.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + dur);
    o.connect(g).connect(ctx.destination);
    o.start();
    o.stop(ctx.currentTime + dur);
  } catch {}
}
const nameOf = (id) => S?.players.find((p) => p.id === id)?.name ?? '?';
const isHost = () => S && S.hostId === S.me;
const setVal = (el, v) => { if (document.activeElement !== el && el.value !== String(v)) el.value = v; };

// ---------- เครือข่าย: Supabase Realtime ----------
// เจ้าของห้องถือ state ของเกม แล้ว broadcast ให้ทุกคน
// คนอื่นส่ง "action" ไปให้เจ้าของห้องประมวลผล
// ถ้าเจ้าของห้องหลุดเกิน 5 วินาที ผู้เล่นคนถัดไปจะรับช่วงเป็นเจ้าของห้องแทน (ทุกคนมี state ล่าสุดอยู่แล้ว)
const Game = window.WAI_GAME;
const sb = window.supabase.createClient(window.WAI_CONFIG.supabaseUrl, window.WAI_CONFIG.supabaseKey, {
  realtime: { params: { eventsPerSecond: 30 } },
});

const net = {
  ch: null,
  code: null,
  room: null,      // state ล่าสุด (ของจริงถ้าเราเป็นเจ้าของห้อง)
  amHost: false,
  online: new Set(),
  takeoverTimer: null,
  joinTimer: null,
  lastJoinSent: 0,
};

const hostKey = (code) => `wai_hostroom_${code}`;
const makeCode = () => Array.from({ length: 4 }, () => 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'[Math.floor(Math.random() * 32)]).join('');

function bcast(event, payload) {
  net.ch?.send({ type: 'broadcast', event, payload });
}

// ส่งคำสั่งของเรา: ถ้าเป็นเจ้าของห้องก็ประมวลผลเลย ไม่งั้นส่งให้เจ้าของห้อง
function send(a) {
  if (net.amHost) hostApply(pid, a);
  else bcast('action', { from: pid, a });
}
// ให้โค้ดส่วนหน้าจอเรียกแบบเดิมได้
const socket = {
  emit(type, arg) {
    const a = { type };
    if (typeof arg === 'string') a.text = arg;
    else if (type === 'settings') a.settings = arg;
    else if (arg) Object.assign(a, arg);
    send(a);
  },
};

function render() {
  if (!net.room) return;
  const me = Game.getP(net.room, pid);
  if (!me) {
    if (net.room.phase === 'lobby') return requestJoin();
    toast('เกมเริ่มไปแล้ว รอให้จบเกมก่อนนะ');
    return leaveRoom(false);
  }
  onView(Game.view(net.room, pid), net.room.hostNow);
}

// ---------- ฝั่งเจ้าของห้อง ----------
function commit() {
  const room = net.room;
  room.v++;
  room.hostNow = Date.now();
  bcast('state', room);
  store.set(hostKey(room.code), JSON.stringify(room));
  render();
}
function hostApply(from, a) {
  if (Game.apply(net.room, from, a)) commit();
}
function becomeHost(room, note) {
  net.amHost = true;
  net.room = room;
  room.hostId = pid;
  if (note) Game.addLog(room, note);
  Game.setPresence(room, onlineSet());
  commit();
}
setInterval(() => {
  if (net.amHost && net.room && Game.tick(net.room)) commit();
}, 250);
// ส่ง state ซ้ำทุก 3 วิ เผื่อมีใครพลาดข้อความ
setInterval(() => {
  if (net.amHost && net.room) bcast('state', net.room);
}, 3000);

// ---------- ฝั่งทุกคน ----------
function onlineSet() {
  const s = new Set(net.online);
  s.add(pid);
  return s;
}

function onRemoteState(st) {
  if (!st || st.code !== net.code) return;
  if (net.room && st.v <= net.room.v) return;
  if (net.amHost && st.hostId !== pid) net.amHost = false; // มีเจ้าของห้องคนใหม่แล้ว
  net.room = st;
  if (!net.amHost && st.hostId === pid) {
    // state บอกว่าเราเป็นเจ้าของห้อง (เช่น กลับมาหลังรีเฟรช)
    net.amHost = true;
    Game.setPresence(st, onlineSet());
  }
  render();
  checkHost();
}

function onPresenceSync() {
  const state = net.ch.presenceState();
  net.online = new Set(Object.keys(state));
  if (net.amHost) {
    if (Game.setPresence(net.room, onlineSet())) commit();
  } else checkHost();
}

// เจ้าของห้องหายไป → คนแรกในรายชื่อที่ยังออนไลน์รับช่วงต่อ
function checkHost() {
  const room = net.room;
  if (!room || net.amHost) return;
  if (net.online.has(room.hostId)) {
    clearTimeout(net.takeoverTimer);
    net.takeoverTimer = null;
    return;
  }
  if (net.takeoverTimer) return;
  net.takeoverTimer = setTimeout(() => {
    net.takeoverTimer = null;
    const r = net.room;
    if (!r || net.amHost || net.online.has(r.hostId)) return;
    const next = r.players.find((p) => onlineSet().has(p.id));
    if (next?.id === pid) {
      const copy = JSON.parse(JSON.stringify(r));
      becomeHost(copy, `👑 ${Game.getP(copy, pid)?.name} เป็นเจ้าของห้องแทน`);
    }
  }, 5000);
}

function requestJoin() {
  if (Date.now() - net.lastJoinSent < 1500) return;
  net.lastJoinSent = Date.now();
  send({ type: 'join', name: store.get('wai_name') || 'ผู้เล่น' });
}

function connect(code, create) {
  leaveRoom(false, true);
  net.code = code;
  net.room = null;
  net.amHost = false;
  net.online = new Set();
  const ch = sb.channel(`whoami:${code}`, {
    config: { broadcast: { self: false }, presence: { key: pid } },
  });
  net.ch = ch;
  ch.on('broadcast', { event: 'state' }, ({ payload }) => onRemoteState(payload));
  ch.on('broadcast', { event: 'action' }, ({ payload }) => {
    if (net.amHost && payload?.from) hostApply(payload.from, payload.a);
  });
  ch.on('broadcast', { event: 'hello' }, () => {
    if (net.amHost) bcast('state', net.room);
  });
  ch.on('presence', { event: 'sync' }, onPresenceSync);
  ch.subscribe(async (status) => {
    if (status !== 'SUBSCRIBED') {
      if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') toast('เชื่อมต่อไม่ได้ กำลังลองใหม่...');
      return;
    }
    await ch.track({ name: store.get('wai_name') });
    if (net.ch !== ch) return;
    store.set('wai_room', code);
    history.replaceState(null, '', '?room=' + code);
    if (create) {
      becomeHost(Game.createRoom(code, pid, store.get('wai_name')));
      return;
    }
    if (net.room) return requestJoin(); // เชื่อมใหม่หลังเน็ตหลุด
    // ขอ state จากเจ้าของห้อง ถ้าไม่มีใครตอบ = ไม่มีห้องนี้ (หรือเราเป็นเจ้าของห้องที่เพิ่งรีเฟรช)
    bcast('hello', {});
    clearTimeout(net.joinTimer);
    net.joinTimer = setTimeout(() => {
      if (net.ch !== ch || net.room) return;
      let saved = null;
      try { saved = JSON.parse(store.get(hostKey(code)) || 'null'); } catch {}
      if (saved && saved.hostId === pid) becomeHost(saved);
      else {
        toast('ไม่พบห้องนี้ (หรือเจ้าของห้องออฟไลน์)');
        leaveRoom(false);
      }
    }, 3500);
    requestJoin();
  });
}

function leaveRoom(sendLeave = true, quiet = false) {
  clearTimeout(net.joinTimer);
  clearTimeout(net.takeoverTimer);
  net.takeoverTimer = null;
  if (net.ch) {
    if (sendLeave) send({ type: 'leave' });
    const ch = net.ch;
    net.ch = null;
    setTimeout(() => sb.removeChannel(ch), 300);
  }
  if (net.amHost && net.code) store.del(hostKey(net.code));
  net.amHost = false;
  net.room = null;
  if (quiet) return;
  store.del('wai_room');
  S = null;
  history.replaceState(null, '', location.pathname);
  $('#codeInput').value = '';
  show('home');
}

// ---------- home ----------
const params = new URLSearchParams(location.search);
const urlRoom = (params.get('room') || '').toUpperCase();
$('#nameInput').value = store.get('wai_name') || '';
$('#codeInput').value = urlRoom;

function join(create) {
  const name = $('#nameInput').value.trim().slice(0, 16);
  if (!name) return toast('ใส่ชื่อก่อนนะ');
  const code = $('#codeInput').value.trim().toUpperCase();
  if (!create && !code) return toast('ใส่รหัสห้องด้วย');
  store.set('wai_name', name);
  toast(create ? 'กำลังสร้างห้อง...' : 'กำลังเข้าห้อง...');
  connect(create ? makeCode() : code, create);
}
$('#createBtn').onclick = () => join(true);
$('#joinBtn').onclick = () => join(false);
$('#codeInput').addEventListener('keydown', (e) => e.key === 'Enter' && join(false));
$('#nameInput').addEventListener('keydown', (e) => e.key === 'Enter' && ($('#codeInput').value ? join(false) : join(true)));
for (const b of $$('.leaveBtn')) b.onclick = () => leaveRoom(true);

// เปิดหน้าใหม่/รีเฟรช: กลับเข้าห้องเดิมอัตโนมัติ
{
  const saved = store.get('wai_room');
  const name = store.get('wai_name');
  if (saved && name && (!urlRoom || urlRoom === saved)) connect(saved, false);
  else show('home');
}

// ---------- lobby ----------
$('#copyLink').onclick = async () => {
  const link = `${location.origin}${location.pathname}?room=${S.code}`;
  try {
    await navigator.clipboard.writeText(link);
    toast('คัดลอกลิงก์แล้ว ส่งให้เพื่อนได้เลย');
  } catch {
    prompt('คัดลอกลิงก์นี้', link);
  }
};
const settingInputs = {
  wordMode: $('#setWordMode'), category: $('#setCategory'), rounds: $('#setRounds'),
  roundTime: $('#setRoundTime'), customList: $('#setCustomList'),
};
for (const [key, el] of Object.entries(settingInputs)) {
  el.addEventListener('change', () => socket.emit('settings', { [key]: el.value }));
}
$('#startBtn').onclick = () => socket.emit('start');

function renderLobby() {
  show('lobby');
  $('#lobbyCode').textContent = S.code;
  $('#lobbyPlayers').innerHTML = S.players
    .map((p) => `<li>${p.id === S.hostId ? '👑 ' : ''}${esc(p.name)}${p.id === S.me ? ' (คุณ)' : ''}</li>`)
    .join('');

  const cat = settingInputs.category;
  const opts = { ...S.categories, custom: 'คำที่พิมพ์เอง' };
  if (cat.options.length !== Object.keys(opts).length) {
    cat.innerHTML = Object.entries(opts).map(([k, v]) => `<option value="${k}">${esc(v)}</option>`).join('');
  }
  for (const [key, el] of Object.entries(settingInputs)) {
    setVal(el, S.settings[key]);
    el.disabled = !isHost();
  }
  const custom = S.settings.wordMode === 'custom';
  $('#customWrap').style.display = !custom && S.settings.category === 'custom' ? '' : 'none';
  $('#catWrap').firstChild.textContent = custom ? 'หมวด (ใช้แทนเมื่อมีคนไม่ตั้งคำ)' : 'หมวด';
  $('#hostNote').textContent = isHost() ? '' : '(เจ้าของห้องเป็นคนตั้ง)';
  $('#startBtn').hidden = !isHost();
  $('#startBtn').disabled = S.players.length < 2;
  $('#startBtn').textContent = S.players.length < 2 ? 'รอเพื่อนอย่างน้อย 1 คน...' : `เริ่มเกม (${S.players.length} คน)`;
  $('#waitHost').hidden = isHost();
}

// ---------- writing ----------
$('#writeBtn').onclick = () => {
  const v = $('#writeInput').value.trim();
  if (!v) return toast('พิมพ์คำก่อน');
  socket.emit('submitWord', v);
  $('#writeInput').value = '';
};
$('#writeInput').addEventListener('keydown', (e) => e.key === 'Enter' && $('#writeBtn').click());
$('#forceStartBtn').onclick = () => socket.emit('forceStart');

function renderWriting() {
  show('writing');
  const w = S.writing;
  for (const el of $$('.roundNo')) el.textContent = S.round;
  $('#writeTarget').textContent = w.targetName || '-';
  $('#writeForm').hidden = w.submitted;
  $('#writeDone').hidden = !w.submitted;
  $('#writeWaiting').textContent = w.waiting.length ? `ยังรอ: ${w.waiting.join(', ')}` : '';
  $('#forceStartBtn').hidden = !isHost();
}

// ---------- game ----------
$('#endTurnBtn').onclick = () => socket.emit('endTurn');
$('#skipTurnBtn').onclick = () => confirm('ข้ามตาคนนี้ไหม?') && socket.emit('endTurn');
// โน้ตส่วนตัว เก็บในเครื่อง แยกตามห้อง+รอบ
const notesKey = () => `wai_notes_${S?.code}_${S?.round}`;
$('#notes').addEventListener('input', () => store.set(notesKey(), $('#notes').value));
$('#guessBtn').onclick = () => {
  const v = $('#guessInput').value.trim();
  if (!v) return;
  socket.emit('guess', v);
  $('#guessInput').value = '';
};
$('#guessInput').addEventListener('keydown', (e) => e.key === 'Enter' && $('#guessBtn').click());
$('#endRoundBtn').onclick = () => confirm('จบรอบนี้เลยไหม?') && socket.emit('endRoundNow');
$('#pendingList').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-vote]');
  if (b) socket.emit('vote', { id: b.dataset.id, accept: b.dataset.vote === '1' });
});

function renderGame() {
  show('game');
  const me = S.players.find((p) => p.id === S.me);
  const t = S.turn;

  for (const el of $$('.roundNo')) el.textContent = S.round;
  for (const el of $$('.roundTotal')) el.textContent = S.settings.rounds;
  for (const el of $$('.codeLabel')) el.textContent = S.code;
  $('#roundTimer').dataset.ends = S.final ? '' : S.roundEndsAt;
  if (S.final) {
    $('#roundTimer').textContent = 'หมดเวลา!';
    $('#roundTimer').classList.add('low');
  }

  // การ์ดผู้เล่น
  const myTurn = t?.askerId === S.me;
  $('#playersGrid').innerHTML = S.players
    .filter((p) => p.inRound)
    .map((p) => {
      const cls = ['pcard'];
      if (p.id === S.me) cls.push('me');
      if (t?.askerId === p.id) cls.push('turn');
      if (p.solvedRank >= 0) cls.push('solved');
      if (p.out) cls.push('out');
      if (!p.connected) cls.push('offline');
      const badge = p.solvedRank >= 0 ? `✓ อันดับ ${p.solvedRank + 1}` : p.out ? '💀 หมดสิทธิ์' : t?.askerId === p.id ? '🎤 ถึงตา' : '';
      const word = p.word ? `<div class="word">${esc(p.word)}</div>` : `<div class="word hidden">❓❓❓</div>`;
      return `<div class="${cls.join(' ')}">
        ${badge ? `<span class="badge">${badge}</span>` : ''}
        <div class="pname">${esc(p.name)}${p.id === S.me ? ' (คุณ)' : ''}${p.connected ? '' : ' 🔌'}</div>
        ${word}
        <div class="meta">${p.solvedRank >= 0 ? `+${p.roundPoints} คะแนน` : '&nbsp;'}</div>
        <div class="meta">รวม ${p.score} คะแนน</div>
      </div>`;
    })
    .join('');

  // ตาของใคร
  const solved = me?.solvedRank >= 0;
  const out = !!me?.out;
  // เพิ่งทายผิด/ยอมแพ้ → เด้งเฉลยให้เห็นชัดๆ
  if (out && renderGame.outShown !== `${S.code}:${S.round}`) {
    renderGame.outShown = `${S.code}:${S.round}`;
    toast(`❌ ผิด! เฉลยคือ "${me.word}"`, 5000);
  }
  const waiting = S.pending.some((pg) => pg.id === S.me);
  const asker = S.players.find((p) => p.id === t?.askerId);
  // ช่วงหมดเวลา: ไม่มีตา คนที่ยังเหลือแย่งกันตอบ
  const canRace = S.final && me?.inRound && !solved && !out;
  const pts = Math.max(1, S.players.filter((p) => p.inRound).length - S.players.filter((p) => p.solvedRank >= 0).length);
  let info;
  if (S.final && canRace) info = `<div class="q hl">⏰ หมดเวลา! แย่งกันตอบ!</div><div class="muted">ใครตอบถูกก่อนได้คะแนนก่อน · ห้ามถามแล้ว · ตอบได้ครั้งเดียว</div>`;
  else if (S.final) {
    const left = S.players.filter((p) => p.inRound && p.connected && p.solvedRank < 0 && !p.out).map((p) => esc(p.name));
    info = `<div class="q">⏰ หมดเวลา! รอคนที่เหลือแย่งกันตอบ</div><div class="muted">ยังไม่ได้ตอบ: <b class="hl">${left.join(', ') || '-'}</b></div>`;
  } else if (!t) info = '<span class="muted">กำลังเปลี่ยนตา...</span>';
  else if (myTurn) info = `<div class="q hl">🎤 ถึงตาคุณแล้ว!</div><div class="muted">ถามเพื่อน 1 คำถาม แล้วจะ <b>ทาย</b> หรือ <b>จบตา</b> ก็ได้</div>`;
  else info = `<div class="q">ตาของ <span class="hl">${esc(asker?.name)}</span></div>
      <div class="muted">คำของเขาคือ <b class="hl">${esc(asker?.word || '?')}</b> — ตอบคำถามเขาได้เลย</div>`;
  $('#endTurnBtn').textContent = S.final ? '🏳️ ไม่รู้ ยอมแพ้ (0 คะแนน)' : 'ยังไม่ทาย จบตา ⏭';
  $('#turnInfo').innerHTML = info;
  $('#guessBox').hidden = S.final ? !canRace : !myTurn || solved || out;
  $('#guessInput').disabled = $('#guessBtn').disabled = $('#endTurnBtn').disabled = waiting;
  $('#skipTurnBtn').hidden = S.final || !(isHost() && t && !myTurn && !S.pending.some((pg) => pg.id === t.askerId));
  $('#guessNote').textContent = solved
    ? `🎉 ถูกต้อง! คุณคือ "${me.word}" — ช่วยตอบคำถามเพื่อนต่อได้เลย`
    : out ? `💀 เฉลย: คุณคือ "${me.word}" — หมดสิทธิ์รอบนี้ นั่งรอรอบหน้า (ช่วยตอบคำถามเพื่อนได้นะ)`
    : waiting ? 'รอเพื่อนโหวตคำทาย...'
    : canRace ? `ตอบถูกตอนนี้ได้ ${pts} คะแนน · ผิดหรือยอมแพ้ได้ 0`
    : myTurn ? `⚠️ ทายผิด = หมดสิทธิ์รอบนี้ · ตอบถูกตอนนี้ได้ ${pts} คะแนน`
    : '';

  // หมดเวลาแล้วเตือนทุกคนที่ยังตอบได้
  if (canRace && renderGame.raceShown !== `${S.code}:${S.round}`) {
    renderGame.raceShown = `${S.code}:${S.round}`;
    beep(660, 0.3);
    navigator.vibrate?.([100, 60, 100]);
    setTimeout(() => $('#guessInput').focus(), 50);
  }
  if (myTurn && lastAsker !== S.me) {
    beep(880, 0.2);
    navigator.vibrate?.(150);
  }
  lastAsker = t?.askerId ?? null;

  // โหวตคำทาย
  $('#pendingList').innerHTML = S.pending
    .map((pg) => {
      const owner = S.players.find((p) => p.id === pg.id);
      if (pg.id === S.me) {
        return `<div class="card pending">⏳ คุณทายว่า <b>“${esc(pg.text)}”</b> — รอเพื่อนโหวต (ยอมรับ ${pg.accepts} / ไม่ ${pg.rejects}) <span class="muted">(<b data-ends="${pg.endsAt}"></b> วิ)</span></div>`;
      }
      return `<div class="card pending">
        🤔 <b>${esc(owner?.name)}</b> ทายว่า <b>“${esc(pg.text)}”</b><br>
        <span class="muted small">คำจริงคือ <b class="hl">${esc(owner?.word)}</b> — นับว่าถูกไหม? (<b data-ends="${pg.endsAt}"></b> วิ)</span>
        <div class="row">
          <button data-vote="1" data-id="${esc(pg.id)}" class="${pg.myVote === true ? 'primary' : ''}">✅ ถูก (${pg.accepts})</button>
          <button data-vote="0" data-id="${esc(pg.id)}" class="${pg.myVote === false ? 'primary' : ''}">❌ ไม่ถูก (${pg.rejects})</button>
        </div>
      </div>`;
    })
    .join('');

  const solvedCount = S.players.filter((p) => p.solvedRank >= 0).length;
  if (solvedCount > lastSolvedCount) beep(1040, 0.25);
  lastSolvedCount = solvedCount;

  // โน้ตส่วนตัว (โหลดใหม่เมื่อเปลี่ยนรอบ)
  if (renderGame.notesKey !== notesKey()) {
    renderGame.notesKey = notesKey();
    $('#notes').value = store.get(notesKey()) || '';
  }

  renderLog();
  $('#endRoundBtn').hidden = !isHost();
}

function renderLog() {
  $('#log').innerHTML = [...S.log].reverse().map((l) => `<li>${esc(l.text)}</li>`).join('');
}

// ---------- results ----------
$('#nextRoundBtn').onclick = () => socket.emit('nextRound');
$('#lobbyBtn').onclick = () => socket.emit('backToLobby');

function renderResults() {
  show('results');
  const over = S.phase === 'gameOver';
  const rows = S.players.filter((p) => p.inRound).sort((a, b) => b.score - a.score);
  $('#resultTitle').textContent = over
    ? `🏆 ${rows.filter((p) => p.score === rows[0]?.score).map((p) => p.name).join(', ')} ชนะ!`
    : `จบรอบที่ ${S.round} / ${S.settings.rounds}`;
  $('#resultRows').innerHTML = rows
    .map((p, i) => `<tr class="${i === 0 ? 'first' : ''}">
      <td>${i === 0 && over ? '🥇' : i + 1}</td><td>${esc(p.name)}${p.id === S.me ? ' (คุณ)' : ''}</td>
      <td class="w">${esc(p.word)}${p.solvedRank >= 0 ? ' ✓' : p.out ? ' ✗' : ''}</td>
      <td>${p.roundPoints ? '+' + p.roundPoints : '-'}</td><td><b>${p.score}</b></td></tr>`)
    .join('');
  $('#nextRoundBtn').hidden = !(isHost() && !over);
  $('#lobbyBtn').hidden = !(isHost() && over);
  $('#resultWait').hidden = isHost();
}

// ---------- state ----------
function onView(state, hostNow) {
  S = state;
  offset = (hostNow || Date.now()) - Date.now();
  if (S.phase !== 'playing') lastAsker = null;
  if (S.phase === 'playing' && S.round !== renderGame.round) {
    renderGame.round = S.round;
    lastSolvedCount = 0;
  }
  switch (S.phase) {
    case 'lobby': return renderLobby();
    case 'writing': return renderWriting();
    case 'playing': return renderGame();
    default: return renderResults();
  }
}

// นับถอยหลัง
setInterval(() => {
  const t = Date.now() + offset;
  for (const el of $$('[data-ends]')) {
    const ends = Number(el.dataset.ends);
    if (!ends) continue;
    const sec = Math.max(0, Math.ceil((ends - t) / 1000));
    el.textContent = el.id === 'roundTimer' ? `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}` : sec;
    el.classList.toggle('low', el.id === 'roundTimer' && sec <= 20);
  }
}, 200);
