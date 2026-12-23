// The worker a hosted process runs in (src/node/host.js). A classic worker, so that
// the program's scripts are compiled as sloppy scripts, and node's library
// can be loaded with importScripts; and in web/, for the service worker
// (isolate.js), which has a say only over scripts beside it.
//
// Messages in: {type: 'prepare', memory, doorbell, lib} first, to load node's
// library while nothing runs yet; {type: 'start', argv, env, exe, pid, ppid,
// cwd}, the program; {type: 'signal', signal}, one the process handles;
// {type: 'events'}, the reactor channel's call has returned.
{
  const early = [];
  self.onmessage = (e) => early.push(e.data);
  const at = self.location.href;
  import(new URL('../src/node/runtime.js', at).href).then(({ receive }) => {
    self.onmessage = (e) => receive(e.data);
    early.forEach(receive);
  }, (e) => console.error(`node: ${e.stack ?? e}`));
}
