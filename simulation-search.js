(() => {
  const values = { whale: 100, dolphin: 110, turtle: 70, gold: 140 };
  const winScore = 100000;

  function actions(game) {
    if (game.result) return [];
    const moves = [];
    game.board.forEach((row, r) => row.forEach((piece, c) => {
      if (piece?.side !== game.turn) return;
      for (const [toRow, toCol] of PukaGame.legalMoves(game, r, c)) {
        moves.push({ kind: 'move', piece: piece.type, fromRow: r, fromCol: c, row: toRow, col: toCol });
      }
    }));
    const seen = new Set();
    game.reserves[game.turn].forEach((piece, index) => {
      if (seen.has(piece)) return;
      seen.add(piece);
      game.board.forEach((row, r) => row.forEach((cell, c) => {
        if (!cell) moves.push({ kind: 'drop', piece, index, row: r, col: c });
      }));
    });
    return moves;
  }

  function apply(game, action) {
    const valid = action.kind === 'move'
      ? PukaGame.move(game, action.fromRow, action.fromCol, action.row, action.col)
      : PukaGame.drop(game, action.index, action.row, action.col);
    if (!valid) throw new Error('模擬棋步與遊戲規則不一致。');
  }

  function evaluate(game, perspective) {
    let score = 0;
    for (const row of game.board) for (let col = 0; col < row.length; col++) {
      const piece = row[col];
      if (!piece) continue;
      const sign = piece.side === perspective ? 1 : -1;
      score += sign * (piece.type === 'leader' ? (piece.side === 'left' ? col : 3 - col) * 10 : values[piece.type]);
    }
    for (const side of ['left', 'right']) for (const piece of game.reserves[side]) {
      score += (side === perspective ? 1 : -1) * values[piece];
    }
    return score;
  }

  class SearchStopped extends Error {
    constructor(reason) { super(reason); this.reason = reason; }
  }

  function* search(source, depth, maxNodes = 30000, { externalEvaluation = false } = {}) {
    if (!Number.isInteger(depth) || depth < 1 || depth > 50) throw new RangeError('模擬步數必須為 1 至 50。');
    if (!Number.isSafeInteger(maxNodes) || maxNodes < 1) throw new RangeError('搜尋節點上限必須是安全的正整數。');
    const game = {
      rows: source.rows, board: source.board.map(row => row.map(piece => piece && { ...piece })),
      reserves: { left: [...source.reserves.left], right: [...source.reserves.right] },
      turn: source.turn, pending: source.pending, result: source.result && { ...source.result },
      history: { ...source.history }, undoStack: []
    };
    const perspective = game.turn;
    let nodes = 0, completed = { depth: 0, scores: [] };
    if (game.result) return { status: 'finished', nodes, ...completed };
    const rootActions = actions(game);
    if (!rootActions.length) return { status: 'no-moves', nodes, ...completed };

    function* visit(remaining, ply, alpha, beta) {
      if (nodes >= maxNodes) throw new SearchStopped('limit');
      nodes++;
      yield;
      if (game.result) {
        if (!game.result.winner) return 0;
        return (game.result.winner === perspective ? 1 : -1) * (winScore - ply);
      }
      if (!remaining) {
        if (externalEvaluation) return yield { status: 'evaluate', game, perspective };
        return evaluate(game, perspective);
      }
      const next = actions(game);
      if (!next.length) throw new SearchStopped('no-moves');
      const maximizing = game.turn === perspective;
      let best = maximizing ? -Infinity : Infinity;
      for (const action of next) {
        apply(game, action);
        let score;
        try { score = yield* visit(remaining - 1, ply + 1, alpha, beta); }
        finally { PukaGame.undo(game); }
        if (maximizing) { best = Math.max(best, score); alpha = Math.max(alpha, best); }
        else { best = Math.min(best, score); beta = Math.min(beta, best); }
        if (beta <= alpha) break;
      }
      return best;
    }

    try {
      for (let currentDepth = 1; currentDepth <= depth; currentDepth++) {
        const scores = [];
        for (const action of rootActions) {
          apply(game, action);
          let score;
          try { score = yield* visit(currentDepth - 1, 1, -Infinity, Infinity); }
          finally { PukaGame.undo(game); }
          scores.push({ action, score });
        }
        scores.sort((a, b) => b.score - a.score);
        completed = { depth: currentDepth, scores };
        yield { status: 'progress', nodes, ...completed };
      }
    } catch (error) {
      if (!(error instanceof SearchStopped)) throw error;
      return { status: error.reason, nodes, ...completed };
    }
    return { status: 'complete', nodes, ...completed };
  }

  globalThis.PukaSearch = { actions, evaluate, search };
})();