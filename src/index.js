import app from './app.js';
// Q6: the raw-SQL connection is kept for reference; Sequelize is used instead.
// import { close, DB_PATH } from './db.js';
import { close, DB_PATH } from './sequelize.js';
import { CACHE_BACKEND, close as closeCache } from './cache.js';

const port = Number(process.env.PORT ?? 3000);

const server = app.listen(port, () => {
  console.log(`URL shortener listening on http://localhost:${port}`);
  console.log(`SQLite database: ${DB_PATH}`);
  console.log(`URL cache: ${CACHE_BACKEND}`);
});

// Surface the common "port already taken" case instead of a bare stack trace.
server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`Port ${port} is already in use. Set PORT to something else, e.g. PORT=3001 npm start`);
    process.exit(1);
  }
  throw err;
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    server.close(async () => {
      await close();
      await closeCache();
      process.exit(0);
    });
  });
}
