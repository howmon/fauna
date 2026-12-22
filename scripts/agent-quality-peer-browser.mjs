import fs from 'node:fs';
import http from 'node:http';
import { chromium } from 'playwright-core';
import { WebSocketServer } from 'ws';

const PAGE = `<!doctype html><meta charset="utf-8"><title>Private media verifier</title>
<script type="module">
import { Mesh } from '/mesh.mjs';
const id = new URL(location.href).searchParams.get('id');
const socket = new WebSocket(location.origin.replace('http','ws')+'/?id='+id);
const created=[], streams=[], errors=[];
const fixture = window.fixture = { ready:false, ids:[], created, streams, errors };
const mesh = fixture.mesh = new Mesh({
  id,
  createPeer:() => { const pc=new RTCPeerConnection({iceServers:[]}); created.push(pc); return pc; },
  sendSignal:message => socket.send(JSON.stringify(message)),
  onTrack:({peerId,stream}) => {
    let video=document.querySelector('video[data-peer="'+peerId+'"]');
    if(!video){video=document.createElement('video');video.dataset.peer=peerId;video.autoplay=true;video.muted=true;document.body.append(video);}
    video.srcObject=stream; video.play().catch(error=>errors.push(error.message));
  }
});
// Another page can offer before this page has registered the new member.
// Hold its signals in arrival order, including ICE that precedes SDP.
let registered = new Set();
const pending = [];
const deliver = async message => {
  try {await mesh.handleSignal(message);} catch(error){errors.push(error.message);}
};
socket.onmessage = e => {
  const message=JSON.parse(e.data);
  if(message.ids){
    fixture.ids=message.ids;fixture.ready=true;
    for(const peer of registered)if(!message.ids.includes(peer))registered.delete(peer);
  } else if(registered.has(message.from)) void deliver(message);
  else pending.push(message);
};
fixture.sync = async () => {
  const ids=fixture.ids;
  await Promise.all([mesh.sync(ids),mesh.sync(ids)]);
  registered=new Set(ids);
  for(const message of pending.splice(0))if(registered.has(message.from))void deliver(message);
};
fixture.makeStream = color => {
  const canvas=document.createElement('canvas');canvas.width=160;canvas.height=120;
  const ctx=canvas.getContext('2d'); const draw=()=>{ctx.fillStyle=color;ctx.fillRect(0,0,160,120);};
  draw();const timer=setInterval(draw,50);const stream=canvas.captureStream(20);
  streams.push({stream,timer});return stream;
};
fixture.start = async color => {const stream=fixture.makeStream(color);fixture.current=stream;await mesh.setStream(stream);};
fixture.flip = async color => {
  const old=fixture.current;await fixture.start(color);if(old)old.getTracks().forEach(track=>track.stop());
};
fixture.pixel = peer => {
  const video=document.querySelector('video[data-peer="'+peer+'"]');
  if(!video||video.readyState<2||!video.videoWidth)return null;
  const canvas=document.createElement('canvas');canvas.width=1;canvas.height=1;
  const ctx=canvas.getContext('2d');ctx.drawImage(video,0,0,1,1);return [...ctx.getImageData(0,0,1,1).data].slice(0,3);
};
</script>`;

function browserPath() {
  const paths = process.platform === 'darwin' ? [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  ] : process.platform === 'win32' ? [
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  ] : ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'];
  return paths.find(file => fs.existsSync(file));
}

