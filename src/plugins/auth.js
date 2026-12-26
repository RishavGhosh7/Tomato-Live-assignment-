const jwt = require('jsonwebtoken');
const { config } = require('../config');
const { AppError } = require('../utils/errors');

function signToken(actorId, role) {
  return jwt.sign({ sub: actorId, role }, config.jwtSecret, { expiresIn: '24h' });
}

function verifyToken(token) {
  try {
    const decoded = jwt.verify(token, config.jwtSecret);
    if (!decoded.sub || !decoded.role) {
      throw new AppError(401, 'UNAUTHORIZED', 'Invalid token payload');
    }
    return { sub: String(decoded.sub), role: decoded.role };
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw new AppError(401, 'UNAUTHORIZED', 'Invalid or expired JWT token');
  }
}

async function authenticate(request, _reply) {
  const authHeader = request.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    throw new AppError(401, 'UNAUTHORIZED', 'Missing or invalid Authorization header');
  }
  const token = authHeader.slice(7).trim();
  request.user = verifyToken(token);
}

function requireRoles(...roles) {
  return async (request, reply) => {
    await authenticate(request, reply);
    if (!request.user || !roles.includes(request.user.role)) {
      throw new AppError(403, 'FORBIDDEN', `Role '${request.user?.role ?? 'unknown'}' is not allowed`);
    }
  };
}

module.exports = { signToken, verifyToken, authenticate, requireRoles };
