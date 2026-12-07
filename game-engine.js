
    (() => {
      const other = side => side === 'left' ? 'right' : 'left';
      const goal = side => side === 'left' ? 3 : 0;
      function createGame(rows = 3) {
        if (rows !== 3 && rows !== 4) throw new Error('棋盤只能是 4 × 3 或 4 × 4');
        const leftTypes = rows === 4 ? ['whale', 'leader', 'dolphin', 'turtle'] : ['whale', 'leader', 'dolphin'];
        const rightTypes = rows === 4 ? leftTypes : ['dolphin', 'leader', 'whale'];
        const board = Array.from({ length: rows }, (_, row) => [
          { side: 'left', type: leftTypes[row] }, null, null, { side: 'right', type: rightTypes[row] }
        ]);
        if (rows === 3) {
          board[1][1] = { side: 'left', type: 'turtle' };
          board[1][2] = { side: 'right', type: 'turtle' };
        }
        const game = { rows, board, reserves: { left: [], right: [] }, turn: 'left', pending: null, result: null, history: {}, undoStack: [] };
        game.history[positionKey(game)] = 1;
        return game;
      }
      function startOpening(game) {
        const leaders = { left: 0, right: 0 };
        const counts = { whale: 0, dolphin: 0, turtle: 0 };
        for (const row of game.board) for (const piece of row) {
          if (!piece) continue;
          if (!(piece.side in leaders)) return false;
          if (piece.type === 'leader') leaders[piece.side]++;
          else if (Object.hasOwn(counts, piece.type)) counts[piece.type]++;
          else return false;
        }
        for (const side of ['left', 'right']) for (const type of game.reserves[side]) {
          if (!Object.hasOwn(counts, type)) return false;
          counts[type]++;
        }
        if (Object.values(counts).some(count => count > 2)) return false;
        if (leaders.left !== 1 || leaders.right !== 1) return false;
        game.turn = 'left';
        game.pending = null;
        game.result = null;
        game.history = { [positionKey(game)]: 1 };
        game.undoStack = [];
        return true;
      }
      function saveUndo(game) {
        game.undoStack.push({
          board: game.board.map(row => row.map(piece => piece ? { ...piece } : null)),
          reserves: { left: [...game.reserves.left], right: [...game.reserves.right] },
          turn: game.turn, pending: game.pending, result: game.result, history: { ...game.history }
        });
      }
      function undo(game) {
        const previous = game.undoStack.pop();
        if (!previous) return false;
        Object.assign(game, previous);
        return true;
      }
      function positionKey(game) {
        const board = game.board.map(row => row.map(piece => piece ? `${piece.side}:${piece.type}` : '-'));
        return JSON.stringify([board, [...game.reserves.left].sort(), [...game.reserves.right].sort(), game.turn, game.pending]);
      }
      function moveDirections(piece) {
        const forward = piece.side === 'left' ? 1 : -1;
        const directions = [];
        for (let dr = -1; dr <= 1; dr++) for (let dc = -1; dc <= 1; dc++) {
          if (!dr && !dc) continue;
          const allowed = piece.type === 'leader' ||
            (piece.type === 'whale' && dr !== 0 && dc !== 0) ||
            (piece.type === 'dolphin' && Math.abs(dr) + Math.abs(dc) === 1) ||
            (piece.type === 'turtle' && dr === 0 && dc === forward) ||
            (piece.type === 'gold' && !(dr !== 0 && dc === -forward));
          if (allowed) directions.push([dr, dc]);
        }
        return directions;
      }
      function legalMoves(game, row, col) {
        const piece = game.board[row]?.[col];
        if (game.result || !piece || piece.side !== game.turn) return [];
        const moves = [];
        for (const [dr, dc] of moveDirections(piece)) {
          const r = row + dr, c = col + dc;
          if (r >= 0 && r < game.rows && c >= 0 && c < 4 && game.board[r][c]?.side !== piece.side) moves.push([r, c]);
        }
        return moves;
      }
      function finishTurn(game, actor, action) {
        if (!game.result && game.pending && game.pending !== actor) {
          game.result = { winner: game.pending, reason: 'charge' };
        }
        const reachedGoal = !game.result && action.type === 'move' && action.piece.type === 'leader' && action.col === goal(actor);
        if (reachedGoal) game.pending = actor;
        game.turn = other(actor);
        if (!game.result) {
          const key = positionKey(game);
          game.history[key] = (game.history[key] || 0) + 1;
          if (game.history[key] >= 3) game.result = { winner: null, reason: 'repetition' };
        }
        if (!game.result && reachedGoal) {
          const threatened = game.board.some((boardRow, row) => boardRow.some((piece, col) =>
            piece?.side === game.turn && legalMoves(game, row, col).some(([r, c]) => r === action.row && c === action.col)
          ));
          if (!threatened) game.result = { winner: actor, reason: 'charge-safe' };
        }
      }
      function move(game, fromRow, fromCol, row, col) {
        if (!legalMoves(game, fromRow, fromCol).some(([r, c]) => r === row && c === col)) return false;
        saveUndo(game);
        const piece = game.board[fromRow][fromCol], target = game.board[row][col], actor = game.turn;
        if (target) {
          if (target.type === 'leader') game.result = { winner: actor, reason: 'capture' };
          else game.reserves[actor].push(target.type === 'gold' ? 'turtle' : target.type);
        }
        game.board[fromRow][fromCol] = null;
        game.board[row][col] = piece;
        if (piece.type === 'turtle' && col === goal(actor)) piece.type = 'gold';
        finishTurn(game, actor, { type: 'move', piece, row, col });
        return true;
      }
      function drop(game, index, row, col) {
        if (game.result || !Number.isInteger(index) || index < 0 || index >= game.reserves[game.turn].length || !Number.isInteger(row) || !Number.isInteger(col) || row < 0 || row >= game.rows || col < 0 || col >= 4 || game.board[row][col]) return false;
        saveUndo(game);
        const actor = game.turn;
        const [type] = game.reserves[actor].splice(index, 1);
        game.board[row][col] = { side: actor, type };
        finishTurn(game, actor, { type: 'drop' });
        return true;
      }
      globalThis.PukaGame = { createGame, moveDirections, legalMoves, move, drop, undo, positionKey, startOpening };
    })();
  