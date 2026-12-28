// Deletes the serverless cache (so it stops billing), then tells you to delete the stack.
// Usage: node scripts/teardown.mjs
import { ElastiCacheClient, DeleteServerlessCacheCommand, DescribeServerlessCachesCommand } from '@aws-sdk/client-elasticache';
import { checkAccount, REGION, STACK, sleep } from './lib.mjs';

await checkAccount();
const ec = new ElastiCacheClient({ region: REGION });
const found = await ec.send(new DescribeServerlessCachesCommand({ ServerlessCacheName: STACK }))
  .then((r) => r.ServerlessCaches?.[0], (e) => { if (/NotFound/.test(e.name)) return null; throw e; });
if (found) {
  await ec.send(new DeleteServerlessCacheCommand({ ServerlessCacheName: STACK }));
  process.stdout.write('deleting the serverless cache');
  for (;;) {
    const c = await ec.send(new DescribeServerlessCachesCommand({ ServerlessCacheName: STACK })).then((r) => r.ServerlessCaches?.[0], () => null);
    if (!c) break; process.stdout.write('.'); await sleep(10000);
  }
  console.log('\ncache deleted');
} else console.log('no cache to delete');
console.log(`now delete the stack: aws cloudformation delete-stack --region ${REGION} --stack-name ${STACK}`);
