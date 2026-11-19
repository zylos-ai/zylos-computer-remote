import test from 'node:test';
import assert from 'node:assert/strict';
import { startService, cli, SimDevice, sleep, postJSON } from './helpers.js';

test('real gateway and CLI preserve explicit bounded deep AX reads and reject oversized wire requests', async () => {
  const svc = await startService();
  const device = new SimDevice({ baseURL: svc.deviceURL });
  try {
    const code = (await cli(svc, ['pair-code'])).json.code;
    assert.equal((await device.pair(code)).status, 200);
    assert.ok((await device.connect()).authOK);
    await sleep(30);
    device.respond = req => ({ status:'ok', executed:1, ax_snapshot:{
      target:{bundle_id:'owned.test',pid:42}, limits:{max_depth:req.actions[0].max_depth,max_nodes:req.actions[0].max_nodes},
      complete:true,nodes:Array.from({length:512},(_,i)=>({ref:`owned:${i}`,role:'AXGroup'})) } });
    const action = {type:'ax_snapshot',bundle_id:'owned.test',pid:42,window_id:'axw:42:0',max_depth:25,max_nodes:1024,timeout_ms:2500};
    const result = await cli(svc, ['act', JSON.stringify([action]), '--no-screenshot']);
    assert.equal(result.code, 0, JSON.stringify(result.json));
    assert.equal(result.json.ax_snapshot.nodes.length,512);
    assert.deepEqual(result.json.ax_snapshot.limits,{max_depth:25,max_nodes:1024});
    assert.deepEqual(device.requests.at(-1).actions[0],action);
    const count = device.requests.length;
    for (const over of [{max_depth:33},{max_nodes:1025}]) {
      const response = await postJSON(svc.agentURL+'/v1/execute', {action:'computer.batch',params:{actions:[{...action,...over}],screenshot_after:false}} , {'X-Computer-Remote-Token':svc.token()});
      assert.equal(response.json.body?.error || response.json.status,'invalid_actions',JSON.stringify(response.json));
    }
    assert.equal(device.requests.length,count,'Rejected wire requests do not reach the simulated Mac');
  } finally { device.close(); await svc.stop(); }
});
