// controllers/healthController.js
// Health checks for uptime monitors (roadmap Q-7, SEC-23/B-30).
// They return only a status - never hostnames, IPs, versions or memory.
const { GetCommand, ScanCommand } = require('@aws-sdk/lib-dynamodb');
const { getDynamoClient } = require('../config/db');
const { tableName } = require('../config/storageTables');

const READY_TIMEOUT_MS = 2000;

/** GET /health/live - the process is up (no dependencies touched). */
exports.live = (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ status: 'ok' });
};

/** GET /health/ready (and /api/health) - the database answers within 2 seconds. */
exports.ready = async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const client = getDynamoClient();
    const aliases = ['users', 'credits', 'titles', 'sessions', 'policies', 'notifications'];
    const checks = await Promise.all(
      aliases.map(async (alias) => {
        try {
          const TableName = tableName(alias);
          await client.send(new GetCommand({ TableName, Key: { _id: '__health_check__' } }), {
            abortSignal: AbortSignal.timeout(READY_TIMEOUT_MS),
          });
          if (alias === 'policies' || alias === 'notifications') {
            await client.send(new ScanCommand({ TableName, Limit: 1, Select: 'COUNT' }), {
              abortSignal: AbortSignal.timeout(READY_TIMEOUT_MS),
            });
          }
          return null;
        } catch (error) {
          console.error('Readiness check failed for', alias, error.name || error.message);
          return alias;
        }
      }),
    );
    const failed = checks.filter(Boolean);
    if (failed.length) {
      // Coarse aliases help triage deployment settings without disclosing table names.
      res.set('X-Storage-Components', failed.join(','));
      return res.status(503).json({ status: 'unavailable' });
    }
    res.json({ status: 'ok' });
  } catch (error) {
    console.error('Readiness check failed:', error.name || error.message);
    res.status(503).json({ status: 'unavailable' });
  }
};
