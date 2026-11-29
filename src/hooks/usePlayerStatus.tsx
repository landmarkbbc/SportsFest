import { createContext, useContext, useEffect, useMemo, useState } from 'react';
import {
  Bracket,
  Game,
  GamePairs,
  Player,
  TeamId,
  isMainEntry,
} from '../types/models';
import { getEffectiveLevel } from '../utils/balance';
import { getBracketBaseKey, getBracketDocId } from '../utils/bracket';

export const STATUS_AFTERNOON_START = '12:00';

export type PlayerActivityStatus = 'active' | 'waiting' | 'idle' | 'none';

type TrackedState = 'active' | 'waiting' | 'done';

interface IndexedBracket {
  docId: string;
  gameId: string;
  bracket: Bracket;
  participantIds: Set<string>;
  lostIds: Set<string>;
  hasUndecidedIds: Set<string>;
  teamsInMatch: Set<TeamId>;
  teamMatchUndecided: boolean;
  hasDecidedOrDraw: boolean;
}

function getManilaNowSeconds(): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Manila',
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(new Date());
  const getNum = (type: string) =>
    Number(parts.find((p) => p.type === type)?.value ?? '0');
  const hour = getNum('hour') % 24;
  const minute = getNum('minute');
  const second = getNum('second');
  return hour * 3600 + minute * 60 + second;
}

function parseTimeToSeconds(hhmm: string): number {
  const [hStr, mStr] = hhmm.split(':');
  const h = Number(hStr);
  const m = Number(mStr);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return 0;
  return h * 3600 + m * 60;
}

const AFTERNOON_CUTOFF_SECONDS = parseTimeToSeconds(STATUS_AFTERNOON_START);

export function computePlayerStatusMap(
  players: readonly Player[],
  games: readonly Game[],
  bracketsByGameId: ReadonlyMap<string, Bracket>,
  pairsByGameId: ReadonlyMap<string, GamePairs>,
  afternoonStarted: boolean = getManilaNowSeconds() >= AFTERNOON_CUTOFF_SECONDS
): Map<string, PlayerActivityStatus> {
  const gameById = new Map(games.map((g) => [g.id, g]));

  const pairByGamePlayer = new Map<
    string,
    Map<string, { pairId: string; withdrawn: boolean }>
  >();
  for (const [gameId, gp] of pairsByGameId.entries()) {
    const pMap = new Map<string, { pairId: string; withdrawn: boolean }>();
    for (const pair of gp.pairs) {
      for (const m of pair.members) {
        pMap.set(m.playerId, { pairId: pair.id, withdrawn: Boolean(m.withdrawn) });
      }
    }
    pairByGamePlayer.set(gameId, pMap);
  }

  const indexedByDocId = new Map<string, IndexedBracket>();
  const bracketsByPlayerId = new Map<string, IndexedBracket[]>();

  const addPlayerBracket = (playerId: string, info: IndexedBracket) => {
    let list = bracketsByPlayerId.get(playerId);
    if (!list) {
      list = [];
      bracketsByPlayerId.set(playerId, list);
    }
    list.push(info);
  };

  for (const [docId, bracket] of bracketsByGameId.entries()) {
    const baseKey = getBracketBaseKey(docId);
    const divIdx = baseKey.lastIndexOf('__L');
    const gameId = divIdx > 0 ? baseKey.slice(0, divIdx) : baseKey;
    const game = gameById.get(gameId);
    if (!game || game.type === 'mass') continue;

    const participantIds = new Set<string>();
    const lostIds = new Set<string>();
    const hasUndecidedIds = new Set<string>();
    const teamsInMatch = new Set<TeamId>();
    let teamMatchUndecided = false;
    let hasDecidedOrDraw = false;

    for (const m of bracket.matches) {
      if (m.a?.playerId) participantIds.add(m.a.playerId);
      if (m.b?.playerId) participantIds.add(m.b.playerId);

      if (!m.bye && (m.winner !== null || (m.drawCount ?? 0) > 0)) {
        hasDecidedOrDraw = true;
      }

      if (bracket.format === 'teammatch') {
        if (m.a?.team) teamsInMatch.add(m.a.team);
        if (m.b?.team) teamsInMatch.add(m.b.team);
        if (m.winner === null) teamMatchUndecided = true;
      } else if (bracket.format === 'elimination') {
        if (!m.bye && (m.winner === 'a' || m.winner === 'b')) {
          const loserId = m.winner === 'a' ? m.b?.playerId : m.a?.playerId;
          if (loserId) lostIds.add(loserId);
        }
      } else if (bracket.format === 'roundrobin') {
        if (m.winner === null) {
          if (m.a?.playerId) hasUndecidedIds.add(m.a.playerId);
          if (m.b?.playerId) hasUndecidedIds.add(m.b.playerId);
        }
      }
    }

    const info: IndexedBracket = {
      docId,
      gameId,
      bracket,
      participantIds,
      lostIds,
      hasUndecidedIds,
      teamsInMatch,
      teamMatchUndecided,
      hasDecidedOrDraw,
    };
    indexedByDocId.set(docId, info);

    if (game.type === 'pairs') {
      const pMap = pairByGamePlayer.get(gameId);
      if (pMap) {
        for (const [pId, pInfo] of pMap.entries()) {
          if (participantIds.has(pInfo.pairId)) {
            addPlayerBracket(pId, info);
          }
        }
      }
    } else if (bracket.format !== 'teammatch') {
      for (const pId of participantIds) {
        addPlayerBracket(pId, info);
      }
    }
  }

  function evaluate(
    player: Player,
    game: Game,
    info: IndexedBracket | undefined
  ): TrackedState {
    if (game.session === 'afternoon' && !afternoonStarted) {
      if (!info || !info.hasDecidedOrDraw) {
        return 'done';
      }
    }

    if (!info) return 'waiting';
    const { bracket } = info;
    if (bracket.format === 'teammatch') {
      if (player.team === null || !info.teamsInMatch.has(player.team)) {
        return 'done';
      }
      return info.teamMatchUndecided ? 'active' : 'done';
    }

    let participantKey = player.id;
    if (game.type === 'pairs') {
      const pairInfo = pairByGamePlayer.get(game.id)?.get(player.id);
      if (!pairInfo || pairInfo.withdrawn) return 'done';
      participantKey = pairInfo.pairId;
    }

    if (!info.participantIds.has(participantKey)) return 'done';

    if (bracket.format === 'elimination') {
      if (bracket.status === 'complete' || info.lostIds.has(participantKey)) {
        return 'done';
      }
      return 'active';
    }

    return bracket.status !== 'complete' && info.hasUndecidedIds.has(participantKey)
      ? 'active'
      : 'done';
  }

  const result = new Map<string, PlayerActivityStatus>();

  for (const player of players) {
    let hasActive = false;
    let hasWaiting = false;
    let hasTracked = false;
    const seenDocIds = new Set<string>();

    for (const entry of player.entries) {
      if (!isMainEntry(entry)) continue;
      const game = gameById.get(entry.gameId);
      if (!game || game.type === 'mass') continue;

      const docId = getBracketDocId(
        game.id,
        game.hasDivisions ? getEffectiveLevel(entry) : null,
        'main'
      );
      if (seenDocIds.has(docId)) continue;
      seenDocIds.add(docId);
      hasTracked = true;

      const state = evaluate(player, game, indexedByDocId.get(docId));
      if (state === 'active') hasActive = true;
      else if (state === 'waiting') hasWaiting = true;
    }

    const extraBrackets = bracketsByPlayerId.get(player.id);
    if (extraBrackets) {
      for (const info of extraBrackets) {
        if (seenDocIds.has(info.docId)) continue;
        seenDocIds.add(info.docId);
        const game = gameById.get(info.gameId);
        if (!game || game.type === 'mass') continue;
        hasTracked = true;

        const state = evaluate(player, game, info);
        if (state === 'active') hasActive = true;
        else if (state === 'waiting') hasWaiting = true;
      }
    }

    result.set(
      player.id,
      hasActive ? 'active' : hasWaiting ? 'waiting' : hasTracked ? 'idle' : 'none'
    );
  }

  return result;
}

