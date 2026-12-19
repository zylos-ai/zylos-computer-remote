import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { validateExecRequest, safeExecution, createExecRequests } from '../src/lib/command-exec.js';
import { execParams, parseArgs } from '../scripts/computer.js';
import { Hub, DeviceConn } from '../src/lib/hub.js';
import { startService, cli, postJSON, SimDevice, sleep } from './helpers.js';

const pause = { epoch: 'command-test', generation: 0, reason: null, emergency_stop: false };
const start = () => ({ device: 'owned', op: 'start', execution_id: crypto.randomUUID(), executable: '/usr/bin/node', argv: ['-e', 'process.stdout.write("own-fixture")'], cwd: '/tmp' });
const execution = id => ({ execution_id: id, state: 'running', stdout: '', stderr: '', exit_code: null, signal: null, pid: 100 });

test('command API and CLI reject implicit devices, remote principals, shell/env and unknown fields', () => {
  const body = start();
  assert.equal(validateExecRequest(body).execution_id, body.execution_id);
  assert.equal(validateExecRequest({...body,executable:'node'}).executable,'node');
  for (const change of [{device:undefined},{device:''},{principal:{authenticated:true}},{shell:true},{env:{TOKEN:'secret'}},{executable:'relative-binary'},{argv:'hello'},{argv:['a\0b']},{cwd:'relative'},{timeout_ms:300001},{max_output_bytes:1048577},{execution_id:'replay'},{execution_id:[body.execution_id]}]) assert.throws(() => validateExecRequest({...body,...change}), {code:'invalid_exec_request'});
  for (const op of ['status','cancel']) assert.throws(() => validateExecRequest({...body,op}));
  assert.equal(execParams(parseArgs(['exec',JSON.stringify({...body,device:undefined}),'--device','owned'])).device,'owned');
  for (const args of [['exec','{}'],['exec','{}','--device','a','--device','b'],['exec',JSON.stringify(body),'--device','a'],['exec','{}','--device','a','--app','bad']]) assert.throws(() => execParams(parseArgs(args)));
});

test('response sanitizer bounds output and strips paths, argv, raw errors and unknown metadata', () => {
  const id = crypto.randomUUID(), raw = {...execution(id), stdout:'你好', argv:['secret'], cwd:'/private', error:{message:'secret'}};
  const clean = safeExecution(raw,id);
  assert.deepEqual(safeExecution({execution_id:id,state:'outcome_unknown',output_available:false},id).stdout,'');
  assert.equal(safeExecution({...raw,output_available:false},id),null);
  assert.equal(safeExecution({execution_id:id,state:'archived',history_compacted:true,output_available:false},id).history_compacted,true);
  const retired = safeExecution({execution_id:id,state:'retired_previous_boot',stop_reason:'os_reboot',output_available:false,
    cleanup:{previous_process_lifetime_ended:true,external_effects_unproven:true}},id);
  assert.equal(retired.stop_reason,'os_reboot');
  assert.equal(retired.cleanup.external_effects_unproven,true);
  assert.equal(clean.stdout,'你好'); assert.equal(JSON.stringify(clean).includes('secret'),false);
  for (const corrupt of [{execution_id:crypto.randomUUID()},{state:'mystery'},{stdout:'x'.repeat(1048577)},{stdout:'你'.repeat(200000),stderr:'你'.repeat(200000)},{pid:1.5},{signal:'secret'}]) assert.equal(safeExecution({...raw,...corrupt},id),null);
});

test('exec.response correlation and capability refusal before send', async () => {
  const sent = [], hub = new Hub({callTimeoutMs:1000},{info(){}}), conn = new DeviceConn({readyState:1,send:x=>sent.push(JSON.parse(x))},'owned');
  hub.register(conn);
  const req = {call_id:'call',session_id:'s',op:'status'};
  assert.equal((await hub.dispatch('owned',req,'exec.request')).dispatch_state,'not_sent'); assert.equal(sent.length,0);
  conn.capabilities=['command_exec_v1'];
  const pending=hub.dispatch('owned',req,'exec.request');
  assert.equal(hub.deliver(conn,{call_id:'call',status:'ok'},'file.result'),false);
  assert.equal(hub.deliver(conn,{call_id:'call',status:'ok'}),false);
  assert.equal(hub.deliver(conn,{call_id:'call',status:'ok'},'exec.result'),true);
  assert.equal((await pending).result.status,'ok'); assert.equal(sent[0].type,'exec.request');
});

