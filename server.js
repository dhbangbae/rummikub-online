'use strict';

const path = require('path');
const http = require('http');
const express = require('express');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*' },
  pingInterval: 20000,
  pingTimeout: 25000,
});

const PORT = process.env.PORT || 3000;

app.use(express.static(path.join(__dirname, 'public')));
app.get('/health', (_req, res) => res.status(200).json({ ok: true }));

// ==================== CONSTANTS ====================
const COLORS = ['black', 'red', 'blue', 'orange'];
const COLOR_ORDER = { black: 0, red: 1, blue: 2, orange: 3 };
const GRID_COLS = 22;
const GRID_ROWS = 8;
const TURN_SECONDS = 40;
const AI_NAMES = ['Congo', 'Daphne', 'Vera'];
const JOKER_TYPE = 52;
const ROTATION_PATTERNS = [
  { indices: [0, 1, 2, 3], label: '1·2·3·4' },
  { indices: [0, 3, 2, 1], label: '1·4·3·2' },
  { indices: [0, 2, 1, 3], label: '1·3·2·4' },
  { indices: [0, 2, 3, 1], label: '1·3·4·2' },
];

const rooms = new Map(); // code -> room
const lobbyUsers = new Map(); // socket.id -> { sessionId, name, socketId }
const lobbyMessages = []; // recent chat & system messages (max 60)
const MAX_LOBBY_MESSAGES = 60;

// ==================== LOBBY CHAT & ROOM LIST HELPERS ====================
function getLobbyUsersList() {
  const bySid = new Map();
  for (const u of lobbyUsers.values()) {
    bySid.set(u.sessionId, { sessionId: u.sessionId, name: u.name });
  }
  return Array.from(bySid.values());
}

function getPublicRoomsList() {
  const list = [];
  for (const room of rooms.values()) {
    const host = room.players.find((p) => p.sessionId === room.hostSessionId) || room.players[0];
    const spectatorCount = (room.spectators || []).filter((s) => s.connected).length;
    const rejoinablePlayers = room.players
      .filter((p) => !p.isAI && (p.hasLeft || !p.connected))
      .map((p) => ({ sessionId: p.sessionId, name: p.name }));
    const activePlayerSessionIds = room.players
      .filter((p) => !p.isAI)
      .map((p) => p.sessionId);
    list.push({
      code: room.code,
      phase: room.phase,
      gameMode: room.gameMode || 'practice',
      hostName: host ? host.name : '방장',
      playerCount: room.players.length,
      maxPlayers: room.maxPlayers,
      spectatorCount,
      rejoinablePlayers,
      activePlayerSessionIds,
      createdAt: room.createdAt || 0,
    });
  }
  list.sort((a, b) => {
    if (a.phase === 'waiting' && b.phase !== 'waiting') return -1;
    if (a.phase !== 'waiting' && b.phase === 'waiting') return 1;
    return b.createdAt - a.createdAt;
  });
  return list;
}

function broadcastLobbyUpdate() {
  io.to('lobby').emit('lobby:update', {
    users: getLobbyUsersList(),
    rooms: getPublicRoomsList(),
  });
}

function pushLobbyMessage(entry) {
  lobbyMessages.push(entry);
  if (lobbyMessages.length > MAX_LOBBY_MESSAGES) {
    lobbyMessages.splice(0, lobbyMessages.length - MAX_LOBBY_MESSAGES);
  }
  io.to('lobby').emit('lobby:chatMessage', entry);
}

