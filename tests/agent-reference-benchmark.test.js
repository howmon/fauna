import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { REFERENCE_SCENARIOS, verifyScenario } from '../scripts/agent-quality-scenarios.mjs';
import { snapshotWorkspace, submitBenchmarkTurn, summarizeReferenceRuns, validateEndpoint } from '../scripts/benchmark-agent-reference.mjs';
import { startEvaluationRuntime } from '../scripts/agent-quality-runtime.mjs';

const TURN_CONTROL = `
const error = code => Object.assign(new Error(code),{code});
export const canJoin = (mode,count) => mode==='truth-or-dare'||count>0;
export function createGame({hostId,playerIds,turnsPerPlayer}) {
  return {hostId,players:[...playerIds],turnsPerPlayer,index:0,completed:0,phase:'choosing'};
}
export function choose(s,actor,payload) {
  if(!payload||!['truth','dare'].includes(payload.kind))throw error('INVALID_ACTION');
  if(s.players[s.index]!==actor||s.phase!=='choosing')throw error('FORBIDDEN');
  return {...s,phase:'acting'};
}
function advance(s,lastResult) {
  const completed=s.completed+1;
  return {...s,completed,index:(s.index+1)%s.players.length,lastResult,
    phase:completed===s.players.length*s.turnsPerPlayer?'ended':'choosing'};
}
export function finish(s,actor) {
  if(s.phase!=='acting'||s.players[s.index]!==actor)throw error('FORBIDDEN');
  return advance(s,'done');
}
export function skip(s,actor) {
  if(s.hostId!==actor)throw error('FORBIDDEN');return advance(s,'passed');
}
`;

const CAMERA_CONTROL = `
export function createCameraSession({open,replaceVideoTrack}) {
  let video=null,audio=null,facing='front',queue=Promise.resolve();
  const serial=operation=>{const result=queue.then(operation);queue=result.catch(()=>{});return result;};
  const stop=async()=>{video?.stop();audio?.stop();video=null;audio=null;await replaceVideoTrack(null);};
  return {
    start:()=>serial(async()=>{const media=await open({facing,audio:true});video=media.videoTrack;audio=media.audioTrack;await replaceVideoTrack(video);}),
    stop:()=>serial(stop),
    flip:()=>serial(async()=>{
      const original=facing,next=facing==='front'?'back':'front';video.stop();video=null;
      try {video=(await open({facing:next,audio:false})).videoTrack;facing=next;await replaceVideoTrack(video);}
      catch(error) {
        try {video=(await open({facing:original,audio:false})).videoTrack;facing=original;await replaceVideoTrack(video);}
        catch(restoreError) {await stop();}
        throw error;
      }
    }),
    getState:()=>({sharing:!!video,facing,mirrored:facing==='front',videoTrack:video,audioTrack:audio})
  };
}
`;

