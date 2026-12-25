require('dotenv').config();

const http = require('http');
const fs = require('fs');
const path = require('path');
const express = require('express');
const { PORT } = require('./config');
const auth = require('./auth');
const matches = require('./matches');
const attachWebSocket = require('./ws');
const simulator = require('./simulator');

const app = express();
app.use((req, res, next) => { // CORS for the future frontend
  res.set({
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  });
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});
app.use(express.json());

app.get('/api/health', (req, res) => res.status(200).json({ status: 'ok' }));
app.use('/api/auth', auth.router);
app.use('/api/matches', matches);
const clientDist = path.resolve(__dirname, '../../../../client/dist');
const clientIndex = path.join(clientDist, 'index.html');
if (fs.existsSync(clientIndex)) {
  app.use(express.static(clientDist));
  app.get('*', (req, res, next) => {
    if (
      req.path === '/api' ||
      req.path.startsWith('/api/') ||
      req.path === '/ws' ||
      req.path.startsWith('/ws/')
    ) {
      return next();
    }
    res.sendFile(clientIndex, (err) => {
      if (err) next(err);
    });
  });
}
app.use((req, res) => res.status(404).json({ error: 'Not found' }));
app.use((err, req, res, next) => {
  const status = err.status || 500; // malformed JSON arrives here as 400
  if (status === 500) console.error(err);
  res.status(status).json({ error: status === 500 ? 'Internal server error' : 'Bad request' });
});

const server = http.createServer(app);
attachWebSocket(server);
server.listen(PORT, () => {
  console.log(`Krikbuzz Live on http://localhost:${PORT}`);
  simulator.start('demo');
});