test('requests inject principal, block concurrent IDs, suppress revoked output and never retry timeout', async () => {
  let conn={capabilities:['command_exec_v1'],pause,state:'idle',authorization:{revision:1}}, finish, calls=[];
  const hub={live:()=>conn,session:()=>({id:'session'}),dispatch:async(...args)=>{calls.push(args);return new Promise(r=>finish=r);}};
  const run=createExecRequests({resolveDevice:()=>({device_id:'owned'}),hub});const body=start();
  const first=run(body); assert.equal((await run(body)).body.error.code,'exec_request_busy');
  assert.deepEqual(calls[0][1].principal,{authenticated:true,kind:'local_agent'}); assert.equal(calls[0][2],'exec.request');
  finish({result:{status:'ok',execution:execution(body.execution_id)}});assert.equal((await first).status_code,200);
  const changed=run(body);conn={...conn};finish({result:{status:'ok',execution:{...execution(body.execution_id),stdout:'private'}}});
  assert.equal((await changed).body.error.code,'exec_scope_changed');
  const timed=run(body); finish({error:'device_timeout',dispatch_state:'sent'});
  const result=await timed; assert.equal(result.body.dispatch_state,'unknown');assert.equal(result.body.automatic_replay_allowed,false);assert.equal(calls.length,3);
  conn.pause={...pause,reason:'user_pause'};assert.equal((await run(body)).body.error.code,'client_not_ready');
});

test('real authenticated HTTP / WS / CLI command path, output only in response, no public/proxy access', async () => {
  const svc=await startService(), dev=new SimDevice({baseURL:svc.deviceURL});const requests=[];const secret='COMMAND_OUTPUT_PRIVATE_792';
  try {
    await dev.pair((await cli(svc,['pair-code'])).json.code);await dev.connect({capabilities:['command_exec_v1']});
    dev.send('status',{state:'idle',pause});await sleep(50);
    dev.ws.on('message',raw=>{const m=JSON.parse(raw);if(m.type!=='exec.request')return;requests.push(m);dev.send('exec.result',{call_id:m.call_id,status:'ok',execution:{...execution(m.execution_id),stdout:secret}});});
    const body=start();delete body.device;
    const r=await cli(svc,['exec',JSON.stringify(body),'--device',dev.deviceId]);
    assert.equal(r.code,0,JSON.stringify(r));assert.equal(r.json.execution.stdout,secret);assert.equal(requests.length,1);assert.deepEqual(requests[0].principal,{authenticated:true,kind:'local_agent'});
    assert.equal(dev.authOK.capabilities.command_exec_v1,true);
    const status=await cli(svc,['exec',JSON.stringify({op:'status',execution_id:body.execution_id}),'--device',dev.deviceId]);assert.equal(status.code,0);
    assert.equal((await postJSON(svc.agentURL+'/v1/exec',{...body,device:dev.deviceId})).status,401);
    assert.equal((await postJSON(svc.agentURL+'/v1/exec',{...body,device:dev.deviceId},{'X-Computer-Remote-Token':svc.token(),'X-Forwarded-For':'127.0.0.1'})).status,403);
    assert.notEqual((await postJSON(svc.deviceURL+'/v1/exec',{...body,device:dev.deviceId})).status,200);
    dev.send('status',{state:'paused',pause:{...pause,generation:1,reason:'local_pause'}});await sleep(30);
    assert.equal((await cli(svc,['exec',JSON.stringify(body),'--device',dev.deviceId])).code,2);assert.equal(requests.length,2);
    assert.equal(svc.logs().includes(secret),false);
    const history=await cli(svc,['history','--device',dev.deviceId]);assert.equal(JSON.stringify(history).includes(secret),false);assert.equal(history.json.calls.length,0);
    const files=await fs.readdir(svc.dir);for(const name of files.filter(x=>/log/.test(x)))assert.equal((await fs.readFile(path.join(svc.dir,name),'utf8')).includes(secret),false);
  } finally {dev.close();await svc.stop();}
});

