const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');

const context = vm.createContext({ Uint32Array, Uint8Array, DataView });
for (const file of ['game-engine.js', 'position-codec.js']) vm.runInContext(readFileSync(join(__dirname, '..', file), 'utf8'), context);
const engine = context.PukaGame;
const codec = context.PukaPosition;

function snapshot(game) {
  return JSON.stringify([game.rows, game.board, [...game.reserves.left].sort(), [...game.reserves.right].sort(), game.turn, game.pending, game.result]);
}

function roundTrip(game, editing = false) {
  const before = JSON.stringify(game);
  const words = codec.encodePosition(game, { editing });
  assert.equal(words.byteLength, 16);
  const text = codec.toText(game, { editing });
  assert.match(text, /^PUKA1-[0-9a-f]{32}$/);
  for (const decoded of [codec.decodePosition(words), codec.fromBytes(codec.toBytes(words)), codec.fromText(text)]) {
    assert.equal(snapshot(decoded.game), snapshot(game));
    assert.equal(decoded.editing, editing);
    assert.equal(decoded.game.undoStack.length, 0);
    assert.equal(codec.toText(decoded.game, { editing }), text);
    assert.equal(JSON.stringify(decoded.game.history), editing ? '{}' : JSON.stringify({ [engine.positionKey(game)]: 1 }));
  }
  assert.equal(JSON.stringify(game), before, 'Encoding does not mutate the source or history');
}

function custom(rows = 3) {
  const game = engine.createGame(rows);
  game.board.forEach(row => row.fill(null));
  game.board[0][0] = { side: 'left', type: 'leader' };
  game.board[rows - 1][3] = { side: 'right', type: 'leader' };
  game.history = { [engine.positionKey(game)]: 1 };
  return game;
}

test('fixed word layout and little-endian text for both default sizes', () => {
  const game = engine.createGame(3);
  assert.deepEqual(Array.from(codec.encodePosition(game)), [0x69418002, 0x7003, 0, 1]);
  assert.equal(codec.toText(game), 'PUKA1-02804169037000000000000001000000');
  assert.deepEqual(Array.from(codec.encodePosition(engine.createGame(4))), [0x60017002, 0x90048003, 0x8000, 1]);
  roundTrip(game);
  roundTrip(engine.createGame(4));
  const bytes = codec.toBytes(codec.encodePosition(game));
  const offsetBytes = new Uint8Array(24);
  offsetBytes.set(bytes, 4);
  assert.equal(snapshot(codec.fromBytes(offsetBytes.subarray(4, 20)).game), snapshot(game));
  assert.equal(snapshot(codec.fromText(`  ${codec.toText(game).toLowerCase().slice(0, 12)}\n${codec.toText(game).toLowerCase().slice(12)}  `).game), snapshot(game));
});

test('all piece codes, turn and reserve counts round-trip canonically', () => {
  for (const side of ['left', 'right']) for (const type of ['whale', 'dolphin', 'turtle', 'gold']) {
    const game = custom(4);
    game.board[1][1] = { side, type };
    game.turn = side;
    roundTrip(game);
  }
  const game = custom();
  game.reserves.left = ['turtle', 'whale', 'dolphin', 'whale'];
  game.reserves.right = ['dolphin', 'turtle'];
  roundTrip(game);
  const text = codec.toText(game);
  game.reserves.left.reverse();
  assert.equal(codec.toText(game), text, 'Same-kind reserves have no identity or order');
});

test('promotion, recruitment and drops preserve the position', () => {
  const game = custom();
  game.board[1][2] = { side: 'left', type: 'turtle' };
  game.board[2][1] = { side: 'right', type: 'turtle' };
  assert.equal(engine.move(game, 1, 2, 1, 3), true);
  roundTrip(game);
  assert.equal(engine.move(game, 2, 1, 2, 0), true);
  roundTrip(game);
  assert.equal(engine.move(game, 1, 3, 2, 3), true);
  roundTrip(game);
  assert.equal(game.result.reason, 'capture');

  const recruited = custom();
  recruited.board[1][1] = { side: 'left', type: 'dolphin' };
  recruited.board[1][2] = { side: 'right', type: 'gold' };
  assert.equal(engine.move(recruited, 1, 1, 1, 2), true);
  assert.equal(recruited.reserves.left[0], 'turtle');
  roundTrip(recruited);
  assert.equal(engine.move(recruited, 2, 3, 2, 2), true);
  assert.equal(engine.drop(recruited, 0, 0, 3), true);
  assert.equal(recruited.board[0][3].type, 'turtle');
  roundTrip(recruited);
});

