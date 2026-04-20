const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const session = require('express-session');
const bcrypt = require('bcryptjs');
const path = require('path');

const db = require('./db');
const BJ = require('./games/blackjack');
const Poker = require('./games/poker');
const MG = require('./games/minigame');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

const PORT = process.env.PORT || 3000;
const SESSION_SECRET = process.env.SESSION_SECRET || 'casino-dev-secret-change-me';

// ── Middleware ──────────────────────────────────────────────────────────────
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const sessionMiddleware = session({
  secret: SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  cookie: { maxAge: 7 * 24 * 60 * 60 * 1000 },
});
app.use(sessionMiddleware);

// Share session with Socket.io
io.use((socket, next) => sessionMiddleware(socket.request, socket.request.res || {}, next));

// ── In-memory state ─────────────────────────────────────────────────────────
const tables = new Map(); // tableId -> BJ or Poker table
const socketToUser = new Map(); // socketId -> { userId, username, chips }
const INACTIVITY_MS = 5 * 60 * 1000;

// ── Auth routes ─────────────────────────────────────────────────────────────
app.post('/auth/register', async (req, res) => {
  const { username, password } = req.body;
  if (!username || !password) return res.json({ error: 'Username and password required' });
  if (username.length < 2 || username.length > 20) return res.json({ error: 'Username must be 2-20 characters' });
  if (password.length < 4) return res.json({ error: 'Password must be at least 4 characters' });
  if (db.getUserByUsername(username)) return res.json({ error: 'Username taken' });

  const hash = await bcrypt.hash(password, 10);
  const result = db.createUser(username, hash);
  const user = db.getUserById(result.lastInsertRowid);
  req.session.user = { id: user.id, username: user.username };
  res.json({ ok: true, username: user.username, chips: user.chips });
});

app.post('/auth/login', async (req, res) => {
  const { username, password } = req.body;
  const user = db.getUserByUsername(username);
  if (!user) return res.json({ error: 'Invalid username or password' });
  const match = await bcrypt.compare(password, user.password_hash);
  if (!match) return res.json({ error: 'Invalid username or password' });
  req.session.user = { id: user.id, username: user.username };
  res.json({ ok: true, username: user.username, chips: user.chips });
});

app.post('/auth/logout', (req, res) => {
  req.session.destroy(() => res.json({ ok: true }));
});

app.get('/auth/me', (req, res) => {
  if (!req.session.user) return res.json({ loggedIn: false });
  const user = db.getUserById(req.session.user.id);
  if (!user) return res.json({ loggedIn: false });
  res.json({ loggedIn: true, username: user.username, chips: user.chips });
});

// ── Chip donation route ─────────────────────────────────────────────────────
app.post('/api/donate', (req, res) => {
  if (!req.session.user) return res.json({ error: 'Not logged in' });
  const { toUsername, amount } = req.body;
  const amt = parseInt(amount);
  if (!toUsername || isNaN(amt) || amt <= 0) return res.json({ error: 'Invalid request' });

  const sender = db.getUserById(req.session.user.id);
  const recipient = db.getUserByUsername(toUsername);
  if (!recipient) return res.json({ error: 'Player not found' });
  if (recipient.id === sender.id) return res.json({ error: 'Cannot donate to yourself' });
  if (sender.chips < amt) return res.json({ error: 'Not enough chips' });

  db.transferChips(sender.id, recipient.id, amt);

  // Notify recipient if online
  for (const [sid, u] of socketToUser) {
    if (u.userId === recipient.id) {
      u.chips += amt;
      io.to(sid).emit('chips:received', { from: sender.username, amount: amt, newBalance: u.chips });
    }
  }
  const updatedSender = db.getUserById(sender.id);
  // Update sender in socketToUser
  for (const [sid, u] of socketToUser) {
    if (u.userId === sender.id) u.chips = updatedSender.chips;
  }

  res.json({ ok: true, newBalance: updatedSender.chips });
});