function pushLobbySystemMessage(text, roomCode = null) {
  pushLobbyMessage({
    id: `sys-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    type: 'system',
    senderName: '시스템',
    sessionId: null,
    text,
    roomCode,
    timestamp: Date.now(),
  });
}

// ==================== DECK & BOARD HELPERS ====================
function createDeck() {
  const tiles = [];
  let id = 1;
  for (let copy = 0; copy < 2; copy++) {
    for (const color of COLORS) {
      for (let num = 1; num <= 13; num++) {
        tiles.push({ id: id++, color, num, isJoker: false });
      }
    }
  }
  tiles.push({ id: id++, color: 'red', num: 0, isJoker: true });
  tiles.push({ id: id++, color: 'black', num: 0, isJoker: true });

  for (let i = tiles.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [tiles[i], tiles[j]] = [tiles[j], tiles[i]];
  }
  return tiles;
}

function createEmptyBoard() {
  return Array.from({ length: GRID_ROWS }, () => Array(GRID_COLS).fill(null));
}

function cloneBoard(b) {
  return b.map((row) => row.map((t) => (t ? { ...t } : null)));
}

function cloneRack(r) {
  return r.map((t) => (t ? { ...t } : null));
}

function getRackTiles(player) {
  return player.rack.filter(Boolean);
}

function ensureRackCapacity(player) {
  const minSlots = 20;
  const count = getRackTiles(player).length;
  const neededPerRow = Math.max(10, Math.ceil(count / 2) + 2);
  const targetLen = Math.max(minSlots, neededPerRow * 2);
  while (player.rack.length < targetLen) player.rack.push(null);
  if (player.rack.length % 2 !== 0) player.rack.push(null);
}

function addTileToRack(player, tile) {
  ensureRackCapacity(player);
  const emptyIdx = player.rack.indexOf(null);
  if (emptyIdx !== -1) player.rack[emptyIdx] = tile;
  else player.rack.push(tile);
}

function drawTileFromPool(room, player) {
  if (room.pool.length === 0) return null;
  const tile = room.pool.pop();
  addTileToRack(player, tile);
  if (room.pool.length === 0 && room.finalRoundTurnsLeft === null && !room.finalRoundJustTriggered) {
    room.finalRoundJustTriggered = true;
    room.finalRoundTriggerName = player.name;
    room.finalRoundTriggerSessionId = player.sessionId;
  }
  return tile;
}

function generateRoomCode() {
  for (let tries = 0; tries < 200; tries++) {
    const code = String(Math.floor(1000 + Math.random() * 9000));
    if (!rooms.has(code)) return code;
  }
  const start = Math.floor(Math.random() * 9000);
  for (let offset = 0; offset < 9000; offset++) {
    const code = String(1000 + ((start + offset) % 9000));
    if (!rooms.has(code)) return code;
  }
  return String(Math.floor(1000 + Math.random() * 9000));
}

function shuffleArray(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
}

function rotatePlayersToWinner(players, winnerSessionId) {
  if (!winnerSessionId || !Array.isArray(players) || players.length === 0) return players;
  const winIdx = players.findIndex((p) => p.sessionId === winnerSessionId);
  if (winIdx <= 0) return players;
  return [...players.slice(winIdx), ...players.slice(0, winIdx)];
}

// ==================== RUMMIKUB VALIDATION ====================
function validateSet(tiles) {
  if (!tiles || tiles.length < 3) return { valid: false, type: null, points: 0 };
  const nonJokers = tiles.filter((t) => !t.isJoker);
  if (nonJokers.length === 0) return { valid: false, type: null, points: 0 };

  if (tiles.length <= 4) {
    const num = nonJokers[0].num;
    const allSameNum = nonJokers.every((t) => t.num === num);
    const colorSet = new Set(nonJokers.map((t) => t.color));
    if (allSameNum && colorSet.size === nonJokers.length) {
      return { valid: true, type: 'group', points: num * tiles.length };
    }
  }

  if (tiles.length <= 13) {
    const color = nonJokers[0].color;
    if (nonJokers.every((t) => t.color === color)) {
      const firstIdx = tiles.findIndex((t) => !t.isJoker);
      const startNum = tiles[firstIdx].num - firstIdx;
      if (startNum >= 1 && startNum + tiles.length - 1 <= 13) {
        let ok = true;
        let pts = 0;
        for (let i = 0; i < tiles.length; i++) {
          const expected = startNum + i;
          if (!tiles[i].isJoker && tiles[i].num !== expected) {
            ok = false;
            break;
          }
          pts += expected;
        }
        if (ok) return { valid: true, type: 'run', points: pts };
      }
    }
  }
  return { valid: false, type: null, points: 0 };
}

function getBoardGroups(board) {
  const groups = [];
  for (let r = 0; r < GRID_ROWS; r++) {
    const rowArr = board[r];
    if (!rowArr) continue;
    let c = 0;
    while (c < GRID_COLS) {
      if (rowArr[c]) {
        const startCol = c;
        const tiles = [];
        while (c < GRID_COLS && rowArr[c]) {
          tiles.push(rowArr[c]);
          c++;
        }
        const check = validateSet(tiles);
        groups.push({ row: r, startCol, endCol: c - 1, tiles, ...check });
      } else {
        c++;
      }
    }
  }
  return groups;
}

function hasBoardChangedFromSnapshot(room) {
  if (!room.turnSnapshot) return false;
  for (let r = 0; r < GRID_ROWS; r++) {
    for (let c = 0; c < GRID_COLS; c++) {
      const a = room.board[r][c];
      const b = room.turnSnapshot.board[r][c];
      if ((a ? a.id : null) !== (b ? b.id : null)) return true;
    }
  }
  return false;
}

function evaluateTurnState(room) {
  const player = room.players[room.currentPlayerIndex];
  if (!player || !room.turnSnapshot) {
    return { canConfirm: false, playedCount: 0, allValid: true, meldPoints: 0, reason: '' };
  }

  const currentBoardIds = new Set();
  for (let r = 0; r < GRID_ROWS; r++) {
    for (let c = 0; c < GRID_COLS; c++) {
      if (room.board[r][c]) currentBoardIds.add(room.board[r][c].id);
    }
  }

  let playedCount = 0;
  for (const id of room.playedFromRackIds) {
    if (currentBoardIds.has(id)) playedCount++;
  }

  const snapBoardIds = new Set();
  for (let r = 0; r < GRID_ROWS; r++) {
    for (let c = 0; c < GRID_COLS; c++) {
      if (room.turnSnapshot.board[r][c]) snapBoardIds.add(room.turnSnapshot.board[r][c].id);
    }
  }

  for (const id of snapBoardIds) {
    if (!currentBoardIds.has(id)) {
      return { canConfirm: false, playedCount, allValid: false, meldPoints: 0, reason: '바닥 타일이 누락되었습니다.' };
    }
  }

  const groups = getBoardGroups(room.board);
  const allValid = groups.every((g) => g.valid);

  if (playedCount === 0) {
    return {
      canConfirm: false,
      playedCount: 0,
      allValid,
      meldPoints: 0,
      reason: allValid ? '내 패를 내려놓거나 우측 + 로 뽑으세요.' : '빨간 테두리 세트를 수정하세요.',
    };
  }

  if (!player.hasMelded) {
    let meldPoints = 0;
    let touchedOldBoard = false;

    const snapGroups = getBoardGroups(room.turnSnapshot.board);
    const currentOldSigs = new Set(
      groups
        .filter((g) => g.tiles.every((t) => snapBoardIds.has(t.id)))
        .map((g) => g.tiles.map((t) => t.id).sort((a, b) => a - b).join(','))
    );
    for (const sg of snapGroups) {
      const sig = sg.tiles.map((t) => t.id).sort((a, b) => a - b).join(',');
      if (!currentOldSigs.has(sig)) {
        touchedOldBoard = true;
        break;
      }
    }

    for (const g of groups) {
      const hasNew = g.tiles.some((t) => room.playedFromRackIds.has(t.id));
      const hasOld = g.tiles.some((t) => snapBoardIds.has(t.id));
      if (hasNew && hasOld) touchedOldBoard = true;
      if (hasNew && !hasOld && g.valid) meldPoints += g.points;
    }

    if (touchedOldBoard) {
      return { canConfirm: false, playedCount, allValid, meldPoints, reason: '첫 등록 전에는 기존 바닥 패를 조합할 수 없습니다.' };
    }
    if (!allValid) {
      return { canConfirm: false, playedCount, allValid: false, meldPoints, reason: '유효하지 않은 세트가 있습니다.' };
    }
    if (meldPoints < 30) {
      return { canConfirm: false, playedCount, allValid: true, meldPoints, reason: `첫 등록 30점 이상 필요 (현재 ${meldPoints}점)` };
    }
    return { canConfirm: true, playedCount, allValid: true, meldPoints, reason: `첫 등록 가능 (${meldPoints}점)!` };
  }

  if (!allValid) {
    return { canConfirm: false, playedCount, allValid: false, meldPoints: 0, reason: '빨간 테두리 세트를 수정하세요.' };
  }
  return { canConfirm: true, playedCount, allValid: true, meldPoints: 0, reason: '유효한 배치입니다! ✓ 를 누르세요.' };
}

function tileToType(tile) {
  if (tile.isJoker) return JOKER_TYPE;
  return COLOR_ORDER[tile.color] * 13 + (tile.num - 1);
}

function canMakeInitialMeld30(rackTiles) {
  if (!rackTiles || rackTiles.length < 3) return false;

  const opt = new Int8Array(53);
  let maxPossiblePoints = 0;
  for (const t of rackTiles) {
    if (t.isJoker) {
      opt[JOKER_TYPE]++;
      maxPossiblePoints += 13;
    } else {
      opt[tileToType(t)]++;
      maxPossiblePoints += t.num;
    }
  }
  if (maxPossiblePoints < 30) return false;

  const availJokers = opt[JOKER_TYPE];
  const candMap = new Map();

  function addCand(setObj) {
    const key = setObj.kind === 'run'
      ? `R:${setObj.colorIdx}:${setObj.start}:${setObj.types.join(',')}`
      : `G:${setObj.num}:${[...setObj.types].sort((a, b) => a - b).join(',')}`;
    if (!candMap.has(key)) candMap.set(key, setObj);
  }

  // 1. 그룹 후보 (크기 3~4, 비조커 >= 1, 조커 포함 가능)
  for (let num = 1; num <= 13; num++) {
    const colorTypes = [0, 1, 2, 3].map((c) => c * 13 + (num - 1));
    const present = colorTypes.filter((tp) => opt[tp] > 0);
    if (present.length === 0) continue;

    for (const targetSize of [4, 3]) {
      const minK = Math.max(1, targetSize - availJokers);
      const maxK = Math.min(targetSize, present.length);
      for (let k = minK; k <= maxK; k++) {
        const combos = [];
        const combine = (startIdx, chosen) => {
          if (chosen.length === k) {
            combos.push([...chosen]);
            return;
          }
          for (let i = startIdx; i < present.length; i++) {
            chosen.push(present[i]);
            combine(i + 1, chosen);
            chosen.pop();
          }
        };
        combine(0, []);

        const jNeed = targetSize - k;
        for (const c of combos) {
          const types = [...c];
          for (let j = 0; j < jNeed; j++) types.push(JOKER_TYPE);
          addCand({ kind: 'group', num, types, points: num * targetSize, jokers: jNeed });
        }
      }
    }
  }

  // 2. 런 후보 (같은 색, 길이 3~6, 비조커 >= 1, 조커 대체 포함)
  for (let colorIdx = 0; colorIdx < 4; colorIdx++) {
    for (let len = 3; len <= 6; len++) {
      for (let start = 1; start <= 13 - len + 1; start++) {
        const types = [];
        let jokersNeeded = 0;
        let pts = 0;
        let nonJokers = 0;
        for (let k = 0; k < len; k++) {
          const nVal = start + k;
          const tp = colorIdx * 13 + (nVal - 1);
          pts += nVal;
          if (opt[tp] > 0) {
            types.push(tp);
            nonJokers++;
          } else {
            jokersNeeded++;
            types.push(JOKER_TYPE);
          }
        }
        if (nonJokers >= 1 && jokersNeeded <= availJokers) {
          addCand({ kind: 'run', colorIdx, start, len, types, points: pts, jokers: jokersNeeded });

          if (jokersNeeded < availJokers && nonJokers >= 2) {
            for (let i = 0; i < len; i++) {
              if (types[i] === JOKER_TYPE) continue;
              const sub1 = [...types];
              sub1[i] = JOKER_TYPE;
              addCand({ kind: 'run', colorIdx, start, len, types: sub1, points: pts, jokers: jokersNeeded + 1 });

              if (jokersNeeded + 1 < availJokers && nonJokers >= 3) {
                for (let j = i + 1; j < len; j++) {
                  if (types[j] === JOKER_TYPE) continue;
                  const sub2 = [...sub1];
                  sub2[j] = JOKER_TYPE;
                  addCand({ kind: 'run', colorIdx, start, len, types: sub2, points: pts, jokers: jokersNeeded + 2 });
                }
              }
            }
          }
        }
      }
    }
  }

  const candidates = Array.from(candMap.values());
  if (candidates.length === 0) return false;

  candidates.sort((a, b) => {
    if (a.points !== b.points) return b.points - a.points;
    return a.jokers - b.jokers;
  });

  if (candidates[0].points >= 30) return true;

  const deadline = Date.now() + 120;

  function canUse(set) {
    let jNeed = 0;
    for (const tp of set.types) {
      if (tp === JOKER_TYPE) jNeed++;
      else if (opt[tp] <= 0) return false;
    }
    return opt[JOKER_TYPE] >= jNeed;
  }

  function applySet(set, delta) {
    for (const tp of set.types) opt[tp] += delta;
  }

  function dfs(idx, curPoints) {
    if (curPoints >= 30) return true;
    if (idx >= candidates.length || Date.now() > deadline) return false;

    for (let i = idx; i < candidates.length; i++) {
      if (Date.now() > deadline) return false;
      const s = candidates[i];
      if (!canUse(s)) continue;
      applySet(s, -1);
      const found = dfs(i, curPoints + s.points);
      applySet(s, 1);
      if (found) return true;
    }
    return false;
  }

  return dfs(0, 0);
}

function calcRackPenalty(player) {
  const tiles = getRackTiles(player);
  if (!player.hasMelded) {
    return canMakeInitialMeld30(tiles) ? 200 : 100;
  }
  return tiles.reduce((acc, t) => acc + (t.isJoker ? 50 : t.num), 0);
}

// ==================== INITIAL RACK SORT ====================
function sortInitialRack(player) {
  const tiles = getRackTiles(player);
  tiles.sort((a, b) => {
    if (a.isJoker !== b.isJoker) return a.isJoker ? 1 : -1;
    if (a.color !== b.color) return COLOR_ORDER[a.color] - COLOR_ORDER[b.color];
    if (a.num !== b.num) return a.num - b.num;
    return a.id - b.id;
  });
  const rack = Array(20).fill(null);
  tiles.forEach((t, idx) => {
    rack[idx] = t;
  });
  player.rack = rack;
}

// ==================== STATE BROADCASTING ====================
function getRotationInfo(room) {
  if (room.gameMode !== 'tournament' || !room.rotationState) return null;
  const pat = ROTATION_PATTERNS[room.rotationState.gameInCycle - 1] || ROTATION_PATTERNS[0];
  return {
    cycle: room.rotationState.cycle,
    gameInCycle: room.rotationState.gameInCycle,
    patternLabel: pat.label,
  };
}

function buildRoomPayloadFor(room, targetSessionId) {
  const meIdx = room.players.findIndex((p) => p.sessionId === targetSessionId);
  const me = meIdx >= 0 ? room.players[meIdx] : null;
  const spectators = room.spectators || [];
  const isSpectator = meIdx === -1 && spectators.some((s) => s.sessionId === targetSessionId);
  const evalRes = room.phase === 'playing' ? evaluateTurnState(room) : null;
  const finishedSets = Array.isArray(room.setScoreHistory) ? room.setScoreHistory.length : 0;

  return {
    code: room.code,
    phase: room.phase,
    maxPlayers: room.maxPlayers,
    aiDifficulty: room.aiDifficulty || 'pro',
    gameMode: room.gameMode || 'practice',
    currentSetNumber: room.phase === 'playing' ? finishedSets + 1 : Math.max(1, finishedSets),
    rotationInfo: getRotationInfo(room),
    hostSessionId: room.hostSessionId,
    currentPlayerIndex: room.currentPlayerIndex,
    poolCount: room.pool.length,
    timeLeft: room.timeLeft,
    finalRoundTurnsLeft: room.finalRoundTurnsLeft,
    finalRoundTriggerName: room.finalRoundTriggerName,
    board: room.board,
    myPlayerIndex: meIdx,
    isSpectator,
    spectatorCount: spectators.filter((s) => s.connected).length,
    spectators: spectators.filter((s) => s.connected).map((s) => ({
      sessionId: s.sessionId,
      name: s.name,
    })),
    myRack: me ? me.rack : [],
    playedFromRackIds: Array.from(room.playedFromRackIds),
    recentAITileIds: Array.from(room.recentAITileIds),
    hasBoardChanged: hasBoardChangedFromSnapshot(room),
    evalState: evalRes,
    players: room.players.map((p, idx) => ({
      index: idx,
      sessionId: p.sessionId,
      name: p.name,
      isAI: p.isAI,
      connected: p.connected,
      hasLeft: Boolean(p.hasLeft),
      aiTakeover: !p.isAI && (Boolean(p.hasLeft) || !p.connected),
      hasMelded: p.hasMelded,
      tileCount: getRackTiles(p).length,
      isHost: p.sessionId === room.hostSessionId,
      rack: isSpectator ? p.rack : undefined,
    })),
    chatMessages: room.messages || [],
    gameOverData: room.gameOverData || null,
  };
}

function broadcastRoom(room, toast = null) {
  for (const p of room.players) {
    if (!p.isAI && p.socketId) {
      const sock = io.sockets.sockets.get(p.socketId);
      if (sock) {
        sock.emit('room:state', buildRoomPayloadFor(room, p.sessionId));
        if (toast) sock.emit('room:toast', toast);
      }
    }
  }
  for (const s of (room.spectators || [])) {
    if (s.socketId) {
      const sock = io.sockets.sockets.get(s.socketId);
      if (sock) {
        sock.emit('room:state', buildRoomPayloadFor(room, s.sessionId));
        if (toast) sock.emit('room:toast', toast);
      }
    }
  }
}

function broadcastTimer(room) {
  io.to(room.code).emit('game:timer', {
    timeLeft: room.timeLeft,
    currentPlayerIndex: room.currentPlayerIndex,
  });
}

// ==================== TURN & TIMER ENGINE ====================
function clearRoomTimers(room) {
  if (room.timerInterval) {
    clearInterval(room.timerInterval);
    room.timerInterval = null;
  }
  if (room.aiTimeout) {
    clearTimeout(room.aiTimeout);
    room.aiTimeout = null;
  }
  if (Array.isArray(room.aiStepTimeouts)) {
    room.aiStepTimeouts.forEach((t) => clearTimeout(t));
    room.aiStepTimeouts = [];
  }
}

function closeRoomCompletely(room, message = '방 개설자가 방을 종료했습니다.') {
  if (!room) return;
  clearRoomTimers(room);
  if (room.cleanupTimeout) {
    clearTimeout(room.cleanupTimeout);
    room.cleanupTimeout = null;
  }

  const code = room.code;
  io.to(code).emit('room:closed', { message });

  for (const p of room.players) {
    if (p.socketId) {
      const sock = io.sockets.sockets.get(p.socketId);
      if (sock) {
        sock.leave(code);
        sock.data.roomCode = null;
      }
    }
  }
  for (const s of (room.spectators || [])) {
    if (s.socketId) {
      const sock = io.sockets.sockets.get(s.socketId);
      if (sock) {
        sock.leave(code);
        sock.data.roomCode = null;
      }
    }
  }

  rooms.delete(code);
  pushLobbySystemMessage(`⛔ 게임방 [${code}]이 종료되었습니다.`);
  broadcastLobbyUpdate();
}

function startGameInRoom(room, fillWithAI = false, isPlayAgain = false, requestedMode = null) {
  clearRoomTimers(room);

  room.aiDifficulty = 'pro';
  if (requestedMode === 'tournament' || requestedMode === 'practice') {
    room.gameMode = requestedMode;
  } else if (!room.gameMode) {
    room.gameMode = 'practice';
  }
  const isTournament = room.gameMode === 'tournament';

  const prevExistingAIs = room.players.filter((p) => p.isAI);
  const prevSessionIds = Array.isArray(room.lastPlayerSessionIds) ? room.lastPlayerSessionIds : [];

  // 연결이 유지된 기존 인간 플레이어만 유지
  room.players = room.players.filter((p) => !p.isAI && !p.hasLeft && p.connected);

  // 관전 중인 사람을 들어온 순서대로 플레이어로 참가시킴
  const promotedNames = [];
  if (Array.isArray(room.spectators) && room.spectators.length > 0) {
    const remainingSpectators = [];
    for (const s of room.spectators) {
      if (!s.connected) continue;
      if (room.players.some((p) => p.sessionId === s.sessionId)) continue;
      if (room.players.length < room.maxPlayers) {
        room.players.push({
          sessionId: s.sessionId,
          socketId: s.socketId,
          name: s.name,
          isAI: false,
          connected: true,
          hasLeft: false,
          hasMelded: false,
          holdTurns: 0,
          rack: [],
        });
        promotedNames.push(s.name);
      } else {
        remainingSpectators.push(s);
      }
    }
    room.spectators = remainingSpectators;
  }

  if (fillWithAI) {
    // 다시 하기 시 기존 AI의 sessionId와 이름을 유지해 세트 점수 누적 및 로테이션을 보존
    const reusedAIs = isPlayAgain ? [...prevExistingAIs] : [];
    const usedNames = new Set(room.players.map((p) => p.name));
    let aiIdx = 0;

    while (room.players.length < room.maxPlayers) {
      if (reusedAIs.length > 0) {
        const aiPlayer = reusedAIs.shift();
        aiPlayer.connected = true;
        aiPlayer.hasLeft = false;
        aiPlayer.hasMelded = false;
        aiPlayer.holdTurns = 0;
        aiPlayer.rack = [];
        usedNames.add(aiPlayer.name);
        room.players.push(aiPlayer);
      } else {
        let aiName = AI_NAMES[aiIdx % AI_NAMES.length];
        if (usedNames.has(aiName)) {
          aiName = AI_NAMES.find((n) => !usedNames.has(n)) || `AI-${aiIdx + 1}`;
        }
        usedNames.add(aiName);
        room.players.push({
          sessionId: `ai-${Date.now()}-${aiIdx}-${Math.random().toString(36).slice(2, 5)}`,
          socketId: null,
          name: aiName,
          isAI: true,
          connected: true,
          hasLeft: false,
          hasMelded: false,
          holdTurns: 0,
          rack: [],
        });
      }
      aiIdx++;
    }
  }

  if (room.players.length < 2) {
    return { error: '최소 2명 이상이 필요합니다. 친구를 초대하거나 AI를 채워 시작하세요.' };
  }

  if (!room.players.some((p) => p.sessionId === room.hostSessionId)) {
    const nextHuman = room.players.find((p) => !p.isAI);
    if (nextHuman) room.hostSessionId = nextHuman.sessionId;
  }

  const currentSids = new Set(room.players.map((p) => p.sessionId));
  const sameParticipants =
    isPlayAgain &&
    prevSessionIds.length === room.players.length &&
    prevSessionIds.every((sid) => currentSids.has(sid));

  const canContinueRotation =
    isTournament &&
    sameParticipants &&
    room.players.length === 4 &&
    room.rotationState &&
    Array.isArray(room.rotationState.baseOrder) &&
    room.rotationState.baseOrder.length === 4 &&
    room.rotationState.baseOrder.every((sid) => currentSids.has(sid));

  let startOrderToastMsg = '';

  if (!isTournament) {
    // 연습모드: 매 세트마다 무작위로 순서 정하기
    shuffleArray(room.players);
    room.rotationState = null;
    if (!sameParticipants) {
      room.setScoreHistory = [];
    }
    room.lastWinnerSessionId = null;
    const setNum = (room.setScoreHistory ? room.setScoreHistory.length : 0) + 1;
    const orderStr = room.players.map((p, i) => `${i + 1}.${p.name}`).join(' → ');
    startOrderToastMsg = `🎲 [연습모드 ${setNum}세트] 무작위 순서: ${orderStr}`;
  } else if (canContinueRotation) {
    const nextGameInCycle = room.rotationState.gameInCycle + 1;
    if (nextGameInCycle > 4) {
      // 대회모드 5번째 게임(새 회차): 기본 순서를 다시 정해서 반복하되, 전 판 승자가 선(1번)
      room.rotationState.cycle += 1;
      room.rotationState.gameInCycle = 1;
      shuffleArray(room.players);
      room.rotationState.baseOrder = room.players.map((p) => p.sessionId);
      room.players = rotatePlayersToWinner(room.players, room.lastWinnerSessionId);
      room.setScoreHistory = [];
      const orderStr = room.players.map((p, i) => `${i + 1}.${p.name}`).join(' → ');
      startOrderToastMsg = `🏆 [대회모드 ${room.rotationState.cycle}회차 1세트] 순서 재추첨 (전판 승자 ${room.players[0].name}님 선): ${orderStr}`;
    } else {
      // 대회모드 2, 3, 4번째 게임: 1432 -> 1324 -> 1342 원형 로테이션 + 전 판 승자가 선(1번)
      room.rotationState.gameInCycle = nextGameInCycle;
      const pattern = ROTATION_PATTERNS[nextGameInCycle - 1];
      const bySid = new Map(room.players.map((p) => [p.sessionId, p]));
      const ordered = pattern.indices.map((idx) => bySid.get(room.rotationState.baseOrder[idx]));
      room.players = rotatePlayersToWinner(ordered, room.lastWinnerSessionId);
      const cyclePrefix = room.rotationState.cycle > 1 ? `${room.rotationState.cycle}회차 ` : '';
      const orderStr = room.players.map((p, i) => `${i + 1}.${p.name}`).join(' → ');
      startOrderToastMsg = `🔄 [대회모드 ${cyclePrefix}${nextGameInCycle}세트] (${pattern.label} · 승자 ${room.players[0].name}님 선): ${orderStr}`;
    }
  } else {
    // 대회모드 첫 게임 또는 2~3인/인원 변동 시
    shuffleArray(room.players);
    if (sameParticipants) {
      room.players = rotatePlayersToWinner(room.players, room.lastWinnerSessionId);
    } else {
      room.setScoreHistory = [];
      room.lastWinnerSessionId = null;
    }
    if (room.players.length === 4) {
      room.rotationState = {
        cycle: 1,
        gameInCycle: 1,
        baseOrder: room.players.map((p) => p.sessionId),
      };
    } else {
      room.rotationState = null;
    }
    const orderStr = room.players.map((p, i) => `${i + 1}.${p.name}`).join(' → ');
    startOrderToastMsg = sameParticipants
      ? `🏆 [대회모드] 전판 승자 [${room.players[0].name}]님이 선으로 시작합니다! (${orderStr})`
      : `🏆 [대회모드] 무작위 추첨 결과 [${room.players[0].name}]님이 1번(선)으로 배정되었습니다! (${orderStr})`;
  }

  room.lastPlayerSessionIds = room.players.map((p) => p.sessionId);

  room.phase = 'playing';
  room.pool = createDeck();
  room.board = createEmptyBoard();
  room.currentPlayerIndex = 0;
  room.consecutivePasses = 0;
  room.finalRoundJustTriggered = false;
  room.finalRoundTurnsLeft = null;
  room.finalRoundTriggerName = null;
  room.finalRoundTriggerSessionId = null;
  room.recentAITileIds = new Set();
  room.gameOverData = null;

  for (const p of room.players) {
    p.hasMelded = false;
    p.holdTurns = 0;
    p.rack = Array(20).fill(null);
    for (let i = 0; i < 14; i++) {
      p.rack[i] = room.pool.pop();
    }
    sortInitialRack(p);
  }

  startTurn(room);

  if (promotedNames.length > 0) {
    io.to(room.code).emit('room:toast', {
      msg: `👀 관전자 [${promotedNames.join(', ')}]님이 들어온 순서대로 플레이어로 참가했습니다!`,
      tone: 'info',
    });
  }
  io.to(room.code).emit('room:toast', {
    msg: startOrderToastMsg,
    tone: 'success',
  });
  return { ok: true };
}

function startTurn(room) {
  clearRoomTimers(room);
  const player = room.players[room.currentPlayerIndex];
  if (!player) return;

  room.turnSnapshot = {
    board: cloneBoard(room.board),
    rack: cloneRack(player.rack),
  };
  room.playedFromRackIds = new Set(getRackTiles(player).map((t) => t.id));
  room.timeLeft = TURN_SECONDS;
  room.turnDeadline = Date.now() + TURN_SECONDS * 1000;
  room.handlingTimeout = false;

  io.to(room.code).emit('game:remoteDrag', { active: false });
  broadcastRoom(room);

  if (room.finalRoundTurnsLeft === 1 && player.sessionId === room.finalRoundTriggerSessionId) {
    io.to(room.code).emit('room:toast', {
      msg: `🔥 마지막 카드를 뽑은 ${player.name}님의 마지막 차례입니다! 턴 종료 시 점수로 등수를 계산합니다.`,
      tone: 'info',
    });
  }

  if (!player.isAI && !player.hasLeft && player.connected && player.socketId) {
    io.to(player.socketId).emit('game:yourTurn', { timeLeft: TURN_SECONDS });
  }

  room.timerInterval = setInterval(() => {
    try {
      if (room.phase !== 'playing') {
        clearRoomTimers(room);
        return;
      }
      const remaining = Math.max(0, Math.ceil((room.turnDeadline - Date.now()) / 1000));
      room.timeLeft = remaining;
      broadcastTimer(room);
      const aiStepping = Array.isArray(room.aiStepTimeouts) && room.aiStepTimeouts.length > 0;
      if (remaining <= 0 && !aiStepping) {
        handleTurnTimeout(room);
      }
    } catch (err) {
      console.error('[TimerError]', err);
    }
  }, 1000);

  if (player.isAI || player.hasLeft) {
    room.aiTimeout = setTimeout(() => {
      try {
        executeAITurn(room);
      } catch (err) {
        console.error('[AIError]', err);
        if (room.phase === 'playing') {
          if (room.pool.length > 0) drawTileFromPool(room, player);
          room.consecutivePasses++;
          advanceToNextPlayer(room);
        }
      }
    }, 950);
  } else if (!player.connected) {
    // 일시적 새로고침(F5) 유예 3초 후에도 미접속이면 컴퓨터가 이어서 플레이
    room.aiTimeout = setTimeout(() => {
      try {
        if (room.phase === 'playing' && room.players[room.currentPlayerIndex] === player && !player.connected) {
          executeAITurn(room);
        }
      } catch (err) {
        console.error('[DisconnectedAIError]', err);
        if (room.phase === 'playing') {
          if (room.pool.length > 0) drawTileFromPool(room, player);
          room.consecutivePasses++;
          advanceToNextPlayer(room);
        }
      }
    }, 3000);
  }
}

function didDamageExistingBoard(room) {
  if (!room.turnSnapshot) return false;
  const snapBoardIds = new Set();
  for (let r = 0; r < GRID_ROWS; r++) {
    for (let c = 0; c < GRID_COLS; c++) {
      if (room.turnSnapshot.board[r][c]) snapBoardIds.add(room.turnSnapshot.board[r][c].id);
    }
  }
  const currentBoardIds = new Set();
  for (let r = 0; r < GRID_ROWS; r++) {
    for (let c = 0; c < GRID_COLS; c++) {
      if (room.board[r][c]) currentBoardIds.add(room.board[r][c].id);
    }
  }
  for (const id of snapBoardIds) {
    if (!currentBoardIds.has(id)) return true;
  }
  const snapSigs = new Set(
    getBoardGroups(room.turnSnapshot.board).map((g) => g.tiles.map((t) => t.id).sort((a, b) => a - b).join(','))
  );
  const curOldSigs = new Set(
    getBoardGroups(room.board)
      .filter((g) => g.valid && g.tiles.every((t) => snapBoardIds.has(t.id)))
      .map((g) => g.tiles.map((t) => t.id).sort((a, b) => a - b).join(','))
  );
  for (const sig of snapSigs) {
    if (!curOldSigs.has(sig)) return true;
  }
  return false;
}

function handleTurnTimeout(room) {
  if (room.handlingTimeout) return;
  room.handlingTimeout = true;
  try {
    clearRoomTimers(room);
    const player = room.players[room.currentPlayerIndex];
    if (!player || room.phase !== 'playing') return;

    const evalRes = evaluateTurnState(room);
    if (evalRes.canConfirm) {
      confirmTurnSuccess(room, { msg: `${player.name} 시간 종료 — 유효한 배치가 자동 확정되었습니다.`, tone: 'success' });
      return;
    }

    if (!player.hasMelded) {
      const hadChanges = hasBoardChangedFromSnapshot(room) || evalRes.playedCount > 0;
      const damagedBoard = hadChanges && didDamageExistingBoard(room);
      if (hadChanges && room.turnSnapshot) {
        room.board = cloneBoard(room.turnSnapshot.board);
        player.rack = cloneRack(room.turnSnapshot.rack);
      }

      const penaltyCount = damagedBoard ? 3 : 1;
      let drawn = 0;
      for (let i = 0; i < penaltyCount && room.pool.length > 0; i++) {
        if (drawTileFromPool(room, player)) drawn++;
      }

      const msg = damagedBoard
        ? `${player.name} 시간 초과! 기존 바닥 패를 훼손하여 원복 후 페널티 ${drawn}장을 받았습니다.`
        : hadChanges
          ? `${player.name} 시간 초과! 첫 등록 미완성/30점 미만 패를 자동 회수하고 ${drawn}장을 받았습니다.`
          : `${player.name} 시간 초과! 강제로 타일 ${drawn}장을 받았습니다.`;

      room.consecutivePasses++;
      advanceToNextPlayer(room, { msg, tone: 'error' });
      return;
    }

    const groups = getBoardGroups(room.board);
    const hasInvalidGroup = groups.some((g) => !g.valid);
    let keptMadeOnBoard = false;
    let hasUnresolvableOldBreak = false;

    if (hasInvalidGroup) {
      for (const g of groups) {
        if (!g.valid) {
          if (g.tiles.every((t) => room.playedFromRackIds.has(t.id))) {
            for (let c = g.startCol; c <= g.endCol; c++) {
              const t = room.board[g.row][c];
              if (t) {
                room.board[g.row][c] = null;
                addTileToRack(player, t);
              }
            }
          } else {
            hasUnresolvableOldBreak = true;
          }
        }
      }
      if (hasUnresolvableOldBreak) {
        room.board = cloneBoard(room.turnSnapshot.board);
        player.rack = cloneRack(room.turnSnapshot.rack);
      } else {
        keptMadeOnBoard = hasBoardChangedFromSnapshot(room);
      }
    } else {
      keptMadeOnBoard = hasBoardChangedFromSnapshot(room);
    }

    const penalty = hasInvalidGroup ? 3 : 1;
    let drawn = 0;
    for (let i = 0; i < penalty && room.pool.length > 0; i++) {
      if (drawTileFromPool(room, player)) drawn++;
    }

    const msg = hasInvalidGroup
      ? `${player.name} 시간 초과! 미완성 패를 회수하고 페널티 ${drawn}장을 받았습니다.`
      : keptMadeOnBoard
        ? `${player.name} 시간 초과! 메이드 패는 유지되고 강제로 ${drawn}장을 받았습니다.`
        : `${player.name} 시간 초과! 강제로 타일 ${drawn}장을 받았습니다.`;

    room.consecutivePasses++;
    advanceToNextPlayer(room, { msg, tone: 'error' });
  } catch (err) {
    console.error('[TimeoutError]', err);
    if (room.phase === 'playing') {
      advanceToNextPlayer(room);
    }
  } finally {
    room.handlingTimeout = false;
  }
}

function confirmTurnSuccess(room, toast = null) {
  clearRoomTimers(room);
  const player = room.players[room.currentPlayerIndex];
  if (!player) return;

  if (!player.hasMelded) player.hasMelded = true;
  player.holdTurns = 0;
  room.consecutivePasses = 0;
  room.recentAITileIds = new Set();

  if (getRackTiles(player).length === 0) {
    triggerGameOver(room, player, `${player.name}님이 모든 타일을 가장 먼저 내려놓았습니다!`);
    return;
  }

  advanceToNextPlayer(room, toast || { msg: `${player.name}님이 턴을 완료했습니다.`, tone: 'success' });
}

function advanceToNextPlayer(room, toast = null) {
  clearRoomTimers(room);

  if (room.finalRoundJustTriggered) {
    room.finalRoundJustTriggered = false;
    room.finalRoundTurnsLeft = room.players.length;
    room.consecutivePasses = 0;
    toast = {
      msg: `더미 소진! 다음 사람부터 한 바퀴 돌아 마지막 카드를 뽑은 ${room.finalRoundTriggerName}님 차례가 끝나면 점수로 등수를 계산합니다.`,
      tone: 'info',
    };
  } else if (room.finalRoundTurnsLeft !== null) {
    room.finalRoundTurnsLeft--;
    if (room.finalRoundTurnsLeft <= 0) {
      finishGameByScore(room);
      return;
    }
  }

  // 더미가 비어 있고 파이널 라운드가 아닌 상태에서 모든 플레이어가 연속 패스한 경우만 즉시 정산
  if (room.pool.length === 0 && room.finalRoundTurnsLeft === null && room.consecutivePasses >= room.players.length) {
    finishGameByScore(room);
    return;
  }

  room.currentPlayerIndex = (room.currentPlayerIndex + 1) % room.players.length;
  if (toast) {
    io.to(room.code).emit('room:toast', toast);
  }
  startTurn(room);
}

function computeFinalScores(room, forcedWinnerSessionId = null) {
  const entries = room.players.map((p) => ({
    player: p,
    rawSum: calcRackPenalty(p),
    leftCount: getRackTiles(p).length,
  }));

  let winnerEntry;
  if (forcedWinnerSessionId) {
    winnerEntry = entries.find((e) => e.player.sessionId === forcedWinnerSessionId) || entries[0];
  } else {
    const sorted = [...entries].sort((a, b) => (a.rawSum !== b.rawSum ? a.rawSum - b.rawSum : a.leftCount - b.leftCount));
    winnerEntry = sorted[0];
  }

  const minSum = winnerEntry.rawSum;
  let totalWinnerGain = 0;

  const rows = entries.map((e) => {
    const isWinner = e.player.sessionId === winnerEntry.player.sessionId;
    if (isWinner) {
      return {
        sessionId: e.player.sessionId,
        name: e.player.name,
        isAI: e.player.isAI,
        isWinner: true,
        rawSum: e.rawSum,
        penalty: 0,
        adjustedScore: 0,
        leftCount: e.leftCount,
      };
    }
    const adjustedLoss = Math.max(0, e.rawSum - minSum);
    totalWinnerGain += adjustedLoss;
    return {
      sessionId: e.player.sessionId,
      name: e.player.name,
      isAI: e.player.isAI,
      isWinner: false,
      rawSum: e.rawSum,
      penalty: adjustedLoss,
      adjustedScore: -adjustedLoss,
      leftCount: e.leftCount,
    };
  });

  const winnerRow = rows.find((r) => r.isWinner);
  if (winnerRow) winnerRow.adjustedScore = totalWinnerGain;

  rows.sort((a, b) => (a.isWinner !== b.isWinner ? (a.isWinner ? -1 : 1) : b.adjustedScore - a.adjustedScore));

  let currentRank = 1;
  rows.forEach((r, idx) => {
    if (idx > 0 && r.adjustedScore < rows[idx - 1].adjustedScore) {
      currentRank = idx + 1;
    }
    r.rank = currentRank;
  });

  return {
    winner: winnerEntry.player,
    minSum,
    totalLoserPenalty: totalWinnerGain,
    rows,
  };
}

function finishGameByScore(room) {
  const result = computeFinalScores(room, null);
  const subtitle = result.minSum > 0
    ? `파이널 라운드 종료! 최저 합계 ${result.minSum}점을 0점으로 보정(+${result.minSum})하여 정산했습니다.`
    : '파이널 라운드 종료! 남은 패 합계가 가장 적은 플레이어가 승리했습니다.';
  triggerGameOver(room, result.winner, subtitle, result);
}

function triggerGameOver(room, winner, subtitle, precomputed = null) {
  clearRoomTimers(room);
  room.phase = 'gameover';
  room.finalRoundJustTriggered = false;
  room.finalRoundTurnsLeft = null;

  const result = precomputed || computeFinalScores(room, winner.sessionId);
  room.lastWinnerSessionId = result.winner.sessionId;

  if (!Array.isArray(room.setScoreHistory)) room.setScoreHistory = [];
  const setNumber = room.setScoreHistory.length + 1;
  const scoresBySessionId = {};
  for (const r of result.rows) {
    scoresBySessionId[r.sessionId] = r.adjustedScore;
  }
  room.setScoreHistory.push({
    setNumber,
    winnerSessionId: result.winner.sessionId,
    winnerName: result.winner.name,
    scoresBySessionId,
  });

  const rowBySid = new Map(result.rows.map((r) => [r.sessionId, r]));
  const standings = room.players.map((p) => {
    const setScores = room.setScoreHistory.map((s) =>
      Object.prototype.hasOwnProperty.call(s.scoresBySessionId, p.sessionId)
        ? s.scoresBySessionId[p.sessionId]
        : null
    );
    const totalScore = setScores.reduce((acc, v) => acc + (typeof v === 'number' ? v : 0), 0);
    const wins = room.setScoreHistory.filter((s) => s.winnerSessionId === p.sessionId).length;
    const curRow = rowBySid.get(p.sessionId);
    return {
      sessionId: p.sessionId,
      name: p.name,
      isAI: p.isAI,
      setScores,
      totalScore,
      wins,
      currentSetScore: curRow ? curRow.adjustedScore : 0,
      currentRawSum: curRow ? curRow.rawSum : 0,
      currentLeftCount: curRow ? curRow.leftCount : 0,
      isCurrentWinner: curRow ? curRow.isWinner : false,
    };
  });

  standings.sort((a, b) => {
    if (b.totalScore !== a.totalScore) return b.totalScore - a.totalScore;
    if (b.currentSetScore !== a.currentSetScore) return b.currentSetScore - a.currentSetScore;
    return b.wins - a.wins;
  });

  let overallRank = 1;
  standings.forEach((s, idx) => {
    if (idx > 0 && s.totalScore < standings[idx - 1].totalScore) {
      overallRank = idx + 1;
    }
    s.rank = overallRank;
  });

  let nextOrderPreview = null;
  const gameMode = room.gameMode || 'practice';
  const rotationInfo = getRotationInfo(room);

  if (gameMode === 'practice') {
    nextOrderPreview = {
      isPractice: true,
      nextSet: setNumber + 1,
    };
  } else if (rotationInfo && room.players.length === 4 && room.rotationState?.baseOrder?.length === 4) {
    const bySid = new Map(room.players.map((p) => [p.sessionId, p.name]));
    if (rotationInfo.gameInCycle < 4) {
      const nextPattern = ROTATION_PATTERNS[rotationInfo.gameInCycle];
      const nextSids = nextPattern.indices.map((i) => room.rotationState.baseOrder[i]);
      const winIdx = nextSids.indexOf(result.winner.sessionId);
      const rotatedSids = winIdx > 0
        ? [...nextSids.slice(winIdx), ...nextSids.slice(0, winIdx)]
        : nextSids;
      nextOrderPreview = {
        isPractice: false,
        isReshuffle: false,
        nextSet: rotationInfo.gameInCycle + 1,
        cycle: rotationInfo.cycle,
        patternLabel: `${nextPattern.label} · ${result.winner.name} 선`,
        names: rotatedSids.map((sid) => bySid.get(sid) || '?'),
      };
    } else {
      nextOrderPreview = {
        isPractice: false,
        isReshuffle: true,
        nextSet: 1,
        cycle: rotationInfo.cycle + 1,
        patternLabel: '1·2·3·4 (재추첨)',
        names: null,
      };
    }
  }

  room.gameOverData = {
    gameMode,
    winnerName: result.winner.name,
    winnerSessionId: result.winner.sessionId,
    subtitle,
    minSum: result.minSum,
    totalLoserPenalty: result.totalLoserPenalty,
    rows: result.rows,
    rotationInfo,
    setCount: room.setScoreHistory.length,
    standings,
    nextOrderPreview,
  };

  // 방 채팅창에 승리 안내 시스템 메시지 추가 및 전송
  const gainText = result.totalLoserPenalty > 0 ? ` (+${result.totalLoserPenalty}점)` : '';
  const modePrefix = gameMode === 'tournament' ? '[대회]' : '[연습]';
  const winEntry = {
    id: `rmsg-win-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    type: 'system',
    senderName: '시스템',
    sessionId: null,
    text: `🏆 ${modePrefix} [${result.winner.name}]님이 ${setNumber}세트에서 승리했습니다!${gainText}`,
    timestamp: Date.now(),
  };
  if (!Array.isArray(room.messages)) room.messages = [];
  room.messages.push(winEntry);
  if (room.messages.length > 60) {
    room.messages.splice(0, room.messages.length - 60);
  }
  io.to(room.code).emit('room:chatMessage', winEntry);

  // 클럽 채팅창에도 경기 결과 알림
  pushLobbySystemMessage(`🏆 게임방 [${room.code}] ${modePrefix} ${setNumber}세트 종료! [${result.winner.name}]님이 승리했습니다!${gainText}`);

  broadcastRoom(room);
}

// ==================== GRANDMASTER AI ENGINE ====================
function isAreaFreeWithGap(board, row, col, len) {
  if (row < 0 || row >= GRID_ROWS || col < 0 || col + len > GRID_COLS) return false;
  if (col > 0 && board[row][col - 1]) return false;
  if (col + len < GRID_COLS && board[row][col + len]) return false;
  for (let i = 0; i < len; i++) {
    if (board[row][col + i]) return false;
  }
  return true;
}

function getBoardBoundingBox(board) {
  let minR = GRID_ROWS;
  let maxR = -1;
  let minC = GRID_COLS;
  let maxC = -1;
  for (let r = 0; r < GRID_ROWS; r++) {
    for (let c = 0; c < GRID_COLS; c++) {
      if (board[r][c]) {
        if (r < minR) minR = r;
        if (r > maxR) maxR = r;
        if (c < minC) minC = c;
        if (c > maxC) maxC = c;
      }
    }
  }
  return maxR === -1 ? null : { minR, maxR, minC, maxC };
}

function findEmptySpotOnBoard(board, len) {
  const prefRow = Math.floor(GRID_ROWS / 2);
  const prefCol = Math.floor((GRID_COLS - len) / 2);
  const bbox = getBoardBoundingBox(board);
  let bestSpot = null;
  let bestScore = Infinity;

  for (let r = 0; r < GRID_ROWS; r++) {
    for (let c = 0; c <= GRID_COLS - len; c++) {
      if (!isAreaFreeWithGap(board, r, c, len)) continue;
      let expansionPenalty = 0;
      if (bbox) {
        const nextMinR = Math.min(bbox.minR, r);
        const nextMaxR = Math.max(bbox.maxR, r);
        const nextMinC = Math.min(bbox.minC, c);
        const nextMaxC = Math.max(bbox.maxC, c + len - 1);
        const addedRows = (nextMaxR - nextMinR) - (bbox.maxR - bbox.minR);
        const addedCols = (nextMaxC - nextMinC) - (bbox.maxC - bbox.minC);
        expansionPenalty = addedRows * 140 + addedCols * 90;
      }
      const dist = Math.hypot(c - prefCol, (r - prefRow) * 2.2);
      const score = expansionPenalty + dist;
      if (score < bestScore) {
        bestScore = score;
        bestSpot = { row: r, col: c };
      }
    }
  }
  return bestSpot;
}

function packGroupsCleanlyOnBoard(groupsTilesList) {
  const board = createEmptyBoard();
  const sorted = [...groupsTilesList].sort((a, b) => b.length - a.length);
  const rowItems = Array.from({ length: GRID_ROWS }, () => []);
  const rowLens = Array(GRID_ROWS).fill(0);

  for (const g of sorted) {
    let placed = false;
    for (let r = 0; r < GRID_ROWS; r++) {
      const need = rowLens[r] === 0 ? g.length : g.length + 1;
      if (rowLens[r] + need <= GRID_COLS) {
        const startCol = rowLens[r] === 0 ? 0 : rowLens[r] + 1;
        rowItems[r].push({ col: startCol, tiles: g });
        rowLens[r] = startCol + g.length;
        placed = true;
        break;
      }
    }
    if (!placed) {
      const fallbackBoard = createEmptyBoard();
      for (const fg of sorted) {
        const spot = findEmptySpotOnBoard(fallbackBoard, fg.length);
        if (!spot) return null;
        for (let i = 0; i < fg.length; i++) fallbackBoard[spot.row][spot.col + i] = fg[i];
      }
      return fallbackBoard;
    }
  }

  const nonEmptyRows = [];
  for (let r = 0; r < GRID_ROWS; r++) {
    if (rowItems[r].length > 0) nonEmptyRows.push({ items: rowItems[r], width: rowLens[r] });
  }
  const rowOffset = Math.max(0, Math.floor((GRID_ROWS - nonEmptyRows.length) / 2));
  nonEmptyRows.forEach((rowObj, idx) => {
    const r = rowOffset + idx;
    const colOffset = Math.max(0, Math.floor((GRID_COLS - rowObj.width) / 2));
    for (const item of rowObj.items) {
      for (let i = 0; i < item.tiles.length; i++) {
        board[r][colOffset + item.col + i] = item.tiles[i];
      }
    }
  });
  return board;
}

function placeConcreteSetsPreservingBoard(boardGroups, concreteSets) {
  const newBoard = createEmptyBoard();

  const origEntries = boardGroups.map((g, idx) => ({
    idx,
    row: g.row,
    startCol: g.startCol,
    tiles: g.tiles,
    idSet: new Set(g.tiles.map((t) => t.id)),
    used: false,
  }));

  const tier1Exact = [];
  const tier2Extended = [];
  const tier3New = [];

  for (const cs of concreteSets) {
    const csIdSet = new Set(cs.map((t) => t.id));

    const exactMatch = origEntries.find(
      (oe) => !oe.used && oe.tiles.length === cs.length && oe.tiles.every((t) => csIdSet.has(t.id))
    );
    if (exactMatch) {
      exactMatch.used = true;
      tier1Exact.push({ tiles: exactMatch.tiles, row: exactMatch.row, col: exactMatch.startCol });
      continue;
    }

    let bestMatch = null;
    let bestOverlap = 0;
    for (const oe of origEntries) {
      if (oe.used) continue;
      let overlap = 0;
      for (const t of oe.tiles) {
        if (csIdSet.has(t.id)) overlap++;
      }
      const minRequired = oe.tiles.some((t) => t.isJoker) ? oe.tiles.length - 1 : oe.tiles.length;
      if (overlap >= minRequired && overlap > bestOverlap) {
        bestOverlap = overlap;
        bestMatch = oe;
      }
    }

    if (bestMatch) {
      bestMatch.used = true;
      tier2Extended.push({ tiles: cs, orig: bestMatch });
    } else {
      tier3New.push(cs);
    }
  }

  for (const item of tier1Exact) {
    if (isAreaFreeWithGap(newBoard, item.row, item.col, item.tiles.length)) {
      for (let i = 0; i < item.tiles.length; i++) {
        newBoard[item.row][item.col + i] = item.tiles[i];
      }
    } else {
      tier3New.push(item.tiles);
    }
  }

  for (const item of tier2Extended) {
    const { tiles, orig } = item;
    const csIdSet = new Set(tiles.map((t) => t.id));
    let targetCol = orig.startCol;

    const check = validateSet(tiles);
    if (check.type === 'run') {
      const firstOrigIdx = orig.tiles.findIndex((t) => csIdSet.has(t.id));
      if (firstOrigIdx !== -1) {
        const csIdx = tiles.findIndex((t) => t.id === orig.tiles[firstOrigIdx].id);
        if (csIdx !== -1) {
          targetCol = orig.startCol + firstOrigIdx - csIdx;
        }
      }
    }

    if (isAreaFreeWithGap(newBoard, orig.row, targetCol, tiles.length)) {
      for (let i = 0; i < tiles.length; i++) {
        newBoard[orig.row][targetCol + i] = tiles[i];
      }
    } else if (
      targetCol !== orig.startCol &&
      isAreaFreeWithGap(newBoard, orig.row, orig.startCol, tiles.length)
    ) {
      for (let i = 0; i < tiles.length; i++) {
        newBoard[orig.row][orig.startCol + i] = tiles[i];
      }
    } else {
      tier3New.push(tiles);
    }
  }

  for (const tiles of tier3New) {
    const spot = findEmptySpotOnBoard(newBoard, tiles.length);
    if (!spot) {
      return packGroupsCleanlyOnBoard(concreteSets);
    }
    for (let i = 0; i < tiles.length; i++) {
      newBoard[spot.row][spot.col + i] = tiles[i];
    }
  }

  return newBoard;
}

function getSetMetaFromTiles(tiles) {
  const check = validateSet(tiles);
  if (!check.valid) return null;
  const nonJokers = tiles.filter((t) => !t.isJoker);
  const jokers = tiles.length - nonJokers.length;
  if (check.type === 'group') {
    const num = nonJokers[0].num;
    return {
      kind: 'group',
      num,
      types: tiles.map(tileToType),
      points: check.points,
      jokers,
    };
  }
  const colorIdx = COLOR_ORDER[nonJokers[0].color];
  const firstIdx = tiles.findIndex((t) => !t.isJoker);
  const start = tiles[firstIdx].num - firstIdx;
  return {
    kind: 'run',
    colorIdx,
    start,
    len: tiles.length,
    types: tiles.map(tileToType),
    points: check.points,
    jokers,
  };
}

function calcRackKeepSynergy(remOpt) {
  let score = 0;
  for (let c = 0; c < 4; c++) {
    const base = c * 13;
    for (let n = 0; n < 13; n++) {
      if (remOpt[base + n] === 0) continue;
      if (n + 1 < 13 && remOpt[base + n + 1] > 0) score += 10;
      if (n + 2 < 13 && remOpt[base + n + 2] > 0) score += 5;
      if (n + 2 < 13 && remOpt[base + n + 1] > 0 && remOpt[base + n + 2] > 0) score += 28;
    }
  }
  for (let n = 0; n < 13; n++) {
    let distinctColors = 0;
    for (let c = 0; c < 4; c++) {
      if (remOpt[c * 13 + n] > 0) distinctColors++;
    }
    if (distinctColors === 2) score += 8;
    else if (distinctColors >= 3) score += 36;
  }
  score += remOpt[JOKER_TYPE] * 260;
  return score;
}

function generateSetsContainingType(t, avail, allowJokerSub = false) {
  const results = [];
  const seenKeys = new Set();
  const colorIdx = Math.floor(t / 13);
  const num = (t % 13) + 1;
  const availJokers = avail[JOKER_TYPE];

  function pushUnique(setObj) {
    const key = setObj.kind === 'run'
      ? `R:${setObj.colorIdx}:${setObj.start}:${setObj.types.join(',')}`
      : `G:${setObj.num}:${[...setObj.types].sort((a, b) => a - b).join(',')}`;
    if (!seenKeys.has(key)) {
      seenKeys.add(key);
      results.push(setObj);
    }
  }

  const otherColors = [];
  for (let c = 0; c < 4; c++) {
    if (c !== colorIdx) otherColors.push(c * 13 + (num - 1));
  }

  {
    const slots = [t, ...otherColors];
    const types = [];
    let jokersNeeded = 0;
    for (const s of slots) {
      if (avail[s] > 0) types.push(s);
      else {
        jokersNeeded++;
        types.push(JOKER_TYPE);
      }
    }
    if (jokersNeeded <= availJokers && jokersNeeded <= 1) {
      pushUnique({ kind: 'group', num, types, points: num * 4, jokers: jokersNeeded });
    }
  }

  const pairs = [
    [otherColors[0], otherColors[1]],
    [otherColors[0], otherColors[2]],
    [otherColors[1], otherColors[2]],
  ];
  for (const [cA, cB] of pairs) {
    const slots = [t, cA, cB];
    const types = [];
    let jokersNeeded = 0;
    for (const s of slots) {
      if (avail[s] > 0) types.push(s);
      else {
        jokersNeeded++;
        types.push(JOKER_TYPE);
      }
    }
    if (jokersNeeded <= availJokers && jokersNeeded <= 1) {
      pushUnique({ kind: 'group', num, types, points: num * 3, jokers: jokersNeeded });
    }
    if (allowJokerSub && availJokers > 0 && jokersNeeded === 0) {
      pushUnique({ kind: 'group', num, types: [t, cA, JOKER_TYPE], points: num * 3, jokers: 1 });
      pushUnique({ kind: 'group', num, types: [t, JOKER_TYPE, cB], points: num * 3, jokers: 1 });
    }
  }

  for (let len = 3; len <= 6; len++) {
    const minStart = Math.max(1, num - len + 1);
    const maxStart = Math.min(13 - len + 1, num);
    for (let start = minStart; start <= maxStart; start++) {
      const types = [];
      let jokersNeeded = 0;
      let pts = 0;
      let nonJokers = 0;
      for (let k = 0; k < len; k++) {
        const nVal = start + k;
        const tp = colorIdx * 13 + (nVal - 1);
        pts += nVal;
        if (tp === t || avail[tp] > 0) {
          types.push(tp);
          nonJokers++;
        } else {
          jokersNeeded++;
          types.push(JOKER_TYPE);
        }
      }
      const maxJ = len <= 5 ? 2 : 1;
      if (nonJokers >= 2 && jokersNeeded <= availJokers && jokersNeeded <= maxJ) {
        pushUnique({ kind: 'run', colorIdx, start, len, types, points: pts, jokers: jokersNeeded });
      }
      if (allowJokerSub && availJokers > 0 && jokersNeeded === 0 && len <= 4) {
        for (let k = 0; k < len; k++) {
          if (types[k] === t) continue;
          const subTypes = [...types];
          subTypes[k] = JOKER_TYPE;
          pushUnique({ kind: 'run', colorIdx, start, len, types: subTypes, points: pts, jokers: 1 });
        }
      }
    }
  }

  results.sort((a, b) => {
    if (a.jokers !== b.jokers) return a.jokers - b.jokers;
    if (a.types.length !== b.types.length) return b.types.length - a.types.length;
    return b.points - a.points;
  });

  return results;
}

function solveInitialMeldInternal(rackTiles, allowRackJoker, timeBudgetMs = 45) {
  const opt = new Int8Array(53);
  for (const t of rackTiles) {
    if (!allowRackJoker && t.isJoker) continue;
    opt[tileToType(t)]++;
  }

  const candMap = new Map();
  for (let tp = 0; tp < 52; tp++) {
    if (opt[tp] === 0) continue;
    const sets = generateSetsContainingType(tp, opt, false);
    for (const s of sets) {
      const key = s.kind === 'run'
        ? `R:${s.colorIdx}:${s.start}:${s.types.join(',')}`
        : `G:${s.num}:${[...s.types].sort((a, b) => a - b).join(',')}`;
      if (!candMap.has(key)) candMap.set(key, s);
    }
  }

  const candidates = Array.from(candMap.values());
  candidates.sort((a, b) => {
    if (a.jokers !== b.jokers) return a.jokers - b.jokers;
    if (a.points !== b.points) return b.points - a.points;
    return b.types.length - a.types.length;
  });

  const deadline = Date.now() + timeBudgetMs;
  const totalRack = rackTiles.length;
  let best = null;
  let bestScore = -Infinity;
  const chosen = [];

  function canUse(set) {
    let jNeed = 0;
    for (const tp of set.types) {
      if (tp === JOKER_TYPE) jNeed++;
      else if (opt[tp] <= 0) return false;
    }
    return opt[JOKER_TYPE] >= jNeed;
  }

  function applySet(set, delta) {
    for (const tp of set.types) opt[tp] += delta;
  }

  function dfs(idx, curPoints, curTiles, curJokers) {
    if (curPoints >= 30) {
      const isWin = curTiles === totalRack;
      const keepSynergy = calcRackKeepSynergy(opt);
      const score = (isWin ? 1000000 : 0) + curTiles * 180 + curPoints * 3 + keepSynergy - curJokers * 450;
      if (score > bestScore) {
        bestScore = score;
        best = {
          sets: chosen.map((s) => s),
          points: curPoints,
          tilesUsed: curTiles,
          jokersUsed: curJokers,
          isWin,
        };
      }
      if (isWin) return;
    }
    if (idx >= candidates.length || Date.now() > deadline) return;

    for (let i = idx; i < candidates.length; i++) {
      if (Date.now() > deadline) return;
      const s = candidates[i];
      if (!canUse(s)) continue;
      applySet(s, -1);
      chosen.push(s);
      dfs(i, curPoints + s.points, curTiles + s.types.length, curJokers + s.jokers);
      chosen.pop();
      applySet(s, 1);
      if (best && best.isWin && best.jokersUsed === 0) return;
    }
  }

  dfs(0, 0, 0, 0);
  if (!best) return null;

  const pools = Array.from({ length: 53 }, () => []);
  for (const t of rackTiles) pools[tileToType(t)].push(t);

  const concreteSets = [];
  for (const s of best.sets) {
    const tiles = [];
    for (const tp of s.types) {
      const obj = pools[tp].pop();
      if (!obj) return null;
      tiles.push(obj);
    }
    if (!validateSet(tiles).valid) return null;
    concreteSets.push(tiles);
  }

  return {
    sets: concreteSets,
    points: best.points,
    tilesUsed: best.tilesUsed,
    jokersUsed: best.jokersUsed,
    isWin: best.isWin,
  };
}

function solvePureSetsOnOpt(remOpt, allowRackJoker, timeBudgetMs = 20) {
  const opt = new Int8Array(remOpt);
  if (!allowRackJoker) opt[JOKER_TYPE] = 0;

  const candMap = new Map();
  for (let tp = 0; tp < 52; tp++) {
    if (opt[tp] === 0) continue;
    const sets = generateSetsContainingType(tp, opt, false);
    for (const s of sets) {
      const key = s.kind === 'run'
        ? `R:${s.colorIdx}:${s.start}:${s.types.join(',')}`
        : `G:${s.num}:${[...s.types].sort((a, b) => a - b).join(',')}`;
      if (!candMap.has(key)) candMap.set(key, s);
    }
  }
  const candidates = Array.from(candMap.values());
  candidates.sort((a, b) => {
    if (a.jokers !== b.jokers) return a.jokers - b.jokers;
    if (a.types.length !== b.types.length) return b.types.length - a.types.length;
    return b.points - a.points;
  });

  const deadline = Date.now() + timeBudgetMs;
  let totalAvail = 0;
  for (let i = 0; i < 53; i++) totalAvail += opt[i];

  let best = { sets: [], count: 0, pts: 0, jokers: 0, score: -Infinity };
  const chosen = [];

  function canUse(set) {
    let jNeed = 0;
    for (const tp of set.types) {
      if (tp === JOKER_TYPE) jNeed++;
      else if (opt[tp] <= 0) return false;
    }
    return opt[JOKER_TYPE] >= jNeed;
  }

  function applySet(set, delta) {
    for (const tp of set.types) opt[tp] += delta;
  }

  function dfs(idx, cnt, pts, jokers) {
    const score = cnt * 200 + pts * 3 + calcRackKeepSynergy(opt) - jokers * 450;
    if (cnt > 0 && score > best.score) {
      best = { sets: chosen.map((s) => s), count: cnt, pts, jokers, score };
    }
    if (cnt === totalAvail || idx >= candidates.length || Date.now() > deadline) return;

    for (let i = idx; i < candidates.length; i++) {
      if (Date.now() > deadline) return;
      const s = candidates[i];
      if (!canUse(s)) continue;
      applySet(s, -1);
      chosen.push(s);
      dfs(i, cnt + s.types.length, pts + s.points, jokers + s.jokers);
      chosen.pop();
      applySet(s, 1);
    }
  }

  dfs(0, 0, 0, 0);
  return best;
}

function extendMetaListWithRack(sets, remOpt, maxAdd = Infinity) {
  let extraCount = 0;
  let extraPts = 0;
  const extensions = sets.map(() => ({ left: [], right: [] }));

  let extended = true;
  while (extended && extraCount < maxAdd) {
    extended = false;
    for (let i = 0; i < sets.length && extraCount < maxAdd; i++) {
      const s = sets[i];
      if (s.kind === 'group' && s.types.length === 3) {
        const presentColors = new Set();
        for (const tp of s.types) {
          if (tp !== JOKER_TYPE) presentColors.add(Math.floor(tp / 13));
        }
        for (let c = 0; c < 4; c++) {
          if (presentColors.has(c)) continue;
          const tp = c * 13 + (s.num - 1);
          if (remOpt[tp] > 0) {
            remOpt[tp]--;
            s.types.push(tp);
            s.points += s.num;
            extensions[i].right.push(tp);
            extraCount++;
            extraPts += s.num;
            extended = true;
            break;
          }
        }
      } else if (s.kind === 'run' && s.types.length < 13) {
        if (s.start + s.len <= 13) {
          const rightTp = s.colorIdx * 13 + (s.start + s.len - 1);
          if (remOpt[rightTp] > 0) {
            remOpt[rightTp]--;
            const nVal = s.start + s.len;
            s.len++;
            s.types.push(rightTp);
            s.points += nVal;
            extensions[i].right.push(rightTp);
            extraCount++;
            extraPts += nVal;
            extended = true;
            continue;
          }
        }
        if (s.start > 1) {
          const leftTp = s.colorIdx * 13 + (s.start - 2);
          if (remOpt[leftTp] > 0) {
            remOpt[leftTp]--;
            const nVal = s.start - 1;
            s.start = nVal;
            s.len++;
            s.types.unshift(leftTp);
            s.points += nVal;
            extensions[i].left.unshift(leftTp);
            extraCount++;
            extraPts += nVal;
            extended = true;
            continue;
          }
        }
      }
    }
  }

  return { extraCount, extraPts, extensions };
}

function appendRackJokerIfWinning(sets, extensions, remOpt, allowRackJoker) {
  if (!allowRackJoker || remOpt[JOKER_TYPE] <= 0) return { count: 0, pts: 0, jokers: 0 };
  let remTotal = 0;
  for (let i = 0; i < 53; i++) remTotal += remOpt[i];
  if (remTotal !== remOpt[JOKER_TYPE]) return { count: 0, pts: 0, jokers: 0 };

  let count = 0;
  let pts = 0;
  let jokers = 0;
  for (let i = 0; i < sets.length && remOpt[JOKER_TYPE] > 0; i++) {
    const s = sets[i];
    if (s.kind === 'group' && s.types.length < 4) {
      remOpt[JOKER_TYPE]--;
      s.types.push(JOKER_TYPE);
      s.points += s.num;
      s.jokers++;
      if (extensions) extensions[i].right.push(JOKER_TYPE);
      count++;
      pts += s.num;
      jokers++;
    } else if (s.kind === 'run' && s.start + s.len <= 13) {
      remOpt[JOKER_TYPE]--;
      const nVal = s.start + s.len;
      s.len++;
      s.types.push(JOKER_TYPE);
      s.points += nVal;
      s.jokers++;
      if (extensions) extensions[i].right.push(JOKER_TYPE);
      count++;
      pts += nVal;
      jokers++;
    } else if (s.kind === 'run' && s.start > 1) {
      remOpt[JOKER_TYPE]--;
      const nVal = s.start - 1;
      s.start = nVal;
      s.len++;
      s.types.unshift(JOKER_TYPE);
      s.points += nVal;
      s.jokers++;
      if (extensions) extensions[i].left.unshift(JOKER_TYPE);
      count++;
      pts += nVal;
      jokers++;
    }
  }
  return { count, pts, jokers };
}

function solveFastBaseline(boardGroups, rackTiles, allowRackJoker, options = {}) {
  const { allowPureRackSets = true, maxUseCount = Infinity } = options;
  const boardMetas = boardGroups.map((g) => getSetMetaFromTiles(g.tiles));
  if (boardMetas.some((m) => !m)) return null;

  const opt = new Int8Array(53);
  for (const t of rackTiles) {
    if (!allowRackJoker && t.isJoker) continue;
    opt[tileToType(t)]++;
  }

  let stolenBoardJokers = 0;
  const swapHistory = new Map();
  for (let i = 0; i < boardMetas.length; i++) {
    const m = boardMetas[i];
    if (m.jokers !== 1) continue;
    if (m.kind === 'run') {
      const jIdx = m.types.indexOf(JOKER_TYPE);
      if (jIdx !== -1) {
        const neededVal = m.start + jIdx;
        const neededTp = m.colorIdx * 13 + (neededVal - 1);
        if (opt[neededTp] > 0) {
          opt[neededTp]--;
          opt[JOKER_TYPE]++;
          const prevTypes = [...m.types];
          m.types[jIdx] = neededTp;
          m.jokers = 0;
          stolenBoardJokers++;
          swapHistory.set(i, { jIdx, neededTp, prevTypes });
        }
      }
    } else if (m.kind === 'group' && m.types.length === 4) {
      const presentColors = new Set();
      for (const tp of m.types) {
        if (tp !== JOKER_TYPE) presentColors.add(Math.floor(tp / 13));
      }
      for (let c = 0; c < 4; c++) {
        if (presentColors.has(c)) continue;
        const neededTp = c * 13 + (m.num - 1);
        if (opt[neededTp] > 0) {
          const jIdx = m.types.indexOf(JOKER_TYPE);
          opt[neededTp]--;
          opt[JOKER_TYPE]++;
          const prevTypes = [...m.types];
          m.types[jIdx] = neededTp;
          m.jokers = 0;
          stolenBoardJokers++;
          swapHistory.set(i, { jIdx, neededTp, prevTypes });
          break;
        }
      }
    }
  }

  let tmpOpt = new Int8Array(opt);
  let workingMetas = boardMetas.map((m) => ({ ...m, types: [...m.types] }));
  const maxExtLimit = maxUseCount < Infinity ? Math.max(0, maxUseCount - stolenBoardJokers) : Infinity;
  let extRes = extendMetaListWithRack(workingMetas, tmpOpt, maxExtLimit);
  const needPureForStolenJoker = stolenBoardJokers > 0;
  let pureRes = (allowPureRackSets || needPureForStolenJoker)
    ? solvePureSetsOnOpt(tmpOpt, stolenBoardJokers > 0 || allowRackJoker, 18)
    : { sets: [], count: 0, pts: 0, jokers: 0, score: 0 };
  for (const s of pureRes.sets) {
    for (const tp of s.types) tmpOpt[tp]--;
  }
  appendRackJokerIfWinning(workingMetas, extRes.extensions, tmpOpt, allowRackJoker);

  const rackJokersTotal = allowRackJoker ? rackTiles.filter((t) => t.isJoker).length : 0;
  if (stolenBoardJokers > 0 && tmpOpt[JOKER_TYPE] > rackJokersTotal) {
    for (const [idx, sw] of swapHistory.entries()) {
      boardMetas[idx].types = sw.prevTypes;
      boardMetas[idx].jokers = 1;
      opt[sw.neededTp]++;
      opt[JOKER_TYPE]--;
    }
    swapHistory.clear();
    stolenBoardJokers = 0;

    tmpOpt = new Int8Array(opt);
    workingMetas = boardMetas.map((m) => ({ ...m, types: [...m.types] }));
    extRes = extendMetaListWithRack(workingMetas, tmpOpt, maxUseCount);
    pureRes = allowPureRackSets
      ? solvePureSetsOnOpt(tmpOpt, allowRackJoker, 18)
      : { sets: [], count: 0, pts: 0, jokers: 0, score: 0 };
    for (const s of pureRes.sets) {
      for (const tp of s.types) tmpOpt[tp]--;
    }
    appendRackJokerIfWinning(workingMetas, extRes.extensions, tmpOpt, allowRackJoker);
  }

  const origRackCounts = new Int8Array(53);
  for (const t of rackTiles) {
    if (!allowRackJoker && t.isJoker) continue;
    origRackCounts[tileToType(t)]++;
  }
  let usedRackCount = 0;
  let usedRackPts = 0;
  for (let tp = 0; tp < 52; tp++) {
    const diff = origRackCounts[tp] - tmpOpt[tp];
    if (diff > 0) {
      usedRackCount += diff;
      usedRackPts += diff * ((tp % 13) + 1);
    }
  }
  const usedRackJokers = Math.max(0, origRackCounts[JOKER_TYPE] - tmpOpt[JOKER_TYPE]);
  usedRackCount += usedRackJokers;

  if (usedRackCount <= 0) return null;
  if (usedRackCount < rackTiles.length && usedRackCount > maxUseCount) return null;

  const rackPools = Array.from({ length: 53 }, () => []);
  for (const t of rackTiles) {
    if (!allowRackJoker && t.isJoker) continue;
    rackPools[tileToType(t)].push(t);
  }

  const freedBoardJokerTiles = [];
  const concreteSets = [];
  const usedRackIds = new Set();

  for (let i = 0; i < boardGroups.length; i++) {
    const origTiles = [...boardGroups[i].tiles];
    if (swapHistory.has(i)) {
      const sw = swapHistory.get(i);
      freedBoardJokerTiles.push(origTiles[sw.jIdx]);
      const repTile = rackPools[sw.neededTp].pop();
      if (!repTile) return null;
      usedRackIds.add(repTile.id);
      origTiles[sw.jIdx] = repTile;
    }

    const ext = extRes.extensions[i];
    const leftTiles = [];
    for (const tp of ext.left) {
      const obj = rackPools[tp].pop();
      if (!obj) return null;
      usedRackIds.add(obj.id);
      leftTiles.push(obj);
    }
    const rightTiles = [];
    for (const tp of ext.right) {
      const obj = rackPools[tp].pop();
      if (!obj) return null;
      usedRackIds.add(obj.id);
      rightTiles.push(obj);
    }
    const finalTiles = [...leftTiles, ...origTiles, ...rightTiles];
    if (!validateSet(finalTiles).valid) return null;
    concreteSets.push(finalTiles);
  }

  for (const s of pureRes.sets) {
    const tiles = [];
    for (const tp of s.types) {
      let obj = null;
      if (tp === JOKER_TYPE && freedBoardJokerTiles.length > 0) {
        obj = freedBoardJokerTiles.pop();
      } else {
        obj = rackPools[tp].pop();
        if (!obj) return null;
        usedRackIds.add(obj.id);
      }
      tiles.push(obj);
    }
    if (!validateSet(tiles).valid) return null;
    concreteSets.push(tiles);
  }

  if (freedBoardJokerTiles.length > 0) return null;
  if (usedRackIds.size === 0) return null;

  const isWin = usedRackIds.size === rackTiles.length;
  if (!isWin && usedRackIds.size > maxUseCount) return null;

  const nextBoard = placeConcreteSetsPreservingBoard(boardGroups, concreteSets);
  if (!nextBoard) return null;
  if (!getBoardGroups(nextBoard).every((g) => g.valid)) return null;

  const keepSynergy = calcRackKeepSynergy(tmpOpt);
  const score = (isWin ? 1000000 : 0) + usedRackIds.size * 200 + usedRackPts * 3 + keepSynergy - usedRackJokers * 450;

  return {
    nextBoard,
    usedRackIds,
    usedCount: usedRackIds.size,
    usedPoints: usedRackPts,
    usedRackJokers,
    isWin,
    recombined: stolenBoardJokers > 0,
    score,
  };
}

function solveRecombinationScope(boardGroups, rackTiles, allowRackJoker, maxActiveGroups, timeBudgetMs, options = {}) {
  const { allowPureRackSets = true, maxUseCount = Infinity } = options;
  const rackColors = new Set(rackTiles.filter((t) => !t.isJoker).map((t) => t.color));
  const rackNums = new Set(rackTiles.filter((t) => !t.isJoker).map((t) => t.num));
  const hasRackJoker = allowRackJoker && rackTiles.some((t) => t.isJoker);

  const scoredGroups = boardGroups.map((g, idx) => {
    let relevance = 0;
    const hasBoardJoker = g.tiles.some((t) => t.isJoker);
    if (hasBoardJoker) relevance += 60;
    if (g.tiles.length >= 4) relevance += 16;
    for (const t of g.tiles) {
      if (t.isJoker) continue;
      if (rackNums.has(t.num)) relevance += 12;
      if (rackColors.has(t.color)) relevance += 4;
    }
    if (hasRackJoker) relevance += 5;
    return { g, idx, relevance };
  });

  scoredGroups.sort((a, b) => b.relevance - a.relevance);
  const activeSet = new Set();
  for (const item of scoredGroups) {
    if (item.relevance > 0 && activeSet.size < maxActiveGroups) {
      activeSet.add(item.idx);
    }
  }
  if (activeSet.size === 0) return null;

  const activeGroups = [];
  const untouchedGroups = [];
  boardGroups.forEach((g, idx) => {
    if (activeSet.has(idx)) activeGroups.push(g);
    else untouchedGroups.push(g);
  });

  const untouchedMetas = untouchedGroups.map((g) => getSetMetaFromTiles(g.tiles));
  if (untouchedMetas.some((m) => !m)) return null;
  const activeBoardTiles = activeGroups.flatMap((g) => g.tiles);

  const req = new Int8Array(53);
  const opt = new Int8Array(53);
  const avail = new Int8Array(53);

  for (const t of activeBoardTiles) {
    const tp = tileToType(t);
    req[tp]++;
    avail[tp]++;
  }
  for (const t of rackTiles) {
    if (!allowRackJoker && t.isJoker) continue;
    const tp = tileToType(t);
    opt[tp]++;
    avail[tp]++;
  }

  const totalRack = rackTiles.length;
  const deadline = Date.now() + timeBudgetMs;
  let best = null;
  let bestScore = -Infinity;
  const currentSets = [];

  function canUseSet(s) {
    let jNeed = 0;
    for (const tp of s.types) {
      if (tp === JOKER_TYPE) jNeed++;
      else if (avail[tp] <= 0) return false;
    }
    return avail[JOKER_TYPE] >= jNeed;
  }

  function evaluateSolution(usedRackCount, usedRackPts, usedRackJokers) {
    if (usedRackCount > maxUseCount && usedRackCount < totalRack) return;

    const remOpt = new Int8Array(opt);
    const activeCopy = currentSets.map((s) => ({ ...s, types: [...s.types] }));
    const remainBudget1 = maxUseCount < Infinity ? Math.max(0, maxUseCount - usedRackCount) : Infinity;
    const activeExt = extendMetaListWithRack(activeCopy, remOpt, remainBudget1);

    const untouchedCopy = untouchedMetas.map((m) => ({ ...m, types: [...m.types] }));
    const remainBudget2 = maxUseCount < Infinity ? Math.max(0, remainBudget1 - activeExt.extraCount) : Infinity;
    const untouchedExt = extendMetaListWithRack(untouchedCopy, remOpt, remainBudget2);

    const usedSoFar = usedRackCount + activeExt.extraCount + untouchedExt.extraCount;
    const canTryPure = allowPureRackSets && (maxUseCount === Infinity || usedSoFar < maxUseCount);
    const pureRes = canTryPure
      ? solvePureSetsOnOpt(remOpt, allowRackJoker, 14)
      : { sets: [], count: 0, pts: 0, jokers: 0, score: 0 };

    if (pureRes.count > 0 && usedSoFar + pureRes.count > maxUseCount && usedSoFar + pureRes.count < totalRack) {
      pureRes.sets = [];
      pureRes.count = 0;
      pureRes.pts = 0;
      pureRes.jokers = 0;
    } else {
      for (const s of pureRes.sets) {
        for (const tp of s.types) remOpt[tp]--;
      }
    }

    const jWin = appendRackJokerIfWinning(activeCopy, activeExt.extensions, remOpt, allowRackJoker);

    const totalUsed = usedSoFar + pureRes.count + jWin.count;
    if (totalUsed <= 0) return;

    const isWin = totalUsed === totalRack;
    if (!isWin && totalUsed > maxUseCount) return;

    const totalPts = usedRackPts + activeExt.extraPts + untouchedExt.extraPts + pureRes.pts + jWin.pts;
    const totalRackJokers = usedRackJokers + pureRes.jokers + jWin.jokers;
    const keepSynergy = calcRackKeepSynergy(remOpt);
    const score = (isWin ? 1000000 : 0) + totalUsed * 200 + totalPts * 3 + keepSynergy - totalRackJokers * 450;

    if (score > bestScore) {
      bestScore = score;
      best = {
        activeSets: activeCopy,
        untouchedExtensions: untouchedExt.extensions,
        pureSets: pureRes.sets,
        rackTilesUsed: totalUsed,
        usedPoints: totalPts,
        usedRackJokers: totalRackJokers,
        isWin,
        score,
      };
    }
  }

  const allowJokerSub = avail[JOKER_TYPE] > 0;

  function dfs(usedRackCount, usedRackPts, usedRackJokers) {
    if (Date.now() > deadline) return;
    if (best && best.isWin && best.usedRackJokers === 0) return;

    let targetType = -1;
    let bestCands = null;
    let minCandCount = Infinity;

    for (let tp = 0; tp < 52; tp++) {
      if (req[tp] <= 0) continue;
      const cands = generateSetsContainingType(tp, avail, allowJokerSub);
      if (cands.length === 0) return;
      if (cands.length < minCandCount) {
        minCandCount = cands.length;
        targetType = tp;
        bestCands = cands;
        if (minCandCount === 1) break;
      }
    }

    if (targetType === -1) {
      if (req[JOKER_TYPE] > 0) {
        const jRem = req[JOKER_TYPE];
        let attached = 0;
        const backups = [];
        for (let i = 0; i < currentSets.length && attached < jRem; i++) {
          const s = currentSets[i];
          if (s.kind === 'group' && s.types.length < 4) {
            backups.push({ idx: i, prev: s });
            currentSets[i] = { ...s, types: [...s.types, JOKER_TYPE], points: s.points + s.num, jokers: s.jokers + 1 };
            attached++;
          } else if (s.kind === 'run' && s.start + s.len <= 13) {
            backups.push({ idx: i, prev: s });
            const nVal = s.start + s.len;
            currentSets[i] = { ...s, len: s.len + 1, types: [...s.types, JOKER_TYPE], points: s.points + nVal, jokers: s.jokers + 1 };
            attached++;
          } else if (s.kind === 'run' && s.start > 1) {
            backups.push({ idx: i, prev: s });
            const nVal = s.start - 1;
            currentSets[i] = { ...s, start: nVal, len: s.len + 1, types: [JOKER_TYPE, ...s.types], points: s.points + nVal, jokers: s.jokers + 1 };
            attached++;
          }
        }
        if (attached === jRem) {
          evaluateSolution(usedRackCount, usedRackPts, usedRackJokers);
        }
        for (const b of backups) currentSets[b.idx] = b.prev;
        return;
      }

      evaluateSolution(usedRackCount, usedRackPts, usedRackJokers);
      return;
    }

    for (const s of bestCands) {
      if (Date.now() > deadline) return;
      if (!canUseSet(s)) continue;

      const deltaReq = [];
      const deltaOpt = [];
      let addRackCnt = 0;
      let addRackPts = 0;
      let addRackJokers = 0;

      for (const tp of s.types) {
        avail[tp]--;
        if (req[tp] > 0) {
          req[tp]--;
          deltaReq.push(tp);
        } else {
          opt[tp]--;
          deltaOpt.push(tp);
          addRackCnt++;
          if (tp === JOKER_TYPE) addRackJokers++;
          else addRackPts += (tp % 13) + 1;
        }
      }

      currentSets.push(s);
      dfs(usedRackCount + addRackCnt, usedRackPts + addRackPts, usedRackJokers + addRackJokers);
      currentSets.pop();

      for (const tp of deltaReq) { req[tp]++; avail[tp]++; }
      for (const tp of deltaOpt) { opt[tp]++; avail[tp]++; }

      if (best && best.isWin && best.usedRackJokers === 0) return;
    }
  }

  dfs(0, 0, 0);
  if (!best) return null;

  const activeBoardPools = Array.from({ length: 53 }, () => []);
  const rackPools = Array.from({ length: 53 }, () => []);
  for (const g of activeGroups) {
    for (const t of g.tiles) activeBoardPools[tileToType(t)].push(t);
  }
  for (const t of rackTiles) {
    if (!allowRackJoker && t.isJoker) continue;
    rackPools[tileToType(t)].push(t);
  }

  const concreteSets = [];
  const usedRackIds = new Set();

  for (const s of [...best.activeSets, ...best.pureSets]) {
    const tiles = [];
    for (const tp of s.types) {
      let obj = activeBoardPools[tp].pop();
      if (!obj) {
        obj = rackPools[tp].pop();
        if (!obj) return null;
        usedRackIds.add(obj.id);
      }
      tiles.push(obj);
    }
    if (!validateSet(tiles).valid) return null;
    concreteSets.push(tiles);
  }

  for (let i = 0; i < 53; i++) {
    if (activeBoardPools[i].length > 0) return null;
  }

  for (let i = 0; i < untouchedGroups.length; i++) {
    const ext = best.untouchedExtensions[i];
    const leftTiles = [];
    for (const tp of ext.left) {
      const obj = rackPools[tp].pop();
      if (!obj) return null;
      usedRackIds.add(obj.id);
      leftTiles.push(obj);
    }
    const rightTiles = [];
    for (const tp of ext.right) {
      const obj = rackPools[tp].pop();
      if (!obj) return null;
      usedRackIds.add(obj.id);
      rightTiles.push(obj);
    }
    const finalTiles = [...leftTiles, ...untouchedGroups[i].tiles, ...rightTiles];
    if (!validateSet(finalTiles).valid) return null;
    concreteSets.push(finalTiles);
  }

  if (usedRackIds.size === 0) return null;
  if (!best.isWin && usedRackIds.size > maxUseCount) return null;

  const nextBoard = placeConcreteSetsPreservingBoard(boardGroups, concreteSets);
  if (!nextBoard) return null;
  if (!getBoardGroups(nextBoard).every((g) => g.valid)) return null;

  return {
    nextBoard,
    usedRackIds,
    usedCount: usedRackIds.size,
    usedPoints: best.usedPoints,
    usedRackJokers: best.usedRackJokers,
    isWin: best.isWin,
    recombined: true,
    score: best.score,
  };
}

function solveRecombinationPro(boardGroups, rackTiles, allowRackJoker, options = {}) {
  const candidates = [];

  const fast = solveFastBaseline(boardGroups, rackTiles, allowRackJoker, options);
  if (fast) candidates.push(fast);

  if (boardGroups.length > 0 && !(fast && fast.isWin && fast.usedRackJokers === 0)) {
    const smallScope = solveRecombinationScope(boardGroups, rackTiles, allowRackJoker, 5, 35, options);
    if (smallScope) candidates.push(smallScope);

    if (boardGroups.length > 5 && !(smallScope && smallScope.isWin && smallScope.usedRackJokers === 0)) {
      const largeScope = solveRecombinationScope(boardGroups, rackTiles, allowRackJoker, 9, 55, options);
      if (largeScope) candidates.push(largeScope);
    }
  }

  if (candidates.length === 0) return null;
  candidates.sort((a, b) => b.score - a.score);
  return candidates[0];
}

function buildAnimatedMoveSteps(startBoard, targetBoard, usedRackIds) {
  const simBoard = cloneBoard(startBoard);
  const actions = [];

  const curPosById = new Map();
  for (let r = 0; r < GRID_ROWS; r++) {
    for (let c = 0; c < GRID_COLS; c++) {
      const t = simBoard[r][c];
      if (t) curPosById.set(t.id, { r, c, tile: t });
    }
  }

  const targetBoardPosById = new Map();
  const rackPlacements = [];
  for (let r = 0; r < GRID_ROWS; r++) {
    for (let c = 0; c < GRID_COLS; c++) {
      const t = targetBoard[r][c];
      if (!t) continue;
      if (usedRackIds.has(t.id)) {
        rackPlacements.push({ r, c, tile: t });
      } else {
        targetBoardPosById.set(t.id, { r, c, tile: t });
      }
    }
  }

  const maxSafety = Math.max(10, targetBoardPosById.size * 3);
  for (let iter = 0; iter < maxSafety; iter++) {
    const misplaced = [];
    for (const [id, cur] of curPosById.entries()) {
      const tgt = targetBoardPosById.get(id);
      if (tgt && (cur.r !== tgt.r || cur.c !== tgt.c)) {
        misplaced.push({ id, cur, tgt });
      }
    }
    if (misplaced.length === 0) break;

    const freeMove = misplaced.find((m) => !simBoard[m.tgt.r][m.tgt.c]);
    if (freeMove) {
      const { id, cur, tgt } = freeMove;
      simBoard[cur.r][cur.c] = null;
      simBoard[tgt.r][tgt.c] = cur.tile;
      curPosById.set(id, { r: tgt.r, c: tgt.c, tile: cur.tile });
      actions.push({ type: 'moveBoard', tile: cur.tile, fromR: cur.r, fromC: cur.c, toR: tgt.r, toC: tgt.c });
    } else {
      let emptyR = -1;
      let emptyC = -1;
      for (let r = 0; r < GRID_ROWS && emptyR === -1; r++) {
        for (let c = 0; c < GRID_COLS; c++) {
          if (!simBoard[r][c]) {
            emptyR = r;
            emptyC = c;
            break;
          }
        }
      }
      if (emptyR === -1) break;
      const m = misplaced[0];
      simBoard[m.cur.r][m.cur.c] = null;
      simBoard[emptyR][emptyC] = m.cur.tile;
      curPosById.set(m.id, { r: emptyR, c: emptyC, tile: m.cur.tile });
      actions.push({ type: 'moveBoard', tile: m.cur.tile, fromR: m.cur.r, fromC: m.cur.c, toR: emptyR, toC: emptyC });
    }
  }

  rackPlacements.sort((a, b) => (a.r !== b.r ? a.r - b.r : a.c - b.c));
  for (const p of rackPlacements) {
    actions.push({ type: 'placeRack', tile: p.tile, toR: p.r, toC: p.c });
  }

  return actions;
}

function animateAIMoveToTarget(room, ai, targetBoard, usedRackIds, onComplete) {
  const actions = buildAnimatedMoveSteps(room.board, targetBoard, usedRackIds);
  const totalSteps = actions.length;
  const stepDelay = totalSteps <= 4 ? 620 : totalSteps <= 8 ? 500 : 400;
  const startDelay = 375;
  const endPause = 1275;

  const highlightedIds = new Set();
  room.aiStepTimeouts = [];

  actions.forEach((act, idx) => {
    const tId = setTimeout(() => {
      if (room.phase !== 'playing' || room.players[room.currentPlayerIndex] !== ai) return;

      if (act.type === 'moveBoard') {
        room.board[act.fromR][act.fromC] = null;
        room.board[act.toR][act.toC] = act.tile;
      } else if (act.type === 'placeRack') {
        room.board[act.toR][act.toC] = act.tile;
        ai.rack = ai.rack.map((t) => (t && t.id === act.tile.id ? null : t));
      }

      if (room.turnDeadline) {
        room.timeLeft = Math.max(0, Math.ceil((room.turnDeadline - Date.now()) / 1000));
      }
      highlightedIds.add(act.tile.id);
      room.recentAITileIds = new Set(highlightedIds);
      broadcastRoom(room);
    }, startDelay + idx * stepDelay);
    room.aiStepTimeouts.push(tId);
  });

  const finishId = setTimeout(() => {
    room.aiStepTimeouts = [];
    if (room.phase !== 'playing' || room.players[room.currentPlayerIndex] !== ai) return;
    room.board = targetBoard;
    ai.rack = ai.rack.map((t) => (t && usedRackIds.has(t.id) ? null : t));
    onComplete();
  }, startDelay + totalSteps * stepDelay + endPause);
  room.aiStepTimeouts.push(finishId);
}

function getOpponentThreatInfo(room, ai) {
  let minOpponentTiles = Infinity;
  let anyOpponentMelded = false;
  for (const p of room.players) {
    if (p.sessionId === ai.sessionId) continue;
    const cnt = getRackTiles(p).length;
    if (cnt < minOpponentTiles) minOpponentTiles = cnt;
    if (p.hasMelded) anyOpponentMelded = true;
  }
  return {
    minOpponentTiles,
    anyOpponentMelded,
    poolCount: room.pool.length,
    isFinalRound: room.finalRoundTurnsLeft !== null,
  };
}

function executeAITurn(room) {
  const ai = room.players[room.currentPlayerIndex];
  if (!ai || room.phase !== 'playing') return;
  if (!ai.isAI && !ai.hasLeft && ai.connected) return;

  const actorLabel = ai.isAI ? ai.name : `${ai.name}(🤖 AI대리)`;
  const rackTiles = getRackTiles(ai);
  const threat = getOpponentThreatInfo(room, ai);
  const hasRackJoker = rackTiles.some((t) => t.isJoker);
  const isCriticalEmergency = threat.minOpponentTiles <= 3 || threat.poolCount <= 6 || threat.isFinalRound;

  if (!ai.hasMelded) {
    let meld = solveInitialMeldInternal(rackTiles, false, 45);

    if ((!meld || !meld.isWin) && hasRackJoker) {
      const meldWithJoker = solveInitialMeldInternal(rackTiles, true, 45);
      if (meldWithJoker) {
        if (meldWithJoker.isWin) {
          meld = meldWithJoker;
        } else if (!meld && isCriticalEmergency) {
          meld = meldWithJoker;
        }
      }
    }

    if (meld && meld.sets.length > 0) {
      const remainingAfter = rackTiles.length - meld.tilesUsed;
      const isPressured =
        threat.minOpponentTiles <= 4 ||
        threat.isFinalRound ||
        threat.poolCount <= 8 ||
        rackTiles.length >= 16 ||
        remainingAfter <= 3;
      const shouldPlayMeld = meld.isWin || isPressured || Math.random() < 0.10;

      if (shouldPlayMeld) {
        const simBoard = cloneBoard(room.board);
        const placedIds = new Set();
        let ok = true;

        for (const tiles of meld.sets) {
          const spot = findEmptySpotOnBoard(simBoard, tiles.length);
          if (!spot) {
            ok = false;
            break;
          }
          for (let i = 0; i < tiles.length; i++) {
            simBoard[spot.row][spot.col + i] = tiles[i];
            placedIds.add(tiles[i].id);
          }
        }

        if (ok && placedIds.size > 0) {
          const nextRack = ai.rack.map((t) => (t && placedIds.has(t.id) ? null : t));
          const verified = verifyBoardAndRackMove(room, ai, simBoard, nextRack);
          if (verified) {
            ai.holdTurns = 0;
            animateAIMoveToTarget(room, ai, verified.board, placedIds, () => {
              ai.hasMelded = true;
              room.consecutivePasses = 0;
              if (getRackTiles(ai).length === 0) {
                triggerGameOver(room, ai, `${actorLabel} 승리!`);
                return;
              }
              advanceToNextPlayer(room, { msg: `${actorLabel}님이 ${meld.points}점으로 첫 등록했습니다! 🧠`, tone: 'success' });
            });
            return;
          }
        }
      } else {
        ai.holdTurns = (ai.holdTurns || 0) + 1;
      }
    }
  } else {
    const boardGroups = getBoardGroups(room.board);

    let chosenMove = solveRecombinationPro(boardGroups, rackTiles, false);
    if ((!chosenMove || !chosenMove.isWin) && hasRackJoker) {
      const winWithJoker = solveRecombinationPro(boardGroups, rackTiles, true);
      if (winWithJoker && winWithJoker.isWin) {
        chosenMove = winWithJoker;
      } else if (
        isCriticalEmergency &&
        winWithJoker &&
        (!chosenMove || winWithJoker.usedCount >= chosenMove.usedCount + 2 || threat.isFinalRound)
      ) {
        chosenMove = winWithJoker;
      }
    }

    let finalPlay = null;

    if (chosenMove && chosenMove.isWin) {
      finalPlay = chosenMove;
    } else if (isCriticalEmergency) {
      finalPlay = chosenMove;
    } else {
      const paceMove = solveRecombinationPro(boardGroups, rackTiles, false, {
        allowPureRackSets: false,
        maxUseCount: 2,
      });
      const smallMove = paceMove || solveRecombinationPro(boardGroups, rackTiles, false, {
        allowPureRackSets: rackTiles.length <= 4,
        maxUseCount: 2,
      });

      if (rackTiles.length <= 7) {
        if (chosenMove && rackTiles.length - chosenMove.usedCount <= 1) {
          finalPlay = chosenMove;
        } else if (smallMove) {
          const paceProb = threat.minOpponentTiles <= 5 ? 0.45 : 0.15;
          if (Math.random() < paceProb) {
            finalPlay = smallMove;
          }
        } else if (chosenMove && threat.minOpponentTiles <= 5 && chosenMove.usedCount <= 3) {
          finalPlay = chosenMove;
        }
      } else if (rackTiles.length >= 15) {
        finalPlay = smallMove || chosenMove;
      } else {
        if (Math.random() < 0.10) {
          finalPlay = smallMove || (chosenMove && chosenMove.usedCount <= 3 ? chosenMove : null);
        }
      }
    }

    if (finalPlay && finalPlay.usedRackIds.size > 0) {
      const nextRack = ai.rack.map((t) => (t && finalPlay.usedRackIds.has(t.id) ? null : t));
      const verified = verifyBoardAndRackMove(room, ai, finalPlay.nextBoard, nextRack);
      if (verified) {
        ai.holdTurns = 0;
        const count = finalPlay.usedRackIds.size;
        const recombined = finalPlay.recombined;

        animateAIMoveToTarget(room, ai, verified.board, finalPlay.usedRackIds, () => {
          room.consecutivePasses = 0;
          if (getRackTiles(ai).length === 0) {
            triggerGameOver(room, ai, `${actorLabel} 승리!`);
            return;
          }
          const msg = recombined
            ? `${actorLabel}님이 바닥 패를 재조합해 타일 ${count}개를 내려놓았습니다! 🧠`
            : `${actorLabel}님이 타일 ${count}개를 내려놓았습니다.`;
          advanceToNextPlayer(room, { msg, tone: 'info' });
        });
        return;
      }
    } else {
      ai.holdTurns = (ai.holdTurns || 0) + 1;
    }
  }

  if (room.pool.length > 0) {
    drawTileFromPool(room, ai);
    room.recentAITileIds = new Set();
    room.consecutivePasses++;
    advanceToNextPlayer(room, { msg: `${actorLabel}님이 타일 1장을 뽑았습니다.`, tone: 'info' });
  } else {
    room.recentAITileIds = new Set();
    room.consecutivePasses++;
    advanceToNextPlayer(room, { msg: `${actorLabel}님이 패스했습니다.`, tone: 'info' });
  }
}

// ==================== ANTI-CHEAT CONSERVATION CHECKS ====================
function verifyRackOrderOnly(oldRack, newRack) {
  if (!Array.isArray(newRack) || newRack.length < 20 || newRack.length > 120) return null;
  const oldMap = new Map();
  for (const t of oldRack) {
    if (t) oldMap.set(t.id, t);
  }
  const seen = new Set();
  const sanitized = newRack.map((t) => {
    if (!t) return null;
    if (!oldMap.has(t.id) || seen.has(t.id)) return undefined;
    seen.add(t.id);
    return oldMap.get(t.id);
  });
  if (sanitized.includes(undefined) || seen.size !== oldMap.size) return null;
  return sanitized;
}

function verifyBoardAndRackMove(room, player, newBoard, newRack) {
  if (!Array.isArray(newBoard) || newBoard.length !== GRID_ROWS) return null;
  if (!Array.isArray(newRack) || newRack.length < 20 || newRack.length > 120) return null;

  const allowedMap = new Map();
  for (let r = 0; r < GRID_ROWS; r++) {
    for (let c = 0; c < GRID_COLS; c++) {
      if (room.board[r][c]) allowedMap.set(room.board[r][c].id, room.board[r][c]);
    }
  }
  for (const t of player.rack) {
    if (t) allowedMap.set(t.id, t);
  }

  const seen = new Set();
  const cleanBoard = [];
  for (let r = 0; r < GRID_ROWS; r++) {
    if (!Array.isArray(newBoard[r]) || newBoard[r].length !== GRID_COLS) return null;
    const row = [];
    for (let c = 0; c < GRID_COLS; c++) {
      const cell = newBoard[r][c];
      if (!cell) {
        row.push(null);
      } else {
        if (!allowedMap.has(cell.id) || seen.has(cell.id)) return null;
        seen.add(cell.id);
        row.push(allowedMap.get(cell.id));
      }
    }
    cleanBoard.push(row);
  }

  const cleanRack = [];
  for (const cell of newRack) {
    if (!cell) {
      cleanRack.push(null);
    } else {
      if (!allowedMap.has(cell.id) || seen.has(cell.id)) return null;
      if (!room.playedFromRackIds.has(cell.id)) return null;
      seen.add(cell.id);
      cleanRack.push(allowedMap.get(cell.id));
    }
  }

  if (seen.size !== allowedMap.size) return null;
  return { board: cleanBoard, rack: cleanRack };
}

// ==================== SOCKET.IO HANDLERS ====================
function hasAnyConnectedHuman(room) {
  return (
    room.players.some((p) => !p.isAI && p.connected) ||
    (room.spectators || []).some((s) => s.connected)
  );
}

function cleanupRoomIfEmpty(code) {
  const room = rooms.get(code);
  if (!room) return;
  if (!hasAnyConnectedHuman(room)) {
    if (room.cleanupTimeout) clearTimeout(room.cleanupTimeout);
    room.cleanupTimeout = setTimeout(() => {
      const r = rooms.get(code);
      if (r && !hasAnyConnectedHuman(r)) {
        clearRoomTimers(r);
        rooms.delete(code);
        pushLobbySystemMessage(`⛔ 게임방 [${code}]이 종료되었습니다.`);
        broadcastLobbyUpdate();
      }
    }, 1000 * 60 * 10);
  }
}

function leaveCurrentRoom(socket) {
  const code = socket.data.roomCode;
  const sid = socket.data.sessionId;
  if (!code) return;
  socket.leave(code);
  socket.data.roomCode = null;

  const room = rooms.get(code);
  if (!room) return;

  const specIdx = (room.spectators || []).findIndex((s) => s.sessionId === sid);
  if (specIdx !== -1) {
    const spec = room.spectators[specIdx];
    room.spectators.splice(specIdx, 1);
    broadcastRoom(room, { msg: `👀 ${spec.name}님이 관전을 종료했습니다.`, tone: 'info' });
    broadcastLobbyUpdate();
    cleanupRoomIfEmpty(code);
    return;
  }

  if (room.phase === 'waiting') {
    room.players = room.players.filter((p) => p.sessionId !== sid);
    if (room.players.length === 0) {
      clearRoomTimers(room);
      rooms.delete(code);
      pushLobbySystemMessage(`⛔ 게임방 [${code}]이 종료되었습니다.`);
      broadcastLobbyUpdate();
      return;
    }
    if (room.hostSessionId === sid) {
      room.hostSessionId = room.players[0].sessionId;
    }
    broadcastRoom(room);
    broadcastLobbyUpdate();
    return;
  }

  const p = room.players.find((x) => x.sessionId === sid);
  if (p) {
    p.connected = false;
    p.socketId = null;
    p.hasLeft = true;

    if (room.hostSessionId === sid) {
      const nextHost = room.players.find((x) => !x.isAI && x.connected && x.sessionId !== sid);
      if (nextHost) {
        room.hostSessionId = nextHost.sessionId;
      }
    }

    if (!hasAnyConnectedHuman(room)) {
      clearRoomTimers(room);
      cleanupRoomIfEmpty(code);
      broadcastLobbyUpdate();
      return;
    }

    if (room.phase === 'playing' && room.players[room.currentPlayerIndex]?.sessionId === sid) {
      if (room.turnSnapshot) {
        room.board = cloneBoard(room.turnSnapshot.board);
        p.rack = cloneRack(room.turnSnapshot.rack);
      }
      clearRoomTimers(room);
      broadcastRoom(room, { msg: `${p.name}님이 방을 떠나 🤖 컴퓨터가 이어서 플레이합니다.`, tone: 'info' });
      room.aiTimeout = setTimeout(() => {
        try {
          if (room.phase === 'playing' && room.players[room.currentPlayerIndex] === p) {
            executeAITurn(room);
          }
        } catch (err) {
          console.error('[LeftPlayerAIError]', err);
        }
      }, 900);
    } else {
      broadcastRoom(room, { msg: `${p.name}님이 방을 떠났습니다. (차례 시 🤖 컴퓨터가 이어서 플레이합니다)`, tone: 'info' });
    }
    broadcastLobbyUpdate();
  }
}

io.on('connection', (socket) => {
  socket.on('lobby:enter', ({ name, sessionId } = {}, cb = () => {}) => {
    const cleanName = String(name || '플레이어').trim().slice(0, 14) || '플레이어';
    const sid = String(sessionId || socket.id);
    const prev = lobbyUsers.get(socket.id);

    socket.data.playerName = cleanName;
    socket.data.sessionId = sid;
    socket.join('lobby');
    lobbyUsers.set(socket.id, { sessionId: sid, name: cleanName, socketId: socket.id });

    if (!prev) {
      pushLobbySystemMessage(`${cleanName}님이 루미큐브 클럽에 입장했습니다.`);
    } else if (prev.name !== cleanName) {
      pushLobbySystemMessage(`${prev.name}님이 닉네임을 ${cleanName}(으)로 변경했습니다.`);
    }

    cb({
      ok: true,
      name: cleanName,
      messages: lobbyMessages,
      users: getLobbyUsersList(),
      rooms: getPublicRoomsList(),
    });
    broadcastLobbyUpdate();
  });

  socket.on('lobby:chat', ({ text } = {}, cb = () => {}) => {
    const cleanText = String(text || '').trim().slice(0, 200);
    if (!cleanText) return cb({ error: '메시지를 입력하세요.' });

    const senderName = socket.data.playerName || '플레이어';
    const sid = socket.data.sessionId || socket.id;
    pushLobbyMessage({
      id: `msg-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      type: 'chat',
      senderName,
      sessionId: sid,
      text: cleanText,
      roomCode: null,
      timestamp: Date.now(),
    });
    cb({ ok: true });
  });

  socket.on('lobby:getRooms', (_payload, cb = () => {}) => {
    cb({
      ok: true,
      users: getLobbyUsersList(),
      rooms: getPublicRoomsList(),
    });
  });

  socket.on('room:create', ({ name, maxPlayers, sessionId }, cb = () => {}) => {
    const cleanName = String(name || socket.data.playerName || '플레이어').trim().slice(0, 14) || '플레이어';
    const maxP = Math.max(2, Math.min(4, parseInt(maxPlayers, 10) || 4));
    const sid = String(sessionId || socket.id);

    socket.data.sessionId = sid;
    socket.data.playerName = cleanName;
    if (socket.data.roomCode) {
      leaveCurrentRoom(socket);
    }

    const code = generateRoomCode();

    const room = {
      code,
      createdAt: Date.now(),
      phase: 'waiting',
      maxPlayers: maxP,
      aiDifficulty: 'pro',
      gameMode: 'practice',
      hostSessionId: sid,
      players: [
        {
          sessionId: sid,
          socketId: socket.id,
          name: cleanName,
          isAI: false,
          connected: true,
          hasLeft: false,
          hasMelded: false,
          holdTurns: 0,
          rack: [],
        },
      ],
      spectators: [],
      pool: [],
      board: createEmptyBoard(),
      currentPlayerIndex: 0,
      turnSnapshot: null,
      playedFromRackIds: new Set(),
      recentAITileIds: new Set(),
      consecutivePasses: 0,
      finalRoundJustTriggered: false,
      finalRoundTurnsLeft: null,
      finalRoundTriggerName: null,
      finalRoundTriggerSessionId: null,
      timeLeft: TURN_SECONDS,
      timerInterval: null,
      aiTimeout: null,
      aiStepTimeouts: [],
      cleanupTimeout: null,
      messages: [],
      gameOverData: null,
      setScoreHistory: [],
      rotationState: null,
      lastPlayerSessionIds: [],
      lastWinnerSessionId: null,
    };

    rooms.set(code, room);
    socket.data.roomCode = code;
    socket.join('lobby');
    socket.join(code);

    cb({ ok: true, code });
    broadcastRoom(room);
    pushLobbySystemMessage(`${cleanName}님이 새 게임방 [${code}] (${maxP}인)을 만들었습니다!`, code);
    broadcastLobbyUpdate();
  });

  socket.on('room:join', ({ code, name, sessionId }, cb = () => {}) => {
    const cleanCode = String(code || '').replace(/\D/g, '').slice(0, 4);
    const room = rooms.get(cleanCode);
    if (!room) return cb({ error: '존재하지 않는 4자리 방 코드입니다.' });

    const cleanName = String(name || socket.data.playerName || '플레이어').trim().slice(0, 14) || '플레이어';
    const sid = String(sessionId || socket.id);

    let existing = room.players.find((p) => p.sessionId === sid);
    if (!existing && room.phase !== 'waiting') {
      const byName = room.players.find(
        (p) => !p.isAI && (p.hasLeft || !p.connected) && p.name === cleanName
      );
      if (byName) {
        const oldSid = byName.sessionId;
        byName.sessionId = sid;
        if (room.hostSessionId === oldSid) room.hostSessionId = sid;
        if (room.finalRoundTriggerSessionId === oldSid) room.finalRoundTriggerSessionId = sid;
        if (room.lastWinnerSessionId === oldSid) room.lastWinnerSessionId = sid;
        if (room.rotationState && Array.isArray(room.rotationState.baseOrder)) {
          room.rotationState.baseOrder = room.rotationState.baseOrder.map((id) => (id === oldSid ? sid : id));
        }
        if (Array.isArray(room.lastPlayerSessionIds)) {
          room.lastPlayerSessionIds = room.lastPlayerSessionIds.map((id) => (id === oldSid ? sid : id));
        }
        if (Array.isArray(room.setScoreHistory)) {
          for (const entry of room.setScoreHistory) {
            if (entry.winnerSessionId === oldSid) entry.winnerSessionId = sid;
            if (entry.scoresBySessionId && Object.prototype.hasOwnProperty.call(entry.scoresBySessionId, oldSid)) {
              entry.scoresBySessionId[sid] = entry.scoresBySessionId[oldSid];
              delete entry.scoresBySessionId[oldSid];
            }
          }
        }
        existing = byName;
      }
    }

    if (!existing && room.phase === 'waiting' && room.players.length >= room.maxPlayers) {
      return cb({ error: '방 정원이 가득 찼습니다.' });
    }

    socket.data.sessionId = sid;
    socket.data.playerName = cleanName;
    if (socket.data.roomCode && socket.data.roomCode !== cleanCode) {
      leaveCurrentRoom(socket);
    }

    if (existing) {
      const wasAway = existing.hasLeft || !existing.connected;
      existing.socketId = socket.id;
      existing.connected = true;
      existing.hasLeft = false;
      if (cleanName) existing.name = cleanName;
      if (Array.isArray(room.spectators)) {
        room.spectators = room.spectators.filter((s) => s.sessionId !== sid);
      }
      if (!room.players.some((p) => !p.isAI && p.connected && p.sessionId === room.hostSessionId)) {
        room.hostSessionId = sid;
      }
      if (room.cleanupTimeout) {
        clearTimeout(room.cleanupTimeout);
        room.cleanupTimeout = null;
      }
      socket.data.roomCode = cleanCode;
      socket.join('lobby');
      socket.join(cleanCode);

      if (room.phase === 'playing') {
        const curr = room.players[room.currentPlayerIndex];
        const aiStepping = Array.isArray(room.aiStepTimeouts) && room.aiStepTimeouts.length > 0;
        if (curr && curr.sessionId === sid && !aiStepping) {
          if (room.aiTimeout) {
            clearTimeout(room.aiTimeout);
            room.aiTimeout = null;
          }
          if (!room.timerInterval) {
            startTurn(room);
          } else {
            io.to(socket.id).emit('game:yourTurn', { timeLeft: room.timeLeft });
          }
        } else if (!room.timerInterval && !aiStepping) {
          startTurn(room);
        }
      }

      cb({ ok: true, code: cleanCode, reconnected: true, isSpectator: false });
      broadcastRoom(room, {
        msg: wasAway ? `${existing.name}님이 돌아와 자신의 게임을 이어서 진행합니다!` : `${existing.name}님이 다시 접속했습니다.`,
        tone: 'success',
      });
      broadcastLobbyUpdate();
      return;
    }

    if (room.phase !== 'waiting') {
      if (!Array.isArray(room.spectators)) room.spectators = [];
      const existingSpec = room.spectators.find((s) => s.sessionId === sid);
      if (existingSpec) {
        existingSpec.socketId = socket.id;
        existingSpec.connected = true;
        existingSpec.name = cleanName;
      } else {
        room.spectators.push({
          sessionId: sid,
          socketId: socket.id,
          name: cleanName,
          connected: true,
        });
      }

      if (room.cleanupTimeout) {
        clearTimeout(room.cleanupTimeout);
        room.cleanupTimeout = null;
      }
      socket.data.roomCode = cleanCode;
      socket.join('lobby');
      socket.join(cleanCode);

      cb({ ok: true, code: cleanCode, isSpectator: true });
      broadcastRoom(room, { msg: `👀 ${cleanName}님이 관전자로 입장했습니다.`, tone: 'info' });
      broadcastLobbyUpdate();
      return;
    }

    room.players.push({
      sessionId: sid,
      socketId: socket.id,
      name: cleanName,
      isAI: false,
      connected: true,
      hasLeft: false,
      hasMelded: false,
      holdTurns: 0,
      rack: [],
    });

    if (room.cleanupTimeout) {
      clearTimeout(room.cleanupTimeout);
      room.cleanupTimeout = null;
    }
    socket.data.roomCode = cleanCode;
    socket.join('lobby');
    socket.join(cleanCode);

    cb({ ok: true, code: cleanCode, isSpectator: false });
    broadcastRoom(room, { msg: `${cleanName}님이 입장했습니다!`, tone: 'success' });
    broadcastLobbyUpdate();
  });

  socket.on('room:setMode', ({ gameMode } = {}, cb = () => {}) => {
    const code = socket.data.roomCode;
    const sid = socket.data.sessionId;
    const room = rooms.get(code);
    if (!room) return cb({ error: '방을 찾을 수 없습니다.' });
    if (room.hostSessionId !== sid) return cb({ error: '방장만 게임 모드를 변경할 수 있습니다.' });
    if (room.phase !== 'waiting') return cb({ error: '대기실에서만 모드를 변경할 수 있습니다.' });

    room.gameMode = gameMode === 'tournament' ? 'tournament' : 'practice';
    cb({ ok: true, gameMode: room.gameMode });
    broadcastRoom(room);
  });

  socket.on('room:start', ({ fillWithAI = false, gameMode } = {}, cb = () => {}) => {
    const code = socket.data.roomCode;
    const sid = socket.data.sessionId;
    const room = rooms.get(code);
    if (!room) return cb({ error: '방을 찾을 수 없습니다.' });
    if (room.hostSessionId !== sid) return cb({ error: '방장만 게임을 시작할 수 있습니다.' });

    const mode = gameMode === 'tournament'
      ? 'tournament'
      : (gameMode === 'practice' ? 'practice' : (room.gameMode || 'practice'));
    const res = startGameInRoom(room, Boolean(fillWithAI), false, mode);
    if (res.error) return cb(res);
    cb({ ok: true });
    broadcastLobbyUpdate();
  });

  socket.on('room:close', (_payload, cb = () => {}) => {
    const code = socket.data.roomCode;
    const sid = socket.data.sessionId;
    const room = rooms.get(code);
    if (!room) return cb({ error: '방을 찾을 수 없습니다.' });
    if (room.hostSessionId !== sid) return cb({ error: '방 개설자만 방을 종료할 수 있습니다.' });

    closeRoomCompletely(room, '방 개설자가 방을 종료했습니다.');
    cb({ ok: true });
  });

  socket.on('room:resync', ({ code, sessionId } = {}, cb = () => {}) => {
    const targetCode = String(code || socket.data.roomCode || '').replace(/\D/g, '').slice(0, 4);
    const sid = String(sessionId || socket.data.sessionId || '');
    const room = rooms.get(targetCode);
    if (!room) return cb({ error: '방을 찾을 수 없습니다.' });

    const player = room.players.find((p) => p.sessionId === sid);
    const spectator = !player ? (room.spectators || []).find((s) => s.sessionId === sid) : null;
    if (!player && !spectator) return cb({ error: '방 참가자가 아닙니다.' });

    if (player) {
      player.socketId = socket.id;
      player.connected = true;
      player.hasLeft = false;
    } else if (spectator) {
      spectator.socketId = socket.id;
      spectator.connected = true;
    }

    socket.data.roomCode = targetCode;
    socket.data.sessionId = sid;
    socket.join('lobby');
    socket.join(targetCode);

    if (room.cleanupTimeout) {
      clearTimeout(room.cleanupTimeout);
      room.cleanupTimeout = null;
    }

    const aiStepping = Array.isArray(room.aiStepTimeouts) && room.aiStepTimeouts.length > 0;
    if (room.phase === 'playing' && !room.timerInterval && !aiStepping) {
      startTurn(room);
    } else if (room.phase === 'playing' && room.turnDeadline) {
      room.timeLeft = Math.max(0, Math.ceil((room.turnDeadline - Date.now()) / 1000));
    }

    socket.emit('room:state', buildRoomPayloadFor(room, sid));
    socket.emit('game:timer', {
      timeLeft: room.timeLeft,
      currentPlayerIndex: room.currentPlayerIndex,
    });
    cb({ ok: true });
  });

  socket.on('game:syncRack', ({ rack }) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || room.phase !== 'playing') return;
    const player = room.players.find((p) => p.sessionId === socket.data.sessionId);
    if (!player) return;

    const verified = verifyRackOrderOnly(player.rack, rack);
    if (verified) {
      player.rack = verified;
    }
  });

  socket.on('game:syncMove', ({ board, rack }, cb = () => {}) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || room.phase !== 'playing') return cb({ error: '게임 진행 중이 아닙니다.' });

    const curr = room.players[room.currentPlayerIndex];
    if (!curr || curr.sessionId !== socket.data.sessionId) {
      return cb({ error: '내 차례가 아닙니다.' });
    }

    const verified = verifyBoardAndRackMove(room, curr, board, rack);
    if (!verified) {
      socket.emit('room:state', buildRoomPayloadFor(room, curr.sessionId));
      return cb({ error: '유효하지 않은 이동입니다.' });
    }

    room.board = verified.board;
    curr.rack = verified.rack;
    cb({ ok: true });
    io.to(room.code).emit('game:remoteDrag', { active: false });
    broadcastRoom(room);
  });

  socket.on('game:dragPreview', (payload = {}) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || room.phase !== 'playing') return;
    const curr = room.players[room.currentPlayerIndex];
    if (!curr || curr.sessionId !== socket.data.sessionId) return;

    if (!payload.active) {
      socket.to(room.code).emit('game:remoteDrag', { active: false });
      return;
    }

    const row = Number(payload.row);
    const col = Number(payload.col);
    if (!Number.isFinite(row) || !Number.isFinite(col)) return;
    const tiles = Array.isArray(payload.tiles) ? payload.tiles.slice(0, 13) : [];
    if (tiles.length === 0) return;

    socket.to(room.code).emit('game:remoteDrag', {
      active: true,
      playerName: curr.name,
      row: Math.max(0, Math.min(GRID_ROWS - 1, Math.round(row))),
      col: Math.max(0, Math.min(GRID_COLS - 1, Math.round(col))),
      tiles,
    });
  });

  socket.on('room:chat', ({ text } = {}, cb = () => {}) => {
    const code = socket.data.roomCode;
    const room = rooms.get(code);
    if (!room) return cb({ error: '참여 중인 방이 없습니다.' });

    const cleanText = String(text || '').trim().slice(0, 200);
    if (!cleanText) return cb({ error: '메시지를 입력하세요.' });

    const sid = socket.data.sessionId || socket.id;
    const player = room.players.find((p) => p.sessionId === sid);
    const spectator = !player ? (room.spectators || []).find((s) => s.sessionId === sid) : null;
    const senderName = (player && player.name) || (spectator && spectator.name) || socket.data.playerName || '플레이어';

    const entry = {
      id: `rmsg-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      senderName,
      sessionId: sid,
      isSpectator: !player && Boolean(spectator),
      text: cleanText,
      timestamp: Date.now(),
    };

    if (!Array.isArray(room.messages)) room.messages = [];
    room.messages.push(entry);
    if (room.messages.length > 60) {
      room.messages.splice(0, room.messages.length - 60);
    }

    io.to(room.code).emit('room:chatMessage', entry);
    cb({ ok: true });
  });

  socket.on('game:endTurn', (_payload, cb = () => {}) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || room.phase !== 'playing') return cb({ error: '게임 진행 중이 아닙니다.' });

    const curr = room.players[room.currentPlayerIndex];
    if (!curr || curr.sessionId !== socket.data.sessionId) {
      return cb({ error: '내 차례가 아닙니다.' });
    }

    const evalRes = evaluateTurnState(room);
    if (evalRes.playedCount === 0) {
      if (!evalRes.allValid) {
        cb({ error: '바닥에 미완성 세트가 있습니다. 유효하게 맞춘 뒤 뽑아주세요.' });
        return;
      }
      if (room.pool.length > 0) {
        drawTileFromPool(room, curr);
        room.consecutivePasses++;
        cb({ ok: true, action: 'draw' });
        advanceToNextPlayer(room, { msg: `${curr.name}님이 타일 1장을 뽑았습니다.`, tone: 'info' });
      } else {
        room.consecutivePasses++;
        cb({ ok: true, action: 'pass' });
        advanceToNextPlayer(room, { msg: `${curr.name}님이 패스했습니다.`, tone: 'info' });
      }
      return;
    }

    if (evalRes.canConfirm) {
      cb({ ok: true, action: 'confirm' });
      confirmTurnSuccess(room);
      return;
    }

    cb({ error: evalRes.reason });
  });

  socket.on('game:playAgain', (_payload, cb = () => {}) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room) return cb({ error: '방을 찾을 수 없습니다.' });
    if (room.hostSessionId !== socket.data.sessionId) return cb({ error: '방장만 다시 시작할 수 있습니다.' });
    if (room.phase !== 'gameover') return cb({ error: '게임 종료 후에만 다시 시작할 수 있습니다.' });

    const hadAI = room.players.some((p) => p.isAI);
    const res = startGameInRoom(room, hadAI, true, room.gameMode || 'practice');
    if (res.error) return cb(res);
    cb({ ok: true });
    broadcastLobbyUpdate();
  });

  socket.on('room:leave', () => {
    leaveCurrentRoom(socket);
  });

  socket.on('disconnect', () => {
    const wasInLobby = lobbyUsers.delete(socket.id);
    if (wasInLobby) broadcastLobbyUpdate();

    const code = socket.data.roomCode;
    const sid = socket.data.sessionId;
    if (!code) return;
    const room = rooms.get(code);
    if (!room) return;

    const specIdx = (room.spectators || []).findIndex((s) => s.sessionId === sid);
    if (specIdx !== -1) {
      room.spectators.splice(specIdx, 1);
      broadcastRoom(room);
      broadcastLobbyUpdate();
      cleanupRoomIfEmpty(code);
      return;
    }

    const p = room.players.find((x) => x.sessionId === sid);
    if (p) {
      p.connected = false;
      p.socketId = null;
      if (room.phase === 'waiting') {
        room.players = room.players.filter((x) => x.sessionId !== sid);
        if (room.players.length === 0) {
          clearRoomTimers(room);
          rooms.delete(code);
          pushLobbySystemMessage(`⛔ 게임방 [${code}]이 종료되었습니다.`);
          broadcastLobbyUpdate();
          return;
        }
        if (room.hostSessionId === sid) {
          room.hostSessionId = room.players[0].sessionId;
        }
      } else {
        if (!hasAnyConnectedHuman(room)) {
          clearRoomTimers(room);
          cleanupRoomIfEmpty(code);
          broadcastLobbyUpdate();
          return;
        }
        if (
          room.phase === 'playing' &&
          room.players[room.currentPlayerIndex]?.sessionId === sid &&
          !room.aiTimeout &&
          (!room.aiStepTimeouts || room.aiStepTimeouts.length === 0)
        ) {
          room.aiTimeout = setTimeout(() => {
            try {
              if (room.phase === 'playing' && room.players[room.currentPlayerIndex] === p && !p.connected) {
                if (room.turnSnapshot) {
                  room.board = cloneBoard(room.turnSnapshot.board);
                  p.rack = cloneRack(room.turnSnapshot.rack);
                }
                executeAITurn(room);
              }
            } catch (err) {
              console.error('[DisconnectAIError]', err);
            }
          }, 3000);
        }
      }
      io.to(room.code).emit('game:remoteDrag', { active: false });
      broadcastRoom(room);
      broadcastLobbyUpdate();
      cleanupRoomIfEmpty(code);
    }
  });
});

