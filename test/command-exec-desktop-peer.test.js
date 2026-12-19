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
    const svc=await startService({COMPUTER_REMOTE_SESSION_IDLE_MS:'2000'});let ctl;
    class Helper extends EventEmitter {info={capabilities:[]}; request(method){if(method==='apps')return {apps:[],inventory_complete:true,omitted_app_count:0};assert.fail('unexpected helper '+method);}}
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
      const guiBefore=await cli(svc,['apps','--device',identity.deviceID]);assert.equal(guiBefore.code,0,JSON.stringify(guiBefore));
      const started=await send(req);assert.equal(started.code,0,JSON.stringify(started));
      const done=await finish(id);assert.equal(done.stdout,'OWN_NODE_STDOUT_771');assert.equal(done.stderr,'OWN_NODE_STDERR_772');assert.equal(done.exit_code,0);assert.equal(done.cleanup.owned_process_group_absent,true);
      const duplicate=await send(req);assert.equal(duplicate.json.error.code,'duplicate_execution_id');assert.equal(duplicate.json.dispatch_state,'not_sent');
      await sleep(2100);
      const guiAfter=await cli(svc,['apps','--device',identity.deviceID]);assert.equal(guiAfter.code,0,JSON.stringify(guiAfter));
      assert.notEqual(guiBefore.json.session_id,guiAfter.json.session_id);
      const postIdle=await send({op:'status',execution_id:id});assert.equal(postIdle.code,0,JSON.stringify(postIdle));
      assert.equal(postIdle.json.execution.stdout,done.stdout);
      assert.equal(postIdle.json.session_id,started.json.session_id);
      assert.notEqual(postIdle.json.session_id,guiAfter.json.session_id);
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
      // Force the real Desktop journal's compaction path, then query its archive.
      const executor=ctl.commandExecutor;
      const record=executor.journal.records.get(id);
      executor.journal.maxRecords=1;
      executor.journal.maintain();
      executor.completed.delete(id);
      const archived=await send({op:'status',execution_id:id});
      assert.equal(archived.code,0,JSON.stringify(archived));assert.equal(archived.json.execution.state,'archived');
      assert.equal(archived.json.execution.history_compacted,true);
      assert.equal(archived.json.execution.output_available,false);
      // Seed a durable unresolved metadata claim from a prior simulated boot.
      // This does not create a process; the real journal retires the old claim.
      const {CommandJournal}=await load('src/core/command-journal.js');
      const priorBoot=crypto.randomUUID(), nextBoot=crypto.randomUUID(), retiredId=crypto.randomUUID();
      executor.journal.maxRecords=1000;
      executor.journal.persist({execution_id:retiredId,owner_hash:record.owner_hash,
        state:'claimed',started_at:new Date().toISOString(),boot_session_id:priorBoot,
        cleanup:null},true);
      executor.journal=new CommandJournal({dir:journal,bootSessionId:()=>nextBoot});
      const retired=await send({op:'status',execution_id:retiredId});
      assert.equal(retired.code,0,JSON.stringify(retired));assert.equal(retired.json.execution.state,'retired_previous_boot');
      assert.equal(retired.json.execution.stop_reason,'os_reboot');
      assert.equal(retired.json.execution.cleanup.previous_process_lifetime_ended,true);
      assert.equal(retired.json.execution.cleanup.external_effects_unproven,true);
      ctl.setCommandExecutionEnabled(false);const disabled=await send({op:'start',execution_id:crypto.randomUUID(),executable:'node',argv:['-e','process.exit(0)'],cwd:svc.dir});
      assert.equal(disabled.code,2);assert.equal(disabled.json.error.code,'command_execution_disabled');
      assert.equal(disabled.json.dispatch_state,'not_sent');
      ctl.setCommandExecutionEnabled(true);ctl.setPaused(true);
      await until(async()=> (await cli(svc,['devices'])).json.devices[0].pause.reason==='local_pause');
      assert.equal((await send({op:'status',execution_id:id})).code,2);
      assert.equal(ctl.commandExecutor.snapshot().active,0);
      const logs=fs.readdirSync(audit).map(n=>fs.readFileSync(path.join(audit,n),'utf8')).join('')+svc.logs()+fs.readdirSync(journal).map(n=>fs.readFileSync(path.join(journal,n),'utf8')).join('');
      assert.equal(logs.includes('OWN_INPUT_你好'),false);assert.equal(logs.includes('OWN_NODE_STDOUT_771'),false);assert.equal(logs.includes('OWN_NODE_STDERR_772'),false);
    } finally {await ctl?.commandExecutor?.cancelAll('test_cleanup');ctl?.gateway?.stop();await svc.stop();}
  });
