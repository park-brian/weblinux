// Connections that leave the guest, through a WebSocket relay (step 7.3):
// a connect() for the Kernel that opens `${url}?host=H&port=P` and carries
// the stream's bytes as binary messages. The relay (tools/serve.js with
// --relay) sends the text message "open" once it has connected, then
// passes bytes both ways; it closes the WebSocket when the connection
// ends, with code 4000 + errno if it could not connect. Uses the
// WebSocket of browsers and of Node 22.

const ECONNREFUSED = 111;

export function relayConnector(url) {
  return (address, events) => new Promise((resolve, reject) => {
    const u = new URL(url);
    u.searchParams.set('host', address.ip);
    u.searchParams.set('port', address.port);
    const ws = new WebSocket(u);
    ws.binaryType = 'arraybuffer';
    let open = false;
    ws.onmessage = ({ data }) => {
      if (typeof data !== 'string') { events.data(new Uint8Array(data)); return; }
      if (data === 'open' && !open) {
        open = true;
        resolve({
          write: (b) => ws.send(b),
          end: () => ws.send('end'),
          close: () => ws.close(),
        });
      } else if (data === 'end') events.end();
    };
    ws.onclose = ({ code }) => {
      if (!open) reject(code > 4000 && code < 4200 ? code - 4000 : ECONNREFUSED);
      else { events.end(); events.close(); }
    };
    ws.onerror = () => {}; // onclose follows
  });
}
