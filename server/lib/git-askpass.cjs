const http = require('node:http');
const payload = JSON.stringify({ prompt: process.argv.slice(2).join(' ') });
const request = http.request(process.env.FAUNA_GIT_ASKPASS_URL, {
  method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
}, response => {
  let answer = '';
  response.setEncoding('utf8');
  response.on('data', chunk => { answer += chunk; });
  response.on('end', () => {
    if (response.statusCode !== 200) { process.stderr.write('Git authentication cancelled.\n'); process.exitCode = 1; }
    else process.stdout.write(answer + '\n');
  });
});
request.on('error', () => { process.stderr.write('Cannot reach the Fauna authentication prompt.\n'); process.exitCode = 1; });
request.setTimeout(300000, () => request.destroy(new Error('Authentication timed out')));
request.end(payload);
