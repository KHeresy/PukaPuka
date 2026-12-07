const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');

const context = vm.createContext({});
for (const file of ['game-engine.js', 'simulation-search.js']) {
  vm.runInContext(readFileSync(join(__dirname, '..', file), 'utf8'), context);
}
const gameEngine = context.PukaGame;
const search = context.PukaSearch;

function finish(game, depth, maxNodes) {
  const iterator = search.search(game, depth, maxNodes);
  let step;
  do { step = iterator.next(); } while (!step.done);
  return step.value;
}

function empty() {
  const game = gameEngine.createGame(3);
  game.board = Array.from({ length: 3 }, () => Array(4).fill(null));
  game.history = {};
  return game;
}

test('nonterminal evaluation scores pieces, advancement and reserves for both perspectives', () => {
  const game = empty();
  game.board[0][2] = { side: 'left', type: 'leader' };
  game.board[2][2] = { side: 'right', type: 'leader' };
  game.board[0][0] = { side: 'left', type: 'whale' };
  game.board[0][1] = { side: 'left', type: 'dolphin' };
  game.board[1][0] = { side: 'left', type: 'gold' };
  game.board[1][1] = { side: 'right', type: 'whale' };
  game.board[1][2] = { side: 'right', type: 'dolphin' };
  game.board[1][3] = { side: 'right', type: 'turtle' };
  assert.equal(search.evaluate(game, 'left'), 80);
  assert.equal(search.evaluate(game, 'right'), -80);
  game.board = Array.from({ length: 3 }, () => Array(4).fill(null));
  game.board[0][0] = { side: 'left', type: 'leader' };
  game.board[2][3] = { side: 'right', type: 'leader' };
  game.reserves.left = ['whale', 'whale', 'dolphin', 'dolphin', 'turtle', 'turtle'];
  assert.equal(search.evaluate(game, 'left'), 560);
  assert.equal(search.evaluate(game, 'right'), -560);
});

test('external leaf evaluation preserves search results, node limits and repetition', () => {
  for (const rows of [3, 4]) for (const limit of [20, 30000]) {
    const game = gameEngine.createGame(rows);
    const action = search.actions(game)[0];
    const child = structuredClone(game);
    assert.equal(gameEngine.move(child, action.fromRow, action.fromCol, action.row, action.col), true);
    game.history[gameEngine.positionKey(child)] = 2;
    const original = JSON.stringify(game);
    const iterator = search.search(game, 2, limit, { externalEvaluation: true });
    let step, score, count = 0;
    do {
      step = iterator.next(score);
      score = undefined;
      if (step.value?.status === 'evaluate') {
        count++;
        score = search.evaluate(step.value.game, step.value.perspective);
      }
    } while (!step.done);
    assert.ok(count > 0);
    assert.equal(JSON.stringify(step.value), JSON.stringify(finish(game, 2, limit)));
    assert.equal(JSON.stringify(game), original);
  }
});

test('scores every legal action at the same depth without mutating the real game', () => {
  for (const rows of [3, 4]) {
    const game = gameEngine.createGame(rows);
    const first = search.actions(game)[0];
    assert.equal(gameEngine.move(game, first.fromRow, first.fromCol, first.row, first.col), true);
    const before = JSON.stringify(game);
    const count = search.actions(game).length;
    const result = finish(game, 3);
    assert.equal(result.status, 'complete');
    assert.equal(result.depth, 3);
    assert.equal(result.scores.length, count);
    assert.ok(result.scores.every((item, index, list) => index === 0 || list[index - 1].score >= item.score));
    assert.equal(JSON.stringify(game), before);
  }
});

test('capture, promotion and identical reserves follow the engine rules', () => {
  const game = empty();
  game.board[1][0] = { side: 'left', type: 'leader' };
  game.board[1][1] = { side: 'right', type: 'leader' };
  game.reserves.left.push('whale', 'whale');
  const actions = search.actions(game);
  assert.equal(actions.filter(action => action.kind === 'drop').length, 10);
  const result = finish(game, 1);
  const capture = result.scores.find(item => item.action.fromRow === 1 && item.action.fromCol === 0 && item.action.row === 1 && item.action.col === 1);
  assert.equal(capture.score, 99999);
  assert.equal(result.scores[0].score, 99999);

  const promotion = empty();
  promotion.board[0][0] = { side: 'left', type: 'leader' };
  promotion.board[2][0] = { side: 'right', type: 'leader' };
  promotion.board[1][2] = { side: 'left', type: 'turtle' };
  const promoted = finish(promotion, 1).scores.find(item => item.action.fromRow === 1 && item.action.fromCol === 2);
  assert.equal(promoted.score, 110);
  assert.equal(promotion.board[1][2].type, 'turtle');
});

test('search uses existing repetition history and scores a third occurrence as a draw', () => {
  const game = gameEngine.createGame(3);
  const action = search.actions(game)[0];
  const child = JSON.parse(JSON.stringify(game));
  assert.equal(gameEngine.move(child, action.fromRow, action.fromCol, action.row, action.col), true);
  game.history[gameEngine.positionKey(child)] = 2;
  const before = JSON.stringify(game);
  const result = finish(game, 1);
  const entry = result.scores.find(item => JSON.stringify(item.action) === JSON.stringify(action));
  assert.equal(entry.score, 0);
  assert.equal(JSON.stringify(game), before);
});