test('pending charges, terminal charges, captures and repetition round-trip', () => {
  for (const side of ['left', 'right']) {
    const enemy = side === 'left' ? 'right' : 'left';
    const goal = side === 'left' ? 3 : 0;
    const adjacent = side === 'left' ? 2 : 1;
    const game = custom();
    game.board.forEach(row => row.fill(null));
    game.board[1][adjacent] = { side, type: 'leader' };
    game.board[2][adjacent] = { side: enemy, type: 'leader' };
    game.reserves[enemy].push('whale');
    game.turn = side;
    assert.equal(engine.move(game, 1, adjacent, 1, goal), true);
    assert.equal(game.pending, side);
    assert.equal(game.result, null);
    roundTrip(game);
    const captured = codec.fromText(codec.toText(game)).game;
    assert.equal(engine.move(captured, 2, adjacent, 1, goal), true);
    assert.equal(captured.result.reason, 'capture');
    roundTrip(captured);
    assert.equal(engine.drop(game, 0, 0, adjacent), true);
    assert.equal(game.result.reason, 'charge');
    roundTrip(game);

    const safe = custom();
    safe.board.forEach(row => row.fill(null));
    safe.board[0][adjacent] = { side, type: 'leader' };
    safe.board[2][adjacent] = { side: enemy, type: 'leader' };
    safe.turn = side;
    assert.equal(engine.move(safe, 0, adjacent, 0, goal), true);
    assert.equal(safe.result.reason, 'charge-safe');
    roundTrip(safe);
  }
  const repeated = custom();
  for (let i = 0; i < 2; i++) {
    for (const action of [[0, 0, 0, 1], [2, 3, 2, 2], [0, 1, 0, 0], [2, 2, 2, 3]]) assert.equal(engine.move(repeated, ...action), true);
  }
  assert.equal(repeated.result.reason, 'repetition');
  roundTrip(repeated);
});

test('partial openings round-trip and conversion clears metadata without mutation', () => {
  const opening = custom();
  opening.board.forEach(row => row.fill(null));
  roundTrip(opening, true);
  assert.throws(() => codec.toText(opening), codec.PositionError);
  const game = custom();
  game.turn = 'right';
  const before = JSON.stringify(game);
  const converted = codec.asOpening(game);
  assert.equal(converted.editing, true);
  assert.equal(converted.game.turn, 'left');
  assert.equal(converted.game.pending, null);
  assert.equal(converted.game.result, null);
  assert.equal(JSON.stringify(game), before);
  roundTrip(converted.game, true);
  assert.equal(engine.startOpening(converted.game), true);
  roundTrip(converted.game);
  game.board[1][1] = { side: 'left', type: 'gold' };
  assert.throws(() => codec.asOpening(game), /不支援金烏龜/);
});

test('reject malformed text, versions, reserved bits, piece and state encodings', () => {
  for (const text of ['', 'PUKA2-' + '0'.repeat(32), 'PUKA1-' + '0'.repeat(31), 'PUKA1-' + 'g'.repeat(32), '<script>alert(1)</script>', null]) {
    assert.throws(() => codec.fromText(text), codec.PositionError);
  }
  for (const [word, clear, set] of [
    [0, 15, 11], [1, 0, 1 << 16], [2, 0, 1 << 16], [3, 0, 1 << 14],
    [3, 255, 2], [2, 3, 3], [2, 3 << 13, 3 << 13], [3, 7 << 11, 7 << 11],
    [3, 0, 1 << 9], [3, 0, (3 << 9) | (1 << 11)], [2, 0, 1 << 13]
  ]) {
    const words = codec.encodePosition(custom());
    words[word] = (words[word] & ~clear) | set;
    assert.throws(() => codec.decodePosition(words), codec.PositionError, `${word}: ${set}`);
  }
  assert.throws(() => codec.decodePosition(new Uint32Array(3)), codec.PositionError);
  assert.throws(() => codec.decodePosition([0, 0, 0, 1]), codec.PositionError);
  assert.throws(() => codec.fromBytes(new Uint8Array(15)), codec.PositionError);
  const game = custom();
  game.reserves.left = ['whale', 'whale'];
  game.reserves.right = ['whale'];
  assert.throws(() => codec.encodePosition(game), /共用各兩枚/);
  game.reserves.left = ['gold'];
  game.reserves.right = [];
  assert.throws(() => codec.encodePosition(game), /夥伴區只能/);
});

test('seeded legal games round-trip every position and undo', () => {
  let seed = 12345;
  function next(max) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed % max;
  }
  for (const rows of [3, 4]) for (let run = 0; run < 12; run++) {
    const game = engine.createGame(rows);
    for (let ply = 0; ply < 80 && !game.result; ply++) {
      roundTrip(game);
      const actions = [];
      game.board.forEach((row, r) => row.forEach((_, c) => {
        for (const [toRow, toCol] of engine.legalMoves(game, r, c)) actions.push(() => engine.move(game, r, c, toRow, toCol));
      }));
      game.reserves[game.turn].forEach((_, index) => game.board.forEach((row, r) => row.forEach((piece, c) => {
        if (!piece) actions.push(() => engine.drop(game, index, r, c));
      })));
      if (!actions.length) break;
      assert.equal(actions[next(actions.length)](), true);
    }
    roundTrip(game);
    while (engine.undo(game)) roundTrip(game);
  }
});