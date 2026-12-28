import { STSClient, GetCallerIdentityCommand } from '@aws-sdk/client-sts';
import { CloudFormationClient, DescribeStacksCommand } from '@aws-sdk/client-cloudformation';
import { LambdaClient, InvokeCommand } from '@aws-sdk/client-lambda';
import { mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

export const REGION = process.env.LAB_REGION || 'us-east-1';
export const STACK = process.env.LAB_STACK || 'ddbcache-lab';
export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const RESULTS = join(ROOT, 'results', process.env.LAB_RUN || new Date().toISOString().slice(0, 10));

export async function checkAccount() {
  const want = process.env.LAB_EXPECT_ACCOUNT;
  if (!want) throw new Error('Set LAB_EXPECT_ACCOUNT to your 12-digit account id first.');
  const got = (await new STSClient({ region: REGION }).send(new GetCallerIdentityCommand({}))).Account;
  if (got !== want) throw new Error(`Signed in to account ${got}, expected ${want}. Nothing was done.`);
  return got;
}

let outputs;
export async function stack() {
  if (outputs) return outputs;
  const r = await new CloudFormationClient({ region: REGION }).send(new DescribeStacksCommand({ StackName: STACK }));
  outputs = Object.fromEntries(r.Stacks[0].Outputs.map((o) => [o.OutputKey, o.OutputValue]));
  return outputs;
}

const lambda = new LambdaClient({ region: REGION, maxAttempts: 1, requestHandler: { requestTimeout: 310_000, connectionTimeout: 10_000 } });
export async function call(event) {
  const { FunctionName } = await stack();
  const r = await lambda.send(new InvokeCommand({ FunctionName, Payload: Buffer.from(JSON.stringify(event)) }));
  const body = JSON.parse(Buffer.from(r.Payload).toString('utf8'));
  if (r.FunctionError) throw new Error(`Lambda error: ${JSON.stringify(body).slice(0, 800)}`);
  if (body.cacheError) throw new Error(`cache not reachable from the function: ${body.cacheError}`);
  return body;
}

export function save(name, data) {
  mkdirSync(RESULTS, { recursive: true });
  const f = join(RESULTS, `${name}.json`);
  writeFileSync(f, JSON.stringify(data, null, 1) + '\n');
  return f;
}
export const load = (name, dir = RESULTS) => (existsSync(join(dir, `${name}.json`)) ? JSON.parse(readFileSync(join(dir, `${name}.json`), 'utf8')) : null);
export const list = (dir = RESULTS) => (existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5)) : []);
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
