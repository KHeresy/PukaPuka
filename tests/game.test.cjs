const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');

const source = readFileSync(join(__dirname, '..', 'game-engine.js'), 'utf8');
const context = vm.createContext({});
vm.runInContext(source, context);
const { createGame, moveDirections, legalMoves, move, drop, undo, positionKey, startOpening } = context.PukaGame;

function empty(rows = 4) {
  const game = createGame(rows);
  game.board = Array.from({ length: rows }, () => Array(4).fill(null));
  game.history = {};
  return game;
}

function destinations(game, row, col) {
  return Array.from(legalMoves(game, row, col), pair => Array.from(pair).join(','));
}

function gameState(game) {
  const { undoStack, ...state } = game;
  return JSON.stringify(state);
}

test('opening and both board sizes', () => {
  assert.equal(createGame(4).board.length, 4);
  assert.equal(createGame(3).board.length, 3);
  assert.equal(createGame().board.length, 3);
  assert.throws(() => createGame(5));
  assert.equal(createGame(3).board[1][0].type, 'leader');
  assert.equal(createGame().turn, 'left');
  const game = createGame(3);
  assert.deepEqual(JSON.parse(JSON.stringify(game.board)), [
    [{ side: 'left', type: 'whale' }, null, null, { side: 'right', type: 'dolphin' }],
    [{ side: 'left', type: 'leader' }, { side: 'left', type: 'turtle' }, { side: 'right', type: 'turtle' }, { side: 'right', type: 'leader' }],
    [{ side: 'left', type: 'dolphin' }, null, null, { side: 'right', type: 'whale' }]
  ]);
  assert.equal(game.history[positionKey(game)], 1);
  assert.equal(Object.keys(game.history).length, 1);
  assert.equal(game.undoStack.length, 0);
});

test('custom openings require exactly one leader per side and record the edited position', () => {
  const game = empty(3);
  assert.equal(startOpening(game), false);
  game.board[0][1] = { side: 'left', type: 'leader' };
  game.board[2][2] = { side: 'right', type: 'leader' };
  game.board[0][2] = { side: 'left', type: 'leader' };
  assert.equal(startOpening(game), false);
  game.board[0][2] = { side: 'left', type: 'whale' };
  game.turn = 'right';
  game.pending = 'right';
  game.reserves.left.push('turtle');
  assert.equal(startOpening(game), true);
  assert.equal(game.turn, 'left');
  assert.equal(game.pending, null);
  assert.equal(game.reserves.left[0], 'turtle');
  assert.equal(game.history[positionKey(game)], 1);
});

test('custom openings limit shared inventory across board and reserves', () => {
  for (const type of ['whale', 'dolphin', 'turtle']) {
    const game = empty(3);
    game.board[0][0] = { side: 'left', type: 'leader' };
    game.board[2][3] = { side: 'right', type: 'leader' };
    game.board[0][1] = { side: 'left', type };
    game.board[1][1] = { side: 'right', type };
    assert.equal(startOpening(game), true, type);
    game.board[1][1].side = 'left';
    assert.equal(startOpening(game), true, `two ${type} on one side`);
    game.reserves.left.push(type);
    assert.equal(startOpening(game), false, type);
    game.board[1][1] = null;
    assert.equal(startOpening(game), true, type);
    assert.equal(game.reserves.left[0], type);
    game.reserves.right.push(type);
    assert.equal(startOpening(game), false, type);
  }
  const game = empty(3);
  game.board[0][0] = { side: 'left', type: 'leader' };
  game.board[2][3] = { side: 'right', type: 'leader' };
  game.board[0][1] = { side: 'left', type: 'gold' };
  assert.equal(startOpening(game), false);
  game.board[0][1] = null;
  game.reserves.left.push('leader');
  assert.equal(startOpening(game), false);
});