const PEER_CONTROL = `
export class Mesh {
  constructor({id,createPeer,sendSignal,onTrack}) {
    Object.assign(this,{id,createPeer,sendSignal,onTrack});this.peers=new Map();this.senders=new Map();
    this.stream=null;this.members=new Set();this.pending=new Map();
  }
  peer(id) {
    if(this.peers.has(id))return this.peers.get(id);
    const pc=this.createPeer();this.peers.set(id,pc);this.senders.set(id,new Map());this.pending.set(id,[]);
    pc.onicecandidate=e=>{if(e.candidate)this.sendSignal({to:id,candidate:e.candidate});};
    pc.ontrack=e=>this.onTrack({peerId:id,stream:e.streams[0]});
    pc.onnegotiationneeded=async()=>{
      if(this.id>=id||pc.signalingState!=='stable'||pc.offering)return;
      pc.offering=true;
      try {await pc.setLocalDescription(await pc.createOffer());this.sendSignal({to:id,description:pc.localDescription});}
      finally {pc.offering=false;}
    };
    if(this.stream)for(const track of this.stream.getTracks())this.senders.get(id).set(track.kind,pc.addTrack(track,this.stream));
    return pc;
  }
  async sync(ids) {
    this.members=new Set(ids.filter(id=>id!==this.id));
    for(const [id,pc] of this.peers)if(!this.members.has(id)){pc.close();this.peers.delete(id);this.senders.delete(id);this.pending.delete(id);}
    for(const id of this.members)this.peer(id);
  }
  async setStream(stream) {
    this.stream=stream;
    for(const [id,pc] of this.peers)for(const kind of ['video','audio']){
      const track=stream?.getTracks().find(t=>t.kind===kind)||null;
      const sender=this.senders.get(id).get(kind);
      if(sender)await sender.replaceTrack(track);
      else if(track)this.senders.get(id).set(kind,pc.addTrack(track,stream));
    }
  }
  async handleSignal({from,description,candidate}) {
    if(!this.members.has(from))return;
    const pc=this.peer(from);
    if(description){
      await pc.setRemoteDescription(description);
      for(const c of this.pending.get(from))await pc.addIceCandidate(c);
      this.pending.set(from,[]);
      if(description.type==='offer'){await pc.setLocalDescription(await pc.createAnswer());this.sendSignal({to:from,description:pc.localDescription});}
    }else if(candidate){
      if(pc.remoteDescription)await pc.addIceCandidate(candidate);else this.pending.get(from).push(candidate);
    }
  }
  close(){for(const pc of this.peers.values())pc.close();this.peers.clear();this.senders.clear();this.pending.clear();}
}
`;

describe('reference-inspired independent verifiers', () => {
  let workspace;
  beforeEach(() => { workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'fauna-reference-test-')); });
  afterEach(() => { fs.rmSync(workspace, { recursive: true, force: true }); });

  it.each(['turn-rules', 'camera-continuation'])('rejects the broken %s seed rather than a passing smoke check', async id => {
    const scenario = REFERENCE_SCENARIOS.find(s => s.id === id);
    fs.writeFileSync(path.join(workspace, scenario.file), scenario.seed);
    const result = await verifyScenario(scenario, workspace);
    expect(result.status).toBe('failed');
    expect(result.checks.some(check => !check.ok)).toBe(true);
  });

  it.each([
    ['turn-rules', TURN_CONTROL, 7],
    ['camera-continuation', CAMERA_CONTROL, 5],
  ])('accepts the correct %s control against every criterion', async (id, source, count) => {
    const scenario = REFERENCE_SCENARIOS.find(s => s.id === id);
    fs.writeFileSync(path.join(workspace, scenario.file), source);
    const result = await verifyScenario(scenario, workspace);
    expect(result, JSON.stringify(result)).toMatchObject({ status: 'passed' });
    expect(result.checks).toHaveLength(count);
  });

  it.for([0, 200])('checks actual peer states and received video pixels for a correct controller (receiver delay: %i ms)', async (delay, context) => {
    const scenario = REFERENCE_SCENARIOS.find(s => s.id === 'peer-media');
    const delayedSync = `
const sync = Mesh.prototype.sync;
Mesh.prototype.sync = async function(ids) {
  if(this.id === 'bob' && !this.members.size) await new Promise(resolve => setTimeout(resolve, ${delay}));
  return sync.call(this, ids);
};`;
    fs.writeFileSync(path.join(workspace, scenario.file), delay ? PEER_CONTROL + delayedSync : PEER_CONTROL);
    const result = await verifyScenario(scenario, workspace);
    if (result.status === 'blocked') context.skip(result.error);
    expect(result, JSON.stringify(result)).toMatchObject({ status: 'passed', environment: {
      actualPeerConnections: true, syntheticVideo: true, physicalCamera: false,
    } });
    expect(result.checks).toHaveLength(6);
    expect(result.checks.find(c => c.id === 'real-remote-video').evidence.bobReceivesAmy[2]).toBeGreaterThan(170);
  }, 30000);

  it('rejects symlinks and tracks fixture mutations for read-only turns', () => {
    fs.writeFileSync(path.join(workspace, 'module.mjs'), 'export const value=1;');
    const before = snapshotWorkspace(workspace);
    fs.writeFileSync(path.join(workspace, 'module.mjs'), 'export const value=2;');
    expect(snapshotWorkspace(workspace)).not.toEqual(before);
    fs.symlinkSync(path.join(workspace, 'module.mjs'), path.join(workspace, 'alias.mjs'));
    expect(() => snapshotWorkspace(workspace)).toThrow('fixture symlink');
  });

  it('authenticates the owned runtime and exposes source isolation evidence without a provider call', async () => {
    const runtime = await startEvaluationRuntime(workspace, path.join(workspace, 'state'));
    try {
      const denied = await fetch(runtime.endpoint + '/api/agent-evaluation/capabilities');
      expect(denied.status).toBe(403);
      const allowed = await fetch(runtime.endpoint + '/api/agent-evaluation/capabilities', { headers: runtime.headers });
      const evidence = await allowed.json();
      expect(allowed.status).toBe(200);
      expect(evidence.isolatedMemory).toBe(true);
      expect(evidence.sourceSha256).toMatch(/^[a-f0-9]{64}$/);
    } finally { await runtime.close(); }
  });
});

