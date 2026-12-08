import { buildCardDetailLookup } from '../../utils/card/cardDetails';
import { generatedCatalogFixture } from '../../test/generatedCatalogFixture';
import { undoBoard, undoFixtures, undoOperations } from '../../utils/gameBoard/testing/undoFixtures';
import { getBoardUnits } from '../../utils/gameBoard/gameBoardMultiSelection';
import { act, fireEvent, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SyncMessage } from '../../types/sync';
import { applyGameSyncEvent } from '../../utils/gameBoard/gameSyncReducer';
import { buildGameBoardNetworkSnapshotState } from '../../utils/gameBoard/snapshot/gameBoardSnapshot';
import {
  mockPeerJs,
  renderHarness,
  renderResumedHostHarness,
  installMockCatalogFetch,
  flushCatalogEffects,
  createCatalogCard,
  connectGuest,
  connectHostWithGuestAndSpectator,
  buildSyncState,
  seedHostSavedSession,
} from './gameBoardTestUtils';

describe('useGameBoardLogic P2P reconnect', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mockPeerJs.reset();
    window.sessionStorage.clear();
  });

  afterEach(() => {
    act(() => {
      vi.runOnlyPendingTimers();
    });
    vi.useRealTimers();
  });

  it('broadcasts a pending host end request and advances once after a duplicated guest release', () => {
    renderResumedHostHarness({ gameStatus: 'playing', turnPlayer: 'host', endStop: { host: false, guest: true } });
    const peer = mockPeerJs.peers[0];
    const guest = mockPeerJs.createConnection('guest');
    const spectator = mockPeerJs.createConnection('spectator', { connectionRole: 'spectator' });
    act(() => {
      peer.emit('open');
      peer.emit('connection', guest); guest.open = true; guest.emit('open');
      peer.emit('connection', spectator); spectator.open = true; spectator.emit('open');
    });
    guest.send.mockClear(); spectator.send.mockClear();
    act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Damage Host' }));
      fireEvent.click(screen.getByRole('button', { name: 'Host End Turn' }));
    });
    const snapshot = (conn: typeof guest) => conn.send.mock.calls.map(([message]) => message as SyncMessage)
      .findLast(message => message.type === 'STATE_SNAPSHOT');
    expect(snapshot(guest)).toMatchObject({ state: { turnPlayer: 'host', pendingEndTurn: 'host', networkHasUndoableCardMove: true } });
    expect(snapshot(spectator)).toMatchObject({ state: { turnPlayer: 'host', pendingEndTurn: 'host', networkHasUndoableCardMove: true } });
    guest.send.mockClear(); spectator.send.mockClear();
    const release = { type: 'EVENT', event: { id: 'release', type: 'SET_END_STOP', actor: 'guest', enabled: false } };
    act(() => { guest.emit('data', release); guest.emit('data', release); });
    expect(snapshot(guest)).toMatchObject({ state: { turnPlayer: 'guest', pendingEndTurn: null, networkHasUndoableCardMove: false, guest: { maxPp: 1 } } });
    expect(spectator.send.mock.calls.filter(([message]) => (message as SyncMessage).type === 'STATE_SNAPSHOT')).toHaveLength(1);
  });

  it('renders image URLs from a received host snapshot before the guest catalog is ready', () => {
    const card = createCatalogCard({ id: 'COLD-001', image: '/cold-guest.png' });
    installMockCatalogFetch([card]).mockReturnValue(new Promise(() => {}));
    const { conn } = connectGuest();
    const state = buildSyncState({ revision: 2, gameStatus: 'playing', cards: [{
      id: 'cold-hand', cardId: card.id, name: card.name, image: card.image,
      owner: 'guest', zone: 'hand-guest', isTapped: false, isFlipped: false, counters: { atk: 0, hp: 0 },
    }] });
    const snapshot = JSON.parse(JSON.stringify(buildGameBoardNetworkSnapshotState(state, buildCardDetailLookup([card]))));
    act(() => conn.emit('data', { type: 'STATE_SNAPSHOT', source: 'host', state: snapshot }));
    expect(screen.getByTestId('guest-hand-count')).toHaveTextContent('1');
    expect(screen.getByTestId('guest-hand-images')).toHaveTextContent('/cold-guest.png');
    expect(screen.getByTestId('connection-state')).toHaveTextContent('connected');
    expect(state.cards[0].image).toBe('/cold-guest.png');
  });

  it('applies local and incoming events while generated details are pending or fail, without reverting the live board', async () => {
    const card = createCatalogCard({ id: 'WAIT-001', ability_text: 'Verified' });
    const catalog = generatedCatalogFixture([card]);
    let reject!: (error: Error) => void;
    const load = vi.spyOn(catalog, 'loadCards').mockReturnValue(new Promise((_resolve, no) => { reject = no; }));
    installMockCatalogFetch([card]).mockResolvedValue(catalog);
    const base = { cardId: card.id, name: card.name, image: '/custom.png', isTapped: false, isFlipped: true, counters: { atk: 0, hp: 0 } };
    renderResumedHostHarness({ gameStatus: 'playing', phase: 'Main', cards: [
      { ...base, id: 'host-deck', zone: 'mainDeck-host', owner: 'host' },
      { ...base, id: 'guest-deck', zone: 'mainDeck-guest', owner: 'guest' },
    ] });
    const peer = mockPeerJs.peers[0];
    const guest = mockPeerJs.createConnection('guest');
    act(() => { peer.emit('open'); peer.emit('connection', guest); guest.open = true; guest.emit('open'); });
    await flushCatalogEffects();
    expect(load).toHaveBeenCalledExactlyOnceWith([card.id]);
    act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Host Draw' }));
      guest.emit('data', { type: 'EVENT', event: { id: 'pending-detail-move', type: 'MOVE_TOP_CARD_TO_EX', actor: 'guest' } });
    });
    expect(screen.getByTestId('host-hand-count')).toHaveTextContent('1');
    expect(screen.getByTestId('guest-ex-count')).toHaveTextContent('1');
    await act(async () => reject(new Error('old detail group removed')));
    expect(screen.getByTestId('host-hand-count')).toHaveTextContent('1');
    expect(screen.getByTestId('guest-ex-count')).toHaveTextContent('1');
    expect(screen.getByTestId('game-status')).toHaveTextContent('playing');
  });

  it('rejects a guest upload finishing in the same task as a host reset snapshot, then allows a fresh upload across stale/duplicate snapshots', () => {
    const { conn } = connectGuest();
    const preparing = buildSyncState({ revision: 2 });
    act(() => conn.emit('data', { type: 'STATE_SNAPSHOT', source: 'host', state: preparing }));
    const readers: Array<{ onload: ((event: ProgressEvent<FileReader>) => void) | null }> = [];
    const alert = vi.spyOn(window, 'alert').mockImplementation(() => undefined);
    vi.stubGlobal('FileReader', class {
      onload: ((event: ProgressEvent<FileReader>) => void) | null = null;
      readAsText = vi.fn();
      constructor() { readers.push(this); }
    });
    try {
      const upload = () => fireEvent.change(screen.getByTestId('guest-deck-upload-input'), { target: { files: [new File([], 'deck.json')] } });
      const finish = (index: number, text: string) => readers[index].onload?.({ target: { result: text } } as unknown as ProgressEvent<FileReader>);
      const reset = applyGameSyncEvent(preparing, { id: 'host-reset', type: 'RESET_GAME', actor: 'host' });
      const resetSnapshot = buildGameBoardNetworkSnapshotState(reset, {});
      fireEvent.change(screen.getByTestId('guest-deck-upload-input'), { target: { files: [new File([], 'old.json')] } });
      conn.send.mockClear();
      // The live state ref must protect the completion before React rerenders.
      act(() => {
        conn.emit('data', { type: 'STATE_SNAPSHOT', source: 'host', state: resetSnapshot });
        finish(0, '{old-invalid-json');
      });
      expect(alert).not.toHaveBeenCalled();
      expect(conn.send.mock.calls.map(([message]) => message).filter(message => message.type === 'EVENT')).toEqual([]);
      upload();
      act(() => {
        conn.emit('data', { type: 'STATE_SNAPSHOT', source: 'host', state: { ...resetSnapshot, revision: 4 } });
        conn.emit('data', { type: 'STATE_SNAPSHOT', source: 'host', state: preparing });
        conn.emit('data', { type: 'STATE_SNAPSHOT', source: 'host', state: { ...resetSnapshot, revision: 4 } });
        finish(1, JSON.stringify({ mainDeck: [{ id: 'FRESH', name: 'Fresh', image: '', deck_section: 'main' }] }));
      });
      const imports = conn.send.mock.calls.map(([message]) => message).filter(message => message.type === 'EVENT' && message.event.type === 'IMPORT_DECK');
      expect(imports).toHaveLength(1);
      expect(imports[0]).toMatchObject({ event: { actor: 'guest', cards: [expect.objectContaining({ name: 'Fresh', zone: 'mainDeck-guest' })] } });
    } finally {
      vi.unstubAllGlobals();
      alert.mockRestore();
    }
  });

  it.each(['guest', 'host', 'mixed'] as const)('synchronizes a guest batch on %s cards once, including its summary and atomic undo', targetSide => {
    const cards = ['a', 'b'].map(id => ({ id, cardId: id, name: id, image: '', zone: `ex-${targetSide === 'mixed' ? id === 'a' ? 'guest' : 'host' : targetSide}`, owner: targetSide === 'mixed' ? id === 'a' ? 'guest' as const : 'host' as const : targetSide,
      baseCardType: 'follower' as const, isTapped: false, isFlipped: false, counters: { atk: 0, hp: 0 } }));
    renderResumedHostHarness({ gameStatus: 'playing', turnPlayer: 'guest', cards });
    const peer = mockPeerJs.peers[0];
    const guest = mockPeerJs.createConnection('guest');
    const spectator = mockPeerJs.createConnection('spectator', { connectionRole: 'spectator' });
    act(() => {
      peer.emit('open');
      peer.emit('connection', guest); guest.open = true; guest.emit('open');
      peer.emit('connection', spectator); spectator.open = true; spectator.emit('open');
      guest.emit('data', { type: 'REQUEST_SNAPSHOT', lastKnownRevision: 0, source: 'guest' });
    });
    const snapshot = guest.send.mock.calls.map(([message]) => message as SyncMessage).findLast(message => message.type === 'STATE_SNAPSHOT');
    if (snapshot?.type !== 'STATE_SNAPSHOT') throw new Error('Expected initial snapshot');
    const event = { id: 'guest-batch', actor: 'guest', type: 'BOARD_BATCH', action: 'hp-',
      targets: targetSide === 'mixed' ? [...getBoardUnits(snapshot.state.cards, 'host'), ...getBoardUnits(snapshot.state.cards, 'guest')] : getBoardUnits(snapshot.state.cards, targetSide), turnCount: snapshot.state.turnCount, turnPlayer: snapshot.state.turnPlayer };
    guest.send.mockClear(); spectator.send.mockClear();
    act(() => {
      guest.emit('data', { type: 'EVENT', event });
      guest.emit('data', { type: 'EVENT', event });
    });
    const updated = spectator.send.mock.calls.map(([message]) => message as SyncMessage).filter(message => message.type === 'STATE_SNAPSHOT');
    expect(updated).toHaveLength(1);
    expect(updated[0]).toMatchObject({ state: { cards: [expect.objectContaining({ counters: { atk: 0, hp: -1 } }), expect.objectContaining({ counters: { atk: 0, hp: -1 } })] },
      pendingEffects: [{ type: 'BOARD_BATCH_COMPLETED', actor: 'guest', action: 'hp-', count: 2 }] });
    act(() => guest.emit('data', { type: 'EVENT', event: { id: 'undo-batch', type: 'UNDO_CARD_MOVE', actor: 'guest' } }));
    const undone = spectator.send.mock.calls.map(([message]) => message as SyncMessage).findLast(message => message.type === 'STATE_SNAPSHOT');
    expect(undone).toMatchObject({ state: { cards: [expect.objectContaining({ counters: { atk: 0, hp: 0 } }), expect.objectContaining({ counters: { atk: 0, hp: 0 } })] } });
  });

  it.each(['continuous', 'reconnected', 'rolled', 'batch'] as const)('keeps numeric undo grouping authoritative for %s guest operations', scenario => {
    const cards = ['a', 'b'].map((id, index) => ({ id, cardId: id, name: id, image: '', zone: index ? 'field-host' : 'field-guest', owner: index ? 'host' as const : 'guest' as const, isTapped: false, isFlipped: false, counters: { atk: 0, hp: 0 }, baseCardType: 'follower' as const }));
    renderResumedHostHarness({ gameStatus: 'playing', turnPlayer: 'guest', cards });
    const peer = mockPeerJs.peers[0];
    let guest = mockPeerJs.createConnection('guest');
    const spectator = mockPeerJs.createConnection('spectator', { connectionRole: 'spectator' });
    act(() => {
      peer.emit('open');
      peer.emit('connection', guest); guest.open = true; guest.emit('open');
      peer.emit('connection', spectator); spectator.open = true; spectator.emit('open');
      guest.emit('data', { type: 'REQUEST_SNAPSHOT', lastKnownRevision: 0, source: 'guest' });
    });
    const initial = guest.send.mock.calls.map(([message]) => message as SyncMessage).findLast(message => message.type === 'STATE_SNAPSHOT');
    if (initial?.type !== 'STATE_SNAPSHOT') throw new Error('Expected snapshot');
    const event = scenario === 'batch'
      ? { id: 'first', type: 'BOARD_BATCH', actor: 'guest', action: 'atk+', targets: [...getBoardUnits(initial.state.cards, 'host'), ...getBoardUnits(initial.state.cards, 'guest')], turnCount: initial.state.turnCount, turnPlayer: initial.state.turnPlayer }
      : { id: 'first', type: 'MODIFY_PLAYER_STAT', actor: 'guest', playerKey: 'guest', stat: 'hp', delta: 2 };
    act(() => guest.emit('data', { type: 'EVENT', event }));
    if (scenario === 'reconnected') {
      act(() => guest.emit('close'));
      guest = mockPeerJs.createConnection('guest');
      act(() => {
        peer.emit('connection', guest); guest.open = true; guest.emit('open');
        guest.emit('data', { type: 'REQUEST_SNAPSHOT', lastKnownRevision: 0, source: 'guest' });
      });
    }
    if (scenario === 'rolled') act(() => guest.emit('data', { type: 'EVENT', event: { id: 'roll', type: 'ROLL_SHARED_DIE', actor: 'guest' } }));
    spectator.send.mockClear();
    const second = { ...event, id: 'second', ...(scenario === 'batch' ? { action: 'atk+' } : { delta: -1 }) };
    const third = { ...event, id: 'third', ...(scenario === 'batch' ? { action: 'atk-' } : { delta: 2 }) };
    act(() => {
      guest.emit('data', { type: 'EVENT', event: second });
      guest.emit('data', { type: 'EVENT', event: second });
      guest.emit('data', { type: 'EVENT', event: third });
    });
    const updates = spectator.send.mock.calls.map(([message]) => message as SyncMessage).filter(message => message.type === 'STATE_SNAPSHOT');
    expect(updates).toHaveLength(2);
    expect(updates.at(-1)).toMatchObject({ state: { revision: initial.state.revision + 3, networkHasUndoableCardMove: true } });
    act(() => guest.emit('data', { type: 'EVENT', event: { id: 'undo-group', type: 'UNDO_CARD_MOVE', actor: 'guest' } }));
    const undone = spectator.send.mock.calls.map(([message]) => message as SyncMessage).findLast(message => message.type === 'STATE_SNAPSHOT');
    const restoredHp = initial.state.guest.hp + (scenario === 'reconnected' || scenario === 'rolled' ? 2 : 0);
    expect(undone).toMatchObject({ state: { guest: { hp: restoredHp }, cards: [expect.objectContaining({ counters: { atk: 0, hp: 0 } }), expect.objectContaining({ counters: { atk: 0, hp: 0 } })] } });
  });

  it.each(['single', 'batch'] as const)('does not send a completion or unchanged snapshot for a %s numeric boundary at zero', scenario => {
    const cards = ['a', 'b'].map(id => ({ id, cardId: id, name: id, image: '', zone: 'field-host', owner: 'host' as const, isTapped: false, isFlipped: false, counters: { atk: 0, hp: 0 }, baseCardType: 'follower' as const }));
    renderResumedHostHarness({ gameStatus: 'playing', turnPlayer: 'guest', cards });
    const peer = mockPeerJs.peers[0];
    const guest = mockPeerJs.createConnection('guest');
    const spectator = mockPeerJs.createConnection('spectator', { connectionRole: 'spectator' });
    act(() => {
      peer.emit('open');
      peer.emit('connection', guest); guest.open = true; guest.emit('open');
      peer.emit('connection', spectator); spectator.open = true; spectator.emit('open');
      guest.emit('data', { type: 'REQUEST_SNAPSHOT', lastKnownRevision: 0, source: 'guest' });
    });
    const snapshot = guest.send.mock.calls.map(([message]) => message as SyncMessage).findLast(message => message.type === 'STATE_SNAPSHOT');
    if (snapshot?.type !== 'STATE_SNAPSHOT') throw new Error('Expected snapshot');
    const first = scenario === 'batch'
      ? { id: 'first', type: 'BOARD_BATCH', actor: 'guest', action: 'atk+', targets: getBoardUnits(snapshot.state.cards, 'host'), turnCount: snapshot.state.turnCount, turnPlayer: snapshot.state.turnPlayer }
      : { id: 'first', type: 'MODIFY_PLAYER_STAT', actor: 'guest', playerKey: 'guest', stat: 'hp', delta: 1 };
    act(() => guest.emit('data', { type: 'EVENT', event: first }));
    guest.send.mockClear(); spectator.send.mockClear();
    const noop = scenario === 'batch' ? { ...first, id: 'noop', action: 'counter-' } : { ...first, id: 'noop', stat: 'pp', delta: -1 };
    act(() => guest.emit('data', { type: 'EVENT', event: noop }));
    expect(guest.send).not.toHaveBeenCalled();
    expect(spectator.send).not.toHaveBeenCalled();
    act(() => {
      guest.emit('data', { type: 'EVENT', event: { ...first, id: 'second' } });
      guest.emit('data', { type: 'EVENT', event: { id: 'undo', type: 'UNDO_CARD_MOVE', actor: 'guest' } });
    });
    const undone = spectator.send.mock.calls.map(([message]) => message as SyncMessage).findLast(message => message.type === 'STATE_SNAPSHOT');
    expect(undone).toMatchObject({ state: scenario === 'batch' ? { cards: [expect.objectContaining({ counters: { atk: 1, hp: 0 } }), expect.objectContaining({ counters: { atk: 1, hp: 0 } })] } : { guest: { hp: 21 } } });
  });

  it.each(['numeric', 'draw', 'look'] as const)('logs a successful guest %s undo once using only public summary data', scenario => {
    const cards = ['secret-a', 'secret-b'].map(id => ({ id, cardId: `catalog-${id}`, name: `Hidden-${id}`, image: `private-image-${id}`, zone: 'mainDeck-guest', owner: 'guest' as const, isTapped: false, isFlipped: true, counters: { atk: 0, hp: 0 }, baseCardType: 'follower' as const }));
    renderResumedHostHarness({ gameStatus: 'playing', turnPlayer: 'guest', cards });
    const peer = mockPeerJs.peers[0];
    const guest = mockPeerJs.createConnection('guest');
    const spectator = mockPeerJs.createConnection('spectator', { connectionRole: 'spectator' });
    act(() => {
      peer.emit('open');
      peer.emit('connection', guest); guest.open = true; guest.emit('open');
      peer.emit('connection', spectator); spectator.open = true; spectator.emit('open');
      guest.emit('data', { type: 'REQUEST_SNAPSHOT', lastKnownRevision: 0, source: 'guest' });
    });
    act(() => {
      const event = scenario === 'draw' ? { id: 'draw', type: 'DRAW_CARD', actor: 'guest' }
        : scenario === 'look' ? { id: 'look', type: 'RESOLVE_TOP_DECK', actor: 'guest', results: [{ cardId: 'secret-a', action: 'hand' }, { cardId: 'secret-b', action: 'bottom' }] }
        : { id: 'numeric', type: 'MODIFY_PLAYER_STAT', actor: 'guest', playerKey: 'guest', stat: 'hp', delta: 3 };
      guest.emit('data', { type: 'EVENT', event });
      if (scenario === 'numeric') guest.emit('data', { type: 'EVENT', event: { ...event, id: 'numeric-2', delta: -1 } });
    });
    const historyBefore = screen.getByTestId('event-history').textContent;
    const notificationBefore = screen.getByTestId('card-play-message').textContent;
    guest.send.mockClear(); spectator.send.mockClear();
    const undo = { id: 'undo-visible', type: 'UNDO_CARD_MOVE', actor: 'guest' };
    act(() => {
      guest.emit('data', { type: 'EVENT', event: { ...undo, id: 'forged', actor: 'host' } });
      guest.emit('data', { type: 'EVENT', event: undo });
      guest.emit('data', { type: 'EVENT', event: undo });
    });
    const updates = spectator.send.mock.calls.map(([message]) => message as SyncMessage).filter(message => message.type === 'STATE_SNAPSHOT');
    expect(updates).toHaveLength(1);
    const effects = updates[0].pendingEffects;
    expect(effects).toHaveLength(1);
    expect(effects?.[0]).toMatchObject({ type: 'UNDO_COMPLETED', actor: 'guest', summary: { kind: scenario === 'numeric' ? 'player-stat' : scenario === 'look' ? 'look' : 'move' } });
    expect(JSON.stringify(effects)).not.toMatch(/Hidden-|catalog-|private-image-|secret-a|secret-b|cardId|rootId|signature/);
    expect(screen.getByTestId('event-history')).toHaveTextContent('gameBoard.undoLog');
    expect(screen.getByTestId('event-history').textContent).not.toMatch(/Hidden-|catalog-|private-image-/);
    if (scenario === 'numeric') {
      expect(screen.getByTestId('card-play-message').textContent).toBe(notificationBefore);
    } else {
      expect(screen.getByTestId('card-play-message')).toHaveTextContent('gameBoard.undoLog');
      expect(screen.getByTestId('card-play-message').textContent).not.toMatch(/Hidden-|catalog-|private-image-/);
    }
    if (historyBefore !== 'none') expect(screen.getByTestId('event-history').textContent).toContain(historyBefore!);
    act(() => guest.emit('data', { type: 'EVENT', event: { ...undo, id: 'no-history' } }));
    expect(spectator.send.mock.calls.filter(([message]) => (message as SyncMessage).type === 'STATE_SNAPSHOT')).toHaveLength(1);
  });

  it('logs turn undo only after a successful restoration and sends it once', () => {
    renderResumedHostHarness({ gameStatus: 'playing', turnPlayer: 'guest' });
    const peer = mockPeerJs.peers[0];
    const guest = mockPeerJs.createConnection('guest');
    act(() => { peer.emit('open'); peer.emit('connection', guest); guest.open = true; guest.emit('open'); });
    const send = (id: string, type: 'END_TURN' | 'UNDO_LAST_TURN') => guest.emit('data', { type: 'EVENT', event: { id, type, actor: 'guest' } });
    act(() => send('no-history', 'UNDO_LAST_TURN'));
    expect(screen.getByTestId('event-history')).toHaveTextContent('none');
    act(() => send('end', 'END_TURN'));
    guest.send.mockClear();
    act(() => { send('undo-turn', 'UNDO_LAST_TURN'); send('undo-turn', 'UNDO_LAST_TURN'); send('already-undone', 'UNDO_LAST_TURN'); });
    expect(screen.getByTestId('turn-player')).toHaveTextContent('guest');
    expect(screen.getByTestId('event-history')).toHaveTextContent('gameBoard.undoLog.turn');
    expect(screen.getByTestId('card-play-message')).not.toHaveTextContent('gameBoard.undoLog');
    const snapshots = guest.send.mock.calls.map(([message]) => message as SyncMessage).filter(message => message.type === 'STATE_SNAPSHOT');
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0].pendingEffects).toEqual([{ type: 'UNDO_COMPLETED', actor: 'guest', summary: { kind: 'turn' } }]);
  });

  it.each(
    ['/game?host=false&room=ROOM123', '/game?spectator=true&room=ROOM123'].flatMap(entry =>
      undoOperations.map(operation => [entry, operation] as const)),
  )('renders a received %s %s Undo once with notifications only for movement and shuffle', (entry, operation) => {
    const { conn } = connectGuest(entry);
    const { summary } = undoFixtures[operation](undoBoard('host'), 'host');
    const message: SyncMessage = { type: 'STATE_SNAPSHOT', source: 'host', state: buildSyncState({ gameStatus: 'playing', revision: 2 }), pendingEffects: [{ type: 'UNDO_COMPLETED', actor: 'host', summary }] };
    act(() => { conn.emit('data', message); conn.emit('data', message); });
    expect(screen.getByTestId('event-history').textContent?.split(' || ')).toHaveLength(1);
    if (summary.kind === 'move' || summary.kind === 'look' || summary.kind === 'shuffle') {
      expect(screen.getByTestId('card-play-message')).toHaveTextContent('gameBoard.undoLog');
      expect(screen.getByTestId('card-play-message').textContent).not.toMatch(/catalog-|private-image-/);
    } else {
      expect(screen.getByTestId('card-play-message')).toHaveTextContent('none');
    }
    expect(screen.getByTestId('revealed-overlay-title')).toHaveTextContent('none');
    expect(screen.getByTestId('connection-state')).toHaveTextContent('connected');
  });

  it('dispatches host Undo during the guest turn without advancing or rewinding the turn', () => {
    renderResumedHostHarness({ gameStatus: 'playing', turnPlayer: 'guest' });
    const peer = mockPeerJs.peers[0];
    const guest = mockPeerJs.createConnection('guest');
    act(() => { peer.emit('open'); peer.emit('connection', guest); guest.open = true; guest.emit('open'); });
    fireEvent.click(screen.getByRole('button', { name: 'Damage Host' }));
    expect(screen.getByTestId('host-hp')).toHaveTextContent('19');
    guest.send.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'Undo Move' }));
    expect(screen.getByTestId('host-hp')).toHaveTextContent('20');
    expect(screen.getByTestId('turn-player')).toHaveTextContent('guest');
    expect(screen.getByTestId('event-history')).toHaveTextContent('gameBoard.undoLog.playerStat');
    const updates = guest.send.mock.calls.map(([message]) => message as SyncMessage).filter(message => message.type === 'STATE_SNAPSHOT');
    expect(updates).toHaveLength(1);
    expect(updates[0].pendingEffects).toEqual([{ type: 'UNDO_COMPLETED', actor: 'host', summary: { kind: 'player-stat', player: 'host', changes: [{ stat: 'hp', from: 19, to: 20 }] } }]);
  });

  it.each(['number', 'end-turn'] as const)('rejects a guest off-turn Undo arriving after the host’s %s operation without emitting completion', boundary => {
    renderResumedHostHarness({ gameStatus: 'playing', turnPlayer: 'host' });
    const peer = mockPeerJs.peers[0];
    const guest = mockPeerJs.createConnection('guest');
    act(() => {
      peer.emit('open'); peer.emit('connection', guest); guest.open = true; guest.emit('open');
      guest.emit('data', { type: 'EVENT', event: { id: 'guest-off-turn-stat', type: 'MODIFY_PLAYER_STAT', actor: 'guest', playerKey: 'guest', stat: 'hp', delta: -1 } });
    });
    fireEvent.click(screen.getByRole('button', { name: boundary === 'number' ? 'Damage Host' : 'Host End Turn' }));
    const history = screen.getByTestId('event-history').textContent;
    guest.send.mockClear();
    act(() => guest.emit('data', { type: 'EVENT', event: { id: 'stale-undo', type: 'UNDO_CARD_MOVE', actor: 'guest' } }));
    expect(guest.send).not.toHaveBeenCalled();
    expect(screen.getByTestId('event-history').textContent).toBe(history);
    expect(screen.getByTestId('turn-player')).toHaveTextContent(boundary === 'number' ? 'host' : 'guest');
    expect(screen.getByTestId('host-hp')).toHaveTextContent(boundary === 'number' ? '19' : '20');
  });

  it('blocks guest off-turn Undo while disconnected despite a previously available remote history', () => {
    const { conn } = connectGuest();
    act(() => conn.emit('data', { type: 'STATE_SNAPSHOT', source: 'host', state: buildSyncState({ gameStatus: 'playing', turnPlayer: 'host', revision: 2, lastUndoableCardMoveActor: 'guest', networkHasUndoableCardMove: true }) }));
    expect(screen.getByTestId('can-undo-move')).toHaveTextContent('true');
    act(() => { conn.open = false; conn.emit('close'); });
    conn.send.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'Undo Move' }));
    expect(conn.send).not.toHaveBeenCalled();
    expect(screen.getByTestId('event-history')).toHaveTextContent('none');
  });

  describe('every online operation Undo log', () => {
    afterEach(() => vi.restoreAllMocks());
    it.each(undoOperations.flatMap(operation => [false, true].map(opponentTurn => [operation, opponentTurn] as const)))('synchronizes %s Undo once to both players and spectators, opponentTurn=%s', (operation, opponentTurn) => {
      vi.spyOn(Math, 'random').mockReturnValue(0);
      const before = undoBoard('guest');
      if (opponentTurn) before.turnPlayer = 'host';
      renderResumedHostHarness(before);
      const peer = mockPeerJs.peers[0];
      const guest = mockPeerJs.createConnection('guest');
      const spectator = mockPeerJs.createConnection('spectator', { connectionRole: 'spectator' });
      act(() => {
        peer.emit('open');
        peer.emit('connection', guest); guest.open = true; guest.emit('open');
        peer.emit('connection', spectator); spectator.open = true; spectator.emit('open');
        guest.emit('data', { type: 'REQUEST_SNAPSHOT', lastKnownRevision: 0, source: 'guest' });
      });
      const { event, summary } = undoFixtures[operation](before, 'guest');
      act(() => guest.emit('data', { type: 'EVENT', event }));
      guest.send.mockClear(); spectator.send.mockClear();
      const request = { type: 'EVENT', event: { id: 'undo-every-kind', type: 'UNDO_CARD_MOVE', actor: 'guest' } };
      act(() => {
        guest.emit('data', { type: 'EVENT', event: { ...request.event, id: 'forged', actor: 'host' } });
        guest.emit('data', request);
        guest.emit('data', request);
        guest.emit('data', { type: 'EVENT', event: { ...request.event, id: 'empty-history' } });
      });
      if (opponentTurn && operation === 'ATTACK_DECLARATION') {
        expect(guest.send).not.toHaveBeenCalled();
        expect(spectator.send).not.toHaveBeenCalled();
        expect(screen.getByTestId('event-history')).toHaveTextContent('none');
        return;
      }
      for (const connection of [guest, spectator]) {
        const snapshots = connection.send.mock.calls.map(([message]) => message as SyncMessage).filter(message => message.type === 'STATE_SNAPSHOT');
        expect(snapshots).toHaveLength(1);
        expect(snapshots[0].state.cards).toEqual(before.cards);
        expect(snapshots[0].state.host).toEqual(before.host);
        expect(snapshots[0].state.guest).toEqual(before.guest);
        expect(snapshots[0].pendingEffects).toEqual([{ type: 'UNDO_COMPLETED', actor: 'guest', summary }]);
        expect(JSON.stringify(snapshots[0].pendingEffects)).not.toMatch(/catalog-|private-image-|cardId|rootId|signature|index|position/);
      }
      expect(screen.getByTestId('event-history').textContent?.match(/gameBoard\.undoLog/g)).toHaveLength(1);
      if (summary.kind === 'move' || summary.kind === 'look' || summary.kind === 'shuffle') {
        expect(screen.getByTestId('card-play-message')).toHaveTextContent('gameBoard.undoLog');
      } else {
        expect(screen.getByTestId('card-play-message')).not.toHaveTextContent('gameBoard.undoLog');
      }
    });
  });

  it('processes guest undo requests once each, retains history across reconnect, and never revives host history', () => {
    const { peer, guestConn } = connectHostWithGuestAndSpectator();
    fireEvent.click(screen.getByRole('button', { name: 'Spawn Token Batch to EX' }));
    expect(screen.getByTestId('can-undo-move')).toHaveTextContent('true');
    const token = {
      id: 'guest-token', cardId: 'token', name: 'Token', image: '',
      zone: 'ex-guest', owner: 'guest' as const, isTapped: false,
      isFlipped: false, counters: { atk: 0, hp: 0 }, isTokenCard: true,
    };
    act(() => {
      guestConn.emit('data', { type: 'EVENT', event: { id: 'spawn-one', type: 'SPAWN_TOKEN', actor: 'guest', token } });
      guestConn.emit('data', { type: 'EVENT', event: { id: 'spawn-two', type: 'SPAWN_TOKEN', actor: 'guest', token: { ...token, id: 'guest-token-2' } } });
    });
    expect(screen.getByTestId('guest-ex-count')).toHaveTextContent('2');
    expect(screen.getByTestId('can-undo-move')).toHaveTextContent('false');
    const undoMessage = { type: 'EVENT', event: { id: 'undo-one', type: 'UNDO_CARD_MOVE', actor: 'guest' } };
    act(() => {
      guestConn.emit('data', undoMessage);
      guestConn.emit('data', undoMessage);
    });
    expect(screen.getByTestId('guest-ex-count')).toHaveTextContent('1');
    const reconnected = mockPeerJs.createConnection('guest');
    act(() => {
      peer.emit('connection', reconnected);
      reconnected.open = true;
      reconnected.emit('open');
      reconnected.emit('data', { type: 'REQUEST_SNAPSHOT', lastKnownRevision: 0, source: 'guest' });
    });
    expect(reconnected.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'STATE_SNAPSHOT', state: expect.objectContaining({
        cardMoveHistory: [], networkHasUndoableCardMove: true, lastUndoableCardMoveActor: 'guest',
      }),
    }));
    act(() => {
      reconnected.emit('data', { ...undoMessage, event: { ...undoMessage.event, id: 'undo-two' } });
    });
    expect(screen.getByTestId('guest-ex-count')).toHaveTextContent('0');
    expect(screen.getByTestId('host-ex-count')).toHaveTextContent('3');
    expect(screen.getByTestId('can-undo-move')).toHaveTextContent('false');
  });

  it('enters waiting state when the host peer opens', () => {
    renderHarness('/game?host=true&room=ROOM123');

    const peer = mockPeerJs.peers[0];
    act(() => {
      peer.emit('open');
    });

    expect(screen.getByTestId('connection-state')).toHaveTextContent('disconnected');
    expect(screen.getByTestId('status')).toHaveTextContent('Connected! Waiting for guest...');
  });

  it('starts connecting to the host when the guest peer opens', () => {
    renderHarness('/game?host=false&room=ROOM123');

    const peer = mockPeerJs.peers[0];
    act(() => {
      peer.emit('open');
    });

    expect(peer.connect).toHaveBeenCalledWith(
      'sv-evolve-ROOM123',
      expect.objectContaining({ metadata: expect.objectContaining({ connectionRole: 'guest' }) })
    );
    expect(screen.getByTestId('connection-state')).toHaveTextContent('connecting');
    expect(screen.getByTestId('status')).toHaveTextContent('Connecting to host...');
  });

  it('recreates a guest peer when the signaling connection never opens', () => {
    renderHarness('/game?host=false&room=ROOM123');

    const firstPeer = mockPeerJs.peers[0];
    act(() => vi.advanceTimersByTime(11000));

    expect(firstPeer.destroy).toHaveBeenCalledTimes(1);
    expect(mockPeerJs.peers).toHaveLength(2);
  });

  it('retries a host room id that is still temporarily unavailable', () => {
    renderHarness('/game?host=true&room=ROOM123');

    const firstPeer = mockPeerJs.peers[0];
    act(() => {
      firstPeer.emit('error', { type: 'unavailable-id' });
      vi.advanceTimersByTime(1000);
    });

    expect(mockPeerJs.peers).toHaveLength(2);
    expect(mockPeerJs.peers[1].id).toBe('sv-evolve-ROOM123');
  });

  it('keeps retrying a host room id when release takes longer than the general recovery limit', () => {
    renderHarness('/game?host=true&room=ROOM123');

    const retryDelays = [1000, 2000, 4000, 8000, 8000, 8000];
    for (const retryDelay of retryDelays) {
      const attempt = mockPeerJs.peers.length - 1;
      const peer = mockPeerJs.peers[attempt];
      act(() => {
        peer.emit('error', { type: 'unavailable-id' });
        vi.advanceTimersByTime(retryDelay);
      });
    }

    expect(mockPeerJs.peers).toHaveLength(7);
    expect(mockPeerJs.peers[5].destroy).toHaveBeenCalledTimes(1);
    expect(mockPeerJs.peers[6].id).toBe('sv-evolve-ROOM123');
    expect(screen.getByTestId('connection-state')).toHaveTextContent('reconnecting');

    act(() => {
      mockPeerJs.peers[6].emit('open');
    });

    expect(screen.getByTestId('connection-state')).toHaveTextContent('disconnected');
  });

  it('stops retrying a host room id after the extended release window expires', () => {
    renderHarness('/game?host=true&room=ROOM123');

    const retryDelays = [1000, 2000, 4000, 8000, 8000, 8000, 8000, 8000, 8000, 8000];
    for (const retryDelay of retryDelays) {
      const peer = mockPeerJs.peers[mockPeerJs.peers.length - 1];
      act(() => {
        peer.emit('error', { type: 'unavailable-id' });
        vi.advanceTimersByTime(retryDelay);
      });
    }

    expect(mockPeerJs.peers).toHaveLength(11);
    const exhaustedPeer = mockPeerJs.peers[10];
    act(() => {
      exhaustedPeer.emit('error', { type: 'unavailable-id' });
      vi.advanceTimersByTime(30000);
    });

    expect(mockPeerJs.peers).toHaveLength(11);
    expect(exhaustedPeer.destroy).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('connection-state')).toHaveTextContent('disconnected');
  });

  it('ignores incoming peer connections on the guest side', () => {
    renderHarness('/game?host=false&room=ROOM123');

    const peer = mockPeerJs.peers[0];
    act(() => {
      peer.emit('open');
    });

    const rogueConn = mockPeerJs.createConnection('rogue-guest');
    act(() => {
      peer.emit('connection', rogueConn);
      rogueConn.open = true;
      rogueConn.emit('open');
    });

    expect(screen.getByTestId('connection-state')).toHaveTextContent('connecting');
    expect(screen.getByTestId('status')).toHaveTextContent('Connecting to host...');
  });

  it('requests a fresh snapshot on initial connect and after reconnecting as guest', () => {
    renderHarness('/game?host=false&room=ROOM123');

    const peer = mockPeerJs.peers[0];

    act(() => {
      peer.emit('open');
    });

    expect(peer.connect).toHaveBeenCalledWith(
      'sv-evolve-ROOM123',
      expect.objectContaining({ metadata: expect.objectContaining({ connectionRole: 'guest' }) })
    );

    const firstConn = peer.connections[0];
    act(() => {
      firstConn.open = true;
      firstConn.emit('open');
    });

    expect(firstConn.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'REQUEST_SNAPSHOT',
      lastKnownRevision: 0,
      source: 'guest',
    }));
    expect(screen.getByTestId('connection-state')).toHaveTextContent('reconnecting');
    expect(screen.getByTestId('can-interact')).toHaveTextContent('false');

    act(() => {
      firstConn.emit('data', {
        type: 'STATE_SNAPSHOT',
        source: 'host',
        state: buildSyncState({ revision: 1 }),
      });
    });

    expect(screen.getByTestId('connection-state')).toHaveTextContent('connected');
    expect(screen.getByTestId('can-interact')).toHaveTextContent('true');

    act(() => {
      firstConn.emit('close');
    });

    expect(screen.getByTestId('connection-state')).toHaveTextContent('reconnecting');
    expect(screen.getByTestId('can-interact')).toHaveTextContent('false');

    act(() => {
      vi.advanceTimersByTime(1000);
    });

    expect(peer.connect).toHaveBeenCalledTimes(2);

    const secondConn = peer.connections[1];
    act(() => {
      secondConn.open = true;
      secondConn.emit('open');
    });

    expect(secondConn.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'REQUEST_SNAPSHOT',
      lastKnownRevision: 1,
      source: 'guest',
    }));
    expect(screen.getByTestId('connection-state')).toHaveTextContent('reconnecting');
  });

  it('recovers when the initial snapshot request throws during a close race', () => {
    renderHarness('/game?host=false&room=ROOM123');

    const peer = mockPeerJs.peers[0];
    act(() => peer.emit('open'));
    const conn = peer.connections[0];
    conn.send.mockImplementation(() => {
      throw new Error('connection closed');
    });

    expect(() => {
      act(() => {
        conn.open = true;
        conn.emit('open');
      });
    }).not.toThrow();
    expect(conn.close).toHaveBeenCalled();
    expect(screen.getByTestId('connection-state')).toHaveTextContent('reconnecting');
  });

  it('retries when a data connection never reaches open', () => {
    renderHarness('/game?host=false&room=ROOM123');

    const peer = mockPeerJs.peers[0];
    act(() => {
      peer.emit('open');
      vi.advanceTimersByTime(10000);
    });

    expect(peer.connections[0].close).toHaveBeenCalled();
    expect(screen.getByTestId('connection-state')).toHaveTextContent('reconnecting');

    act(() => vi.advanceTimersByTime(1000));
    expect(peer.connect).toHaveBeenCalledTimes(2);
  });

  it('marks the host ready when a guest connection opens', () => {
    renderHarness('/game?host=true&room=ROOM123');

    const peer = mockPeerJs.peers[0];
    act(() => {
      peer.emit('open');
    });

    const conn = mockPeerJs.createConnection('guest');
    act(() => {
      peer.emit('connection', conn);
      conn.open = true;
      conn.emit('open');
    });

    expect(screen.getByTestId('connection-state')).toHaveTextContent('connected');
    expect(screen.getByTestId('status')).toHaveTextContent('Guest connected! Game ready.');
  });

  it('connects spectators as read-only viewers without granting mutation access', () => {
    renderHarness('/game?spectator=true&room=ROOM123');

    const peer = mockPeerJs.peers[0];
    act(() => {
      peer.emit('open');
    });

    expect(peer.connect).toHaveBeenCalledWith(
      'sv-evolve-ROOM123',
      expect.objectContaining({ metadata: expect.objectContaining({ connectionRole: 'spectator' }) })
    );

    const conn = peer.connections[0];
    act(() => {
      conn.open = true;
      conn.emit('open');
    });

    expect(conn.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'REQUEST_SNAPSHOT',
      lastKnownRevision: 0,
      source: 'guest',
    }));
    expect(screen.getByTestId('is-spectator')).toHaveTextContent('true');
    expect(screen.getByTestId('can-interact')).toHaveTextContent('false');
    expect(screen.getByTestId('can-view')).toHaveTextContent('false');

    act(() => {
      conn.emit('data', {
        type: 'STATE_SNAPSHOT',
        source: 'host',
        state: {
          host: { hp: 12, pp: 0, maxPp: 0, ep: 0, sep: 1, combo: 0, initialHandDrawn: false, mulliganUsed: false, isReady: false },
          guest: { hp: 20, pp: 0, maxPp: 0, ep: 3, sep: 1, combo: 0, initialHandDrawn: false, mulliganUsed: false, isReady: false },
          cards: [],
          turnPlayer: 'host',
          turnCount: 1,
          phase: 'Start',
          gameStatus: 'playing',
          tokenOptions: { host: [], guest: [] },
          revision: 1,
        },
      });
    });

    expect(screen.getByTestId('host-hp')).toHaveTextContent('12');
    expect(screen.getByTestId('connection-state')).toHaveTextContent('connected');
    expect(screen.getByTestId('can-view')).toHaveTextContent('true');
  });

  it('treats spectator=true as solo mode when mode=solo is present', () => {
    renderHarness('/game?mode=solo&spectator=true&room=ROOM123');

    expect(mockPeerJs.peers).toHaveLength(0);
    expect(screen.getByTestId('is-spectator')).toHaveTextContent('false');
    expect(screen.getByTestId('connection-state')).toHaveTextContent('connected');
    expect(screen.getByTestId('status')).toHaveTextContent('Solo Mode');
    expect(screen.getByTestId('can-interact')).toHaveTextContent('true');
    expect(screen.getByTestId('can-view')).toHaveTextContent('true');
  });

  it('reconnects spectators with spectator metadata without granting interaction access', () => {
    renderHarness('/game?spectator=true&room=ROOM123');

    const peer = mockPeerJs.peers[0];
    act(() => {
      peer.emit('open');
    });

    const firstConn = peer.connections[0];
    act(() => {
      firstConn.open = true;
      firstConn.emit('open');
    });

    expect(screen.getByTestId('connection-state')).toHaveTextContent('reconnecting');
    expect(screen.getByTestId('can-view')).toHaveTextContent('false');
    expect(screen.getByTestId('can-interact')).toHaveTextContent('false');

    act(() => {
      firstConn.emit('close');
    });

    expect(screen.getByTestId('connection-state')).toHaveTextContent('reconnecting');
    expect(screen.getByTestId('can-view')).toHaveTextContent('false');
    expect(screen.getByTestId('can-interact')).toHaveTextContent('false');

    act(() => {
      vi.advanceTimersByTime(1000);
    });

    expect(peer.connect).toHaveBeenCalledTimes(2);
    expect(peer.connect).toHaveBeenLastCalledWith(
      'sv-evolve-ROOM123',
      expect.objectContaining({ metadata: expect.objectContaining({ connectionRole: 'spectator' }) })
    );

    const secondConn = peer.connections[1];
    act(() => {
      secondConn.open = true;
      secondConn.emit('open');
    });

    expect(secondConn.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'REQUEST_SNAPSHOT',
      lastKnownRevision: 0,
      source: 'guest',
    }));
    expect(screen.getByTestId('connection-state')).toHaveTextContent('reconnecting');
    expect(screen.getByTestId('can-view')).toHaveTextContent('false');

    act(() => {
      secondConn.emit('data', {
        type: 'STATE_SNAPSHOT',
        source: 'host',
        state: buildSyncState({ revision: 1 }),
      });
    });

    expect(screen.getByTestId('connection-state')).toHaveTextContent('connected');
    expect(screen.getByTestId('can-view')).toHaveTextContent('true');
    expect(screen.getByTestId('can-interact')).toHaveTextContent('false');
  });

  it('reconnects after a spectator-side connection error', () => {
    renderHarness('/game?spectator=true&room=ROOM123');

    const peer = mockPeerJs.peers[0];
    act(() => {
      peer.emit('open');
    });

    const conn = peer.connections[0];
    act(() => {
      conn.open = true;
      conn.emit('open');
      conn.emit('error');
    });

    expect(screen.getByTestId('connection-state')).toHaveTextContent('reconnecting');
    expect(screen.getByTestId('status')).toHaveTextContent('Connection error. Reconnecting...');
    expect(screen.getByTestId('can-view')).toHaveTextContent('false');
    expect(screen.getByTestId('can-interact')).toHaveTextContent('false');
  });

  it('reconnects after a spectator-side peer disconnect', () => {
    renderHarness('/game?spectator=true&room=ROOM123');

    const peer = mockPeerJs.peers[0];
    act(() => {
      peer.emit('open');
      peer.emit('disconnected');
    });

    expect(screen.getByTestId('connection-state')).toHaveTextContent('reconnecting');
    expect(screen.getByTestId('status')).toHaveTextContent('Peer connection lost. Reconnecting...');
    expect(screen.getByTestId('can-view')).toHaveTextContent('false');
    expect(screen.getByTestId('can-interact')).toHaveTextContent('false');
  });

  it('reconnects after a spectator-side peer error', () => {
    renderHarness('/game?spectator=true&room=ROOM123');

    const peer = mockPeerJs.peers[0];
    act(() => {
      peer.emit('open');
      peer.emit('error');
    });

    expect(screen.getByTestId('connection-state')).toHaveTextContent('reconnecting');
    expect(screen.getByTestId('status')).toHaveTextContent('Unable to reach host. Reconnecting...');
    expect(screen.getByTestId('can-view')).toHaveTextContent('false');
    expect(screen.getByTestId('can-interact')).toHaveTextContent('false');
  });

  it('ignores stale snapshots from the previous spectator connection after reconnecting', () => {
    renderHarness('/game?spectator=true&room=ROOM123');

    const peer = mockPeerJs.peers[0];
    act(() => {
      peer.emit('open');
    });

    const firstConn = peer.connections[0];
    act(() => {
      firstConn.open = true;
      firstConn.emit('open');
      firstConn.emit('data', {
        type: 'STATE_SNAPSHOT',
        source: 'host',
        state: {
          host: { hp: 13, pp: 0, maxPp: 0, ep: 0, sep: 1, combo: 0, initialHandDrawn: false, mulliganUsed: false, isReady: false },
          guest: { hp: 20, pp: 0, maxPp: 0, ep: 3, sep: 1, combo: 0, initialHandDrawn: false, mulliganUsed: false, isReady: false },
          cards: [],
          turnPlayer: 'host',
          turnCount: 2,
          phase: 'Main',
          gameStatus: 'playing',
          tokenOptions: { host: [], guest: [] },
          revision: 4,
        },
      });
    });

    expect(screen.getByTestId('host-hp')).toHaveTextContent('13');

    act(() => {
      firstConn.emit('close');
      vi.advanceTimersByTime(1000);
    });

    const secondConn = peer.connections[1];
    act(() => {
      secondConn.open = true;
      secondConn.emit('open');
      secondConn.emit('data', {
        type: 'STATE_SNAPSHOT',
        source: 'host',
        state: {
          host: { hp: 17, pp: 0, maxPp: 0, ep: 0, sep: 1, combo: 0, initialHandDrawn: false, mulliganUsed: false, isReady: false },
          guest: { hp: 20, pp: 0, maxPp: 0, ep: 3, sep: 1, combo: 0, initialHandDrawn: false, mulliganUsed: false, isReady: false },
          cards: [],
          turnPlayer: 'host',
          turnCount: 3,
          phase: 'Main',
          gameStatus: 'playing',
          tokenOptions: { host: [], guest: [] },
          revision: 5,
        },
      });
    });

    expect(screen.getByTestId('host-hp')).toHaveTextContent('17');

    act(() => {
      firstConn.emit('data', {
        type: 'STATE_SNAPSHOT',
        source: 'host',
        state: {
          host: { hp: 1, pp: 0, maxPp: 0, ep: 0, sep: 1, combo: 0, initialHandDrawn: false, mulliganUsed: false, isReady: false },
          guest: { hp: 20, pp: 0, maxPp: 0, ep: 3, sep: 1, combo: 0, initialHandDrawn: false, mulliganUsed: false, isReady: false },
          cards: [],
          turnPlayer: 'host',
          turnCount: 4,
          phase: 'End',
          gameStatus: 'playing',
          tokenOptions: { host: [], guest: [] },
          revision: 6,
        },
      });
    });

    expect(screen.getByTestId('host-hp')).toHaveTextContent('17');
    expect(screen.getByTestId('can-view')).toHaveTextContent('true');
    expect(screen.getByTestId('can-interact')).toHaveTextContent('false');
  });

  it('ignores WAITING_FOR_HOST_SESSION from the previous spectator connection after reconnecting', () => {
    renderHarness('/game?spectator=true&room=ROOM123');

    const peer = mockPeerJs.peers[0];
    act(() => {
      peer.emit('open');
    });

    const firstConn = peer.connections[0];
    act(() => {
      firstConn.open = true;
      firstConn.emit('open');
      firstConn.emit('data', {
        type: 'STATE_SNAPSHOT',
        source: 'host',
        state: {
          host: { hp: 13, pp: 0, maxPp: 0, ep: 0, sep: 1, combo: 0, initialHandDrawn: false, mulliganUsed: false, isReady: false },
          guest: { hp: 20, pp: 0, maxPp: 0, ep: 3, sep: 1, combo: 0, initialHandDrawn: false, mulliganUsed: false, isReady: false },
          cards: [],
          turnPlayer: 'host',
          turnCount: 2,
          phase: 'Main',
          gameStatus: 'playing',
          tokenOptions: { host: [], guest: [] },
          revision: 4,
        },
      });
    });

    act(() => {
      firstConn.emit('close');
      vi.advanceTimersByTime(1000);
    });

    const secondConn = peer.connections[1];
    act(() => {
      secondConn.open = true;
      secondConn.emit('open');
      secondConn.emit('data', {
        type: 'STATE_SNAPSHOT',
        source: 'host',
        state: {
          host: { hp: 17, pp: 0, maxPp: 0, ep: 0, sep: 1, combo: 0, initialHandDrawn: false, mulliganUsed: false, isReady: false },
          guest: { hp: 20, pp: 0, maxPp: 0, ep: 3, sep: 1, combo: 0, initialHandDrawn: false, mulliganUsed: false, isReady: false },
          cards: [],
          turnPlayer: 'host',
          turnCount: 3,
          phase: 'Main',
          gameStatus: 'playing',
          tokenOptions: { host: [], guest: [] },
          revision: 5,
        },
      });
    });

    act(() => {
      firstConn.emit('data', {
        type: 'WAITING_FOR_HOST_SESSION',
        source: 'host',
      });
    });

    expect(screen.getByTestId('host-hp')).toHaveTextContent('17');
    expect(screen.getByTestId('status')).toHaveTextContent('Connected to host! Game ready.');
    expect(screen.getByTestId('can-view')).toHaveTextContent('true');
    expect(screen.getByTestId('can-interact')).toHaveTextContent('false');
  });

  it('accepts the first snapshot from a new spectator connection even when the revision goes backwards', () => {
    renderHarness('/game?spectator=true&room=ROOM123');

    const peer = mockPeerJs.peers[0];
    act(() => {
      peer.emit('open');
    });

    const firstConn = peer.connections[0];
    act(() => {
      firstConn.open = true;
      firstConn.emit('open');
      firstConn.emit('data', {
        type: 'STATE_SNAPSHOT',
        source: 'host',
        state: {
          host: { hp: 13, pp: 4, maxPp: 5, ep: 2, sep: 1, combo: 1, initialHandDrawn: true, mulliganUsed: true, isReady: true },
          guest: { hp: 20, pp: 0, maxPp: 0, ep: 3, sep: 1, combo: 0, initialHandDrawn: true, mulliganUsed: false, isReady: false },
          cards: [],
          turnPlayer: 'host',
          turnCount: 3,
          phase: 'Main',
          gameStatus: 'playing',
          tokenOptions: { host: [], guest: [] },
          revision: 7,
        },
      });
    });

    expect(screen.getByTestId('host-hp')).toHaveTextContent('13');

    act(() => {
      firstConn.emit('close');
      vi.advanceTimersByTime(1000);
    });

    const secondConn = peer.connections[1];
    act(() => {
      secondConn.open = true;
      secondConn.emit('open');
      secondConn.emit('data', {
        type: 'STATE_SNAPSHOT',
        source: 'host',
        state: {
          host: { hp: 20, pp: 0, maxPp: 0, ep: 0, sep: 1, combo: 0, initialHandDrawn: false, mulliganUsed: false, isReady: false },
          guest: { hp: 20, pp: 0, maxPp: 0, ep: 3, sep: 1, combo: 0, initialHandDrawn: false, mulliganUsed: false, isReady: false },
          cards: [],
          turnPlayer: 'host',
          turnCount: 1,
          phase: 'Start',
          gameStatus: 'preparing',
          tokenOptions: { host: [], guest: [] },
          revision: 0,
        },
      });
    });

    expect(screen.getByTestId('host-hp')).toHaveTextContent('20');
    expect(screen.getByTestId('connection-state')).toHaveTextContent('connected');
    expect(screen.getByTestId('can-view')).toHaveTextContent('true');
    expect(screen.getByTestId('can-interact')).toHaveTextContent('false');
  });

  it('accepts a same-revision host snapshot on the spectator after initial sync', () => {
    renderHarness('/game?spectator=true&room=ROOM123');

    const peer = mockPeerJs.peers[0];
    act(() => {
      peer.emit('open');
    });

    const conn = peer.connections[0];
    act(() => {
      conn.open = true;
      conn.emit('open');
      conn.emit('data', {
        type: 'STATE_SNAPSHOT',
        source: 'host',
        state: {
          host: { hp: 20, pp: 0, maxPp: 0, ep: 0, sep: 1, combo: 0, initialHandDrawn: false, mulliganUsed: false, isReady: false },
          guest: { hp: 20, pp: 0, maxPp: 0, ep: 3, sep: 1, combo: 0, initialHandDrawn: false, mulliganUsed: false, isReady: false },
          cards: [],
          turnPlayer: 'host',
          turnCount: 1,
          phase: 'Start',
          gameStatus: 'playing',
          tokenOptions: { host: [], guest: [] },
          revision: 3,
        },
      });
      conn.emit('data', {
        type: 'STATE_SNAPSHOT',
        source: 'host',
        state: {
          host: { hp: 14, pp: 0, maxPp: 0, ep: 0, sep: 1, combo: 0, initialHandDrawn: false, mulliganUsed: false, isReady: false },
          guest: { hp: 20, pp: 0, maxPp: 0, ep: 3, sep: 1, combo: 0, initialHandDrawn: false, mulliganUsed: false, isReady: false },
          cards: [],
          turnPlayer: 'host',
          turnCount: 1,
          phase: 'Main',
          gameStatus: 'playing',
          tokenOptions: { host: [], guest: [] },
          revision: 3,
        },
      });
    });

    expect(screen.getByTestId('host-hp')).toHaveTextContent('14');
    expect(screen.getByTestId('can-view')).toHaveTextContent('true');
    expect(screen.getByTestId('can-interact')).toHaveTextContent('false');
  });

  it('ignores a stale snapshot retry timer after the spectator reconnects on a new connection', () => {
    renderHarness('/game?spectator=true&room=ROOM123');

    const peer = mockPeerJs.peers[0];
    act(() => {
      peer.emit('open');
    });

    const firstConn = peer.connections[0];
    act(() => {
      firstConn.open = true;
      firstConn.emit('open');
    });

    act(() => {
      firstConn.emit('close');
      vi.advanceTimersByTime(1000);
    });

    const secondConn = peer.connections[1];
    act(() => {
      secondConn.open = true;
      secondConn.emit('open');
    });

    const secondConnSendCount = secondConn.send.mock.calls.length;

    act(() => {
      vi.advanceTimersByTime(2000);
    });

    expect(peer.connect).toHaveBeenCalledTimes(2);
    expect(secondConn.send).toHaveBeenCalledTimes(secondConnSendCount + 1);
    expect(screen.getByTestId('connection-state')).toHaveTextContent('reconnecting');
    expect(screen.getByTestId('can-view')).toHaveTextContent('false');
    expect(screen.getByTestId('can-interact')).toHaveTextContent('false');
  });

  it('ignores stale errors from the previous spectator connection after reconnecting', () => {
    renderHarness('/game?spectator=true&room=ROOM123');

    const peer = mockPeerJs.peers[0];
    act(() => {
      peer.emit('open');
    });

    const firstConn = peer.connections[0];
    act(() => {
      firstConn.open = true;
      firstConn.emit('open');
    });

    act(() => {
      firstConn.emit('close');
      vi.advanceTimersByTime(1000);
    });

    const secondConn = peer.connections[1];
    act(() => {
      secondConn.open = true;
      secondConn.emit('open');
    });

    expect(screen.getByTestId('connection-state')).toHaveTextContent('reconnecting');
    expect(screen.getByTestId('can-view')).toHaveTextContent('false');
    expect(screen.getByTestId('can-interact')).toHaveTextContent('false');

    act(() => {
      firstConn.emit('error');
    });

    expect(peer.connect).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('connection-state')).toHaveTextContent('reconnecting');
    expect(screen.getByTestId('can-view')).toHaveTextContent('false');
    expect(screen.getByTestId('can-interact')).toHaveTextContent('false');
  });

  it('keeps the guest connection active when a spectator connects and mirrors host snapshots to both', () => {
    renderHarness('/game?host=true&room=ROOM123');

    const peer = mockPeerJs.peers[0];
    act(() => {
      peer.emit('open');
    });

    const guestConn = mockPeerJs.createConnection('guest');
    act(() => {
      peer.emit('connection', guestConn);
      guestConn.open = true;
      guestConn.emit('open');
    });

    const spectatorConn = mockPeerJs.createConnection('spectator', { connectionRole: 'spectator' });
    act(() => {
      peer.emit('connection', spectatorConn);
      spectatorConn.open = true;
      spectatorConn.emit('open');
    });

    expect(screen.getByTestId('connection-state')).toHaveTextContent('connected');
    expect(screen.getByTestId('status')).toHaveTextContent('Guest connected! Game ready.');

    guestConn.send.mockClear();
    spectatorConn.send.mockClear();

    act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Spawn Token to EX' }));
    });

    expect(guestConn.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'STATE_SNAPSHOT',
      source: 'host',
    }));
    expect(spectatorConn.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'STATE_SNAPSHOT',
      source: 'host',
    }));
    expect(screen.getByTestId('host-ex-count')).toHaveTextContent('1');
  });

  it('responds to spectator snapshot requests without requiring a guest connection', () => {
    renderHarness('/game?host=true&room=ROOM123');

    const peer = mockPeerJs.peers[0];
    act(() => {
      peer.emit('open');
    });

    const spectatorConn = mockPeerJs.createConnection('spectator', { connectionRole: 'spectator' });
    act(() => {
      peer.emit('connection', spectatorConn);
      spectatorConn.open = true;
      spectatorConn.emit('data', {
        type: 'REQUEST_SNAPSHOT',
        lastKnownRevision: 0,
        source: 'guest',
      });
    });

    expect(screen.getByTestId('connection-state')).toHaveTextContent('disconnected');
    expect(screen.getByTestId('status')).toHaveTextContent('Connected! Waiting for guest...');
    expect(spectatorConn.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'STATE_SNAPSHOT',
      source: 'host',
    }));
  });

  it('responds to spectator snapshot requests without sending redundant snapshots to the guest', () => {
    const { guestConn, spectatorConn } = connectHostWithGuestAndSpectator();
    guestConn.send.mockClear();
    spectatorConn.send.mockClear();

    act(() => {
      spectatorConn.emit('data', {
        type: 'REQUEST_SNAPSHOT',
        lastKnownRevision: 0,
        source: 'guest',
      });
    });

    expect(guestConn.send).not.toHaveBeenCalled();
    expect(spectatorConn.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'STATE_SNAPSHOT',
      source: 'host',
    }));
  });

  it('responds to guest snapshot requests without sending redundant snapshots to the spectator', () => {
    const { guestConn, spectatorConn } = connectHostWithGuestAndSpectator();
    guestConn.send.mockClear();
    spectatorConn.send.mockClear();

    act(() => {
      guestConn.emit('data', {
        type: 'REQUEST_SNAPSHOT',
        lastKnownRevision: 0,
        source: 'guest',
      });
    });

    expect(guestConn.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'STATE_SNAPSHOT',
      source: 'host',
    }));
    expect(spectatorConn.send).not.toHaveBeenCalled();
  });

  it('keeps multiple spectators active without replacing the guest connection', () => {
    renderHarness('/game?host=true&room=ROOM123');

    const peer = mockPeerJs.peers[0];
    act(() => {
      peer.emit('open');
    });

    const guestConn = mockPeerJs.createConnection('guest');
    const firstSpectatorConn = mockPeerJs.createConnection('spectator-1', { connectionRole: 'spectator' });
    const secondSpectatorConn = mockPeerJs.createConnection('spectator-2', { connectionRole: 'spectator' });
    act(() => {
      peer.emit('connection', guestConn);
      guestConn.open = true;
      guestConn.emit('open');
      peer.emit('connection', firstSpectatorConn);
      firstSpectatorConn.open = true;
      peer.emit('connection', secondSpectatorConn);
      secondSpectatorConn.open = true;
    });

    expect(firstSpectatorConn.close).not.toHaveBeenCalled();
    expect(screen.getByTestId('connection-state')).toHaveTextContent('connected');
    expect(screen.getByTestId('spectator-count')).toHaveTextContent('2');

    guestConn.send.mockClear();
    firstSpectatorConn.send.mockClear();
    secondSpectatorConn.send.mockClear();

    act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Spawn Token to EX' }));
    });

    expect(guestConn.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'STATE_SNAPSHOT',
      source: 'host',
    }));
    expect(firstSpectatorConn.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'STATE_SNAPSHOT',
      source: 'host',
    }));
    expect(secondSpectatorConn.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'STATE_SNAPSHOT',
      source: 'host',
    }));
  });

  it('responds to snapshot requests from every active spectator connection on the host side', () => {
    renderHarness('/game?host=true&room=ROOM123');

    const peer = mockPeerJs.peers[0];
    act(() => {
      peer.emit('open');
    });

    const guestConn = mockPeerJs.createConnection('guest');
    const firstSpectatorConn = mockPeerJs.createConnection('spectator-1', { connectionRole: 'spectator' });
    const secondSpectatorConn = mockPeerJs.createConnection('spectator-2', { connectionRole: 'spectator' });
    act(() => {
      peer.emit('connection', guestConn);
      guestConn.open = true;
      guestConn.emit('open');
      peer.emit('connection', firstSpectatorConn);
      firstSpectatorConn.open = true;
      peer.emit('connection', secondSpectatorConn);
      secondSpectatorConn.open = true;
    });

    firstSpectatorConn.send.mockClear();
    secondSpectatorConn.send.mockClear();

    act(() => {
      firstSpectatorConn.emit('data', {
        type: 'REQUEST_SNAPSHOT',
        lastKnownRevision: 0,
        source: 'guest',
      });
    });

    expect(firstSpectatorConn.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'STATE_SNAPSHOT',
      source: 'host',
    }));
    expect(secondSpectatorConn.send).not.toHaveBeenCalled();

    firstSpectatorConn.send.mockClear();

    act(() => {
      secondSpectatorConn.emit('data', {
        type: 'REQUEST_SNAPSHOT',
        lastKnownRevision: 0,
        source: 'guest',
      });
    });

    expect(firstSpectatorConn.send).not.toHaveBeenCalled();
    expect(secondSpectatorConn.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'STATE_SNAPSHOT',
      source: 'host',
    }));
  });

  it('removes only the closed spectator connection on the host side', () => {
    renderHarness('/game?host=true&room=ROOM123');

    const peer = mockPeerJs.peers[0];
    act(() => {
      peer.emit('open');
    });

    const guestConn = mockPeerJs.createConnection('guest');
    const firstSpectatorConn = mockPeerJs.createConnection('spectator-1', { connectionRole: 'spectator' });
    const secondSpectatorConn = mockPeerJs.createConnection('spectator-2', { connectionRole: 'spectator' });
    act(() => {
      peer.emit('connection', guestConn);
      guestConn.open = true;
      guestConn.emit('open');
      peer.emit('connection', firstSpectatorConn);
      firstSpectatorConn.open = true;
      firstSpectatorConn.emit('open');
      peer.emit('connection', secondSpectatorConn);
      secondSpectatorConn.open = true;
      secondSpectatorConn.emit('open');
    });

    guestConn.send.mockClear();
    firstSpectatorConn.send.mockClear();
    secondSpectatorConn.send.mockClear();

    act(() => {
      firstSpectatorConn.emit('close');
      firstSpectatorConn.emit('data', {
        type: 'REQUEST_SNAPSHOT',
        lastKnownRevision: 0,
        source: 'guest',
      });
      fireEvent.click(screen.getByRole('button', { name: 'Spawn Token to EX' }));
    });

    expect(screen.getByTestId('connection-state')).toHaveTextContent('connected');
    expect(screen.getByTestId('spectator-count')).toHaveTextContent('1');
    expect(guestConn.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'STATE_SNAPSHOT',
      source: 'host',
    }));
    expect(firstSpectatorConn.send).not.toHaveBeenCalled();
    expect(secondSpectatorConn.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'STATE_SNAPSHOT',
      source: 'host',
    }));
  });

  it('removes only the errored spectator connection on the host side', () => {
    renderHarness('/game?host=true&room=ROOM123');

    const peer = mockPeerJs.peers[0];
    act(() => {
      peer.emit('open');
    });

    const guestConn = mockPeerJs.createConnection('guest');
    const firstSpectatorConn = mockPeerJs.createConnection('spectator-1', { connectionRole: 'spectator' });
    const secondSpectatorConn = mockPeerJs.createConnection('spectator-2', { connectionRole: 'spectator' });
    act(() => {
      peer.emit('connection', guestConn);
      guestConn.open = true;
      guestConn.emit('open');
      peer.emit('connection', firstSpectatorConn);
      firstSpectatorConn.open = true;
      firstSpectatorConn.emit('open');
      peer.emit('connection', secondSpectatorConn);
      secondSpectatorConn.open = true;
      secondSpectatorConn.emit('open');
    });

    guestConn.send.mockClear();
    firstSpectatorConn.send.mockClear();
    secondSpectatorConn.send.mockClear();

    act(() => {
      firstSpectatorConn.emit('error');
      fireEvent.click(screen.getByRole('button', { name: 'Spawn Token to EX' }));
    });

    expect(screen.getByTestId('connection-state')).toHaveTextContent('connected');
    expect(screen.getByTestId('spectator-count')).toHaveTextContent('1');
    expect(guestConn.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'STATE_SNAPSHOT',
      source: 'host',
    }));
    expect(firstSpectatorConn.send).not.toHaveBeenCalled();
    expect(secondSpectatorConn.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'STATE_SNAPSHOT',
      source: 'host',
    }));
  });

  it('rejects a thirteenth spectator while keeping the first twelve active', () => {
    renderHarness('/game?host=true&room=ROOM123');

    const peer = mockPeerJs.peers[0];
    act(() => {
      peer.emit('open');
    });

    const guestConn = mockPeerJs.createConnection('guest');
    const spectatorConns = Array.from({ length: 13 }, (_, index) => (
      mockPeerJs.createConnection(`spectator-${index + 1}`, { connectionRole: 'spectator' })
    ));
    act(() => {
      peer.emit('connection', guestConn);
      guestConn.open = true;
      guestConn.emit('open');
      spectatorConns.forEach((spectatorConn) => {
        peer.emit('connection', spectatorConn);
        spectatorConn.open = true;
        spectatorConn.emit('open');
      });
    });

    expect(spectatorConns[12].close).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('spectator-count')).toHaveTextContent('12');

    guestConn.send.mockClear();
    spectatorConns.forEach((spectatorConn) => spectatorConn.send.mockClear());

    act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Spawn Token to EX' }));
    });

    expect(guestConn.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'STATE_SNAPSHOT',
      source: 'host',
    }));
    spectatorConns.slice(0, 12).forEach((spectatorConn) => {
      expect(spectatorConn.send).toHaveBeenCalledWith(expect.objectContaining({
        type: 'STATE_SNAPSHOT',
        source: 'host',
      }));
    });
    expect(spectatorConns[12].send).not.toHaveBeenCalled();
  });

  it('continues broadcasting to other spectators when one spectator send fails', () => {
    renderHarness('/game?host=true&room=ROOM123');

    const peer = mockPeerJs.peers[0];
    act(() => {
      peer.emit('open');
    });

    const guestConn = mockPeerJs.createConnection('guest');
    const spectatorConns = Array.from({ length: 3 }, (_, index) => (
      mockPeerJs.createConnection(`spectator-${index + 1}`, { connectionRole: 'spectator' })
    ));
    act(() => {
      peer.emit('connection', guestConn);
      guestConn.open = true;
      guestConn.emit('open');
      spectatorConns.forEach((spectatorConn) => {
        peer.emit('connection', spectatorConn);
        spectatorConn.open = true;
        spectatorConn.emit('open');
      });
    });

    guestConn.send.mockClear();
    spectatorConns.forEach((spectatorConn) => spectatorConn.send.mockClear());
    spectatorConns[0].send.mockImplementationOnce(() => {
      throw new Error('send failed');
    });

    act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Spawn Token to EX' }));
    });

    expect(guestConn.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'STATE_SNAPSHOT',
      source: 'host',
    }));
    expect(spectatorConns[0].send).toHaveBeenCalledTimes(1);
    spectatorConns.slice(1).forEach((spectatorConn) => {
      expect(spectatorConn.send).toHaveBeenCalledWith(expect.objectContaining({
        type: 'STATE_SNAPSHOT',
        source: 'host',
      }));
    });
  });

  it('sends a leave message and closes the spectator connection on pagehide', () => {
    renderHarness('/game?spectator=true&room=ROOM123');

    const peer = mockPeerJs.peers[0];
    act(() => {
      peer.emit('open');
    });

    const conn = peer.connections[0];
    act(() => {
      conn.open = true;
      conn.emit('open');
    });

    conn.send.mockClear();

    act(() => {
      window.dispatchEvent(new Event('pagehide'));
    });

    expect(conn.send).toHaveBeenCalledWith({
      type: 'SPECTATOR_LEAVE',
    });
    expect(conn.close).toHaveBeenCalledTimes(1);
  });

  it('removes a leaving spectator and lets a new spectator use the freed slot', () => {
    renderHarness('/game?host=true&room=ROOM123');

    const peer = mockPeerJs.peers[0];
    act(() => {
      peer.emit('open');
    });

    const guestConn = mockPeerJs.createConnection('guest');
    const spectatorConns = Array.from({ length: 13 }, (_, index) => (
      mockPeerJs.createConnection(`spectator-${index + 1}`, { connectionRole: 'spectator' })
    ));
    act(() => {
      peer.emit('connection', guestConn);
      guestConn.open = true;
      guestConn.emit('open');
      spectatorConns.slice(0, 12).forEach((spectatorConn) => {
        peer.emit('connection', spectatorConn);
        spectatorConn.open = true;
        spectatorConn.emit('open');
      });
      spectatorConns[0].emit('data', {
        type: 'SPECTATOR_LEAVE',
      });
      peer.emit('connection', spectatorConns[12]);
      spectatorConns[12].open = true;
      spectatorConns[12].emit('open');
    });

    expect(screen.getByTestId('spectator-count')).toHaveTextContent('12');
    expect(spectatorConns[12].close).not.toHaveBeenCalled();

    guestConn.send.mockClear();
    spectatorConns.forEach((spectatorConn) => spectatorConn.send.mockClear());

    act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Spawn Token to EX' }));
    });

    expect(guestConn.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'STATE_SNAPSHOT',
      source: 'host',
    }));
    expect(spectatorConns[0].send).not.toHaveBeenCalled();
    spectatorConns.slice(1).forEach((spectatorConn) => {
      expect(spectatorConn.send).toHaveBeenCalledWith(expect.objectContaining({
        type: 'STATE_SNAPSHOT',
        source: 'host',
      }));
    });
  });

  it('prunes non-open spectator connections before enforcing the spectator limit', () => {
    renderHarness('/game?host=true&room=ROOM123');

    const peer = mockPeerJs.peers[0];
    act(() => {
      peer.emit('open');
    });

    const spectatorConns = Array.from({ length: 13 }, (_, index) => (
      mockPeerJs.createConnection(`spectator-${index + 1}`, { connectionRole: 'spectator' })
    ));
    act(() => {
      spectatorConns.slice(0, 12).forEach((spectatorConn) => {
        peer.emit('connection', spectatorConn);
        spectatorConn.open = true;
        spectatorConn.emit('open');
      });
    });

    spectatorConns[0].open = false;

    act(() => {
      peer.emit('connection', spectatorConns[12]);
      spectatorConns[12].open = true;
      spectatorConns[12].emit('open');
    });

    expect(spectatorConns[12].close).not.toHaveBeenCalled();
    expect(screen.getByTestId('spectator-count')).toHaveTextContent('12');

    spectatorConns.forEach((spectatorConn) => spectatorConn.send.mockClear());

    act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Spawn Token to EX' }));
    });

    expect(spectatorConns[0].send).not.toHaveBeenCalled();
    spectatorConns.slice(1).forEach((spectatorConn) => {
      expect(spectatorConn.send).toHaveBeenCalledWith(expect.objectContaining({
        type: 'STATE_SNAPSHOT',
        source: 'host',
      }));
    });
  });

  it('does not prune spectator connections that have not opened yet', () => {
    renderHarness('/game?host=true&room=ROOM123');

    const peer = mockPeerJs.peers[0];
    act(() => {
      peer.emit('open');
    });

    const spectatorConns = Array.from({ length: 13 }, (_, index) => (
      mockPeerJs.createConnection(`spectator-${index + 1}`, { connectionRole: 'spectator' })
    ));
    act(() => {
      spectatorConns.slice(0, 12).forEach((spectatorConn) => {
        peer.emit('connection', spectatorConn);
      });
      peer.emit('connection', spectatorConns[12]);
    });

    expect(spectatorConns[12].close).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('spectator-count')).toHaveTextContent('12');
  });

  it('ignores spectator events on the host side and does not treat spectator close as guest disconnect', () => {
    renderHarness('/game?host=true&room=ROOM123');

    const peer = mockPeerJs.peers[0];
    act(() => {
      peer.emit('open');
    });

    const guestConn = mockPeerJs.createConnection('guest');
    const spectatorConn = mockPeerJs.createConnection('spectator', { connectionRole: 'spectator' });
    act(() => {
      peer.emit('connection', guestConn);
      guestConn.open = true;
      guestConn.emit('open');
      peer.emit('connection', spectatorConn);
      spectatorConn.open = true;
      spectatorConn.emit('open');
      spectatorConn.emit('data', {
        type: 'EVENT',
        event: {
          id: 'spectator-event',
          type: 'MODIFY_PLAYER_STAT',
          actor: 'host',
          playerKey: 'host',
          stat: 'hp',
          delta: -5,
        },
      });
      spectatorConn.emit('close');
    });

    expect(screen.getByTestId('host-hp')).toHaveTextContent('20');
    expect(screen.getByTestId('connection-state')).toHaveTextContent('connected');
    expect(screen.getByTestId('status')).toHaveTextContent('Guest connected! Game ready.');
  });

  it('treats metadata-less guest close as guest disconnect while keeping the spectator lane separate', () => {
    const { guestConn, spectatorConn } = connectHostWithGuestAndSpectator();

    act(() => {
      guestConn.emit('close');
    });

    expect(screen.getByTestId('connection-state')).toHaveTextContent('disconnected');
    expect(screen.getByTestId('status')).toHaveTextContent('Guest disconnected. Waiting for reconnection...');

    guestConn.send.mockClear();
    spectatorConn.send.mockClear();

    act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Spawn Token to EX' }));
    });

    expect(guestConn.send).not.toHaveBeenCalled();
    expect(spectatorConn.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'STATE_SNAPSHOT',
      source: 'host',
    }));
    expect(screen.getByTestId('host-ex-count')).toHaveTextContent('1');
  });

  it('does not replace the host ready status when the host receives a guest snapshot', () => {
    renderHarness('/game?host=true&room=ROOM123');

    const peer = mockPeerJs.peers[0];
    act(() => {
      peer.emit('open');
    });

    const conn = mockPeerJs.createConnection('guest');
    act(() => {
      peer.emit('connection', conn);
      conn.open = true;
      conn.emit('open');
      conn.emit('data', {
        type: 'STATE_SNAPSHOT',
        source: 'guest',
        state: {
          host: { hp: 20, pp: 0, maxPp: 0, ep: 0, sep: 1, combo: 0, initialHandDrawn: false, mulliganUsed: false, isReady: false },
          guest: { hp: 20, pp: 0, maxPp: 0, ep: 3, sep: 1, combo: 0, initialHandDrawn: false, mulliganUsed: false, isReady: false },
          cards: [],
          turnPlayer: 'host',
          turnCount: 1,
          phase: 'Start',
          gameStatus: 'preparing',
          tokenOptions: { host: [], guest: [] },
          revision: 1,
        },
      });
    });

    expect(screen.getByTestId('status')).toHaveTextContent('Guest connected! Game ready.');
  });

  it('retries snapshot requests when the host does not respond yet', () => {
    renderHarness('/game?host=false&room=ROOM123');

    const peer = mockPeerJs.peers[0];
    act(() => {
      peer.emit('open');
    });

    const conn = peer.connections[0];
    act(() => {
      conn.open = true;
      conn.emit('open');
    });

    expect(conn.send).toHaveBeenCalledTimes(1);

    act(() => {
      vi.advanceTimersByTime(2000);
    });

    expect(conn.send).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('status')).toHaveTextContent('Waiting for host session restore... retrying sync.');

    act(() => {
      conn.emit('data', {
        type: 'STATE_SNAPSHOT',
        source: 'host',
        state: {
          host: { hp: 20, pp: 0, maxPp: 0, ep: 0, sep: 1, combo: 0, initialHandDrawn: false, mulliganUsed: false, isReady: false },
          guest: { hp: 20, pp: 0, maxPp: 0, ep: 3, sep: 1, combo: 0, initialHandDrawn: false, mulliganUsed: false, isReady: false },
          cards: [{
            id: 'revealed-card-1',
            cardId: 'BP01-001',
            name: 'Aurelia',
            image: '/aurelia.png',
            zone: 'hand-host',
            owner: 'host',
            isTapped: false,
            isFlipped: false,
            counters: { atk: 0, hp: 0 },
          }],
          turnPlayer: 'host',
          turnCount: 1,
          phase: 'Start',
          gameStatus: 'preparing',
          tokenOptions: { host: [], guest: [] },
          revision: 1,
        },
      });
    });

    act(() => {
      vi.advanceTimersByTime(4000);
    });

    expect(conn.send).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('status')).toHaveTextContent('Connected to host! Game ready.');
  });

  it('reconnects if a host waiting on session restore stops responding', () => {
    renderHarness('/game?host=false&room=ROOM123');

    const peer = mockPeerJs.peers[0];
    act(() => {
      peer.emit('open');
    });

    const conn = peer.connections[0];
    act(() => {
      conn.open = true;
      conn.emit('open');
      conn.emit('data', {
        type: 'WAITING_FOR_HOST_SESSION',
        source: 'host',
      });
      vi.advanceTimersByTime(4000);
    });

    expect(screen.getByTestId('status')).toHaveTextContent('Host is choosing whether to resume the saved session. Waiting...');
    expect(screen.getByTestId('connection-state')).toHaveTextContent('reconnecting');
    expect(screen.getByTestId('can-interact')).toHaveTextContent('false');
    expect(peer.connect).toHaveBeenCalledTimes(1);
    expect(conn.send.mock.calls.filter(([message]) => message?.type === 'REQUEST_SNAPSHOT').length).toBeGreaterThan(1);

    act(() => {
      vi.advanceTimersByTime(3000);
    });

    expect(peer.connect).toHaveBeenCalledTimes(2);
  });

  it('continues waiting while the host keeps reporting a pending saved session', () => {
    renderHarness('/game?host=false&room=ROOM123');

    const peer = mockPeerJs.peers[0];
    act(() => peer.emit('open'));
    const conn = peer.connections[0];
    act(() => {
      conn.open = true;
      conn.emit('open');
      conn.emit('data', { type: 'WAITING_FOR_HOST_SESSION', source: 'host' });
    });

    for (let attempt = 0; attempt < 5; attempt += 1) {
      act(() => {
        vi.advanceTimersByTime(1000);
        conn.emit('data', { type: 'WAITING_FOR_HOST_SESSION', source: 'host' });
      });
    }

    expect(peer.connect).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('connection-state')).toHaveTextContent('reconnecting');
  });

  it('recovers from WAITING_FOR_HOST_SESSION when the host later sends a snapshot to the guest', () => {
    renderHarness('/game?host=false&room=ROOM123');

    const peer = mockPeerJs.peers[0];
    act(() => {
      peer.emit('open');
    });

    const conn = peer.connections[0];
    act(() => {
      conn.open = true;
      conn.emit('open');
      conn.emit('data', {
        type: 'WAITING_FOR_HOST_SESSION',
        source: 'host',
      });
      vi.advanceTimersByTime(4000);
    });

    expect(peer.connect).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('status')).toHaveTextContent('Host is choosing whether to resume the saved session. Waiting...');

    act(() => {
      conn.emit('data', {
        type: 'STATE_SNAPSHOT',
        source: 'host',
        state: {
          host: { hp: 18, pp: 0, maxPp: 0, ep: 0, sep: 1, combo: 0, initialHandDrawn: false, mulliganUsed: false, isReady: false },
          guest: { hp: 20, pp: 0, maxPp: 0, ep: 3, sep: 1, combo: 0, initialHandDrawn: false, mulliganUsed: false, isReady: false },
          cards: [],
          turnPlayer: 'host',
          turnCount: 2,
          phase: 'Main',
          gameStatus: 'playing',
          tokenOptions: { host: [], guest: [] },
          revision: 2,
        },
      });
      vi.advanceTimersByTime(4000);
    });

    expect(screen.getByTestId('host-hp')).toHaveTextContent('18');
    expect(screen.getByTestId('status')).toHaveTextContent('Connected to host! Game ready.');
    expect(peer.connect).toHaveBeenCalledTimes(1);
  });

  it('accepts a same-revision host snapshot on the guest after recovering from WAITING_FOR_HOST_SESSION', () => {
    renderHarness('/game?host=false&room=ROOM123');

    const peer = mockPeerJs.peers[0];
    act(() => {
      peer.emit('open');
    });

    const conn = peer.connections[0];
    act(() => {
      conn.open = true;
      conn.emit('open');
      conn.emit('data', {
        type: 'WAITING_FOR_HOST_SESSION',
        source: 'host',
      });
      conn.emit('data', {
        type: 'STATE_SNAPSHOT',
        source: 'host',
        state: {
          host: { hp: 18, pp: 0, maxPp: 0, ep: 0, sep: 1, combo: 0, initialHandDrawn: false, mulliganUsed: false, isReady: false },
          guest: { hp: 20, pp: 0, maxPp: 0, ep: 3, sep: 1, combo: 0, initialHandDrawn: false, mulliganUsed: false, isReady: false },
          cards: [],
          turnPlayer: 'host',
          turnCount: 2,
          phase: 'Main',
          gameStatus: 'playing',
          tokenOptions: { host: [], guest: [] },
          revision: 2,
        },
      });
      conn.emit('data', {
        type: 'STATE_SNAPSHOT',
        source: 'host',
        state: {
          host: { hp: 11, pp: 0, maxPp: 0, ep: 0, sep: 1, combo: 0, initialHandDrawn: false, mulliganUsed: false, isReady: false },
          guest: { hp: 20, pp: 0, maxPp: 0, ep: 3, sep: 1, combo: 0, initialHandDrawn: false, mulliganUsed: false, isReady: false },
          cards: [],
          turnPlayer: 'host',
          turnCount: 2,
          phase: 'End',
          gameStatus: 'playing',
          tokenOptions: { host: [], guest: [] },
          revision: 2,
        },
      });
    });

    expect(screen.getByTestId('host-hp')).toHaveTextContent('11');
    expect(screen.getByTestId('status')).toHaveTextContent('Connected to host! Game ready.');
    expect(screen.getByTestId('can-interact')).toHaveTextContent('true');
  });

  it('reconnects a spectator if a host waiting on session restore stops responding', () => {
    renderHarness('/game?spectator=true&room=ROOM123');

    const peer = mockPeerJs.peers[0];
    act(() => {
      peer.emit('open');
    });

    const conn = peer.connections[0];
    act(() => {
      conn.open = true;
      conn.emit('open');
      conn.emit('data', {
        type: 'WAITING_FOR_HOST_SESSION',
        source: 'host',
      });
      vi.advanceTimersByTime(4000);
    });

    expect(screen.getByTestId('status')).toHaveTextContent('Host is choosing whether to resume the saved session. Waiting...');
    expect(screen.getByTestId('connection-state')).toHaveTextContent('reconnecting');
    expect(screen.getByTestId('can-view')).toHaveTextContent('false');
    expect(screen.getByTestId('can-interact')).toHaveTextContent('false');
    expect(peer.connect).toHaveBeenCalledTimes(1);

    act(() => {
      vi.advanceTimersByTime(3000);
    });

    expect(peer.connect).toHaveBeenCalledTimes(2);
  });

  it('recovers from WAITING_FOR_HOST_SESSION when the host later sends a snapshot to a spectator', () => {
    renderHarness('/game?spectator=true&room=ROOM123');

    const peer = mockPeerJs.peers[0];
    act(() => {
      peer.emit('open');
    });

    const conn = peer.connections[0];
    act(() => {
      conn.open = true;
      conn.emit('open');
      conn.emit('data', {
        type: 'WAITING_FOR_HOST_SESSION',
        source: 'host',
      });
      vi.advanceTimersByTime(4000);
    });

    expect(peer.connect).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('status')).toHaveTextContent('Host is choosing whether to resume the saved session. Waiting...');

    act(() => {
      conn.emit('data', {
        type: 'STATE_SNAPSHOT',
        source: 'host',
        state: {
          host: { hp: 18, pp: 0, maxPp: 0, ep: 0, sep: 1, combo: 0, initialHandDrawn: false, mulliganUsed: false, isReady: false },
          guest: { hp: 20, pp: 0, maxPp: 0, ep: 3, sep: 1, combo: 0, initialHandDrawn: false, mulliganUsed: false, isReady: false },
          cards: [],
          turnPlayer: 'host',
          turnCount: 2,
          phase: 'Main',
          gameStatus: 'playing',
          tokenOptions: { host: [], guest: [] },
          revision: 2,
        },
      });
      vi.advanceTimersByTime(4000);
    });

    expect(screen.getByTestId('host-hp')).toHaveTextContent('18');
    expect(screen.getByTestId('status')).toHaveTextContent('Connected to host! Game ready.');
    expect(screen.getByTestId('can-view')).toHaveTextContent('true');
    expect(screen.getByTestId('can-interact')).toHaveTextContent('false');
    expect(peer.connect).toHaveBeenCalledTimes(1);
  });

  it('accepts a same-revision host snapshot on the spectator after recovering from WAITING_FOR_HOST_SESSION', () => {
    renderHarness('/game?spectator=true&room=ROOM123');

    const peer = mockPeerJs.peers[0];
    act(() => {
      peer.emit('open');
    });

    const conn = peer.connections[0];
    act(() => {
      conn.open = true;
      conn.emit('open');
      conn.emit('data', {
        type: 'WAITING_FOR_HOST_SESSION',
        source: 'host',
      });
      conn.emit('data', {
        type: 'STATE_SNAPSHOT',
        source: 'host',
        state: {
          host: { hp: 18, pp: 0, maxPp: 0, ep: 0, sep: 1, combo: 0, initialHandDrawn: false, mulliganUsed: false, isReady: false },
          guest: { hp: 20, pp: 0, maxPp: 0, ep: 3, sep: 1, combo: 0, initialHandDrawn: false, mulliganUsed: false, isReady: false },
          cards: [],
          turnPlayer: 'host',
          turnCount: 2,
          phase: 'Main',
          gameStatus: 'playing',
          tokenOptions: { host: [], guest: [] },
          revision: 2,
        },
      });
      conn.emit('data', {
        type: 'STATE_SNAPSHOT',
        source: 'host',
        state: {
          host: { hp: 11, pp: 0, maxPp: 0, ep: 0, sep: 1, combo: 0, initialHandDrawn: false, mulliganUsed: false, isReady: false },
          guest: { hp: 20, pp: 0, maxPp: 0, ep: 3, sep: 1, combo: 0, initialHandDrawn: false, mulliganUsed: false, isReady: false },
          cards: [],
          turnPlayer: 'host',
          turnCount: 2,
          phase: 'End',
          gameStatus: 'playing',
          tokenOptions: { host: [], guest: [] },
          revision: 2,
        },
      });
    });

    expect(screen.getByTestId('host-hp')).toHaveTextContent('11');
    expect(screen.getByTestId('status')).toHaveTextContent('Connected to host! Game ready.');
    expect(screen.getByTestId('can-view')).toHaveTextContent('true');
    expect(screen.getByTestId('can-interact')).toHaveTextContent('false');
  });

  it('applies guest events on the host side', () => {
    renderHarness('/game?host=true&room=ROOM123');

    const peer = mockPeerJs.peers[0];
    act(() => {
      peer.emit('open');
    });

    const conn = mockPeerJs.createConnection('guest');
    act(() => {
      peer.emit('connection', conn);
      conn.open = true;
      conn.emit('open');
      conn.emit('data', {
        type: 'EVENT',
        event: {
          type: 'MODIFY_PLAYER_STAT',
          actor: 'guest',
          playerKey: 'host',
          stat: 'hp',
          delta: -3,
        },
      });
    });

    expect(screen.getByTestId('host-hp')).toHaveTextContent('17');
  });

  it('ignores incoming events on the guest side', () => {
    renderHarness('/game?host=false&room=ROOM123');

    const peer = mockPeerJs.peers[0];
    act(() => {
      peer.emit('open');
    });

    const conn = peer.connections[0];
    act(() => {
      conn.open = true;
      conn.emit('open');
      conn.emit('data', {
        type: 'EVENT',
        event: {
          type: 'MODIFY_PLAYER_STAT',
          actor: 'host',
          playerKey: 'host',
          stat: 'hp',
          delta: -3,
        },
      });
    });

    expect(screen.getByTestId('host-hp')).toHaveTextContent('20');
  });

  it('ignores WAITING_FOR_HOST_SESSION on the host side and keeps the current status', () => {
    renderHarness('/game?host=true&room=ROOM123');

    const peer = mockPeerJs.peers[0];
    act(() => {
      peer.emit('open');
    });

    const conn = mockPeerJs.createConnection('guest');
    act(() => {
      peer.emit('connection', conn);
      conn.open = true;
      conn.emit('open');
      conn.emit('data', {
        type: 'WAITING_FOR_HOST_SESSION',
        source: 'guest',
      });
    });

    expect(screen.getByTestId('status')).toHaveTextContent('Guest connected! Game ready.');
  });

  it('falls back to reconnecting after snapshot retries are exhausted', () => {
    renderHarness('/game?host=false&room=ROOM123');

    const peer = mockPeerJs.peers[0];
    act(() => {
      peer.emit('open');
    });

    const conn = peer.connections[0];
    act(() => {
      conn.open = true;
      conn.emit('open');
    });

    act(() => {
      vi.advanceTimersByTime(6000);
    });

    expect(conn.send).toHaveBeenCalledTimes(3);
    expect(screen.getByTestId('status')).toHaveTextContent('Connecting to host...');
    expect(peer.connect).toHaveBeenCalledTimes(2);
  });

  it('reconnects after a guest-side connection error', () => {
    renderHarness('/game?host=false&room=ROOM123');

    const peer = mockPeerJs.peers[0];
    act(() => {
      peer.emit('open');
    });

    const conn = peer.connections[0];
    act(() => {
      conn.open = true;
      conn.emit('open');
      conn.emit('error');
    });

    expect(screen.getByTestId('connection-state')).toHaveTextContent('reconnecting');
    expect(screen.getByTestId('status')).toHaveTextContent('Connection error. Reconnecting...');
  });

  it('stops automatic guest reconnection after the retry limit and allows a manual retry', () => {
    renderHarness('/game?host=false&room=ROOM123');

    const peer = mockPeerJs.peers[0];
    act(() => peer.emit('open'));

    for (let attempt = 0; attempt < 10; attempt += 1) {
      const conn = peer.connections[peer.connections.length - 1];
      act(() => {
        conn.emit('close');
        vi.advanceTimersByTime(1000);
      });
    }

    const exhaustedConn = peer.connections[peer.connections.length - 1];
    act(() => {
      exhaustedConn.emit('close');
      vi.advanceTimersByTime(30_000);
    });

    expect(peer.connect).toHaveBeenCalledTimes(11);
    expect(peer.destroy).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('connection-state')).toHaveTextContent('disconnected');
    expect(screen.getByTestId('status')).toHaveTextContent('Automatic reconnection stopped. Use Reconnect to try again.');

    act(() => fireEvent.click(screen.getByRole('button', { name: 'Reconnect' })));

    expect(mockPeerJs.peers).toHaveLength(2);
    expect(screen.getByTestId('connection-state')).toHaveTextContent('connecting');
  });

  it('stops repeated guest peer recreation even when signaling opens between failures', () => {
    renderHarness('/game?host=false&room=ROOM123');

    for (let attempt = 0; attempt < 10; attempt += 1) {
      const peer = mockPeerJs.peers[mockPeerJs.peers.length - 1];
      act(() => {
        peer.emit('open');
        peer.emit('error');
        vi.advanceTimersByTime(1000);
      });
    }

    const exhaustedPeer = mockPeerJs.peers[mockPeerJs.peers.length - 1];
    act(() => {
      exhaustedPeer.emit('open');
      exhaustedPeer.emit('error');
      vi.advanceTimersByTime(30_000);
    });

    expect(mockPeerJs.peers).toHaveLength(11);
    expect(exhaustedPeer.destroy).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('connection-state')).toHaveTextContent('disconnected');
  });

  it('resets the guest recovery limit only after receiving a valid host snapshot', () => {
    renderHarness('/game?host=false&room=ROOM123');

    const peer = mockPeerJs.peers[0];
    act(() => peer.emit('open'));

    for (let attempt = 0; attempt < 10; attempt += 1) {
      const conn = peer.connections[peer.connections.length - 1];
      act(() => {
        conn.emit('close');
        vi.advanceTimersByTime(1000);
      });
    }

    const recoveredConn = peer.connections[peer.connections.length - 1];
    act(() => {
      recoveredConn.open = true;
      recoveredConn.emit('open');
      recoveredConn.emit('data', {
        type: 'STATE_SNAPSHOT',
        source: 'host',
        state: buildSyncState({ revision: 1 }),
      });
      recoveredConn.emit('close');
      vi.advanceTimersByTime(1000);
    });

    expect(peer.connect).toHaveBeenCalledTimes(12);
    expect(peer.destroy).not.toHaveBeenCalled();
    expect(screen.getByTestId('connection-state')).toHaveTextContent('connecting');
  });

  it('reconnects after a guest-side peer disconnect', () => {
    renderHarness('/game?host=false&room=ROOM123');

    const peer = mockPeerJs.peers[0];
    act(() => {
      peer.emit('open');
      peer.emit('disconnected');
    });

    expect(screen.getByTestId('connection-state')).toHaveTextContent('reconnecting');
    expect(screen.getByTestId('status')).toHaveTextContent('Peer connection lost. Reconnecting...');
  });

  it('recreates the guest peer after a signaling disconnect', () => {
    renderHarness('/game?host=false&room=ROOM123');

    const firstPeer = mockPeerJs.peers[0];
    act(() => {
      firstPeer.emit('open');
      firstPeer.disconnected = true;
      firstPeer.emit('disconnected');
      vi.advanceTimersByTime(1000);
    });

    expect(firstPeer.destroy).toHaveBeenCalledTimes(1);
    expect(mockPeerJs.peers).toHaveLength(2);

    const secondPeer = mockPeerJs.peers[1];
    act(() => secondPeer.emit('open'));
    expect(secondPeer.connect).toHaveBeenCalledWith(
      'sv-evolve-ROOM123',
      expect.objectContaining({ metadata: expect.objectContaining({ connectionRole: 'guest' }) })
    );
  });

  it('uses one recovery path when the data connection and peer fail together', () => {
    renderHarness('/game?host=false&room=ROOM123');

    const firstPeer = mockPeerJs.peers[0];
    act(() => firstPeer.emit('open'));
    const firstConn = firstPeer.connections[0];
    act(() => {
      firstConn.open = true;
      firstConn.emit('open');
      firstConn.emit('data', {
        type: 'STATE_SNAPSHOT',
        source: 'host',
        state: buildSyncState({ revision: 1 }),
      });
      firstConn.emit('close');
      firstPeer.disconnected = true;
      firstPeer.emit('disconnected');
      vi.advanceTimersByTime(1000);
    });

    expect(mockPeerJs.peers).toHaveLength(2);
    expect(firstPeer.connect).toHaveBeenCalledTimes(1);

    const recoveredPeer = mockPeerJs.peers[1];
    act(() => recoveredPeer.emit('open'));
    expect(recoveredPeer.connect).toHaveBeenCalledTimes(1);
  });

  it('keeps the active host connection until a newer attempt actually opens', () => {
    renderHarness('/game?host=true&room=ROOM123');

    const peer = mockPeerJs.peers[0];
    act(() => peer.emit('open'));
    const activeConn = mockPeerJs.createConnection('guest-current', {
      connectionRole: 'guest', clientSessionId: 'session-a', connectionAttempt: 1,
    });
    act(() => {
      peer.emit('connection', activeConn);
      activeConn.open = true;
      activeConn.emit('open');
    });

    const replacementConn = mockPeerJs.createConnection('guest-new', {
      connectionRole: 'guest', clientSessionId: 'session-a', connectionAttempt: 2,
    });
    act(() => peer.emit('connection', replacementConn));
    expect(activeConn.close).not.toHaveBeenCalled();

    act(() => {
      replacementConn.open = true;
      replacementConn.emit('open');
    });
    expect(activeConn.close).toHaveBeenCalledTimes(1);
  });

  it('rejects a stale guest connection attempt without replacing the active one', () => {
    renderHarness('/game?host=true&room=ROOM123');

    const peer = mockPeerJs.peers[0];
    act(() => peer.emit('open'));
    const activeConn = mockPeerJs.createConnection('guest-current', {
      connectionRole: 'guest', clientSessionId: 'session-a', connectionAttempt: 2,
    });
    act(() => {
      peer.emit('connection', activeConn);
      activeConn.open = true;
      activeConn.emit('open');
    });

    const staleConn = mockPeerJs.createConnection('guest-stale', {
      connectionRole: 'guest', clientSessionId: 'session-a', connectionAttempt: 1,
    });
    act(() => peer.emit('connection', staleConn));

    expect(staleConn.close).toHaveBeenCalledTimes(1);
    expect(activeConn.close).not.toHaveBeenCalled();
    expect(screen.getByTestId('connection-state')).toHaveTextContent('connected');
  });

  it('does not promote an older pending attempt that opens after a newer one', () => {
    renderHarness('/game?host=true&room=ROOM123');

    const peer = mockPeerJs.peers[0];
    act(() => peer.emit('open'));
    const olderConn = mockPeerJs.createConnection('guest-older', {
      connectionRole: 'guest', clientSessionId: 'session-a', connectionAttempt: 2,
    });
    const newerConn = mockPeerJs.createConnection('guest-newer', {
      connectionRole: 'guest', clientSessionId: 'session-a', connectionAttempt: 3,
    });
    act(() => {
      peer.emit('connection', olderConn);
      peer.emit('connection', newerConn);
      newerConn.open = true;
      newerConn.emit('open');
      olderConn.open = true;
      olderConn.emit('open');
    });

    expect(olderConn.close).toHaveBeenCalledTimes(1);
    expect(newerConn.close).not.toHaveBeenCalled();
    expect(screen.getByTestId('connection-state')).toHaveTextContent('connected');
  });

  it('keeps an open data channel while guest signaling reconnects', () => {
    renderHarness('/game?host=false&room=ROOM123');

    const peer = mockPeerJs.peers[0];
    act(() => peer.emit('open'));
    const conn = peer.connections[0];
    act(() => {
      conn.open = true;
      conn.emit('open');
      conn.emit('data', {
        type: 'STATE_SNAPSHOT',
        source: 'host',
        state: buildSyncState({ revision: 1 }),
      });
      peer.disconnected = true;
      peer.emit('disconnected');
      vi.advanceTimersByTime(3000);
      peer.emit('open');
    });

    expect(peer.reconnect).toHaveBeenCalledTimes(1);
    expect(peer.connect).toHaveBeenCalledTimes(1);
    expect(conn.close).not.toHaveBeenCalled();
    expect(peer.destroy).not.toHaveBeenCalled();
    expect(mockPeerJs.peers).toHaveLength(1);
    expect(screen.getByTestId('connection-state')).toHaveTextContent('connected');
  });

  it('keeps the guest locked if signaling reconnects before the initial snapshot arrives', () => {
    renderHarness('/game?host=false&room=ROOM123');

    const peer = mockPeerJs.peers[0];
    act(() => peer.emit('open'));
    const conn = peer.connections[0];
    act(() => {
      conn.open = true;
      conn.emit('open');
      peer.disconnected = true;
      peer.emit('disconnected');
      peer.emit('open');
    });

    expect(peer.connect).toHaveBeenCalledTimes(1);
    expect(conn.close).not.toHaveBeenCalled();
    expect(screen.getByTestId('connection-state')).toHaveTextContent('reconnecting');
    expect(screen.getByTestId('can-interact')).toHaveTextContent('false');
  });

  it('keeps an open host data channel when signaling reconnects', () => {
    renderHarness('/game?host=true&room=ROOM123');

    const peer = mockPeerJs.peers[0];
    act(() => peer.emit('open'));
    const conn = mockPeerJs.createConnection('guest');
    act(() => {
      peer.emit('connection', conn);
      conn.open = true;
      conn.emit('open');
      peer.disconnected = true;
      peer.emit('disconnected');
      peer.emit('open');
      vi.advanceTimersByTime(3000);
    });

    expect(peer.reconnect).toHaveBeenCalledTimes(1);
    expect(peer.destroy).not.toHaveBeenCalled();
    expect(conn.close).not.toHaveBeenCalled();
    expect(screen.getByTestId('connection-state')).toHaveTextContent('connected');
  });

  it('recreates the host peer with the same room id after signaling disconnects', () => {
    renderHarness('/game?host=true&room=ROOM123');

    const firstPeer = mockPeerJs.peers[0];
    act(() => {
      firstPeer.emit('open');
      firstPeer.disconnected = true;
      firstPeer.emit('disconnected');
      vi.advanceTimersByTime(3000);
    });

    expect(firstPeer.destroy).toHaveBeenCalledTimes(1);
    expect(mockPeerJs.peers).toHaveLength(2);
    expect(mockPeerJs.peers[1].id).toBe('sv-evolve-ROOM123');
  });

  it('uses negotiated heartbeats to recover a half-open guest connection', () => {
    renderHarness('/game?host=false&room=ROOM123');

    const peer = mockPeerJs.peers[0];
    act(() => peer.emit('open'));
    const conn = peer.connections[0];
    act(() => {
      conn.open = true;
      conn.emit('open');
      conn.emit('data', {
        type: 'STATE_SNAPSHOT',
        source: 'host',
        state: buildSyncState({ revision: 1 }),
      });
      conn.emit('data', { type: 'CONNECTION_CAPABILITIES', heartbeat: true });
      vi.advanceTimersByTime(35000);
    });

    expect(conn.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'CONNECTION_HEARTBEAT' }));
    expect(conn.close).toHaveBeenCalled();
    expect(screen.getByTestId('connection-state')).toHaveTextContent('reconnecting');
  });

  it('keeps a negotiated connection open when heartbeat acknowledgements arrive', () => {
    renderHarness('/game?host=false&room=ROOM123');

    const peer = mockPeerJs.peers[0];
    act(() => peer.emit('open'));
    const conn = peer.connections[0];
    act(() => {
      conn.open = true;
      conn.emit('open');
      conn.emit('data', {
        type: 'STATE_SNAPSHOT',
        source: 'host',
        state: buildSyncState({ revision: 1 }),
      });
      conn.emit('data', { type: 'CONNECTION_CAPABILITIES', heartbeat: true });
      vi.advanceTimersByTime(5000);
    });

    const heartbeat = conn.send.mock.calls.find(([message]) => message?.type === 'CONNECTION_HEARTBEAT')?.[0];
    act(() => {
      conn.emit('data', { type: 'CONNECTION_HEARTBEAT_ACK', sentAt: heartbeat.sentAt });
      vi.advanceTimersByTime(9000);
    });

    expect(conn.close).not.toHaveBeenCalled();
    expect(screen.getByTestId('connection-state')).toHaveTextContent('connected');
  });

  it('keeps backward-compatible connections open when heartbeat capability is not negotiated', () => {
    renderHarness('/game?host=false&room=ROOM123');

    const peer = mockPeerJs.peers[0];
    act(() => peer.emit('open'));
    const conn = peer.connections[0];
    act(() => {
      conn.open = true;
      conn.emit('open');
      conn.emit('data', {
        type: 'STATE_SNAPSHOT',
        source: 'host',
        state: buildSyncState({ revision: 1 }),
      });
      vi.advanceTimersByTime(30000);
    });

    expect(conn.close).not.toHaveBeenCalled();
  });

  it('does not close a negotiated connection when a heartbeat timeout runs while hidden', () => {
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    renderHarness('/game?host=false&room=ROOM123');

    const peer = mockPeerJs.peers[0];
    act(() => peer.emit('open'));
    const conn = peer.connections[0];
    act(() => {
      conn.open = true;
      conn.emit('open');
      conn.emit('data', {
        type: 'STATE_SNAPSHOT',
        source: 'host',
        state: buildSyncState({ revision: 1 }),
      });
      conn.emit('data', { type: 'CONNECTION_CAPABILITIES', heartbeat: true });
      vi.advanceTimersByTime(5000);
    });

    const heartbeatTimeout = [...setTimeoutSpy.mock.calls]
      .reverse()
      .find(([, delay]) => delay === 30000)?.[0];
    expect(heartbeatTimeout).toBeTypeOf('function');
    const visibilitySpy = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');

    act(() => {
      (heartbeatTimeout as () => void)();
    });

    expect(conn.close).not.toHaveBeenCalled();
    visibilitySpy.mockRestore();
    setTimeoutSpy.mockRestore();
    vi.clearAllTimers();
  });

  it('reconnects after a guest-side peer error', () => {
    renderHarness('/game?host=false&room=ROOM123');

    const peer = mockPeerJs.peers[0];
    act(() => {
      peer.emit('open');
      peer.emit('error');
    });

    expect(screen.getByTestId('connection-state')).toHaveTextContent('reconnecting');
    expect(screen.getByTestId('status')).toHaveTextContent('Unable to reach host. Reconnecting...');
  });

  it('ignores a stale snapshot retry timer after the guest reconnects on a new connection', () => {
    renderHarness('/game?host=false&room=ROOM123');

    const peer = mockPeerJs.peers[0];
    act(() => {
      peer.emit('open');
    });

    const firstConn = peer.connections[0];
    act(() => {
      firstConn.open = true;
      firstConn.emit('open');
    });

    act(() => {
      firstConn.emit('close');
      vi.advanceTimersByTime(1000);
    });

    const secondConn = peer.connections[1];
    act(() => {
      secondConn.open = true;
      secondConn.emit('open');
    });

    const secondConnSendCount = secondConn.send.mock.calls.length;

    act(() => {
      vi.advanceTimersByTime(2000);
    });

    expect(peer.connect).toHaveBeenCalledTimes(2);
    expect(secondConn.send).toHaveBeenCalledTimes(secondConnSendCount + 1);
    expect(screen.getByTestId('status')).toHaveTextContent('Waiting for host session restore... retrying sync.');
  });

  it('ignores stale errors from the previous guest connection after reconnecting', () => {
    renderHarness('/game?host=false&room=ROOM123');

    const peer = mockPeerJs.peers[0];
    act(() => {
      peer.emit('open');
    });

    const firstConn = peer.connections[0];
    act(() => {
      firstConn.open = true;
      firstConn.emit('open');
    });

    act(() => {
      firstConn.emit('close');
      vi.advanceTimersByTime(1000);
    });

    const secondConn = peer.connections[1];
    act(() => {
      secondConn.open = true;
      secondConn.emit('open');
    });

    expect(screen.getByTestId('connection-state')).toHaveTextContent('reconnecting');
    expect(screen.getByTestId('status')).toHaveTextContent('Connected to host. Syncing latest game state...');

    act(() => {
      firstConn.emit('error');
    });

    expect(peer.connect).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('connection-state')).toHaveTextContent('reconnecting');
    expect(screen.getByTestId('status')).toHaveTextContent('Connected to host. Syncing latest game state...');
    expect(screen.getByTestId('can-interact')).toHaveTextContent('false');
  });

  it('ignores stale snapshots from the previous guest connection after reconnecting', () => {
    renderHarness('/game?host=false&room=ROOM123');

    const peer = mockPeerJs.peers[0];
    act(() => {
      peer.emit('open');
    });

    const firstConn = peer.connections[0];
    act(() => {
      firstConn.open = true;
      firstConn.emit('open');
      firstConn.emit('data', {
        type: 'STATE_SNAPSHOT',
        source: 'host',
        state: {
          host: { hp: 13, pp: 0, maxPp: 0, ep: 0, sep: 1, combo: 0, initialHandDrawn: false, mulliganUsed: false, isReady: false },
          guest: { hp: 20, pp: 0, maxPp: 0, ep: 3, sep: 1, combo: 0, initialHandDrawn: false, mulliganUsed: false, isReady: false },
          cards: [],
          turnPlayer: 'host',
          turnCount: 2,
          phase: 'Main',
          gameStatus: 'playing',
          tokenOptions: { host: [], guest: [] },
          revision: 4,
        },
      });
    });

    expect(screen.getByTestId('host-hp')).toHaveTextContent('13');

    act(() => {
      firstConn.emit('close');
      vi.advanceTimersByTime(1000);
    });

    const secondConn = peer.connections[1];
    act(() => {
      secondConn.open = true;
      secondConn.emit('open');
      secondConn.emit('data', {
        type: 'STATE_SNAPSHOT',
        source: 'host',
        state: {
          host: { hp: 17, pp: 0, maxPp: 0, ep: 0, sep: 1, combo: 0, initialHandDrawn: false, mulliganUsed: false, isReady: false },
          guest: { hp: 20, pp: 0, maxPp: 0, ep: 3, sep: 1, combo: 0, initialHandDrawn: false, mulliganUsed: false, isReady: false },
          cards: [],
          turnPlayer: 'host',
          turnCount: 3,
          phase: 'Main',
          gameStatus: 'playing',
          tokenOptions: { host: [], guest: [] },
          revision: 5,
        },
      });
    });

    expect(screen.getByTestId('host-hp')).toHaveTextContent('17');

    act(() => {
      firstConn.emit('data', {
        type: 'STATE_SNAPSHOT',
        source: 'host',
        state: {
          host: { hp: 1, pp: 0, maxPp: 0, ep: 0, sep: 1, combo: 0, initialHandDrawn: false, mulliganUsed: false, isReady: false },
          guest: { hp: 20, pp: 0, maxPp: 0, ep: 3, sep: 1, combo: 0, initialHandDrawn: false, mulliganUsed: false, isReady: false },
          cards: [],
          turnPlayer: 'host',
          turnCount: 4,
          phase: 'End',
          gameStatus: 'playing',
          tokenOptions: { host: [], guest: [] },
          revision: 6,
        },
      });
    });

    expect(screen.getByTestId('host-hp')).toHaveTextContent('17');
    expect(screen.getByTestId('status')).toHaveTextContent('Connected to host! Game ready.');
  });

  it('ignores WAITING_FOR_HOST_SESSION from the previous guest connection after reconnecting', () => {
    renderHarness('/game?host=false&room=ROOM123');

    const peer = mockPeerJs.peers[0];
    act(() => {
      peer.emit('open');
    });

    const firstConn = peer.connections[0];
    act(() => {
      firstConn.open = true;
      firstConn.emit('open');
      firstConn.emit('data', {
        type: 'STATE_SNAPSHOT',
        source: 'host',
        state: {
          host: { hp: 13, pp: 0, maxPp: 0, ep: 0, sep: 1, combo: 0, initialHandDrawn: false, mulliganUsed: false, isReady: false },
          guest: { hp: 20, pp: 0, maxPp: 0, ep: 3, sep: 1, combo: 0, initialHandDrawn: false, mulliganUsed: false, isReady: false },
          cards: [],
          turnPlayer: 'host',
          turnCount: 2,
          phase: 'Main',
          gameStatus: 'playing',
          tokenOptions: { host: [], guest: [] },
          revision: 4,
        },
      });
    });

    act(() => {
      firstConn.emit('close');
      vi.advanceTimersByTime(1000);
    });

    const secondConn = peer.connections[1];
    act(() => {
      secondConn.open = true;
      secondConn.emit('open');
      secondConn.emit('data', {
        type: 'STATE_SNAPSHOT',
        source: 'host',
        state: {
          host: { hp: 17, pp: 0, maxPp: 0, ep: 0, sep: 1, combo: 0, initialHandDrawn: false, mulliganUsed: false, isReady: false },
          guest: { hp: 20, pp: 0, maxPp: 0, ep: 3, sep: 1, combo: 0, initialHandDrawn: false, mulliganUsed: false, isReady: false },
          cards: [],
          turnPlayer: 'host',
          turnCount: 3,
          phase: 'Main',
          gameStatus: 'playing',
          tokenOptions: { host: [], guest: [] },
          revision: 5,
        },
      });
    });

    act(() => {
      firstConn.emit('data', {
        type: 'WAITING_FOR_HOST_SESSION',
        source: 'host',
      });
    });

    expect(screen.getByTestId('host-hp')).toHaveTextContent('17');
    expect(screen.getByTestId('status')).toHaveTextContent('Connected to host! Game ready.');
    expect(screen.getByTestId('can-interact')).toHaveTextContent('true');
  });

  it('accepts the first snapshot from a new host connection even when the revision goes backwards', () => {
    renderHarness('/game?host=false&room=ROOM123');

    const peer = mockPeerJs.peers[0];
    act(() => {
      peer.emit('open');
    });

    const firstConn = peer.connections[0];
    act(() => {
      firstConn.open = true;
      firstConn.emit('open');
      firstConn.emit('data', {
        type: 'STATE_SNAPSHOT',
        source: 'host',
        state: {
          host: { hp: 13, pp: 4, maxPp: 5, ep: 2, sep: 1, combo: 1, initialHandDrawn: true, mulliganUsed: true, isReady: true },
          guest: { hp: 20, pp: 0, maxPp: 0, ep: 3, sep: 1, combo: 0, initialHandDrawn: true, mulliganUsed: false, isReady: false },
          cards: [],
          turnPlayer: 'host',
          turnCount: 3,
          phase: 'Main',
          gameStatus: 'playing',
          tokenOptions: { host: [], guest: [] },
          revision: 7,
        },
      });
    });

    expect(screen.getByTestId('host-hp')).toHaveTextContent('13');

    act(() => {
      firstConn.emit('close');
      vi.advanceTimersByTime(1000);
    });

    const secondConn = peer.connections[1];
    act(() => {
      secondConn.open = true;
      secondConn.emit('open');
      secondConn.emit('data', {
        type: 'STATE_SNAPSHOT',
        source: 'host',
        state: {
          host: { hp: 20, pp: 0, maxPp: 0, ep: 0, sep: 1, combo: 0, initialHandDrawn: false, mulliganUsed: false, isReady: false },
          guest: { hp: 20, pp: 0, maxPp: 0, ep: 3, sep: 1, combo: 0, initialHandDrawn: false, mulliganUsed: false, isReady: false },
          cards: [],
          turnPlayer: 'host',
          turnCount: 1,
          phase: 'Start',
          gameStatus: 'preparing',
          tokenOptions: { host: [], guest: [] },
          revision: 0,
        },
      });
    });

    expect(screen.getByTestId('host-hp')).toHaveTextContent('20');
    expect(screen.getByTestId('status')).toHaveTextContent('Connected to host! Game ready.');
  });

  it('accepts a same-revision host snapshot on the guest after initial sync', () => {
    renderHarness('/game?host=false&room=ROOM123');

    const peer = mockPeerJs.peers[0];
    act(() => {
      peer.emit('open');
    });

    const conn = peer.connections[0];
    act(() => {
      conn.open = true;
      conn.emit('open');
      conn.emit('data', {
        type: 'STATE_SNAPSHOT',
        source: 'host',
        state: {
          host: { hp: 20, pp: 0, maxPp: 0, ep: 0, sep: 1, combo: 0, initialHandDrawn: false, mulliganUsed: false, isReady: false },
          guest: { hp: 20, pp: 0, maxPp: 0, ep: 3, sep: 1, combo: 0, initialHandDrawn: false, mulliganUsed: false, isReady: false },
          cards: [],
          turnPlayer: 'host',
          turnCount: 1,
          phase: 'Start',
          gameStatus: 'playing',
          tokenOptions: { host: [], guest: [] },
          revision: 3,
        },
      });
      conn.emit('data', {
        type: 'STATE_SNAPSHOT',
        source: 'host',
        state: {
          host: { hp: 14, pp: 0, maxPp: 0, ep: 0, sep: 1, combo: 0, initialHandDrawn: false, mulliganUsed: false, isReady: false },
          guest: { hp: 20, pp: 0, maxPp: 0, ep: 3, sep: 1, combo: 0, initialHandDrawn: false, mulliganUsed: false, isReady: false },
          cards: [],
          turnPlayer: 'host',
          turnCount: 1,
          phase: 'Main',
          gameStatus: 'playing',
          tokenOptions: { host: [], guest: [] },
          revision: 3,
        },
      });
    });

    expect(screen.getByTestId('host-hp')).toHaveTextContent('14');
  });

  it('keeps guest Look Top work in progress during normal host snapshots', () => {
    const { conn } = connectGuest();

    const guestDeckCards = [
      {
        id: 'guest-top-1',
        cardId: 'BP01-001',
        name: 'Guest Top 1',
        image: '',
        zone: 'mainDeck-guest',
        owner: 'guest' as const,
        isTapped: false,
        isFlipped: false,
        counters: { atk: 0, hp: 0 },
      },
      {
        id: 'guest-top-2',
        cardId: 'BP01-002',
        name: 'Guest Top 2',
        image: '',
        zone: 'mainDeck-guest',
        owner: 'guest' as const,
        isTapped: false,
        isFlipped: false,
        counters: { atk: 0, hp: 0 },
      },
    ];

    act(() => {
      conn.emit('data', {
        type: 'STATE_SNAPSHOT',
        source: 'host',
        state: {
          host: { hp: 20, pp: 0, maxPp: 0, ep: 0, sep: 1, combo: 0, initialHandDrawn: false, mulliganUsed: false, isReady: false },
          guest: { hp: 20, pp: 0, maxPp: 0, ep: 3, sep: 1, combo: 0, initialHandDrawn: false, mulliganUsed: false, isReady: false },
          cards: guestDeckCards,
          turnPlayer: 'host',
          turnCount: 1,
          phase: 'Start',
          gameStatus: 'playing',
          tokenOptions: { host: [], guest: [] },
          revision: 2,
        },
      });
    });

    fireEvent.click(screen.getByRole('button', { name: 'Guest Look Top 2' }));
    expect(screen.getByTestId('top-deck-count')).toHaveTextContent('2');

    act(() => {
      conn.emit('data', {
        type: 'STATE_SNAPSHOT',
        source: 'host',
        state: {
          host: { hp: 19, pp: 0, maxPp: 0, ep: 0, sep: 1, combo: 0, initialHandDrawn: false, mulliganUsed: false, isReady: false },
          guest: { hp: 20, pp: 0, maxPp: 0, ep: 3, sep: 1, combo: 0, initialHandDrawn: false, mulliganUsed: false, isReady: false },
          cards: guestDeckCards,
          turnPlayer: 'host',
          turnCount: 1,
          phase: 'Main',
          gameStatus: 'playing',
          tokenOptions: { host: [], guest: [] },
          revision: 3,
        },
      });
    });

    expect(screen.getByTestId('host-hp')).toHaveTextContent('19');
    expect(screen.getByTestId('top-deck-count')).toHaveTextContent('2');
  });

  it('closes guest Look Top work in progress when a host snapshot changes the target deck top', () => {
    const { conn } = connectGuest();

    const guestDeckCards = [
      {
        id: 'guest-top-1',
        cardId: 'BP01-001',
        name: 'Guest Top 1',
        image: '',
        zone: 'mainDeck-guest',
        owner: 'guest' as const,
        isTapped: false,
        isFlipped: false,
        counters: { atk: 0, hp: 0 },
      },
      {
        id: 'guest-top-2',
        cardId: 'BP01-002',
        name: 'Guest Top 2',
        image: '',
        zone: 'mainDeck-guest',
        owner: 'guest' as const,
        isTapped: false,
        isFlipped: false,
        counters: { atk: 0, hp: 0 },
      },
    ];

    act(() => {
      conn.emit('data', {
        type: 'STATE_SNAPSHOT',
        source: 'host',
        state: {
          host: { hp: 20, pp: 0, maxPp: 0, ep: 0, sep: 1, combo: 0, initialHandDrawn: false, mulliganUsed: false, isReady: false },
          guest: { hp: 20, pp: 0, maxPp: 0, ep: 3, sep: 1, combo: 0, initialHandDrawn: false, mulliganUsed: false, isReady: false },
          cards: guestDeckCards,
          turnPlayer: 'host',
          turnCount: 1,
          phase: 'Start',
          gameStatus: 'playing',
          tokenOptions: { host: [], guest: [] },
          revision: 2,
        },
      });
    });

    fireEvent.click(screen.getByRole('button', { name: 'Guest Look Top 2' }));
    expect(screen.getByTestId('top-deck-count')).toHaveTextContent('2');

    act(() => {
      conn.emit('data', {
        type: 'STATE_SNAPSHOT',
        source: 'host',
        state: {
          host: { hp: 19, pp: 0, maxPp: 0, ep: 0, sep: 1, combo: 0, initialHandDrawn: false, mulliganUsed: false, isReady: false },
          guest: { hp: 20, pp: 0, maxPp: 0, ep: 3, sep: 1, combo: 0, initialHandDrawn: false, mulliganUsed: false, isReady: false },
          cards: [
            { ...guestDeckCards[0], zone: 'hand-guest' },
            { ...guestDeckCards[1], zone: 'cemetery-guest' },
            {
              id: 'guest-top-3',
              cardId: 'BP01-003',
              name: 'Guest Top 3',
              image: '',
              zone: 'mainDeck-guest',
              owner: 'guest' as const,
              isTapped: false,
              isFlipped: false,
              counters: { atk: 0, hp: 0 },
            },
            {
              id: 'guest-top-4',
              cardId: 'BP01-004',
              name: 'Guest Top 4',
              image: '',
              zone: 'mainDeck-guest',
              owner: 'guest' as const,
              isTapped: false,
              isFlipped: false,
              counters: { atk: 0, hp: 0 },
            },
          ],
          turnPlayer: 'host',
          turnCount: 1,
          phase: 'Main',
          gameStatus: 'playing',
          tokenOptions: { host: [], guest: [] },
          revision: 3,
        },
      });
    });

    expect(screen.getByTestId('host-hp')).toHaveTextContent('19');
    expect(screen.getByTestId('top-deck-count')).toHaveTextContent('0');
  });

  it('ignores stale host snapshots after the initial guest sync has completed', () => {
    renderHarness('/game?host=false&room=ROOM123');

    const peer = mockPeerJs.peers[0];
    act(() => {
      peer.emit('open');
    });

    const conn = peer.connections[0];
    act(() => {
      conn.open = true;
      conn.emit('open');
      conn.emit('data', {
        type: 'STATE_SNAPSHOT',
        source: 'host',
        state: {
          host: { hp: 13, pp: 0, maxPp: 0, ep: 0, sep: 1, combo: 0, initialHandDrawn: false, mulliganUsed: false, isReady: false },
          guest: { hp: 20, pp: 0, maxPp: 0, ep: 3, sep: 1, combo: 0, initialHandDrawn: false, mulliganUsed: false, isReady: false },
          cards: [],
          turnPlayer: 'host',
          turnCount: 2,
          phase: 'Main',
          gameStatus: 'playing',
          tokenOptions: { host: [], guest: [] },
          revision: 4,
        },
      });
      conn.emit('data', {
        type: 'STATE_SNAPSHOT',
        source: 'host',
        state: {
          host: { hp: 20, pp: 0, maxPp: 0, ep: 0, sep: 1, combo: 0, initialHandDrawn: false, mulliganUsed: false, isReady: false },
          guest: { hp: 20, pp: 0, maxPp: 0, ep: 3, sep: 1, combo: 0, initialHandDrawn: false, mulliganUsed: false, isReady: false },
          cards: [],
          turnPlayer: 'host',
          turnCount: 1,
          phase: 'Start',
          gameStatus: 'preparing',
          tokenOptions: { host: [], guest: [] },
          revision: 3,
        },
      });
    });

    expect(screen.getByTestId('host-hp')).toHaveTextContent('13');
  });

  it('responds to snapshot requests as host and ignores stale connection closes', async () => {
    installMockCatalogFetch([
      createCatalogCard({
        id: 'CARD-RESTORE',
        image: '/catalog-card.png',
      }),
    ]);

    seedHostSavedSession({
      cards: [
        {
          id: 'restorable-card',
          cardId: 'CARD-RESTORE',
          name: 'Catalog Card',
          image: '/catalog-card.png',
          zone: 'hand-host',
          owner: 'host',
          isTapped: false,
          isFlipped: false,
          counters: { atk: 0, hp: 0 },
        },
      ],
      lastGameState: buildSyncState({ revision: 41 }),
      lastUndoableCardMoveState: buildSyncState({ revision: 42 }),
      lastUndoableCardMoveActor: 'host',
      revision: 7,
      gameStatus: 'playing',
      turnCount: 3,
      phase: 'Main',
    });

    renderResumedHostHarness({
      cards: [
        {
          id: 'restorable-card',
          cardId: 'CARD-RESTORE',
          name: 'Catalog Card',
          image: '/catalog-card.png',
          zone: 'hand-host',
          owner: 'host',
          isTapped: false,
          isFlipped: false,
          counters: { atk: 0, hp: 0 },
        },
      ],
      lastGameState: buildSyncState({ revision: 41 }),
      lastUndoableCardMoveState: buildSyncState({ revision: 42 }),
      lastUndoableCardMoveActor: 'host',
      revision: 7,
      gameStatus: 'playing',
      turnCount: 3,
      phase: 'Main',
    });

    await flushCatalogEffects();

    const peer = mockPeerJs.peers[0];

    act(() => {
      peer.emit('open');
    });

    const firstConn = mockPeerJs.createConnection('guest');
    act(() => {
      peer.emit('connection', firstConn);
      firstConn.open = true;
      firstConn.emit('open');
    });

    const secondConn = mockPeerJs.createConnection('guest');
    act(() => {
      peer.emit('connection', secondConn);
      secondConn.open = true;
      secondConn.emit('open');
    });

    act(() => {
      firstConn.emit('close');
    });

    expect(screen.getByTestId('connection-state')).toHaveTextContent('connected');

    act(() => {
      secondConn.emit('data', {
        type: 'REQUEST_SNAPSHOT',
        lastKnownRevision: 0,
        source: 'guest',
      });
    });

    expect(secondConn.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'STATE_SNAPSHOT',
      source: 'host',
    }));
    const snapshotCall = secondConn.send.mock.calls.find(([message]) => message?.type === 'STATE_SNAPSHOT');
    expect(snapshotCall?.[0]).toMatchObject({
      state: expect.objectContaining({
        lastGameState: null,
        lastUndoableCardMoveState: null,
        networkHasUndoableTurn: true,
        networkHasUndoableCardMove: true,
      }),
    });
    expect(snapshotCall?.[0]?.state?.cards?.[0]?.image).toBe('/catalog-card.png');
    expect(screen.getByTestId('status')).toHaveTextContent('Guest connected! Game ready.');
  });

  it('ignores events from a replaced guest connection on the host side', () => {
    renderHarness('/game?host=true&room=ROOM123');

    const peer = mockPeerJs.peers[0];
    act(() => {
      peer.emit('open');
    });

    const firstConn = mockPeerJs.createConnection('guest');
    act(() => {
      peer.emit('connection', firstConn);
      firstConn.open = true;
      firstConn.emit('open');
    });

    const secondConn = mockPeerJs.createConnection('guest');
    act(() => {
      peer.emit('connection', secondConn);
      secondConn.open = true;
      secondConn.emit('open');
    });

    act(() => {
      firstConn.emit('data', {
        type: 'EVENT',
        event: {
          type: 'MODIFY_PLAYER_STAT',
          actor: 'guest',
          playerKey: 'host',
          stat: 'hp',
          delta: -3,
        },
      });
    });

    expect(screen.getByTestId('host-hp')).toHaveTextContent('20');

    act(() => {
      secondConn.emit('data', {
        type: 'EVENT',
        event: {
          type: 'MODIFY_PLAYER_STAT',
          actor: 'guest',
          playerKey: 'host',
          stat: 'hp',
          delta: -2,
        },
      });
    });

    expect(screen.getByTestId('host-hp')).toHaveTextContent('18');
  });

  it('ignores snapshot requests from a replaced guest connection on the host side', () => {
    renderHarness('/game?host=true&room=ROOM123');

    const peer = mockPeerJs.peers[0];
    act(() => {
      peer.emit('open');
    });

    const firstConn = mockPeerJs.createConnection('guest');
    act(() => {
      peer.emit('connection', firstConn);
      firstConn.open = true;
      firstConn.emit('open');
    });

    const secondConn = mockPeerJs.createConnection('guest');
    act(() => {
      peer.emit('connection', secondConn);
      secondConn.open = true;
      secondConn.emit('open');
    });

    firstConn.send.mockClear();
    secondConn.send.mockClear();

    act(() => {
      firstConn.emit('data', {
        type: 'REQUEST_SNAPSHOT',
        lastKnownRevision: 0,
        source: 'guest',
      });
    });

    expect(firstConn.send).not.toHaveBeenCalled();
    expect(secondConn.send).not.toHaveBeenCalled();

    act(() => {
      secondConn.emit('data', {
        type: 'REQUEST_SNAPSHOT',
        lastKnownRevision: 0,
        source: 'guest',
      });
    });

    expect(secondConn.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'STATE_SNAPSHOT',
      source: 'host',
    }));
  });

  it('ignores stale closes from a replaced guest connection on the host side', () => {
    renderHarness('/game?host=true&room=ROOM123');

    const peer = mockPeerJs.peers[0];
    act(() => {
      peer.emit('open');
    });

    const firstGuestConn = mockPeerJs.createConnection('guest-1');
    const spectatorConn = mockPeerJs.createConnection('spectator', { connectionRole: 'spectator' });
    const secondGuestConn = mockPeerJs.createConnection('guest-2');
    act(() => {
      peer.emit('connection', firstGuestConn);
      firstGuestConn.open = true;
      firstGuestConn.emit('open');
      peer.emit('connection', spectatorConn);
      spectatorConn.open = true;
      spectatorConn.emit('open');
      peer.emit('connection', secondGuestConn);
      secondGuestConn.open = true;
      secondGuestConn.emit('open');
    });

    firstGuestConn.send.mockClear();
    secondGuestConn.send.mockClear();
    spectatorConn.send.mockClear();

    act(() => {
      firstGuestConn.emit('close');
      fireEvent.click(screen.getByRole('button', { name: 'Spawn Token to EX' }));
    });

    expect(screen.getByTestId('connection-state')).toHaveTextContent('connected');
    expect(screen.getByTestId('status')).toHaveTextContent('Guest connected! Game ready.');
    expect(firstGuestConn.send).not.toHaveBeenCalled();
    expect(secondGuestConn.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'STATE_SNAPSHOT',
      source: 'host',
    }));
    expect(spectatorConn.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'STATE_SNAPSHOT',
      source: 'host',
    }));
  });

  it('ignores stale errors from a replaced guest connection on the host side', () => {
    renderHarness('/game?host=true&room=ROOM123');

    const peer = mockPeerJs.peers[0];
    act(() => {
      peer.emit('open');
    });

    const firstGuestConn = mockPeerJs.createConnection('guest-1');
    const spectatorConn = mockPeerJs.createConnection('spectator', { connectionRole: 'spectator' });
    const secondGuestConn = mockPeerJs.createConnection('guest-2');
    act(() => {
      peer.emit('connection', firstGuestConn);
      firstGuestConn.open = true;
      firstGuestConn.emit('open');
      peer.emit('connection', spectatorConn);
      spectatorConn.open = true;
      spectatorConn.emit('open');
      peer.emit('connection', secondGuestConn);
      secondGuestConn.open = true;
      secondGuestConn.emit('open');
    });

    firstGuestConn.send.mockClear();
    secondGuestConn.send.mockClear();
    spectatorConn.send.mockClear();

    act(() => {
      firstGuestConn.emit('error');
      fireEvent.click(screen.getByRole('button', { name: 'Spawn Token to EX' }));
    });

    expect(screen.getByTestId('connection-state')).toHaveTextContent('connected');
    expect(screen.getByTestId('status')).toHaveTextContent('Guest connected! Game ready.');
    expect(firstGuestConn.send).not.toHaveBeenCalled();
    expect(secondGuestConn.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'STATE_SNAPSHOT',
      source: 'host',
    }));
    expect(spectatorConn.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'STATE_SNAPSHOT',
      source: 'host',
    }));
  });

  it('waits for the guest after a host-side connection error', () => {
    renderHarness('/game?host=true&room=ROOM123');

    const peer = mockPeerJs.peers[0];
    act(() => {
      peer.emit('open');
    });

    const conn = mockPeerJs.createConnection('guest');
    act(() => {
      peer.emit('connection', conn);
      conn.open = true;
      conn.emit('open');
      conn.emit('error');
    });

    expect(screen.getByTestId('connection-state')).toHaveTextContent('disconnected');
    expect(screen.getByTestId('status')).toHaveTextContent('Connection error. Waiting for guest...');
  });

  it('starts host recovery after a host-side peer disconnect', () => {
    renderHarness('/game?host=true&room=ROOM123');

    const peer = mockPeerJs.peers[0];
    act(() => {
      peer.emit('open');
      peer.emit('disconnected');
    });

    expect(screen.getByTestId('connection-state')).toHaveTextContent('reconnecting');
    expect(screen.getByTestId('status')).toHaveTextContent('Disconnected from Peer server. Reopen room if needed.');
  });

  it('starts host recovery after a host-side peer error', () => {
    renderHarness('/game?host=true&room=ROOM123');

    const peer = mockPeerJs.peers[0];
    act(() => {
      peer.emit('open');
      peer.emit('error');
    });

    expect(screen.getByTestId('connection-state')).toHaveTextContent('reconnecting');
    expect(screen.getByTestId('status')).toHaveTextContent('P2P error. Waiting for guest...');
  });

  it('coalesces deferred host snapshots and flushes only the newest state once the buffer clears', () => {
    renderHarness('/game?host=true&room=ROOM123');

    const peer = mockPeerJs.peers[0];
    act(() => {
      peer.emit('open');
    });

    const conn = mockPeerJs.createConnection('guest') as ReturnType<typeof mockPeerJs.createConnection> & {
      bufferSize?: number;
    };

    act(() => {
      peer.emit('connection', conn);
      conn.open = true;
      conn.emit('open');
    });

    conn.send.mockClear();
    conn.bufferSize = 1;

    act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Spawn Token to EX' }));
      fireEvent.click(screen.getByRole('button', { name: 'Spawn Token Batch to EX' }));
    });

    expect(screen.getByTestId('host-ex-count')).toHaveTextContent('4');
    expect(conn.send).not.toHaveBeenCalled();

    act(() => {
      conn.bufferSize = 0;
      vi.advanceTimersByTime(50);
    });

    const snapshotCalls = conn.send.mock.calls
      .map(([message]) => message as SyncMessage)
      .filter((message): message is Extract<SyncMessage, { type: 'STATE_SNAPSHOT' }> => message.type === 'STATE_SNAPSHOT');

    expect(snapshotCalls).toHaveLength(1);
    expect(snapshotCalls[0].state.cards.filter((card) => card.zone === 'ex-host')).toHaveLength(4);
  });

  it('closes a connection when a deferred snapshot cannot flush before the deadline', () => {
    renderHarness('/game?host=true&room=ROOM123');

    const peer = mockPeerJs.peers[0];
    act(() => peer.emit('open'));

    const conn = mockPeerJs.createConnection('guest') as ReturnType<typeof mockPeerJs.createConnection> & {
      bufferSize?: number;
    };
    act(() => {
      peer.emit('connection', conn);
      conn.open = true;
      conn.emit('open');
    });

    conn.send.mockClear();
    conn.bufferSize = 1;
    act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Spawn Token to EX' }));
      vi.advanceTimersByTime(30_000);
    });

    expect(conn.send).not.toHaveBeenCalled();
    expect(conn.close).toHaveBeenCalledTimes(1);
  });

  it('resumes a versioned session from another app release and saves the current schema', () => {
    window.sessionStorage.setItem('sv-evolve:host-session:versioned:ROOM123', JSON.stringify({
      sessionSchemaVersion: 1, room: 'ROOM123', savedAt: 'now', appVersion: 'older-build',
      state: buildSyncState({ turnCount: 3, host: { hp: 13 } }),
    }));
    renderHarness('/game?host=true&room=ROOM123');
    expect(screen.getByTestId('saved-session')).toHaveTextContent('ROOM123');
    fireEvent.click(screen.getByRole('button', { name: 'Resume Saved Session' }));
    expect(screen.getByTestId('host-hp')).toHaveTextContent('13');
    const stored = JSON.parse(window.sessionStorage.getItem('sv-evolve:host-session:versioned:ROOM123')!);
    expect(stored).toMatchObject({ sessionSchemaVersion: 1, appVersion: '0.0.0' });
  });

  it('deletes old saves without offering to restore them or deleting another room', () => {
    window.sessionStorage.setItem('sv-evolve:host-session:ROOM123', JSON.stringify({
      room: 'ROOM123', appVersion: '0.0.0', savedAt: 'now', state: buildSyncState({ turnCount: 3, host: { hp: 12 } }),
    }));
    window.sessionStorage.setItem('sv-evolve:host-session:OTHER', 'keep');
    renderHarness('/game?host=true&room=ROOM123');
    expect(screen.getByTestId('saved-session')).toHaveTextContent('none');
    expect(screen.getByTestId('host-hp')).toHaveTextContent('20');
    expect(window.sessionStorage.getItem('sv-evolve:host-session:ROOM123')).toBeNull();
    expect(window.sessionStorage.getItem('sv-evolve:host-session:OTHER')).toBe('keep');
    expect(window.sessionStorage.getItem('sv-evolve:host-session:versioned:ROOM123')).toBeNull();
  });

  it('cleans old data while keeping the current saved session available to resume', () => {
    seedHostSavedSession({ turnCount: 3, host: { hp: 12 } });
    const current = window.sessionStorage.getItem('sv-evolve:host-session:versioned:ROOM123');
    window.sessionStorage.setItem('sv-evolve:host-session:ROOM123', 'obsolete');
    renderHarness('/game?host=true&room=ROOM123');
    expect(screen.getByTestId('saved-session')).toHaveTextContent('ROOM123');
    expect(window.sessionStorage.getItem('sv-evolve:host-session:ROOM123')).toBeNull();
    expect(window.sessionStorage.getItem('sv-evolve:host-session:versioned:ROOM123')).toBe(current);
    fireEvent.click(screen.getByRole('button', { name: 'Resume Saved Session' }));
    expect(screen.getByTestId('host-hp')).toHaveTextContent('12');
  });

  it('rejects a future schema without surfacing a legacy fallback candidate', () => {
    window.sessionStorage.setItem('sv-evolve:host-session:ROOM123', 'obsolete');
    window.sessionStorage.setItem('sv-evolve:host-session:versioned:ROOM123', JSON.stringify({
      sessionSchemaVersion: 2, room: 'ROOM123', savedAt: 'now', appVersion: '0.0.0',
      state: buildSyncState({ turnCount: 4 }),
    }));
    renderHarness('/game?host=true&room=ROOM123');
    expect(screen.getByTestId('saved-session')).toHaveTextContent('none');
    expect(window.sessionStorage.getItem('sv-evolve:host-session:ROOM123')).toBeNull();
  });

  it('loads a saved host session candidate and restores it when requested', () => {
    window.sessionStorage.setItem('sv-evolve:host-session:versioned:ROOM123', JSON.stringify({
      sessionSchemaVersion: 1,
      room: 'ROOM123',
      savedAt: '2026-03-19T10:00:00.000Z',
      appVersion: '0.0.0',
      state: {
        host: { hp: 13, pp: 4, maxPp: 5, ep: 2, sep: 1, combo: 1, initialHandDrawn: true, mulliganUsed: true, isReady: true },
        guest: { hp: 20, pp: 0, maxPp: 0, ep: 3, sep: 1, combo: 0, initialHandDrawn: true, mulliganUsed: false, isReady: false },
        cards: [],
        turnPlayer: 'host',
        turnCount: 3,
        phase: 'Main',
        gameStatus: 'playing',
        tokenOptions: { host: [], guest: [] },
        revision: 7,
      },
    }));

    renderHarness('/game?host=true&room=ROOM123');

    expect(screen.getByTestId('saved-session')).toHaveTextContent('ROOM123');
    expect(screen.getByTestId('host-hp')).toHaveTextContent('20');

    act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Resume Saved Session' }));
    });

    expect(screen.getByTestId('saved-session')).toHaveTextContent('none');
    expect(screen.getByTestId('host-hp')).toHaveTextContent('13');
    expect(JSON.parse(window.sessionStorage.getItem('sv-evolve:host-session:versioned:ROOM123') ?? '{}').state.host.hp).toBe(13);
  });

  it('allows the host to discard a saved session and does not surface it to guests', () => {
    window.sessionStorage.setItem('sv-evolve:host-session:versioned:ROOM123', JSON.stringify({
      sessionSchemaVersion: 1,
      room: 'ROOM123',
      savedAt: '2026-03-19T10:00:00.000Z',
      appVersion: '0.0.0',
      state: {
        host: { hp: 11, pp: 1, maxPp: 1, ep: 0, sep: 1, combo: 0, initialHandDrawn: false, mulliganUsed: false, isReady: false },
        guest: { hp: 20, pp: 0, maxPp: 0, ep: 3, sep: 1, combo: 0, initialHandDrawn: false, mulliganUsed: false, isReady: false },
        cards: [],
        turnPlayer: 'host',
        turnCount: 1,
        phase: 'Start',
        gameStatus: 'preparing',
        tokenOptions: { host: [], guest: [] },
        revision: 2,
      },
    }));

    const { unmount } = renderHarness('/game?host=true&room=ROOM123');

    expect(screen.getByTestId('saved-session')).toHaveTextContent('ROOM123');

    act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Discard Saved Session' }));
    });

    expect(screen.getByTestId('saved-session')).toHaveTextContent('none');
    expect(window.sessionStorage.getItem('sv-evolve:host-session:versioned:ROOM123')).toBeNull();

    unmount();

    renderHarness('/game?host=false&room=ROOM123');
    expect(screen.getByTestId('saved-session')).toHaveTextContent('none');
  });

  it('does not save a fresh host board as a resumable session', () => {
    renderHarness('/game?host=true&room=ROOM123');

    expect(screen.getByTestId('saved-session')).toHaveTextContent('none');
    expect(window.sessionStorage.getItem('sv-evolve:host-session:versioned:ROOM123')).toBeNull();
  });

  it('destroys the peer on unmount', () => {
    const { unmount } = renderHarness('/game?host=true&room=ROOM123');

    const peer = mockPeerJs.peers[0];
    expect(peer.destroy).not.toHaveBeenCalled();

    unmount();

    expect(peer.destroy).toHaveBeenCalledTimes(1);
  });

  it('persists a meaningful host board after a local game change', () => {
    renderHarness('/game?host=true&room=ROOM123');

    expect(window.sessionStorage.getItem('sv-evolve:host-session:versioned:ROOM123')).toBeNull();

    act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Spawn Token to EX' }));
    });

    const stored = JSON.parse(window.sessionStorage.getItem('sv-evolve:host-session:versioned:ROOM123') ?? '{}');
    expect(stored.room).toBe('ROOM123');
    expect(stored.appVersion).toBe('0.0.0');
    expect(stored.state.cards).toHaveLength(1);
    expect(stored.state.cards[0]?.zone).toBe('ex-host');
  });

  it('ignores a stored fresh host board when checking for a saved session candidate', () => {
    window.sessionStorage.setItem('sv-evolve:host-session:versioned:ROOM123', JSON.stringify({
      sessionSchemaVersion: 1,
      room: 'ROOM123',
      savedAt: '2026-03-19T10:00:00.000Z',
      appVersion: '0.0.0',
      state: {
        host: { hp: 20, pp: 0, maxPp: 0, ep: 0, sep: 1, combo: 0, initialHandDrawn: false, mulliganUsed: false, isReady: false },
        guest: { hp: 20, pp: 0, maxPp: 0, ep: 3, sep: 1, combo: 0, initialHandDrawn: false, mulliganUsed: false, isReady: false },
        cards: [],
        turnPlayer: 'host',
        turnCount: 1,
        phase: 'Start',
        gameStatus: 'preparing',
        tokenOptions: { host: [], guest: [] },
        revision: 0,
      },
    }));

    renderHarness('/game?host=true&room=ROOM123');

    expect(screen.getByTestId('saved-session')).toHaveTextContent('none');
    expect(window.sessionStorage.getItem('sv-evolve:host-session:versioned:ROOM123')).toBeNull();
  });

  it('responds to guest snapshot requests with a waiting message while a saved session is pending', () => {
    window.sessionStorage.setItem('sv-evolve:host-session:versioned:ROOM123', JSON.stringify({
      sessionSchemaVersion: 1,
      room: 'ROOM123',
      savedAt: '2026-03-19T10:00:00.000Z',
      appVersion: '0.0.0',
      state: {
        host: { hp: 11, pp: 1, maxPp: 1, ep: 0, sep: 1, combo: 0, initialHandDrawn: false, mulliganUsed: false, isReady: false },
        guest: { hp: 20, pp: 0, maxPp: 0, ep: 3, sep: 1, combo: 0, initialHandDrawn: false, mulliganUsed: false, isReady: false },
        cards: [],
        turnPlayer: 'host',
        turnCount: 1,
        phase: 'Start',
        gameStatus: 'preparing',
        tokenOptions: { host: [], guest: [] },
        revision: 2,
      },
    }));

    renderHarness('/game?host=true&room=ROOM123');

    const peer = mockPeerJs.peers[0];
    act(() => {
      peer.emit('open');
    });

    const conn = mockPeerJs.createConnection('guest');
    act(() => {
      peer.emit('connection', conn);
      conn.open = true;
      conn.emit('open');
      conn.emit('data', {
        type: 'REQUEST_SNAPSHOT',
        lastKnownRevision: 0,
        source: 'guest',
      });
    });

    expect(conn.send).toHaveBeenCalledWith({
      type: 'WAITING_FOR_HOST_SESSION',
      source: 'host',
    });
    expect(screen.getByTestId('connection-state')).toHaveTextContent('reconnecting');
    expect(screen.getByTestId('can-interact')).toHaveTextContent('false');
    expect(screen.getByTestId('status')).toHaveTextContent('Guest connected. Choose whether to resume the saved session.');

    conn.send.mockClear();
    act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Resume Saved Session' }));
      conn.emit('data', {
        type: 'REQUEST_SNAPSHOT',
        lastKnownRevision: 0,
        source: 'guest',
      });
    });

    expect(conn.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'WAITING_FOR_HOST_SESSION' }));
    expect(conn.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'STATE_SNAPSHOT' }));
    expect(screen.getByTestId('connection-state')).toHaveTextContent('connected');
    expect(screen.getByTestId('can-interact')).toHaveTextContent('true');
  });

  it('responds to spectator snapshot requests with a waiting message while a saved session is pending', () => {
    window.sessionStorage.setItem('sv-evolve:host-session:versioned:ROOM123', JSON.stringify({
      sessionSchemaVersion: 1,
      room: 'ROOM123',
      savedAt: '2026-03-19T10:00:00.000Z',
      appVersion: '0.0.0',
      state: buildSyncState({
        host: { hp: 11 },
        revision: 2,
      }),
    }));

    renderHarness('/game?host=true&room=ROOM123');

    const peer = mockPeerJs.peers[0];
    act(() => {
      peer.emit('open');
    });

    const spectatorConn = mockPeerJs.createConnection('spectator', { connectionRole: 'spectator' });
    act(() => {
      peer.emit('connection', spectatorConn);
      spectatorConn.open = true;
      spectatorConn.emit('data', {
        type: 'REQUEST_SNAPSHOT',
        lastKnownRevision: 0,
        source: 'guest',
      });
    });

    expect(spectatorConn.send).toHaveBeenCalledWith({
      type: 'WAITING_FOR_HOST_SESSION',
      source: 'host',
    });
    expect(screen.getByTestId('status')).toHaveTextContent('Guest connected. Choose whether to resume the saved session.');
  });

  it('sends the restored snapshot to a waiting spectator once the host resumes the saved session', () => {
    seedHostSavedSession({
      host: { hp: 9 },
      gameStatus: 'playing',
      revision: 7,
    });

    renderHarness('/game?host=true&room=ROOM123');

    const peer = mockPeerJs.peers[0];
    act(() => {
      peer.emit('open');
    });

    const spectatorConn = mockPeerJs.createConnection('spectator', { connectionRole: 'spectator' });
    act(() => {
      peer.emit('connection', spectatorConn);
      spectatorConn.open = true;
      spectatorConn.emit('data', {
        type: 'REQUEST_SNAPSHOT',
        lastKnownRevision: 0,
        source: 'guest',
      });
    });

    expect(spectatorConn.send).toHaveBeenCalledWith({
      type: 'WAITING_FOR_HOST_SESSION',
      source: 'host',
    });

    spectatorConn.send.mockClear();

    act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Resume Saved Session' }));
    });

    expect(spectatorConn.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'STATE_SNAPSHOT',
      source: 'host',
      state: expect.objectContaining({
        host: expect.objectContaining({ hp: 9 }),
      }),
    }));
  });

  it('sends restored host sessions to both guest and spectator connections', () => {
    seedHostSavedSession({
      host: { hp: 9 },
      gameStatus: 'playing',
      revision: 7,
    });

    const { guestConn, spectatorConn } = connectHostWithGuestAndSpectator();
    guestConn.send.mockClear();
    spectatorConn.send.mockClear();

    act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Resume Saved Session' }));
    });

    expect(screen.getByTestId('host-hp')).toHaveTextContent('9');
    expect(guestConn.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'STATE_SNAPSHOT',
      source: 'host',
      state: expect.objectContaining({
        host: expect.objectContaining({ hp: 9 }),
      }),
    }));
    expect(spectatorConn.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'STATE_SNAPSHOT',
      source: 'host',
      state: expect.objectContaining({
        host: expect.objectContaining({ hp: 9 }),
      }),
    }));
  });

  it('keeps guest and spectator synced after resuming a saved session and making a new host-side change', () => {
    seedHostSavedSession({
      host: { hp: 9 },
      gameStatus: 'playing',
      revision: 7,
    });

    const { guestConn, spectatorConn } = connectHostWithGuestAndSpectator();

    act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Resume Saved Session' }));
    });

    guestConn.send.mockClear();
    spectatorConn.send.mockClear();

    act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Spawn Token to EX' }));
    });

    const guestSnapshots = guestConn.send.mock.calls
      .map(([message]) => message as SyncMessage)
      .filter((message): message is Extract<SyncMessage, { type: 'STATE_SNAPSHOT' }> => message.type === 'STATE_SNAPSHOT');
    const spectatorSnapshots = spectatorConn.send.mock.calls
      .map(([message]) => message as SyncMessage)
      .filter((message): message is Extract<SyncMessage, { type: 'STATE_SNAPSHOT' }> => message.type === 'STATE_SNAPSHOT');

    expect(guestSnapshots).toHaveLength(1);
    expect(spectatorSnapshots).toHaveLength(1);
    expect(guestSnapshots[0].state.host.hp).toBe(9);
    expect(spectatorSnapshots[0].state.host.hp).toBe(9);
    expect(guestSnapshots[0].state.cards.filter((card) => card.zone === 'ex-host')).toHaveLength(1);
    expect(spectatorSnapshots[0].state.cards.filter((card) => card.zone === 'ex-host')).toHaveLength(1);
  });

  it('sends one snapshot with one batch search-to-hand summary effect', () => {
    seedHostSavedSession({
      gameStatus: 'playing',
      revision: 7,
      cards: [
        {
          id: 'search-batch-1',
          cardId: 'BP01-201',
          name: 'Search Card 1',
          image: '',
          zone: 'mainDeck-host',
          owner: 'host',
          isTapped: false,
          isFlipped: true,
          counters: { atk: 0, hp: 0 },
        },
        {
          id: 'search-batch-2',
          cardId: 'BP01-202',
          name: 'Search Card 2',
          image: '',
          zone: 'mainDeck-host',
          owner: 'host',
          isTapped: false,
          isFlipped: true,
          counters: { atk: 0, hp: 0 },
        },
      ],
    });

    const { guestConn, spectatorConn } = connectHostWithGuestAndSpectator();

    act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Resume Saved Session' }));
    });
    guestConn.send.mockClear();
    spectatorConn.send.mockClear();

    act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Batch Extract Search to Hand' }));
    });

    const guestSnapshots = guestConn.send.mock.calls
      .map(([message]) => message as SyncMessage)
      .filter((message): message is Extract<SyncMessage, { type: 'STATE_SNAPSHOT' }> => message.type === 'STATE_SNAPSHOT');
    const spectatorSnapshots = spectatorConn.send.mock.calls
      .map(([message]) => message as SyncMessage)
      .filter((message): message is Extract<SyncMessage, { type: 'STATE_SNAPSHOT' }> => message.type === 'STATE_SNAPSHOT');

    expect(guestSnapshots).toHaveLength(1);
    expect(spectatorSnapshots).toHaveLength(1);
    expect(guestSnapshots[0].pendingEffects).toEqual([
      { type: 'SEARCHED_CARD_TO_HAND', actor: 'host', count: 2 },
    ]);
    expect(spectatorSnapshots[0].pendingEffects).toEqual([
      { type: 'SEARCHED_CARD_TO_HAND', actor: 'host', count: 2 },
    ]);
    expect(guestSnapshots[0].state.cards.filter((card) => card.zone === 'hand-host')).toHaveLength(2);
  });

  it('sends one snapshot with one batch search reveal effect', () => {
    seedHostSavedSession({
      gameStatus: 'playing',
      revision: 7,
      cards: [
        {
          id: 'search-batch-1',
          cardId: 'BP01-201',
          name: 'Search Card 1',
          image: '',
          zone: 'mainDeck-host',
          owner: 'host',
          isTapped: false,
          isFlipped: true,
          counters: { atk: 0, hp: 0 },
        },
        {
          id: 'search-batch-2',
          cardId: 'BP01-202',
          name: 'Search Card 2',
          image: '',
          zone: 'mainDeck-host',
          owner: 'host',
          isTapped: false,
          isFlipped: true,
          counters: { atk: 0, hp: 0 },
        },
      ],
    });

    const { guestConn, spectatorConn } = connectHostWithGuestAndSpectator();

    act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Resume Saved Session' }));
    });
    guestConn.send.mockClear();
    spectatorConn.send.mockClear();

    act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Batch Reveal Search to Hand' }));
    });

    const guestSnapshots = guestConn.send.mock.calls
      .map(([message]) => message as SyncMessage)
      .filter((message): message is Extract<SyncMessage, { type: 'STATE_SNAPSHOT' }> => message.type === 'STATE_SNAPSHOT');
    const spectatorSnapshots = spectatorConn.send.mock.calls
      .map(([message]) => message as SyncMessage)
      .filter((message): message is Extract<SyncMessage, { type: 'STATE_SNAPSHOT' }> => message.type === 'STATE_SNAPSHOT');

    expect(guestSnapshots).toHaveLength(1);
    expect(spectatorSnapshots).toHaveLength(1);
    expect(guestSnapshots[0].pendingEffects).toEqual([
      { type: 'REVEAL_SEARCHED_CARD_TO_HAND', actor: 'host', cardIds: ['search-batch-1', 'search-batch-2'] },
    ]);
    expect(spectatorSnapshots[0].pendingEffects).toEqual([
      { type: 'REVEAL_SEARCHED_CARD_TO_HAND', actor: 'host', cardIds: ['search-batch-1', 'search-batch-2'] },
    ]);
    expect(guestSnapshots[0].state.cards.filter((card) => card.zone === 'hand-host')).toHaveLength(2);
  });

  it('sends named cemetery batch recovery effects in a snapshot', () => {
    seedHostSavedSession({
      gameStatus: 'playing',
      revision: 7,
      cards: [
        {
          id: 'cemetery-batch-1',
          cardId: 'BP01-301',
          name: 'Aurelia',
          image: '',
          zone: 'cemetery-host',
          owner: 'host',
          isTapped: false,
          isFlipped: false,
          counters: { atk: 0, hp: 0 },
        },
        {
          id: 'cemetery-batch-2',
          cardId: 'BP01-302',
          name: 'Quickblader',
          image: '',
          zone: 'cemetery-host',
          owner: 'host',
          isTapped: false,
          isFlipped: false,
          counters: { atk: 0, hp: 0 },
        },
      ],
    });

    const { guestConn } = connectHostWithGuestAndSpectator();

    act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Resume Saved Session' }));
    });
    guestConn.send.mockClear();

    act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Batch Extract Cemetery to Hand' }));
    });

    const guestSnapshots = guestConn.send.mock.calls
      .map(([message]) => message as SyncMessage)
      .filter((message): message is Extract<SyncMessage, { type: 'STATE_SNAPSHOT' }> => message.type === 'STATE_SNAPSHOT');

    expect(guestSnapshots).toHaveLength(1);
    expect(guestSnapshots[0].pendingEffects).toEqual([
      {
        type: 'CEMETERY_CARD_TO_HAND',
        actor: 'host',
        count: 2,
        cardNames: ['Aurelia', 'Quickblader'],
      },
    ]);
  });

  it('sends named opponent cemetery hand effects with operator and owner context in a snapshot', () => {
    seedHostSavedSession({
      gameStatus: 'playing',
      revision: 7,
      cards: [
        {
          id: 'cemetery-batch-1',
          cardId: 'BP01-311',
          name: 'Aurelia',
          image: '',
          zone: 'cemetery-guest',
          owner: 'guest',
          isTapped: false,
          isFlipped: false,
          counters: { atk: 0, hp: 0 },
        },
        {
          id: 'cemetery-batch-2',
          cardId: 'BP01-312',
          name: 'Quickblader',
          image: '',
          zone: 'cemetery-guest',
          owner: 'guest',
          isTapped: false,
          isFlipped: false,
          counters: { atk: 0, hp: 0 },
        },
      ],
    });

    const { guestConn } = connectHostWithGuestAndSpectator();

    act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Resume Saved Session' }));
    });
    guestConn.send.mockClear();

    act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Batch Extract Opponent Cemetery to Hand' }));
    });

    const guestSnapshots = guestConn.send.mock.calls
      .map(([message]) => message as SyncMessage)
      .filter((message): message is Extract<SyncMessage, { type: 'STATE_SNAPSHOT' }> => message.type === 'STATE_SNAPSHOT');

    expect(guestSnapshots).toHaveLength(1);
    expect(guestSnapshots[0].pendingEffects).toEqual([
      {
        type: 'CEMETERY_CARD_TO_HAND',
        actor: 'host',
        sourceOwner: 'guest',
        destinationOwner: 'guest',
        count: 2,
        cardNames: ['Aurelia', 'Quickblader'],
      },
    ]);
  });

  it('sends named main-deck cemetery effects in a snapshot', () => {
    seedHostSavedSession({
      gameStatus: 'playing',
      revision: 7,
      cards: [
        {
          id: 'search-batch-1',
          cardId: 'BP01-201',
          name: 'Aurelia',
          image: '',
          zone: 'mainDeck-host',
          owner: 'host',
          isTapped: false,
          isFlipped: true,
          counters: { atk: 0, hp: 0 },
        },
        {
          id: 'search-batch-2',
          cardId: 'BP01-202',
          name: 'Quickblader',
          image: '',
          zone: 'mainDeck-host',
          owner: 'host',
          isTapped: false,
          isFlipped: true,
          counters: { atk: 0, hp: 0 },
        },
      ],
    });

    const { guestConn } = connectHostWithGuestAndSpectator();

    act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Resume Saved Session' }));
    });
    guestConn.send.mockClear();

    act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Batch Send Main Deck to Cemetery' }));
    });

    const guestSnapshots = guestConn.send.mock.calls
      .map(([message]) => message as SyncMessage)
      .filter((message): message is Extract<SyncMessage, { type: 'STATE_SNAPSHOT' }> => message.type === 'STATE_SNAPSHOT');

    expect(guestSnapshots).toHaveLength(1);
    expect(guestSnapshots[0].pendingEffects).toEqual([
      {
        type: 'MAIN_DECK_CARD_TO_CEMETERY',
        actor: 'host',
        count: 2,
        cardNames: ['Aurelia', 'Quickblader'],
      },
    ]);
  });

  it('sends named opponent main-deck cemetery effects in a snapshot', () => {
    seedHostSavedSession({
      gameStatus: 'playing',
      revision: 7,
      cards: [
        {
          id: 'search-batch-1',
          cardId: 'BP01-211',
          name: 'Aurelia',
          image: '',
          zone: 'mainDeck-guest',
          owner: 'guest',
          isTapped: false,
          isFlipped: true,
          counters: { atk: 0, hp: 0 },
        },
        {
          id: 'search-batch-2',
          cardId: 'BP01-212',
          name: 'Quickblader',
          image: '',
          zone: 'mainDeck-guest',
          owner: 'guest',
          isTapped: false,
          isFlipped: true,
          counters: { atk: 0, hp: 0 },
        },
      ],
    });

    const { guestConn } = connectHostWithGuestAndSpectator();

    act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Resume Saved Session' }));
    });
    guestConn.send.mockClear();

    act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Batch Send Main Deck to Cemetery' }));
    });

    const guestSnapshots = guestConn.send.mock.calls
      .map(([message]) => message as SyncMessage)
      .filter((message): message is Extract<SyncMessage, { type: 'STATE_SNAPSHOT' }> => message.type === 'STATE_SNAPSHOT');

    expect(guestSnapshots).toHaveLength(1);
    expect(guestSnapshots[0].pendingEffects).toEqual([
      {
        type: 'MAIN_DECK_CARD_TO_CEMETERY',
        actor: 'host',
        sourceOwner: 'guest',
        destinationOwner: 'guest',
        count: 2,
        cardNames: ['Aurelia', 'Quickblader'],
      },
    ]);
  });

  it('sends named cemetery batch bottom effects in a snapshot', () => {
    seedHostSavedSession({
      gameStatus: 'playing',
      revision: 7,
      cards: [
        {
          id: 'bottom-batch-1',
          cardId: 'BP01-401',
          name: 'Aurelia',
          image: '',
          zone: 'cemetery-host',
          owner: 'host',
          isTapped: false,
          isFlipped: false,
          counters: { atk: 0, hp: 0 },
        },
        {
          id: 'bottom-batch-2',
          cardId: 'BP01-402',
          name: 'Quickblader',
          image: '',
          zone: 'cemetery-host',
          owner: 'host',
          isTapped: false,
          isFlipped: false,
          counters: { atk: 0, hp: 0 },
        },
      ],
    });

    const { guestConn } = connectHostWithGuestAndSpectator();

    act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Resume Saved Session' }));
    });
    guestConn.send.mockClear();

    act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Batch Send Cards to Bottom' }));
    });

    const guestSnapshots = guestConn.send.mock.calls
      .map(([message]) => message as SyncMessage)
      .filter((message): message is Extract<SyncMessage, { type: 'STATE_SNAPSHOT' }> => message.type === 'STATE_SNAPSHOT');

    expect(guestSnapshots).toHaveLength(1);
    expect(guestSnapshots[0].pendingEffects).toEqual([
      {
        type: 'CEMETERY_CARD_TO_BOTTOM',
        actor: 'host',
        count: 2,
        cardNames: ['Aurelia', 'Quickblader'],
      },
    ]);
  });

  it('sends named opponent cemetery bottom effects in a snapshot', () => {
    seedHostSavedSession({
      gameStatus: 'playing',
      revision: 7,
      cards: [
        {
          id: 'bottom-batch-1',
          cardId: 'BP01-411',
          name: 'Aurelia',
          image: '',
          zone: 'cemetery-guest',
          owner: 'guest',
          isTapped: false,
          isFlipped: false,
          counters: { atk: 0, hp: 0 },
        },
        {
          id: 'bottom-batch-2',
          cardId: 'BP01-412',
          name: 'Quickblader',
          image: '',
          zone: 'cemetery-guest',
          owner: 'guest',
          isTapped: false,
          isFlipped: false,
          counters: { atk: 0, hp: 0 },
        },
      ],
    });

    const { guestConn } = connectHostWithGuestAndSpectator();

    act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Resume Saved Session' }));
    });
    guestConn.send.mockClear();

    act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Batch Send Cards to Bottom' }));
    });

    const guestSnapshots = guestConn.send.mock.calls
      .map(([message]) => message as SyncMessage)
      .filter((message): message is Extract<SyncMessage, { type: 'STATE_SNAPSHOT' }> => message.type === 'STATE_SNAPSHOT');

    expect(guestSnapshots).toHaveLength(1);
    expect(guestSnapshots[0].pendingEffects).toEqual([
      {
        type: 'CEMETERY_CARD_TO_BOTTOM',
        actor: 'host',
        sourceOwner: 'guest',
        destinationOwner: 'guest',
        count: 2,
        cardNames: ['Aurelia', 'Quickblader'],
      },
    ]);
  });

  it('sends named cemetery banish effects in a snapshot', () => {
    seedHostSavedSession({
      gameStatus: 'playing',
      revision: 7,
      cards: [
        {
          id: 'cemetery-batch-1',
          cardId: 'BP01-501',
          name: 'Aurelia',
          image: '',
          zone: 'cemetery-host',
          owner: 'host',
          isTapped: false,
          isFlipped: false,
          counters: { atk: 0, hp: 0 },
        },
        {
          id: 'cemetery-batch-2',
          cardId: 'BP01-502',
          name: 'Quickblader',
          image: '',
          zone: 'cemetery-host',
          owner: 'host',
          isTapped: false,
          isFlipped: false,
          counters: { atk: 0, hp: 0 },
        },
      ],
    });

    const { guestConn } = connectHostWithGuestAndSpectator();

    act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Resume Saved Session' }));
    });
    guestConn.send.mockClear();

    act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Batch Banish Cemetery Cards' }));
    });

    const guestSnapshots = guestConn.send.mock.calls
      .map(([message]) => message as SyncMessage)
      .filter((message): message is Extract<SyncMessage, { type: 'STATE_SNAPSHOT' }> => message.type === 'STATE_SNAPSHOT');

    expect(guestSnapshots).toHaveLength(1);
    expect(guestSnapshots[0].pendingEffects).toEqual([
      {
        type: 'CEMETERY_CARD_TO_BANISH',
        actor: 'host',
        count: 2,
        cardNames: ['Aurelia', 'Quickblader'],
      },
    ]);
  });

  it('sends named opponent cemetery banish effects in a snapshot', () => {
    seedHostSavedSession({
      gameStatus: 'playing',
      revision: 7,
      cards: [
        {
          id: 'cemetery-batch-1',
          cardId: 'BP01-511',
          name: 'Aurelia',
          image: '',
          zone: 'cemetery-guest',
          owner: 'guest',
          isTapped: false,
          isFlipped: false,
          counters: { atk: 0, hp: 0 },
        },
        {
          id: 'cemetery-batch-2',
          cardId: 'BP01-512',
          name: 'Quickblader',
          image: '',
          zone: 'cemetery-guest',
          owner: 'guest',
          isTapped: false,
          isFlipped: false,
          counters: { atk: 0, hp: 0 },
        },
      ],
    });

    const { guestConn } = connectHostWithGuestAndSpectator();

    act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Resume Saved Session' }));
    });
    guestConn.send.mockClear();

    act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Batch Banish Cemetery Cards' }));
    });

    const guestSnapshots = guestConn.send.mock.calls
      .map(([message]) => message as SyncMessage)
      .filter((message): message is Extract<SyncMessage, { type: 'STATE_SNAPSHOT' }> => message.type === 'STATE_SNAPSHOT');

    expect(guestSnapshots).toHaveLength(1);
    expect(guestSnapshots[0].pendingEffects).toEqual([
      {
        type: 'CEMETERY_CARD_TO_BANISH',
        actor: 'host',
        sourceOwner: 'guest',
        destinationOwner: 'guest',
        count: 2,
        cardNames: ['Aurelia', 'Quickblader'],
      },
    ]);
  });

  it('sends fresh-state discards to both guest and spectator connections', () => {
    seedHostSavedSession({
      host: { hp: 9 },
      gameStatus: 'playing',
      revision: 7,
    });

    const { guestConn, spectatorConn } = connectHostWithGuestAndSpectator();
    guestConn.send.mockClear();
    spectatorConn.send.mockClear();

    expect(screen.getByTestId('connection-state')).toHaveTextContent('reconnecting');
    expect(screen.getByTestId('can-interact')).toHaveTextContent('false');

    act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Discard Saved Session' }));
    });

    expect(screen.getByTestId('connection-state')).toHaveTextContent('connected');
    expect(screen.getByTestId('can-interact')).toHaveTextContent('true');
    expect(screen.getByTestId('host-hp')).toHaveTextContent('20');
    expect(guestConn.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'STATE_SNAPSHOT',
      source: 'host',
      state: expect.objectContaining({
        host: expect.objectContaining({ hp: 20 }),
      }),
    }));
    expect(spectatorConn.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'STATE_SNAPSHOT',
      source: 'host',
      state: expect.objectContaining({
        host: expect.objectContaining({ hp: 20 }),
      }),
    }));
  });

  it('keeps host-side turn undo available after ending the turn', () => {
    window.sessionStorage.setItem('sv-evolve:host-session:versioned:ROOM123', JSON.stringify({
      sessionSchemaVersion: 1,
      room: 'ROOM123',
      savedAt: '2026-03-19T10:00:00.000Z',
      appVersion: '0.0.0',
      state: {
        host: { hp: 20, pp: 1, maxPp: 1, ep: 0, sep: 1, combo: 0, initialHandDrawn: true, mulliganUsed: true, isReady: true },
        guest: { hp: 20, pp: 0, maxPp: 0, ep: 3, sep: 1, combo: 0, initialHandDrawn: true, mulliganUsed: true, isReady: true },
        cards: [],
        turnPlayer: 'host',
        turnCount: 2,
        phase: 'Main',
        gameStatus: 'playing',
        tokenOptions: { host: [], guest: [] },
        revision: 7,
      },
    }));

    renderHarness('/game?host=true&room=ROOM123');

    act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Resume Saved Session' }));
    });

    expect(screen.getByTestId('can-undo-turn')).toHaveTextContent('false');

    act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Host End Turn' }));
    });

    expect(screen.getByTestId('can-undo-turn')).toHaveTextContent('true');

    act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Undo Turn' }));
    });

    expect(screen.getByTestId('can-undo-turn')).toHaveTextContent('false');
  });

  it('keeps host-side card-move undo available after a card draw', () => {
    window.sessionStorage.setItem('sv-evolve:host-session:versioned:ROOM123', JSON.stringify({
      sessionSchemaVersion: 1,
      room: 'ROOM123',
      savedAt: '2026-03-19T10:00:00.000Z',
      appVersion: '0.0.0',
      state: {
        host: { hp: 20, pp: 1, maxPp: 1, ep: 0, sep: 1, combo: 0, initialHandDrawn: true, mulliganUsed: true, isReady: true },
        guest: { hp: 20, pp: 0, maxPp: 0, ep: 3, sep: 1, combo: 0, initialHandDrawn: true, mulliganUsed: true, isReady: true },
        cards: [
          {
            id: 'deck-card-1',
            cardId: 'BP01-001',
            name: 'Deck Card',
            image: '',
            zone: 'mainDeck-host',
            owner: 'host',
            isTapped: false,
            isFlipped: true,
            counters: { atk: 0, hp: 0 },
          },
        ],
        turnPlayer: 'host',
        turnCount: 2,
        phase: 'Main',
        gameStatus: 'playing',
        tokenOptions: { host: [], guest: [] },
        revision: 7,
      },
    }));

    renderHarness('/game?host=true&room=ROOM123');

    act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Resume Saved Session' }));
    });

    expect(screen.getByTestId('host-hand-count')).toHaveTextContent('0');
    expect(screen.getByTestId('can-undo-move')).toHaveTextContent('false');

    act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Host Draw' }));
    });

    expect(screen.getByTestId('host-hand-count')).toHaveTextContent('1');
    expect(screen.getByTestId('can-undo-move')).toHaveTextContent('true');

    act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Undo Move' }));
    });

    expect(screen.getByTestId('host-hand-count')).toHaveTextContent('0');
    expect(screen.getByTestId('can-undo-move')).toHaveTextContent('false');
  });

  it('moves the host deck top card to ex and supports undo', () => {
    window.sessionStorage.setItem('sv-evolve:host-session:versioned:ROOM123', JSON.stringify({
      sessionSchemaVersion: 1,
      room: 'ROOM123',
      savedAt: '2026-03-19T10:00:00.000Z',
      appVersion: '0.0.0',
      state: {
        host: { hp: 20, pp: 1, maxPp: 1, ep: 0, sep: 1, combo: 0, initialHandDrawn: true, mulliganUsed: true, isReady: true },
        guest: { hp: 20, pp: 0, maxPp: 0, ep: 3, sep: 1, combo: 0, initialHandDrawn: true, mulliganUsed: true, isReady: true },
        cards: [
          {
            id: 'deck-card-1',
            cardId: 'BP01-001',
            name: 'Deck Card',
            image: '',
            zone: 'mainDeck-host',
            owner: 'host',
            isTapped: false,
            isFlipped: true,
            counters: { atk: 0, hp: 0 },
          },
        ],
        turnPlayer: 'host',
        turnCount: 2,
        phase: 'Main',
        gameStatus: 'playing',
        tokenOptions: { host: [], guest: [] },
        revision: 7,
      },
    }));

    renderHarness('/game?host=true&room=ROOM123');

    act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Resume Saved Session' }));
    });

    expect(screen.getByTestId('host-main-deck-count')).toHaveTextContent('1');
    expect(screen.getByTestId('host-ex-count')).toHaveTextContent('0');

    act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Host Top to EX' }));
    });

    expect(screen.getByTestId('host-main-deck-count')).toHaveTextContent('0');
    expect(screen.getByTestId('host-ex-count')).toHaveTextContent('1');
    expect(screen.getByTestId('can-undo-move')).toHaveTextContent('true');
    expect(screen.getByTestId('card-play-message')).toHaveTextContent('You moved Deck Card to EX Area');
    expect(screen.getByTestId('event-history')).toHaveTextContent('You moved Deck Card to EX Area');

    act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Undo Move' }));
    });

    expect(screen.getByTestId('host-main-deck-count')).toHaveTextContent('1');
    expect(screen.getByTestId('host-ex-count')).toHaveTextContent('0');
    expect(screen.getByTestId('can-undo-move')).toHaveTextContent('false');
  });
});

