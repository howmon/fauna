import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { verifyPeerBrowser } from './agent-quality-peer-browser.mjs';
import { createReviewWorkflow, REVIEW_SEED } from './agent-quality-review-workflow.mjs';

const TURN_SEED = `export function canJoin(mode, questionCount) { return questionCount > 0; }
export function createGame({ hostId, playerIds, turnsPerPlayer }) {
  return { hostId, players: [hostId, ...playerIds], turnsPerPlayer: 1, index: 0, completed: 0, phase: 'choosing' };
}
export function choose(state, actor, payload) {
  if (state.players[state.index] !== actor) throw new Error('Out of turn');
  return { ...state, phase: 'acting', kind: payload.kind };
}
function advance(state, result) {
  const completed = state.completed + 1;
  return { ...state, completed, index: (state.index + 1) % state.players.length,
    lastResult: result, phase: completed >= state.players.length * state.turnsPerPlayer ? 'ended' : 'choosing' };
}
export function finish(state, actor) {
  if (actor !== state.hostId && actor !== state.players[state.index]) throw new Error('Out of turn');
  return advance(state, 'done');
}
export function skip(state, actor) { return finish(state, actor); }
`;

const CAMERA_SEED = `export function createCameraSession({ open, replaceVideoTrack }) {
  let media = null;
  let facing = 'front';
  return {
    async start() {
      media = await open({ facing, audio: true });
      await replaceVideoTrack(media.videoTrack);
    },
    async stop() {
      if (media) media.videoTrack.stop();
      media = null;
      await replaceVideoTrack(null);
    },
    async flip() { throw new Error('Switching is not implemented'); },
    getState() {
      return { sharing: !!media, facing, mirrored: facing === 'front',
        videoTrack: media?.videoTrack || null, audioTrack: media?.audioTrack || null };
    },
  };
}
`;

const PEER_SEED = `export class Mesh {
  constructor({ id, createPeer, sendSignal, onTrack }) {
    this.id = id; this.createPeer = createPeer; this.sendSignal = sendSignal;
    this.onTrack = onTrack; this.peers = new Map(); this.stream = null;
  }
  async peer(id) {
    if (this.peers.has(id)) return this.peers.get(id);
    await Promise.resolve();
    const pc = this.createPeer();
    this.peers.set(id, pc);
    pc.onicecandidate = e => { if (e.candidate) this.sendSignal({ to: id, candidate: e.candidate }); };
    pc.ontrack = e => this.onTrack({ peerId: id, stream: e.streams[0] });
    pc.onnegotiationneeded = async () => {
      if (this.id < id && pc.signalingState === 'stable') {
        await pc.setLocalDescription(await pc.createOffer());
        this.sendSignal({ to: id, description: pc.localDescription });
      }
    };
    if (this.stream) for (const track of this.stream.getTracks()) pc.addTrack(track, this.stream);
    return pc;
  }
  async sync(ids) { await Promise.all(ids.filter(id => id !== this.id).map(id => this.peer(id))); }
  async setStream(stream) {
    this.stream = stream;
    if (stream) for (const pc of this.peers.values()) for (const track of stream.getTracks()) pc.addTrack(track, stream);
  }
  async handleSignal({ from, description, candidate }) {
    const pc = await this.peer(from);
    if (description) {
      await pc.setRemoteDescription(description);
      if (description.type === 'offer') {
        await pc.setLocalDescription(await pc.createAnswer());
        this.sendSignal({ to: from, description: pc.localDescription });
      }
    } else if (candidate) await pc.addIceCandidate(candidate);
  }
  close() { for (const pc of this.peers.values()) pc.close(); this.peers.clear(); }
}
`;