// ── Minigame routes ─────────────────────────────────────────────────────────
app.post('/api/minigame/start', (req, res) => {
  if (!req.session.user) return res.json({ error: 'Not logged in' });
  const user = db.getUserById(req.session.user.id);
  let { bet } = req.body;
  bet = parseInt(bet);

  if (bet <= 0 || bet > 1000) return res.json({ error: 'Bet must be between 1 and 1000' });

  // Emergency stake
  if (user.chips === 0) {
    const today = new Date().toISOString().slice(0, 10);
    if (user.last_free_stake === today) return res.json({ error: 'Already used emergency stake today' });
    bet = 100;
    db.setFreeStake(user.id, today);
    db.recordTransaction(null, user.id, 100, 'free_stake');
    db.adjustChips(user.id, 100);
  } else if (user.chips < bet) {
    return res.json({ error: 'Not enough chips' });
  }

  // Deduct bet upfront
  db.adjustChips(user.id, -bet);

  const { gameId, currentCard } = MG.startGame(user.id, bet);
  res.json({ ok: true, gameId, currentCard, balance: user.chips - bet });
});

app.post('/api/minigame/guess', (req, res) => {
  if (!req.session.user) return res.json({ error: 'Not logged in' });
  const { gameId, direction } = req.body;
  if (!gameId || !['higher', 'lower'].includes(direction)) return res.json({ error: 'Invalid request' });

  const game = MG.getGame(gameId);
  if (!game || game.userId !== req.session.user.id) return res.json({ error: 'Game not found' });

  const result = MG.guess(gameId, direction);
  if (result.error) return res.json({ error: result.error });

  if (result.gameOver) {
    const user = db.getUserById(req.session.user.id);
    if (result.payout > 0) {
      db.adjustChips(user.id, result.payout + game.bet); // return bet + winnings
      db.recordTransaction(null, user.id, result.payout, 'minigame');
      result.balance = user.chips + result.payout + game.bet;
    } else {
      db.recordTransaction(user.id, null, game.bet, 'game_loss');
      result.balance = user.chips;
    }
  }

  res.json({ ok: true, ...result });
});

app.post('/api/minigame/cashout', (req, res) => {
  if (!req.session.user) return res.json({ error: 'Not logged in' });
  const { gameId } = req.body;
  const game = MG.getGame(gameId);
  if (!game || game.userId !== req.session.user.id) return res.json({ error: 'Game not found' });

  const result = MG.cashOut(gameId);
  if (result.error) return res.json({ error: result.error });

  db.adjustChips(req.session.user.id, result.payout + game.bet);
  db.recordTransaction(null, req.session.user.id, result.payout, 'minigame');
  const user = db.getUserById(req.session.user.id);
  res.json({ ok: true, ...result, balance: user.chips });
});

app.get('/api/leaderboard', (req, res) => {
  const users = db.getAllUsers();
  res.json(users);
});