const EMPTY_STATUS_MAP = new Map<string, PlayerActivityStatus>();

const PlayerStatusContext = createContext<ReadonlyMap<string, PlayerActivityStatus>>(
  EMPTY_STATUS_MAP
);

export const PlayerStatusProvider = PlayerStatusContext.Provider;

export function usePlayerStatuses(
  players: readonly Player[],
  games: readonly Game[],
  bracketsByGameId: ReadonlyMap<string, Bracket>,
  pairsByGameId: ReadonlyMap<string, GamePairs>
): Map<string, PlayerActivityStatus> {
  const [afternoonStarted, setAfternoonStarted] = useState<boolean>(
    () => getManilaNowSeconds() >= AFTERNOON_CUTOFF_SECONDS
  );

  useEffect(() => {
    let exactTimerId: number | undefined;

    const syncCutoff = () => {
      const nowSec = getManilaNowSeconds();
      const passed = nowSec >= AFTERNOON_CUTOFF_SECONDS;
      setAfternoonStarted((prev) => (prev === passed ? prev : passed));

      if (exactTimerId !== undefined) {
        window.clearTimeout(exactTimerId);
        exactTimerId = undefined;
      }
      if (!passed) {
        const msUntilCutoff = Math.max(50, (AFTERNOON_CUTOFF_SECONDS - nowSec) * 1000 + 50);
        exactTimerId = window.setTimeout(syncCutoff, msUntilCutoff);
      }
    };

    syncCutoff();
    const intervalId = window.setInterval(syncCutoff, 30_000);

    return () => {
      window.clearInterval(intervalId);
      if (exactTimerId !== undefined) {
        window.clearTimeout(exactTimerId);
      }
    };
  }, []);

  return useMemo(
    () =>
      computePlayerStatusMap(
        players,
        games,
        bracketsByGameId,
        pairsByGameId,
        afternoonStarted
      ),
    [players, games, bracketsByGameId, pairsByGameId, afternoonStarted]
  );
}

export function usePlayerStatus(playerId?: string | null): PlayerActivityStatus {
  const map = useContext(PlayerStatusContext);
  if (!playerId) return 'none';
  return map.get(playerId) ?? 'none';
}
