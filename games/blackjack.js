const { v4: uuidv4 } = require('uuid');

function createDeck() {
  const suits = ['hearts', 'diamonds', 'clubs', 'spades'];
  const values = [2,3,4,5,6,7,8,9,10,11,12,13,14];
  const deck = [];
  for (const suit of suits) {
    for (const value of values) {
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

function handValue(cards) {
  let value = 0;
  let aces = 0;
  for (const card of cards) {
    if (card.value >= 11 && card.value <= 13) value += 10;
    else if (card.value === 14) { aces++; value += 11; }
    else value += card.value;
  }
  while (value > 21 && aces > 0) { value -= 10; aces--; }
  return value;
}

function cardLabel(card) {
  const faces = { 11: 'J', 12: 'Q', 13: 'K', 14: 'A' };
  return faces[card.value] || String(card.value);
}

function createTable({ minBet = 25, isPrivate = false } = {}) {
  return {
    id: uuidv4().slice(0, 8),
    gameType: 'blackjack',
    status: 'waiting',
    deck: [],
    dealerCards: [],
    dealerHidden: true,
    players: [],
    currentPlayerIndex: -1,
    minBet,
    isPrivate,
    inviteCode: isPrivate ? Math.random().toString(36).slice(2, 8).toUpperCase() : null,
    inactivityTimer: null,
    betTimer: null,
  };
}

function addPlayer(table, { socketId, userId, username, chips }) {
  if (table.players.length >= 6) return false;
  if (table.players.find(p => p.socketId === socketId)) return false;
  table.players.push({ socketId, userId, username, chips, bet: 0, cards: [], status: 'waiting', result: null });
  return true;
}

function removePlayer(table, socketId) {
  table.players = table.players.filter(p => p.socketId !== socketId);
}

function placeBet(table, socketId, amount) {
  const player = table.players.find(p => p.socketId === socketId);
  if (!player || table.status !== 'betting') return false;
  if (amount < table.minBet || amount > player.chips) return false;
  player.bet = amount;
  player.status = 'betting';
  return true;
}

function startRound(table) {
  table.deck = createDeck();
  table.dealerCards = [];
  table.dealerHidden = true;
  table.status = 'playing';

  for (const player of table.players) {
    player.cards = [];
    player.result = null;
    if (player.bet > 0) {
      player.cards.push(table.deck.pop(), table.deck.pop());
      player.status = 'acting';
    } else {
      player.status = 'waiting';
    }
  }
  table.dealerCards.push(table.deck.pop(), table.deck.pop());

  // Check for player blackjacks
  for (const player of table.players) {
    if (player.cards.length === 2 && handValue(player.cards) === 21) {
      player.status = 'blackjack';
    }
  }

  table.currentPlayerIndex = findNextActingPlayer(table, -1);
  if (table.currentPlayerIndex === -1) {
    resolveDealer(table);
  }
}

function findNextActingPlayer(table, fromIndex) {
  for (let i = fromIndex + 1; i < table.players.length; i++) {
    if (table.players[i].status === 'acting') return i;
  }
  return -1;
}

function hit(table, socketId) {
  const idx = table.players.findIndex(p => p.socketId === socketId);
  if (idx !== table.currentPlayerIndex) return false;
  const player = table.players[idx];
  if (player.status !== 'acting') return false;

  player.cards.push(table.deck.pop());
  const val = handValue(player.cards);
  if (val > 21) player.status = 'bust';
  else if (val === 21) player.status = 'stand';

  if (player.status !== 'acting') advanceTurn(table);
  return true;
}

function stand(table, socketId) {
  const idx = table.players.findIndex(p => p.socketId === socketId);
  if (idx !== table.currentPlayerIndex) return false;
  const player = table.players[idx];
  if (player.status !== 'acting') return false;
  player.status = 'stand';
  advanceTurn(table);
  return true;
}

function doubleDown(table, socketId) {
  const idx = table.players.findIndex(p => p.socketId === socketId);
  if (idx !== table.currentPlayerIndex) return false;
  const player = table.players[idx];
  if (player.status !== 'acting' || player.cards.length !== 2) return false;
  if (player.chips < player.bet * 2) return false;

  player.bet *= 2;
  player.cards.push(table.deck.pop());
  const val = handValue(player.cards);
  player.status = val > 21 ? 'bust' : 'stand';
  advanceTurn(table);
  return true;
}

function advanceTurn(table) {
  const next = findNextActingPlayer(table, table.currentPlayerIndex);
  if (next === -1) {
    resolveDealer(table);
  } else {
    table.currentPlayerIndex = next;
  }
}

function resolveDealer(table) {
  table.dealerHidden = false;
  // Dealer draws to 17+
  while (true) {
    const val = handValue(table.dealerCards);
    // Soft 17: ace counted as 11 making 17 — dealer hits
    if (val < 17) {
      table.dealerCards.push(table.deck.pop());
    } else if (val === 17) {
      // Check if soft 17
      const hardVal = table.dealerCards.reduce((sum, c) => {
        if (c.value === 14) return sum + 1;
        if (c.value > 10) return sum + 10;
        return sum + c.value;
      }, 0);
      if (hardVal < 17) {
        table.dealerCards.push(table.deck.pop()); // hit soft 17
      } else {
        break;
      }
    } else {
      break;
    }
  }
  resolveResults(table);
}

function resolveResults(table) {
  const dealerVal = handValue(table.dealerCards);
  const dealerBust = dealerVal > 21;

  const deltas = [];
  for (const player of table.players) {
    if (player.bet === 0 || player.status === 'waiting') continue;
    const pVal = handValue(player.cards);

    if (player.status === 'blackjack') {
      player.result = 'blackjack';
      deltas.push({ userId: player.userId, delta: Math.floor(player.bet * 1.5) });
    } else if (player.status === 'bust') {
      player.result = 'lose';
      deltas.push({ userId: player.userId, delta: -player.bet });
    } else if (dealerBust) {
      player.result = 'win';
      deltas.push({ userId: player.userId, delta: player.bet });
    } else if (pVal > dealerVal) {
      player.result = 'win';
      deltas.push({ userId: player.userId, delta: player.bet });
    } else if (pVal === dealerVal) {
      player.result = 'push';
      deltas.push({ userId: player.userId, delta: 0 });
    } else {
      player.result = 'lose';
      deltas.push({ userId: player.userId, delta: -player.bet });
    }

    player.chips += deltas[deltas.length - 1].delta;
  }

  table.status = 'resolving';
  return deltas;
}

function resetForNextRound(table) {
  table.status = 'betting';
  for (const player of table.players) {
    player.bet = 0;
    player.cards = [];
    player.result = null;
    player.status = 'waiting';
  }
  table.dealerCards = [];
  table.currentPlayerIndex = -1;
}

function publicState(table, viewerSocketId) {
  return {
    id: table.id,
    gameType: table.gameType,
    status: table.status,
    minBet: table.minBet,
    isPrivate: table.isPrivate,
    inviteCode: table.isPrivate ? table.inviteCode : null,
    currentPlayerIndex: table.currentPlayerIndex,
    dealer: {
      cards: table.dealerHidden
        ? [table.dealerCards[0], { hidden: true }]
        : table.dealerCards,
      value: table.dealerHidden ? null : handValue(table.dealerCards),
    },
    players: table.players.map(p => ({
      socketId: p.socketId,
      username: p.username,
      chips: p.chips,
      bet: p.bet,
      cards: p.socketId === viewerSocketId ? p.cards : p.cards.map(() => ({ hidden: true })),
      visibleCards: p.cards,
      status: p.status,
      result: p.result,
      value: handValue(p.cards),
      isCurrentPlayer: table.players.indexOf(p) === table.currentPlayerIndex,
    })),
  };
}

module.exports = { createTable, addPlayer, removePlayer, placeBet, startRound, hit, stand, doubleDown, resetForNextRound, publicState, resolveResults, handValue, cardLabel };