test('alpha-beta root scores match an exhaustive minimax reference', () => {
  const weights = { whale: 100, dolphin: 110, turtle: 70, gold: 140 };
  function allActions(game) {
    const found = [];
    for (let r = 0; r < game.rows; r++) for (let c = 0; c < 4; c++) {
      if (game.board[r][c]?.side === game.turn) {
        for (const [row, col] of gameEngine.legalMoves(game, r, c)) found.push({ kind: 'move', fromRow: r, fromCol: c, row, col });
      }
    }
    const seen = new Set();
    game.reserves[game.turn].forEach((piece, index) => {
      if (seen.has(piece)) return;
      seen.add(piece);
      for (let row = 0; row < game.rows; row++) for (let col = 0; col < 4; col++) {
        if (!game.board[row][col]) found.push({ kind: 'drop', index, row, col });
      }
    });
    return found;
  }
  function apply(game, action) {
    return action.kind === 'move'
      ? gameEngine.move(game, action.fromRow, action.fromCol, action.row, action.col)
      : gameEngine.drop(game, action.index, action.row, action.col);
  }
  function evaluate(game, side) {
    let total = 0;
    for (const row of game.board) row.forEach((piece, col) => {
      if (piece) total += (piece.side === side ? 1 : -1) * (piece.type === 'leader' ? (piece.side === 'left' ? col : 3 - col) * 10 : weights[piece.type]);
    });
    for (const owner of ['left', 'right']) for (const type of game.reserves[owner]) total += (owner === side ? 1 : -1) * weights[type];
    return total;
  }
  function reference(game, remaining, ply, side) {
    if (game.result) return game.result.winner ? (game.result.winner === side ? 1 : -1) * (100000 - ply) : 0;
    if (!remaining) return evaluate(game, side);
    const actions = allActions(game);
    assert.ok(actions.length, 'reference position has legal actions');
    const scores = actions.map(action => {
      assert.equal(apply(game, action), true);
      const score = reference(game, remaining - 1, ply + 1, side);
      gameEngine.undo(game);
      return score;
    });
    return game.turn === side ? Math.max(...scores) : Math.min(...scores);
  }
  for (const rows of [3, 4]) {
    const game = gameEngine.createGame(rows);
    const result = finish(game, 3);
    assert.equal(result.status, 'complete');
    for (const { action, score } of result.scores) {
      const child = structuredClone(game);
      assert.equal(apply(child, action), true);
      assert.equal(score, reference(child, 2, 1, game.turn), JSON.stringify(action));
    }
  }
});

test('node limits retain only a complete iteration and no legal actions are explicit', () => {
  const game = gameEngine.createGame(3);
  const count = search.actions(game).length;
  const limited = finish(game, 3, count + 1);
  assert.equal(limited.status, 'limit');
  assert.equal(limited.depth, 1);
  assert.equal(limited.scores.length, count);
  const deepLimited = finish(game, 50, count + 1);
  assert.equal(deepLimited.status, 'limit');
  assert.equal(deepLimited.depth, 1);
  assert.equal(deepLimited.scores.length, count);
  const firstIteration = finish(game, 1, 1);
  assert.equal(firstIteration.status, 'limit');
  assert.equal(firstIteration.depth, 0);
  assert.equal(firstIteration.scores.length, 0);

  const stuck = empty();
  stuck.board = Array.from({ length: 3 }, () => Array.from({ length: 4 }, () => ({ side: 'left', type: 'turtle' })));
  stuck.board[0][3] = { side: 'left', type: 'leader' };
  stuck.board[2][0] = { side: 'right', type: 'leader' };
  assert.equal(finish(stuck, 2).status, 'no-moves');
  const blockedOpponent = empty();
  blockedOpponent.board[0][0] = { side: 'right', type: 'leader' };
  for (const [row, col] of [[0, 1], [1, 0], [1, 1]]) blockedOpponent.board[row][col] = { side: 'right', type: 'turtle' };
  blockedOpponent.board[2][3] = { side: 'left', type: 'leader' };
  const stopped = finish(blockedOpponent, 2);
  assert.equal(stopped.status, 'no-moves');
  assert.equal(stopped.depth, 1);
  assert.equal(stopped.scores.length, search.actions(blockedOpponent).length);
  assert.throws(() => finish(game, 0), /1 至 50/);
  assert.throws(() => finish(game, 51), /1 至 50/);
  assert.throws(() => finish(game, 1.5), /1 至 50/);
  for (const invalid of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, NaN]) {
    assert.throws(() => finish(game, 1, invalid), /節點上限/);
  }
  assert.equal(finish(game, 1, Number.MAX_SAFE_INTEGER).status, 'complete');
});

test('search accepts and completes a 50-ply request', () => {
  const game = empty();
  game.board = Array.from({ length: 3 }, () => Array.from({ length: 4 }, () => ({ side: 'left', type: 'turtle' })));
  game.board[0][0] = { side: 'left', type: 'leader' };
  game.board[2][3] = { side: 'right', type: 'leader' };
  const result = finish(game, 50);
  assert.equal(result.status, 'complete');
  assert.equal(result.depth, 50);
  assert.equal(result.scores.length, 1);
  assert.equal(result.scores[0].score, 99999);
});