describe('useGameBoardLogic shared UI notifications', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mockPeerJs.reset();
    window.sessionStorage.clear();
  });

  afterEach(() => {
    act(() => {
      vi.runOnlyPendingTimers();
    });
    vi.useRealTimers();
  });

  it('mirrors host shared UI effects to both guest and spectator connections', () => {
    seedHostSavedSession({
      gameStatus: 'playing',
      revision: 7,
      cards: [
        {
          id: 'host-hand-1',
          cardId: 'BP01-001',
          name: 'Aurelia',
          image: '/aurelia.png',
          zone: 'hand-host',
          owner: 'host',
          isTapped: false,
          isFlipped: false,
          counters: { atk: 0, hp: 0 },
        },
      ],
    });

    const { guestConn, spectatorConn } = connectHostWithGuestAndSpectator();

    act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Resume Saved Session' }));
    });
    guestConn.send.mockClear();
    spectatorConn.send.mockClear();

    act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Reveal Hand' }));
      vi.advanceTimersByTime(0);
    });

    expect(guestConn.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'SHARED_UI_EFFECT',
      effect: expect.objectContaining({
        type: 'REVEAL_HAND_CARDS',
        actor: 'host',
      }),
    }));
    expect(spectatorConn.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'SHARED_UI_EFFECT',
      effect: expect.objectContaining({
        type: 'REVEAL_HAND_CARDS',
        actor: 'host',
      }),
    }));
    expect(screen.getByTestId('revealed-overlay-title')).toHaveTextContent('You revealed cards from hand');
  });

  it('logs searched card to hand but not card played announcements', () => {
    const { conn } = connectGuest();

    act(() => {
      conn.emit('data', {
        type: 'SHARED_UI_EFFECT',
        effect: { type: 'SEARCHED_CARD_TO_HAND', actor: 'host' },
      });
      vi.advanceTimersByTime(0);
    });

    expect(screen.getByTestId('card-play-message')).toHaveTextContent('Opponent added a card from Search to hand');
    expect(screen.getByTestId('event-history')).toHaveTextContent('Opponent added a card from Search to hand');

    act(() => {
      conn.emit('data', {
        type: 'SHARED_UI_EFFECT',
        effect: { type: 'CARD_PLAYED', actor: 'host', cardId: 'spell-1', cardName: 'Fire Chain', mode: 'play' },
      });
      vi.advanceTimersByTime(0);
    });

    expect(screen.getByTestId('card-play-message')).toHaveTextContent('Opponent played Fire Chain');
    expect(screen.getByTestId('event-history')).not.toHaveTextContent('Opponent played Fire Chain');
  });

  it('logs public top-deck movement notifications', () => {
    const { conn } = connectGuest();

    act(() => {
      conn.emit('data', {
        type: 'SHARED_UI_EFFECT',
        effect: { type: 'MILL_CARD_COMPLETED', actor: 'host', cardName: 'Aurelia' },
      });
      vi.advanceTimersByTime(0);
    });

    expect(screen.getByTestId('card-play-message')).toHaveTextContent('Opponent milled Aurelia');
    expect(screen.getByTestId('event-history')).toHaveTextContent('Opponent milled Aurelia');

    act(() => {
      conn.emit('data', {
        type: 'SHARED_UI_EFFECT',
        effect: { type: 'TOP_CARD_TO_EX_COMPLETED', actor: 'host', cardName: 'Drive Point' },
      });
      vi.advanceTimersByTime(0);
    });

    expect(screen.getByTestId('card-play-message')).toHaveTextContent('Opponent moved Drive Point to EX Area');
    expect(screen.getByTestId('event-history')).toHaveTextContent('Opponent moved Drive Point to EX Area');

    act(() => {
      conn.emit('data', {
        type: 'SHARED_UI_EFFECT',
        effect: { type: 'TOP_CARD_TO_BANISH_COMPLETED', actor: 'host', cardName: 'Dark Angel' },
      });
      vi.advanceTimersByTime(0);
    });

    expect(screen.getByTestId('card-play-message')).toHaveTextContent('Opponent banished Dark Angel from the top of the deck');
    expect(screen.getByTestId('event-history')).toHaveTextContent('Opponent banished Dark Angel from the top of the deck');
  });

  it('shows named cemetery and bottom batch notifications in dialog and recent events', () => {
    const { conn } = connectGuest();

    act(() => {
      conn.emit('data', {
        type: 'SHARED_UI_EFFECT',
        effect: {
          type: 'CEMETERY_CARD_TO_HAND',
          actor: 'host',
          count: 3,
          cardNames: ['Aurelia', 'Quickblader', 'Novice Trooper'],
        },
      });
      vi.advanceTimersByTime(0);
    });

    expect(screen.getByTestId('card-play-message')).toHaveTextContent('Opponent added 3 cards from Cemetery to hand: Aurelia, Quickblader, Novice Trooper');
    expect(screen.getByTestId('event-history')).toHaveTextContent('Opponent added 3 cards from Cemetery to hand: Aurelia, Quickblader, Novice Trooper');

    act(() => {
      conn.emit('data', {
        type: 'SHARED_UI_EFFECT',
        effect: {
          type: 'CEMETERY_CARD_TO_BOTTOM',
          actor: 'host',
          count: 6,
          cardNames: ['A', 'B', 'C', 'D', 'E'],
        },
      });
      vi.advanceTimersByTime(0);
    });

    expect(screen.getByTestId('card-play-message')).toHaveTextContent('Opponent sent 6 cards from Cemetery to bottom of deck: A, B, C, D, E, and 1 more');
    expect(screen.getByTestId('event-history')).toHaveTextContent('Opponent sent 6 cards from Cemetery to bottom of deck: A, B, C, D, E, and 1 more');
  });

  it('shows main-deck cemetery and cemetery banish notifications in dialog and recent events', () => {
    const { conn } = connectGuest();

    act(() => {
      conn.emit('data', {
        type: 'SHARED_UI_EFFECT',
        effect: {
          type: 'MAIN_DECK_CARD_TO_CEMETERY',
          actor: 'host',
          count: 3,
          cardNames: ['Aurelia', 'Quickblader', 'Novice Trooper'],
        },
      });
      vi.advanceTimersByTime(0);
    });

    expect(screen.getByTestId('card-play-message')).toHaveTextContent('Opponent sent 3 cards from Main Deck to Cemetery: Aurelia, Quickblader, Novice Trooper');
    expect(screen.getByTestId('event-history')).toHaveTextContent('Opponent sent 3 cards from Main Deck to Cemetery: Aurelia, Quickblader, Novice Trooper');

    act(() => {
      conn.emit('data', {
        type: 'SHARED_UI_EFFECT',
        effect: {
          type: 'CEMETERY_CARD_TO_BANISH',
          actor: 'host',
          count: 6,
          cardNames: ['A', 'B', 'C', 'D', 'E'],
        },
      });
      vi.advanceTimersByTime(0);
    });

    expect(screen.getByTestId('card-play-message')).toHaveTextContent('Opponent banished 6 cards from Cemetery: A, B, C, D, E, and 1 more');
    expect(screen.getByTestId('event-history')).toHaveTextContent('Opponent banished 6 cards from Cemetery: A, B, C, D, E, and 1 more');
  });

  it('shows attack declarations in the attack dialog and recent events', () => {
    const { conn } = connectGuest();

    act(() => {
      conn.emit('data', {
        type: 'SHARED_UI_EFFECT',
        effect: {
          type: 'ATTACK_DECLARED',
          actor: 'host',
          attackerCardId: 'attacker-1',
          attackerName: 'Knight',
          target: { type: 'leader', player: 'guest' },
        },
      });
      vi.advanceTimersByTime(0);
    });

    expect(screen.getByTestId('attack-message')).toHaveTextContent('Opponent Knight attacks You Leader');
    expect(screen.getByTestId('event-history')).toHaveTextContent('Knight -> You Leader');
    expect(screen.getByTestId('card-play-message')).toHaveTextContent('none');
  });

  it('keeps attack logs while card-play notifications remain dialog-only', () => {
    const { conn } = connectGuest();

    act(() => {
      conn.emit('data', {
        type: 'SHARED_UI_EFFECT',
        effect: {
          type: 'ATTACK_DECLARED',
          actor: 'host',
          attackerCardId: 'attacker-1',
          attackerName: 'Knight',
          target: { type: 'leader', player: 'guest' },
        },
      });
      vi.advanceTimersByTime(0);
    });

    expect(screen.getByTestId('event-history')).toHaveTextContent('Knight -> You Leader');

    act(() => {
      conn.emit('data', {
        type: 'SHARED_UI_EFFECT',
        effect: { type: 'CARD_PLAYED', actor: 'host', cardId: 'spell-1', cardName: 'Fire Chain', mode: 'play' },
      });
      vi.advanceTimersByTime(0);
    });

    expect(screen.getByTestId('card-play-message')).toHaveTextContent('Opponent played Fire Chain');
    expect(screen.getByTestId('event-history')).toHaveTextContent('Knight -> You Leader');
    expect(screen.getByTestId('event-history')).not.toHaveTextContent('Opponent played Fire Chain');
  });

  it('merges look-top summary into the reveal overlay and logs only the summary entry', async () => {
    const { conn, peer } = connectGuest();

    act(() => {
      conn.emit('data', {
        type: 'SHARED_UI_EFFECT',
        effect: {
          type: 'REVEAL_TOP_DECK_CARDS',
          actor: 'host',
          cards: [{ cardId: 'BP01-001', name: 'Aurelia', image: '' }],
        },
      });
      conn.emit('data', {
        type: 'SHARED_UI_EFFECT',
        effect: {
          type: 'LOOK_TOP_RESOLVED',
          actor: 'host',
          totalCount: 4,
          topCount: 0,
          bottomCount: 3,
          handCount: 0,
          revealedHandCards: ['Aurelia'],
          fieldCards: [],
          exCards: [],
          cemeteryCards: [],
        },
      });
    });

    await flushCatalogEffects();

    expect(screen.getByTestId('revealed-overlay-title')).toHaveTextContent('Opponent revealed from Look Top');
    expect(screen.getByTestId('revealed-overlay-summary')).toHaveTextContent('Revealed to Hand: Aurelia');
    expect(screen.getByTestId('revealed-overlay-summary')).toHaveTextContent('Bottom: 3');
    expect(screen.getByTestId('event-history')).toHaveTextContent('Opponent resolved Look Top 4');
    expect(screen.getByTestId('event-history')).toHaveTextContent('Revealed to Hand: Aurelia');
    expect(screen.getByTestId('event-history')).not.toHaveTextContent('Opponent revealed from Look Top');
    expect(screen.getByTestId('connection-state')).toHaveTextContent('connected');
    expect(mockPeerJs.peers).toHaveLength(1);
    expect(peer.destroy).not.toHaveBeenCalled();
  });

  it('keeps the guest connected and shows the reveal overlay when Search reveal is piggybacked on a snapshot', () => {
    const { conn, peer } = connectGuest();

    act(() => {
      conn.emit('data', {
        type: 'STATE_SNAPSHOT',
        source: 'host',
        state: {
          host: { hp: 20, pp: 0, maxPp: 0, ep: 0, sep: 1, combo: 0, initialHandDrawn: false, mulliganUsed: false, isReady: false },
          guest: { hp: 20, pp: 0, maxPp: 0, ep: 3, sep: 1, combo: 0, initialHandDrawn: false, mulliganUsed: false, isReady: false },
          cards: [],
          turnPlayer: 'host',
          turnCount: 1,
          phase: 'Start',
          gameStatus: 'playing',
          tokenOptions: { host: [], guest: [] },
          revision: 2,
        },
        pendingEffects: [{
          type: 'REVEAL_SEARCHED_CARD_TO_HAND',
          actor: 'host',
          cardIds: ['revealed-card-1'],
        }],
      });
      vi.advanceTimersByTime(0);
    });

    expect(screen.getByTestId('revealed-overlay-title')).toHaveTextContent('Opponent revealed from Search');
    expect(screen.getByTestId('connection-state')).toHaveTextContent('connected');
    expect(mockPeerJs.peers).toHaveLength(1);
    expect(peer.destroy).not.toHaveBeenCalled();
  });

  it('shows revealed hand cards in the overlay and recent-event log', () => {
    const { conn } = connectGuest();

    act(() => {
      conn.emit('data', {
        type: 'SHARED_UI_EFFECT',
        effect: {
          type: 'REVEAL_HAND_CARDS',
          actor: 'host',
          cards: [
            { cardId: 'BP01-001', name: 'Aurelia', image: '' },
            { cardId: 'BP01-002', name: 'Quickblader', image: '' },
          ],
        },
      });
      vi.advanceTimersByTime(0);
    });

    expect(screen.getByTestId('revealed-overlay-title')).toHaveTextContent('Opponent revealed cards from hand');
    expect(screen.getByTestId('revealed-overlay-cards')).toHaveTextContent('Aurelia, Quickblader');
    expect(screen.getByTestId('event-history')).toHaveTextContent('Opponent revealed cards from hand: Aurelia, Quickblader');
  });

  it('sends the local p2p hand reveal and shows it to the revealer', () => {
    const { conn } = connectGuest();

    act(() => {
      conn.emit('data', {
        type: 'STATE_SNAPSHOT',
        source: 'host',
        state: buildSyncState({
          gameStatus: 'playing',
          revision: 2,
          cards: [
            {
              id: 'guest-hand-1',
              cardId: 'BP01-001',
              name: 'Aurelia',
              image: '/aurelia.png',
              zone: 'hand-guest',
              owner: 'guest',
              isTapped: false,
              isFlipped: false,
              counters: { atk: 0, hp: 0 },
            },
          ],
        }),
      });
    });

    act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Reveal Hand' }));
      vi.advanceTimersByTime(0);
    });

    expect(conn.send).toHaveBeenCalledWith({
      type: 'SHARED_UI_EFFECT',
      effect: {
        type: 'REVEAL_HAND_CARDS',
        actor: 'guest',
        cards: [
          {
            cardId: 'BP01-001',
            name: 'Aurelia',
            image: '',
          },
        ],
      },
    });
    expect(screen.getByTestId('revealed-overlay-title')).toHaveTextContent('You revealed cards from hand');
    expect(screen.getByTestId('revealed-overlay-cards')).toHaveTextContent('Aurelia');
    expect(screen.getByTestId('event-history')).toHaveTextContent('You revealed cards from hand: Aurelia');
    expect(screen.getByTestId('host-hand-count')).toHaveTextContent('0');
  });

  it('does not keep reset or preparing-only evolve usage entries in recent events', () => {
    const { conn } = connectGuest();

    act(() => {
      conn.emit('data', {
        type: 'SHARED_UI_EFFECT',
        effect: { type: 'RESET_GAME_COMPLETED', actor: 'host' },
      });
      vi.advanceTimersByTime(0);
    });

    expect(screen.getByTestId('card-play-message')).toHaveTextContent('Opponent reset the game');
    expect(screen.getByTestId('event-history')).toHaveTextContent('none');

    act(() => {
      conn.emit('data', {
        type: 'STATE_SNAPSHOT',
        source: 'host',
        state: {
          host: { hp: 20, pp: 0, maxPp: 0, ep: 0, sep: 1, combo: 0, initialHandDrawn: false, mulliganUsed: false, isReady: false },
          guest: { hp: 20, pp: 0, maxPp: 0, ep: 3, sep: 1, combo: 0, initialHandDrawn: false, mulliganUsed: false, isReady: false },
          cards: [],
          turnPlayer: 'host',
          turnCount: 1,
          phase: 'Start',
          gameStatus: 'preparing',
          tokenOptions: { host: [], guest: [] },
          revision: 2,
        },
      });
      conn.emit('data', {
        type: 'SHARED_UI_EFFECT',
        effect: { type: 'EVOLVE_USAGE_TOGGLED', actor: 'host', cardName: 'Dragon Warrior', isUsed: true },
      });
      vi.advanceTimersByTime(0);
    });

    expect(screen.getByTestId('card-play-message')).toHaveTextContent('Opponent set Dragon Warrior to USED');
    expect(screen.getByTestId('event-history')).toHaveTextContent('none');
  });

  it.each([
    {
      name: 'main deck search placement to field logs generic wording',
      effect: { type: 'SEARCHED_CARD_PLACED', actor: 'host', destination: 'field' as const },
      expected: 'Opponent set a card from Search to field',
    },
    {
      name: 'main deck search placement to ex logs',
      effect: { type: 'SEARCHED_CARD_PLACED', actor: 'host', destination: 'ex' as const, cardName: 'Drive Point' },
      expected: 'Opponent added Drive Point from Search to EX Area',
    },
    {
      name: 'cemetery placement to field logs',
      effect: { type: 'CEMETERY_CARD_PLACED', actor: 'host', destination: 'field' as const, cardName: 'Aurelia' },
      expected: 'Opponent played to field Aurelia from Cemetery',
    },
    {
      name: 'cemetery placement to ex logs',
      effect: { type: 'CEMETERY_CARD_PLACED', actor: 'host', destination: 'ex' as const, cardName: 'Aurelia' },
      expected: 'Opponent added Aurelia from Cemetery to EX Area',
    },
    {
      name: 'banish placement to field logs',
      effect: { type: 'BANISHED_CARD_PLACED', actor: 'host', destination: 'field' as const, cardName: 'Aurelia' },
      expected: 'Opponent played to field Aurelia from Banish',
    },
    {
      name: 'banish placement to ex logs',
      effect: { type: 'BANISHED_CARD_PLACED', actor: 'host', destination: 'ex' as const, cardName: 'Aurelia' },
      expected: 'Opponent added Aurelia from Banish to EX Area',
    },
    {
      name: 'evolve deck placement to field stays dialog-only',
      effect: { type: 'EVOLVE_CARD_PLACED', actor: 'host', cardName: 'Dragon Warrior' },
      expected: 'Opponent played to field Dragon Warrior from Evolve Deck',
      logs: false,
    },
  ])('$name', ({ effect, expected, logs = true }) => {
    const { conn } = connectGuest();

    act(() => {
      conn.emit('data', {
        type: 'SHARED_UI_EFFECT',
        effect,
      });
      vi.advanceTimersByTime(0);
    });

    expect(screen.getByTestId('card-play-message')).toHaveTextContent(expected);
    if (logs) {
      expect(screen.getByTestId('event-history')).toHaveTextContent(expected);
    } else {
      expect(screen.getByTestId('event-history')).toHaveTextContent('none');
    }
  });

  it('shows manual draw as a dialog only without adding a recent event entry', () => {
    const { conn } = connectGuest();

    act(() => {
      conn.emit('data', {
        type: 'SHARED_UI_EFFECT',
        effect: { type: 'DRAW_CARD_COMPLETED', actor: 'host' },
      });
      vi.advanceTimersByTime(0);
    });

    expect(screen.getByTestId('card-play-message')).toHaveTextContent('Opponent drew a card');
    expect(screen.getByTestId('event-history')).toHaveTextContent('none');
  });

  it('clears the your-turn banner immediately when the turn moves away before timeout', () => {
    const { conn } = connectGuest();

    act(() => {
      conn.emit('data', {
        type: 'STATE_SNAPSHOT',
        source: 'host',
        state: {
          host: { hp: 20, pp: 0, maxPp: 0, ep: 0, sep: 1, combo: 0, initialHandDrawn: false, mulliganUsed: false, isReady: false },
          guest: { hp: 20, pp: 0, maxPp: 0, ep: 3, sep: 1, combo: 0, initialHandDrawn: false, mulliganUsed: false, isReady: false },
          cards: [],
          turnPlayer: 'guest',
          turnCount: 2,
          phase: 'Start',
          gameStatus: 'playing',
          tokenOptions: { host: [], guest: [] },
          revision: 2,
        },
      });
      vi.advanceTimersByTime(0);
    });

    expect(screen.getByTestId('turn-message')).toHaveTextContent('YOUR TURN');

    act(() => {
      conn.emit('data', {
        type: 'STATE_SNAPSHOT',
        source: 'host',
        state: {
          host: { hp: 20, pp: 0, maxPp: 0, ep: 0, sep: 1, combo: 0, initialHandDrawn: false, mulliganUsed: false, isReady: false },
          guest: { hp: 20, pp: 0, maxPp: 0, ep: 3, sep: 1, combo: 0, initialHandDrawn: false, mulliganUsed: false, isReady: false },
          cards: [],
          turnPlayer: 'host',
          turnCount: 2,
          phase: 'Start',
          gameStatus: 'playing',
          tokenOptions: { host: [], guest: [] },
          revision: 3,
        },
      });
      vi.advanceTimersByTime(0);
    });

    expect(screen.getByTestId('turn-message')).toHaveTextContent('none');
  });

  it('spawns tokens to the ex area by default', () => {
    renderHarness('/game?mode=solo');

    fireEvent.click(screen.getByRole('button', { name: 'Spawn Token to EX' }));

    expect(screen.getByTestId('host-ex-count')).toHaveTextContent('1');
    expect(screen.getByTestId('host-field-count')).toHaveTextContent('0');
  });

  it('can spawn tokens directly to the field when requested', () => {
    renderHarness('/game?mode=solo');

    fireEvent.click(screen.getByRole('button', { name: 'Spawn Token to Field' }));

    expect(screen.getByTestId('host-ex-count')).toHaveTextContent('0');
    expect(screen.getByTestId('host-field-count')).toHaveTextContent('1');
  });

  it('treats batch token generation as a single undoable move', () => {
    renderHarness('/game?mode=solo');

    fireEvent.click(screen.getByRole('button', { name: 'Spawn Token Batch to EX' }));

    expect(screen.getByTestId('host-ex-count')).toHaveTextContent('3');
    expect(screen.getByTestId('can-undo-move')).toHaveTextContent('true');

    fireEvent.click(screen.getByRole('button', { name: 'Undo Move' }));

    expect(screen.getByTestId('host-ex-count')).toHaveTextContent('0');
  });

  it('undoes alternating solo actors one batch at a time', () => {
    renderHarness('/game?mode=solo');
    fireEvent.click(screen.getByRole('button', { name: 'Spawn Token Batch to EX' }));
    fireEvent.click(screen.getByRole('button', { name: 'Spawn Guest Token Batch to EX' }));
    fireEvent.click(screen.getByRole('button', { name: 'Undo Move' }));
    expect(screen.getByTestId('guest-ex-count')).toHaveTextContent('0');
    expect(screen.getByTestId('host-ex-count')).toHaveTextContent('3');
    expect(screen.getByTestId('can-undo-move')).toHaveTextContent('true');
    fireEvent.click(screen.getByRole('button', { name: 'Undo Move' }));
    expect(screen.getByTestId('host-ex-count')).toHaveTextContent('0');
    expect(screen.getByTestId('can-undo-move')).toHaveTextContent('false');
  });

  it('can undo a solo Player 2 token batch move', () => {
    renderHarness('/game?mode=solo');

    fireEvent.click(screen.getByRole('button', { name: 'Spawn Guest Token Batch to EX' }));

    expect(screen.getByTestId('guest-ex-count')).toHaveTextContent('2');
    expect(screen.getByTestId('can-undo-move')).toHaveTextContent('true');

    fireEvent.click(screen.getByRole('button', { name: 'Undo Move' }));

    expect(screen.getByTestId('guest-ex-count')).toHaveTextContent('0');
  });
});

