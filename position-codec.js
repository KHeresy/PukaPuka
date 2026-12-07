(() => {
  const sides = ['left', 'right'];
  const types = ['leader', 'whale', 'dolphin', 'turtle', 'gold'];
  const reserveTypes = ['whale', 'dolphin', 'turtle'];
  const reasons = [null, 'capture', 'charge', 'charge-safe', 'repetition'];

  class PositionError extends Error {}

  function requireValid(condition, message) {
    if (!condition) throw new PositionError(message);
  }

  function validate(game, editing) {
    requireValid(game && (game.rows === 3 || game.rows === 4), '棋盤只能是 4 × 3 或 4 × 4。');
    requireValid(Array.isArray(game.board) && game.board.length === game.rows && game.board.every(row => Array.isArray(row) && row.length === 4), '棋盤資料尺寸不正確。');
    requireValid(sides.includes(game.turn) && (game.pending === null || sides.includes(game.pending)), '行動方或衝鋒狀態不正確。');
    const leaders = { left: 0, right: 0 };
    const counts = { whale: 0, dolphin: 0, turtle: 0 };
    for (const row of game.board) for (const piece of row) {
      if (piece === null) continue;
      requireValid(piece && sides.includes(piece.side) && types.includes(piece.type), '棋子種類或所屬方不正確。');
      requireValid(!editing || piece.type !== 'gold', '開局設定不支援金烏龜；請直接載入局面，或先改成普通烏龜。');
      if (piece.type === 'leader') leaders[piece.side]++;
      else counts[piece.type === 'gold' ? 'turtle' : piece.type]++;
    }
    for (const side of sides) {
      requireValid(Array.isArray(game.reserves?.[side]), '夥伴區資料不正確。');
      for (const type of game.reserves[side]) {
        requireValid(reserveTypes.includes(type), '夥伴區只能包含鯨魚、海豚或普通烏龜。');
        counts[type]++;
      }
      requireValid(leaders[side] <= 1, '每方最多只能有一名隊長。');
    }
    requireValid(Object.values(counts).every(count => count <= 2), '棋盤與雙方夥伴區共用各兩枚鯨魚、海豚及烏龜（金烏龜也計入）。');
    if (editing) {
      requireValid(game.turn === 'left' && game.pending === null && game.result === null, '開局設定必須是左方先手，且沒有衝鋒或勝負狀態。');
      return;
    }
    const result = game.result;
    requireValid(result === null || (result && reasons.slice(1).includes(result.reason) && (result.reason === 'repetition' ? result.winner === null : sides.includes(result.winner))), '勝負結果與原因不正確。');
    for (const side of sides) {
      const captured = result?.reason === 'capture' && result.winner !== side;
      requireValid(leaders[side] === (captured ? 0 : 1), captured ? '隊長落水局面不可仍有敗方隊長。' : '對局局面必須各有一名隊長。');
    }
    if (result?.reason === 'capture') {
      requireValid(result.winner !== game.turn, '隊長落水局面的行動方不正確。');
      return;
    }
    if (game.pending) {
      const goal = game.pending === 'left' ? 3 : 0;
      requireValid(game.board.some(row => row[goal]?.side === game.pending && row[goal].type === 'leader'), '衝鋒方隊長必須位於敵方底線。');
      requireValid(result?.reason === 'charge' ? game.pending === game.turn : game.pending !== game.turn, '衝鋒狀態與行動方不一致。');
    }
    if (result?.reason === 'charge' || result?.reason === 'charge-safe') {
      requireValid(game.pending === result.winner, '衝鋒勝方必須與衝鋒狀態一致。');
    }
  }

  function encodePosition(game, { editing = false } = {}) {
    requireValid(typeof editing === 'boolean', '開局設定標記不正確。');
    validate(game, editing);
    const words = new Uint32Array(4);
    game.board.forEach((row, r) => row.forEach((piece, c) => {
      if (!piece) return;
      const index = r * 4 + c;
      const code = types.indexOf(piece.type) + 1 + sides.indexOf(piece.side) * 5;
      words[index >>> 3] |= code << ((index & 7) * 4);
    }));
    sides.forEach((side, s) => reserveTypes.forEach((type, t) => {
      const count = game.reserves[side].filter(piece => piece === type).length;
      words[2] |= count << ((s * 3 + t) * 2);
    }));
    words[2] |= sides.indexOf(game.turn) << 12;
    words[2] |= (game.pending === null ? 0 : sides.indexOf(game.pending) + 1) << 13;
    words[2] |= (game.rows - 3) << 15;
    const winner = game.result === null ? 0 : game.result.winner === null ? 3 : sides.indexOf(game.result.winner) + 1;
    words[3] = 1 | (Number(editing) << 8) | (winner << 9) | (reasons.indexOf(game.result?.reason ?? null) << 11);
    return words;
  }

  function decodePosition(words) {
    requireValid(words instanceof Uint32Array && words.length === 4, '局面必須是四個 u32（16 bytes）。');
    requireValid((words[2] & 0xffff0000) === 0 && (words[3] & 0xffffc000) === 0, '保留位元必須為零。');
    requireValid((words[3] & 255) === 1, '不支援此局面格式版本。');
    const game = PukaGame.createGame(3 + ((words[2] >>> 15) & 1));
    for (let index = 0; index < 16; index++) {
      const code = (words[index >>> 3] >>> ((index & 7) * 4)) & 15;
      requireValid(code <= 10, '局面含有非法棋子編碼。');
      if (index >= game.rows * 4) {
        requireValid(code === 0, '4 × 3 棋盤的未使用格必須為零。');
        continue;
      }
      game.board[index >>> 2][index & 3] = code === 0 ? null : { side: sides[Math.floor((code - 1) / 5)], type: types[(code - 1) % 5] };
    }
    sides.forEach((side, s) => reserveTypes.forEach((type, t) => {
      const count = (words[2] >>> ((s * 3 + t) * 2)) & 3;
      requireValid(count <= 2, '單種夥伴數量不可超過兩枚。');
      for (let i = 0; i < count; i++) game.reserves[side].push(type);
    }));
    game.turn = sides[(words[2] >>> 12) & 1];
    const pending = (words[2] >>> 13) & 3;
    requireValid(pending <= 2, '衝鋒狀態編碼不正確。');
    game.pending = pending === 0 ? null : sides[pending - 1];
    const winner = (words[3] >>> 9) & 3;
    const reason = (words[3] >>> 11) & 7;
    requireValid(reason < reasons.length && (winner === 0 ? reason === 0 : reason > 0), '勝負結果編碼不正確。');
    game.result = winner === 0 ? null : { winner: winner === 3 ? null : sides[winner - 1], reason: reasons[reason] };
    const editing = Boolean((words[3] >>> 8) & 1);
    validate(game, editing);
    game.history = editing ? {} : { [PukaGame.positionKey(game)]: 1 };
    return { game, editing };
  }

  function toBytes(words) {
    requireValid(words instanceof Uint32Array && words.length === 4, '局面必須是四個 u32（16 bytes）。');
    const bytes = new Uint8Array(16);
    const view = new DataView(bytes.buffer);
    words.forEach((word, index) => view.setUint32(index * 4, word, true));
    return bytes;
  }

  function fromBytes(bytes) {
    requireValid(bytes instanceof Uint8Array && bytes.byteLength === 16, '局面 binary data 必須是 16 bytes。');
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const words = new Uint32Array(4);
    words.forEach((_, index) => { words[index] = view.getUint32(index * 4, true); });
    return decodePosition(words);
  }

  function toText(game, options) {
    return 'PUKA1-' + Array.from(toBytes(encodePosition(game, options)), byte => byte.toString(16).padStart(2, '0')).join('');
  }

  function fromText(text) {
    requireValid(typeof text === 'string', '請貼上局面編碼。');
    const match = /^PUKA1-([0-9a-f]{32})$/i.exec(text.replace(/\s/g, ''));
    requireValid(match, '請貼上 PUKA1- 加上 32 個十六進位字元的局面編碼（可含空白或換行）。');
    return fromBytes(Uint8Array.from(match[1].match(/../g), byte => parseInt(byte, 16)));
  }

  function asOpening(game) {
    const opening = { ...game, turn: 'left', pending: null, result: null };
    return decodePosition(encodePosition(opening, { editing: true }));
  }

  globalThis.PukaPosition = { PositionError, encodePosition, decodePosition, toBytes, fromBytes, toText, fromText, asOpening };
})();