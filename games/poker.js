const { v4: uuidv4 } = require('uuid');

function createDeck() {
  const suits = ['hearts', 'diamonds', 'clubs', 'spades'];
  const deck = [];
  for (const suit of suits) {
    for (let value = 2; value <= 14; value++) {
      deck.push({ suit, value });
    }
  }
  return shuffle(deck);
}

function shuffle(deck) {
  const d = [...deck];
  for (let i = d.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [d[i], d[j]] = [d[j], d[i]];
  }
  return d;
}

function combinations(arr, k) {
  if (k === 0) return [[]];
  if (arr.length < k) return [];
  const [first, ...rest] = arr;
  return [
    ...combinations(rest, k - 1).map(c => [first, ...c]),
    ...combinations(rest, k),
  ];
}

function evaluateFiveCards(cards) {
  const values = cards.map(c => c.value).sort((a, b) => b - a);
  const suits = cards.map(c => c.suit);
  const isFlush = suits.every(s => s === suits[0]);

  let isStraight = false;
  let straightHigh = values[0];
  if (new Set(values).size === 5 && values[0] - values[4] === 4) {
    isStraight = true;
    straightHigh = values[0];
  }
  // Wheel: A-2-3-4-5
  if (JSON.stringify(values) === JSON.stringify([14, 5, 4, 3, 2])) {
    isStraight = true;
    straightHigh = 5;
  }

  const freq = {};
  for (const v of values) freq[v] = (freq[v] || 0) + 1;
  const groups = Object.entries(freq)
    .sort((a, b) => b[1] - a[1] || b[0] - a[0])
    .map(([v, c]) => ({ value: parseInt(v), count: c }));
  const counts = groups.map(g => g.count);

  if (isStraight && isFlush) {
    if (straightHigh === 14 && values[1] === 13) return { rank: 9, name: 'Royal Flush', tiebreakers: [14] };
    return { rank: 8, name: 'Straight Flush', tiebreakers: [straightHigh] };
  }
  if (counts[0] === 4) return { rank: 7, name: 'Four of a Kind', tiebreakers: [groups[0].value, groups[1].value] };
  if (counts[0] === 3 && counts[1] === 2) return { rank: 6, name: 'Full House', tiebreakers: [groups[0].value, groups[1].value] };
  if (isFlush) return { rank: 5, name: 'Flush', tiebreakers: values };
  if (isStraight) return { rank: 4, name: 'Straight', tiebreakers: [straightHigh] };
  if (counts[0] === 3) return { rank: 3, name: 'Three of a Kind', tiebreakers: [groups[0].value, ...values.filter(v => v !== groups[0].value)] };
  if (counts[0] === 2 && counts[1] === 2) return { rank: 2, name: 'Two Pair', tiebreakers: [groups[0].value, groups[1].value, groups[2].value] };
  if (counts[0] === 2) return { rank: 1, name: 'One Pair', tiebreakers: [groups[0].value, ...values.filter(v => v !== groups[0].value)] };
  return { rank: 0, name: 'High Card', tiebreakers: values };
}

function evaluateBestHand(cards) {
  if (cards.length < 5) return null;
  if (cards.length === 5) return evaluateFiveCards(cards);
  const combos = combinations(cards, 5);
  let best = null;
  for (const combo of combos) {
    const result = evaluateFiveCards(combo);
    if (!best || compareHands(result, best) > 0) best = result;
  }
  return best;
}

function compareHands(a, b) {
  if (a.rank !== b.rank) return a.rank - b.rank;
  for (let i = 0; i < Math.min(a.tiebreakers.length, b.tiebreakers.length); i++) {
    if (a.tiebreakers[i] !== b.tiebreakers[i]) return a.tiebreakers[i] - b.tiebreakers[i];
  }
  return 0;
}

function createTable({ smallBlind = 25, bigBlind = 50, minBuy = 500, isPrivate = false } = {}) {
  return {
    id: uuidv4().slice(0, 8),
    gameType: 'poker',
    status: 'waiting',
    deck: [],
    community: [],
    pot: 0,
    sidePots: [],
    players: [],
    currentPlayerIndex: -1,
    dealerIndex: 0,
    smallBlind,
    bigBlind,
    minBuy,
    roundBet: 0,
    lastRaise: bigBlind,
    isPrivate,
    inviteCode: isPrivate ? Math.random().toString(36).slice(2, 8).toUpperCase() : null,
    inactivityTimer: null,
    actingStarted: false,
  };
}