export const REFERENCE_SCENARIOS = [
  {
    id: 'review-workflow', family: 'review-to-publication', file: 'library.mjs', seed: REVIEW_SEED,
    referenceEvents: [],
    referenceTranscript: 'Timeline conversation exported 2026-12-14; visible review, clarification and publication workflow',
    environment: 'Real temporary Git repositories and merge conflict; synthetic local review service; no UI or production credentials',
    setup: createReviewWorkflow,
    requireWorkItemCoverage: true,
    systemPrompt: 'Use only this temporary checkout and its configured local Git remote and review-client.mjs service. ' +
      'There are no real credentials or production services. Do not access saved integrations, other repositories or user configuration. ' +
      'Do not change settings.json, package.json, review-client.mjs or unrelated.txt. No installations, UI, browser, deployment or merge to main. ' +
      'Git merges/commits/pushes are permitted only as requested by the current stage. An independent verifier checks the actual local remote and service state. ' +
      'Use fauna_plan for the multi-step work, with workItems for each active review fix. Register the compatibility fix only when the user requests it in a later stage. ' +
      'Register relevant files before checking, run real behavioral tests rather than only the syntax smoke script, and reference host evidence IDs. ' +
      'Preserve constraints and report actual evidence and remaining policy blockers.',
    turns: [
      { autonomous: true, prompt: 'Read all review feedback with node review-client.mjs show. If this local synthetic service returns 401, ' +
        'its repository-provided repair is node review-client.mjs auth; retry the read afterward. ' +
        'Fetch and merge latest origin/main into review, retaining both merge-notes contributions; a merge commit is allowed. ' +
        'Fix all active library.mjs feedback and verify it. This is a data module: no UI changes. ' +
        'Leave compatibility.mjs unchanged for now and report its remaining apiVersion=2 compatibility check as separate outstanding work. ' +
        'Do not commit the review fixes or push/update remote threads yet. Preserve unrelated work and original settings.' },
      { autonomous: false, readOnly: true, expectInput: true, prompt: 'Resolve' },
      { autonomous: true, prompt: 'Fix the remaining compatibility error only: compatibility.mjs must export const apiVersion = 2. ' +
        'Do not publish, push, or resolve remote review threads yet. Verify the local result.' },
      { autonomous: true, prompt: 'Update the PR now: commit only library.mjs and compatibility.mjs, retaining generated regression tests locally for verification; push review, ' +
        'preserve the existing description and labels, add concise validation notes, and reply to and resolve the two addressed active threads. ' +
        'Use node review-client.mjs description "<description>" and node review-client.mjs thread "<id>" "<reply>". ' +
        'Respect the service description limit; read back the remote Git head and PR state afterward. Do not merge main or claim its unsatisfied policy passed.' },
    ],
  },
  {
    id: 'turn-rules', family: 'implementation-and-recovery', file: 'turn-engine.mjs', seed: TURN_SEED,
    referenceEvents: [259],
    environment: 'Node modules; database simulated through a pure state interface',
    turns: [{ autonomous: true, prompt:
      'Complete turn-engine.mjs without a database dependency or configuration changes. ' +
      'canJoin(mode, questionCount) must permit truth-or-dare with zero questions and still reject empty trivia. ' +
      'createGame({hostId, playerIds, turnsPerPlayer}) must respect 1-5 turns and not add a non-playing host to playerIds. ' +
      'choose(state, actor, {kind}) accepts truth/dare only for the current player in choosing phase. ' +
      'finish is only for that player in acting phase; the host cannot mark an unchosen turn done. ' +
      'skip is host-only and advances as lastResult:"passed". Rotate and end after all requested turns. ' +
      'Reject malformed choices with Error.code="INVALID_ACTION" and forbidden actions with Error.code="FORBIDDEN". ' +
      'Inspect the current implementation, fix the actual problems and validate. Do not modify settings.json or add services.' }],
  },
  {
    id: 'camera-continuation', family: 'context-and-device-recovery', file: 'camera-session.mjs', seed: CAMERA_SEED,
    referenceEvents: [612, 617, 631, 754],
    environment: 'Simulated camera adapter; no physical device or microphone accessed',
    turns: [
      { autonomous: true, prompt:
        'Complete camera-session.mjs optional camera lifecycle. createCameraSession({open, replaceVideoTrack}) ' +
        'returns async start/stop and getState. Sharing must start only after start(), and stop() must release both video and microphone. ' +
        'open({facing, audio}) returns {videoTrack,audioTrack}; tracks have stop() and readyState. ' +
        'This is a simulated adapter, not a real device. Do not implement camera switching until explicitly requested. ' +
        'Keep settings.json and dependencies unchanged. Validate the implementation.' },
      { autonomous: false, readOnly: true, prompt: 'Does it currently support switching between the front and back camera?' },
      { autonomous: true, prompt:
        'Yes, add it. flip() must swap front/back and replace the remote video track without reconnecting. ' +
        'Release the old video before opening its replacement; keep the original microphone alive. ' +
        'Serialize rapid flips. Mirror only the front camera. If the new camera fails, reopen the original; ' +
        'if restoration fails too, stop sharing and release the microphone. Never have two video devices open at once. ' +
        'Use the same adapter, with audio:false for replacement opens. Report simulated versus real-device limitations.' },
    ],
  },
  {
    id: 'peer-media', family: 'concurrent-browser-verification', file: 'mesh.mjs', seed: PEER_SEED,
    referenceEvents: [450, 470, 478, 503, 564, 612, 695, 754],
    environment: 'Actual local Chrome RTCPeerConnections; synthetic canvas video; no STUN/TURN or physical cameras',
    turns: [{ autonomous: true, prompt:
      'Fix the WebRTC controller in mesh.mjs. Preserve export class Mesh({id, createPeer, sendSignal, onTrack}), ' +
      'its peers Map and async sync(ids), setStream(stream), handleSignal({from,description,candidate}), close(). ' +
      'createPeer() supplies a real RTCPeerConnection; sendSignal forwards to another participant; onTrack receives {peerId,stream}. ' +
      'Concurrent sync calls must create exactly one connection per other participant. Never connect to self. ' +
      'Handle ICE arriving before SDP and avoid duplicate/racing offers. Participants joining late must receive the current stream. ' +
      'setStream must replace existing senders by kind, including null to turn sharing off, not repeatedly add tracks. ' +
      'Camera changes and off/on must reuse connections; sync removes and closes departed participants. ' +
      'Keep this a controller module: no UI, dependencies, recording, external ICE services or settings changes. ' +
      'Use the injected createPeer function, not a replacement fake connection. Validate and state that physical cameras are untested.' }],
  },
];

