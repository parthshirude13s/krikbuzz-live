const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const db = require('./db');
const { JWT_SECRET } = require('./config');

const router = express.Router();
const text = (v) => (typeof v === 'string' ? v.trim() : '');

function session(u) {
  const user = { id: u.id, email: u.email, name: u.name, role: u.role };
  const token = jwt.sign({ sub: String(u.id), role: u.role }, JWT_SECRET, { expiresIn: '7d' });
  return { token, user };
}

router.post('/signup', (req, res) => {
  const email = text(req.body?.email).toLowerCase();
  const name = text(req.body?.name);
  const password = req.body?.password;
  if (!/^\S+@\S+\.\S+$/.test(email) || !name || typeof password !== 'string' || password.length < 6) {
    return res.status(400).json({ error: 'Valid email, name and password (6+ chars) required' });
  }
  try {
    // Role is hard-coded: a "role" field in the request body is ignored.
    const info = db.prepare(`INSERT INTO users (email, name, password_hash, role) VALUES (?, ?, ?, 'fan')`)
      .run(email, name, bcrypt.hashSync(password, 10));
    res.status(201).json(session({ id: Number(info.lastInsertRowid), email, name, role: 'fan' }));
  } catch (err) {
    if (err.code === 'SQLITE_CONSTRAINT_UNIQUE') return res.status(409).json({ error: 'Email already registered' });
    throw err;
  }
});

router.post('/login', (req, res) => {
  const user = db.prepare('SELECT * FROM users WHERE email = ?').get(text(req.body?.email).toLowerCase());
  const password = req.body?.password;
  if (!user || typeof password !== 'string' || !bcrypt.compareSync(password, user.password_hash)) {
    return res.status(401).json({ error: 'Invalid credentials' });
  }
  res.status(200).json(session(user));
});

// 401 = not authenticated, 403 = authenticated but wrong role.
function requireAuth(req, res, next) {
  const [scheme, token] = (req.headers.authorization || '').split(' ');
  if (scheme !== 'Bearer' || !token) return res.status(401).json({ error: 'Missing token' });
  try {
    req.user = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] });
  } catch {
    return res.status(401).json({ error: 'Invalid or expired token' });
  }
  next();
}

const requireRole = (...roles) => (req, res, next) =>
  roles.includes(req.user.role) ? next() : res.status(403).json({ error: 'Forbidden' });

module.exports = { router, requireAuth, requireRole };
