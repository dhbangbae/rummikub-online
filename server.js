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

  const tier1Exact = [];    // ID 구성이 완전히 동일한 기존 그룹 (제자리 고정)
  const tier2Extended = []; // 기존 그룹에 타일이 붙거나 조커가 교체된 그룹 (제자리 확장 시도)
  const tier3New = [];      // 새로 생성/재조합된 세트 (빈 공간에 배치)

  for (const cs of concreteSets) {
    const csIdSet = new Set(cs.map((t) => t.id));

    // 1. 완전 동일 그룹 매칭
    const exactMatch = origEntries.find(
      (oe) => !oe.used && oe.tiles.length === cs.length && oe.tiles.every((t) => csIdSet.has(t.id))
    );
    if (exactMatch) {
      exactMatch.used = true;
      tier1Exact.push({ tiles: exactMatch.tiles, row: exactMatch.row, col: exactMatch.startCol });
      continue;
    }

    // 2. 기존 그룹 확장 / 조커 스왑 매칭 (기존 타일 대부분이 유지된 경우)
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

  // Tier 1: 기존 위치 그대로 고정 배치
  for (const item of tier1Exact) {
    if (isAreaFreeWithGap(newBoard, item.row, item.col, item.tiles.length)) {
      for (let i = 0; i < item.tiles.length; i++) {
        newBoard[item.row][item.col + i] = item.tiles[i];
      }
    } else {
      tier3New.push(item.tiles);
    }
  }

  // Tier 2: 기존 그룹을 원래 위치에서 좌/우 확장 배치 (주변 간격 여유 있을 때만)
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

  // Tier 3: 새로 생성되거나 제자리 확장이 막힌 세트만 빈 공간에 배치
  for (const tiles of tier3New) {
    const spot = findEmptySpotOnBoard(newBoard, tiles.length);
    if (!spot) {
      // 보드가 너무 꽉 차서 도저히 빈 자리가 없을 때만 최후의 수단으로 전체 재정렬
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
      if (n + 1 < 13 && remOpt[base + n + 1] > 0) score += 8;
      if (n + 2 < 13 && remOpt[base + n + 2] > 0) score += 4;
    }
  }
  for (let n = 0; n < 13; n++) {
    let distinctColors = 0;
    for (let c = 0; c < 4; c++) {
      if (remOpt[c * 13 + n] > 0) distinctColors++;
    }
    if (distinctColors === 2) score += 7;
    else if (distinctColors >= 3) score += 16;
  }
  score += remOpt[JOKER_TYPE] * 180;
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

  // 4-tile group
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

  // 3-tile groups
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

  // Runs of length 3..6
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
      const score = (isWin ? 1000000 : 0) + curTiles * 180 + curPoints * 3 + keepSynergy - curJokers * 350;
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
    const score = cnt * 200 + pts * 3 + calcRackKeepSynergy(opt) - jokers * 350;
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

function extendMetaListWithRack(sets, remOpt) {
  let extraCount = 0;
  let extraPts = 0;
  const extensions = sets.map(() => ({ left: [], right: [] }));

  let extended = true;
  while (extended) {
    extended = false;
    for (let i = 0; i < sets.length; i++) {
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

function solveFastBaseline(boardGroups, rackTiles, allowRackJoker) {
  const boardMetas = boardGroups.map((g) => getSetMetaFromTiles(g.tiles));
  if (boardMetas.some((m) => !m)) return null;

  const opt = new Int8Array(53);
  for (const t of rackTiles) {
    if (!allowRackJoker && t.isJoker) continue;
    opt[tileToType(t)]++;
  }

  // 바닥 조커 교체(스틸) 시도
  let stolenBoardJokers = 0;
  const swapHistory = new Map(); // boardIdx -> { jIdx, neededTp, prevTypes }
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
  let extRes = extendMetaListWithRack(workingMetas, tmpOpt);
  let pureRes = solvePureSetsOnOpt(tmpOpt, stolenBoardJokers > 0 || allowRackJoker, 18);
  for (const s of pureRes.sets) {
    for (const tp of s.types) tmpOpt[tp]--;
  }
  const jWinRes = appendRackJokerIfWinning(workingMetas, extRes.extensions, tmpOpt, allowRackJoker);

  const rackJokersTotal = allowRackJoker ? rackTiles.filter((t) => t.isJoker).length : 0;
  if (stolenBoardJokers > 0 && tmpOpt[JOKER_TYPE] > rackJokersTotal) {
    // 스틸한 바닥 조커가 보드로 재투입되지 못했으면 스틸 롤백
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
    extRes = extendMetaListWithRack(workingMetas, tmpOpt);
    pureRes = solvePureSetsOnOpt(tmpOpt, allowRackJoker, 18);
    for (const s of pureRes.sets) {
      for (const tp of s.types) tmpOpt[tp]--;
    }
    appendRackJokerIfWinning(workingMetas, extRes.extensions, tmpOpt, allowRackJoker);
  }

  // 실제 손패 소모량 계산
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

  const nextBoard = placeConcreteSetsPreservingBoard(boardGroups, concreteSets);
  if (!nextBoard) return null;
  if (!getBoardGroups(nextBoard).every((g) => g.valid)) return null;

  const isWin = usedRackIds.size === rackTiles.length;
  const keepSynergy = calcRackKeepSynergy(tmpOpt);
  const score = (isWin ? 1000000 : 0) + usedRackIds.size * 200 + usedRackPts * 3 + keepSynergy - usedRackJokers * 350;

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

function solveRecombinationScope(boardGroups, rackTiles, allowRackJoker, maxActiveGroups, timeBudgetMs) {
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
    const remOpt = new Int8Array(opt);
    const activeCopy = currentSets.map((s) => ({ ...s, types: [...s.types] }));
    const activeExt = extendMetaListWithRack(activeCopy, remOpt);

    const untouchedCopy = untouchedMetas.map((m) => ({ ...m, types: [...m.types] }));
    const untouchedExt = extendMetaListWithRack(untouchedCopy, remOpt);

    const pureRes = solvePureSetsOnOpt(remOpt, allowRackJoker, 14);
    for (const s of pureRes.sets) {
      for (const tp of s.types) remOpt[tp]--;
    }

    const jWin = appendRackJokerIfWinning(activeCopy, activeExt.extensions, remOpt, allowRackJoker);

    const totalUsed = usedRackCount + activeExt.extraCount + untouchedExt.extraCount + pureRes.count + jWin.count;
    if (totalUsed <= 0) return;

    const totalPts = usedRackPts + activeExt.extraPts + untouchedExt.extraPts + pureRes.pts + jWin.pts;
    const totalRackJokers = usedRackJokers + pureRes.jokers + jWin.jokers;
    const isWin = totalUsed === totalRack;
    const keepSynergy = calcRackKeepSynergy(remOpt);
    const score = (isWin ? 1000000 : 0) + totalUsed * 200 + totalPts * 3 + keepSynergy - totalRackJokers * 350;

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

  // 1. 재조합된 activeSets + pureSets 실체화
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

  // 2. untouchedGroups는 원래 타일 객체 그대로 유지하고 확장분만 추가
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

function solveRecombinationPro(boardGroups, rackTiles, allowRackJoker) {
  const candidates = [];

  const fast = solveFastBaseline(boardGroups, rackTiles, allowRackJoker);
  if (fast) candidates.push(fast);

  if (boardGroups.length > 0 && !(fast && fast.isWin && fast.usedRackJokers === 0)) {
    const smallScope = solveRecombinationScope(boardGroups, rackTiles, allowRackJoker, 5, 35);
    if (smallScope) candidates.push(smallScope);

    if (boardGroups.length > 5 && !(smallScope && smallScope.isWin && smallScope.usedRackJokers === 0)) {
      const largeScope = solveRecombinationScope(boardGroups, rackTiles, allowRackJoker, 9, 55);
      if (largeScope) candidates.push(largeScope);
    }
  }

  if (candidates.length === 0) return null;
  candidates.sort((a, b) => b.score - a.score);
  return candidates[0];
}
