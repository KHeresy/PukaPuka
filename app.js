
    (() => {
      const names = { leader: '隊長', whale: '鯨魚', dolphin: '海豚', turtle: '烏龜', gold: '金烏龜' };
      const symbols = { leader: '♛', whale: '🐋', dolphin: '🐬', turtle: '🐢', gold: '🐢' };
      const sides = { left: '左方', right: '右方' };
      const directionMarks = {
        '-1,-1': ['左上', 'M 4 16 L 16 4'], '-1,0': ['上', 'M 40 4 L 60 4'], '-1,1': ['右上', 'M 84 4 L 96 16'],
        '0,-1': ['左', 'M 4 40 L 4 60'], '0,1': ['右', 'M 96 40 L 96 60'],
        '1,-1': ['左下', 'M 4 84 L 16 96'], '1,0': ['下', 'M 40 96 L 60 96'], '1,1': ['右下', 'M 84 96 L 96 84']
      };
      const board = document.getElementById('board');
      const resultOverlay = document.getElementById('result-overlay');
      const resultTitle = document.getElementById('result-title');
      const resultReason = document.getElementById('result-reason');
      const status = document.getElementById('status');
      const hint = document.getElementById('hint');
      const size = document.getElementById('size');
      const undoButton = document.getElementById('undo');
      const setupTools = document.getElementById('setup-tools');
      const setupPositionInput = document.getElementById('setup-position-input');
      const setupPositionError = document.getElementById('setup-position-error');
      const eraseCell = document.getElementById('erase-cell');
      const newGameDialog = document.getElementById('new-game-dialog');
      const positionPanel = document.getElementById('position-panel');
      const currentPosition = document.getElementById('current-position');
      const positionInput = document.getElementById('position-input');
      const positionError = document.getElementById('position-error');
      const positionMessage = document.getElementById('position-message');
      const presetCategory = document.getElementById('preset-category');
      const presetPosition = document.getElementById('preset-position');
      const presetLoad = document.getElementById('preset-load');
      const presetMessage = document.getElementById('preset-message');
      let game = PukaGame.createGame(Number(size.value)), selected = null, editing = false, setupMessage = '', setupPiece = null;
      let startingPosition = PukaPosition.toText(game, { editing });
      let drag = null;
      let presetRequest = 0;
      let loadedPresets = [];
      const simulation = PukaSimulation.create(() => ({ game, editing }), updateSimulationScores);

      function updateSimulationScores(scores) {
        for (const button of document.querySelectorAll('#board .cell, .reserve button')) {
          button.querySelector('.simulation-score')?.remove();
          button.querySelector('.best-move-star')?.remove();
          if (button.dataset.simulationLabel) button.setAttribute('aria-label', button.dataset.simulationLabel);
        }
        if (editing || game.result) return;
        const indicators = new Map();
        let bestAction = null;
        for (const result of scores) {
          if (!bestAction || result.score > bestAction.score) bestAction = result;
        }
        function markBestName(button) {
          const name = button?.querySelector('.piece-name, .reserve-piece-name');
          if (!name) return;
          const star = document.createElement('span');
          star.className = 'best-move-star';
          star.setAttribute('aria-hidden', 'true');
          star.textContent = '★';
          name.prepend(star);
        }
        if (bestAction?.action.kind === 'move') {
          markBestName(document.getElementById(`cell-${bestAction.action.fromRow}-${bestAction.action.fromCol}`));
        } else if (bestAction?.action.kind === 'drop') {
          game.reserves[game.turn].forEach((type, index) => {
            if (type === bestAction.action.piece) markBestName(document.getElementById(`reserve-${game.turn}-${index}`));
          });
        }
        function record(id, score, description) {
          const current = indicators.get(id);
          if (!current || score > current.score) indicators.set(id, { score, description });
        }
        const bestDestinationIds = new Set();
        let bestDestinationScore = -Infinity;
        for (const { action, score } of scores) {
          if (!selected) {
            if (action.kind === 'move') record(`cell-${action.fromRow}-${action.fromCol}`, score, '最佳行動分數');
            else game.reserves[game.turn].forEach((type, index) => {
              if (type === action.piece) record(`reserve-${game.turn}-${index}`, score, '最佳行動分數');
            });
          } else {
            const matches = selected.kind === 'board'
              ? action.kind === 'move' && action.fromRow === selected.row && action.fromCol === selected.col
              : action.kind === 'drop' && action.piece === game.reserves[game.turn][selected.index];
            if (!matches) continue;
            const id = `cell-${action.row}-${action.col}`;
            record(id, score, '此行動分數');
            if (score > bestDestinationScore) {
              bestDestinationIds.clear();
              bestDestinationIds.add(id);
              bestDestinationScore = score;
            } else if (score === bestDestinationScore) {
              bestDestinationIds.add(id);
            }
          }
        }
        for (const [id, { score, description }] of indicators) {
          const button = document.getElementById(id);
          if (!button) continue;
          const text = `${score > 0 ? '+' : ''}${score}`;
          if (!button.dataset.simulationLabel) button.dataset.simulationLabel = button.getAttribute('aria-label');
          const isBestDestination = bestDestinationIds.has(id);
          const destinationDescription = isBestDestination ? `${description}，最高分目的地` : description;
          button.setAttribute('aria-label', `${button.dataset.simulationLabel}，${destinationDescription} ${text} 分`);
          const badge = document.createElement('span');
          badge.className = 'simulation-score';
          const colorClass = PukaSimulation.scoreClass(score);
          if (colorClass) badge.classList.add(colorClass);
          badge.setAttribute('aria-hidden', 'true');
          badge.textContent = text;
          button.append(badge);
          if (isBestDestination) {
            const star = document.createElement('span');
            star.className = 'best-move-star best-move-target-star';
            star.setAttribute('aria-hidden', 'true');
            star.textContent = '★';
            button.append(star);
          }
        }
      }

      function availablePieces(side, type) {
        if (type === 'leader') return game.board.some(row => row.some(piece => piece?.side === side && piece.type === type)) ? 0 : 1;
        const onBoard = game.board.flat().filter(piece => piece?.type === type).length;
        return 2 - onBoard - game.reserves.left.filter(piece => piece === type).length - game.reserves.right.filter(piece => piece === type).length;
      }

      function sameSource(a, b) {
        return !!(a && b && a.kind === b.kind && a.side === b.side && a.type === b.type && a.row === b.row && a.col === b.col && a.index === b.index);
      }

      function updateSetupSelection() {
        for (const button of setupTools.querySelectorAll('.setup-piece')) {
          const { side, type, index } = button.dataset;
          button.hidden = Number(index) >= availablePieces(side, type);
          button.setAttribute('aria-pressed', String(sameSource(setupPiece, { kind: 'palette', side, type, index: Number(index) })));
        }
        eraseCell.setAttribute('aria-pressed', String(setupPiece?.kind === 'erase'));
      }

      function selectSetupSource(source) {
        setupPiece = sameSource(setupPiece, source) ? null : source;
        setupMessage = setupPiece ? `已選擇${sides[source.side]}${names[source.type]}，請選擇目的地。` : '已取消選取。';
      }

      function removeSetupSource(source) {
        if (source.kind === 'board') game.board[source.row][source.col] = null;
        if (source.kind === 'reserve') game.reserves[source.side].splice(source.index, 1);
      }

      function placeSetupPiece(source, destination) {
        if (!source) { setupMessage = '請先選擇棋子。'; render(); return; }
        if (destination.kind === 'reserve' && (source.kind === 'erase' || source.type === 'leader')) {
          setupMessage = '隊長不能放入夥伴區，請選擇其他棋子。'; render(); return;
        }
        if (destination.kind === 'return' && (source.kind === 'palette' || source.kind === 'erase')) {
          setupMessage = '請選擇棋盤或夥伴區的棋子再放回。'; render(); return;
        }
        if (destination.kind === 'board' && source.kind === 'board' && source.row === destination.row && source.col === destination.col) {
          setupPiece = null; setupMessage = '已取消選取。'; updateSetupSelection(); render(`cell-${destination.row}-${destination.col}`); return;
        }
        if (source.kind !== 'erase') removeSetupSource(source);
        if (destination.kind === 'board') {
          game.board[destination.row][destination.col] = source.kind === 'erase' ? null : { side: source.side, type: source.type };
          setupMessage = source.kind === 'erase' ? '已清空浮台。' : `已將${sides[source.side]}${names[source.type]}放到第 ${destination.row + 1} 列第 ${destination.col + 1} 欄。`;
        } else if (destination.kind === 'reserve') {
          game.reserves[destination.side].push(source.type);
          setupMessage = `已將${names[source.type]}放入${sides[destination.side]}夥伴區。`;
        } else {
          setupMessage = `已將${names[source.type]}放回上方。`;
        }
        setupPiece = source.kind === 'erase' ? source : null;
        updateSetupSelection();
        const focusId = destination.kind === 'board' ? `cell-${destination.row}-${destination.col}` : destination.kind === 'reserve' ? `reserve-target-${destination.side}` : 'return-piece';
        render(focusId);
      }

      function dropTargetAt(x, y) {
        const element = document.elementFromPoint(x, y);
        const cell = element?.closest('.cell');
        if (cell && board.contains(cell)) return { element: cell, kind: 'board', row: Number(cell.dataset.row), col: Number(cell.dataset.col) };
        const reserve = element?.closest('[data-reserve-side]');
        if (reserve) return { element: reserve, kind: 'reserve', side: reserve.dataset.reserveSide };
        if (element?.closest('#setup-tools')) return { element: setupTools, kind: 'return' };
        return null;
      }

      function updateDragTarget() {
        if (!drag?.dragging) return;
        const target = dropTargetAt(drag.x, drag.y)?.element;
        if (target !== drag.target) {
          drag.target?.classList.remove('drag-target');
          target?.classList.add('drag-target');
          drag.target = target;
        }
      }

      function scrollWhileDragging() {
        if (!drag?.dragging) return;
        const edge = 48;
        const delta = drag.y < edge ? -12 : drag.y > window.innerHeight - edge ? 12 : 0;
        if (delta) window.scrollBy(0, delta);
        updateDragTarget();
        drag.frame = requestAnimationFrame(scrollWhileDragging);
      }

      function endDrag() {
        if (!drag) return;
        const previous = drag;
        drag = null;
        if (previous.frame) cancelAnimationFrame(previous.frame);
        previous.target?.classList.remove('drag-target');
        previous.preview?.remove();
        previous.button.classList.remove('dragging');
        if (previous.button.hasPointerCapture(previous.id)) previous.button.releasePointerCapture(previous.id);
      }

      function makeDraggable(button, source) {
        button.classList.add('setup-draggable');
        let suppressClick = false;
        button.addEventListener('click', event => {
          if (suppressClick && event.detail !== 0) { suppressClick = false; return; }
          if (source.kind === 'board' && setupPiece && !sameSource(setupPiece, source)) placeSetupPiece(setupPiece, { kind: 'board', row: source.row, col: source.col });
          else { selectSetupSource(source); updateSetupSelection(); render(button.id); }
        });
        button.addEventListener('pointerdown', event => {
          if (!editing || drag || !event.isPrimary || event.button !== 0) return;
          suppressClick = false;
          drag = { button, source, id: event.pointerId, x: event.clientX, y: event.clientY, startX: event.clientX, startY: event.clientY, dragging: false };
          button.setPointerCapture(event.pointerId);
        });
        button.addEventListener('pointermove', event => {
          if (!drag || drag.id !== event.pointerId || drag.button !== button) return;
          drag.x = event.clientX; drag.y = event.clientY;
          if (!drag.dragging && Math.hypot(drag.x - drag.startX, drag.y - drag.startY) >= 5) {
            drag.dragging = true;
            button.classList.add('dragging');
            drag.preview = document.createElement('div');
            drag.preview.className = 'drag-preview';
            drag.preview.setAttribute('aria-hidden', 'true');
            drag.preview.textContent = `${symbols[source.type]} ${sides[source.side]}${names[source.type]}`;
            document.body.append(drag.preview);
            scrollWhileDragging();
          }
          if (drag.dragging) {
            drag.preview.style.left = `${drag.x}px`; drag.preview.style.top = `${drag.y}px`;
            updateDragTarget();
          }
        });
        button.addEventListener('pointerup', event => {
          if (!drag || drag.id !== event.pointerId || drag.button !== button) return;
          const dragged = drag.dragging;
          const target = dragged ? dropTargetAt(event.clientX, event.clientY) : null;
          if (dragged) {
            suppressClick = true;
            setTimeout(() => { suppressClick = false; }, 0);
          }
          endDrag();
          if (target) placeSetupPiece(source, target);
          else if (dragged) { setupMessage = '請將棋子拖曳至浮台、夥伴區或上方棋子區。'; render(); }
        });
        const cancelDrag = event => {
          if (drag?.id === event.pointerId && drag.button === button) endDrag();
        };
        button.addEventListener('pointercancel', cancelDrag);
        button.addEventListener('lostpointercapture', cancelDrag);
      }

      for (const side of ['left', 'right']) {
        const palette = document.getElementById(`setup-${side}`);
        for (const type of ['leader', 'whale', 'dolphin', 'turtle']) for (let index = 0; index < (type === 'leader' ? 1 : 2); index++) {
          const button = document.createElement('button');
          button.type = 'button'; button.className = 'setup-piece'; button.id = `setup-${side}-${type}-${index + 1}`;
          button.dataset.side = side; button.dataset.type = type; button.dataset.index = index;
          button.setAttribute('aria-label', `${sides[side]}${names[type]} ${index + 1}`);
          button.setAttribute('aria-pressed', 'false');
          const symbol = document.createElement('span'); symbol.className = `symbol ${side}`; symbol.textContent = symbols[type]; symbol.setAttribute('aria-hidden', 'true');
          const label = document.createElement('span'); label.textContent = names[type];
          button.append(symbol, label);
          makeDraggable(button, { kind: 'palette', side, type, index });
          palette.append(button);
        }
      }
      eraseCell.addEventListener('click', () => { setupPiece = { kind: 'erase' }; setupMessage = '已選擇清空浮台。'; updateSetupSelection(); render(); });
      document.getElementById('return-piece').addEventListener('click', () => placeSetupPiece(setupPiece, { kind: 'return' }));
      for (const side of ['left', 'right']) document.getElementById(`reserve-target-${side}`).addEventListener('click', () => placeSetupPiece(setupPiece, { kind: 'reserve', side }));

      function render(focusId) {
        setupTools.hidden = !editing;
        undoButton.disabled = editing || !game.undoStack.length;
        currentPosition.value = PukaPosition.toText(game, { editing });
        positionMessage.textContent = '';
        simulation.refresh();
        if (editing) {
          status.textContent = setupMessage || '設定初始盤面';
          hint.textContent = '選取或拖曳棋子到浮台、夥伴區或放回上方；雙方各需一名隊長。';
        } else if (game.result) {
          status.textContent = game.result.winner ? `${sides[game.result.winner]}獲勝！` : '和局！';
          hint.textContent = { capture: '隊長落水', charge: '隊長成功守住敵方底線', 'charge-safe': '隊長抵達敵方底線，對手無法立即撞落', repetition: '相同局面出現三次' }[game.result.reason];
        } else {
          status.textContent = `${sides[game.turn]}的回合`;
          hint.textContent = game.pending ? `${sides[game.pending]}隊長已抵達底線，請阻止對方！` : selected ? '選擇標示的目標，或再次選取以取消。' : '選擇己方角色或夥伴開始行動。';
        }
        const finished = !editing && !!game.result;
        board.classList.toggle('finished', finished);
        resultOverlay.hidden = !finished;
        resultTitle.textContent = finished ? status.textContent : '';
        resultReason.textContent = finished ? hint.textContent : '';
        const targets = selected?.kind === 'board' ? PukaGame.legalMoves(game, selected.row, selected.col) : [];
        board.replaceChildren();
        game.board.forEach((row, r) => row.forEach((piece, c) => {
          const button = document.createElement('button');
          button.type = 'button'; button.className = 'cell'; button.id = `cell-${r}-${c}`;
          button.dataset.row = r; button.dataset.col = c;
          const setupSource = piece && { kind: 'board', side: piece.side, type: piece.type, row: r, col: c };
          const isSelected = editing ? sameSource(setupPiece, setupSource) : selected?.kind === 'board' && selected.row === r && selected.col === c;
          const movable = !editing && piece && PukaGame.legalMoves(game, r, c).length > 0;
          const target = targets.some(([tr, tc]) => tr === r && tc === c) || (selected?.kind === 'reserve' && !piece);
          if (movable) button.classList.add('movable');
          if (isSelected) button.classList.add('selected');
          if (target) button.classList.add('target');
          if (target && selected?.kind === 'reserve') button.classList.add('drop-target');
          const directions = piece ? PukaGame.moveDirections(piece).map(direction => directionMarks[direction.join(',')]) : [];
          button.setAttribute('aria-label', `第 ${r + 1} 列第 ${c + 1} 欄，${piece ? `${sides[piece.side]}${names[piece.type]}，移動方向：${directions.map(direction => direction[0]).join('、')}` : '空浮台'}${editing ? '，點擊設定' : target ? '，可行動' : movable ? '，可移動' : ''}`);
          button.setAttribute('aria-pressed', String(isSelected));
          if (piece) {
            const marks = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
            marks.classList.add('direction-marks'); marks.setAttribute('viewBox', '0 0 100 100'); marks.setAttribute('preserveAspectRatio', 'none'); marks.setAttribute('aria-hidden', 'true');
            const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
            path.setAttribute('class', 'direction-line'); path.setAttribute('d', directions.map(direction => direction[1]).join(' ')); marks.append(path);
            const symbol = document.createElement('span'); symbol.className = `symbol ${piece.side}`; symbol.setAttribute('aria-hidden', 'true'); symbol.textContent = symbols[piece.type];
            const label = document.createElement('span'); label.className = 'piece-name'; label.textContent = names[piece.type];
            button.append(marks, symbol, label);
          }
          if (editing && piece) makeDraggable(button, setupSource);
          else button.addEventListener('click', () => selectCell(r, c));
          board.append(button);
        }));
        for (const side of ['left', 'right']) {
          document.getElementById(`reserve-target-${side}`).hidden = !editing;
          const reserve = document.getElementById(`reserve-${side}`);
          reserve.replaceChildren();
          if (!game.reserves[side].length) { const empty = document.createElement('span'); empty.className = 'empty'; empty.textContent = '暫無夥伴'; reserve.append(empty); }
          game.reserves[side].forEach((type, index) => {
            const button = document.createElement('button'); button.type = 'button'; button.id = `reserve-${side}-${index}`;
            const symbol = document.createElement('span'); symbol.className = 'reserve-symbol'; symbol.setAttribute('aria-hidden', 'true'); symbol.textContent = symbols[type];
            const label = document.createElement('span'); label.className = 'reserve-piece-name'; label.textContent = names[type];
            button.append(symbol, ' ', label);
            button.setAttribute('aria-label', `${sides[side]}夥伴 ${names[type]} ${index + 1}`);
            const source = { kind: 'reserve', side, type, index };
            button.setAttribute('aria-pressed', String(editing ? sameSource(setupPiece, source) : selected?.kind === 'reserve' && selected.index === index && game.turn === side));
            button.disabled = !editing && (!!game.result || game.turn !== side);
            if (editing) makeDraggable(button, source);
            else button.addEventListener('click', () => { selected = selected?.kind === 'reserve' && selected.index === index ? null : { kind: 'reserve', index }; render(button.id); });
            reserve.append(button);
          });
        }
        updateSimulationScores(simulation.getScores());
        if (focusId) document.getElementById(focusId)?.focus();
      }
      function selectCell(row, col) {
        if (editing) {
          if (setupPiece) placeSetupPiece(setupPiece, { kind: 'board', row, col });
          else { setupMessage = '請先選擇棋子或清空浮台。'; render(`cell-${row}-${col}`); }
          return;
        }
        if (game.result) return;
        const piece = game.board[row][col];
        if (selected?.kind === 'board' && PukaGame.move(game, selected.row, selected.col, row, col)) selected = null;
        else if (selected?.kind === 'reserve' && PukaGame.drop(game, selected.index, row, col)) selected = null;
        else if (piece?.side === game.turn) selected = selected?.kind === 'board' && selected.row === row && selected.col === col ? null : { kind: 'board', row, col };
        render(`cell-${row}-${col}`);
      }
      document.getElementById('setup').addEventListener('click', () => {
        if (!window.confirm('設定初始盤面會清除目前的對局，是否繼續？')) return;
        endDrag();
        game = PukaGame.createGame(Number(size.value)); game.board.forEach(row => row.fill(null));
        selected = null; editing = true; setupMessage = ''; setupPiece = null;
        newGameDialog.close(); updateSetupSelection(); render();
      });
      setupPositionInput.addEventListener('input', () => {
        setupPositionInput.setCustomValidity('');
        setupPositionInput.setAttribute('aria-invalid', 'false');
        setupPositionInput.removeAttribute('aria-describedby');
        setupPositionError.hidden = true;
        setupPositionError.textContent = '';
      });
      document.getElementById('setup-position-form').addEventListener('submit', event => {
        event.preventDefault();
        if (!editing) return;
        let opening;
        try {
          opening = PukaPosition.asOpening(PukaPosition.fromText(setupPositionInput.value).game);
        } catch (error) {
          if (!(error instanceof PukaPosition.PositionError)) throw error;
          setupPositionError.textContent = `無法套用：${error.message}`;
          setupPositionError.hidden = false;
          setupPositionInput.setCustomValidity(error.message);
          setupPositionInput.setAttribute('aria-invalid', 'true');
          setupPositionInput.setAttribute('aria-describedby', 'setup-position-error');
          setupPositionInput.focus();
          return;
        }
        setupPositionInput.setCustomValidity('');
        setupPositionInput.setAttribute('aria-invalid', 'false');
        setupPositionInput.removeAttribute('aria-describedby');
        setupPositionError.hidden = true;
        setupPositionError.textContent = '';
        endDrag();
        game = opening.game; editing = true; selected = null; setupPiece = null;
        size.value = String(game.rows);
        setupMessage = '已套用局面代碼，請確認棋子後開始對局。';
        updateSetupSelection(); render();
      });
      document.getElementById('clear-board').addEventListener('click', () => {
        game.board.forEach(row => row.fill(null)); setupPiece = null; setupMessage = '已清空棋盤，夥伴區保持不變。'; updateSetupSelection(); render();
      });
      document.getElementById('start-setup').addEventListener('click', () => {
        if (!PukaGame.startOpening(game)) { setupMessage = '無法開始：雙方各須有一名隊長；鯨魚、海豚及烏龜各最多兩個。'; render(); return; }
        editing = false; startingPosition = PukaPosition.toText(game, { editing }); setupMessage = ''; render('cell-0-0');
      });
      undoButton.addEventListener('click', () => {
        if (editing || !PukaGame.undo(game)) return;
        selected = null;
        render(game.undoStack.length ? 'undo' : 'cell-0-0');
      });
      document.getElementById('restart').addEventListener('click', () => {
        if (!window.confirm('重來會回到本局起始局面並清除對局紀錄，是否繼續？')) return;
        const initial = PukaPosition.fromText(startingPosition);
        endDrag(); game = initial.game; editing = initial.editing; selected = null; setupPiece = null; setupMessage = '';
        size.value = String(game.rows); updateSetupSelection(); render();
      });
      document.getElementById('new-game-open').addEventListener('click', () => { positionPanel.open = false; newGameDialog.showModal(); });
      document.getElementById('new-game-close').addEventListener('click', () => newGameDialog.close());
      presetCategory.addEventListener('change', async () => {
        const request = ++presetRequest;
        const category = presetCategory.value;
        loadedPresets = [];
        presetPosition.replaceChildren(new Option('選擇棋面', ''));
        presetPosition.disabled = true;
        presetPosition.setAttribute('aria-busy', String(Boolean(category)));
        presetLoad.disabled = true;
        presetMessage.textContent = '';
        presetMessage.hidden = true;
        if (!category) {
          return;
        }
        const paths = { normal: 'presets/normal.json', challenge: 'presets/challenge.json' };
        try {
          const path = paths[category];
          if (!path) throw new Error('未知的棋面分類。');
          const response = await fetch(path);
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          const data = await response.json();
          if (request !== presetRequest) return;
          if (data?.category !== category || !Array.isArray(data.positions)) throw new Error('JSON 分類或 positions 格式不正確。');
          const ids = new Set();
          const names = new Set();
          loadedPresets = data.positions.map(item => {
            if (!item || typeof item.id !== 'string' || !item.id.trim() || typeof item.name !== 'string' || !item.name.trim() || typeof item.position !== 'string') {
              throw new Error('每個棋面都必須有 id、name 和 position。');
            }
            if (ids.has(item.id) || names.has(item.name)) throw new Error('棋面 id 與名稱不可重複。');
            ids.add(item.id);
            names.add(item.name);
            const decoded = PukaPosition.fromText(item.position);
            if (decoded.editing || decoded.game.result) throw new Error(`「${item.name}」必須是尚未開始的對局局面。`);
            return { id: item.id, name: item.name, position: item.position };
          });
          presetPosition.replaceChildren(new Option('選擇棋面', ''));
          for (const preset of loadedPresets) presetPosition.add(new Option(preset.name, preset.id));
          presetPosition.disabled = loadedPresets.length === 0;
          presetLoad.disabled = true;
          presetPosition.setAttribute('aria-busy', 'false');
        } catch (error) {
          if (request !== presetRequest) return;
          loadedPresets = [];
          presetPosition.replaceChildren(new Option('選擇棋面', ''));
          presetLoad.disabled = true;
          presetPosition.setAttribute('aria-busy', 'false');
          presetMessage.textContent = `無法載入棋面：${error.message}`;
          presetMessage.hidden = false;
        }
      });
      presetPosition.addEventListener('change', () => {
        presetLoad.disabled = !loadedPresets.some(item => item.id === presetPosition.value);
      });
      presetLoad.addEventListener('click', () => {
        const preset = loadedPresets.find(item => item.id === presetPosition.value);
        if (!preset) return;
        if (!window.confirm(`載入「${preset.name}」會取代目前盤面並清除對局紀錄，是否繼續？`)) return;
        const initial = PukaPosition.fromText(preset.position);
        endDrag(); game = initial.game; editing = false; selected = null; setupPiece = null; setupMessage = '';
        startingPosition = PukaPosition.toText(game, { editing });
        size.value = String(game.rows);
        newGameDialog.close(); updateSetupSelection(); render();
      });
      document.addEventListener('click', event => { if (!positionPanel.contains(event.target)) positionPanel.open = false; });
      positionPanel.addEventListener('keydown', event => {
        if (event.key === 'Escape' && positionPanel.open) { positionPanel.open = false; positionPanel.querySelector('summary').focus(); }
      });
      document.getElementById('copy-position').addEventListener('click', async () => {
        if (!navigator.clipboard?.writeText) { positionMessage.textContent = '無法使用剪貼簿，請選取代碼手動複製。'; currentPosition.focus(); currentPosition.select(); return; }
        try {
          await navigator.clipboard.writeText(currentPosition.value);
          positionMessage.textContent = '已複製局面代碼。';
        } catch (error) {
          positionMessage.textContent = '複製失敗，請選取代碼手動複製。'; currentPosition.focus(); currentPosition.select();
        }
      });
      document.getElementById('start-current-position').addEventListener('click', () => {
        if (!window.confirm('以目前局面開始會清除撤銷與三次重複紀錄，是否繼續？')) return;
        startingPosition = PukaPosition.toText(game, { editing });
        const initial = PukaPosition.fromText(startingPosition);
        endDrag(); game = initial.game; editing = initial.editing; selected = null; setupPiece = null; setupMessage = '';
        positionPanel.open = false; updateSetupSelection(); render();
      });
      positionInput.addEventListener('input', () => {
        positionInput.setCustomValidity('');
        positionInput.setAttribute('aria-invalid', 'false');
        positionInput.removeAttribute('aria-describedby');
        positionError.hidden = true;
        positionError.textContent = '';
        positionMessage.textContent = '';
      });
      document.getElementById('position-form').addEventListener('submit', event => {
        event.preventDefault();
        let loaded;
        try {
          loaded = PukaPosition.fromText(positionInput.value);
        } catch (error) {
          if (!(error instanceof PukaPosition.PositionError)) throw error;
          positionError.textContent = `無法載入：${error.message}`;
          positionError.hidden = false;
          positionInput.setCustomValidity(error.message);
          positionInput.setAttribute('aria-invalid', 'true');
          positionInput.setAttribute('aria-describedby', 'position-error');
          positionInput.focus();
          return;
        }
        positionInput.setCustomValidity('');
        positionInput.setAttribute('aria-invalid', 'false');
        positionInput.removeAttribute('aria-describedby');
        positionError.hidden = true;
        positionError.textContent = '';
        if (!window.confirm('載入局面會取代目前盤面，清除撤銷與三次重複紀錄；不會恢復原對局歷史。是否繼續？')) return;
        endDrag();
        game = loaded.game; editing = loaded.editing; selected = null; setupPiece = null;
        startingPosition = PukaPosition.toText(game, { editing });
        size.value = String(game.rows);
        setupMessage = editing ? '已貼上盤面，請確認棋子後開始對局。' : '';
        newGameDialog.close(); updateSetupSelection();
        render(editing ? 'start-setup' : 'cell-0-0');
      });
      render();
    })();
  