test('piece movement directions match legal moves on an unobstructed board', () => {
  const expected = {
    leader: ['-1,-1', '-1,0', '-1,1', '0,-1', '0,1', '1,-1', '1,0', '1,1'],
    whale: ['-1,-1', '-1,1', '1,-1', '1,1'],
    dolphin: ['-1,0', '0,-1', '0,1', '1,0'],
    turtle: { left: ['0,1'], right: ['0,-1'] },
    gold: { left: ['-1,0', '-1,1', '0,-1', '0,1', '1,0', '1,1'], right: ['-1,-1', '-1,0', '0,-1', '0,1', '1,-1', '1,0'] }
  };
  for (const side of ['left', 'right']) for (const [type, directions] of Object.entries(expected)) {
    const game = empty(); game.turn = side;
    const piece = { side, type }; game.board[1][1] = piece;
    const actual = Array.from(moveDirections(piece), direction => Array.from(direction).join(','));
    assert.deepEqual(actual, Array.isArray(directions) ? directions : directions[side], `${side} ${type}`);
    assert.deepEqual(destinations(game, 1, 1), actual.map(direction => {
      const [dr, dc] = direction.split(',').map(Number);
      return `${1 + dr},${1 + dc}`;
    }));
  }
});

test('movement directions, bounds and friendly pieces', () => {
  const game = empty();
  const piece = { side: 'left', type: 'leader' };
  game.board[1][1] = piece;
  game.board[0][0] = { side: 'left', type: 'whale' };
  assert.equal(destinations(game, 1, 1).length, 7);
  piece.type = 'whale';
  assert.deepEqual(destinations(game, 1, 1).sort(), ['0,2', '2,0', '2,2']);
  piece.type = 'dolphin';
  assert.deepEqual(destinations(game, 1, 1).sort(), ['0,1', '1,0', '1,2', '2,1']);
  piece.type = 'turtle';
  assert.deepEqual(destinations(game, 1, 1), ['1,2']);
  piece.type = 'gold';
  assert.deepEqual(destinations(game, 1, 1).sort(), ['0,1', '0,2', '1,0', '1,2', '2,1', '2,2']);
  piece.side = 'right'; game.turn = 'right';
  assert.deepEqual(destinations(game, 1, 1).sort(), ['0,0', '0,1', '1,0', '1,2', '2,0', '2,1']);
  piece.type = 'turtle';
  assert.deepEqual(destinations(game, 1, 1), ['1,0']);
});

test('capture recruits a gold turtle as an ordinary turtle and drop does not promote', () => {
  const game = empty();
  game.board[1][1] = { side: 'left', type: 'dolphin' };
  game.board[1][2] = { side: 'right', type: 'gold' };
  assert.equal(move(game, 1, 1, 1, 2), true);
  assert.equal(game.reserves.left[0], 'turtle');
  assert.equal(drop(game, 0, 0, 3), false);
  game.turn = 'left';
  assert.equal(drop(game, 0, 0, 3), true);
  assert.equal(game.board[0][3].type, 'turtle');
  assert.equal(game.reserves.left.length, 0);
});

test('turtle promotes only on a move to its own goal', () => {
  for (const [side, start, end] of [['left', 2, 3], ['right', 1, 0]]) {
    const game = empty(); game.turn = side;
    game.board[1][start] = { side, type: 'turtle' };
    assert.equal(move(game, 1, start, 1, end), true);
    assert.equal(game.board[1][end].type, 'gold');
  }
});

test('capturing a leader wins immediately', () => {
  const game = empty();
  game.board[1][1] = { side: 'left', type: 'dolphin' };
  game.board[1][2] = { side: 'right', type: 'leader' };
  assert.equal(move(game, 1, 1, 1, 2), true);
  assert.equal(game.result.winner, 'left');
  assert.equal(game.result.reason, 'capture');
  assert.equal(move(game, 1, 2, 0, 2), false);
});

test('charge wins after an opponent action, but capture interrupts it', () => {
  const game = empty();
  game.board[1][2] = { side: 'left', type: 'leader' };
  game.board[0][3] = { side: 'right', type: 'dolphin' };
  assert.equal(move(game, 1, 2, 1, 3), true);
  assert.equal(game.pending, 'left');
  assert.equal(game.result, null);
  assert.equal(move(game, 0, 3, 0, 2), true);
  assert.equal(game.result.winner, 'left');
  assert.equal(game.result.reason, 'charge');

  const interrupted = empty();
  interrupted.board[1][2] = { side: 'left', type: 'leader' };
  interrupted.board[0][3] = { side: 'right', type: 'dolphin' };
  move(interrupted, 1, 2, 1, 3);
  move(interrupted, 0, 3, 1, 3);
  assert.equal(interrupted.result.winner, 'right');
  assert.equal(interrupted.result.reason, 'capture');
});

