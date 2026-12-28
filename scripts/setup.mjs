// Creates the ElastiCache Serverless for Valkey cache with DynamoDB caching enabled (CloudFormation can't
// yet), in the stack's subnets and security group, then points the function at it with env vars.
// Usage: node scripts/setup.mjs
import { ElastiCacheClient, CreateServerlessCacheCommand, DescribeServerlessCachesCommand } from '@aws-sdk/client-elasticache';
import { LambdaClient, UpdateFunctionConfigurationCommand, GetFunctionConfigurationCommand, waitUntilFunctionUpdatedV2 } from '@aws-sdk/client-lambda';
import { checkAccount, stack, REGION, STACK, sleep } from './lib.mjs';

await checkAccount();
const o = await stack();
const ec = new ElastiCacheClient({ region: REGION });
const lambda = new LambdaClient({ region: REGION });

const exists = await ec.send(new DescribeServerlessCachesCommand({ ServerlessCacheName: STACK }))
  .then((r) => r.ServerlessCaches?.[0], (e) => { if (e.name === 'ServerlessCacheNotFoundFault' || e.name === 'CacheNotFoundFault') return null; throw e; });

if (!exists) {
  console.log('creating serverless cache (Valkey 9, DynamoDB caching)…');
  await ec.send(new CreateServerlessCacheCommand({
    ServerlessCacheName: STACK, Engine: 'valkey', MajorEngineVersion: '9',
    Integrations: [{ IntegrationType: 'DYNAMODB' }],
    UserGroupId: 'default.iam-user-group',
    SubnetIds: o.SubnetIds.split(','), SecurityGroupIds: [o.SecurityGroupId],
    Tags: [{ Key: 'purpose', Value: 'article-lab' }, { Key: 'article', Value: 'dynamodb-caching' }],
  }));
}

process.stdout.write('waiting for the cache to become available');
let endpoint;
for (;;) {
  const c = (await ec.send(new DescribeServerlessCachesCommand({ ServerlessCacheName: STACK }))).ServerlessCaches[0];
  if (c.Status === 'available') { endpoint = `${c.Endpoint.Address}:${c.Endpoint.Port}`; break; }
  if (['create-failed', 'delete-failed'].includes(c.Status)) throw new Error(`cache status ${c.Status}`);
  process.stdout.write('.'); await sleep(10000);
}
console.log(`\ncache available at ${endpoint.replace(/^[^.]+/, '(cache)')}`);

const cfg = (await lambda.send(new GetFunctionConfigurationCommand({ FunctionName: o.FunctionName }))).Environment.Variables;
await lambda.send(new UpdateFunctionConfigurationCommand({ FunctionName: o.FunctionName, Environment: { Variables: { ...cfg, CACHE_ENDPOINT: endpoint, CACHE_NAME: STACK } } }));
await waitUntilFunctionUpdatedV2({ client: lambda, maxWaitTime: 120 }, { FunctionName: o.FunctionName });
console.log('function pointed at the cache. Run: node scripts/run.mjs all');
