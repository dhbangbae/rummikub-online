/*요청하신 5가지 사항을 모두 반영한 server.js 전체 코드입니다.

반영된 5가지 개선 사항

1.  AI 속도 1.5배 느리게 조정 (animateAIMoveToTarget)
      - 타일 이동 간격(stepDelay), 세트 완성 후 숨 고르기 텀(setPause), 시작 딜레이(startDelay)를 모두
        기존 대비 1.5배 느리게 조정해 움직임을 편안하게 지켜볼 수 있습니다.
2.  사람처럼 적당히 메이드 패 내려놓기 + 5. 스타일 랜덤 배정 (중간 / 적음)
      - 매 게임 시작 시 각 AI에게 중간(medium) 또는 적음(conservative) 스타일을 랜덤 배정합니다.
      - 중간 스타일: 평상시 약 35~55% 확률로 1세트(최대 4장 이하) 또는 보드 붙이기를 자연스럽게 내려놓습니다. (한
        번에 2세트 이상 과다 투하 금지, 조커 보관)
      - 적음 스타일: 평상시 약 1830% 확률로 **13장 소량(고립 사석 또는 3장 1세트)**만 간간이 내리고 나머지는 킵해 한방
        승리를 노립니다.
3.  마지막 카드 절대 회피 (room.pool.length === 1)
      - 더미에 마지막 1장이 남았을 때는 승리 여부와 무관하게 마지막 카드를 집지 않도록 최우선 방어 로직이 작동합니다. (고립 1장
        → 1~2장 붙이기 → 1세트 내기 → 안전한 재조합 순으로 찾아내어, 상대에게 우승이나 공짜 조커를 넘기지 않는 한 반드시 내고
        턴을 넘깁니다.)
4.  한 세트(런)씩 사람처럼 조합하는 과정 고도화 (placeConcreteSetsPreservingBoard +
    buildAnimatedMoveSteps)
      - 새 세트를 배치할 때 기존 바닥 타일이 놓여 있던 칸은 피해서 빈 공간에 배치(startOccupied 회피)하므로, 기존 세트를
        먼저 흐트러뜨리는 현상을 크게 줄였습니다.
      - 조합 중 바닥 세트가 잠시 깨지면(빨간 테두리) 다른 세트로 넘어가기 전에 깨진 세트부터 즉시 수습해 완성하고, 새 조합을 만들
        때도 손패를 먼저 꺼낸 뒤 바닥 타일을 빼서 붙이는 사람과 똑같은 순서로 한 세트씩 완성합니다.

(아래 코드 블록 안의 내용만 복사해 server.js에 덮어쓰기 하시면 됩니다 — public/index.html은 수정할 필요 없습니다.)
*/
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

  room.players = room.players.filter((p) => !p.isAI && !p.hasLeft && p.connected);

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
      room.rotationState.cycle += 1;
      room.rotationState.gameInCycle = 1;
      shuffleArray(room.players);
      room.rotationState.baseOrder = room.players.map((p) => p.sessionId);
      room.players = rotatePlayersToWinner(room.players, room.lastWinnerSessionId);
      room.setScoreHistory = [];
      const orderStr = room.players.map((p, i) => `${i + 1}.${p.name}`).join(' → ');
      startOrderToastMsg = `🏆 [대회모드 ${room.rotationState.cycle}회차 1세트] 순서 재추첨 (전판 승자 ${room.players[0].name}님 선): ${orderStr}`;
    } else {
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
    // 패를 푸는 정도를 매 게임마다 '중간(medium)' 또는 '적음(conservative)'으로 랜덤 설정
    p.aiStyle = Math.random() < 0.5 ? 'medium' : 'conservative';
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
    }, 1100);
  } else if (!player.connected) {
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

  pushLobbySystemMessage(`🏆 게임방 [${room.code}] ${modePrefix} ${setNumber}세트 종료! [${result.winner.name}]님이 승리했습니다!${gainText}`);

  broadcastRoom(room);
}

// ==================== WORLD-CLASS TOP-RANKER AI ENGINE ====================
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