test('safe charges win immediately on both board sizes and can be undone', () => {
  for (const rows of [3, 4]) for (const side of ['left', 'right']) {
    const game = empty(rows);
    const enemy = side === 'left' ? 'right' : 'left';
    const goal = side === 'left' ? 3 : 0;
    const adjacent = side === 'left' ? 2 : 1;
    game.turn = side;
    game.board[0][adjacent] = { side, type: 'leader' };
    game.board[1][adjacent] = { side: enemy, type: 'turtle' };
    game.board[2][adjacent] = { side: enemy, type: 'gold' };
    game.reserves[enemy].push('dolphin');
    const before = gameState(game);
    assert.equal(move(game, 0, adjacent, 1, goal), true);
    assert.equal(game.result.winner, side);
    assert.equal(game.result.reason, 'charge-safe');
    assert.equal(drop(game, 0, 0, 0), false);
    assert.equal(undo(game), true);
    assert.equal(gameState(game), before);
  }
});

test('a charge remains pending whenever an enemy can capture the leader', () => {
  const attackers = [
    ['leader', 0, 'goal'], ['whale', 2, 'adjacent'],
    ['dolphin', 1, 'adjacent'], ['gold', 0, 'goal']
  ];
  for (const side of ['left', 'right']) for (const [type, row, column] of attackers) {
    const game = empty(3);
    const enemy = side === 'left' ? 'right' : 'left';
    const goal = side === 'left' ? 3 : 0;
    const adjacent = side === 'left' ? 2 : 1;
    const col = column === 'goal' ? goal : adjacent;
    game.turn = side;
    game.board[0][adjacent] = { side, type: 'leader' };
    game.board[row][col] = { side: enemy, type };
    assert.equal(move(game, 0, adjacent, 1, goal), true);
    assert.equal(game.result, null, `${side}: ${type}`);
    assert.equal(game.pending, side);
    assert.equal(move(game, row, col, 1, goal), true);
    assert.equal(game.result.winner, enemy);
    assert.equal(game.result.reason, 'capture');
  }
});

test('a threatened charge wins when the opponent drops instead of capturing', () => {
  const game = empty(3);
  game.board[1][2] = { side: 'left', type: 'leader' };
  game.board[0][3] = { side: 'right', type: 'dolphin' };
  game.reserves.right.push('whale');
  assert.equal(move(game, 1, 2, 1, 3), true);
  assert.equal(game.result, null);
  assert.equal(drop(game, 0, 2, 0), true);
  assert.equal(game.result.winner, 'left');
  assert.equal(game.result.reason, 'charge');
});

test('repetition takes precedence over an otherwise safe charge', () => {
  const game = empty(3);
  game.board[1][2] = { side: 'left', type: 'leader' };
  const probe = empty(3);
  probe.board[1][2] = { side: 'left', type: 'leader' };
  assert.equal(move(probe, 1, 2, 1, 3), true);
  game.history[positionKey(probe)] = 2;
  const before = gameState(game);
  assert.equal(move(game, 1, 2, 1, 3), true);
  assert.equal(game.result.reason, 'repetition');
  assert.equal(game.result.winner, null);
  assert.equal(undo(game), true);
  assert.equal(gameState(game), before);
});

test('capturing the enemy leader on the goal takes precedence over a charge', () => {
  const game = empty(3);
  game.board[1][2] = { side: 'left', type: 'leader' };
  game.board[1][3] = { side: 'right', type: 'leader' };
  assert.equal(move(game, 1, 2, 1, 3), true);
  assert.equal(game.result.winner, 'left');
  assert.equal(game.result.reason, 'capture');
});