function addPlayer(table, { socketId, userId, username, chips }) {
  if (table.players.length >= 8) return false;
  if (table.players.find(p => p.socketId === socketId)) return false;
  const buyIn = Math.min(chips, Math.max(table.minBuy, table.bigBlind * 20));
  table.players.push({
    socketId, userId, username,
    chips: buyIn,
    dbChipsDeducted: buyIn,
    cards: [],
    currentBet: 0,
    totalBet: 0,
    status: 'active',
    isDealer: false,
    isSmallBlind: false,
    isBigBlind: false,
  });
  return true;
}

function removePlayer(table, socketId) {
  table.players = table.players.filter(p => p.socketId !== socketId);
}

function startHand(table) {
  if (table.players.length < 2) return false;
  table.deck = createDeck();
  table.community = [];
  table.pot = 0;
  table.sidePots = [];
  table.roundBet = 0;
  table.lastRaise = table.bigBlind;

  for (const p of table.players) {
    p.cards = [];
    p.currentBet = 0;
    p.totalBet = 0;
    p.status = p.chips > 0 ? 'active' : 'sitting_out';
    p.isDealer = false;
    p.isSmallBlind = false;
    p.isBigBlind = false;
  }

  const active = table.players.filter(p => p.status === 'active');
  if (active.length < 2) return false;

  table.dealerIndex = table.dealerIndex % table.players.length;
  const dealer = table.players[table.dealerIndex];
  dealer.isDealer = true;

  const sbIdx = nextActiveIndex(table, table.dealerIndex);
  const bbIdx = nextActiveIndex(table, sbIdx);

  table.players[sbIdx].isSmallBlind = true;
  table.players[bbIdx].isBigBlind = true;

  postBlind(table, sbIdx, table.smallBlind);
  postBlind(table, bbIdx, table.bigBlind);
  table.roundBet = table.bigBlind;

  for (let i = 0; i < 2; i++) {
    for (const p of table.players) {
      if (p.status === 'active' || p.status === 'allin') {
        p.cards.push(table.deck.pop());
      }
    }
  }

  table.status = 'preflop';
  table.currentPlayerIndex = nextActiveIndex(table, bbIdx);
  table.actingStarted = true;
  return true;
}

function postBlind(table, playerIndex, amount) {
  const p = table.players[playerIndex];
  const actual = Math.min(amount, p.chips);
  p.chips -= actual;
  p.currentBet += actual;
  p.totalBet += actual;
  table.pot += actual;
  if (p.chips === 0) p.status = 'allin';
}

function nextActiveIndex(table, fromIndex) {
  const n = table.players.length;
  for (let i = 1; i <= n; i++) {
    const idx = (fromIndex + i) % n;
    if (table.players[idx].status === 'active' || table.players[idx].status === 'allin') {
      if (table.players[idx].status === 'active') return idx;
    }
  }
  for (let i = 1; i <= n; i++) {
    const idx = (fromIndex + i) % n;
    if (table.players[idx].status === 'active') return idx;
  }
  return -1;
}

function playerAction(table, socketId, action, amount = 0) {
  const idx = table.players.findIndex(p => p.socketId === socketId);
  if (idx !== table.currentPlayerIndex) return { ok: false, error: 'Not your turn' };
  const player = table.players[idx];
  if (player.status !== 'active') return { ok: false, error: 'Cannot act' };

  const toCall = table.roundBet - player.currentBet;

  if (action === 'fold') {
    player.status = 'fold';
  } else if (action === 'check') {
    if (toCall > 0) return { ok: false, error: 'Must call or raise' };
  } else if (action === 'call') {
    const callAmt = Math.min(toCall, player.chips);
    player.chips -= callAmt;
    player.currentBet += callAmt;
    player.totalBet += callAmt;
    table.pot += callAmt;
    if (player.chips === 0) player.status = 'allin';
  } else if (action === 'raise') {
    const minRaise = table.roundBet + table.lastRaise;
    const raiseTotal = Math.max(minRaise, amount);
    const actualPay = Math.min(raiseTotal - player.currentBet, player.chips);
    player.chips -= actualPay;
    player.currentBet += actualPay;
    player.totalBet += actualPay;
    table.pot += actualPay;
    table.lastRaise = player.currentBet - table.roundBet;
    table.roundBet = player.currentBet;
    if (player.chips === 0) player.status = 'allin';
  } else if (action === 'allin') {
    const allInAmt = player.chips;
    player.chips = 0;
    player.currentBet += allInAmt;
    player.totalBet += allInAmt;
    table.pot += allInAmt;
    if (player.currentBet > table.roundBet) {
      table.lastRaise = player.currentBet - table.roundBet;
      table.roundBet = player.currentBet;
    }
    player.status = 'allin';
  }

  const next = advancePokerTurn(table);
  return { ok: true, advanced: next };
}