describe('useGameBoardLogic action handlers', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mockPeerJs.reset();
    window.sessionStorage.clear();
  });

  afterEach(() => {
    act(() => {
      vi.runOnlyPendingTimers();
    });
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('blocks spectator action handlers from mutating state or sending events', () => {
    renderHarness('/game?spectator=true&room=ROOM123');

    const peer = mockPeerJs.peers[0];
    act(() => {
      peer.emit('open');
    });

    const conn = peer.connections[0];
    act(() => {
      conn.open = true;
      conn.emit('open');
      conn.emit('data', {
        type: 'STATE_SNAPSHOT',
        source: 'host',
        state: buildSyncState({
          gameStatus: 'playing',
          revision: 2,
          cards: [
            {
              id: 'deck-card-1',
              cardId: 'BP01-001',
              name: 'Deck Card',
              image: '',
              zone: 'mainDeck-host',
              owner: 'host',
              isTapped: false,
              isFlipped: false,
              counters: { atk: 0, hp: 0 },
            },
            {
              id: 'counter-card',
              cardId: 'BP01-007',
              name: 'Counter Test',
              image: '',
              zone: 'field-host',
              owner: 'host',
              isTapped: false,
              isFlipped: false,
              counters: { atk: 1, hp: 0 },
              genericCounter: 2,
            },
            {
              id: 'tap-card',
              cardId: 'BP01-008',
              name: 'Tap Test',
              image: '',
              zone: 'field-host',
              owner: 'host',
              isTapped: false,
              isFlipped: false,
              counters: { atk: 0, hp: 0 },
            },
            {
              id: 'drag-card',
              cardId: 'BP01-009',
              name: 'Drag Test',
              image: '',
              zone: 'hand-host',
              owner: 'host',
              isTapped: false,
              isFlipped: false,
              counters: { atk: 0, hp: 0 },
            },
          ],
        }),
      });
    });

    conn.send.mockClear();

    expect(screen.getByTestId('can-interact')).toHaveTextContent('false');
    expect(screen.getByTestId('can-view')).toHaveTextContent('true');
    expect(screen.getByTestId('host-main-deck-count')).toHaveTextContent('1');
    expect(screen.getByTestId('host-hand-count')).toHaveTextContent('1');
    expect(screen.getByTestId('host-ex-count')).toHaveTextContent('0');
    expect(screen.getByTestId('host-hp')).toHaveTextContent('20');
    expect(screen.getByTestId('counter-card-atk')).toHaveTextContent('1');
    expect(screen.getByTestId('counter-card-generic')).toHaveTextContent('2');
    expect(screen.getByTestId('tap-card-state')).toHaveTextContent('false');
    expect(screen.getByTestId('game-status')).toHaveTextContent('playing');
    expect(screen.getByTestId('phase')).toHaveTextContent('Start');
    expect(screen.getByTestId('turn-player')).toHaveTextContent('host');
    expect(screen.getByTestId('host-ready')).toHaveTextContent('false');
    expect(screen.getByTestId('host-initial-hand-drawn')).toHaveTextContent('false');
    expect(screen.getByTestId('mulligan-open')).toHaveTextContent('false');
    expect(screen.getByTestId('mulligan-order')).toHaveTextContent('none');
    const turnMessageBeforeActions = screen.getByTestId('turn-message').textContent;

    act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Damage Host' }));
      fireEvent.click(screen.getByRole('button', { name: 'Set Phase End' }));
      fireEvent.click(screen.getByRole('button', { name: 'Host End Turn' }));
      fireEvent.click(screen.getByRole('button', { name: 'Set Guest First' }));
      fireEvent.click(screen.getByRole('button', { name: 'Toss Shared Coin' }));
      fireEvent.click(screen.getByRole('button', { name: 'Roll Shared Die' }));
      fireEvent.click(screen.getByRole('button', { name: 'Start Game' }));
      fireEvent.click(screen.getByRole('button', { name: 'Toggle Host Ready' }));
      fireEvent.click(screen.getByRole('button', { name: 'Draw Host Initial Hand' }));
      fireEvent.click(screen.getByRole('button', { name: 'Start Mulligan' }));
      fireEvent.click(screen.getByRole('button', { name: 'Select Mulligan Hand 1' }));
      fireEvent.click(screen.getByRole('button', { name: 'Execute Host Mulligan' }));
      fireEvent.click(screen.getByRole('button', { name: 'Host Draw' }));
      fireEvent.click(screen.getByRole('button', { name: 'Add ATK Counter' }));
      fireEvent.click(screen.getByRole('button', { name: 'Add Generic Counter' }));
      fireEvent.click(screen.getByRole('button', { name: 'Drag Card to EX' }));
      fireEvent.click(screen.getByRole('button', { name: 'Toggle Tap Stack' }));
      fireEvent.click(screen.getByRole('button', { name: 'Spawn Token to EX' }));
      fireEvent.click(screen.getByRole('button', { name: 'Reveal Hand' }));
    });

    expect(screen.getByTestId('host-main-deck-count')).toHaveTextContent('1');
    expect(screen.getByTestId('host-hand-count')).toHaveTextContent('1');
    expect(screen.getByTestId('host-ex-count')).toHaveTextContent('0');
    expect(screen.getByTestId('host-hp')).toHaveTextContent('20');
    expect(screen.getByTestId('counter-card-atk')).toHaveTextContent('1');
    expect(screen.getByTestId('counter-card-generic')).toHaveTextContent('2');
    expect(screen.getByTestId('tap-card-state')).toHaveTextContent('false');
    expect(screen.getByTestId('game-status')).toHaveTextContent('playing');
    expect(screen.getByTestId('phase')).toHaveTextContent('Start');
    expect(screen.getByTestId('turn-player')).toHaveTextContent('host');
    expect(screen.getByTestId('host-ready')).toHaveTextContent('false');
    expect(screen.getByTestId('host-initial-hand-drawn')).toHaveTextContent('false');
    expect(screen.getByTestId('mulligan-open')).toHaveTextContent('false');
    expect(screen.getByTestId('mulligan-order')).toHaveTextContent('none');
    expect(screen.getByTestId('revealed-overlay-title')).toHaveTextContent('none');
    expect(screen.getByTestId('turn-message')).toHaveTextContent(turnMessageBeforeActions ?? '');
    expect(conn.send).not.toHaveBeenCalled();
  });

  it('re-resolves auto-attach candidates while the selection is open and cancels invalid confirmations', async () => {
    installMockCatalogFetch([
      createCatalogCard({ id: 'BASE-001', name: 'Base Follower' }),
      createCatalogCard({ id: 'BASE-SP', name: 'Base Follower' }),
      createCatalogCard({
        id: 'EVO-001',
        name: 'Base Follower',
        deck_section: 'evolve',
        card_kind_normalized: 'evolve_follower',
        related_cards: [{ id: 'BASE-001', name: 'Base Follower' }],
      }),
      createCatalogCard({
        id: 'EVO-SP',
        name: 'Base Follower',
        deck_section: 'evolve',
        card_kind_normalized: 'evolve_follower',
        related_cards: [{ id: 'BASE-SP', name: 'Base Follower' }],
      }),
    ]);

    renderResumedHostHarness({
      cards: [
        {
          id: 'evolve-search-card',
          cardId: 'EVO-001',
          name: 'Base Follower',
          image: '/base-follower-evo.png',
          zone: 'evolveDeck-host',
          owner: 'host',
          isTapped: false,
          isFlipped: false,
          counters: { atk: 0, hp: 0 },
          isEvolveCard: true,
        },
        {
          id: 'attach-base-1',
          cardId: 'BASE-001',
          name: 'Base Follower',
          image: '/base-follower.png',
          zone: 'field-host',
          owner: 'host',
          isTapped: false,
          isFlipped: false,
          counters: { atk: 0, hp: 0 },
        },
        {
          id: 'attach-base-2',
          cardId: 'BASE-SP',
          name: 'Base Follower',
          image: '/base-follower-sp.png',
          zone: 'field-host',
          owner: 'host',
          isTapped: false,
          isFlipped: false,
          counters: { atk: 0, hp: 0 },
        },
      ],
      gameStatus: 'playing',
      turnCount: 2,
      phase: 'Main',
      revision: 8,
    });

    await act(async () => { });

    fireEvent.click(screen.getByRole('button', { name: 'Extract Evolve to Field' }));

    expect(screen.getByTestId('auto-attach-selection-count')).toHaveTextContent('2');
    expect(screen.getByTestId('auto-attach-selection-targets')).toHaveTextContent('attach-base-1,attach-base-2');

    fireEvent.click(screen.getByRole('button', { name: 'Attach Base 1 Under Base 2' }));

    expect(screen.getByTestId('auto-attach-selection-count')).toHaveTextContent('1');
    expect(screen.getByTestId('auto-attach-selection-targets')).toHaveTextContent('attach-base-2');

    fireEvent.click(screen.getByRole('button', { name: 'Confirm Auto Attach Base 1' }));

    expect(screen.getByTestId('auto-attach-selection-count')).toHaveTextContent('0');
    expect(screen.getByTestId('host-evolve-count')).toHaveTextContent('1');
    expect(screen.getByTestId('evolve-search-attached-to')).toHaveTextContent('none');
  });

  it('uses the selected face name when an evolve-deck card is played to field', async () => {
    installMockCatalogFetch([
      createCatalogCard({
        id: 'BP08-003',
        name: '決意の人形・オーキス',
        deck_section: 'evolve',
        card_kind_normalized: 'evolve_follower',
        faces: [
          {
            side: 'front',
            name: '決意の人形・オーキス',
            image: '/orkis-front.png',
            class: 'エルフ',
            type: 'フォロワー・エボルヴ',
            subtype: '人形・光輝',
            cost: '-',
            atk: '3',
            hp: '3',
            ability_text: 'Front ability',
          },
          {
            side: 'back',
            name: '復讐の人形・オーキス',
            image: '/orkis-back.png',
            class: 'エルフ',
            type: 'フォロワー・エボルヴ',
            subtype: '人形・キラー',
            cost: '-',
            atk: '4',
            hp: '4',
            ability_text: 'Back ability',
          },
        ],
      }),
    ]);

    renderResumedHostHarness({
      cards: [
        {
          id: 'evolve-search-card',
          cardId: 'BP08-003',
          name: '決意の人形・オーキス',
          image: '/orkis-front.png',
          zone: 'evolveDeck-host',
          owner: 'host',
          isTapped: false,
          isFlipped: false,
          counters: { atk: 0, hp: 0 },
          isEvolveCard: true,
          selectedFaceSide: 'back',
        },
      ],
      gameStatus: 'playing',
      turnCount: 2,
      phase: 'Main',
      revision: 8,
    });

    await flushCatalogEffects();

    fireEvent.click(screen.getByRole('button', { name: 'Extract Evolve to Field' }));

    expect(screen.getByTestId('card-play-message')).toHaveTextContent(
      'You played to field 復讐の人形・オーキス from Evolve Deck'
    );
  });

});