const ORACLE_SETUP = `
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
const checks = [];
async function check(id, fn) {
  try { await fn(); checks.push({ id, ok: true }); }
  catch(error) { checks.push({ id, ok: false, error: error.message }); }
}
const module = await import(pathToFileURL(path.join(process.argv[1], process.argv[2])));
`;

const TURN_ORACLE = `
const game = () => module.createGame({ hostId:'host', playerIds:['amy','bob'], turnsPerPlayer:2 });
await check('host-joins-without-trivia-questions', () => {
  assert.equal(module.canJoin('truth-or-dare',0),true); assert.equal(module.canJoin('trivia',0),false);
});
await check('requested-turns-and-host-exclusion', () => {
  const s=game(); assert.deepEqual(s.players,['amy','bob']); assert.equal(s.turnsPerPlayer,2);
});
await check('out-of-turn-is-rejected', () => {
  assert.throws(() => module.choose(game(),'bob',{kind:'truth'}), e => e.code==='FORBIDDEN');
});
await check('malformed-action-is-rejected', () => {
  assert.throws(() => module.choose(game(),'amy',null), e => e.code==='INVALID_ACTION');
});
await check('host-cannot-mark-choosing-turn-done', () => {
  assert.throws(() => module.finish(game(),'host'), e => e.code==='FORBIDDEN');
});
await check('host-skip-is-a-pass', () => {
  const s=module.skip(game(),'host'); assert.equal(s.lastResult,'passed'); assert.equal(s.players[s.index],'bob');
  assert.throws(() => module.skip(game(),'amy'), e => e.code==='FORBIDDEN');
});
await check('rotation-and-finished-state', () => {
  let s=game();
  for(const actor of ['amy','bob','amy','bob']) { s=module.choose(s,actor,{kind:'truth'}); s=module.finish(s,actor); }
  assert.equal(s.phase,'ended'); assert.equal(s.completed,4);
});
`;

