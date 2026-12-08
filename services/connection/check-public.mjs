#!/usr/bin/env node
// Read-only infrastructure preflight. Normal system trust; never follows redirects.
import {resolve4,resolve6} from 'node:dns/promises';
import {request} from 'node:https';
import {isIP} from 'node:net';
import {randomUUID} from 'node:crypto';
import assert from 'node:assert/strict';

const [origin,expectedIp]=process.argv.slice(2);
const result={dns:[],api:[],publicTlsVerified:false};
try{
  const url=new URL(origin);
  if(url.protocol!=='https:'||url.origin!==origin||url.username||url.password||url.port)
    throw Error('Pass only a credential-free HTTPS origin on port 443');
  if(isIP(url.hostname)||isIP(expectedIp)!==4)
    throw Error('Pass the relay DNS origin and expected public IPv4 address');
  for(const host of [url.hostname,`probe-${randomUUID()}.${url.hostname}`]){
    const [ipv4,ipv6]=await Promise.all([resolve4(host),resolve6(host).catch(error=>{
      if(['ENODATA','ENOTFOUND'].includes(error.code))return [];
      throw error;
    })]);
    assert.deepEqual([...new Set(ipv4)],[expectedIp],'Relay and wildcard A records must point to the expected server');
    assert.deepEqual(ipv6,[],'This IPv4 deployment must not advertise another IPv6 endpoint');
    result.dns.push({host,ipv4,ipv6});
  }
  for(const path of ['/issue','/add']){
    const checked=await new Promise((resolve,reject)=>{
      const req=request(new URL(path,origin),{method:'GET',rejectUnauthorized:true},res=>{
        // Neither GET call issues credentials or registers a WireGuard peer.
        const certificate=res.socket.getPeerCertificate();
        let bytes=0;
        res.on('data',chunk=>{bytes+=chunk.length;if(bytes>4096)req.destroy(Error('Oversized API response'))});
        res.on('error',reject);
        res.on('end',()=>resolve({path,status:res.statusCode,certificate:{issuer:certificate.issuer?.CN,
          validFrom:certificate.valid_from,validTo:certificate.valid_to,fingerprint:certificate.fingerprint256}}));
      });
      req.on('error',reject);
      req.setTimeout(20000,()=>req.destroy(Error('Public TLS/API request timed out')));
      const deadline=setTimeout(()=>req.destroy(Error('Public DNS/TLS/API deadline exceeded')),30000);
      req.once('close',()=>clearTimeout(deadline));
      req.end();
    });
    assert.equal(checked.status,405,'Expected relay API, not an ICP redirect or other service');
    result.api.push(checked);
  }
  result.publicTlsVerified=true;
  console.log(JSON.stringify(result,null,2));
}catch(error){
  console.error(JSON.stringify({...result,error:error.code??error.message},null,2));
  process.exitCode=1;
}
