import { startServer } from './server';
const server = await startServer({ port: 0, hostManaged: true });
console.log('WORKA_TRACKER_READY ' + JSON.stringify({ url: `http://127.0.0.1:${server.port}` }));