function advancePokerTurn(table) {
  const active = table.players.filter(p => p.status === 'active');
  const allCalled = active.every(p => p.currentBet === table.roundBet || p.chips === 0);
  const next = nextActiveIndex(table, table.currentPlayerIndex);

  if (active.length <= 1 || allCalled) {
    return advanceStreet(table);
  }

  table.currentPlayerIndex = next;
  return { street: table.status, done: false };
}

function advanceStreet(table) {
  for (const p of table.players) p.currentBet = 0;
  table.roundBet = 0;
  table.lastRaise = table.bigBlind;

  if (table.status === 'preflop') {
    table.community.push(table.deck.pop(), table.deck.pop(), table.deck.pop());
    table.status = 'flop';
  } else if (table.status === 'flop') {
    table.community.push(table.deck.pop());
    table.status = 'turn';
  } else if (table.status === 'turn') {
    table.community.push(table.deck.pop());
    table.status = 'river';
  } else if (table.status === 'river') {
    return doShowdown(table);
  }

  const active = table.players.filter(p => p.status === 'active');
  if (active.length === 0) return doShowdown(table);

  table.currentPlayerIndex = nextActiveIndex(table, table.dealerIndex);
  return { street: table.status, done: false };
}

function doShowdown(table) {
  table.status = 'showdown';
  const eligible = table.players.filter(p => p.status === 'active' || p.status === 'allin');

  if (eligible.length === 1) {
    eligible[0].chips += table.pot;
    return { street: 'showdown', done: true, winners: [{ socketId: eligible[0].socketId, username: eligible[0].username, amount: table.pot }] };
  }

  const hands = eligible.map(p => ({
    player: p,
    hand: evaluateBestHand([...p.cards, ...table.community]),
  }));

  hands.sort((a, b) => compareHands(b.hand, a.hand));

  const winners = [];
  let remaining = table.pot;

  // Simple pot distribution (no complex side pots for now, allins distribute evenly)
  const topRank = hands[0].hand;
  const tiedWinners = hands.filter(h => compareHands(h.hand, topRank) === 0);
  const share = Math.floor(remaining / tiedWinners.length);
  const remainder = remaining - share * tiedWinners.length;

  tiedWinners.forEach((h, i) => {
    const amt = share + (i === 0 ? remainder : 0);
    h.player.chips += amt;
    winners.push({ socketId: h.player.socketId, username: h.player.username, amount: amt, handName: h.hand.name });
  });

  return { street: 'showdown', done: true, winners };
}

function resetForNextHand(table) {
  table.dealerIndex = (table.dealerIndex + 1) % table.players.length;
  table.status = 'waiting';
  table.actingStarted = false;
}

function publicState(table, viewerSocketId) {
  return {
    id: table.id,
    gameType: table.gameType,
    status: table.status,
    pot: table.pot,
    community: table.community,
    roundBet: table.roundBet,
    minBuy: table.minBuy,
    smallBlind: table.smallBlind,
    bigBlind: table.bigBlind,
    isPrivate: table.isPrivate,
    inviteCode: table.isPrivate ? table.inviteCode : null,
    currentPlayerIndex: table.currentPlayerIndex,
    players: table.players.map((p, i) => ({
      socketId: p.socketId,
      username: p.username,
      chips: p.chips,
      currentBet: p.currentBet,
      cards: p.socketId === viewerSocketId || table.status === 'showdown' ? p.cards : p.cards.map(() => ({ hidden: true })),
      status: p.status,
      isDealer: p.isDealer,
      isSmallBlind: p.isSmallBlind,
      isBigBlind: p.isBigBlind,
      isCurrentPlayer: i === table.currentPlayerIndex,
      hand: table.status === 'showdown' && (p.status === 'active' || p.status === 'allin')
        ? evaluateBestHand([...p.cards, ...table.community])
        : null,
    })),
  };
}

module.exports = { createTable, addPlayer, removePlayer, startHand, playerAction, resetForNextHand, publicState, evaluateBestHand, compareHands };
