import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { EventEmitter } from 'node:events';
import crypto from 'node:crypto';
import { startService, cli, sleep } from './helpers.js';

const peerRoot = process.env.COMPUTER_REMOTE_DESKTOP_PEER_ROOT;
test('real CLI HTTP WS desktop controller command runtime executes only own fixtures and settles',
  { skip: !peerRoot ? 'Set COMPUTER_REMOTE_DESKTOP_PEER_ROOT to command-capable desktop checkout' : false }, async () => {
    const load = p => import(pathToFileURL(path.join(peerRoot,p)).href);
    const [{AppController},{pair,memoryStore}] = await Promise.all([load('src/core/controller.js'),load('src/core/identity.js')]);
    const svc=await startService();let ctl;
    class Helper extends EventEmitter {info={capabilities:[]}; request(){assert.fail('command used native helper');}}
    const until=async fn=>{for(let i=0;i<200;i++){const r=await fn();if(r)return r;await sleep(10);}assert.fail('command fixture did not settle');};
    try {
      const identity=await pair({server:svc.deviceURL,code:(await cli(svc,['pair-code'])).json.code,deviceName:'Owned command fixture',clientVersion:'test-command'});
      const audit=path.join(svc.dir,'client-audit'), journal=path.join(svc.dir,'client-command-journal');
      ctl=new AppController({helper:new Helper(),identityStore:memoryStore(identity.toJSON()),grantStore:memoryStore({}),auditDir:audit,commandJournalDir:journal,commandExecutionEnabled:true,
        ui:{ask(){assert.fail('unexpected UI permission');},confirm(){assert.fail('unexpected UI confirmation');},appName:x=>x,overlayHide(){}}});
      ctl.connect();await until(()=>ctl.conn==='online');
      await until(async()=> (await cli(svc,['devices'])).json.devices[0].capabilities.includes('command_exec_v1'));
      const send=async req=>cli(svc,['exec',JSON.stringify(req),'--device',identity.deviceID]);
      const finish=async id=>until(async()=>{const r=await send({op:'status',execution_id:id});assert.equal(r.code,0,JSON.stringify(r));return ['claimed','starting','running','stopping'].includes(r.json.execution.state)?null:r.json.execution;});
      const id=crypto.randomUUID(), req={op:'start',execution_id:id,executable:'node',argv:['-e','process.stdout.write("OWN_NODE_STDOUT_771");process.stderr.write("OWN_NODE_STDERR_772")'],cwd:svc.dir};
      const started=await send(req);assert.equal(started.code,0,JSON.stringify(started));
      const done=await finish(id);assert.equal(done.stdout,'OWN_NODE_STDOUT_771');assert.equal(done.stderr,'OWN_NODE_STDERR_772');assert.equal(done.exit_code,0);assert.equal(done.cleanup.owned_process_group_absent,true);
      assert.equal((await send(req)).json.error.code,'duplicate_execution_id');
      const long=crypto.randomUUID();assert.equal((await send({...req,execution_id:long,argv:['-e','setInterval(()=>{},1000)']})).code,0);
      assert.equal((await send({op:'cancel',execution_id:long})).code,0);
      const cancelled=await finish(long);assert.equal(cancelled.state,'cancelled');assert.equal(cancelled.cleanup.owned_process_group_absent,true);
      const interactive=crypto.randomUUID();
      const script='const rl=require("node:readline").createInterface({input:process.stdin});console.log("confirm?");rl.on("line",s=>console.log("reply="+s));rl.on("close",()=>console.log("closed"))';
      assert.equal((await send({...req,execution_id:interactive,stdin_mode:'pipe',argv:['-e',script]})).code,0);
      await until(async()=>{const r=await send({op:'status',execution_id:interactive});assert.equal(r.code,0);return r.json.execution.stdout.includes('confirm?')&&r.json.execution.state==='running';});
      const input={op:'input',execution_id:interactive,input_id:crypto.randomUUID(),data:'OWN_INPUT_你好\n'};
      const ack=await send(input);assert.equal(ack.code,0,JSON.stringify(ack));assert.equal(ack.json.execution.last_input.state,'written');
      assert.equal((await send(input)).json.error.code,'duplicate_input_id');
      await until(async()=>{const r=await send({op:'status',execution_id:interactive});return r.json.execution.stdout.includes('reply=OWN_INPUT_你好');});
      assert.equal((await send({...input,input_id:crypto.randomUUID(),data:'',eof:true})).code,0);
      const interactiveDone=await finish(interactive);assert.equal(interactiveDone.exit_code,0);assert.equal(interactiveDone.stdin_state,'closed');assert.equal(interactiveDone.cleanup.owned_process_group_absent,true);
      ctl.setCommandExecutionEnabled(false);assert.equal((await send({op:'start',execution_id:crypto.randomUUID(),executable:'node',argv:['-e','process.exit(0)'],cwd:svc.dir})).code,2);
      ctl.setCommandExecutionEnabled(true);ctl.setPaused(true);
      await until(async()=> (await cli(svc,['devices'])).json.devices[0].pause.reason==='local_pause');
      assert.equal((await send({op:'status',execution_id:id})).code,2);
      assert.equal(ctl.commandExecutor.snapshot().active,0);
      const logs=fs.readdirSync(audit).map(n=>fs.readFileSync(path.join(audit,n),'utf8')).join('')+svc.logs()+fs.readdirSync(journal).map(n=>fs.readFileSync(path.join(journal,n),'utf8')).join('');
      assert.equal(logs.includes('OWN_INPUT_你好'),false);assert.equal(logs.includes('OWN_NODE_STDOUT_771'),false);assert.equal(logs.includes('OWN_NODE_STDERR_772'),false);
    } finally {await ctl?.commandExecutor?.cancelAll('test_cleanup');ctl?.gateway?.stop();await svc.stop();}
  });