server.listen(PORT, () => {
  console.log(`The Original Rummikub Multiplayer Server listening on port ${PORT}`);
});

2. public/index.html 수정 부분 (5곳)

① #waitingModal 안의 #hostStartControls 내부에 모드 선택 UI 추가

<div id="hostStartControls" class="hidden space-y-2"> 바로 아래에 아래 블록을 넣으세요.

        <div id="hostStartControls" class="hidden space-y-2">
          <div class="p-2.5 rounded-xl bg-blue-950/75 border border-blue-700/60 space-y-1.5">
            <div class="text-[11px] font-extrabold text-blue-200 flex items-center justify-between">
              <span>게임 진행 방식</span>
              <span id="gameModeDesc" class="text-[10px] text-amber-300 font-bold">매 세트 무작위 순서</span>
            </div>
            <div class="grid grid-cols-2 gap-2" id="gameModeSelector">
              <button type="button" data-mode="practice" class="mode-opt py-2 rounded-lg font-extrabold text-xs border transition bg-amber-400 border-amber-200 text-slate-950 shadow-lg">연습모드</button>
              <button type="button" data-mode="tournament" class="mode-opt py-2 rounded-lg font-extrabold text-xs border transition bg-blue-950/80 border-blue-700 text-blue-200 hover:bg-blue-900">대회모드 (4세트)</button>
            </div>
          </div>
          <button id="btnStartRoom" ...>현재 인원으로 시작하기</button>