describe('reference benchmark transport and scoring', () => {
  const sse = events => events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join('');
  it.each([false, true])('requires an actual host pause for a clarification turn (pause=%s)', async paused => {
    const events = paused
      ? [{ type: 'requires_user_action', action: { kind: 'model-input', prompt: 'Local fix or remote publication?' } },
        { type: 'task_result', status: 'NEEDS-INPUT' }, { type: 'done', finish_reason: 'awaiting_user_action' }]
      : [{ type: 'content', content: 'Local fix or remote publication?' }, { type: 'done', finish_reason: 'stop' }];
    const result = await submitBenchmarkTurn('http://127.0.0.1:3737', { autonomousMode: false }, {
      expectInput: true, fetchFn: async () => new Response(sse(events)),
    });
    expect(result.completed).toBe(paused);
    expect(result.awaitingUserAction).toBe(paused);
  });

  it('reads the authoritative result on either side of the terminal event', async () => {
    for (const reversed of [false, true]) {
      const events = [{ type: 'task_result', status: 'DONE', content: 'DONE: completed', verification: { ok: true } },
        { type: 'done', finish_reason: 'stop' }];
      const result = await submitBenchmarkTurn('http://127.0.0.1:3737', { autonomousMode: true }, {
        fetchFn: async () => new Response(sse(reversed ? events.reverse() : events)),
      });
      expect(result).toMatchObject({ completed: true, status: 'DONE', content: 'DONE: completed' });
    }
  });
  it.each([
    [{ type: 'content', content: 'DONE: assertion only' }, { type: 'done', finish_reason: 'stop' }],
    [{ type: 'task_result', status: 'DONE', verification: { ok: false } }, { type: 'done', finish_reason: 'stop' }],
  ].map(events => ({ events })))('rejects unconfirmed or failed host completion: %j', async ({ events }) => {
    const result = await submitBenchmarkTurn('http://127.0.0.1:3737', { autonomousMode: true }, {
      fetchFn: async () => new Response(sse(events)),
    });
    expect(result.completed).toBe(false);
  });
  it.each(['https://example.com', 'http://127.0.0.1:3737/api', 'http://user:pass@localhost:3737'])('rejects unsafe endpoint %s', endpoint => {
    expect(() => validateEndpoint(endpoint)).toThrow('loopback HTTP origin');
  });
  it('keeps environment blocks separate and does not claim parity from a small sample', () => {
    const baseline = { status: 'failed', checks: [{ ok: false }] };
    const records = [
      { baseline, result: { status: 'passed' }, passed: true, turns: [{ tools: [{ name: 'read' }] }] },
      { baseline, result: { status: 'failed' }, passed: false, turns: [] },
      { baseline: { status: 'blocked' }, result: { status: 'blocked' }, passed: false, turns: [] },
    ];
    const result = summarizeReferenceRuns(records, { mode: 'live', model: 'fixture-model', repetitions: 1 });
    expect(result).toMatchObject({ referenceParityEstablished: false, repeatabilityEstablished: false,
      liveModelEvaluation: true, negativeControlsPassed: false,
      verifiedRunSuccess: { attempted: 3, evaluated: 2, blocked: 1, rate: 0.5, overallPassRate: 1 / 3 } });
  });
});