function findEmptySpotOnBoard(board, len, avoidOccupiedSet = null) {
  const prefRow = Math.floor(GRID_ROWS / 2);
  const prefCol = Math.floor((GRID_COLS - len) / 2);
  const bbox = getBoardBoundingBox(board);
  let bestSpot = null;
  let bestScore = Infinity;

  for (let r = 0; r < GRID_ROWS; r++) {
    for (let c = 0; c <= GRID_COLS - len; c++) {
      if (!isAreaFreeWithGap(board, r, c, len)) continue;
      let overlapPenalty = 0;
      if (avoidOccupiedSet) {
        for (let i = 0; i < len; i++) {
          if (avoidOccupiedSet.has(`${r},${c + i}`)) overlapPenalty += 600;
        }
      }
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
      const score = overlapPenalty + expansionPenalty + dist;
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

function alignGroupTilesToOrig(tiles, orig) {
  const origPosById = new Map();
  orig.tiles.forEach((t, idx) => origPosById.set(t.id, idx));

  const kept = tiles.filter((t) => origPosById.has(t.id));
  const added = tiles.filter((t) => !origPosById.has(t.id));
  if (kept.length === 0) return { aligned: tiles, targetCol: orig.startCol };

  kept.sort((a, b) => origPosById.get(a.id) - origPosById.get(b.id));

  if (tiles.length === orig.tiles.length && added.length > 0) {
    const aligned = [];
    const addedCopy = [...added];
    const keptIdSet = new Set(kept.map((t) => t.id));
    for (let i = 0; i < orig.tiles.length; i++) {
      if (keptIdSet.has(orig.tiles[i].id)) {
        aligned.push(orig.tiles[i]);
      } else if (addedCopy.length > 0) {
        aligned.push(addedCopy.shift());
      }
    }
    while (addedCopy.length > 0) aligned.push(addedCopy.shift());
    if (aligned.length === tiles.length) {
      return { aligned, targetCol: orig.startCol };
    }
  }

  const firstOrigIdx = origPosById.get(kept[0].id);
  const aligned = [...kept, ...added];
  return { aligned, targetCol: orig.startCol + firstOrigIdx };
}

function placeConcreteSetsPreservingBoard(boardGroups, concreteSets) {
  const newBoard = createEmptyBoard();

  const startOccupied = new Set();
  for (const g of boardGroups) {
    for (let c = g.startCol; c <= g.endCol; c++) {
      startOccupied.add(`${g.row},${c}`);
    }
  }

  const origEntries = boardGroups.map((g, idx) => ({
    idx,
    row: g.row,
    startCol: g.startCol,
    tiles: g.tiles,
    idSet: new Set(g.tiles.map((t) => t.id)),
    used: false,
  }));

  const tier1Exact = [];
  const tier2Anchored = [];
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
      if (overlap >= 2 && overlap > bestOverlap) {
        bestOverlap = overlap;
        bestMatch = oe;
      }
    }

    if (bestMatch) {
      bestMatch.used = true;
      tier2Anchored.push({ tiles: cs, orig: bestMatch, isSplitSecondHalf: false });
    } else {
      let splitMatch = null;
      let splitOverlap = 0;
      for (const oe of origEntries) {
        if (!oe.used) continue;
        let overlap = 0;
        for (const t of oe.tiles) {
          if (csIdSet.has(t.id)) overlap++;
        }
        if (overlap >= 2 && overlap > splitOverlap) {
          splitOverlap = overlap;
          splitMatch = oe;
        }
      }
      if (splitMatch) {
        tier2Anchored.push({ tiles: cs, orig: splitMatch, isSplitSecondHalf: true });
      } else {
        tier3New.push(cs);
      }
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

  for (const item of tier2Anchored) {
    let { tiles } = item;
    const { orig } = item;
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
    } else if (check.type === 'group') {
      const res = alignGroupTilesToOrig(tiles, orig);
      tiles = res.aligned;
      targetCol = res.targetCol;
    }

    const candidateCols = [targetCol, targetCol + 1, targetCol - 1, orig.startCol];
    let placed = false;
    for (const c of candidateCols) {
      if (isAreaFreeWithGap(newBoard, orig.row, c, tiles.length)) {
        for (let i = 0; i < tiles.length; i++) {
          newBoard[orig.row][c + i] = tiles[i];
        }
        placed = true;
        break;
      }
    }
    if (!placed) {
      tier3New.push(tiles);
    }
  }

  // 새 세트들은 기존 보드 타일 자리를 피해서 진짜 빈 공간에 배치 -> 한꺼번에 흐트러지는 움직임 제거
  for (const tiles of tier3New) {
    const spot = findEmptySpotOnBoard(newBoard, tiles.length, startOccupied);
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

// ==================== JOKER EXTRACTION & PROTECTION ENGINE ====================
function isJokerFreelyDetachableInSet(tiles) {
  if (!tiles || tiles.length < 4) return false;
  const check = validateSet(tiles);
  if (!check.valid) return false;

  for (let i = 0; i < tiles.length; i++) {
    if (!tiles[i].isJoker) continue;
    if (check.type === 'group') return true;
    if (check.type === 'run') {
      const left = tiles.slice(0, i);
      const right = tiles.slice(i + 1);
      const leftOk = left.length === 0 || validateSet(left).valid;
      const rightOk = right.length === 0 || validateSet(right).valid;
      if (leftOk && rightOk) return true;
    }
  }
  return false;
}

function isJokerFreelyDetachableInMeta(s) {
  if (!s || !s.types || s.types.length < 4 || !s.jokers) return false;
  if (s.kind === 'group') return true;
  for (let i = 0; i < s.types.length; i++) {
    if (s.types[i] !== JOKER_TYPE) continue;
    const leftLen = i;
    const rightLen = s.types.length - 1 - i;
    if ((leftLen === 0 || leftLen >= 3) && (rightLen === 0 || rightLen >= 3)) {
      return true;
    }
  }
  return false;
}

function countFreeDetachableJokersInMetas(setsList) {
  let count = 0;
  for (const s of setsList) {
    if (isJokerFreelyDetachableInMeta(s)) count++;
  }
  return count;
}

function countBoardJokers(board) {
  let cnt = 0;
  for (let r = 0; r < GRID_ROWS; r++) {
    for (let c = 0; c < GRID_COLS; c++) {
      if (board[r][c] && board[r][c].isJoker) cnt++;
    }
  }
  return cnt;
}

function getDirectJokerReplacementTypes(tiles) {
  const check = validateSet(tiles);
  if (!check.valid) return [];
  const res = [];
  if (check.type === 'group') {
    const nonJokers = tiles.filter((t) => !t.isJoker);
    if (nonJokers.length === 0) return [];
    const num = nonJokers[0].num;
    const presentColors = new Set(nonJokers.map((t) => COLOR_ORDER[t.color]));
    for (let c = 0; c < 4; c++) {
      if (!presentColors.has(c)) res.push(c * 13 + (num - 1));
    }
    return res;
  }
  if (check.type === 'run') {
    const nonJokers = tiles.filter((t) => !t.isJoker);
    if (nonJokers.length === 0) return [];
    const colorIdx = COLOR_ORDER[nonJokers[0].color];
    const firstIdx = tiles.findIndex((t) => !t.isJoker);
    const startNum = tiles[firstIdx].num - firstIdx;
    for (let i = 0; i < tiles.length; i++) {
      if (!tiles[i].isJoker) continue;
      const neededNum = startNum + i;
      if (neededNum >= 1 && neededNum <= 13) {
        res.push(colorIdx * 13 + (neededNum - 1));
      }
      if (tiles.length === 3) {
        if (i === 2 && startNum - 1 >= 1) res.push(colorIdx * 13 + (startNum - 2));
        if (i === 0 && startNum + 3 <= 13) res.push(colorIdx * 13 + (startNum + 2));
      }
    }
    return res;
  }
  return [];
}

function countExtractableBoardJokers(board, timeBudgetMs = 24) {
  const groups = getBoardGroups(board);
  const jokerGroupIndices = [];
  let totalJokers = 0;
  for (let i = 0; i < groups.length; i++) {
    let gJ = 0;
    for (const t of groups[i].tiles) {
      if (t.isJoker) gJ++;
    }
    if (gJ > 0) {
      totalJokers += gJ;
      jokerGroupIndices.push(i);
    }
  }
  if (totalJokers === 0) return 0;

  const activeIndices = new Set(jokerGroupIndices);
  const reachedNums = new Set();
  const reachedByColor = Array.from({ length: 4 }, () => new Set());

  for (const idx of jokerGroupIndices) {
    for (const t of groups[idx].tiles) {
      if (t.isJoker) continue;
      reachedNums.add(t.num);
      reachedByColor[COLOR_ORDER[t.color]].add(t.num);
    }
  }

  let changed = true;
  while (changed) {
    changed = false;
    for (let i = 0; i < groups.length; i++) {
      if (activeIndices.has(i)) continue;
      const g = groups[i];
      let touches = false;
      for (const t of g.tiles) {
        if (t.isJoker) { touches = true; break; }
        if (reachedNums.has(t.num)) { touches = true; break; }
        const cSet = reachedByColor[COLOR_ORDER[t.color]];
        if (cSet.has(t.num - 2) || cSet.has(t.num - 1) || cSet.has(t.num) || cSet.has(t.num + 1) || cSet.has(t.num + 2)) {
          touches = true;
          break;
        }
      }
      if (touches) {
        activeIndices.add(i);
        changed = true;
        for (const t of g.tiles) {
          if (t.isJoker) continue;
          reachedNums.add(t.num);
          reachedByColor[COLOR_ORDER[t.color]].add(t.num);
        }
      }
    }
  }

  const baseReq = new Int8Array(53);
  for (const idx of activeIndices) {
    for (const t of groups[idx].tiles) {
      baseReq[tileToType(t)]++;
    }
  }

  function canPartitionWithFewerJokers(removeCount, budgetMs) {
    if (removeCount > baseReq[JOKER_TYPE]) return false;
    const req = new Int8Array(baseReq);
    req[JOKER_TYPE] -= removeCount;
    const deadline = Date.now() + budgetMs;
    const chosen = [];

    function dfs() {
      if (Date.now() > deadline) return false;

      let targetTp = -1;
      let bestCands = null;
      let minLen = Infinity;
      const allowSub = req[JOKER_TYPE] > 0;

      for (let tp = 0; tp < 52; tp++) {
        if (req[tp] <= 0) continue;
        const cands = generateSetsContainingType(tp, req, allowSub);
        if (cands.length === 0) return false;
        if (cands.length < minLen) {
          minLen = cands.length;
          targetTp = tp;
          bestCands = cands;
          if (minLen === 1) break;
        }
      }

      if (targetTp === -1) {
        let jLeft = req[JOKER_TYPE];
        if (jLeft === 0) return true;
        const copy = chosen.map((s) => ({ ...s, types: [...s.types] }));
        return attachRequiredJokersToMetas(copy, null, jLeft) === jLeft;
      }

      for (const s of bestCands) {
        if (Date.now() > deadline) return false;
        let jNeed = 0;
        let ok = true;
        for (const tp of s.types) {
          if (tp === JOKER_TYPE) jNeed++;
          else if (req[tp] <= 0) { ok = false; break; }
        }
        if (!ok || req[JOKER_TYPE] < jNeed) continue;

        for (const tp of s.types) req[tp]--;
        chosen.push(s);
        if (dfs()) return true;
        chosen.pop();
        for (const tp of s.types) req[tp]++;
      }
      return false;
    }

    return dfs();
  }

  if (!canPartitionWithFewerJokers(1, timeBudgetMs)) return 0;
  if (totalJokers >= 2 && canPartitionWithFewerJokers(2, Math.max(8, Math.floor(timeBudgetMs / 2)))) {
    return 2;
  }
  return 1;
}

function wouldOpponentDirectlyStealNewJoker(room, ai, nextBoard) {
  if (countBoardJokers(nextBoard) <= countBoardJokers(room.board)) return false;
  const nextGroups = getBoardGroups(nextBoard);
  const vulnerableTypes = new Set();
  for (const g of nextGroups) {
    if (!g.tiles.some((t) => t.isJoker)) continue;
    for (const tp of getDirectJokerReplacementTypes(g.tiles)) {
      vulnerableTypes.add(tp);
    }
  }
  if (vulnerableTypes.size === 0) return false;

  for (const p of room.players) {
    if (p.sessionId === ai.sessionId) continue;
    if (!p.hasMelded) continue;
    for (const t of getRackTiles(p)) {
      if (!t.isJoker && vulnerableTypes.has(tileToType(t))) return true;
    }
  }
  return false;
}

function calcRackKeepSynergy(remOpt, allowJokerDump = false) {
  let score = 0;
  for (let c = 0; c < 4; c++) {
    const base = c * 13;
    for (let n = 0; n < 13; n++) {
      if (remOpt[base + n] === 0) continue;
      if (n + 1 < 13 && remOpt[base + n + 1] > 0) score += 24;
      if (n + 2 < 13 && remOpt[base + n + 2] > 0) score += 12;
      if (n + 2 < 13 && remOpt[base + n + 1] > 0 && remOpt[base + n + 2] > 0) score += 60;
    }
  }
  for (let n = 0; n < 13; n++) {
    let distinctColors = 0;
    for (let c = 0; c < 4; c++) {
      if (remOpt[c * 13 + n] > 0) distinctColors++;
    }
    if (distinctColors === 2) score += 22;
    else if (distinctColors >= 3) score += 65;
  }
  score += remOpt[JOKER_TYPE] * (allowJokerDump ? -300 : 280);
  return score;
}

function buildOpponentExposureMap(room, ai) {
  const exposure = new Int16Array(53);
  for (const p of room.players) {
    if (p.sessionId === ai.sessionId) continue;
    const oppRack = getRackTiles(p);
    const weight = (p.hasMelded ? 3 : 1) + (oppRack.length <= 7 ? 3 : oppRack.length <= 10 ? 1 : 0);
    for (const t of oppRack) {
      if (t.isJoker) {
        exposure[JOKER_TYPE] += weight * 2;
        continue;
      }
      const tp = tileToType(t);
      const colorIdx = Math.floor(tp / 13);
      const numIdx = tp % 13;
      if (numIdx > 0) exposure[colorIdx * 13 + numIdx - 1] += weight * 5;
      if (numIdx < 12) exposure[colorIdx * 13 + numIdx + 1] += weight * 5;
      for (let c = 0; c < 4; c++) {
        if (c !== colorIdx) exposure[c * 13 + numIdx] += weight * 3;
      }
      exposure[tp] += weight * 2;
    }
  }

  const boardGroups = getBoardGroups(room.board);
  for (const g of boardGroups) {
    if (!g.tiles.some((t) => t.isJoker)) continue;
    for (const repTp of getDirectJokerReplacementTypes(g.tiles)) {
      exposure[repTp] += 90;
    }
    for (const t of g.tiles) {
      if (t.isJoker) continue;
      const tp = tileToType(t);
      const colorIdx = Math.floor(tp / 13);
      const numIdx = tp % 13;
      if (numIdx > 0) exposure[colorIdx * 13 + numIdx - 1] += 35;
      if (numIdx < 12) exposure[colorIdx * 13 + numIdx + 1] += 35;
      for (let c = 0; c < 4; c++) {
        if (c !== colorIdx) exposure[c * 13 + numIdx] += 25;
      }
    }
  }
  return exposure;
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

function solveFullHandMeldWin(rackTiles, allowRackJoker, timeBudgetMs = 45) {
  if (!rackTiles || rackTiles.length < 3) return null;
  const opt = new Int8Array(53);
  for (const t of rackTiles) {
    if (t.isJoker && !allowRackJoker) return null;
    opt[tileToType(t)]++;
  }

  const deadline = Date.now() + timeBudgetMs;
  const chosen = [];

  function attachLeftoverJokersAndVerify(jLeft) {
    if (jLeft === 0) {
      const totalPts = chosen.reduce((acc, s) => acc + s.points, 0);
      return totalPts >= 30 ? chosen.map((s) => ({ ...s, types: [...s.types] })) : null;
    }
    const copy = chosen.map((s) => ({ ...s, types: [...s.types] }));
    const attached = attachRequiredJokersToMetas(copy, null, jLeft);
    if (attached !== jLeft) return null;
    const totalPts = copy.reduce((acc, s) => acc + s.points, 0);
    return totalPts >= 30 ? copy : null;
  }

  function dfs() {
    if (Date.now() > deadline) return null;

    let targetTp = -1;
    let bestCands = null;
    let minLen = Infinity;
    const allowSub = opt[JOKER_TYPE] > 0;

    for (let tp = 0; tp < 52; tp++) {
      if (opt[tp] <= 0) continue;
      const cands = generateSetsContainingType(tp, opt, allowSub);
      if (cands.length === 0) return null;
      if (cands.length < minLen) {
        minLen = cands.length;
        targetTp = tp;
        bestCands = cands;
        if (minLen === 1) break;
      }
    }

    if (targetTp === -1) {
      return attachLeftoverJokersAndVerify(opt[JOKER_TYPE]);
    }

    for (const s of bestCands) {
      let jNeed = 0;
      let ok = true;
      for (const tp of s.types) {
        if (tp === JOKER_TYPE) jNeed++;
        else if (opt[tp] <= 0) { ok = false; break; }
      }
      if (!ok || opt[JOKER_TYPE] < jNeed) continue;

      for (const tp of s.types) opt[tp]--;
      chosen.push(s);
      const res = dfs();
      chosen.pop();
      for (const tp of s.types) opt[tp]++;
      if (res) return res;
    }
    return null;
  }

  const winSets = dfs();
  if (!winSets) return null;

  const pools = Array.from({ length: 53 }, () => []);
  for (const t of rackTiles) pools[tileToType(t)].push(t);
  const concreteSets = [];
  let totalPoints = 0;
  let jokersUsed = 0;
  for (const s of winSets) {
    const tiles = [];
    for (const tp of s.types) {
      const obj = pools[tp].pop();
      if (!obj) return null;
      if (obj.isJoker) jokersUsed++;
      tiles.push(obj);
    }
    const check = validateSet(tiles);
    if (!check.valid) return null;
    totalPoints += check.points;
    concreteSets.push(tiles);
  }
  if (totalPoints < 30) return null;

  return {
    sets: concreteSets,
    points: totalPoints,
    tilesUsed: rackTiles.length,
    jokersUsed,
    isWin: true,
  };
}

function solveExactWinRecombination(boardGroups, rackTiles, allowRackJoker, timeBudgetMs = 60) {
  if (!rackTiles || rackTiles.length === 0) return null;
  const rackJokerCount = rackTiles.filter((t) => t.isJoker).length;
  if (!allowRackJoker && rackJokerCount > 0) return null;

  const nonJokerRack = rackTiles.filter((t) => !t.isJoker);
  const hasRackJoker = allowRackJoker && rackJokerCount > 0;

  const activeIndices = new Set();
  if (nonJokerRack.length > 0 && boardGroups.length > 0) {
    const reachedNums = new Set(nonJokerRack.map((t) => t.num));
    const reachedByColor = Array.from({ length: 4 }, () => new Set());
    for (const t of nonJokerRack) reachedByColor[COLOR_ORDER[t.color]].add(t.num);

    const maxDist = hasRackJoker ? 2 : 1;
    let changed = true;
    while (changed) {
      changed = false;
      for (let i = 0; i < boardGroups.length; i++) {
        if (activeIndices.has(i)) continue;
        const g = boardGroups[i];
        let touches = g.tiles.some((t) => t.isJoker);
        if (!touches) {
          for (const t of g.tiles) {
            if (t.isJoker) { touches = true; break; }
            if (reachedNums.has(t.num)) { touches = true; break; }
            const cSet = reachedByColor[COLOR_ORDER[t.color]];
            for (let d = -maxDist; d <= maxDist; d++) {
              if (cSet.has(t.num + d)) { touches = true; break; }
            }
            if (touches) break;
          }
        }
        if (touches) {
          activeIndices.add(i);
          changed = true;
          for (const t of g.tiles) {
            if (t.isJoker) continue;
            reachedNums.add(t.num);
            reachedByColor[COLOR_ORDER[t.color]].add(t.num);
          }
        }
      }
    }
  }

  if (activeIndices.size > 16) {
    const rackNums = new Set(nonJokerRack.map((t) => t.num));
    const rackTypeSet = new Set(nonJokerRack.map((t) => tileToType(t)));
    const ranked = Array.from(activeIndices).map((idx) => {
      const g = boardGroups[idx];
      let rel = g.tiles.some((t) => t.isJoker) ? 70 : 0;
      if (g.tiles.length >= 4) rel += 20;
      for (const t of g.tiles) {
        if (t.isJoker) continue;
        if (rackNums.has(t.num)) rel += 16;
        const tp = tileToType(t);
        const base = Math.floor(tp / 13) * 13;
        const nIdx = tp % 13;
        if (nIdx > 0 && rackTypeSet.has(base + nIdx - 1)) rel += 24;
        if (nIdx < 12 && rackTypeSet.has(base + nIdx + 1)) rel += 24;
        if (rackTypeSet.has(tp)) rel += 12;
      }
      return { idx, rel };
    });
    ranked.sort((a, b) => b.rel - a.rel);
    activeIndices.clear();
    for (let i = 0; i < 16; i++) activeIndices.add(ranked[i].idx);
  }

  const activeGroups = [];
  const untouchedGroups = [];
  boardGroups.forEach((g, idx) => {
    if (activeIndices.has(idx)) activeGroups.push(g);
    else untouchedGroups.push(g);
  });

  const untouchedMetas = untouchedGroups.map((g) => getSetMetaFromTiles(g.tiles));
  if (untouchedMetas.some((m) => !m)) return null;

  const req = new Int8Array(53);
  for (const g of activeGroups) {
    for (const t of g.tiles) req[tileToType(t)]++;
  }
  for (const t of rackTiles) {
    req[tileToType(t)]++;
  }

  const deadline = Date.now() + timeBudgetMs;
  const chosen = [];
  let foundSolution = null;

  function dfs() {
    if (Date.now() > deadline) return false;

    let targetTp = -1;
    let bestCands = null;
    let minLen = Infinity;
    const allowSub = req[JOKER_TYPE] > 0;

    for (let tp = 0; tp < 52; tp++) {
      if (req[tp] <= 0) continue;
      const cands = generateSetsContainingType(tp, req, allowSub);
      if (cands.length === 0) return false;
      if (cands.length < minLen) {
        minLen = cands.length;
        targetTp = tp;
        bestCands = cands;
        if (minLen === 1) break;
      }
    }

    if (targetTp === -1) {
      let jLeft = req[JOKER_TYPE];
      const activeCopy = chosen.map((s) => ({ ...s, types: [...s.types] }));
      const untouchedCopy = untouchedMetas.map((m) => ({ ...m, types: [...m.types] }));
      const untouchedExt = untouchedCopy.map(() => ({ left: [], right: [] }));

      if (jLeft > 0) {
        const a1 = attachRequiredJokersToMetas(activeCopy, null, jLeft);
        jLeft -= a1;
        if (jLeft > 0) {
          const a2 = attachRequiredJokersToMetas(untouchedCopy, untouchedExt, jLeft);
          jLeft -= a2;
        }
        if (jLeft > 0) return false;
      }

      foundSolution = { activeSets: activeCopy, untouchedExt };
      return true;
    }

    for (const s of bestCands) {
      if (Date.now() > deadline) return false;
      let jNeed = 0;
      let ok = true;
      for (const tp of s.types) {
        if (tp === JOKER_TYPE) jNeed++;
        else if (req[tp] <= 0) { ok = false; break; }
      }
      if (!ok || req[JOKER_TYPE] < jNeed) continue;

      for (const tp of s.types) req[tp]--;
      chosen.push(s);
      if (dfs()) return true;
      chosen.pop();
      for (const tp of s.types) req[tp]++;
    }
    return false;
  }

  if (!dfs() || !foundSolution) return null;

  const activeBoardPools = Array.from({ length: 53 }, () => []);
  const rackPools = Array.from({ length: 53 }, () => []);
  for (const g of activeGroups) {
    for (const t of g.tiles) activeBoardPools[tileToType(t)].push(t);
  }
  for (const t of rackTiles) {
    rackPools[tileToType(t)].push(t);
  }

  const usedRackIds = new Set();
  function popForType(tp) {
    let obj = activeBoardPools[tp].pop();
    if (!obj) {
      obj = rackPools[tp].pop();
      if (!obj) return null;
      usedRackIds.add(obj.id);
    }
    return obj;
  }

  const concreteSets = [];
  for (const s of foundSolution.activeSets) {
    const tiles = [];
    for (const tp of s.types) {
      const obj = popForType(tp);
      if (!obj) return null;
      tiles.push(obj);
    }
    if (!validateSet(tiles).valid) return null;
    concreteSets.push(tiles);
  }

  for (let i = 0; i < untouchedGroups.length; i++) {
    const ext = foundSolution.untouchedExt[i];
    const leftTiles = [];
    for (const tp of ext.left) {
      const obj = popForType(tp);
      if (!obj) return null;
      leftTiles.push(obj);
    }
    const rightTiles = [];
    for (const tp of ext.right) {
      const obj = popForType(tp);
      if (!obj) return null;
      rightTiles.push(obj);
    }
    const finalTiles = [...leftTiles, ...untouchedGroups[i].tiles, ...rightTiles];
    if (!validateSet(finalTiles).valid) return null;
    concreteSets.push(finalTiles);
  }

  for (let i = 0; i < 53; i++) {
    if (activeBoardPools[i].length > 0) return null;
  }
  if (usedRackIds.size !== rackTiles.length) return null;

  const nextBoard = placeConcreteSetsPreservingBoard(boardGroups, concreteSets);
  if (!nextBoard) return null;
  if (!getBoardGroups(nextBoard).every((g) => g.valid)) return null;

  const usedPoints = rackTiles.reduce((acc, t) => acc + (t.isJoker ? 0 : t.num), 0);
  return {
    nextBoard,
    usedRackIds,
    usedCount: rackTiles.length,
    usedPoints,
    usedRackJokers: rackJokerCount,
    isWin: true,
    recombined: activeGroups.length > 0,
    score: 2000000 - rackJokerCount * 50,
  };
}

function solveInitialMeldInternal(rackTiles, allowRackJoker, timeBudgetMs = 65, options = {}) {
  const { minimizeTiles = true, allowJokerDump = false, allowFreeJokerDump = false, oppExposure = null } = options;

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

  function calcExposureCost(setsList) {
    if (!oppExposure) return 0;
    let cost = 0;
    for (const s of setsList) {
      for (const tp of s.types) cost += oppExposure[tp];
    }
    return cost;
  }

  function dfs(idx, curPoints, curTiles, curJokers) {
    if (curPoints >= 30) {
      const isWin = curTiles === totalRack;
      const keepSynergy = calcRackKeepSynergy(opt, allowJokerDump);
      const setCountPenalty = isWin ? 0 : chosen.length * 50000;
      const tileTerm = isWin
        ? curTiles * 200
        : (minimizeTiles ? -curTiles * 140 : curTiles * 180 + curPoints * 6);
      const jokerTerm = allowJokerDump ? curJokers * 200 : -curJokers * 450;
      const exposurePenalty = isWin ? 0 : calcExposureCost(chosen) * 16;
      const freeJokerPenalty = (!isWin && !allowFreeJokerDump) ? countFreeDetachableJokersInMetas(chosen) * 200000 : 0;
      const score = (isWin ? 10000000 : 0) - setCountPenalty - freeJokerPenalty + tileTerm + keepSynergy + jokerTerm - exposurePenalty;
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

function solvePureSetsOnOpt(remOpt, allowJoker, timeBudgetMs = 24, maxPureSets = Infinity, allowJokerDump = false, oppExposure = null, allowFreeJokerDump = false) {
  if (maxPureSets <= 0) {
    return { sets: [], count: 0, pts: 0, jokers: 0, score: 0 };
  }

  const opt = new Int8Array(remOpt);
  if (!allowJoker) opt[JOKER_TYPE] = 0;

  const candMap = new Map();
  for (let tp = 0; tp < 52; tp++) {
    if (opt[tp] === 0) continue;
    const sets = generateSetsContainingType(tp, opt, false);
    for (const s of sets) {
      if (!allowFreeJokerDump && isJokerFreelyDetachableInMeta(s)) continue;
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

  function dfs(idx, cnt, pts, jokers, expCost) {
    const jokerTerm = allowJokerDump ? jokers * 150 : -jokers * 220;
    const expPenalty = oppExposure && !allowFreeJokerDump ? expCost * 12 : 0;
    const score = cnt * 200 + pts * 4 + calcRackKeepSynergy(opt, allowJokerDump) + jokerTerm - expPenalty;
    if (cnt > 0 && score > best.score) {
      best = { sets: chosen.map((s) => s), count: cnt, pts, jokers, score };
    }
    if (chosen.length >= maxPureSets || cnt === totalAvail || idx >= candidates.length || Date.now() > deadline) return;

    for (let i = idx; i < candidates.length; i++) {
      if (Date.now() > deadline) return;
      const s = candidates[i];
      if (!canUse(s)) continue;
      let sExp = 0;
      if (oppExposure) {
        for (const tp of s.types) sExp += oppExposure[tp];
      }
      applySet(s, -1);
      chosen.push(s);
      dfs(i, cnt + s.types.length, pts + s.points, jokers + s.jokers, expCost + sExp);
      chosen.pop();
      applySet(s, 1);
    }
  }

  dfs(0, 0, 0, 0, 0);
  return best;
}

function extendMetaListWithRack(sets, remOpt, maxAdd = Infinity, allowJokerBridge = false, allowUnlockJoker = false) {
  let extraCount = 0;
  let extraPts = 0;
  const extensions = sets.map(() => ({ left: [], right: [] }));

  function wouldCreateFreeJoker(s, nextTypes, nextJokers) {
    if (allowUnlockJoker || !nextJokers) return false;
    const wasFree = isJokerFreelyDetachableInMeta(s);
    if (wasFree) return false;
    return isJokerFreelyDetachableInMeta({ ...s, types: nextTypes, jokers: nextJokers });
  }

  let extended = true;
  while (extended && extraCount < maxAdd) {
    extended = false;
    for (let i = 0; i < sets.length && extraCount < maxAdd; i++) {
      const s = sets[i];
      if (s.kind === 'group' && s.types.length === 3) {
        if (!allowUnlockJoker && s.jokers > 0) continue;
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
          if (remOpt[rightTp] > 0 && !wouldCreateFreeJoker(s, [...s.types, rightTp], s.jokers)) {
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
          if (remOpt[leftTp] > 0 && !wouldCreateFreeJoker(s, [leftTp, ...s.types], s.jokers)) {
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
        if (allowJokerBridge && remOpt[JOKER_TYPE] > 0 && extraCount + 2 <= maxAdd) {
          if (s.start + s.len + 1 <= 13) {
            const gapVal = s.start + s.len;
            const nextVal = gapVal + 1;
            const nextTp = s.colorIdx * 13 + (nextVal - 1);
            if (remOpt[nextTp] > 0 && !wouldCreateFreeJoker(s, [...s.types, JOKER_TYPE, nextTp], s.jokers + 1)) {
              remOpt[JOKER_TYPE]--;
              remOpt[nextTp]--;
              s.len += 2;
              s.types.push(JOKER_TYPE, nextTp);
              s.points += gapVal + nextVal;
              s.jokers++;
              extensions[i].right.push(JOKER_TYPE, nextTp);
              extraCount += 2;
              extraPts += gapVal + nextVal;
              extended = true;
              continue;
            }
          }
          if (s.start - 2 >= 1) {
            const gapVal = s.start - 1;
            const prevVal = gapVal - 1;
            const prevTp = s.colorIdx * 13 + (prevVal - 1);
            if (remOpt[prevTp] > 0 && !wouldCreateFreeJoker(s, [prevTp, JOKER_TYPE, ...s.types], s.jokers + 1)) {
              remOpt[JOKER_TYPE]--;
              remOpt[prevTp]--;
              s.start = prevVal;
              s.len += 2;
              s.types.unshift(prevTp, JOKER_TYPE);
              s.points += prevVal + gapVal;
              s.jokers++;
              extensions[i].left.unshift(prevTp, JOKER_TYPE);
              extraCount += 2;
              extraPts += prevVal + gapVal;
              extended = true;
              continue;
            }
          }
        }
      }
    }
  }

  return { extraCount, extraPts, extensions };
}

function attachRequiredJokersToMetas(sets, extensions, jNeed) {
  let attached = 0;
  for (let i = 0; i < sets.length && attached < jNeed; i++) {
    const s = sets[i];
    if (s.kind === 'group' && s.types.length < 4) {
      s.types.push(JOKER_TYPE);
      s.points += s.num;
      s.jokers++;
      if (extensions && extensions[i]) extensions[i].right.push(JOKER_TYPE);
      attached++;
    } else if (s.kind === 'run' && s.start + s.len <= 13) {
      const nVal = s.start + s.len;
      s.len++;
      s.types.push(JOKER_TYPE);
      s.points += nVal;
      s.jokers++;
      if (extensions && extensions[i]) extensions[i].right.push(JOKER_TYPE);
      attached++;
    } else if (s.kind === 'run' && s.start > 1) {
      const nVal = s.start - 1;
      s.start = nVal;
      s.len++;
      s.types.unshift(JOKER_TYPE);
      s.points += nVal;
      s.jokers++;
      if (extensions && extensions[i]) extensions[i].left.unshift(JOKER_TYPE);
      attached++;
    }
  }
  return attached;
}

function appendRackJokerIfWinningOrLastTurn(sets, extensions, remOpt, allowRackJoker, allowFreeJokerDump = false, maxAdd = Infinity) {
  if (!allowRackJoker || remOpt[JOKER_TYPE] <= 0 || maxAdd <= 0) return { count: 0, pts: 0, jokers: 0 };
  let remTotal = 0;
  for (let i = 0; i < 53; i++) remTotal += remOpt[i];
  if (!allowFreeJokerDump && remTotal !== remOpt[JOKER_TYPE]) return { count: 0, pts: 0, jokers: 0 };

  let count = 0;
  let pts = 0;
  let jokers = 0;
  for (let i = 0; i < sets.length && remOpt[JOKER_TYPE] > 0 && count < maxAdd; i++) {
    const s = sets[i];
    if (s.kind === 'group' && s.types.length < 4) {
      remOpt[JOKER_TYPE]--;
      s.types.push(JOKER_TYPE);
      s.points += s.num;
      s.jokers++;
      if (extensions && extensions[i]) extensions[i].right.push(JOKER_TYPE);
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
      if (extensions && extensions[i]) extensions[i].right.push(JOKER_TYPE);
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
      if (extensions && extensions[i]) extensions[i].left.unshift(JOKER_TYPE);
      count++;
      pts += nVal;
      jokers++;
    }
  }
  return { count, pts, jokers };
}

function solveFastBaseline(boardGroups, rackTiles, allowRackJoker, options = {}) {
  const {
    allowPureRackSets = true,
    maxUseCount = Infinity,
    maxPureSets = Infinity,
    allowJokerDump = false,
    allowFreeJokerDump = false,
    oppExposure = null,
  } = options;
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
  let extRes = extendMetaListWithRack(workingMetas, tmpOpt, maxExtLimit, false, allowFreeJokerDump);
  const needPureForStolenJoker = stolenBoardJokers > 0;
  let pureRes = (allowPureRackSets || needPureForStolenJoker)
    ? solvePureSetsOnOpt(tmpOpt, stolenBoardJokers > 0 || allowRackJoker, 20, maxPureSets, allowJokerDump, oppExposure, allowFreeJokerDump)
    : { sets: [], count: 0, pts: 0, jokers: 0, score: 0 };
  for (const s of pureRes.sets) {
    for (const tp of s.types) tmpOpt[tp]--;
  }

  if (allowRackJoker && tmpOpt[JOKER_TYPE] > 0) {
    const usedSoFar = stolenBoardJokers + extRes.extraCount + pureRes.count;
    const remBudget = maxUseCount < Infinity ? Math.max(0, maxUseCount - usedSoFar) : Infinity;
    const bridgeRes = extendMetaListWithRack(workingMetas, tmpOpt, remBudget, true, allowFreeJokerDump);
    for (let i = 0; i < workingMetas.length; i++) {
      if (bridgeRes.extensions[i].left.length > 0) {
        extRes.extensions[i].left = [...bridgeRes.extensions[i].left, ...extRes.extensions[i].left];
      }
      if (bridgeRes.extensions[i].right.length > 0) {
        extRes.extensions[i].right = [...extRes.extensions[i].right, ...bridgeRes.extensions[i].right];
      }
    }
    extRes.extraCount += bridgeRes.extraCount;
    extRes.extraPts += bridgeRes.extraPts;
  }

  const usedBeforeFinalJoker = stolenBoardJokers + extRes.extraCount + pureRes.count;
  const remJokerBudget = maxUseCount < Infinity ? Math.max(0, maxUseCount - usedBeforeFinalJoker) : Infinity;
  appendRackJokerIfWinningOrLastTurn(workingMetas, extRes.extensions, tmpOpt, allowRackJoker, allowFreeJokerDump, remJokerBudget);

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
    extRes = extendMetaListWithRack(workingMetas, tmpOpt, maxUseCount, false, allowFreeJokerDump);
    pureRes = allowPureRackSets
      ? solvePureSetsOnOpt(tmpOpt, allowRackJoker, 20, maxPureSets, allowJokerDump, oppExposure, allowFreeJokerDump)
      : { sets: [], count: 0, pts: 0, jokers: 0, score: 0 };
    for (const s of pureRes.sets) {
      for (const tp of s.types) tmpOpt[tp]--;
    }
    if (allowRackJoker && tmpOpt[JOKER_TYPE] > 0) {
      const used2 = extRes.extraCount + pureRes.count;
      const remBudget2 = maxUseCount < Infinity ? Math.max(0, maxUseCount - used2) : Infinity;
      const bridgeRes = extendMetaListWithRack(workingMetas, tmpOpt, remBudget2, true, allowFreeJokerDump);
      for (let i = 0; i < workingMetas.length; i++) {
        if (bridgeRes.extensions[i].left.length > 0) extRes.extensions[i].left = [...bridgeRes.extensions[i].left, ...extRes.extensions[i].left];
        if (bridgeRes.extensions[i].right.length > 0) extRes.extensions[i].right = [...extRes.extensions[i].right, ...bridgeRes.extensions[i].right];
      }
      extRes.extraCount += bridgeRes.extraCount;
      extRes.extraPts += bridgeRes.extraPts;
    }
    const remJokerBudget2 = maxUseCount < Infinity ? Math.max(0, maxUseCount - (extRes.extraCount + pureRes.count)) : Infinity;
    appendRackJokerIfWinningOrLastTurn(workingMetas, extRes.extensions, tmpOpt, allowRackJoker, allowFreeJokerDump, remJokerBudget2);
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

  const keepSynergy = calcRackKeepSynergy(tmpOpt, allowJokerDump);
  const jokerTerm = allowJokerDump ? usedRackJokers * 250 : -usedRackJokers * 450;
  const score = (isWin ? 1000000 : 0) + usedRackIds.size * 200 + usedRackPts * 4 + keepSynergy + jokerTerm;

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
  const {
    allowPureRackSets = true,
    maxUseCount = Infinity,
    maxPureSets = Infinity,
    allowJokerDump = false,
    allowFreeJokerDump = false,
    oppExposure = null,
  } = options;
  const rackColors = new Set(rackTiles.filter((t) => !t.isJoker).map((t) => t.color));
  const rackNums = new Set(rackTiles.filter((t) => !t.isJoker).map((t) => t.num));
  const rackTypeSet = new Set(rackTiles.filter((t) => !t.isJoker).map((t) => tileToType(t)));
  const hasRackJoker = allowRackJoker && rackTiles.some((t) => t.isJoker);

  const scoredGroups = boardGroups.map((g, idx) => {
    let relevance = 0;
    const hasBoardJoker = g.tiles.some((t) => t.isJoker);
    if (hasBoardJoker) relevance += 70;
    if (g.tiles.length >= 4) relevance += 22;
    for (const t of g.tiles) {
      if (t.isJoker) continue;
      if (rackNums.has(t.num)) relevance += 14;
      if (rackColors.has(t.color)) relevance += 4;
      const tp = tileToType(t);
      const colorBase = Math.floor(tp / 13) * 13;
      const idxInColor = tp % 13;
      if (idxInColor > 0 && rackTypeSet.has(colorBase + idxInColor - 1)) relevance += 22;
      if (idxInColor < 12 && rackTypeSet.has(colorBase + idxInColor + 1)) relevance += 22;
      if (rackTypeSet.has(tp)) relevance += 10;
    }
    if (hasRackJoker) relevance += 5;
    return { g, idx, relevance };
  });

  scoredGroups.sort((a, b) => b.relevance - a.relevance);
  const activeSet = new Set();
  for (const item of scoredGroups) {
    if ((item.relevance > 0 || maxActiveGroups >= boardGroups.length) && activeSet.size < maxActiveGroups) {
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
  const initialFreeJokers = boardGroups.filter((g) => isJokerFreelyDetachableInSet(g.tiles)).length;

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

  function evaluateSolution(usedRackCount, usedRackPts, usedRackJokers, reqJokersLeft) {
    if (usedRackCount > maxUseCount && usedRackCount < totalRack) return;

    const remOpt = new Int8Array(opt);
    const activeCopy = currentSets.map((s) => ({ ...s, types: [...s.types] }));
    const remainBudget1 = maxUseCount < Infinity ? Math.max(0, maxUseCount - usedRackCount) : Infinity;
    const activeExt = extendMetaListWithRack(activeCopy, remOpt, remainBudget1, false, allowFreeJokerDump);

    const untouchedCopy = untouchedMetas.map((m) => ({ ...m, types: [...m.types] }));
    const remainBudget2 = maxUseCount < Infinity ? Math.max(0, remainBudget1 - activeExt.extraCount) : Infinity;
    const untouchedExt = extendMetaListWithRack(untouchedCopy, remOpt, remainBudget2, false, allowFreeJokerDump);

    const usedSoFar = usedRackCount + activeExt.extraCount + untouchedExt.extraCount;
    const canTryPure = (allowPureRackSets || reqJokersLeft > 0) && (maxUseCount === Infinity || usedSoFar < maxUseCount);

    let pureRes = { sets: [], count: 0, pts: 0, jokers: 0, score: 0 };
    if (canTryPure) {
      const pureOpt = new Int8Array(remOpt);
      if (!allowRackJoker) pureOpt[JOKER_TYPE] = 0;
      pureOpt[JOKER_TYPE] += reqJokersLeft;
      pureRes = solvePureSetsOnOpt(pureOpt, pureOpt[JOKER_TYPE] > 0, 18, maxPureSets, allowJokerDump, oppExposure, allowFreeJokerDump);
    }

    let boardJokersUsedInPure = Math.min(reqJokersLeft, pureRes.jokers);
    let rackJokersUsedInPure = pureRes.jokers - boardJokersUsedInPure;
    let pureRackTilesCount = pureRes.count - boardJokersUsedInPure;

    if (pureRes.count > 0 && usedSoFar + pureRackTilesCount > maxUseCount && usedSoFar + pureRackTilesCount < totalRack) {
      pureRes = { sets: [], count: 0, pts: 0, jokers: 0, score: 0 };
      boardJokersUsedInPure = 0;
      rackJokersUsedInPure = 0;
      pureRackTilesCount = 0;
    } else {
      for (const s of pureRes.sets) {
        for (const tp of s.types) {
          if (tp !== JOKER_TYPE) remOpt[tp]--;
        }
      }
      remOpt[JOKER_TYPE] -= rackJokersUsedInPure;
    }

    let leftoverBoardJokers = reqJokersLeft - boardJokersUsedInPure;
    if (leftoverBoardJokers > 0) {
      const attachedActive = attachRequiredJokersToMetas(activeCopy, activeExt.extensions, leftoverBoardJokers);
      leftoverBoardJokers -= attachedActive;
      if (leftoverBoardJokers > 0) {
        const attachedUntouched = attachRequiredJokersToMetas(untouchedCopy, untouchedExt.extensions, leftoverBoardJokers);
        leftoverBoardJokers -= attachedUntouched;
      }
      if (leftoverBoardJokers > 0) return;
    }

    let bridgeCount = 0;
    let bridgePts = 0;
    let bridgeJokers = 0;
    if (allowRackJoker && remOpt[JOKER_TYPE] > 0) {
      const budget3 = maxUseCount < Infinity ? Math.max(0, maxUseCount - (usedSoFar + pureRackTilesCount)) : Infinity;
      const b1 = extendMetaListWithRack(activeCopy, remOpt, budget3, true, allowFreeJokerDump);
      for (let i = 0; i < activeCopy.length; i++) {
        if (b1.extensions[i].left.length > 0) activeExt.extensions[i].left = [...b1.extensions[i].left, ...activeExt.extensions[i].left];
        if (b1.extensions[i].right.length > 0) activeExt.extensions[i].right = [...activeExt.extensions[i].right, ...b1.extensions[i].right];
      }
      bridgeCount += b1.extraCount;
      bridgePts += b1.extraPts;

      const budget4 = maxUseCount < Infinity ? Math.max(0, budget3 - b1.extraCount) : Infinity;
      const b2 = extendMetaListWithRack(untouchedCopy, remOpt, budget4, true, allowFreeJokerDump);
      for (let i = 0; i < untouchedCopy.length; i++) {
        if (b2.extensions[i].left.length > 0) untouchedExt.extensions[i].left = [...b2.extensions[i].left, ...untouchedExt.extensions[i].left];
        if (b2.extensions[i].right.length > 0) untouchedExt.extensions[i].right = [...untouchedExt.extensions[i].right, ...b2.extensions[i].right];
      }
      bridgeCount += b2.extraCount;
      bridgePts += b2.extraPts;
      bridgeJokers = Math.max(0, (opt[JOKER_TYPE] - usedRackJokers - rackJokersUsedInPure) - remOpt[JOKER_TYPE]);
    }

    const usedSoFar2 = usedSoFar + pureRackTilesCount + bridgeCount;
    const remJBudget = maxUseCount < Infinity ? Math.max(0, maxUseCount - usedSoFar2) : Infinity;
    const jWinActive = appendRackJokerIfWinningOrLastTurn(activeCopy, activeExt.extensions, remOpt, allowRackJoker, allowFreeJokerDump, remJBudget);
    const jWinUntouched = appendRackJokerIfWinningOrLastTurn(untouchedCopy, untouchedExt.extensions, remOpt, allowRackJoker, allowFreeJokerDump, Math.max(0, remJBudget - jWinActive.count));

    const totalUsed = usedSoFar2 + jWinActive.count + jWinUntouched.count;
    if (totalUsed <= 0) return;

    const isWin = totalUsed === totalRack;
    if (!isWin && totalUsed > maxUseCount) return;

    let pureRackPts = 0;
    for (const s of pureRes.sets) {
      for (const tp of s.types) {
        if (tp !== JOKER_TYPE) pureRackPts += (tp % 13) + 1;
      }
    }

    const totalPts = usedRackPts + activeExt.extraPts + untouchedExt.extraPts + pureRackPts + bridgePts + jWinActive.pts + jWinUntouched.pts;
    const totalRackJokers = usedRackJokers + rackJokersUsedInPure + bridgeJokers + jWinActive.jokers + jWinUntouched.jokers;
    const keepSynergy = calcRackKeepSynergy(remOpt, allowJokerDump);
    const jokerTerm = allowJokerDump ? totalRackJokers * 250 : -totalRackJokers * 450;

    const nextFreeJokers = countFreeDetachableJokersInMetas([...activeCopy, ...untouchedCopy, ...pureRes.sets]);
    const freeJokerPenalty = (!isWin && !allowFreeJokerDump)
      ? Math.max(0, nextFreeJokers - initialFreeJokers) * 200000
      : 0;
    const score = (isWin ? 1000000 : 0) + totalUsed * 200 + totalPts * 4 + keepSynergy + jokerTerm - freeJokerPenalty;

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
      evaluateSolution(usedRackCount, usedRackPts, usedRackJokers, req[JOKER_TYPE]);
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

  function popForType(tp) {
    let obj = activeBoardPools[tp].pop();
    if (!obj) {
      obj = rackPools[tp].pop();
      if (!obj) return null;
      usedRackIds.add(obj.id);
    }
    return obj;
  }

  const concreteSets = [];
  const usedRackIds = new Set();

  for (const s of [...best.activeSets, ...best.pureSets]) {
    const tiles = [];
    for (const tp of s.types) {
      const obj = popForType(tp);
      if (!obj) return null;
      tiles.push(obj);
    }
    if (!validateSet(tiles).valid) return null;
    concreteSets.push(tiles);
  }

  for (let i = 0; i < untouchedGroups.length; i++) {
    const ext = best.untouchedExtensions[i];
    const leftTiles = [];
    for (const tp of ext.left) {
      const obj = popForType(tp);
      if (!obj) return null;
      leftTiles.push(obj);
    }
    const rightTiles = [];
    for (const tp of ext.right) {
      const obj = popForType(tp);
      if (!obj) return null;
      rightTiles.push(obj);
    }
    const finalTiles = [...leftTiles, ...untouchedGroups[i].tiles, ...rightTiles];
    if (!validateSet(finalTiles).valid) return null;
    concreteSets.push(finalTiles);
  }

  for (let i = 0; i < 53; i++) {
    if (activeBoardPools[i].length > 0) return null;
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
    const scope6 = solveRecombinationScope(boardGroups, rackTiles, allowRackJoker, 6, 45, options);
    if (scope6) candidates.push(scope6);

    const best1 = candidates.reduce((acc, c) => (!acc || c.score > acc.score ? c : acc), null);
    if (boardGroups.length > 6 && !(best1 && best1.isWin && best1.usedRackJokers === 0)) {
      const scope11 = solveRecombinationScope(boardGroups, rackTiles, allowRackJoker, 11, 70, options);
      if (scope11) candidates.push(scope11);
    }
  }

  if (candidates.length === 0) return null;

  const maxAllowedExtractable = typeof options.curExtractableJokers === 'number' ? options.curExtractableJokers : Infinity;
  const filtered = options.allowFreeJokerDump
    ? candidates
    : candidates.filter((c) => c.isWin || countExtractableBoardJokers(c.nextBoard, 18) <= maxAllowedExtractable);

  if (filtered.length === 0) return null;
  filtered.sort((a, b) => b.score - a.score);
  return filtered[0];
}

// ==================== HUMAN-LIKE SET-BY-SET ANIMATION ENGINE ====================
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

  const targetPosById = new Map();
  const targetGroups = getBoardGroups(targetBoard);
  for (const tg of targetGroups) {
    for (let i = 0; i < tg.tiles.length; i++) {
      targetPosById.set(tg.tiles[i].id, { r: tg.row, c: tg.startCol + i, tile: tg.tiles[i], group: tg });
    }
  }

  function getCurrentlyBrokenBoardTileIds() {
    const broken = new Set();
    for (const g of getBoardGroups(simBoard)) {
      if (!g.valid) {
        for (const t of g.tiles) broken.add(t.id);
      }
    }
    return broken;
  }

  function findCleanParkingCell(avoidRow, avoidCellsSet) {
    let best = null;
    let bestScore = Infinity;
    for (let r = 0; r < GRID_ROWS; r++) {
      for (let c = 0; c < GRID_COLS; c++) {
        if (simBoard[r][c]) continue;
        if (avoidCellsSet.has(`${r},${c}`)) continue;
        const sameRowPen = r === avoidRow ? 30 : 0;
        const edgePref = Math.min(r, GRID_ROWS - 1 - r) * 2;
        const score = sameRowPen + edgePref + Math.abs(c - Math.floor(GRID_COLS / 2)) * 0.2;
        if (score < bestScore) {
          bestScore = score;
          best = { r, c };
        }
      }
    }
    if (best) return best;
    for (let r = 0; r < GRID_ROWS; r++) {
      for (let c = 0; c < GRID_COLS; c++) {
        if (!simBoard[r][c]) return { r, c };
      }
    }
    return null;
  }

  function doMoveBoardTile(tile, toR, toC) {
    const cur = curPosById.get(tile.id);
    if (!cur || (cur.r === toR && cur.c === toC)) return false;
    simBoard[cur.r][cur.c] = null;
    simBoard[toR][toC] = cur.tile;
    curPosById.set(tile.id, { r: toR, c: toC, tile: cur.tile });
    actions.push({ type: 'moveBoard', tile: cur.tile, fromR: cur.r, fromC: cur.c, toR, toC });
    return true;
  }

  function doPlaceRackTile(tile, toR, toC) {
    simBoard[toR][toC] = tile;
    curPosById.set(tile.id, { r: toR, c: toC, tile });
    actions.push({ type: 'placeRack', tile, toR, toC });
  }

  function isGroupComplete(tg) {
    for (let i = 0; i < tg.tiles.length; i++) {
      const cell = simBoard[tg.row][tg.startCol + i];
      if (!cell || cell.id !== tg.tiles[i].id) return false;
    }
    return true;
  }

  const remainingGroups = targetGroups.filter((tg) => !isGroupComplete(tg));

  // 한 세트(런/그룹)씩 사람이 조합하는 순서대로 완성해 나감
  // - 방금 타일을 빼서 잠시 깨진(빨간) 세트가 있으면 다른 세트로 넘어가기 전에 즉시 그 세트부터 완성!
  while (remainingGroups.length > 0) {
    const brokenIds = getCurrentlyBrokenBoardTileIds();
    const unfinishedCellsByGroup = new Map();
    for (const g of remainingGroups) {
      const set = new Set();
      for (let i = 0; i < g.tiles.length; i++) set.add(`${g.row},${g.startCol + i}`);
      unfinishedCellsByGroup.set(g, set);
    }

    let bestIdx = 0;
    let bestPriority = Infinity;

    for (let idx = 0; idx < remainingGroups.length; idx++) {
      const tg = remainingGroups[idx];
      const tgTileIds = new Set(tg.tiles.map((t) => t.id));
      let blockers = 0;
      let fixesBroken = 0;
      for (let i = 0; i < tg.tiles.length; i++) {
        const occ = simBoard[tg.row][tg.startCol + i];
        if (occ && !tgTileIds.has(occ.id)) blockers++;
        if (brokenIds.has(tg.tiles[i].id)) fixesBroken++;
      }

      let freesOthers = 0;
      let moveCount = 0;
      for (let i = 0; i < tg.tiles.length; i++) {
        const t = tg.tiles[i];
        const destR = tg.row;
        const destC = tg.startCol + i;
        if (usedRackIds.has(t.id)) {
          moveCount++;
        } else {
          const cur = curPosById.get(t.id);
          if (cur && (cur.r !== destR || cur.c !== destC)) {
            moveCount++;
            const curKey = `${cur.r},${cur.c}`;
            for (const other of remainingGroups) {
              if (other === tg) continue;
              if (unfinishedCellsByGroup.get(other).has(curKey)) {
                freesOthers++;
                break;
              }
            }
          }
        }
      }

      const isPureRack = tg.tiles.every((t) => usedRackIds.has(t.id));
      // 1순위: 방금 타일을 빼서 깨진(빨간) 보드 세트를 즉시 완성해 정상 복구
      // 2순위: 방해 타일이 없으면서(blockers === 0) 다른 세트의 자리를 비워주는 세트
      // 3순위: 방해 타일이 없는 세트 -> 순수 손패 세트 순
      const priority = blockers * 1000 - fixesBroken * 550 - freesOthers * 220 + (isPureRack ? 45 : 0) + moveCount * 2;
      if (priority < bestPriority) {
        bestPriority = priority;
        bestIdx = idx;
      }
    }

    const tg = remainingGroups.splice(bestIdx, 1)[0];
    if (isGroupComplete(tg)) continue;

    const tgTileIds = new Set(tg.tiles.map((t) => t.id));
    const tgCells = new Set();
    for (let i = 0; i < tg.tiles.length; i++) tgCells.add(`${tg.row},${tg.startCol + i}`);
    const startActionLen = actions.length;

    // 1. 이 세트 자리에 끼어 있는 다른 세트의 타일(blocker)만 비움
    for (let i = 0; i < tg.tiles.length; i++) {
      const r = tg.row;
      const c = tg.startCol + i;
      const occ = simBoard[r][c];
      if (!occ || tgTileIds.has(occ.id)) continue;

      const occTgt = targetPosById.get(occ.id);
      if (occTgt && !simBoard[occTgt.r][occTgt.c]) {
        doMoveBoardTile(occ, occTgt.r, occTgt.c);
      } else {
        const park = findCleanParkingCell(r, tgCells);
        if (park) doMoveBoardTile(occ, park.r, park.c);
      }
    }

    // 2. 새 빈 공간에서 손패 + 바닥 패를 조합하는 경우: 손패를 먼저 놓고 바닥 패를 빼서 붙이는 사람 방식 순서!
    let hasTileAlreadyInRow = false;
    let shiftRightCount = 0;
    let shiftLeftCount = 0;
    for (let i = 0; i < tg.tiles.length; i++) {
      const cur = curPosById.get(tg.tiles[i].id);
      if (cur && cur.r === tg.row) {
        hasTileAlreadyInRow = true;
        if (cur.c < tg.startCol + i) shiftRightCount++;
        else if (cur.c > tg.startCol + i) shiftLeftCount++;
      }
    }

    const order = [];
    const hasBothRackAndBoard = tg.tiles.some((t) => usedRackIds.has(t.id)) && tg.tiles.some((t) => !usedRackIds.has(t.id));
    if (!hasTileAlreadyInRow && hasBothRackAndBoard) {
      // 손패 타일을 왼쪽->오른쪽 먼저 배치한 뒤, 필요한 바닥 타일을 빼서 붙여 완성
      for (let i = 0; i < tg.tiles.length; i++) {
        if (usedRackIds.has(tg.tiles[i].id)) order.push(i);
      }
      for (let i = 0; i < tg.tiles.length; i++) {
        if (!usedRackIds.has(tg.tiles[i].id)) order.push(i);
      }
    } else if (shiftRightCount > shiftLeftCount) {
      for (let i = tg.tiles.length - 1; i >= 0; i--) order.push(i);
    } else {
      for (let i = 0; i < tg.tiles.length; i++) order.push(i);
    }

    for (const i of order) {
      const t = tg.tiles[i];
      const destR = tg.row;
      const destC = tg.startCol + i;
      const occ = simBoard[destR][destC];
      if (occ && occ.id === t.id) continue;

      if (occ) {
        const occTgt = targetPosById.get(occ.id);
        if (occTgt && !simBoard[occTgt.r][occTgt.c]) {
          doMoveBoardTile(occ, occTgt.r, occTgt.c);
        } else {
          const park = findCleanParkingCell(destR, tgCells);
          if (park) doMoveBoardTile(occ, park.r, park.c);
        }
      }

      if (usedRackIds.has(t.id) && !curPosById.has(t.id)) {
        doPlaceRackTile(t, destR, destC);
      } else {
        doMoveBoardTile(t, destR, destC);
      }
    }

    if (actions.length > startActionLen) {
      actions[actions.length - 1].setCompleted = true;
    }
  }

  for (const [id, tgt] of targetPosById.entries()) {
    const cell = simBoard[tgt.r][tgt.c];
    if (cell && cell.id === id) continue;
    if (cell) {
      const park = findCleanParkingCell(tgt.r, new Set([`${tgt.r},${tgt.c}`]));
      if (park) doMoveBoardTile(cell, park.r, park.c);
    }
    if (usedRackIds.has(id) && !curPosById.has(id)) {
      doPlaceRackTile(tgt.tile, tgt.r, tgt.c);
    } else {
      doMoveBoardTile(tgt.tile, tgt.r, tgt.c);
    }
  }

  return actions;
}

// 기존 대비 1.5배 느린 자연스러운 사람 속도 애니메이션
function animateAIMoveToTarget(room, ai, targetBoard, usedRackIds, onComplete) {
  const actions = buildAnimatedMoveSteps(room.board, targetBoard, usedRackIds);
  const totalSteps = actions.length;
  const stepDelay = totalSteps <= 4 ? 780 : totalSteps <= 8 ? 630 : totalSteps <= 14 ? 510 : 405;
  const setPause = totalSteps <= 10 ? 630 : 420;
  const startDelay = 540;
  const endPause = 1400;

  const highlightedIds = new Set();
  room.aiStepTimeouts = [];

  let elapsed = startDelay;
  actions.forEach((act, idx) => {
    const scheduledAt = elapsed;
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
    }, scheduledAt);
    room.aiStepTimeouts.push(tId);

    elapsed += stepDelay;
    if (act.setCompleted && idx < actions.length - 1) {
      elapsed += setPause;
    }
  });

  const finishId = setTimeout(() => {
    room.aiStepTimeouts = [];
    if (room.phase !== 'playing' || room.players[room.currentPlayerIndex] !== ai) return;
    room.board = targetBoard;
    ai.rack = ai.rack.map((t) => (t && usedRackIds.has(t.id) ? null : t));
    onComplete();
  }, elapsed + endPause);
  room.aiStepTimeouts.push(finishId);
}

function analyzeOpponentsThreat(room, ai) {
  let minOpponentTiles = Infinity;
  let minOppLeftAfterPlay = Infinity;
  let someoneCanWinNextTurn = false;
  let anyOpponentMelded = false;
  const boardGroups = getBoardGroups(room.board);

  for (const p of room.players) {
    if (p.sessionId === ai.sessionId) continue;
    const oppRack = getRackTiles(p);
    if (oppRack.length < minOpponentTiles) minOpponentTiles = oppRack.length;
    if (p.hasMelded) anyOpponentMelded = true;

    let oppLeft = oppRack.length;
    if (!p.hasMelded) {
      const winMeld = solveFullHandMeldWin(oppRack, true, 16);
      if (winMeld) {
        someoneCanWinNextTurn = true;
        oppLeft = 0;
      } else {
        const meld = solveInitialMeldInternal(oppRack, true, 14, { minimizeTiles: false });
        if (meld) oppLeft = oppRack.length - meld.tilesUsed;
      }
    } else {
      const exactWin = solveExactWinRecombination(boardGroups, oppRack, true, 18);
      if (exactWin) {
        someoneCanWinNextTurn = true;
        oppLeft = 0;
      } else {
        const fast = solveFastBaseline(boardGroups, oppRack, true, { allowJokerDump: true, allowFreeJokerDump: true });
        if (fast) {
          oppLeft = Math.min(oppLeft, oppRack.length - fast.usedCount);
          if (fast.isWin) someoneCanWinNextTurn = true;
        }
      }
    }
    if (oppLeft < minOppLeftAfterPlay) minOppLeftAfterPlay = oppLeft;
  }

  const isFinalRound = room.finalRoundTurnsLeft !== null;
  return {
    minOpponentTiles,
    minOppLeftAfterPlay,
    someoneCanWinNextTurn,
    someoneNearWin: minOppLeftAfterPlay <= 2,
    anyOpponentMelded,
    poolCount: room.pool.length,
    mustAvoidLastCard: room.pool.length === 1,
    isFinalRound,
    isLastTurnOfGame: room.finalRoundTurnsLeft === 1,
    isCriticalEmergency: someoneCanWinNextTurn || isFinalRound,
  };
}

function wouldBoardGiftWinToOpponent(room, ai, nextBoard) {
  const curGroups = getBoardGroups(room.board);
  const nextGroups = getBoardGroups(nextBoard);
  for (const p of room.players) {
    if (p.sessionId === ai.sessionId) continue;
    if (!p.hasMelded) continue;
    const oppRack = getRackTiles(p);
    if (oppRack.length > 14) continue;
    const nextExactWin = solveExactWinRecombination(nextGroups, oppRack, true, 14);
    if (nextExactWin) {
      const curExactWin = solveExactWinRecombination(curGroups, oppRack, true, 12);
      if (!curExactWin) return true;
    }
  }
  return false;
}

function wouldBoardHelpOpponent(room, ai, nextBoard, curExtractable) {
  const nextExtractable = countExtractableBoardJokers(nextBoard, 22);
  if (nextExtractable > curExtractable) return true;

  if (wouldOpponentDirectlyStealNewJoker(room, ai, nextBoard)) return true;

  const curGroups = getBoardGroups(room.board);
  const nextGroups = getBoardGroups(nextBoard);
  for (const p of room.players) {
    if (p.sessionId === ai.sessionId) continue;
    if (!p.hasMelded) continue;
    const oppRack = getRackTiles(p);
    if (oppRack.length > 14) continue;

    const nextExactWin = solveExactWinRecombination(nextGroups, oppRack, true, 14);
    if (nextExactWin) {
      const curExactWin = solveExactWinRecombination(curGroups, oppRack, true, 12);
      if (!curExactWin) return true;
    }

    const curFast = solveFastBaseline(curGroups, oppRack, true, { allowJokerDump: true, allowFreeJokerDump: true });
    const nextFast = solveFastBaseline(nextGroups, oppRack, true, { allowJokerDump: true, allowFreeJokerDump: true });
    const curMax = curFast ? curFast.usedCount : 0;
    const nextMax = nextFast ? nextFast.usedCount : 0;
    if (nextMax - curMax >= 2) return true;
  }
  return false;
}

function findSafeSingleTileBuyTurnMove(room, ai, boardGroups, rackTiles, curExtractable, oppExposure, strictNoHelp = true) {
  if (!boardGroups || boardGroups.length === 0 || !rackTiles || rackTiles.length === 0) return null;

  const baseOpt = new Int8Array(53);
  for (const t of rackTiles) baseOpt[tileToType(t)]++;
  const baseSynergy = calcRackKeepSynergy(baseOpt, false);

  let bestMove = null;
  let bestScore = -Infinity;

  for (const t of rackTiles) {
    if (t.isJoker) continue;
    const tp = tileToType(t);
    const afterOpt = new Int8Array(baseOpt);
    afterOpt[tp]--;
    const synergyLoss = baseSynergy - calcRackKeepSynergy(afterOpt, false);
    if (strictNoHelp && synergyLoss > 15) continue;

    const singleMove = solveFastBaseline(boardGroups, [t], false, {
      allowPureRackSets: false,
      maxUseCount: 1,
      maxPureSets: 0,
      allowJokerDump: false,
      allowFreeJokerDump: false,
      oppExposure,
    });
    if (!singleMove || singleMove.usedCount !== 1) continue;
    if (countExtractableBoardJokers(singleMove.nextBoard, 18) > curExtractable) continue;
    if (strictNoHelp) {
      if (wouldBoardHelpOpponent(room, ai, singleMove.nextBoard, curExtractable)) continue;
    } else if (wouldBoardGiftWinToOpponent(room, ai, singleMove.nextBoard)) {
      continue;
    }

    const score = t.num * 10 - synergyLoss * 8 - (oppExposure ? oppExposure[tp] * 3 : 0);
    if (score > bestScore) {
      bestScore = score;
      bestMove = singleMove;
    }
  }

  return bestMove;
}

function calcRemainingPenaltyForMove(rackTiles, usedRackIds) {
  let sum = 0;
  for (const t of rackTiles) {
    if (usedRackIds.has(t.id)) continue;
    sum += t.isJoker ? 50 : t.num;
  }
  return sum;
}

function executeAITurn(room) {
  const ai = room.players[room.currentPlayerIndex];
  if (!ai || room.phase !== 'playing') return;
  if (!ai.isAI && !ai.hasLeft && ai.connected) return;

  const actorLabel = ai.isAI ? ai.name : `${ai.name}(🤖 AI대리)`;
  const rackTiles = getRackTiles(ai);
  const threat = analyzeOpponentsThreat(room, ai);
  const oppExposure = buildOpponentExposureMap(room, ai);
  const hasRackJoker = rackTiles.some((t) => t.isJoker);
  const curExtractable = countExtractableBoardJokers(room.board, 22);
  const aiStyle = ai.aiStyle || 'medium'; // 'medium'(중간) | 'conservative'(적음)

  if (!ai.hasMelded) {
    let chosenMeld = solveFullHandMeldWin(rackTiles, false, 40);
    if (!chosenMeld && hasRackJoker) {
      chosenMeld = solveFullHandMeldWin(rackTiles, true, 45);
    }

    if (!chosenMeld) {
      const meld = solveInitialMeldInternal(rackTiles, false, 65, {
        minimizeTiles: !threat.isLastTurnOfGame,
        allowJokerDump: threat.isFinalRound,
        allowFreeJokerDump: threat.isLastTurnOfGame,
        oppExposure,
      });
      // 마지막 카드(1장 남음)를 집지 않기 위해서도, 혹은 위기 시에도 잠금 조커 첫 등록 허용
      const meldWithJoker = ((threat.isCriticalEmergency || threat.mustAvoidLastCard) && hasRackJoker)
        ? solveInitialMeldInternal(rackTiles, true, 65, {
            minimizeTiles: !threat.isLastTurnOfGame,
            allowJokerDump: true,
            allowFreeJokerDump: threat.isLastTurnOfGame,
            oppExposure,
          })
        : null;

      if (meld) {
        chosenMeld = meld;
      } else if (meldWithJoker) {
        chosenMeld = meldWithJoker;
      }
    }

    if (chosenMeld && chosenMeld.sets.length > 0) {
      const simBoard = cloneBoard(room.board);
      const placedIds = new Set();
      let ok = true;

      for (const tiles of chosenMeld.sets) {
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

      const unlocksJoker = !chosenMeld.isWin && !threat.isLastTurnOfGame && (
        countExtractableBoardJokers(simBoard, 24) > curExtractable ||
        wouldOpponentDirectlyStealNewJoker(room, ai, simBoard)
      );
      const safeToPlay = !unlocksJoker && (
        chosenMeld.isWin ||
        threat.isCriticalEmergency ||
        (threat.mustAvoidLastCard ? !wouldBoardGiftWinToOpponent(room, ai, simBoard) : !wouldBoardHelpOpponent(room, ai, simBoard, curExtractable))
      );

      if (ok && placedIds.size > 0 && safeToPlay) {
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
            advanceToNextPlayer(room, { msg: `${actorLabel}님이 ${chosenMeld.points}점으로 첫 등록했습니다! 🧠`, tone: 'success' });
          });
          return;
        }
      }
    }
    ai.holdTurns = (ai.holdTurns || 0) + 1;
  } else {
    const boardGroups = getBoardGroups(room.board);

    // 1. 전 보드 MRV Exact-Cover 한방 승리 탐색 (최우선!)
    let winMove = solveExactWinRecombination(boardGroups, rackTiles, false, 55);
    if (!winMove && hasRackJoker) {
      winMove = solveExactWinRecombination(boardGroups, rackTiles, true, 75);
    }
    if (!winMove) {
      const fastWin = solveFastBaseline(boardGroups, rackTiles, hasRackJoker, {
        allowJokerDump: true,
        allowFreeJokerDump: true,
      });
      if (fastWin && fastWin.isWin) winMove = fastWin;
    }

    const isSafeNoJokerUnlockOrWinGift = (m) => {
      if (!m) return false;
      if (m.isWin) return true;
      if (countExtractableBoardJokers(m.nextBoard, 22) > curExtractable) return false;
      if (wouldOpponentDirectlyStealNewJoker(room, ai, m.nextBoard)) return false;
      if (!threat.someoneCanWinNextTurn && wouldBoardGiftWinToOpponent(room, ai, m.nextBoard)) return false;
      return true;
    };

    let finalPlay = null;
    if (winMove && winMove.isWin) {
      finalPlay = winMove;
    } else if (threat.isLastTurnOfGame) {
      // 2. 게임의 진짜 마지막 턴(뒤에 아무도 차례가 없음): 점수 정산 승리를 위해 최대 정리
      const candNoJoker = solveRecombinationPro(boardGroups, rackTiles, false, {
        maxPureSets: Infinity,
        allowJokerDump: true,
        allowFreeJokerDump: true,
        oppExposure,
      });
      const candWithJoker = hasRackJoker
        ? solveRecombinationPro(boardGroups, rackTiles, true, {
            maxPureSets: Infinity,
            allowJokerDump: true,
            allowFreeJokerDump: true,
            oppExposure,
          })
        : null;
      if (candNoJoker && candWithJoker) {
        finalPlay = calcRemainingPenaltyForMove(rackTiles, candWithJoker.usedRackIds) < calcRemainingPenaltyForMove(rackTiles, candNoJoker.usedRackIds)
          ? candWithJoker
          : candNoJoker;
      } else {
        finalPlay = candWithJoker || candNoJoker;
      }
    } else if (threat.mustAvoidLastCard) {
      // 3. ★ 마지막 카드(더미 1장 남음) 절대 회피 로직 ★
      //    고립 1장 -> 아무 1장 -> 1~2장 붙이기 -> 1세트 내기 -> 안전한 재조합 -> (최후수단) 잠금 조커 순으로 찾아 마지막 카드를 안 집음!
      finalPlay = findSafeSingleTileBuyTurnMove(room, ai, boardGroups, rackTiles, curExtractable, oppExposure, true);
      if (!finalPlay) {
        finalPlay = findSafeSingleTileBuyTurnMove(room, ai, boardGroups, rackTiles, curExtractable, oppExposure, false);
      }
      if (!finalPlay) {
        const m1 = solveRecombinationPro(boardGroups, rackTiles, false, {
          maxPureSets: 0,
          maxUseCount: 2,
          allowFreeJokerDump: false,
          curExtractableJokers: curExtractable,
          oppExposure,
        });
        if (isSafeNoJokerUnlockOrWinGift(m1)) finalPlay = m1;
      }
      if (!finalPlay) {
        const m2 = solveRecombinationPro(boardGroups, rackTiles, false, {
          maxPureSets: 1,
          maxUseCount: 4,
          allowFreeJokerDump: false,
          curExtractableJokers: curExtractable,
          oppExposure,
        });
        if (isSafeNoJokerUnlockOrWinGift(m2)) finalPlay = m2;
      }
      if (!finalPlay) {
        const m3 = solveRecombinationPro(boardGroups, rackTiles, false, {
          maxPureSets: 1,
          allowFreeJokerDump: false,
          curExtractableJokers: curExtractable,
          oppExposure,
        });
        if (isSafeNoJokerUnlockOrWinGift(m3)) finalPlay = m3;
      }
      if (!finalPlay && hasRackJoker) {
        const m4 = solveRecombinationPro(boardGroups, rackTiles, true, {
          maxPureSets: 1,
          maxUseCount: 4,
          allowJokerDump: true,
          allowFreeJokerDump: false,
          curExtractableJokers: curExtractable,
          oppExposure,
        });
        if (isSafeNoJokerUnlockOrWinGift(m4)) finalPlay = m4;
      }
    } else if (threat.isFinalRound || threat.someoneCanWinNextTurn) {
      // 4. 파이널 라운드(뒤 차례 상대 존재) 또는 상대 다음 턴 우승 확실 시
      const candNoJoker = solveRecombinationPro(boardGroups, rackTiles, false, {
        maxPureSets: 1,
        maxUseCount: threat.isFinalRound ? Infinity : 3,
        allowJokerDump: true,
        allowFreeJokerDump: false,
        curExtractableJokers: curExtractable,
        oppExposure,
      });
      const candWithJoker = hasRackJoker
        ? solveRecombinationPro(boardGroups, rackTiles, true, {
            maxPureSets: 1,
            maxUseCount: threat.isFinalRound ? Infinity : 3,
            allowJokerDump: true,
            allowFreeJokerDump: false,
            curExtractableJokers: curExtractable,
            oppExposure,
          })
        : null;

      const validNoJoker = isSafeNoJokerUnlockOrWinGift(candNoJoker) ? candNoJoker : null;
      const validWithJoker = isSafeNoJokerUnlockOrWinGift(candWithJoker) ? candWithJoker : null;

      if (validNoJoker && validWithJoker) {
        finalPlay = calcRemainingPenaltyForMove(rackTiles, validWithJoker.usedRackIds) < calcRemainingPenaltyForMove(rackTiles, validNoJoker.usedRackIds)
          ? validWithJoker
          : validNoJoker;
      } else {
        finalPlay = validWithJoker || validNoJoker;
      }
    } else if (threat.poolCount > 1 && threat.poolCount <= 5) {
      // 5. 더미가 적게 남았을 때(2~5장): 메이드 패를 아끼며 고립 사석 1장으로 턴 벌기
      finalPlay = findSafeSingleTileBuyTurnMove(room, ai, boardGroups, rackTiles, curExtractable, oppExposure, true);
    } else if (threat.someoneNearWin) {
      // 6. 상대가 1~2장 남기고 끝내기 직전일 때 본인도 1장 이하로 줄여 압박 가능한 경우에만 소량 투하
      const nearMove = solveRecombinationPro(boardGroups, rackTiles, false, {
        maxPureSets: 1,
        maxUseCount: 3,
        allowFreeJokerDump: false,
        curExtractableJokers: curExtractable,
        oppExposure,
      });
      if (
        nearMove &&
        rackTiles.length - nearMove.usedCount <= 1 &&
        !wouldBoardHelpOpponent(room, ai, nearMove.nextBoard, curExtractable)
      ) {
        finalPlay = nearMove;
      }
    } else {
      // 7. 평상시 사람 같은 플레이 — AI별 랜덤 스타일('medium': 중간 / 'conservative': 적음)
      const isMedium = aiStyle === 'medium';
      const playProb = isMedium
        ? (rackTiles.length >= 10 ? 0.55 : rackTiles.length >= 7 ? 0.42 : 0.28)
        : (rackTiles.length >= 13 ? 0.30 : 0.18);

      if (Math.random() < playProb) {
        let normalMove = null;
        if (isMedium) {
          // 중간 스타일: 사람처럼 메이드된 1세트(최대 4장 이하) 또는 1~3장 붙이기를 적당히 내려놓음
          normalMove = solveRecombinationPro(boardGroups, rackTiles, false, {
            maxPureSets: 1,
            maxUseCount: rackTiles.length >= 9 ? 4 : 3,
            allowFreeJokerDump: false,
            curExtractableJokers: curExtractable,
            oppExposure,
          });
        } else {
          // 적음 스타일: 고립 사석 1장 붙이기를 우선하고, 없으면 3장 이하 1세트만 가끔 내려놓음
          if (Math.random() < 0.55) {
            normalMove = findSafeSingleTileBuyTurnMove(room, ai, boardGroups, rackTiles, curExtractable, oppExposure, true);
          }
          if (!normalMove) {
            normalMove = solveRecombinationPro(boardGroups, rackTiles, false, {
              maxPureSets: 1,
              maxUseCount: 3,
              allowFreeJokerDump: false,
              curExtractableJokers: curExtractable,
              oppExposure,
            });
          }
        }

        if (normalMove && !wouldBoardHelpOpponent(room, ai, normalMove.nextBoard, curExtractable)) {
          finalPlay = normalMove;
        }
      }
    }

    if (finalPlay && !finalPlay.isWin && !threat.isLastTurnOfGame) {
      if (
        countExtractableBoardJokers(finalPlay.nextBoard, 24) > curExtractable ||
        wouldOpponentDirectlyStealNewJoker(room, ai, finalPlay.nextBoard)
      ) {
        finalPlay = null;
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
