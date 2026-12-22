// Forwards one extra listen address to a loopback service, e.g. Grafana on a VPN address.
// LISTEN=172.30.0.3:3000 TARGET=127.0.0.1:3000. Exits if the address is missing (VPN down);
// the container restarts until it is back.
import net from 'node:net';

const split = s => [s.slice(0, s.lastIndexOf(':')), Number(s.slice(s.lastIndexOf(':') + 1))];
const [lhost, lport] = split(process.env.LISTEN);
const [thost, tport] = split(process.env.TARGET);
net.createServer(client => {
	const upstream = net.connect(tport, thost);
	client.pipe(upstream).pipe(client);
	client.on('error', () => upstream.destroy());
	upstream.on('error', () => client.destroy());
}).listen(lport, lhost, () => console.log(`forwarding ${lhost}:${lport} -> ${thost}:${tport}`));
