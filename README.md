# dynamodb-cache-lab

Article: [DynamoDB's new cache can keep the wrong value after two writes at once, even when every write goes through it](https://builder.aws.com/content/3O6XnbREjnoU1OqNvla3zzNxQA7/dynamodbs-new-cache-can-keep-the-wrong-value-after-two-writes-at-once-even-when-every-write-goes-through-it)

On 17 November 2026 Amazon DynamoDB got a cache that needs no cache code: an ElastiCache Serverless for Valkey
cache and a client library that sends your existing DynamoDB calls through it.

This lab measures what that cache does in practice: which reads see a write, what two writers at the same
moment leave behind, how long a wrong value lasts, latency, one hot item, a lost connection, and the point at
which it pays for itself. The numbers in the article come from the files in `results/`, and
`node scripts/facts.mjs` prints all of them.

## What it builds

One CloudFormation stack (`template.yaml`): a VPC with two subnets and a DynamoDB gateway endpoint, one
on-demand table, and one Lambda function that runs the tests. `scripts/setup.mjs` then creates the cache,
because CloudFormation had no property for the DynamoDB integration when this was written.

The function holds two DynamoDB clients on the same table: a plain one, and one with the cache installed.
"The truth" in every test is a strongly consistent read with the plain client.

## Run it

Node.js 22 and the AWS CLI, in an account where you may create a VPC, a table, a function and a serverless
cache. The account needs the ElastiCache user group `default.iam-user-group` for Valkey. us-east-1 by default;
set `LAB_REGION` for another Region.

```bash
npm install
export LAB_EXPECT_ACCOUNT=<your 12-digit account id>   # every script stops if you are signed in elsewhere

# 1. build the function, deploy the stack, create the cache
npm run build
aws cloudformation package --region us-east-1 --template-file template.yaml \
  --s3-bucket <a bucket of yours in that Region> --s3-prefix ddbcache --output-template-file .out/packaged.yaml
aws cloudformation deploy --region us-east-1 --stack-name ddbcache-lab \
  --template-file .out/packaged.yaml --capabilities CAPABILITY_IAM
node scripts/setup.mjs

# 2. the measurements (all of them, or one by name)
node scripts/run.mjs all
node scripts/run.mjs matrix         # after each kind of write, what do cached reads return?
node scripts/run.mjs ttl            # how long a stale item, a cached "not found" and a cached query last
node scripts/run.mjs race           # a read and a write, or two writes, for one key at the same time
node scripts/run.mjs race2          # the same with more time between the writes, and ways to avoid it
node scripts/run.mjs race3          # the same with a separate client per writer; how long a wrong value lasts
node scripts/run.mjs environments   # latency in eight new execution environments
node scripts/run.mjs latency        # latency for 1 KB, 10 KB and a 50-item query
node scripts/run.mjs connect        # how long install() takes in a new environment
node scripts/run.mjs cpu            # reads per second one vCPU gets through with each client
node scripts/run.mjs hotkey         # one 16 KB item read as fast as possible, six invocations at a time
node scripts/run.mjs outage         # the connection to the cache is cut for 20 seconds
node scripts/run.mjs ecpu           # billed units per cache hit, from CloudWatch
node scripts/facts.mjs              # prints every number the article uses
```

A step that already has a result file is skipped; set `LAB_REDO=1` to run it again.

The outage test does not touch the network. The function replaces `net.connect` for port 6379, closes the open
sockets and sends new connections to an address that never answers.

## Clean up

The cache is billed while it exists (at least 100 MB, about $0.20 a day in us-east-1), so delete it first:

```bash
node scripts/teardown.mjs
aws cloudformation delete-stack --region us-east-1 --stack-name ddbcache-lab
```

## Layout

| Path | What it is |
|---|---|
| `template.yaml` | VPC, table, function, role |
| `src/probe/index.mjs` | the function: every test is one action |
| `scripts/setup.mjs` | creates the cache and points the function at it |
| `scripts/run.mjs` | runs the tests and writes one result file per step |
| `scripts/facts.mjs` | prints every number in the article from `results/` |
| `scripts/push-code.sh` | rebuilds and uploads only the function |
| `scripts/teardown.mjs` | deletes the cache |
| `results/<date>/` | the published run |

## License

MIT. See [LICENSE](LICENSE).
