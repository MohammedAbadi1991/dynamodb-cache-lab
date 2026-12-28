#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
npm run build >/dev/null
rm -f .out/probe.zip
( cd .out/probe && node -e "
const fs=require('fs'),zlib=require('zlib');
const name='index.mjs',data=fs.readFileSync(name),comp=zlib.deflateRawSync(data,{level:9});
let c=~0;for(const b of data){c^=b;for(let k=0;k<8;k++)c=(c>>>1)^(0xEDB88320&-(c&1));}c=~c>>>0;
const h=Buffer.alloc(30);h.writeUInt32LE(0x04034b50,0);h.writeUInt16LE(20,4);h.writeUInt16LE(8,8);h.writeUInt32LE(c,14);h.writeUInt32LE(comp.length,18);h.writeUInt32LE(data.length,22);h.writeUInt16LE(name.length,26);
const d=Buffer.alloc(46);d.writeUInt32LE(0x02014b50,0);d.writeUInt16LE(0x031e,4);d.writeUInt16LE(20,6);d.writeUInt16LE(8,10);d.writeUInt32LE(c,16);d.writeUInt32LE(comp.length,20);d.writeUInt32LE(data.length,24);d.writeUInt16LE(name.length,28);d.writeUInt32LE((0o100644<<16)>>>0,38);
const e=Buffer.alloc(22);e.writeUInt32LE(0x06054b50,0);e.writeUInt16LE(1,8);e.writeUInt16LE(1,10);e.writeUInt32LE(46+name.length,12);e.writeUInt32LE(30+name.length+comp.length,16);
fs.writeFileSync('../probe.zip',Buffer.concat([h,Buffer.from(name),comp,d,Buffer.from(name),e]));" )
aws lambda update-function-code --region "${LAB_REGION:-us-east-1}" --function-name "${LAB_STACK:-ddbcache-lab}-probe" --zip-file fileb://.out/probe.zip --query '[FunctionName,CodeSize]' --output text
aws lambda wait function-updated --region "${LAB_REGION:-us-east-1}" --function-name "${LAB_STACK:-ddbcache-lab}-probe"
