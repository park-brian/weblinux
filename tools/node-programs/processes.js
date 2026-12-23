// Children, pipes, signals and exit statuses.
const { execSync, spawn, spawnSync, fork, execFile } = require('node:child_process');
const fs = require('node:fs');
const once = require('node:events').once;
(async () => {
  if (process.argv[2] === 'child') { process.on('message', (m) => { process.send({ got: m, sum: m.n + 1 }); process.disconnect(); }); return; }
  console.log(execSync('echo "a b" | tr a-z A-Z; pwd | wc -l').toString());
  const r = spawnSync('sh', ['-c', 'cat; echo err >&2; exit 3'], { input: 'fed' });
  console.log(r.status, String(r.stdout), String(r.stderr));
  const cat = spawn('cat');
  let out = '';
  cat.stdout.setEncoding('utf8').on('data', (d) => { out += d; });
  for (let i = 0; i < 1000; i++) cat.stdin.write(`line ${i}\n`);
  cat.stdin.end();
  console.log(await once(cat, 'close'), out.length, out.slice(-9));
  const sleep = spawn('sleep', ['100']);
  setTimeout(() => sleep.kill('SIGTERM'), 20);
  console.log(await once(sleep, 'exit'));
  const child = fork(__filename, ['child']);
  child.send({ n: 41 });
  console.log(await once(child, 'message'));
  console.log(await once(child, 'exit'));
  const [missing] = await once(spawn('no-such-program'), 'error');
  console.log(missing.code, missing.syscall);
  execFile(process.execPath, ['-e', 'process.stdin.resume().on("end", () => { console.error("e"); process.exitCode = 7; })'], (e, o, err) => {
    console.log(e.code, JSON.stringify(err));
    process.on('SIGUSR2', (s) => { console.log(s); fs.writeSync(1, 'done\n'); process.exit(5); });
    process.kill(process.pid, 'SIGUSR2');
    setTimeout(() => {}, 1000);
  }).stdin.end();
})();
