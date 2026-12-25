module.exports = {
  PORT: Number(process.env.PORT) || 3000,
  JWT_SECRET: process.env.JWT_SECRET || 'dev-only-secret-change-me',
  DB_PATH: process.env.DB_PATH || 'data/krikbuzz.db',
  TICK_MS: 3000,
  MAX_LEGAL_BALLS: 120, // T20 innings
};
