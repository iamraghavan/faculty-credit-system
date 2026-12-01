const { tableName } = require('../../../config/storageTables');

test('uses the application table names when optional variables are absent', () => {
  expect(tableName('policies', {})).toBe('fcs_credit_policies');
  expect(tableName('notifications', {})).toBe('fcs_notifications');
});

test('explicit environment table names take precedence', () => {
  expect(tableName('policies', { DYNAMO_DB_POLICIES: 'custom_policies' })).toBe('custom_policies');
  expect(tableName('notifications', { DYNAMO_DB_NOTIFICATIONS: 'custom_notifications' })).toBe('custom_notifications');
});

test('required primary tables never fall back to a shared table', () => {
  let error;
  try {
    tableName('credits', {});
  } catch (caught) {
    error = caught;
  }
  expect(error).toMatchObject({
    name: 'StorageConfigurationError',
    storageAlias: 'credits',
  });
});
