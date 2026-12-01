/** Read-only storage check for the AWS account and region configured for this process. */
require('dotenv').config();
const { DynamoDBClient, DescribeTableCommand } = require('@aws-sdk/client-dynamodb');
const { tableName } = require('../config/storageTables');

async function run() {
  if (!process.env.AWS_REGION) throw new Error('AWS_REGION is required');
  const client = new DynamoDBClient({ region: process.env.AWS_REGION });
  let failed = false;
  for (const alias of ['users', 'credits', 'titles', 'sessions', 'policies', 'notifications']) {
    try {
      const result = await client.send(new DescribeTableCommand({ TableName: tableName(alias) }));
      const hash = result.Table.KeySchema.find((key) => key.KeyType === 'HASH')?.AttributeName;
      const hashType = result.Table.AttributeDefinitions.find((field) => field.AttributeName === hash)?.AttributeType;
      const valid = result.Table.TableStatus === 'ACTIVE' && hash === '_id' && hashType === 'S';
      console.log(`${alias}: ${valid ? 'READY' : 'NOT READY'}`);
      if (!valid) failed = true;
    } catch (error) {
      console.error(`${alias}: ${error.name || 'UNAVAILABLE'}`);
      failed = true;
    }
  }
  if (failed) process.exitCode = 1;
}

run().catch((error) => {
  console.error('Storage check failed:', error.name || error.message);
  process.exitCode = 1;
});
