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

// In-memory active games: gameId -> state
const activeGames = new Map();

function startGame(userId, bet) {
  const deck = createDeck();
  const currentCard = deck.pop();
  const gameId = uuidv4();
  activeGames.set(gameId, {
    userId,
    deck,
    currentCard,
    bet,
    streak: 0,
  });
  return { gameId, currentCard };
}

function guess(gameId, direction) {
  const game = activeGames.get(gameId);
  if (!game) return { error: 'Game not found' };

  const nextCard = game.deck.pop();
  const correct =
    (direction === 'higher' && nextCard.value > game.currentCard.value) ||
    (direction === 'lower' && nextCard.value < game.currentCard.value);

  if (!correct) {
    activeGames.delete(gameId);
    return { correct: false, nextCard, streak: game.streak, payout: -game.bet, gameOver: true };
  }

  game.streak++;
  game.currentCard = nextCard;
  const multiplier = game.streak >= 5 ? 1 + 0.5 * (game.streak - 4) : 0;
  const canCashOut = game.streak >= 5;

  if (game.deck.length === 0) {
    // Ran out of cards — treat as win at current streak
    const payout = canCashOut ? Math.floor(game.bet * multiplier) : 0;
    activeGames.delete(gameId);
    return { correct: true, nextCard, streak: game.streak, multiplier, payout, gameOver: true, deckEmpty: true };
  }

  return { correct: true, nextCard, streak: game.streak, multiplier, canCashOut, gameOver: false };
}

function cashOut(gameId) {
  const game = activeGames.get(gameId);
  if (!game) return { error: 'Game not found' };
  if (game.streak < 5) return { error: 'Need 5 correct guesses to cash out' };

  const multiplier = 1 + 0.5 * (game.streak - 4);
  const payout = Math.floor(game.bet * multiplier);
  activeGames.delete(gameId);
  return { payout, streak: game.streak, multiplier };
}

function getGame(gameId) {
  return activeGames.get(gameId) || null;
}

function cancelGame(gameId) {
  activeGames.delete(gameId);
}

module.exports = { startGame, guess, cashOut, getGame, cancelGame };
