importScripts('game-engine.js', 'simulation-search.js');

self.onmessage = ({ data }) => {
  try {
    const search = PukaSearch.search(data.game, data.depth, data.maxNodes);
    let result;
    do {
      result = search.next();
      if (result.value) self.postMessage(result.value);
    } while (!result.done);
  } catch (error) {
    self.postMessage({ status: 'error', message: error.message });
  }
};