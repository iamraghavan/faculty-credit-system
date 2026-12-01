// These application-owned tables are shared by settings and notifications.
// Hosted deployments may predate their environment variables; use the
// documented table names unless a deployment explicitly selects others.
const DEFAULTS = Object.freeze({
  policies: 'fcs_credit_policies',
  notifications: 'fcs_notifications',
});

function tableName(alias, env = process.env) {
  const variables = {
    users: 'DYNAMO_DB_USERS',
    credits: 'DYNAMO_DB_CREDITS',
    titles: 'DYNAMO_DB_TITLES',
    sessions: 'DYNAMO_DB_SESSIONS',
    policies: 'DYNAMO_DB_POLICIES',
    notifications: 'DYNAMO_DB_NOTIFICATIONS',
  };
  const variable = variables[alias];
  if (!variable) throw new Error(`Unknown storage table alias: ${alias}`);
  const configured = String(env[variable] || '').trim();
  const resolved = configured || DEFAULTS[alias];
  if (!resolved) {
    const error = new Error(`${variable} is not configured`);
    error.name = 'StorageConfigurationError';
    error.storageAlias = alias;
    throw error;
  }
  return resolved;
}

module.exports = { tableName, DEFAULTS };