② state 객체에 gameMode 및 currentSetNumber 추가

    const state = {
      code: null, phase: 'lobby', maxPlayers: 4, gameMode: 'practice', currentSetNumber: 1, rotationInfo: null, hostSessionId: null, players: [], myPlayerIndex: -1,

③ renderPoolAndStatus() 안의 rotationBadge 처리 교체

      if (state.phase === 'playing' || state.phase === 'gameover') {
        if (state.gameMode === 'tournament') {
          if (state.rotationInfo) {
            rotationBadge.textContent = state.rotationInfo.cycle > 1
              ? `🏆 대회 ${state.rotationInfo.cycle}회차 ${state.rotationInfo.gameInCycle}/4세트`
              : `🏆 대회 ${state.rotationInfo.gameInCycle}/4세트`;
          } else {
            rotationBadge.textContent = `🏆 대회 ${state.currentSetNumber || 1}세트`;
          }
        } else {
          rotationBadge.textContent = `🎲 연습 ${state.currentSetNumber || 1}세트`;
        }
        rotationBadge.classList.remove('hidden');
      } else {
        rotationBadge.classList.add('hidden');
      }

④ renderWaitingRoom() 및 applyServerRoomState() 수정

renderWaitingRoom() 맨 아래에 아래 코드를 추가합니다.

      const isTournament = state.gameMode === 'tournament';
      document.querySelectorAll('.mode-opt').forEach((b) => {
        const active = b.dataset.mode === state.gameMode;
        b.className = active
          ? 'mode-opt py-2 rounded-lg font-extrabold text-xs border transition bg-amber-400 border-amber-200 text-slate-950 shadow-lg'
          : 'mode-opt py-2 rounded-lg font-extrabold text-xs border transition bg-blue-950/80 border-blue-700 text-blue-200 hover:bg-blue-900';
      });
      const modeDesc = document.getElementById('gameModeDesc');
      if (modeDesc) modeDesc.textContent = isTournament ? '4세트 로테이션 · 승자 선' : '매 세트 무작위 순서';
      guestWaitMsg.textContent = `방장이 게임을 시작할 때까지 기다려 주세요... (진행 방식: ${isTournament ? '대회모드 · 4세트' : '연습모드'})`;

applyServerRoomState(payload) 안에 아래 두 줄을 추가합니다.

      state.gameMode = payload.gameMode || 'practice';
      state.currentSetNumber = payload.currentSetNumber || 1;

그리고 renderGameOver(data)의 nextOrderPreview 렌더링 부분을 아래처럼 수정합니다.

      if (data.nextOrderPreview) {
        const nextBox = document.createElement('div');
        nextBox.className = 'rounded-xl bg-sky-950/65 border border-sky-400/45 px-3 py-2 text-[11px] font-bold text-sky-100 text-center';
        if (data.nextOrderPreview.isPractice) {
          nextBox.textContent = `🎲 [연습모드] 다음 ${data.nextOrderPreview.nextSet}세트도 매 판 무작위로 순서를 정합니다.`;
        } else if (data.nextOrderPreview.isReshuffle) {
          nextBox.textContent = `🎲 [대회모드] 4세트 완료! 다음 ${data.nextOrderPreview.cycle}회차 1세트는 기본 순서를 다시 추첨해 새로 집계합니다.`;
        } else {
          const orderText = data.nextOrderPreview.names.map((n, idx) => `${idx + 1}.${n}`).join(' → ');
          nextBox.textContent = `🔄 [대회모드] 다음 ${data.nextOrderPreview.nextSet}세트 순서 (${data.nextOrderPreview.patternLabel}): ${orderText}`;
        }
        scoreTable.appendChild(nextBox);
      }

⑤ 모드 버튼 클릭 & 게임 시작 이벤트 연결

btnStartRoom, btnStartWithAI 클릭 이벤트 부분을 아래로 교체합니다.

    document.querySelectorAll('.mode-opt').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (!socket) return;
        const nextMode = btn.dataset.mode === 'tournament' ? 'tournament' : 'practice';
        state.gameMode = nextMode;
        renderWaitingRoom();
        socket.emit('room:setMode', { gameMode: nextMode }, (res) => {
          if (res && res.error) showToast(res.error, 'error');
        });
      });
    });

    document.getElementById('btnStartRoom').addEventListener('click', () => {
      if (!socket) return; ensureAudio();
      socket.emit('room:start', { fillWithAI: false, gameMode: state.gameMode }, (res) => { if (res && res.error) showToast(res.error, 'error'); });
    });
    document.getElementById('btnStartWithAI').addEventListener('click', () => {
      if (!socket) return; ensureAudio();
      socket.emit('room:start', { fillWithAI: true, gameMode: state.gameMode }, (res) => { if (res && res.error) showToast(res.error, 'error'); });
    });

(leaveToLobby 안에도 state.gameMode = 'practice'; state.currentSetNumber = 1; 초기화를
같이 넣어두면 깔끔합니다.)
