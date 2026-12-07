import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import path from 'node:path';
import { S3Client, HeadObjectCommand, GetObjectCommand, PutObjectCommand, DeleteObjectCommand } from '@aws-sdk/client-s3';

export function makeMediaBucket(env) {
 const values = ['MEDIA_REGION','MEDIA_ENDPOINT','MEDIA_ACCESS_KEY','MEDIA_SECRET_KEY','MEDIA_BUCKET'].map(k => env[k]);
 if(values.some(v => !v || v.includes('${{'))) throw new Error('Missing media bucket configuration');
 const [region, endpoint, accessKeyId, secretAccessKey, Bucket] = values;
 if(new URL(endpoint).protocol !== 'https:') throw new Error('Media bucket requires HTTPS');
 const client = new S3Client({region,endpoint,credentials:{accessKeyId,secretAccessKey},requestChecksumCalculation:'WHEN_REQUIRED',responseChecksumValidation:'WHEN_REQUIRED'});
 const send = (Command, Key, extra={}) => client.send(new Command({Bucket,Key,...extra}),{abortSignal:AbortSignal.timeout(180000)});
 return {
  head: key => send(HeadObjectCommand,key),
  get: (key,range) => send(GetObjectCommand,key,range?{Range:range}:{}),
  put: (key,file,length,type) => send(PutObjectCommand,key,{Body:createReadStream(file),ContentLength:length,ContentType:type}),
  delete: key => send(DeleteObjectCommand,key)
 };
}

async function digest(stream) {
 const hash = createHash('sha256'); let length = 0;
 for await (const chunk of stream) { length += chunk.length; hash.update(chunk); }
 return {hex:hash.digest('hex'),length};
}

export async function importMedia(root, bucket, typeFor) {
 if(!(await lstat(root)).isDirectory()) throw new Error('Media source not mounted');
 async function scan(dir) {
  const files=[];
  for(const entry of await readdir(dir,{withFileTypes:true})) {
   const full=path.join(dir,entry.name);
   if(entry.isDirectory()) files.push(...await scan(full));
   else if(entry.isFile()) files.push(full);
   else throw new Error('Unexpected nonregular media entry');
  }
  return files;
 }
 const files=await scan(root);
 if(files.length===0) throw new Error('Media source is empty');
 let next=0, bytes=0;
 const jobs=Array.from({length:Math.min(4,files.length)},async()=>{
  for(let i=next++;i<files.length;i=next++) {
   const file=files[i], key=path.relative(root,file).split(path.sep).join('/');
   const before=await digest(createReadStream(file));
   await bucket.put(key,file,before.length,typeFor(file));
   const remote=await bucket.get(key);
   const after=await digest(remote.Body);
   if(after.length!==before.length||after.hex!==before.hex) throw new Error('Media verification mismatch');
   bytes+=before.length;
  }
 });
 const results=await Promise.allSettled(jobs);
 if(results.some(result=>result.status==='rejected')) throw results.find(result=>result.status==='rejected').reason;
 return {files:files.length,bytes};
}