// ── Socket.io ───────────────────────────────────────────────────────────────
io.on('connection', (socket) => {
  const sessionUser = socket.request.session?.user;
  if (!sessionUser) { socket.disconnect(); return; }

  const user = db.getUserById(sessionUser.id);
  if (!user) { socket.disconnect(); return; }

  socketToUser.set(socket.id, { userId: user.id, username: user.username, chips: user.chips, tableId: null });

  socket.on('lobby:join', () => {
    socket.join('lobby');
    socket.emit('lobby:state', getLobbyState());
    io.to('lobby').emit('lobby:players', getOnlinePlayers());
  });

  socket.on('table:create', ({ gameType, minBet, minBuy, isPrivate }) => {
    const u = socketToUser.get(socket.id);
    let table;
    if (gameType === 'blackjack') {
      table = BJ.createTable({ minBet: minBet || 25, isPrivate: !!isPrivate });
    } else if (gameType === 'poker') {
      table = Poker.createTable({ minBuy: minBuy || 500, isPrivate: !!isPrivate });
    } else {
      return socket.emit('error', 'Invalid game type');
    }
    tables.set(table.id, table);
    setInactivityTimer(table);
    socket.emit('table:created', { tableId: table.id, inviteCode: table.inviteCode });
    if (!isPrivate) io.to('lobby').emit('lobby:state', getLobbyState());
  });

  socket.on('table:join', ({ tableId, inviteCode, buyIn }) => {
    const u = socketToUser.get(socket.id);
    const freshUser = db.getUserById(u.userId);
    u.chips = freshUser.chips;

    let table = tables.get(tableId);
    if (!table) {
      // Try invite code lookup
      if (inviteCode) {
        for (const [, t] of tables) {
          if (t.inviteCode === inviteCode.toUpperCase()) { table = t; break; }
        }
      }
      if (!table) return socket.emit('error', 'Table not found');
    }
    if (table.isPrivate && table.inviteCode !== inviteCode?.toUpperCase()) {
      return socket.emit('error', 'Invalid invite code');
    }

    let added = false;
    if (table.gameType === 'blackjack') {
      added = BJ.addPlayer(table, { socketId: socket.id, userId: u.userId, username: u.username, chips: u.chips });
    } else if (table.gameType === 'poker') {
      if (u.chips < table.minBuy) return socket.emit('error', `Need at least $${table.minBuy} to join`);
      added = Poker.addPlayer(table, { socketId: socket.id, userId: u.userId, username: u.username, chips: u.chips });
      if (added) {
        const buyInAmt = table.players.find(p => p.socketId === socket.id)?.dbChipsDeducted || 0;
        db.adjustChips(u.userId, -buyInAmt);
        u.chips -= buyInAmt;
      }
    }

    if (!added) return socket.emit('error', 'Could not join table');

    clearInactivityTimer(table);
    u.tableId = table.id;
    socket.leave('lobby');
    socket.join(`table:${table.id}`);
    io.to(`table:${table.id}`).emit('table:state', getTableState(table, socket.id));
    io.to('lobby').emit('lobby:state', getLobbyState());
    io.to('lobby').emit('lobby:players', getOnlinePlayers());
  });

  socket.on('table:leave', () => leaveTable(socket));

  // ── Blackjack events ───────────────────────────────────────────────────────
  socket.on('bj:startBetting', () => {
    const u = socketToUser.get(socket.id);
    const table = tables.get(u?.tableId);
    if (!table || table.gameType !== 'blackjack') return;
    if (table.status !== 'waiting' && table.status !== 'resolving') return;
    BJ.resetForNextRound(table);
    io.to(`table:${table.id}`).emit('table:state', getTableState(table, socket.id));
  });

  socket.on('bj:bet', ({ amount }) => {
    const u = socketToUser.get(socket.id);
    const table = tables.get(u?.tableId);
    if (!table || table.gameType !== 'blackjack') return;
    if (BJ.placeBet(table, socket.id, parseInt(amount))) {
      io.to(`table:${table.id}`).emit('table:state', getTableState(table, socket.id));
      const allBet = table.players.filter(p => p.status !== 'waiting').length > 0 &&
        table.players.every(p => p.status === 'betting' || p.chips < table.minBet);
      if (allBet) startBlackjackRound(table);
    }
  });

  socket.on('bj:hit', () => {
    const u = socketToUser.get(socket.id);
    const table = tables.get(u?.tableId);
    if (!table || table.gameType !== 'blackjack') return;
    if (BJ.hit(table, socket.id)) broadcastBJState(table);
  });

  socket.on('bj:stand', () => {
    const u = socketToUser.get(socket.id);
    const table = tables.get(u?.tableId);
    if (!table || table.gameType !== 'blackjack') return;
    if (BJ.stand(table, socket.id)) broadcastBJState(table);
  });

  socket.on('bj:double', () => {
    const u = socketToUser.get(socket.id);
    const table = tables.get(u?.tableId);
    if (!table || table.gameType !== 'blackjack') return;
    if (BJ.doubleDown(table, socket.id)) broadcastBJState(table);
  });

  // ── Poker events ───────────────────────────────────────────────────────────
  socket.on('poker:startHand', () => {
    const u = socketToUser.get(socket.id);
    const table = tables.get(u?.tableId);
    if (!table || table.gameType !== 'poker') return;
    if (table.status !== 'waiting' && table.status !== 'showdown') return;
    Poker.resetForNextHand(table);
    const started = Poker.startHand(table);
    if (!started) return socket.emit('error', 'Need at least 2 players');
    broadcastPokerState(table);
  });

  socket.on('poker:action', ({ action, amount }) => {
    const u = socketToUser.get(socket.id);
    const table = tables.get(u?.tableId);
    if (!table || table.gameType !== 'poker') return;
    const result = Poker.playerAction(table, socket.id, action, parseInt(amount) || 0);
    if (!result.ok) return socket.emit('error', result.error);

    if (result.advanced?.done) {
      // Showdown — credit table chips back to DB (buy-in was already deducted on join)
      for (const p of table.players) {
        db.adjustChips(p.userId, p.chips);
        const freshUser = db.getUserById(p.userId);
        const su = [...socketToUser.values()].find(u => u.userId === p.userId);
        if (su) su.chips = freshUser.chips;
      }
      broadcastPokerState(table);
      io.to(`table:${table.id}`).emit('poker:showdown', result.advanced.winners);
    } else {
      broadcastPokerState(table);
    }
  });

  // ── Chat ───────────────────────────────────────────────────────────────────
  socket.on('chat:send', ({ message }) => {
    const u = socketToUser.get(socket.id);
    if (!u || !message?.trim()) return;
    const msg = { username: u.username, message: message.trim().slice(0, 200), ts: Date.now() };
    const room = u.tableId ? `table:${u.tableId}` : 'lobby';
    io.to(room).emit('chat:message', msg);
  });

  socket.on('disconnect', () => {
    leaveTable(socket);
    socketToUser.delete(socket.id);
    io.to('lobby').emit('lobby:players', getOnlinePlayers());
  });
});