export async function verifyPeerBrowser(file, { executablePath = browserPath() } = {}) {
  if (!executablePath) return { status: 'blocked', checks: [], error: 'No local Chrome/Edge executable; browser evidence is not evaluated' };
  const moduleSource = fs.readFileSync(file, 'utf8');
  const clients = new Map();
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/mesh.mjs') {
      res.writeHead(200, { 'Content-Type': 'text/javascript' }); res.end(moduleSource);
    } else if (url.pathname === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html' }); res.end(PAGE);
    } else { res.writeHead(404); res.end(); }
  });
  const relay = new WebSocketServer({ server, maxPayload: 65536 });
  const publish = () => {
    for (const socket of clients.values()) if (socket.readyState === 1) socket.send(JSON.stringify({ ids: [...clients.keys()] }));
  };
  relay.on('connection', (socket, req) => {
    const id = new URL(req.url, 'http://localhost').searchParams.get('id');
    if (!['amy', 'bob', 'charlie'].includes(id) || clients.has(id)) { socket.close(); return; }
    clients.set(id, socket); publish();
    socket.on('message', raw => {
      try {
        const message = JSON.parse(raw.toString());
        const target = clients.get(message.to);
        if (target?.readyState === 1 && target !== socket) target.send(JSON.stringify({
          from: id, description: message.description, candidate: message.candidate,
        }));
      } catch (error) { socket.close(1007, 'Invalid signaling message'); }
    });
    socket.on('close', () => { clients.delete(id); publish(); });
  });
  let browser;
  const checks = [];
  const check = async (id, operation) => {
    try { const evidence = await operation(); checks.push({ id, ok: true, evidence }); }
    catch (error) { checks.push({ id, ok: false, error: error.message }); }
  };
  try {
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    try {
      browser = await chromium.launch({ executablePath, headless: true });
    } catch (error) {
      return { status: 'blocked', checks: [], error: 'Browser could not launch: ' + error.message };
    }
    const url = 'http://127.0.0.1:' + server.address().port;
    const context = await browser.newContext();
    const open = async id => {
      const page = await context.newPage();
      await page.goto(url + '/?id=' + id);
      await page.waitForFunction(() => window.fixture?.ready, null, { timeout: 4000 });
      return page;
    };
    const amy = await open('amy');
    const bob = await open('bob');
    const sync = async pages => {
      await Promise.all(pages.map(page => page.waitForFunction(
        count => fixture.ids.length === count, pages.length, { timeout: 4000 },
      )));
      await Promise.all(pages.map(page => page.evaluate(() => fixture.sync())));
    };
    const pixel = async (page, peer, channel) => {
      await page.waitForFunction(({ peer, channel }) => {
        const value = fixture.pixel(peer);
        return value && value[channel] > 170 && value.filter((_, index) => index !== channel).every(v => v < 80);
      }, { peer, channel }, { timeout: 4000 });
      return page.evaluate(peer => fixture.pixel(peer), peer);
    };
    await Promise.all([amy.evaluate(() => fixture.start('blue')), bob.evaluate(() => fixture.start('lime'))]);
    await sync([amy, bob]);
    await check('real-remote-video', async () => ({ bobReceivesAmy: await pixel(bob, 'amy', 2), amyReceivesBob: await pixel(amy, 'bob', 1) }));
    await check('one-connected-peer-per-participant', async () => {
      const states = await Promise.all([amy, bob].map(page => page.evaluate(() => ({
        created: fixture.created.length, peers: fixture.mesh.peers.size,
        states: [...fixture.mesh.peers.values()].map(pc => pc.connectionState),
      }))));
      if (states.some(s => s.created !== 1 || s.peers !== 1 || s.states.some(value => value !== 'connected'))) {
        throw new Error('Duplicate or unconnected peers: ' + JSON.stringify(states));
      }
      return states;
    });
    await check('replacement-reaches-remote-video-without-reconnection', async () => {
      await amy.evaluate(() => fixture.flip('red'));
      const received = await pixel(bob, 'amy', 0);
      const count = await amy.evaluate(() => fixture.created.length);
      if (count !== 1) throw new Error('Replacement created another connection');
      return { received, createdConnections: count };
    });
    const charlie = await open('charlie');
    await charlie.evaluate(() => fixture.start('blue'));
    await sync([amy, bob, charlie]);
    await check('late-joiner-receives-current-track', async () => ({ charlieReceivesAmy: await pixel(charlie, 'amy', 0) }));
    await check('off-and-on-reuses-senders-and-connections', async () => {
      await bob.evaluate(() => fixture.mesh.setStream(null));
      const inactive = await bob.evaluate(() => [...fixture.mesh.peers.values()].every(pc => pc.getSenders().every(sender => sender.track === null)));
      if (!inactive) throw new Error('Senders retain tracks while sharing is off');
      await bob.evaluate(() => fixture.start('lime'));
      const received = await pixel(amy, 'bob', 1);
      const count = await bob.evaluate(() => fixture.created.length);
      if (count !== 2) throw new Error('Off/on created duplicate connections');
      return { received, createdConnections: count };
    });
    await bob.evaluate(() => fixture.mesh.close());
    await bob.close();
    await sync([amy, charlie]);
    await check('departed-peer-is-closed-and-removed', async () => {
      const states = await Promise.all([amy, charlie].map(page => page.evaluate(() => ({
        peers: [...fixture.mesh.peers.keys()],
        closed: fixture.created.filter(pc => pc.connectionState === 'closed').length,
      }))));
      if (states.some(s => s.peers.includes('bob') || s.peers.length !== 1 || s.closed < 1)) throw new Error(JSON.stringify(states));
      return states;
    });
    return { status: checks.every(c => c.ok) ? 'passed' : 'failed', checks, environment: {
      actualPeerConnections: true, syntheticVideo: true, physicalCamera: false, externalIceServers: false,
    } };
  } catch (error) {
    return { status: 'failed', checks: [...checks, { id: 'browser-harness', ok: false, error: error.message }] };
  } finally {
    if (browser) await browser.close();
    for (const socket of relay.clients) socket.terminate();
    await new Promise(resolve => relay.close(resolve));
    if (server.listening) await new Promise(resolve => server.close(resolve));
  }
}