test('stdin requests are bounded, independently capability-gated and responses never expose input text', async () => {
  const body={device:'owned',op:'input',execution_id:crypto.randomUUID(),input_id:crypto.randomUUID(),data:'y\n',eof:false};
  assert.equal(validateExecRequest(body).data,'y\n');
  for(const change of [{data:'你'.repeat(6000)},{input_id:'bad'},{eof:1},{data:''},{shell:true}])assert.throws(()=>validateExecRequest({...body,...change}));
  assert.equal(validateExecRequest({...body,data:'',eof:true}).eof,true);
  let calls=0;const conn={capabilities:['command_exec_v1'],pause,state:'idle'};
  const hub={live:()=>conn,session:()=>({id:'s'}),dispatch:async()=>{calls++;return{result:{status:'ok',execution:{...execution(body.execution_id),stdin_mode:'pipe',stdin_state:'open',input_bytes:2,last_input:{input_id:body.input_id,state:'written',bytes:2,eof:false,data:'secret'}}}}}};
  const run=createExecRequests({resolveDevice:()=>({device_id:'owned'}),hub});
  assert.equal((await run(body)).status_code,426);assert.equal(calls,0);
  conn.capabilities.push('command_exec_stdin_v1');const r=await run(body);assert.equal(r.status_code,200);assert.equal(r.body.execution.last_input.state,'written');assert.equal(JSON.stringify(r).includes('secret'),false);
  for(const last of [{input_id:'bad'},{bytes:16385},{state:'other'},{eof:'yes'}])assert.equal(safeExecution({...r.body.execution,last_input:{...r.body.execution.last_input,...last}},body.execution_id),null);
});

test('command scope and start budget are independent of GUI session rotation and polling', async () => {
  let now = 0;
  const conn = { capabilities: ['command_exec_v1'], pause, state: 'idle' };
  const hub = new Hub({callTimeoutMs:1000, sessionIdleMs:100, actionsPerMinute:1}, {info(){}});
  hub.live = () => conn;
  const requests = [];
  hub.dispatch = async (_, req) => {
    requests.push(req);
    return {result:{status:'ok',execution:execution(req.execution_id)}};
  };
  const run = createExecRequests({resolveDevice:()=>({device_id:'owned'}),hub,now:()=>now});
  const body = start();
  const gui = hub.session('owned',1,now);
  assert.equal((await run(body)).status_code,200);
  assert.equal(hub.sessions.get('owned').lastUsed,0);
  now = 101;
  const rotated = hub.session('owned',1,now);
  assert.notEqual(rotated.id,gui.id);
  now = 102;
  assert.equal((await run({device:'owned',op:'status',execution_id:body.execution_id})).status_code,200);
  assert.equal(hub.sessions.get('owned').lastUsed,101);
  assert.equal(requests[0].session_id,requests[1].session_id);
  assert.notEqual(requests[0].session_id,rotated.id);
  assert.equal((await run(start())).body.error.code,'rate_limited');
  assert.equal(hub.session('owned',1,now).rateLimited,true);
  now = 60001;
  assert.equal((await run(start())).status_code,200);
});

test('known pre-dispatch Desktop refusals preserve code and distinguish ambiguous results', async () => {
  const conn = { capabilities: ['command_exec_v1'], pause, state: 'idle' };
  let error;
  const hub = { live:()=>conn, dispatch:async()=>({result:{status:'error',error:{code:error}}}) };
  const run = createExecRequests({resolveDevice:()=>({device_id:'owned'}),hub});
  for (const [code,status] of [['command_execution_disabled',403],['invalid_command_request',400],
    ['duplicate_execution_id',409],['command_claim_capacity',429],['execution_not_found',409]]) {
    error = code;
    const result = await run(start());
    assert.equal(result.status_code,status);
    assert.equal(result.body.error.code,code);
    assert.equal(result.body.dispatch_state,'not_sent');
    assert.equal(result.body.automatic_replay_allowed,false);
  }
  for (const code of ['command_execution_failed','command_execution_revoked','unrecognized']) {
    error = code;
    const result = await run(start());
    assert.equal(result.body.dispatch_state,'unknown');
  }
});