// ── Helpers ─────────────────────────────────────────────────────────────────
function startBlackjackRound(table) {
  if (table.betTimer) { clearTimeout(table.betTimer); table.betTimer = null; }
  BJ.startRound(table);
  broadcastBJState(table);
}

function broadcastBJState(table) {
  if (table.status === 'resolving') {
    // Save chip changes to DB
    for (const p of table.players) {
      const delta = p.result === 'win' ? p.bet : p.result === 'blackjack' ? Math.floor(p.bet * 1.5) : p.result === 'lose' ? -p.bet : 0;
      if (delta !== 0) {
        db.adjustChips(p.userId, delta);
        db.recordTransaction(delta > 0 ? null : p.userId, delta > 0 ? p.userId : null, Math.abs(delta), delta > 0 ? 'game_win' : 'game_loss');
      }
      const su = socketToUser.get(p.socketId);
      if (su) su.chips = p.chips;
    }
  }
  for (const [sid] of io.sockets.sockets) {
    const u = socketToUser.get(sid);
    if (u?.tableId === table.id) {
      io.to(sid).emit('table:state', getTableState(table, sid));
    }
  }
}

function broadcastPokerState(table) {
  for (const [sid] of io.sockets.sockets) {
    const u = socketToUser.get(sid);
    if (u?.tableId === table.id) {
      io.to(sid).emit('table:state', getTableState(table, sid));
    }
  }
}

function getTableState(table, viewerSocketId) {
  if (table.gameType === 'blackjack') return BJ.publicState(table, viewerSocketId);
  if (table.gameType === 'poker') return Poker.publicState(table, viewerSocketId);
}

function getLobbyState() {
  const publicTables = [];
  for (const [, t] of tables) {
    if (!t.isPrivate) {
      publicTables.push({
        id: t.id,
        gameType: t.gameType,
        status: t.status,
        players: t.players.length,
        maxPlayers: t.gameType === 'blackjack' ? 6 : 8,
        minBet: t.minBet || t.bigBlind,
      });
    }
  }
  return { tables: publicTables };
}

function getOnlinePlayers() {
  const players = [];
  for (const [, u] of socketToUser) {
    players.push({ username: u.username, chips: u.chips, tableId: u.tableId });
  }
  return players;
}

function leaveTable(socket) {
  const u = socketToUser.get(socket.id);
  if (!u?.tableId) return;
  const table = tables.get(u.tableId);
  if (!table) { u.tableId = null; return; }

  if (table.gameType === 'poker') {
    const p = table.players.find(p => p.socketId === socket.id);
    if (p) {
      db.adjustChips(u.userId, p.chips);
      u.chips += p.chips;
    }
    Poker.removePlayer(table, socket.id);
  } else {
    BJ.removePlayer(table, socket.id);
  }

  socket.leave(`table:${table.id}`);
  u.tableId = null;
  socket.join('lobby');

  if (table.players.length === 0) {
    setInactivityTimer(table);
  } else {
    io.to(`table:${table.id}`).emit('table:state', getTableState(table, null));
  }
  io.to('lobby').emit('lobby:state', getLobbyState());
  io.to('lobby').emit('lobby:players', getOnlinePlayers());
}

function setInactivityTimer(table) {
  clearInactivityTimer(table);
  table.inactivityTimer = setTimeout(() => {
    tables.delete(table.id);
    io.to('lobby').emit('lobby:state', getLobbyState());
  }, INACTIVITY_MS);
}

function clearInactivityTimer(table) {
  if (table.inactivityTimer) { clearTimeout(table.inactivityTimer); table.inactivityTimer = null; }
}

server.listen(PORT, () => console.log(`Casino running at http://localhost:${PORT}`));
