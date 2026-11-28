import { createServer } from 'node:http';
import app from '../../server.js';

export const config = { path: '/api/*' };

export default createServer(app);
