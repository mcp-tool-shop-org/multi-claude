/**
 * Control Plane Monitor — CLI command.
 *
 * multi-claude monitor [--port <port>] [--host <host>] [--read-only] [--db-path <path>]
 */

import { Command } from 'commander';
import { DEFAULT_MONITOR_HOST, startMonitorServer } from './server.js';

export function monitorCommand(): Command {
  return new Command('monitor')
    .description('Start the Control Plane Monitor (authenticated loopback API & UI server)')
    .option('--port <port>', 'Server port', '3100')
    .option('--host <host>', 'Bind host address (default: 127.0.0.1)', DEFAULT_MONITOR_HOST)
    .option('--read-only', 'Disable POST operator commands and open SQLite read-only', false)
    .option('--db-path <path>', 'DB path', '.multi-claude/execution.db')
    .option('--static-dir <path>', 'Static files directory (built React app)')
    .action((opts) => {
      startMonitorServer({
        dbPath: opts.dbPath,
        port: parseInt(opts.port, 10),
        host: opts.host,
        readOnly: Boolean(opts.readOnly),
        staticDir: opts.staticDir,
      });
    });
}