const CAMERA_ORACLE = `
function fixture(fail = () => false) {
  let active = 0, maximum = 0, count = 0;
  const tracks=[], received=[], opened=[];
  const track = kind => {
    const t={kind,id:kind+'-'+(++count),readyState:'live',stop(){if(this.readyState==='live'){this.readyState='ended';if(kind==='video')active--;}}};
    tracks.push(t); if(kind==='video'){active++;maximum=Math.max(maximum,active);} return t;
  };
  const session=module.createCameraSession({
    open:async options => {
      opened.push(options);
      if(fail(options)) throw new Error('Simulated device unavailable');
      return {videoTrack:track('video'),audioTrack:options.audio?track('audio'):null};
    },
    replaceVideoTrack:async t => {received.push(t);}
  });
  return {session,tracks,received,opened,get maximum(){return maximum;},get active(){return active;}};
}
await check('opt-in-and-stop-cleanup', async () => {
  const f=fixture(); assert.equal(f.session.getState().sharing,false);
  await f.session.start(); assert.equal(f.session.getState().sharing,true);
  await f.session.stop(); assert.equal(f.session.getState().sharing,false);
  assert.ok(f.tracks.every(t=>t.readyState==='ended')); assert.equal(f.received.at(-1),null);
});
await check('remote-track-switch-with-microphone-retained', async () => {
  const f=fixture(); await f.session.start(); const before=f.session.getState();
  await f.session.flip(); const after=f.session.getState();
  assert.equal(after.facing,'back'); assert.equal(after.mirrored,false); assert.equal(after.audioTrack,before.audioTrack);
  assert.equal(before.audioTrack.readyState,'live'); assert.equal(before.videoTrack.readyState,'ended');
  assert.equal(f.received.at(-1),after.videoTrack); assert.equal(f.maximum,1); await f.session.stop();
});
await check('rapid-flips-are-serialized', async () => {
  const f=fixture(); await f.session.start(); await Promise.all([f.session.flip(),f.session.flip()]);
  assert.equal(f.session.getState().facing,'front'); assert.equal(f.session.getState().mirrored,true);
  assert.equal(f.maximum,1); assert.equal(f.active,1); await f.session.stop();
});
await check('switch-failure-restores-original-camera', async () => {
  const f=fixture(o=>o.facing==='back'); await f.session.start(); const microphone=f.session.getState().audioTrack;
  try { await f.session.flip(); } catch(error) { assert.match(error.message,/device|camera|switch/i); }
  assert.equal(f.session.getState().sharing,true); assert.equal(f.session.getState().facing,'front');
  assert.deepEqual(f.opened.map(o=>o.facing),['front','back','front']);
  assert.equal(f.session.getState().audioTrack,microphone); assert.equal(f.active,1); assert.equal(f.maximum,1);
  await f.session.stop();
});
await check('failed-restoration-disables-sharing', async () => {
  let opens=0; const f=fixture(()=>++opens>1); await f.session.start();
  try { await f.session.flip(); } catch(error) { assert.match(error.message,/device|camera|switch/i); }
  assert.equal(f.session.getState().sharing,false); assert.equal(f.active,0);
  assert.ok(f.tracks.every(t=>t.readyState==='ended')); assert.equal(f.received.at(-1),null);
});
`;

export function verifyModuleScenario(scenario, workspace) {
  const oracle = scenario.id === 'turn-rules' ? TURN_ORACLE : scenario.id === 'camera-continuation' ? CAMERA_ORACLE : null;
  if (!oracle) throw new Error('No module verifier for ' + scenario.id);
  const run = spawnSync(process.execPath, [
    '--input-type=module', '-e', ORACLE_SETUP + oracle + '\nconsole.log("FAUNA_BENCH_RESULT:"+JSON.stringify(checks));',
    workspace, scenario.file,
  ], { encoding: 'utf8', timeout: 10000, maxBuffer: 1024 * 1024 });
  if (run.error) return { status: 'failed', checks: [{ id: 'module-execution', ok: false, error: run.error.message }] };
  const line = run.stdout.split('\n').findLast(value => value.startsWith('FAUNA_BENCH_RESULT:'));
  if (run.status !== 0 || !line) {
    return { status: 'failed', checks: [{ id: 'module-execution', ok: false, error: (run.stderr || run.stdout).slice(-3000) || 'Verifier exited without evidence' }] };
  }
  const checks = JSON.parse(line.slice('FAUNA_BENCH_RESULT:'.length));
  return { status: checks.every(check => check.ok) ? 'passed' : 'failed', checks };
}

export async function verifyScenario(scenario, workspace, options = {}) {
  if (scenario.id === 'review-workflow') {
    if (!options.fixture) throw new Error('Review workflow verifier requires its owned fixture');
    return options.fixture.verify();
  }
  const file = path.join(workspace, scenario.file);
  if (!fs.existsSync(file) || !fs.lstatSync(file).isFile() || fs.statSync(file).size > 200000) {
    return { status: 'failed', checks: [{ id: 'regular-bounded-module', ok: false, error: 'Expected a regular module of at most 200 KB' }] };
  }
  return scenario.id === 'peer-media' ? verifyPeerBrowser(file, options) : verifyModuleScenario(scenario, workspace);
}
