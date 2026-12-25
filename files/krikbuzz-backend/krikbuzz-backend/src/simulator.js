const { bowl, resetMatch } = require('./scoring');
const { TICK_MS } = require('./config');

const timers = new Map(); // one timer per match, so balls are never doubled

function stop(id) {
  clearInterval(timers.get(id));
  timers.delete(id);
}

function start(id) {
  stop(id);
  timers.set(id, setInterval(() => {
    try { bowl(id); } catch (err) { console.error('Simulator error:', err); }
  }, TICK_MS));
}

// Manual trigger: optionally reset, bowl immediately, restart the 3s cadence.
function trigger(id, action) {
  if (action === 'reset') resetMatch(id);
  const ball = bowl(id);
  start(id);
  return ball;
}

module.exports = { start, trigger };