test('repeated positions include turn, reserves and charge state', () => {
  const game = empty();
  game.board[0][0] = { side: 'left', type: 'dolphin' };
  game.board[3][3] = { side: 'right', type: 'dolphin' };
  const initial = positionKey(game);
  game.reserves.left.push('whale'); assert.notEqual(positionKey(game), initial); game.reserves.left.pop();
  game.turn = 'right'; assert.notEqual(positionKey(game), initial); game.turn = 'left';
  game.pending = 'left'; assert.notEqual(positionKey(game), initial); game.pending = null;
  game.history[initial] = 1;
  for (let i = 0; i < 2; i++) {
    assert.equal(move(game, 0, 0, 0, 1), true);
    assert.equal(move(game, 3, 3, 3, 2), true);
    assert.equal(move(game, 0, 1, 0, 0), true);
    assert.equal(move(game, 3, 2, 3, 3), true);
  }
  assert.equal(game.result.reason, 'repetition');
});

test('undo restores captures, promotions, drops and turn in reverse order', () => {
  const game = empty();
  game.board[1][2] = { side: 'left', type: 'turtle' };
  game.board[1][3] = { side: 'right', type: 'gold' };
  game.board[0][0] = { side: 'right', type: 'dolphin' };
  const states = [gameState(game)];
  assert.equal(move(game, 1, 2, 1, 3), true);
  assert.equal(game.board[1][3].type, 'gold');
  assert.equal(game.reserves.left[0], 'turtle');
  states.push(gameState(game));
  assert.equal(move(game, 0, 0, 0, 1), true);
  states.push(gameState(game));
  assert.equal(drop(game, 0, 2, 2), true);
  for (const state of states.reverse()) {
    assert.equal(undo(game), true);
    assert.equal(gameState(game), state);
  }
  assert.equal(undo(game), false);
  assert.equal(move(game, 1, 2, 0, 2), false);
  assert.equal(drop(game, 0, 0, 0), false);
  assert.equal(game.undoStack.length, 0);
});

test('undo restores the pending charge and reopens a finished game', () => {
  const game = empty();
  game.board[1][2] = { side: 'left', type: 'leader' };
  game.board[0][3] = { side: 'right', type: 'dolphin' };
  const initial = gameState(game);
  assert.equal(move(game, 1, 2, 1, 3), true);
  const pending = gameState(game);
  assert.equal(move(game, 0, 3, 0, 2), true);
  assert.equal(game.result.reason, 'charge');
  assert.equal(undo(game), true);
  assert.equal(gameState(game), pending);
  assert.equal(undo(game), true);
  assert.equal(gameState(game), initial);
});

test('undo restores repetition history and custom openings clear undo history', () => {
  const game = empty();
  game.board[0][0] = { side: 'left', type: 'dolphin' };
  game.board[3][3] = { side: 'right', type: 'dolphin' };
  game.board[1][1] = { side: 'left', type: 'leader' };
  game.board[2][2] = { side: 'right', type: 'leader' };
  game.history[positionKey(game)] = 1;
  for (let i = 0; i < 2; i++) {
    assert.equal(move(game, 0, 0, 0, 1), true);
    assert.equal(move(game, 3, 3, 3, 2), true);
    assert.equal(move(game, 0, 1, 0, 0), true);
    const beforeLast = gameState(game);
    assert.equal(move(game, 3, 2, 3, 3), true);
    if (i === 1) {
      assert.equal(game.result.reason, 'repetition');
      assert.equal(undo(game), true);
      assert.equal(gameState(game), beforeLast);
      assert.equal(move(game, 3, 2, 3, 3), true);
      assert.equal(game.result.reason, 'repetition');
    }
  }
  assert.equal(startOpening(game), true);
  assert.equal(game.undoStack.length, 0);
  assert.equal(undo(game), false);
});

test('undo reopens a game after capturing a leader', () => {
  const game = empty();
  game.board[1][1] = { side: 'left', type: 'dolphin' };
  game.board[1][2] = { side: 'right', type: 'leader' };
  const before = gameState(game);
  assert.equal(move(game, 1, 1, 1, 2), true);
  assert.equal(game.result.reason, 'capture');
  assert.equal(undo(game), true);
  assert.equal(gameState(game), before);
});
